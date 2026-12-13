import { networkInterfaces, hostname as osHostname } from 'node:os';

export interface ServerAddress {
  /** LAN IPv4 address of this machine (e.g. 192.168.1.20) */
  ip: string | null;
  /** Machine hostname (e.g. servix.local) */
  hostname: string | null;
  /** Optional public IP from SERVIX_PUBLIC_IP, when configured */
  publicIp: string | null;
}

/** Non-internal IPv4 addresses, most likely LAN address first. */
function lanIPv4(): string | null {
  const candidates: string[] = [];
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      // Prefer common private ranges over virtual adapters (docker, vEthernet…)
      const isPrivate = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(addr.address);
      const isVirtual = /docker|vethernet|vmware|virtualbox|loopback|hyper-v/i.test(name);
      if (isPrivate && !isVirtual) candidates.unshift(addr.address);
      else candidates.push(addr.address);
    }
  }
  return candidates[0] ?? null;
}

export function getServerAddress(): ServerAddress {
  const hostname = process.env.SERVIX_HOSTNAME || osHostname() || null;
  return {
    ip: lanIPv4(),
    hostname: hostname && hostname !== 'localhost' ? hostname : null,
    publicIp: process.env.SERVIX_PUBLIC_IP || null,
  };
}
