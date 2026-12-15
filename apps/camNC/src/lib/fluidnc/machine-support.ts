import { isDemoMode } from '@/lib/demo/demo-mode';
import { isDesktopApp } from '@/lib/desktop/is-desktop';
import { normalizeHost } from '@wbcnc/fluidnc';
import { isLanHost } from '@wbcnc/public-config/network';

/** First Chrome/Edge version that applies Local Network Access to WebSockets (and lifts mixed content for them). */
export const kMinChromeVersion = 147;

export interface MachineSupport {
  supported: boolean;
  /** Human readable reason when unsupported */
  reason?: string;
}

interface UADataBrand {
  brand: string;
  version: string;
}

export function chromiumVersion(nav: Pick<Navigator, 'userAgent'> & { userAgentData?: { brands?: UADataBrand[] } }): number | null {
  const brands = nav.userAgentData?.brands;
  if (brands?.length) {
    const brand = brands.find(b => /Google Chrome|Microsoft Edge|Chromium/.test(b.brand));
    return brand ? Number(brand.version) : null;
  }
  const match = nav.userAgent.match(/(?:Chrome|Edg|Chromium)\/(\d+)/);
  return match ? Number(match[1]) : null;
}

/**
 * The machine connection needs a plain `ws://` socket to the controller. From the HTTPS app that only works
 * in Chrome/Edge 147+, where granting local network access also lifts mixed-content blocking. From a plain
 * HTTP origin (local dev server) any browser can open it.
 */
export function machineSupport(
  nav: Navigator & { userAgentData?: { brands?: UADataBrand[] } } = navigator,
  protocol = location.protocol
): MachineSupport {
  // The demo machine is simulated in the page, so it works in every browser. The desktop app connects from Rust.
  if (isDemoMode() || isDesktopApp() || protocol === 'http:') return { supported: true };
  const version = chromiumVersion(nav);
  if (version === null) return { supported: false, reason: 'Machine control needs Chrome or Edge (version 147 or later).' };
  if (version < kMinChromeVersion) {
    return { supported: false, reason: `Machine control needs Chrome or Edge ${kMinChromeVersion} or later (you have ${version}).` };
  }
  return { supported: true };
}

/** Hostname part of what the user typed, or null only when the input itself is empty. */
function parseHostForCheck(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const raw = normalizeHost(trimmed).toLowerCase();
  // Reject empty host-after-scheme (e.g. `http://`) and userinfo (`:80@evil.com`, `user@192.168.1.1`) rather than treating as empty.
  if (!raw || raw.includes('@')) return raw || trimmed;
  if (raw.startsWith('[')) {
    const close = raw.indexOf(']');
    if (close <= 1) return raw;
    const rest = raw.slice(close + 1);
    if (rest && !/^:\d+$/.test(rest)) return raw;
    return raw.slice(0, close + 1);
  }
  const firstColon = raw.indexOf(':');
  if (firstColon > 0 && firstColon === raw.lastIndexOf(':') && /^:\d+$/.test(raw.slice(firstColon))) {
    return raw.slice(0, firstColon);
  }
  return raw;
}

/**
 * Chrome lifts mixed-content blocking for the controller's `ws://` socket only when it can tell from the host
 * itself that it is on the local network: a private IP address or a `.local` name. Any other name
 * (`fluidnc`, `fluidnc.fritz.box`) is blocked from the HTTPS app, even when it resolves to a LAN address.
 * Returns why the host cannot be used, or `null` when it can.
 */
export function hostBlockedReason(input: string, protocol = location.protocol): string | null {
  if (isDesktopApp()) return desktopHostBlockedReason(input);
  if (protocol !== 'https:' || isDemoMode()) return null;
  const host = parseHostForCheck(input);
  if (!host) return null;
  const bare = host.replace(/\.$/, '');
  const isIpLiteral = /^\d+\.\d+\.\d+\.\d+$/.test(bare) || bare.startsWith('[');
  if (
    isLanHost(bare, { allowSingleLabel: false }) &&
    (bare === 'localhost' || bare.endsWith('.localhost') || bare.endsWith('.local') || isIpLiteral)
  ) {
    return null;
  }
  return `Chrome blocks "${host}" from the HTTPS app: only a local IP address (like 192.168.1.20) or a .local name is allowed. Enter the controller's IP address instead (shown on the FluidNC WebUI or in your router).`;
}

/** The desktop app reaches the controller through Rust, but its file uploads may only go to private IPs and LAN names. */
function desktopHostBlockedReason(input: string): string | null {
  const host = parseHostForCheck(input);
  if (!host || isLanHost(host, { allowSingleLabel: false })) return null;
  return `The desktop app only connects to controllers on your local network: enter its IP address (like 192.168.1.20) or a name ending in .local, .lan or .fritz.box.`;
}

function isLoopback(host: string) {
  return /^(localhost|127\.|\[?::1\]?)/.test(host);
}

/** Whether this page itself is served from this computer (e.g. the dev server), which needs no local network permission. */
export function isLoopbackPage() {
  return typeof location !== 'undefined' && isLoopback(location.hostname);
}

/** Query Chrome's local/loopback network permission. Returns `null` where the browser has no such permission. */
export async function localNetworkPermission(host: string): Promise<PermissionState | null> {
  const names = isLoopback(host) ? ['loopback-network', 'local-network-access'] : ['local-network', 'local-network-access'];
  for (const name of names) {
    try {
      const status = await navigator.permissions.query({ name: name as PermissionName });
      return status.state;
    } catch {
      // Unknown permission name in this browser version.
    }
  }
  return null;
}
