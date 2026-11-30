const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const publicDirectory = path.join(__dirname, "public");
const rooms = new Map();
const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
};
const allowedOrigins = (process.env.CORS_ORIGIN || "*").split(",").map((origin) => origin.trim());

function setCorsHeaders(request, response) {
  const origin = request.headers.origin;
  if (allowedOrigins.includes("*")) {
    response.setHeader("Access-Control-Allow-Origin", "*");
  } else if (origin && allowedOrigins.includes(origin)) {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Vary", "Origin");
  }
}

function getRoom(id) {
  let room = rooms.get(id);
  if (!room) {
    room = { members: new Map(), messages: [], nextMessageId: 1 };
    rooms.set(id, room);
  }
  return room;
}

function sendJson(response, status, data) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(data));
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > 16_384) {
        reject(new Error("Request body is too large"));
        request.destroy();
      }
    });
    request.on("end", () => {
      try {
        resolve(JSON.parse(body || "{}"));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    request.on("error", reject);
  });
}

function publish(room, message) {
  room.messages.push({ id: room.nextMessageId++, ...message });
  if (room.messages.length > 500) room.messages.splice(0, room.messages.length - 500);
}

function removeMember(roomId, peerId) {
  const room = rooms.get(roomId);
  if (!room || !room.members.delete(peerId)) return;
  publish(room, { type: "peer-left", from: peerId });
  if (room.members.size === 0) rooms.delete(roomId);
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);

  if (url.pathname.startsWith("/api/")) {
    setCorsHeaders(request, response);
    if (request.method === "OPTIONS") {
      response.writeHead(204, {
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      }).end();
      return;
    }
    try {
      if (request.method === "POST" && url.pathname === "/api/join") {
        const { roomId, peerId, name } = await readJson(request);
        if (
          typeof roomId !== "string" ||
          !/^[A-Z0-9]{4,8}$/.test(roomId) ||
          typeof peerId !== "string" ||
          peerId.length > 64 ||
          typeof name !== "string" ||
          !name.trim() ||
          name.length > 32
        ) {
          return sendJson(response, 400, { error: "Enter a valid name and group code." });
        }

        const room = getRoom(roomId);
        if (!room.members.has(peerId) && room.members.size >= 24) {
          return sendJson(response, 409, { error: "This room is full (24 people max)." });
        }
        const peers = Array.from(room.members, ([id, member]) => ({ id, name: member.name }));
        room.members.set(peerId, { name: name.trim(), lastSeen: Date.now() });
        return sendJson(response, 200, { peers, cursor: room.nextMessageId - 1 });
      }

      if (request.method === "GET" && url.pathname === "/api/poll") {
        const roomId = url.searchParams.get("room");
        const peerId = url.searchParams.get("peer");
        const after = Number(url.searchParams.get("after") || 0);
        const room = rooms.get(roomId);
        if (!room || !room.members.has(peerId)) {
          return sendJson(response, 404, { error: "You are no longer in this room." });
        }
        room.members.get(peerId).lastSeen = Date.now();
        const messages = room.messages.filter(
          (message) =>
            message.id > after &&
            (message.to === undefined || message.to === peerId || message.from === peerId),
        );
        return sendJson(response, 200, {
          messages,
          cursor: room.nextMessageId - 1,
          peers: Array.from(room.members, ([id, member]) => ({ id, name: member.name })),
        });
      }

      if (request.method === "POST" && url.pathname === "/api/signal") {
        const { roomId, peerId, to, type, payload } = await readJson(request);
        const room = rooms.get(roomId);
        if (!room || !room.members.has(peerId) || !room.members.has(to)) {
          return sendJson(response, 404, { error: "Room member not found." });
        }
        if (!["offer", "answer", "candidate"].includes(type)) {
          return sendJson(response, 400, { error: "Invalid signal type." });
        }
        publish(room, { from: peerId, to, type, payload });
        return sendJson(response, 200, { ok: true });
      }

      if (request.method === "POST" && url.pathname === "/api/leave") {
        const { roomId, peerId } = await readJson(request);
        removeMember(roomId, peerId);
        return sendJson(response, 200, { ok: true });
      }

      return sendJson(response, 404, { error: "Not found." });
    } catch (error) {
      return sendJson(response, error.message === "Invalid JSON" ? 400 : 500, {
        error: error.message,
      });
    }
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405).end();
    return;
  }
  const relativePath = decodeURIComponent(url.pathname === "/" ? "index.html" : url.pathname.slice(1));
  const filePath = path.resolve(publicDirectory, relativePath);
  if (!filePath.startsWith(publicDirectory + path.sep)) {
    response.writeHead(403).end();
    return;
  }
  fs.readFile(filePath, (error, content) => {
    if (error) {
      response.writeHead(404).end("Not found");
      return;
    }
    response.writeHead(200, {
      "Content-Type": mimeTypes[path.extname(filePath)] || "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    response.end(request.method === "HEAD" ? undefined : content);
  });
});

setInterval(() => {
  const staleBefore = Date.now() - 45_000;
  for (const [roomId, room] of rooms) {
    for (const [peerId, member] of room.members) {
      if (member.lastSeen < staleBefore) removeMember(roomId, peerId);
    }
  }
}, 15_000).unref();

const port = Number(process.env.PORT) || 3000;
server.listen(port, "0.0.0.0", () => {
  console.log(`Squadroom is running at http://localhost:${port}`);
});
