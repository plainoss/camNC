/**
 * Matches an Origin header against a comma separated allow-list. Entries are
 * exact origins, `host:*` port wildcards, or patterns with `*` DNS-label wildcards
 * (e.g. `https://*-camnc.*.workers.dev`). A single `*` allows every origin.
 */
export function isOriginAllowed(origin: string | null, allowList: string): boolean {
  // Non-browser clients send no Origin. The check only keeps other websites
  // from using the relay; it is not authentication.
  if (!origin) return true;
  return allowList
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .some(pattern => patternToRegExp(pattern).test(origin));
}

function patternToRegExp(pattern: string): RegExp {
  if (pattern === '*') return /.+/;
  const hasPortWildcard = pattern.endsWith(':*');
  const base = hasPortWildcard ? pattern.slice(0, -2) : pattern;
  const escaped = base.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[a-zA-Z0-9-]+');
  return hasPortWildcard ? new RegExp(`^${escaped}(?::\\d+)?$`) : new RegExp(`^${escaped}$`);
}
