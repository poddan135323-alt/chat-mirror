import { DurableObject } from "cloudflare:workers";

const PAGE = `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Chat Mirror</title>
<style>
* { box-sizing: border-box; }
body { font-family: Arial, sans-serif; max-width: 850px; margin: 30px auto; padding: 18px; background: #f3f4f6; color: #222; }
h1 { margin-bottom: 20px; }
input, textarea, button { width: 100%; padding: 12px; margin: 7px 0; font-size: 15px; border-radius: 7px; }
input, textarea { border: 1px solid #ccc; background: white; }
textarea { min-height: 120px; resize: vertical; }
button { border: 0; background: #222; color: white; cursor: pointer; }
button:disabled { opacity: .5; cursor: default; }
button.secondary { background: #555; }
button.danger { background: #a83232; }
#status { color: #666; font-size: 14px; }
.toolbar { display: flex; gap: 8px; flex-wrap: wrap; margin: 12px 0; }
.toolbar button { flex: 1; min-width: 180px; }
.message { background: white; border: 1px solid #ddd; border-radius: 9px; padding: 15px; margin: 12px 0; overflow-wrap: anywhere; }
.message-date { color: #777; font-size: 12px; margin-bottom: 10px; }
.message-text { white-space: pre-wrap; line-height: 1.5; margin: 0; font-family: Arial, sans-serif; }
.message-actions { display: flex; gap: 8px; margin-top: 12px; }
.message-actions button { width: auto; flex: 1; font-size: 13px; padding: 9px; }
#history { margin-top: 18px; }
.empty { color: #777; text-align: center; padding: 25px; }
.section-title { display: flex; justify-content: space-between; align-items: center; gap: 10px; }
.section-title h2 { font-size: 19px; }
#count { color: #777; font-size: 13px; }
</style>
</head>
<body>
<h1>Chat Mirror</h1>
<input id="password" type="password" placeholder="Пароль">
<textarea id="input" placeholder="Вставь сюда сообщение из ChatGPT"></textarea>
<button id="send">Отправить сообщение</button>
<p id="status">Не подключено</p>
<div class="section-title"><h2>История сообщений</h2><span id="count">0 / 50</span></div>
<div class="toolbar">
<button id="copyLatest" class="secondary" disabled>Копировать последнее сообщение</button>
<button id="clear" class="danger">Очистить историю</button>
</div>
<div id="history"><div class="empty">Ожидание сообщений...</div></div>
<script>
const password = document.getElementById("password");
const input = document.getElementById("input");
const status = document.getElementById("status");
const historyBox = document.getElementById("history");
const count = document.getElementById("count");
const copyLatest = document.getElementById("copyLatest");
let socket;
let messages = [];

function apiHeaders() { return { "Authorization": "Bearer " + password.value }; }

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(text);
    else {
      const area = document.createElement("textarea");
      area.value = text; area.style.position = "fixed"; area.style.opacity = "0";
      document.body.appendChild(area); area.select();
      const ok = document.execCommand("copy"); area.remove();
      if (!ok) throw new Error("Копирование не удалось");
    }
    status.textContent = "Скопировано";
  } catch (error) { status.textContent = "Не удалось скопировать текст"; }
}

function formatDate(timestamp) {
  return new Date(timestamp).toLocaleString("ru-RU", {
    day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit"
  });
}

function renderHistory() {
  historyBox.replaceChildren();
  count.textContent = messages.length + " / 50";
  copyLatest.disabled = messages.length === 0;
  if (messages.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty"; empty.textContent = "История пока пуста";
    historyBox.appendChild(empty); return;
  }
  [...messages].reverse().forEach((item) => {
    const card = document.createElement("div"); card.className = "message";
    const date = document.createElement("div"); date.className = "message-date";
    date.textContent = formatDate(item.created_at);
    const text = document.createElement("pre"); text.className = "message-text";
    text.textContent = item.message;
    const actions = document.createElement("div"); actions.className = "message-actions";
    const copy = document.createElement("button"); copy.className = "secondary";
    copy.textContent = "Копировать"; copy.onclick = () => copyText(item.message);
    const remove = document.createElement("button"); remove.className = "danger";
    remove.textContent = "Удалить"; remove.onclick = () => deleteMessage(item.id);
    actions.append(copy, remove); card.append(date, text, actions); historyBox.appendChild(card);
  });
}

async function loadHistory() {
  if (!password.value) return;
  try {
    const response = await fetch("/api/history", { headers: apiHeaders(), cache: "no-store" });
    if (response.status === 401) { status.textContent = "Неверный пароль"; return; }
    if (!response.ok) throw new Error("Ошибка загрузки");
    const data = await response.json();
    messages = data.messages || [];
    renderHistory();
  } catch (error) { status.textContent = "Не удалось загрузить историю"; }
}

function connect() {
  if (!password.value) { status.textContent = "Введи пароль"; return; }
  if (socket) socket.close();
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  socket = new WebSocket(protocol + "//" + location.host + "/ws");
  socket.onopen = () => socket.send(password.value);
  socket.onmessage = async (event) => {
    try {
      const data = JSON.parse(event.data);
      if (data.type === "auth") {
        status.textContent = "Подключено";
        await loadHistory();
      } else if (data.type === "message" || data.type === "refresh") {
        await loadHistory();
      } else if (data.type === "error") status.textContent = data.message;
    } catch (error) {}
  };
  socket.onclose = () => { status.textContent = "Соединение закрыто"; };
  socket.onerror = () => { status.textContent = "Ошибка соединения"; };
}
password.addEventListener("change", connect);

document.getElementById("send").onclick = async () => {
  if (!password.value) { status.textContent = "Сначала введи пароль"; return; }
  if (!input.value.trim()) { status.textContent = "Сообщение пустое"; return; }
  const button = document.getElementById("send");
  button.disabled = true;
  try {
    const response = await fetch("/api/send", {
      method: "POST",
      headers: { ...apiHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ message: input.value })
    });
    if (response.ok) { input.value = ""; status.textContent = "Сообщение отправлено"; await loadHistory(); }
    else status.textContent = "Ошибка отправки: " + response.status;
  } catch (error) { status.textContent = "Ошибка соединения при отправке"; }
  finally { button.disabled = false; }
};

copyLatest.onclick = () => { if (messages.length) copyText(messages[messages.length - 1].message); };

async function deleteMessage(id) {
  if (!confirm("Удалить это сообщение?")) return;
  try {
    const response = await fetch("/api/delete", {
      method: "POST", headers: { ...apiHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ id })
    });
    if (!response.ok) throw new Error("Ошибка удаления");
    status.textContent = "Сообщение удалено"; await loadHistory();
  } catch (error) { status.textContent = "Не удалось удалить сообщение"; }
}

document.getElementById("clear").onclick = async () => {
  if (!password.value) { status.textContent = "Сначала введи пароль"; return; }
  if (!confirm("Удалить всю историю сообщений?")) return;
  try {
    const response = await fetch("/api/clear", { method: "POST", headers: apiHeaders() });
    if (!response.ok) throw new Error("Ошибка очистки");
    status.textContent = "История очищена"; await loadHistory();
  } catch (error) { status.textContent = "Не удалось очистить историю"; }
};
</script>
</body>
</html>`;

export class ChatRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sessions = new Set();
    this.env = env;
    this.schemaReady = null;
  }

  async ensureSchema() {
    if (!this.schemaReady) {
      this.schemaReady = (async () => {
        // Сохраняем существующую схему SQLite: числовой id и текстовую дату.
        this.ctx.storage.sql.exec(`
          CREATE TABLE IF NOT EXISTS messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            message TEXT NOT NULL,
            created_at TEXT NOT NULL
          )
        `);
        const result = this.ctx.storage.sql.exec("SELECT COUNT(*) AS total FROM messages").toArray();
        if (result[0].total === 0) {
          const oldMessage = await this.ctx.storage.get("latest");
          if (typeof oldMessage === "string" && oldMessage.length > 0) {
            this.ctx.storage.sql.exec(
              "INSERT INTO messages (message, created_at) VALUES (?, ?)",
              oldMessage, new Date().toISOString()
            );
          }
        }
        this.ctx.storage.sql.exec(
          "DELETE FROM messages WHERE id NOT IN (SELECT id FROM messages ORDER BY id DESC LIMIT 50)"
        );
      })().catch(error => { this.schemaReady = null; throw error; });
    }
    await this.schemaReady;
  }

  async trimHistory() {
    await this.ensureSchema();
    this.ctx.storage.sql.exec(
      "DELETE FROM messages WHERE id NOT IN (SELECT id FROM messages ORDER BY id DESC LIMIT 50)"
    );
  }

  async publish(message) {
    await this.ensureSchema();
    const createdAt = new Date().toISOString();
    this.ctx.storage.sql.exec(
      "INSERT INTO messages (message, created_at) VALUES (?, ?)", message, createdAt
    );
    await this.trimHistory();
    await this.ctx.storage.put("latest", message);
    this.broadcast({ type: "message", message });
    return true;
  }

  broadcast(data) {
    const payload = JSON.stringify(data);
    for (const socket of this.sessions) {
      try { socket.send(payload); }
      catch (error) { this.sessions.delete(socket); }
    }
  }

  async getHistory() {
    await this.ensureSchema();
    return this.ctx.storage.sql.exec(
      "SELECT id, message, created_at FROM messages ORDER BY id ASC LIMIT 50"
    ).toArray();
  }

  async getLatest() {
    const history = await this.getHistory();
    return history.length ? history[history.length - 1].message : "";
  }

  async deleteMessage(id) {
    await this.ensureSchema();
    this.ctx.storage.sql.exec("DELETE FROM messages WHERE id = ?", id);
    const latest = await this.getLatest();
    if (latest) await this.ctx.storage.put("latest", latest);
    else await this.ctx.storage.delete("latest");
    this.broadcast({ type: "refresh" });
    return true;
  }

  async clearHistory() {
    await this.ensureSchema();
    this.ctx.storage.sql.exec("DELETE FROM messages");
    await this.ctx.storage.delete("latest");
    this.broadcast({ type: "refresh" });
    return true;
  }

  async fetch(request) {
    await this.ensureSchema();
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    let authenticated = false;
    server.addEventListener("message", async (event) => {
      if (!authenticated) {
        if (event.data === this.env.MIRROR_PASSWORD) {
          authenticated = true;
          this.sessions.add(server);
          server.send(JSON.stringify({ type: "auth" }));
          const latest = await this.getLatest();
          if (latest) server.send(JSON.stringify({ type: "message", message: latest }));
        } else {
          server.send(JSON.stringify({ type: "error", message: "Неверный пароль" }));
          server.close();
        }
      }
    });
    const remove = () => this.sessions.delete(server);
    server.addEventListener("close", remove);
    server.addEventListener("error", remove);
    return new Response(null, { status: 101, webSocket: client });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/") {
      return new Response(PAGE, {
        headers: { "Content-Type": "text/html; charset=UTF-8", "Cache-Control": "no-store" }
      });
    }
    const auth = request.headers.get("Authorization");
    if (auth !== "Bearer " + env.MIRROR_PASSWORD) {
      if (url.pathname !== "/ws") return new Response("Unauthorized", { status: 401 });
    }
    const id = env.CHAT_ROOM.idFromName("main");
    const room = env.CHAT_ROOM.get(id);
    if (url.pathname === "/ws") return room.fetch(request);
    if (url.pathname === "/api/send" && request.method === "POST") {
      try {
        const data = await request.json();
        if (typeof data.message !== "string") return new Response("Invalid message", { status: 400 });
        await room.publish(data.message);
        return Response.json({ ok: true });
      } catch (error) { return new Response("Invalid request", { status: 400 }); }
    }
    if (url.pathname === "/api/history" && request.method === "GET") {
      return Response.json({ messages: await room.getHistory() });
    }
    if (url.pathname === "/api/read" && request.method === "GET") {
      return Response.json({ message: await room.getLatest() });
    }
    if (url.pathname === "/api/delete" && request.method === "POST") {
      try {
        const data = await request.json();
        const id = Number(data.id);
        if (!Number.isSafeInteger(id) || id <= 0) return new Response("Invalid message ID", { status: 400 });
        await room.deleteMessage(id);
        return Response.json({ ok: true });
      } catch (error) { return new Response("Delete failed", { status: 500 }); }
    }
    if (url.pathname === "/api/clear" && request.method === "POST") {
      await room.clearHistory();
      return Response.json({ ok: true });
    }
    return new Response("Not found", { status: 404 });
  }
};
