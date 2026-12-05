import clsx from "clsx";
import { fileIcon, formatBytes, formatSpeed } from "../utils/helpers.js";

const STATUS_LABEL = {
  connecting: { text: "Connecting…", cls: "text-slate-400 bg-surface-700" },
  sending   : { text: "Sending",     cls: "text-blue-400  bg-blue-500/10" },
  receiving : { text: "Receiving",   cls: "text-violet-400 bg-violet-500/10" },
  waiting   : { text: "Waiting…",    cls: "text-amber-400 bg-amber-500/10" },
  done      : { text: "Done ✓",      cls: "text-emerald-400 bg-emerald-500/10" },
  error     : { text: "Failed",      cls: "text-red-400   bg-red-500/10" },
};

/**
 * Props:
 *   transfer  — transfer object from SocketContext
 *   onRelay   (id) => void   — retry through the server relay (only offered when it can help)
 *   onDismiss (id) => void
 */
export default function TransferCard({ transfer, onRelay, onDismiss }) {
  const {
    id, fileName, fileSize, progress, speed, status, direction,
    error, note, canRelay, downloadUrl, via, peerName,
  } = transfer;
  const isDone  = status === "done";
  const isError = status === "error";
  const badge   = STATUS_LABEL[status] ?? STATUS_LABEL.connecting;
  const finished = isDone || isError;

  return (
    <div className="px-4 py-3 rounded-xl border border-surface-600 bg-surface-800/60 animate-fade-in">
      <div className="flex items-center gap-3">
        {/* Icon */}
        <span className="text-2xl flex-shrink-0 leading-none" aria-hidden>
          {fileIcon(fileName)}
        </span>

        {/* Info */}
        <div className="flex-1 min-w-0">
          <div className="flex items-center justify-between gap-2 mb-1.5">
            <p className="text-sm font-medium text-slate-200 truncate" title={fileName}>
              {fileName}
            </p>
            <span className={clsx("text-[11px] font-semibold px-2 py-0.5 rounded-full flex-shrink-0", badge.cls)}>
              {badge.text}
            </span>
          </div>

          {/* Progress bar */}
          <div className="h-1.5 rounded-full overflow-hidden bg-surface-600">
            <div
              className={clsx(
                "h-full rounded-full transition-all duration-300",
                isDone   ? "bg-emerald-500" :
                isError  ? "bg-red-500" :
                status === "waiting" ? "bg-amber-500" :
                "progress-shimmer"
              )}
              style={{ width: `${isDone || status === "waiting" ? 100 : progress}%` }}
            />
          </div>

          {/* Meta row */}
          <div className="flex items-center justify-between mt-1 gap-2">
            <span className="text-[11px] text-slate-500 truncate">
              {formatBytes(fileSize)} · {direction === "out" ? "↑ sending" : "↓ receiving"}
              {peerName ? (direction === "out" ? ` to ${peerName}` : ` from ${peerName}`) : ""}
              {via === "relay" ? " · via server" : ""}
            </span>
            <span className="text-[11px] text-slate-500 flex-shrink-0">
              {isDone
                ? "Complete"
                : isError
                  ? "Transfer failed"
                  : `${progress}%${speed > 0 ? ` · ${formatSpeed(speed)}` : ""}`}
            </span>
          </div>
        </div>

        {finished && onDismiss && (
          <button
            onClick={() => onDismiss(id)}
            className="text-slate-600 hover:text-slate-300 transition-colors text-lg leading-none px-1 flex-shrink-0"
            aria-label="Dismiss"
            title="Dismiss"
          >
            ×
          </button>
        )}
      </div>

      {/* Why did it fail? (replaces the old silent "Connecting…" hang) */}
      {isError && error && (
        <div role="alert" className="mt-2.5 text-[12px] leading-snug text-red-300/90 bg-red-500/5 border border-red-500/15 rounded-lg px-3 py-2">
          {error}
        </div>
      )}
      {!isError && note && (
        <p className="mt-1.5 text-[11px] text-slate-500">{note}</p>
      )}

      {(canRelay || downloadUrl) && (
        <div className="mt-2.5 flex gap-2">
          {canRelay && onRelay && (
            <button
              onClick={() => onRelay(id)}
              className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-blue-500/10 text-blue-300 hover:bg-blue-500/20 transition-colors"
            >
              Send via server instead
            </button>
          )}
          {downloadUrl && (
            <a
              href={downloadUrl}
              className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-violet-500/10 text-violet-300 hover:bg-violet-500/20 transition-colors"
            >
              Save file
            </a>
          )}
        </div>
      )}
    </div>
  );
}
