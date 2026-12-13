import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  PorkbunClient,
  PorkbunError,
  describePorkbunError,
  subdomainOf,
} from '../src/porkbun/client.ts';

function mockFetch(handler: (url: string, init: RequestInit) => { status?: number; body: unknown }) {
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const { status = 200, body } = handler(url, init);
    return new Response(JSON.stringify(body), { status });
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('subdomainOf', () => {
  it('maps the apex to an empty label and subdomains to their label', () => {
    expect(subdomainOf('example.com', 'example.com')).toBe('');
    expect(subdomainOf('www.example.com', 'example.com')).toBe('www');
    expect(subdomainOf('a.b.example.com', 'example.com')).toBe('a.b');
    expect(subdomainOf('EXAMPLE.com.', 'example.com')).toBe('');
  });
});

describe('PorkbunClient', () => {
  it('sends the API key headers and returns the domain count', async () => {
    const calls = mockFetch(() => ({ body: { status: 'SUCCESS', count: 2, domains: [{}, {}] } }));
    const client = new PorkbunClient({ apiKey: 'pk1_test', secretKey: 'sk1_test' });
    const result = await client.ping();

    expect(result.domainCount).toBe(2);
    expect(calls[0].url).toContain('/domain/listAll');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['X-API-Key']).toBe('pk1_test');
    expect(headers['X-Secret-API-Key']).toBe('sk1_test');
  });

  it('normalizes the domain list', async () => {
    mockFetch(() => ({
      body: {
        status: 'SUCCESS',
        domains: [
          { domain: 'Example.COM', status: 'ACTIVE', tld: 'com', expireDate: '2027-01-01 00:00:00', apiAccess: 1 },
          { domain: 'example.com', status: 'ACTIVE', tld: 'com' },
        ],
      },
    }));
    const client = new PorkbunClient({ apiKey: 'k', secretKey: 's' });
    const domains = await client.listDomains();

    expect(domains).toHaveLength(1);
    expect(domains[0].domain).toBe('example.com');
    expect(domains[0].apiAccess).toBe(1);
  });

  it('lists domains newest first (addedDate), then by name', async () => {
    mockFetch(() => ({
      body: {
        status: 'SUCCESS',
        domains: [
          { domain: 'old.com', status: 'ACTIVE', tld: 'com', addedDate: '2024-01-01 00:00:00' },
          { domain: 'new.com', status: 'ACTIVE', tld: 'com', addedDate: '2026-11-01 00:00:00' },
          { domain: 'mid.com', status: 'ACTIVE', tld: 'com', addedDate: '2025-06-01 00:00:00' },
          { domain: 'nodate.com', status: 'ACTIVE', tld: 'com' },
        ],
      },
    }));
    const client = new PorkbunClient({ apiKey: 'k', secretKey: 's' });
    const domains = await client.listDomains();

    expect(domains.map((d) => d.domain)).toEqual(['new.com', 'mid.com', 'old.com', 'nodate.com']);
  });

  it('throws a PorkbunError with a friendly message on ERROR', async () => {
    mockFetch(() => ({
      status: 400,
      body: { status: 'ERROR', code: 'API_ACCESS_DISABLED', message: 'API access is disabled' },
    }));
    const client = new PorkbunClient({ apiKey: 'k', secretKey: 's' });

    await expect(client.getNameservers('example.com')).rejects.toThrow(/API access is disabled for this domain/);
    await expect(client.getNameservers('example.com')).rejects.toBeInstanceOf(PorkbunError);
  });

  it('updates an existing A record instead of creating a duplicate', async () => {
    const calls = mockFetch((url) => {
      if (url.includes('/dns/retrieve/')) {
        return {
          body: {
            status: 'SUCCESS',
            records: [
              { id: '111', name: 'www.example.com', type: 'A', content: '1.1.1.1' },
              { id: '222', name: 'example.com', type: 'A', content: '2.2.2.2' },
            ],
          },
        };
      }
      return { body: { status: 'SUCCESS' } };
    });
    const client = new PorkbunClient({ apiKey: 'k', secretKey: 's' });
    const result = await client.upsertARecord('example.com', 'www.example.com', '9.9.9.9');

    expect(result.id).toBe('111');
    const edit = calls.find((c) => c.url.includes('/dns/edit/example.com/111'));
    expect(edit).toBeTruthy();
    expect(JSON.parse(String(edit!.init.body))).toMatchObject({ content: '9.9.9.9' });
    expect(calls.some((c) => c.url.includes('/dns/create/'))).toBe(false);
  });

  it('creates an A record when none exists', async () => {
    const calls = mockFetch((url) => {
      if (url.includes('/dns/retrieve/')) return { body: { status: 'SUCCESS', records: [] } };
      return { body: { status: 'SUCCESS', id: 42 } };
    });
    const client = new PorkbunClient({ apiKey: 'k', secretKey: 's' });
    const result = await client.upsertARecord('example.com', 'example.com', '9.9.9.9');

    expect(result.id).toBe('42');
    const create = calls.find((c) => c.url.includes('/dns/create/example.com'));
    expect(JSON.parse(String(create!.init.body))).toMatchObject({ name: '', type: 'A', content: '9.9.9.9' });
  });

  it('surfaces advisory warnings from nameserver updates', async () => {
    mockFetch(() => ({ body: { status: 'SUCCESS', warnings: ['not delegated to Porkbun'] } }));
    const client = new PorkbunClient({ apiKey: 'k', secretKey: 's' });
    const warnings = await client.updateNameservers('example.com', ['a.ns.cloudflare.com', 'b.ns.cloudflare.com']);
    expect(warnings).toEqual(['not delegated to Porkbun']);
  });
});

describe('CloudflareClient zone creation', () => {
  it('falls back to /memberships when the token cannot list accounts', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(String(url));
      if (String(url).endsWith('/accounts')) {
        return new Response(JSON.stringify({ success: false, result: [], errors: [{ message: 'Unauthorized' }] }), { status: 403 });
      }
      if (String(url).endsWith('/memberships')) {
        return new Response(JSON.stringify({ success: true, result: [{ account: { id: 'acc-123', name: 'Me' } }] }), { status: 200 });
      }
      if (String(url).endsWith('/zones')) {
        return new Response(JSON.stringify({ success: true, result: { id: 'zone-1', name: 'example.com' } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const { CloudflareClient } = await import('../src/cloudflare/client.ts');
    const client = new CloudflareClient({ apiToken: 'fake' });
    const zone = await client.createZone('example.com');

    expect(zone.id).toBe('zone-1');
    expect(calls.some((u) => u.endsWith('/memberships'))).toBe(true);
  });

  it('explains the missing permission when no account can be resolved', async () => {
    vi.stubGlobal('fetch', async () =>
      new Response(JSON.stringify({ success: false, result: [], errors: [{ message: 'Unauthorized' }] }), { status: 403 }),
    );
    const { CloudflareClient } = await import('../src/cloudflare/client.ts');
    const client = new CloudflareClient({ apiToken: 'fake' });

    await expect(client.createZone('example.com')).rejects.toThrow(/Account Settings → Read/);
  });

  it('resolves the account from an existing zone when account endpoints are forbidden', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(String(url));
      if (String(url).endsWith('/accounts') || String(url).endsWith('/memberships')) {
        return new Response(JSON.stringify({ success: false, result: [], errors: [{ message: 'Forbidden' }] }), { status: 403 });
      }
      if (String(url).includes('/zones?per_page=1')) {
        return new Response(
          JSON.stringify({ success: true, result: [{ id: 'z1', name: 'existing.com', account: { id: 'acc-9' } }] }),
          { status: 200 },
        );
      }
      if (String(url).endsWith('/zones')) {
        return new Response(JSON.stringify({ success: true, result: { id: 'zone-new', name: 'new.com' } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const { CloudflareClient } = await import('../src/cloudflare/client.ts');
    const client = new CloudflareClient({ apiToken: 'fake' });
    const zone = await client.createZone('new.com');

    expect(zone.id).toBe('zone-new');
    expect(calls.some((u) => u.includes('/zones?per_page=1'))).toBe(true);
  });
});

describe('describePorkbunError', () => {
  it('maps known codes to actionable messages', () => {
    expect(describePorkbunError('API_ACCESS_DISABLED', undefined, 400)).toMatch(/enable it in the Porkbun dashboard/);
    expect(describePorkbunError('INVALID_API_KEY', undefined, 401)).toMatch(/rejected the API key/);
    expect(describePorkbunError('UNKNOWN_CODE', 'raw message', 400)).toBe('raw message');
  });
});
