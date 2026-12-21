import { DurableObject } from "cloudflare:workers";

const PAGE = \`<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#f5f5f5">
<title>Chat Mirror</title>
<style>
*{box-sizing:border-box}
body{font-family:Arial,sans-serif;max-width:760px;margin:24px auto;padding:16px;background:#f5f5f5;color:#222}
h1{margin:0 0 18px}
input,textarea,button{width:100%;padding:12px;margin:7px 0;font-size:16px;border-radius:7px}
input,textarea{border:1px solid #ccc;background:#fff}
textarea{min-height:125px;resize:vertical}
button{border:0;background:#222;color:#fff;cursor:pointer}
button:disabled{opacity:.5;cursor:default}
.secondary{background:#666}.danger{background:#a83232}
#status{min-height:20px;color:#666;font-size:14px}
.toolbar{display:flex;gap:8px}.toolbar button{flex:1}
#history{display:flex;flex-direction:column;gap:10px;margin-top:12px}
.entry{background:#fff;border:1px solid #e2e2e2;border-radius:8px;padding:13px}
.entry time{display:block;color:#777;font-size:12px;margin-bottom:8px}
.entry .body{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.4}
.entry-actions{display:flex;gap:8px;margin-top:10px}
.entry-actions button{width:auto;margin:0;padding:8px 12px;font-size:13px}
.empty{color:#777;background:#fff;padding:18px;border-radius:8px;text-align:center}
@media(max-width:520px){body{margin:8px auto;padding:12px}.toolbar{flex-direction:column;gap:0}}
</style>
</head>
<body>
<h1>Chat Mirror</h1>
<input id="password" type="password" placeholder="Пароль" autocomplete="current-password">
<textarea id="messageInput" placeholder="Вставь сюда сообщение"></textarea>
<button id="sendButton">Отправить сообщение</button>
<p id="status">Введите пароль для подключения</p>
<div class="toolbar">
<button id="copyLatest" class="secondary">Копировать последнее сообщение</button>
<button id="clearHistory" class="danger">Очистить историю</button>
</div>
<h3>История сообщений</h3>
<div id="history"><div class="empty">Ожидание сообщений...</div></div>
<script>
(() => {
"use strict";
const passwordEl=document.getElementById("password");
const inputEl=document.getElementById("messageInput");
const statusEl=document.getElementById("status");
const historyEl=document.getElementById("history");
const sendButton=document.getElementById("sendButton");
let socket=null;
let reconnectTimer=null;
let reconnectEnabled=false;
let messages=[];
let pendingRequest=null;

function status(text){statusEl.textContent=text}
function connected(){return socket&&socket.readyState===WebSocket.OPEN}
function sendPacket(packet){
  if(!connected())return false;
  socket.send(JSON.stringify(packet));
  return true;
}
function render(){
  historyEl.replaceChildren();
  if(!messages.length){
    const empty=document.createElement("div");
    empty.className="empty";
    empty.textContent="Сообщений пока нет";
    historyEl.appendChild(empty);
    return;
  }
  for(const item of messages){
    const card=document.createElement("article");
    card.className="entry";
    const time=document.createElement("time");
    const date=new Date(item.createdAt);
    time.textContent=Number.isNaN(date.getTime())?"":date.toLocaleString("ru-RU");
    const body=document.createElement("div");
    body.className="body";
    body.textContent=item.message;
    const actions=document.createElement("div");
    actions.className="entry-actions";
    const copy=document.createElement("button");
    copy.className="secondary";
    copy.textContent="Копировать";
    copy.onclick=()=>copyText(item.message,"Сообщение скопировано");
    const remove=document.createElement("button");
    remove.className="danger";
    remove.textContent="Удалить";
    remove.onclick=()=>{
      if(!sendPacket({type:"delete",id:item.id})){status("Нет соединения с сервером");return}
      remove.disabled=true;
      status("Удаляем сообщение…");
    };
    actions.append(copy,remove);
    card.append(time,body,actions);
    historyEl.appendChild(card);
  }
}
async function copyText(value,success){
  try{await navigator.clipboard.writeText(value);status(success)}
  catch{status("Не удалось скопировать: проверь разрешение буфера обмена")}
}
function upsert(item){
  if(!item||item.id===undefined)return;
  const id=String(item.id);
  const index=messages.findIndex(x=>String(x.id)===id);
  if(index>=0)messages[index]=item;
  else messages.unshift(item);
  messages.sort((a,b)=>Number(b.id)-Number(a.id));
  messages=messages.slice(0,50);
  render();
}
function connect(){
  clearTimeout(reconnectTimer);
  if(!passwordEl.value){status("Введите пароль");return}
  reconnectEnabled=true;
  if(socket){try{socket.close()}catch{}}
  status("Подключаемся…");
  const wsUrl=(location.protocol==="https:"?"wss://":"ws://")+location.host+"/ws";
  const current=new WebSocket(wsUrl);
  socket=current;
  current.onopen=()=>current.send(passwordEl.value);
  current.onmessage=event=>{
    if(socket!==current)return;
    let data;
    try{data=JSON.parse(event.data)}catch{return}
    if(data.type==="ready"){
      messages=Array.isArray(data.messages)?data.messages:[];
      render();
      status("Подключено");
    }else if(data.type==="message"){
      upsert(data.item);
      if(data.requestId&&data.requestId===pendingRequest){
        pendingRequest=null;
        sendButton.disabled=false;
        status("Сообщение отправлено");
      }
    }else if(data.type==="deleted"){
      messages=messages.filter(x=>String(x.id)!==String(data.id));
      render();
      status("Сообщение удалено");
    }else if(data.type==="cleared"){
      messages=[];
      render();
      status("История очищена");
    }else if(data.type==="error"){
      status(data.message||"Ошибка");
      pendingRequest=null;
      sendButton.disabled=false;
      reconnectEnabled=false;
      current.close();
    }
  };
  current.onerror=()=>{if(socket===current)status("Ошибка соединения")};
  current.onclose=()=>{
    if(socket!==current)return;
    pendingRequest=null;
    sendButton.disabled=false;
    if(reconnectEnabled&&passwordEl.value){
      status("Соединение потеряно. Переподключение…");
      reconnectTimer=setTimeout(connect,1500);
    }else status("Соединение закрыто");
  };
}
sendButton.onclick=()=>{
  const message=inputEl.value;
  if(!passwordEl.value){status("Сначала введите пароль");return}
  if(!message.trim()){status("Сообщение пустое");return}
  if(message.length>100000){status("Максимум 100 000 символов");return}
  if(!connected()){status("Нет соединения с сервером");return}
  const requestId=crypto.randomUUID?crypto.randomUUID():String(Date.now())+"-"+Math.random();
  pendingRequest=requestId;
  sendButton.disabled=true;
  if(!sendPacket({type:"send",message,requestId})){
    pendingRequest=null;sendButton.disabled=false;status("Нет соединения с сервером");return;
  }
  inputEl.value="";
  status("Отправляем…");
};
document.getElementById("copyLatest").onclick=()=>{
  if(!messages.length){status("Нет сообщений для копирования");return}
  copyText(messages[0].message,"Последнее сообщение скопировано");
};
document.getElementById("clearHistory").onclick=()=>{
  if(!connected()){status("Нет соединения с сервером");return}
  if(!messages.length){status("История уже пустая");return}
  if(!confirm("Удалить всю историю сообщений без возможности восстановления?"))return;
  sendPacket({type:"clear"});
  status("Очищаем историю…");
};
passwordEl.addEventListener("change",connect);
passwordEl.addEventListener("keydown",event=>{if(event.key==="Enter")connect()});
window.addEventListener("online",()=>{if(passwordEl.value&&!connected())connect()});
})();
</script>
</body>
</html>\`;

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
        this.ctx.storage.sql.exec(\`
          CREATE TABLE IF NOT EXISTS messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            message TEXT NOT NULL,
            created_at TEXT NOT NULL
          )
        \`);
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
        // Keep only the newest 50 rows; older rows are physically deleted.
        this.ctx.storage.sql.exec(
          "DELETE FROM messages WHERE id NOT IN (SELECT id FROM messages ORDER BY id DESC LIMIT 50)"
        );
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
    return this.ctx.storage.sql.exec(
      "SELECT id, message, created_at FROM messages ORDER BY id DESC LIMIT 50"
    ).toArray().map(row => ({
      id: row.id,
      message: row.message,
      createdAt: row.created_at
    }));
  }

  async handleSocketMessage(socket, state, raw) {
    if (!state.authenticated) {
      if (raw !== this.env.MIRROR_PASSWORD) {
        socket.send(JSON.stringify({ type: "error", message: "Неверный пароль" }));
        socket.close(1008, "Unauthorized");
        return;
      }
      state.authenticated = true;
      this.sessions.add(socket);
      socket.send(JSON.stringify({ type: "ready", messages: await this.getHistory() }));
      return;
    }

    let data;
    try { data = JSON.parse(raw); }
    catch { socket.send(JSON.stringify({ type: "error", message: "Некорректный запрос" })); return; }

    if (data.type === "ping") {
      socket.send(JSON.stringify({ type: "pong" }));
      return;
    }

    if (data.type === "send") {
      if (typeof data.message !== "string" || !data.message.trim()) {
        socket.send(JSON.stringify({ type: "error", message: "Сообщение пустое" }));
        return;
      }
      if (data.message.length > 100000) {
        socket.send(JSON.stringify({ type: "error", message: "Максимум 100 000 символов" }));
        return;
      }
      await this.ensureSchema();
      const createdAt = new Date().toISOString();
      this.ctx.storage.sql.exec(
        "INSERT INTO messages (message, created_at) VALUES (?, ?)",
        data.message,
        createdAt
      );
      this.ctx.storage.sql.exec(
        "DELETE FROM messages WHERE id NOT IN (SELECT id FROM messages ORDER BY id DESC LIMIT 50)"
      );
      const row = this.ctx.storage.sql.exec(
        "SELECT id, message, created_at FROM messages ORDER BY id DESC LIMIT 1"
      ).toArray()[0];
      this.broadcast({
        type: "message",
        item: { id: row.id, message: row.message, createdAt: row.created_at },
        requestId: typeof data.requestId === "string" ? data.requestId : null
      });
      return;
    }

    if (data.type === "delete") {
      const id = Number(data.id);
      if (!Number.isSafeInteger(id) || id <= 0) {
        socket.send(JSON.stringify({ type: "error", message: "Некорректный ID сообщения" }));
        return;
      }
      await this.ensureSchema();
      this.ctx.storage.sql.exec("DELETE FROM messages WHERE id = ?", id);
      const changed = Number(this.ctx.storage.sql.exec("SELECT changes() AS count").toArray()[0]?.count || 0);
      if (!changed) {
        socket.send(JSON.stringify({ type: "error", message: "Сообщение уже удалено или не найдено" }));
        return;
      }
      this.broadcast({ type: "deleted", id });
      return;
    }

    if (data.type === "clear") {
      await this.ensureSchema();
      this.ctx.storage.sql.exec("DELETE FROM messages");
      this.broadcast({ type: "cleared" });
    }
  }

  async fetch(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    const state = { authenticated: false };
    let queue = Promise.resolve();

    server.addEventListener("message", event => {
      queue = queue.then(() => this.handleSocketMessage(server, state, String(event.data)))
        .catch(() => {
          try { server.send(JSON.stringify({ type: "error", message: "Ошибка обработки запроса" })); } catch {}
        });
    });
    const remove = () => this.sessions.delete(server);
    server.addEventListener("close", remove);
    server.addEventListener("error", remove);
    return new Response(null, { status: 101, webSocket: client });
  }

  broadcast(data) {
    const encoded = JSON.stringify(data);
    for (const socket of this.sessions) {
      try { socket.send(encoded); }
      catch { this.sessions.delete(socket); }
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/") {
      return new Response(PAGE, {
        headers: {
          "Content-Type": "text/html; charset=UTF-8",
          "Cache-Control": "no-store, no-cache, must-revalidate"
        }
      });
    }
    if (url.pathname === "/ws") {
      if (request.method !== "GET") return new Response("Method Not Allowed", { status: 405 });
      const origin = request.headers.get("Origin");
      if (origin && origin !== url.origin) return new Response("Forbidden", { status: 403 });
      const id = env.CHAT_ROOM.idFromName("main");
      return env.CHAT_ROOM.get(id).fetch(request);
    }
    return new Response("Not found", { status: 404 });
  }
};
