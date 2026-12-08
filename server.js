const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";
const PUBLIC_DIR = path.join(__dirname, "public");
const DATA_DIR = path.join(__dirname, "data", "rooms");
const MAX_ITEMS_PER_ROOM = 3000;
const HEARTBEAT_MS = 25000;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const USER_COLORS = [
  "#ef4444",
  "#2563eb",
  "#10b981",
  "#f59e0b",
  "#8b5cf6",
  "#ec4899",
  "#06b6d4",
];

fs.mkdirSync(DATA_DIR, { recursive: true });

/** @type {Map<string, { items: any[], background: any | null, clients: Map<import('ws').WebSocket, any>, saveTimer: NodeJS.Timeout | null }>} */
const rooms = new Map();

function sanitizeRoomId(raw) {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 48);
  return cleaned || "main-board";
}

function getRoomFilePath(roomId) {
  return path.join(DATA_DIR, `${roomId}.json`);
}

function loadRoom(roomId) {
  if (rooms.has(roomId)) {
    return rooms.get(roomId);
  }

  let items = [];
  let background = null;
  const filePath = getRoomFilePath(roomId);

  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (Array.isArray(parsed.items)) items = parsed.items;
      if (parsed.background && typeof parsed.background === "object") {
        background = parsed.background;
      }
    }
  } catch (err) {
    console.warn(`[room:${roomId}] Failed to load saved state:`, err.message);
  }

  const room = {
    items,
    background,
    clients: new Map(),
    saveTimer: null,
  };
  rooms.set(roomId, room);
  return room;
}

function scheduleSave(roomId, room) {
  if (room.saveTimer) clearTimeout(room.saveTimer);
  room.saveTimer = setTimeout(() => {
    room.saveTimer = null;
    const payload = JSON.stringify({
      items: room.items,
      background: room.background,
      updatedAt: Date.now(),
    });
    fs.writeFile(getRoomFilePath(roomId), payload, "utf8", (err) => {
      if (err) {
        console.warn(`[room:${roomId}] Failed to save state:`, err.message);
      }
    });
  }, 600);
}

function sendJson(ws, message) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(message));
  }
}

function broadcast(room, message, excludeWs = null) {
  const encoded = JSON.stringify(message);
  for (const client of room.clients.keys()) {
    if (client !== excludeWs && client.readyState === client.OPEN) {
      client.send(encoded);
    }
  }
}

function getPresenceList(room) {
  return Array.from(room.clients.values()).map((u) => ({
    id: u.id,
    name: u.name,
    color: u.color,
  }));
}

function broadcastPresence(room) {
  broadcast(room, {
    type: "presence:update",
    users: getPresenceList(room),
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (url.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }

  let reqPath = url.pathname === "/" ? "/index.html" : url.pathname;
  try {
    reqPath = decodeURIComponent(reqPath);
  } catch {
    res.writeHead(400);
    res.end("Bad Request");
    return;
  }

  const resolvedPath = path.resolve(PUBLIC_DIR, `.${reqPath}`);
  if (!resolvedPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  fs.readFile(resolvedPath, (err, content) => {
    if (err) {
      if (err.code === "ENOENT") {
        // Fallback to index.html for clean URLs
        fs.readFile(path.join(PUBLIC_DIR, "index.html"), (indexErr, indexContent) => {
          if (indexErr) {
            res.writeHead(404);
            res.end("Not Found");
            return;
          }
          res.writeHead(200, { "Content-Type": MIME_TYPES[".html"] });
          res.end(indexContent);
        });
        return;
      }
      res.writeHead(500);
      res.end("Internal Server Error");
      return;
    }

    const ext = path.extname(resolvedPath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    res.end(content);
  });
});

const wss = new WebSocketServer({
  server,
  maxPayload: 8 * 1024 * 1024, // 8 MB for optional background images
});

wss.on("connection", (ws, req) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const roomId = sanitizeRoomId(url.searchParams.get("room"));
  const requestedName = String(url.searchParams.get("name") || "")
    .trim()
    .slice(0, 24);

  const room = loadRoom(roomId);
  const userNumber = room.clients.size + 1;
  const user = {
    id: crypto.randomUUID(),
    name: requestedName || `Guest ${userNumber}`,
    color: USER_COLORS[(userNumber - 1) % USER_COLORS.length],
  };

  ws.isAlive = true;
  ws.on("pong", () => {
    ws.isAlive = true;
  });

  room.clients.set(ws, user);

  sendJson(ws, {
    type: "room:init",
    roomId,
    self: user,
    users: getPresenceList(room),
    items: room.items,
    background: room.background,
  });

  broadcastPresence(room);

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString("utf8"));
    } catch {
      return;
    }

    if (!msg || typeof msg.type !== "string") return;

    switch (msg.type) {
      case "cursor:move": {
        broadcast(
          room,
          {
            type: "cursor:move",
            userId: user.id,
            name: user.name,
            color: user.color,
            x: msg.x,
            y: msg.y,
          },
          ws
        );
        break;
      }

      case "user:rename": {
        const nextName = String(msg.name || "").trim().slice(0, 24);
        if (nextName) {
          user.name = nextName;
          broadcastPresence(room);
        }
        break;
      }

      case "stroke:start":
      case "stroke:point": {
        broadcast(room, { ...msg, userId: user.id }, ws);
        break;
      }

      case "stroke:end":
      case "item:add": {
        const item = msg.item;
        if (!item || typeof item !== "object" || !item.id) return;
        const normalized = { ...item, authorId: item.authorId || user.id };
        const existingIdx = room.items.findIndex((i) => i.id === normalized.id);
        if (existingIdx >= 0) {
          room.items[existingIdx] = normalized;
        } else {
          room.items.push(normalized);
          if (room.items.length > MAX_ITEMS_PER_ROOM) {
            room.items.shift();
          }
        }
        scheduleSave(roomId, room);
        broadcast(room, { type: "item:add", item: normalized, userId: user.id }, ws);
        break;
      }

      case "item:update": {
        const item = msg.item;
        if (!item || typeof item !== "object" || !item.id) return;
        const idx = room.items.findIndex((i) => i.id === item.id);
        if (idx >= 0) {
          room.items[idx] = { ...room.items[idx], ...item };
          scheduleSave(roomId, room);
          broadcast(
            room,
            { type: "item:update", item: room.items[idx], userId: user.id },
            ws
          );
        }
        break;
      }

      case "item:delete": {
        const ids = Array.isArray(msg.ids)
          ? msg.ids
          : msg.id
            ? [msg.id]
            : [];
        if (ids.length === 0) return;
        const idSet = new Set(ids);
        const before = room.items.length;
        room.items = room.items.filter((item) => !idSet.has(item.id));
        if (room.items.length !== before) {
          scheduleSave(roomId, room);
          broadcast(room, { type: "item:delete", ids, userId: user.id }, ws);
        }
        break;
      }

      case "background:set": {
        if (!msg.background || typeof msg.background.dataUrl !== "string") return;
        room.background = {
          dataUrl: msg.background.dataUrl,
          width: Number(msg.background.width) || 800,
          height: Number(msg.background.height) || 600,
          x: Number(msg.background.x) || 0,
          y: Number(msg.background.y) || 0,
        };
        scheduleSave(roomId, room);
        broadcast(
          room,
          { type: "background:set", background: room.background, userId: user.id },
          ws
        );
        break;
      }

      case "background:clear": {
        room.background = null;
        scheduleSave(roomId, room);
        broadcast(room, { type: "background:clear", userId: user.id }, ws);
        break;
      }

      case "board:clear": {
        room.items = [];
        room.background = null;
        scheduleSave(roomId, room);
        broadcast(room, { type: "board:clear", userId: user.id }, ws);
        break;
      }

      case "room:restore": {
        if (room.items.length > 0 || room.background) break;
        if (Array.isArray(msg.items)) {
          room.items = msg.items.slice(0, MAX_ITEMS_PER_ROOM);
        }
        if (msg.background && typeof msg.background.dataUrl === "string") {
          room.background = {
            dataUrl: msg.background.dataUrl,
            width: Number(msg.background.width) || 800,
            height: Number(msg.background.height) || 600,
            x: Number(msg.background.x) || 0,
            y: Number(msg.background.y) || 0,
          };
        }
        scheduleSave(roomId, room);
        broadcast(
          room,
          {
            type: "room:restored",
            items: room.items,
            background: room.background,
            userId: user.id,
          },
          ws
        );
        break;
      }
    }
  });

  ws.on("close", () => {
    room.clients.delete(ws);
    broadcast(room, { type: "cursor:leave", userId: user.id });
    broadcastPresence(room);

    if (room.clients.size === 0 && !room.saveTimer) {
      // Keep memory clean once nobody is in the room (disk file preserves state)
      rooms.delete(roomId);
    }
  });
});

// Keepalive heartbeat for free-tier cloud proxies
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, HEARTBEAT_MS);

wss.on("close", () => clearInterval(heartbeat));

server.listen(PORT, HOST, () => {
  console.log(`LiveBoard running at http://localhost:${PORT}`);
});
