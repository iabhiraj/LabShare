import { useState } from "react";
import toast from "react-hot-toast";
import { useSocket } from "../../context/SocketContext.jsx";
import { useClassroom } from "../../context/ClassroomContext.jsx";
import DropZone from "../../components/DropZone.jsx";
import QRModal from "../../components/QRModal.jsx";
import Button from "../../components/Button.jsx";
import MemberList from "../../components/classroom/MemberList.jsx";
import FileList from "../../components/classroom/FileList.jsx";
import UploadQueue from "../../components/classroom/UploadQueue.jsx";
import { classroomUrl, copyText, formatBytes } from "../../utils/helpers.js";

/** Screen 3 — inside the room: share files, see everyone's files, manage the room. */
export default function ClassroomRoomPage() {
  const { connected, shareOrigin, toggleTheme, theme } = useSocket();
  const {
    room, me, isHost, uploads,
    uploadFiles, cancelUpload, retryUpload, dismissUpload, validateForRoom, downloadFile,
    deleteFile, kickMember, leaveClassroom, closeClassroom,
  } = useClassroom();

  const [qrOpen, setQrOpen] = useState(false);
  const [tab,    setTab]    = useState("files"); // mobile only: "files" | "people"
  const [query,  setQuery]  = useState("");

  if (!room || !me) return null;

  const online  = room.members.filter(m => m.online).length;
  const link    = classroomUrl(room.code, shareOrigin);
  const files   = query.trim()
    ? room.files.filter(f => (f.name + " " + f.uploaderName).toLowerCase().includes(query.trim().toLowerCase()))
    : room.files;

  const copy = async (text, msg) => { (await copyText(text)) ? toast.success(msg) : toast.error("Could not copy — select and copy manually."); };

  const handleLeave = () => {
    const msg = isHost
      ? "Leave the classroom? It stays open for everyone and you can resume as host later. (Use “Close room” to delete it.)"
      : "Leave this classroom?";
    if (window.confirm(msg)) leaveClassroom();
  };
  const handleClose = () => {
    if (window.confirm("Close this classroom for everyone?\n\nAll shared files will be permanently deleted.")) closeClassroom();
  };

  return (
    <div className="h-dvh flex flex-col bg-surface-950 text-slate-100 overflow-hidden">
      {/* ── Header ───────────────────────────────────────────────────── */}
      <header className="glass bg-surface-900/80 border-b border-surface-700 px-3 sm:px-4 py-3 flex items-center justify-between gap-2 flex-shrink-0 z-10">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0 text-base"
            style={{ background: "linear-gradient(135deg,#3b82f6,#8b5cf6)" }}>🎓</div>
          <div className="min-w-0">
            <h1 className="font-bold text-sm sm:text-base text-white truncate leading-tight">{room.name}</h1>
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="font-mono font-bold text-xs sm:text-sm tracking-widest text-slate-300">{room.code}</span>
              <button onClick={() => copy(room.code, "Room ID copied!")}
                className="text-[11px] px-2 py-0.5 rounded bg-blue-500/10 text-blue-400 hover:bg-blue-500/20 transition-colors font-semibold">Copy</button>
              <button onClick={() => copy(link, "Join link copied!")}
                className="text-[11px] px-2 py-0.5 rounded bg-blue-500/10 text-blue-400 hover:bg-blue-500/20 transition-colors font-semibold hidden sm:inline">Link</button>
              <button onClick={() => setQrOpen(true)}
                className="text-[11px] px-2 py-0.5 rounded bg-violet-500/10 text-violet-400 hover:bg-violet-500/20 transition-colors font-semibold">QR</button>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 flex-shrink-0">
          <button onClick={toggleTheme} aria-label="Toggle theme"
            className="hidden sm:block p-2 rounded-lg border border-surface-600 text-slate-400 hover:bg-surface-700 transition-colors">
            {theme === "dark" ? "☀️" : "🌙"}
          </button>
          {isHost && <Button variant="danger" size="sm" onClick={handleClose}>Close room</Button>}
          <Button variant={isHost ? "ghost" : "danger"} size="sm" onClick={handleLeave}>Leave</Button>
        </div>
      </header>

      {/* ── Stats bar ────────────────────────────────────────────────── */}
      <div className="flex items-center gap-x-4 gap-y-1 flex-wrap px-4 py-2 border-b border-surface-700 bg-surface-900/40 text-[12px] text-slate-400 flex-shrink-0">
        <span>👥 <b className="text-slate-200">{online}</b> online{room.members.length !== online ? ` · ${room.members.length} total` : ""}</span>
        <span>📎 <b className="text-slate-200">{room.files.length}</b> file{room.files.length !== 1 ? "s" : ""}</span>
        <span className="hidden xs:inline sm:inline">💾 {formatBytes(room.usedBytes)} used</span>
        {room.requiresPassword && <span>🔒 Password protected</span>}
        <span className={connected ? "text-emerald-400" : "text-amber-400"}>
          ● {connected ? "Live" : "Reconnecting…"}
        </span>
      </div>

      {/* ── Mobile tab switch ────────────────────────────────────────── */}
      <div className="lg:hidden flex border-b border-surface-700 flex-shrink-0" role="tablist">
        {[["files", `Files (${room.files.length})`], ["people", `People (${room.members.length})`]].map(([k, label]) => (
          <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}
            className={`flex-1 py-2.5 text-sm font-semibold transition-colors border-b-2 ${tab === k ? "border-blue-500 text-blue-300" : "border-transparent text-slate-500"}`}>
            {label}
          </button>
        ))}
      </div>

      {/* ── Body ─────────────────────────────────────────────────────── */}
      <div className="flex flex-1 overflow-hidden">
        <main className={`${tab === "files" ? "flex" : "hidden"} lg:flex flex-1 overflow-y-auto p-3 sm:p-5 flex-col gap-5`}>
          {!connected && (
            <div role="status" className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/20 rounded-xl px-4 py-2.5">
              📡 Connection lost — reconnecting. You will be put back in the room automatically.
            </div>
          )}

          <section>
            <DropZone
              onFiles={uploadFiles}
              validate={validateForRoom}
              disabled={!connected}
              disabledMessage="📡 Reconnecting…"
              minHeight="min-h-[150px] sm:min-h-[200px]"
              maxLabel={`Max ${Math.round(room.limits.maxFileBytes / 1048576)} MB per file · you can upload several files at once`}
            />
          </section>

          <UploadQueue uploads={uploads} onCancel={cancelUpload} onRetry={retryUpload} onDismiss={dismissUpload} />

          <section>
            <div className="flex items-center justify-between gap-3 mb-2.5">
              <p className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">Shared files</p>
              {room.files.length > 4 && (
                <input
                  type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search name or sender…"
                  aria-label="Search files"
                  className="w-44 sm:w-56 bg-surface-800 border border-surface-600 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder-slate-500 outline-none focus:border-blue-500"
                />
              )}
            </div>
            <FileList files={files} meId={me.memberId} isHost={isHost} onDownload={downloadFile} onDelete={deleteFile} />
          </section>
        </main>

        <aside className={`${tab === "people" ? "flex" : "hidden"} lg:flex w-full lg:w-64 flex-shrink-0 lg:border-l border-surface-700 bg-surface-900/50 flex-col overflow-hidden`}>
          <div className="px-4 py-3 border-b border-surface-700 flex-shrink-0">
            <p className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
              Participants ({room.members.length})
            </p>
          </div>
          <div className="flex-1 overflow-y-auto">
            <MemberList members={room.members} meId={me.memberId} isHost={isHost} onKick={kickMember} />
          </div>
        </aside>
      </div>

      {qrOpen && (
        <QRModal roomCode={room.code} url={link} title="Scan to join classroom" subtitle={room.name} onClose={() => setQrOpen(false)} />
      )}
    </div>
  );
}
