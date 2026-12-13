export interface RequestLogEntry {
  timestamp: number;
  method: string;
  path: string;
  status: number;
  host: string;
  /** Real client IP (resolved through trusted proxies). */
  ip: string;
  duration: number;
}

export class RequestLogStore {
  private entries: RequestLogEntry[] = [];
  private retentionMs: number;

  constructor(retentionHours: number = 24) {
    this.retentionMs = retentionHours * 60 * 60 * 1000;
  }

  setRetention(hours: number): void {
    this.retentionMs = hours * 60 * 60 * 1000;
    this.prune();
  }

  add(entry: RequestLogEntry): void {
    this.entries.push(entry);
    this.prune();
  }

  private prune(): void {
    const cutoff = Date.now() - this.retentionMs;
    this.entries = this.entries.filter((e) => e.timestamp >= cutoff);
  }

  list(filter?: { path?: string; host?: string; status?: number; ip?: string; from?: number; to?: number }): RequestLogEntry[] {
    let result = this.entries;
    if (filter?.path) result = result.filter((e) => e.path.includes(filter.path!));
    if (filter?.host) result = result.filter((e) => e.host.includes(filter.host!));
    if (filter?.status) result = result.filter((e) => e.status === filter.status);
    if (filter?.ip) result = result.filter((e) => (e.ip ?? '').includes(filter.ip!));
    if (filter?.from) result = result.filter((e) => e.timestamp >= filter.from!);
    if (filter?.to) result = result.filter((e) => e.timestamp <= filter.to!);
    return result;
  }

  clear(): void {
    this.entries = [];
  }
}
