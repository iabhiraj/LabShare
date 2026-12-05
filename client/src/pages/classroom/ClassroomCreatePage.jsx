import { useState } from "react";
import { useSocket } from "../../context/SocketContext.jsx";
import { useClassroom } from "../../context/ClassroomContext.jsx";
import Button from "../../components/Button.jsx";
import TextField from "../../components/classroom/TextField.jsx";

/** Screen 1 — create a classroom room (name, room name, optional password). */
export default function ClassroomCreatePage() {
  const { connected } = useSocket();
  const { createClassroom, userName, setUserName } = useClassroom();

  const [roomName, setRoomName] = useState("");
  const [password, setPassword] = useState("");
  const [showPw,   setShowPw]   = useState(false);
  const [busy,     setBusy]     = useState(false);
  const [errors,   setErrors]   = useState({});

  const submit = async (e) => {
    e.preventDefault();
    const errs = {};
    if (!userName.trim()) errs.name = "Please enter your name.";
    if (!roomName.trim()) errs.roomName = "Give the room a name, e.g. “CSE IoT Class”.";
    if (password && password.length < 4) errs.password = "Use at least 4 characters, or leave it empty.";
    setErrors(errs);
    if (Object.keys(errs).length) return;

    setBusy(true);
    const res = await createClassroom({ name: userName.trim(), roomName: roomName.trim(), password });
    setBusy(false);
    if (!res.ok) setErrors({ form: res.error });
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
      <TextField
        id="cls-create-name" label="Your name" value={userName} maxLength={40} autoComplete="name"
        onChange={e => { setUserName(e.target.value); setErrors({}); }}
        placeholder="e.g. Prof. Sharma" error={errors.name}
      />
      <TextField
        id="cls-room-name" label="Room name" value={roomName} maxLength={60}
        onChange={e => { setRoomName(e.target.value); setErrors({}); }}
        placeholder="e.g. CSE IoT Class" error={errors.roomName}
      />
      <TextField
        id="cls-password" label="Password (optional)" value={password} maxLength={64}
        type={showPw ? "text" : "password"} autoComplete="new-password"
        onChange={e => { setPassword(e.target.value); setErrors({}); }}
        placeholder="Leave empty for an open room" error={errors.password}
        hint="Students will need it to join. The QR code never contains the password."
        right={
          <button type="button" onClick={() => setShowPw(v => !v)}
            className="text-[11px] font-semibold text-slate-400 hover:text-slate-200 px-2 py-1">
            {showPw ? "Hide" : "Show"}
          </button>
        }
      />

      {errors.form && <p role="alert" className="text-red-400 text-xs">⚠️ {errors.form}</p>}

      <Button type="submit" full size="lg" disabled={!connected || busy}>
        {busy ? "Creating…" : "✦ Create Classroom"}
      </Button>
      <p className="text-[11px] text-slate-500 text-center leading-snug">
        You become the host: you can remove participants, delete files and close the room.
        Files are stored on the server only while the room is open.
      </p>
    </form>
  );
}
