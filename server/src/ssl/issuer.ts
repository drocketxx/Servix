import { CertificateStore } from './store.ts';
import { AcmeManager } from './acme.ts';
import { broadcast } from '../wizard/events.ts';
import { resolve4 } from 'node:dns/promises';
import type { ServixConfig } from '../config/types.ts';

export type IssuancePhase = 'pending' | 'issuing' | 'done' | 'error';

export interface IssuanceState {
  phase: IssuancePhase;
  error: string | null;
  started_at: number | null;
  finished_at: number | null;
  /** Current step of the issuance process (e.g. account, order, challenge, finalize) */
  step: string | null;
  /** Number of issuance attempts so far (for the retry limit) */
  attempts: number;
}

const STEP_LABELS: Record<string, string> = {
  dns_check: 'Checking DNS points to this server',
  account: 'Creating account',
  csr: 'Generating key pair',
  order: 'Creating order',
  authorization: 'Requesting authorization',
  challenge: 'Verifying HTTP-01 challenge',
  finalize: 'Finalizing and downloading certificate',
};

const MAX_ATTEMPTS = 3;

/**
 * Tracks and drives Let's Encrypt certificate issuance per domain.
 * When a domain is configured with `ssl`/`letsencrypt` and has no certificate,
 * issuance is kicked off automatically; progress and errors are broadcast to
 * connected UI clients via SSE.
 *
 * Before requesting a certificate, the domain's DNS is checked to confirm it
 * points at this server (otherwise the HTTP-01 challenge can never succeed).
 */
export class CertIssuer {
  private store: CertificateStore;
  private acme: AcmeManager;
  private states = new Map<string, IssuanceState>();
  private inflight = new Set<string>();

  constructor(store: CertificateStore, acme: AcmeManager) {
    this.store = store;
    this.acme = acme;
  }

  /** Current issuance state for a domain (defaults to `done` if a cert exists). */
  getState(domain: string): IssuanceState {
    if (this.store.has(domain)) {
      return { phase: 'done', error: null, started_at: null, finished_at: null, step: null, attempts: 0 };
    }
    return this.states.get(domain) ?? { phase: 'pending', error: null, started_at: null, finished_at: null, step: null, attempts: 0 };
  }

  /** Human-readable label for the current issuance step. */
  stepLabel(domain: string): string | null {
    const step = this.getState(domain).step;
    if (!step) return null;
    return STEP_LABELS[step] ?? step;
  }

  /** Kick off issuance for every `letsencrypt`/`ssl` domain that lacks a cert. */
  async ensureAllIssued(config: ServixConfig): Promise<void> {
    for (const server of config.servers ?? []) {
      const isLetsEncrypt = server.ssl_mode === 'letsencrypt' || server.ssl === true;
      if (!isLetsEncrypt) continue;
      const domain = (server.server_name ?? '').replace(/^\*\./, '').trim();
      if (!domain || domain.includes('*')) continue; // wildcard needs DNS-01 (Cloudflare)
      if (this.store.has(domain)) continue;
      if (this.inflight.has(domain)) continue;

      // Stop retrying once the max attempts are exhausted (until a manual retry)
      const state = this.states.get(domain);
      if (state && state.phase === 'error' && state.attempts >= MAX_ATTEMPTS) continue;

      console.log(`[servix] issuing cert for ${domain}`);
      void this.issue(domain, server.ssl_email || config.ssl_email || 'admin@localhost');
    }
  }

  /** Manually retry issuance for a domain (resets the attempt counter). */
  retry(domain: string, email: string): void {
    if (this.inflight.has(domain)) return;
    this.states.delete(domain);
    void this.issue(domain, email);
  }

  /** The public IP of this server (from env, else best-effort lookup). */
  private async resolvePublicIp(): Promise<string | null> {
    const explicit = process.env.SERVIX_PUBLIC_IP;
    if (explicit) return explicit.trim();
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      try {
        const res = await fetch('https://api.ipify.org', { signal: controller.signal });
        if (res.ok) {
          const ip = (await res.text()).trim();
          if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip;
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      /* ignore */
    }
    return null;
  }

  /**
   * Verify the domain's A/AAAA records point at this server. Returns an error
   * message when the domain does not resolve here (HTTP-01 would fail), or null
   * when it is safe to proceed.
   */
  private async checkDns(domain: string): Promise<string | null> {
    let addresses: string[] = [];
    try {
      addresses = await resolve4(domain);
    } catch {
      return `DNS lookup failed for ${domain} — the domain does not resolve to any IP`;
    }
    if (addresses.length === 0) {
      return `${domain} has no A record — add one pointing to this server first`;
    }
    const publicIp = await this.resolvePublicIp();
    if (publicIp && !addresses.includes(publicIp)) {
      return `${domain} resolves to ${addresses.join(', ')} but this server is ${publicIp} — the HTTP-01 challenge cannot be validated`;
    }
    return null;
  }

  private async issue(domain: string, email: string): Promise<void> {
    if (this.inflight.has(domain)) return;
    this.inflight.add(domain);

    const prev = this.states.get(domain);
    const attempts = (prev?.attempts ?? 0) + 1;
    this.states.set(domain, { phase: 'issuing', error: null, started_at: Date.now(), finished_at: null, step: null, attempts });
    broadcast({ type: 'status', data: { domain, ssl: this.getState(domain) } });

    const setStep = (step: string) => {
      const state = this.states.get(domain);
      if (state && state.phase === 'issuing') {
        state.step = step;
        broadcast({ type: 'status', data: { domain, ssl: this.getState(domain) } });
      }
    };

    try {
      // 1) DNS pre-check: confirm the domain points at this server before ACME
      setStep('dns_check');
      const dnsError = await this.checkDns(domain);
      if (dnsError) {
        console.error(`[servix] cert issuance for ${domain} aborted: ${dnsError}`);
        throw new Error(dnsError);
      }

      // 2) Request the certificate (with an overall timeout)
      const result = await withTimeout(
        this.acme.requestHttp01(domain, email, setStep),
        ISSUE_TIMEOUT_MS,
        `Certificate request timed out for ${domain}`,
      );
      this.store.save(domain, result.cert, result.key);
      this.states.set(domain, { phase: 'done', error: null, started_at: Date.now(), finished_at: Date.now(), step: null, attempts });
    } catch (e: any) {
      const rawMessage = e?.message ?? 'Certificate request failed';
      console.error(`[servix] cert issuance for ${domain} failed: ${rawMessage}`);
      const remaining = Math.max(0, MAX_ATTEMPTS - attempts);
      const message = remaining > 0
        ? `${rawMessage} (attempt ${attempts}/${MAX_ATTEMPTS})`
        : `${rawMessage} (failed after ${MAX_ATTEMPTS} attempts)`;
      this.states.set(domain, { phase: 'error', error: message, started_at: Date.now(), finished_at: Date.now(), step: this.states.get(domain)?.step ?? null, attempts });
    } finally {
      this.inflight.delete(domain);
      broadcast({ type: 'status', data: { domain, ssl: this.getState(domain) } });
    }
  }
}

const ISSUE_TIMEOUT_MS = 90 * 1000; // 90s — enough for a normal HTTP-01 challenge

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}
