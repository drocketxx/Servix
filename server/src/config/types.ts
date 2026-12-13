export interface WizardConfig {
  path: string;
}

export interface DashboardConfig {
  retention_hours: number;
  /** Extra hostnames allowed to reach the /api/* admin API (localhost is always allowed) */
  api_hosts?: string[];
}

export interface AdminConfig {
  password_hash?: string;
}

export interface CloudflareGlobalConfig {
  api_token?: string;
}

/** Porkbun API credentials (both encrypted at rest). */
export interface PorkbunConfig {
  api_key?: string;
  secret_key?: string;
}

export interface ProxySetHeader {
  [key: string]: string;
}

export interface LocationConfig {
  path: string;
  proxy_pass?: string;
  root?: string;
  index?: string;
  /** Show a directory listing when there is no index file (default: off) */
  autoindex?: boolean;
  proxy_set_header?: ProxySetHeader;
  websocket?: boolean;
  /** Deployed application id — proxy target is resolved dynamically (random port) */
  app_id?: string;
}

export interface CloudflareServerConfig {
  enabled?: boolean;
  proxy?: boolean;
  ssl_mode?: 'flexible' | 'full' | 'strict';
  automatic_https_rewrites?: 'on' | 'off';
  /** Zone Servix provisioned / last used for this domain */
  zone_id?: string;
  /** DNS record Servix created for this domain */
  record_id?: string;
  /** A-record content Servix wrote (used to avoid deleting records edited elsewhere) */
  record_ip?: string;
  /** Whether Servix created the zone (removing the last domain then deletes it) */
  zone_created?: boolean;
}

export interface UpstreamConfig {
  host: string;
  port: number;
}

export interface ErrorPagesConfig {
  [status: string]: string;
}

export interface RateLimitConfig {
  requests_per_minute?: number;
}

export interface ServerConfig {
  server_name: string;
  listen: number;
  ssl?: boolean;
  ssl_email?: string;
  ssl_mode?: 'none' | 'cloudflare' | 'letsencrypt';
  cloudflare?: CloudflareServerConfig;
  locations: LocationConfig[];
  upstream?: UpstreamConfig[];
  load_balance?: 'round-robin' | 'least-conn';
  rate_limit?: RateLimitConfig;
  error_pages?: ErrorPagesConfig;
}

export interface ServixConfig {
  admin?: AdminConfig;
  cloudflare?: CloudflareGlobalConfig;
  /** Porkbun API credentials — used to list domains and write DNS/nameservers */
  porkbun?: PorkbunConfig;
  wizard: WizardConfig;
  dashboard?: DashboardConfig;
  /** Proxy ranges whose X-Forwarded-For / CF-Connecting-IP headers are trusted */
  trusted_proxies?: string[];
  ssl_email?: string;
  /** GitHub webhook receiver used to trigger deploys on push */
  webhook?: WebhookConfig;
  servers: ServerConfig[];
  /** Reusable domain templates (settings + locations) */
  presets?: DomainPreset[];
  /** Connected GitHub accounts (tokens are encrypted at rest) */
  github_accounts?: GithubAccount[];
  /** Deployable applications */
  applications?: Application[];
  /** API keys for API-first clients (only the hash is stored) */
  api_keys?: ApiKey[];
}

export type ApiKeyScope = 'read' | 'deploy' | 'admin';

export interface ApiKey {
  id: string;
  name: string;
  /** SHA-256 hash of the key — the plaintext is only shown once at creation */
  hash: string;
  /** First characters of the key, for display (e.g. "svx_ab12…") */
  prefix: string;
  scopes: ApiKeyScope[];
  created_at: string;
  last_used_at?: string;
}

export interface WebhookConfig {
  /** Accept incoming GitHub push events and trigger deploys */
  enabled?: boolean;
  /** Secret used to verify the X-Hub-Signature-256 HMAC (encrypted at rest) */
  secret?: string;
  /** Domain of the reverse proxy that serves the webhook endpoint (e.g. https://example.com) */
  public_url?: string;
  /** Repos whose GitHub webhook Servix has set up (so we don't re-check the API) */
  repos?: WebhookRepo[];
}

export interface WebhookRepo {
  /** owner/name */
  repo: string;
  github_account_id: string;
  /** GitHub webhook id created by Servix */
  hook_id: number;
  /** Payload URL the webhook was created with */
  url: string;
  enabled: boolean;
  /** ISO timestamp of the last successful setup */
  updated_at: string;
}

export interface GithubAccount {  id: string;  username: string;
  name: string;
  avatar_url: string;
  /** Encrypted personal access token */
  token: string;
}

export interface ApplicationEnv {
  key: string;
  value: string;
}

export interface Application {
  id: string;
  name: string;
  github_account_id: string;
  repo: string;
  branch: string;
  /** Either a repo path (e.g. "Dockerfile") or a preset id (e.g. "preset:node") */
  dockerfile: string;
  tag_env: 'prod' | 'uat' | 'dev';
  env: ApplicationEnv[];
  port: number;
  health_path: string;
  /** Seconds between health checks (default 30). */
  health_interval: number;
  replicas: number;
  /** How many recent image versions to keep; older ones are pruned after deploy (default 2). */
  keep_images: number;
  /** server_name of the domain that reverse-proxies to this app */
  domain?: string;
  /** Overrides for a Dockerfile preset (key → value) */
  dockerfile_values?: Record<string, string>;
}

export interface DomainPreset {
  id: string;
  name: string;
  listen?: number;
  ssl_mode?: 'none' | 'cloudflare' | 'letsencrypt';
  ssl_email?: string;
  cloudflare?: CloudflareServerConfig;
  locations: LocationConfig[];
  /** Subdomains to create together with the domain */
  subdomains?: {
    sub: string;
    listen?: number;
    ssl_mode?: 'none' | 'cloudflare' | 'letsencrypt';
    ssl_email?: string;
    cloudflare?: CloudflareServerConfig;
    locations: LocationConfig[];
  }[];
}
