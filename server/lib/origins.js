/**
 * CORS / Socket.IO origin policy
 * ─────────────────────────────────────────────────────────────────────────────
 * The original server only accepted origins listed in CLIENT_ORIGINS, which
 * defaults to http://localhost:5173. Opening the app from a phone at
 * http://192.168.x.x:5173 therefore failed the CORS check (the page loaded, the
 * socket never connected).
 *
 * Rules (first match wins):
 *   1. No Origin header (curl, native apps, same-origin)       → allow
 *   2. Exact / wildcard match in CLIENT_ORIGINS                 → allow
 *      wildcards: https://*.vercel.app
 *   3. Private-LAN or localhost origin, if ALLOW_LAN_ORIGINS    → allow
 *      (default: on unless NODE_ENV=production)
 *   4. Otherwise                                                → deny
 * ─────────────────────────────────────────────────────────────────────────────
 */
"use strict";

function wildcardToRegExp(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^./:]+");
  return new RegExp(`^${escaped}$`, "i");
}

const LAN_ORIGIN =
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(:\d+)?$/i;

function buildOriginChecker(listEnv, { allowLan }) {
  const entries = (listEnv || "http://localhost:5173")
    .split(",").map(s => s.trim().replace(/\/$/, "")).filter(Boolean);
  const exact = new Set(entries.filter(e => !e.includes("*")).map(e => e.toLowerCase()));
  const wild  = entries.filter(e => e.includes("*")).map(wildcardToRegExp);

  function isAllowed(origin) {
    if (!origin) return true;
    const o = origin.replace(/\/$/, "");
    if (exact.has(o.toLowerCase())) return true;
    if (wild.some(rx => rx.test(o))) return true;
    if (allowLan && LAN_ORIGIN.test(o)) return true;
    return false;
  }

  // Signature expected by both `cors` and Socket.IO
  const fn = (origin, cb) => cb(null, isAllowed(origin));
  fn.isAllowed = isAllowed;
  fn.entries   = entries;
  return fn;
}

module.exports = { buildOriginChecker };
