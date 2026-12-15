import { isDemoMode } from '../demo/demo-mode';

export type ZZeroSource = 'probe' | 'zero-here' | 'macro' | 'console' | 'detected' | 'restored' | 'confirmed';
export type ZZeroTier = 'verified' | 'prior' | 'needed';

export interface ZZeroRecord {
  wcoZ: number;
  at: number;
  source: ZZeroSource;
}

export const kWcoZTolerance = 0.01;
export const kZZeroMaxAgeMs = 24 * 60 * 60 * 1000;

const kStorageKey = 'camnc-z-zero';
const kValidSources = new Set<ZZeroSource>(['probe', 'zero-here', 'macro', 'console', 'detected', 'restored', 'confirmed']);

/** Whether G-code lines explicitly probe Z (G38.2–5) or set a Z work offset (G10 L2/L20 Z, G92 Z). */
export function commandSetsZZero(gcode: string): boolean {
  for (const raw of gcode.split('\n')) {
    const line = raw
      .replace(/\(.*?\)/g, ' ')
      .replace(/;.*$/, '')
      .trim()
      .toUpperCase();
    if (!line) continue;
    const hasZ = /(?<![A-Z])Z\s*-?(?:\d+\.?\d*|\.\d+)/.test(line);
    if (!hasZ) continue;
    if (/(?<![A-Z])G38\.[2-5](?![0-9.])/.test(line)) return true;
    if (/(?<![A-Z])G10(?![0-9.])/.test(line) && /(?<![A-Z])L20?(?![0-9.])/.test(line)) return true;
    if (/(?<![A-Z])G92(?![0-9.])/.test(line)) return true;
  }
  return false;
}

function storage(): Storage | null {
  if (isDemoMode() || typeof localStorage === 'undefined') return null;
  return localStorage;
}

export function saveZZero(host: string, record: ZZeroRecord): void {
  const store = storage();
  if (!store || !host || !Number.isFinite(record.wcoZ) || !Number.isFinite(record.at)) return;
  try {
    store.setItem(`${kStorageKey}:${host}`, JSON.stringify(record));
  } catch {
    // Ignore quota or private-browsing storage errors.
  }
}

export function loadZZero(host: string, now = Date.now()): ZZeroRecord | null {
  const store = storage();
  if (!store || !host) return null;
  try {
    const raw = store.getItem(`${kStorageKey}:${host}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ZZeroRecord> | null;
    if (
      !parsed ||
      typeof parsed.wcoZ !== 'number' ||
      !Number.isFinite(parsed.wcoZ) ||
      typeof parsed.at !== 'number' ||
      !Number.isFinite(parsed.at) ||
      typeof parsed.source !== 'string' ||
      !kValidSources.has(parsed.source as ZZeroSource)
    ) {
      return null;
    }
    if (now < parsed.at || now - parsed.at > kZZeroMaxAgeMs) return null;
    return { wcoZ: parsed.wcoZ, at: parsed.at, source: parsed.source as ZZeroSource };
  } catch {
    return null;
  }
}

export function clearZZero(host: string): void {
  const store = storage();
  if (!store || !host) return;
  try {
    store.removeItem(`${kStorageKey}:${host}`);
  } catch {
    // Ignore storage errors.
  }
}

export function resolveZZeroTier(input: {
  zZeroedAt: number | null;
  gcodeSetsZ: boolean;
  wcoZ: number | null;
  workKnown: boolean;
  invalidatedReason: string | null;
}): ZZeroTier {
  if (input.gcodeSetsZ || input.zZeroedAt !== null) return 'verified';
  if (input.invalidatedReason !== null) return 'needed';
  if (input.workKnown && input.wcoZ !== null && Math.abs(input.wcoZ) > kWcoZTolerance) return 'prior';
  return 'needed';
}

export function formatZZeroAge(at: number, now = Date.now()): string {
  const elapsedMs = Math.max(0, now - at);
  if (elapsedMs < 60_000) return 'just now';
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return 'earlier';
}

const kSourceLabels: Record<ZZeroSource, string> = {
  probe: 'probed',
  'zero-here': 'zeroed here',
  macro: 'via macro',
  console: 'via console',
  detected: 'detected',
  restored: 'restored',
  confirmed: 'confirmed',
};

export function zZeroSourceLabel(source: ZZeroSource | null): string {
  return source ? kSourceLabels[source] : 'set';
}

export function formatWcoZ(z: number): string {
  const rounded = Math.abs(z) < 0.005 ? 0 : z;
  return `${rounded < 0 ? '−' : ''}${Math.abs(rounded).toFixed(2)}`;
}
