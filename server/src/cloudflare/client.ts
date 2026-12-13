import { decryptSecret } from '../security/secrets.ts';

export interface CloudflareClientOptions {
  apiToken: string;
}

export interface CloudflareZone {
  id: string;
  name: string;
  name_servers?: string[];
}

export interface CloudflareZoneDetails {
  id: string;
  name: string;
  /** 'active' | 'pending' | 'moved' | 'deactivated' (other values may appear) */
  status: string;
  paused: boolean;
  name_servers: string[];
  plan?: string;
}

export interface CloudflareCertificatePack {
  id: string;
  type: string;
  hosts: string[];
  /** 'initializing' | 'pending_validation' | 'pending_issuance' | 'active' | ... */
  status: string;
  validity_days?: number;
  certificate_authority?: string;
  expires_on?: string;
}

/**
 * Cloudflare API client for managing zones and DNS records.
 * Uses the v4 API with a bearer token.
 */
export class CloudflareClient {
  private apiToken: string;
  private baseUrl = 'https://api.cloudflare.com/client/v4';

  constructor(options: CloudflareClientOptions) {
    this.apiToken = options.apiToken;
  }

  private async request<T>(path: string, method: string = 'GET', body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.apiToken}`,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const raw = await res.text();
      throw new Error(describeCloudflareError(res.status, raw));
    }
    return (await res.json()) as T;
  }

  async getAccounts(): Promise<{ id: string; name?: string }[]> {
    try {
      const data = await this.request<{ result?: { id: string; name?: string }[] }>(`/accounts`);
      return Array.isArray(data.result) ? data.result : [];
    } catch {
      // Tokens without "Account: Read" get a 403 here — callers fall back to
      // /memberships (see getTokenAccountId) instead of failing outright.
      return [];
    }
  }

  async getZone(domain: string): Promise<CloudflareZone | null> {
    const data = await this.request<{ result: CloudflareZone[] }>(
      `/zones?name=${encodeURIComponent(domain)}`,
    );
    return data.result[0] ?? null;
  }

  /**
   * Find the Cloudflare zone that owns `domain`, walking from the most specific
   * candidate down to the registrable domain (e.g. a.b.example.co.uk ->
   * a.b.example.co.uk, b.example.co.uk, example.co.uk). We cannot rely on a
   * public suffix list, so every candidate with >= 2 labels is probed.
   */
  async findZone(domain: string): Promise<CloudflareZone | null> {
    for (const candidate of resolveRootDomain(domain)) {
      const zone = await this.getZone(candidate);
      if (zone) return zone;
    }
    return null;
  }

  async createZone(domain: string): Promise<CloudflareZone> {
    const accountId = await this.resolveAccountId();
    if (!accountId) {
      throw new Error(
        'Cloudflare account could not be determined for this token. ' +
          'Make sure the token has Zone → Zone → Edit and Account → Account Settings → Read.',
      );
    }
    return this.createZoneInAccount(domain, accountId);
  }

  /**
   * Find the account to create zones in. Tries, in order:
   *  1. `GET /accounts` (needs "Account: Read")
   *  2. `GET /memberships` (returns the accounts the token can act on)
   *  3. the account of a zone the token can already see (most tokens have
   *     Zone:Read, so this works even without any account-level permission)
   */
  private async resolveAccountId(): Promise<string | null> {
    const accounts = await this.getAccounts();
    if (accounts.length > 0) return accounts[0].id;

    try {
      const data = await this.request<{
        success?: boolean;
        result?: { account?: { id?: string; name?: string } }[];
      }>(`/memberships`);
      const first = Array.isArray(data?.result) ? data.result[0] : null;
      if (typeof first?.account?.id === 'string') return first.account.id;
    } catch {
      /* fall through to the zone lookup */
    }

    try {
      const data = await this.request<{
        success?: boolean;
        result?: { account?: { id?: string } }[];
      }>(`/zones?per_page=1`);
      const first = Array.isArray(data?.result) ? data.result[0] : null;
      if (typeof first?.account?.id === 'string') return first.account.id;
    } catch {
      /* no account could be resolved */
    }

    return null;
  }

  private async createZoneInAccount(domain: string, accountId: string): Promise<CloudflareZone> {
    const data = await this.request<{
      success: boolean;
      result: CloudflareZone;
      errors?: { code?: number; message: string }[];
    }>(`/zones`, 'POST', { name: domain, account: { id: accountId } });

    if (!data.success) {
      const message = data.errors?.[0]?.message ?? 'Failed to create Cloudflare zone';
      throw new Error(message);
    }
    return data.result;
  }

  async getZoneDetails(zoneId: string): Promise<CloudflareZoneDetails> {
    const data = await this.request<{
      success: boolean;
      result?: {
        id: string;
        name: string;
        status?: string;
        paused?: boolean;
        name_servers?: string[];
        plan?: { name?: string } | string;
      };
      errors?: { message: string }[];
    }>(`/zones/${encodeURIComponent(zoneId)}`);

    if (!data.success || !data.result) {
      const message = data.errors?.[0]?.message ?? 'Failed to load Cloudflare zone details';
      throw new Error(message);
    }

    const plan = data.result.plan;
    return {
      id: data.result.id,
      name: data.result.name,
      status: data.result.status ?? 'unknown',
      paused: Boolean(data.result.paused),
      name_servers: data.result.name_servers ?? [],
      ...(plan ? { plan: typeof plan === 'string' ? plan : plan.name } : {}),
    };
  }

  async getZoneSslMode(zoneId: string): Promise<string> {
    const data = await this.request<{
      success: boolean;
      result?: { id?: string; value?: string };
      errors?: { message: string }[];
    }>(`/zones/${encodeURIComponent(zoneId)}/settings/ssl`);

    if (!data.success || !data.result) {
      const message = data.errors?.[0]?.message ?? 'Failed to load Cloudflare SSL mode';
      throw new Error(message);
    }
    return typeof data.result.value === 'string' ? data.result.value : '';
  }

  /**
   * List SSL certificate packs (e.g. Universal SSL) for a zone.
   * Cloudflare frequently returns HTTP 200 with `success: false`, so the
   * envelope is checked explicitly. Throws when the token lacks SSL
   * permissions — callers should degrade gracefully.
   */
  async getCertificatePacks(zoneId: string): Promise<CloudflareCertificatePack[]> {
    const data = await this.request<{
      success: boolean;
      result?: {
        id?: string;
        type?: string;
        hosts?: string[];
        status?: string;
        validity_days?: number;
        certificate_authority?: string;
        certificates?: { expires_on?: string }[];
      }[];
      errors?: { message: string }[];
    }>(`/zones/${encodeURIComponent(zoneId)}/ssl/certificate_packs?status=all`);

    if (!data.success) {
      const message = data.errors?.[0]?.message ?? 'Failed to load Cloudflare SSL certificate packs';
      throw new Error(message);
    }
    if (!Array.isArray(data.result)) return [];

    return data.result
      .filter((pack) => pack && typeof pack.id === 'string')
      .map((pack) => ({
        id: pack.id as string,
        type: pack.type ?? '',
        hosts: Array.isArray(pack.hosts) ? pack.hosts : [],
        status: pack.status ?? 'unknown',
        ...(typeof pack.validity_days === 'number' ? { validity_days: pack.validity_days } : {}),
        ...(pack.certificate_authority ? { certificate_authority: pack.certificate_authority } : {}),
        ...(pack.certificates?.[0]?.expires_on ? { expires_on: pack.certificates[0].expires_on } : {}),
      }));
  }

  /**
   * Look up a single DNS record by exact name. Cloudflare returns HTTP 200 with
   * `success: false` for some failures, so the envelope is checked explicitly.
   * Returns null when no record matches (then no Cloudflare proxy / SSL).
   */
  async getDnsRecord(
    zoneId: string,
    name: string,
  ): Promise<{ id: string; name: string; proxied: boolean; type: string; content: string } | null> {
    const data = await this.request<{
      success: boolean;
      result?: {
        id?: string;
        name?: string;
        proxied?: boolean;
        type?: string;
        content?: string;
      }[];
      errors?: { message: string }[];
    }>(`/zones/${encodeURIComponent(zoneId)}/dns_records?name=${encodeURIComponent(name)}`);

    if (!data.success) {
      const message = data.errors?.[0]?.message ?? 'Failed to load Cloudflare DNS record';
      throw new Error(message);
    }
    if (!Array.isArray(data.result)) return null;

    const record = data.result.find((r) => r && typeof r.id === 'string');
    if (!record) return null;

    return {
      id: record.id as string,
      name: record.name ?? name,
      proxied: record.proxied === true,
      type: record.type ?? '',
      content: record.content ?? '',
    };
  }

  async createOrUpdateDnsRecord(
    zoneId: string,
    name: string,
    content: string,
    proxied: boolean,
  ): Promise<{ id: string; content: string }> {
    // List existing records
    const existing = await this.request<{ result: { id: string; name: string }[] }>(
      `/zones/${zoneId}/dns_records?name=${encodeURIComponent(name)}`,
    );

    const body = {
      type: 'A',
      name,
      content,
      proxied,
      ttl: proxied ? 1 : 120,
    };

    if (existing.result.length > 0) {
      const id = existing.result[0].id;
      await this.request(`/zones/${zoneId}/dns_records/${id}`, 'PUT', body);
      return { id, content };
    }
    const data = await this.request<{ result?: { id?: string } }>(`/zones/${zoneId}/dns_records`, 'POST', body);
    return { id: data.result?.id ?? '', content };
  }

  /** All DNS records for an exact name (any type). */
  async listDnsRecords(zoneId: string, name: string): Promise<{ id: string; type: string; content: string }[]> {
    const data = await this.request<{
      success: boolean;
      result?: { id?: string; type?: string; content?: string }[];
      errors?: { message: string }[];
    }>(`/zones/${encodeURIComponent(zoneId)}/dns_records?name=${encodeURIComponent(name)}`);

    if (!data.success) {
      const message = data.errors?.[0]?.message ?? 'Failed to list Cloudflare DNS records';
      throw new Error(message);
    }
    if (!Array.isArray(data.result)) return [];
    return data.result
      .filter((r) => r && typeof r.id === 'string')
      .map((r) => ({ id: r.id as string, type: r.type ?? '', content: r.content ?? '' }));
  }

  async setSslMode(zoneId: string, mode: 'flexible' | 'full' | 'strict'): Promise<void> {
    await this.request(`/zones/${zoneId}/settings/ssl`, 'PATCH', { value: mode });
  }

  async setAutomaticHttpsRewrites(zoneId: string, on: boolean): Promise<void> {
    await this.request(`/zones/${zoneId}/settings/automatic_https_rewrites`, 'PATCH', { value: on ? 'on' : 'off' });
  }

  async createDnsTxtRecord(zoneId: string, name: string, content: string): Promise<string> {
    const data = await this.request<{ result: { id: string } }>(
      `/zones/${zoneId}/dns_records`,
      'POST',
      { type: 'TXT', name, content, ttl: 120 },
    );
    return data.result.id;
  }

  async deleteDnsRecord(zoneId: string, recordId: string): Promise<void> {
    await this.request(`/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`, 'DELETE');
  }

  async deleteZone(zoneId: string): Promise<void> {
    await this.request(`/zones/${encodeURIComponent(zoneId)}`, 'DELETE');
  }
}

export function getCloudflareToken(encryptedOrPlain: string): string {
  if (encryptedOrPlain.split('.').length === 3) {
    return decryptSecret(encryptedOrPlain);
  }
  return encryptedOrPlain;
}

/** Whether a nameserver hostname belongs to Cloudflare (e.g. `x.ns.cloudflare.com`). */
export function isCloudflareNameserver(nameserver: string): boolean {
  return /(^|\.)ns\.cloudflare\.com$/i.test(String(nameserver ?? '').trim().replace(/\.+$/, ''));
}

/** Normalize a hostname: trim, lowercase, strip wildcard and trailing dot. */
function normalizeHostname(domain: string): string {
  return domain
    .trim()
    .toLowerCase()
    .replace(/^\*\./, '')
    .replace(/\.+$/, '');
}

/**
 * Candidate zone names for a hostname, ordered from the most specific to the
 * least specific (longest -> shortest), always keeping at least 2 labels.
 *   api.example.com     -> ['api.example.com', 'example.com']
 *   a.b.example.co.uk   -> ['a.b.example.co.uk', 'b.example.co.uk', 'example.co.uk']
 *   *.example.com       -> ['example.com']
 *   example.com         -> ['example.com']
 */
export function resolveRootDomain(domain: string): string[] {
  const labels = normalizeHostname(domain)
    .split('.')
    .filter(Boolean);
  if (labels.length < 2) return [];
  const candidates: string[] = [];
  for (let i = 0; i <= labels.length - 2; i++) {
    candidates.push(labels.slice(i).join('.'));
  }
  return candidates;
}

/**
 * Best-effort registrable domain — what Cloudflare accepts for zone creation.
 * Uses a small list of common multi-level public suffixes (e.g. co.uk, com.au)
 * so `example.co.uk` resolves to `example.co.uk` instead of `co.uk`.
 */
const MULTI_LEVEL_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'me.uk', 'ac.uk', 'gov.uk', 'ltd.uk', 'plc.uk', 'net.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'id.au',
  'co.nz', 'net.nz', 'org.nz',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp',
  'co.kr', 'or.kr',
  'com.br', 'net.br', 'org.br',
  'com.cn', 'net.cn', 'org.cn',
  'co.in', 'net.in', 'org.in',
  'com.sg', 'com.hk', 'com.tw', 'com.mx', 'com.tr', 'com.ar', 'com.my',
  'co.za', 'co.th', 'co.id', 'co.il', 'co.ke',
]);

export function getRootDomain(domain: string): string {
  const labels = normalizeHostname(domain)
    .split('.')
    .filter(Boolean);
  const suffix = labels.slice(-2).join('.');
  const take = MULTI_LEVEL_SUFFIXES.has(suffix) ? 3 : 2;
  return labels.slice(-take).join('.');
}

/**
 * Turn a Cloudflare API error body into a human-readable message.
 * Prefers errors[0].message over the raw JSON so the UI can show it as-is.
 */
export function describeCloudflareError(status: number, rawBody: string): string {
  let parsed: any;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    parsed = null;
  }

  const message: string | undefined = parsed?.errors?.[0]?.message;
  if (typeof message === 'string' && message.trim()) {
    // Error 1116: Cloudflare rejects subdomains when creating/querying zones.
    if (parsed?.errors?.[0]?.code === 1116) {
      return `${message} (Cloudflare requires the root domain, e.g. example.com)`;
    }
    return message;
  }

  return `Cloudflare API error ${status}: ${rawBody.slice(0, 300)}`;
}
