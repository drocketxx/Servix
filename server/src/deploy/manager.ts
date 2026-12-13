import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, sep } from 'node:path';
import { buildImage, runDockerStream, runContainer, inspectHostPort, inspectContainerState, removeContainer, restartContainer, dockerAvailable, listServixContainers, listContainersByNamePrefix, inspectCreatedAt, labelContainer, listImages, removeImage, type DockerContainerInfo } from './docker.ts';
import { cloneUrl } from '../github/client.ts';
import { broadcast } from '../wizard/events.ts';
import { isPresetId, presetId, getPreset } from './presets.ts';
import type { Application } from '../config/types.ts';

export type ContainerStatus =
  | 'building'
  | 'starting'
  | 'healthcheck'
  | 'running'
  | 'stopping'
  | 'destroyed'
  | 'error';

export interface ContainerState {
  id: string;
  name: string;
  image: string;
  version: number;
  status: ContainerStatus;
  hostPort: number | null;
  containerId: string | null;
  error: string | null;
  started_at: number;
  /** How many times this container was restarted in place after a failed health check. */
  restarts?: number;
  /** Epoch ms of the most recent restart. */
  last_restart_at?: number | null;
  /**
   * Where this entry came from:
   * - `state`    — tracked by the in-memory deploy state (normal case)
   * - `docker`   — found on the Docker daemon but NOT tracked (leftover from a
   *                failed/partial cleanup or a server restart) → safe to prune
   */
  source?: 'state' | 'docker';
}

export type DeployStepStatus = 'pending' | 'running' | 'done' | 'error';

export interface DeployStep {
  key: string;
  label: string;
  status: DeployStepStatus;
  detail?: string;
}

export interface AppDeploymentState {
  appId: string;
  version: number;
  active: boolean; // whether this version currently receives traffic
  containers: ContainerState[];
  /** High-level pipeline steps (for the UI progress tracker) */
  steps: DeployStep[];
}

/** Resolve the decrypted GitHub token for an app's account. */
export interface DeployContext {
  getToken: (accountId: string) => string | null;
  getDomainServers: () => { server_name: string }[];
  updateDomainUpstream: (domain: string, upstreams: { host: string; port: number }[]) => Promise<void>;
  /** Applications currently configured (used by the self-healing supervisor). */
  getApplications?: () => Application[];
  /** Directory for persisted runtime state (destroyed apps). */
  getStateDir?: () => string;
}

/**
 * Maximum number of automatic restarts before the supervisor gives up on a
 * container. Prevents an endless crash-restart loop.
 */
const MAX_RESTARTS = 5;

/**
 * Turn raw `docker build` output into a short, human-readable reason.
 * Docker prints many progress lines before the real error, so we pick the most
 * meaningful line instead of dumping the whole log into the step detail.
 */
function extractBuildError(err: any): string {
  const raw = String(err?.message ?? err ?? '').trim();
  if (!raw) return 'docker build failed';

  // Credential-helper failures are an environment problem with a concrete fix,
  // so explain it instead of showing the raw docker message.
  if (/error getting credentials/i.test(raw) || /docker-credential-\S+.*not found/i.test(raw)) {
    const helper = /"?(docker-credential-[a-z0-9-]+)"?/.exec(raw)?.[1] ?? 'docker-credential-desktop';
    return (
      `Docker credential helper "${helper}" was not found on PATH. ` +
      `Fix: add the Docker CLI folder (e.g. %LOCALAPPDATA%\\Programs\\DockerDesktop\\resources\\bin) to PATH, ` +
      `or remove "credsStore" from %USERPROFILE%\\.docker\\config.json, then restart Servix.`
    );
  }

  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    // Drop BuildKit progress noise and empty step markers.
    .filter((l) => !/^#\d+\s/.test(l) && !/^=>\s*CACHED/.test(l) && !/^\d+\.\d+ /.test(l));

  const isRealError = (l: string) =>
    /^ERROR:/i.test(l) ||
    /error:/i.test(l) ||
    /failed to/i.test(l) ||
    /not found/i.test(l) ||
    /no such file/i.test(l) ||
    /returned a non-zero code/i.test(l);

  const errorLine = [...lines].reverse().find(isRealError);
  if (errorLine) return errorLine.replace(/^ERROR:\s*/i, '').slice(0, 500);
  // Fall back to the last non-empty line.
  const last = lines[lines.length - 1] ?? raw;
  return last.slice(0, 500);
}

function run(cmd: string, args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, shell: false });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', (e) => resolve({ code: -1, stdout, stderr: e.message }));
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/**
 * Deploy orchestrator: clone → build → run → health check → switch proxy.
 * Manages rolling zero-downtime deploys with N replicas.
 */
export class DeployManager {
  private states = new Map<string, AppDeploymentState>();
  private inflight = new Set<string>();
  private context: DeployContext;

  constructor(context: DeployContext) {
    this.context = context;
    this.loadDestroyed();
    this.loadStates();
  }

  // --- Destroyed-app persistence -------------------------------------------
  // Without this, a destroyed app is healed again after a server restart
  // because the supervisor only knows about the in-memory `disabled` set.

  private destroyedFile(): string | null {
    const dir = this.context.getStateDir?.();
    return dir ? join(dir, 'destroyed-apps.json') : null;
  }

  private loadDestroyed(): void {
    const file = this.destroyedFile();
    if (!file) return;
    try {
      if (!existsSync(file)) return;
      const ids = JSON.parse(readFileSync(file, 'utf8'));
      if (Array.isArray(ids)) {
        for (const id of ids) {
          if (typeof id === 'string') {
            this.destroyed.add(id);
            this.disabled.add(id);
          }
        }
      }
    } catch {
      /* corrupt file — start clean */
    }
  }

  private saveDestroyed(): void {
    const file = this.destroyedFile();
    if (!file) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify([...this.destroyed], null, 2));
    } catch (e: any) {
      console.error('[servix] failed to persist destroyed apps:', e?.message);
    }
  }

  getState(appId: string): AppDeploymentState | null {
    return this.states.get(appId) ?? null;
  }

  allStates(): AppDeploymentState[] {
    return [...this.states.values()];
  }

  private emit(appId: string) {
    this.schedulePersist();
    broadcast({ type: 'deploy', data: { appId, state: this.getState(appId) } });
  }

  // --- Deploy-state persistence -------------------------------------------
  // The in-memory map is lost on restart; without this the UI would show v0 and
  // "not active" even though the supervisor adopts the running containers.

  private persistTimer: ReturnType<typeof setTimeout> | null = null;

  private stateFile(): string | null {
    const dir = this.context.getStateDir?.();
    return dir ? join(dir, 'deploy-state.json') : null;
  }

  private loadStates(): void {
    const file = this.stateFile();
    if (!file) return;
    try {
      if (!existsSync(file)) return;
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return;
      for (const [appId, state] of Object.entries(parsed as Record<string, AppDeploymentState>)) {
        if (state && typeof state === 'object' && Array.isArray(state.containers)) {
          this.states.set(appId, state);
        }
      }
    } catch {
      /* corrupt file — start clean */
    }
  }

  private schedulePersist(): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persistNow();
    }, 1000);
    this.persistTimer.unref?.();
  }

  /** Write the current deploy states to disk immediately (used on shutdown). */
  persistNow(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    const file = this.stateFile();
    if (!file) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      const snapshot: Record<string, AppDeploymentState> = {};
      for (const [appId, state] of this.states) snapshot[appId] = state;
      writeFileSync(file, JSON.stringify(snapshot, null, 2));
    } catch (e: any) {
      console.error('[servix] failed to persist deploy state:', e?.message);
    }
  }

  /** Deploy (or redeploy) an application with zero downtime. */
  async deploy(app: Application): Promise<void> {
    if (this.inflight.has(app.id)) return;
    this.inflight.add(app.id);
    // An explicit deploy re-enables self-healing and clears the destroyed flag.
    this.enableHealing(app.id);
    this.destroyed.delete(app.id);
    this.saveDestroyed();
    try {
      await this.doDeploy(app);
    } finally {
      this.inflight.delete(app.id);
    }
  }

  private async doDeploy(app: Application): Promise<void> {
    const token = this.context.getToken(app.github_account_id);
    if (!token) throw new Error('GitHub account not connected');

    if (!(await dockerAvailable())) {
      throw new Error('Docker daemon is not running');
    }

    const prev = this.states.get(app.id);
    const version = (prev?.version ?? 0) + 1;
    const imageTag = `servix/${app.name.toLowerCase().replace(/[^a-z0-9._-]/g, '-')}:v${version}`;

    // Build the pipeline steps (shown in the UI progress tracker)
    const steps: DeployStep[] = [
      { key: 'clone', label: 'Clone repository', status: 'pending' },
      { key: 'build', label: 'Build image', status: 'pending' },
      { key: 'start', label: 'Start container', status: 'pending' },
      { key: 'health', label: 'Health check', status: 'pending' },
      { key: 'switch', label: 'Switch proxy (zero-downtime)', status: 'pending' },
      { key: 'cleanup', label: 'Stop old version', status: 'pending' },
      { key: 'prune', label: 'Prune old images', status: 'pending' },
    ];
    const setStep = (key: string, status: DeployStepStatus, detail?: string) => {
      const step = steps.find((s) => s.key === key);
      if (step) {
        step.status = status;
        if (detail !== undefined) step.detail = detail;
      }
      this.emit(app.id);
    };

    // Keep the previous version's running containers visible during the rolling
    // deploy (they are still serving until the new version passes health check).
    const prevContainers = (prev?.containers ?? []).filter(
      (c) => c.containerId && c.status !== 'destroyed',
    );
    // `containers` is the SAME array we push new containers into, so the state
    // always reflects the latest containers (prev + new).
    const containers: ContainerState[] = [...prevContainers];
    const state: AppDeploymentState = {
      appId: app.id,
      version,
      active: prev?.active ?? false,
      containers,
      steps,
    };
    this.states.set(app.id, state);
    this.emit(app.id);

    // Create the new version's container entries UP FRONT (status: building) so
    // they appear in the UI immediately, then update their status in realtime.
    const newContainers: ContainerState[] = [];
    for (let i = 0; i < app.replicas; i++) {
      const name = `${app.name.toLowerCase().replace(/[^a-z0-9._-]/g, '-')}-v${version}-${i + 1}`;
      const c: ContainerState = {
        id: `${app.id}-v${version}-${i + 1}`,
        name,
        image: imageTag,
        version,
        status: 'building',
        hostPort: null,
        containerId: null,
        error: null,
        started_at: Date.now(),
      };
      newContainers.push(c);
      containers.push(c);
    }
    this.emit(app.id);

    let workdir = '';
    try {
      // 1) Clone repo
      setStep('clone', 'running');
      workdir = mkdtempSync(join(tmpdir(), 'servix-deploy-'));
      const cloneUrlStr = cloneUrl(app.repo, token);
      const clone = await run('git', ['clone', '--depth', '1', '--branch', app.branch, cloneUrlStr, 'src'], workdir);
      if (clone.code !== 0) {
        rmSync(workdir, { recursive: true, force: true });
        setStep('clone', 'error', clone.stderr || 'git clone failed');
        for (const c of newContainers) { c.status = 'error'; c.error = clone.stderr || 'git clone failed'; }
        this.emit(app.id);
        throw new Error(clone.stderr || 'git clone failed');
      }
      setStep('clone', 'done');

      const srcDir = join(workdir, 'src');
      const dockerfilePath = this.resolveDockerfile(app, workdir, srcDir);

      // 2) Build image
      setStep('build', 'running');
      for (const c of newContainers) { c.status = 'building'; this.emit(app.id); }
      try {
        await buildImage(imageTag, srcDir, dockerfilePath);
      } catch (buildErr: any) {
        const msg = extractBuildError(buildErr);
        setStep('build', 'error', msg);
        for (const c of newContainers) { c.status = 'error'; c.error = msg; }
        this.emit(app.id);
        throw new Error(msg);
      }
      setStep('build', 'done');

      // 3) Run replicas
      setStep('start', 'running');
      const env: Record<string, string> = {};
      for (const e of app.env ?? []) env[e.key] = e.value;

      const running: ContainerState[] = [];
      for (const c of newContainers) {
        c.status = 'starting';
        this.emit(app.id);

        c.containerId = await runContainer(imageTag, c.name, app.port, env, {
          'servix.managed': 'true',
          'servix.app-id': app.id,
          'servix.app-name': app.name,
          'servix.version': String(version),
        });
        c.hostPort = await inspectHostPort(c.containerId, app.port);
        c.status = 'healthcheck';
        this.emit(app.id);
      }
      setStep('start', 'done');

      // 4) Health check
      setStep('health', 'running');
      for (const c of containers.filter((x) => x.status === 'healthcheck')) {
        const healthy = await this.healthCheck(c.hostPort, app.health_path);
        if (!healthy) {
          c.status = 'error';
          c.error = `Container ${c.name} failed health check`;
          setStep('health', 'error', `Container ${c.name} failed health check`);
          this.emit(app.id);
          throw new Error(`Container ${c.name} failed health check`);
        }
        c.status = 'running';
        running.push(c);
        this.emit(app.id);
      }
      setStep('health', 'done');

      // 5) Switch proxy to new containers (zero downtime)
      setStep('switch', 'running');
      state.active = true;
      if (app.domain) {
        const upstreams = running
          .filter((c) => c.hostPort != null)
          .map((c) => ({ host: '127.0.0.1', port: c.hostPort as number }));
        await this.context.updateDomainUpstream(app.domain, upstreams);
      }
      setStep('switch', 'done');

      // 6) Stop previous version's containers
      setStep('cleanup', 'running');
      if (prev) {
        for (const c of prev.containers) {
          if (c.containerId && c.status !== 'destroyed') {
            c.status = 'stopping';
            this.emit(app.id);
            await removeContainer(c.containerId);
            c.status = 'destroyed';
          }
        }
      }
      setStep('cleanup', 'done');

      // 7) Prune old images, keeping the most recent `keep_images` versions
      setStep('prune', 'running');
      try {
        const pruned = await this.pruneImages(app, imageTag);
        setStep('prune', 'done', pruned.length ? `Removed ${pruned.length} old image(s)` : 'No old images to remove');
      } catch (e: any) {
        // Pruning must never fail a deploy.
        setStep('prune', 'done', `Skipped: ${e?.message ?? 'prune failed'}`);
      }
      this.emit(app.id);
    } catch (e: any) {
      // Rollback: remove the half-started containers of the failed version so
      // they do not linger on the Docker daemon (and get adopted as leftovers).
      for (const c of containers) {
        if (c.containerId && c.status !== 'destroyed') {
          c.status = 'error';
          c.error = e?.message ?? 'Deploy failed';
          try {
            await removeContainer(c.containerId);
            c.status = 'destroyed';
          } catch { /* container may already be gone */ }
        }
      }
      state.active = false;
      this.emit(app.id);
      // Restore previous state if it existed — the old version keeps serving.
      if (prev) this.states.set(app.id, prev);
      throw e;
    } finally {
      if (workdir) rmSync(workdir, { recursive: true, force: true });
    }
  }

  /**
   * Keep only the most recent `app.keep_images` image versions for this app.
   * Images still used by a running container are never removed.
   */
  async pruneImages(app: Application, currentTag?: string): Promise<string[]> {
    const repository = `servix/${app.name.toLowerCase().replace(/[^a-z0-9._-]/g, '-')}`;
    const keep = Math.max(1, app.keep_images ?? 2);

    const images = (await listImages(repository))
      .sort((a, b) => b.version - a.version || b.createdAt - a.createdAt);
    if (images.length <= keep) return [];

    // Never delete an image that a live container is still using.
    const inUse = new Set(
      (await listServixContainers())
        .filter((d) => d.labels['servix.app-id'] === app.id && d.state === 'running')
        .map((d) => d.image),
    );
    // Also protect the image of the deploy that just finished.
    if (currentTag) inUse.add(currentTag);

    const removed: string[] = [];
    for (const img of images.slice(keep)) {
      const ref = `${img.repository}:${img.tag}`;
      if (inUse.has(ref)) continue;
      if (await removeImage(ref)) removed.push(ref);
    }
    return removed;
  }

  /** Resolve the Dockerfile path: repo path, or a generated preset Dockerfile. */  private resolveDockerfile(app: Application, workdir: string, srcDir: string): string {
    if (isPresetId(app.dockerfile)) {
      const preset = getPreset(presetId(app.dockerfile));
      if (!preset) throw new Error(`Unknown Dockerfile preset: ${app.dockerfile}`);
      const values = { ...(app.dockerfile_values ?? {}), port: String(app.port) };
      const content = preset.render(values);
      const path = join(workdir, 'Dockerfile.generated');
      writeFileSync(path, content, 'utf-8');
      return path;
    }
    // The Dockerfile path comes from user config — keep it inside the clone so
    // a crafted value (e.g. `../../etc/cron.d/x`) cannot reach other files.
    const dockerfilePath = resolve(srcDir, app.dockerfile);
    const root = resolve(srcDir);
    if (dockerfilePath !== root && !dockerfilePath.startsWith(root + sep)) {
      throw new Error(`Invalid Dockerfile path "${app.dockerfile}" — it must stay inside the repository`);
    }
    return dockerfilePath;
  }

  /** Test-build an application (clone + docker build) without running it. */
  async testBuild(app: Application): Promise<{ ok: boolean; output: string }> {
    const token = this.context.getToken(app.github_account_id);
    if (!token) throw new Error('GitHub account not connected');
    if (!(await dockerAvailable())) throw new Error('Docker daemon is not running');

    const workdir = mkdtempSync(join(tmpdir(), 'servix-build-'));
    const log = (chunk: string) => {
      const buf = this.buildLogs.get(app.id) ?? '';
      this.buildLogs.set(app.id, buf + chunk);
      broadcast({ type: 'build-log', data: { appId: app.id, chunk } });
    };
    try {
      log(`Cloning ${app.repo}@${app.branch}...\n`);
      const clone = await run('git', ['clone', '--depth', '1', '--branch', app.branch, cloneUrl(app.repo, token), 'src'], workdir);
      if (clone.code !== 0) {
        const msg = clone.stderr || clone.stdout || 'git clone failed';
        log(`\nERROR: ${msg}\n`);
        broadcast({ type: 'build-done', data: { appId: app.id, ok: false, error: msg } });
        return { ok: false, output: msg };
      }
      const srcDir = join(workdir, 'src');
      const dockerfilePath = this.resolveDockerfile(app, workdir, srcDir);
      const imageTag = `servix/${app.name.toLowerCase().replace(/[^a-z0-9._-]/g, '-')}:test`;

      log(`Building image ${imageTag}...\n`);
      const result = await runDockerStream(['build', '-t', imageTag, '-f', dockerfilePath, srcDir], log);
      if (result.code !== 0) {
        // The streamed chunks already contain the docker error; make sure the
        // UI is told the build failed (not "Build complete").
        const msg = `docker build failed (exit ${result.code})`;
        log(`\nERROR: ${msg}\n`);
        broadcast({ type: 'build-done', data: { appId: app.id, ok: false, error: msg } });
        return { ok: false, output: result.stdout + result.stderr };
      }
      log('Build succeeded.\n');
      broadcast({ type: 'build-done', data: { appId: app.id, ok: true } });
      return { ok: true, output: result.stdout + result.stderr };
    } catch (e: any) {
      // Any unexpected failure (missing Dockerfile, git unavailable, …) must be
      // surfaced in the log and end the build as failed.
      const msg = e?.message ?? 'Build failed';
      log(`\nERROR: ${msg}\n`);
      broadcast({ type: 'build-done', data: { appId: app.id, ok: false, error: msg } });
      return { ok: false, output: msg };
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  }

  private buildLogs = new Map<string, string>();

  /** Get the accumulated build log for an app. */
  getBuildLog(appId: string): string {
    return this.buildLogs.get(appId) ?? '';
  }

  /** Clear the build log for an app. */
  clearBuildLog(appId: string): void {
    this.buildLogs.delete(appId);
  }

  private async healthCheck(hostPort: number | null, path: string): Promise<boolean> {
    if (hostPort == null) return false;

    // Probe the configured health path, but fall back to `/` when the endpoint
    // returns 404 (the app is up but has no dedicated health route).
    const paths = [path || '/health', '/'];
    for (let attempt = 0; attempt < 30; attempt++) {
      for (const p of paths) {
        try {
          const url = `http://127.0.0.1:${hostPort}${p.startsWith('/') ? p : '/' + p}`;
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 2000);
          const res = await fetch(url, { signal: controller.signal });
          clearTimeout(timer);
          // Any HTTP response (even 404/500) means the container is up and listening.
          return true;
        } catch {
          /* try next path / retry */
        }
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    return false;
  }

  /** Resolve a running container's URL for an app (round-robin across replicas). */
  resolveAppTarget(appId: string): string | null {
    const state = this.states.get(appId);
    if (!state) return null;
    const running = state.containers.filter((c) => c.status === 'running' && c.hostPort != null);
    if (running.length === 0) return null;
    // Simple round-robin across running replicas
    const idx = (this.roundRobin.get(appId) ?? 0) % running.length;
    this.roundRobin.set(appId, idx + 1);
    return `http://127.0.0.1:${running[idx].hostPort}`;
  }
  private roundRobin = new Map<string, number>();

  /**
   * Merge the in-memory state with what is actually running on the Docker daemon.
   *
   * Containers are tagged with `servix.app-id`, so we can find containers that
   * the manager is no longer tracking (left behind by a failed cleanup or lost
   * across a server restart). Those are returned with `source: 'docker'` so the
   * UI can show them and the user can prune them.
   */
  async getContainers(appId: string, appName?: string): Promise<ContainerState[]> {
    const state = this.states.get(appId);
    const tracked = (state?.containers ?? []).map((c) => ({ ...c, source: 'state' as const }));
    const knownIds = new Set(tracked.map((c) => c.containerId).filter((x): x is string => !!x));
    const knownNames = new Set(tracked.map((c) => c.name));

    // Containers are named `<app-slug>-v<version>-<replica>`; use that to adopt
    // containers created before Servix started adding `servix.*` labels.
    const namePrefix = appName ? `${appName.toLowerCase().replace(/[^a-z0-9._-]/g, '-')}-v` : null;

    let discovered: DockerContainerInfo[] = [];
    try {
      const labeled = (await listServixContainers()).filter((d) => d.labels['servix.app-id'] === appId);
      const legacy = namePrefix ? await listContainersByNamePrefix(namePrefix) : [];
      const seen = new Set(labeled.map((d) => d.containerId));
      discovered = [...labeled, ...legacy.filter((d) => !seen.has(d.containerId))];
    } catch {
      return tracked;
    }

    // Drop tracked entries whose container no longer exists on the daemon so the
    // list only shows containers that are actually there.
    const liveIds = new Set(discovered.map((d) => d.containerId));
    const existing = tracked.filter((c) => {
      if (!c.containerId) return true; // still building/starting
      return liveIds.has(c.containerId) || liveIds.has(c.containerId.slice(0, 12));
    });

    const adopted: ContainerState[] = [];
    for (const d of discovered) {
      if (d.state === 'removing') continue;
      if (knownIds.has(d.containerId) || knownIds.has(d.containerId.slice(0, 12))) continue;
      if (knownNames.has(d.name)) continue;

      const version = Number(d.labels['servix.version'] ?? /-v(\d+)-/.exec(d.name)?.[1] ?? 0);
      const restarts = Number(d.labels['servix.restarts'] ?? 0) || 0;

      // A container with our app id in its name but no labels is one that was
      // created before labelling existed. It clearly belongs to this app, so
      // adopt it (tag it) instead of reporting it as an untracked leftover.
      const belongsToApp = d.labels['servix.app-id'] === appId;
      if (!belongsToApp && namePrefix && d.name.startsWith(namePrefix)) {
        const labelled = await labelContainer(d.containerId, {
          'servix.managed': 'true',
          'servix.app-id': appId,
          'servix.app-name': appName ?? '',
          'servix.version': String(version),
        });
        if (labelled) {
          d.labels['servix.app-id'] = appId;
          d.labels['servix.version'] = String(version);
        }
      }

      adopted.push({
        id: `docker-${d.containerId.slice(0, 12)}`,
        name: d.name,
        image: d.image,
        version,
        status: d.state === 'running' ? 'running' : 'error',
        hostPort: d.hostPort,
        containerId: d.containerId,
        error: d.state === 'running' ? null : `Container is not running (${d.status})`,
        started_at: d.created_at ?? Date.now(),
        restarts,
        last_restart_at: null,
        source: 'docker',
      });
    }

    // Fill in creation timestamps for the discovered containers (uptime display).
    await Promise.all(
      adopted.map(async (c) => {
        if (!c.containerId) return;
        const ts = await inspectCreatedAt(c.containerId);
        if (ts) c.started_at = ts;
      }),
    );

    return [...existing, ...adopted];
  }

  /** Force-remove a container by id (used to prune leftovers). */
  async removeContainerById(containerId: string): Promise<void> {    await removeContainer(containerId);
    let touchedAppId: string | null = null;
    for (const state of this.states.values()) {
      const c = state.containers.find((x) => x.containerId === containerId);
      if (c) {
        c.status = 'destroyed';
        c.error = null;
        touchedAppId = state.appId;
        this.emit(state.appId);
      }
    }
    // The supervisor will recreate the replica on the next tick if the app
    // still wants more containers than are currently running.
    if (touchedAppId) {
      const app = this.context.getApplications?.().find((a) => a.id === touchedAppId);
      if (app) void this.reconcileApp(app).catch(() => {});
    }
  }

  /**
   * Manually restart one container in place. Keeps the container id, name and
   * host port, so the proxy upstream stays valid. Increments the restart counter.
   */
  async restartContainerById(appId: string, containerId: string): Promise<ContainerState | null> {
    const state = this.states.get(appId);
    const c = state?.containers.find((x) => x.containerId === containerId);
    if (!c || !c.containerId) throw new Error('Container is not tracked by this application');

    c.status = 'healthcheck';
    c.error = null;
    this.emit(appId);

    try {
      const ok = await restartContainer(c.containerId);
      if (!ok) throw new Error('Container no longer exists — deploy again to recreate it');

      c.restarts = (c.restarts ?? 0) + 1;
      c.last_restart_at = Date.now();
      c.started_at = c.last_restart_at;
      c.status = 'running';
      c.error = null;
      this.emit(appId);
      return { ...c, source: 'state' };
    } catch (e: any) {
      c.status = 'error';
      c.error = e?.message ?? 'Failed to restart container';
      this.emit(appId);
      throw e;
    }
  }

  /** Stop and remove all containers for an app. */
  async destroy(appId: string, appName?: string): Promise<void> {
    // Stop the supervisor from recreating what we are about to delete, and
    // remember the decision so a server restart does not resurrect the app.
    this.disableHealing(appId);
    this.destroyed.add(appId);
    this.saveDestroyed();
    const state = this.states.get(appId);
    if (state) {
      for (const c of state.containers) {
        if (c.containerId && c.status !== 'destroyed') {
          c.status = 'stopping';
          this.emit(appId);
          await removeContainer(c.containerId);
          c.status = 'destroyed';
        }
      }
    }
    // Also remove containers that carry this app's label (or legacy name) but
    // are not tracked — leftovers from a failed cleanup or a previous process.
    try {
      const labeled = (await listServixContainers()).filter((d) => d.labels['servix.app-id'] === appId);
      const namePrefix = appName ? `${appName.toLowerCase().replace(/[^a-z0-9._-]/g, '-')}-v` : null;
      const legacy = namePrefix ? await listContainersByNamePrefix(namePrefix) : [];
      const seen = new Set<string>();
      for (const d of [...labeled, ...legacy]) {
        if (seen.has(d.containerId)) continue;
        seen.add(d.containerId);
        await removeContainer(d.containerId);
      }
    } catch {
      /* docker unavailable — nothing to clean */
    }
    this.states.delete(appId);
    this.schedulePersist();
    // Clear the health-probe timer so a stale entry cannot trigger a restart.
    this.lastHealthCheck.delete(appId);
    // Stop proxying to ports that no longer exist.
    const destroyedApp = this.context.getApplications?.().find((a) => a.id === appId);
    if (destroyedApp?.domain) {
      try {
        await this.context.updateDomainUpstream(destroyedApp.domain, []);
      } catch { /* proxy config update is best-effort */ }
    }
    this.emit(appId);
  }

  // ---------------------------------------------------------------------------
  // Self-healing supervisor
  //
  // Keeps the number of live containers in sync with `app.replicas`. When a
  // container is removed (by the user via the UI, by `docker rm`, or because the
  // process exited) the supervisor recreates it automatically.
  // ---------------------------------------------------------------------------

  private supervisorTimer: ReturnType<typeof setInterval> | null = null;
  private reconciling = new Set<string>();
  /** Apps the user explicitly destroyed — never auto-heal these. */
  private disabled = new Set<string>();
  /**
   * Apps whose containers the user destroyed. Persisted to disk so the
   * supervisor does not resurrect them after a server restart.
   */
  private destroyed = new Set<string>();
  /** Last time each app's containers were health-probed (appId → epoch ms). */
  private lastHealthCheck = new Map<string, number>();
  /** Apps whose container is currently being restarted — heal must wait. */
  private restarting = new Set<string>();

  /** Start the background reconciliation loop (idempotent). */
  startSupervisor(intervalMs = 5000): void {
    if (this.supervisorTimer) return;
    this.supervisorTimer = setInterval(() => {
      void this.reconcileAll();
    }, intervalMs);
    // Don't keep the process alive just for the supervisor.
    this.supervisorTimer.unref?.();
  }

  stopSupervisor(): void {
    if (this.supervisorTimer) {
      clearInterval(this.supervisorTimer);
      this.supervisorTimer = null;
    }
  }

  /** Re-check every deployed app and heal any missing replica. */
  async reconcileAll(): Promise<void> {
    const apps = this.context.getApplications?.() ?? [];
    for (const app of apps) {
      if (this.disabled.has(app.id)) continue;
      // Note: we do NOT skip apps without in-memory state — containers may exist
      // on the Docker daemon (e.g. after a server restart) and must be adopted.
      try {
        // Restart unhealthy containers FIRST. Doing this before reconcileApp()
        // matters: a crashed container looks like a "missing replica" to the
        // reconciler, which would create a brand-new container instead of
        // restarting the existing one (leaving the old name behind).
        await this.checkHealth(app);
        await this.reconcileApp(app);
      } catch (e: any) {
        console.error(`[servix] reconcile failed for ${app.name}:`, e?.message);
      }
    }
  }

  /**
   * Periodically probe every running container of an app. When a container
   * stops responding it is replaced with a fresh one from the same image.
   * The probe cadence is `app.health_interval` seconds (default 30).
   */
  async checkHealth(app: Application): Promise<void> {
    if (this.disabled.has(app.id)) return;
    if (this.inflight.has(app.id) || this.reconciling.has(app.id)) return;
    const state = this.states.get(app.id);
    if (!state) return;

    const intervalMs = Math.max(5, app.health_interval ?? 30) * 1000;
    const last = this.lastHealthCheck.get(app.id) ?? 0;
    const intervalElapsed = Date.now() - last >= intervalMs;

    const running = state.containers.filter(
      (c) => c.status === 'running' && c.hostPort != null && c.containerId,
    );
    if (running.length === 0) return;

    // A crashed container is urgent: restart it on this tick regardless of the
    // health interval, otherwise the reconciler may create a replacement first.
    const hasCrash = (await Promise.all(
      running.map((c) => inspectContainerState(c.containerId as string)),
    )).some((s) => s === 'exited' || s === 'dead' || s === 'created');

    if (!intervalElapsed && !hasCrash) return;
    this.lastHealthCheck.set(app.id, Date.now());

    for (const c of running) {
      // The container may have exited (crash) since the last reconcile. Probe the
      // real Docker state first so we restart the SAME container instead of
      // letting the reconciler create a new one under a different name.
      const liveState = await inspectContainerState(c.containerId as string);
      if (liveState === 'exited' || liveState === 'dead' || liveState === 'created') {
        const backoffMs = Math.min(60_000, 5_000 * 2 ** (c.restarts ?? 0));
        const since = c.last_restart_at ?? 0;
        if (since && Date.now() - since < backoffMs) continue;
        if ((c.restarts ?? 0) >= MAX_RESTARTS) {
          c.status = 'error';
          c.error = `Container keeps crashing — gave up after ${c.restarts} restarts. Fix the app or deploy again.`;
          this.emit(app.id);
          continue;
        }
        try {
          this.restarting.add(app.id);
          const ok = await restartContainer(c.containerId as string);
          if (ok) {
            c.restarts = (c.restarts ?? 0) + 1;
            c.last_restart_at = Date.now();
            c.started_at = c.last_restart_at;
            // `docker restart` can assign a NEW random host port — re-read it or
            // every later health probe would hit a dead port and fail forever.
            const newPort = await inspectHostPort(c.containerId as string, app.port);
            if (newPort != null) c.hostPort = newPort;
            c.status = 'running';
            c.error = null;
            this.emit(app.id);
            continue;
          }
        } catch { /* fall through to the health probe below */ }
        finally { this.restarting.delete(app.id); }
      }

      // Single quick probe — a slow/unresponsive app must be replaced.
      const healthy = await this.probeOnce(c.hostPort, app.health_path);
      if (healthy) {
        // A successful probe resets the backoff so a one-off blip does not
        // slow down recovery later.
        if (c.restarts) {
          c.restarts = 0;
          c.last_restart_at = null;
          this.emit(app.id);
        }
        continue;
      }

      // Exponential backoff: a container that keeps crashing must not be
      // restarted on every probe (which produced an endless restart loop).
      const restarts = c.restarts ?? 0;
      if (restarts >= MAX_RESTARTS) {
        c.status = 'error';
        c.error = `Container keeps crashing — gave up after ${restarts} restarts. Fix the app or deploy again.`;
        this.emit(app.id);
        continue;
      }
      const backoffMs = Math.min(60_000, 5_000 * 2 ** restarts);
      const since = c.last_restart_at ?? 0;
      if (since && Date.now() - since < backoffMs) continue;

      c.status = 'healthcheck';
      c.error = 'Health check failed — restarting container';
      this.emit(app.id);

      // Restart the SAME container in place (keeps its id, name and host port)
      // so the app recovers without a rebuild or a fresh container.
      const liveId = c.containerId as string;
      try {
        this.restarting.add(app.id);
        const restarted = await restartContainer(liveId);
        if (restarted) {
          c.restarts = (c.restarts ?? 0) + 1;
          c.last_restart_at = Date.now();
          c.started_at = c.last_restart_at;
          // The host port may have changed — refresh it before probing.
          const newPort = await inspectHostPort(liveId, app.port);
          if (newPort != null) c.hostPort = newPort;
          c.error = null;
          this.emit(app.id);

          const recovered = await this.healthCheck(c.hostPort, app.health_path);
          // Keep the container "running" even if this single probe failed: the
          // app may still be booting, and marking it "error" would make the
          // reconciler create a duplicate replica on the next tick.
          if (recovered) {
            c.status = 'running';
            c.error = null;
          }
          this.emit(app.id);
          continue;
        }

        // In-place restart is unavailable (container is gone) — recreate it from
        // the same image so the replica count is preserved.
        const env: Record<string, string> = {};
        for (const e of app.env ?? []) env[e.key] = e.value;

        if (c.containerId) await removeContainer(c.containerId);
        c.containerId = await runContainer(c.image, c.name, app.port, env, {
          'servix.managed': 'true',
          'servix.app-id': app.id,
          'servix.app-name': app.name,
          'servix.version': String(c.version),
          'servix.restarts': String(c.restarts ?? 0),
        }, c.hostPort);
        c.hostPort = await inspectHostPort(c.containerId, app.port);
        c.started_at = Date.now();
        c.error = null;
        this.emit(app.id);

        const recovered = await this.healthCheck(c.hostPort, app.health_path);
        // A single failed probe right after a restart is not fatal — the app may
        // still be booting. Keep it "running" and let the next cycle decide, so a
        // transient state never makes the reconciler create a duplicate.
        if (recovered) {
          c.status = 'running';
          c.error = null;
        }
        this.emit(app.id);
      } catch (e: any) {
        c.status = 'error';
        c.error = e?.message ?? 'Failed to restart container';
        this.emit(app.id);
      } finally {
        this.restarting.delete(app.id);
      }
    }

    // Refresh the proxy upstreams with the containers that are healthy now.
    // Always push the list (even when empty) so a dead app stops being proxied.
    if (app.domain) {
      const upstreams = state.containers
        .filter((c) => c.status === 'running' && c.hostPort != null)
        .map((c) => ({ host: '127.0.0.1', port: c.hostPort as number }));
      await this.context.updateDomainUpstream(app.domain, upstreams);
    }
  }

  /** One-shot health probe (no retries). Only 2xx/3xx counts as healthy. */
  private async probeOnce(hostPort: number | null, path: string): Promise<boolean> {
    if (hostPort == null) return false;
    const paths = [path || '/health', '/'];
    for (const p of paths) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3000);
        const res = await fetch(`http://127.0.0.1:${hostPort}${p.startsWith('/') ? p : '/' + p}`, {
          signal: controller.signal,
        });
        clearTimeout(timer);
        void res.body?.cancel();
        if (res.status < 400) return true;
      } catch {
        /* try next path */
      }
    }
    return false;
  }

  /**
   * Ensure an app has exactly `app.replicas` healthy containers.
   * Missing replicas are recreated from the app's current image.
   */
  async reconcileApp(app: Application): Promise<void> {
    if (this.reconciling.has(app.id)) return;
    if (this.inflight.has(app.id)) return; // a deploy is already running

    this.reconciling.add(app.id);
    try {
      const target = Math.max(1, app.replicas ?? 1);

      // Ask Docker what actually exists for this app (labels + legacy name match).
      // This is the source of truth — the in-memory state can be empty (after a
      // restart) or stale (containers adopted from Docker are not in it).
      let live: DockerContainerInfo[] = [];
      let dockerOk = true;
      try {
        const labeled = (await listServixContainers()).filter(
          (d) => d.labels['servix.app-id'] === app.id,
        );
        const namePrefix = `${app.name.toLowerCase().replace(/[^a-z0-9._-]/g, '-')}-v`;
        const legacy = await listContainersByNamePrefix(namePrefix);
        const seen = new Set(labeled.map((d) => d.containerId));
        live = [...labeled, ...legacy.filter((d) => !seen.has(d.containerId))].filter(
          (d) => d.state !== 'removing',
        );
      } catch {
        dockerOk = false;
      }

      if (!dockerOk) return;
      if (!(await dockerAvailable())) return;

      // Make sure we have a state object so the UI can show what is running.
      let state = this.states.get(app.id);
      if (!state) {
        state = { appId: app.id, version: 0, active: false, containers: [], steps: [] };
        this.states.set(app.id, state);
      }

      // --- Sync state with Docker -------------------------------------------
      const liveIds = new Set(live.map((d) => d.containerId));
      const knownContainerIds = new Set(
        state.containers.map((c) => c.containerId).filter((x): x is string => !!x),
      );

      // 1) Drop entries whose container no longer exists on the Docker daemon.
      // A container removed with `docker rm` must disappear from the UI instead
      // of lingering as a permanent "error" row.
      const before = state.containers.length;
      state.containers = state.containers.filter((c) => {
        // Keep entries that never got a container id (still building/starting).
        if (!c.containerId) return true;
        const exists =
          liveIds.has(c.containerId) || liveIds.has(c.containerId.slice(0, 12));
        if (exists) return true;
        // Keep it only if it is a leftover we still need to surface (not running
        // and known to be gone is not useful — drop it).
        return false;
      });
      if (state.containers.length !== before) this.emit(app.id);

      // 1b) Keep the cached host port in sync with Docker. `docker restart` (and
      // a container recreated outside Servix) can assign a new random port; a
      // stale port makes every health probe fail forever.
      for (const c of state.containers) {
        if (!c.containerId) continue;
        const d = live.find(
          (x) => x.containerId === c.containerId || x.containerId === c.containerId!.slice(0, 12),
        );
        if (!d) continue;
        if (d.hostPort != null && d.hostPort !== c.hostPort) {
          c.hostPort = d.hostPort;
          this.emit(app.id);
        }
      }

      // 2) Containers running in Docker but unknown to the state -> adopt.
      for (const d of live) {
        if (d.state !== 'running') continue;
        if (knownContainerIds.has(d.containerId) || knownContainerIds.has(d.containerId.slice(0, 12))) continue;
        if (state.containers.some((c) => c.name === d.name)) continue;
        const version = Number(d.labels['servix.version'] ?? /-v(\d+)-/.exec(d.name)?.[1] ?? 0);
        state.containers.push({
          id: `docker-${d.containerId.slice(0, 12)}`,
          name: d.name,
          image: d.image,
          version,
          status: 'running',
          hostPort: d.hostPort,
          containerId: d.containerId,
          error: null,
          started_at: (await inspectCreatedAt(d.containerId)) ?? Date.now(),
          restarts: Number(d.labels['servix.restarts'] ?? 0) || 0,
          last_restart_at: null,
          source: 'docker',
        });
        knownContainerIds.add(d.containerId);
        this.emit(app.id);
      }

      // --- Heal: create the missing replicas --------------------------------
      // Never heal an app the user destroyed.
      if (this.destroyed.has(app.id)) return;

      // A container is being restarted right now — the replica count is not
      // stable yet, so creating a replacement would duplicate it.
      if (this.restarting.has(app.id)) return;

      // A container that exited (crash) must be RESTARTED by checkHealth(), not
      // replaced by a new one. If any tracked container is present but not
      // running, leave the healing to the restart path this cycle.
      const restartPending = live.some(
        (d) =>
          d.state === 'exited' || d.state === 'created' || d.state === 'dead'
            ? state.containers.some(
                (c) => c.containerId === d.containerId || c.containerId === d.containerId.slice(0, 12),
              )
            : false,
      );
      if (restartPending) return;

      const alive = state.containers.filter(
        (c) => c.status === 'running' && c.containerId && c.hostPort != null,
      );
      // The state can lag behind reality (e.g. a container marked "error" that
      // Docker already restarted). Count what is actually running on the daemon
      // so a transient state mismatch never triggers a duplicate container.
      const liveRunning = live.filter((d) => d.state === 'running').length;
      const aliveCount = Math.max(alive.length, liveRunning);
      const missing = target - aliveCount;
      if (missing <= 0) {
        // More containers than configured replicas (e.g. leftovers from an older
        // deploy or a crashed heal). Remove the extras so the app converges to
        // exactly `replicas` instead of growing without bound.
        await this.pruneExcessReplicas(app, state, live, target);
        return;
      }

      // Reuse the current image of the app (the newest known version).
      // Fall back to the naming convention when the state has no image yet.
      const newest = state.containers
        .filter((c) => c.image)
        .sort((a, b) => b.version - a.version)[0];
      if (!newest) return;
      if (!newest.image) return;

      // Nothing is actually running and we have no live container to derive an
      // image from — healing here would resurrect a destroyed deployment with a
      // stale image. Only heal when at least one replica is genuinely alive.
      if (alive.length === 0) return;

      const env: Record<string, string> = {};
      for (const e of app.env ?? []) env[e.key] = e.value;

      for (let i = 0; i < missing; i++) {
        // Pick the next free replica index. Names must be unique across ALL
        // containers on the daemon (including stopped ones) — `docker run --name`
        // fails with "name already in use" otherwise, which used to surface as a
        // permanent error row.
        const used = new Set<number>();
        for (const d of live) {
          const n = Number(/-(\d+)$/.exec(d.name)?.[1] ?? 0);
          if (Number.isFinite(n) && n > 0) used.add(n);
        }
        for (const c of state.containers) {
          const n = Number(/-(\d+)$/.exec(c.name)?.[1] ?? 0);
          if (Number.isFinite(n) && n > 0) used.add(n);
        }
        let slot = 1;
        while (used.has(slot)) slot++;
        used.add(slot);

        const name = `${app.name.toLowerCase().replace(/[^a-z0-9._-]/g, '-')}-v${newest.version}-${slot}`;
        const c: ContainerState = {
          id: `${app.id}-v${newest.version}-${slot}-heal-${Date.now()}`,
          name,
          image: newest.image,
          version: newest.version,
          status: 'starting',
          hostPort: null,
          containerId: null,
          error: null,
          started_at: Date.now(),
        };
        state.containers.push(c);
        this.emit(app.id);

        try {
          c.containerId = await runContainer(newest.image, name, app.port, env, {
            'servix.managed': 'true',
            'servix.app-id': app.id,
            'servix.app-name': app.name,
            'servix.version': String(newest.version),
          });
          c.hostPort = await inspectHostPort(c.containerId, app.port);
          c.status = 'healthcheck';
          this.emit(app.id);

          const healthy = await this.healthCheck(c.hostPort, app.health_path);
          if (!healthy) {
            c.status = 'error';
            c.error = `Replacement container ${name} failed health check`;
            this.emit(app.id);
            continue;
          }
          c.status = 'running';
          this.emit(app.id);
        } catch (e: any) {
          c.status = 'error';
          c.error = e?.message ?? 'Failed to start replacement container';
          this.emit(app.id);
        }
      }

      // Point the proxy at every healthy replica again (empty list = app down).
      if (app.domain) {
        const upstreams = state.containers
          .filter((c) => c.status === 'running' && c.hostPort != null)
          .map((c) => ({ host: '127.0.0.1', port: c.hostPort as number }));
        await this.context.updateDomainUpstream(app.domain, upstreams);
      }
    } finally {
      this.reconciling.delete(app.id);
    }
  }

  /**
   * Remove containers beyond the configured replica count.
   *
   * Only genuine leftovers are removed: a container is prunable when it is
   * neither tracked as running in the state nor recently (re)started. This
   * prevents the supervisor from deleting a replica that checkHealth() just
   * restarted, which previously caused every replica to be removed and
   * recreated on each crash.
   */
  private async pruneExcessReplicas(
    app: Application,
    state: AppDeploymentState,
    live: DockerContainerInfo[],
    target: number,
  ): Promise<void> {
    const running = live.filter((d) => d.state === 'running');
    if (running.length <= target) return;

    const now = Date.now();
    const RECENT_MS = 60_000;
    const isProtected = (id: string) => {
      const entry = state.containers.find(
        (c) => c.containerId === id || c.containerId === id.slice(0, 12),
      );
      if (!entry) return false;
      if (entry.status === 'running' || entry.status === 'healthcheck' || entry.status === 'starting') {
        return true;
      }
      // A container restarted within the last minute is still settling.
      return entry.last_restart_at != null && now - entry.last_restart_at < RECENT_MS;
    };

    const prunable = running.filter((d) => !isProtected(d.containerId));
    const excess = running.length - target;
    if (prunable.length === 0 || excess <= 0) return;

    const doomed = [...prunable]
      .sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0))
      .slice(0, excess);

    for (const d of doomed) {
      try {
        await removeContainer(d.containerId);
        const entry = state.containers.find(
          (c) => c.containerId === d.containerId || c.containerId === d.containerId.slice(0, 12),
        );
        if (entry) {
          entry.status = 'destroyed';
          entry.error = null;
        }
        console.log(`[servix] pruned extra replica ${d.name} for ${app.name} (target ${target})`);
      } catch {
        /* already gone */
      }
    }
    this.emit(app.id);
  }

  /** Prevent the supervisor from recreating an app's containers. */
  disableHealing(appId: string): void {
    this.disabled.add(appId);
  }

  /** Allow the supervisor to heal an app again. */
  enableHealing(appId: string): void {
    this.disabled.delete(appId);
  }

  isHealingEnabled(appId: string): boolean {
    return !this.disabled.has(appId);
  }
}
