/** Labelled input in the existing LabShare style. */
export default function TextField({ id, label, hint, error, className = "", inputClassName = "", right, ...props }) {
  return (
    <div className={className}>
      {label && (
        <label htmlFor={id} className="block text-xs font-semibold text-slate-400 uppercase tracking-wider mb-1.5">
          {label}
        </label>
      )}
      <div className="relative">
        <input
          id={id}
          className={`w-full bg-surface-800 border ${error ? "border-red-500/60" : "border-surface-600"} rounded-xl px-4 py-3 text-sm text-slate-100 placeholder-slate-500 outline-none focus:border-blue-500 transition-colors ${right ? "pr-16" : ""} ${inputClassName}`}
          {...props}
        />
        {right && <div className="absolute inset-y-0 right-2 flex items-center">{right}</div>}
      </div>
      {error
        ? <p role="alert" className="text-red-400 text-xs mt-1.5">⚠️ {error}</p>
        : hint && <p className="text-slate-500 text-[11px] mt-1.5">{hint}</p>}
    </div>
  );
}
