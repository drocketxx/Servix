export interface RateLimitEntry {
  count: number;
  windowStart: number;
}

export class RateLimiter {
  private buckets = new Map<string, RateLimitEntry>();
  private limit: number;
  private windowMs: number;

  constructor(requestsPerMinute: number = 100) {
    this.limit = requestsPerMinute;
    this.windowMs = 60 * 1000;
  }

  /**
   * Returns true if the request is allowed, false if rate-limited.
   */
  allow(key: string): boolean {
    const now = Date.now();
    const entry = this.buckets.get(key);

    if (!entry || now - entry.windowStart >= this.windowMs) {
      this.buckets.set(key, { count: 1, windowStart: now });
      return true;
    }

    entry.count++;
    if (entry.count > this.limit) {
      return false;
    }
    return true;
  }

  reset(): void {
    this.buckets.clear();
  }
}
