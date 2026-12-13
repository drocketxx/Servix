import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveStateDir } from './secrets.ts';

export interface AuditEntry {
  timestamp: string;
  /** Who made the change: `jwt` (admin UI) or `apikey:<id>` */
  actor: string;
  ip: string;
  method: string;
  path: string;
  status: number;
  /** Optional short summary of what changed */
  detail?: string;
}

const FILE = 'audit.log';
/** Keep the tail of the log bounded so it cannot grow without limit. */
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_ENTRIES = 500;

function auditFile(): string {
  return join(resolveStateDir(), FILE);
}

/** Append one audit entry (JSONL). Failures are logged, never thrown. */
export function recordAudit(entry: AuditEntry): void {
  try {
    const file = auditFile();
    mkdirSync(resolveStateDir(), { recursive: true });
    appendFileSync(file, JSON.stringify(entry) + '\n', 'utf8');
  } catch (e: any) {
    console.warn('[servix] failed to write audit log:', e?.message);
  }
}

/** Read the most recent audit entries (newest last). */
export function readAudit(limit = 200): AuditEntry[] {
  const file = auditFile();
  try {
    if (!existsSync(file)) return [];
    const raw = readFileSync(file, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    const tail = lines.slice(-Math.min(limit, MAX_ENTRIES));
    return tail
      .map((line) => {
        try {
          return JSON.parse(line) as AuditEntry;
        } catch {
          return null;
        }
      })
      .filter((e): e is AuditEntry => e !== null);
  } catch {
    return [];
  }
}

export const AUDIT_MAX_BYTES = MAX_BYTES;
