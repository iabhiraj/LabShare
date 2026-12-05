import { useEffect, useState } from "react";
import { SocketProvider, useSocket } from "./context/SocketContext.jsx";
import { ClassroomProvider, useClassroom } from "./context/ClassroomContext.jsx";
import HomePage from "./pages/HomePage.jsx";
import RoomPage from "./pages/RoomPage.jsx";
import ClassroomApp from "./pages/classroom/ClassroomApp.jsx";

// Read once: ?class=CLS-XXXXXX (classroom QR) — then tidy the address bar.
const classParam = (() => {
  const code = new URLSearchParams(window.location.search).get("class");
  if (code) window.history.replaceState({}, "", window.location.pathname);
  return code ? code.toUpperCase() : "";
})();

function AppInner() {
  const { room, joinRoom } = useSocket();
  const { status }         = useClassroom();
  const [screen, setScreen] = useState(classParam || status !== "idle" ? "classroom" : "home");

  // Auto-join if URL contains ?room=LAB-XXXX (e.g. from QR scan)
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const code   = params.get("room");
    if (code && !room) {
      // Brief delay lets the socket finish connecting
      const t = setTimeout(() => joinRoom(code.toUpperCase()), 700);
      return () => clearTimeout(t);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (room) return <RoomPage />;
  if (screen === "classroom" || status !== "idle")
    return <ClassroomApp initialCode={classParam} onBack={() => setScreen("home")} />;
  return <HomePage onOpenClassroom={() => setScreen("classroom")} />;
}

export default function App() {
  return (
    <SocketProvider>
      <ClassroomProvider>
        <AppInner />
      </ClassroomProvider>
    </SocketProvider>
  );
}
