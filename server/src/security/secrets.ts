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

  if (fromEnv.masterKey) {
    // A weak/placeholder master key would let anyone who obtains servix.json
    // brute-force the encrypted GitHub / Cloudflare tokens — refuse to start.
    const check = validateMasterKey(fromEnv.masterKey);
    if (!check.ok) {
      throw new Error(
        `${check.error}. Generate one with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`,
      );
    }
  }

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

/** Minimum length for a passphrase master key (when not 64 hex chars). */
export const MIN_PASSPHRASE_LENGTH = 32;

/** Values shipped in `.env.example` / docs — never valid as real secrets. */
const PLACEHOLDER_PATTERN = /^(change-me|changeme|replace-me|your-|example|secret|password|test)/i;

/**
 * Validate a master key before it is used to encrypt secrets.
 * Accepts 64 hex characters (32 raw bytes) or a passphrase of at least
 * {@link MIN_PASSPHRASE_LENGTH} characters. Placeholder values are rejected so
 * copying `.env.example` cannot silently produce a shared, guessable key.
 */
export function validateMasterKey(raw: string): { ok: true } | { ok: false; error: string } {
  if (!raw) return { ok: false, error: 'SERVIX_MASTER_KEY is empty' };
  if (PLACEHOLDER_PATTERN.test(raw.trim())) {
    return { ok: false, error: 'SERVIX_MASTER_KEY is still the example placeholder — generate a real key' };
  }
  if (/^[a-f0-9]{64}$/i.test(raw)) return { ok: true };
  if (raw.length < MIN_PASSPHRASE_LENGTH) {
    return {
      ok: false,
      error:
        `SERVIX_MASTER_KEY must be 64 hex characters or a passphrase of at least ` +
        `${MIN_PASSPHRASE_LENGTH} characters (got ${raw.length})`,
    };
  }
  return { ok: true };
}

/**
 * Derive the AES-256 key from the master secret. Accepts either 64 hex chars
 * (32 raw bytes) or a passphrase of sufficient length (hashed with scrypt).
 */
function getKey(): Buffer {
  const raw = currentSecrets().masterKey;
  if (/^[a-f0-9]{64}$/i.test(raw)) return Buffer.from(raw, 'hex');
  const check = validateMasterKey(raw);
  if (!check.ok) throw new Error(check.error);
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
