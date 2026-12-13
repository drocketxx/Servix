export interface BlockEntry {
  blockedUntil: number;
  reason: string;
}

/**
 * Adaptive rate limiter: detects attack patterns (burst, repeated 4xx/5xx)
 * and auto-blocks suspicious IPs temporarily.
 */
export class AdaptiveRateLimiter {
  private requests = new Map<string, number[]>();
  private errorCount = new Map<string, number>();
  private blocked = new Map<string, BlockEntry>();
  private blockDurationMs: number;

  constructor(blockDurationMs: number = 5 * 60 * 1000) {
    this.blockDurationMs = blockDurationMs;
  }

  isBlocked(ip: string): boolean {
    const entry = this.blocked.get(ip);
    if (!entry) return false;
    if (Date.now() > entry.blockedUntil) {
      this.blocked.delete(ip);
      return false;
    }
    return true;
  }

  block(ip: string, reason: string): void {
    this.blocked.set(ip, { blockedUntil: Date.now() + this.blockDurationMs, reason });
  }

  recordRequest(ip: string): void {
    const now = Date.now();
    const arr = this.requests.get(ip) ?? [];
    arr.push(now);
    // Keep last 10 seconds
    const cutoff = now - 10 * 1000;
    this.requests.set(ip, arr.filter((t) => t >= cutoff));
  }

  recordError(ip: string): void {
    this.errorCount.set(ip, (this.errorCount.get(ip) ?? 0) + 1);
  }

  /**
   * Evaluate whether the IP should be blocked based on heuristics.
   */
  evaluate(ip: string): boolean {
    const now = Date.now();
    const recent = (this.requests.get(ip) ?? []).filter((t) => t >= now - 10 * 1000);
    const errors = this.errorCount.get(ip) ?? 0;

    // Burst: > 200 requests in 10s
    if (recent.length > 200) {
      this.block(ip, 'burst');
      return true;
    }

    // Repeated errors: > 20 4xx/5xx in short window
    if (errors > 20) {
      this.block(ip, 'repeated-errors');
      return true;
    }

    return false;
  }
}
