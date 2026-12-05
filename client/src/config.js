/**
 * Where the backend lives.
 *
 * ROOT CAUSE FIX: the original code defaulted to "http://localhost:4000". On a
 * phone, "localhost" is the phone itself, so opening the app from another
 * device on the Wi-Fi/hotspot could never reach the server.
 *
 *  • VITE_SERVER_URL set (production: Vercel → Render)  → use it
 *  • not set (local dev / LAN)                          → same origin; the Vite
 *    dev server proxies /socket.io and /api to the backend, so it works with
 *    whatever address the page was opened from (localhost OR 192.168.x.x).
 */
export const SERVER_URL = (import.meta.env.VITE_SERVER_URL || "").replace(/\/$/, "");
export const API_BASE   = SERVER_URL; // "" = same origin

export const isLocalHost = h =>
  ["localhost", "127.0.0.1", "[::1]", "::1", ""].includes(h);

/** Page served over https but backend over plain http → browsers block it (mixed content). */
export function mixedContentProblem() {
  return window.location.protocol === "https:" && SERVER_URL.startsWith("http://");
}
