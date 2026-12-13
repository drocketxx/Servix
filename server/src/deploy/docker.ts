import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';

/**
 * Minimal Docker CLI wrapper (no SDK dependency).
 * Auto-detects the `docker` binary on Windows (Docker Desktop) and Linux.
 */

function resolveDockerBin(): string {
  if (process.env.SERVIX_DOCKER_BIN) return process.env.SERVIX_DOCKER_BIN;
  if (process.platform === 'win32') {
    const candidates = [
      join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DockerDesktop', 'resources', 'bin', 'docker.exe'),
      join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Docker', 'Docker', 'resources', 'bin', 'docker.exe'),
    ];
    for (const c of candidates) {
      if (existsSync(c)) return c;
    }
  }
  return 'docker';
}

export interface DockerResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Build the environment for a docker child process.
 *
 * On Windows the PATH variable is case-insensitive in cmd.exe but NOT in the
 * environment block: a Go binary such as docker.exe reads `PATH`, while Node may
 * expose it as `Path`. Setting only one of them leaves the other stale, so the
 * Docker CLI cannot find its credential helper (`docker-credential-desktop`)
 * and every image pull fails with "error getting credentials".
 * We therefore set every casing the child might read.
 */
function dockerEnv(bin: string, extra?: Record<string, string>): NodeJS.ProcessEnv {
  const binDir = dirname(bin);
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (process.platform !== 'win32') {
    const current = env.PATH ?? '';
    env.PATH = current.includes(binDir) ? current : `${binDir}:${current}`;
    return { ...env, ...(extra ?? {}) };
  }
  const current = env.PATH ?? env.Path ?? '';
  const withDocker = current.split(';').some((p) => p.toLowerCase() === binDir.toLowerCase())
    ? current
    : `${binDir};${current}`;
  // Set both casings so docker.exe (reads PATH) and cmd.exe (reads Path) agree.
  env.PATH = withDocker;
  env.Path = withDocker;
  return { ...env, ...(extra ?? {}) };
}

/** Run a docker command and capture output. */
export function runDocker(args: string[], opts?: { cwd?: string; env?: Record<string, string> }): Promise<DockerResult> {
  return new Promise((resolve) => {
    const bin = resolveDockerBin();
    const child = spawn(bin, args, {
      cwd: opts?.cwd,
      env: dockerEnv(bin, opts?.env),
      shell: false,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', (err) => resolve({ code: -1, stdout, stderr: err.message }));
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/** Run a docker command with a streaming output callback. */
export function runDockerStream(
  args: string[],
  onChunk: (chunk: string) => void,
  opts?: { cwd?: string; env?: Record<string, string> },
): Promise<DockerResult> {
  return new Promise((resolve) => {
    const bin = resolveDockerBin();
    const child = spawn(bin, args, {
      cwd: opts?.cwd,
      env: dockerEnv(bin, opts?.env),
      shell: false,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      const s = d.toString();
      stdout += s;
      onChunk(s);
    });
    child.stderr.on('data', (d) => {
      const s = d.toString();
      stderr += s;
      onChunk(s);
    });
    child.on('error', (err) => resolve({ code: -1, stdout, stderr: err.message }));
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/** Build an image from a build context directory + Dockerfile. */
export async function buildImage(tag: string, contextDir: string, dockerfile: string): Promise<void> {
  const result = await runDocker(['build', '-t', tag, '-f', dockerfile, contextDir]);
  if (result.code !== 0) {
    throw new Error(result.stderr || result.stdout || `docker build failed (exit ${result.code})`);
  }
}

/** Build an image and return the raw output (for the "Test Build" action). */
export async function buildImageRaw(tag: string, contextDir: string, dockerfile: string): Promise<{ ok: boolean; output: string }> {
  const result = await runDocker(['build', '-t', tag, '-f', dockerfile, contextDir]);
  return { ok: result.code === 0, output: result.stdout + result.stderr };
}

/**
 * Find a free TCP port on the host in the ephemeral range.
 * Used to pin a container's published port so restarts keep the same port.
 */
export async function findFreePort(): Promise<number | null> {
  const { createServer } = await import('node:net');
  return new Promise((resolve) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', () => resolve(null));
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : null;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Run a container, mapping a host port to the container port. Returns the container id.
 *
 * Pass `hostPort` to pin the published port so a restarted/recreated container
 * keeps the SAME port (the proxy upstream and health probes stay valid).
 * Omit it to let Docker pick a free port.
 */
export async function runContainer(
  image: string,
  name: string,
  containerPort: number,
  env: Record<string, string>,
  labels: Record<string, string> = {},
  hostPort?: number | null,
): Promise<string> {
  // Remove any stale container with the same name first (e.g. from a previous
  // failed deploy), otherwise `docker run --name` fails with "name in use".
  await runDocker(['rm', '-f', name]);

  // Docker re-assigns a random port on every restart when publishing `0:<port>`,
  // which breaks health checks and the proxy. Pin a concrete free port instead.
  const pinned = hostPort ?? (await findFreePort());
  const published = pinned ? `${pinned}:${containerPort}` : `0:${containerPort}`;
  const args = ['run', '-d', '--name', name, '-p', published];
  for (const [k, v] of Object.entries(labels)) {
    args.push('--label', `${k}=${v}`);
  }
  for (const [k, v] of Object.entries(env)) {
    args.push('-e', `${k}=${v}`);
  }
  args.push(image);
  const result = await runDocker(args);
  if (result.code !== 0) {
    throw new Error(result.stderr || result.stdout || `docker run failed (exit ${result.code})`);
  }
  return result.stdout.trim();
}

/**
 * Return the Docker state of a container (`running`, `exited`, `dead`, …),
 * or null when it cannot be inspected (already removed).
 */
export async function inspectContainerState(containerId: string): Promise<string | null> {
  const result = await runDocker(['inspect', '--format', '{{.State.Status}}', containerId]);
  if (result.code !== 0) return null;
  const state = result.stdout.trim();
  return state || null;
}

/** Inspect a container and return the mapped host port for a container port. */
export async function inspectHostPort(containerId: string, containerPort: number): Promise<number | null> {
  const result = await runDocker(['inspect', '--format', '{{json .NetworkSettings.Ports}}', containerId]);
  if (result.code !== 0) return null;
  try {
    const ports = JSON.parse(result.stdout);
    const mapping = ports[`${containerPort}/tcp`];
    if (Array.isArray(mapping) && mapping.length > 0 && mapping[0].HostPort) {
      return Number(mapping[0].HostPort);
    }
  } catch {
    /* ignore */
  }
  return null;
}

/** Stop and remove a container. */
export async function removeContainer(containerId: string): Promise<void> {
  await runDocker(['rm', '-f', containerId]);
}

/**
 * Restart a container in place. Keeps the same container id, name and host
 * port, so the proxy upstream stays valid and no image rebuild is needed.
 * Returns false when the container no longer exists (caller should recreate).
 */
export async function restartContainer(containerId: string): Promise<boolean> {
  // Use stop + start rather than `docker restart`: with a pinned `-p` mapping
  // both keep the same host port, but stop/start gives the app a clean slate
  // and is what the supervisor expects (container id and port stay identical).
  const stopped = await runDocker(['stop', '-t', '10', containerId]);
  if (stopped.code !== 0) return false;
  const started = await runDocker(['start', containerId]);
  return started.code === 0;
}

/** A container as reported by `docker ps` (not necessarily tracked by Servix). */
export interface DockerContainerInfo {
  containerId: string;
  name: string;
  image: string;
  status: string;
  state: string;
  hostPort: number | null;
  containerPort: number | null;
  labels: Record<string, string>;
  /** Epoch ms when the container was created (from `docker inspect`). */
  created_at: number | null;
}

/**
 * List containers that belong to Servix (identified by the `servix.app-id` label).
 * Unlike the in-memory deploy state this survives server restarts, so containers
 * left behind by a failed cleanup are still visible.
 */
export async function listServixContainers(): Promise<DockerContainerInfo[]> {
  const result = await runDocker([
    'ps',
    '-a',
    '--filter',
    'label=servix.managed=true',
    '--format',
    '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}\t{{.State}}\t{{.Ports}}\t{{.Labels}}',
  ]);
  if (result.code !== 0) return [];
  return parseContainerList(result.stdout);
}

/**
 * List containers whose name starts with `namePrefix` — used to adopt containers
 * created before Servix started tagging them with labels.
 */
export async function listContainersByNamePrefix(namePrefix: string): Promise<DockerContainerInfo[]> {
  const result = await runDocker([
    'ps',
    '-a',
    '--filter',
    `name=${namePrefix}`,
    '--format',
    '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}\t{{.State}}\t{{.Ports}}\t{{.Labels}}',
  ]);
  if (result.code !== 0) return [];
  // `name=` uses a substring match, so narrow it down to a real prefix match.
  return parseContainerList(result.stdout).filter((c) => c.name.startsWith(namePrefix));
}

function parseContainerList(stdout: string): DockerContainerInfo[] {
  const infos: DockerContainerInfo[] = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [id, name, image, status, state, ports, labelsRaw] = trimmed.split('\t');
    if (!id) continue;

    const labels: Record<string, string> = {};
    for (const pair of (labelsRaw ?? '').split(',')) {
      const eq = pair.indexOf('=');
      if (eq > 0) labels[pair.slice(0, eq)] = pair.slice(eq + 1);
    }

    // Ports look like "0.0.0.0:55021->3000/tcp, [::]:55021->3000/tcp"
    let hostPort: number | null = null;
    let containerPort: number | null = null;
    const match = /:(\d+)->(\d+)\/tcp/.exec(ports ?? '');
    if (match) {
      hostPort = Number(match[1]);
      containerPort = Number(match[2]);
    }

    infos.push({
      containerId: id,
      name,
      image,
      status,
      state,
      hostPort,
      containerPort,
      labels,
      created_at: null,
    });
  }
  return infos;
}

/** Read the `Created` timestamp for a container (epoch ms). */
export async function inspectCreatedAt(containerId: string): Promise<number | null> {
  const result = await runDocker(['inspect', '--format', '{{.Created}}', containerId]);
  if (result.code !== 0) return null;
  const ts = Date.parse(result.stdout.trim());
  return Number.isNaN(ts) ? null : ts;
}

/**
 * Attach Servix labels to an existing container (e.g. one created before
 * labelling was introduced) so it is treated as tracked instead of a leftover.
 */
export async function labelContainer(containerId: string, labels: Record<string, string>): Promise<boolean> {
  const args = ['update'];
  for (const [k, v] of Object.entries(labels)) {
    args.push('--label', `${k}=${v}`);
  }
  args.push(containerId);
  const result = await runDocker(args);
  return result.code === 0;
}

/** An image built by Servix for an app. */
export interface DockerImageInfo {
  id: string;
  repository: string;
  tag: string;
  /** Version parsed from the `v<N>` tag, or 0 when the tag is not versioned. */
  version: number;
  createdAt: number;
}

/** List Servix-built images for a repository (e.g. `servix/myapp`). */
export async function listImages(repository: string): Promise<DockerImageInfo[]> {
  const result = await runDocker([
    'images',
    repository,
    '--format',
    '{{.ID}}\t{{.Repository}}\t{{.Tag}}\t{{.CreatedAt}}',
  ]);
  if (result.code !== 0) return [];

  const images: DockerImageInfo[] = [];
  for (const line of result.stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [id, repo, tag, createdAt] = trimmed.split('\t');
    if (!id || !tag || tag === '<none>') continue;
    if (repo !== repository) continue;
    images.push({
      id,
      repository: repo,
      tag,
      version: Number(/^v(\d+)$/.exec(tag)?.[1] ?? 0),
      createdAt: Date.parse(createdAt) || 0,
    });
  }
  return images;
}

/** Remove an image by tag or id. Returns true when the image was removed. */
export async function removeImage(ref: string): Promise<boolean> {
  const result = await runDocker(['rmi', '-f', ref]);
  return result.code === 0;
}

/** Check whether the Docker daemon is reachable. */
export async function dockerAvailable(): Promise<boolean> {
  const result = await runDocker(['version', '--format', '{{.Server.Version}}']);
  return result.code === 0;
}

/**
 * Diagnose the Docker CLI environment at startup.
 * Returns warnings for problems that would otherwise only surface as a
 * confusing "docker build" failure much later (e.g. a missing credential helper).
 */
export async function diagnoseDocker(): Promise<string[]> {
  const warnings: string[] = [];
  const bin = resolveDockerBin();
  if (!existsSync(bin) && bin !== 'docker') {
    warnings.push(`Docker CLI not found at ${bin} — set SERVIX_DOCKER_BIN or install Docker Desktop.`);
    return warnings;
  }
  if (!(await dockerAvailable())) {
    warnings.push('Docker daemon is not reachable — start Docker Desktop before deploying.');
    return warnings;
  }
  // A configured credsStore whose helper is missing breaks every image pull.
  try {
    const cfgPath = join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.docker', 'config.json');
    if (existsSync(cfgPath)) {
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
      const store = cfg?.credsStore;
      if (typeof store === 'string' && store) {
        const helper = `docker-credential-${store}`;
        const binDir = dirname(bin);
        const pathKey = process.platform === 'win32' ? 'Path' : 'PATH';
        const searchPath = `${binDir};${process.env[pathKey] ?? ''}`;
        const found = searchPath
          .split(process.platform === 'win32' ? ';' : ':')
          .filter(Boolean)
          .some((dir) => existsSync(join(dir, process.platform === 'win32' ? `${helper}.exe` : helper)));
        if (!found) {
          warnings.push(
            `Docker credential helper "${helper}" is configured but not on PATH. ` +
            `Builds will fail with "error getting credentials". ` +
            `Fix: add "${binDir}" to PATH, or remove "credsStore" from ${cfgPath}.`,
          );
        }
      }
    }
  } catch {
    /* unreadable config — ignore */
  }
  return warnings;
}
