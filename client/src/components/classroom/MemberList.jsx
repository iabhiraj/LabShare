import clsx from "clsx";

const GRADIENTS = [
  "from-blue-400 to-violet-500", "from-pink-400 to-red-500", "from-emerald-400 to-teal-500",
  "from-amber-400 to-orange-500", "from-cyan-400 to-blue-500",
];

/**
 * Props: members[], meId, isHost, onKick(memberId)
 * Offline members (dropped connection, still inside the reconnect window) are dimmed.
 */
export default function MemberList({ members = [], meId, isHost, onKick }) {
  const sorted = [...members].sort((a, b) =>
    Number(b.isCreator) - Number(a.isCreator) || Number(b.online) - Number(a.online) || a.joinedAt - b.joinedAt);

  return (
    <ul className="flex flex-col gap-1 p-2">
      {sorted.map((m, i) => {
        const isMe = m.id === meId;
        return (
          <li
            key={m.id}
            className={clsx(
              "flex items-center gap-2.5 px-3 py-2.5 rounded-xl transition-colors group",
              isMe ? "bg-blue-500/10" : "hover:bg-surface-700",
              !m.online && "opacity-50",
            )}
          >
            <div className="relative flex-shrink-0">
              <div className={`w-8 h-8 rounded-full bg-gradient-to-br ${GRADIENTS[i % GRADIENTS.length]} flex items-center justify-center text-white text-xs font-bold`}>
                {(m.name?.[0] ?? "?").toUpperCase()}
              </div>
              <span className={clsx(
                "absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-surface-900",
                m.online ? "bg-emerald-400" : "bg-slate-500",
              )} />
            </div>

            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-slate-200 truncate leading-tight flex items-center gap-1.5">
                <span className="truncate">{m.name}</span>
                {m.isCreator && (
                  <span className="text-[9px] font-bold tracking-wider px-1.5 py-0.5 rounded bg-violet-500/15 text-violet-300 flex-shrink-0">HOST</span>
                )}
              </p>
              <p className={clsx("text-[11px] leading-tight", isMe ? "text-blue-400" : "text-slate-500")}>
                {isMe ? "You" : m.online ? "Online" : "Reconnecting…"}
              </p>
            </div>

            {isHost && !isMe && !m.isCreator && (
              <button
                onClick={() => { if (window.confirm(`Remove ${m.name} from the classroom?`)) onKick(m.id); }}
                className="text-[11px] font-semibold px-2 py-1 rounded-lg text-red-400 bg-red-500/10 hover:bg-red-500/20 sm:opacity-0 sm:group-hover:opacity-100 focus:opacity-100 transition-opacity flex-shrink-0"
                aria-label={`Remove ${m.name}`}
              >
                Remove
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
