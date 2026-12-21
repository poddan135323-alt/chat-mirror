import { DurableObject } from "cloudflare:workers";

const PAGE = `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#f5f5f5">
<title>Chat Mirror</title>
<style>
* { box-sizing: border-box; }
body { font-family: Arial, sans-serif; max-width: 760px; margin: 24px auto; padding: 16px; background: #f5f5f5; color: #222; }
h1 { margin: 0 0 18px; }
input, textarea, button { width: 100%; padding: 12px; margin: 7px 0; font-size: 16px; border-radius: 7px; }
input, textarea { border: 1px solid #ccc; background: white; }
textarea { min-height: 125px; resize: vertical; }
button { border: 0; background: #222; color: white; cursor: pointer; }
button:disabled { opacity: .5; cursor: default; }
.secondary { background: #666; }
.danger { background: #a83232; }
#status { min-height: 20px; color: #666; font-size: 14px; }
.toolbar { display: flex; gap: 8px; align-items: center; }
.toolbar button { width: auto; flex: 1; }
#history { display: flex; flex-direction: column; gap: 10px; margin-top: 12px; }
.entry { background: white; border: 1px solid #e2e2e2; border-radius: 8px; padding: 13px; }
.entry time { display: block; color: #777; font-size: 12px; margin-bottom: 8px; }
.entry .body { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.4; }
.entry-actions { display: flex; gap: 8px; margin-top: 10px; }
.entry-actions button { width: auto; margin: 0; padding: 8px 12px; font-size: 13px; }
.empty { color: #777; background: white; padding: 18px; border-radius: 8px; text-align: center; }
@media (max-width: 520px) { body { margin: 8px auto; padding: 12px; } .toolbar { flex-direction: column; gap: 0; } .toolbar button { width: 100%; } }
</style>
</head>
<body>
<h1>Chat Mirror</h1>
<input id="password" type="password" placeholder="Пароль" autocomplete="current-password">
<textarea id="input" placeholder="Вставь сюда сообщение из ChatGPT"></textarea>
<button id="send">Отправить сообщение</button>
<p id="status">Введите пароль для подключения</p>
<div class="toolbar">
  <button id="copyLatest" class="secondary">Копировать последнее сообщение</button>
  <button id="clear" class="danger">Очистить историю</button>
</div>
<h3>История сообщений</h3>
<div id="history"><div class="empty">Ожидание сообщений...</div></div>
<script>
const password = document.getElementById("password");
const input = document.getElementById("input");
const statusEl = document.getElementById("status");
const historyEl = document.getElementById("history");
let socket = null;
let reconnectTimer = null;
let messages = [];
let historyRequestId = 0;
let localMutationVersion = 0;
let reconnectEnabled = true;
let heartbeatTimer = null;
let lastPongAt = 0;
let syncTimer = null;
let historyLoadInProgress = false;

function authHeaders() {
  return { "Authorization": "Bearer " + password.value, "Content-Type": "application/json" };
}
function setStatus(text) { statusEl.textContent = text; }

function renderHistory() {
  historyEl.replaceChildren();
  if (!messages.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "Сообщений пока нет";
    historyEl.appendChild(empty);
    return;
  }
  for (const item of messages) {
    const card = document.createElement("article");
    card.className = "entry";
    const time = document.createElement("time");
    const date = new Date(item.createdAt);
    time.textContent = Number.isNaN(date.getTime()) ? "" : date.toLocaleString("ru-RU");
    const body = document.createElement("div");
    body.className = "body";
    body.textContent = item.message;
    const actions = document.createElement("div");
    actions.className = "entry-actions";
    const copy = document.createElement("button");
    copy.className = "secondary";
    copy.textContent = "Копировать";
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(item.message); setStatus("Сообщение скопировано"); }
      catch { setStatus("Не удалось скопировать: разреши доступ к буферу обмена"); }
    };
    const remove = document.createElement("button");
    remove.className = "danger";
    remove.textContent = "Удалить";
    remove.onclick = () => deleteMessage(item.id, remove);
    actions.append(copy, remove);
    card.append(time, body, actions);
    historyEl.appendChild(card);
  }
}

function upsertMessage(item) {
  if (!item || item.id === undefined) return false;
  const id = String(item.id);
  if (messages.some(existing => String(existing.id) === id)) return false;
  localMutationVersion++;
  messages = [item, ...messages].sort((a, b) => Number(b.id) - Number(a.id)).slice(0, 50);
  renderHistory();
  return true;
}

function applyCleared() {
  historyRequestId++;
  localMutationVersion++;
  messages = [];
  renderHistory();
}

function startHeartbeat(currentSocket) {
  clearInterval(heartbeatTimer);
  lastPongAt = Date.now();
  heartbeatTimer = setInterval(() => {
    if (socket !== currentSocket || currentSocket.readyState !== WebSocket.OPEN) return;
    if (Date.now() - lastPongAt > 55000) { currentSocket.close(); return; }
    try { currentSocket.send(JSON.stringify({ type: "ping" })); }
    catch { currentSocket.close(); }
  }, 25000);
}

async function loadHistory(silent = false) {
  if (!password.value || historyLoadInProgress) return;
  historyLoadInProgress = true;
  const requestId = ++historyRequestId;
  const mutationVersion = localMutationVersion;
  try {
    const response = await fetch("/api/history", { headers: authHeaders(), cache: "no-store" });
    if (response.status === 401) {
      if (requestId === historyRequestId && mutationVersion === localMutationVersion) {
        messages = [];
        renderHistory();
      }
      if (!silent) setStatus("Неверный пароль");
      return;
    }
    if (!response.ok) throw new Error("HTTP " + response.status);
    const data = await response.json();
    if (requestId !== historyRequestId || mutationVersion !== localMutationVersion) return;
    const incoming = Array.isArray(data.messages) ? data.messages : [];
    const unchanged = incoming.length === messages.length &&
      incoming.every((item, index) =>
        String(item.id) === String(messages[index]?.id) &&
        item.message === messages[index]?.message &&
        item.createdAt === messages[index]?.createdAt
      );
    if (!unchanged) {
      messages = incoming;
      renderHistory();
    }
  } catch (error) {
    if (!silent && requestId === historyRequestId && mutationVersion === localMutationVersion) {
      setStatus("Не удалось загрузить историю: " + error.message);
    }
  } finally {
    historyLoadInProgress = false;
  }
}

function startHistorySync() {
  clearInterval(syncTimer);
  syncTimer = setInterval(() => {
    if (document.visibilityState === "visible") loadHistory(true);
  }, 3000);
}

window.addEventListener("focus", () => loadHistory(true));
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") loadHistory(true);
});

function connect(isRetry = false) {
  if (!password.value) { setStatus("Введите пароль"); return; }
  if (!isRetry) reconnectEnabled = true;
  startHistorySync();
  loadHistory(true);
  clearInterval(heartbeatTimer);
  clearInterval(syncTimer);
  if (socket) {
    try { socket.onclose = null; socket.close(); } catch {}
  }
  clearTimeout(reconnectTimer);
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const currentSocket = new WebSocket(protocol + "//" + location.host + "/ws");
  socket = currentSocket;
  currentSocket.onopen = () => currentSocket.send(password.value);
  currentSocket.onmessage = async event => {
    if (socket !== currentSocket) return;
    try {
      const data = JSON.parse(event.data);
      if (data.type === "pong") { lastPongAt = Date.now(); return; }
      if (data.type === "auth") {
        setStatus("Подключено");
        startHeartbeat(currentSocket);
        await loadHistory();
        startHistorySync();
      } else if (data.type === "message" && data.item) {
        upsertMessage(data.item);
      } else if (data.type === "refresh") {
        await loadHistory();
      } else if (data.type === "cleared") {
        applyCleared();
      } else if (data.type === "error") {
        reconnectEnabled = false;
        clearTimeout(reconnectTimer);
        messages = [];
        renderHistory();
        setStatus(data.message);
        currentSocket.close();
      }
    } catch (error) {
      if (socket === currentSocket) setStatus("Ошибка обработки сообщения сервера");
    }
  };
  currentSocket.onclose = () => {
    if (socket !== currentSocket) return;
    clearInterval(heartbeatTimer);
    setStatus("Соединение закрыто");
    if (password.value && reconnectEnabled) reconnectTimer = setTimeout(() => connect(true), 5000);
  };
  currentSocket.onerror = () => setStatus("Ошибка соединения");
}

async function deleteMessage(id, button) {
  if (!password.value) { setStatus("Сначала введите пароль"); return; }
  if (button) button.disabled = true;
  try {
    const response = await fetch("/api/delete", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ id: String(id) })
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 180);
      setStatus("Удаление не выполнено: HTTP " + response.status + (detail ? " — " + detail : ""));
      return;
    }
    historyRequestId++;
    localMutationVersion++;
    messages = messages.filter(item => String(item.id) !== String(id));
    renderHistory();
    setStatus("Сообщение удалено");
  } catch (error) {
    setStatus("Ошибка удаления: " + error.message);
  } finally {
    if (button) button.disabled = false;
  }
}

document.getElementById("send").onclick = async () => {
  if (!password.value) { setStatus("Сначала введите пароль"); return; }
  if (!input.value.trim()) { setStatus("Сообщение пустое"); return; }
  if (input.value.length > 100000) { setStatus("Сообщение слишком длинное (максимум 100 000 символов)"); return; }
  const button = document.getElementById("send");
  button.disabled = true;
  try {
    const response = await fetch("/api/send", { method: "POST", headers: authHeaders(), body: JSON.stringify({ message: input.value }) });
    if (response.status === 401) { setStatus("Неверный пароль"); return; }
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 180);
      throw new Error("HTTP " + response.status + (detail ? " — " + detail : ""));
    }
    const result = await response.json();
    input.value = "";
    upsertMessage(result.item);
    setStatus("Сообщение отправлено");
  } catch (error) { setStatus("Ошибка отправки: " + error.message); }
  finally { button.disabled = false; }
};

document.getElementById("copyLatest").onclick = async () => {
  if (!password.value) { setStatus("Сначала введите пароль"); return; }
  if (!messages.length) await loadHistory();
  if (!messages.length) { setStatus("Нет сообщений для копирования"); return; }
  try {
    await navigator.clipboard.writeText(messages[0].message);
    setStatus("Последнее сообщение скопировано");
  } catch {
    setStatus("Не удалось скопировать: разреши доступ к буферу обмена");
  }
};
document.getElementById("clear").onclick = async () => {
  if (!password.value) { setStatus("Сначала введите пароль"); return; }
  if (!confirm("Удалить всю историю сообщений?")) return;
  try {
    const response = await fetch("/api/clear", { method: "POST", headers: authHeaders() });
    if (response.status === 401) { setStatus("Неверный пароль"); return; }
    if (!response.ok) throw new Error("HTTP " + response.status);
    applyCleared();
    setStatus("История очищена");
  } catch (error) { setStatus("Ошибка очистки: " + error.message); }
};

password.addEventListener("change", () => connect());
password.addEventListener("keydown", event => { if (event.key === "Enter") connect(); });
</script>
</body>
</html>`;

export class ChatRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.sessions = new Set();
    this.schemaReady = false;
    this.schemaPromise = null;
  }

  async ensureSchema() {
    if (this.schemaReady) return;
    if (!this.schemaPromise) {
      this.schemaPromise = (async () => {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `);
    const migrated = await this.ctx.storage.get("history_migrated");
    if (!migrated) {
      const latest = await this.ctx.storage.get("latest");
      if (typeof latest === "string" && latest.length) {
        this.ctx.storage.sql.exec(
          "INSERT INTO messages (message, created_at) VALUES (?, ?)",
          latest,
          new Date().toISOString()
        );
      }
      await this.ctx.storage.delete("latest");
      await this.ctx.storage.put("history_migrated", true);
    }
    this.schemaReady = true;
      })().catch(error => {
        this.schemaPromise = null;
        throw error;
      });
    }
    return this.schemaPromise;
  }

  async getHistory() {
    await this.ensureSchema();
    const rows = this.ctx.storage.sql.exec(
      "SELECT id, message, created_at FROM messages ORDER BY id DESC LIMIT 50"
    ).toArray();
    return rows.map(row => ({ id: row.id, message: row.message, createdAt: row.created_at }));
  }

  async fetch(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    let authenticated = false;

    server.addEventListener("message", event => {
      if (authenticated) {
        try {
          const data = JSON.parse(event.data);
          if (data.type === "ping") server.send(JSON.stringify({ type: "pong" }));
        } catch {}
        return;
      }
      if (event.data === this.env.MIRROR_PASSWORD) {
        authenticated = true;
        this.sessions.add(server);
        server.send(JSON.stringify({ type: "auth" }));
      } else {
        server.send(JSON.stringify({ type: "error", message: "Неверный пароль" }));
        server.close();
      }
    });
    server.addEventListener("close", () => this.sessions.delete(server));
    server.addEventListener("error", () => this.sessions.delete(server));
    return new Response(null, { status: 101, webSocket: client });
  }

  broadcast(data) {
    const encoded = JSON.stringify(data);
    for (const socket of this.sessions) {
      try { socket.send(encoded); }
      catch { this.sessions.delete(socket); }
    }
  }

  async publish(message) {
    await this.ensureSchema();
    const createdAt = new Date().toISOString();
    this.ctx.storage.sql.exec(
      "INSERT INTO messages (message, created_at) VALUES (?, ?)",
      message,
      createdAt
    );
    this.ctx.storage.sql.exec(
      "DELETE FROM messages WHERE id NOT IN (SELECT id FROM messages ORDER BY id DESC LIMIT 50)"
    );
    const rows = this.ctx.storage.sql.exec(
      "SELECT id, message, created_at FROM messages ORDER BY id DESC LIMIT 1"
    ).toArray();
    const row = rows[0];
    const item = { id: row.id, message: row.message, createdAt: row.created_at };
    this.broadcast({ type: "message", item });
    return item;
  }

  async clearHistory() {
    await this.ensureSchema();
    this.ctx.storage.sql.exec("DELETE FROM messages");
    this.broadcast({ type: "cleared" });
  }

  async deleteMessage(id) {
    await this.ensureSchema();
    const normalizedId = String(id ?? "").trim();
    if (!normalizedId) throw new Error("Invalid message ID");
    const numericId = Number(normalizedId);
    if (!Number.isSafeInteger(numericId) || numericId <= 0) throw new Error("Invalid message ID");
    this.ctx.storage.sql.exec("DELETE FROM messages WHERE id = ?", numericId);
    const changes = this.ctx.storage.sql.exec("SELECT changes() AS count").toArray()[0]?.count ?? 0;
    if (Number(changes) === 0) throw new Error("Message not found");
    this.broadcast({ type: "refresh" });
    return true;
  }

}

function authorized(request, env) {
  return request.headers.get("Authorization") === "Bearer " + env.MIRROR_PASSWORD;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/") {
      return new Response(PAGE, { headers: { "Content-Type": "text/html; charset=UTF-8", "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/ws") {
      const origin = request.headers.get("Origin");
      if (origin && origin !== url.origin) return new Response("Forbidden", { status: 403 });
      const id = env.CHAT_ROOM.idFromName("main");
      return env.CHAT_ROOM.get(id).fetch(request);
    }
    if (url.pathname.startsWith("/api/")) {
      if (!authorized(request, env)) return new Response("Unauthorized", { status: 401 });
      const id = env.CHAT_ROOM.idFromName("main");
      const room = env.CHAT_ROOM.get(id);

      if (url.pathname === "/api/send" && request.method === "POST") {
        let data;
        try { data = await request.json(); } catch { return new Response("Invalid JSON", { status: 400 }); }
        if (!data || typeof data.message !== "string" || !data.message.trim()) {
          return new Response("Invalid message", { status: 400 });
        }
        if (data.message.length > 100000) {
          return new Response("Message too long (maximum 100000 characters)", { status: 413 });
        }
        const item = await room.publish(data.message);
        return Response.json({ ok: true, item });
      }
      if (url.pathname === "/api/history" && request.method === "GET") {
        return Response.json(
          { messages: await room.getHistory() },
          { headers: { "Cache-Control": "no-store, no-cache, must-revalidate" } }
        );
      }
      if (url.pathname === "/api/clear" && request.method === "POST") {
        await room.clearHistory();
        return Response.json({ ok: true });
      }
      if (url.pathname === "/api/delete" && request.method === "POST") {
        let data;
        try { data = await request.json(); } catch { return new Response("Invalid JSON", { status: 400 }); }
        const rawId = data?.id ?? data?.messageId ?? data?.message_id;
        if ((typeof rawId !== "string" && typeof rawId !== "number") || !String(rawId).trim()) {
          return new Response("Invalid message ID", { status: 400 });
        }
        try {
          await room.deleteMessage(String(rawId));
          return Response.json({ ok: true, id: String(rawId) });
        } catch (error) {
          return Response.json(
            { ok: false, error: String(error?.message || error) },
            { status: 500 }
          );
        }
      }
    }
    return new Response("Not found", { status: 404 });
  }
};
