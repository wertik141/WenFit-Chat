const $=id=>document.getElementById(id),CHUNK=65536,WINDOW=8<<20;
let ws,ice,pc,dc,peer='',files=[],job=null,incoming=null,view='home';
const partial=new Map(); // недокачанные файлы: докачка, пока вкладка открыта
let name=localStorage.name||(/Mobi/.test(navigator.userAgent)?'Телефон ':'Компьютер ')+Math.floor(Math.random()*90+10);
const size=n=>n<1048576?(n/1024).toFixed(1)+' КБ':(n/1048576).toFixed(1)+' МБ';
const el=(tag,text,cls)=>Object.assign(document.createElement(tag),{textContent:text,className:cls||''});
const say=t=>$('status').textContent=t;
const sig=m=>ws.readyState===1&&ws.send(JSON.stringify(m));
const announce=()=>sig({t:'me',name,visible:view==='receive'});
function go(v){view=v;document.querySelectorAll('section').forEach(s=>s.hidden=s.id!==v);if(v==='history')history_();announce();}
document.querySelectorAll('[data-go]').forEach(b=>b.onclick=()=>{if(job)return say('Сначала завершите или отмените передачу.');go(b.dataset.go)});
function connect(){
  ws=new WebSocket(location.origin.replace('http','ws'));
  ws.onopen=()=>{say('Вы в сети');announce();const c=new URLSearchParams(location.search).get('code');if(c){history.replaceState(0,'','/');go('send');$('joincode').value=c;say('Выберите файлы и нажмите «Подключиться».');}};
  ws.onclose=()=>{say('Нет связи с сервером, переподключаемся…');setTimeout(connect,2000)};
  ws.onmessage=async e=>{const m=JSON.parse(e.data);
    if(m.t==='hello')ice=m.ice;
    if(m.t==='error')say(m.text);
    if(m.t==='code'&&m.code){$('code').textContent=m.code;$('qr').src='/qr?t='+encodeURIComponent(location.origin+'/?code='+m.code);}
    if(m.t==='devices'){$('devices').replaceChildren(...m.list.map(d=>{const b=el('button',d.name.slice(0,1).toUpperCase()+'  ·  '+d.name,'row');b.onclick=()=>join({id:d.id});return b}));if(!m.list.length)$('devices').append(el('p','Ищем рядом… Нажмите «Получить» на другом устройстве.','mute'));}
    if(m.t==='peer'){peer=m.name;say('Соединяемся: '+peer);await setup(m.offer);}
    if(m.t==='signal'&&pc){const d=m.data;try{if('candidate' in d)await pc.addIceCandidate(d);else{await pc.setRemoteDescription(d);if(d.type==='offer'){await pc.setLocalDescription(await pc.createAnswer());sig({t:'signal',data:pc.localDescription});}}}catch(x){fail('Не удалось соединиться.')}}
    if(m.t==='left'&&(!dc||dc.readyState!=='open'))fail('Другое устройство отключилось.');
  };
}
function join(to){if(!files.length)return say('Сначала выберите файлы.');sig({t:'me',name,visible:false});sig({t:'join',...to});}
async function setup(offer){
  close();const p=pc=new RTCPeerConnection({iceServers:ice});
  p.onicecandidate=e=>e.candidate&&sig({t:'signal',data:e.candidate});
  p.onconnectionstatechange=()=>p===pc&&p.connectionState==='failed'&&fail('Прямое соединение не установилось. Для разных сетей нужен TURN.');
  const use=c=>{dc=c;c.binaryType='arraybuffer';c.bufferedAmountLowThreshold=1<<20;
    let q=Promise.resolve();c.onmessage=e=>q=q.then(()=>c===dc&&onData(e.data)).catch(x=>fail('Ошибка: '+x.message));
    c.onclose=()=>c===dc&&fail('Соединение прервано. Подключитесь снова, чтобы продолжить.');
    c.onopen=()=>{say('Соединено: '+peer);if(offer){msg({t:'offer',files:files.map(f=>({name:f.name,size:f.size,key:f.name+'|'+f.size+'|'+f.lastModified}))});start('Ждём подтверждения',files.reduce((a,f)=>a+f.size,0),true);}};};
  if(offer){use(p.createDataChannel('files'));await p.setLocalDescription(await p.createOffer());sig({t:'signal',data:p.localDescription});}
  else p.ondatachannel=e=>use(e.channel);
}
const msg=m=>dc&&dc.readyState==='open'&&dc.send(JSON.stringify(m));
function close(){const c=dc,p=pc;dc=pc=null;c&&c.close();p&&p.close();}
function end(){close();job=null;incoming=null;sig({t:'leave'});}
function fail(text){if(!pc)return;const busy=job||incoming;if(busy)record('прервано');end();say(text);if(busy)go(view==='receive'||!files.length?'receive':'send');}
function start(title,total,out){job={total,out,done:0,base:null,t:0,names:out?files.map(f=>f.name):incoming.files.map(f=>f.name)};go('transfer');$('title').textContent=title;progress(0);}
function progress(done){
  if(!job)return;const now=performance.now();job.done=done;
  if(job.base===null&&done){job.base=done;job.t=now;}
  const speed=job.t&&now>job.t+300?(done-job.base)/(now-job.t)*1000:0,p=job.total?Math.floor(done/job.total*100):0;
  $('ring').style.setProperty('--p',p);$('pct').textContent=p+'%';
  $('stats').textContent=`${size(done)} из ${size(job.total)}, осталось ${size(job.total-done)}. `+(speed?`${(speed/1048576).toFixed(1)} МБ/с, ещё ~${Math.ceil((job.total-done)/speed)} с`:'');
}
async function onData(d){
  if(typeof d!=='string'){ // кусок файла
    const s=incoming?.cur;if(!s)return;
    if(s.got+d.byteLength>s.size)throw Error('лишние данные');
    await s.write(d);s.hash.update(d);s.got+=d.byteLength;incoming.got+=d.byteLength;
    progress(incoming.got);msg({t:'prog',n:incoming.got});return;
  }
  const m=JSON.parse(d);
  if(m.t==='offer'&&!job){incoming={files:m.files,got:0,ok:[]};$('from').textContent=`От «${peer}», всего ${size(m.files.reduce((a,f)=>a+f.size,0))}`;$('list').replaceChildren(...m.files.map(f=>el('div',f.name+' — '+size(f.size),'row')));go('incoming');}
  if(m.t==='accept'&&job?.out)sendFiles(m.offsets).catch(()=>fail('Передача прервана.'));
  if(m.t==='reject'){end();go('send');say('Получатель отклонил передачу.');}
  if(m.t==='cancel'){record('отменено');end();go('home');say('Передача отменена другим устройством.');}
  if(m.t==='prog'&&job?.out){job.acked=m.n;progress(m.n);}
  if(m.t==='file'&&job&&!job.out){const f=incoming.files[m.i];incoming.cur=partial.get(f.key)||await sink(f);partial.set(f.key,incoming.cur);}
  if(m.t==='end'&&incoming?.cur){const f=incoming.files[m.i],s=incoming.cur;const good=s.got===f.size&&s.hash.hex()===m.hash;partial.delete(f.key);incoming.cur=null;if(good)incoming.ok.push({name:f.name,blob:await s.finish()});else await s.drop();}
  if(m.t==='done'&&job&&!job.out){const ok=incoming.ok,n=incoming.files.length;msg({t:'result',ok:ok.length});finish(ok.length,n,ok);dc.onclose=null;}
  if(m.t==='result'&&job?.out){finish(m.ok,job.names.length,[]);files=[];chosen();end();}
}
async function sink(f){ // на диск (OPFS, нужен HTTPS), иначе в память
  const s={size:f.size,got:0,hash:sha256.create()};
  if(navigator.storage?.getDirectory&&window.FileSystemFileHandle?.prototype.createWritable){
    const dir=await navigator.storage.getDirectory(),id=Date.now()+'-'+Math.random().toString(36).slice(2),h=await dir.getFileHandle(id,{create:true}),w=await h.createWritable();
    return Object.assign(s,{write:d=>w.write(d),finish:async()=>{await w.close();return h.getFile()},drop:async()=>{await w.abort();await dir.removeEntry(id)}});
  }
  if(f.size>500<<20)say('Без HTTPS большой файл хранится в памяти браузера: возможен сбой.');
  const parts=[];return Object.assign(s,{write:d=>parts.push(d),finish:()=>new Blob(parts),drop:()=>parts.length=0});
}
async function sendFiles(offsets){
  const c=dc,j=job;$('title').textContent='Отправляем';
  j.acked=offsets.reduce((a,b)=>a+b,0);let sent=j.acked;
  const alive=()=>c===dc&&j===job&&c.readyState==='open';
  for(let i=0;i<files.length;i++){
    const f=files[i],h=sha256.create();msg({t:'file',i});
    for(let at=0;at<f.size;at+=CHUNK){
      const b=await f.slice(at,at+CHUNK).arrayBuffer();h.update(b);
      const rest=b.slice(Math.max(0,offsets[i]-at));if(!rest.byteLength)continue;
      while(alive()&&(sent-j.acked>WINDOW||c.bufferedAmount>4<<20))await new Promise(r=>setTimeout(r,10));
      if(!alive())return;c.send(rest);sent+=rest.byteLength;
    }
    if(!alive())return;msg({t:'end',i,hash:h.hex()});
  }
  msg({t:'done'});
}
function record(state){const names=job?.names||incoming?.files.map(f=>f.name)||[];const h=JSON.parse(localStorage.log||'[]');h.unshift({when:new Date().toLocaleString('ru'),peer,names,dir:job?.out?'Отправлено':'Получено',state});localStorage.log=JSON.stringify(h.slice(0,50));}
function history_(){const h=JSON.parse(localStorage.log||'[]');$('log').replaceChildren(...h.map(x=>el('div',`${x.dir}: ${x.names.join(', ')} (${x.peer}, ${x.when}, ${x.state})`,'row')));if(!h.length)$('log').append(el('p','Передач пока нет.','mute'));}
function finish(ok,n,got){
  record(ok===n?'успешно':`проверено ${ok} из ${n}`);job=null;incoming=null;go('done');
  $('result').textContent=ok===n?'Готово: файлы проверены (SHA-256)':`Ошибка проверки: цело ${ok} из ${n}`;
  $('saved').replaceChildren(...got.map(f=>{const a=el('a','Сохранить '+f.name,'row');a.href=URL.createObjectURL(f.blob);a.download=f.name;return a}));
}
function chosen(){$('chosen').replaceChildren(...files.map(f=>el('div',f.name+' — '+size(f.size),'row')));}
$('pick').onchange=e=>{files=[...e.target.files];chosen()};
$('join').onsubmit=e=>{e.preventDefault();join({code:$('joincode').value.trim()})};
$('yes').onclick=()=>{const offsets=incoming.files.map(f=>partial.get(f.key)?.got||0);incoming.got=offsets.reduce((a,b)=>a+b,0);start('Получаем',incoming.files.reduce((a,f)=>a+f.size,0),false);msg({t:'accept',offsets});};
$('no').onclick=()=>{msg({t:'reject'});incoming=null;go('receive')};
$('cancel').onclick=()=>{msg({t:'cancel'});record('отменено');setTimeout(end,200);job=null;go('home')};
$('clear').onclick=()=>{localStorage.removeItem('log');history_()};
$('name').value=name;$('me').textContent=name;
$('name').onchange=e=>{name=localStorage.name=e.target.value.trim()||name;$('me').textContent=name;announce()};
$('info').textContent=(isSecureContext?'Большие файлы пишутся сразу на диск.':'Без HTTPS принятые файлы временно хранятся в памяти.')+' '+navigator.userAgent;
connect();
