import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { servixConfigSchema, type ServixConfigInput } from './schema.ts';
import { DEFAULT_CONFIG, CONFIG_PATH } from './default.ts';
import { encryptSecret, decryptSecret, isEncrypted } from '../security/secrets.ts';
import type { ServixConfig } from './types.ts';

export interface LoadResult {
  config: ServixConfig;
  exists: boolean;
}

/**
 * Resolve the config path. Prefers SERVIX_CONFIG env, then looks for
 * servix.json in the project root (parent of server/ when running from src),
 * falling back to process.cwd().
 */
export function resolveConfigPath(cwd: string = process.cwd()): string {
  const envPath = process.env.SERVIX_CONFIG;
  if (envPath) return resolve(envPath);

  // When running from server/src (dev via node src/index.ts), config lives at project root
  const srcDir = dirname(fileURLToPath(import.meta.url));
  const serverDir = dirname(resolve(srcDir, '..'));
  const projectRoot = resolve(serverDir, '..');
  const rootConfig = join(projectRoot, CONFIG_PATH);
  if (existsSync(rootConfig)) return rootConfig;

  return join(cwd, CONFIG_PATH);
}

export function loadConfig(cwd: string = process.cwd()): LoadResult {
  const path = resolveConfigPath(cwd);
  if (!existsSync(path)) {
    return { config: { ...DEFAULT_CONFIG }, exists: false };
  }
  const raw = readFileSync(path, 'utf-8');
  // Strip BOM if present (Windows UTF-8 files may include it)
  const cleaned = raw.replace(/^\uFEFF/, '');
  const parsed = JSON.parse(cleaned);
  // Drop webhook keys that no longer exist (e.g. the removed branch filters)
  // so old config files clean themselves up on the next save.
  if (parsed?.webhook && typeof parsed.webhook === 'object') {
    delete parsed.webhook.default_branch_only;
    delete parsed.webhook.branch_filter;
  }
  const validated = servixConfigSchema.parse(parsed as ServixConfigInput);
  const config = {
    ...DEFAULT_CONFIG,
    ...validated,
    wizard: { ...DEFAULT_CONFIG.wizard, ...validated.wizard },
    dashboard: { ...DEFAULT_CONFIG.dashboard, ...validated.dashboard },
  } as ServixConfig;

  // Decrypt the Cloudflare API token for in-memory use
  if (config.cloudflare?.api_token && isEncrypted(config.cloudflare.api_token)) {
    try {
      config.cloudflare.api_token = decryptSecret(config.cloudflare.api_token);
    } catch {
      // Leave as-is if decryption fails (e.g. missing/invalid master key)
    }
  }

  // Decrypt the GitHub webhook secret for in-memory use
  if (config.webhook?.secret && isEncrypted(config.webhook.secret)) {
    try {
      config.webhook.secret = decryptSecret(config.webhook.secret);
    } catch {
      // Leave as-is if decryption fails
    }
  }

  // Decrypt the Porkbun API credentials for in-memory use
  if (config.porkbun) {
    for (const field of ['api_key', 'secret_key'] as const) {
      const value = config.porkbun[field];
      if (value && isEncrypted(value)) {
        try {
          config.porkbun[field] = decryptSecret(value);
        } catch {
          // Leave as-is if decryption fails
        }
      }
    }
  }

  return { config, exists: true };
}

export function saveConfig(config: ServixConfig, cwd: string = process.cwd()): void {
  const path = resolveConfigPath(cwd);

  // Encrypt the Cloudflare API token before persisting (idempotent)
  const toPersist: ServixConfig = { ...config };
  if (toPersist.cloudflare?.api_token && !isEncrypted(toPersist.cloudflare.api_token)) {
    toPersist.cloudflare = { ...toPersist.cloudflare, api_token: encryptSecret(toPersist.cloudflare.api_token) };
  }

  // Encrypt the GitHub webhook secret before persisting (idempotent)
  if (toPersist.webhook?.secret && !isEncrypted(toPersist.webhook.secret)) {
    toPersist.webhook = { ...toPersist.webhook, secret: encryptSecret(toPersist.webhook.secret) };
  }

  // Encrypt the Porkbun API credentials before persisting (idempotent)
  if (toPersist.porkbun) {
    const porkbun = { ...toPersist.porkbun };
    for (const field of ['api_key', 'secret_key'] as const) {
      const value = porkbun[field];
      if (value && !isEncrypted(value)) porkbun[field] = encryptSecret(value);
    }
    toPersist.porkbun = porkbun;
  }
  // Drop webhook keys that no longer exist (removed branch filters) so they
  // never get written back to disk.
  if (toPersist.webhook) {
    const { enabled, secret, public_url, repos } = toPersist.webhook;
    toPersist.webhook = { enabled, secret, public_url, repos };
  }

  // Ensure parent dir exists
  writeFileSync(path, JSON.stringify(toPersist, null, 2), 'utf-8');
}
