import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';

export interface CertStore {
  certPath: string;
  keyPath: string;
}

/**
 * Store and load TLS certificates on disk (cross-platform).
 * For the MVP, certificates are placed manually or by an ACME client;
 * the store abstracts the file location.
 */
export class CertificateStore {
  private dir: string;

  constructor(dir: string = 'certs') {
    this.dir = dir;
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
  }

  save(domain: string, cert: string, key: string): CertStore {
    const certPath = join(this.dir, `${domain}.crt`);
    const keyPath = join(this.dir, `${domain}.key`);
    writeFileSync(certPath, cert, 'utf-8');
    writeFileSync(keyPath, key, 'utf-8');
    return { certPath, keyPath };
  }

  load(domain: string): CertStore | null {
    const certPath = join(this.dir, `${domain}.crt`);
    const keyPath = join(this.dir, `${domain}.key`);
    if (!existsSync(certPath) || !existsSync(keyPath)) {
      return null;
    }
    return { certPath, keyPath };
  }

  remove(domain: string): void {
    for (const file of [join(this.dir, `${domain}.crt`), join(this.dir, `${domain}.key`)]) {
      try {
        if (existsSync(file)) unlinkSync(file);
      } catch {
        /* best-effort */
      }
    }
  }

  has(domain: string): boolean {
    return this.load(domain) !== null;
  }

  getCertPem(domain: string): string | null {
    const c = this.load(domain);
    if (!c) return null;
    return readFileSync(c.certPath, 'utf-8');
  }

  getKeyPem(domain: string): string | null {
    const c = this.load(domain);
    if (!c) return null;
    return readFileSync(c.keyPath, 'utf-8');
  }

  /** Last-modified time of the cert file (ms), or 0 when absent. */
  certMtimeMs(domain: string): number {
    const c = this.load(domain);
    if (!c) return 0;
    try {
      return statSync(c.certPath).mtimeMs;
    } catch {
      return 0;
    }
  }
}
