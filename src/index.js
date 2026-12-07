import { DurableObject } from "cloudflare:workers";

const PAGE = `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Chat Mirror</title>
<style>
body {
  font-family: Arial, sans-serif;
  max-width: 700px;
  margin: 40px auto;
  padding: 20px;
  background: #f4f4f4;
}
h1 { color: #222; }
input, textarea, button {
  width: 100%;
  box-sizing: border-box;
  padding: 12px;
  margin: 8px 0;
  font-size: 16px;
}
textarea { min-height: 130px; }
button {
  background: #222;
  color: white;
  border: 0;
  cursor: pointer;
}
#message {
  background: white;
  padding: 18px;
  min-height: 100px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  border-radius: 6px;
}
#status { color: #666; }
</style>
</head>
<body>
<h1>Chat Mirror</h1>
<input id="password" type="password" placeholder="Пароль">
<textarea id="input" placeholder="Вставь сюда сообщение из ChatGPT"></textarea>
<button id="send">Отправить сообщение</button>
<p id="status">Не подключено</p>
<h3>Последнее сообщение</h3>
<div id="message">Ожидание сообщения...</div>

<script>
const password = document.getElementById("password");
const input = document.getElementById("input");
const status = document.getElementById("status");
const output = document.getElementById("message");
let socket;

function connect() {
  if (!password.value) {
    status.textContent = "Введи пароль";
    return;
  }

  if (socket) socket.close();

  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  socket = new WebSocket(protocol + "//" + location.host + "/ws");

  socket.onopen = () => {
    socket.send(password.value);
  };

  socket.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data);
      if (data.type === "auth") {
        status.textContent = "Подключено";
      } else if (data.type === "message") {
        output.textContent = data.message;
      } else if (data.type === "error") {
        status.textContent = data.message;
      }
    } catch (e) {}
  };

  socket.onclose = () => {
    status.textContent = "Соединение закрыто";
  };

  socket.onerror = () => {
    status.textContent = "Ошибка соединения";
  };
}

password.addEventListener("change", connect);

document.getElementById("send").onclick = async () => {
  if (!password.value) {
    status.textContent = "Сначала введи пароль";
    return;
  }

  const response = await fetch("/api/send", {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + password.value,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ message: input.value })
  });

  if (response.ok) {
    input.value = "";
    status.textContent = "Сообщение отправлено";
  } else {
    status.textContent = "Ошибка отправки: " + response.status;
  }
};

if (password.value) connect();
</script>
</body>
</html>`;

export class ChatRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sessions = new Set();
    this.env = env;
  }

  async fetch(request) {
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

          const latest = await this.ctx.storage.get("latest");
          if (latest) {
            server.send(JSON.stringify({
              type: "message",
              message: latest
            }));
          }
        } else {
          server.send(JSON.stringify({
            type: "error",
            message: "Неверный пароль"
          }));
          server.close();
        }
      }
    });

    server.addEventListener("close", () => {
      this.sessions.delete(server);
    });
    server.addEventListener("error", () => {
      this.sessions.delete(server);
    });

    return new Response(null, {
      status: 101,
      webSocket: client
    });
  }

  async publish(message) {
    await this.ctx.storage.put("latest", message);

    const data = JSON.stringify({
      type: "message",
      message
    });

    for (const socket of this.sessions) {
      try {
        socket.send(data);
      } catch (e) {
        this.sessions.delete(socket);
      }
    }

    return true;
  }

  async getLatest() {
    return await this.ctx.storage.get("latest") || "";
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/") {
      return new Response(PAGE, {
        headers: { "Content-Type": "text/html; charset=UTF-8" }
      });
    }

    if (url.pathname === "/ws") {
      const id = env.CHAT_ROOM.idFromName("main");
      const room = env.CHAT_ROOM.get(id);
      return room.fetch(request);
    }

    if (url.pathname === "/api/send" && request.method === "POST") {
      const auth = request.headers.get("Authorization");

      if (auth !== "Bearer " + env.MIRROR_PASSWORD) {
        return new Response("Unauthorized", { status: 401 });
      }

      const data = await request.json();

      if (typeof data.message !== "string") {
        return new Response("Invalid message", { status: 400 });
      }

      const id = env.CHAT_ROOM.idFromName("main");
      const room = env.CHAT_ROOM.get(id);

      await room.publish(data.message);

      return Response.json({ ok: true });
    }

    if (url.pathname === "/api/read" && request.method === "GET") {
      const auth = request.headers.get("Authorization");

      if (auth !== "Bearer " + env.MIRROR_PASSWORD) {
        return new Response("Unauthorized", { status: 401 });
      }

      const id = env.CHAT_ROOM.idFromName("main");
      const room = env.CHAT_ROOM.get(id);

      return Response.json({
        message: await room.getLatest()
      });
    }

    return new Response("Not found", { status: 404 });
  }
};