<script setup lang="ts">
import { ref, reactive, computed, onMounted, onBeforeUnmount, watch, nextTick } from 'vue'
import { useRouter } from 'vue-router'
import { Icon } from '@iconify/vue'
import {
  listApplications, createApplication, updateApplication, deleteApplication,
  listGithubAccounts, listGithubRepos, listGithubBranches, listGithubDockerfiles, readGithubFile,
  testBuildApplication, listDockerPresets, subscribeStatusStream,
  listWebhookRepos, enableRepoAutoDeploy, disableRepoAutoDeploy,
  getToken, isAuthenticated, type Application, type ApplicationEnv, type DockerPreset, type WebhookRepoState,
} from '../api'
import Sidebar from '../components/Sidebar.vue'
import DockerMissingBanner from '../components/DockerMissingBanner.vue'
import ConfirmDialog from '../components/ConfirmDialog.vue'

const router = useRouter()

const applications = ref<Application[]>([])
const appSearch = ref('')
const filteredApplications = computed(() => {
  const q = appSearch.value.trim().toLowerCase()
  if (!q) return applications.value
  return applications.value.filter(
    (a) =>
      a.name.toLowerCase().includes(q) ||
      a.repo.toLowerCase().includes(q) ||
      a.branch.toLowerCase().includes(q) ||
      (a.domain ?? '').toLowerCase().includes(q),
  )
})
const accounts = ref<any[]>([])
const loading = ref(true)

const modal = reactive<{
  open: boolean
  editing: string | null
  saving: boolean
  error: string
  form: {
    name: string
    github_account_id: string
    repo: string
    branch: string
    dockerfile: string
    tag_env: 'prod' | 'uat' | 'dev'
    port: number
    health_path: string
    health_interval: number
    replicas: number
    keep_images: number
    domain: string
    env: ApplicationEnv[]
  }
}>({
  open: false,
  editing: null,
  saving: false,
  error: '',
  form: {
    name: '',
    github_account_id: '',
    repo: '',
    branch: 'main',
    dockerfile: 'Dockerfile',
    tag_env: 'prod',
    port: 3000,
    health_path: '/health',
    health_interval: 30,
    replicas: 1,
    keep_images: 2,
    domain: '',
    env: [],
  },
})

const repos = ref<any[]>([])
const branches = ref<any[]>([])
const dockerfiles = ref<string[]>([])
const dockerPresets = ref<DockerPreset[]>([])
const presetValues = ref<Record<string, string>>({})
const loadingRepos = ref(false)
const loadingBranches = ref(false)
const loadingDockerfiles = ref(false)
const importingEnv = ref(false)
const envFileInput = ref<HTMLInputElement | null>(null)
const envImport = reactive({ open: false })

function openEnvImport() {
  if (importingEnv.value) return
  envImport.open = true
  document.addEventListener('mousedown', onEnvImportOutside)
}

function closeEnvImport() {
  envImport.open = false
  document.removeEventListener('mousedown', onEnvImportOutside)
}

function onEnvImportOutside(e: MouseEvent) {
  if ((e.target as HTMLElement | null)?.closest('[data-env-import]')) return
  closeEnvImport()
}

const deleteDialog = reactive<{ open: boolean; loading: boolean; error: string; app: Application | null }>({
  open: false,
  loading: false,
  error: '',
  app: null,
})

// Searchable repository picker
const repoPicker = reactive({ open: false, query: '', active: 0 })
const repoSearch = ref<HTMLInputElement | null>(null)
const repoList = ref<HTMLDivElement | null>(null)

const filteredRepos = computed(() => {
  const q = repoPicker.query.trim().toLowerCase()
  if (!q) return repos.value
  return repos.value.filter((r: any) =>
    `${r.full_name} ${r.description ?? ''}`.toLowerCase().includes(q),
  )
})

const selectedRepo = computed(() => repos.value.find((r: any) => r.full_name === modal.form.repo) ?? null)

function openRepoPicker() {
  if (!modal.form.github_account_id || loadingRepos.value) return
  repoPicker.open = true
  repoPicker.query = ''
  repoPicker.active = Math.max(0, filteredRepos.value.findIndex((r: any) => r.full_name === modal.form.repo))
  nextTick(() => repoSearch.value?.focus())
}

function closeRepoPicker() {
  repoPicker.open = false
  repoPicker.query = ''
}

function selectRepo(fullName: string) {
  if (modal.form.repo === fullName) {
    closeRepoPicker()
    return
  }
  modal.form.repo = fullName
  closeRepoPicker()
  void onRepoChange()
}

function moveRepoActive(delta: number) {
  const n = filteredRepos.value.length
  if (!n) return
  repoPicker.active = (repoPicker.active + delta + n) % n
  nextTick(() => {
    repoList.value?.querySelector<HTMLElement>('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
  })
}

function onRepoInputKeydown(e: KeyboardEvent) {
  if (e.key === 'ArrowDown') { e.preventDefault(); moveRepoActive(1) }
  else if (e.key === 'ArrowUp') { e.preventDefault(); moveRepoActive(-1) }
  else if (e.key === 'Enter') {
    e.preventDefault()
    const r = filteredRepos.value[repoPicker.active]
    if (r) selectRepo(r.full_name)
  } else if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    closeRepoPicker()
  }
}

watch(() => repoPicker.query, () => { repoPicker.active = 0 })

// Close the repo picker when clicking outside of it
function onDocumentPointerDown(e: MouseEvent) {
  if (!repoPicker.open) return
  const el = e.target as HTMLElement | null
  if (el?.closest('[data-repo-picker]')) return
  closeRepoPicker()
}

watch(() => repoPicker.open, (open) => {
  if (open) document.addEventListener('mousedown', onDocumentPointerDown)
  else document.removeEventListener('mousedown', onDocumentPointerDown)
})

async function load() {
  loading.value = true
  try {
    applications.value = await listApplications()
    accounts.value = await listGithubAccounts()
    dockerPresets.value = await listDockerPresets()
    await loadWebhookRepos()
  } catch (e: any) {
    if (e?.response?.status === 401) router.push('/login')
  } finally {
    loading.value = false
  }
}

// --- Sync (GitHub push webhook) per repo ---
const webhookRepos = ref<WebhookRepoState[]>([])
const autoDeployBusy = ref<Record<string, boolean>>({})
const autoDeployError = ref<Record<string, string>>({})

async function loadWebhookRepos() {
  try {
    webhookRepos.value = await listWebhookRepos()
  } catch {
    webhookRepos.value = []
  }
}

/** Saved webhook state for an app's repo (undefined = not set up). */
function autoDeployState(app: Application): WebhookRepoState | undefined {
  return webhookRepos.value.find((r) => r.repo.toLowerCase() === app.repo.toLowerCase())
}

async function toggleAutoDeploy(app: Application, enable: boolean) {
  const key = app.repo.toLowerCase()
  if (autoDeployBusy.value[key]) return
  autoDeployBusy.value[key] = true
  autoDeployError.value[key] = ''
  try {
    if (enable) {
      const entry = await enableRepoAutoDeploy(app.repo, app.github_account_id)
      webhookRepos.value = [...webhookRepos.value.filter((r) => r.repo.toLowerCase() !== key), entry]
    } else {
      await disableRepoAutoDeploy(app.repo)
      webhookRepos.value = webhookRepos.value.filter((r) => r.repo.toLowerCase() !== key)
    }
  } catch (e: any) {
    autoDeployError.value[key] = e?.response?.data?.error ?? 'Failed to update sync'
  } finally {
    autoDeployBusy.value[key] = false
  }
}

function resetForm() {
  modal.form = {
    name: '',
    github_account_id: '',
    repo: '',
    branch: 'main',
    dockerfile: 'Dockerfile',
    tag_env: 'prod',
    port: 3000,
    health_path: '/health',
    health_interval: 30,
    replicas: 1,
    keep_images: 2,
    domain: '',
    env: [],
  }
  repos.value = []
  branches.value = []
  dockerfiles.value = []
  presetValues.value = {}
}

// Whether the currently-selected dockerfile is a preset
const isPresetSelected = computed(() => modal.form.dockerfile.startsWith('preset:'))

function onDockerfileChange() {
  if (isPresetSelected.value) {
    // Initialize preset values from defaults
    const preset = dockerPresets.value.find((p) => `preset:${p.id}` === modal.form.dockerfile)
    presetValues.value = {}
    for (const f of preset?.fields ?? []) presetValues.value[f.key] = f.default
  }
}

function openCreate() {
  resetForm()
  modal.editing = null
  modal.error = ''
  modal.open = true
}

function openEdit(app: Application) {
  modal.form = {
    name: app.name,
    github_account_id: app.github_account_id,
    repo: app.repo,
    branch: app.branch,
    dockerfile: app.dockerfile,
    tag_env: app.tag_env,
    port: app.port,
    health_path: app.health_path,
    health_interval: app.health_interval ?? 30,
    replicas: app.replicas,
    keep_images: app.keep_images ?? 2,
    domain: app.domain ?? '',
    env: JSON.parse(JSON.stringify(app.env ?? [])),
  }
  modal.editing = app.id
  modal.error = ''
  modal.open = true
  presetValues.value = { ...(app.dockerfile_values ?? {}) }
  // Load the full chain (repos → branches → dockerfiles) for the existing app
  void loadEditChain()
}

// Load repos → branches → dockerfiles for the currently-selected account/repo/branch
async function loadEditChain() {
  await onAccountChange()
  await onRepoChange()
  await onBranchChange()
}

function closeModal() {
  if (modal.saving) return
  closeRepoPicker()
  closeEnvImport()
  modal.open = false
}

// When an account is selected, load its repos
async function onAccountChange() {
  closeRepoPicker()
  repos.value = []
  branches.value = []
  dockerfiles.value = []
  if (!modal.form.github_account_id) return
  loadingRepos.value = true
  try {
    repos.value = await listGithubRepos(modal.form.github_account_id)
  } catch (e: any) {
    modal.error = e?.response?.data?.error ?? 'Failed to load repositories'
  } finally {
    loadingRepos.value = false
  }
}

// When a repo is selected, load its branches and set default name
async function onRepoChange() {
  branches.value = []
  dockerfiles.value = []
  if (!modal.form.github_account_id || !modal.form.repo) return
  if (!modal.form.name) {
    modal.form.name = modal.form.repo.split('/').pop() ?? ''
  }
  loadingBranches.value = true
  try {
    branches.value = await listGithubBranches(modal.form.github_account_id, modal.form.repo)
    const defaultBranch = repos.value.find((r) => r.full_name === modal.form.repo)?.default_branch
    if (defaultBranch) modal.form.branch = defaultBranch
  } catch (e: any) {
    modal.error = e?.response?.data?.error ?? 'Failed to load branches'
  } finally {
    loadingBranches.value = false
  }
}

// Load dockerfiles for the selected repo+branch
async function onBranchChange() {
  dockerfiles.value = []
  if (!modal.form.github_account_id || !modal.form.repo || !modal.form.branch) return
  loadingDockerfiles.value = true
  try {
    const files = await listGithubDockerfiles(modal.form.github_account_id, modal.form.repo, modal.form.branch)
    dockerfiles.value = files
    // Only auto-select a repo Dockerfile if the current value isn't already a
    // repo Dockerfile or a preset (preserve user's preset selection).
    if (!modal.form.dockerfile.startsWith('preset:') && !files.includes(modal.form.dockerfile)) {
      modal.form.dockerfile = files.includes('Dockerfile') ? 'Dockerfile' : (files[0] ?? 'Dockerfile')
    }
  } catch (e: any) {
    modal.error = e?.response?.data?.error ?? 'Failed to list Dockerfiles'
  } finally {
    loadingDockerfiles.value = false
  }
}

function addEnv() {
  modal.form.env.push({ key: '', value: '' })
}

function removeEnv(index: number) {
  modal.form.env.splice(index, 1)
}

// Import .env from the repo
function importEnvFromRepo() {
  closeEnvImport()
  void importEnv()
}

/** Merge parsed variables into the form, overwriting matching keys. */
function applyEnvVars(parsed: ApplicationEnv[]) {
  const merged = [...modal.form.env]
  for (const item of parsed) {
    const existing = merged.findIndex((e) => e.key === item.key)
    if (existing !== -1) merged[existing] = item
    else merged.push(item)
  }
  modal.form.env = merged
}

// Open the OS file picker to import a local .env file
function pickLocalEnv() {
  closeEnvImport()
  modal.error = ''
  const input = envFileInput.value
  if (!input) return
  input.value = ''
  input.click()
}

async function onLocalEnvFile(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  modal.error = ''
  try {
    const text = await file.text()
    const parsed = parseDotEnv(text)
    if (parsed.length === 0) {
      modal.error = `No variables found in “${file.name}” — the file is empty or has no KEY=value lines.`
      return
    }
    applyEnvVars(parsed)
  } catch {
    modal.error = `Could not read “${file.name}”. Try again or paste the values manually.`
  } finally {
    input.value = ''
  }
}

async function importEnv() {
  if (!modal.form.github_account_id || !modal.form.repo || !modal.form.branch) {
    modal.error = 'Select account, repo and branch first'
    return
  }
  if (importingEnv.value) return
  importingEnv.value = true
  modal.error = ''
  try {
    const content = await readGithubFile(modal.form.github_account_id, modal.form.repo, modal.form.branch, '.env')
    const parsed = parseDotEnv(content)
    if (parsed.length === 0) {
      modal.error = 'No variables found in .env — the file is empty or has no KEY=value lines.'
      return
    }
    applyEnvVars(parsed)
  } catch (e: any) {
    const status = e?.response?.status
    const serverMsg = e?.response?.data?.error
    if (status === 404 || /not found/i.test(serverMsg ?? '')) {
      modal.error = 'No .env file found at the repository root on this branch.'
    } else if (status === 401 || status === 403) {
      modal.error = 'GitHub rejected the request — the account token may be expired or lack access to this repository.'
    } else if (serverMsg) {
      modal.error = `Failed to import .env: ${serverMsg}`
    } else {
      modal.error = 'Failed to import .env — check your network connection and try again.'
    }
  } finally {
    importingEnv.value = false
  }
}

/** Parse a .env file into key/value pairs (handles quotes, comments, `export`, CRLF). */
function parseDotEnv(content: string): ApplicationEnv[] {
  const out: ApplicationEnv[] = []
  const seen = new Set<string>()
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('export ')) line = line.slice(7).trim()
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    let value = line.slice(eq + 1).trim()
    // Strip matching surrounding quotes, keep everything inside verbatim.
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1)
    } else {
      // Unquoted values: drop an inline comment introduced by " #".
      const hash = value.indexOf(' #')
      if (hash !== -1) value = value.slice(0, hash).trim()
    }
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ key, value })
  }
  return out
}

function exportEnv() {
  if (modal.form.env.length === 0) {
    modal.error = 'There are no environment variables to export yet.'
    return
  }
  const content = modal.form.env.map((e) => `${e.key}=${e.value}`).join('\n')
  const blob = new Blob([content], { type: 'text/plain' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = envExportFilename()
  a.click()
  URL.revokeObjectURL(url)
}

/** Exported file is named ".env.<app-name>" (falls back to ".env.application" when unnamed). */
function envExportFilename(): string {
  const slug = modal.form.name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return `.env.${slug || 'application'}`
}

async function save() {
  if (modal.saving) return
  const f = modal.form
  if (!f.name.trim()) { modal.error = 'App name is required'; return }
  if (!f.github_account_id) { modal.error = 'Select a GitHub account'; return }
  if (!f.repo) { modal.error = 'Select a repository'; return }
  if (!f.dockerfile) { modal.error = 'Select a Dockerfile'; return }
  modal.saving = true
  modal.error = ''
  try {
    const payload: Partial<Application> = {
      name: f.name.trim(),
      github_account_id: f.github_account_id,
      repo: f.repo,
      branch: f.branch,
      dockerfile: f.dockerfile,
      tag_env: f.tag_env,
      port: Number(f.port) || 3000,
      health_path: f.health_path || '/health',
      health_interval: Number(f.health_interval) || 30,
      replicas: Number(f.replicas) || 1,
      keep_images: Number(f.keep_images) || 2,
      domain: f.domain.trim() || undefined,
      env: f.env.filter((e) => e.key.trim()),
      dockerfile_values: isPresetSelected.value ? { ...presetValues.value } : undefined,
    }
    if (modal.editing) {
      await updateApplication(modal.editing, payload)
    } else {
      await createApplication(payload)
    }
    modal.open = false
    await load()
  } catch (e: any) {
    modal.error = e?.response?.data?.error ?? 'Failed to save application'
  } finally {
    modal.saving = false
  }
}

async function remove(app: Application) {
  deleteDialog.app = app
  deleteDialog.open = true
}

function closeDelete() {
  if (deleteDialog.loading) return
  deleteDialog.open = false
  deleteDialog.error = ''
}

async function confirmDelete() {
  const app = deleteDialog.app
  if (!app || deleteDialog.loading) return
  deleteDialog.loading = true
  deleteDialog.error = ''
  try {
    await deleteApplication(app.id)
    deleteDialog.open = false
    await load()
  } catch (e: any) {
    deleteDialog.error = e?.response?.data?.error ?? 'Failed to delete application'
  } finally {
    deleteDialog.loading = false
  }
}

// Build log modal (realtime via SSE)
const buildModal = reactive<{ open: boolean; appId: string; appName: string; log: string; running: boolean; ok: boolean | null; error: string }>({
  open: false,
  appId: '',
  appName: '',
  log: '',
  running: false,
  ok: null,
  error: '',
})

async function testBuild(app: Application) {
  buildModal.appId = app.id
  buildModal.appName = app.name
  buildModal.log = ''
  buildModal.running = true
  buildModal.ok = null
  buildModal.error = ''
  buildModal.open = true
  try {
    await testBuildApplication(app.id)
  } catch (e: any) {
    const msg = e?.response?.data?.error ?? e?.response?.data?.output ?? e?.message ?? 'Build failed'
    buildModal.log += `\nERROR: ${msg}\n`
    buildModal.running = false
    buildModal.ok = false
    buildModal.error = msg
  }
}

function closeBuildModal() {
  buildModal.open = false
  buildModal.running = false
}

let buildLogUnsubscribe: (() => void) | null = null
const buildLogContainer = ref<HTMLDivElement | null>(null)

// Auto-scroll the build log to the bottom as chunks stream in
watch(() => buildModal.log, async () => {
  await nextTick()
  if (buildLogContainer.value) buildLogContainer.value.scrollTop = buildLogContainer.value.scrollHeight
})

// Convert ANSI escape codes to terminal-like colored HTML
const ANSI_COLORS: Record<string, string> = {
  '30': '#000000', '31': '#ff5555', '32': '#50fa7b', '33': '#f1fa8c',
  '34': '#8be9fd', '35': '#ff79c6', '36': '#8be9fd', '37': '#f8f8f2',
  '90': '#6272a4', '91': '#ff6e6e', '92': '#69ff94', '93': '#ffffa5',
  '94': '#d6acff', '95': '#ff92df', '96': '#a4ffff', '97': '#ffffff',
}

function ansiToHtml(text: string): string {
  let html = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
  // Handle color codes: \x1b[<codes>m
  html = html.replace(/\x1b\[([0-9;]*)m/g, (match, codes: string) => {
    const parts = codes.split(';')
    let cls = ''
    let color = ''
    for (const p of parts) {
      if (p === '0') { cls = ''; color = '' }
      else if (p === '1') cls = 'font-bold '
      else if (ANSI_COLORS[p]) color = ANSI_COLORS[p]
    }
    if (!color) return '</span>'
    return `<span class="${cls}" style="color:${color}">`
  })
  // Close any unclosed spans
  return html + '</span>'.repeat((html.match(/<span/g)?.length ?? 0) - (html.match(/<\/span>/g)?.length ?? 0))
}

const buildLogHtml = computed(() => ansiToHtml(buildModal.log))

onMounted(async () => {
  if (!getToken() && !(await isAuthenticated())) { router.push('/login'); return }
  load()
  // Subscribe to realtime build logs
  buildLogUnsubscribe = subscribeStatusStream((event) => {
    if (event.type === 'build-log') {
      const data = (event as any).data
      if (data?.appId === buildModal.appId) {
        buildModal.log += data.chunk ?? ''
      }
    } else if (event.type === 'build-done') {
      const data = (event as any).data
      if (data?.appId === buildModal.appId) {
        buildModal.running = false
        buildModal.ok = data?.ok !== false
        buildModal.error = data?.ok === false ? (data?.error ?? 'Build failed — see the log above') : ''
      }
    }
  })
})

onBeforeUnmount(() => {
  if (buildLogUnsubscribe) buildLogUnsubscribe()
  document.removeEventListener('mousedown', onDocumentPointerDown)
  document.removeEventListener('mousedown', onEnvImportOutside)
})
</script>

<template>
  <div class="flex h-screen overflow-hidden bg-bg">
    <Sidebar active="application" />
    <div class="flex min-w-0 flex-1 flex-col">
      <header class="flex h-16 shrink-0 items-center justify-between border-b border-border bg-bg/95 px-4 backdrop-blur-sm sm:px-6">
        <div>
          <h1 class="text-xl font-bold leading-tight text-white sm:text-2xl">Applications</h1>
          <p class="text-xs leading-tight text-muted sm:text-sm">Prepare applications for deployment</p>
        </div>
        <div class="flex items-center gap-2">
          <div class="relative hidden sm:block">
            <Icon icon="mdi:magnify" class="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
            <input
              v-model="appSearch"
              type="search"
              placeholder="Search applications"
              class="w-48 rounded-lg border border-border bg-input py-1.5 pl-8 pr-3 text-sm text-white placeholder-white/40 focus:border-cyan focus:outline-none focus:ring-2 focus:ring-cyan/20"
            />
          </div>
          <button @click="openCreate" class="flex items-center gap-2 rounded-lg bg-cyan px-4 py-2 text-sm font-semibold text-navy transition hover:bg-cyan-400 focus:outline-none focus:ring-2 focus:ring-cyan/40">
            <Icon icon="mdi:plus" class="h-4 w-4" />
            New Application
          </button>
        </div>
      </header>

      <div class="flex-1 overflow-y-auto">
        <main class="mx-auto w-full max-w-[1600px] p-4 sm:p-6">
          <DockerMissingBanner />
          <p v-if="!loading && applications.length > 0" class="mb-3 flex items-start gap-2 rounded-lg border border-border/70 bg-bg/40 px-3 py-2 text-xs text-muted">
            <Icon icon="mdi:webhook" class="mt-0.5 h-3.5 w-3.5 shrink-0 text-cyan" />
            <span>Turn on <span class="font-medium text-white/80">Sync</span> to create a GitHub push webhook for that repository. Pushes to the app's branch then deploy automatically.</span>
          </p>
          <div v-if="loading" class="flex items-center justify-center gap-2 rounded-xl border border-border/70 bg-bg/40 py-16 text-sm text-muted">
            <Icon icon="mdi:loading" class="h-4 w-4 animate-spin text-cyan" />
            Loading applications...
          </div>
          <div v-else-if="applications.length === 0" class="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border-light bg-card/40 px-6 py-16 text-center">
            <div class="mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-bg">
              <Icon icon="mdi:cube-outline" class="h-8 w-8 text-muted" />
            </div>
            <h3 class="mb-1 text-lg font-semibold text-white">No applications yet</h3>
            <p class="mb-6 max-w-sm text-sm text-muted">Connect a GitHub account first, then create an application to deploy your repository.</p>
            <button @click="openCreate" class="flex items-center gap-2 rounded-lg bg-cyan px-4 py-2 text-sm font-semibold text-navy transition hover:bg-cyan-400 focus:outline-none focus:ring-2 focus:ring-cyan/40">
              <Icon icon="mdi:plus" class="h-4 w-4" />
              Create application
            </button>
          </div>

          <div v-else-if="filteredApplications.length === 0" class="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border-light bg-card/40 px-6 py-16 text-center">
            <Icon icon="mdi:file-search-outline" class="mb-3 h-8 w-8 text-muted" />
            <p class="text-sm text-muted">No applications match “{{ appSearch }}”.</p>
            <button @click="appSearch = ''" class="mt-3 rounded-lg border border-border px-3 py-1.5 text-xs text-white/70 transition hover:border-cyan hover:text-cyan">
              Clear search
            </button>
          </div>

          <div v-else class="overflow-hidden rounded-xl border border-border bg-card">
            <div class="overflow-x-auto">
              <table class="w-full text-left text-sm">
                <thead class="border-b border-border bg-input text-xs uppercase tracking-wide text-white/60">
                  <tr>
                    <th class="px-4 py-3 font-medium">Name</th>
                    <th class="px-4 py-3 font-medium">Repository</th>
                    <th class="px-4 py-3 font-medium">Branch</th>
                    <th class="px-4 py-3 font-medium">Env</th>
                    <th class="px-4 py-3 font-medium">Port</th>
                    <th class="px-4 py-3 font-medium">Health</th>
                    <th class="px-4 py-3 font-medium">Replicas</th>
                    <th class="px-4 py-3 font-medium">Domain</th>
                    <th class="px-4 py-3 font-medium">Sync</th>
                    <th class="px-4 py-3 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="app in filteredApplications" :key="app.id" class="border-b border-border transition hover:bg-bg/50">
                    <td class="px-4 py-3">
                      <div class="flex items-center gap-2">
                        <div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-blue-600 to-cyan text-white">
                          <Icon icon="mdi:cube-outline" class="h-4 w-4" />
                        </div>
                        <span class="font-semibold text-white">{{ app.name }}</span>
                      </div>
                    </td>
                    <td class="px-4 py-3 font-mono text-xs text-white/70">{{ app.repo }}</td>
                    <td class="px-4 py-3 font-mono text-xs text-white/70">{{ app.branch }}</td>
                    <td class="px-4 py-3">
                      <span class="rounded-full bg-white/5 px-2 py-0.5 text-[11px] font-medium uppercase text-muted">{{ app.tag_env }}</span>
                    </td>
                    <td class="px-4 py-3 font-mono text-xs text-white/70">:{{ app.port }}</td>
                    <td class="px-4 py-3">
                      <span class="flex items-center gap-1 text-xs text-white/70" :title="`Probed every ${app.health_interval ?? 30}s at ${app.health_path}`">
                        <Icon icon="mdi:heart-pulse" class="h-3.5 w-3.5 text-cyan" />
                        {{ app.health_interval ?? 30 }}s
                      </span>
                    </td>
                    <td class="px-4 py-3 text-xs text-white/70">{{ app.replicas }}</td>
                    <td class="px-4 py-3 text-xs text-white/70">{{ app.domain || '—' }}</td>
                    <td class="px-4 py-3">
                      <div class="flex flex-col gap-1">
                        <label
                          class="inline-flex cursor-pointer items-center gap-2"
                          :class="autoDeployBusy[app.repo.toLowerCase()] ? 'cursor-wait opacity-60' : ''"
                          :title="autoDeployState(app) ? `Sync active — pushes to ${app.branch} deploy automatically` : 'Create a GitHub push webhook for this repo'"
                        >
                          <button
                            type="button"
                            role="switch"
                            :aria-checked="!!autoDeployState(app)"
                            :aria-label="`Sync on push for ${app.repo}`"
                            :disabled="!!autoDeployBusy[app.repo.toLowerCase()]"
                            @click="toggleAutoDeploy(app, !autoDeployState(app))"
                            class="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition focus:outline-none focus:ring-2 focus:ring-cyan/40 disabled:cursor-not-allowed"
                            :class="autoDeployState(app) ? 'bg-cyan' : 'bg-white/15'"
                          >
                            <span
                              class="inline-block h-3.5 w-3.5 transform rounded-full bg-white transition"
                              :class="autoDeployState(app) ? 'translate-x-[1.15rem]' : 'translate-x-[0.15rem]'"
                            />
                          </button>
                          <span class="flex items-center gap-1 text-xs" :class="autoDeployState(app) ? 'text-cyan' : 'text-muted'">
                            <Icon v-if="autoDeployBusy[app.repo.toLowerCase()]" icon="mdi:loading" class="h-3.5 w-3.5 animate-spin" />
                            <Icon v-else-if="autoDeployState(app)" icon="mdi:webhook" class="h-3.5 w-3.5" />
                            {{ autoDeployBusy[app.repo.toLowerCase()] ? 'Syncing…' : autoDeployState(app) ? 'On push' : 'Off' }}
                          </span>
                        </label>
                        <span v-if="autoDeployError[app.repo.toLowerCase()]" class="max-w-[16rem] break-words text-[11px] text-red-400" role="alert">
                          {{ autoDeployError[app.repo.toLowerCase()] }}
                        </span>
                      </div>
                    </td>
                    <td class="px-4 py-3">
                      <div class="flex justify-end gap-1.5">
                        <button @click="testBuild(app)" class="flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-xs text-white/70 transition hover:border-cyan hover:text-cyan" title="Test build (streams logs)">
                          <Icon icon="mdi:hammer-wrench" class="h-3.5 w-3.5" />
                          Test Build
                        </button>
                        <button @click="openEdit(app)" class="rounded-lg border border-border px-2.5 py-1 text-xs text-white/70 transition hover:border-cyan hover:text-cyan">
                          Edit
                        </button>
                        <button @click="remove(app)" class="rounded-lg border border-border px-2.5 py-1 text-xs text-red-400 transition hover:border-red-400">
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </main>
      </div>
    </div>

    <!-- Application modal -->
    <div
      v-if="modal.open"
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      @click.self="repoPicker.open ? closeRepoPicker() : closeModal()"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="app-modal-title"
        class="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-modal"
      >
        <!-- Sticky header -->
        <div class="flex shrink-0 items-start justify-between gap-3 border-b border-border/70 bg-card px-5 py-4 sm:px-6">
          <div class="flex min-w-0 items-start gap-3">
            <div class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-blue-600 to-cyan text-white shadow-card">
              <Icon icon="mdi:cube-outline" class="h-5 w-5" />
            </div>
            <div class="min-w-0">
              <h2 id="app-modal-title" class="truncate text-lg font-bold leading-tight text-white sm:text-xl">{{ modal.editing ? 'Edit Application' : 'New Application' }}</h2>
              <p class="mt-0.5 text-xs text-muted">Configure how this repository is deployed</p>
            </div>
          </div>
          <button
            @click="closeModal"
            class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-white/50 transition hover:bg-white/5 hover:text-white focus:outline-none focus:ring-2 focus:ring-cyan/30"
            aria-label="Close"
          >
            <Icon icon="mdi:close" class="h-5 w-5" />
          </button>
        </div>

        <!-- Scrollable body -->
        <div class="flex-1 space-y-4 overflow-y-auto px-5 py-4 sm:px-6">
          <div
            v-if="modal.error"
            role="alert"
            class="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2.5 text-sm text-red-300"
          >
            <Icon icon="mdi:alert-circle-outline" class="mt-0.5 h-4 w-4 shrink-0" />
            <span class="min-w-0 break-words">{{ modal.error }}</span>
          </div>

          <!-- ============ Source ============ -->
          <section class="rounded-xl border border-border/70 bg-bg/40 p-4">
            <div class="mb-3 flex items-center gap-2">
              <Icon icon="mdi:source-branch" class="h-4 w-4 shrink-0 text-cyan" />
              <h3 class="text-xs font-semibold uppercase tracking-wide text-white/80">Source</h3>
              <span class="hidden text-xs text-muted sm:inline">— pick the repo, branch and build file</span>
            </div>
            <div class="space-y-3">
              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <!-- GitHub account -->
                <div>
                  <label class="mb-1 block text-xs font-medium uppercase tracking-wide text-muted">
                    GitHub account <span class="text-cyan" aria-hidden="true">*</span>
                  </label>
                  <div class="relative">
                    <Icon icon="mdi:account-circle-outline" class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                    <select v-model="modal.form.github_account_id" @change="onAccountChange" class="w-full appearance-none rounded-lg border border-border bg-input py-2 pl-9 pr-8 text-sm text-white transition focus:border-cyan focus:ring-2 focus:ring-cyan/20 focus:outline-none">
                      <option value="" disabled>Select account</option>
                      <option v-for="a in accounts" :key="a.id" :value="a.id">{{ a.username }}</option>
                    </select>
                    <Icon icon="mdi:chevron-down" class="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                  </div>
                </div>

                <!-- Repo (searchable) -->
                <div class="relative" data-repo-picker>
                  <label class="mb-1 block text-xs font-medium uppercase tracking-wide text-muted">
                    Repository <span class="text-cyan" aria-hidden="true">*</span>
                  </label>
                  <div class="relative">
                    <button
                      type="button"
                      @click="repoPicker.open ? closeRepoPicker() : openRepoPicker()"
                      :disabled="!modal.form.github_account_id || loadingRepos"
                      :aria-expanded="repoPicker.open"
                      aria-haspopup="listbox"
                      class="flex w-full items-center gap-2 rounded-lg border border-border bg-input py-2 pl-9 pr-8 text-left text-sm transition focus:border-cyan focus:ring-2 focus:ring-cyan/20 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                      :class="repoPicker.open ? 'border-cyan ring-2 ring-cyan/20' : ''"
                    >
                      <Icon icon="mdi:source-repository" class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                      <span v-if="loadingRepos" class="text-muted">Loading...</span>
                      <span v-else-if="selectedRepo" class="truncate text-white">{{ selectedRepo.full_name }}</span>
                      <span v-else class="truncate text-muted">Select repository</span>
                      <Icon icon="mdi:chevron-down" class="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted transition" :class="repoPicker.open ? 'rotate-180' : ''" />
                    </button>
                  </div>

                  <!-- Dropdown panel -->
                  <div
                    v-if="repoPicker.open"
                    class="absolute left-0 right-0 z-20 mt-1.5 overflow-hidden rounded-xl border border-border bg-card shadow-modal"
                  >
                    <div class="relative border-b border-border/70 p-2">
                      <Icon icon="mdi:magnify" class="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                      <input
                        ref="repoSearch"
                        v-model="repoPicker.query"
                        @keydown="onRepoInputKeydown"
                        placeholder="Search repositories..."
                        class="w-full rounded-lg border border-border bg-input py-1.5 pl-8 pr-7 text-sm text-white placeholder-white/40 focus:border-cyan focus:outline-none"
                      />
                      <button
                        v-if="repoPicker.query"
                        type="button"
                        @click="repoPicker.query = ''"
                        class="absolute right-4 top-1/2 -translate-y-1/2 text-muted hover:text-white"
                        aria-label="Clear search"
                      >
                        <Icon icon="mdi:close-circle" class="h-4 w-4" />
                      </button>
                    </div>

                    <div ref="repoList" role="listbox" class="max-h-64 overflow-y-auto p-1.5">
                      <div v-if="filteredRepos.length === 0" class="px-3 py-6 text-center text-xs text-muted">
                        <Icon icon="mdi:source-repository" class="mx-auto mb-1 h-5 w-5 text-muted/70" />
                        No repositories match "{{ repoPicker.query }}"
                      </div>
                      <button
                        v-for="(r, i) in filteredRepos"
                        :key="r.full_name"
                        type="button"
                        role="option"
                        :aria-selected="r.full_name === modal.form.repo"
                        :data-active="i === repoPicker.active"
                        @click="selectRepo(r.full_name)"
                        @mouseenter="repoPicker.active = i"
                        class="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition"
                        :class="i === repoPicker.active ? 'bg-cyan/10' : ''"
                      >
                        <Icon :icon="r.private ? 'mdi:lock-outline' : 'mdi:source-repository'" class="h-4 w-4 shrink-0" :class="i === repoPicker.active ? 'text-cyan' : 'text-muted'" />
                        <div class="min-w-0 flex-1">
                          <p class="truncate text-sm text-white">{{ r.full_name }}</p>
                          <p v-if="r.description" class="truncate text-[11px] text-muted">{{ r.description }}</p>
                        </div>
                        <span v-if="r.private" class="shrink-0 rounded bg-white/5 px-1.5 py-0.5 text-[10px] uppercase text-muted">private</span>
                        <Icon v-if="r.full_name === modal.form.repo" icon="mdi:check" class="h-4 w-4 shrink-0 text-cyan" />
                      </button>
                    </div>

                    <div class="flex items-center justify-between border-t border-border/70 px-3 py-1.5 text-[11px] text-muted">
                      <span>{{ filteredRepos.length }} of {{ repos.length }} repositories</span>
                      <span class="hidden sm:inline">↑↓ to navigate · Enter to select · Esc to close</span>
                    </div>
                  </div>
                </div>

                <!-- Branch -->
                <div>
                  <label class="mb-1 block text-xs font-medium uppercase tracking-wide text-muted">Branch</label>
                  <div class="relative">
                    <Icon icon="mdi:source-branch" class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                    <select v-model="modal.form.branch" @change="onBranchChange" :disabled="!modal.form.repo || loadingBranches" class="w-full appearance-none rounded-lg border border-border bg-input py-2 pl-9 pr-8 text-sm text-white transition focus:border-cyan focus:ring-2 focus:ring-cyan/20 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50">
                      <option value="" disabled>{{ loadingBranches ? 'Loading...' : 'Select branch' }}</option>
                      <option v-for="b in branches" :key="b.name" :value="b.name">{{ b.name }}</option>
                    </select>
                    <Icon icon="mdi:chevron-down" class="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                  </div>
                </div>

                <!-- Dockerfile -->
                <div>
                  <label class="mb-1 block text-xs font-medium uppercase tracking-wide text-muted">
                    Dockerfile <span class="text-cyan" aria-hidden="true">*</span>
                  </label>
                  <div class="relative">
                    <Icon icon="mdi:file-document-outline" class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                    <select v-model="modal.form.dockerfile" @change="onDockerfileChange" :disabled="!modal.form.branch || loadingDockerfiles" class="w-full appearance-none rounded-lg border border-border bg-input py-2 pl-9 pr-8 text-sm text-white transition focus:border-cyan focus:ring-2 focus:ring-cyan/20 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50">
                      <option value="" disabled>{{ loadingDockerfiles ? 'Loading...' : 'Select Dockerfile' }}</option>
                      <optgroup v-if="dockerfiles.length" label="Repository Dockerfiles">
                        <option v-for="d in dockerfiles" :key="d" :value="d">{{ d }}</option>
                      </optgroup>
                      <optgroup label="Presets (generate a Dockerfile)">
                        <option v-for="p in dockerPresets" :key="p.id" :value="`preset:${p.id}`">{{ p.name }} preset</option>
                      </optgroup>
                    </select>
                    <Icon icon="mdi:chevron-down" class="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                  </div>
                  <p v-if="dockerfiles.length === 0" class="mt-1 flex items-start gap-1 text-xs text-yellow-400">
                    <Icon icon="mdi:alert-outline" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>No Dockerfile found in this repo — pick a preset below to generate one.</span>
                  </p>
                </div>
              </div>

              <!-- Preset fields (overridable) -->
              <div v-if="isPresetSelected" class="rounded-lg border border-cyan/30 bg-cyan-500/5 p-3">
                <p class="mb-2 flex items-center gap-1.5 text-xs font-semibold text-cyan">
                  <Icon icon="mdi:file-cog-outline" class="h-3.5 w-3.5" />
                  {{ dockerPresets.find((p) => `preset:${p.id}` === modal.form.dockerfile)?.name }} preset settings
                </p>
                <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div v-for="f in dockerPresets.find((p) => `preset:${p.id}` === modal.form.dockerfile)?.fields ?? []" :key="f.key">
                    <label class="mb-1 block text-xs text-white/60">{{ f.label }}</label>
                    <select v-if="f.type === 'select'" v-model="presetValues[f.key]" class="w-full rounded-lg border border-border bg-input px-2.5 py-1.5 text-xs text-white transition focus:border-cyan focus:ring-2 focus:ring-cyan/20 focus:outline-none">
                      <option v-for="o in f.options" :key="o" :value="o">{{ o }}</option>
                    </select>
                    <input v-else v-model="presetValues[f.key]" :type="f.type === 'number' ? 'number' : 'text'" :placeholder="f.placeholder ?? f.default" class="w-full rounded-lg border border-border bg-input px-2.5 py-1.5 text-xs text-white placeholder-white/40 transition focus:border-cyan focus:ring-2 focus:ring-cyan/20 focus:outline-none" />
                  </div>
                </div>
              </div>
            </div>
          </section>

          <!-- ============ Build & Runtime ============ -->
          <section class="rounded-xl border border-border/70 bg-bg/40 p-4">
            <div class="mb-3 flex items-center gap-2">
              <Icon icon="mdi:application-cog-outline" class="h-4 w-4 shrink-0 text-cyan" />
              <h3 class="text-xs font-semibold uppercase tracking-wide text-white/80">Build &amp; Runtime</h3>
              <span class="hidden text-xs text-muted sm:inline">— app identity and container sizing</span>
            </div>
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label class="mb-1 block text-xs font-medium uppercase tracking-wide text-muted">
                  App name <span class="text-cyan" aria-hidden="true">*</span>
                </label>
                <div class="relative">
                  <Icon icon="mdi:tag-outline" class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                  <input v-model="modal.form.name" class="w-full rounded-lg border border-border bg-input py-2 pl-9 pr-3 text-sm text-white placeholder-white/40 transition focus:border-cyan focus:ring-2 focus:ring-cyan/20 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50" />
                </div>
              </div>
              <div>
                <label class="mb-1 block text-xs font-medium uppercase tracking-wide text-muted">Tag environment</label>
                <div class="relative">
                  <Icon icon="mdi:label-outline" class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                  <select v-model="modal.form.tag_env" class="w-full appearance-none rounded-lg border border-border bg-input py-2 pl-9 pr-8 text-sm text-white transition focus:border-cyan focus:ring-2 focus:ring-cyan/20 focus:outline-none">
                    <option value="prod">prod</option>
                    <option value="uat">uat</option>
                    <option value="dev">dev</option>
                  </select>
                  <Icon icon="mdi:chevron-down" class="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                </div>
              </div>
              <div>
                <label class="mb-1 block text-xs font-medium uppercase tracking-wide text-muted">Port</label>
                <div class="relative">
                  <Icon icon="mdi:server-network" class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                  <input v-model.number="modal.form.port" type="number" min="1" max="65535" class="w-full rounded-lg border border-border bg-input py-2 pl-9 pr-3 text-sm text-white placeholder-white/40 transition focus:border-cyan focus:ring-2 focus:ring-cyan/20 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50" />
                </div>
              </div>
              <div>
                <label class="mb-1 block text-xs font-medium uppercase tracking-wide text-muted">Replicas</label>
                <div class="relative">
                  <Icon icon="mdi:server-outline" class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                  <input v-model.number="modal.form.replicas" type="number" min="1" max="20" class="w-full rounded-lg border border-border bg-input py-2 pl-9 pr-3 text-sm text-white placeholder-white/40 transition focus:border-cyan focus:ring-2 focus:ring-cyan/20 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50" />
                </div>
              </div>
            </div>
          </section>

          <!-- ============ Health & Retention ============ -->
          <section class="rounded-xl border border-border/70 bg-bg/40 p-4">
            <div class="mb-3 flex items-center gap-2">
              <Icon icon="mdi:heart-pulse" class="h-4 w-4 shrink-0 text-cyan" />
              <h3 class="text-xs font-semibold uppercase tracking-wide text-white/80">Health &amp; Retention</h3>
              <span class="hidden text-xs text-muted sm:inline">— probes and image cleanup</span>
            </div>
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label class="mb-1 block text-xs font-medium uppercase tracking-wide text-muted">Health path</label>
                <div class="relative">
                  <Icon icon="mdi:link-variant" class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                  <input v-model="modal.form.health_path" placeholder="/health" class="w-full rounded-lg border border-border bg-input py-2 pl-9 pr-3 text-sm text-white placeholder-white/40 transition focus:border-cyan focus:ring-2 focus:ring-cyan/20 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50" />
                </div>
              </div>
              <div>
                <label class="mb-1 flex items-center gap-1 text-xs font-medium uppercase tracking-wide text-muted">
                  Health check every
                  <Icon icon="mdi:information-outline" class="h-3.5 w-3.5 cursor-help text-muted" title="How often (in seconds) the container is probed. A container that fails the check is recreated from the same image." />
                </label>
                <div class="relative">
                  <input
                    v-model.number="modal.form.health_interval"
                    type="number"
                    min="5"
                    max="3600"
                    placeholder="30"
                    class="w-full rounded-lg border border-border bg-input py-2 pl-3 pr-10 text-sm text-white placeholder-white/40 transition focus:border-cyan focus:ring-2 focus:ring-cyan/20 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                  />
                  <span class="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted">sec</span>
                </div>
              </div>
              <div>
                <label class="mb-1 flex items-center gap-1 text-xs font-medium uppercase tracking-wide text-muted">
                  Keep images
                  <Icon icon="mdi:information-outline" class="h-3.5 w-3.5 cursor-help text-muted" title="How many recent image versions to keep. Older images are deleted after each successful deploy." />
                </label>
                <div class="relative">
                  <input
                    v-model.number="modal.form.keep_images"
                    type="number"
                    min="1"
                    max="50"
                    placeholder="2"
                    class="w-full rounded-lg border border-border bg-input py-2 pl-3 pr-3 text-sm text-white placeholder-white/40 transition focus:border-cyan focus:ring-2 focus:ring-cyan/20 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                  />
                </div>
              </div>
            </div>
            <div class="mt-3 space-y-2">
              <p class="flex items-start gap-1.5 text-xs text-muted">
                <Icon icon="mdi:package-variant-closed-remove" class="mt-0.5 h-3.5 w-3.5 shrink-0 text-cyan" />
                <span>After each successful deploy, images older than the newest {{ modal.form.keep_images || 2 }} version(s) are deleted. Images used by running containers are never removed.</span>
              </p>
              <p class="flex items-start gap-1.5 rounded-lg border border-cyan-400/20 bg-cyan-500/5 px-2.5 py-1.5 text-xs text-white/60">
                <Icon icon="mdi:heart-pulse" class="mt-0.5 h-3.5 w-3.5 shrink-0 text-cyan" />
                <span>Every {{ modal.form.health_interval || 30 }}s each container is probed at <code class="text-cyan">{{ modal.form.health_path || '/health' }}</code>. If the check fails, the container is recreated from the same image automatically.</span>
              </p>
            </div>
          </section>

          <!-- ============ Networking ============ -->
          <section class="rounded-xl border border-border/70 bg-bg/40 p-4">
            <div class="mb-3 flex items-center gap-2">
              <Icon icon="mdi:web" class="h-4 w-4 shrink-0 text-cyan" />
              <h3 class="text-xs font-semibold uppercase tracking-wide text-white/80">Networking</h3>
              <span class="hidden text-xs text-muted sm:inline">— public hostname</span>
            </div>
            <div>
              <label class="mb-1 block text-xs font-medium uppercase tracking-wide text-muted">Domain (reverse proxy target)</label>
              <div class="relative">
                <Icon icon="mdi:earth" class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                <input v-model="modal.form.domain" placeholder="e.g. example.com (optional)" class="w-full rounded-lg border border-border bg-input py-2 pl-9 pr-3 text-sm text-white placeholder-white/40 transition focus:border-cyan focus:ring-2 focus:ring-cyan/20 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50" />
              </div>
              <p class="mt-1 text-[11px] text-muted">Link or remove domains from the Routing Map on the app's deploy page.</p>
            </div>
          </section>

          <!-- ============ Environment variables ============ -->
          <section class="rounded-xl border border-border/70 bg-bg/40 p-4">
            <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div class="flex items-center gap-2">
                <Icon icon="mdi:key-variant" class="h-4 w-4 shrink-0 text-cyan" />
                <h3 class="text-xs font-semibold uppercase tracking-wide text-white/80">Environment variables</h3>
              </div>
              <div class="flex items-center gap-1.5">
                <button @click="addEnv" class="flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-xs text-white/70 transition hover:border-cyan hover:text-cyan focus:outline-none focus:ring-2 focus:ring-cyan/30">
                  <Icon icon="mdi:plus" class="h-3.5 w-3.5" />
                  Add
                </button>
                <button @click="exportEnv" class="flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-xs text-white/70 transition hover:border-cyan hover:text-cyan focus:outline-none focus:ring-2 focus:ring-cyan/30">
                  <Icon icon="mdi:export" class="h-3.5 w-3.5" />
                  Export
                </button>

                <!-- Import menu -->
                <div class="relative" data-env-import>
                  <button
                    type="button"
                    @click="envImport.open ? closeEnvImport() : openEnvImport()"
                    :disabled="importingEnv"
                    :aria-expanded="envImport.open"
                    aria-haspopup="menu"
                    class="flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-xs text-white/70 transition hover:border-cyan hover:text-cyan focus:outline-none focus:ring-2 focus:ring-cyan/30 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Icon :icon="importingEnv ? 'mdi:loading' : 'mdi:import'" class="h-3.5 w-3.5" :class="{ 'animate-spin': importingEnv }" />
                    {{ importingEnv ? 'Importing...' : 'Import' }}
                    <Icon v-if="!importingEnv" icon="mdi:chevron-down" class="h-3 w-3" />
                  </button>

                  <div
                    v-if="envImport.open"
                    role="menu"
                    class="absolute right-0 z-20 mt-1.5 w-64 overflow-hidden rounded-xl border border-border bg-card shadow-modal"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      @click="importEnvFromRepo"
                      class="flex w-full items-start gap-2.5 px-3 py-2.5 text-left transition hover:bg-white/5 focus:bg-white/5 focus:outline-none"
                    >
                      <Icon icon="mdi:github" class="mt-0.5 h-4 w-4 shrink-0 text-cyan" />
                      <span class="min-w-0">
                        <span class="block text-xs font-medium text-white">From repository</span>
                        <span class="block text-[11px] leading-tight text-muted">Read <code class="text-cyan">.env</code> from the repo root on this branch</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      @click="pickLocalEnv"
                      class="flex w-full items-start gap-2.5 border-t border-border/70 px-3 py-2.5 text-left transition hover:bg-white/5 focus:bg-white/5 focus:outline-none"
                    >
                      <Icon icon="mdi:file-upload-outline" class="mt-0.5 h-4 w-4 shrink-0 text-cyan" />
                      <span class="min-w-0">
                        <span class="block text-xs font-medium text-white">Upload from computer</span>
                        <span class="block text-[11px] leading-tight text-muted">Choose a local .env file</span>
                      </span>
                    </button>
                  </div>
                </div>

                <input
                  ref="envFileInput"
                  type="file"
                  accept=".env,text/plain,application/octet-stream"
                  class="hidden"
                  @change="onLocalEnvFile"
                />
              </div>
            </div>
            <div v-if="modal.form.env.length === 0" class="flex flex-col items-center gap-1.5 rounded-lg border border-dashed border-border-light px-3 py-4 text-center text-xs text-muted">
              <Icon icon="mdi:key-variant" class="h-5 w-5 text-muted/70" />
              <span>No environment variables</span>
            </div>
            <div class="space-y-2">
              <div v-for="(e, i) in modal.form.env" :key="i" class="flex items-center gap-2">
                <span class="w-5 shrink-0 text-right font-mono text-[11px] text-muted/70" aria-hidden="true">{{ i + 1 }}</span>
                <input v-model="e.key" placeholder="KEY" class="w-2/5 min-w-0 rounded-lg border border-border bg-input px-2.5 py-1.5 font-mono text-xs text-white placeholder-white/40 transition focus:border-cyan focus:ring-2 focus:ring-cyan/20 focus:outline-none" />
                <input v-model="e.value" placeholder="value" class="min-w-0 flex-1 rounded-lg border border-border bg-input px-2.5 py-1.5 font-mono text-xs text-white placeholder-white/40 transition focus:border-cyan focus:ring-2 focus:ring-cyan/20 focus:outline-none" />
                <button @click="removeEnv(i)" class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border text-muted transition hover:border-red-400/60 hover:bg-red-500/10 hover:text-red-400 focus:outline-none focus:ring-2 focus:ring-red-500/30" aria-label="Remove variable">
                  <Icon icon="mdi:close" class="h-4 w-4" />
                </button>
              </div>
            </div>
          </section>
        </div>

        <!-- Sticky footer -->
        <div class="flex shrink-0 items-center justify-end gap-2 border-t border-border/70 bg-card px-5 py-3 sm:px-6">
          <button @click="closeModal" class="rounded-lg border border-border px-4 py-2 text-sm text-white/70 transition hover:bg-white/5 hover:text-white focus:outline-none focus:ring-2 focus:ring-cyan/30">
            Cancel
          </button>
          <button @click="save" :disabled="modal.saving" class="flex items-center gap-1.5 rounded-lg bg-cyan px-4 py-2 text-sm font-semibold text-navy transition hover:bg-cyan-400 focus:outline-none focus:ring-2 focus:ring-cyan/40 disabled:cursor-not-allowed disabled:opacity-50">
            <Icon v-if="modal.saving" icon="mdi:loading" class="h-4 w-4 animate-spin" />
            {{ modal.saving ? 'Saving...' : 'Save Application' }}
          </button>
        </div>
      </div>
    </div>
    <!-- Delete confirmation -->
    <ConfirmDialog
      :open="deleteDialog.open"
      icon="mdi:delete-outline"
      title="Delete application?"
      :message="`“${deleteDialog.app?.name ?? ''}” will be removed from Servix. This cannot be undone.`"
      :details="[
        deleteDialog.app?.repo ? `Repository: ${deleteDialog.app.repo}${deleteDialog.app.branch ? ' · ' + deleteDialog.app.branch : ''}` : '',
        'Its deployment, containers and environment variables are removed.',
        'The GitHub repository itself is not affected.',
      ].filter(Boolean)"
      :confirm-text="deleteDialog.app?.name ?? ''"
      confirm-label="Delete application"
      cancel-label="Cancel"
      tone="danger"
      :loading="deleteDialog.loading"
      :error="deleteDialog.error"
      @confirm="confirmDelete"
      @cancel="closeDelete"
    />

    <!-- Build log modal (realtime) -->
    <div v-if="buildModal.open" class="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4" @click.self="closeBuildModal">
      <div class="flex h-[70vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-modal">
        <div class="flex shrink-0 items-center justify-between border-b border-border px-5 py-3">
          <div class="flex items-center gap-2">
            <Icon
              :icon="buildModal.running ? 'mdi:loading' : buildModal.ok === false ? 'mdi:alert-circle' : 'mdi:check-circle'"
              class="h-5 w-5"
              :class="buildModal.running ? 'animate-spin text-cyan' : buildModal.ok === false ? 'text-red-400' : 'text-emerald-400'"
            />
            <div>
              <h3 class="font-semibold text-white">Build: {{ buildModal.appName }}</h3>
              <p class="text-xs" :class="buildModal.running ? 'text-muted' : buildModal.ok === false ? 'text-red-400' : 'text-emerald-400'">
                {{ buildModal.running ? 'Building image…' : buildModal.ok === false ? 'Build failed' : 'Build complete' }}
              </p>
            </div>
          </div>
          <button @click="closeBuildModal" class="text-white/50 hover:text-white" aria-label="Close">
            <Icon icon="mdi:close" class="h-5 w-5" />
          </button>
        </div>

        <p
          v-if="!buildModal.running && buildModal.ok === false"
          role="alert"
          class="mx-5 mt-3 flex shrink-0 items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2.5 text-sm text-red-300"
        >
          <Icon icon="mdi:alert-circle-outline" class="mt-0.5 h-4 w-4 shrink-0" />
          <span class="min-w-0 break-words">{{ buildModal.error || 'The build failed — see the log below for details.' }}</span>
        </p>

        <div ref="buildLogContainer" class="mt-3 flex-1 overflow-y-auto bg-black/80 p-4">
          <pre class="whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-white/80" v-html="buildLogHtml || (buildModal.running ? 'Starting build…' : '')"></pre>
        </div>

        <div class="flex shrink-0 justify-end gap-2 border-t border-border px-5 py-3">
          <button @click="closeBuildModal" class="rounded-lg border border-border px-3 py-1.5 text-sm text-white/70 hover:border-white">Close</button>
        </div>
      </div>
    </div>
  </div>
</template>
