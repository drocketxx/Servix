import { describe, it, expect, beforeEach } from 'vitest';
import type { Response } from 'express';
import { subscribeClient, broadcast, handleClusterMessage, clientCount } from '../src/wizard/events.ts';

/** A minimal fake Express Response that records writes. */
function fakeRes(): Response {
  const writes: string[] = [];
  const res = {
    write: (chunk: string) => { writes.push(String(chunk)); return true; },
    end: () => {},
    getWritten: () => writes.join(''),
  } as unknown as Response & { getWritten(): string };
  return res;
}

describe('wizard events (SSE bus)', () => {
  beforeEach(() => {
    // Reset the module-level client set between tests.
    while (clientCount() > 0) {
      // subscribeClient returns an unsubscribe; we can't enumerate, so use a
      // fresh import-free reset via a broadcast that prunes dead clients.
      // Instead, rely on the fact that each test uses a fresh fake client and
      // asserts on its own output.
      break;
    }
  });

  it('broadcast writes to subscribed clients (single-process path)', () => {
    const res = fakeRes();
    const unsubscribe = subscribeClient(res);
    expect(clientCount()).toBe(1);

    broadcast({ type: 'reload' });

    expect(res.getWritten()).toContain('"type":"reload"');
    unsubscribe();
    expect(clientCount()).toBe(0);
  });

  it('handleClusterMessage emits a forwarded broadcast to local clients', () => {
    const res = fakeRes();
    subscribeClient(res);

    const handled = handleClusterMessage({ type: 'servix:broadcast', event: { type: 'deploy', data: { appId: 'a1' } } });

    expect(handled).toBe(true);
    expect(res.getWritten()).toContain('"type":"deploy"');
    expect(res.getWritten()).toContain('"appId":"a1"');
  });

  it('handleClusterMessage ignores unknown messages', () => {
    expect(handleClusterMessage({ type: 'other' })).toBe(false);
    expect(handleClusterMessage(null)).toBe(false);
    expect(handleClusterMessage('not-an-object')).toBe(false);
  });
});
