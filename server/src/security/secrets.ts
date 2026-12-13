import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';

const ALGO = 'aes-256-gcm';
const SECRETS_FILE = 'secrets.json';

export interface RuntimeSecrets {
  masterKey: string;
  jwtSecret: string;
  csrfSecret: string;
}

/**
 * Resolve the runtime state directory (`.servix-state` next to the config file).
 * Mirrors the logic used by the deploy manager so all runtime state lives together.
 */
export function resolveStateDir(): string {
  const cfgPath = process.env.SERVIX_CONFIG;
  const configPath = cfgPath ? cfgPath : join(process.cwd(), 'servix.json');
  return join(dirname(configPath), '.servix-state');
}

/**
 * Load (or create on first run) the runtime secrets.
 *
 * In production every secret must come from the environment — we refuse to
 * start with generated secrets so a deployment can never silently run with a
 * key that lives on disk. In development the secrets are generated once and
 * stored in `.servix-state/secrets.json` (mode 0600) so tokens survive restarts.
 */
export function loadRuntimeSecrets(): RuntimeSecrets {
  const fromEnv: RuntimeSecrets = {
    masterKey: process.env.SERVIX_MASTER_KEY ?? '',
    jwtSecret: process.env.SERVIX_JWT_SECRET ?? '',
    csrfSecret: process.env.SERVIX_CSRF_SECRET ?? '',
  };

  if (fromEnv.masterKey && fromEnv.jwtSecret) {
    return { ...fromEnv, csrfSecret: fromEnv.csrfSecret || fromEnv.jwtSecret };
  }

  if (process.env.NODE_ENV === 'production') {
    const missing = [
      !fromEnv.masterKey && 'SERVIX_MASTER_KEY',
      !fromEnv.jwtSecret && 'SERVIX_JWT_SECRET',
    ].filter(Boolean);
    throw new Error(
      `Refusing to start in production without ${missing.join(' and ')}. ` +
        `Generate them with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`,
    );
  }

  const dir = resolveStateDir();
  const file = join(dir, SECRETS_FILE);
  let stored: Partial<RuntimeSecrets> = {};
  try {
    if (existsSync(file)) stored = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    /* corrupt file — regenerate below */
  }

  const secrets: RuntimeSecrets = {
    masterKey: fromEnv.masterKey || stored.masterKey || randomBytes(32).toString('hex'),
    jwtSecret: fromEnv.jwtSecret || stored.jwtSecret || randomBytes(32).toString('hex'),
    csrfSecret:
      fromEnv.csrfSecret || stored.csrfSecret || fromEnv.jwtSecret || stored.jwtSecret || randomBytes(32).toString('hex'),
  };

  const changed =
    secrets.masterKey !== stored.masterKey ||
    secrets.jwtSecret !== stored.jwtSecret ||
    secrets.csrfSecret !== stored.csrfSecret;
  if (changed) {
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, JSON.stringify(secrets, null, 2), { encoding: 'utf8', mode: 0o600 });
      chmodSync(file, 0o600);
    } catch (e: any) {
      console.warn(`[servix] could not persist runtime secrets to ${file}: ${e?.message}`);
    }
  }

  return secrets;
}

let activeSecrets: RuntimeSecrets | null = null;

/** Initialise the secrets used by the crypto helpers (call once at startup). */
export function initSecrets(secrets: RuntimeSecrets): void {
  activeSecrets = secrets;
}

function currentSecrets(): RuntimeSecrets {
  if (!activeSecrets) activeSecrets = loadRuntimeSecrets();
  return activeSecrets;
}

/** The JWT signing secret (env, or generated+persisted in development). */
export function getJwtSecret(): string {
  return process.env.SERVIX_JWT_SECRET || currentSecrets().jwtSecret;
}

/** The CSRF HMAC secret (env, or generated+persisted in development). */
export function getCsrfSecret(): string {
  return process.env.SERVIX_CSRF_SECRET || currentSecrets().csrfSecret;
}

/**
 * Derive the AES-256 key from the master secret. Accepts either 64 hex chars
 * (32 raw bytes) or an arbitrary passphrase (hashed with scrypt).
 */
function getKey(): Buffer {
  const raw = currentSecrets().masterKey;
  if (/^[a-f0-9]{64}$/i.test(raw)) return Buffer.from(raw, 'hex');
  return scryptSync(raw, 'servix-master-key', 32);
}

export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGO, getKey(), iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}.${tag.toString('base64')}.${enc.toString('base64')}`;
}

export function decryptSecret(ciphertext: string): string {
  const [ivB64, tagB64, dataB64] = ciphertext.split('.');
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const data = Buffer.from(dataB64, 'base64');
  const decipher = createDecipheriv(ALGO, getKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf-8');
}

export function isEncrypted(value: string): boolean {
  return value.split('.').length === 3;
}
