// Pure Web/Workers SSRF & outbound URL checks (no node:dns / node:net dependency).

function parseIPv4(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const nums = m.slice(1).map(Number);
  return nums.every(n => n >= 0 && n <= 255) ? nums : null;
}

export function ipv6Groups(v) {
  if (typeof v !== 'string' || !v.includes(':')) return null;
  let s = v.replace(/^\[|\]$/g, '').replace(/%.*$/, '').toLowerCase();
  const m4 = /:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(s);
  if (m4) {
    const nums = parseIPv4(m4[1]);
    if (!nums) return null;
    s = s.slice(0, -m4[1].length) + ((nums[0] << 8) | nums[1]).toString(16) + ':' + ((nums[2] << 8) | nums[3]).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && head.length !== 8) return null;
  if (halves.length === 2 && head.length + tail.length >= 8) return null;
  const zeros = halves.length === 2 ? Array(8 - head.length - tail.length).fill('0') : [];
  const all = [...head, ...zeros, ...tail];
  if (all.length !== 8 || !all.every(g => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return all.map(g => parseInt(g, 16));
}

export function isPrivateAddr(ip) {
  const v = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  const m4 = parseIPv4(v);
  if (m4) {
    const [a, b] = m4;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
  }
  const g = ipv6Groups(v);
  if (!g) return false;
  if (g.slice(0, 5).every(x => x === 0) && g[5] === 0xffff) {
    return isPrivateAddr(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  }
  if (g.slice(0, 7).every(x => x === 0) && g[7] <= 1) return true;
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  if ((g[0] & 0xffc0) === 0xfec0) return true;
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  if ((g[0] & 0xff00) === 0xff00) return true;
  const v4 = (hi, lo) => isPrivateAddr(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  if (g.slice(0, 6).every(x => x === 0)) return v4(g[6], g[7]);
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every(x => x === 0)) return v4(g[6], g[7]);
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true;
  if (g[0] === 0x2002) return v4(g[1], g[2]);
  return false;
}

export const MAX_PUSH_ENDPOINT = 2048;

export function pushEndpointError(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_PUSH_ENDPOINT) return 'endpoint is too long';
  let u;
  try { u = new URL(String(raw || '')); } catch { return 'endpoint is not a valid URL'; }
  if (u.protocol !== 'https:') return 'endpoint must be an https:// URL';
  if (u.username || u.password) return 'endpoint must not carry credentials';
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (/^localhost$|\.localhost$/i.test(host)) return 'endpoint must not point at localhost';
  if (/^[0-9.]+$/.test(host) || host.includes(':')) {
    if (isPrivateAddr(host)) return 'endpoint must not point at a private address';
  }
  return null;
}

export const MAX_URL_LENGTH = 2048;

export function outboundUrlError(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'url required';
  if (s.length > MAX_URL_LENGTH) return 'url is too long';
  let u;
  try { u = new URL(s); } catch { return 'url is not valid'; }
  if (u.protocol !== 'https:') return 'url must start with https://';
  if (u.username || u.password) return 'url must not carry a user name or password';
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host) return 'url is not valid';
  if (/^localhost$|\.localhost$/i.test(host)) return 'url must not point at this server';
  if (/^[0-9.]+$/.test(host) || host.includes(':')) {
    if (isPrivateAddr(host)) return 'url points at a private address';
  }
  return null;
}
