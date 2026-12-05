/**
 * ClassroomContext
 * ─────────────────────────────────────────────────────────────────────────────
 * State + actions for Classroom File Sharing Rooms. Re-uses the Socket.IO
 * connection owned by SocketContext (no second connection).
 *
 *   control / live updates  → Socket.IO  (classroom:* events, acks)
 *   file bytes              → HTTP       (XHR PUT for progress, signed GET to download)
 *
 * The member token returned on join is the only credential; it is kept in
 * localStorage so a page refresh, phone sleep or Wi-Fi blip resumes the same
 * identity (and the host keeps host rights).
 * ─────────────────────────────────────────────────────────────────────────────
 */
import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
} from "react";
import toast from "react-hot-toast";
import { useSocket } from "./SocketContext.jsx";
import { API_BASE } from "../config.js";

const ClassroomContext = createContext(null);

const SESSION_KEY = "labshare.classroom.session";
const NAME_KEY    = "labshare.classroom.name";
const MAX_PARALLEL_UPLOADS = 3;
const STALL_MS = 60_000;

const readJSON = (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } };
const uid = () => `u-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export function ClassroomProvider({ children }) {
  const { socket, connected } = useSocket();

  const [status,  setStatus]  = useState(() => (readJSON(SESSION_KEY)?.active ? "reconnecting" : "idle")); // idle | reconnecting | in-room
  const [room,    setRoom]    = useState(null);      // server snapshot
  const [me,      setMe]      = useState(null);      // { memberId, token }
  const [uploads, setUploads] = useState([]);
  const [saved,   setSaved]   = useState(() => readJSON(SESSION_KEY)); // resumable session (host who left)
  const [userName, setUserNameState] = useState(() => localStorage.getItem(NAME_KEY) || "");

  const meRef      = useRef(null);
  const roomRef    = useRef(null);
  const uploadMap  = useRef(new Map());   // id → { file, xhr, slotId }
  const queue      = useRef([]);
  const active     = useRef(0);
  meRef.current = me; roomRef.current = room;

  const setUserName = useCallback((n) => { setUserNameState(n); localStorage.setItem(NAME_KEY, n); }, []);

  // ── persistence ───────────────────────────────────────────────────────────
  const persist = useCallback((snapshot, identity, name, isActive = true) => {
    const s = { code: snapshot.code, name: snapshot.name, memberId: identity.memberId, token: identity.token, userName: name, active: isActive };
    localStorage.setItem(SESSION_KEY, JSON.stringify(s));
    setSaved(s);
  }, []);
  const clearSession = useCallback(() => { localStorage.removeItem(SESSION_KEY); setSaved(null); }, []);

  const enter = useCallback((res, name) => {
    setRoom(res.snapshot); setMe(res.me); setStatus("in-room");
    persist(res.snapshot, res.me, name);
  }, [persist]);

  const reset = useCallback(() => {
    uploadMap.current.forEach(u => u.xhr?.abort());
    uploadMap.current.clear(); queue.current = []; active.current = 0;
    setRoom(null); setMe(null); setUploads([]); setStatus("idle");
  }, []);

  // ── socket listeners ──────────────────────────────────────────────────────
  useEffect(() => {
    if (!socket) return;

    const onMembers = ({ members, event }) => {
      setRoom(r => r ? { ...r, members } : r);
      if (!event || event.memberId === meRef.current?.memberId) return;
      const msg = {
        joined      : `👋 ${event.name} joined`,
        left        : `🚪 ${event.name} left`,
        disconnected: `📡 ${event.name} disconnected`,
        reconnected : `✅ ${event.name} is back`,
        removed     : `⛔ ${event.name} was removed`,
      }[event.type];
      if (msg) toast(msg, { duration: 2500 });
    };

    const onFileAdded = ({ file, usedBytes }) => {
      setRoom(r => r ? { ...r, files: [file, ...r.files.filter(f => f.id !== file.id)], usedBytes } : r);
      if (file.uploaderId !== meRef.current?.memberId)
        toast(`📎 ${file.uploaderName} shared “${file.name}”`, { duration: 4000 });
    };

    const onFileRemoved = ({ fileId, name, byId, byName, usedBytes }) => {
      setRoom(r => r ? { ...r, files: r.files.filter(f => f.id !== fileId), usedBytes } : r);
      if (byId !== meRef.current?.memberId) toast(`🗑️ ${byName ?? "Someone"} deleted “${name}”`, { duration: 3000 });
    };

    const onClosed = ({ message }) => {
      toast.error(message || "This classroom was closed.", { duration: 6000 });
      clearSession(); reset();
    };
    const onKicked = ({ message }) => {
      toast.error(message || "You were removed from this classroom.", { duration: 6000 });
      clearSession(); reset();
    };
    const onReplaced = () => {
      toast("This classroom was opened in another tab — this tab is now inactive.", { duration: 6000 });
      reset();
    };

    socket.on("classroom:members",      onMembers);
    socket.on("classroom:file-added",   onFileAdded);
    socket.on("classroom:file-removed", onFileRemoved);
    socket.on("classroom:closed",       onClosed);
    socket.on("classroom:kicked",       onKicked);
    socket.on("classroom:replaced",     onReplaced);
    return () => {
      socket.off("classroom:members",      onMembers);
      socket.off("classroom:file-added",   onFileAdded);
      socket.off("classroom:file-removed", onFileRemoved);
      socket.off("classroom:closed",       onClosed);
      socket.off("classroom:kicked",       onKicked);
      socket.off("classroom:replaced",     onReplaced);
    };
  }, [socket, clearSession, reset]);

  // ── (re)join automatically whenever the socket (re)connects ───────────────
  useEffect(() => {
    if (!socket || !connected) return;
    const s = readJSON(SESSION_KEY);
    if (!s?.active) return;
    const wasIn = !!roomRef.current;
    if (!wasIn) setStatus("reconnecting");
    socket.emit("classroom:rejoin", { code: s.code, memberId: s.memberId, token: s.token }, (res) => {
      if (res?.ok) {
        setRoom(res.snapshot); setMe(res.me); setStatus("in-room");
        persist(res.snapshot, res.me, s.userName);
        if (wasIn) toast.success("Reconnected to classroom", { id: "cls-reconnect" });
      } else if (res?.gone) {
        toast.error(res.error || "This classroom is no longer available.");
        clearSession(); reset();
      } else {
        setStatus(roomRef.current ? "in-room" : "idle");
      }
    });
  }, [socket, connected]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!connected && roomRef.current) toast("📡 Connection lost — reconnecting to classroom…", { id: "cls-reconnect", duration: 5000 });
  }, [connected]);

  // ── room actions ──────────────────────────────────────────────────────────
  const emitAck = useCallback((ev, data) => new Promise(resolve => {
    if (!socket?.connected) return resolve({ ok: false, error: "Not connected to the server yet. Wait a moment and try again." });
    const t = setTimeout(() => resolve({ ok: false, error: "The server did not respond. Check your connection." }), 15000);
    socket.emit(ev, data, (res) => { clearTimeout(t); resolve(res ?? { ok: false, error: "No response from server." }); });
  }), [socket]);

  const createClassroom = useCallback(async ({ name, roomName, password }) => {
    const res = await emitAck("classroom:create", { name, roomName, password });
    if (res.ok) { setUserName(name); enter(res, name); toast.success(`Classroom ${res.snapshot.code} created`); }
    return res;
  }, [emitAck, enter, setUserName]);

  const joinClassroom = useCallback(async ({ code, name, password }) => {
    const res = await emitAck("classroom:join", { code, name, password });
    if (res.ok) { setUserName(name); enter(res, name); toast.success(`Joined “${res.snapshot.name}”`); }
    return res;
  }, [emitAck, enter, setUserName]);

  const leaveClassroom = useCallback(async () => {
    const res = await emitAck("classroom:leave", {});
    const s = readJSON(SESSION_KEY);
    if (res?.hostRetained && s) {                     // host keeps the room alive & can resume
      localStorage.setItem(SESSION_KEY, JSON.stringify({ ...s, active: false })); setSaved({ ...s, active: false });
      toast("You left. The room stays open — resume as host any time.", { duration: 4000 });
    } else clearSession();
    reset();
  }, [emitAck, clearSession, reset]);

  const resumeClassroom = useCallback(() => {
    const s = readJSON(SESSION_KEY); if (!s) return;
    localStorage.setItem(SESSION_KEY, JSON.stringify({ ...s, active: true }));
    setStatus("reconnecting");
    emitAck("classroom:rejoin", { code: s.code, memberId: s.memberId, token: s.token }).then(res => {
      if (res.ok) { setRoom(res.snapshot); setMe(res.me); setStatus("in-room"); persist(res.snapshot, res.me, s.userName); }
      else { toast.error(res.error || "Could not resume."); if (res.gone) clearSession(); setStatus("idle"); }
    });
  }, [emitAck, persist, clearSession]);

  const forgetSession = useCallback(() => clearSession(), [clearSession]);

  const closeClassroom = useCallback(async () => {
    const res = await emitAck("classroom:close", {});
    if (res.ok) { toast.success("Classroom closed and all files deleted."); clearSession(); reset(); }
    else toast.error(res.error);
  }, [emitAck, clearSession, reset]);

  const kickMember = useCallback(async (memberId) => {
    const res = await emitAck("classroom:kick", { memberId });
    if (!res.ok) toast.error(res.error);
  }, [emitAck]);

  const deleteFile = useCallback(async (fileId) => {
    const res = await emitAck("classroom:delete-file", { fileId });
    if (!res.ok) toast.error(res.error);
  }, [emitAck]);

  /** Public, password-free info used by the Join screen (name, password needed?, online count). */
  const lookupRoom = useCallback(async (code) => {
    try {
      const r = await fetch(`${API_BASE}/api/classroom/${encodeURIComponent(code)}`);
      const j = await r.json().catch(() => ({}));
      return r.ok ? { ok: true, ...j } : { ok: false, error: j.error || "Classroom not found." };
    } catch {
      return { ok: false, network: true, error: "Can't reach the server. Check that you're online / on the same network." };
    }
  }, []);

  // ── uploads ───────────────────────────────────────────────────────────────
  const patchUpload = (id, patch) => setUploads(prev => prev.map(u => u.id === id ? { ...u, ...patch } : u));
  const authHeader  = () => ({ Authorization: `Bearer ${meRef.current.memberId}.${meRef.current.token}` });

  const validateForRoom = useCallback((file) => {
    const lim = roomRef.current?.limits;
    if (!lim) return { ok: true };
    const ext = file.name.split(".").pop().toLowerCase();
    if (file.size === 0) return { ok: false, error: `“${file.name}” is empty.` };
    if (file.size > lim.maxFileBytes) return { ok: false, error: `“${file.name}” is too large (max ${Math.round(lim.maxFileBytes / 1048576)} MB per file).` };
    if (lim.blockedExtensions?.includes(ext)) return { ok: false, error: `File type .${ext} is not allowed.` };
    if (lim.allowedExtensions && !lim.allowedExtensions.includes(ext)) return { ok: false, error: `Only ${lim.allowedExtensions.join(", ")} files are allowed.` };
    return { ok: true };
  }, []);

  const runUpload = useCallback(async (id) => {
    const entry = uploadMap.current.get(id);
    const code  = roomRef.current?.code;
    if (!entry || !code || !meRef.current) { active.current--; return pump(); }
    const { file } = entry;
    patchUpload(id, { status: "uploading", progress: 0, speed: 0, error: null });

    const fail = (error, retry = true) => {
      patchUpload(id, { status: "error", error, speed: 0, canRetry: retry });
      active.current--; pump();
    };

    // 1 — declare the file; the server validates name / type / size / quota BEFORE any bytes move
    let slot;
    try {
      const res = await fetch(`${API_BASE}/api/classroom/${code}/uploads`, {
        method: "POST",
        headers: { ...authHeader(), "Content-Type": "application/json" },
        body: JSON.stringify({ name: file.name, size: file.size, type: file.type }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) return fail(j.error || `Server rejected the upload (${res.status}).`, res.status >= 500 || res.status === 429);
      slot = j.uploadId;
    } catch {
      return fail("Can't reach the server. Check your connection and retry.");
    }

    // 2 — stream the bytes (XHR gives real upload progress, unlike fetch)
    const xhr = new XMLHttpRequest();
    entry.xhr = xhr; entry.slot = slot;
    if (entry.cancelled) {                      // cancelled while the slot was being requested
      fetch(`${API_BASE}/api/classroom/${code}/uploads/${slot}`, { method: "DELETE", headers: authHeader() }).catch(() => {});
      patchUpload(id, { status: "cancelled", speed: 0 }); active.current--; pump(); return;
    }
    const started = Date.now();
    let stall; const arm = () => { clearTimeout(stall); stall = setTimeout(() => xhr.abort(), STALL_MS); };
    let cancelled = false; entry.cancel = () => { cancelled = true; xhr.abort(); };
    arm();

    xhr.open("PUT", `${API_BASE}/api/classroom/${code}/uploads/${slot}`);
    xhr.setRequestHeader("Authorization", authHeader().Authorization);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (e) => {
      arm();
      patchUpload(id, {
        progress: Math.min(99, Math.round((e.loaded / (e.total || file.size)) * 100)),
        speed: e.loaded / ((Date.now() - started) / 1000 || 0.001),
      });
    };
    xhr.onload = () => {
      clearTimeout(stall);
      if (xhr.status === 201) {
        patchUpload(id, { status: "done", progress: 100, speed: 0 });
        active.current--; pump();
        setTimeout(() => setUploads(prev => prev.filter(u => u.id !== id)), 4000);
        uploadMap.current.delete(id);
      } else {
        let msg = `Upload failed (${xhr.status}).`;
        try { msg = JSON.parse(xhr.responseText).error || msg; } catch { /* ignore */ }
        fail(msg, xhr.status >= 500);
      }
    };
    const dead = (why) => () => {
      clearTimeout(stall);
      if (cancelled) { patchUpload(id, { status: "cancelled", speed: 0 }); active.current--; pump(); return; }
      fail(why);
    };
    xhr.onerror   = dead("Network error — the upload was interrupted. Check the connection and retry.");
    xhr.onabort   = dead("Upload stalled (no data for 60 s). Check the connection and retry.");
    xhr.ontimeout = dead("Upload timed out.");
    xhr.send(file);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  function pump() {
    while (active.current < MAX_PARALLEL_UPLOADS && queue.current.length) {
      const id = queue.current.shift();
      if (!uploadMap.current.has(id)) continue;
      active.current++;
      runUpload(id);
    }
  }

  const uploadFiles = useCallback((files) => {
    const items = [];
    for (const file of files) {
      const v = validateForRoom(file);
      if (!v.ok) { toast.error(v.error); continue; }
      const id = uid();
      uploadMap.current.set(id, { file });
      items.push({ id, name: file.name, size: file.size, status: "queued", progress: 0, speed: 0, error: null });
      queue.current.push(id);
    }
    if (!items.length) return;
    setUploads(prev => [...items, ...prev]);
    pump();
  }, [validateForRoom]); // eslint-disable-line react-hooks/exhaustive-deps

  const cancelUpload = useCallback((id) => {
    const e = uploadMap.current.get(id);
    queue.current = queue.current.filter(x => x !== id);
    if (e) e.cancelled = true;
    if (e?.cancel) e.cancel();
    else patchUpload(id, { status: "cancelled" });
    if (e?.slot && roomRef.current && meRef.current)
      fetch(`${API_BASE}/api/classroom/${roomRef.current.code}/uploads/${e.slot}`, { method: "DELETE", headers: authHeader() }).catch(() => {});
  }, []);

  const retryUpload = useCallback((id) => {
    if (!uploadMap.current.has(id)) return;
    patchUpload(id, { status: "queued", progress: 0, error: null });
    queue.current.push(id); pump();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const dismissUpload = useCallback((id) => {
    uploadMap.current.delete(id);
    setUploads(prev => prev.filter(u => u.id !== id));
  }, []);

  // ── download ──────────────────────────────────────────────────────────────
  const downloadFile = useCallback(async (file) => {
    const code = roomRef.current?.code;
    if (!code || !meRef.current) return;
    try {
      const res = await fetch(`${API_BASE}/api/classroom/${code}/files/${file.id}/link`, { method: "POST", headers: authHeader() });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) return toast.error(j.error || "Could not start the download.");
      const a = Object.assign(document.createElement("a"), { href: `${API_BASE}${j.url}`, download: file.name });
      document.body.appendChild(a); a.click(); a.remove();
    } catch {
      toast.error("Can't reach the server. Check your connection and try again.");
    }
  }, []);

  const value = useMemo(() => ({
    status, room, me, uploads, saved, userName, setUserName,
    isHost: !!room && !!me && room.creatorId === me.memberId,
    createClassroom, joinClassroom, leaveClassroom, closeClassroom, resumeClassroom, forgetSession,
    kickMember, deleteFile, lookupRoom,
    uploadFiles, cancelUpload, retryUpload, dismissUpload, validateForRoom, downloadFile,
  }), [status, room, me, uploads, saved, userName, setUserName, createClassroom, joinClassroom, leaveClassroom,
       closeClassroom, resumeClassroom, forgetSession, kickMember, deleteFile, lookupRoom, uploadFiles,
       cancelUpload, retryUpload, dismissUpload, validateForRoom, downloadFile]);

  return <ClassroomContext.Provider value={value}>{children}</ClassroomContext.Provider>;
}

export function useClassroom() {
  const ctx = useContext(ClassroomContext);
  if (!ctx) throw new Error("useClassroom must be used inside <ClassroomProvider>");
  return ctx;
}
