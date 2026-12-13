import { describe, it, expect } from 'vitest';
import { collectSystemInfo } from '../src/system/info.ts';

describe('collectSystemInfo', () => {
  it('returns a complete snapshot', async () => {
    const info = await collectSystemInfo();
    expect(info.host.hostname).toBeTruthy();
    expect(info.host.platform).toBe(process.platform);
    expect(info.cpu.cores).toBeGreaterThan(0);
    expect(info.cpu.usage).toBeGreaterThanOrEqual(0);
    expect(info.cpu.usage).toBeLessThanOrEqual(100);
    expect(info.memory.total).toBeGreaterThan(0);
    expect(info.memory.usage).toBeGreaterThanOrEqual(0);
    expect(info.memory.usage).toBeLessThanOrEqual(100);
    expect(info.process.pid).toBe(process.pid);
    expect(Array.isArray(info.network.interfaces)).toBe(true);
    expect(typeof info.docker.available).toBe('boolean');
    expect(info.timestamp).toBeGreaterThan(0);
  });

  it('computes a network rate between samples', async () => {
    const first = await collectSystemInfo();
    await new Promise((r) => setTimeout(r, 50));
    const second = await collectSystemInfo();
    expect(second.network.totals.rxRate).toBeGreaterThanOrEqual(0);
    expect(second.network.totals.txRate).toBeGreaterThanOrEqual(0);
    expect(second.network.totals.rxBytes).toBeGreaterThanOrEqual(first.network.totals.rxBytes);
  });
});
