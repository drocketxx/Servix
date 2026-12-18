import axios from 'axios'

const api = axios.create({
  baseURL: '/api',
  // The admin session lives in an HttpOnly cookie (not readable by scripts),
  // so every request must send cookies.
  withCredentials: true,
})

// Legacy key from older builds that stored the JWT in localStorage. It is
// removed on load so the token no longer sits where XSS could read it.
const LEGACY_TOKEN_KEY = 'servix_token'
try {
  localStorage.removeItem(LEGACY_TOKEN_KEY)
} catch {
  /* storage unavailable */
}

// Session state is derived from the server (see `isAuthenticated`).
let authenticated = false

function setAuthenticated(value: boolean) {
  authenticated = value
}

/** Kept for callers that gate views; reflects the in-memory session state. */
export function getToken(): string | null {
  return authenticated ? 'cookie' : null
}

/**
 * Ask the server whether the session cookie is still valid. Used on app start
 * so a reload keeps the user signed in without blocking the initial render.
 */
export async function isAuthenticated(): Promise<boolean> {
  try {
    await api.get('/config')
    authenticated = true
    return true
  } catch {
    authenticated = false
    return false
  }
}

// --- CSRF (double-submit cookie) -------------------------------------------
const CSRF_COOKIE = 'servix_csrf'
const CSRF_HEADER = 'x-csrf-token'

function readCsrfCookie(): string | null {
  const match = document.cookie.match(new RegExp('(?:^|; )' + CSRF_COOKIE + '=([^;]*)'))
  return match ? decodeURIComponent(match[1]) : null
}

const MUTATING = ['POST', 'PUT', 'PATCH', 'DELETE']

/**
 * The CSRF cookie is HttpOnly, so the double-submit token is fetched from the
 * server (`GET /api/csrf`, which also sets the cookie) and cached in memory.
 */
let csrfToken: string | null = null

async function ensureCsrfToken(): Promise<string | null> {
  if (csrfToken) return csrfToken
  try {
    const { data } = await axios.get('/api/csrf', { withCredentials: true })
    if (typeof data?.token === 'string' && data.token) csrfToken = data.token
  } catch {
    /* fall back to the cookie below */
  }
  return csrfToken ?? readCsrfCookie()
}

api.interceptors.request.use(async (config) => {
  const method = (config.method ?? 'get').toUpperCase()
  if (!MUTATING.includes(method)) return config
  const csrf = (await ensureCsrfToken()) ?? readCsrfCookie()
  if (csrf) config.headers[CSRF_HEADER] = csrf
  return config
})

api.interceptors.response.use(
  (response) => response,
  (error) => {
    // Session expired / revoked → send the user back to the login screen.
    if (error?.response?.status === 401) {
      authenticated = false
      // Only redirect when the router is already on a login/setup screen.
      // The SPA uses hash history (`/c0nfig#/login`), so the pathname is the
      // base path — redirecting here would drop the `#` and land on
      // `http://host/login` (404).
      const hash = window.location.hash.replace(/^#/, '')
      const onAuthScreen = hash.startsWith('/login') || hash.startsWith('/setup')
      if (!onAuthScreen && hash) {
        const base = window.location.pathname.replace(/\/[^/]*$/, '/')
        window.location.assign(`${base}#/login`)
      }
    }
    return Promise.reject(error)
  },
)

export interface StatusResponse {
  passwordSet: boolean
  configured: boolean
  wizardPath: string
}

export async function getStatus(): Promise<StatusResponse> {
  const { data } = await api.get('/status')
  return data
}

export async function setPassword(password: string): Promise<void> {
  await api.post('/set-password', { password })
  setAuthenticated(true)
}

export async function login(password: string): Promise<void> {
  await api.post('/login', { password })
  setAuthenticated(true)
}

/** Clear the server-side session cookie. */
export async function logout(): Promise<void> {
  try {
    await api.post('/logout')
  } finally {
    setAuthenticated(false)
  }
}

export async function getConfig(): Promise<any> {
  const { data } = await api.get('/config')
  return data
}

export async function saveConfig(config: any): Promise<void> {
  await api.post('/config', config)
}

/** Placeholder the server sends instead of a stored secret (unchanged on save). */
export const SECRET_MASK = '__SERVIX_SECRET_SET__'

export interface WebhookSettings {
  enabled: boolean
  secret: string
}

export async function generateWebhookSecret(): Promise<string> {
  const { data } = await api.post('/webhook/generate-secret')
  return data.secret as string
}

export interface WebhookAddresses {
  ip: string | null
  hostname: string | null
  publicIp: string | null
}

export async function getWebhookAddresses(): Promise<WebhookAddresses> {
  const { data } = await api.get('/webhook/addresses')
  return data
}

export interface WebhookRepoState {
  repo: string
  github_account_id: string
  hook_id: number
  url: string
  enabled: boolean
  updated_at: string
}

export async function listWebhookRepos(): Promise<WebhookRepoState[]> {
  const { data } = await api.get('/webhook/repos')
  return data
}

export async function enableRepoAutoDeploy(repo: string, githubAccountId: string): Promise<WebhookRepoState> {
  const { data } = await api.post('/webhook/repos', { repo, github_account_id: githubAccountId })
  return data.repo
}

export async function disableRepoAutoDeploy(repo: string): Promise<void> {
  await api.delete('/webhook/repos', { params: { repo } })
}

export interface ProvisionLocationPayload {
  path: string
  proxy_pass?: string
  root?: string
  index?: string
  /** Show a directory listing when there is no index file (default: false) */
  autoindex?: boolean
  websocket?: boolean
}

export interface ProvisionDomainPayload {
  domain: string
  listen?: number
  proxy_pass?: string
  /** Full location list (proxied + static). Takes precedence over proxy_pass. */
  locations?: ProvisionLocationPayload[]
  ssl?: boolean
  cloudflare?: {
    enabled?: boolean
    proxy?: boolean
    ssl_mode?: 'flexible' | 'full' | 'strict'
    automatic_https_rewrites?: 'on' | 'off'
  }
  ssl_email?: string
  /** When set, Servix writes the DNS change at Porkbun (nameservers or A record). */
  porkbun?: { enabled: boolean; domain: string }
}

export interface CloudflareProfile {
  name?: string
  email?: string
  id?: string
}

export async function connectCloudflare(apiToken: string): Promise<{ ok: boolean; profile: CloudflareProfile | null }> {
  const { data } = await api.post('/test-cloudflare-token', { api_token: apiToken })
  return data
}

// --- Porkbun (DNS provider) ---
export interface PorkbunDomain {
  domain: string
  status: string
  tld: string
  /** When the domain joined the Porkbun account (newest first in the picker). */
  addedDate?: string
  createDate?: string
  expireDate?: string
  autoRenew?: number
  apiAccess?: number
}

/** Verify a Porkbun key pair. Pass SECRET_MASK to reuse the stored value. */
export async function testPorkbunKeys(
  apiKey: string,
  secretKey: string,
): Promise<{ ok: boolean; domainCount: number }> {
  const { data } = await api.post('/test-porkbun-keys', { api_key: apiKey, secret_key: secretKey })
  return data
}

export async function listPorkbunDomains(): Promise<PorkbunDomain[]> {
  const { data } = await api.get('/porkbun/domains')
  return data.domains ?? []
}

/** DNS outcome reported by provision-domain (nameservers or A record). */
export interface PorkbunDnsResult {
  action?: 'nameservers' | 'a-record'
  provider?: 'porkbun' | 'cloudflare'
  nameservers?: string[]
  changed?: boolean
  ip?: string
  recordId?: string
  created?: boolean
  error?: string
}

export async function provisionDomain(payload: ProvisionDomainPayload): Promise<any> {
  const { data } = await api.post('/provision-domain', payload)
  return data
}

export interface DeprovisionResult {
  ok: boolean
  removed: string
  /** Non-fatal problems (e.g. Cloudflare cleanup failed) — the domain was still removed locally */
  warnings: string[]
}

export async function deprovisionDomain(serverName: string, removeCloudflare = true): Promise<DeprovisionResult> {
  const { data } = await api.post('/deprovision-domain', {
    server_name: serverName,
    remove_cloudflare: removeCloudflare,
  })
  return data
}

export interface CloudflareZoneSsl {
  universal_status: string | null
  expires_on: string | null
  authority: string | null
  /** Whether the requested hostname is actually covered by this certificate pack */
  covered?: boolean
  /** Whether the DNS record for the hostname is proxied (orange cloud) */
  proxied?: boolean
  /** Hostnames covered by the certificate pack, e.g. ['example.com', '*.example.com'] */
  hosts?: string[]
}

export interface CloudflareZoneStatus {
  found: boolean
  zone?: {
    id: string
    name: string
    status: string
    paused: boolean
    name_servers: string[]
    ssl_mode: string
    ssl?: CloudflareZoneSsl
  }
}

export async function getCloudflareZoneStatus(domain: string): Promise<CloudflareZoneStatus> {
  const { data } = await api.get('/cloudflare/zone-status', { params: { domain } })
  return data
}

export interface SslCertStatus {
  has_cert: boolean
  domain: string
  issuer?: string
  subject?: string
  valid_from?: string
  valid_to?: string
  days_left?: number
  expired?: boolean
  /** Human-readable current step of issuance (e.g. "Verifying HTTP-01 challenge") */
  step_label?: string | null
  /** Live issuance progress (pending / issuing / done / error) */
  issuance?: {
    phase: 'pending' | 'issuing' | 'done' | 'error'
    error: string | null
    started_at: number | null
    finished_at: number | null
    step?: string | null
    attempts?: number
  }
}

export async function retryIssuance(domain: string): Promise<void> {
  await api.post('/ssl/retry', { domain })
}

export async function getSslCertStatus(domain: string): Promise<SslCertStatus> {
  const { data } = await api.get('/ssl/cert-status', { params: { domain } })
  return data
}

// --- GitHub accounts ---
export interface GithubAccountInfo {
  id: string
  username: string
  name: string
  avatar_url: string
}

export async function listGithubAccounts(): Promise<GithubAccountInfo[]> {
  const { data } = await api.get('/github/accounts')
  return data
}

export async function connectGithub(token: string): Promise<{ ok: boolean; account: GithubAccountInfo }> {
  const { data } = await api.post('/github/connect', { token })
  return data
}

export async function disconnectGithub(id: string): Promise<void> {
  await api.delete(`/github/accounts/${id}`)
}

export interface GithubRepo {
  full_name: string
  name: string
  default_branch: string
  private: boolean
  description: string | null
}

export async function listGithubRepos(accountId: string): Promise<GithubRepo[]> {
  const { data } = await api.get('/github/repos', { params: { account: accountId } })
  return data
}

export async function listGithubBranches(accountId: string, repo: string): Promise<{ name: string }[]> {
  const { data } = await api.get('/github/branches', { params: { account: accountId, repo } })
  return data
}

export async function listGithubDockerfiles(accountId: string, repo: string, branch: string): Promise<string[]> {
  const { data } = await api.get('/github/dockerfiles', { params: { account: accountId, repo, branch } })
  return data.dockerfiles ?? []
}

export async function readGithubFile(accountId: string, repo: string, branch: string, path: string): Promise<string> {
  const { data } = await api.get('/github/raw', { params: { account: accountId, repo, branch, path } })
  return data.content ?? ''
}

// --- Applications ---
export interface ApplicationEnv {
  key: string
  value: string
}

export interface Application {
  id: string
  name: string
  github_account_id: string
  repo: string
  branch: string
  dockerfile: string
  tag_env: 'prod' | 'uat' | 'dev'
  env: ApplicationEnv[]
  port: number
  health_path: string
  /** Seconds between health checks (default 30). */
  health_interval: number
  replicas: number
  /** How many recent image versions to keep (default 2). */
  keep_images: number
  domain?: string
  /** Every domain linked to this app (routing map). `role` says how it routes. */
  domains?: AppDomainLink[]
  dockerfile_values?: Record<string, string>
}

/** How a domain routes to an app: `app` = via app_id, `upstream` = via upstream. */
export type AppDomainRole = 'app' | 'upstream'

export interface AppDomainLink {
  server_name: string
  role: AppDomainRole
  ssl: boolean
  target?: string
  /** Whether the domain is proxied through Cloudflare. */
  cloudflare?: boolean
}

/** Link a new domain to an app (creates the server entry that proxies to it). */
export async function linkAppDomain(
  appId: string,
  domain: string,
  ssl = true,
  cloudflare = true,
): Promise<{ application: Application; warnings: string[] }> {
  const { data } = await api.post(`/applications/${encodeURIComponent(appId)}/domains`, { domain, ssl, cloudflare })
  return { application: data.application, warnings: data.warnings ?? [] }
}

/** Unlink a domain from an app (removes its server entry + Cloudflare record). */
export async function unlinkAppDomain(
  appId: string,
  domain: string,
): Promise<{ ok: boolean; removed: string; warnings: string[]; application: Application }> {
  const { data } = await api.delete(
    `/applications/${encodeURIComponent(appId)}/domains/${encodeURIComponent(domain)}`,
  )
  return data
}

export async function listApplications(): Promise<Application[]> {
  const { data } = await api.get('/applications')
  return data
}

export async function createApplication(app: Partial<Application>): Promise<Application> {
  const { data } = await api.post('/applications', app)
  return data.application
}

export async function updateApplication(id: string, app: Partial<Application>): Promise<Application> {
  const { data } = await api.put(`/applications/${id}`, app)
  return data.application
}

export async function deleteApplication(id: string): Promise<void> {
  await api.delete(`/applications/${id}`)
}

// --- API keys / audit / backup ---
export type ApiKeyScope = 'read' | 'deploy' | 'admin'

export interface ApiKeyInfo {
  id: string
  name: string
  prefix: string
  scopes: ApiKeyScope[]
  created_at: string
  last_used_at?: string
}

export async function listApiKeys(): Promise<ApiKeyInfo[]> {
  const { data } = await api.get('/api-keys')
  return data
}

export async function createApiKey(name: string, scopes: ApiKeyScope[]): Promise<{ key: ApiKeyInfo; plaintext: string }> {
  const { data } = await api.post('/api-keys', { name, scopes })
  return { key: data.key, plaintext: data.plaintext }
}

export async function revokeApiKey(id: string): Promise<void> {
  await api.delete(`/api-keys/${encodeURIComponent(id)}`)
}

export interface AuditEntry {
  timestamp: string
  actor: string
  ip: string
  method: string
  path: string
  status: number
}

export async function listAudit(limit = 200): Promise<AuditEntry[]> {
  const { data } = await api.get('/audit', { params: { limit } })
  return data
}

/** Download the current config (secrets masked) as a JSON blob. */
export async function exportConfig(): Promise<Blob> {
  const { data } = await api.get('/config/export', { responseType: 'blob' })
  return data
}

export async function importConfig(config: unknown): Promise<{ ok: boolean; servers: number; applications: number }> {
  const { data } = await api.post('/config/import', { config })
  return data
}

/** Paginated access-log query. */
export interface LogEntry {
  timestamp: number
  method: string
  path: string
  status: number
  host: string
  /** Real client IP (resolved through trusted proxies). */
  ip: string
  duration: number
}

export interface LogPage {
  total: number
  limit: number
  offset: number
  entries: LogEntry[]
}

export async function getLogsPage(params: {
  path?: string
  host?: string
  status?: number
  ip?: string
  from?: number
  to?: number
  limit?: number
  offset?: number
}): Promise<LogPage> {
  const { data } = await api.get('/logs', { params })
  return data
}

/** Download the access log as CSV. */
export async function exportLogsCsv(params: { path?: string; host?: string; ip?: string; from?: number; to?: number }): Promise<Blob> {
  const { data } = await api.get('/logs', { params: { ...params, format: 'csv' }, responseType: 'blob' })
  return data
}

// --- System info ---
export interface SystemInfo {
  host: { hostname: string; platform: string; type: string; release: string; arch: string; uptime: number }
  process: { pid: number; node: string; uptime: number; rss: number; heapUsed: number; heapTotal: number }
  cpu: { model: string; cores: number; usage: number; load: number[] }
  memory: { total: number; free: number; used: number; usage: number }
  disk: { mount: string; total: number; free: number; used: number; usage: number } | null
  network: {
    interfaces: { name: string; address: string; family: 'IPv4' | 'IPv6'; internal: boolean; mac: string }[]
    totals: { rxBytes: number; txBytes: number; rxRate: number; txRate: number }
  }
  docker: {
    available: boolean
    clientVersion: string | null
    serverVersion: string | null
    apiVersion: string | null
    os: string | null
    kernel: string | null
    storageDriver: string | null
    cpus: number | null
    memory: number | null
    containers: { total: number; running: number; paused: number; stopped: number } | null
    images: number | null
    error?: string
    /** Present when Docker is missing: whether it can be installed from here. */
    install?: DockerInstallPlan
  }
  timestamp: number
}

export interface DockerInstallPlan {
  supported: boolean
  reason?: string
  method?: string
  command?: string
}

export interface DockerInstallEvent {
  event: 'start' | 'log' | 'done'
  data: { method?: string; command?: string; chunk?: string; ok?: boolean }
}

/**
 * Install Docker on the host (Linux + root). Streams the command output as SSE.
 * Resolves with `ok: false` when the install fails.
 */
export function installDocker(onEvent: (e: DockerInstallEvent) => void): Promise<{ ok: boolean }> {
  return new Promise((resolve) => {
    const source = new EventSource('/api/docker/install', { withCredentials: true })
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      source.close()
      resolve({ ok })
    }
    for (const name of ['start', 'log', 'done'] as const) {
      source.addEventListener(name, (ev) => {
        let data: any = {}
        try {
          data = JSON.parse((ev as MessageEvent).data)
        } catch {
          /* ignore malformed */
        }
        onEvent({ event: name, data })
        if (name === 'done') finish(Boolean(data.ok))
      })
    }
    source.onerror = () => finish(false)
  })
}

export async function getSystemInfo(): Promise<SystemInfo> {
  const { data } = await api.get('/system')
  return data
}

// --- Metrics ---
export interface RequestMetrics {
  total: number
  errors5xx: number
  errors4xx: number
  errorRate: number
  perSecond: number
  perMinute: number
  perHour: number
  statusCounts: Record<string, number>
}

export interface MetricsResponse {
  uptimeSeconds: number
  memory: Record<string, number>
  domains: number
  applications: number
  containers: { total: number; running: number; error: number }
  requests: RequestMetrics
}

export async function getMetrics(): Promise<MetricsResponse> {
  const { data } = await api.get('/metrics')
  return data
}

// --- Deploy ---
export type ContainerStatus =
  | 'building'
  | 'starting'
  | 'healthcheck'
  | 'running'
  | 'stopping'
  | 'destroyed'
  | 'error'

export interface ContainerState {
  id: string
  name: string
  image: string
  version: number
  status: ContainerStatus
  hostPort: number | null
  containerId: string | null
  error: string | null
  started_at: number
  /** How many times this container was restarted in place after a failed health check. */
  restarts?: number
  /** Epoch ms of the most recent restart. */
  last_restart_at?: number | null
  /** `docker` = found on the Docker daemon but no longer tracked by Servix (leftover). */
  source?: 'state' | 'docker'
}

export type DeployStepStatus = 'pending' | 'running' | 'done' | 'error'

export interface DeployStep {
  key: string
  label: string
  status: DeployStepStatus
  detail?: string
}

export interface AppDeploymentState {
  appId: string
  version: number
  active: boolean
  containers: ContainerState[]
  steps?: DeployStep[]
  /** Whether the self-healing supervisor recreates missing replicas. */
  healing?: boolean
}

export async function getDeployStatus(): Promise<AppDeploymentState[]> {
  const { data } = await api.get('/deploy/status')
  return data
}

/** All containers for an app, including leftovers still on the Docker daemon. */
export async function getAppContainers(appId: string): Promise<ContainerState[]> {
  const { data } = await api.get(`/deploy/${encodeURIComponent(appId)}/containers`)
  return data
}

/** Restart one container in place (keeps its id, name and host port). */
export async function restartAppContainer(appId: string, containerId: string): Promise<ContainerState> {
  const { data } = await api.post(`/deploy/${encodeURIComponent(appId)}/containers/${encodeURIComponent(containerId)}/restart`)
  return data
}

/** Force-remove a single container (prune leftovers). */
export async function removeAppContainer(appId: string, containerId: string): Promise<void> {
  await api.delete(`/deploy/${encodeURIComponent(appId)}/containers/${encodeURIComponent(containerId)}`)
}

/** Pause or resume automatic replica recreation for an app. */
export async function setAppHealing(appId: string, enabled: boolean): Promise<void> {
  await api.post(`/deploy/${encodeURIComponent(appId)}/healing`, { enabled })
}

/** Format an elapsed time (ms) as a short uptime string, e.g. "3 sec", "1 min", "5 hr", "40 day". */
export function formatUptime(startedAt: number | null | undefined, now: number = Date.now()): string {
  if (!startedAt) return ''
  const sec = Math.max(0, Math.floor((now - startedAt) / 1000))
  if (sec < 60) return `${sec} sec`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} min`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr} hr`
  const day = Math.floor(hr / 24)
  return `${day} day`
}

export async function deployApplication(id: string): Promise<void> {
  await api.post(`/deploy/${id}`)
}

export async function destroyApplication(id: string): Promise<void> {
  await api.post(`/deploy/${id}/destroy`)
}

export async function testBuildApplication(id: string): Promise<{ ok: boolean; message?: string }> {
  const { data } = await api.post(`/deploy/${id}/test-build`)
  return data
}

export async function getBuildLog(id: string): Promise<string> {
  const { data } = await api.get(`/deploy/${id}/build-log`)
  return data.log ?? ''
}

// --- Dockerfile presets ---
export interface DockerPresetField {
  key: string
  label: string
  type: 'text' | 'number' | 'select'
  default: string
  options?: string[]
  placeholder?: string
}

export interface DockerPreset {
  id: string
  name: string
  description: string
  fields: DockerPresetField[]
}

export async function listDockerPresets(): Promise<DockerPreset[]> {
  const { data } = await api.get('/docker-presets')
  return data
}

export type StatusStreamEvent =
  | { type: 'reload' }
  | { type: 'heartbeat' }
  | { type: 'status'; data?: { domain?: string; ssl?: unknown } }
  | { type: 'deploy'; data?: { appId?: string; state?: unknown } }
  | { type: 'build-log'; data?: { appId?: string; chunk?: string } }
  | { type: 'build-done'; data?: { appId?: string; ok?: boolean } }
  | { type: 'request' }

/**
 * Subscribe to realtime status updates via Server-Sent Events.
 * Returns an unsubscribe function. The callback fires on config reloads.
 */
export function subscribeStatusStream(onEvent: (event: StatusStreamEvent) => void): () => void {
  const url = new URL('/api/status-stream', window.location.origin)
  // EventSource sends the HttpOnly session cookie automatically — the token is
  // never placed in the URL (where it would leak into logs and history).
  const source = new EventSource(url.toString(), { withCredentials: true })
  source.onmessage = (message) => {
    try {
      const event = JSON.parse(message.data) as StatusStreamEvent
      onEvent(event)
    } catch {
      /* ignore malformed events */
    }
  }
  return () => source.close()
}

export async function getLogs(filter?: { path?: string; host?: string; status?: number }): Promise<any[]> {
  const { data } = await api.get('/logs', { params: filter })
  return data
}



export interface BrowseResult {
  path: string
  parent: string | null
  drives: string[] | null
  entries: { name: string; path: string }[]
}

export async function browseDir(path?: string): Promise<BrowseResult> {
  const { data } = await api.get('/browse', { params: path ? { path } : {} })
  return data
}

export interface ScannedPort {
  port: number
  host: string
  url: string
}

export async function scanPorts(): Promise<ScannedPort[]> {
  const { data } = await api.get('/scan-ports')
  return data
}

export interface LanScanResult {
  subnets: string[]
  hosts: { host: string; port: number; url: string }[]
}

export async function scanLan(): Promise<LanScanResult> {
  const { data } = await api.get('/scan-lan')
  return data
}

export default api
