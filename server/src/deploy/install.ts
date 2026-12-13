import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

/**
 * Install Docker from the dashboard.
 *
 * Only supported on Linux hosts where Servix runs as root (the installer's
 * systemd unit does). On Windows/macOS Docker Desktop must be installed by the
 * user, so the UI shows a download link instead.
 */

export type DockerInstallMethod = 'get-docker-sh' | 'apt' | 'dnf' | 'yum' | 'pacman';

export interface DockerInstallPlan {
  supported: boolean;
  /** Why it is not supported, when `supported` is false. */
  reason?: string;
  method?: DockerInstallMethod;
  /** Human-readable command that will run. */
  command?: string;
}

function has(cmd: string): boolean {
  const dirs = (process.env.PATH ?? '').split(':');
  return dirs.some((dir) => dir && existsSync(`${dir}/${cmd}`));
}

/** Pick the install method for this host. */
export function dockerInstallPlan(): DockerInstallPlan {
  if (process.platform !== 'linux') {
    return {
      supported: false,
      reason:
        process.platform === 'win32'
          ? 'On Windows, install Docker Desktop and start it, then reload this page.'
          : 'On macOS, install Docker Desktop and start it, then reload this page.',
    };
  }
  if (process.getuid?.() !== 0) {
    return {
      supported: false,
      reason: 'Servix must run as root to install Docker. Run "sudo servix restart" (or the systemd unit) and try again.',
    };
  }
  if (has('apt-get')) {
    return {
      supported: true,
      method: 'apt',
      command:
        'apt-get update && apt-get install -y ca-certificates curl gnupg && ' +
        'install -m 0755 -d /etc/apt/keyrings && ' +
        'curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc && ' +
        'chmod a+r /etc/apt/keyrings/docker.asc && ' +
        'echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" > /etc/apt/sources.list.d/docker.list && ' +
        'apt-get update && apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin && ' +
        'systemctl enable --now docker',
    };
  }
  if (has('dnf') || has('yum')) {
    const pm = has('dnf') ? 'dnf' : 'yum';
    return {
      supported: true,
      method: pm,
      command: `${pm} install -y ${pm}-plugins-core && ${pm} config-manager --add-repo https://download.docker.com/linux/centos/docker-ce.repo && ${pm} install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin && systemctl enable --now docker`,
    };
  }
  if (has('pacman')) {
    return {
      supported: true,
      method: 'pacman',
      command: 'pacman -Sy --noconfirm docker && systemctl enable --now docker',
    };
  }
  // Fallback: Docker's official convenience script (supports most distros).
  return {
    supported: true,
    method: 'get-docker-sh',
    command: 'curl -fsSL https://get.docker.com | sh && systemctl enable --now docker',
  };
}

export interface InstallResult {
  ok: boolean;
  output: string;
}

/**
 * Run the install command, streaming output to `onChunk`.
 * The command is a fixed string chosen by `dockerInstallPlan`, never user input.
 */
export function installDocker(onChunk: (chunk: string) => void): Promise<InstallResult> {
  const plan = dockerInstallPlan();
  if (!plan.supported || !plan.command) {
    return Promise.resolve({ ok: false, output: plan.reason ?? 'Docker cannot be installed automatically' });
  }
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', plan.command ?? ''], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const push = (data: Buffer) => {
      const text = data.toString();
      output += text;
      if (output.length > 64_000) output = output.slice(-64_000);
      onChunk(text);
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (err) => resolve({ ok: false, output: `${output}\n${err.message}` }));
    child.on('close', (code) => resolve({ ok: code === 0, output }));
  });
}
