# 🚀 LabShare

> **Instant file sharing for computer labs, classrooms, and local networks.**
> Zero install · No accounts · 1-to-1 transfers go browser-to-browser via WebRTC · Classroom rooms for whole-class submissions

---

## 🎓 Classroom Sharing (new)

A room where **every student can upload and everyone can download** — built for "submit your classwork".

| | |
|---|---|
| Create | Room name, optional password, unique Room ID `CLS-XXXXXX`, QR code + share link |
| Join | Room ID or QR → enter your name (→ password if set). Invalid IDs / wrong passwords give clear errors |
| Share | Multi-file upload with per-file progress, up to 3 in parallel per device, cancel/retry. Name, size, sender, time, Download button for every file |
| Live | Join/leave/disconnect/reconnect and new-file notifications (Socket.IO) |
| Host | Remove participants, delete any file, close the room (deletes all files). Uploaders can delete their own files |
| Resilience | Drops (Wi-Fi blip, phone sleep, refresh) re-join automatically with the same identity; host keeps host rights |

**Architecture note.** Classroom files must outlive the uploader's tab, so — unlike 1-to-1 transfers — they are stored on the
**server's local disk** (no cloud service, no new dependency) and deleted when the room is closed, deleted by the host, or
idle for 6 h. On Render's free tier that disk is ephemeral and small → tune `CLASSROOM_MAX_*` in `server/.env`.
For a lab, the best setup is running the server on the teacher's laptop (below): uploads/downloads are then pure LAN speed.

**Security.** Unguessable Room ID · scrypt-hashed password with brute-force throttling · per-member secret token on every
upload/download request · short-lived signed download links · random on-disk names (no path traversal) · blocked extensions
(`.exe .msi .bat .cmd .com .scr .pif`, configurable) + size/quota limits enforced *before* bytes are accepted ·
downloads always `attachment` + `nosniff`.

---

## 📶 Same Wi-Fi / hotspot transfers

### Run it on a LAN (laptop + phones)
```bash
npm run install:all
npm run dev
```
The server prints the address to use, e.g. `http://192.168.43.10:5173` — **open that on every device (not `localhost`).**
QR codes automatically use this LAN address, even if you opened the page as `localhost`.

If a phone cannot load the page: allow **Node.js** through the firewall for *Private* networks
(Windows: *Windows Security → Firewall → Allow an app*; Linux: `sudo ufw allow 5173/tcp && sudo ufw allow 4000/tcp`).

### What was broken and what changed
| Problem in the original | Fix |
|---|---|
| Frontend defaulted to `http://localhost:4000` → on a phone that is *the phone* | Same-origin via Vite proxy; `VITE_SERVER_URL` only for production |
| Vite bound to localhost only → phones could not even load the page | `server.host: true` |
| CORS only allowed `http://localhost:5173` | Allows LAN origins in dev, wildcard `CLIENT_ORIGINS` (e.g. `https://*.vercel.app`) |
| QR / links built from `window.location.origin` (= `localhost`) | New `/api/network` endpoint; links use the real LAN IP |
| **One RTCPeerConnection per peer**: sending a 2nd file, or sending while receiving, *closed* the first connection | One connection per transfer, keyed by `transferId` in all signaling (`SocketContext.jsx`, `server/index.js`) |
| No timeout / ICE-failure handling → "Connecting…" forever | 20 s connect timeout, ICE failure + stall detection, human-readable reason |
| STUN only | Optional TURN via server env, plus **opt-in server-relay fallback** |
| "Done" shown when bytes were queued | Receiver acknowledges; sender reports success only after the ack |
| Signaling drop threw you out of the room and killed transfers | Auto re-join; running DataChannels survive |
| Signaling messages could be sent to *any* socket id | Server only relays between members of the same room |
| Socket gave up after 5 reconnect attempts | Retries indefinitely |

### When the network itself blocks device-to-device traffic
Phone hotspots / guest Wi-Fi often enable **client isolation**, and browsers hide LAN addresses behind `.local` (mDNS)
names that some hotspots never resolve. No code can open a direct path there. LabShare now **says so** (with the likely
reason) and offers **"Send via server instead"** (or tick *auto-fallback*). The file goes to the server and is deleted right
after the receiver downloads it. With the server on your laptop this is still a LAN transfer. Disable with `RELAY_FALLBACK=false`.

---

## 🧪 Tests
```bash
npm test --prefix server     # 30 API/socket integration tests (auth, uploads, kick, reconnect, relay…)
npm run test:e2e             # Playwright browser tests (needs: pip install playwright && playwright install chromium,
                             #   plus `npm run dev` running)
```

---

## 📁 Project Structure

```
labshare/
├── package.json            ← root scripts (run both together with concurrently)
├── render.yaml             ← Render.com deployment config (backend)
│
├── server/
│   ├── index.js            ← Express + Socket.IO signaling server
│   ├── classroom.js        ← Classroom rooms: auth, uploads, downloads, moderation
│   ├── relay.js            ← Server-relay fallback for blocked 1-to-1 transfers
│   ├── lib/                ← LAN-address detection, CORS origin policy
│   ├── test/integration.js
│   ├── package.json
│   └── .env.example
│
└── client/
    ├── index.html
    ├── vite.config.js
    ├── tailwind.config.js
    ├── postcss.config.js
    ├── vercel.json         ← Vercel deployment config (frontend)
    ├── .env.example
    └── src/
        ├── main.jsx        ← React entry point
        ├── App.jsx         ← Root component + URL ?room= handling
        ├── index.css       ← Tailwind + global styles
        ├── context/
        │   └── SocketContext.jsx   ← All socket, room, WebRTC, transfer state
        ├── pages/
        │   ├── HomePage.jsx        ← Landing: create/join room
        │   └── RoomPage.jsx        ← Room: drop zone, users, chat, transfers
        ├── components/
        │   ├── Button.jsx
        │   ├── ChatDrawer.jsx
        │   ├── ConnectionBadge.jsx
        │   ├── DropZone.jsx
        │   ├── QRModal.jsx
        │   ├── TransferCard.jsx
        │   └── UserList.jsx
        ├── hooks/
        │   └── useQRCode.js
        └── utils/
            └── helpers.js
```

---

## ⚡ Quick Start (Local Development)

### Prerequisites
- **Node.js** v18 or later — https://nodejs.org
- **npm** v9 or later

### 1. Install all dependencies

```bash
# From the root labshare/ directory
npm run install:all
```

This runs `npm install` in root, `client/`, and `server/`.

### 2. Start both servers together

```bash
npm run dev
```

Or start them individually:

```bash
# Terminal 1 — backend (http://localhost:4000)
cd server && npm run dev

# Terminal 2 — frontend (http://localhost:5173)
cd client && npm run dev
```

### 3. Open and test

1. Open **http://localhost:5173** in two browser windows (or two machines on the same network)
2. On **Window A** → click **Create Room**
3. On **Window B** → click **Join Room**, enter the code
4. Drag a file onto the drop zone in Window A to send it to Window B

---

## 🌐 Deployment

### Backend → Render.com

1. Push the repo to GitHub
2. Go to https://render.com → **New Web Service**
3. Connect your repo, set **Root Directory** to `server`
4. Build command: `npm install`
5. Start command: `node index.js`
6. Add environment variables:
   ```
   NODE_ENV=production
   CLIENT_ORIGINS=https://your-app.vercel.app
   ```
7. Deploy — note your service URL, e.g. `https://labshare-server.onrender.com`

Alternatively, use the included `render.yaml` for Blueprint deployment.

### Frontend → Vercel

1. Go to https://vercel.com → **New Project** → import your repo
2. Set **Root Directory** to `client`
3. Add Environment Variable:
   ```
   VITE_SERVER_URL=https://labshare-server.onrender.com
   ```
4. Deploy — Vercel auto-detects Vite; the `vercel.json` handles SPA routing

### Railway (alternative backend host)

```bash
cd server
railway login
railway init
railway up
railway variables set CLIENT_ORIGINS=https://your-app.vercel.app
```

---

## 🔒 Security

| What | How |
|---|---|
| **1-to-1 files not stored** | Server only relays tiny JSON signals; bytes travel P2P. (Classroom rooms and the opt-in relay fallback store files temporarily — see above.) |
| **Room expiry** | Rooms auto-delete after 30 min of inactivity |
| **Input sanitization** | All text stripped of `<>` before broadcast |
| **Rate limiting** | 120 API requests / 15 min per IP |
| **Helmet** | HTTP security headers on all responses |
| **Room capacity** | Max 20 devices per room |
| **File validation** | Client blocks `.exe`, `.bat`, etc. and files > 2 GB |

---

## 📡 Architecture

```
Browser A                    Server (Node.js)              Browser B
    │                              │                            │
    │─── room:create ─────────────►│                            │
    │◄── room:created ─────────────│                            │
    │                              │◄── room:join ──────────────│
    │◄── room:user-joined ─────────│──► room:joined ────────────►│
    │                              │                            │
    │─── webrtc:offer ────────────►│──► webrtc:offer ───────────►│
    │◄── webrtc:answer ────────────│◄── webrtc:answer ───────────│
    │─── webrtc:ice-candidate ────►│──► webrtc:ice-candidate ───►│
    │                              │                            │
    │◄══════════ Direct P2P RTCDataChannel (file bytes) ════════►│
```

The server is a **pure signaling relay** — it exchanges offer/answer/ICE candidates so browsers can locate each other and open a direct connection. Once that connection is established, file data travels entirely peer-to-peer with no server involvement.

---

## 🧩 Features

| Feature | Details |
|---|---|
| Room codes | Format `LAB-XXXX`, randomly generated, collision-free |
| Multiple users | Up to 20 devices per room |
| File transfer | Drag-and-drop or click-to-browse; progress + speed display |
| Chat | Real-time in-room text chat via Socket.IO |
| Clipboard share | Broadcast clipboard text to all room members |
| QR code | Scan to join from mobile (generated client-side) |
| Theme | Dark/light toggle |
| Notifications | Toast alerts for joins, leaves, completions |
| Auto-cleanup | Empty or idle rooms deleted automatically |

---

## 📄 License

MIT — free to use, modify, and self-host.
