export interface IsLanHostOptions {
  /** Allow bare single-label hostnames without dots (e.g. `fluidnc`, `cam`). Defaults to `false`. */
  allowSingleLabel?: boolean;
}

const LAN_SUFFIXES = ['.local', '.lan', '.home', '.home.arpa', '.internal', '.localdomain', '.fritz.box'] as const;

function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    octets.push(n);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isPrivateIpv4([a, b]: [number, number, number, number]): boolean {
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  return false;
}

function parseIpv6(raw: string): number[] | null {
  // Strip optional zone ID (e.g. fe80::1%eth0)
  const zoneIdx = raw.indexOf('%');
  const addr = zoneIdx >= 0 ? raw.slice(0, zoneIdx) : raw;
  if (!addr.includes(':')) return null;

  // Handle embedded IPv4 suffix like ::ffff:192.168.1.1
  let ipv6Part = addr;
  let embeddedV4: [number, number, number, number] | null = null;
  const lastColon = addr.lastIndexOf(':');
  const tail = addr.slice(lastColon + 1);
  if (tail.includes('.')) {
    embeddedV4 = parseIpv4(tail);
    if (!embeddedV4) return null;
    ipv6Part = lastColon > 0 && addr[lastColon - 1] === ':' ? addr.slice(0, lastColon + 1) : addr.slice(0, lastColon);
  }

  const targetSegments = embeddedV4 ? 6 : 8;
  const doubleColonParts = ipv6Part.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (side === '') return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      out.push(parseInt(token, 16));
    }
    return out;
  };

  let segments: number[];
  if (doubleColonParts.length === 2) {
    const left = parseSide(doubleColonParts[0]!);
    const right = parseSide(doubleColonParts[1]!);
    if (!left || !right) return null;
    const fill = targetSegments - (left.length + right.length);
    if (fill < 1) return null;
    segments = [...left, ...Array<number>(fill).fill(0), ...right];
  } else {
    const parsed = parseSide(ipv6Part);
    if (!parsed || parsed.length !== targetSegments) return null;
    segments = parsed;
  }

  if (embeddedV4) {
    segments.push((embeddedV4[0] << 8) | embeddedV4[1], (embeddedV4[2] << 8) | embeddedV4[3]);
  }
  return segments.length === 8 ? segments : null;
}

function isPrivateIpv6(segments: number[]): boolean {
  // ::1 loopback
  if (segments.slice(0, 7).every(s => s === 0) && segments[7] === 1) return true;
  const first = segments[0]!;
  // fc00::/7 ULA (fc00..fdff)
  if ((first & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local (fe80..febf)
  if ((first & 0xffc0) === 0xfe80) return true;
  // ::ffff:0:0/96 IPv4-mapped IPv6
  if (segments[0] === 0 && segments[1] === 0 && segments[2] === 0 && segments[3] === 0 && segments[4] === 0 && segments[5] === 0xffff) {
    const v4: [number, number, number, number] = [
      (segments[6]! >> 8) & 0xff,
      segments[6]! & 0xff,
      (segments[7]! >> 8) & 0xff,
      segments[7]! & 0xff,
    ];
    return isPrivateIpv4(v4);
  }
  return false;
}

function stripHostWrapper(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || /[\s/@?#]/.test(trimmed)) return null;

  let host = trimmed;
  if (host.startsWith('[')) {
    const closeBracket = host.indexOf(']');
    if (closeBracket <= 1) return null;
    const rest = host.slice(closeBracket + 1);
    if (rest && !/^:\d+$/.test(rest)) return null;
    host = host.slice(1, closeBracket);
  } else {
    // Only strip `:port` when there is a single colon (IPv4 or hostname:port, not bare IPv6).
    const firstColon = host.indexOf(':');
    if (firstColon >= 0 && firstColon === host.lastIndexOf(':')) {
      const port = host.slice(firstColon + 1);
      if (!/^\d+$/.test(port)) return null;
      host = host.slice(0, firstColon);
    }
  }

  // Strip trailing DNS root dot(s) only once for FQDN normalization.
  if (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  return host || null;
}

/**
 * Returns `true` when `host` is a loopback, RFC1918/link-local IPv4, private/link-local IPv6,
 * or local mDNS/LAN DNS host. Accepts bare hostnames, `host:port`, `[ipv6]`, and `[ipv6]:port`.
 */
export function isLanHost(host: string, options?: IsLanHostOptions): boolean {
  const normalized = stripHostWrapper(host);
  if (!normalized) return false;

  if (normalized === 'localhost' || normalized.endsWith('.localhost')) {
    return true;
  }

  const ipv4 = parseIpv4(normalized);
  if (ipv4) {
    return isPrivateIpv4(ipv4);
  }

  if (normalized.includes(':')) {
    const ipv6 = parseIpv6(normalized);
    return ipv6 !== null && isPrivateIpv6(ipv6);
  }

  if (LAN_SUFFIXES.some(suffix => normalized.endsWith(suffix) && normalized.length > suffix.length)) {
    return true;
  }

  if (!normalized.includes('.')) {
    return options?.allowSingleLabel ?? false;
  }

  return false;
}
