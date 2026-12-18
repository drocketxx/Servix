import { existsSync, mkdirSync, createWriteStream, statSync, renameSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';

/**
 * Asynchronous, buffered access/error logger.
 *
 * The previous implementation used `appendFileSync` on every request, which
 * blocked the event loop and collapsed throughput under concurrency (the main
 * reason Servix was far slower than nginx). This logger buffers lines in memory
 * and flushes them with a single async write, so request handling never waits
 * on disk I/O.
 *
 * Log files are rotated when they exceed `MAX_LOG_BYTES` so they never grow
 * unbounded (a giant access.log made every append slower over time).
 */
export class Logger {
  private logDir: string;
  private streams = new Map<string, WriteStream>();
  private buffers = new Map<string, string[]>();
  private flushing = new Map<string, boolean>();
  private maxBytes: number;

  constructor(logDir: string = 'logs', maxBytes: number = 50 * 1024 * 1024) {
    this.logDir = logDir;
    this.maxBytes = maxBytes;
    if (!existsSync(logDir)) {
      mkdirSync(logDir, { recursive: true });
    }
  }

  private stream(file: string): WriteStream {
    let s = this.streams.get(file);
    if (!s) {
      s = createWriteStream(file, { flags: 'a' });
      s.on('error', () => { /* ignore: logging must never crash the server */ });
      this.streams.set(file, s);
    }
    return s;
  }

  private rotateIfNeeded(file: string): void {
    try {
      const size = statSync(file).size;
      if (size < this.maxBytes) return;
      // Close the current stream and rename the file to a timestamped backup.
      const old = this.streams.get(file);
      if (old) {
        old.end();
        this.streams.delete(file);
      }
      renameSync(file, `${file}.${Date.now()}`);
    } catch {
      /* best-effort: never let rotation break logging */
    }
  }

  private write(file: string, line: string): void {
    const buf = this.buffers.get(file) ?? [];
    buf.push(line);
    this.buffers.set(file, buf);
    // Flush on the next tick so many lines from one burst coalesce into a single
    // syscall, but we never accumulate unbounded memory.
    if (!this.flushing.get(file)) {
      this.flushing.set(file, true);
      queueMicrotask(() => this.flush(file));
    }
  }

  private flush(file: string): void {
    const buf = this.buffers.get(file) ?? [];
    this.buffers.set(file, []);
    this.flushing.set(file, false);
    if (buf.length === 0) return;
    this.rotateIfNeeded(file);
    // A single async write for the whole batch.
    this.stream(file).write(buf.join(''), 'utf8');
  }

  access(entry: string): void {
    this.write(join(this.logDir, 'access.log'), `${new Date().toISOString()} ${entry}\n`);
  }

  error(entry: string): void {
    this.write(join(this.logDir, 'error.log'), `${new Date().toISOString()} ${entry}\n`);
  }
}
