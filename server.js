const express = require("express");
const http = require("http");
const path = require("path");
const helmet = require("helmet");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { Pool } = require("pg");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: true, credentials: true } });
const PORT = process.env.PORT || 3000;
const SECRET = process.env.JWT_SECRET;
if (!SECRET && process.env.NODE_ENV === "production") {
  throw new Error("JWT_SECRET is required in production.");
}
const JWT_SECRET = SECRET || "local-development-secret-change-me";
const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : false })
  : null;

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: true }));
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

async function query(sql, params = []) {
  if (!pool) throw new Error("Database is not configured. Set DATABASE_URL (PostgreSQL).");
  return pool.query(sql, params);
}

async function initDb() {
  if (!pool) {
    console.warn("DATABASE_URL is missing. API is running, but database features are disabled.");
    return;
  }
  await query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY,
      username VARCHAR(24) UNIQUE NOT NULL,
      display_name VARCHAR(48) NOT NULL,
      password_hash TEXT NOT NULL,
      avatar_color VARCHAR(24) NOT NULL DEFAULT '#8b7cff',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS conversations (
      id BIGSERIAL PRIMARY KEY,
      title VARCHAR(80),
      is_group BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS conversation_members (
      conversation_id BIGINT REFERENCES conversations(id) ON DELETE CASCADE,
      user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (conversation_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id BIGSERIAL PRIMARY KEY,
      conversation_id BIGINT REFERENCES conversations(id) ON DELETE CASCADE,
      sender_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS messages_conversation_idx ON messages(conversation_id, id);
  `);
}

function makeToken(user) {
  return jwt.sign({ id: String(user.id), username: user.username }, JWT_SECRET, { expiresIn: "30d" });
}
function auth(req, res, next) {
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  try {
    if (!token) throw new Error("Missing token");
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "Войдите в аккаунт заново." });
  }
}
function socketAuth(socket, next) {
  try {
    socket.user = jwt.verify(socket.handshake.auth?.token || "", JWT_SECRET);
    next();
  } catch { next(new Error("unauthorized")); }
}

app.get("/api/health", (_req, res) => res.json({ ok: true, app: "WenFit-Chat", database: !!pool }));
app.post("/api/auth/register", async (req, res) => {
  try {
    const username = String(req.body.username || "").trim().toLowerCase();
    const displayName = String(req.body.displayName || username).trim().slice(0, 48);
    const password = String(req.body.password || "");
    if (!/^[a-z0-9_]{3,24}$/.test(username)) return res.status(400).json({ error: "Логин: 3–24 символа, латиница, цифры и _." });
    if (password.length < 8) return res.status(400).json({ error: "Пароль должен содержать минимум 8 символов." });
    if (!pool) return res.status(503).json({ error: "База данных не подключена. Настройте PostgreSQL через DATABASE_URL." });
    const hash = await bcrypt.hash(password, 12);
    const result = await query(
      "INSERT INTO users(username, display_name, password_hash) VALUES($1,$2,$3) RETURNING id, username, display_name, avatar_color",
      [username, displayName || username, hash]
    );
    const user = result.rows[0];
    res.json({ token: makeToken(user), user: { id: String(user.id), username: user.username, displayName: user.display_name, avatarColor: user.avatar_color } });
  } catch (e) {
    res.status(e.code === "23505" ? 409 : 500).json({ error: e.code === "23505" ? "Такой логин уже занят." : "Не удалось создать аккаунт." });
  }
});
app.post("/api/auth/login", async (req, res) => {
  try {
    const username = String(req.body.username || "").trim().toLowerCase();
    const result = await query("SELECT * FROM users WHERE username=$1", [username]);
    const user = result.rows[0];
    if (!user || !(await bcrypt.compare(String(req.body.password || ""), user.password_hash))) {
      return res.status(401).json({ error: "Неверный логин или пароль." });
    }
    res.json({ token: makeToken(user), user: { id: String(user.id), username: user.username, displayName: user.display_name, avatarColor: user.avatar_color } });
  } catch { res.status(503).json({ error: "База данных недоступна или не настроена." }); }
});
app.get("/api/me", auth, async (req, res) => {
  const r = await query("SELECT id, username, display_name, avatar_color FROM users WHERE id=$1", [req.user.id]);
  if (!r.rows[0]) return res.status(404).json({ error: "Пользователь не найден." });
  const u = r.rows[0];
  res.json({ id: String(u.id), username: u.username, displayName: u.display_name, avatarColor: u.avatar_color });
});
app.get("/api/users/search", auth, async (req, res) => {
  const term = String(req.query.q || "").trim().toLowerCase().replace(/^@/, "");
  if (term.length < 2) return res.json([]);
  const r = await query(
    "SELECT id, username, display_name, avatar_color FROM users WHERE username ILIKE $1 AND id<>$2 ORDER BY username LIMIT 12",
    [`%${term}%`, req.user.id]
  );
  res.json(r.rows.map(u => ({ id: String(u.id), username: u.username, displayName: u.display_name, avatarColor: u.avatar_color })));
});
app.get("/api/conversations", auth, async (req, res) => {
  const r = await query(`
    SELECT c.id, c.title, c.is_group, c.created_at,
      (SELECT m.body FROM messages m WHERE m.conversation_id=c.id ORDER BY m.id DESC LIMIT 1) AS last_message,
      (SELECT m.created_at FROM messages m WHERE m.conversation_id=c.id ORDER BY m.id DESC LIMIT 1) AS last_message_at,
      (SELECT u.id FROM conversation_members cm2 JOIN users u ON u.id=cm2.user_id
       WHERE cm2.conversation_id=c.id AND cm2.user_id<>$1 LIMIT 1) AS peer_id,
      (SELECT u.username FROM conversation_members cm2 JOIN users u ON u.id=cm2.user_id
       WHERE cm2.conversation_id=c.id AND cm2.user_id<>$1 LIMIT 1) AS peer_username,
      (SELECT u.display_name FROM conversation_members cm2 JOIN users u ON u.id=cm2.user_id
       WHERE cm2.conversation_id=c.id AND cm2.user_id<>$1 LIMIT 1) AS peer_name,
      (SELECT u.avatar_color FROM conversation_members cm2 JOIN users u ON u.id=cm2.user_id
       WHERE cm2.conversation_id=c.id AND cm2.user_id<>$1 LIMIT 1) AS peer_color
    FROM conversations c JOIN conversation_members cm ON cm.conversation_id=c.id
    WHERE cm.user_id=$1 ORDER BY COALESCE(
      (SELECT MAX(m.created_at) FROM messages m WHERE m.conversation_id=c.id), c.created_at
    ) DESC
  `, [req.user.id]);
  res.json(r.rows.map(c => ({
    id: String(c.id), title: c.title, isGroup: c.is_group,
    name: c.is_group ? c.title : (c.peer_name || c.peer_username || "Диалог"),
    username: c.peer_username, peerId: c.peer_id ? String(c.peer_id) : null,
    avatarColor: c.peer_color || "#8b7cff",
    lastMessage: c.last_message || "Начните общение",
    updatedAt: c.last_message_at || c.created_at
  })));
});
app.post("/api/conversations/direct", auth, async (req, res) => {
  const username = String(req.body.username || "").trim().toLowerCase().replace(/^@/, "");
  const peer = await query("SELECT id, username, display_name, avatar_color FROM users WHERE username=$1", [username]);
  if (!peer.rows[0]) return res.status(404).json({ error: "Пользователь не найден." });
  const peerId = peer.rows[0].id;
  const existing = await query(`
    SELECT c.id FROM conversations c
    JOIN conversation_members a ON a.conversation_id=c.id AND a.user_id=$1
    JOIN conversation_members b ON b.conversation_id=c.id AND b.user_id=$2
    WHERE c.is_group=FALSE LIMIT 1
  `, [req.user.id, peerId]);
  if (existing.rows[0]) return res.json({ id: String(existing.rows[0].id) });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const c = await client.query("INSERT INTO conversations DEFAULT VALUES RETURNING id");
    await client.query("INSERT INTO conversation_members(conversation_id,user_id) VALUES($1,$2),($1,$3)", [c.rows[0].id, req.user.id, peerId]);
    await client.query("COMMIT");
    res.json({ id: String(c.rows[0].id) });
  } catch (e) { await client.query("ROLLBACK"); res.status(500).json({ error: "Не удалось создать чат." }); }
  finally { client.release(); }
});
app.get("/api/conversations/:id/messages", auth, async (req, res) => {
  const member = await query("SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2", [req.params.id, req.user.id]);
  if (!member.rowCount) return res.status(403).json({ error: "Нет доступа к этому чату." });
  const r = await query(`
    SELECT m.id, m.body, m.created_at, u.id AS sender_id, u.username, u.display_name, u.avatar_color
    FROM (SELECT * FROM messages WHERE conversation_id=$1 ORDER BY id DESC LIMIT 100) m
    JOIN users u ON u.id=m.sender_id ORDER BY m.id ASC
  `, [req.params.id]);
  res.json(r.rows.map(m => ({ id: String(m.id), body: m.body, createdAt: m.created_at, senderId: String(m.sender_id), username: m.username, displayName: m.display_name, avatarColor: m.avatar_color })));
});

io.use(socketAuth);
io.on("connection", socket => {
  socket.join(`user:${socket.user.id}`);
  socket.on("join_conversation", async conversationId => {
    try {
      const r = await query("SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2", [conversationId, socket.user.id]);
      if (r.rowCount) socket.join(`conversation:${conversationId}`);
    } catch {}
  });
  socket.on("typing", async ({ conversationId, active }) => {
    try {
      const r = await query("SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2", [conversationId, socket.user.id]);
      if (r.rowCount) socket.to(`conversation:${conversationId}`).emit("typing", { conversationId, username: socket.user.username, active: !!active });
    } catch {}
  });
  socket.on("send_message", async ({ conversationId, body }, ack = () => {}) => {
    try {
      const clean = String(body || "").trim();
      if (!clean || clean.length > 5000) return ack({ error: "Сообщение пустое или слишком длинное." });
      const member = await query("SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2", [conversationId, socket.user.id]);
      if (!member.rowCount) return ack({ error: "Нет доступа к этому чату." });
      const r = await query(`
        INSERT INTO messages(conversation_id,sender_id,body) VALUES($1,$2,$3)
        RETURNING id, body, created_at
      `, [conversationId, socket.user.id, clean]);
      const u = await query("SELECT username, display_name, avatar_color FROM users WHERE id=$1", [socket.user.id]);
      const user = u.rows[0], m = r.rows[0];
      const message = { id: String(m.id), body: m.body, createdAt: m.created_at, senderId: String(socket.user.id), username: user.username, displayName: user.display_name, avatarColor: user.avatar_color };
      io.to(`conversation:${conversationId}`).emit("new_message", { conversationId: String(conversationId), message });
      ack({ ok: true, message });
    } catch { ack({ error: "Не удалось отправить сообщение." }); }
  });
});

app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
initDb().then(() => server.listen(PORT, () => console.log(`WenFit-Chat listening on ${PORT}`)))
  .catch(err => { console.error("Database initialization failed:", err); process.exit(1); });
