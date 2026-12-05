/**
 * End-to-end server test: classroom rooms + relay fallback + signaling guards.
 * Starts the real server on a spare port and talks to it like browsers do
 * (Socket.IO for control, HTTP for bytes).     Run:  npm test --prefix server
 */
"use strict";
const { spawn } = require("child_process");
const http   = require("http");
const crypto = require("crypto");
const fs     = require("fs");
const os     = require("os");
const path   = require("path");
const assert = require("assert");
const { io: connect } = require("socket.io-client");

const PORT = 4100 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const STORAGE = fs.mkdtempSync(path.join(os.tmpdir(), "labshare-test-"));
let passed = 0, failed = 0;

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}\n      ${e.stack?.split("\n").slice(0, 3).join("\n      ")}`); }
}
const sock = (xff) => new Promise((res, rej) => {
  const s = connect(BASE, { transports: ["websocket"], forceNew: true, reconnection: false, extraHeaders: xff ? { "X-Forwarded-For": xff } : undefined });
  s.on("connect", () => res(s)); s.on("connect_error", rej);
});
const call = (s, ev, data) => new Promise(res => s.emit(ev, data, res));
const waitFor = (s, ev, pred = () => true, ms = 3000) => new Promise((res, rej) => {
  const to = setTimeout(() => rej(new Error(`timeout waiting for ${ev}`)), ms);
  const h = p => { if (pred(p)) { clearTimeout(to); s.off(ev, h); res(p); } };
  s.on(ev, h);
});
const api = (method, url, { token, body, headers = {} } = {}) =>
  fetch(BASE + url, {
    method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body && !Buffer.isBuffer(body) ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body ? (Buffer.isBuffer(body) ? body : JSON.stringify(body)) : undefined,
  });
const bearer = me => `${me.memberId}.${me.token}`;

async function upload(room, me, name, buf, type = "application/octet-stream") {
  const init = await api("POST", `/api/classroom/${room}/uploads`, { token: bearer(me), body: { name, size: buf.length, type } });
  const j = await init.json();
  if (!init.ok) return { status: init.status, ...j };
  const put = await api("PUT", `/api/classroom/${room}/uploads/${j.uploadId}`, { token: bearer(me), body: buf, headers: { "Content-Type": "application/octet-stream" } });
  return { status: put.status, ...(await put.json()), uploadId: j.uploadId };
}
async function download(room, me, fileId) {
  const l = await api("POST", `/api/classroom/${room}/files/${fileId}/link`, { token: bearer(me) });
  if (!l.ok) return { status: l.status };
  const { url } = await l.json();
  const r = await fetch(BASE + url);
  return { status: r.status, buf: Buffer.from(await r.arrayBuffer()), headers: r.headers, url };
}
const sha = b => crypto.createHash("sha256").update(b).digest("hex");

(async () => {
  const child = spawn("node", ["index.js"], {
    cwd: path.join(__dirname, ".."), stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PORT, LABSHARE_STORAGE_DIR: STORAGE, CLASSROOM_MAX_FILE_MB: "5", CLASSROOM_RECONNECT_GRACE_MS: "800", RELAY_MAX_FILE_MB: "5" },
  });
  let log = ""; child.stdout.on("data", d => log += d); child.stderr.on("data", d => log += d);
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch {} await sleep(100); }

  console.log("\nGeneral / diagnostics");
  await t("health + LAN info + ICE config endpoints respond", async () => {
    assert.equal((await api("GET", "/api/health")).status, 200);
    const net = await (await api("GET", "/api/network")).json();
    assert.ok(Array.isArray(net.addresses) && net.port === PORT);
    const ice = await (await api("GET", "/api/ice")).json();
    assert.ok(ice.iceServers[0].urls.length > 0);
  });
  await t("CORS: private-LAN origin allowed, foreign origin blocked", async () => {
    const ok  = await api("GET", "/api/health", { headers: { Origin: "http://192.168.43.7:5173" } });
    const bad = await api("GET", "/api/health", { headers: { Origin: "https://evil.example" } });
    assert.equal(ok.headers.get("access-control-allow-origin"), "http://192.168.43.7:5173");
    assert.equal(bad.headers.get("access-control-allow-origin"), null);
  });

  console.log("\nClassroom: create / join");
  const teacher = await sock(), s1 = await sock(), s2 = await sock(), s3 = await sock();
  let code, tMe, m1, m2, room;
  await t("create validates name / room name / password length", async () => {
    assert.equal((await call(teacher, "classroom:create", { name: "", roomName: "X" })).ok, false);
    assert.equal((await call(teacher, "classroom:create", { name: "T", roomName: "" })).ok, false);
    assert.equal((await call(teacher, "classroom:create", { name: "T", roomName: "X", password: "abc" })).ok, false);
  });
  await t("create returns unique CLS code, snapshot and member token", async () => {
    const r = await call(teacher, "classroom:create", { name: "Teacher", roomName: "CSE IoT Class", password: "secret1" });
    assert.ok(r.ok); code = r.snapshot.code; tMe = r.me; room = r.snapshot;
    assert.match(code, /^CLS-[A-Z2-9]{6}$/);
    assert.equal(r.snapshot.name, "CSE IoT Class");
    assert.equal(r.snapshot.requiresPassword, true);
    assert.equal(r.snapshot.members.length, 1);
    assert.equal(r.snapshot.members[0].isCreator, true);
    assert.ok(!JSON.stringify(r.snapshot).includes(r.me.token), "token must not leak in snapshot");
  });
  await t("public info reveals name + password flag but no files/members", async () => {
    const j = await (await api("GET", `/api/classroom/${code}`)).json();
    assert.equal(j.name, "CSE IoT Class"); assert.equal(j.requiresPassword, true);
    assert.equal(j.files, undefined); assert.equal(j.members, undefined);
  });
  await t("invalid room id → 404 (HTTP) and error (socket)", async () => {
    assert.equal((await api("GET", "/api/classroom/CLS-AAAAAA")).status, 404);
    assert.equal((await api("GET", "/api/classroom/garbage")).status, 404);
    const r = await call(s1, "classroom:join", { code: "CLS-AAAAAA", name: "Ann" });
    assert.equal(r.ok, false); assert.match(r.error, /not found/i);
  });
  await t("join: needs name, needs password, rejects wrong password", async () => {
    assert.equal((await call(s1, "classroom:join", { code, name: "", password: "secret1" })).ok, false);
    const np = await call(s1, "classroom:join", { code, name: "Ann" });
    assert.equal(np.ok, false); assert.equal(np.needsPassword, true);
    const wp = await call(s1, "classroom:join", { code, name: "Ann", password: "nope" });
    assert.equal(wp.ok, false); assert.match(wp.error, /wrong password/i);
  });
  await t("join: teacher is notified, snapshot lists members, duplicate names disambiguated", async () => {
    const ev = waitFor(teacher, "classroom:members", p => p.event.type === "joined");
    const r1 = await call(s1, "classroom:join", { code: code.toLowerCase(), name: "Ann", password: "secret1" });
    assert.ok(r1.ok); m1 = r1.me;
    const e = await ev; assert.equal(e.event.name, "Ann"); assert.equal(e.members.length, 2);
    const r2 = await call(s2, "classroom:join", { code, name: "Ann", password: "secret1" });
    assert.ok(r2.ok); m2 = r2.me; assert.equal(r2.snapshot.members.find(m => m.id === m2.memberId).name, "Ann (2)");
  });
  await t("brute-force: repeated wrong passwords get throttled", async () => {
    const attacker = await sock("203.0.113.50");
    let last;
    for (let i = 0; i < 18; i++) last = await call(attacker, "classroom:join", { code, name: "Eve", password: "guess" + i });
    assert.match(last.error, /too many/i);
    // ...even with the CORRECT password the attacker stays locked out, but other IPs are unaffected
    assert.match((await call(attacker, "classroom:join", { code, name: "Eve", password: "secret1" })).error, /too many/i);
    attacker.close();
  });

  console.log("\nClassroom: authorisation");
  await t("upload / link requests without a valid token are rejected", async () => {
    const init = { name: "a.pdf", size: 10, type: "application/pdf" };
    assert.equal((await api("POST", `/api/classroom/${code}/uploads`, { body: init })).status, 401);
    assert.equal((await api("POST", `/api/classroom/${code}/uploads`, { token: `${m1.memberId}.${"0".repeat(48)}`, body: init })).status, 401);
    assert.equal((await api("POST", `/api/classroom/${code}/uploads`, { token: bearer(m1), body: init })).status, 201);
  });
  await t("another room's member token cannot access this room", async () => {
    const other = await sock();
    const r = await call(other, "classroom:create", { name: "Other", roomName: "Other class" });
    assert.equal((await api("POST", `/api/classroom/${code}/uploads`, { token: bearer(r.me), body: { name: "x.txt", size: 1 } })).status, 401);
    other.close();
  });
  await t("direct download URL without a valid signature is refused", async () => {
    assert.equal((await api("GET", `/api/classroom/${code}/files/abc/download`)).status, 403);
    assert.equal((await api("GET", `/api/classroom/${code}/files/abc/download?m=${m1.memberId}&exp=${Date.now() + 9999}&sig=${"a".repeat(64)}`)).status, 403);
  });

  console.log("\nClassroom: concurrent uploads + downloads");
  const files = {};
  await t("3 students upload 3 files each AT THE SAME TIME; everyone is notified", async () => {
    const jobs = [];
    const added = []; teacher.on("classroom:file-added", p => added.push(p.file));
    for (const [who, me] of [["teacher", tMe], ["ann", m1], ["ann2", m2]]) {
      for (let i = 0; i < 3; i++) {
        const buf = crypto.randomBytes(200_000 + i * 700_000 + (who === "ann" ? 13 : 0));
        const name = `${who}-report-${i}.${["pdf", "pptx", "zip"][i]}`;
        files[name] = { buf, me };
        jobs.push(upload(code, me, name, buf).then(r => ({ name, r })));
      }
    }
    const results = await Promise.all(jobs);
    for (const { name, r } of results) { assert.equal(r.status, 201, `${name}: ${JSON.stringify(r)}`); files[name].id = r.file.id; }
    await sleep(200);
    assert.equal(added.length, 9);
    assert.ok(added.every(f => f.uploaderName && f.uploadedAt && f.size > 0 && f.name));
  });
  await t("every member can download every file; bytes are identical", async () => {
    for (const [name, f] of Object.entries(files)) {
      for (const me of [tMe, m1, m2]) {
        const d = await download(code, me, f.id);
        assert.equal(d.status, 200, name);
        assert.equal(sha(d.buf), sha(f.buf), `${name} corrupted`);
      }
    }
  });
  await t("downloads are forced attachments, never rendered by the browser", async () => {
    const [name, f] = Object.entries(files)[0];
    const d = await download(code, tMe, f.id);
    assert.match(d.headers.get("content-disposition"), /^attachment/);
    assert.equal(d.headers.get("content-type"), "application/octet-stream");
    assert.equal(d.headers.get("x-content-type-options"), "nosniff");
  });
  await t("snapshot shows files and storage usage to a rejoining member", async () => {
    const tmp = await sock();
    const r = await call(tmp, "classroom:rejoin", { code, memberId: m2.memberId, token: m2.token });
    assert.ok(r.ok); assert.equal(r.snapshot.files.length, 9); assert.ok(r.snapshot.usedBytes > 0);
    assert.ok(r.snapshot.files.every(f => !("path" in f)));
    tmp.close();
  });

  console.log("\nClassroom: validation");
  await t("blocked extension, oversize, empty file, bad size are rejected before any bytes are sent", async () => {
    assert.equal((await upload(code, m1, "virus.exe", Buffer.from("MZ"))).status, 415);
    assert.equal((await upload(code, m1, "big.zip", Buffer.alloc(5 * 1024 * 1024 + 1))).status, 413);
    assert.equal((await api("POST", `/api/classroom/${code}/uploads`, { token: bearer(m1), body: { name: "e.txt", size: 0 } })).status, 400);
    assert.equal((await api("POST", `/api/classroom/${code}/uploads`, { token: bearer(m1), body: { name: "e.txt", size: "abc" } })).status, 400);
  });
  await t("path-traversal / control characters in file names are neutralised", async () => {
    const r = await upload(code, m1, "../../etc/pass\u0000wd<script>.txt", Buffer.from("hello"));
    assert.equal(r.status, 201);
    assert.ok(!/[\\/<>\u0000]/.test(r.file.name), r.file.name);
    const d = await download(code, m1, r.file.id); assert.equal(d.buf.toString(), "hello");
  });
  await t("declared size must match actual bytes", async () => {
    const init = await (await api("POST", `/api/classroom/${code}/uploads`, { token: bearer(m1), body: { name: "m.txt", size: 100 } })).json();
    const put = await api("PUT", `/api/classroom/${code}/uploads/${init.uploadId}`, { token: bearer(m1), body: Buffer.alloc(50), headers: { "Content-Type": "application/octet-stream" } });
    assert.equal(put.status, 400);
  });
  await t("aborted upload leaves no partial file and releases its storage reservation", async () => {
    const init = await (await api("POST", `/api/classroom/${code}/uploads`, { token: bearer(m1), body: { name: "abort.zip", size: 3_000_000 } })).json();
    await new Promise(res => {
      const req = http.request(`${BASE}/api/classroom/${code}/uploads/${init.uploadId}`, { method: "PUT", headers: { Authorization: `Bearer ${bearer(m1)}`, "Content-Length": 3_000_000, "Content-Type": "application/octet-stream" } });
      req.on("error", () => {}); req.write(Buffer.alloc(500_000));
      setTimeout(() => { req.destroy(); res(); }, 150);
    });
    await sleep(400);
    const left = fs.readdirSync(path.join(STORAGE, code)).filter(f => f.endsWith(".part"));
    assert.deepEqual(left, [], "partial files left on disk");
  });
  await t("a member cannot hijack another member's upload slot", async () => {
    const init = await (await api("POST", `/api/classroom/${code}/uploads`, { token: bearer(m1), body: { name: "mine.txt", size: 5 } })).json();
    const put = await api("PUT", `/api/classroom/${code}/uploads/${init.uploadId}`, { token: bearer(m2), body: Buffer.from("12345"), headers: { "Content-Type": "application/octet-stream" } });
    assert.equal(put.status, 404);
  });

  console.log("\nClassroom: moderation");
  await t("only the host can remove participants; the host cannot be removed", async () => {
    assert.equal((await call(s1, "classroom:kick", { memberId: m2.memberId })).ok, false);
    assert.equal((await call(teacher, "classroom:kick", { memberId: tMe.memberId })).ok, false);
  });
  await t("host removes a participant: they are notified, lose all access, old links die", async () => {
    const some = Object.values(files)[0];
    const link = (await download(code, m2, some.id)).url;
    assert.ok((await call(s2, "classroom:rejoin", { code, memberId: m2.memberId, token: m2.token })).ok); // s2 had been replaced by an earlier test socket
    const kicked = waitFor(s2, "classroom:kicked"); const left = waitFor(teacher, "classroom:members", p => p.event.type === "removed");
    assert.ok((await call(teacher, "classroom:kick", { memberId: m2.memberId })).ok);
    await kicked; const ev = await left; assert.equal(ev.members.length, 2);
    assert.equal((await api("POST", `/api/classroom/${code}/files/${some.id}/link`, { token: bearer(m2) })).status, 401);
    assert.equal((await api("GET", link)).status, 403);
    assert.equal((await call(s2, "classroom:rejoin", { code, memberId: m2.memberId, token: m2.token })).ok, false);
  });
  await t("delete: host can delete any file, uploader own file, others cannot", async () => {
    const ann = Object.entries(files).find(([n]) => n.startsWith("ann-"))[1];
    const tch = Object.entries(files).find(([n]) => n.startsWith("teacher-"))[1];
    assert.equal((await call(s1, "classroom:delete-file", { fileId: tch.id })).ok, false);
    const removed = waitFor(s1, "classroom:file-removed", p => p.fileId === ann.id);
    assert.ok((await call(teacher, "classroom:delete-file", { fileId: ann.id })).ok);
    assert.equal((await removed).fileId, ann.id);
    assert.equal((await api("POST", `/api/classroom/${code}/files/${ann.id}/link`, { token: bearer(m1) })).status, 404);
    const mine = await upload(code, m1, "oops.txt", Buffer.from("x"));
    assert.ok((await call(s1, "classroom:delete-file", { fileId: mine.file.id })).ok);
    assert.equal(fs.readdirSync(path.join(STORAGE, code)).filter(f => f === mine.file.id).length, 0, "file still on disk");
  });

  console.log("\nClassroom: disconnects");
  await t("unexpected disconnect → 'disconnected' event; rejoin with token → 'reconnected', same identity", async () => {
    const down = waitFor(teacher, "classroom:members", p => p.event.type === "disconnected" && p.event.memberId === m1.memberId);
    s1.close(); const d = await down;
    assert.equal(d.members.find(m => m.id === m1.memberId).online, false);
    const back = waitFor(teacher, "classroom:members", p => p.event.type === "reconnected");
    const s1b = await sock();
    const r = await call(s1b, "classroom:rejoin", { code, memberId: m1.memberId, token: m1.token });
    assert.ok(r.ok); await back;
    assert.equal(r.snapshot.members.find(m => m.id === m1.memberId).online, true);
    s1b.close();
  });
  await t("participant that never comes back is removed after the grace period", async () => {
    const gone = await waitFor(teacher, "classroom:members", p => p.event.type === "left" && p.event.memberId === m1.memberId, 4000);
    assert.equal(gone.members.length, 1);
  });
  await t("host dropping offline keeps the room and host rights", async () => {
    const t2 = await sock();
    teacher.close(); await sleep(1200);
    const r = await call(t2, "classroom:rejoin", { code, memberId: tMe.memberId, token: tMe.token });
    assert.ok(r.ok); assert.equal(r.snapshot.creatorId, tMe.memberId);
    teacher.removeAllListeners(); Object.assign(teacher, t2); // reuse below
    var host = t2;
    // close
    const s4 = await sock(); const j = await call(s4, "classroom:join", { code, name: "Zed", password: "secret1" });
    const closed = waitFor(s4, "classroom:closed");
    assert.equal((await call(s4, "classroom:close", {})).ok, false, "non-host must not close");
    assert.ok((await call(host, "classroom:close", {})).ok);
    assert.match((await closed).message, /closed/i);
    await sleep(300);
    assert.equal((await api("GET", `/api/classroom/${code}`)).status, 404);
    assert.equal(fs.existsSync(path.join(STORAGE, code)), false, "files must be deleted with the room");
    assert.equal((await api("POST", `/api/classroom/${code}/uploads`, { token: bearer(tMe), body: { name: "a.txt", size: 1 } })).status, 404);
    s4.close(); host.close();
  });

  console.log("\nRelay fallback + signaling guards (legacy LabShare rooms)");
  const A = await sock(), B = await sock(), C = await sock();
  let legacyB;
  await t("legacy rooms still work; webrtc signaling is blocked across rooms", async () => {
    const a = new Promise(r => A.once("room:created", r)); A.emit("room:create", { deviceName: "Windows PC" });
    const rc = (await a).code;
    const b = new Promise(r => B.once("room:joined", r)); B.emit("room:join", { code: rc, deviceName: "Phone" });
    legacyB = (await b).currentUser;
    const c = new Promise(r => C.once("room:created", r)); C.emit("room:create", { deviceName: "Outsider" });
    const cu = (await c).currentUser;
    const unreachable = waitFor(A, "webrtc:unreachable");
    A.emit("webrtc:offer", { targetId: cu.id, offer: {}, transferId: "x" });
    await unreachable;
    let leaked = false; C.on("webrtc:offer", () => leaked = true); await sleep(200); assert.equal(leaked, false);
  });
  await t("relay: sender → server → receiver, delivered once, then deleted", async () => {
    const payload = crypto.randomBytes(1_234_567);
    const incoming = waitFor(B, "relay:incoming");
    const o = await call(A, "relay:offer", { targetId: legacyB.id, transferId: "t1", meta: { fileName: "lab.pdf", fileSize: payload.length, fileType: "application/pdf" } });
    assert.ok(o.ok); const inc = await incoming;
    assert.equal(inc.meta.name, "lab.pdf");
    const ready = waitFor(B, "relay:ready");
    assert.equal((await fetch(`${BASE}/api/relay/${o.relayId}`, { method: "PUT", headers: { "x-relay-token": "wrong" }, body: payload })).status, 404);
    assert.equal((await fetch(`${BASE}/api/relay/${o.relayId}`, { method: "PUT", headers: { "x-relay-token": o.uploadToken }, body: payload })).status, 201);
    await ready;
    assert.equal((await fetch(`${BASE}/api/relay/${o.relayId}?token=bad`)).status, 404);
    const delivered = waitFor(A, "relay:delivered");
    const got = await fetch(`${BASE}/api/relay/${o.relayId}?token=${inc.downloadToken}`);
    assert.equal(got.status, 200);
    assert.equal(sha(Buffer.from(await got.arrayBuffer())), sha(payload));
    await delivered;
    assert.equal((await fetch(`${BASE}/api/relay/${o.relayId}?token=${inc.downloadToken}`)).status, 404, "must be one-time");
  });
  await t("relay refuses unknown targets, other rooms and oversize files", async () => {
    assert.equal((await call(A, "relay:offer", { targetId: "nope", meta: { fileName: "a", fileSize: 5 } })).ok, false);
    assert.equal((await call(A, "relay:offer", { targetId: C.id, meta: { fileName: "a", fileSize: 5 } })).ok, false);
    assert.equal((await call(A, "relay:offer", { targetId: legacyB.id, meta: { fileName: "a", fileSize: 6 * 1024 * 1024 } })).ok, false);
  });

  [A, B, C, s1, s2, s3].forEach(s => s.close());
  child.kill("SIGTERM");
  await sleep(300);
  fs.rmSync(STORAGE, { recursive: true, force: true });
  console.log(`\n${failed ? "❌" : "✅"} ${passed} passed, ${failed} failed\n`);
  if (failed) console.log("--- server log ---\n" + log.slice(-2500));
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
