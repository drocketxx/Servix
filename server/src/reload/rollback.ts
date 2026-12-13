import { saveSnapshot, loadSnapshot, listSnapshots } from './validate.ts';
import type { ServixConfig } from '../config/types.ts';

/**
 * Rollback manager: keeps a stack of previous configs and can restore them.
 */
export class RollbackManager {
  private cwd: string;

  constructor(cwd: string = process.cwd()) {
    this.cwd = cwd;
  }

  snapshot(config: ServixConfig): string {
    return saveSnapshot(config, this.cwd);
  }

  rollback(): ServixConfig | null {
    const snapshots = listSnapshots(this.cwd);
    if (snapshots.length === 0) return null;
    // Restore the most recent snapshot
    return loadSnapshot(snapshots[0], this.cwd);
  }
}
