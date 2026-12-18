import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RequestLogStore } from '../src/dashboard/store.ts';

describe('RequestLogStore persistence', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'servix-logstore-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const entry = (overrides: Partial<RequestLogEntry> = {}): RequestLogEntry => ({
    timestamp: Date.now(),
    method: 'GET',
    path: '/',
    status: 200,
    host: 'example.com',
    ip: '1.2.3.4',
    duration: 5,
    ...overrides,
  });

  it('persists entries to disk and reloads them', () => {
    const store = new RequestLogStore(24, dir);
    store.add(entry({ path: '/a', status: 200 }));
    store.add(entry({ path: '/b', status: 500 }));
    store.flushSync();

    const file = join(dir, 'requests.jsonl');
    expect(existsSync(file)).toBe(true);

    // A fresh store pointed at the same dir must reload the persisted entries.
    const reloaded = new RequestLogStore(24, dir);
    const paths = reloaded.list().map((e) => e.path).sort();
    expect(paths).toEqual(['/a', '/b']);
  });

  it('drops expired entries on reload', () => {
    const store = new RequestLogStore(24, dir);
    store.add(entry({ path: '/old', timestamp: Date.now() - 48 * 60 * 60 * 1000 }));
    store.add(entry({ path: '/new', timestamp: Date.now() }));
    store.flushSync();

    const reloaded = new RequestLogStore(24, dir);
    const paths = reloaded.list().map((e) => e.path);
    expect(paths).toContain('/new');
    expect(paths).not.toContain('/old');
  });

  it('clear() empties both memory and disk', () => {
    const store = new RequestLogStore(24, dir);
    store.add(entry({ path: '/x' }));
    store.clear();

    expect(store.list()).toEqual([]);

    const reloaded = new RequestLogStore(24, dir);
    expect(reloaded.list()).toEqual([]);
  });

  it('works without a state dir (in-memory only)', () => {
    const store = new RequestLogStore(24);
    store.add(entry({ path: '/mem' }));
    expect(store.list()).toHaveLength(1);
  });
});
