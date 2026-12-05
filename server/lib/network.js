/**
 * LAN address detection
 * ─────────────────────────────────────────────────────────────────────────────
 * Why this exists: the original project built join links / QR codes from
 * `window.location.origin`. When the app was opened as http://localhost:5173
 * the QR code therefore contained "localhost", which on a phone points at the
 * *phone itself*. This module lets the server tell the browser which real LAN
 * address other devices must use.
 *
 * Heuristics:
 *   • ignore loopback, link-local (169.254.x.x) and IPv6
 *   • rank private ranges (192.168 > 10 > 172.16-31)
 *   • push virtual adapters (Docker, VMware, VirtualBox, WSL, Hyper-V, VPN)
 *     to the bottom so a Wi-Fi / hotspot address wins
 *   • recognise common phone-hotspot subnets so the UI can warn about them
 * ─────────────────────────────────────────────────────────────────────────────
 */
"use strict";

const os = require("os");

const VIRTUAL_IFACE = /(docker|veth|br-|virbr|vmnet|vmware|virtualbox|vbox|vethernet|hyper-v|wsl|tap|tun|utun|tailscale|zerotier|hamachi|loopback|bluetooth)/i;
const WIFI_IFACE    = /(wi-?fi|wlan|wlp|wlx|wireless|en0|airport)/i;

// Well-known hotspot subnets (Android, iOS, Windows "Mobile hotspot"/ICS)
const HOTSPOT_PREFIXES = [
  { prefix: "192.168.43.",  label: "Android hotspot"  },
  { prefix: "192.168.42.",  label: "Android USB tethering" },
  { prefix: "172.20.10.",   label: "iPhone hotspot"   },
  { prefix: "192.168.137.", label: "Windows mobile hotspot" },
  { prefix: "10.42.0.",     label: "Linux hotspot"    },
];

function isPrivate(ip) {
  const p = ip.split(".").map(Number);
  if (p[0] === 10) return true;
  if (p[0] === 192 && p[1] === 168) return true;
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
  return false;
}

function listLanAddresses() {
  const out = [];
  for (const [iface, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      const fam = typeof a.family === "string" ? a.family : `IPv${a.family}`;
      if (fam !== "IPv4" || a.internal) continue;
      if (a.address.startsWith("169.254.")) continue; // link-local = no DHCP lease

      let score = 0;
      if (isPrivate(a.address)) score += 50;
      if (a.address.startsWith("192.168.")) score += 10;
      if (WIFI_IFACE.test(iface))            score += 15;
      if (VIRTUAL_IFACE.test(iface))         score -= 60;

      const hotspot = HOTSPOT_PREFIXES.find(h => a.address.startsWith(h.prefix));
      if (hotspot) score += 5;

      out.push({
        address : a.address,
        iface,
        score,
        virtual : VIRTUAL_IFACE.test(iface),
        hotspot : hotspot ? hotspot.label : null,
      });
    }
  }
  return out.sort((a, b) => b.score - a.score);
}

function preferredLanAddress() {
  return listLanAddresses()[0]?.address ?? null;
}

module.exports = { listLanAddresses, preferredLanAddress, isPrivate };
