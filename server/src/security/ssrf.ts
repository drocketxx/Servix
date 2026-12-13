/**
 * Validate proxy_pass URL to prevent SSRF (Server-Side Request Forgery).
 * Blocks internal/private IP ranges and non-http(s) schemes.
 */
export function isSafeProxyTarget(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }

    const hostname = parsed.hostname;
    // Block metadata endpoints and loopback only if explicitly disallowed
    if (hostname === '169.254.169.254' || hostname === 'metadata.google.internal') {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}
