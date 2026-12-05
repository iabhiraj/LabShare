import { fileIcon, formatBytes, formatTime } from "../../utils/helpers.js";

/**
 * Props: files[], meId, isHost, onDownload(file), onDelete(fileId)
 * Shows: file name, size, sender, upload time + Download button for every file.
 */
export default function FileList({ files = [], meId, isHost, onDownload, onDelete }) {
  if (!files.length) {
    return (
      <div className="text-center py-10 px-4 rounded-2xl border border-dashed border-surface-600 text-slate-500">
        <div className="text-3xl mb-2">🗂️</div>
        <p className="text-sm font-medium text-slate-400">No files shared yet</p>
        <p className="text-xs mt-1">Files uploaded by anyone in the room will appear here for everyone.</p>
      </div>
    );
  }

  return (
    <ul className="flex flex-col gap-2">
      {files.map(f => {
        const canDelete = isHost || f.uploaderId === meId;
        return (
          <li key={f.id} className="flex items-center gap-3 px-3 sm:px-4 py-3 rounded-xl border border-surface-600 bg-surface-800/60 animate-fade-in">
            <span className="text-2xl flex-shrink-0 leading-none" aria-hidden>{fileIcon(f.name, f.mime)}</span>

            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-slate-200 truncate" title={f.name}>{f.name}</p>
              <p className="text-[11px] text-slate-500 mt-0.5 truncate">
                {formatBytes(f.size)} · {f.uploaderId === meId ? "You" : f.uploaderName} · {formatTime(f.uploadedAt)}
              </p>
            </div>

            <div className="flex items-center gap-1.5 flex-shrink-0">
              <button
                onClick={() => onDownload(f)}
                className="text-xs font-semibold px-3 py-2 rounded-lg bg-blue-500/10 text-blue-300 hover:bg-blue-500/20 transition-colors"
                aria-label={`Download ${f.name}`}
              >
                ⬇ <span className="hidden sm:inline">Download</span>
              </button>
              {canDelete && (
                <button
                  onClick={() => { if (window.confirm(`Delete “${f.name}” for everyone?`)) onDelete(f.id); }}
                  className="text-xs px-2.5 py-2 rounded-lg text-red-400 bg-red-500/10 hover:bg-red-500/20 transition-colors"
                  aria-label={`Delete ${f.name}`}
                  title="Delete for everyone"
                >
                  🗑
                </button>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
