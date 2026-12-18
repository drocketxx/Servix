import acmeClient from 'acme-client';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import cluster from 'node:cluster';
import { CertificateStore } from './store.ts';
import { CloudflareClient } from '../cloudflare/client.ts';
import { createDns01Challenge, cleanupDns01Challenge } from '../cloudflare/dns.ts';

const { Client, crypto: acmeCrypto } = acmeClient as any;

const DIRECTORY_URL = process.env.SERVIX_ACME_URL ?? 'https://acme-v02.api.letsencrypt.org/directory';
const ACCOUNT_KEY_PATH = 'account-key.pem';
const ACCOUNT_URL_PATH = 'account-url.txt';

interface AccountKey {
  key: string;
}

/**
 * ACME client for requesting Let's Encrypt certificates.
 * Supports HTTP-01 (single domain) and DNS-01 (wildcard, via Cloudflare).
 */
export class AcmeManager {
  private client: any = null;
  private accountKey: Buffer | null = null;
  private store: CertificateStore;
  private accountDir: string;

  constructor(store: CertificateStore, accountDir: string = '.acme') {
    this.store = store;
    this.accountDir = accountDir;
    if (!existsSync(accountDir)) mkdirSync(accountDir, { recursive: true });
  }

  private async getClient(): Promise<any> {
    if (this.client) return this.client;

    const keyPath = join(this.accountDir, ACCOUNT_KEY_PATH);
    if (!existsSync(keyPath)) {
      // Generate the ACME account private key (RSA 2048)
      const key = await acmeCrypto.createPrivateRsaKey(2048);
      this.accountKey = Buffer.from(key);
      writeFileSync(keyPath, key, 'utf-8');
    } else {
      this.accountKey = Buffer.from(readFileSync(keyPath, 'utf-8'));
    }

    if (!this.accountKey) {
      throw new Error('Failed to load ACME account key');
    }
    const accountKey = this.accountKey;

    // Persist the ACME account URL so a restart reuses the same account instead
    // of re-registering (which failed with "No account URL found").
    const urlPath = join(this.accountDir, ACCOUNT_URL_PATH);
    const accountUrl = existsSync(urlPath) ? readFileSync(urlPath, 'utf-8').trim() : null;

    this.client = new Client({
      directoryUrl: DIRECTORY_URL,
      accountKey,
      accountUrl: accountUrl || undefined,
    });

    // Recover the account URL. First try to return the existing account (the
    // key may already be registered from a previous run where the URL was never
    // persisted); if that fails (fresh key), create a new account.
    try {
      await this.client.createAccount({
        termsOfServiceAgreed: true,
        contact: [],
        onlyReturnExisting: true,
      } as any);
    } catch {
      await this.client.createAccount({
        termsOfServiceAgreed: true,
        contact: [],
      });
    }

    // Persist the account URL returned by createAccount for the next run.
    const url = this.client.getAccountUrl?.();
    if (url) writeFileSync(urlPath, url, 'utf-8');

    return this.client;
  }

  /**
   * Request a certificate for a single domain via HTTP-01 challenge.
   * The challenge token is served by the HTTP server at /.well-known/acme-challenge/.
   * `onStep` (optional) reports progress for realtime UI updates.
   */
  async requestHttp01(
    domain: string,
    email: string,
    onStep?: (step: string) => void,
  ): Promise<{ cert: string; key: string }> {
    onStep?.('account');
    const client = await this.getClient();
    onStep?.('csr');
    const [key, csr] = await acmeCrypto.createCsr({ commonName: domain, keySize: 2048 });

    onStep?.('order');
    const order = await client.createOrder({
      identifiers: [{ type: 'dns', value: domain }],
    });

    onStep?.('authorization');
    const authorizations = await client.getAuthorizations(order);
    const authz = authorizations[0];
    const challenge = (authz as any).challenges.find((c: any) => c.type === 'http-01');
    const keyAuthorization = await client.getChallengeKeyAuthorization(challenge);

    // HTTP-01: serve the keyAuthorization at /.well-known/acme-challenge/<token>
    // (handled by the HTTP server — see http01Challenges map)
    http01Challenges.set(challenge.token, keyAuthorization);
    // In cluster mode the token is set in the primary's map, but Let's Encrypt's
    // challenge request can hit ANY worker (shared socket). Fan it out so every
    // worker can serve the challenge.
    fanOutHttp01({ action: 'set', token: challenge.token, value: keyAuthorization });

    onStep?.('challenge');
    await client.verifyChallenge(authz, challenge);
    await client.completeChallenge(challenge);
    await client.waitForValidStatus(challenge);

    onStep?.('finalize');
    const finalized = await client.finalizeOrder(order, csr);
    const cert = await client.getCertificate(finalized);

    http01Challenges.delete(challenge.token);
    fanOutHttp01({ action: 'delete', token: challenge.token });

    return { cert, key: key.toString('utf-8') };
  }

  /**
   * Request a wildcard certificate via DNS-01 challenge using Cloudflare.
   */
  async requestDns01Wildcard(
    domain: string,
    email: string,
    cloudflare: CloudflareClient,
    zoneId: string,
  ): Promise<{ cert: string; key: string }> {
    const client = await this.getClient();
    const [key, csr] = await acmeCrypto.createCsr({ commonName: domain, altNames: [domain], keySize: 2048 });

    const order = await client.createOrder({
      identifiers: [{ type: 'dns', value: `*.${domain}` }, { type: 'dns', value: domain }],
    });

    const authorizations = await client.getAuthorizations(order);

    const dnsRecords: { recordId: string }[] = [];
    for (const authz of authorizations) {
      const challenge = (authz as any).challenges.find((c: any) => c.type === 'dns-01');
      const keyAuthorization = await client.getChallengeKeyAuthorization(challenge);
      // DNS-01 TXT record value = base64url(sha256(keyAuthorization))
      const dnsValue = dns01TxtValue(keyAuthorization);
      const recordId = await createDns01Challenge(cloudflare, zoneId, domain, dnsValue);
      dnsRecords.push({ recordId });

      await client.verifyChallenge(authz, challenge);
      await client.completeChallenge(challenge);
      await client.waitForValidStatus(challenge);
    }

    const finalized = await client.finalizeOrder(order, csr);
    const cert = await client.getCertificate(finalized);

    // Cleanup TXT records
    for (const r of dnsRecords) {
      await cleanupDns01Challenge(cloudflare, zoneId, r.recordId);
    }

    return { cert, key: key.toString('utf-8') };
  }
}

// In-memory map of HTTP-01 challenge tokens -> key authorization
export const http01Challenges = new Map<string, string>();

/**
 * Fan an HTTP-01 token set/delete out to every cluster worker (or up to the
 * primary). The token is written to the process that runs `issue()` (the
 * primary in cluster mode), but Let's Encrypt's validation request can land on
 * any worker via the shared socket — so every worker must know the token.
 */
function fanOutHttp01(msg: { action: 'set' | 'delete'; token: string; value?: string }): void {
  if (cluster.isWorker) {
    process.send?.({ type: 'servix:http01', ...msg });
    return;
  }
  // Primary: fan out to every worker.
  for (const id in cluster.workers) {
    cluster.workers[id]?.send({ type: 'servix:http01', ...msg });
  }
}

function dns01TxtValue(keyAuthorization: string): string {
  const hash = createHash('sha256').update(keyAuthorization).digest();
  return hash.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
