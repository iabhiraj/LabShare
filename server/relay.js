/**
 * LabShare — Server-relay fallback for one-to-one transfers
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY: direct browser-to-browser (WebRTC) transfers cannot succeed on every
 * network. Phone hotspots frequently enable "client isolation", and browsers
 * hide LAN addresses behind mDNS names that some hotspots never resolve. When
 * ICE fails there is no path between the two devices, and a STUN-only setup
 * (what the app had) just sits on "Connecting…" forever.
 *
 * This module is the *opt-in* fallback: the sender uploads to this server, the
 * receiver downloads from it, and the temporary file is deleted right after the
 * first complete download (or after RELAY_TTL_MS). When the server runs on the
 * teacher's laptop / LAN, "relay" is simply a LAN transfer through the laptop.
 *
 * Access control: a transfer is only created between two sockets that are in
 * the same LabShare room; the sender gets a secret upload token, the receiver a
 * different secret download token, both delivered over the authenticated socket.
 * ─────────────────────────────────────────────────────────────────────────────
 */
"use strict";

const crypto = require("crypto");
const fs     = require("fs");
const fsp    = fs.promises;
const path   = require("path");
const express   = require("express");
const rateLimit = require("express-rate-limit");
const { Transform, pipeline } = require("stream");

const MB = 1024 * 1024;
const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);

function initRelay({ app, io, rooms, storageDir }) {
  const ENABLED   = String(process.env.RELAY_FALLBACK ?? "true").toLowerCase() !== "false";
  const MAX_FILE  = num(process.env.RELAY_MAX_FILE_MB, 200) * MB;
  const MAX_TOTAL = num(process.env.RELAY_MAX_TOTAL_MB, 1024) * MB;
  const TTL_MS    = num(process.env.RELAY_TTL_MS, 15 * 60 * 1000);
  const dir       = path.join(storageDir, "relay");

  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });

  /** @type {Map<string, any>} */
  const transfers = new Map();
  let reserved = 0;

  const rid  = () => crypto.randomBytes(16).toString("hex");
  const same = (a, b) => { const A = Buffer.from(String(a)), B = Buffer.from(String(b)); return A.length === B.length && crypto.timingSafeEqual(A, B); };

  function drop(t) {
    if (!transfers.delete(t.id)) return;
    reserved = Math.max(0, reserved - t.size);
    t.abort?.();
    fsp.rm(t.path, { force: true }).catch(() => {});
  }

  setInterval(() => {
    const now = Date.now();
    for (const t of transfers.values()) if (now - t.createdAt > TTL_MS) drop(t);
  }, 30_000).unref();

  const roomOf = socketId => {
    for (const room of rooms.values()) if (room.users.has(socketId)) return room.code;
    return null;
  };

  // ── Socket: sender asks for a relay slot ────────────────────────────────
  io.on("connection", socket => {
    socket.on("relay:offer", (data = {}, cb) => {
      cb = typeof cb === "function" ? cb : () => {};
      if (!ENABLED) return cb({ ok: false, error: "Server relay is disabled on this server." });

      const code = roomOf(socket.id);
      const targetId = String(data.targetId || "");
      if (!code || roomOf(targetId) !== code) return cb({ ok: false, error: "That device is no longer in your room." });

      const size = Number(data.meta?.fileSize);
      const name = String(data.meta?.fileName ?? "file").replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, "_").slice(0, 150) || "file";
      if (!Number.isInteger(size) || size <= 0) return cb({ ok: false, error: "Empty or invalid file." });
      if (size > MAX_FILE)                      return cb({ ok: false, error: `Too large for server relay (max ${Math.round(MAX_FILE / MB)} MB).` });
      if (reserved + size > MAX_TOTAL)          return cb({ ok: false, error: "Server relay is busy. Try again in a minute." });

      const id = rid();
      const t = {
        id, from: socket.id, to: targetId, name, size, mime: String(data.meta?.fileType || "application/octet-stream").slice(0, 100),
        uploadToken: rid(), downloadToken: rid(), transferId: String(data.transferId || "").slice(0, 80),
        path: path.join(dir, id), createdAt: Date.now(), ready: false, started: false, abort: null,
      };
      transfers.set(id, t);
      reserved += size;

      io.to(targetId).emit("relay:incoming", {
        relayId: id, transferId: t.transferId, fromId: socket.id,
        fromName: data.fromName ? String(data.fromName).slice(0, 40) : undefined,
        meta: { name, size, mime: t.mime }, downloadToken: t.downloadToken,
      });
      cb({ ok: true, relayId: id, uploadToken: t.uploadToken, maxBytes: size });
    });

    socket.on("disconnect", () => {
      // Sender vanished mid-upload → free the slot; completed files stay until downloaded/TTL.
      for (const t of transfers.values()) if (t.from === socket.id && !t.ready) drop(t);
    });
  });

  // ── HTTP ────────────────────────────────────────────────────────────────
  const router = express.Router();
  router.use(rateLimit({ windowMs: 60 * 1000, max: 600, standardHeaders: true, legacyHeaders: false, message: { error: "Too many requests." } }));

  router.put("/:id", async (req, res) => {
    const t = transfers.get(req.params.id);
    if (!t || !same(t.uploadToken, req.headers["x-relay-token"] || ""))
      return res.status(404).json({ error: "Relay slot not found or expired." });
    if (t.started) return res.status(409).json({ error: "Already uploading." });
    if (req.headers["content-length"] !== undefined && Number(req.headers["content-length"]) !== t.size)
      return res.status(400).json({ error: "Upload size does not match what was declared." });
    t.started = true;

    let received = 0, over = false, done = false;
    const counter = new Transform({
      transform(chunk, _e, cb) { received += chunk.length; if (received > t.size) { over = true; return cb(new Error("size")); } cb(null, chunk); },
    });
    const out = fs.createWriteStream(t.path, { flags: "wx" });
    t.abort = () => { if (!done) { req.destroy(); out.destroy(); } };

    pipeline(req, counter, out, err => {
      done = true; t.abort = null;
      if (err || received !== t.size) {
        drop(t);
        if (!res.headersSent && !req.destroyed) res.status(over ? 413 : 400).json({ error: "Upload interrupted." });
        return;
      }
      t.ready = true;
      io.to(t.to).emit("relay:ready", { relayId: t.id, transferId: t.transferId });
      res.status(201).json({ ok: true });
    });
  });

  router.get("/:id", (req, res) => {
    const t = transfers.get(req.params.id);
    if (!t || !t.ready || !same(t.downloadToken, req.query.token || ""))
      return res.status(404).json({ error: "File is no longer available." });

    res.attachment(t.name);
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Length", t.size);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const stream = fs.createReadStream(t.path);
    stream.on("error", () => res.destroy());
    res.on("finish", () => {
      io.to(t.from).emit("relay:delivered", { transferId: t.transferId });
      drop(t); // one-time delivery
    });
    stream.pipe(res);
  });

  app.use("/api/relay", router);
  return { enabled: ENABLED, maxFileBytes: MAX_FILE };
}

module.exports = { initRelay };
