import { decryptSecret } from '../security/secrets.ts';

/**
 * Porkbun API v3 client.
 *
 * Auth uses the `X-API-Key` / `X-Secret-API-Key` headers (preferred over putting
 * the keys in the JSON body, where they would show up in request logs).
 * Docs: https://porkbun.com/api/json/v3/documentation
 */

const BASE_URL = 'https://api.porkbun.com/api/json/v3';
const TIMEOUT_MS = 15_000;

export interface PorkbunCredentials {
  apiKey: string;
  secretKey: string;
}

export interface PorkbunDomain {
  domain: string;
  status: string;
  tld: string;
  /** When the domain joined this Porkbun account (registered or transferred in). */
  addedDate?: string;
  createDate?: string;
  expireDate?: string;
  autoRenew?: number;
  /** 1 when the domain is opted in to API access (required for DNS writes). */
  apiAccess?: number;
}

export interface PorkbunDnsRecord {
  id: string;
  name: string;
  type: string;
  content: string;
  ttl?: string;
  prio?: string;
}

export interface PorkbunResult<T> {
  data: T;
  /** Advisory messages (e.g. the domain is not delegated to Porkbun nameservers). */
  warnings: string[];
}

/** Error carrying Porkbun's machine-readable `code` so callers can branch on it. */
export class PorkbunError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(message: string, code: string, status: number) {
    super(message);
    this.name = 'PorkbunError';
    this.code = code;
    this.status = status;
  }
}

interface Envelope {
  status?: string;
  code?: string;
  message?: string;
  warnings?: string[];
  [key: string]: unknown;
}

export class PorkbunClient {
  private readonly apiKey: string;
  private readonly secretKey: string;

  constructor(credentials: PorkbunCredentials) {
    this.apiKey = credentials.apiKey;
    this.secretKey = credentials.secretKey;
  }

  private async request<T = Envelope>(
    path: string,
    method: 'GET' | 'POST' = 'POST',
    body?: Record<string, unknown>,
  ): Promise<PorkbunResult<T>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(`${BASE_URL}${path}`, {
        method,
        headers: {
          'X-API-Key': this.apiKey,
          'X-Secret-API-Key': this.secretKey,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (e: any) {
      const reason = e?.name === 'AbortError' ? 'request timed out' : e?.message ?? 'network error';
      throw new PorkbunError(`Could not reach the Porkbun API (${reason})`, 'NETWORK_ERROR', 0);
    } finally {
      clearTimeout(timer);
    }

    const raw = await res.text();
    let parsed: Envelope | null = null;
    try {
      parsed = JSON.parse(raw) as Envelope;
    } catch {
      parsed = null;
    }

    if (!parsed) {
      throw new PorkbunError(
        `Porkbun returned an unexpected response (HTTP ${res.status})`,
        'INVALID_RESPONSE',
        res.status,
      );
    }

    if (parsed.status === 'ERROR' || !res.ok) {
      const code = typeof parsed.code === 'string' ? parsed.code : `HTTP_${res.status}`;
      const message = describePorkbunError(code, parsed.message, res.status);
      throw new PorkbunError(message, code, res.status);
    }

    const warnings = Array.isArray(parsed.warnings)
      ? parsed.warnings.filter((w): w is string => typeof w === 'string')
      : [];
    return { data: parsed as unknown as T, warnings };
  }

  /** Verify the credentials and return how many domains the key can see. */
  async ping(): Promise<{ domainCount: number }> {
    const { data } = await this.request<Envelope & { count?: number; domains?: unknown[] }>(
      '/domain/listAll',
      'POST',
      { start: 0 },
    );
    const count = Array.isArray(data.domains) ? data.domains.length : Number(data.count ?? 0);
    return { domainCount: Number.isFinite(count) ? count : 0 };
  }

  /** Every domain in the account (paginated in chunks of 1000). */
  async listDomains(): Promise<PorkbunDomain[]> {
    const all: PorkbunDomain[] = [];
    const seen = new Set<string>();
    for (let start = 0; start < 10_000; start += 1000) {
      const { data } = await this.request<Envelope & { domains?: any[] }>('/domain/listAll', 'POST', { start });
      const page = Array.isArray(data.domains) ? data.domains : [];
      for (const d of page) {
        const name = typeof d?.domain === 'string' ? d.domain.trim().toLowerCase() : '';
        if (!name || seen.has(name)) continue;
        seen.add(name);
        all.push({
          domain: name,
          status: typeof d.status === 'string' ? d.status : 'UNKNOWN',
          tld: typeof d.tld === 'string' ? d.tld : '',
          ...(typeof d.addedDate === 'string' ? { addedDate: d.addedDate } : {}),
          ...(typeof d.createDate === 'string' ? { createDate: d.createDate } : {}),
          ...(typeof d.expireDate === 'string' ? { expireDate: d.expireDate } : {}),
          ...(typeof d.autoRenew === 'number' ? { autoRenew: d.autoRenew } : {}),
          ...(typeof d.apiAccess === 'number' ? { apiAccess: d.apiAccess } : {}),
        });
      }
      if (page.length < 1000) break;
    }
    // Newest first: `addedDate` is when the domain joined the account. Domains
    // without a date fall back to their registry creation date, then to the
    // domain name so the order stays stable.
    const stamp = (d: PorkbunDomain): string => d.addedDate || d.createDate || '';
    return all.sort((a, b) => {
      const byDate = stamp(b).localeCompare(stamp(a));
      return byDate !== 0 ? byDate : a.domain.localeCompare(b.domain);
    });
  }

  /** Nameservers currently delegated at the registry (unordered set). */
  async getNameservers(domain: string): Promise<string[]> {
    const { data } = await this.request<Envelope & { ns?: unknown }>(
      `/domain/getNs/${encodeURIComponent(domain)}`,
      'POST',
    );
    return Array.isArray(data.ns) ? data.ns.filter((ns): ns is string => typeof ns === 'string') : [];
  }

  /** Replace the nameservers at the registry (e.g. point the domain at Cloudflare). */
  async updateNameservers(domain: string, nameservers: string[]): Promise<string[]> {
    const { warnings } = await this.request(`/domain/updateNs/${encodeURIComponent(domain)}`, 'POST', {
      ns: nameservers,
    });
    return warnings;
  }

  /** All DNS records in the Porkbun zone for a domain. */
  async listRecords(domain: string): Promise<PorkbunDnsRecord[]> {
    const { data } = await this.request<Envelope & { records?: any[] }>(
      `/dns/retrieve/${encodeURIComponent(domain)}`,
      'POST',
    );
    const records = Array.isArray(data.records) ? data.records : [];
    return records
      .filter((r) => r && typeof r.id === 'string')
      .map((r) => ({
        id: String(r.id),
        name: typeof r.name === 'string' ? r.name : '',
        type: typeof r.type === 'string' ? r.type : '',
        content: typeof r.content === 'string' ? r.content : '',
        ...(typeof r.ttl === 'string' ? { ttl: r.ttl } : {}),
        ...(typeof r.prio === 'string' ? { prio: r.prio } : {}),
      }));
  }

  /**
   * Create or update an A record for `hostname` (a subdomain label or the apex).
   * Returns the record id and any advisory warnings.
   */
  async upsertARecord(domain: string, hostname: string, ip: string, ttl = 600): Promise<{ id: string; warnings: string[] }> {
    const sub = subdomainOf(hostname, domain);
    const existing = (await this.listRecords(domain)).filter(
      (r) => r.type === 'A' && normalizeSub(r.name, domain) === sub,
    );

    if (existing.length > 0) {
      const { warnings } = await this.request(`/dns/edit/${encodeURIComponent(domain)}/${existing[0].id}`, 'POST', {
        content: ip,
        ttl,
      });
      return { id: existing[0].id, warnings };
    }

    const { data, warnings } = await this.request<Envelope & { id?: number | string }>(
      `/dns/create/${encodeURIComponent(domain)}`,
      'POST',
      { name: sub, type: 'A', content: ip, ttl },
    );
    return { id: String(data.id ?? ''), warnings };
  }

  /** Remove every A record for `hostname` (used before re-pointing). */
  async deleteARecords(domain: string, hostname: string): Promise<void> {
    const sub = subdomainOf(hostname, domain);
    const existing = (await this.listRecords(domain)).filter(
      (r) => r.type === 'A' && normalizeSub(r.name, domain) === sub,
    );
    for (const record of existing) {
      await this.request(`/dns/delete/${encodeURIComponent(domain)}/${record.id}`, 'POST');
    }
  }
}

/** `www.example.com` + `example.com` → `www`; the apex → `''`. */
export function subdomainOf(hostname: string, domain: string): string {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, '');
  const zone = domain.trim().toLowerCase().replace(/\.+$/, '');
  if (host === zone) return '';
  if (host.endsWith(`.${zone}`)) return host.slice(0, host.length - zone.length - 1);
  return host;
}

/** Porkbun returns the full name (`www.example.com`); compare as a subdomain label. */
function normalizeSub(name: string, domain: string): string {
  return subdomainOf(name, domain);
}

/** Turn a Porkbun error code into a message the user can act on. */
export function describePorkbunError(code: string, message: string | undefined, httpStatus: number): string {
  const fallback = message?.trim() || `Porkbun API error (${code || httpStatus})`;
  switch (code) {
    case 'INVALID_API_KEY':
    case 'INVALID_CREDENTIALS':
    case 'UNAUTHORIZED':
      return 'Porkbun rejected the API key or secret key — check them at porkbun.com/account/api';
    case 'API_ACCESS_DISABLED':
      return 'API access is disabled for this domain — enable it in the Porkbun dashboard (Domain → Details → API Access)';
    case 'INVALID_DOMAIN':
    case 'DOMAIN_NOT_FOUND':
      return 'That domain is not in this Porkbun account';
    case 'INSUFFICIENT_SCOPE':
      return 'This Porkbun API key is missing a required permission — create a key with the "dns" and "domains" scopes';
    case 'RATE_LIMIT_EXCEEDED':
      return 'Porkbun rate limit reached — wait a moment and try again';
    case 'DUPLICATE_RECORD':
      return 'An identical DNS record already exists at Porkbun';
    default:
      return fallback;
  }
}

/** Decrypt an encrypted credential (same format as the Cloudflare token). */
export function getPorkbunKey(encryptedOrPlain: string): string {
  if (!encryptedOrPlain) return '';
  return encryptedOrPlain.split('.').length === 3 ? decryptSecret(encryptedOrPlain) : encryptedOrPlain;
}
