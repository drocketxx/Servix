import { cpus, freemem, hostname, loadavg, networkInterfaces, platform, release, totalmem, uptime, type, arch } from 'node:os';
import { readFileSync, statfsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { runDocker } from '../deploy/docker.ts';

export interface CpuInfo {
  model: string;
  cores: number;
  /** 0–100 across all cores (sampled between calls). */
  usage: number;
  load: number[];
}

export interface MemoryInfo {
  total: number;
  free: number;
  used: number;
  /** 0–100 */
  usage: number;
}

export interface DiskInfo {
  mount: string;
  total: number;
  free: number;
  used: number;
  usage: number;
}

export interface NetInterfaceInfo {
  name: string;
  address: string;
  family: 'IPv4' | 'IPv6';
  internal: boolean;
  mac: string;
}

export interface NetTotals {
  rxBytes: number;
  txBytes: number;
  /** Bytes/sec since the previous sample (0 on the first call). */
  rxRate: number;
  txRate: number;
}

export interface DockerInfo {
  available: boolean;
  clientVersion: string | null;
  serverVersion: string | null;
  apiVersion: string | null;
  os: string | null;
  kernel: string | null;
  storageDriver: string | null;
  cpus: number | null;
  memory: number | null;
  containers: { total: number; running: number; paused: number; stopped: number } | null;
  images: number | null;
  error?: string;
}

export interface SystemInfo {
  host: {
    hostname: string;
    platform: string;
    type: string;
    release: string;
    arch: string;
    uptime: number;
  };
  process: {
    pid: number;
    node: string;
    uptime: number;
    rss: number;
    heapUsed: number;
    heapTotal: number;
  };
  cpu: CpuInfo;
  memory: MemoryInfo;
  disk: DiskInfo | null;
  network: {
    interfaces: NetInterfaceInfo[];
    totals: NetTotals;
  };
  docker: DockerInfo;
  timestamp: number;
}

// --- CPU sampling -----------------------------------------------------------
let lastCpu = sampleCpuTimes();
let lastCpuUsage = 0;

function sampleCpuTimes(): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus()) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

function cpuUsage(): number {
  const now = sampleCpuTimes();
  const idleDelta = now.idle - lastCpu.idle;
  const totalDelta = now.total - lastCpu.total;
  lastCpu = now;
  if (totalDelta > 0) {
    lastCpuUsage = Math.max(0, Math.min(100, Math.round((1 - idleDelta / totalDelta) * 100)));
  }
  return lastCpuUsage;
}

// --- Network byte counters --------------------------------------------------
// Node's os.networkInterfaces() has no byte counters, so we read them from the
// OS: /proc/net/dev on Linux, `Get-NetAdapterStatistics` on Windows.
let lastNet: { rx: number; tx: number; at: number } | null = null;

function readNetCountersLinux(): { rx: number; tx: number } {
  try {
    const dev = readFileSync('/proc/net/dev', 'utf8');
    let rx = 0;
    let tx = 0;
    for (const line of dev.split('\n').slice(2)) {
      const [name, rest] = line.split(':');
      if (!rest || !name?.trim()) continue;
      const parts = rest.trim().split(/\s+/);
      rx += Number(parts[0]) || 0;
      tx += Number(parts[8]) || 0;
    }
    return { rx, tx };
  } catch {
    return { rx: 0, tx: 0 };
  }
}

function readNetCountersWindows(): Promise<{ rx: number; tx: number }> {
  return new Promise((resolve) => {
    const ps = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Get-NetAdapterStatistics | Select-Object -Property ReceivedBytes,SentBytes | ConvertTo-Json -Compress'],
      { windowsHide: true },
    );
    let out = '';
    ps.stdout.on('data', (d) => (out += d.toString()));
    ps.on('error', () => resolve({ rx: 0, tx: 0 }));
    ps.on('close', () => {
      try {
        const parsed = JSON.parse(out || '[]');
        const list = Array.isArray(parsed) ? parsed : [parsed];
        const rx = list.reduce((n, a) => n + (Number(a?.ReceivedBytes) || 0), 0);
        const tx = list.reduce((n, a) => n + (Number(a?.SentBytes) || 0), 0);
        resolve({ rx, tx });
      } catch {
        resolve({ rx: 0, tx: 0 });
      }
    });
  });
}

async function networkTotals(): Promise<NetTotals> {
  const counters =
    process.platform === 'linux'
      ? readNetCountersLinux()
      : process.platform === 'win32'
        ? await readNetCountersWindows()
        : { rx: 0, tx: 0 };

  const now = Date.now();
  let rxRate = 0;
  let txRate = 0;
  if (lastNet && now > lastNet.at) {
    const seconds = (now - lastNet.at) / 1000;
    rxRate = Math.max(0, Math.round((counters.rx - lastNet.rx) / seconds));
    txRate = Math.max(0, Math.round((counters.tx - lastNet.tx) / seconds));
  }
  lastNet = { rx: counters.rx, tx: counters.tx, at: now };
  return { rxBytes: counters.rx, txBytes: counters.tx, rxRate, txRate };
}

// --- Disk -------------------------------------------------------------------
function diskInfo(): DiskInfo | null {
  try {
    const fs = statfsSync(process.cwd());
    const blockSize = Number(fs.bsize) || 4096;
    const total = Number(fs.blocks) * blockSize;
    const free = Number(fs.bavail) * blockSize;
    const used = total - Number(fs.bfree) * blockSize;
    return {
      mount: process.cwd(),
      total,
      free,
      used,
      usage: total > 0 ? Math.round((used / total) * 100) : 0,
    };
  } catch {
    return null;
  }
}

// --- Docker (cached; the daemon call is relatively slow) --------------------
let dockerCache: { at: number; info: DockerInfo } | null = null;
const DOCKER_TTL_MS = 15_000;

const EMPTY_DOCKER: DockerInfo = {
  available: false,
  clientVersion: null,
  serverVersion: null,
  apiVersion: null,
  os: null,
  kernel: null,
  storageDriver: null,
  cpus: null,
  memory: null,
  containers: null,
  images: null,
};

async function dockerInfo(): Promise<DockerInfo> {
  if (dockerCache && Date.now() - dockerCache.at < DOCKER_TTL_MS) return dockerCache.info;

  const version = await runDocker(['version', '--format', '{{json .}}']);
  if (version.code !== 0) {
    const info: DockerInfo = { ...EMPTY_DOCKER, error: version.stderr.trim().split('\n')[0] || 'Docker is not available' };
    dockerCache = { at: Date.now(), info };
    return info;
  }

  let parsed: any = {};
  try {
    parsed = JSON.parse(version.stdout);
  } catch {
    /* keep defaults */
  }

  const info: DockerInfo = {
    ...EMPTY_DOCKER,
    available: true,
    clientVersion: parsed?.Client?.Version ?? null,
    serverVersion: parsed?.Server?.Version ?? null,
    apiVersion: parsed?.Server?.ApiVersion ?? parsed?.Client?.ApiVersion ?? null,
    os: parsed?.Server?.Os ?? null,
    kernel: parsed?.Server?.KernelVersion ?? null,
    storageDriver: parsed?.Server?.Driver ?? null,
  };

  const inspect = await runDocker(['info', '--format', '{{json .}}']);
  if (inspect.code === 0) {
    try {
      const d = JSON.parse(inspect.stdout);
      info.cpus = Number(d.NCPU) || null;
      info.memory = Number(d.MemTotal) || null;
      info.images = Number(d.Images) || null;
      info.containers = {
        total: Number(d.Containers) || 0,
        running: Number(d.ContainersRunning) || 0,
        paused: Number(d.ContainersPaused) || 0,
        stopped: Number(d.ContainersStopped) || 0,
      };
    } catch {
      /* keep defaults */
    }
  }

  dockerCache = { at: Date.now(), info };
  return info;
}

/** Collect a full system snapshot (CPU/network rates are computed between calls). */
export async function collectSystemInfo(): Promise<SystemInfo> {
  const total = totalmem();
  const free = freemem();
  const used = total - free;

  const interfaces: NetInterfaceInfo[] = [];
  for (const [name, ifaces] of Object.entries(networkInterfaces())) {
    for (const iface of ifaces ?? []) {
      interfaces.push({
        name,
        address: iface.address,
        family: iface.family as 'IPv4' | 'IPv6',
        internal: iface.internal,
        mac: iface.mac,
      });
    }
  }

  const mem = process.memoryUsage();

  return {
    host: {
      hostname: hostname(),
      platform: platform(),
      type: type(),
      release: release(),
      arch: arch(),
      uptime: Math.round(uptime()),
    },
    process: {
      pid: process.pid,
      node: process.version,
      uptime: Math.round(process.uptime()),
      rss: mem.rss,
      heapUsed: mem.heapUsed,
      heapTotal: mem.heapTotal,
    },
    cpu: {
      model: cpus()[0]?.model ?? 'Unknown',
      cores: cpus().length,
      usage: cpuUsage(),
      load: loadavg().map((n) => Math.round(n * 100) / 100),
    },
    memory: {
      total,
      free,
      used,
      usage: total > 0 ? Math.round((used / total) * 100) : 0,
    },
    disk: diskInfo(),
    network: {
      interfaces,
      totals: await networkTotals(),
    },
    docker: await dockerInfo(),
    timestamp: Date.now(),
  };
}
