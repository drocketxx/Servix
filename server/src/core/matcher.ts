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
 * Precomputed index for O(1) hostname → server lookup.
 *
 * The previous implementation did a linear scan of every server (twice) on
 * every request, so response latency grew linearly with the number of domains
 * configured. This index maps exact hostnames to their server in a hash map and
 * keeps the wildcard patterns in a short list (wildcards are rare), so lookup
 * is O(1) for exact matches and O(#wildcards) otherwise.
 */
interface ServerIndex {
  byHost: Map<string, { server_name: string }>;
  wildcards: { pattern: string; server: { server_name: string } }[];
}

let indexCache = new WeakMap<object, ServerIndex>();

/**
 * Invalidate the cached index. Called on config reload, because domains are
 * added/removed by mutating the `servers` array in place (push/splice), so the
 * array identity does not change and a purely identity-keyed cache would go
 * stale. Clearing the whole cache is safe: there is effectively one active
 * config at a time.
 */
export function invalidateServerIndex(): void {
  indexCache = new WeakMap<object, ServerIndex>();
}

function buildIndex(servers: { server_name: string }[]): ServerIndex {
  const byHost = new Map<string, { server_name: string }>();
  const wildcards: { pattern: string; server: { server_name: string } }[] = [];
  for (const s of servers) {
    const name = s.server_name;
    if (name.startsWith('*.')) {
      wildcards.push({ pattern: name.toLowerCase(), server: s });
    } else {
      byHost.set(name.toLowerCase(), s);
    }
  }
  // Sort wildcards by suffix length (descending) so the most specific wildcard
  // (`*.a.example.com`) wins over a less specific one (`*.example.com`).
  wildcards.sort((a, b) => b.pattern.length - a.pattern.length);
  return { byHost, wildcards };
}

function getIndex(servers: { server_name: string }[]): ServerIndex {
  let idx = indexCache.get(servers as unknown as object);
  if (!idx) {
    idx = buildIndex(servers);
    // WeakMap key must be an object; servers is an array (object).
    indexCache.set(servers as unknown as object, idx);
  }
  return idx;
}

/**
 * Find the most specific matching server config for a hostname.
 * Exact match wins over wildcard. Lookup is O(1) for exact hostnames and
 * O(#wildcards) otherwise — independent of the total number of servers.
 */
export function findMatchingServer(
  servers: { server_name: string }[],
  hostname: string,
): { server_name: string } | undefined {
  // Cache the index on the servers array identity. The config object (and thus
  // its servers array) is replaced on every reload, so a new index is built
  // automatically; between reloads we reuse the same index.
  const idx = getIndex(servers);

  const host = hostname.toLowerCase().split(':')[0];
  const exact = idx.byHost.get(host);
  if (exact) return exact;

  for (const { pattern, server } of idx.wildcards) {
    const suffix = pattern.slice(1); // ".example.com"
    if (host.endsWith(suffix) && host.length > suffix.length) return server;
  }

  return undefined;
}
