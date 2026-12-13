/**
 * GitHub REST API client (v3) using a personal access token.
 * Used to connect accounts, list repos/branches, and read repo files.
 */

export interface GithubProfile {
  login: string;
  name: string;
  avatar_url: string;
}

export interface GithubRepo {
  full_name: string;
  name: string;
  default_branch: string;
  private: boolean;
  description: string | null;
}

export interface GithubBranch {
  name: string;
}

export interface GithubTreeEntry {
  path: string;
  type: 'blob' | 'tree';
}

const API_BASE = 'https://api.github.com';

async function githubFetch(path: string, token: string): Promise<any> {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'servix',
    },
  });
  if (!res.ok) {
    let message = `GitHub API error ${res.status}`;
    try {
      const body: any = await res.json();
      if (body?.message) message = body.message;
    } catch {
      /* ignore */
    }
    throw new Error(message);
  }
  return res.json();
}

/** Verify a token and return the authenticated user's profile. */
export async function getProfile(token: string): Promise<GithubProfile> {
  const data = await githubFetch('/user', token);
  return {
    login: data.login ?? '',
    name: data.name ?? data.login ?? '',
    avatar_url: data.avatar_url ?? '',
  };
}

/** List repositories accessible to the token (owner + collaborations). */
export async function listRepos(token: string): Promise<GithubRepo[]> {
  const data: any[] = await githubFetch('/user/repos?per_page=100&sort=updated', token);
  return data
    .filter((r) => r && typeof r.full_name === 'string')
    .map((r) => ({
      full_name: r.full_name,
      name: r.name ?? r.full_name.split('/')[1],
      default_branch: r.default_branch ?? 'main',
      private: r.private === true,
      description: r.description ?? null,
    }));
}

/** List branches for a repo (owner/repo). */
export async function listBranches(token: string, repo: string): Promise<GithubBranch[]> {
  const data: any[] = await githubFetch(`/repos/${repo}/branches?per_page=100`, token);
  return data.filter((b) => b && typeof b.name === 'string').map((b) => ({ name: b.name }));
}

/** List files in a repo (recursive) — used to find Dockerfiles. */
export async function listTree(token: string, repo: string, branch: string): Promise<GithubTreeEntry[]> {
  const data = await githubFetch(
    `/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    token,
  );
  const tree: any[] = Array.isArray(data?.tree) ? data.tree : [];
  return tree
    .filter((e) => e && typeof e.path === 'string' && (e.type === 'blob' || e.type === 'tree'))
    .map((e) => ({ path: e.path, type: e.type as 'blob' | 'tree' }));
}

/** Read a raw file from a repo (e.g. Dockerfile or .env). */
export async function readFile(token: string, repo: string, branch: string, path: string): Promise<string> {
  const res = await fetch(
    `${API_BASE}/repos/${repo}/contents/${encodeURIComponent(path)}?ref=${encodeURIComponent(branch)}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github.raw+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'servix',
      },
    },
  );
  if (!res.ok) {
    let message = `GitHub API error ${res.status}`;
    try {
      const body: any = await res.json();
      if (body?.message) message = body.message;
    } catch {
      /* ignore */
    }
    throw new Error(message);
  }
  return res.text();
}

/** The clone URL for a repo (HTTPS, token embedded at runtime). */
export function cloneUrl(repo: string, token: string): string {
  return `https://x-access-token:${token}@github.com/${repo}.git`;
}

// --- Repo webhooks -----------------------------------------------------------

export interface GithubHook {
  id: number;
  config: { url?: string; content_type?: string; insecure_ssl?: string; secret?: string };
  events: string[];
  active: boolean;
}

/** Error carrying the HTTP status so callers can distinguish 404 / 403. */
export class GithubApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function githubRequest(method: string, path: string, token: string, body?: unknown): Promise<any> {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'servix',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let message = `GitHub API error ${res.status}`;
    try {
      const data: any = await res.json();
      if (data?.message) message = data.message;
      // GitHub puts field-level problems in `errors` (e.g. config.url is invalid)
      if (Array.isArray(data?.errors) && data.errors.length) {
        const detail = data.errors
          .map((e: any) => [e.field, e.code ?? e.message].filter(Boolean).join(': '))
          .join(', ');
        if (detail) message = `${message} (${detail})`;
      }
    } catch {
      /* ignore */
    }
    throw new GithubApiError(message, res.status);
  }
  if (res.status === 204) return null;
  return res.json();
}

/** List webhooks configured on a repo. */
export async function listRepoHooks(token: string, repo: string): Promise<GithubHook[]> {
  const data: any[] = await githubRequest('GET', `/repos/${repo}/hooks?per_page=100`, token);
  return (Array.isArray(data) ? data : []).map((h) => ({
    id: h.id,
    config: h.config ?? {},
    events: Array.isArray(h.events) ? h.events : [],
    active: h.active !== false,
  }));
}

/** Create a webhook on a repo that fires on push. */
export async function createRepoHook(
  token: string,
  repo: string,
  url: string,
  secret: string,
): Promise<GithubHook> {
  const data = await githubRequest('POST', `/repos/${repo}/hooks`, token, {
    name: 'web',
    active: true,
    events: ['push'],
    config: { url, content_type: 'json', insecure_ssl: '0', secret },
  });
  return { id: data.id, config: data.config ?? {}, events: data.events ?? [], active: data.active !== false };
}

/** Update an existing repo webhook (URL, secret, events, active). */
export async function updateRepoHook(
  token: string,
  repo: string,
  hookId: number,
  patch: { url: string; secret: string; active?: boolean },
): Promise<GithubHook> {
  const data = await githubRequest('PATCH', `/repos/${repo}/hooks/${hookId}`, token, {
    active: patch.active !== false,
    events: ['push'],
    config: { url: patch.url, content_type: 'json', insecure_ssl: '0', secret: patch.secret },
  });
  return { id: data.id, config: data.config ?? {}, events: data.events ?? [], active: data.active !== false };
}

/** Delete a repo webhook. */
export async function deleteRepoHook(token: string, repo: string, hookId: number): Promise<void> {
  await githubRequest('DELETE', `/repos/${repo}/hooks/${hookId}`, token);
}
