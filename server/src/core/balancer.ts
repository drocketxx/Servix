import type { UpstreamConfig } from '../config/types.ts';

export interface UpstreamState {
  config: UpstreamConfig;
  alive: boolean;
  failCount: number;
}

export class LoadBalancer {
  private upstreams: UpstreamState[] = [];
  private index = 0;

  constructor(upstreams: UpstreamConfig[]) {
    this.upstreams = upstreams.map((u) => ({ config: u, alive: true, failCount: 0 }));
  }

  /**
   * Pick next upstream using round-robin, skipping dead ones.
   */
  next(): UpstreamConfig | null {
    const alive = this.upstreams.filter((u) => u.alive);
    if (alive.length === 0) return null;
    this.index = this.index % alive.length;
    const chosen = alive[this.index];
    this.index++;
    return chosen.config;
  }

  markFailure(host: string, port: number): void {
    const u = this.upstreams.find((x) => x.config.host === host && x.config.port === port);
    if (u) {
      u.failCount++;
      if (u.failCount >= 3) u.alive = false;
    }
  }

  markSuccess(host: string, port: number): void {
    const u = this.upstreams.find((x) => x.config.host === host && x.config.port === port);
    if (u) {
      u.failCount = 0;
      u.alive = true;
    }
  }

  getTarget(): string {
    const u = this.next();
    if (!u) return '';
    return `http://${u.host}:${u.port}`;
  }
}
