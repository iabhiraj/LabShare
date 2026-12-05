/**
 * LabShare — Classroom File Sharing Rooms
 * ─────────────────────────────────────────────────────────────────────────────
 * ARCHITECTURE NOTE
 * The original LabShare is a pure peer-to-peer tool: bytes never touch the
 * server. A classroom room needs the opposite — a student uploads classwork and
 * the teacher (and everyone else) downloads it later, possibly after the
 * uploader has closed the tab. That is only possible if the server keeps the
 * file for the lifetime of the room. So classroom rooms store files on the
 * server's local disk (no cloud service, no new npm dependency) and delete them
 * when the room is deleted, closed or expires.
 *
 * Real-time updates (members, files, notifications)  → Socket.IO (already used)
 * File bytes (upload / download)                     → plain HTTP, streamed
 *
 * SECURITY MODEL
 *  • Room code    : CLS-XXXXXX from crypto.randomInt (≈1 billion combinations)
 *  • Password     : optional, scrypt-hashed, brute-force throttled per IP+room
 *  • Member token : 192-bit random secret issued on join, required for every
 *                   upload / download-link request (Authorization header)
 *  • Downloads    : short-lived HMAC-signed URLs bound to (room, file, member);
 *                   removed / expired members cannot use them
 *  • Storage name : random id — user-supplied names never touch the filesystem
 *  • Downloads are always `attachment` + `nosniff` so an uploaded .html / .svg
 *    can never execute in the server's origin
 * ─────────────────────────────────────────────────────────────────────────────
 */
"use strict";

const crypto     = require("crypto");
const fs         = require("fs");
const fsp        = fs.promises;
const os         = require("os");
const path       = require("path");
const express    = require("express");
const rateLimit  = require("express-rate-limit");
const { Transform, pipeline } = require("stream");
const { promisify } = require("util");

const scrypt = promisify(crypto.scrypt);

// ─── Config (all overridable through environment variables) ──────────────────
const MB = 1024 * 1024;
const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);

const CFG = {
  maxFileBytes     : num(process.env.CLASSROOM_MAX_FILE_MB, 200)   * MB,
  maxRoomBytes     : num(process.env.CLASSROOM_MAX_ROOM_MB, 2048)  * MB,
  maxFilesPerRoom  : num(process.env.CLASSROOM_MAX_FILES, 300),
  maxMembers       : num(process.env.CLASSROOM_MAX_MEMBERS, 100),
  maxActiveUploads : num(process.env.CLASSROOM_MAX_ACTIVE_UPLOADS_PER_MEMBER, 6),
  idleTimeoutMs    : num(process.env.CLASSROOM_IDLE_TIMEOUT_MS, 6 * 60 * 60 * 1000),
  reconnectGraceMs : num(process.env.CLASSROOM_RECONNECT_GRACE_MS, 5 * 60 * 1000),
  staleUploadMs    : 15 * 60 * 1000,
  linkTtlMs        : 2 * 60 * 1000,
  storageDir       : process.env.LABSHARE_STORAGE_DIR || path.join(os.tmpdir(), "labshare-storage"),
  blockedExts      : new Set(
    (process.env.BLOCKED_EXTENSIONS || "exe,msi,bat,cmd,com,scr,pif")
      .split(",").map(s => s.trim().toLowerCase().replace(/^\./, "")).filter(Boolean)
  ),
  allowedExts      : process.env.CLASSROOM_ALLOWED_EXTENSIONS
    ? new Set(process.env.CLASSROOM_ALLOWED_EXTENSIONS.split(",").map(s => s.trim().toLowerCase().replace(/^\./, "")).filter(Boolean))
    : null,
};

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
const CODE_RE       = /^CLS-[A-Z2-9]{6}$/;
const SECRET        = crypto.randomBytes(32); // signs download links; resets on restart

/** @type {Map<string, any>} */
const rooms = new Map();

// ─── Small helpers ───────────────────────────────────────────────────────────
const sanitizeText = (s, max) =>
  (typeof s === "string" ? s : "").replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, max);

function normalizeCode(code) {
  return (typeof code === "string" ? code : "").trim().toUpperCase().replace(/\s+/g, "");
}

function generateRoomCode() {
  for (let i = 0; i < 20; i++) {
    let s = "";
    for (let j = 0; j < 6; j++) s += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    const code = `CLS-${s}`;
    if (!rooms.has(code)) return code;
  }
  throw new Error("Could not allocate a room code");
}

const randomId = (bytes = 12) => crypto.randomBytes(bytes).toString("hex");

function safeEqual(a, b) {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(pw, salt, 64);
  return { salt, hash };
}
async function checkPassword(pw, stored) {
  const hash = await scrypt(String(pw ?? ""), stored.salt, 64);
  return crypto.timingSafeEqual(hash, stored.hash);
}

/** Make a user-supplied file name safe for display, headers and re-download. */
function cleanFileName(raw) {
  let n = String(raw ?? "").normalize("NFC");
  n = n.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, "_");
  n = n.replace(/^\.+/, "").replace(/[. ]+$/, "").trim();
  if (!n) n = "file";
  if (n.length > 150) {
    const ext = path.extname(n).slice(0, 20);
    n = n.slice(0, 150 - ext.length) + ext;
  }
  return n;
}
const extOf = name => path.extname(name).slice(1).toLowerCase();

/**
 * Client address for throttling. Behind one trusted reverse proxy (Render, Railway,
 * Nginx) the RIGHT-most X-Forwarded-For entry is the one the proxy itself observed;
 * anything to its left is client-controlled and must not be trusted.
 */
function clientIp(socket) {
  const xff = String(socket.handshake?.headers?.["x-forwarded-for"] || "").split(",").map(s => s.trim()).filter(Boolean);
  return xff.length ? xff[xff.length - 1] : socket.handshake?.address || "unknown";
}

// ─── Brute-force throttle for password / code guessing ───────────────────────
const attempts = new Map(); // key → { count, resetAt }
const MAX_FAILS = 15, FAIL_WINDOW = 10 * 60 * 1000;
function throttled(key) {
  const a = attempts.get(key);
  if (!a) return false;
  if (Date.now() > a.resetAt) { attempts.delete(key); return false; }
  return a.count >= MAX_FAILS;
}
function recordFail(key) {
  const a = attempts.get(key);
  if (!a || Date.now() > a.resetAt) attempts.set(key, { count: 1, resetAt: Date.now() + FAIL_WINDOW });
  else a.count++;
}

// ─── Serialisation (never leaks tokens, hashes or disk paths) ────────────────
const publicMember = (room, m) => ({
  id: m.id, name: m.name, online: m.online, isCreator: m.id === room.creatorId, joinedAt: m.joinedAt,
});
const publicFile = f => ({
  id: f.id, name: f.name, size: f.size, mime: f.mime,
  uploaderId: f.uploaderId, uploaderName: f.uploaderName, uploadedAt: f.uploadedAt,
});
const limitsPayload = () => ({
  maxFileBytes: CFG.maxFileBytes, maxRoomBytes: CFG.maxRoomBytes, maxFiles: CFG.maxFilesPerRoom,
  blockedExtensions: [...CFG.blockedExts], allowedExtensions: CFG.allowedExts ? [...CFG.allowedExts] : null,
});
const snapshot = room => ({
  code: room.code, name: room.name, requiresPassword: !!room.password,
  createdAt: room.createdAt, creatorId: room.creatorId,
  members: [...room.members.values()].map(m => publicMember(room, m)),
  files  : [...room.files.values()].sort((a, b) => b.uploadedAt - a.uploadedAt).map(publicFile),
  usedBytes: room.usedBytes, limits: limitsPayload(),
});

// ─── Module entry ────────────────────────────────────────────────────────────
function initClassroom({ app, io }) {
  fs.mkdirSync(CFG.storageDir, { recursive: true });
  // Remove leftovers of a previous run (only our own CLS-* folders)
  for (const entry of fs.readdirSync(CFG.storageDir)) {
    if (entry.startsWith("CLS-")) fs.rmSync(path.join(CFG.storageDir, entry), { recursive: true, force: true });
  }

  const roomDir = code => path.join(CFG.storageDir, code);
  const touch   = room => { room.lastActivity = Date.now(); };
  const emit    = (room, ev, payload) => io.to(`cls:${room.code}`).emit(ev, payload);

  // ── Room lifecycle ─────────────────────────────────────────────────────────
  async function destroyRoom(room, reason, message) {
    if (!rooms.delete(room.code)) return;
    for (const up of room.uploads.values()) up.abort?.();
    for (const m of room.members.values()) clearTimeout(m.graceTimer);
    io.to(`cls:${room.code}`).emit("classroom:closed", { reason, message });
    io.in(`cls:${room.code}`).socketsLeave(`cls:${room.code}`);
    await fsp.rm(roomDir(room.code), { recursive: true, force: true }).catch(() => {});
    console.log(`[Classroom] ${reason} → ${room.code}`);
  }

  function removeMember(room, member, reason) {
    clearTimeout(member.graceTimer);
    room.members.delete(member.id);
    for (const up of [...room.uploads.values()]) {
      if (up.memberId !== member.id) continue;
      if (up.abort) up.abort(); else releaseUpload(room, up);
    }
    if (member.socketId) {
      const s = io.sockets.sockets.get(member.socketId);
      if (s) { s.leave(`cls:${room.code}`); if (s.data.cls?.memberId === member.id) s.data.cls = null; }
    }
    touch(room);
    emit(room, "classroom:members", {
      members: [...room.members.values()].map(m => publicMember(room, m)),
      event  : { type: reason, memberId: member.id, name: member.name },
    });
  }

  function markOffline(room, member) {
    member.online = false;
    member.socketId = null;
    emit(room, "classroom:members", {
      members: [...room.members.values()].map(m => publicMember(room, m)),
      event  : { type: "disconnected", memberId: member.id, name: member.name },
    });
    if (member.id !== room.creatorId) {
      clearTimeout(member.graceTimer);
      member.graceTimer = setTimeout(() => {
        if (!member.online && room.members.get(member.id) === member) removeMember(room, member, "left");
      }, CFG.reconnectGraceMs);
    }
  }

  function attachSocket(room, member, socket) {
    // A second tab / device taking over the same identity replaces the old socket
    if (member.socketId && member.socketId !== socket.id) {
      const old = io.sockets.sockets.get(member.socketId);
      if (old) { old.leave(`cls:${room.code}`); old.data.cls = null; old.emit("classroom:replaced"); }
    }
    clearTimeout(member.graceTimer);
    member.socketId = socket.id;
    member.online   = true;
    socket.join(`cls:${room.code}`);
    socket.data.cls = { code: room.code, memberId: member.id };
  }

  async function newMember(room, name) {
    const unique = (() => {
      const taken = new Set([...room.members.values()].map(m => m.name.toLowerCase()));
      if (!taken.has(name.toLowerCase())) return name;
      for (let i = 2; i < 1000; i++) if (!taken.has(`${name} (${i})`.toLowerCase())) return `${name} (${i})`;
      return `${name} (${randomId(2)})`;
    })();
    return {
      id: randomId(6), name: unique, token: crypto.randomBytes(24).toString("hex"),
      socketId: null, online: false, joinedAt: Date.now(), graceTimer: null,
    };
  }

  // ── Periodic sweep: idle rooms + abandoned upload slots ────────────────────
  setInterval(() => {
    const now = Date.now();
    for (const room of rooms.values()) {
      if (now - room.lastActivity > CFG.idleTimeoutMs) {
        destroyRoom(room, "expired", "This classroom expired due to inactivity.");
        continue;
      }
      for (const up of room.uploads.values()) {
        if (now - up.createdAt > CFG.staleUploadMs) up.abort?.();
      }
    }
    for (const [k, a] of attempts) if (now > a.resetAt) attempts.delete(k);
  }, 60_000).unref();

  // ── HTTP API ───────────────────────────────────────────────────────────────
  const router = express.Router();

  // Generous limit: a whole class often shares ONE public IP (school NAT).
  router.use(rateLimit({
    windowMs: 60 * 1000, max: 600, standardHeaders: true, legacyHeaders: false,
    message: { error: "Too many requests, please slow down." },
  }));

  router.get("/config", (_req, res) => res.json(limitsPayload()));

  /** Public pre-join info. Reveals no files and no member names. */
  router.get("/:code", (req, res) => {
    const code = normalizeCode(req.params.code);
    const room = CODE_RE.test(code) ? rooms.get(code) : null;
    if (!room) return res.status(404).json({ error: "Classroom not found. Check the Room ID." });
    res.json({
      code: room.code, name: room.name, requiresPassword: !!room.password,
      memberCount: [...room.members.values()].filter(m => m.online).length,
    });
  });

  /** Authenticates `Authorization: Bearer <memberId>.<token>` and loads the room. */
  function auth(req, res, next) {
    const code = normalizeCode(req.params.code);
    const room = CODE_RE.test(code) ? rooms.get(code) : null;
    if (!room) return res.status(404).json({ error: "Classroom not found or already closed." });

    const m = /^Bearer ([0-9a-f]+)\.([0-9a-f]+)$/.exec(req.headers.authorization || "");
    const member = m && room.members.get(m[1]);
    if (!member || !safeEqual(member.token, m[2]))
      return res.status(401).json({ error: "You are not a member of this classroom." });

    req.room = room; req.member = member;
    next();
  }

  // Step 1 of an upload: declare the file, get validated, receive an upload slot.
  router.post("/:code/uploads", auth, (req, res) => {
    const { room, member } = req;
    const name = cleanFileName(req.body?.name);
    const size = Number(req.body?.size);
    const mime = sanitizeText(req.body?.type, 100) || "application/octet-stream";
    const ext  = extOf(name);

    if (!Number.isInteger(size) || size <= 0)  return res.status(400).json({ error: "Empty or invalid file size." });
    if (size > CFG.maxFileBytes)               return res.status(413).json({ error: `"${name}" is too large (max ${Math.round(CFG.maxFileBytes / MB)} MB per file).` });
    if (CFG.blockedExts.has(ext))              return res.status(415).json({ error: `File type .${ext} is not allowed.` });
    if (CFG.allowedExts && !CFG.allowedExts.has(ext)) return res.status(415).json({ error: `Only these file types are allowed: ${[...CFG.allowedExts].join(", ")}.` });
    if (room.files.size + room.uploads.size >= CFG.maxFilesPerRoom) return res.status(409).json({ error: "This classroom reached its file limit." });
    if (room.usedBytes + room.reservedBytes + size > CFG.maxRoomBytes) return res.status(507).json({ error: "This classroom is out of storage space." });
    const mine = [...room.uploads.values()].filter(u => u.memberId === member.id).length;
    if (mine >= CFG.maxActiveUploads)          return res.status(429).json({ error: "Too many simultaneous uploads from your device. Wait for some to finish." });

    const id = randomId(12);
    const up = {
      id, memberId: member.id, name, size, mime, createdAt: Date.now(), started: false,
      tmpPath: path.join(roomDir(room.code), `${id}.part`),
      finalPath: path.join(roomDir(room.code), id),
      abort: null,
    };
    room.uploads.set(id, up);
    room.reservedBytes += size;
    touch(room);
    res.status(201).json({ uploadId: id, name, maxBytes: size });
  });

  function releaseUpload(room, up) {
    if (room.uploads.delete(up.id)) room.reservedBytes = Math.max(0, room.reservedBytes - up.size);
  }

  // Step 2: stream raw bytes straight to disk (no buffering, exact size enforced).
  router.put("/:code/uploads/:uploadId", auth, async (req, res) => {
    const { room, member } = req;
    const up = room.uploads.get(req.params.uploadId);
    if (!up || up.memberId !== member.id) return res.status(404).json({ error: "Upload slot not found or expired." });
    if (up.started)                       return res.status(409).json({ error: "This upload was already started." });
    const declared = req.headers["content-length"];
    if (declared !== undefined && Number(declared) !== up.size)
      { releaseUpload(room, up); return res.status(400).json({ error: "Upload size does not match what was declared." }); }

    up.started = true;
    await fsp.mkdir(roomDir(room.code), { recursive: true });

    let received = 0, over = false, finished = false;
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        received += chunk.length;
        if (received > up.size) { over = true; return cb(new Error("size-exceeded")); }
        cb(null, chunk);
      },
    });
    const out = fs.createWriteStream(up.tmpPath, { flags: "wx" });

    const cleanup = () => fsp.rm(up.tmpPath, { force: true }).catch(() => {});
    up.abort = () => { if (!finished) { req.destroy(); out.destroy(); } };

    pipeline(req, counter, out, async err => {
      finished = true;
      up.abort = null;
      if (err || received !== up.size || !rooms.has(room.code)) {
        await cleanup();
        releaseUpload(room, up);
        if (res.headersSent || res.writableEnded || req.destroyed && !over) return; // client is gone
        const status = over ? 413 : 400;
        return res.status(status).json({ error: over ? "File was larger than declared." : "Upload was interrupted." });
      }
      try {
        await fsp.rename(up.tmpPath, up.finalPath);
      } catch (e) {
        await cleanup(); releaseUpload(room, up);
        return res.status(500).json({ error: "Could not store the file." });
      }
      releaseUpload(room, up);
      const file = {
        id: up.id, name: up.name, size: up.size, mime: up.mime,
        uploaderId: member.id, uploaderName: member.name, uploadedAt: Date.now(), path: up.finalPath,
      };
      room.files.set(file.id, file);
      room.usedBytes += file.size;
      touch(room);
      emit(room, "classroom:file-added", { file: publicFile(file), usedBytes: room.usedBytes });
      console.log(`[Classroom] ${room.code} ← "${file.name}" (${file.size} B) from "${member.name}"`);
      res.status(201).json({ ok: true, file: publicFile(file) });
    });
  });

  router.delete("/:code/uploads/:uploadId", auth, (req, res) => {
    const { room, member } = req;
    const up = room.uploads.get(req.params.uploadId);
    if (up && up.memberId === member.id) {
      up.abort?.();
      fsp.rm(up.tmpPath, { force: true }).catch(() => {});
      releaseUpload(room, up);
    }
    res.json({ ok: true });
  });

  // Download step 1: authenticated member asks for a short-lived signed link.
  const sign = (code, fileId, memberId, exp) =>
    crypto.createHmac("sha256", SECRET).update(`${code}.${fileId}.${memberId}.${exp}`).digest("hex");

  router.post("/:code/files/:fileId/link", auth, (req, res) => {
    const { room, member } = req;
    const file = room.files.get(req.params.fileId);
    if (!file) return res.status(404).json({ error: "File no longer exists." });
    const exp = Date.now() + CFG.linkTtlMs;
    const sig = sign(room.code, file.id, member.id, exp);
    res.json({ url: `/api/classroom/${room.code}/files/${file.id}/download?m=${member.id}&exp=${exp}&sig=${sig}` });
  });

  // Download step 2: the browser navigates here (cannot send headers) — verify the signature.
  router.get("/:code/files/:fileId/download", (req, res) => {
    const code = normalizeCode(req.params.code);
    const room = CODE_RE.test(code) ? rooms.get(code) : null;
    const { m, exp, sig } = req.query;
    const file = room?.files.get(req.params.fileId);
    const valid =
      room && file && typeof m === "string" && typeof sig === "string" &&
      Number(exp) > Date.now() && room.members.has(m) &&
      safeEqual(sig, sign(room.code, file.id, m, String(exp)));
    if (!valid) return res.status(403).json({ error: "Download link is invalid or expired. Please try again." });

    touch(room);
    res.attachment(file.name);   // sets Content-Disposition (and a type guessed from the extension…)
    res.setHeader("Content-Type", "application/octet-stream"); // …so force a neutral type AFTER it
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.sendFile(file.path, err => {
      if (err && !res.headersSent) res.status(404).json({ error: "File could not be read." });
    });
  });

  app.use("/api/classroom", router);

  // ── Socket.IO ──────────────────────────────────────────────────────────────
  io.on("connection", socket => {
    const ack = cb => (typeof cb === "function" ? cb : () => {});

    function sessionPayload(room, member) {
      return { ok: true, me: { memberId: member.id, token: member.token }, snapshot: snapshot(room) };
    }

    socket.on("classroom:create", async (data = {}, cb) => {
      cb = ack(cb);
      try {
        const name     = sanitizeText(data.name, 40);
        const roomName = sanitizeText(data.roomName, 60);
        const password = typeof data.password === "string" ? data.password : "";
        if (!name)     return cb({ ok: false, error: "Please enter your name." });
        if (!roomName) return cb({ ok: false, error: "Please enter a room name." });
        if (password && (password.length < 4 || password.length > 64))
          return cb({ ok: false, error: "Password must be 4–64 characters (or leave it empty)." });
        if (rooms.size >= 500) return cb({ ok: false, error: "Server is busy. Try again later." });
        if (socket.data.cls) detach(socket, true);

        const room = {
          code: generateRoomCode(), name: roomName, createdAt: Date.now(), lastActivity: Date.now(),
          creatorId: null, password: password ? await hashPassword(password) : null,
          members: new Map(), files: new Map(), uploads: new Map(), usedBytes: 0, reservedBytes: 0,
        };
        const creator = await newMember(room, name);
        room.creatorId = creator.id;
        room.members.set(creator.id, creator);
        rooms.set(room.code, room);
        await fsp.mkdir(roomDir(room.code), { recursive: true });
        attachSocket(room, creator, socket);
        console.log(`[Classroom] Created ${room.code} "${roomName}" by "${creator.name}"${room.password ? " (password)" : ""}`);
        cb(sessionPayload(room, creator));
      } catch (e) {
        console.error("[Classroom] create failed", e);
        cb({ ok: false, error: "Could not create the classroom." });
      }
    });

    socket.on("classroom:join", async (data = {}, cb) => {
      cb = ack(cb);
      try {
        const code = normalizeCode(data.code);
        const name = sanitizeText(data.name, 40);
        const key  = `${clientIp(socket)}|${CODE_RE.test(code) ? code : "bad"}`;
        if (throttled(key)) return cb({ ok: false, error: "Too many failed attempts. Wait a few minutes and try again." });

        const room = CODE_RE.test(code) ? rooms.get(code) : null;
        if (!room) { recordFail(key); return cb({ ok: false, error: "Classroom not found. Check the Room ID." }); }
        if (!name) return cb({ ok: false, error: "Please enter your name before joining." });

        if (room.password) {
          if (!data.password) return cb({ ok: false, needsPassword: true, error: "This classroom needs a password." });
          if (!(await checkPassword(data.password, room.password))) {
            recordFail(key);
            return cb({ ok: false, needsPassword: true, error: "Wrong password." });
          }
        }
        attempts.delete(key); // correct password: a class sharing one IP must not lock itself out
        if (!rooms.has(code)) return cb({ ok: false, error: "Classroom was closed." });
        if (room.members.size >= CFG.maxMembers) return cb({ ok: false, error: `Classroom is full (max ${CFG.maxMembers}).` });

        // Leaving a previous classroom on this socket first (one room per socket)
        if (socket.data.cls) detach(socket, true);

        const member = await newMember(room, name);
        room.members.set(member.id, member);
        attachSocket(room, member, socket);
        touch(room);
        cb(sessionPayload(room, member));
        socket.to(`cls:${room.code}`).emit("classroom:members", {
          members: [...room.members.values()].map(m => publicMember(room, m)),
          event  : { type: "joined", memberId: member.id, name: member.name },
        });
        console.log(`[Classroom] "${member.name}" joined ${room.code} (${room.members.size} members)`);
      } catch (e) {
        console.error("[Classroom] join failed", e);
        cb({ ok: false, error: "Could not join the classroom." });
      }
    });

    /** Reconnect with a previously issued token (page refresh, Wi-Fi blip, phone sleep) */
    socket.on("classroom:rejoin", (data = {}, cb) => {
      cb = ack(cb);
      const code   = normalizeCode(data.code);
      const room   = CODE_RE.test(code) ? rooms.get(code) : null;
      const member = room?.members.get(String(data.memberId));
      if (!room)   return cb({ ok: false, gone: true, error: "This classroom was closed or expired." });
      if (!member || typeof data.token !== "string" || !safeEqual(member.token, data.token))
        return cb({ ok: false, gone: true, error: "You were removed from this classroom." });

      const wasOffline = !member.online;
      attachSocket(room, member, socket);
      touch(room);
      cb(sessionPayload(room, member));
      if (wasOffline) {
        socket.to(`cls:${room.code}`).emit("classroom:members", {
          members: [...room.members.values()].map(m => publicMember(room, m)),
          event  : { type: "reconnected", memberId: member.id, name: member.name },
        });
      }
    });

    /** Explicit leave. A creator keeps the host role (can resume with the saved token). */
    socket.on("classroom:leave", (_d, cb) => {
      cb = ack(cb);
      const info = detach(socket, true);
      cb({ ok: true, hostRetained: !!info?.isCreator });
    });

    socket.on("classroom:kick", (data = {}, cb) => {
      cb = ack(cb);
      const ctx = hostContext(socket); if (!ctx) return cb({ ok: false, error: "Only the host can remove participants." });
      const target = ctx.room.members.get(String(data.memberId));
      if (!target)                   return cb({ ok: false, error: "Participant not found." });
      if (target.id === ctx.room.creatorId) return cb({ ok: false, error: "The host cannot be removed." });
      if (target.socketId) io.to(target.socketId).emit("classroom:kicked", { message: "The host removed you from this classroom." });
      removeMember(ctx.room, target, "removed");
      cb({ ok: true });
    });

    socket.on("classroom:delete-file", async (data = {}, cb) => {
      cb = ack(cb);
      const c = socket.data.cls;
      const room = c && rooms.get(c.code);
      const file = room?.files.get(String(data.fileId));
      if (!room || !file) return cb({ ok: false, error: "File not found." });
      if (c.memberId !== room.creatorId && c.memberId !== file.uploaderId)
        return cb({ ok: false, error: "Only the host or the uploader can delete this file." });
      room.files.delete(file.id);
      room.usedBytes = Math.max(0, room.usedBytes - file.size);
      await fsp.rm(file.path, { force: true }).catch(() => {});
      touch(room);
      emit(room, "classroom:file-removed", {
        fileId: file.id, name: file.name, byId: c.memberId,
        byName: room.members.get(c.memberId)?.name, usedBytes: room.usedBytes,
      });
      cb({ ok: true });
    });

    socket.on("classroom:close", (_d, cb) => {
      cb = ack(cb);
      const ctx = hostContext(socket); if (!ctx) return cb({ ok: false, error: "Only the host can close the classroom." });
      destroyRoom(ctx.room, "closed", "The host closed this classroom. All files were deleted.");
      cb({ ok: true });
    });

    socket.on("disconnect", () => detach(socket, false));

    function hostContext(sock) {
      const c = sock.data.cls;
      const room = c && rooms.get(c.code);
      return room && room.creatorId === c.memberId ? { room, memberId: c.memberId } : null;
    }
  });

  /**
   * Detach a socket from its classroom.
   *  explicit=true  : user pressed Leave  (members are removed; the host stays offline)
   *  explicit=false : connection dropped  (member kept for a grace period)
   */
  function detach(socket, explicit) {
    const c = socket.data.cls;
    if (!c) return null;
    socket.data.cls = null;
    const room   = rooms.get(c.code);
    const member = room?.members.get(c.memberId);
    if (!room || !member || member.socketId !== socket.id) return null;
    socket.leave(`cls:${room.code}`);

    const isCreator = member.id === room.creatorId;
    if (explicit && !isCreator) removeMember(room, member, "left");
    else markOffline(room, member);
    return { isCreator };
  }

  return { rooms, config: CFG, closeAll: () => Promise.all([...rooms.values()].map(r => destroyRoom(r, "shutdown", "Server is restarting.")))};
}

module.exports = { initClassroom, cleanFileName, CFG };
