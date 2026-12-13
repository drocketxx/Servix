import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ServixConfig } from '../config/types.ts';
import { servixConfigSchema } from '../config/schema.ts';

const VERSION_DIR = 'config-history';

/**
 * Validate a config before applying it. Throws if invalid.
 */
export function validateConfig(config: unknown): ServixConfig {
  return servixConfigSchema.parse(config) as ServixConfig;
}

/**
 * Save a snapshot of the current config for rollback.
 */
export function saveSnapshot(config: ServixConfig, cwd: string = process.cwd()): string {
  const dir = join(cwd, VERSION_DIR);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const filename = `${Date.now()}.json`;
  writeFileSync(join(dir, filename), JSON.stringify(config, null, 2), 'utf-8');
  return filename;
}

/**
 * List snapshots (newest first).
 */
export function listSnapshots(cwd: string = process.cwd()): string[] {
  const dir = join(cwd, VERSION_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f: string) => f.endsWith('.json'))
    .sort()
    .reverse();
}

/**
 * Load a snapshot by filename.
 */
export function loadSnapshot(filename: string, cwd: string = process.cwd()): ServixConfig {
  const dir = join(cwd, VERSION_DIR);
  const raw = readFileSync(join(dir, filename), 'utf-8');
  return JSON.parse(raw) as ServixConfig;
}
