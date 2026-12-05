/**
 * SocketContext
 * ─────────────────────────────────────────────────────────────────────────────
 * Central state for:
 *  • Socket.IO connection  (presence, room lifecycle, chat, clipboard)
 *  • WebRTC peer management (offer/answer/ICE exchange + DataChannel transfer)
 *  • Optional server-relay fallback when a direct connection is impossible
 *  • Transfer progress tracking (send + receive)
 *
 * File data goes browser→browser. Only if the user opts in (or enables auto
 * fallback) and the direct path is blocked does a file pass through the server.
 *
 * ── What was wrong with the original transfer layer (all fixed here) ─────────
 *  1. ONE RTCPeerConnection PER PEER (Map keyed by peerId). Sending a 2nd file,
 *     or sending while receiving from the same device, called
 *     `makePeerConnection(peerId)` which CLOSED the existing connection. That is
 *     the "works one way, fails the other way" bug. → now one connection per
 *     transfer, keyed by `transferId`, carried in every signaling message.
 *  2. No timeout / no ICE state handling → status stuck on "Connecting…" forever
 *     when the path was blocked. → connection timeout + ICE failure detection
 *     with a human-readable reason.
 *  3. STUN only. No relay of any kind → hotspot client-isolation = dead end.
 *     → optional TURN from the server's /api/ice + explicit server-relay fallback.
 *  4. Backend URL defaulted to localhost:4000 (see config.js).
 *  5. "Done" was reported when bytes were *queued*, not when the peer had them.
 *     → receiver acknowledges; sender only reports success after the ack.
 *  6. Dropping the signaling socket threw the user out of the room and killed
 *     running transfers. → auto re-join; established DataChannels keep running.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import {
  createContext, useCallback, useContext,
  useEffect, useRef, useState,
} from "react";
import { io } from "socket.io-client";
import toast from "react-hot-toast";
import { API_BASE, SERVER_URL, isLocalHost, mixedContentProblem } from "../config.js";
import {
  DEFAULT_ICE, newCandidateStats, countCandidate, explainFailure,
} from "../utils/webrtc.js";

// ─── Context ──────────────────────────────────────────────────────────────────
const SocketContext = createContext(null);

// ─── Config ───────────────────────────────────────────────────────────────────
const CHUNK_SIZE        = 64 * 1024;          // 64 KB per DataChannel message
const HIGH_WATER        = 8 * 1024 * 1024;    // pause sending above this buffered amount
const LOW_WATER         = 1 * 1024 * 1024;    // resume below this
const CONNECT_TIMEOUT   = 20_000;             // ms to establish the DataChannel
const STALL_TIMEOUT     = 30_000;             // ms without progress during a transfer
const MAX_P2P_RECEIVE   = 1024 * 1024 * 1024; // browsers hold received chunks in RAM

const rand = () => Math.random().toString(36).slice(2, 10);

// ─── Provider ─────────────────────────────────────────────────────────────────
export function SocketProvider({ children }) {
  const socketRef = useRef(null);

  // ── UI State ──────────────────────────────────────────────────────────────
  const [socket,       setSocket]       = useState(null);
  const [connected,    setConnected]    = useState(false);
  const [connectError, setConnectError] = useState("");
  const [room,         setRoom]         = useState(null);   // { code, users }
  const [currentUser,  setCurrentUser]  = useState(null);
  const [messages,     setMessages]     = useState([]);
  const [transfers,    setTransfers]    = useState([]);     // send + receive
  const [deviceName,   setDeviceName]   = useState(detectDeviceName);
  const [theme,        setTheme]        = useState("dark");
  const [shareOrigin,  setShareOrigin]  = useState(() => window.location.origin);
  const [netInfo,      setNetInfo]      = useState(null);
  const [relayAvailable, setRelayAvailable] = useState(false);
  const [autoRelay,    setAutoRelayState]   = useState(() => localStorage.getItem("labshare.autoRelay") === "1");

  // Mutable refs — not React state (mutations shouldn't cause re-renders)
  const sessions   = useRef(new Map()); // transferId → transfer session (pc, channel, timers…)
  const pendingIce = useRef(new Map()); // transferId → candidates that arrived before the offer
  const files      = useRef(new Map()); // transferId → File (kept so we can retry via relay)
  const relayIn    = useRef(new Map()); // transferId → { relayId, token }
  const iceServers = useRef(DEFAULT_ICE);
  const hasTurn    = useRef(false);
  const lastRoom   = useRef(null);      // { code } — for auto re-join after a signaling blip
  const deviceRef  = useRef(deviceName);
  const autoRef    = useRef(autoRelay);
  const relayRef   = useRef(false);
  const wasConnected = useRef(false);

  deviceRef.current = deviceName;

  const setAutoRelay = useCallback((v) => {
    autoRef.current = v;
    setAutoRelayState(v);
    localStorage.setItem("labshare.autoRelay", v ? "1" : "0");
  }, []);

  // ── Socket setup ──────────────────────────────────────────────────────────
  useEffect(() => {
    if (mixedContentProblem()) {
      setConnectError("This page is HTTPS but VITE_SERVER_URL is http:// — browsers block that. Use an https:// server URL.");
    }

    const s = io(SERVER_URL || undefined, {
      autoConnect          : true,
      reconnectionAttempts : Infinity,   // original gave up after 5 tries
      reconnectionDelay    : 1000,
      reconnectionDelayMax : 5000,
      timeout              : 20_000,     // Render free tier can take a while to wake
    });
    socketRef.current = s;
    setSocket(s);

    s.on("connect", () => {
      setConnected(true);
      setConnectError("");
      // Came back after a drop while inside a room → get back in automatically.
      if (wasConnected.current && lastRoom.current) {
        s.emit("room:join", { code: lastRoom.current.code, deviceName: deviceRef.current.trim() || "Device" });
      }
      wasConnected.current = true;
    });

    s.on("disconnect", (reason) => {
      setConnected(false);
      if (lastRoom.current) toast("📡 Connection lost — reconnecting…", { id: "reconnect", duration: 4000 });
      if (reason === "io server disconnect") s.connect();
    });

    s.on("connect_error", (err) => {
      const target = SERVER_URL || window.location.origin;
      setConnectError(
        mixedContentProblem()
          ? "Browser blocked an http:// server from an https:// page. Use an https:// server URL."
          : `Can't reach the LabShare server (${target}). ${err?.message ? `(${err.message}) ` : ""}` +
            "Check that it is running, that this device is on the same network, and that the firewall allows it."
      );
    });

    // ── Room events ──────────────────────────────────────────────────────
    s.on("room:created", ({ code, users, currentUser: u }) => {
      lastRoom.current = { code };
      setRoom({ code, users });
      setCurrentUser(u);
      toast.success(`Room ${code} created!`);
    });

    s.on("room:joined", ({ code, users, currentUser: u }) => {
      const rejoin = lastRoom.current?.code === code && wasConnected.current;
      lastRoom.current = { code };
      setRoom({ code, users });
      setCurrentUser(u);
      toast.success(rejoin ? `Reconnected to ${code}` : `Joined room ${code}`, { id: "reconnect" });
    });

    s.on("room:error", ({ message }) => {
      toast.error(message);
      // A failed auto re-join (room is gone) → return to the home screen.
      if (lastRoom.current) {
        lastRoom.current = null;
        setRoom(null); setCurrentUser(null);
      }
    });

    s.on("room:user-joined", ({ user, users }) => {
      setRoom(r => r ? { ...r, users } : r);
      toast(`💻 ${user.deviceName} joined`, { duration: 2500 });
    });

    s.on("room:user-left", ({ userName, users }) => {
      setRoom(r => r ? { ...r, users } : r);
      toast(`👋 ${userName} left`, { duration: 2500 });
    });

    s.on("room:expired", ({ message }) => {
      lastRoom.current = null;
      setRoom(null);
      setCurrentUser(null);
      toast.error(message);
    });

    // ── Chat / clipboard ─────────────────────────────────────────────────
    s.on("chat:message", msg => setMessages(prev => [...prev, msg]));

    s.on("clipboard:received", ({ text, from }) => {
      navigator.clipboard?.writeText(text).catch(() => {});
      toast(`📋 Clipboard from ${from}`, { duration: 3000 });
    });

    // ── WebRTC signaling ─────────────────────────────────────────────────
    s.on("webrtc:offer",         handleIncomingOffer);
    s.on("webrtc:answer",        handleAnswer);
    s.on("webrtc:ice-candidate", handleIceCandidate);
    s.on("webrtc:unreachable",   ({ transferId }) => failTransfer(transferId, "unreachable"));
    s.on("transfer:done", ({ fromName, fileName }) =>
      toast.success(`✅ ${fileName} received from ${fromName}`)
    );

    // ── Server-relay fallback ────────────────────────────────────────────
    s.on("relay:incoming",  handleRelayIncoming);
    s.on("relay:ready",     handleRelayReady);
    s.on("relay:delivered", ({ transferId }) =>
      updateTransfer(transferId, { status: "done", progress: 100, speed: 0, note: "Delivered via server" }));

    // ── Server capabilities (TURN, relay) ────────────────────────────────
    fetch(`${API_BASE}/api/ice`)
      .then(r => r.json())
      .then(cfg => {
        if (Array.isArray(cfg.iceServers) && cfg.iceServers.length) iceServers.current = cfg.iceServers;
        hasTurn.current = cfg.iceServers?.some(x => [].concat(x.urls).some(u => String(u).startsWith("turn"))) ?? false;
        relayRef.current = !!cfg.relayFallback;
        setRelayAvailable(!!cfg.relayFallback);
      })
      .catch(() => {}); // fall back to public STUN

    return () => {
      s.disconnect();
      closeAllSessions();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── LAN address for QR codes / share links ───────────────────────────────
  // Opened as http://localhost:5173 → QR must carry the laptop's LAN IP instead.
  useEffect(() => {
    if (!isLocalHost(window.location.hostname)) return;
    fetch(`${API_BASE}/api/network`)
      .then(r => r.json())
      .then(info => {
        setNetInfo(info);
        if (info.preferred) {
          const port = window.location.port ? `:${window.location.port}` : "";
          setShareOrigin(`${window.location.protocol}//${info.preferred}${port}`);
        }
      })
      .catch(() => {});
  }, []);

  // ── Room actions ──────────────────────────────────────────────────────────
  const createRoom = useCallback(() => {
    if (!deviceName.trim()) { toast.error("Enter a device name first."); return; }
    socketRef.current?.emit("room:create", { deviceName: deviceName.trim() });
  }, [deviceName]);

  const joinRoom = useCallback((code) => {
    if (!deviceName.trim()) { toast.error("Enter a device name first."); return; }
    socketRef.current?.emit("room:join", { code, deviceName: deviceName.trim() });
  }, [deviceName]);

  const leaveRoom = useCallback(() => {
    lastRoom.current = null;
    socketRef.current?.emit("room:leave");
    setRoom(null);
    setCurrentUser(null);
    setMessages([]);
    setTransfers([]);
    closeAllSessions();
    files.current.clear();
  }, []);

  // ── Chat ──────────────────────────────────────────────────────────────────
  const sendMessage = useCallback((text) => {
    socketRef.current?.emit("chat:message", { text });
  }, []);

  // ── Clipboard ─────────────────────────────────────────────────────────────
  const shareClipboard = useCallback(async () => {
    try {
      const text = await navigator.clipboard.readText();
      socketRef.current?.emit("clipboard:share", { text });
      toast.success("Clipboard shared with room!");
    } catch {
      toast.error("Cannot read clipboard — grant permission first (needs HTTPS or localhost).");
    }
  }, []);

  // ══════════════════════════════════════════════════════════════════════════
  //  SENDING
  // ══════════════════════════════════════════════════════════════════════════
  const sendFileToPeer = useCallback(async (file, targetId) => {
    const socket = socketRef.current;
    if (!socket) return;

    const transferId = `t-${Date.now().toString(36)}-${rand()}`;
    const peerName   = (room?.users ?? []).find(u => u.id === targetId)?.deviceName;
    files.current.set(transferId, file);

    addTransfer({
      id: transferId, fileName: file.name, fileSize: file.size,
      progress: 0, speed: 0, status: "connecting", direction: "out",
      peerId: targetId, peerName, error: null, canRelay: false, note: "",
    });

    let pc;
    try {
      pc = new RTCPeerConnection({ iceServers: iceServers.current, iceCandidatePoolSize: 2 });
    } catch {
      failTransfer(transferId, "closed", "This browser does not support WebRTC.");
      return;
    }

    const session = {
      id: transferId, role: "send", peerId: targetId, pc, channel: null,
      stats: newCandidateStats(), timers: new Set(), finished: false,
      remoteReady: false, queuedRemote: [], outbox: [], offerSent: false, aborted: false,
    };
    sessions.current.set(transferId, session);

    const channel = pc.createDataChannel("labshare-file", { ordered: true });
    channel.binaryType = "arraybuffer";
    channel.bufferedAmountLowThreshold = LOW_WATER;
    session.channel = channel;

    watchConnection(session);
    startTimer(session, CONNECT_TIMEOUT, () => failTransfer(transferId, "timeout"));

    pc.onicecandidate = ({ candidate }) => {
      if (!candidate) return;
      countCandidate(session.stats, candidate);
      if (session.offerSent) socket.emit("webrtc:ice-candidate", { targetId, candidate, transferId });
      else session.outbox.push(candidate);           // don't let candidates overtake the offer
    };

    channel.onopen = () => {
      clearTimers(session);
      updateTransfer(transferId, { status: "sending" });
      streamFile(file, channel, session).catch(err => {
        if (!session.finished) failTransfer(transferId, "closed", err?.message || "Transfer interrupted.");
      });
    };

    channel.onmessage = ({ data }) => {
      if (typeof data !== "string") return;
      const msg = safeParse(data);
      if (msg?.type === "ack") {
        session.finished = true;
        updateTransfer(transferId, { status: "done", progress: 100, speed: 0, error: null, canRelay: false });
        socket.emit("transfer:done", { targetId, fileName: file.name });
        setTimeout(() => closeSession(transferId), 1500);
      } else if (msg?.type === "error") {
        failTransfer(transferId, "closed", msg.message || "The other device rejected the file.");
      }
    };

    channel.onclose = () => {
      if (!session.finished) failTransfer(transferId, "closed", "The connection closed before the other device confirmed receipt.");
    };

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      socket.emit("webrtc:offer", {
        targetId, transferId, offer: pc.localDescription,
        meta: { fileName: file.name, fileSize: file.size, fileType: file.type },
      });
      session.offerSent = true;
      session.outbox.forEach(candidate => socket.emit("webrtc:ice-candidate", { targetId, candidate, transferId }));
      session.outbox = [];
    } catch (err) {
      failTransfer(transferId, "closed", err?.message);
    }
  }, [room]);

  /** Read the file in chunks and push through the DataChannel with backpressure. */
  async function streamFile(file, channel, session) {
    channel.send(JSON.stringify({ type: "meta", name: file.name, size: file.size, mimeType: file.type }));

    const reader   = file.stream().getReader();
    const started  = Date.now();
    let sent = 0, lastUi = 0;
    session.reader = reader;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (session.aborted || session.finished) { reader.cancel().catch(() => {}); return; }

      for (let i = 0; i < value.byteLength; i += CHUNK_SIZE) {
        if (channel.readyState !== "open") throw new Error("Connection closed during transfer.");
        if (channel.bufferedAmount > HIGH_WATER) await waitForDrain(channel);
        channel.send(value.subarray(i, Math.min(i + CHUNK_SIZE, value.byteLength)));
        sent += Math.min(CHUNK_SIZE, value.byteLength - i);
      }

      const now = performance.now();
      if (now - lastUi > 150) {
        lastUi = now;
        resetStall(session);
        updateTransfer(session.id, {
          progress: Math.min(99, Math.round((sent / file.size) * 100)),
          speed   : sent / ((Date.now() - started) / 1000 || 0.001),
          status  : "sending",
        });
      }
    }

    // All bytes queued — tell the receiver; success is declared only on its ack.
    channel.send(JSON.stringify({ type: "done" }));
    updateTransfer(session.id, { progress: 99, speed: 0, note: "Waiting for the other device to confirm…" });
    resetStall(session);
  }

  function waitForDrain(channel) {
    return new Promise((resolve, reject) => {
      const done = () => { cleanup(); resolve(); };
      const fail = () => { cleanup(); reject(new Error("Connection closed during transfer.")); };
      const cleanup = () => {
        channel.removeEventListener("bufferedamountlow", done);
        channel.removeEventListener("close", fail);
        channel.removeEventListener("error", fail);
      };
      channel.addEventListener("bufferedamountlow", done);
      channel.addEventListener("close", fail);
      channel.addEventListener("error", fail);
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  RECEIVING / SIGNALING
  // ══════════════════════════════════════════════════════════════════════════
  async function handleIncomingOffer({ fromId, fromName, transferId, offer, meta }) {
    const socket = socketRef.current;
    if (!offer || !transferId) return;

    // Replace any stale session that used the same id (re-sent offer)
    closeSession(transferId, { keepCard: true });

    let pc;
    try { pc = new RTCPeerConnection({ iceServers: iceServers.current, iceCandidatePoolSize: 2 }); }
    catch { return; }

    const session = {
      id: transferId, role: "recv", peerId: fromId, pc, channel: null,
      stats: newCandidateStats(), timers: new Set(), finished: false, queuedRemote: [], remoteReady: false,
    };
    sessions.current.set(transferId, session);

    upsertTransfer({
      id: transferId, fileName: meta?.fileName ?? "incoming file", fileSize: meta?.fileSize ?? 0,
      progress: 0, speed: 0, status: "connecting", direction: "in",
      peerId: fromId, peerName: fromName, error: null, canRelay: false, note: "",
    });

    watchConnection(session);
    startTimer(session, CONNECT_TIMEOUT + 5000, () => failTransfer(transferId, "timeout"));

    let chunks = [], received = 0, expected = meta?.fileSize ?? 0;
    let fileMeta = { name: meta?.fileName, mimeType: meta?.fileType, size: meta?.fileSize };
    let startTime = Date.now(), lastUi = 0;

    pc.ondatachannel = ({ channel }) => {
      session.channel = channel;
      channel.binaryType = "arraybuffer";
      clearTimers(session);

      channel.onclose = () => { if (!session.finished) failTransfer(transferId, "closed", "The sender disconnected before the file was complete."); };

      channel.onmessage = ({ data }) => {
        resetStall(session);
        if (typeof data === "string") {
          const msg = safeParse(data);
          if (msg?.type === "meta") {
            fileMeta = msg; expected = msg.size; startTime = Date.now();
            if (msg.size > MAX_P2P_RECEIVE) {
              const text = `Too large to receive directly in a browser (limit ${(MAX_P2P_RECEIVE / 1024 ** 3).toFixed(0)} GB). Ask the sender to use the server relay.`;
              safeSend(channel, { type: "error", message: text });
              failTransfer(transferId, "closed", text);
              return;
            }
            updateTransfer(transferId, { fileName: msg.name, fileSize: msg.size, status: "receiving" });
          } else if (msg?.type === "done") {
            if (received !== expected) {
              const text = `Incomplete file (${received} of ${expected} bytes).`;
              safeSend(channel, { type: "error", message: text });
              return failTransfer(transferId, "closed", text);
            }
            try {
              const blob = new Blob(chunks, { type: fileMeta.mimeType || "application/octet-stream" });
              triggerDownload(blob, fileMeta.name || "received-file");
              session.finished = true;
              chunks = [];
              safeSend(channel, { type: "ack" });
              updateTransfer(transferId, { status: "done", progress: 100, speed: 0, error: null, note: "" });
              setTimeout(() => closeSession(transferId), 3000);
            } catch (err) {
              const text = "Not enough memory to assemble this file on this device.";
              safeSend(channel, { type: "error", message: text });
              failTransfer(transferId, "closed", text);
            }
          }
        } else {
          chunks.push(data);
          received += data.byteLength;
          const now = performance.now();
          if (now - lastUi > 150) {
            lastUi = now;
            updateTransfer(transferId, {
              progress: Math.min(99, Math.round((received / (expected || 1)) * 100)),
              speed   : received / ((Date.now() - startTime) / 1000 || 0.001),
              status  : "receiving",
            });
          }
        }
      };
    };

    pc.onicecandidate = ({ candidate }) => {
      if (!candidate) return;
      countCandidate(session.stats, candidate);
      socket.emit("webrtc:ice-candidate", { targetId: fromId, candidate, transferId });
    };

    try {
      await pc.setRemoteDescription(new RTCSessionDescription(offer));
      session.remoteReady = true;
      await flushRemoteCandidates(session, pendingIce.current.get(transferId));
      pendingIce.current.delete(transferId);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      socket.emit("webrtc:answer", { targetId: fromId, transferId, answer: pc.localDescription });
    } catch (err) {
      failTransfer(transferId, "closed", err?.message);
    }
  }

  async function handleAnswer({ transferId, answer }) {
    const session = sessions.current.get(transferId);
    if (!session?.pc || session.pc.signalingState === "closed") return;
    try {
      await session.pc.setRemoteDescription(new RTCSessionDescription(answer));
      session.remoteReady = true;
      await flushRemoteCandidates(session, session.queuedRemote);
      session.queuedRemote = [];
    } catch (err) {
      failTransfer(transferId, "closed", err?.message);
    }
  }

  async function handleIceCandidate({ transferId, candidate }) {
    if (!candidate) return;
    const session = sessions.current.get(transferId);
    if (!session) {                      // candidate overtook the offer → keep it
      const q = pendingIce.current.get(transferId) ?? [];
      q.push(candidate); pendingIce.current.set(transferId, q);
      return;
    }
    countCandidate(session.stats, candidate, true);
    if (!session.remoteReady) { session.queuedRemote.push(candidate); return; }
    try { await session.pc.addIceCandidate(new RTCIceCandidate(candidate)); }
    catch (err) { console.warn("ICE candidate rejected:", err); }
  }

  async function flushRemoteCandidates(session, list = []) {
    for (const c of [...list, ...session.queuedRemote.splice(0)]) {
      countCandidate(session.stats, c, true);
      try { await session.pc.addIceCandidate(new RTCIceCandidate(c)); } catch { /* stale candidate */ }
    }
  }

  // ── connection health ─────────────────────────────────────────────────────
  function watchConnection(session) {
    const { pc, id } = session;
    pc.oniceconnectionstatechange = () => {
      if (session.finished) return;
      const st = pc.iceConnectionState;
      if (st === "failed") failTransfer(id, "ice-failed");
      if (st === "disconnected") {
        // Often transient (Wi-Fi roam). Give it a few seconds before giving up.
        startTimer(session, 8000, () => {
          if (!session.finished && pc.iceConnectionState !== "connected" && pc.iceConnectionState !== "completed")
            failTransfer(id, "ice-failed");
        });
      }
    };
  }

  function startTimer(session, ms, fn) {
    const h = setTimeout(() => { session.timers.delete(h); fn(); }, ms);
    session.timers.add(h);
  }
  function clearTimers(session) { session.timers.forEach(clearTimeout); session.timers.clear(); }
  function resetStall(session) {
    clearTimers(session);
    startTimer(session, STALL_TIMEOUT, () => failTransfer(session.id, "closed", "Transfer stalled — no data for 30 seconds."));
  }

  /** Mark a transfer failed, explain why, and (if allowed) offer / start the relay fallback. */
  function failTransfer(transferId, reason, detail) {
    const session = sessions.current.get(transferId);
    if (session?.finished) return;
    const stats = session?.stats ?? newCandidateStats();
    const direction = session?.role === "recv" ? "in" : "out";
    const hasFile = files.current.has(transferId);

    const message = detail && reason === "closed"
      ? detail
      : explainFailure(reason, stats, { hasTurn: hasTurn.current, relayAvailable: relayRef.current && direction === "out" && hasFile });

    if (session) { session.finished = true; session.aborted = true; closeSession(transferId, { keepCard: true }); }

    updateTransfer(transferId, {
      status: "error", error: message, speed: 0, note: "",
      canRelay: direction === "out" && hasFile && relayRef.current,
    });

    if (direction === "out" && hasFile && relayRef.current && autoRef.current) {
      toast("📡 Direct connection blocked — sending through the server instead…", { duration: 3500 });
      sendViaRelay(transferId);
    } else {
      console.warn(`[LabShare] transfer ${transferId} failed (${reason}):`, message, stats);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SERVER-RELAY FALLBACK
  // ══════════════════════════════════════════════════════════════════════════
  const sendViaRelay = useCallback((transferId) => {
    const socket = socketRef.current;
    const file   = files.current.get(transferId);
    const t      = transfersRef.current.find(x => x.id === transferId);
    if (!socket || !file || !t) return;

    updateTransfer(transferId, { status: "connecting", error: null, canRelay: false, progress: 0, note: "Uploading to server relay…", via: "relay" });

    socket.emit("relay:offer", {
      targetId: t.peerId, transferId, fromName: deviceRef.current,
      meta: { fileName: file.name, fileSize: file.size, fileType: file.type },
    }, (res) => {
      if (!res?.ok) {
        updateTransfer(transferId, { status: "error", error: res?.error || "Server relay refused the file.", canRelay: false });
        return;
      }
      const xhr = new XMLHttpRequest();
      let started = Date.now(), stall;
      const armStall = () => { clearTimeout(stall); stall = setTimeout(() => xhr.abort(), 60_000); };
      armStall();

      xhr.open("PUT", `${API_BASE}/api/relay/${res.relayId}`);
      xhr.setRequestHeader("x-relay-token", res.uploadToken);
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.upload.onprogress = (e) => {
        armStall();
        updateTransfer(transferId, {
          status: "sending", progress: Math.min(99, Math.round((e.loaded / (e.total || file.size)) * 100)),
          speed: e.loaded / ((Date.now() - started) / 1000 || 0.001), note: "Via server relay",
        });
      };
      xhr.onload = () => {
        clearTimeout(stall);
        if (xhr.status === 201) {
          updateTransfer(transferId, { status: "waiting", progress: 100, speed: 0, note: "Uploaded — waiting for the other device to download" });
        } else {
          let msg = "Server relay upload failed.";
          try { msg = JSON.parse(xhr.responseText).error || msg; } catch { /* ignore */ }
          updateTransfer(transferId, { status: "error", error: msg });
        }
      };
      xhr.onerror = xhr.onabort = () => {
        clearTimeout(stall);
        updateTransfer(transferId, { status: "error", error: "Could not reach the server to relay the file. Check your connection and try again.", canRelay: true });
      };
      xhr.send(file);
    });
  }, []);

  function handleRelayIncoming({ relayId, transferId, fromId, fromName, meta, downloadToken }) {
    relayIn.current.set(transferId, { relayId, token: downloadToken });
    upsertTransfer({
      id: transferId, fileName: meta.name, fileSize: meta.size, progress: 0, speed: 0,
      status: "waiting", direction: "in", peerId: fromId, peerName: fromName,
      error: null, canRelay: false, note: "Incoming via server relay — waiting for upload", via: "relay",
    });
    closeSession(transferId, { keepCard: true }); // abandon the stalled direct attempt, if any
  }

  function handleRelayReady({ transferId }) {
    const info = relayIn.current.get(transferId);
    if (!info) return;
    const url = `${API_BASE}/api/relay/${info.relayId}?token=${info.token}`;
    updateTransfer(transferId, { status: "receiving", progress: 100, downloadUrl: url, note: "Download started — check your browser’s downloads" });
    const a = Object.assign(document.createElement("a"), { href: url });
    document.body.appendChild(a); a.click(); a.remove();
    // The browser owns the download from here; the server deletes the file once it has been served.
    setTimeout(() => updateTransfer(transferId, { status: "done", note: "Received via server relay" }), 1500);
  }

  // ── Theme ─────────────────────────────────────────────────────────────────
  const toggleTheme = useCallback(() => {
    setTheme(t => {
      const next = t === "dark" ? "light" : "dark";
      document.documentElement.classList.toggle("dark", next === "dark");
      return next;
    });
  }, []);

  // ── Internal helpers ──────────────────────────────────────────────────────
  const transfersRef = useRef([]);
  transfersRef.current = transfers;

  function closeSession(transferId, { keepCard = false } = {}) {
    const s = sessions.current.get(transferId);
    if (!s) return;
    s.aborted = true;
    clearTimers(s);
    try { s.reader?.cancel(); } catch { /* ignore */ }
    try { s.channel && (s.channel.onclose = null); s.channel?.close(); } catch { /* ignore */ }
    try { s.pc.close(); } catch { /* ignore */ }
    sessions.current.delete(transferId);
    if (!keepCard) pendingIce.current.delete(transferId);
  }

  function closeAllSessions() {
    [...sessions.current.keys()].forEach(id => closeSession(id));
    pendingIce.current.clear();
  }

  function addTransfer(t) {
    setTransfers(prev => [t, ...prev].slice(0, 50)); // keep latest 50
  }
  function upsertTransfer(t) {
    setTransfers(prev => prev.some(x => x.id === t.id)
      ? prev.map(x => x.id === t.id ? { ...x, ...t } : x)
      : [t, ...prev].slice(0, 50));
  }
  function updateTransfer(id, patch) {
    setTransfers(prev => prev.map(t => t.id === id ? { ...t, ...patch } : t));
  }
  const dismissTransfer = useCallback((id) => {
    closeSession(id);
    files.current.delete(id);
    setTransfers(prev => prev.filter(t => t.id !== id));
  }, []);

  // ─────────────────────────────────────────────────────────────────────────
  return (
    <SocketContext.Provider value={{
      socket, connected, connectError,
      room, currentUser, messages, transfers,
      deviceName, setDeviceName,
      theme, toggleTheme,
      shareOrigin, netInfo,
      relayAvailable, autoRelay, setAutoRelay,
      createRoom, joinRoom, leaveRoom,
      sendMessage, shareClipboard,
      sendFileToPeer, sendViaRelay, dismissTransfer,
    }}>
      {children}
    </SocketContext.Provider>
  );
}

export function useSocket() {
  const ctx = useContext(SocketContext);
  if (!ctx) throw new Error("useSocket must be used inside <SocketProvider>");
  return ctx;
}

// ── Utilities ─────────────────────────────────────────────────────────────────
function detectDeviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/i.test(ua))   return "iPhone";
  if (/iPad/i.test(ua))     return "iPad";
  if (/Android/i.test(ua))  return "Android Device";
  if (/Mac/i.test(ua))      return "MacBook";
  if (/Windows/i.test(ua))  return "Windows PC";
  if (/Linux/i.test(ua))    return "Linux Machine";
  return "Unknown Device";
}

function safeParse(s) { try { return JSON.parse(s); } catch { return null; } }
function safeSend(channel, obj) { try { if (channel.readyState === "open") channel.send(JSON.stringify(obj)); } catch { /* ignore */ } }

function triggerDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const a   = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
