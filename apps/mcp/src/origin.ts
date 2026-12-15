/**
 * Matches an Origin header against a comma-separated allow-list of exact origins
 * or `*` wildcard patterns (e.g. `https://*.workers.dev`).
 */
export function isOriginAllowed(origin: string | null, allowList: string): boolean {
  // Non-browser clients send no Origin; browser WebSocket upgrades always send one.
  if (!origin) return true;
  return allowList
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean)
    .some(pattern => patternToRegExp(pattern).test(origin));
}

function patternToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*');
  return new RegExp(`^${escaped}$`);
}
