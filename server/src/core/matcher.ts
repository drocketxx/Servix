/**
 * Match a hostname against a server_name pattern.
 * Supports wildcard `*.example.com` and exact match `example.com`.
 */
export function matchServerName(pattern: string, hostname: string): boolean {
  const host = hostname.toLowerCase().split(':')[0];
  const pat = pattern.toLowerCase();

  if (pat.startsWith('*.')) {
    const suffix = pat.slice(1); // ".example.com"
    return host.endsWith(suffix) && host.length > suffix.length;
  }

  return pat === host;
}

/**
 * Find the most specific matching server config for a hostname.
 * Exact match wins over wildcard.
 */
export function findMatchingServer(
  servers: { server_name: string }[],
  hostname: string,
): { server_name: string } | undefined {
  const exact = servers.find((s) => matchServerName(s.server_name, hostname) && !s.server_name.startsWith('*.'));
  if (exact) return exact;
  return servers.find((s) => matchServerName(s.server_name, hostname));
}
