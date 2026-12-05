import { useEffect, useState } from "react";
import { useSocket } from "../../context/SocketContext.jsx";
import { useClassroom } from "../../context/ClassroomContext.jsx";
import Button from "../../components/Button.jsx";
import TextField from "../../components/classroom/TextField.jsx";

const CODE_RE = /^CLS-[A-Z2-9]{6}$/;

/** "cls abc234", "ABC234", "CLS-ABC234" → "CLS-ABC234" */
function normaliseCode(input) {
  let raw = input.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (raw.startsWith("CLS")) raw = raw.slice(3);
  return `CLS-${raw.slice(0, 6)}`;
}

/** Screen 2 — join with a Room ID (typed or from a scanned QR) + your name. */
export default function ClassroomJoinPage({ initialCode = "" }) {
  const { connected } = useSocket();
  const { joinClassroom, lookupRoom, userName, setUserName } = useClassroom();

  const [code,     setCode]     = useState(initialCode ? normaliseCode(initialCode) : "CLS-");
  const [password, setPassword] = useState("");
  const [info,     setInfo]     = useState(null);   // { name, requiresPassword, memberCount } | { error }
  const [busy,     setBusy]     = useState(false);
  const [errors,   setErrors]   = useState({});

  // Look the room up as soon as a full code is present → shows its name and whether a password is needed.
  useEffect(() => {
    setInfo(null);
    if (!CODE_RE.test(code) || !connected) return;
    let cancelled = false;
    const t = setTimeout(async () => {
      const r = await lookupRoom(code);
      if (!cancelled) setInfo(r);
    }, 250);
    return () => { cancelled = true; clearTimeout(t); };
  }, [code, connected, lookupRoom]);

  const submit = async (e) => {
    e.preventDefault();
    const errs = {};
    if (!CODE_RE.test(code))   errs.code = "Room ID looks like CLS-AB23CD.";
    if (!userName.trim())      errs.name = "Please enter your name before joining.";
    if (info?.requiresPassword && !password) errs.password = "This room needs a password.";
    setErrors(errs);
    if (Object.keys(errs).length) return;

    setBusy(true);
    const res = await joinClassroom({ code, name: userName.trim(), password });
    setBusy(false);
    if (!res.ok) setErrors(res.needsPassword ? { password: res.error } : { form: res.error });
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
      <TextField
        id="cls-join-code" label="Room ID" value={code} autoFocus={!initialCode}
        autoCapitalize="characters" autoCorrect="off" spellCheck={false} inputMode="text"
        onChange={e => { setCode(normaliseCode(e.target.value)); setErrors({}); }}
        inputClassName="text-center text-2xl font-bold font-mono tracking-[0.15em]"
        error={errors.code}
      />

      {info?.ok && (
        <div className="rounded-xl bg-emerald-500/5 border border-emerald-500/20 px-4 py-2.5 text-sm">
          <p className="text-emerald-300 font-semibold truncate">🎓 {info.name}</p>
          <p className="text-[11px] text-slate-500 mt-0.5">
            {info.memberCount} online{info.requiresPassword ? " · password protected 🔒" : ""}
          </p>
        </div>
      )}
      {info && !info.ok && (
        <p role="alert" className="text-red-400 text-xs">⚠️ {info.error}</p>
      )}

      <TextField
        id="cls-join-name" label="Your name" value={userName} maxLength={40} autoComplete="name"
        onChange={e => { setUserName(e.target.value); setErrors({}); }}
        placeholder="e.g. Riya Verma (Roll 23)" error={errors.name}
        autoFocus={!!initialCode}
      />

      {(info?.requiresPassword || errors.password) && (
        <TextField
          id="cls-join-pw" label="Room password" type="password" value={password} autoComplete="current-password"
          onChange={e => { setPassword(e.target.value); setErrors({}); }}
          error={errors.password}
        />
      )}

      {errors.form && <p role="alert" className="text-red-400 text-xs">⚠️ {errors.form}</p>}

      <Button type="submit" full size="lg" disabled={!connected || busy}
        className="bg-gradient-to-br from-violet-500 to-pink-500">
        {busy ? "Joining…" : "Join Classroom →"}
      </Button>
    </form>
  );
}
