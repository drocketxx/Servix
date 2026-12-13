import { describe, it, expect } from 'vitest';
import { isCloudflareIp, isLoopback, normalizeIp, resolveClientIp, setTrustedProxies } from '../src/security/trusted-proxy.ts';
import type { IncomingMessage } from 'node:http';

function fakeReq(remoteAddress: string, headers: Record<string, string> = {}): IncomingMessage {
  return { socket: { remoteAddress }, headers } as unknown as IncomingMessage;
}

describe('trusted-proxy', () => {
  it('normalizes IPv4-mapped IPv6 addresses', () => {
    expect(normalizeIp('::ffff:1.2.3.4')).toBe('1.2.3.4');
    expect(normalizeIp(' 1.2.3.4 ')).toBe('1.2.3.4');
  });

  it('detects loopback', () => {
    expect(isLoopback('127.0.0.1')).toBe(true);
    expect(isLoopback('::1')).toBe(true);
    expect(isLoopback('8.8.8.8')).toBe(false);
  });

  it('detects Cloudflare ranges', () => {
    expect(isCloudflareIp('104.16.0.1')).toBe(true);
    expect(isCloudflareIp('172.64.1.1')).toBe(true);
    expect(isCloudflareIp('8.8.8.8')).toBe(false);
  });

  it('ignores X-Forwarded-For from an untrusted peer', () => {
    setTrustedProxies([]);
    const req = fakeReq('8.8.8.8', { 'x-forwarded-for': '1.1.1.1' });
    expect(resolveClientIp(req)).toBe('8.8.8.8');
  });

  it('honours X-Forwarded-For from loopback', () => {
    setTrustedProxies([]);
    const req = fakeReq('127.0.0.1', { 'x-forwarded-for': '1.1.1.1' });
    expect(resolveClientIp(req)).toBe('1.1.1.1');
  });

  it('ignores a spoofed client entry to the left of the trusted proxy hop', () => {
    setTrustedProxies([]);
    // The client sent "9.9.9.9"; nginx appended the real peer (1.1.1.1).
    const req = fakeReq('127.0.0.1', { 'x-forwarded-for': '9.9.9.9, 1.1.1.1' });
    expect(resolveClientIp(req)).toBe('1.1.1.1');
  });

  it('does not trust X-Forwarded-For from a Cloudflare peer without CF-Connecting-IP', () => {
    setTrustedProxies([]);
    const req = fakeReq('104.16.0.1', { 'x-forwarded-for': '9.9.9.9' });
    expect(resolveClientIp(req)).toBe('104.16.0.1');
  });

  it('prefers CF-Connecting-IP from a Cloudflare peer', () => {
    setTrustedProxies([]);
    const req = fakeReq('104.16.0.1', { 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '1.1.1.1' });
    expect(resolveClientIp(req)).toBe('203.0.113.9');
  });

  it('honours X-Forwarded-For from a configured trusted proxy', () => {
    setTrustedProxies(['10.0.0.0/8']);
    const req = fakeReq('10.1.2.3', { 'x-forwarded-for': '198.51.100.7' });
    expect(resolveClientIp(req)).toBe('198.51.100.7');
    setTrustedProxies([]);
  });
});
