import { useState } from "react";
import { useSocket } from "../../context/SocketContext.jsx";
import { useClassroom } from "../../context/ClassroomContext.jsx";
import ConnectionBadge from "../../components/ConnectionBadge.jsx";
import Button from "../../components/Button.jsx";
import ClassroomCreatePage from "./ClassroomCreatePage.jsx";
import ClassroomJoinPage from "./ClassroomJoinPage.jsx";
import ClassroomRoomPage from "./ClassroomRoomPage.jsx";

/**
 * Classroom entry point. Three separate screens:
 *   Create  → ClassroomCreatePage
 *   Join    → ClassroomJoinPage      (also reached by scanning a QR: ?class=CLS-XXXXXX)
 *   Room    → ClassroomRoomPage
 */
export default function ClassroomApp({ onBack, initialCode = "" }) {
  const { status, saved, resumeClassroom, forgetSession } = useClassroom();
  const [tab, setTab] = useState(initialCode ? "join" : "create");

  if (status === "in-room") return <ClassroomRoomPage />;

  if (status === "reconnecting") {
    return (
      <div className="min-h-dvh flex flex-col items-center justify-center bg-surface-950 text-slate-400 gap-3 p-6 text-center">
        <div className="w-10 h-10 rounded-full border-2 border-blue-500 border-t-transparent animate-spin" />
        <p className="text-sm">Reconnecting to your classroom…</p>
        <ConnectionBadge />
      </div>
    );
  }

  return (
    <div className="min-h-dvh flex flex-col items-center justify-center p-4 sm:p-6 bg-surface-950 relative overflow-hidden">
      <div className="bg-grid absolute inset-0 pointer-events-none" />
      <div className="absolute -top-32 -left-32 w-[500px] h-[500px] rounded-full pointer-events-none"
        style={{ background: "radial-gradient(circle, rgba(59,130,246,0.07) 0%, transparent 70%)" }} />
      <div className="absolute -bottom-20 -right-20 w-80 h-80 rounded-full pointer-events-none"
        style={{ background: "radial-gradient(circle, rgba(139,92,246,0.07) 0%, transparent 70%)" }} />

      <div className="relative z-10 w-full max-w-md animate-slide-up">
        <button onClick={onBack} className="text-sm text-slate-500 hover:text-slate-200 transition-colors mb-5 inline-flex items-center gap-1">
          ← Back to LabShare
        </button>

        <div className="text-center mb-7">
          <div className="inline-flex items-center justify-center w-14 h-14 rounded-2xl mb-3 text-2xl"
            style={{ background: "linear-gradient(135deg,#3b82f6,#8b5cf6)" }}>🎓</div>
          <h1 className="text-3xl font-bold text-white tracking-tight">
            Classroom <span className="text-blue-400">Sharing</span>
          </h1>
          <p className="mt-2 text-slate-400 text-sm">One room for the whole class — everyone shares, everyone downloads.</p>
          <div className="flex justify-center mt-3"><ConnectionBadge /></div>
        </div>

        {/* Resume card: host who left, or a session that could not be restored automatically */}
        {saved && !saved.active && (
          <div className="mb-4 rounded-2xl border border-violet-500/30 bg-violet-500/5 p-4 flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-slate-100 truncate">Resume “{saved.name}”</p>
              <p className="text-[11px] text-slate-500 font-mono">{saved.code} · you are the host</p>
            </div>
            <Button size="sm" onClick={resumeClassroom}>Resume</Button>
            <button onClick={forgetSession} className="text-slate-500 hover:text-slate-300 text-lg px-1" aria-label="Forget this room" title="Forget">×</button>
          </div>
        )}

        <div className="glass bg-surface-900/80 border border-surface-700 rounded-2xl p-5 sm:p-6 shadow-2xl">
          <div role="tablist" className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-surface-800 mb-5">
            {[["create", "✦ Create room"], ["join", "→ Join room"]].map(([k, label]) => (
              <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}
                className={`py-2 text-sm font-semibold rounded-lg transition-all ${tab === k ? "bg-surface-600 text-white shadow" : "text-slate-400 hover:text-slate-200"}`}>
                {label}
              </button>
            ))}
          </div>

          {tab === "create" ? <ClassroomCreatePage /> : <ClassroomJoinPage initialCode={initialCode} />}
        </div>
      </div>
    </div>
  );
}
