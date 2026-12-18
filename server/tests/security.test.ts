import { describe, it, expect } from 'vitest';
import type { IncomingMessage } from 'node:http';
import { buildForwardHeaders } from '../src/core/headers.ts';
import { validateMasterKey } from '../src/security/secrets.ts';
import { applicationSchema } from '../src/config/schema.ts';

function fakeReq(remoteAddress: string, headers: Record<string, string> = {}): IncomingMessage {
  return { socket: { remoteAddress }, headers, url: '/', method: 'GET' } as unknown as IncomingMessage;
}

describe('buildForwardHeaders', () => {
  it('replaces client-supplied forwarding headers instead of appending them', () => {
    const req = fakeReq('203.0.113.5', {
      host: 'example.com',
      'x-forwarded-for': '1.2.3.4',
      'x-real-ip': '1.2.3.4',
      'cf-connecting-ip': '1.2.3.4',
      forwarded: 'for=1.2.3.4',
    });
    const headers = buildForwardHeaders(req);

    expect(headers['x-forwarded-for']).toBe('203.0.113.5');
    // x-real-ip is regenerated from the resolved client IP, not the spoofed value.
    expect(headers['x-real-ip']).toBe('203.0.113.5');
    expect(headers['cf-connecting-ip']).toBeUndefined();
    expect(headers['forwarded']).toBeUndefined();
  });

  it('sets X-Real-IP by default like nginx', () => {
    const req = fakeReq('198.51.100.7', { host: 'example.com' });
    expect(buildForwardHeaders(req)['x-real-ip']).toBe('198.51.100.7');
  });

  it('resolves $http_upgrade and $connection_upgrade from the client upgrade header', () => {
    const req = fakeReq('203.0.113.5', { host: 'example.com', upgrade: 'websocket' });
    const headers = buildForwardHeaders(req, {
      Upgrade: '$http_upgrade',
      Connection: '$connection_upgrade',
    });
    expect(headers['upgrade']).toBe('websocket');
    expect(headers['connection']).toBe('upgrade');
  });

  it('resolves $connection_upgrade to close when the client did not ask for an upgrade', () => {
    const req = fakeReq('203.0.113.5', { host: 'example.com' });
    const headers = buildForwardHeaders(req, {
      Upgrade: '$http_upgrade',
      Connection: '$connection_upgrade',
    });
    expect(headers['upgrade']).toBe('');
    expect(headers['connection']).toBe('close');
  });

  it('keeps unrelated request headers', () => {
    const req = fakeReq('203.0.113.5', { host: 'example.com', 'user-agent': 'curl/8' });
    expect(buildForwardHeaders(req)['user-agent']).toBe('curl/8');
  });
});

describe('validateMasterKey', () => {
  it('accepts a 64-char hex key', () => {
    expect(validateMasterKey('a'.repeat(64)).ok).toBe(true);
  });

  it('rejects the .env.example placeholder', () => {
    expect(validateMasterKey('change-me-to-32-byte-hex-key').ok).toBe(false);
  });

  it('rejects a short passphrase', () => {
    expect(validateMasterKey('short-password').ok).toBe(false);
  });

  it('accepts a long passphrase', () => {
    expect(validateMasterKey('x'.repeat(32)).ok).toBe(true);
  });
});

describe('applicationSchema dockerfile', () => {
  const base = {
    id: 'a1',
    name: 'app',
    github_account_id: 'gh-1',
    repo: 'owner/repo',
    branch: 'main',
    tag_env: 'prod' as const,
    port: 3000,
  };

  it('accepts a repo-relative Dockerfile path and a preset reference', () => {
    expect(applicationSchema.safeParse({ ...base, dockerfile: 'docker/Dockerfile' }).success).toBe(true);
    expect(applicationSchema.safeParse({ ...base, dockerfile: 'preset:node' }).success).toBe(true);
  });

  it('rejects paths that escape the repository', () => {
    expect(applicationSchema.safeParse({ ...base, dockerfile: '../../etc/cron.d/x' }).success).toBe(false);
    expect(applicationSchema.safeParse({ ...base, dockerfile: 'C:\\Windows\\evil' }).success).toBe(false);
    expect(applicationSchema.safeParse({ ...base, dockerfile: '/etc/passwd' }).success).toBe(false);
  });
});
