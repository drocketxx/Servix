import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, appendFileSync, createWriteStream, type WriteStream } from 'node:fs';
import { dirname, join } from 'node:path';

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

const LOG_FILE = 'requests.jsonl';

/**
 * In-memory request log with on-disk persistence.
 *
 * Entries are appended to a JSONL file so the dashboard's request history
 * survives restarts (and `servix update`, which restarts the process). The
 * file is pruned to the retention window on load and on each append, so it
 * never grows unbounded.
 */
export class RequestLogStore {
  private entries: RequestLogEntry[] = [];
  private retentionMs: number;
  private filePath: string | null;
  private stream: WriteStream | null = null;
  private pending: string[] = [];
  private flushing = false;

  constructor(retentionHours: number = 24, stateDir?: string) {
    this.retentionMs = retentionHours * 60 * 60 * 1000;
    this.filePath = stateDir ? join(stateDir, LOG_FILE) : null;
    this.load();
    this.startPeriodicRewrite();
  }

  /**
   * Periodically rewrite the JSONL file so expired entries are actually dropped
   * from disk (not just memory). Without this the file grows unbounded because
   * `rewrite()` was only called on retention change / clear.
   */
  private startPeriodicRewrite(): void {
    if (!this.filePath) return;
    const interval = setInterval(() => {
      if (this.entries.length === 0) return;
      const cutoff = Date.now() - this.retentionMs;
      if (this.entries[0].timestamp < cutoff) {
        this.rewrite();
      }
    }, 60 * 60 * 1000); // hourly
    interval.unref?.();
  }

  private load(): void {
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const raw = readFileSync(this.filePath, 'utf8');
      const cutoff = Date.now() - this.retentionMs;
      const entries: RequestLogEntry[] = [];
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const e = JSON.parse(trimmed) as RequestLogEntry;
          if (typeof e.timestamp === 'number' && e.timestamp >= cutoff) {
            entries.push(e);
          }
        } catch {
          /* skip a corrupt line */
        }
      }
      this.entries = entries;
    } catch {
      /* best-effort: start empty on read failure */
    }
  }

  private persist(entry: RequestLogEntry): void {
    if (!this.filePath) return;
    try {
      if (!existsSync(dirname(this.filePath))) {
        mkdirSync(dirname(this.filePath), { recursive: true });
      }
      // Buffer lines and flush with a single async write per tick, so request
      // handling never blocks on a synchronous disk write.
      this.pending.push(JSON.stringify(entry) + '\n');
      if (!this.flushing) {
        this.flushing = true;
        queueMicrotask(() => this.flush());
      }
    } catch {
      /* best-effort: never let logging break request handling */
    }
  }

  private flush(): void {
    this.flushing = false;
    if (this.pending.length === 0) return;
    const batch = this.pending.join('');
    this.pending = [];
    if (!this.stream) {
      this.stream = createWriteStream(this.filePath!, { flags: 'a' });
      this.stream.on('error', () => { /* best-effort */ });
    }
    this.stream.write(batch, 'utf8');
  }

  /** Synchronously flush any buffered lines (used by tests and shutdown). */
  flushSync(): void {
    if (this.pending.length === 0) return;
    const batch = this.pending.join('');
    this.pending = [];
    appendFileSync(this.filePath!, batch, 'utf8');
  }

  setRetention(hours: number): void {
    this.retentionMs = hours * 60 * 60 * 1000;
    this.prune();
    this.rewrite();
  }

  add(entry: RequestLogEntry): void {
    this.entries.push(entry);
    // Prune lazily: only when the oldest entry has actually expired. The
    // previous `prune()` ran `filter()` over the whole array on EVERY add —
    // O(n) per request, O(n²) total — which pegged the CPU at 100% once the
    // primary aggregated logs from every cluster worker.
    if (this.entries.length > 0) {
      const cutoff = Date.now() - this.retentionMs;
      if (this.entries[0].timestamp < cutoff) {
        this.prune();
      }
    }
    this.persist(entry);
  }

  private prune(): void {
    const cutoff = Date.now() - this.retentionMs;
    // Entries are appended in timestamp order, so we can drop from the front
    // instead of filtering the whole array.
    let i = 0;
    while (i < this.entries.length && this.entries[i].timestamp < cutoff) i++;
    if (i > 0) this.entries.splice(0, i);
  }

  /** Rewrite the log file so pruned entries are actually dropped from disk. */
  private rewrite(): void {
    if (!this.filePath) return;
    try {
      if (!existsSync(dirname(this.filePath))) {
        mkdirSync(dirname(this.filePath), { recursive: true });
      }
      const tmp = this.filePath + '.tmp';
      writeFileSync(tmp, this.entries.map((e) => JSON.stringify(e)).join('\n') + (this.entries.length ? '\n' : ''), 'utf8');
      renameSync(tmp, this.filePath);
    } catch {
      /* best-effort */
    }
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
    this.rewrite();
  }
}
