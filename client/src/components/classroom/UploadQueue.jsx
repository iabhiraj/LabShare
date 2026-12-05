import clsx from "clsx";
import { fileIcon, formatBytes, formatSpeed } from "../../utils/helpers.js";

const LABEL = {
  queued   : { text: "Queued",     cls: "text-slate-400 bg-surface-700" },
  uploading: { text: "Uploading",  cls: "text-blue-400 bg-blue-500/10" },
  done     : { text: "Uploaded ✓", cls: "text-emerald-400 bg-emerald-500/10" },
  error    : { text: "Failed",     cls: "text-red-400 bg-red-500/10" },
  cancelled: { text: "Cancelled",  cls: "text-slate-400 bg-surface-700" },
};

/** Upload progress for the current user's transfers (several can run at once). */
export default function UploadQueue({ uploads, onCancel, onRetry, onDismiss }) {
  if (!uploads.length) return null;
  return (
    <section aria-label="Uploads in progress">
      <p className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider mb-2.5">Your uploads</p>
      <ul className="flex flex-col gap-2">
        {uploads.map(u => {
          const badge = LABEL[u.status] ?? LABEL.queued;
          const busy  = u.status === "uploading" || u.status === "queued";
          return (
            <li key={u.id} className="px-4 py-3 rounded-xl border border-surface-600 bg-surface-800/60 animate-fade-in">
              <div className="flex items-center gap-3">
                <span className="text-2xl flex-shrink-0 leading-none" aria-hidden>{fileIcon(u.name)}</span>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-2 mb-1.5">
                    <p className="text-sm font-medium text-slate-200 truncate" title={u.name}>{u.name}</p>
                    <span className={clsx("text-[11px] font-semibold px-2 py-0.5 rounded-full flex-shrink-0", badge.cls)}>{badge.text}</span>
                  </div>
                  <div className="h-1.5 rounded-full overflow-hidden bg-surface-600"
                       role="progressbar" aria-valuenow={u.progress} aria-valuemin={0} aria-valuemax={100}>
                    <div
                      className={clsx("h-full rounded-full transition-all duration-300",
                        u.status === "done" ? "bg-emerald-500" : u.status === "error" ? "bg-red-500" : "progress-shimmer")}
                      style={{ width: `${u.status === "done" ? 100 : u.progress}%` }}
                    />
                  </div>
                  <div className="flex items-center justify-between mt-1">
                    <span className="text-[11px] text-slate-500">{formatBytes(u.size)}</span>
                    <span className="text-[11px] text-slate-500">
                      {u.status === "uploading" ? `${u.progress}%${u.speed > 0 ? ` · ${formatSpeed(u.speed)}` : ""}` : ""}
                    </span>
                  </div>
                </div>

                {busy && (
                  <button onClick={() => onCancel(u.id)} className="text-slate-500 hover:text-red-400 text-lg leading-none px-1" aria-label="Cancel upload" title="Cancel">×</button>
                )}
                {!busy && u.status !== "done" && (
                  <button onClick={() => onDismiss(u.id)} className="text-slate-600 hover:text-slate-300 text-lg leading-none px-1" aria-label="Dismiss">×</button>
                )}
              </div>

              {u.status === "error" && (
                <div role="alert" className="mt-2.5 flex items-start justify-between gap-3 text-[12px] leading-snug text-red-300/90 bg-red-500/5 border border-red-500/15 rounded-lg px-3 py-2">
                  <span>{u.error}</span>
                  {u.canRetry && (
                    <button onClick={() => onRetry(u.id)} className="font-semibold text-blue-300 hover:text-blue-200 flex-shrink-0">Retry</button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
