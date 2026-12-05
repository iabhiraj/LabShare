/**
 * LabShare — Signaling & Room Server
 * ─────────────────────────────────────────────────────────────────────────────
 * Stack : Node.js · Express · Socket.IO
 * Role  : Room management + WebRTC offer/answer/ICE relay + chat
 *
 * Files NEVER pass through this server. The server only exchanges small JSON
 * signals so browsers can establish a direct peer-to-peer WebRTC connection.
 * All file data travels exclusively through RTCDataChannels between browsers.
 * ─────────────────────────────────────────────────────────────────────────────
 */

"use strict";

const express    = require("express");
const http       = require("http");
const { Server } = require("socket.io");
const cors       = require("cors");
const helmet     = require("helmet");
const rateLimit  = require("express-rate-limit");
const { v4: uuidv4 } = require("uuid");
const os         = require("os");
const path       = require("path");
const { buildOriginChecker }  = require("./lib/origins");
const { listLanAddresses }    = require("./lib/network");
const { initClassroom }       = require("./classroom");
const { initRelay }           = require("./relay");

// ─── Config ──────────────────────────────────────────────────────────────────
const PORT                  = process.env.PORT || 4000;
// Allowed browser origins. Supports wildcards (https://*.vercel.app). Private-LAN
// origins (192.168.x.x, 10.x.x.x, 172.16-31.x.x, localhost) are also accepted
// unless NODE_ENV=production or ALLOW_LAN_ORIGINS=false — this is what lets a
// phone open http://<laptop-ip>:5173 without CORS errors.
const ALLOW_LAN_ORIGINS     = process.env.ALLOW_LAN_ORIGINS
                                ? process.env.ALLOW_LAN_ORIGINS !== "false"
                                : process.env.NODE_ENV !== "production";
const originChecker         = buildOriginChecker(process.env.CLIENT_ORIGINS, { allowLan: ALLOW_LAN_ORIGINS });
const INACTIVITY_TIMEOUT_MS = Number(process.env.ROOM_INACTIVITY_TIMEOUT_MS) || 30 * 60 * 1000;
const ROOM_MAX_USERS        = Number(process.env.ROOM_MAX_USERS) || 20;

// ─── Express App ─────────────────────────────────────────────────────────────
const app    = express();
const server = http.createServer(app);

app.set("trust proxy", 1); // needed behind Render/Railway reverse proxy

// Security headers (relaxed for API server — no HTML served)
app.use(helmet({ contentSecurityPolicy: false }));

// CORS — only allow known frontend origins
app.use(cors({ origin: originChecker, methods: ["GET", "POST", "PUT", "DELETE"] }));
app.use(express.json({ limit: "16kb" })); // tiny payloads only; no file data

// Rate limiting on REST endpoints
app.use(
  "/api/",
  rateLimit({
    windowMs: 15 * 60 * 1000, // 15 min
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many requests, please slow down." },
    // Classroom / relay / diagnostics routes have their own limiters. A whole class
    // often shares one public IP, so the tiny global limit would lock students out.
    skip: req => /^\/(classroom|relay|network|ice)(\/|$)/.test(req.path),
  })
);

// ─── Socket.IO ───────────────────────────────────────────────────────────────
const io = new Server(server, {
  cors: { origin: originChecker, methods: ["GET", "POST"] },
  // Each signaling message is tiny JSON; 1 MB is extremely generous
  maxHttpBufferSize: 1 * 1024 * 1024,
  pingTimeout: 60_000,
  pingInterval: 25_000,
});

// ─── In-Memory Room Store ─────────────────────────────────────────────────────
/**
 * @type {Map<string, Room>}
 *
 * Room = {
 *   code         : string           — e.g. "LAB-2387"
 *   createdAt    : number           — epoch ms
 *   lastActivity : number           — epoch ms (updated on any event)
 *   users        : Map<socketId, User>
 *   messages     : ChatMessage[]
 * }
 *
 * User = { id, deviceName, joinedAt }
 * ChatMessage = { id, senderId, senderName, text, timestamp }
 */
const rooms = new Map();

// ─── Helpers ─────────────────────────────────────────────────────────────────
function generateRoomCode() {
  const num  = String(Math.floor(1000 + Math.random() * 9000));
  const code = `LAB-${num}`;
  return rooms.has(code) ? generateRoomCode() : code; // guarantee uniqueness
}

/** Strip < > to prevent trivial XSS if text ever reaches HTML context */
function sanitize(str) {
  if (typeof str !== "string") return "";
  return str.replace(/[<>]/g, "").trim();
}

function roomSnapshot(room) {
  return {
    code      : room.code,
    users     : Array.from(room.users.values()),
    userCount : room.users.size,
    createdAt : room.createdAt,
  };
}

// ─── Auto-cleanup: remove rooms idle > INACTIVITY_TIMEOUT_MS ─────────────────
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (now - room.lastActivity > INACTIVITY_TIMEOUT_MS) {
      io.to(code).emit("room:expired", {
        message: "This room expired due to inactivity (30 minutes).",
      });
      rooms.delete(code);
      console.log(`[Room] Expired → ${code}`);
    }
  }
}, 60_000); // check every minute

// ─── Feature modules ─────────────────────────────────────────────────────────
const classroom = initClassroom({ app, io });
const relay     = initRelay({ app, io, rooms, storageDir: classroom.config.storageDir });

// ─── REST Endpoints ───────────────────────────────────────────────────────────
app.get("/", (_req, res) => res.json({ service: "LabShare API", status: "ok" }));

app.get("/api/health", (_req, res) =>
  res.json({
    status    : "ok",
    uptime    : Math.floor(process.uptime()),
    rooms     : rooms.size,
    timestamp : new Date().toISOString(),
  })
);

/** Validate a room code before the socket tries to join */
app.get("/api/room/:code", (req, res) => {
  const code = req.params.code.toUpperCase();
  const room = rooms.get(code);
  if (!room) return res.status(404).json({ error: "Room not found" });
  res.json({ code: room.code, userCount: room.users.size, createdAt: room.createdAt });
});

/**
 * LAN addresses of the machine running this server. The client uses it to build
 * join links / QR codes that work from other devices (never "localhost").
 */
app.get("/api/network", (_req, res) => {
  const addresses = listLanAddresses();
  res.json({ port: Number(PORT), addresses, preferred: addresses[0]?.address ?? null });
});

/**
 * ICE servers for WebRTC. STUN is always included; add your own TURN relay with
 * TURN_URLS / TURN_USERNAME / TURN_CREDENTIAL (never hard-coded in the bundle).
 */
app.get("/api/ice", (_req, res) => {
  const iceServers = [
    { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
  ];
  if (process.env.TURN_URLS) {
    iceServers.push({
      urls      : process.env.TURN_URLS.split(",").map(s => s.trim()).filter(Boolean),
      username  : process.env.TURN_USERNAME   || undefined,
      credential: process.env.TURN_CREDENTIAL || undefined,
    });
  }
  res.set("Cache-Control", "no-store");
  res.json({ iceServers, relayFallback: relay.enabled, relayMaxFileBytes: relay.maxFileBytes });
});

// ─── Socket.IO Event Handlers ─────────────────────────────────────────────────
io.on("connection", (socket) => {
  console.log(`[Socket] + ${socket.id}`);

  /** Mutable refs for this socket's session */
  let currentRoom = null; // room code string
  let currentUser = null; // User object

  // ── room:create ────────────────────────────────────────────────────────────
  socket.on("room:create", ({ deviceName } = {}) => {
    const code = generateRoomCode();
    const user = {
      id         : socket.id,
      deviceName : sanitize(deviceName).slice(0, 40) || `Device-${socket.id.slice(0, 4)}`,
      joinedAt   : Date.now(),
    };

    rooms.set(code, {
      code,
      createdAt    : Date.now(),
      lastActivity : Date.now(),
      users        : new Map([[socket.id, user]]),
      messages     : [],
    });

    socket.join(code);
    currentRoom = code;
    currentUser = user;

    socket.emit("room:created", { ...roomSnapshot(rooms.get(code)), currentUser: user });
    console.log(`[Room] Created ${code} by "${user.deviceName}"`);
  });

  // ── room:join ──────────────────────────────────────────────────────────────
  socket.on("room:join", ({ code, deviceName } = {}) => {
    const roomCode = sanitize(code).toUpperCase();
    const room     = rooms.get(roomCode);

    if (!room)
      return socket.emit("room:error", { message: "Room not found. Check the code and try again." });

    if (room.users.size >= ROOM_MAX_USERS)
      return socket.emit("room:error", { message: `Room is full (max ${ROOM_MAX_USERS} devices).` });

    const user = {
      id         : socket.id,
      deviceName : sanitize(deviceName).slice(0, 40) || `Device-${socket.id.slice(0, 4)}`,
      joinedAt   : Date.now(),
    };

    room.users.set(socket.id, user);
    room.lastActivity = Date.now();
    socket.join(roomCode);
    currentRoom = roomCode;
    currentUser = user;

    // Tell the new joiner the full room state
    socket.emit("room:joined", { ...roomSnapshot(room), currentUser: user });

    // Tell everyone else a new user arrived
    socket.to(roomCode).emit("room:user-joined", { user, users: Array.from(room.users.values()) });

    console.log(`[Room] "${user.deviceName}" joined ${roomCode} (${room.users.size} users)`);
  });

  // ── room:leave (explicit) ──────────────────────────────────────────────────
  socket.on("room:leave", () => handleLeave());

  // ── chat:message ───────────────────────────────────────────────────────────
  socket.on("chat:message", ({ text } = {}) => {
    if (!currentRoom || !currentUser) return;
    const room = rooms.get(currentRoom);
    if (!room) return;

    const message = {
      id         : uuidv4(),
      senderId   : socket.id,
      senderName : currentUser.deviceName,
      text       : sanitize(text).slice(0, 500),
      timestamp  : Date.now(),
    };

    room.messages.push(message);
    // Cap history at 200 messages
    if (room.messages.length > 200) room.messages.shift();
    room.lastActivity = Date.now();

    io.to(currentRoom).emit("chat:message", message);
  });

  // ── clipboard:share ────────────────────────────────────────────────────────
  socket.on("clipboard:share", ({ text } = {}) => {
    if (!currentRoom || !currentUser) return;
    const room = rooms.get(currentRoom);
    if (!room) return;

    room.lastActivity = Date.now();
    socket.to(currentRoom).emit("clipboard:received", {
      text      : sanitize(text).slice(0, 20_000),
      from      : currentUser.deviceName,
      timestamp : Date.now(),
    });
  });

  // ── WebRTC signaling relay ─────────────────────────────────────────────────
  // The server is a simple relay — it never inspects offer/answer/ICE content.

  /** True only if `targetId` is a different member of the sender's own room. */
  const inSameRoom = (targetId) =>
    !!currentRoom && typeof targetId === "string" && targetId !== socket.id &&
    !!rooms.get(currentRoom)?.users.has(targetId);

  socket.on("webrtc:offer", ({ targetId, offer, meta, transferId } = {}) => {
    if (!currentRoom || !currentUser) return;
    if (!inSameRoom(targetId))
      return socket.emit("webrtc:unreachable", { targetId, transferId });
    io.to(targetId).emit("webrtc:offer", {
      fromId   : socket.id,
      fromName : currentUser.deviceName,
      transferId,            // one peer connection PER transfer (see client)
      offer,
      meta,                  // { fileName, fileSize, fileType } — metadata only
    });
  });

  socket.on("webrtc:answer", ({ targetId, answer, transferId } = {}) => {
    if (!inSameRoom(targetId)) return;
    io.to(targetId).emit("webrtc:answer", { fromId: socket.id, answer, transferId });
  });

  socket.on("webrtc:ice-candidate", ({ targetId, candidate, transferId } = {}) => {
    if (!inSameRoom(targetId)) return;
    io.to(targetId).emit("webrtc:ice-candidate", { fromId: socket.id, candidate, transferId });
  });

  /** Sender notifies receiver the transfer finished (for UI notification) */
  socket.on("transfer:done", ({ targetId, fileName } = {}) => {
    if (!inSameRoom(targetId)) return;
    io.to(targetId).emit("transfer:done", {
      fromName : currentUser?.deviceName,
      fileName,
    });
  });

  // ── disconnect ─────────────────────────────────────────────────────────────
  socket.on("disconnect", (reason) => {
    console.log(`[Socket] - ${socket.id} (${reason})`);
    handleLeave();
  });

  // ── internal helper ────────────────────────────────────────────────────────
  function handleLeave() {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room) return;

    const leaverName = currentUser?.deviceName ?? "Unknown";
    room.users.delete(socket.id);
    socket.leave(currentRoom);

    if (room.users.size === 0) {
      rooms.delete(currentRoom);
      console.log(`[Room] Deleted (empty) ${currentRoom}`);
    } else {
      room.lastActivity = Date.now();
      io.to(currentRoom).emit("room:user-left", {
        userId   : socket.id,
        userName : leaverName,
        users    : Array.from(room.users.values()),
      });
    }

    currentRoom = null;
    currentUser = null;
  }
});

// ─── Start ────────────────────────────────────────────────────────────────────
server.listen(PORT, "0.0.0.0", () => {
  const lan = listLanAddresses();
  const best = lan[0]?.address;

  console.log("\n🚀  LabShare server is running");
  console.log(`    Local   → http://localhost:${PORT}`);
  lan.forEach((a, i) =>
    console.log(`    Network → http://${a.address}:${PORT}   (${a.iface}${a.hotspot ? ", " + a.hotspot : ""}${a.virtual ? ", virtual adapter" : ""})${i === 0 ? "  ← preferred" : ""}`));
  console.log(`    Health  → http://localhost:${PORT}/api/health`);
  if (best) {
    console.log(`\n📱  Other devices on this Wi-Fi / hotspot: open  http://${best}:5173  (dev)  — NOT localhost`);
    console.log("    If it will not load: allow Node.js / port 5173 + " + PORT + " through the OS firewall (Private networks).");
  } else {
    console.log("\n⚠️   No LAN address found — this machine is not on a Wi-Fi / Ethernet / hotspot network.");
  }
  console.log(`    CORS    → ${originChecker.entries.join(", ")}${ALLOW_LAN_ORIGINS ? "  + private-LAN origins" : ""}`);
  console.log(`    Relay   → ${relay.enabled ? "enabled" : "disabled"}   Classroom storage → ${classroom.config.storageDir}\n`);
});

// Delete classroom files on shutdown (Ctrl+C / platform restarts)
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    await classroom.closeAll().catch(() => {});
    process.exit(0);
  });
}
