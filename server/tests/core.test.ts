import { describe, it, expect } from 'vitest';
import { RateLimiter } from '../src/core/ratelimit.ts';
import { findMatchingServer } from '../src/core/matcher.ts';
import type { ServerConfig } from '../src/config/types.ts';

describe('RateLimiter', () => {
  it('allows up to the limit then blocks', () => {
    const limiter = new RateLimiter(3);
    expect(limiter.allow('ip')).toBe(true);
    expect(limiter.allow('ip')).toBe(true);
    expect(limiter.allow('ip')).toBe(true);
    expect(limiter.allow('ip')).toBe(false);
  });

  it('tracks keys independently', () => {
    const limiter = new RateLimiter(1);
    expect(limiter.allow('a')).toBe(true);
    expect(limiter.allow('b')).toBe(true);
    expect(limiter.allow('a')).toBe(false);
  });
});

describe('findMatchingServer', () => {
  const servers = [
    { server_name: 'example.com', listen: 80, locations: [{ path: '/' }] },
    { server_name: '*.example.com', listen: 80, locations: [{ path: '/' }] },
    { server_name: 'api.test.io', listen: 80, locations: [{ path: '/' }] },
  ] as ServerConfig[];

  it('matches an exact host (ignoring port)', () => {
    expect(findMatchingServer(servers, 'example.com:8080')?.server_name).toBe('example.com');
  });

  it('matches a wildcard subdomain', () => {
    expect(findMatchingServer(servers, 'app.example.com')?.server_name).toBe('*.example.com');
  });

  it('returns undefined for an unknown host', () => {
    expect(findMatchingServer(servers, 'nope.org')).toBeUndefined();
  });
});
