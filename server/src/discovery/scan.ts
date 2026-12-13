import { execSync } from 'node:child_process';
import { platform } from 'node:os';

export interface DiscoveredService {
  type: 'port' | 'pm2' | 'docker';
  name: string;
  host: string;
  port: number;
}

/**
 * Discover running services that could be proxied.
 * Cross-platform: uses different commands per OS.
 */
export function discoverServices(): DiscoveredService[] {
  const results: DiscoveredService[] = [];
  const os = platform();

  try {
    if (os === 'win32') {
      // Windows: netstat
      const out = execSync('netstat -ano -p tcp', { encoding: 'utf-8' });
      const ports = new Set<number>();
      for (const line of out.split('\n')) {
        const m = line.match(/LISTENING\s+(\d+)/);
        if (m) {
          const port = Number(m[1]);
          if (port > 0 && port < 65536) ports.add(port);
        }
      }
      for (const port of ports) {
        results.push({ type: 'port', name: `port-${port}`, host: '127.0.0.1', port });
      }
    } else {
      // Linux/macOS: ss or netstat
      const out = execSync('ss -tlnp 2>/dev/null || netstat -tlnp 2>/dev/null', { encoding: 'utf-8' });
      const re = /:(\d+)\s+.*LISTEN/;
      for (const line of out.split('\n')) {
        const m = line.match(re);
        if (m) {
          const port = Number(m[1]);
          if (port > 0 && port < 65536) {
            results.push({ type: 'port', name: `port-${port}`, host: '127.0.0.1', port });
          }
        }
      }
    }
  } catch {
    // discovery is best-effort; ignore errors
  }

  return results;
}
