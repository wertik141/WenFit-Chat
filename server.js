const http=require('http'),https=require('https'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const {WebSocketServer}=require('ws'),QR=require('qrcode');
const ice=JSON.parse(process.env.ICE_SERVERS||'[{"urls":"stun:stun.l.google.com:19302"}]');
const files={'/':['public/index.html','text/html'],'/app.js':['public/app.js','text/javascript'],
 '/sha256.js':[require.resolve('js-sha256/build/sha256.min.js'),'text/javascript']};
async function handle(q,r){
  const u=new URL(q.url,'http://x');
  if(u.pathname==='/qr'){r.writeHead(200,{'content-type':'image/svg+xml'});return r.end(await QR.toString((u.searchParams.get('t')||'').slice(0,300),{type:'svg',margin:1}));}
  const f=Object.hasOwn(files,u.pathname)&&files[u.pathname];
  if(!f){r.writeHead(404);return r.end();}
  r.writeHead(200,{'content-type':f[1]+'; charset=utf-8','x-content-type-options':'nosniff'});
  fs.createReadStream(path.resolve(__dirname,f[0])).pipe(r);
}
const {TLS_CERT:c,TLS_KEY:k}=process.env;
const server=c?https.createServer({cert:fs.readFileSync(c),key:fs.readFileSync(k)},handle):http.createServer(handle);
const wss=new WebSocketServer({server,maxPayload:65536}),all=new Map(),tries=new Map();
const send=(p,m)=>p&&p.readyState===1&&p.send(JSON.stringify(m));
const newCode=()=>{let n;do n=String(crypto.randomInt(1e6)).padStart(6,'0');while([...all.values()].some(p=>p.code===n));return n;};
// Устройства «рядом»: общий внешний IP (или все из частной сети, если сервер локальный)
function group(q){
  let ip=(process.env.TRUST_PROXY&&q.headers['x-forwarded-for']?.split(',').pop().trim())||q.socket.remoteAddress;
  ip=ip.replace('::ffff:','');
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.|::1|f[cde])/.test(ip)?'lan':ip;
}
function lists(){for(const p of all.values())send(p,{t:'devices',list:[...all.values()].filter(o=>o!==p&&o.visible&&!o.peer&&o.group===p.group&&!process.env.PUBLIC).map(o=>({id:o.id,name:o.name}))});}
function unpair(p){const o=p.peer;p.peer=null;if(o){o.peer=null;send(o,{t:'left'});}}
wss.on('connection',(ws,q)=>{
  Object.assign(ws,{id:crypto.randomUUID(),group:group(q),name:'Устройство',visible:false,code:null,alive:true});
  all.set(ws.id,ws);send(ws,{t:'hello',ice});lists();
  ws.on('pong',()=>ws.alive=true);
  ws.on('message',raw=>{
    let m;try{m=JSON.parse(raw)}catch{return}
    if(!m)return;
    if(m.t==='me'){ws.name=String(m.name).slice(0,30);ws.visible=!!m.visible;ws.code=ws.visible?ws.code||newCode():null;send(ws,{t:'code',code:ws.code});lists();}
    else if(m.t==='join'){
      const now=Date.now(),a=(tries.get(ws.group)||[]).filter(x=>now-x<60000);
      if(a.length>=15)return send(ws,{t:'error',text:'Слишком много попыток. Подождите минуту.'});
      a.push(now);tries.set(ws.group,a);
      const o=[...all.values()].find(p=>p!==ws&&p.visible&&(m.code?p.code===m.code:p.id===m.id&&p.group===ws.group));
      if(!o||o.peer)return send(ws,{t:'error',text:'Устройство не найдено или занято. Проверьте код.'});
      unpair(ws);ws.peer=o;o.peer=ws;o.code=newCode();
      send(o,{t:'code',code:o.code});send(o,{t:'peer',name:ws.name,offer:false});send(ws,{t:'peer',name:o.name,offer:true});lists();
    }else if(m.t==='signal')send(ws.peer,{t:'signal',data:m.data});
    else if(m.t==='leave'){unpair(ws);lists();}
  });
  ws.on('close',()=>{unpair(ws);all.delete(ws.id);lists();});
});
setInterval(()=>{for(const p of all.values()){if(!p.alive){p.terminate();continue}p.alive=false;p.ping();}},15000);
server.listen(process.env.PORT||3000,'0.0.0.0',()=>console.log('Луч: порт '+(process.env.PORT||3000)));
