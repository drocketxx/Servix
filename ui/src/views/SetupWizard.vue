<script setup lang="ts">
import { ref, reactive, computed, onMounted, onBeforeUnmount, nextTick, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Icon } from '@iconify/vue'
import { getConfig, saveConfig, getToken, isAuthenticated, provisionDomain, deprovisionDomain, connectCloudflare, getCloudflareZoneStatus, getSslCertStatus, subscribeStatusStream, retryIssuance, listGithubAccounts, connectGithub, disconnectGithub, listApplications, getDeployStatus, generateWebhookSecret as generateWebhookSecretApi, getWebhookAddresses, listApiKeys, createApiKey, revokeApiKey, listAudit, exportConfig, importConfig, testPorkbunKeys, listPorkbunDomains, SECRET_MASK, type CloudflareProfile, type CloudflareZoneSsl, type CloudflareZoneStatus, type SslCertStatus, type WebhookAddresses, type ApiKeyInfo, type ApiKeyScope, type AuditEntry, type PorkbunDomain, type PorkbunDnsResult } from '../api'
import { useI18n } from 'vue-i18n'
import { setLocale, type Locale } from '../i18n'
import Sidebar from '../components/Sidebar.vue'
import FolderPicker from '../components/FolderPicker.vue'
import PortPicker from '../components/PortPicker.vue'

const route = useRoute()
const router = useRouter()
const config = ref<any>({ wizard: { path: '/c0nfig' }, servers: [] })
const savedSnapshot = ref<string>('')
const loading = ref(true)
const saving = ref(false)
const saveState = ref<'idle' | 'saved' | 'error'>('idle')
const activeTab = ref<'general' | 'domains'>('domains')
const testingToken = ref(false)
const tokenTestResult = ref<{ ok: boolean; message: string } | null>(null)
const cloudflareProfile = ref<CloudflareProfile | null>(null)

/** True when the stored token is masked (a secret exists but is not readable). */
const cloudflareTokenMasked = computed(() => config.value?.cloudflare?.api_token === SECRET_MASK)

async function testToken(silent = false) {
  const token = config.value?.cloudflare?.api_token
  // Never send the mask placeholder — it is not a real token.
  if (!token || token === SECRET_MASK) {
    if (!silent) tokenTestResult.value = { ok: false, message: 'Paste a Cloudflare API token first' }
    return
  }
  if (!silent) {
    testingToken.value = true
    tokenTestResult.value = null
  }
  try {
    const result = await connectCloudflare(token)
    cloudflareProfile.value = result.profile ?? null
    tokenTestResult.value = { ok: true, message: 'Connected' }
  } catch (e: any) {
    const message = e?.response?.data?.error ?? 'Failed to verify token'
    cloudflareProfile.value = null
    tokenTestResult.value = { ok: false, message }
  } finally {
    if (!silent) testingToken.value = false
  }
}

function disconnectCloudflare() {
  config.value.cloudflare.api_token = ''
  cloudflareProfile.value = null
  tokenTestResult.value = null
}

async function autoVerifyCloudflare() {
  const token = config.value?.cloudflare?.api_token
  // A masked token cannot be verified without exposing it — skip silently.
  if (!token || token === SECRET_MASK) return
  await testToken(true)
}

// --- Porkbun (DNS provider) ---
const testingPorkbun = ref(false)
const porkbunResult = ref<{ ok: boolean; message: string } | null>(null)
const porkbunDomainCount = ref<number | null>(null)
/** True when both credentials are stored (the UI only ever sees the mask). */
const porkbunConnected = computed(
  () =>
    config.value?.porkbun?.api_key === SECRET_MASK &&
    config.value?.porkbun?.secret_key === SECRET_MASK,
)
const porkbunHasInput = computed(
  () =>
    Boolean(config.value?.porkbun?.api_key && config.value?.porkbun?.api_key !== SECRET_MASK) &&
    Boolean(config.value?.porkbun?.secret_key && config.value?.porkbun?.secret_key !== SECRET_MASK),
)

async function testPorkbun(silent = false) {
  const apiKey = config.value?.porkbun?.api_key ?? ''
  const secretKey = config.value?.porkbun?.secret_key ?? ''
  if (!apiKey || !secretKey) {
    if (!silent) porkbunResult.value = { ok: false, message: 'Paste your Porkbun API key and secret key first' }
    return
  }
  if (!silent) {
    testingPorkbun.value = true
    porkbunResult.value = null
  }
  try {
    const result = await testPorkbunKeys(apiKey, secretKey)
    porkbunDomainCount.value = result.domainCount
    porkbunResult.value = {
      ok: true,
      message: `Connected — ${result.domainCount} domain${result.domainCount === 1 ? '' : 's'}`,
    }
  } catch (e: any) {
    porkbunDomainCount.value = null
    porkbunResult.value = { ok: false, message: e?.response?.data?.error ?? 'Failed to verify Porkbun keys' }
  } finally {
    if (!silent) testingPorkbun.value = false
  }
}

function disconnectPorkbun() {
  config.value.porkbun = { api_key: '', secret_key: '' }
  porkbunResult.value = null
  porkbunDomainCount.value = null
}

async function autoVerifyPorkbun() {
  if (!porkbunConnected.value) return
  await testPorkbun(true)
}

// --- Appearance & language ---
/** Public URL for a domain card link (wildcards open the bare domain). */
function domainUrl(serverName: string | undefined): string {
  const host = String(serverName ?? '').trim().replace(/^\*\./, '')
  return host ? `https://${host}` : '#'
}
const { t, locale } = useI18n()

function changeLocale(value: string) {
  setLocale(value as Locale)
}

// --- API keys / backup / audit ---
const apiKeys = ref<ApiKeyInfo[]>([])
const newApiKeyName = ref('')
const newApiKeyScopes = ref<ApiKeyScope[]>(['read', 'deploy'])
const allScopes: ApiKeyScope[] = ['read', 'deploy', 'admin']
const apiKeyBusy = ref(false)
const apiKeyError = ref('')
const newKeyPlaintext = ref('')
const newKeyCopied = ref(false)
const revokingKeyId = ref<string | null>(null)

async function loadApiKeys() {
  try {
    apiKeys.value = await listApiKeys()
  } catch (e: any) {
    apiKeyError.value = e?.response?.data?.error ?? 'Failed to load API keys'
  }
}

async function createKey() {
  if (apiKeyBusy.value || !newApiKeyName.value.trim() || newApiKeyScopes.value.length === 0) return
  apiKeyBusy.value = true
  apiKeyError.value = ''
  newKeyPlaintext.value = ''
  newKeyCopied.value = false
  try {
    const res = await createApiKey(newApiKeyName.value.trim(), newApiKeyScopes.value)
    newKeyPlaintext.value = res.plaintext
    newApiKeyName.value = ''
    await loadApiKeys()
  } catch (e: any) {
    apiKeyError.value = e?.response?.data?.error ?? 'Failed to create the API key'
  } finally {
    apiKeyBusy.value = false
  }
}

async function copyNewKey() {
  try {
    await navigator.clipboard.writeText(newKeyPlaintext.value)
    newKeyCopied.value = true
    setTimeout(() => { newKeyCopied.value = false }, 2000)
  } catch {
    /* clipboard unavailable */
  }
}

async function revokeKey(key: ApiKeyInfo) {
  if (revokingKeyId.value) return
  if (!window.confirm(`Revoke API key "${key.name}"? Scripts using it will stop working immediately.`)) return
  revokingKeyId.value = key.id
  apiKeyError.value = ''
  try {
    await revokeApiKey(key.id)
    await loadApiKeys()
  } catch (e: any) {
    apiKeyError.value = e?.response?.data?.error ?? 'Failed to revoke the API key'
  } finally {
    revokingKeyId.value = null
  }
}

const backupBusy = ref(false)
const backupMessage = ref('')
const backupOk = ref(false)

async function downloadConfig() {
  backupBusy.value = true
  backupMessage.value = ''
  try {
    const blob = await exportConfig()
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `servix-config-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(url)
    backupOk.value = true
    backupMessage.value = 'Configuration exported.'
  } catch (e: any) {
    backupOk.value = false
    backupMessage.value = e?.response?.data?.error ?? 'Failed to export the configuration'
  } finally {
    backupBusy.value = false
  }
}

async function onImportFile(ev: Event) {
  const input = ev.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  backupBusy.value = true
  backupMessage.value = ''
  try {
    const text = await file.text()
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      backupOk.value = false
      backupMessage.value = 'The selected file is not valid JSON.'
      return
    }
    const res = await importConfig(parsed)
    backupOk.value = true
    backupMessage.value = `Imported ${res.servers} domain(s) and ${res.applications} application(s).`
    config.value = await getConfig()
    normalizeConfig()
    normalizeServers()
    savedSnapshot.value = JSON.stringify(config.value)
    void loadApiKeys()
  } catch (e: any) {
    backupOk.value = false
    backupMessage.value = e?.response?.data?.error ?? 'Failed to import the configuration'
  } finally {
    backupBusy.value = false
    input.value = ''
  }
}

const auditEntries = ref<AuditEntry[]>([])
const auditLoading = ref(false)

async function loadAudit() {
  auditLoading.value = true
  try {
    auditEntries.value = await listAudit(200)
  } catch {
    auditEntries.value = []
  } finally {
    auditLoading.value = false
  }
}

// --- GitHub accounts ---
const githubAccounts = ref<any[]>([])
const githubTokenInput = ref('')
const githubConnecting = ref(false)
const githubResult = ref<{ ok: boolean; message: string } | null>(null)

async function loadGithubAccounts() {
  try {
    githubAccounts.value = await listGithubAccounts()
  } catch {
    githubAccounts.value = []
  }
}

async function connectGithubAccount() {
  const token = githubTokenInput.value.trim()
  if (!token) {
    githubResult.value = { ok: false, message: 'Enter a GitHub token first' }
    return
  }
  githubConnecting.value = true
  githubResult.value = null
  try {
    const result = await connectGithub(token)
    githubTokenInput.value = ''
    await loadGithubAccounts()
    githubResult.value = { ok: true, message: `Connected as ${result.account.username}` }
  } catch (e: any) {
    githubResult.value = { ok: false, message: e?.response?.data?.error ?? 'Failed to connect GitHub' }
  } finally {
    githubConnecting.value = false
  }
}

async function disconnectGithubAccount(id: string) {
  try {
    await disconnectGithub(id)
    await loadGithubAccounts()
    githubResult.value = { ok: true, message: 'Disconnected' }
  } catch (e: any) {
    githubResult.value = { ok: false, message: e?.response?.data?.error ?? 'Failed to disconnect' }
  }
}

// --- GitHub webhook ---
const webhookSecretVisible = ref(false)
const webhookGenerating = ref(false)
const webhookCopyState = ref<'idle' | 'copied' | 'error'>('idle')
const webhookResult = ref<{ ok: boolean; message: string } | null>(null)
const webhookUsingUrl = ref(false)

/** Origin (scheme + host + port) of a payload URL, e.g. https://example.com. */
function originOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return ''
  }
}

/** True when the current payload URL origin is already the saved public URL. */
const webhookPublicUrlInUse = computed(
  () => !!webhookEndpoint.value && originOf(webhookEndpoint.value) === (webhookPublicUrl.value ?? '').trim().replace(/\/+$/, ''),
)

/** Copy the selected payload URL's origin into the public URL and save it. */
async function useWebhookUrl() {
  if (!webhookEndpoint.value || webhookUsingUrl.value) return
  const origin = originOf(webhookEndpoint.value)
  if (!origin) {
    webhookResult.value = { ok: false, message: 'Could not read the payload URL' }
    return
  }
  webhookUsingUrl.value = true
  webhookResult.value = null
  try {
    ensureWebhook()
    config.value.webhook.public_url = origin
    await save()
    if (saveState.value === 'error') {
      webhookResult.value = { ok: false, message: 'Failed to save the public URL' }
    } else {
      webhookResult.value = { ok: true, message: `Public URL set to ${origin} and saved` }
    }
  } finally {
    webhookUsingUrl.value = false
  }
}

// Payload URL can be built from the server IP or its hostname.
const webhookAddresses = ref<WebhookAddresses | null>(null)
const webhookUrlMode = ref<'ip' | 'hostname'>('ip')
const webhookPort = ref('')
const webhookScheme = ref<'http' | 'https'>('http')

/** Hostname option: the host (+ port) the UI is currently served from. */
const webhookHostname = computed(() => window.location.host || null)

async function loadWebhookAddresses() {
  try {
    webhookAddresses.value = await getWebhookAddresses()
  } catch {
    webhookAddresses.value = null
  }
  // The hostname option always mirrors the address the UI is served from.
  if (!webhookHostname.value) webhookUrlMode.value = 'ip'
}

const webhookUrlOptions = computed(() => {
  const a = webhookAddresses.value
  const port = webhookPort.value.trim()
  const portSuffix = port ? `:${port}` : ''
  const build = (host: string) => `${webhookScheme.value}://${host}${portSuffix}/api/webhook/github`
  return [
    { mode: 'ip' as const, label: 'IP address', host: a?.ip ?? null, url: a?.ip ? build(a.ip) : null },
    { mode: 'hostname' as const, label: 'Hostname', host: webhookHostname.value, url: webhookHostname.value ? build(webhookHostname.value) : null },
  ]
})
const webhookEndpoint = computed(() => {
  const opt = webhookUrlOptions.value.find((o) => o.mode === webhookUrlMode.value && o.url)
    ?? webhookUrlOptions.value.find((o) => o.url)
  return opt?.url ?? ''
})
/** Saved base URL used by per-repo auto-deploy (server-side). */
const webhookPublicUrl = computed({
  get: () => config.value?.webhook?.public_url ?? '',
  set: (v: string) => {
    ensureWebhook()
    config.value.webhook.public_url = v
  },
})
const webhookEnabled = computed(() => config.value?.webhook?.enabled === true)
const webhookSecretSet = computed(() => {
  const s = config.value?.webhook?.secret
  return typeof s === 'string' && s.length > 0
})
const webhookSecretMasked = computed(() => config.value?.webhook?.secret === SECRET_MASK)

function ensureWebhook() {
  if (!config.value.webhook) {
    config.value.webhook = { enabled: false, secret: '' }
  }
  const wh = config.value.webhook
  if (typeof wh.secret !== 'string') wh.secret = ''
  if (typeof wh.enabled !== 'boolean') wh.enabled = false
}

async function generateWebhookSecret() {
  if (webhookGenerating.value) return
  webhookGenerating.value = true
  webhookResult.value = null
  try {
    const secret = await generateWebhookSecretApi()
    ensureWebhook()
    config.value.webhook.secret = secret
    webhookSecretVisible.value = true
    webhookResult.value = { ok: true, message: 'New secret generated — click Save to apply it.' }
  } catch (e: any) {
    webhookResult.value = { ok: false, message: e?.response?.data?.error ?? 'Failed to generate a secret' }
  } finally {
    webhookGenerating.value = false
  }
}

function clearWebhookSecret() {
  ensureWebhook()
  config.value.webhook.secret = ''
  webhookSecretVisible.value = false
  webhookResult.value = { ok: true, message: 'Secret cleared — webhook will reject deliveries until a new secret is set.' }
}

async function copyWebhookValue(value: string, label: string) {
  if (!value) return
  try {
    await navigator.clipboard.writeText(value)
    webhookCopyState.value = 'copied'
    webhookResult.value = { ok: true, message: `${label} copied to clipboard` }
  } catch {
    webhookCopyState.value = 'error'
    webhookResult.value = { ok: false, message: 'Could not copy — select the text and copy manually' }
  } finally {
    setTimeout(() => { if (webhookCopyState.value !== 'idle') webhookCopyState.value = 'idle' }, 2500)
  }
}

// --- Deployed applications (for the domain proxy "App" selector) ---
const deployApps = ref<any[]>([])
const deployStates = ref<any[]>([])

async function loadDeployApps() {
  try {
    deployApps.value = await listApplications()
    deployStates.value = await getDeployStatus()
  } catch {
    deployApps.value = []
    deployStates.value = []
  }
}

// A running container's host URL for an app (first running container)
function appProxyUrl(app: any): string | null {
  const state = deployStates.value.find((s: any) => s.appId === app.id)
  const running = state?.containers?.find((c: any) => c.status === 'running' && c.hostPort)
  if (running) return `http://127.0.0.1:${running.hostPort}`
  return null
}


// The modal is opened from a specific entry point, so its kind is fixed for the
// whole session: each button decides what is being created (or edited).
type DomainModalKind = 'root' | 'sub' | 'wildcard' | 'edit'

const domainModal = reactive<{
  open: boolean
  editing: number | null
  kind: DomainModalKind
  parentRoot: string
  server: any
  error: string
  saving: boolean
  pendingSubdomains: DomainSubPreset[]
}>({
  open: false,
  editing: null,
  kind: 'root',
  parentRoot: '',
  server: null,
  error: '',
  saving: false,
  pendingSubdomains: [],
})

// --- Domain name builder (root / subdomain / wildcard) ---
type DomainMode = 'root' | 'sub' | 'wildcard'

const domainInput = reactive<{ mode: DomainMode; root: string; sub: string }>({
  mode: 'root', root: '', sub: '',
})

const ROOT_DOMAIN_RE = /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.[a-z0-9-]{1,63})+$/i
const LABEL_RE = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/i

// The root a subdomain is attached to is locked by the entry point; the user edits
// only the label(s) in front of it.
const domainEffectiveRoot = computed<string>(() =>
  domainModal.kind === 'sub' ? domainModal.parentRoot : domainInput.root.trim().toLowerCase(),
)

const domainPreview = computed<string>(() => {
  const sub = domainInput.sub.trim().toLowerCase()
  if (domainModal.kind === 'sub') return sub ? `${sub}.${domainModal.parentRoot}` : ''
  const root = domainInput.root.trim().toLowerCase()
  if (domainModal.kind === 'wildcard') return root ? `*.${root}` : ''
  return root
})

const domainModalTitle = computed<string>(() => {
  if (domainModal.kind === 'edit') return domainInput.mode === 'root' ? 'Edit Root Domain' : 'Edit Domain'
  if (domainModal.kind === 'sub') return 'Add Subdomain'
  if (domainModal.kind === 'wildcard') return 'Add Wildcard Domain'
  return 'Add Root Domain'
})

// True only when editing a *root* domain (not a subdomain/wildcard edit, not any add flow).
const isEditRootDomain = computed<boolean>(
  () => domainModal.kind === 'edit' && domainInput.mode === 'root',
)

// Existing subdomains of the root being edited/added (shown as a list in the modal)
const domainSiblings = computed<{ server: any; index: number; label: string }[]>(() => {
  const root = domainEffectiveRoot.value
  if (!root) return []
  const currentName = domainModal.editing !== null
    ? String(config.value.servers?.[domainModal.editing]?.server_name ?? '').trim().toLowerCase()
    : ''
  const result: { server: any; index: number; label: string }[] = []
  ;(config.value.servers ?? []).forEach((server: any, index: number) => {
    const raw = String(server?.server_name ?? '').trim().toLowerCase()
    const host = normalizeHost(raw)
    if (!host || host === root) return
    if (!host.endsWith(`.${root}`)) return
    if (host === currentName) return
    result.push({ server, index, label: host.slice(0, host.length - root.length - 1) })
  })
  return result.sort((a, b) => a.label.localeCompare(b.label))
})

const domainModalDescription = computed<string>(() => {
  if (domainModal.kind === 'sub') {
    return `Serve traffic for a subdomain under ${domainModal.parentRoot}`
  }
  if (domainModal.kind === 'wildcard') return 'Serve every subdomain of a root domain'
  if (domainModal.kind === 'edit') return 'Update how this domain is served'
  return 'Serve traffic for a root domain like example.com'
})

const domainModalIcon = computed<string>(() => {
  if (domainModal.kind === 'sub') return 'mdi:subdirectory-arrow-right'
  if (domainModal.kind === 'wildcard') return 'mdi:asterisk'
  if (domainModal.kind === 'edit') return 'mdi:pencil-outline'
  return 'mdi:earth'
})

const domainSubmitLabel = computed<string>(() => {
  if (domainModal.saving) return 'Provisioning…'
  if (domainModal.kind === 'edit') return 'Save Changes'
  if (domainModal.kind === 'sub') return 'Add Subdomain'
  if (domainModal.kind === 'wildcard') return 'Add Wildcard'
  return 'Add Domain'
})

// --- Presets: reusable templates of a domain's settings + locations ---
// Stored inside the config so they persist with the rest of the settings.
interface DomainSubPreset {
  sub: string
  listen: number
  ssl_mode: 'none' | 'cloudflare' | 'letsencrypt'
  ssl_email: string
  cloudflare: { proxy: boolean; ssl_mode: string; automatic_https_rewrites: string }
  locations: any[]
}

interface DomainPreset {
  id: string
  name: string
  listen: number
  ssl_mode: 'none' | 'cloudflare' | 'letsencrypt'
  ssl_email: string
  cloudflare: { proxy: boolean; ssl_mode: string; automatic_https_rewrites: string }
  locations: any[]
  subdomains: DomainSubPreset[]
}

const presets = computed<DomainPreset[]>(() => {
  const list = config.value?.presets
  return Array.isArray(list) ? list : []
})

function normalizePreset(raw: any): DomainPreset | null {
  if (!raw || typeof raw.name !== 'string' || !raw.name.trim()) return null
  const locations = (Array.isArray(raw.locations) ? raw.locations : [])
    .filter((loc: any) => loc && (loc.proxy_pass || loc.root))
    .map((loc: any) => ({
      type: loc.root ? 'static' : 'proxy',
      path: loc.path || '/',
      ...(loc.proxy_pass ? { proxy_pass: loc.proxy_pass, websocket: loc.websocket !== false } : {}),
      ...(loc.root ? { root: loc.root, index: loc.index || 'index.html', autoindex: loc.autoindex === true } : {}),
    }))
  if (locations.length === 0) return null
  const subdomains = (Array.isArray(raw.subdomains) ? raw.subdomains : [])
    .map((sub: any) => {
      if (!sub || typeof sub.sub !== 'string' || !sub.sub.trim()) return null
      const subLocations = (Array.isArray(sub.locations) ? sub.locations : [])
        .filter((loc: any) => loc && (loc.proxy_pass || loc.root))
        .map((loc: any) => ({
          type: loc.root ? 'static' : 'proxy',
          path: loc.path || '/',
          ...(loc.proxy_pass ? { proxy_pass: loc.proxy_pass, websocket: loc.websocket !== false } : {}),
          ...(loc.root ? { root: loc.root, index: loc.index || 'index.html', autoindex: loc.autoindex === true } : {}),
        }))
      if (subLocations.length === 0) return null
      return {
        sub: sub.sub.trim().toLowerCase(),
        listen: Number(sub.listen) || 80,
        ssl_mode: ['none', 'cloudflare', 'letsencrypt'].includes(sub.ssl_mode) ? sub.ssl_mode : 'none',
        ssl_email: typeof sub.ssl_email === 'string' ? sub.ssl_email : '',
        cloudflare: {
          proxy: sub.cloudflare?.proxy !== false,
          ssl_mode: 'flexible',
          automatic_https_rewrites: sub.cloudflare?.automatic_https_rewrites || 'on',
        },
        locations: subLocations,
      }
    })
    .filter(Boolean) as DomainSubPreset[]
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : `preset-${Date.now()}`,
    name: raw.name.trim(),
    listen: Number(raw.listen) || 80,
    ssl_mode: ['none', 'cloudflare', 'letsencrypt'].includes(raw.ssl_mode) ? raw.ssl_mode : 'none',
    ssl_email: typeof raw.ssl_email === 'string' ? raw.ssl_email : '',
    cloudflare: {
      proxy: raw.cloudflare?.proxy !== false,
      ssl_mode: 'flexible',
      automatic_https_rewrites: raw.cloudflare?.automatic_https_rewrites || 'on',
    },
    locations,
    subdomains,
  }
}

function applyPreset(preset: DomainPreset) {
  const server = domainModal.server
  if (!server) return
  server.listen = preset.listen
  server.ssl_mode = preset.ssl_mode
  server.ssl_email = preset.ssl_email || config.value.ssl_email || ''
  server.cloudflare = { ...preset.cloudflare }
  server.locations = JSON.parse(JSON.stringify(preset.locations))
  // Carry the preset's subdomains so they are created together with the root
  domainModal.pendingSubdomains = JSON.parse(JSON.stringify(preset.subdomains ?? []))
  domainModal.error = ''
}

const presetModal = reactive<{ open: boolean; name: string; error: string; saved: boolean; savedCount: number }>({
  open: false,
  name: '',
  error: '',
  saved: false,
  savedCount: 0,
})

function openSavePreset() {
  presetModal.name = ''
  presetModal.error = ''
  presetModal.saved = false
  presetModal.savedCount = 0
  presetModal.open = true
}

function closeSavePreset() {
  presetModal.open = false
}

function saveCurrentAsPreset() {
  const server = domainModal.server
  if (!server) return
  const name = presetModal.name.trim()
  if (!name) {
    presetModal.error = 'Enter a preset name'
    return
  }
  if (presets.value.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
    presetModal.error = `A preset named "${name}" already exists`
    return
  }
  const locations = (server.locations ?? [])
    .filter((loc: any) => loc.proxy_pass || loc.root)
    .map((loc: any) => ({
      type: loc.root ? 'static' : 'proxy',
      path: loc.path || '/',
      ...(loc.proxy_pass ? { proxy_pass: loc.proxy_pass, websocket: loc.websocket !== false } : {}),
      ...(loc.root ? { root: loc.root, index: loc.index || 'index.html', autoindex: loc.autoindex === true } : {}),
    }))
  if (locations.length === 0) {
    presetModal.error = 'Add at least one location before saving a preset'
    return
  }
  // Capture the existing subdomains of the root being edited (their settings + locations)
  const subdomains = domainSiblings.value.map((sib) => ({
    sub: sib.label,
    listen: sib.server.listen ?? 80,
    ssl_mode: sib.server.ssl_mode || 'none',
    ssl_email: sib.server.ssl_email || '',
    cloudflare: {
      proxy: sib.server.cloudflare?.proxy !== false,
      ssl_mode: 'flexible',
      automatic_https_rewrites: sib.server.cloudflare?.automatic_https_rewrites || 'on',
    },
    locations: (sib.server.locations ?? [])
      .filter((loc: any) => loc.proxy_pass || loc.root)
      .map((loc: any) => ({
        type: loc.root ? 'static' : 'proxy',
        path: loc.path || '/',
        ...(loc.proxy_pass ? { proxy_pass: loc.proxy_pass, websocket: loc.websocket !== false } : {}),
        ...(loc.root ? { root: loc.root, index: loc.index || 'index.html', autoindex: loc.autoindex === true } : {}),
      })),
  }))
  config.value.presets = [
    ...presets.value,
    {
      id: `preset-${Date.now()}`,
      name,
      listen: server.listen ?? 80,
      ssl_mode: server.ssl_mode || 'none',
      ssl_email: server.ssl_email || '',
      cloudflare: {
        proxy: server.cloudflare?.proxy !== false,
        ssl_mode: 'flexible',
        automatic_https_rewrites: server.cloudflare?.automatic_https_rewrites || 'on',
      },
      locations,
      subdomains,
    },
  ]
  presetModal.saved = true
  presetModal.savedCount = subdomains.length
}

function deletePreset(id: string) {
  config.value.presets = presets.value.filter((p) => p.id !== id)
}

function presetSummary(preset: DomainPreset): string {
  const n = preset.locations.length
  const subs = preset.subdomains?.length ?? 0
  const parts = [`${n} location${n === 1 ? '' : 's'}`, `${sslBadgeLabel(preset.ssl_mode)}`]
  if (subs) parts.push(`${subs} subdomain${subs === 1 ? '' : 's'}`)
  return parts.join(' · ')
}

// Human-readable description of a location (proxy target or static root)
function locationLabel(loc: any): string {
  if (!loc) return ''
  const path = loc.path || '/'
  if (loc.proxy_pass) return `${path} → ${loc.proxy_pass}`
  if (loc.root) return `${path} → ${loc.root}`
  return path
}

// Root domains already configured in Servix (wildcards stripped)
const configuredRoots = computed<string[]>(() => {
  const roots = new Set<string>()
  for (const server of config.value.servers ?? []) {
    const name = String(server?.server_name ?? '').trim().toLowerCase().replace(/^\*\./, '')
    if (name) roots.add(name)
  }
  return [...roots]
})

const domainRootWarning = computed<string>(() => {
  if (domainModal.kind !== 'sub' && !(domainModal.kind === 'edit' && domainInput.mode === 'sub')) return ''
  const root = domainEffectiveRoot.value
  if (!root || !ROOT_DOMAIN_RE.test(root)) return ''
  if (configuredRoots.value.includes(root)) return ''
  if (domainModal.editing !== null) {
    const current = String(config.value.servers?.[domainModal.editing]?.server_name ?? '').trim().toLowerCase()
    if (current === root) return ''
  }
  return `Root domain ${root} is not configured in Servix. Add it too if you want to serve the root domain.`
})

function parseServerName(name: string): { mode: DomainMode; root: string; sub: string } {
  const value = String(name ?? '').trim().toLowerCase()
  if (!value) return { mode: 'root', root: '', sub: '' }
  if (value.startsWith('*.')) return { mode: 'wildcard', root: value.slice(2), sub: '' }
  const labels = value.split('.').filter(Boolean)
  // More than 2 labels -> treat the first label as a subdomain (www included)
  if (labels.length > 2) return { mode: 'sub', root: labels.slice(1).join('.'), sub: labels[0] }
  return { mode: 'root', root: value, sub: '' }
}

function loadDomainInput(name: string) {
  const parsed = parseServerName(name)
  domainInput.mode = parsed.mode
  domainInput.root = parsed.root
  domainInput.sub = parsed.sub
}

function validateDomainInput(): string {
  const root = domainEffectiveRoot.value
  const sub = domainInput.sub.trim().toLowerCase()

  if (!root) {
    return 'Enter a valid root domain like example.com'
  }
  if (root.includes('*')) {
    return domainModal.kind === 'wildcard'
      ? 'Enter the root domain only — the *. prefix is added automatically.'
      : 'Do not include * in the root domain.'
  }
  if (!ROOT_DOMAIN_RE.test(root)) {
    return 'Enter a valid root domain like example.com (letters, numbers, hyphens, at least 2 parts).'
  }

  if (domainModal.kind === 'sub') {
    if (!sub) {
      return `Enter a subdomain like api (the full name will be api.${root}).`
    }
    if (sub.includes('*')) {
      return 'Subdomain cannot contain * — use Add Wildcard to cover every subdomain.'
    }
    const labels = sub.split('.')
    if (labels.some((label) => !LABEL_RE.test(label))) {
      return 'Subdomain must be one or more labels (letters, numbers, hyphens), e.g. api or api.v2.'
    }
  }

  return ''
}

function composeServerName(): string {
  const root = domainInput.root.trim().toLowerCase()
  const sub = domainInput.sub.trim().toLowerCase()
  if (domainModal.kind === 'sub') return `${sub}.${domainModal.parentRoot}`
  if (domainModal.kind === 'wildcard') return `*.${root}`
  if (domainModal.kind === 'root') return root
  // edit: follow the parsed mode of the existing server_name
  if (domainInput.mode === 'sub') return `${sub}.${root}`
  if (domainInput.mode === 'wildcard') return `*.${root}`
  return root
}

const domainResult = reactive<{
  nameservers: string[]
  zoneCreated: boolean
  domain: string
  /** Porkbun already pointed the nameservers at Cloudflare — nothing left to do. */
  nameserversApplied: boolean
  /** DNS outcome reported by the server (nameservers or A record). */
  dns: PorkbunDnsResult | null
  /** Non-fatal advisories from the DNS provider. */
  warnings: string[]
}>({
  nameservers: [],
  zoneCreated: false,
  domain: '',
  nameserversApplied: false,
  dns: null,
  warnings: [],
})

// Pickers
const folderPicker = reactive<{ open: boolean; targetLoc: any }>({ open: false, targetLoc: null })
const portPicker = reactive<{ open: boolean; targetLoc: any }>({ open: false, targetLoc: null })

// --- Porkbun domain picker ---
const porkbunPicker = reactive<{
  open: boolean
  loading: boolean
  error: string
  domains: PorkbunDomain[]
  search: string
}>({
  open: false,
  loading: false,
  error: '',
  domains: [],
  search: '',
})

/**
 * Whole calendar days between today and `expireDate`.
 *
 * Porkbun returns `YYYY-MM-DD HH:MM:SS` in UTC. Comparing calendar dates (not
 * raw milliseconds) means a domain that expires exactly one year from today
 * shows 365, not 366 — the extra day came from the time-of-day component.
 */
function expiryDaysLeft(expireDate: string | undefined): number | null {
  if (!expireDate) return null
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(expireDate.trim())
  if (!match) return null
  const target = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  const now = new Date()
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  return Math.round((target - today) / 86_400_000)
}

/**
 * Colour for an expiry date: only the first domain in the list and any domain
 * whose expiry date matches that first domain are green; everything else is
 * muted.
 */
function expiryDateTone(domain: PorkbunDomain): string {
  const list = porkbunPickerDomains.value
  const first = list[0]
  if (!first) return ''
  const firstDate = (first.expireDate ?? '').slice(0, 10)
  if (!firstDate) return ''
  const date = (domain.expireDate ?? '').slice(0, 10)
  return date === firstDate ? 'text-emerald-400' : ''
}

const porkbunPickerDomains = computed<PorkbunDomain[]>(() => {
  const q = porkbunPicker.search.trim().toLowerCase()
  const list = q ? porkbunPicker.domains.filter((d) => d.domain.includes(q)) : [...porkbunPicker.domains]
  // Newest first (by the date the domain joined the account), then by name.
  const stamp = (d: PorkbunDomain) => d.addedDate || d.createDate || ''
  return list.sort((a, b) => {
    const byDate = stamp(b).localeCompare(stamp(a))
    return byDate !== 0 ? byDate : a.domain.localeCompare(b.domain)
  })
})

/** Root domains already configured in Servix (wildcards stripped). */
function isDomainConfigured(domain: string): boolean {
  const name = domain.trim().toLowerCase()
  return (config.value.servers ?? []).some(
    (s: any) => String(s?.server_name ?? '').trim().toLowerCase().replace(/^\*\./, '') === name,
  )
}

async function openPorkbunPicker() {
  if (!porkbunConnected.value) return
  porkbunPicker.open = true
  porkbunPicker.search = ''
  await loadPorkbunDomains()
}

async function loadPorkbunDomains() {
  porkbunPicker.loading = true
  porkbunPicker.error = ''
  try {
    porkbunPicker.domains = await listPorkbunDomains()
    if (porkbunDomainCount.value === null) porkbunDomainCount.value = porkbunPicker.domains.length
  } catch (e: any) {
    porkbunPicker.domains = []
    porkbunPicker.error = e?.response?.data?.error ?? 'Failed to load domains from Porkbun'
  } finally {
    porkbunPicker.loading = false
  }
}

function closePorkbunPicker() {
  porkbunPicker.open = false
}

/**
 * Fill the root-domain field with the chosen Porkbun domain. The picker is
 * opened from inside the Add Root Domain modal, so keep that modal open (and
 * only open it when the picker was launched without one).
 */
function usePorkbunDomain(domain: string) {
  porkbunPicker.open = false
  if (!domainModal.open) {
    openAddDomain()
  }
  domainInput.root = domain
}

// Remove-domain confirmation modal
const removeModal = reactive<{
  open: boolean
  index: number | null
  serverName: string
  cloudflare: boolean
  removeCloudflare: boolean
  willDeleteZone: boolean
  subdomains: string[]
  confirmText: string
  busy: boolean
  error: string
  result: { name: string; warnings: string[] } | null
}>({
  open: false,
  index: null,
  serverName: '',
  cloudflare: false,
  removeCloudflare: true,
  willDeleteZone: false,
  subdomains: [],
  confirmText: '',
  busy: false,
  error: '',
  result: null,
})
const removeConfirmButton = ref<HTMLButtonElement | null>(null)
const removeConfirmInput = ref<HTMLInputElement | null>(null)

function onGlobalKeydown(event: KeyboardEvent) {
  if (!removeModal.open) return
  onRemoveKeydown(event)
}

function openFolderPicker(loc: any) {
  folderPicker.targetLoc = loc
  folderPicker.open = true
}

function onFolderSelected(path: string) {
  if (folderPicker.targetLoc) folderPicker.targetLoc.root = path
  folderPicker.open = false
  folderPicker.targetLoc = null
}

function openPortPicker(loc: any) {
  portPicker.targetLoc = loc
  portPicker.open = true
}

function onPortSelected(url: string) {
  if (portPicker.targetLoc) portPicker.targetLoc.proxy_pass = url
  portPicker.open = false
  portPicker.targetLoc = null
}

// Unsaved changes detection
const dirty = computed(() => {
  if (!savedSnapshot.value) return false
  return JSON.stringify(config.value) !== savedSnapshot.value
})

function applyRouteTab() {
  const tab = route.query.tab
  if (tab === 'general' || tab === 'domains') {
    activeTab.value = tab
  }
}

onMounted(async () => {
  window.addEventListener('keydown', onGlobalKeydown)
  document.addEventListener('visibilitychange', onVisibilityChange)
  startAutoRefresh()
  applyRouteTab()
  // Restore the session from the HttpOnly cookie before deciding where to go.
  // The in-memory `authenticated` flag resets on reload, so without this a
  // valid session was dropped and the user bounced back to /login every time.
  if (!getToken() && !(await isAuthenticated())) {
    router.push('/login')
    return
  }
  try {
    config.value = await getConfig()
    normalizeConfig()
    normalizeServers()
    savedSnapshot.value = JSON.stringify(config.value)
    void autoVerifyCloudflare()
    void autoVerifyPorkbun()
    void loadGithubAccounts()
    void loadWebhookAddresses()
    void loadDeployApps()
    void loadApiKeys()
    void loadAudit()
    if (activeTab.value === 'domains') loadAllZoneStatuses()

    // Subscribe to realtime status updates (re-fetch on config reload / status change)
    statusStreamUnsubscribe = subscribeStatusStream((event) => {
      if (event.type === 'reload') void refreshStatusesOnReload()
      else if (event.type === 'deploy') void loadDeployApps()
      else if (event.type === 'status') {
        // A certificate's issuance state changed — refresh just that domain's status
        const data = (event as any).data
        const domain = data?.domain
        if (domain) {
          const server = (config.value.servers ?? []).find(
            (s: any) => cleanDomain(s) === domain,
          )
          // Even if the domain isn't in the local config yet (race), refresh by name
          if (server) void loadCertStatus(server)
          else void loadCertStatus({ server_name: domain })
        }
      }
    })
  } catch (e: any) {
    if (e?.response?.status === 401) router.push('/login')
  } finally {
    loading.value = false
  }
})

// React to query param changes (e.g. sidebar navigation)
watch(() => route.query.tab, () => applyRouteTab())

// Realtime status via Server-Sent Events: refresh domain list + statuses when the
// server reports a config reload (e.g. another tab added/removed a domain).
let statusStreamUnsubscribe: (() => void) | null = null

async function refreshStatusesOnReload() {
  try {
    const fresh = await getConfig()
    config.value = fresh
    normalizeConfig()
    normalizeServers()
    savedSnapshot.value = JSON.stringify(config.value)
    if (activeTab.value === 'domains') loadAllZoneStatuses()
  } catch (e: any) {
    if (e?.response?.status === 401) router.push('/login')
  }
}

// --- Auto-refresh domain statuses -------------------------------------------
// Cloudflare zone status / certificate state can change outside Servix (e.g.
// the zone becomes Active after nameservers propagate). Poll every 30s while
// the Domains tab is open, silently (no spinner, no flicker).
const AUTO_REFRESH_MS = 30_000
let autoRefreshTimer: ReturnType<typeof setInterval> | null = null

function refreshStatusesSilently() {
  if (activeTab.value !== 'domains' || document.hidden) return
  for (const server of config.value.servers ?? []) {
    if (server?.cloudflare?.enabled) void loadZoneStatus(server, true)
    else if (server?.ssl_mode === 'letsencrypt' || server?.ssl) void loadCertStatus(server, true)
  }
}

function startAutoRefresh() {
  if (autoRefreshTimer) return
  autoRefreshTimer = setInterval(refreshStatusesSilently, AUTO_REFRESH_MS)
}

function stopAutoRefresh() {
  if (autoRefreshTimer) clearInterval(autoRefreshTimer)
  autoRefreshTimer = null
}

// Refresh immediately when the tab becomes visible again (e.g. after switching
// back from another app) instead of waiting for the next tick.
function onVisibilityChange() {
  if (!document.hidden) refreshStatusesSilently()
}

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onGlobalKeydown)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  stopAutoRefresh()
  if (statusStreamUnsubscribe) statusStreamUnsubscribe()
  statusStreamUnsubscribe = null
})

// Manual save
async function save() {
  saving.value = true
  saveState.value = 'idle'
  try {
    for (const server of config.value.servers ?? []) {
      syncServerFields(server)
    }
    await saveConfig(config.value)
    savedSnapshot.value = JSON.stringify(config.value)
    saveState.value = 'saved'
    setTimeout(() => { if (saveState.value === 'saved') saveState.value = 'idle' }, 2500)
  } catch {
    saveState.value = 'error'
  } finally {
    saving.value = false
  }
}

function normalizeConfig() {
  config.value.cloudflare = config.value.cloudflare || { api_token: '' }
  config.value.porkbun = config.value.porkbun || { api_key: '', secret_key: '' }
  config.value.dashboard = config.value.dashboard || { retention_hours: 24 }
  config.value.wizard = config.value.wizard || { path: '/c0nfig' }
  config.value.ssl_email = config.value.ssl_email || ''
  ensureWebhook()
}

function normalizeServers() {
  for (const server of config.value.servers ?? []) {
    if (server.cloudflare?.enabled) {
      server.ssl_mode = 'cloudflare'
    } else if (server.ssl) {
      server.ssl_mode = 'letsencrypt'
    } else {
      server.ssl_mode = 'none'
    }
    server.cloudflare = server.cloudflare || { proxy: true, ssl_mode: 'flexible', automatic_https_rewrites: 'on' }
  }
}

function newServer() {
  return {
    server_name: '',
    listen: 80,
    ssl_mode: 'none',
    ssl_email: config.value.ssl_email || '',
    cloudflare: { proxy: true, ssl_mode: 'flexible', automatic_https_rewrites: 'on' },
    locations: [{ type: 'proxy', path: '/', proxy_pass: '', websocket: false }],
  }
}

function openAddDomain() {
  domainModal.server = newServer()
  domainModal.editing = null
  domainModal.kind = 'root'
  domainModal.parentRoot = ''
  domainModal.error = ''
  domainModal.pendingSubdomains = []
  loadDomainInput('')
  domainModal.open = true
}

function openAddWildcard() {
  domainModal.server = newServer()
  domainModal.editing = null
  domainModal.kind = 'wildcard'
  domainModal.parentRoot = ''
  domainModal.error = ''
  domainModal.pendingSubdomains = []
  loadDomainInput('')
  domainModal.open = true
}

// --- Domain tree (root -> subdomains / wildcards) ---
// Mirrors the server-side getRootDomain() so grouping matches Cloudflare zone resolution.
const MULTI_LEVEL_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'me.uk', 'ac.uk', 'gov.uk', 'ltd.uk', 'plc.uk', 'net.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'id.au',
  'co.nz', 'net.nz', 'org.nz',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp',
  'co.kr', 'or.kr',
  'com.br', 'net.br', 'org.br',
  'com.cn', 'net.cn', 'org.cn',
  'co.in', 'net.in', 'org.in',
  'com.sg', 'com.hk', 'com.tw', 'com.mx', 'com.tr', 'com.ar', 'com.my',
  'co.za', 'co.th', 'co.id', 'co.il', 'co.ke',
])

function normalizeHost(domain: string): string {
  return String(domain ?? '').trim().toLowerCase().replace(/^\*\./, '').replace(/\.+$/, '')
}

function rootDomainOf(domain: string): string {
  const labels = normalizeHost(domain).split('.').filter(Boolean)
  if (labels.length <= 2) return labels.join('.')
  const suffix = labels.slice(-2).join('.')
  const take = MULTI_LEVEL_SUFFIXES.has(suffix) ? 3 : 2
  return labels.slice(-take).join('.')
}

interface DomainTreeNode {
  root: string
  rootServer: { server: any; index: number } | null
  children: { server: any; index: number; label: string }[]
  wildcards: { server: any; index: number }[]
}

const domainSearch = ref('')
const domainViewMode = ref<'table' | 'cards'>('table')

const domainTree = computed<DomainTreeNode[]>(() => {
  const groups = new Map<string, DomainTreeNode>()
  const servers: any[] = config.value.servers ?? []
  const q = domainSearch.value.trim().toLowerCase()

  servers.forEach((server, index) => {
    const raw = String(server?.server_name ?? '').trim().toLowerCase()
    const isWildcard = raw.startsWith('*.')
    const host = normalizeHost(raw)
    if (!host) {
      // Unnamed entry: keep it reachable so it can still be edited or removed
      const key = ''
      let unnamed = groups.get(key)
      if (!unnamed) {
        unnamed = { root: key, rootServer: null, children: [], wildcards: [] }
        groups.set(key, unnamed)
      }
      unnamed.children.push({ server, index, label: 'Unnamed domain' })
      return
    }

    const root = rootDomainOf(host)
    // A single-label host (e.g. "localhost") has no registrable root; group it under itself
    const key = root || host
    let group = groups.get(key)
    if (!group) {
      group = { root: key, rootServer: null, children: [], wildcards: [] }
      groups.set(key, group)
    }

    if (isWildcard) {
      group.wildcards.push({ server, index })
    } else if (host === key) {
      group.rootServer = { server, index }
    } else {
      group.children.push({ server, index, label: host.slice(0, host.length - key.length - 1) })
    }
  })

  for (const group of groups.values()) {
    group.children.sort((a, b) => a.label.localeCompare(b.label))
  }

  // Newest first: a domain just added sits at the top of the list. The server
  // index follows the order entries are appended to the config, so a higher
  // index is a newer domain. Groups that only have subdomains stay below the
  // roots.
  const newestIndex = (group: DomainTreeNode): number => {
    const indexes = [
      group.rootServer?.index,
      ...group.children.map((c) => c.index),
      ...group.wildcards.map((w) => w.index),
    ].filter((i): i is number => typeof i === 'number')
    return indexes.length ? Math.max(...indexes) : -1
  }
  const sorted = [...groups.values()].sort((a, b) => {
    if (Boolean(a.rootServer) !== Boolean(b.rootServer)) return a.rootServer ? -1 : 1
    const byNewest = newestIndex(b) - newestIndex(a)
    return byNewest !== 0 ? byNewest : a.root.localeCompare(b.root)
  })

  // Filter by the search box: keep a group when the root, a subdomain or a
  // wildcard matches (subdomains/wildcards are pruned individually so only the
  // matching entries are shown).
  if (!q) return sorted
  const matches = (name: string | undefined) => String(name ?? '').toLowerCase().includes(q)
  return sorted
    .map((g) => {
      const rootHit = matches(g.rootServer?.server?.server_name) || matches(g.root) || g.children.some((c) => matches(c.server.server_name)) || g.wildcards.some((w) => matches(w.server.server_name))
      if (!rootHit) return null
      return {
        ...g,
        children: g.children.filter((c) => matches(c.server.server_name)),
        wildcards: g.wildcards.filter((w) => matches(w.server.server_name)),
      }
    })
    .filter((g): g is DomainTreeNode => g !== null)
})

function groupSubdomainCount(group: DomainTreeNode): number {
  return group.children.length + group.wildcards.length
}

// Flat list of every server (root + subdomain + wildcard) for the table view.
interface DomainRow {
  server: any
  index: number
  kind: 'root' | 'subdomain' | 'wildcard'
  label: string
}
const domainRows = computed<DomainRow[]>(() => {
  const rows: DomainRow[] = []
  for (const group of domainTree.value) {
    if (group.rootServer) {
      rows.push({ server: group.rootServer.server, index: group.rootServer.index, kind: 'root', label: group.rootServer.server.server_name || 'Unnamed domain' })
    }
    for (const child of group.children) {
      rows.push({ server: child.server, index: child.index, kind: 'subdomain', label: child.server.server_name || child.label })
    }
    for (const wild of group.wildcards) {
      rows.push({ server: wild.server, index: wild.index, kind: 'wildcard', label: wild.server.server_name || 'Wildcard' })
    }
  }
  return rows
})

// Groups with many entries can be collapsed to keep the list scannable
const collapsedGroups = reactive<Record<string, boolean>>({})

function toggleGroup(root: string) {
  collapsedGroups[root] = !collapsedGroups[root]
}

function openAddRootDomain(root: string) {
  openAddDomain()
  if (root) {
    domainInput.root = root
  }
}

function openAddSubdomainForRoot(root: string, parent: any | null) {
  if (parent) {
    openAddSubdomain(parent)
    return
  }
  domainModal.server = newServer()
  domainModal.editing = null
  domainModal.kind = 'sub'
  domainModal.parentRoot = normalizeHost(root)
  domainModal.error = ''
  domainModal.pendingSubdomains = []
  domainInput.mode = 'sub'
  domainInput.root = ''
  domainInput.sub = ''
  domainModal.open = true
}

function openAddSubdomain(server: any) {
  // Nest under the domain this card represents: a subdomain added to `test.example.com`
  // becomes `<new>.test.example.com`, not `<new>.example.com`. Wildcards map to their base.
  const parent = normalizeHost(server?.server_name ?? '')

  const next = newServer()
  // Inherit the parent's serving settings so the new subdomain matches it out of the box
  next.listen = server?.listen ?? next.listen
  next.ssl_mode = server?.ssl_mode ?? next.ssl_mode
  next.ssl_email = server?.ssl_email || config.value.ssl_email || ''
  next.cloudflare = {
    ...(server?.cloudflare ?? {}),
    proxy: server?.cloudflare?.proxy ?? true,
    ssl_mode: 'flexible',
    automatic_https_rewrites: server?.cloudflare?.automatic_https_rewrites ?? 'on',
  }
  // Reuse the parent's first proxy target as a starting point when available
  const parentProxy = (server?.locations ?? []).find((l: any) => l.proxy_pass)?.proxy_pass
  if (parentProxy) {
    next.locations = [{ type: 'proxy', path: '/', proxy_pass: parentProxy, websocket: false }]
  }

  domainModal.server = next
  domainModal.editing = null
  domainModal.kind = 'sub'
  domainModal.parentRoot = parent
  domainModal.error = ''
  domainModal.pendingSubdomains = []
  domainInput.mode = 'sub'
  domainInput.root = ''
  domainInput.sub = ''
  domainModal.open = true
}

function openEditDomain(index: number) {
  domainModal.server = JSON.parse(JSON.stringify(config.value.servers[index]))
  // Fall back to the global default if this domain has no email set
  if (!domainModal.server.ssl_email && config.value.ssl_email) {
    domainModal.server.ssl_email = config.value.ssl_email
  }
  // Infer location type from existing fields
  for (const loc of domainModal.server.locations ?? []) {
    if (!loc.type) loc.type = loc.app_id ? 'app' : loc.root ? 'static' : 'proxy'
  }
  domainModal.editing = index
  domainModal.kind = 'edit'
  domainModal.parentRoot = ''
  domainModal.error = ''
  domainModal.pendingSubdomains = []
  loadDomainInput(domainModal.server.server_name)
  domainModal.open = true
}

function closeDomainModal() {
  domainModal.open = false
  domainModal.server = null
  domainModal.pendingSubdomains = []
  presetModal.open = false
}

// Build a server entry for a pending subdomain under a given root name
function buildSubdomainServer(sub: DomainSubPreset, rootName: string): any {
  const serverName = `${sub.sub}.${rootName}`.toLowerCase()
  const locations = (sub.locations ?? []).map((loc: any) => {
    const out: any = { path: loc.path || '/' }
    if (loc.root) {
      out.root = loc.root
      out.index = loc.index || 'index.html'
      if (typeof loc.autoindex === 'boolean') out.autoindex = loc.autoindex
    } else if (loc.proxy_pass) {
      out.proxy_pass = loc.proxy_pass
      out.websocket = loc.websocket !== false
    }
    return out
  })
  return {
    server_name: serverName,
    listen: sub.listen ?? 80,
    ssl_mode: sub.ssl_mode || 'none',
    ssl_email: sub.ssl_email || config.value.ssl_email || '',
    cloudflare: { ...sub.cloudflare },
    locations,
  }
}

// Create the preset's subdomains (each may provision DNS via Cloudflare)
async function createPendingSubdomains(rootName: string) {
  const subs = domainModal.pendingSubdomains ?? []
  if (subs.length === 0) return
  const root = String(rootName ?? '').trim().toLowerCase().replace(/^\*\./, '')
  if (!root) return

  for (const sub of subs) {
    if (!sub?.sub) continue
    const serverName = `${sub.sub}.${root}`
    const alreadyExists = (config.value.servers ?? []).some(
      (s: any) => String(s?.server_name ?? '').trim().toLowerCase() === serverName,
    )
    if (alreadyExists) continue
    const server = buildSubdomainServer(sub, root)
    syncServerFields(server)

    const useCloudflare = server.ssl_mode === 'cloudflare' || server.cloudflare?.enabled
    if (useCloudflare) {
      const locations = (server.locations ?? []).map((loc: any) => ({
        path: loc.path,
        ...(loc.proxy_pass ? { proxy_pass: loc.proxy_pass, websocket: loc.websocket !== false } : {}),
        ...(loc.root ? { root: loc.root, index: loc.index || 'index.html', autoindex: loc.autoindex === true } : {}),
      }))
      // The server provisions DNS + SSL for any location set (proxy or static),
      // so every Cloudflare subdomain is persisted through the API.
      try {
        await provisionDomain({
          domain: serverName,
          listen: server.listen,
          locations,
          ssl: server.ssl,
          cloudflare: {
            enabled: true,
            proxy: server.cloudflare?.proxy,
            ssl_mode: server.cloudflare?.ssl_mode,
            automatic_https_rewrites: server.cloudflare?.automatic_https_rewrites,
          },
          ssl_email: server.ssl_email,
        })
        config.value = await getConfig()
        normalizeConfig()
        normalizeServers()
      } catch {
        // Cloudflare provisioning failed for this subdomain — still add it locally
        // so the user can fix it later rather than losing the entry.
        config.value.servers.push(server)
      }
    } else {
      config.value.servers.push(server)
    }
  }
  savedSnapshot.value = JSON.stringify(config.value)
}

async function saveDomain() {
  if (domainModal.saving) return
  const domainError = validateDomainInput()
  if (domainError) {
    domainModal.error = domainError
    return
  }
  const serverName = composeServerName()
  const duplicateIndex = (config.value.servers ?? []).findIndex(
    (s: any, i: number) => i !== domainModal.editing && String(s?.server_name ?? '').trim().toLowerCase() === serverName,
  )
  if (duplicateIndex !== -1) {
    domainModal.error = `${serverName} is already configured. Edit the existing entry instead.`
    return
  }
  domainModal.server.server_name = serverName
  // Validate + normalize each location based on its type
  for (const loc of domainModal.server.locations ?? []) {
    const type = loc.type || 'proxy'
    if (type === 'static') {
      if (!loc.root) {
        domainModal.error = `Static location "${loc.path}" needs a root folder`
        return
      }
      delete loc.proxy_pass
      delete loc.websocket
      delete loc.app_id
      if (!loc.index) loc.index = 'index.html'
      // Directory listing is opt-in (off by default) to avoid exposing folders
      if (typeof loc.autoindex !== 'boolean') loc.autoindex = false
    } else if (type === 'app') {
      if (!loc.app_id) {
        domainModal.error = `App location "${loc.path}" needs a deployed app selected`
        return
      }
      delete loc.proxy_pass
      delete loc.root
      delete loc.index
      delete loc.autoindex
      delete loc.websocket
    } else {
      if (!loc.proxy_pass) {
        domainModal.error = `Proxy location "${loc.path}" needs a proxy_pass URL`
        return
      }
      delete loc.root
      delete loc.index
      delete loc.autoindex
      delete loc.app_id
    }
    delete loc.type
  }
  syncServerFields(domainModal.server)

  const useCloudflare = domainModal.server.ssl_mode === 'cloudflare' || domainModal.server.cloudflare?.enabled
  if (domainModal.editing === null && useCloudflare) {
    // Provision DNS + SSL via Cloudflare before saving the config
    const locations = (domainModal.server.locations ?? []).map((loc: any) => ({
      path: loc.path,
      ...(loc.proxy_pass ? { proxy_pass: loc.proxy_pass, websocket: loc.websocket !== false } : {}),
      ...(loc.root ? { root: loc.root, index: loc.index || 'index.html', autoindex: loc.autoindex === true } : {}),
      ...(loc.app_id ? { app_id: loc.app_id } : {}),
    }))
    if (locations.length === 0) {
      domainModal.error = 'Add at least one location (proxy_pass or static root)'
      return
    }
    domainModal.saving = true
    domainModal.error = ''
    try {
      const result = await provisionDomain({
        domain: domainModal.server.server_name,
        listen: domainModal.server.listen,
        locations,
        ssl: domainModal.server.ssl,
        cloudflare: {
          enabled: true,
          proxy: domainModal.server.cloudflare?.proxy,
          ssl_mode: domainModal.server.cloudflare?.ssl_mode,
          automatic_https_rewrites: domainModal.server.cloudflare?.automatic_https_rewrites,
        },
        ssl_email: domainModal.server.ssl_email,
        // Point the registrar's nameservers at Cloudflare when Porkbun is connected.
        ...(porkbunConnected.value
          ? { porkbun: { enabled: true, domain: domainModal.server.server_name.replace(/^\*\./, '') } }
          : {}),
      })
      // Re-fetch config so the newly provisioned server is reflected
      config.value = await getConfig()
      normalizeConfig()
      normalizeServers()
      savedSnapshot.value = JSON.stringify(config.value)

      // Create the preset's subdomains under the newly added root
      await createPendingSubdomains(serverName)

      // Surface nameservers (if a zone was created) for the user to set in their registrar
      const nameservers = (result?.name_servers ?? []).filter((ns: any) => typeof ns === 'string')
      domainResult.domain = domainModal.server.server_name.replace(/^\*\./, '')
      domainResult.nameservers = nameservers
      domainResult.zoneCreated = Boolean(result?.zone_created)
      // Porkbun applied the nameservers for us — no manual step needed.
      domainResult.nameserversApplied = result?.porkbun?.action === 'nameservers' && !result?.porkbun?.error
      domainResult.dns = (result?.porkbun as PorkbunDnsResult | undefined) ?? null
      domainResult.warnings = Array.isArray(result?.warnings) ? result.warnings : []
      void loadZoneStatus(domainModal.server)
    } catch (e: any) {
      domainModal.error = e?.response?.data?.error || e?.message || 'Failed to provision domain'
      return
    } finally {
      domainModal.saving = false
    }
  } else {
    if (domainModal.editing === null) {
      config.value.servers.push(domainModal.server)
      // Create the preset's subdomains under the newly added root
      await createPendingSubdomains(serverName)
      // Persist immediately so the new domain survives a reload (matches the
      // Cloudflare path, which persists via provisionDomain).
      await saveConfig(config.value)
      savedSnapshot.value = JSON.stringify(config.value)

      // Let's Encrypt: place the A record where the domain's nameservers point
      // (Porkbun, or Cloudflare in DNS-only mode) when Porkbun is connected.
      if (porkbunConnected.value && (domainModal.server.ssl_mode === 'letsencrypt' || domainModal.server.ssl)) {
        const host = domainModal.server.server_name.replace(/^\*\./, '')
        try {
          const result = await provisionDomain({
            domain: domainModal.server.server_name,
            listen: domainModal.server.listen,
            locations: [],
            ssl: true,
            ssl_email: domainModal.server.ssl_email,
            porkbun: { enabled: true, domain: host },
          })
          domainResult.domain = host
          domainResult.dns = (result?.porkbun as PorkbunDnsResult | undefined) ?? null
          domainResult.warnings = Array.isArray(result?.warnings) ? result.warnings : []
        } catch (e: any) {
          domainResult.domain = host
          domainResult.warnings = [e?.response?.data?.error ?? e?.message ?? 'DNS update failed']
        }
      }

      // Show the issuance status immediately for Let's Encrypt domains
      if (domainModal.server.ssl_mode === 'letsencrypt' || domainModal.server.ssl) {
        void loadCertStatus(domainModal.server)
      }
    } else {
      config.value.servers[domainModal.editing] = domainModal.server
    }
  }

  domainModal.open = false
  domainModal.server = null
  domainModal.pendingSubdomains = []
}

async function copyNameservers() {
  const text = domainResult.nameservers.join('\n')
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    /* clipboard may be unavailable; ignore */
  }
}

function dismissDomainResult() {
  domainResult.nameservers = []
  domainResult.zoneCreated = false
  domainResult.domain = ''
  domainResult.nameserversApplied = false
  domainResult.dns = null
  domainResult.warnings = []
}

function removeServer(index: number) {
  const server = config.value.servers?.[index]
  if (!server) return
  const name = String(server.server_name ?? '').trim()
  if (!name) {
    // Unsaved, unnamed entry: nothing exists outside the local form state
    config.value.servers.splice(index, 1)
    return
  }
  const cf = server.cloudflare
  const willDeleteZone = Boolean(cf?.enabled && cf?.zone_created)

  // If this is a root domain, collect its subdomains (and wildcards) so they are
  // removed together with the root. A root is a server whose host equals its
  // registrable root (e.g. example.com), not a subdomain (api.example.com).
  const host = normalizeHost(name)
  const isRoot = host === rootDomainOf(host)
  const subdomains: string[] = []
  if (isRoot) {
    for (const s of config.value.servers ?? []) {
      const other = normalizeHost(String(s?.server_name ?? ''))
      if (!other || other === host) continue
      if (other.endsWith(`.${host}`)) subdomains.push(String(s.server_name))
    }
  }

  removeModal.serverName = name
  removeModal.index = index
  removeModal.cloudflare = Boolean(cf?.enabled)
  removeModal.removeCloudflare = Boolean(cf?.enabled)
  removeModal.willDeleteZone = willDeleteZone
  removeModal.subdomains = subdomains
  removeModal.confirmText = ''
  removeModal.error = ''
  removeModal.result = null
  removeModal.open = true
  void nextTick(() => removeConfirmInput.value?.focus())
}

// The confirm button is enabled only once the user types the domain name exactly
const removeConfirmReady = computed(() => {
  const typed = removeModal.confirmText.trim().toLowerCase()
  return typed.length > 0 && typed === removeModal.serverName.trim().toLowerCase()
})

function closeRemoveModal() {
  if (removeModal.busy) return
  removeModal.open = false
  removeModal.serverName = ''
  removeModal.index = null
  removeModal.subdomains = []
  removeModal.confirmText = ''
  removeModal.result = null
  removeModal.error = ''
}

async function confirmRemove() {
  if (removeModal.busy || removeModal.index === null) return
  const index = removeModal.index
  const name = removeModal.serverName
  removeModal.busy = true
  removeModal.error = ''

  // Remove the root domain and all its subdomains (each cleans up Cloudflare)
  const targets = [name, ...removeModal.subdomains]
  const allWarnings: string[] = []
  try {
    for (const target of targets) {
      try {
        const result = await deprovisionDomain(target, removeModal.removeCloudflare)
        if (result?.warnings?.length) allWarnings.push(...result.warnings)
      } catch (e: any) {
        if (e?.response?.status !== 404) {
          allWarnings.push(`${target}: ${e?.response?.data?.error || e?.message || 'failed to remove'}`)
        }
      }
    }

    // Drop all removed entries locally
    const removed = new Set(targets.map((t) => t.toLowerCase()))
    config.value.servers = (config.value.servers ?? []).filter(
      (s: any) => !removed.has(String(s?.server_name ?? '').trim().toLowerCase()),
    )
    for (const target of targets) {
      const domain = cleanDomain({ server_name: target })
      delete zoneStatus[domain]
      zoneRequests.delete(domain)
    }
    savedSnapshot.value = JSON.stringify(config.value)
    removeModal.result = { name, warnings: allWarnings }
    removeModal.index = null
    removeModal.subdomains = []
  } catch (e: any) {
    removeModal.error = e?.response?.data?.error || e?.message || 'Could not remove the domain — try again'
  } finally {
    removeModal.busy = false
  }
}

function onRemoveKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') closeRemoveModal()
}

function addLocation(server: any) {
  server.locations = server.locations || []
  server.locations.push({ type: 'proxy', path: '/', proxy_pass: '', websocket: false })
}

function removeLocation(server: any, index: number) {
  server.locations.splice(index, 1)
}

function syncServerFields(server: any) {
  if (server.ssl_mode === 'cloudflare') {
    server.cloudflare = { ...server.cloudflare, enabled: true }
    server.ssl = false
  } else if (server.ssl_mode === 'letsencrypt') {
    server.ssl = true
    if (server.cloudflare) server.cloudflare.enabled = false
  } else {
    server.ssl = false
    if (server.cloudflare) server.cloudflare.enabled = false
  }
}

function sslBadgeLabel(mode: string): string {
  if (mode === 'cloudflare') return 'Cloudflare SSL'
  if (mode === 'letsencrypt') return "Let's Encrypt"
  return 'HTTP only'
}

function sslBadgeColor(mode: string): string {
  if (mode === 'cloudflare') return 'text-orange-400'
  if (mode === 'letsencrypt') return 'text-cyan'
  return 'text-muted'
}

function serverTypeLabel(server: any): string {
  const locs = server.locations ?? []
  if (locs.length === 0) return 'No location'
  if (locs.every((l: any) => l.app_id)) return 'App'
  if (locs.every((l: any) => l.root)) return 'Static'
  if (locs.every((l: any) => l.proxy_pass)) return 'Proxy'
  return 'Mixed'
}

function serverTypeIcon(server: any): string {
  const label = serverTypeLabel(server)
  if (label === 'Static') return 'mdi:folder-outline'
  if (label === 'App') return 'mdi:cube-outline'
  if (label === 'Proxy') return 'mdi:swap-horizontal'
  return 'mdi:layers-outline'
}

// --- Cloudflare zone status per domain ---
interface ZoneStatusEntry {
  loading: boolean
  data: CloudflareZoneStatus | null
  error: string | null
}

const zoneStatus = reactive<Record<string, ZoneStatusEntry>>({})
const zoneRequests = new Map<string, number>()

function cleanDomain(server: any): string {
  return String(server?.server_name ?? '').trim().replace(/^\*\./, '')
}

function zoneEntry(domain: string): ZoneStatusEntry {
  if (!zoneStatus[domain]) zoneStatus[domain] = { loading: false, data: null, error: null }
  return zoneStatus[domain]
}

function friendlyZoneError(e: any): string {
  const message: string | undefined = e?.response?.data?.error ?? e?.message
  if (!message) return 'Could not reach Cloudflare — try again'
  if (e?.code === 'ECONNABORTED') return 'Cloudflare request timed out'
  if (!e?.response) return 'Could not reach Cloudflare — check your connection'
  return message
}

async function loadZoneStatus(server: any, silent = false) {
  if (!server?.cloudflare?.enabled) return
  const domain = cleanDomain(server)
  if (!domain) return

  const requestId = (zoneRequests.get(domain) ?? 0) + 1
  zoneRequests.set(domain, requestId)
  const entry = zoneEntry(domain)
  // A background refresh must not flash the loading spinner or clear data.
  if (!silent || !entry.data) entry.loading = true
  entry.error = null

  try {
    const result = await getCloudflareZoneStatus(domain)
    if (zoneRequests.get(domain) !== requestId) return
    entry.data = result
  } catch (e: any) {
    if (zoneRequests.get(domain) !== requestId) return
    entry.error = friendlyZoneError(e)
    entry.data = null
  } finally {
    if (zoneRequests.get(domain) === requestId) entry.loading = false
  }
}

function refreshZoneStatus(server: any) {
  void loadZoneStatus(server)
}

function loadAllZoneStatuses() {
  for (const server of config.value.servers ?? []) {
    if (server?.cloudflare?.enabled) void loadZoneStatus(server)
    else if (server?.ssl_mode === 'letsencrypt' || server?.ssl) void loadCertStatus(server)
  }
}

// --- Let's Encrypt certificate status per domain ---
interface CertStatusEntry {
  loading: boolean
  data: SslCertStatus | null
  error: string | null
}

const certStatus = reactive<Record<string, CertStatusEntry>>({})
const certRequests = new Map<string, number>()

function certEntry(domain: string): CertStatusEntry {
  if (!certStatus[domain]) certStatus[domain] = { loading: false, data: null, error: null }
  return certStatus[domain]
}

async function loadCertStatus(server: any, silent = false) {
  const domain = cleanDomain(server)
  if (!domain) return

  const requestId = (certRequests.get(domain) ?? 0) + 1
  certRequests.set(domain, requestId)
  const entry = certEntry(domain)
  // Background refresh: keep showing the current data instead of a spinner.
  if (!silent || !entry.data) entry.loading = true
  entry.error = null

  try {
    const result = await getSslCertStatus(domain)
    if (certRequests.get(domain) !== requestId) return
    entry.data = result
  } catch (e: any) {
    if (certRequests.get(domain) !== requestId) return
    entry.error = e?.response?.data?.error || e?.message || 'Could not load certificate'
    entry.data = null
  } finally {
    if (certRequests.get(domain) === requestId) entry.loading = false
  }
}

function refreshCertStatus(server: any) {
  void loadCertStatus(server)
}

async function retryCert(server: any) {
  const domain = cleanDomain(server)
  if (!domain) return
  try {
    await retryIssuance(domain)
    void loadCertStatus(server)
  } catch (e: any) {
    const entry = certEntry(domain)
    entry.error = e?.response?.data?.error || e?.message || 'Retry failed'
  }
}

function certBadge(domain: string): SslCertBadge | null {
  const entry = certStatus[domain]
  if (!entry || entry.loading || entry.error) return null
  if (!entry.data) return null
  const data = entry.data

  // Issuance in progress / failed takes priority over the plain "no cert" state
  const issuance = data.issuance
  if (!data.has_cert) {
    if (issuance?.phase === 'issuing') {
      const stepLabel = data.step_label ?? 'Requesting certificate…'
      return { label: stepLabel, icon: 'mdi:loading', cls: 'bg-cyan-500/10 text-cyan', spin: true, title: 'Contacting Let\u2019s Encrypt to issue the certificate' }
    }
    if (issuance?.phase === 'error') {
      return { label: 'SSL request failed', icon: 'mdi:alert-circle', cls: 'bg-red-500/10 text-red-400', spin: false, title: issuance.error || 'Certificate request failed' }
    }
    if (issuance?.phase === 'pending') {
      return { label: 'Waiting to request…', icon: 'mdi:clock-outline', cls: 'bg-white/5 text-muted', spin: false, title: 'Certificate request is queued' }
    }
    return { label: 'No certificate yet', icon: 'mdi:shield-off-outline', cls: 'bg-white/5 text-muted', spin: false, title: 'No Let\u2019s Encrypt certificate has been issued for this domain yet' }
  }
  if (data.expired) {
    return { label: 'Certificate expired', icon: 'mdi:alert-circle', cls: 'bg-red-500/10 text-red-400', spin: false, title: `Certificate expired on ${formatCertDate(data.valid_to)}` }
  }
  const days = data.days_left ?? 0
  if (days <= 14) {
    return { label: `Expires in ${days} day${days === 1 ? '' : 's'}`, icon: 'mdi:alert-circle', cls: 'bg-yellow-500/10 text-yellow-400', spin: false, title: `Certificate expires ${formatCertDate(data.valid_to)}` }
  }
  return {
    label: 'SSL active',
    icon: 'mdi:shield-check',
    cls: 'bg-cyan-500/10 text-cyan',
    spin: false,
    title: `Certificate expires ${formatCertDate(data.valid_to)}${data.issuer ? ` · Issued by ${data.issuer}` : ''}`,
  }
}

// Expiry details for the Let's Encrypt badge (date + days remaining)
function certExpiryInfo(domain: string): { label: string; cls: string } | null {
  const entry = certStatus[domain]
  const data = entry?.data
  if (!data?.has_cert || !data.valid_to) return null
  const days = data.days_left ?? 0
  const date = formatCertDate(data.valid_to)
  if (data.expired) {
    return { label: `Expired ${date}`, cls: 'bg-red-500/10 text-red-400' }
  }
  const cls = days <= 14 ? 'bg-yellow-500/10 text-yellow-400' : 'bg-white/5 text-white/60'
  return { label: `${date} · ${days} day${days === 1 ? '' : 's'} left`, cls }
}

function zoneBadge(domain: string): { label: string; icon: string; cls: string } | null {
  const entry = zoneStatus[domain]
  if (!entry || entry.loading || entry.error) return null
  if (!entry.data) return null
  if (!entry.data.found || !entry.data.zone) {
    return { label: 'Not in Cloudflare', icon: 'mdi:cloud-off-outline', cls: 'bg-white/5 text-muted' }
  }
  const status = entry.data.zone.status
  if (status === 'active') {
    return { label: 'Active', icon: 'mdi:check-circle', cls: 'bg-cyan-500/10 text-cyan' }
  }
  if (status === 'pending') {
    return { label: 'Pending — update nameservers', icon: 'mdi:clock-outline', cls: 'bg-yellow-500/10 text-yellow-400' }
  }
  return { label: status || 'Unknown', icon: 'mdi:alert-circle', cls: 'bg-red-500/10 text-red-400' }
}

interface SslCertBadge {
  label: string
  icon: string
  cls: string
  spin: boolean
  title: string
}

function formatCertDate(value: string | null | undefined): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

function sslCertTooltip(ssl: CloudflareZoneSsl | undefined): string {
  if (!ssl) return ''
  const expires = formatCertDate(ssl.expires_on)
  const parts: string[] = []
  if (expires) parts.push(`Certificate expires ${expires}`)
  if (ssl.authority) parts.push(`Issued by ${ssl.authority}`)
  return parts.join(' · ')
}

function sslCertBadge(domain: string): SslCertBadge | null {
  const entry = zoneStatus[domain]
  if (!entry || entry.loading || entry.error || !entry.data?.found) return null
  const ssl = entry.data.zone?.ssl
  const status = ssl?.universal_status ?? null
  const title = sslCertTooltip(ssl)

  // Priority: proxy check -> hostname coverage -> certificate status.
  // A non-proxied record is never served by Cloudflare, so no Cloudflare SSL.
  if (ssl?.proxied === false) {
    return {
      label: 'DNS not proxied',
      icon: 'mdi:cloud-off-outline',
      cls: 'bg-yellow-500/10 text-yellow-400',
      spin: false,
      title: 'Enable the orange cloud (proxy) on the DNS record to get Cloudflare SSL',
    }
  }
  // The zone certificate exists but does not include this hostname
  // (e.g. Universal SSL only covers *.example.com, one level deep).
  if (ssl?.covered === false && status === 'active') {
    const zoneName = entry.data.zone?.name
    const wildcard = zoneName ? `*.${zoneName}` : 'the wildcard'
    return {
      label: 'Not covered by SSL',
      icon: 'mdi:shield-off-outline',
      cls: 'bg-yellow-500/10 text-yellow-400',
      spin: false,
      title: `Universal SSL covers only ${wildcard} (one level). This hostname needs an Advanced Certificate or a wildcard cert.`,
    }
  }
  if (status === 'active' && ssl?.covered === true) {
    return { label: 'SSL active', icon: 'mdi:shield-check', cls: 'bg-cyan-500/10 text-cyan', spin: false, title }
  }
  if (status === 'active') {
    // Active cert but coverage is unknown (older server response) — do not
    // claim SSL is active for this hostname.
    return {
      label: 'SSL status unknown',
      icon: 'mdi:shield-off-outline',
      cls: 'bg-white/5 text-muted',
      spin: false,
      title: title || 'Could not verify whether this hostname is covered by the certificate',
    }
  }
  if (status === 'initializing') {
    return { label: 'SSL initializing…', icon: 'mdi:loading', cls: 'bg-cyan-500/10 text-cyan', spin: true, title: title || 'Cloudflare is preparing the Universal SSL certificate' }
  }
  if (status === 'pending_validation') {
    return { label: 'SSL pending validation', icon: 'mdi:clock-outline', cls: 'bg-yellow-500/10 text-yellow-400', spin: false, title: title || 'Waiting for domain validation before the certificate is issued' }
  }
  if (status === 'pending_issuance') {
    return { label: 'SSL issuing…', icon: 'mdi:clock-outline', cls: 'bg-yellow-500/10 text-yellow-400', spin: false, title: title || 'Domain validated — certificate is being issued' }
  }
  if (status === null) {
    return { label: 'No SSL cert yet', icon: 'mdi:shield-off-outline', cls: 'bg-white/5 text-muted', spin: false, title: 'Cloudflare has not created a certificate for this zone yet' }
  }
  return { label: status, icon: 'mdi:shield-off-outline', cls: 'bg-white/5 text-muted', spin: false, title: title || `Certificate status: ${status}` }
}

watch(activeTab, (tab) => {
  if (tab === 'domains') loadAllZoneStatuses()
})
</script>

<template>
  <div class="flex h-screen overflow-hidden bg-bg">
    <Sidebar :active="activeTab" />

    <!-- Content -->
    <div class="flex min-w-0 flex-1 flex-col">
      <!-- Fixed header -->
      <header class="flex shrink-0 flex-col gap-3 border-b border-border bg-bg/95 px-4 py-3 backdrop-blur-sm sm:h-16 sm:flex-row sm:items-center sm:justify-between sm:py-0 sm:px-6">
        <div class="min-w-0">
          <h1 class="truncate text-xl font-bold leading-tight text-white sm:text-2xl">{{ activeTab === 'general' ? 'General Settings' : 'Domains' }}</h1>
          <p class="truncate text-xs leading-tight text-muted sm:text-sm">
            {{ activeTab === 'general' ? 'Configure global Servix settings' : 'Manage your reverse proxy domains' }}
          </p>
        </div>
        <!-- Save controls -->
        <div class="flex shrink-0 items-center gap-3">
          <span v-if="saveState === 'saved'" class="flex items-center gap-1.5 text-sm text-cyan">
            <Icon icon="mdi:check-circle-outline" class="h-4 w-4" />
            Published
          </span>
          <span v-else-if="saveState === 'error'" class="flex items-center gap-1.5 text-sm text-red-400">
            <Icon icon="mdi:alert-circle-outline" class="h-4 w-4" />
            Publish failed
          </span>
          <span v-else-if="dirty" class="flex items-center gap-1.5 text-xs text-yellow-400">
            <span class="h-2 w-2 rounded-full bg-yellow-400"></span>
            Unsaved changes
          </span>
          <button
            @click="save"
            :disabled="saving || !dirty"
            class="flex items-center gap-2 rounded-lg px-4 py-2 font-semibold transition"
            :class="dirty
              ? 'bg-cyan text-navy hover:bg-cyan-400 focus:outline-none focus:ring-2 focus:ring-cyan/40 disabled:cursor-not-allowed disabled:opacity-50'
              : 'cursor-not-allowed border border-border bg-card text-white/40'"
          >
            <Icon icon="mdi:content-save-outline" class="h-4 w-4" />
            {{ saving ? 'Publishing...' : 'Save & Publish' }}
          </button>
        </div>
      </header>

      <!-- Scrollable content -->
      <div class="flex-1 overflow-y-auto">
        <main class="mx-auto w-full max-w-[1600px] p-4 sm:p-6">
          <div v-if="loading" class="flex items-center justify-center gap-2 rounded-xl border border-border/70 bg-bg/40 py-16 text-sm text-muted">
            <Icon icon="mdi:loading" class="h-4 w-4 animate-spin text-cyan" />
            Loading settings...
          </div>

          <div v-else class="space-y-6">

          <!-- General tab -->
          <div v-if="activeTab === 'general'" class="space-y-4">
            <div class="rounded-xl border border-border/70 bg-bg/40 p-5">
              <div class="mb-1 flex items-center gap-2">
                <Icon icon="mdi:translate" class="h-5 w-5 text-cyan" />
                <h2 class="text-lg font-semibold text-white">Language</h2>
              </div>
              <p class="mb-3 text-xs text-muted">Saved in this browser.</p>
              <select
                :value="locale"
                @change="changeLocale(($event.target as HTMLSelectElement).value)"
                class="w-full max-w-xs rounded-lg border border-border bg-input px-3 py-2 text-sm text-white focus:border-cyan focus:outline-none"
              >
                <option value="en">English</option>
                <option value="th">ไทย</option>
              </select>
            </div>

            <div class="rounded-xl border border-border/70 bg-bg/40 p-5">
              <h2 class="mb-4 text-lg font-semibold text-white">General Settings</h2>
              <div class="space-y-4">
                <div>
                  <label class="mb-1 block text-sm text-white/70">Wizard path</label>
                  <input
                    v-model="config.wizard.path"
                    class="w-full rounded-lg border border-border bg-input px-3 py-2 text-white focus:border-cyan focus:outline-none"
                  />
                  <p class="mt-1 text-xs text-muted">The URL path for this setup UI (e.g. /c0nfig).</p>
                </div>
                <div>
                  <label class="mb-1 block text-sm text-white/70">Dashboard retention (hours)</label>
                  <input
                    v-model.number="config.dashboard.retention_hours"
                    type="number"
                    min="1"
                    class="w-full rounded-lg border border-border bg-input px-3 py-2 text-white focus:border-cyan focus:outline-none"
                  />
                <p class="mt-1 text-xs text-muted">How long request logs are kept (default 24h).</p>
              </div>
              <div>
                <label class="mb-1 flex items-center gap-2 text-sm text-white/70">
                  <img src="/cloudflare.svg" alt="Cloudflare" class="h-4 w-4" />
                  Cloudflare API Token (global)
                </label>

                <!-- A token is stored: never show the placeholder as an editable value -->
                <div v-if="cloudflareTokenMasked && !cloudflareProfile" class="flex items-center gap-2">
                  <div class="flex w-full items-center gap-2 rounded-lg border border-emerald-400/30 bg-emerald-500/5 px-3 py-2 text-sm text-emerald-400">
                    <Icon icon="mdi:shield-lock-outline" class="h-4 w-4 shrink-0" />
                    <span class="min-w-0 flex-1 truncate">Token saved (encrypted)</span>
                    <button
                      type="button"
                      @click="config.cloudflare.api_token = ''"
                      class="shrink-0 rounded border border-border px-2 py-1 text-xs text-white/70 transition hover:border-cyan hover:text-cyan"
                    >
                      Replace
                    </button>
                  </div>
                  <button
                    type="button"
                    @click="disconnectCloudflare"
                    class="flex shrink-0 items-center gap-1.5 rounded-lg border border-red-400/40 px-3 py-2 text-sm text-red-400 transition hover:border-red-400 hover:bg-red-400/10"
                  >
                    <Icon icon="mdi:link-off" class="h-4 w-4" />
                    <span>Remove</span>
                  </button>
                </div>

                <div v-else class="flex items-center gap-2">
                  <input
                    v-model="config.cloudflare.api_token"
                    type="password"
                    placeholder="Paste your Cloudflare token"
                    autocomplete="off"
                    spellcheck="false"
                    class="w-full rounded-lg border border-border bg-input px-3 py-2 text-white placeholder-white/50 focus:border-cyan focus:outline-none"
                  />
                  <button
                    v-if="!cloudflareProfile"
                    @click="testToken()"
                    :disabled="testingToken || !config.cloudflare.api_token"
                    class="flex shrink-0 items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-sm text-white/70 transition hover:border-cyan hover:text-cyan disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Icon v-if="testingToken" icon="mdi:loading" class="h-4 w-4 animate-spin" />
                    <span>{{ testingToken ? 'Connecting...' : 'Connect' }}</span>
                  </button>
                  <button
                    v-else
                    @click="disconnectCloudflare"
                    class="flex shrink-0 items-center gap-1.5 rounded-lg border border-red-400/40 px-3 py-2 text-sm text-red-400 transition hover:border-red-400 hover:bg-red-400/10"
                  >
                    <Icon icon="mdi:link-off" class="h-4 w-4" />
                    <span>Disconnect</span>
                  </button>
                </div>
                <p v-if="tokenTestResult" class="mt-1 flex items-center gap-1.5 text-xs" :class="tokenTestResult.ok ? 'text-cyan' : 'text-red-400'">
                  <Icon :icon="tokenTestResult.ok ? 'mdi:check-circle' : 'mdi:alert-circle'" class="h-4 w-4" />
                  <span v-if="tokenTestResult.ok">Connected<template v-if="cloudflareProfile?.name"> as {{ cloudflareProfile.name }}</template><template v-else-if="cloudflareProfile?.email"> as {{ cloudflareProfile.email }}</template></span>
                  <span v-else>{{ tokenTestResult.message }}</span>
                </p>
                <p v-else-if="cloudflareTokenMasked" class="mt-1 text-xs text-muted">Click <span class="text-white/70">Replace</span> to paste a new token, or <span class="text-white/70">Remove</span> to delete it.</p>
                <p v-else class="mt-1 text-xs text-muted">Used to provision DNS + SSL for Cloudflare domains.</p>
              </div>
              <div>
                <label class="mb-1 block text-sm text-white/70">Email for Let's Encrypt (auto-renew)</label>
                <input
                  v-model="config.ssl_email"
                  type="email"
                  placeholder="admin@test.com"
                  class="w-full rounded-lg border border-border bg-input px-3 py-2 text-white placeholder-white/50 focus:border-cyan focus:outline-none"
                />
                <p class="mt-1 text-xs text-muted">Default email used to request and renew Let's Encrypt certificates automatically.</p>
              </div>
            </div>
          </div>

          <!-- Porkbun (DNS provider) -->
          <div class="rounded-xl border border-border/70 bg-bg/40 p-5">
            <div class="mb-1 flex items-center gap-2">
              <img src="/porkbun.svg" alt="Porkbun" class="h-5 w-5" />
              <h2 class="text-lg font-semibold text-white">Porkbun (DNS provider)</h2>
            </div>
            <p class="mb-4 text-xs text-muted">
              Connect your Porkbun account to pick domains from a list and let Servix write the
              nameservers (Cloudflare) or A records (Let's Encrypt) for you.
            </p>

            <!-- Credentials stored: show a masked state with Replace / Remove -->
            <div v-if="porkbunConnected && !porkbunHasInput" class="flex flex-wrap items-center gap-2">
              <div class="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-emerald-400/30 bg-emerald-500/5 px-3 py-2 text-sm text-emerald-400">
                <Icon icon="mdi:shield-lock-outline" class="h-4 w-4 shrink-0" />
                <span class="min-w-0 flex-1 truncate">API key + secret saved (encrypted)</span>
                <span v-if="porkbunDomainCount !== null" class="shrink-0 text-xs text-emerald-400/80">
                  {{ porkbunDomainCount }} domain{{ porkbunDomainCount === 1 ? '' : 's' }}
                </span>
              </div>
              <button
                type="button"
                @click="config.porkbun.api_key = ''; config.porkbun.secret_key = ''"
                class="shrink-0 rounded-lg border border-border px-3 py-2 text-sm text-white/70 transition hover:border-cyan hover:text-cyan"
              >
                Replace
              </button>
              <button
                type="button"
                @click="disconnectPorkbun"
                class="flex shrink-0 items-center gap-1.5 rounded-lg border border-red-400/40 px-3 py-2 text-sm text-red-400 transition hover:border-red-400 hover:bg-red-400/10"
              >
                <Icon icon="mdi:link-off" class="h-4 w-4" />
                <span>Remove</span>
              </button>
            </div>

            <!-- No credentials yet: paste both keys -->
            <div v-else class="space-y-3">
              <div>
                <label class="mb-1 block text-sm text-white/70">API Key</label>
                <input
                  v-model="config.porkbun.api_key"
                  type="password"
                  placeholder="pk1_..."
                  autocomplete="off"
                  spellcheck="false"
                  class="w-full rounded-lg border border-border bg-input px-3 py-2 font-mono text-sm text-white placeholder-white/50 focus:border-cyan focus:outline-none"
                />
              </div>
              <div>
                <label class="mb-1 block text-sm text-white/70">Secret Key</label>
                <input
                  v-model="config.porkbun.secret_key"
                  type="password"
                  placeholder="sk1_..."
                  autocomplete="off"
                  spellcheck="false"
                  class="w-full rounded-lg border border-border bg-input px-3 py-2 font-mono text-sm text-white placeholder-white/50 focus:border-cyan focus:outline-none"
                />
              </div>
              <button
                type="button"
                @click="testPorkbun()"
                :disabled="testingPorkbun || !config.porkbun.api_key || !config.porkbun.secret_key"
                class="flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-sm text-white/70 transition hover:border-cyan hover:text-cyan disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Icon :icon="testingPorkbun ? 'mdi:loading' : 'mdi:connection'" class="h-4 w-4" :class="{ 'animate-spin': testingPorkbun }" />
                <span>{{ testingPorkbun ? 'Connecting…' : 'Connect' }}</span>
              </button>
            </div>

            <p v-if="porkbunResult" class="mt-2 flex items-start gap-1.5 text-xs" :class="porkbunResult.ok ? 'text-cyan' : 'text-red-400'">
              <Icon :icon="porkbunResult.ok ? 'mdi:check-circle' : 'mdi:alert-circle'" class="mt-0.5 h-4 w-4 shrink-0" />
              <span class="min-w-0 break-words">{{ porkbunResult.message }}</span>
            </p>
            <p v-else-if="porkbunConnected" class="mt-2 text-xs text-muted">
              Click <span class="text-white/70">Replace</span> to paste new keys, or
              <span class="text-white/70">Remove</span> to delete them.
            </p>
            <p v-else class="mt-2 text-xs text-muted">
              Create keys at <span class="text-cyan">porkbun.com/account/api</span>. Enable API access
              per domain. Keys are encrypted at rest.
            </p>
          </div>

          <!-- API Keys -->
          <div class="rounded-xl border border-border/70 bg-bg/40 p-5">
            <div class="mb-1 flex items-center gap-2">
              <Icon icon="mdi:key-variant" class="h-5 w-5 text-cyan" />
              <h2 class="text-lg font-semibold text-white">API Keys</h2>
            </div>
            <p class="mb-4 text-xs text-muted">
              Use these keys to call the Servix API from scripts or CI (header <code class="text-cyan">X-API-Key</code>).
              The full key is shown only once when created.
            </p>

            <div class="mb-4 flex flex-col gap-2 sm:flex-row sm:items-center">
              <input
                v-model="newApiKeyName"
                type="text"
                placeholder="Key name (e.g. CI deploy)"
                class="min-w-0 flex-1 rounded-lg border border-border bg-input px-3 py-2 text-sm text-white placeholder-white/40 focus:border-cyan focus:outline-none"
                @keydown.enter.prevent="createKey"
              />
              <div class="flex flex-wrap items-center gap-1.5">
                <label v-for="scope in allScopes" :key="scope" class="flex cursor-pointer items-center gap-1 rounded-lg border border-border px-2 py-1.5 text-xs text-white/70">
                  <input type="checkbox" :value="scope" v-model="newApiKeyScopes" class="h-3.5 w-3.5 accent-cyan" />
                  {{ scope }}
                </label>
              </div>
              <button
                type="button"
                @click="createKey"
                :disabled="apiKeyBusy || !newApiKeyName.trim() || newApiKeyScopes.length === 0"
                class="flex shrink-0 items-center gap-1.5 rounded-lg bg-cyan px-3 py-2 text-sm font-semibold text-navy transition hover:bg-cyan-400 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Icon :icon="apiKeyBusy ? 'mdi:loading' : 'mdi:plus'" class="h-4 w-4" :class="{ 'animate-spin': apiKeyBusy }" />
                Create key
              </button>
            </div>

            <p v-if="apiKeyError" role="alert" class="mb-3 flex items-start gap-1.5 text-xs text-red-400">
              <Icon icon="mdi:alert-circle-outline" class="mt-px h-3.5 w-3.5 shrink-0" />
              <span class="min-w-0 break-all">{{ apiKeyError }}</span>
            </p>

            <div v-if="newKeyPlaintext" class="mb-4 rounded-lg border border-amber-400/40 bg-amber-500/10 p-3">
              <p class="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-amber-300">
                <Icon icon="mdi:alert-outline" class="h-4 w-4 shrink-0" />
                Copy this key now — it will not be shown again
              </p>
              <div class="flex items-center gap-2">
                <code class="min-w-0 flex-1 truncate rounded bg-black/30 px-2 py-1.5 font-mono text-xs text-white">{{ newKeyPlaintext }}</code>
                <button type="button" @click="copyNewKey" class="shrink-0 rounded border border-border px-2 py-1.5 text-xs text-white/70 transition hover:border-cyan hover:text-cyan">
                  <Icon :icon="newKeyCopied ? 'mdi:check' : 'mdi:content-copy'" class="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            <div v-if="apiKeys.length === 0" class="rounded-lg border border-dashed border-border-light px-3 py-4 text-center text-xs text-muted">
              No API keys yet.
            </div>
            <ul v-else class="space-y-2">
              <li v-for="key in apiKeys" :key="key.id" class="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-input px-3 py-2">
                <Icon icon="mdi:key-outline" class="h-4 w-4 shrink-0 text-cyan" />
                <div class="min-w-0 flex-1">
                  <p class="truncate text-sm text-white">{{ key.name }}</p>
                  <p class="font-mono text-[11px] text-muted">{{ key.prefix }}… · {{ key.scopes.join(', ') }}</p>
                </div>
                <button
                  type="button"
                  @click="revokeKey(key)"
                  :disabled="revokingKeyId === key.id"
                  class="flex shrink-0 items-center gap-1 rounded border border-red-400/40 px-2 py-1 text-xs text-red-400 transition hover:bg-red-400/10 disabled:opacity-50"
                >
                  <Icon :icon="revokingKeyId === key.id ? 'mdi:loading' : 'mdi:delete-outline'" class="h-3.5 w-3.5" :class="{ 'animate-spin': revokingKeyId === key.id }" />
                  Revoke
                </button>
              </li>
            </ul>
          </div>

          <!-- Backup & restore -->
          <div class="rounded-xl border border-border/70 bg-bg/40 p-5">
            <div class="mb-1 flex items-center gap-2">
              <Icon icon="mdi:database-export" class="h-5 w-5 text-cyan" />
              <h2 class="text-lg font-semibold text-white">Backup &amp; restore</h2>
            </div>
            <p class="mb-4 text-xs text-muted">Export the configuration (secrets are masked) or restore from a previous export.</p>
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                @click="downloadConfig"
                :disabled="backupBusy"
                class="flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-sm text-white/80 transition hover:border-cyan hover:text-cyan disabled:opacity-50"
              >
                <Icon :icon="backupBusy ? 'mdi:loading' : 'mdi:download'" class="h-4 w-4" :class="{ 'animate-spin': backupBusy }" />
                Export config
              </button>
              <label class="flex cursor-pointer items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-sm text-white/80 transition hover:border-cyan hover:text-cyan">
                <Icon icon="mdi:upload" class="h-4 w-4" />
                Import config
                <input type="file" accept="application/json,.json" class="hidden" @change="onImportFile" :disabled="backupBusy" />
              </label>
            </div>
            <p v-if="backupMessage" class="mt-3 flex items-start gap-1.5 text-xs" :class="backupOk ? 'text-emerald-400' : 'text-red-400'">
              <Icon :icon="backupOk ? 'mdi:check-circle-outline' : 'mdi:alert-circle-outline'" class="mt-px h-3.5 w-3.5 shrink-0" />
              <span class="min-w-0 break-all">{{ backupMessage }}</span>
            </p>
          </div>

          <!-- Audit log -->
          <div class="rounded-xl border border-border/70 bg-bg/40 p-5">
            <div class="mb-1 flex items-center justify-between gap-2">
              <div class="flex items-center gap-2">
                <Icon icon="mdi:clipboard-text-clock-outline" class="h-5 w-5 text-cyan" />
                <h2 class="text-lg font-semibold text-white">Audit log</h2>
              </div>
              <button
                type="button"
                @click="loadAudit"
                :disabled="auditLoading"
                class="flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-xs text-white/70 transition hover:border-cyan hover:text-cyan disabled:opacity-50"
              >
                <Icon :icon="auditLoading ? 'mdi:loading' : 'mdi:refresh'" class="h-3.5 w-3.5" :class="{ 'animate-spin': auditLoading }" />
                Refresh
              </button>
            </div>
            <p class="mb-3 text-xs text-muted">Recent configuration changes (who, what, when).</p>
            <div v-if="auditEntries.length === 0" class="rounded-lg border border-dashed border-border-light px-3 py-4 text-center text-xs text-muted">
              No changes recorded yet.
            </div>
            <ul v-else class="max-h-72 space-y-1 overflow-y-auto font-mono text-[11px]">
              <li v-for="(e, i) in auditEntries" :key="i" class="flex flex-wrap items-center gap-2 rounded border border-border/50 px-2 py-1">
                <span class="text-muted">{{ new Date(e.timestamp).toLocaleString() }}</span>
                <span class="rounded px-1" :class="e.status < 400 ? 'bg-emerald-500/10 text-emerald-400' : 'bg-red-500/10 text-red-400'">{{ e.status }}</span>
                <span class="text-cyan">{{ e.method }}</span>
                <span class="min-w-0 flex-1 truncate text-white/80">{{ e.path }}</span>
                <span class="text-muted">{{ e.actor }} · {{ e.ip }}</span>
              </li>
            </ul>
          </div>

          <!-- GitHub Accounts -->
          <div class="rounded-xl border border-border/70 bg-bg/40 p-5">
            <div class="mb-1 flex items-center gap-2">
              <img src="/github.svg" alt="GitHub" class="h-5 w-5" />
              <h2 class="text-lg font-semibold text-white">GitHub Accounts</h2>
            </div>
            <p class="mb-4 text-xs text-muted">Connect GitHub accounts to deploy applications from your repositories.</p>

            <div class="mb-4 flex items-center gap-2">
              <input
                v-model="githubTokenInput"
                type="password"
                placeholder="Paste a GitHub personal access token"
                class="w-full rounded-lg border border-border bg-input px-3 py-2 text-white placeholder-white/50 focus:border-cyan focus:outline-none"
                @keydown.enter="connectGithubAccount"
              />
              <button
                @click="connectGithubAccount"
                :disabled="githubConnecting"
                class="flex shrink-0 items-center gap-1.5 rounded-lg bg-cyan px-3 py-2 text-sm font-semibold text-navy transition hover:bg-cyan-400 focus:outline-none focus:ring-2 focus:ring-cyan/40 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Icon v-if="githubConnecting" icon="mdi:loading" class="h-4 w-4 animate-spin" />
                <span>{{ githubConnecting ? 'Connecting...' : 'Connect' }}</span>
              </button>
            </div>

            <p v-if="githubResult" class="mb-3 flex items-center gap-1.5 text-xs" :class="githubResult.ok ? 'text-cyan' : 'text-red-400'">
              <Icon :icon="githubResult.ok ? 'mdi:check-circle' : 'mdi:alert-circle'" class="h-4 w-4" />
              {{ githubResult.message }}
            </p>

            <div v-if="githubAccounts.length === 0" class="rounded-lg border border-dashed border-border-light px-4 py-6 text-center text-sm text-muted">
              No GitHub accounts connected yet.
            </div>
            <ul v-else class="space-y-2">
              <li v-for="account in githubAccounts" :key="account.id" class="flex items-center gap-3 rounded-lg border border-border bg-input p-3">
                <img v-if="account.avatar_url" :src="account.avatar_url" :alt="account.username" class="h-9 w-9 rounded-full border border-border" referrerpolicy="no-referrer" />
                <div v-else class="flex h-9 w-9 items-center justify-center rounded-full bg-bg text-cyan">
                  <Icon icon="mdi:github" class="h-5 w-5" />
                </div>
                <div class="min-w-0 flex-1">
                  <p class="truncate text-sm font-semibold text-white">{{ account.name || account.username }}</p>
                  <p class="truncate text-xs text-muted">@{{ account.username }}</p>
                </div>
                <button
                  @click="disconnectGithubAccount(account.id)"
                  class="flex shrink-0 items-center gap-1 rounded-lg border border-red-400/40 px-2.5 py-1.5 text-xs text-red-400 transition hover:border-red-400 hover:bg-red-400/10"
                >
                  <Icon icon="mdi:link-off" class="h-3.5 w-3.5" />
                  Disconnect
                </button>
              </li>
            </ul>
          </div>

          <!-- GitHub Webhook -->
          <div class="rounded-xl border border-border/70 bg-bg/40 p-5">
            <div class="mb-1 flex flex-wrap items-center justify-between gap-2">
              <h2 class="flex items-center gap-2 text-lg font-semibold text-white">
                <Icon icon="mdi:webhook" class="h-5 w-5 text-cyan" />
                GitHub Webhook
              </h2>
              <span
                class="flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium"
                :class="webhookEnabled && webhookSecretSet ? 'bg-emerald-500/10 text-emerald-400' : 'bg-white/5 text-muted'"
              >
                <Icon :icon="webhookEnabled && webhookSecretSet ? 'mdi:check-circle' : 'mdi:circle-outline'" class="h-3.5 w-3.5" />
                {{ webhookEnabled && webhookSecretSet ? 'Active' : webhookEnabled ? 'Secret required' : 'Disabled' }}
              </span>
            </div>
            <p class="mb-4 text-xs text-muted">
              Redeploy applications automatically when code is pushed to GitHub. Add the endpoint and secret below to your repository's webhook settings (Settings → Webhooks).
            </p>

            <!-- Enable toggle -->
            <label class="mb-4 flex cursor-pointer items-start gap-3 rounded-lg border border-border bg-input p-3 transition hover:border-cyan">
              <input
                type="checkbox"
                v-model="config.webhook.enabled"
                class="mt-0.5 h-4 w-4 accent-cyan"
              />
              <span class="min-w-0">
                <span class="block text-sm font-medium text-white">Enable webhook receiver</span>
                <span class="block text-xs text-muted">When off, deliveries to the endpoint are rejected with 404.</span>
              </span>
            </label>

            <!-- Payload URL -->
            <div class="mb-4">
              <label class="mb-1 block text-sm text-white/70">Payload URL</label>

              <!-- Choose IP or hostname -->
              <div class="mb-2 grid gap-2 sm:grid-cols-2">
                <label
                  v-for="opt in webhookUrlOptions"
                  :key="opt.mode"
                  class="flex cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 transition"
                  :class="[
                    webhookUrlMode === opt.mode && opt.url ? 'border-cyan bg-cyan/5 ring-1 ring-cyan/40' : 'border-border bg-input',
                    opt.url ? 'hover:border-cyan' : 'cursor-not-allowed opacity-50',
                  ]"
                >
                  <input
                    type="radio"
                    name="webhook-url-mode"
                    :value="opt.mode"
                    v-model="webhookUrlMode"
                    :disabled="!opt.url"
                    class="mt-0.5 h-4 w-4 accent-cyan"
                  />
                  <span class="min-w-0">
                    <span class="flex items-center gap-1.5 text-sm font-medium text-white">
                      <Icon :icon="opt.mode === 'ip' ? 'mdi:ip-outline' : 'mdi:dns-outline'" class="h-4 w-4 text-cyan" />
                      {{ opt.label }}
                    </span>
                    <span class="block truncate font-mono text-xs text-muted">{{ opt.host ?? 'Not detected' }}</span>
                  </span>
                </label>
              </div>

              <!-- Scheme + port -->
              <div class="mb-2 flex flex-wrap items-center gap-2">
                <select
                  v-model="webhookScheme"
                  class="rounded-lg border border-border bg-input px-2.5 py-2 text-sm text-white focus:border-cyan focus:outline-none"
                  title="Scheme"
                >
                  <option value="http">http</option>
                  <option value="https">https</option>
                </select>
                <div class="flex items-center gap-1">
                  <span class="text-sm text-muted">:</span>
                  <input
                    v-model="webhookPort"
                    type="text"
                    inputmode="numeric"
                    placeholder="default"
                    class="w-24 rounded-lg border border-border bg-input px-2.5 py-2 font-mono text-sm text-white placeholder-white/40 focus:border-cyan focus:outline-none"
                    title="Port (leave empty for the default)"
                  />
                </div>
                <span class="text-xs text-muted">Leave the port empty to use the default for the scheme.</span>
              </div>

              <div class="flex items-center gap-2">
                <input
                  :value="webhookEndpoint"
                  readonly
                  :placeholder="webhookAddresses ? 'No address detected' : 'Loading address…'"
                  class="w-full rounded-lg border border-border bg-input px-3 py-2 font-mono text-sm text-white placeholder-white/40 focus:outline-none"
                  @focus="($event.target as HTMLInputElement).select()"
                />
                <button
                  type="button"
                  @click="copyWebhookValue(webhookEndpoint, 'Payload URL')"
                  :disabled="!webhookEndpoint"
                  class="flex shrink-0 items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-sm text-white/70 transition hover:border-cyan hover:text-cyan focus:outline-none focus:ring-2 focus:ring-cyan/30 disabled:cursor-not-allowed disabled:opacity-50"
                  title="Copy payload URL"
                >
                  <Icon icon="mdi:content-copy" class="h-4 w-4" />
                  Copy
                </button>
                <button
                  type="button"
                  @click="useWebhookUrl"
                  :disabled="!webhookEndpoint || webhookUsingUrl"
                  class="flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-semibold transition focus:outline-none focus:ring-2 disabled:cursor-not-allowed disabled:opacity-50"
                  :class="webhookPublicUrlInUse
                    ? 'border border-emerald-400/40 text-emerald-400'
                    : 'bg-cyan text-navy hover:bg-cyan-400 focus:ring-cyan/40'"
                  :title="webhookPublicUrlInUse ? 'Already set as the public URL' : 'Set this origin as the public URL for auto-deploy and save'"
                >
                  <Icon :icon="webhookUsingUrl ? 'mdi:loading' : webhookPublicUrlInUse ? 'mdi:check' : 'mdi:check-bold'" class="h-4 w-4" :class="{ 'animate-spin': webhookUsingUrl }" />
                  {{ webhookUsingUrl ? 'Saving…' : webhookPublicUrlInUse ? 'In use' : 'Use' }}
                </button>
              </div>
              <p class="mt-1 text-xs text-muted">
                GitHub must be able to reach this address. Use the public IP or a domain pointing at this server. Set content type to
                <span class="font-mono text-white/70">application/json</span> and choose the <span class="font-mono text-white/70">push</span> event.
              </p>

              <div class="mt-3">
                <label class="mb-1 block text-sm text-white/70">Public URL for auto-deploy</label>
                <input
                  v-model="webhookPublicUrl"
                  type="url"
                  placeholder="https://example.com"
                  class="w-full rounded-lg border border-border bg-input px-3 py-2 font-mono text-sm text-white placeholder-white/40 focus:border-cyan focus:outline-none"
                />
                <p class="mt-1 text-xs text-muted">
                  Used when Auto-deploy creates webhooks on GitHub. Leave empty to use the address this page is opened from.
                </p>
              </div>
            </div>

            <!-- Secret -->
            <div class="mb-4">
              <label class="mb-1 block text-sm text-white/70">Secret key</label>
              <div class="flex flex-wrap items-center gap-2">
                <div class="relative min-w-0 flex-1">
                  <input
                    v-model="config.webhook.secret"
                    :type="webhookSecretVisible ? 'text' : 'password'"
                    :placeholder="webhookSecretMasked ? 'Secret is set — generate a new one to replace it' : 'Generate or paste a secret'"
                    autocomplete="off"
                    spellcheck="false"
                    class="w-full rounded-lg border border-border bg-input px-3 py-2 pr-10 font-mono text-sm text-white placeholder-white/50 focus:border-cyan focus:outline-none"
                  />
                  <button
                    type="button"
                    @click="webhookSecretVisible = !webhookSecretVisible"
                    class="absolute right-2 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded text-white/50 transition hover:text-white"
                    :aria-label="webhookSecretVisible ? 'Hide secret' : 'Show secret'"
                    :title="webhookSecretVisible ? 'Hide secret' : 'Show secret'"
                  >
                    <Icon :icon="webhookSecretVisible ? 'mdi:eye-off-outline' : 'mdi:eye-outline'" class="h-4 w-4" />
                  </button>
                </div>
                <button
                  type="button"
                  @click="generateWebhookSecret"
                  :disabled="webhookGenerating"
                  class="flex shrink-0 items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-sm text-white/70 transition hover:border-cyan hover:text-cyan focus:outline-none focus:ring-2 focus:ring-cyan/30 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Icon :icon="webhookGenerating ? 'mdi:loading' : 'mdi:dice-multiple'" class="h-4 w-4" :class="{ 'animate-spin': webhookGenerating }" />
                  {{ webhookSecretSet && !webhookSecretMasked ? 'Regenerate' : 'Generate' }}
                </button>
                <button
                  v-if="webhookSecretSet"
                  type="button"
                  @click="copyWebhookValue(config.webhook.secret, 'Secret')"
                  :disabled="webhookSecretMasked"
                  class="flex shrink-0 items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-sm text-white/70 transition hover:border-cyan hover:text-cyan focus:outline-none focus:ring-2 focus:ring-cyan/30 disabled:cursor-not-allowed disabled:opacity-50"
                  title="Copy secret (generate a new one if the stored value is hidden)"
                >
                  <Icon icon="mdi:content-copy" class="h-4 w-4" />
                  Copy
                </button>
                <button
                  v-if="webhookSecretSet"
                  type="button"
                  @click="clearWebhookSecret"
                  class="flex shrink-0 items-center gap-1.5 rounded-lg border border-red-400/40 px-3 py-2 text-sm text-red-400 transition hover:border-red-400 hover:bg-red-400/10 focus:outline-none focus:ring-2 focus:ring-red-400/30"
                  title="Clear the stored secret"
                >
                  <Icon icon="mdi:link-off" class="h-4 w-4" />
                  Clear
                </button>
              </div>
              <p v-if="webhookSecretMasked" class="mt-1 flex items-center gap-1.5 text-xs text-amber-400">
                <Icon icon="mdi:shield-lock-outline" class="h-3.5 w-3.5" />
                A secret is stored (encrypted). It is never sent back to the browser — generate a new one to see and copy it.
              </p>
              <p v-else class="mt-1 text-xs text-muted">Used to verify the X-Hub-Signature-256 header so only GitHub can trigger deploys. Stored encrypted.</p>
            </div>

            <p v-if="webhookResult" class="mb-3 flex items-center gap-1.5 text-xs" :class="webhookResult.ok ? 'text-cyan' : 'text-red-400'" role="status">
              <Icon :icon="webhookResult.ok ? 'mdi:check-circle' : 'mdi:alert-circle'" class="h-4 w-4 shrink-0" />
              {{ webhookResult.message }}
            </p>

            <div class="rounded-lg border border-border/70 bg-bg/40 p-3 text-xs text-muted">
              <p class="mb-1 flex items-center gap-1.5 font-medium text-white/70">
                <Icon icon="mdi:information-outline" class="h-3.5 w-3.5 text-cyan" />
                How it works
              </p>
              <ul class="space-y-1">
                <li class="flex items-start gap-2"><Icon icon="mdi:circle-small" class="mt-0.5 h-3.5 w-3.5 shrink-0 text-cyan" /><span>Each push is verified with the secret, then matched to applications by repository — and only deploys an application when the push targets that application's configured branch.</span></li>
                <li class="flex items-start gap-2"><Icon icon="mdi:circle-small" class="mt-0.5 h-3.5 w-3.5 shrink-0 text-cyan" /><span>Matching applications are redeployed with zero downtime; progress shows on the Deploy page.</span></li>
                <li class="flex items-start gap-2"><Icon icon="mdi:circle-small" class="mt-0.5 h-3.5 w-3.5 shrink-0 text-cyan" /><span>Changes take effect after you click <span class="font-semibold text-white/70">Save</span>.</span></li>
              </ul>
            </div>
          </div>
        </div>
        <div v-if="activeTab === 'domains'" class="space-y-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h2 class="text-lg font-semibold text-white">Servers / Domains</h2>
            <div class="flex flex-wrap items-center gap-2">
              <div v-if="config.servers && config.servers.length > 0" class="relative">
                <Icon icon="mdi:magnify" class="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                <input
                  v-model="domainSearch"
                  type="search"
                  placeholder="Search domains"
                  class="w-44 rounded-lg border border-border bg-input py-1.5 pl-8 pr-3 text-sm text-white placeholder-white/40 focus:border-cyan focus:outline-none focus:ring-2 focus:ring-cyan/20"
                />
              </div>
              <button @click="openAddWildcard" class="flex items-center gap-2 rounded-lg border border-border px-3 py-1.5 font-semibold text-white/70 transition hover:border-cyan hover:text-cyan" title="Add a wildcard domain like *.example.com">
                <Icon icon="mdi:asterisk" class="h-4 w-4" />
                Add Wildcard
              </button>
              <button @click="openAddDomain" class="flex items-center gap-2 rounded-lg bg-cyan px-3 py-1.5 font-semibold text-navy transition hover:bg-cyan-400" title="Add a root domain">
                <Icon icon="mdi:plus" class="h-4 w-4" />
                Add Domain
              </button>
              <div class="flex items-center overflow-hidden rounded-lg border border-border">
                <button
                  @click="domainViewMode = 'table'"
                  class="flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium transition"
                  :class="domainViewMode === 'table' ? 'bg-cyan/15 text-cyan' : 'text-muted hover:text-white'"
                  title="Table view"
                >
                  <Icon icon="mdi:table" class="h-4 w-4" />
                </button>
                <button
                  @click="domainViewMode = 'cards'"
                  class="flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium transition"
                  :class="domainViewMode === 'cards' ? 'bg-cyan/15 text-cyan' : 'text-muted hover:text-white'"
                  title="Card view"
                >
                  <Icon icon="mdi:view-list" class="h-4 w-4" />
                </button>
              </div>
            </div>
          </div>

          <!-- No search results -->
          <div v-if="config.servers && config.servers.length > 0 && domainTree.length === 0" class="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border-light bg-card/40 px-6 py-12 text-center">
            <Icon icon="mdi:file-search-outline" class="mb-3 h-8 w-8 text-muted" />
            <p class="text-sm text-muted">No domains match “{{ domainSearch }}”.</p>
            <button @click="domainSearch = ''" class="mt-3 rounded-lg border border-border px-3 py-1.5 text-xs text-white/70 transition hover:border-cyan hover:text-cyan">
              Clear search
            </button>
          </div>

          <!-- Empty state -->
          <div v-if="!config.servers || config.servers.length === 0" class="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border-light bg-card/40 px-6 py-16 text-center">
            <div class="mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-bg">
              <Icon icon="mdi:web" class="h-8 w-8 text-muted" />
            </div>
            <h3 class="mb-1 text-lg font-semibold text-white">No domains yet</h3>
            <p class="mb-6 max-w-sm text-sm text-muted">Add your first domain to start proxying traffic. You can configure SSL, Cloudflare, and locations.</p>
            <button @click="openAddDomain" class="flex items-center gap-1.5 rounded-lg bg-cyan px-4 py-2 text-sm font-semibold text-navy transition hover:bg-cyan-400 focus:outline-none focus:ring-2 focus:ring-cyan/40">
              <Icon icon="mdi:plus" class="h-4 w-4" />
              Add your first domain
            </button>
          </div>

          <!-- Table view -->
          <div v-if="domainViewMode === 'table' && config.servers && config.servers.length > 0 && domainRows.length > 0" class="overflow-hidden rounded-xl border border-border/60 bg-card">
            <div class="overflow-x-auto">
              <table class="w-full text-left text-sm">
                <thead class="border-b border-border/60 bg-bg/40 text-xs uppercase tracking-wide text-muted">
                  <tr>
                    <th class="px-4 py-3 font-medium">Domain</th>
                    <th class="px-4 py-3 font-medium">Type</th>
                    <th class="px-4 py-3 font-medium">Port</th>
                    <th class="px-4 py-3 font-medium">SSL</th>
                    <th class="px-4 py-3 font-medium">Target</th>
                    <th class="px-4 py-3 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-border/40">
                  <tr v-for="row in domainRows" :key="row.index" class="transition hover:bg-white/[0.03]">
                    <td class="max-w-[260px] px-4 py-3">
                      <a
                        :href="domainUrl(row.server.server_name)"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="inline-flex items-center gap-1.5 break-all font-medium text-white transition hover:text-cyan hover:underline"
                        :title="`Open ${row.server.server_name} in a new tab`"
                      >
                        <span class="truncate">{{ row.server.server_name || 'Unnamed domain' }}</span>
                        <Icon icon="mdi:open-in-new" class="h-3.5 w-3.5 shrink-0 text-muted" />
                      </a>
                    </td>
                    <td class="px-4 py-3">
                      <span
                        class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                        :class="row.kind === 'root' ? 'bg-cyan-500/10 text-cyan' : row.kind === 'wildcard' ? 'bg-violet-500/10 text-violet-400' : 'bg-white/5 text-muted'"
                      >
                        <Icon :icon="row.kind === 'root' ? 'mdi:earth' : row.kind === 'wildcard' ? 'mdi:asterisk' : 'mdi:subdirectory-arrow-right'" class="h-3 w-3" />
                        {{ row.kind === 'root' ? 'Root' : row.kind === 'wildcard' ? 'Wildcard' : 'Subdomain' }}
                      </span>
                    </td>
                    <td class="px-4 py-3 tabular-nums text-muted">{{ row.server.listen }}</td>
                    <td class="px-4 py-3">
                      <span :class="sslBadgeColor(row.server.ssl_mode)" class="font-medium">{{ sslBadgeLabel(row.server.ssl_mode) }}</span>
                    </td>
                    <td class="px-4 py-3">
                      <span class="inline-flex items-center gap-1.5 text-muted">
                        <Icon :icon="serverTypeIcon(row.server)" class="h-4 w-4" />
                        {{ serverTypeLabel(row.server) }}
                      </span>
                    </td>
                    <td class="px-4 py-3">
                      <div class="flex items-center justify-end gap-1">
                        <button @click="openEditDomain(row.index)" class="rounded-lg border border-border p-1.5 text-muted transition hover:border-cyan/50 hover:bg-cyan/10 hover:text-cyan" title="Edit">
                          <Icon icon="mdi:pencil-outline" class="h-4 w-4" />
                        </button>
                        <button @click="removeServer(row.index)" class="rounded-lg border border-border p-1.5 text-muted transition hover:border-red-400/50 hover:bg-red-500/10 hover:text-red-400" title="Remove">
                          <Icon icon="mdi:trash-can-outline" class="h-4 w-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <!-- Domain tree: root -> subdomains / wildcards (card view) -->
          <template v-if="domainViewMode === 'cards'">
          <div
            v-for="group in domainTree"
            :key="group.root"
            class="space-y-2 rounded-xl border border-border/60 bg-input/60 p-3 sm:p-4"
          >
            <!-- Group header -->
            <div class="flex flex-wrap items-center gap-2">
              <button
                v-if="groupSubdomainCount(group) > 0"
                @click="toggleGroup(group.root)"
                class="flex items-center gap-1.5 text-sm font-semibold text-white transition hover:text-cyan"
                :aria-expanded="!collapsedGroups[group.root]"
                :title="collapsedGroups[group.root] ? 'Expand subdomains' : 'Collapse subdomains'"
              >
                <Icon :icon="collapsedGroups[group.root] ? 'mdi:chevron-down' : 'mdi:chevron-up'" class="h-4 w-4 text-muted" />
                <Icon icon="mdi:earth" class="h-4 w-4 text-cyan" />
                <span class="break-all">{{ group.root || 'Unnamed domains' }}</span>
              </button>
              <span v-else class="flex items-center gap-1.5 text-sm font-semibold text-white">
                <Icon icon="mdi:earth" class="h-4 w-4 text-cyan" />
                <span class="break-all">{{ group.root || 'Unnamed domains' }}</span>
              </span>
              <span
                v-if="groupSubdomainCount(group) > 0"
                class="inline-flex items-center gap-1 rounded-full bg-white/5 px-2 py-0.5 text-[11px] font-medium text-muted"
              >
                <Icon icon="mdi:subdirectory-arrow-right" class="h-3 w-3" />
                {{ groupSubdomainCount(group) }} subdomain{{ groupSubdomainCount(group) === 1 ? '' : 's' }}
              </span>
              <span
                v-if="!group.rootServer && group.root"
                class="flex items-center gap-1 rounded-full bg-yellow-500/10 px-2 py-0.5 text-xs font-medium text-yellow-400"
              >
                <Icon icon="mdi:alert-circle" class="h-3.5 w-3.5" />
                Root domain not configured
              </span>
              <button
                v-if="!group.rootServer && group.root"
                @click="openAddRootDomain(group.root)"
                class="ml-auto flex items-center gap-1.5 rounded-lg border border-yellow-400/40 px-2.5 py-1 text-xs text-yellow-400 transition hover:border-yellow-400 hover:bg-yellow-400/10"
                title="Configure this root domain"
              >
                <Icon icon="mdi:plus" class="h-3.5 w-3.5" />
                Add root domain
              </button>
            </div>

            <!-- Root card -->
            <div
              v-if="group.rootServer"
              class="group rounded-xl border border-border bg-card p-4 shadow-card transition hover:border-border-light"
            >
              <div class="flex flex-wrap items-start justify-between gap-3">
                <div class="flex min-w-0 items-center gap-3">
                  <div class="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-cyan/20 bg-cyan/10 text-lg font-semibold text-cyan">
                    {{ (group.rootServer.server.server_name || '?').charAt(0).toUpperCase() }}
                  </div>
                  <div class="min-w-0">
                    <div class="flex flex-wrap items-center gap-2">
                      <a
                        :href="domainUrl(group.rootServer.server.server_name)"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="inline-flex items-center gap-1 break-all font-semibold text-white transition hover:text-cyan hover:underline"
                        :title="`Open ${group.rootServer.server.server_name} in a new tab`"
                      >
                        {{ group.rootServer.server.server_name || 'Unnamed domain' }}
                        <Icon icon="mdi:open-in-new" class="h-3.5 w-3.5 shrink-0 text-muted" />
                      </a>
                      <span class="flex items-center gap-1 rounded-full bg-cyan-500/10 px-2 py-0.5 text-[11px] font-medium text-cyan">
                        <Icon icon="mdi:earth" class="h-3 w-3" />
                        Root
                      </span>
                    </div>
                    <div class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                      <span class="text-muted">port {{ group.rootServer.server.listen }}</span>
                      <span class="select-none text-border-light" aria-hidden="true">·</span>
                      <span class="flex items-center gap-1 text-muted">
                        <Icon :icon="serverTypeIcon(group.rootServer.server)" class="h-3.5 w-3.5" />
                        {{ serverTypeLabel(group.rootServer.server) }}
                      </span>
                      <span class="select-none text-border-light" aria-hidden="true">·</span>
                      <span :class="sslBadgeColor(group.rootServer.server.ssl_mode)" class="font-medium">{{ sslBadgeLabel(group.rootServer.server.ssl_mode) }}</span>
                    </div>
                  </div>
                </div>
                <div class="flex flex-wrap items-center justify-end gap-1.5">
                  <button @click="openAddSubdomain(group.rootServer.server)" class="flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs text-muted transition hover:border-cyan/50 hover:bg-cyan/10 hover:text-cyan" title="Add a subdomain under this domain">
                    <Icon icon="mdi:subdirectory-arrow-right" class="h-3.5 w-3.5" />
                    Add subdomain
                  </button>
                  <button @click="openEditDomain(group.rootServer.index)" class="flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs text-muted transition hover:border-cyan/50 hover:bg-cyan/10 hover:text-cyan">
                    <Icon icon="mdi:pencil-outline" class="h-3.5 w-3.5" />
                    Edit
                  </button>
                  <button @click="removeServer(group.rootServer.index)" class="flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs text-muted transition hover:border-red-400/50 hover:bg-red-500/10 hover:text-red-400">
                    <Icon icon="mdi:trash-can-outline" class="h-3.5 w-3.5" />
                    Remove
                  </button>
                </div>
              </div>

              <!-- Cloudflare zone status -->
              <div v-if="group.rootServer.server.cloudflare?.enabled" class="mt-3 flex flex-wrap items-center gap-2 border-t border-border/60 pt-3 text-xs">
                <span class="flex items-center gap-1 font-medium text-orange-400">
                  <Icon icon="mdi:cloud-outline" class="h-3.5 w-3.5" />
                  Cloudflare
                </span>

                <template v-if="zoneStatus[cleanDomain(group.rootServer.server)]?.loading">
                  <span class="inline-flex items-center gap-1 rounded-full bg-white/5 px-2 py-0.5 text-[11px] font-medium text-muted">
                    <Icon icon="mdi:loading" class="h-3 w-3 animate-spin" />
                    Checking zone…
                  </span>
                </template>

                <template v-else-if="zoneStatus[cleanDomain(group.rootServer.server)]?.error">
                  <span class="inline-flex items-center gap-1 rounded-full bg-red-500/10 px-2 py-0.5 text-[11px] font-medium text-red-400" :title="zoneStatus[cleanDomain(group.rootServer.server)].error ?? ''">
                    <Icon icon="mdi:alert-circle" class="h-3 w-3" />
                    {{ zoneStatus[cleanDomain(group.rootServer.server)].error }}
                  </span>
                </template>

                <template v-else-if="zoneBadge(cleanDomain(group.rootServer.server))">
                  <span :class="zoneBadge(cleanDomain(group.rootServer.server))!.cls" class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium">
                    <Icon :icon="zoneBadge(cleanDomain(group.rootServer.server))!.icon" class="h-3 w-3" />
                    {{ zoneBadge(cleanDomain(group.rootServer.server))!.label }}
                  </span>
                  <span v-if="zoneStatus[cleanDomain(group.rootServer.server)]?.data?.zone?.paused" class="inline-flex items-center gap-1 rounded-full bg-white/5 px-2 py-0.5 text-[11px] font-medium text-muted">
                    <Icon icon="mdi:pause-circle-outline" class="h-3 w-3" />
                    Paused
                  </span>
                  <span v-if="zoneStatus[cleanDomain(group.rootServer.server)]?.data?.zone?.ssl_mode" class="inline-flex items-center gap-1 rounded-full bg-white/5 px-2 py-0.5 text-[11px] font-medium text-muted">
                    <Icon icon="mdi:shield-lock-outline" class="h-3 w-3" />
                    SSL: {{ zoneStatus[cleanDomain(group.rootServer.server)]?.data?.zone?.ssl_mode }}
                  </span>
                  <span
                    v-if="sslCertBadge(cleanDomain(group.rootServer.server))"
                    :class="sslCertBadge(cleanDomain(group.rootServer.server))!.cls"
                    class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                    :title="sslCertBadge(cleanDomain(group.rootServer.server))!.title"
                  >
                    <Icon :icon="sslCertBadge(cleanDomain(group.rootServer.server))!.icon" class="h-3 w-3" :class="{ 'animate-spin': sslCertBadge(cleanDomain(group.rootServer.server))!.spin }" />
                    {{ sslCertBadge(cleanDomain(group.rootServer.server))!.label }}
                  </span>
                </template>

                <button
                  @click="refreshZoneStatus(group.rootServer.server)"
                  :disabled="zoneStatus[cleanDomain(group.rootServer.server)]?.loading"
                  class="ml-auto inline-flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-[11px] font-medium text-muted transition hover:border-cyan/50 hover:bg-cyan/10 hover:text-cyan disabled:cursor-not-allowed disabled:opacity-50"
                  :title="zoneStatus[cleanDomain(group.rootServer.server)]?.error ? 'Retry' : 'Refresh zone status'"
                  aria-label="Refresh Cloudflare zone status"
                >
                  <Icon icon="mdi:refresh" class="h-3 w-3" :class="{ 'animate-spin': zoneStatus[cleanDomain(group.rootServer.server)]?.loading }" />
                  {{ zoneStatus[cleanDomain(group.rootServer.server)]?.error ? 'Retry' : 'Refresh' }}
                </button>
              </div>

              <!-- Let's Encrypt certificate status -->
              <div v-if="group.rootServer.server.ssl_mode === 'letsencrypt'" class="mt-3 flex flex-wrap items-center gap-2 border-t border-border/60 pt-3 text-xs">
                <span class="flex items-center gap-1 font-medium text-cyan">
                  <Icon icon="mdi:shield-check" class="h-3.5 w-3.5" />
                  Let's Encrypt
                </span>

                <template v-if="certStatus[cleanDomain(group.rootServer.server)]?.loading">
                  <span class="inline-flex items-center gap-1 rounded-full bg-white/5 px-2 py-0.5 text-[11px] font-medium text-muted">
                    <Icon icon="mdi:loading" class="h-3 w-3 animate-spin" />
                    Checking certificate…
                  </span>
                </template>

                <template v-else-if="certStatus[cleanDomain(group.rootServer.server)]?.error">
                  <span class="inline-flex items-center gap-1 rounded-full bg-red-500/10 px-2 py-0.5 text-[11px] font-medium text-red-400" :title="certStatus[cleanDomain(group.rootServer.server)].error ?? ''">
                    <Icon icon="mdi:alert-circle" class="h-3 w-3" />
                    {{ certStatus[cleanDomain(group.rootServer.server)].error }}
                  </span>
                </template>

                <template v-else-if="certBadge(cleanDomain(group.rootServer.server))">
                  <span :class="certBadge(cleanDomain(group.rootServer.server))!.cls" class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium" :title="certBadge(cleanDomain(group.rootServer.server))!.title">
                    <Icon :icon="certBadge(cleanDomain(group.rootServer.server))!.icon" class="h-3 w-3" :class="{ 'animate-spin': certBadge(cleanDomain(group.rootServer.server))!.spin }" />
                    {{ certBadge(cleanDomain(group.rootServer.server))!.label }}
                  </span>
                  <span v-if="certExpiryInfo(cleanDomain(group.rootServer.server))" :class="certExpiryInfo(cleanDomain(group.rootServer.server))!.cls" class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium">
                    <Icon icon="mdi:clock-outline" class="h-3 w-3" />
                    {{ certExpiryInfo(cleanDomain(group.rootServer.server))!.label }}
                  </span>
                </template>

                <button
                  v-if="certStatus[cleanDomain(group.rootServer.server)]?.data?.issuance?.phase === 'error'"
                  @click="retryCert(group.rootServer.server)"
                  class="inline-flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-[11px] font-medium text-muted transition hover:border-cyan/50 hover:bg-cyan/10 hover:text-cyan"
                  title="Retry the certificate request"
                >
                  <Icon icon="mdi:refresh" class="h-3 w-3" />
                  Retry
                </button>

                <button
                  @click="refreshCertStatus(group.rootServer.server)"
                  :disabled="certStatus[cleanDomain(group.rootServer.server)]?.loading"
                  class="ml-auto inline-flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-[11px] font-medium text-muted transition hover:border-cyan/50 hover:bg-cyan/10 hover:text-cyan disabled:cursor-not-allowed disabled:opacity-50"
                  :title="certStatus[cleanDomain(group.rootServer.server)]?.error ? 'Retry' : 'Refresh certificate status'"
                  aria-label="Refresh Let's Encrypt certificate status"
                >
                  <Icon icon="mdi:refresh" class="h-3 w-3" :class="{ 'animate-spin': certStatus[cleanDomain(group.rootServer.server)]?.loading }" />
                  {{ certStatus[cleanDomain(group.rootServer.server)]?.error ? 'Retry' : 'Refresh' }}
                </button>
              </div>

              <!-- Inline issuance error -->
              <p v-if="certStatus[cleanDomain(group.rootServer.server)]?.data?.issuance?.phase === 'error'" class="mt-2 text-xs text-red-400">
                {{ certStatus[cleanDomain(group.rootServer.server)]?.data?.issuance?.error ?? '' }}
              </p>
            </div>

            <!-- Subdomains + wildcards -->
            <div
              v-if="!collapsedGroups[group.root] && (group.children.length > 0 || group.wildcards.length > 0)"
              class="ml-2 space-y-2 border-l-2 border-cyan/30 pl-3 sm:ml-4 sm:pl-4"
            >
              <!-- Subdomain cards -->
              <div
                v-for="child in group.children"
                :key="child.index"
                class="group rounded-xl border border-border bg-card p-3 transition hover:border-border-light sm:p-4"
              >
                <div class="flex flex-wrap items-start justify-between gap-3">
                  <div class="flex min-w-0 items-center gap-3">
                    <div class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-cyan/20 bg-cyan/10 text-cyan">
                      <Icon icon="mdi:subdirectory-arrow-right" class="h-4 w-4" />
                    </div>
                    <div class="min-w-0">
                      <div class="flex flex-wrap items-center gap-2">
                        <a
                          :href="domainUrl(child.server.server_name)"
                          target="_blank"
                          rel="noopener noreferrer"
                          class="inline-flex items-center gap-1 break-all font-semibold text-white transition hover:text-cyan hover:underline"
                          :title="`Open ${child.server.server_name} in a new tab`"
                        >
                          {{ child.label }}
                          <Icon icon="mdi:open-in-new" class="h-3.5 w-3.5 shrink-0 text-muted" />
                        </a>
                        <span class="inline-flex items-center gap-1 rounded-full bg-white/5 px-2 py-0.5 text-[11px] font-medium text-muted">
                          <Icon icon="mdi:subdirectory-arrow-right" class="h-3 w-3" />
                          Subdomain
                        </span>
                      </div>
                      <div class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                        <span class="break-all text-muted">{{ child.server.server_name }}</span>
                        <span class="select-none text-border-light" aria-hidden="true">·</span>
                        <span class="text-muted">port {{ child.server.listen }}</span>
                        <span class="select-none text-border-light" aria-hidden="true">·</span>
                        <span class="flex items-center gap-1 text-muted">
                          <Icon :icon="serverTypeIcon(child.server)" class="h-3.5 w-3.5" />
                          {{ serverTypeLabel(child.server) }}
                        </span>
                        <span class="select-none text-border-light" aria-hidden="true">·</span>
                        <span :class="sslBadgeColor(child.server.ssl_mode)" class="font-medium">{{ sslBadgeLabel(child.server.ssl_mode) }}</span>
                      </div>
                    </div>
                  </div>
                  <div class="flex flex-wrap items-center justify-end gap-1.5">
                    <button @click="openAddSubdomain(child.server)" class="flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs text-muted transition hover:border-cyan/50 hover:bg-cyan/10 hover:text-cyan" :title="`Add a subdomain under ${child.server.server_name}`">
                      <Icon icon="mdi:subdirectory-arrow-right" class="h-3.5 w-3.5" />
                      Add subdomain
                    </button>
                    <button @click="openEditDomain(child.index)" class="flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs text-muted transition hover:border-cyan/50 hover:bg-cyan/10 hover:text-cyan">
                      <Icon icon="mdi:pencil-outline" class="h-3.5 w-3.5" />
                      Edit
                    </button>
                    <button @click="removeServer(child.index)" class="flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs text-muted transition hover:border-red-400/50 hover:bg-red-500/10 hover:text-red-400">
                      <Icon icon="mdi:trash-can-outline" class="h-3.5 w-3.5" />
                      Remove
                    </button>
                  </div>
                </div>

                <!-- Cloudflare zone status -->
                <div v-if="child.server.cloudflare?.enabled" class="mt-3 flex flex-wrap items-center gap-2 border-t border-border/60 pt-3 text-xs">
                  <span class="flex items-center gap-1 font-medium text-orange-400">
                    <Icon icon="mdi:cloud-outline" class="h-3.5 w-3.5" />
                    Cloudflare
                  </span>

                  <template v-if="zoneStatus[cleanDomain(child.server)]?.loading">
                    <span class="inline-flex items-center gap-1 rounded-full bg-white/5 px-2 py-0.5 text-[11px] font-medium text-muted">
                      <Icon icon="mdi:loading" class="h-3 w-3 animate-spin" />
                      Checking zone…
                    </span>
                  </template>

                  <template v-else-if="zoneStatus[cleanDomain(child.server)]?.error">
                    <span class="inline-flex items-center gap-1 rounded-full bg-red-500/10 px-2 py-0.5 text-[11px] font-medium text-red-400" :title="zoneStatus[cleanDomain(child.server)].error ?? ''">
                      <Icon icon="mdi:alert-circle" class="h-3 w-3" />
                      {{ zoneStatus[cleanDomain(child.server)].error }}
                    </span>
                  </template>

                  <template v-else-if="zoneBadge(cleanDomain(child.server))">
                    <span :class="zoneBadge(cleanDomain(child.server))!.cls" class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium">
                      <Icon :icon="zoneBadge(cleanDomain(child.server))!.icon" class="h-3 w-3" />
                      {{ zoneBadge(cleanDomain(child.server))!.label }}
                    </span>
                    <span v-if="zoneStatus[cleanDomain(child.server)]?.data?.zone?.paused" class="inline-flex items-center gap-1 rounded-full bg-white/5 px-2 py-0.5 text-[11px] font-medium text-muted">
                      <Icon icon="mdi:pause-circle-outline" class="h-3 w-3" />
                      Paused
                    </span>
                    <span v-if="zoneStatus[cleanDomain(child.server)]?.data?.zone?.ssl_mode" class="inline-flex items-center gap-1 rounded-full bg-white/5 px-2 py-0.5 text-[11px] font-medium text-muted">
                      <Icon icon="mdi:shield-lock-outline" class="h-3 w-3" />
                      SSL: {{ zoneStatus[cleanDomain(child.server)]?.data?.zone?.ssl_mode }}
                    </span>
                    <span
                      v-if="sslCertBadge(cleanDomain(child.server))"
                      :class="sslCertBadge(cleanDomain(child.server))!.cls"
                      class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                      :title="sslCertBadge(cleanDomain(child.server))!.title"
                    >
                      <Icon :icon="sslCertBadge(cleanDomain(child.server))!.icon" class="h-3 w-3" :class="{ 'animate-spin': sslCertBadge(cleanDomain(child.server))!.spin }" />
                      {{ sslCertBadge(cleanDomain(child.server))!.label }}
                    </span>
                  </template>

                  <button
                    @click="refreshZoneStatus(child.server)"
                    :disabled="zoneStatus[cleanDomain(child.server)]?.loading"
                    class="ml-auto inline-flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-[11px] font-medium text-muted transition hover:border-cyan/50 hover:bg-cyan/10 hover:text-cyan disabled:cursor-not-allowed disabled:opacity-50"
                    :title="zoneStatus[cleanDomain(child.server)]?.error ? 'Retry' : 'Refresh zone status'"
                    aria-label="Refresh Cloudflare zone status"
                  >
                    <Icon icon="mdi:refresh" class="h-3 w-3" :class="{ 'animate-spin': zoneStatus[cleanDomain(child.server)]?.loading }" />
                    {{ zoneStatus[cleanDomain(child.server)]?.error ? 'Retry' : 'Refresh' }}
                  </button>
                </div>

                <!-- Let's Encrypt certificate status -->
                <div v-if="child.server.ssl_mode === 'letsencrypt'" class="mt-3 flex flex-wrap items-center gap-2 border-t border-border/60 pt-3 text-xs">
                  <span class="flex items-center gap-1 font-medium text-cyan">
                    <Icon icon="mdi:shield-check" class="h-3.5 w-3.5" />
                    Let's Encrypt
                  </span>
                  <template v-if="certStatus[cleanDomain(child.server)]?.loading">
                    <span class="inline-flex items-center gap-1 rounded-full bg-white/5 px-2 py-0.5 text-[11px] font-medium text-muted">
                      <Icon icon="mdi:loading" class="h-3 w-3 animate-spin" />
                      Checking certificate…
                    </span>
                  </template>
                  <template v-else-if="certStatus[cleanDomain(child.server)]?.error">
                    <span class="inline-flex items-center gap-1 rounded-full bg-red-500/10 px-2 py-0.5 text-[11px] font-medium text-red-400" :title="certStatus[cleanDomain(child.server)].error ?? ''">
                      <Icon icon="mdi:alert-circle" class="h-3 w-3" />
                      {{ certStatus[cleanDomain(child.server)].error }}
                    </span>
                  </template>
                  <template v-else-if="certBadge(cleanDomain(child.server))">
                    <span :class="certBadge(cleanDomain(child.server))!.cls" class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium" :title="certBadge(cleanDomain(child.server))!.title">
                      <Icon :icon="certBadge(cleanDomain(child.server))!.icon" class="h-3 w-3" :class="{ 'animate-spin': certBadge(cleanDomain(child.server))!.spin }" />
                      {{ certBadge(cleanDomain(child.server))!.label }}
                    </span>
                    <span v-if="certExpiryInfo(cleanDomain(child.server))" :class="certExpiryInfo(cleanDomain(child.server))!.cls" class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium">
                      <Icon icon="mdi:clock-outline" class="h-3 w-3" />
                      {{ certExpiryInfo(cleanDomain(child.server))!.label }}
                    </span>
                  </template>
                  <button
                    v-if="certStatus[cleanDomain(child.server)]?.data?.issuance?.phase === 'error'"
                    @click="retryCert(child.server)"
                    class="inline-flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-[11px] font-medium text-muted transition hover:border-cyan/50 hover:bg-cyan/10 hover:text-cyan"
                    title="Retry the certificate request"
                  >
                    <Icon icon="mdi:refresh" class="h-3 w-3" />
                    Retry
                  </button>
                  <button
                    @click="refreshCertStatus(child.server)"
                    :disabled="certStatus[cleanDomain(child.server)]?.loading"
                    class="ml-auto inline-flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-[11px] font-medium text-muted transition hover:border-cyan/50 hover:bg-cyan/10 hover:text-cyan disabled:cursor-not-allowed disabled:opacity-50"
                    :title="certStatus[cleanDomain(child.server)]?.error ? 'Retry' : 'Refresh certificate status'"
                    aria-label="Refresh Let's Encrypt certificate status"
                  >
                    <Icon icon="mdi:refresh" class="h-3 w-3" :class="{ 'animate-spin': certStatus[cleanDomain(child.server)]?.loading }" />
                    {{ certStatus[cleanDomain(child.server)]?.error ? 'Retry' : 'Refresh' }}
                  </button>
                </div>
                <p v-if="certStatus[cleanDomain(child.server)]?.data?.issuance?.phase === 'error'" class="mt-2 text-xs text-red-400">
                  {{ certStatus[cleanDomain(child.server)]?.data?.issuance?.error ?? '' }}
                </p>
              </div>

              <!-- Wildcard cards -->
              <div
                v-for="wild in group.wildcards"
                :key="wild.index"
                class="group rounded-xl border border-border bg-card p-3 transition hover:border-border-light sm:p-4"
              >
                <div class="flex flex-wrap items-start justify-between gap-3">
                  <div class="flex min-w-0 items-center gap-3">
                    <div class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-violet-400/20 bg-violet-500/10 text-violet-400">
                      <Icon icon="mdi:asterisk" class="h-4 w-4" />
                    </div>
                    <div class="min-w-0">
                      <div class="flex flex-wrap items-center gap-2">
                        <a
                          :href="domainUrl(wild.server.server_name)"
                          target="_blank"
                          rel="noopener noreferrer"
                          class="inline-flex items-center gap-1 break-all font-semibold text-white transition hover:text-cyan hover:underline"
                          :title="`Open ${wild.server.server_name} in a new tab`"
                        >
                          {{ wild.server.server_name }}
                          <Icon icon="mdi:open-in-new" class="h-3.5 w-3.5 shrink-0 text-muted" />
                        </a>
                        <span class="inline-flex items-center gap-1 rounded-full bg-violet-500/10 px-2 py-0.5 text-[11px] font-medium text-violet-400">
                          <Icon icon="mdi:asterisk" class="h-3 w-3" />
                          Wildcard
                        </span>
                      </div>
                      <div class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                        <span class="text-muted">port {{ wild.server.listen }}</span>
                        <span class="select-none text-border-light" aria-hidden="true">·</span>
                        <span class="flex items-center gap-1 text-muted">
                          <Icon :icon="serverTypeIcon(wild.server)" class="h-3.5 w-3.5" />
                          {{ serverTypeLabel(wild.server) }}
                        </span>
                        <span class="select-none text-border-light" aria-hidden="true">·</span>
                        <span :class="sslBadgeColor(wild.server.ssl_mode)" class="font-medium">{{ sslBadgeLabel(wild.server.ssl_mode) }}</span>
                      </div>
                    </div>
                  </div>
                  <div class="flex flex-wrap items-center justify-end gap-1.5">
                    <button @click="openEditDomain(wild.index)" class="flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs text-muted transition hover:border-cyan/50 hover:bg-cyan/10 hover:text-cyan">
                      <Icon icon="mdi:pencil-outline" class="h-3.5 w-3.5" />
                      Edit
                    </button>
                    <button @click="removeServer(wild.index)" class="flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs text-muted transition hover:border-red-400/50 hover:bg-red-500/10 hover:text-red-400">
                      <Icon icon="mdi:trash-can-outline" class="h-3.5 w-3.5" />
                      Remove
                    </button>
                  </div>
                </div>

                <!-- Cloudflare zone status -->
                <div v-if="wild.server.cloudflare?.enabled" class="mt-3 flex flex-wrap items-center gap-2 border-t border-border/60 pt-3 text-xs">
                  <span class="flex items-center gap-1 font-medium text-orange-400">
                    <Icon icon="mdi:cloud-outline" class="h-3.5 w-3.5" />
                    Cloudflare
                  </span>

                  <template v-if="zoneStatus[cleanDomain(wild.server)]?.loading">
                    <span class="inline-flex items-center gap-1 rounded-full bg-white/5 px-2 py-0.5 text-[11px] font-medium text-muted">
                      <Icon icon="mdi:loading" class="h-3 w-3 animate-spin" />
                      Checking zone…
                    </span>
                  </template>

                  <template v-else-if="zoneStatus[cleanDomain(wild.server)]?.error">
                    <span class="inline-flex items-center gap-1 rounded-full bg-red-500/10 px-2 py-0.5 text-[11px] font-medium text-red-400" :title="zoneStatus[cleanDomain(wild.server)].error ?? ''">
                      <Icon icon="mdi:alert-circle" class="h-3 w-3" />
                      {{ zoneStatus[cleanDomain(wild.server)].error }}
                    </span>
                  </template>

                  <template v-else-if="zoneBadge(cleanDomain(wild.server))">
                    <span :class="zoneBadge(cleanDomain(wild.server))!.cls" class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium">
                      <Icon :icon="zoneBadge(cleanDomain(wild.server))!.icon" class="h-3 w-3" />
                      {{ zoneBadge(cleanDomain(wild.server))!.label }}
                    </span>
                    <span v-if="zoneStatus[cleanDomain(wild.server)]?.data?.zone?.paused" class="inline-flex items-center gap-1 rounded-full bg-white/5 px-2 py-0.5 text-[11px] font-medium text-muted">
                      <Icon icon="mdi:pause-circle-outline" class="h-3 w-3" />
                      Paused
                    </span>
                    <span v-if="zoneStatus[cleanDomain(wild.server)]?.data?.zone?.ssl_mode" class="inline-flex items-center gap-1 rounded-full bg-white/5 px-2 py-0.5 text-[11px] font-medium text-muted">
                      <Icon icon="mdi:shield-lock-outline" class="h-3 w-3" />
                      SSL: {{ zoneStatus[cleanDomain(wild.server)]?.data?.zone?.ssl_mode }}
                    </span>
                    <span
                      v-if="sslCertBadge(cleanDomain(wild.server))"
                      :class="sslCertBadge(cleanDomain(wild.server))!.cls"
                      class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                      :title="sslCertBadge(cleanDomain(wild.server))!.title"
                    >
                      <Icon :icon="sslCertBadge(cleanDomain(wild.server))!.icon" class="h-3 w-3" :class="{ 'animate-spin': sslCertBadge(cleanDomain(wild.server))!.spin }" />
                      {{ sslCertBadge(cleanDomain(wild.server))!.label }}
                    </span>
                  </template>

                  <button
                    @click="refreshZoneStatus(wild.server)"
                    :disabled="zoneStatus[cleanDomain(wild.server)]?.loading"
                    class="ml-auto inline-flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-[11px] font-medium text-muted transition hover:border-cyan/50 hover:bg-cyan/10 hover:text-cyan disabled:cursor-not-allowed disabled:opacity-50"
                    :title="zoneStatus[cleanDomain(wild.server)]?.error ? 'Retry' : 'Refresh zone status'"
                    aria-label="Refresh Cloudflare zone status"
                  >
                    <Icon icon="mdi:refresh" class="h-3 w-3" :class="{ 'animate-spin': zoneStatus[cleanDomain(wild.server)]?.loading }" />
                    {{ zoneStatus[cleanDomain(wild.server)]?.error ? 'Retry' : 'Refresh' }}
                  </button>
                </div>

                <!-- Let's Encrypt certificate status -->
                <div v-if="wild.server.ssl_mode === 'letsencrypt'" class="mt-3 flex flex-wrap items-center gap-2 border-t border-border/60 pt-3 text-xs">
                  <span class="flex items-center gap-1 font-medium text-cyan">
                    <Icon icon="mdi:shield-check" class="h-3.5 w-3.5" />
                    Let's Encrypt
                  </span>
                  <template v-if="certStatus[cleanDomain(wild.server)]?.loading">
                    <span class="inline-flex items-center gap-1 rounded-full bg-white/5 px-2 py-0.5 text-[11px] font-medium text-muted">
                      <Icon icon="mdi:loading" class="h-3 w-3 animate-spin" />
                      Checking certificate…
                    </span>
                  </template>
                  <template v-else-if="certStatus[cleanDomain(wild.server)]?.error">
                    <span class="inline-flex items-center gap-1 rounded-full bg-red-500/10 px-2 py-0.5 text-[11px] font-medium text-red-400" :title="certStatus[cleanDomain(wild.server)].error ?? ''">
                      <Icon icon="mdi:alert-circle" class="h-3 w-3" />
                      {{ certStatus[cleanDomain(wild.server)].error }}
                    </span>
                  </template>
                  <template v-else-if="certBadge(cleanDomain(wild.server))">
                    <span :class="certBadge(cleanDomain(wild.server))!.cls" class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium" :title="certBadge(cleanDomain(wild.server))!.title">
                      <Icon :icon="certBadge(cleanDomain(wild.server))!.icon" class="h-3 w-3" :class="{ 'animate-spin': certBadge(cleanDomain(wild.server))!.spin }" />
                      {{ certBadge(cleanDomain(wild.server))!.label }}
                    </span>
                    <span v-if="certExpiryInfo(cleanDomain(wild.server))" :class="certExpiryInfo(cleanDomain(wild.server))!.cls" class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium">
                      <Icon icon="mdi:clock-outline" class="h-3 w-3" />
                      {{ certExpiryInfo(cleanDomain(wild.server))!.label }}
                    </span>
                  </template>
                  <button
                    v-if="certStatus[cleanDomain(wild.server)]?.data?.issuance?.phase === 'error'"
                    @click="retryCert(wild.server)"
                    class="inline-flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-[11px] font-medium text-muted transition hover:border-cyan/50 hover:bg-cyan/10 hover:text-cyan"
                    title="Retry the certificate request"
                  >
                    <Icon icon="mdi:refresh" class="h-3 w-3" />
                    Retry
                  </button>
                  <button
                    @click="refreshCertStatus(wild.server)"
                    :disabled="certStatus[cleanDomain(wild.server)]?.loading"
                    class="ml-auto inline-flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-[11px] font-medium text-muted transition hover:border-cyan/50 hover:bg-cyan/10 hover:text-cyan disabled:cursor-not-allowed disabled:opacity-50"
                    :title="certStatus[cleanDomain(wild.server)]?.error ? 'Retry' : 'Refresh certificate status'"
                    aria-label="Refresh Let's Encrypt certificate status"
                  >
                    <Icon icon="mdi:refresh" class="h-3 w-3" :class="{ 'animate-spin': certStatus[cleanDomain(wild.server)]?.loading }" />
                    {{ certStatus[cleanDomain(wild.server)]?.error ? 'Retry' : 'Refresh' }}
                  </button>
                </div>
                <p v-if="certStatus[cleanDomain(wild.server)]?.data?.issuance?.phase === 'error'" class="mt-2 text-xs text-red-400">
                  {{ certStatus[cleanDomain(wild.server)]?.data?.issuance?.error ?? '' }}
                </p>
              </div>
            </div>
          </div>
          </template>
        </div>

        <!-- SSL tab removed — content moved into the General tab -->
      </div>
    </main>

    <!-- Domain modal -->
    <!-- Porkbun domain picker (above the Add Root Domain modal, which is z-50) -->
    <div v-if="porkbunPicker.open" class="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4" @click.self="closePorkbunPicker">
      <div class="flex max-h-[85vh] w-full max-w-lg flex-col rounded-2xl border border-border bg-card p-6 shadow-2xl">
        <div class="mb-4 flex items-start justify-between gap-3">
          <div class="flex min-w-0 items-start gap-3">
            <div class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-bg text-cyan">
              <Icon icon="mdi:dns-outline" class="h-4 w-4" />
            </div>
            <div class="min-w-0">
              <h2 class="text-xl font-bold text-white">Select a Porkbun domain</h2>
              <p class="mt-0.5 text-xs text-muted">Pick a domain to add as a root domain in Servix.</p>
            </div>
          </div>
          <button @click="closePorkbunPicker" class="shrink-0 text-white/50 hover:text-white" aria-label="Close">
            <Icon icon="mdi:close" class="h-5 w-5" />
          </button>
        </div>

        <div class="relative mb-3">
          <Icon icon="mdi:magnify" class="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
          <input
            v-model="porkbunPicker.search"
            type="search"
            placeholder="Search domains"
            class="w-full rounded-lg border border-border bg-input py-2 pl-8 pr-3 text-sm text-white placeholder-white/40 focus:border-cyan focus:outline-none focus:ring-2 focus:ring-cyan/20"
          />
        </div>

        <!-- Loading -->
        <div v-if="porkbunPicker.loading" class="flex items-center justify-center gap-2 rounded-lg border border-border/70 bg-bg/40 py-10 text-sm text-muted">
          <Icon icon="mdi:loading" class="h-4 w-4 animate-spin" />
          Loading domains from Porkbun…
        </div>

        <!-- Error -->
        <div v-else-if="porkbunPicker.error" class="rounded-lg border border-red-400/30 bg-red-500/10 px-3 py-3">
          <p class="flex items-start gap-2 text-sm text-red-300">
            <Icon icon="mdi:alert-circle" class="mt-0.5 h-4 w-4 shrink-0" />
            <span class="min-w-0 break-words">{{ porkbunPicker.error }}</span>
          </p>
          <button
            @click="loadPorkbunDomains"
            class="mt-2 flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs text-white/70 transition hover:border-cyan hover:text-cyan"
          >
            <Icon icon="mdi:refresh" class="h-3.5 w-3.5" />
            Retry
          </button>
        </div>

        <!-- Empty -->
        <div v-else-if="porkbunPickerDomains.length === 0" class="rounded-lg border border-dashed border-border-light px-3 py-10 text-center text-sm text-muted">
          <Icon icon="mdi:earth-off" class="mx-auto mb-2 h-8 w-8 text-muted" />
          <template v-if="porkbunPicker.search">No domains match “{{ porkbunPicker.search }}”.</template>
          <template v-else>No domains found in this Porkbun account.</template>
        </div>

        <!-- List -->
        <ul v-else class="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1">
          <li
            v-for="d in porkbunPickerDomains"
            :key="d.domain"
            class="flex items-center gap-3 rounded-lg border border-border bg-input px-3 py-2"
          >
            <div class="min-w-0 flex-1">
              <p class="truncate font-mono text-sm text-white">{{ d.domain }}</p>
              <p class="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-muted">
                <span v-if="d.expireDate" class="flex items-center gap-1">
                  <Icon icon="mdi:calendar-clock" class="h-3 w-3" />
                  <!-- Green when the expiry date is shared by more than one domain -->
                  <span :class="expiryDateTone(d)">{{ d.expireDate.slice(0, 10) }}</span>
                  <span v-if="expiryDaysLeft(d.expireDate) !== null" class="opacity-80">
                    ({{ expiryDaysLeft(d.expireDate) }}d)
                  </span>
                </span>
              </p>
            </div>
            <button
              v-if="isDomainConfigured(d.domain)"
              disabled
              class="shrink-0 cursor-not-allowed rounded-lg border border-border px-3 py-1.5 text-xs text-white/40"
            >
              Added
            </button>
            <button
              v-else
              @click="usePorkbunDomain(d.domain)"
              class="flex shrink-0 items-center gap-1.5 rounded-lg bg-cyan px-3 py-1.5 text-xs font-semibold text-navy transition hover:bg-cyan-400"
            >
              <Icon icon="mdi:check" class="h-3.5 w-3.5" />
              Use
            </button>
          </li>
        </ul>

        <div class="mt-4 flex justify-end">
          <button @click="closePorkbunPicker" class="rounded-lg border border-border px-4 py-2 text-sm text-white/70 hover:border-white">Close</button>
        </div>
      </div>
    </div>

    <div
      v-if="domainModal.open"
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      @click.self="closeDomainModal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="domain-modal-title"
    >
      <div class="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-2xl">
        <div class="flex items-start justify-between gap-3 border-b border-border px-6 py-4">
          <div class="flex min-w-0 items-start gap-3">
            <div
              class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-cyan/20 bg-cyan/10"
              :class="domainModal.kind === 'wildcard' ? 'border-violet-400/20 bg-violet-500/10 text-violet-400' : 'text-cyan'"
            >
              <Icon :icon="domainModalIcon" class="h-5 w-5" />
            </div>
            <div class="min-w-0">
              <h2 id="domain-modal-title" class="text-lg font-bold leading-6 text-white">{{ domainModalTitle }}</h2>
              <p class="mt-0.5 text-xs leading-5 text-muted">{{ domainModalDescription }}</p>
            </div>
          </div>
          <button
            @click="closeDomainModal"
            class="-mr-1 shrink-0 rounded-lg p-1.5 text-white/50 transition hover:bg-white/5 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40"
            aria-label="Close"
          >
            <Icon icon="mdi:close" class="h-5 w-5" />
          </button>
        </div>

        <div class="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5">
        <div>
          <div class="flex flex-col gap-3 sm:flex-row sm:items-start">
            <div class="min-w-0 flex-1">
              <!-- Subdomain: label input, then the locked parent as a suffix -->
              <template v-if="domainModal.kind === 'sub'">
                <label class="mb-1.5 block text-xs font-medium text-muted">Subdomain</label>
                <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <input
                    v-model="domainInput.sub"
                    placeholder="test"
                    autocomplete="off"
                    spellcheck="false"
                    class="w-full min-w-0 flex-1 rounded-lg border border-border bg-input px-3 py-2 text-sm text-white placeholder-white/50 transition focus:border-cyan focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40"
                    aria-label="Subdomain"
                  />
                  <span class="flex min-w-0 items-center gap-1.5 rounded-lg border border-dashed border-border bg-bg/40 px-2.5 py-2 text-xs text-cyan" title="Locked to the domain this subdomain belongs to">
                    <Icon icon="mdi:earth" class="h-3.5 w-3.5 shrink-0" />
                    <span class="truncate font-mono">{{ domainModal.parentRoot || '—' }}</span>
                    <Icon icon="mdi:lock-outline" class="h-3.5 w-3.5 shrink-0 text-cyan/60" />
                  </span>
                </div>
                <p class="mt-1.5 text-xs leading-5 text-muted">
                  Nested subdomains work too, e.g. <span class="text-white/70">api.v2</span>.
                  To use a different parent, close this and use Add subdomain on another domain.
                </p>
              </template>

              <!-- Root domain (also used when editing a root domain) -->
              <template v-else-if="domainModal.kind === 'root' || (domainModal.kind === 'edit' && domainInput.mode === 'root')">
                <label class="mb-1.5 block text-xs font-medium text-muted">Root domain</label>
                <div class="flex items-stretch gap-2">
                  <div class="relative min-w-0 flex-1">
                    <Icon icon="mdi:earth" class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                    <input
                      v-model="domainInput.root"
                      placeholder="example.com"
                      autocomplete="off"
                      spellcheck="false"
                      class="w-full min-w-0 rounded-lg border border-border bg-input py-2 pl-9 pr-3 text-sm text-white placeholder-white/50 transition focus:border-cyan focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40"
                      aria-label="Root domain"
                    />
                  </div>
                  <!-- Pick a domain from the connected Porkbun account -->
                  <button
                    v-if="domainModal.kind === 'root'"
                    type="button"
                    @click="openPorkbunPicker"
                    :disabled="!porkbunConnected"
                    class="flex shrink-0 items-center gap-1.5 rounded-lg border border-border px-3 text-sm text-white/70 transition hover:border-cyan hover:text-cyan focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40 disabled:cursor-not-allowed disabled:opacity-40"
                    :title="porkbunConnected ? 'Pick a domain from your Porkbun account' : 'Connect Porkbun in General Settings first'"
                  >
                    <Icon icon="mdi:format-list-bulleted" class="h-4 w-4" />
                    <span>Select</span>
                  </button>
                </div>
                <p v-if="domainModal.kind === 'root'" class="mt-1.5 text-xs leading-5 text-muted">
                  <template v-if="porkbunConnected">Type a domain or pick one from your Porkbun account.</template>
                  <template v-else>Type a domain, or connect Porkbun in General Settings to pick one from a list.</template>
                </p>
                <p v-else class="mt-1.5 text-xs leading-5 text-muted">Serves exactly one hostname.</p>
              </template>

              <!-- Wildcard -->
              <template v-else-if="domainModal.kind === 'wildcard' || domainInput.mode === 'wildcard'">
                <label class="mb-1.5 block text-xs font-medium text-muted">Root domain</label>
                <div class="flex items-center rounded-lg border border-border bg-input transition focus-within:border-cyan focus-within:ring-2 focus-within:ring-cyan/40">
                  <span class="shrink-0 select-none pl-3 font-mono text-sm text-violet-400">*.</span>
                  <input
                    v-model="domainInput.root"
                    placeholder="example.com"
                    autocomplete="off"
                    spellcheck="false"
                    class="w-full min-w-0 bg-transparent px-1 py-2 pr-3 text-sm text-white placeholder-white/50 focus:outline-none"
                    aria-label="Root domain to cover"
                  />
                </div>
                <p class="mt-1.5 text-xs leading-5 text-muted">Matches every subdomain — not the root itself.</p>
              </template>

              <!-- Editing a subdomain: parent is read-only, the label stays editable -->
              <template v-else>
                <label class="mb-1.5 block text-xs font-medium text-muted">Subdomain</label>
                <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <input
                    v-model="domainInput.sub"
                    placeholder="test"
                    autocomplete="off"
                    spellcheck="false"
                    class="w-full min-w-0 flex-1 rounded-lg border border-border bg-input px-3 py-2 text-sm text-white placeholder-white/50 transition focus:border-cyan focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40"
                    aria-label="Subdomain"
                  />
                  <span class="flex min-w-0 items-center gap-1.5 rounded-lg border border-dashed border-border bg-bg/40 px-2.5 py-2 text-xs text-cyan" title="Locked to the domain this subdomain belongs to">
                    <Icon icon="mdi:earth" class="h-3.5 w-3.5 shrink-0" />
                    <span class="truncate font-mono">{{ domainInput.root || '—' }}</span>
                    <Icon icon="mdi:lock-outline" class="h-3.5 w-3.5 shrink-0 text-cyan/60" />
                  </span>
                </div>
                <p class="mt-1.5 text-xs leading-5 text-muted">
                  Nested subdomains work too, e.g. <span class="text-white/70">api.v2</span>.
                  To use a different parent, remove this entry and add it under the other domain.
                </p>
              </template>

              <p class="mt-2 flex items-center gap-1.5 text-xs">
                <Icon icon="mdi:domain" class="h-3.5 w-3.5 shrink-0 text-muted" />
                <span class="text-muted">server_name:</span>
                <code v-if="domainPreview" class="min-w-0 break-all font-mono text-cyan">{{ domainPreview }}</code>
                <span v-else class="text-muted">—</span>
              </p>
            </div>
            <!-- Port column: the label sits on the same baseline as "Root domain" -->
            <div class="w-full shrink-0 sm:w-28">
              <label class="mb-1.5 block text-xs font-medium text-muted">listen</label>
              <input
                v-model.number="domainModal.server.listen"
                type="number"
                min="1"
                max="65535"
                inputmode="numeric"
                class="w-full rounded-lg border border-border bg-input px-3 py-2 text-sm text-white transition focus:border-cyan focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40"
                aria-label="Listen port"
              />
            </div>
          </div>
        </div>

        <p v-if="domainRootWarning" class="flex items-start gap-2 rounded-lg border border-yellow-500/30 bg-yellow-500/10 px-3 py-2.5 text-xs leading-5 text-yellow-400">
          <Icon icon="mdi:information-outline" class="mt-0.5 h-4 w-4 shrink-0" />
          <span class="min-w-0">{{ domainRootWarning }}</span>
        </p>

        <p v-if="domainModal.error" class="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2.5 text-xs leading-5 text-red-400" role="alert">
          <Icon icon="mdi:alert-circle-outline" class="mt-0.5 h-4 w-4 shrink-0" />
          <span class="min-w-0 break-words">{{ domainModal.error }}</span>
        </p>

        <!-- Existing subdomains of this root domain — Edit Root Domain only -->
        <div v-if="isEditRootDomain && domainSiblings.length" class="rounded-xl border border-border bg-input/60 p-3">
          <div class="mb-2 flex items-center justify-between gap-2">
            <p class="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-white">
              <Icon icon="mdi:subdirectory-arrow-right" class="h-3.5 w-3.5 shrink-0 text-cyan" />
              <span class="truncate">Subdomains of {{ domainEffectiveRoot || 'this domain' }}</span>
              <span class="shrink-0 rounded-full bg-white/5 px-1.5 py-0.5 text-[10px] font-normal text-muted">{{ domainSiblings.length }}</span>
            </p>
            <button
              @click="openAddSubdomainForRoot(domainEffectiveRoot, domainModal.server)"
              class="flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-white/70 transition hover:border-cyan hover:text-cyan focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40"
            >
              <Icon icon="mdi:plus" class="h-3 w-3" />
              Add
            </button>
          </div>
          <ul class="space-y-1">
            <li v-for="sib in domainSiblings" :key="sib.index" class="flex items-center justify-between gap-2 rounded-md px-1 py-0.5 text-xs">
              <span class="flex min-w-0 items-center gap-1.5">
                <Icon icon="mdi:web" class="h-3 w-3 shrink-0 text-muted" />
                <span class="truncate font-mono text-white/80" :title="sib.server.server_name">{{ sib.label }}</span>
                <span :class="sslBadgeColor(sib.server.ssl_mode)" class="shrink-0 text-[10px]">{{ sslBadgeLabel(sib.server.ssl_mode) }}</span>
              </span>
              <button @click="openEditDomain(sib.index)" class="shrink-0 text-[11px] text-cyan hover:underline">Edit</button>
            </li>
          </ul>
        </div>

        <!-- Presets: apply a saved template — Edit Root Domain and Add flows -->
        <div v-if="isEditRootDomain || domainModal.kind === 'root' || domainModal.kind === 'wildcard'" class="rounded-xl border border-border bg-input/60 p-3">
          <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
            <p class="flex items-center gap-1.5 text-xs font-semibold text-white">
              <Icon icon="mdi:bookmark-outline" class="h-3.5 w-3.5 text-cyan" />
              Preset
              <span class="text-[10px] font-normal text-muted">settings + locations</span>
            </p>
            <button
              @click="openSavePreset"
              class="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-white/70 transition hover:border-cyan hover:text-cyan focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40"
            >
              <Icon icon="mdi:content-save-outline" class="h-3 w-3" />
              Save as preset
            </button>
          </div>
          <p v-if="!presets.length" class="text-[11px] text-muted">
            No presets yet — configure this domain, then save it as a preset to reuse on new domains and subdomains.
          </p>
          <div v-else class="flex flex-wrap gap-1.5">
            <span
              v-for="preset in presets"
              :key="preset.id"
              class="group flex items-center gap-1 rounded-lg border border-border bg-card pl-2 pr-1 py-1 text-xs transition hover:border-cyan"
            >
              <button @click="applyPreset(preset)" class="flex items-center gap-1.5 text-white/80 hover:text-cyan" :title="presetSummary(preset)">
                <Icon icon="mdi:play-circle-outline" class="h-3.5 w-3.5 text-cyan" />
                <span class="max-w-[10rem] truncate">{{ preset.name }}</span>
                <span v-if="preset.subdomains?.length" class="flex items-center gap-0.5 rounded bg-white/5 px-1 py-0.5 text-[10px] text-muted">
                  <Icon icon="mdi:subdirectory-arrow-right" class="h-3 w-3" />
                  {{ preset.subdomains.length }}
                </span>
              </button>
              <button
                @click="deletePreset(preset.id)"
                class="rounded p-0.5 text-white/40 transition hover:bg-red-500/10 hover:text-red-400"
                :title="`Delete preset ${preset.name}`"
                :aria-label="`Delete preset ${preset.name}`"
              >
                <Icon icon="mdi:close" class="h-3.5 w-3.5" />
              </button>
            </span>
          </div>
          <p v-if="presets.length" class="mt-2 text-[11px] text-muted">Applying a preset replaces SSL settings and locations below. Save the domain to keep it.</p>

          <!-- Subdomains that will be created from the applied preset -->
          <div v-if="domainModal.pendingSubdomains.length" class="mt-2 rounded-lg border border-cyan/30 bg-cyan/10 px-3 py-2.5">
            <p class="flex items-center gap-1.5 text-xs font-semibold text-cyan">
              <Icon icon="mdi:subdirectory-arrow-right" class="h-3.5 w-3.5" />
              Will create {{ domainModal.pendingSubdomains.length }} subdomain{{ domainModal.pendingSubdomains.length === 1 ? '' : 's' }}
            </p>
            <ul class="mt-2 space-y-1.5">
              <li v-for="sub in domainModal.pendingSubdomains" :key="sub.sub" class="rounded-md border border-border/70 bg-card/60 px-2 py-1.5">
                <div class="flex items-center gap-1.5 text-[11px] font-semibold text-white/90">
                  <Icon icon="mdi:web" class="h-3.5 w-3.5 text-cyan" />
                  <span class="font-mono">{{ sub.sub }}</span>
                  <span class="text-muted">· port {{ sub.listen }}</span>
                  <span :class="sslBadgeColor(sub.ssl_mode)" class="font-medium">{{ sslBadgeLabel(sub.ssl_mode) }}</span>
                </div>
                <ul class="mt-1 space-y-0.5 pl-4">
                  <li v-for="(loc, li) in (sub.locations ?? [])" :key="li" class="flex items-center gap-1.5 font-mono text-[10px] text-white/60">
                    <Icon :icon="loc.root ? 'mdi:folder-outline' : 'mdi:swap-horizontal'" class="h-3 w-3 shrink-0 text-muted" />
                    <span class="truncate" :title="locationLabel(loc)">{{ locationLabel(loc) }}</span>
                  </li>
                </ul>
              </li>
            </ul>
          </div>
        </div>

        <div v-if="domainResult.nameservers.length" class="rounded-xl border border-cyan/30 bg-cyan/10 px-3 py-3">
          <div class="flex items-start gap-2.5">
            <Icon icon="mdi:cloud-check-outline" class="mt-0.5 h-5 w-5 shrink-0 text-cyan" />
            <div class="min-w-0 flex-1">
              <p class="text-sm font-semibold text-cyan">
                {{ domainResult.zoneCreated ? 'Domain added to Cloudflare' : 'Cloudflare zone ready' }}
              </p>
              <p v-if="domainResult.nameserversApplied" class="mt-1 flex items-start gap-1.5 text-xs text-cyan/80">
                <Icon icon="mdi:check-circle" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                  Nameservers were updated automatically at Porkbun for
                  <span class="font-semibold">{{ domainResult.domain }}</span>.
                  Propagation can take a few minutes.
                </span>
              </p>
              <p v-else class="mt-1 text-xs text-cyan/80">
                Set these nameservers in your domain registrar for <span class="font-semibold">{{ domainResult.domain }}</span>.
                <template v-if="domainResult.zoneCreated">The domain won't resolve until the nameservers are updated.</template>
              </p>
              <ul class="mt-2 space-y-1">
                <li v-for="ns in domainResult.nameservers" :key="ns" class="flex items-center gap-2 text-sm text-white/80">
                  <Icon icon="mdi:server-network" class="h-4 w-4 shrink-0 text-cyan/70" />
                  <code class="min-w-0 break-all rounded-md border border-border/70 bg-card/60 px-1.5 py-0.5 font-mono text-xs">{{ ns }}</code>
                </li>
              </ul>
              <div class="mt-2.5 flex flex-wrap gap-2">
                <button @click="copyNameservers" class="flex items-center gap-1 rounded-md border border-cyan/40 px-2 py-1 text-xs text-cyan transition hover:bg-cyan/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40">
                  <Icon icon="mdi:content-copy" class="h-3.5 w-3.5" />
                  Copy nameservers
                </button>
                <button @click="dismissDomainResult" class="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-white/60 transition hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40">
                  <Icon icon="mdi:close" class="h-3.5 w-3.5" />
                  Dismiss
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- DNS result: A record written by Servix -->
        <div v-if="domainResult.dns && domainResult.dns.action === 'a-record'" class="rounded-xl border border-cyan/30 bg-cyan/10 px-3 py-3">
          <div class="flex items-start gap-2.5">
            <Icon
              :icon="domainResult.dns.provider === 'cloudflare' ? 'mdi:cloud-off-outline' : 'mdi:dns-outline'"
              class="mt-0.5 h-5 w-5 shrink-0 text-cyan"
            />
            <div class="min-w-0 flex-1">
              <p class="text-sm font-semibold text-cyan">
                <template v-if="domainResult.dns.provider === 'cloudflare'">Cloudflare (DNS only / no proxy) + Let's Encrypt</template>
                <template v-else>Let's Encrypt (A record at Porkbun)</template>
              </p>
              <p v-if="domainResult.dns.ip" class="mt-1 text-xs text-cyan/80">
                A record for <span class="font-mono">{{ domainResult.domain }}</span> →
                <span class="font-mono">{{ domainResult.dns.ip }}</span>
                <template v-if="domainResult.dns.provider === 'cloudflare'">
                  (grey cloud, so the certificate can be issued)
                </template>
              </p>
              <p v-else-if="domainResult.dns.error" class="mt-1 text-xs text-amber-300">{{ domainResult.dns.error }}</p>
            </div>
          </div>
        </div>

        <!-- Non-fatal advisories -->
        <div v-if="domainResult.warnings.length" class="rounded-xl border border-amber-400/30 bg-amber-500/10 px-3 py-2.5">
          <ul class="space-y-1.5">
            <li v-for="(w, wi) in domainResult.warnings" :key="wi" class="flex items-start gap-1.5 text-xs text-amber-300">
              <Icon icon="mdi:alert-outline" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span class="min-w-0 break-words">{{ w }}</span>
            </li>
          </ul>
        </div>

        <div>
          <div class="mb-2 flex items-center gap-2">
            <Icon icon="mdi:shield-lock-outline" class="h-4 w-4 text-cyan" />
            <label class="text-sm font-semibold text-white">SSL / HTTPS</label>
          </div>
          <div class="space-y-2" role="radiogroup" aria-label="SSL / HTTPS">
            <label class="flex cursor-pointer items-start gap-3 rounded-xl border border-border bg-input p-3 transition hover:border-border-strong focus-within:ring-2 focus-within:ring-cyan/40" :class="domainModal.server.ssl_mode === 'none' ? 'border-cyan bg-cyan/5 ring-1 ring-cyan/50' : ''">
              <input v-model="domainModal.server.ssl_mode" type="radio" value="none" class="mt-1 h-4 w-4 shrink-0 accent-cyan focus:outline-none" aria-label="No SSL (HTTP only)" />
              <div class="min-w-0 flex-1">
                <div class="text-sm font-semibold text-white">No SSL (HTTP only)</div>
                <div class="mt-0.5 text-xs leading-5 text-muted">Serve plain HTTP on port 80.</div>
              </div>
            </label>

            <label class="flex cursor-pointer items-start gap-3 rounded-xl border border-border bg-input p-3 transition hover:border-border-strong focus-within:ring-2 focus-within:ring-cyan/40" :class="domainModal.server.ssl_mode === 'cloudflare' ? 'border-cyan bg-cyan/5 ring-1 ring-cyan/50' : ''">
              <input v-model="domainModal.server.ssl_mode" type="radio" value="cloudflare" class="mt-1 h-4 w-4 shrink-0 accent-cyan focus:outline-none" aria-label="Cloudflare (proxy + SSL)" />
              <div class="min-w-0 flex-1">
                <div class="text-sm font-semibold text-white">Cloudflare (proxy + SSL)</div>
                <div class="mt-0.5 text-xs leading-5 text-muted">Cloudflare handles SSL (Flexible + auto HTTPS rewrites).</div>
                <div v-if="domainModal.server.ssl_mode === 'cloudflare'" class="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div>
                    <label class="mb-1 block text-xs text-muted">SSL Mode</label>
                    <!-- Cloudflare terminates TLS; the origin is reached over HTTP,
                         so the zone must stay on Flexible. -->
                    <select v-model="domainModal.server.cloudflare.ssl_mode" class="w-full rounded-lg border border-border bg-card px-2 py-1.5 text-sm text-white transition focus:border-cyan focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40">
                      <option value="flexible">Flexible</option>
                    </select>
                  </div>
                  <div>
                    <label class="mb-1 block text-xs text-muted">Auto HTTPS Rewrites</label>
                    <select v-model="domainModal.server.cloudflare.automatic_https_rewrites" class="w-full rounded-lg border border-border bg-card px-2 py-1.5 text-sm text-white transition focus:border-cyan focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40">
                      <option value="on">On</option>
                      <option value="off">Off</option>
                    </select>
                  </div>
                </div>
              </div>
            </label>

            <label class="flex cursor-pointer items-start gap-3 rounded-xl border border-border bg-input p-3 transition hover:border-border-strong focus-within:ring-2 focus-within:ring-cyan/40" :class="domainModal.server.ssl_mode === 'letsencrypt' ? 'border-cyan bg-cyan/5 ring-1 ring-cyan/50' : ''">
              <input v-model="domainModal.server.ssl_mode" type="radio" value="letsencrypt" class="mt-1 h-4 w-4 shrink-0 accent-cyan focus:outline-none" aria-label="Let's Encrypt (auto-renew)" />
              <div class="min-w-0 flex-1">
                <div class="text-sm font-semibold text-white">Let's Encrypt (auto-renew)</div>
                <div class="mt-0.5 text-xs leading-5 text-muted">Request a certificate automatically with auto-renewal.</div>
                <div v-if="domainModal.server.ssl_mode === 'letsencrypt'" class="mt-2.5">
                  <label class="mb-1 block text-xs text-muted">Email (for certificate)</label>
                  <input
                    v-model="domainModal.server.ssl_email"
                    type="email"
                    :placeholder="config.ssl_email || 'admin@test.com'"
                    class="w-full rounded-lg border border-border bg-card px-2 py-1.5 text-sm text-white placeholder-white/40 transition focus:border-cyan focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40"
                  />
                  <p class="mt-1.5 text-xs leading-5 text-muted">
                    <template v-if="config.ssl_email">
                      Defaults to <span class="text-cyan">{{ config.ssl_email }}</span> from General Settings. Leave blank to use it.
                    </template>
                    <template v-else>
                      No default email set. Configure one in <span class="text-cyan">General Settings</span>.
                    </template>
                  </p>
                </div>
              </div>
            </label>
          </div>
        </div>

        <div>
          <div class="mb-2 flex items-center justify-between gap-2">
            <label class="flex items-center gap-2 text-sm font-semibold text-white">
              <Icon icon="mdi:map-marker-path" class="h-4 w-4 text-cyan" />
              Locations
              <span class="rounded-full bg-white/5 px-1.5 py-0.5 text-[10px] font-normal text-muted">{{ domainModal.server.locations.length }}</span>
            </label>
            <button
              @click="addLocation(domainModal.server)"
              class="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-white/70 transition hover:border-cyan hover:text-cyan focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40"
            >
              <Icon icon="mdi:plus" class="h-3.5 w-3.5" />
              Add Location
            </button>
          </div>
          <div v-for="(loc, li) in domainModal.server.locations" :key="li" class="mb-2 rounded-xl border border-border bg-input p-3 last:mb-0">
            <div class="mb-2.5 flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5">
              <div class="flex flex-wrap gap-0.5 rounded-lg border border-border bg-card p-0.5">
                <button
                  @click="loc.type = 'proxy'"
                  class="rounded-md px-2.5 py-1 text-xs font-medium transition focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40"
                  :class="(loc.type || 'proxy') === 'proxy' ? 'bg-cyan/15 text-cyan shadow-sm' : 'text-white/60 hover:text-white'"
                >
                  Reverse Proxy
                </button>
                <button
                  @click="loc.type = 'static'"
                  class="rounded-md px-2.5 py-1 text-xs font-medium transition focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40"
                  :class="loc.type === 'static' ? 'bg-cyan/15 text-cyan shadow-sm' : 'text-white/60 hover:text-white'"
                >
                  Static Files
                </button>
                <button
                  @click="loc.type = 'app'"
                  class="rounded-md px-2.5 py-1 text-xs font-medium transition focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40"
                  :class="loc.type === 'app' ? 'bg-cyan/15 text-cyan shadow-sm' : 'text-white/60 hover:text-white'"
                >
                  Deployed App
                </button>
              </div>
              <button
                @click="removeLocation(domainModal.server, Number(li))"
                class="flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-red-400 transition hover:bg-red-500/10 hover:text-red-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-400/40"
                aria-label="Remove location"
              >
                <Icon icon="mdi:trash-can-outline" class="h-3.5 w-3.5" />
                Remove
              </button>
            </div>

            <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <div>
                <label class="mb-1 block text-xs text-muted">path</label>
                <input v-model="loc.path" class="w-full rounded-lg border border-border bg-card px-2 py-1.5 font-mono text-sm text-white transition focus:border-cyan focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40" />
              </div>

              <!-- Proxy mode -->
              <template v-if="(loc.type || 'proxy') === 'proxy'">
                <div class="sm:col-span-2">
                  <label class="mb-1 block text-xs text-muted">proxy_pass</label>
                  <div class="flex gap-1.5">
                    <input v-model="loc.proxy_pass" placeholder="http://127.0.0.1:3000" class="w-full min-w-0 rounded-lg border border-border bg-card px-2 py-1.5 font-mono text-sm text-white placeholder-white/40 transition focus:border-cyan focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40" />
                    <button
                      @click="openPortPicker(loc)"
                      class="flex shrink-0 items-center gap-1 rounded-lg border border-border px-2.5 text-xs text-white/70 transition hover:border-cyan hover:text-cyan focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40"
                      title="Scan open ports"
                    >
                      <Icon icon="mdi:radar" class="h-3.5 w-3.5" />
                      Scan
                    </button>
                  </div>
                </div>
              </template>

              <!-- Deployed app mode -->
              <template v-else-if="loc.type === 'app'">
                <div class="sm:col-span-2">
                  <label class="mb-1 block text-xs text-muted">deployed app</label>
                  <select
                    :value="loc.app_id ?? ''"
                    @change="loc.app_id = ($event.target as HTMLSelectElement).value"
                    class="w-full rounded-lg border border-border bg-card px-2 py-1.5 text-sm text-white transition focus:border-cyan focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40"
                  >
                    <option value="" disabled>Select app…</option>
                    <option v-for="app in deployApps" :key="app.id" :value="app.id">
                      {{ app.name }}<template v-if="!appProxyUrl(app)"> (not deployed)</template>
                    </option>
                  </select>
                  <p class="mt-1 text-[11px] leading-4 text-muted">The container's random port is resolved automatically on each deploy.</p>
                </div>
              </template>

              <!-- Static mode -->
              <template v-else>
                <div class="sm:col-span-2">
                  <label class="mb-1 block text-xs text-muted">root (folder)</label>
                  <div class="flex gap-1.5">
                    <input v-model="loc.root" placeholder="./public" class="w-full min-w-0 rounded-lg border border-border bg-card px-2 py-1.5 font-mono text-sm text-white placeholder-white/40 transition focus:border-cyan focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40" />
                    <button
                      @click="openFolderPicker(loc)"
                      class="flex shrink-0 items-center gap-1 rounded-lg border border-border px-2.5 text-xs text-white/70 transition hover:border-cyan hover:text-cyan focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40"
                      title="Browse folders"
                    >
                      <Icon icon="mdi:folder-search-outline" class="h-3.5 w-3.5" />
                      Browse
                    </button>
                  </div>
                </div>
                <div>
                  <label class="mb-1 block text-xs text-muted">index</label>
                  <input v-model="loc.index" placeholder="index.html" class="w-full rounded-lg border border-border bg-card px-2 py-1.5 font-mono text-sm text-white placeholder-white/40 transition focus:border-cyan focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40" />
                </div>
              </template>
            </div>

            <div v-if="(loc.type || 'proxy') === 'proxy'" class="mt-2.5">
              <label class="flex w-fit cursor-pointer items-center gap-2 rounded-md px-1 py-0.5 text-xs text-white/70">
                <input v-model="loc.websocket" type="checkbox" class="h-3.5 w-3.5 accent-cyan" />
                WebSocket
              </label>
            </div>

            <div v-else-if="loc.type === 'static'" class="mt-2.5">
              <label class="flex cursor-pointer items-start gap-2 text-xs text-white/70">
                <input v-model="loc.autoindex" type="checkbox" class="mt-0.5 h-3.5 w-3.5 accent-cyan" />
                <span class="min-w-0">
                  <span class="block">Directory listing</span>
                  <span class="block text-[11px] leading-4 text-muted">
                    Show an <span class="font-mono">Index of /</span> page when the folder has no
                    <span class="font-mono">{{ loc.index || 'index.html' }}</span>. Off returns 403 instead.
                  </span>
                </span>
              </label>
            </div>
          </div>
        </div>

        </div>

        <div class="flex items-center justify-end gap-2 border-t border-border bg-bg/40 px-6 py-4">
          <button
            @click="closeDomainModal"
            :disabled="domainModal.saving"
            class="rounded-lg border border-border px-4 py-2 text-sm text-white/70 transition hover:border-border-strong hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            @click="saveDomain"
            :disabled="domainModal.saving"
            class="flex min-w-[9rem] items-center justify-center gap-2 rounded-lg bg-cyan px-4 py-2 text-sm font-semibold text-navy shadow-sm transition hover:bg-cyan-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan/40 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Icon v-if="domainModal.saving" icon="mdi:loading" class="h-4 w-4 animate-spin" />
            {{ domainSubmitLabel }}
          </button>
        </div>
      </div>
    </div>

    <!-- Save current domain settings as a preset -->
    <div
      v-if="presetModal.open"
      class="fixed inset-0 z-[80] flex items-center justify-center bg-black/70 p-4"
      @click.self="closeSavePreset"
      role="dialog"
      aria-modal="true"
      aria-labelledby="save-preset-title"
    >
      <div class="w-full max-w-sm rounded-2xl border border-border bg-card p-5 shadow-modal">
        <div class="mb-3 flex items-start justify-between gap-3">
          <div class="flex min-w-0 items-start gap-3">
            <div class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-bg text-cyan">
              <Icon icon="mdi:bookmark-plus-outline" class="h-5 w-5" />
            </div>
            <div class="min-w-0">
              <h2 id="save-preset-title" class="text-base font-bold text-white">Save preset</h2>
              <p class="mt-0.5 text-xs text-muted">
                Reuse these SSL settings and locations on new domains.
                <template v-if="domainSiblings.length">The {{ domainSiblings.length }} subdomain{{ domainSiblings.length === 1 ? '' : 's' }} of this domain will be included too.</template>
              </p>
            </div>
          </div>
          <button @click="closeSavePreset" class="shrink-0 text-white/50 hover:text-white" aria-label="Close">
            <Icon icon="mdi:close" class="h-5 w-5" />
          </button>
        </div>
        <label class="mb-1 block text-sm text-white/70">Preset name</label>
        <input
          v-model="presetModal.name"
          placeholder="e.g. Node app + API"
          autocomplete="off"
          class="w-full rounded-lg border border-border bg-input px-3 py-2 text-white placeholder-white/40 focus:border-cyan focus:outline-none"
          @keydown.enter="saveCurrentAsPreset"
        />
        <p v-if="presetModal.error" class="mt-2 rounded bg-red-500/10 px-2 py-1 text-xs text-red-400">{{ presetModal.error }}</p>

        <div v-if="presetModal.saved" class="mt-3 flex items-start gap-2 rounded-lg border border-cyan/30 bg-cyan-500/10 px-3 py-2 text-xs text-cyan">
          <Icon icon="mdi:check-circle-outline" class="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            Preset saved
            <template v-if="presetModal.savedCount">
              with <b>{{ presetModal.savedCount }}</b> subdomain{{ presetModal.savedCount === 1 ? '' : 's' }}
            </template>.
          </span>
        </div>

        <div class="mt-4 flex justify-end gap-2">
          <button v-if="presetModal.saved" @click="closeSavePreset" class="rounded-lg bg-cyan px-3 py-1.5 text-sm font-semibold text-navy transition hover:bg-cyan-400 focus:outline-none focus:ring-2 focus:ring-cyan/40">Done</button>
          <template v-else>
            <button @click="closeSavePreset" class="rounded-lg border border-border px-3 py-1.5 text-sm text-white/70 hover:border-white">Cancel</button>
            <button @click="saveCurrentAsPreset" class="rounded-lg bg-cyan px-3 py-1.5 text-sm font-semibold text-navy transition hover:bg-cyan-400 focus:outline-none focus:ring-2 focus:ring-cyan/40">Save preset</button>
          </template>
        </div>
      </div>
    </div>

    <!-- Remove domain confirmation -->
    <div
      v-if="removeModal.open"
      class="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4"
      @click.self="closeRemoveModal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="remove-domain-title"
    >
      <div class="w-full max-w-md rounded-2xl border border-border bg-card p-6 shadow-modal">
        <template v-if="removeModal.result">
          <div class="flex items-start gap-3">
            <div class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-bg text-cyan">
              <Icon icon="mdi:check-circle-outline" class="h-5 w-5" />
            </div>
            <div class="min-w-0">
              <h2 id="remove-domain-title" class="text-lg font-bold text-white">Domain removed</h2>
              <p class="mt-0.5 break-all text-sm text-muted">
                <span class="font-mono text-white/80">{{ removeModal.result.name }}</span> was removed from Servix.
              </p>
            </div>
          </div>
          <div v-if="removeModal.result.warnings.length" class="mt-4 rounded-lg border border-yellow-500/30 bg-yellow-500/10 px-3 py-2">
            <p class="flex items-center gap-1.5 text-xs font-semibold text-yellow-400">
              <Icon icon="mdi:alert-outline" class="h-3.5 w-3.5" />
              Cloudflare needs attention
            </p>
            <ul class="mt-1 list-disc space-y-1 pl-5 text-xs text-yellow-400/90">
              <li v-for="w in removeModal.result.warnings" :key="w">{{ w }}</li>
            </ul>
          </div>
          <div class="mt-5 flex justify-end">
            <button @click="closeRemoveModal" class="rounded-lg bg-cyan px-4 py-2 text-sm font-semibold text-navy transition hover:bg-cyan-400 focus:outline-none focus:ring-2 focus:ring-cyan/40">
              Done
            </button>
          </div>
        </template>

        <template v-else>
          <div class="flex items-start gap-3">
            <div class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-red-500/10 text-red-400">
              <Icon icon="mdi:trash-can-outline" class="h-5 w-5" />
            </div>
            <div class="min-w-0">
              <h2 id="remove-domain-title" class="text-lg font-bold text-white">Remove domain?</h2>
              <p class="mt-0.5 text-sm text-muted">
                <span class="break-all font-mono text-white/80">{{ removeModal.serverName }}</span> will stop being served by Servix.
              </p>
            </div>
          </div>

          <!-- Subdomains that will also be removed -->
          <div v-if="removeModal.subdomains.length" class="mt-4 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2">
            <p class="flex items-center gap-1.5 text-xs font-semibold text-red-300">
              <Icon icon="mdi:subdirectory-arrow-right" class="h-3.5 w-3.5" />
              Also removes {{ removeModal.subdomains.length }} subdomain{{ removeModal.subdomains.length === 1 ? '' : 's' }}
            </p>
            <ul class="mt-1 space-y-0.5 pl-5 text-xs text-red-200/80">
              <li v-for="sub in removeModal.subdomains" :key="sub" class="break-all font-mono">{{ sub }}</li>
            </ul>
          </div>

          <label
            v-if="removeModal.cloudflare"
            class="mt-4 flex cursor-pointer items-start gap-3 rounded-lg border border-border bg-input p-3 transition hover:border-cyan"
            :class="{ 'cursor-not-allowed opacity-60': removeModal.busy }"
          >
            <input
              v-model="removeModal.removeCloudflare"
              type="checkbox"
              class="mt-0.5 accent-cyan"
              :disabled="removeModal.busy"
            />
            <span class="min-w-0">
              <span class="block text-sm font-semibold text-white">Also remove from Cloudflare</span>
              <span class="block text-xs text-white/50">
                Deletes the DNS record Servix created.
                <template v-if="removeModal.willDeleteZone">The Cloudflare zone Servix created is deleted too.</template>
                Records you added or edited in Cloudflare are left untouched.
              </span>
            </span>
          </label>

          <p v-if="removeModal.error" class="mt-4 flex items-start gap-2 rounded-lg bg-red-500/10 px-3 py-2 text-sm text-red-400" role="alert">
            <Icon icon="mdi:alert-circle-outline" class="mt-0.5 h-4 w-4 shrink-0" />
            <span>{{ removeModal.error }}</span>
          </p>

          <!-- Type the domain name to confirm -->
          <div class="mt-4">
            <label class="mb-1 block text-sm text-white/70">
              Type <span class="font-mono text-red-300">{{ removeModal.serverName }}</span> to confirm
            </label>
            <input
              ref="removeConfirmInput"
              v-model="removeModal.confirmText"
              type="text"
              autocomplete="off"
              spellcheck="false"
              placeholder="Enter the domain name"
              :disabled="removeModal.busy"
              class="w-full rounded-lg border border-border bg-input px-3 py-2 font-mono text-white placeholder-white/40 focus:border-red-400 focus:outline-none disabled:opacity-50"
              @keydown.enter="removeConfirmReady && confirmRemove()"
            />
          </div>

          <div class="mt-5 flex justify-end gap-3">
            <button
              @click="closeRemoveModal"
              :disabled="removeModal.busy"
              class="rounded-lg border border-border px-4 py-2 text-sm text-white/70 hover:border-white disabled:cursor-not-allowed disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              ref="removeConfirmButton"
              @click="confirmRemove"
              :disabled="removeModal.busy || !removeConfirmReady"
              :class="removeConfirmReady
                ? 'bg-red-600 text-white hover:bg-red-700'
                : 'cursor-not-allowed bg-red-600/30 text-white/40'"
              class="flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold transition disabled:cursor-not-allowed"
            >
              <Icon :icon="removeModal.busy ? 'mdi:loading' : 'mdi:trash-can-outline'" class="h-4 w-4" :class="{ 'animate-spin': removeModal.busy }" />
              {{ removeModal.busy ? 'Removing…' : 'Remove domain' }}
            </button>
          </div>
        </template>
      </div>
    </div>

    <FolderPicker
      v-if="folderPicker.open"
      @select="onFolderSelected"
      @close="folderPicker.open = false"
    />
    <PortPicker
      v-if="portPicker.open"
      @select="onPortSelected"
      @close="portPicker.open = false"
    />
      </div>
    </div>
  </div>
</template>
