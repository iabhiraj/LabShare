/**
 * WebRTC helpers: ICE candidate classification + human-readable failure reasons.
 * ─────────────────────────────────────────────────────────────────────────────
 * "Connecting…" forever was the original symptom. These helpers let the app
 * (a) notice ICE has failed or stalled and (b) tell the user WHY.
 */

export const DEFAULT_ICE = [
  { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
];

/** Parse an RTCIceCandidate → { type: host|srflx|relay|prflx, mdns: boolean } */
export function classifyCandidate(c) {
  const str  = c?.candidate ?? "";
  const type = /typ (host|srflx|prflx|relay)/.exec(str)?.[1] ?? "unknown";
  const addr = str.split(" ")[4] ?? "";
  return { type, mdns: addr.endsWith(".local") };
}

/** Collects what kinds of candidates a connection gathered. */
export function newCandidateStats() {
  return { host: 0, srflx: 0, relay: 0, mdns: 0, remoteHost: 0, remoteSrflx: 0, remoteRelay: 0, remoteMdns: 0 };
}
export function countCandidate(stats, c, remote = false) {
  const { type, mdns } = classifyCandidate(c);
  const k = remote ? { host: "remoteHost", srflx: "remoteSrflx", relay: "remoteRelay" }[type]
                   : { host: "host",       srflx: "srflx",       relay: "relay"       }[type];
  if (k) stats[k]++;
  if (mdns) stats[remote ? "remoteMdns" : "mdns"]++;
}

/**
 * Turn raw facts into a message a student can act on.
 * @param {string} reason  "ice-failed" | "timeout" | "closed" | "unreachable"
 */
export function explainFailure(reason, stats, { hasTurn = false, relayAvailable = false } = {}) {
  const tail = relayAvailable ? " You can send it through the server instead." : "";

  if (reason === "unreachable")
    return "That device is no longer in the room.";

  if (stats.host === 0 && stats.srflx === 0 && stats.relay === 0)
    return "This browser produced no network candidates (a VPN, strict privacy setting or browser extension may be blocking WebRTC)." + tail;

  if (stats.remoteHost + stats.remoteSrflx + stats.remoteRelay === 0)
    return "The other device never answered the connection request. Is its tab still open and awake?" + tail;

  const mdnsHint = stats.remoteMdns > 0 || stats.mdns > 0
    ? " Browsers hide LAN addresses behind .local names, and many phone hotspots do not forward those lookups."
    : "";

  return (
    "Direct device-to-device connection was blocked. Phone hotspots and guest Wi-Fi often enable “client isolation”, " +
    "which stops two connected devices from talking to each other." + mdnsHint +
    (hasTurn ? "" : " No TURN relay is configured on this server.") + tail
  );
}
