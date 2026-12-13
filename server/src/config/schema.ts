import { z } from 'zod';

export const locationSchema = z.object({
  path: z.string().startsWith('/'),
  proxy_pass: z.string().url().optional(),
  root: z.string().optional(),
  index: z.string().optional(),
  autoindex: z.boolean().optional(),
  proxy_set_header: z.record(z.string(), z.string()).optional(),
  websocket: z.boolean().optional(),
  app_id: z.string().optional(),
});

export const cloudflareServerSchema = z.object({
  enabled: z.boolean().optional(),
  proxy: z.boolean().optional(),
  ssl_mode: z.enum(['flexible', 'full', 'strict']).optional(),
  automatic_https_rewrites: z.enum(['on', 'off']).optional(),
  // Ownership metadata written by Servix when it provisions DNS / creates a zone,
  // so removal only touches Cloudflare records Servix actually created.
  zone_id: z.string().optional(),
  record_id: z.string().optional(),
  record_ip: z.string().optional(),
  zone_created: z.boolean().optional(),
});

export const upstreamSchema = z.object({
  host: z.string(),
  port: z.number().int().min(1).max(65535),
});

export const serverSchema = z.object({
  server_name: z.string().min(1),
  listen: z.number().int().min(1).max(65535),
  ssl: z.boolean().optional(),
  ssl_email: z.string().optional(),
  ssl_mode: z.enum(['none', 'cloudflare', 'letsencrypt']).optional(),
  cloudflare: cloudflareServerSchema.optional(),
  locations: z.array(locationSchema).min(1),
  upstream: z.array(upstreamSchema).optional(),
  load_balance: z.enum(['round-robin', 'least-conn']).optional(),
  rate_limit: z.object({ requests_per_minute: z.number().int().positive().optional() }).optional(),
  error_pages: z.record(z.string(), z.string()).optional(),
});

export const domainPresetSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  listen: z.number().int().min(1).max(65535).optional(),
  ssl_mode: z.enum(['none', 'cloudflare', 'letsencrypt']).optional(),
  ssl_email: z.string().optional(),
  cloudflare: cloudflareServerSchema.optional(),
  locations: z.array(locationSchema).min(1),
  subdomains: z.array(
    z.object({
      sub: z.string().min(1),
      listen: z.number().int().min(1).max(65535).optional(),
      ssl_mode: z.enum(['none', 'cloudflare', 'letsencrypt']).optional(),
      ssl_email: z.string().optional(),
      cloudflare: cloudflareServerSchema.optional(),
      locations: z.array(locationSchema).min(1),
    }),
  ).optional(),
});

export const githubAccountSchema = z.object({
  id: z.string(),
  username: z.string(),
  name: z.string(),
  avatar_url: z.string(),
  token: z.string(),
});

export const applicationEnvSchema = z.object({
  key: z.string(),
  value: z.string(),
});

export const applicationSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  github_account_id: z.string(),
  repo: z.string(),
  branch: z.string(),
  /** Repo-relative Dockerfile path or a `preset:<id>` reference — never an absolute/escaping path. */
  dockerfile: z.string().refine(
    (value) => value.startsWith('preset:') || (!/^([a-z]:|[\\/])/i.test(value) && !value.split(/[\\/]/).includes('..')),
    { message: 'dockerfile must be a path inside the repository or a preset:<id> reference' },
  ),
  tag_env: z.enum(['prod', 'uat', 'dev']),
  env: z.array(applicationEnvSchema).default([]),
  port: z.number().int().min(1).max(65535),
  health_path: z.string().default('/health'),
  health_interval: z.number().int().min(5).max(3600).default(30),
  replicas: z.number().int().min(1).max(20).default(1),
  keep_images: z.number().int().min(1).max(50).default(2),
  domain: z.string().optional(),
  dockerfile_values: z.record(z.string(), z.string()).optional(),
});

export const apiKeySchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  /** SHA-256 hash of the key — the plaintext is only shown once at creation. */
  hash: z.string(),
  /** First characters of the key, for display (e.g. "svx_ab12…"). */
  prefix: z.string(),
  scopes: z.array(z.enum(['read', 'deploy', 'admin'])).default(['read']),
  created_at: z.string(),
  last_used_at: z.string().optional(),
});

export const webhookRepoSchema = z.object({
  repo: z.string(),
  github_account_id: z.string(),
  hook_id: z.number().int(),
  url: z.string(),
  enabled: z.boolean(),
  updated_at: z.string(),
});

export const webhookSchema = z.object({
  enabled: z.boolean().optional(),
  secret: z.string().optional(),
  public_url: z.string().optional(),
  repos: z.array(webhookRepoSchema).optional(),
});

export const servixConfigSchema = z.object({
  admin: z.object({ password_hash: z.string().optional() }).optional(),
  cloudflare: z.object({ api_token: z.string().optional() }).optional(),
  porkbun: z.object({ api_key: z.string().optional(), secret_key: z.string().optional() }).optional(),
  wizard: z.object({ path: z.string().startsWith('/') }),
  dashboard: z.object({
    retention_hours: z.number().int().positive().optional(),
    /** Extra hostnames allowed to reach the /api/* admin API (localhost is always allowed). */
    api_hosts: z.array(z.string()).optional(),
  }).optional(),
  /** Proxy ranges whose X-Forwarded-For / CF-Connecting-IP headers are trusted. */
  trusted_proxies: z.array(z.string()).optional(),
  ssl_email: z.string().optional(),
  webhook: webhookSchema.optional(),
  servers: z.array(serverSchema).default([]),
  presets: z.array(domainPresetSchema).optional(),
  github_accounts: z.array(githubAccountSchema).optional(),
  applications: z.array(applicationSchema).optional(),
  /** API keys for API-first clients (hashed at rest) */
  api_keys: z.array(apiKeySchema).optional(),
});

export type ServixConfigInput = z.infer<typeof servixConfigSchema>;
