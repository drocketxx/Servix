import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';

/**
 * Cloudflare's published edge ranges (IPv4 + IPv6). A request whose peer is one
 * of these may carry the real client IP in `CF-Connecting-IP`.
 * https://www.cloudflare.com/ips/
 */
const CLOUDFLARE_RANGES = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22',
  '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20',
  '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32',
  '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32',
];

interface ParsedRange {
  family: 4 | 6;
  bytes: Buffer;
  prefix: number;
}

function parseIp(ip: string): { family: 4 | 6; bytes: Buffer } | null {
  const family = isIP(ip);
  if (family === 4) {
    const parts = ip.split('.').map(Number);
    return { family: 4, bytes: Buffer.from(parts) };
  }
  if (family === 6) {
    const bytes = ipv6ToBytes(ip);
    return bytes ? { family: 6, bytes } : null;
  }
  return null;
}

/** Expand an IPv6 address (incl. `::` and an embedded IPv4 tail) into 16 bytes. */
function ipv6ToBytes(ip: string): Buffer | null {
  let addr = ip.split('%')[0];
  const v4 = addr.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const octets = v4[1].split('.').map(Number);
    addr = addr.slice(0, -v4[1].length) + `${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const [head, tail] = addr.split('::');
  const headParts = head ? head.split(':').filter(Boolean) : [];
  const tailParts = tail !== undefined ? tail.split(':').filter(Boolean) : [];
  const missing = 8 - headParts.length - tailParts.length;
  if (tail === undefined && headParts.length !== 8) return null;
  if (missing < 0) return null;
  const groups = [...headParts, ...Array(tail === undefined ? 0 : missing).fill('0'), ...tailParts];
  if (groups.length !== 8) return null;
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    const value = parseInt(groups[i], 16);
    if (!Number.isFinite(value) || value < 0 || value > 0xffff) return null;
    buf.writeUInt16BE(value, i * 2);
  }
  return buf;
}

function parseRange(cidr: string): ParsedRange | null {
  const [ip, prefixStr] = cidr.split('/');
  const parsed = parseIp(ip);
  if (!parsed) return null;
  const prefix = Number(prefixStr);
  if (!Number.isFinite(prefix)) return null;
  return { family: parsed.family, bytes: parsed.bytes, prefix };
}

function inRange(ip: string, range: ParsedRange): boolean {
  const parsed = parseIp(ip);
  if (!parsed || parsed.family !== range.family) return false;
  const fullBytes = Math.floor(range.prefix / 8);
  const remainingBits = range.prefix % 8;
  for (let i = 0; i < fullBytes; i++) {
    if (parsed.bytes[i] !== range.bytes[i]) return false;
  }
  if (remainingBits > 0) {
    const mask = 0xff << (8 - remainingBits) & 0xff;
    if ((parsed.bytes[fullBytes] & mask) !== (range.bytes[fullBytes] & mask)) return false;
  }
  return true;
}

const CF_RANGES = CLOUDFLARE_RANGES.map(parseRange).filter((r): r is ParsedRange => r !== null);

/** Strip an IPv4-mapped IPv6 prefix (`::ffff:1.2.3.4` → `1.2.3.4`). */
export function normalizeIp(ip: string): string {
  const trimmed = ip.trim();
  const mapped = trimmed.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  return mapped ? mapped[1] : trimmed;
}

export function isLoopback(ip: string): boolean {
  const normalized = normalizeIp(ip);
  return normalized === '::1' || normalized === '127.0.0.1' || normalized.startsWith('127.');
}

export function isCloudflareIp(ip: string): boolean {
  const normalized = normalizeIp(ip);
  return CF_RANGES.some((range) => inRange(normalized, range));
}

/** Extra trusted proxy ranges from config (`trusted_proxies: ['10.0.0.0/8']`). */
let trustedProxies: ParsedRange[] = [];

export function setTrustedProxies(cidrs: string[] | undefined): void {
  trustedProxies = (cidrs ?? []).map(parseRange).filter((r): r is ParsedRange => r !== null);
}

function isTrustedPeer(ip: string): boolean {
  if (isLoopback(ip) || isCloudflareIp(ip)) return true;
  return trustedProxies.some((range) => inRange(normalizeIp(ip), range));
}

/**
 * Resolve the real client IP.
 *
 * Forwarding headers are only honoured when the direct peer is a trusted proxy
 * (loopback, Cloudflare edge, or a configured `trusted_proxies` range) —
 * otherwise any client could spoof its address and bypass rate limiting.
 *
 * The result is memoized per request (WeakMap keyed by the request object), so
 * the multiple call sites in the hot path (routing, rate limiting, header
 * building) share a single CIDR-range resolution instead of re-checking ~22
 * Cloudflare ranges each time.
 */
const clientIpCache = new WeakMap<IncomingMessage, string>();

export function resolveClientIp(req: IncomingMessage): string {
  const cached = clientIpCache.get(req);
  if (cached !== undefined) return cached;
  const result = resolveClientIpUncached(req);
  clientIpCache.set(req, result);
  return result;
}

function resolveClientIpUncached(req: IncomingMessage): string {
  const peer = normalizeIp(req.socket.remoteAddress ?? 'unknown');
  if (peer === 'unknown' || !isTrustedPeer(peer)) return peer;

  // A Cloudflare peer always carries the real client in CF-Connecting-IP, which
  // Cloudflare overwrites. X-Forwarded-For is NOT consulted here: Cloudflare
  // appends to (not replaces) the client-supplied value, so its first entry is
  // attacker-controlled and would let a client rotate its apparent IP.
  if (isCloudflareIp(peer)) {
    const cfIp = req.headers['cf-connecting-ip'];
    const value = Array.isArray(cfIp) ? cfIp[0] : cfIp;
    if (value && isIP(normalizeIp(value))) return normalizeIp(value);
    return peer;
  }

  // Loopback or a configured trusted proxy (nginx, load balancer, ...): walk
  // X-Forwarded-For from right to left and take the first address that is not
  // itself a trusted proxy — the entries further left are client-supplied.
  const xff = req.headers['x-forwarded-for'];
  const raw = Array.isArray(xff) ? xff.join(',') : xff;
  if (raw) {
    const hops = raw
      .split(',')
      .map((part) => normalizeIp(part))
      .filter((part) => isIP(part));
    for (let i = hops.length - 1; i >= 0; i--) {
      if (!isTrustedPeer(hops[i])) return hops[i];
    }
  }

  const realIp = req.headers['x-real-ip'];
  const real = Array.isArray(realIp) ? realIp[0] : realIp;
  if (real && isIP(normalizeIp(real))) return normalizeIp(real);

  return peer;
}
