import { CertificateStore } from './store.ts';
import { AcmeManager } from './acme.ts';
import { X509Certificate } from 'node:crypto';
import { broadcast } from '../wizard/events.ts';
import type { ServixConfig } from '../config/types.ts';

/**
 * Auto-renew scheduler: checks certificates before expiry and renews them.
 * Uses the ACME client to request new certs before they expire.
 */
export class RenewScheduler {
  private store: CertificateStore;
  private acme: AcmeManager;
  private timer: NodeJS.Timeout | null = null;
  private renewBeforeDays: number;
  private getConfig: () => ServixConfig;

  constructor(store: CertificateStore, acme: AcmeManager, getConfig: () => ServixConfig, renewBeforeDays?: number) {
    this.store = store;
    this.acme = acme;
    this.getConfig = getConfig;
    // Default: renew 30 days before expiry (configurable via SERVIX_RENEW_BEFORE_DAYS)
    const fromEnv = Number(process.env.SERVIX_RENEW_BEFORE_DAYS);
    this.renewBeforeDays = renewBeforeDays ?? (Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : 30);
  }

  /** Start the scheduler: run an immediate check, then re-check daily. */
  start(intervalMs: number = 24 * 60 * 60 * 1000): void {
    void this.check();
    this.timer = setInterval(() => this.check(), intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Days before expiry at which a certificate is renewed. */
  get renewThreshold(): number {
    return this.renewBeforeDays;
  }

  /**
   * Check all configured domains for certs nearing expiry and renew them.
   */
  async check(config?: ServixConfig): Promise<void> {
    const cfg = config ?? this.getConfig();
    if (!cfg) return;

    for (const server of cfg.servers ?? []) {
      const isLetsEncrypt = server.ssl === true || server.ssl_mode === 'letsencrypt';
      if (!isLetsEncrypt) continue;
      const domain = (server.server_name ?? '').replace(/^\*\./, '').trim();
      if (!domain || domain.includes('*')) continue; // wildcard needs DNS-01 (Cloudflare)
      const cert = this.store.getCertPem(domain);
      if (!cert) continue; // no cert yet — handled by CertIssuer

      const expiry = this.getCertExpiry(cert);
      if (!expiry) continue;

      const daysLeft = (expiry.getTime() - Date.now()) / (24 * 60 * 60 * 1000);
      if (daysLeft >= this.renewBeforeDays) continue;

      console.log(`[servix] renewing cert for ${domain} (${daysLeft.toFixed(1)} days left)`);
      try {
        const email = server.ssl_email || cfg.ssl_email || 'admin@localhost';
        const renewed = await this.acme.requestHttp01(domain, email);
        this.store.save(domain, renewed.cert, renewed.key);
        console.log(`[servix] renewed cert for ${domain}`);
        broadcast({ type: 'status', data: { domain, ssl: { phase: 'done' } } });
      } catch (e: any) {
        console.error(`[servix] failed to renew ${domain}:`, e.message);
        broadcast({ type: 'status', data: { domain, ssl: { phase: 'error', error: e?.message ?? 'Renewal failed' } } });
      }
    }
  }

  /**
   * Parse certificate expiry date from PEM.
   */
  private getCertExpiry(pem: string): Date | null {
    try {
      const cert = new X509Certificate(pem);
      return new Date(cert.validTo);
    } catch {
      return null;
    }
  }
}
