<script setup lang="ts">
import { ref, reactive, computed, onMounted, onBeforeUnmount } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Icon } from '@iconify/vue'
import {
  getToken, isAuthenticated, listApplications, getDeployStatus, deployApplication, destroyApplication,
  getAppContainers, removeAppContainer, restartAppContainer, setAppHealing,
  subscribeStatusStream, formatUptime, type AppDeploymentState, type Application, type ContainerState,
} from '../api'
import Sidebar from '../components/Sidebar.vue'
import DeployTopology from '../components/DeployTopology.vue'
import ConfirmDialog from '../components/ConfirmDialog.vue'

const route = useRoute()
const router = useRouter()

const app = ref<Application | null>(null)
const state = ref<AppDeploymentState | undefined>(undefined)
const containers = ref<ContainerState[]>([])
const loading = ref(true)
const deploying = ref(false)
const loadingContainers = ref(false)
const containersError = ref<string | null>(null)
const removingId = ref<string | null>(null)
const restartingId = ref<string | null>(null)
const togglingHealing = ref(false)
const confirmDialog = reactive({ open: false, loading: false, error: '' })
const removeDialog = reactive({
  open: false,
  loading: false,
  error: '',
  target: null as ContainerState | null,
})
let unsubscribe: (() => void) | null = null

// Reactive clock so uptime labels tick every second.
const now = ref(Date.now())
let clockTimer: ReturnType<typeof setInterval> | null = null

const appId = computed(() => String(route.params.id ?? ''))

const leftoverCount = computed(() => containers.value.filter((c) => c.source === 'docker' && c.status !== 'running').length)
const healingEnabled = computed(() => state.value?.healing !== false)
const runningCount = computed(() => containers.value.filter((c) => c.status === 'running' && c.source !== 'docker').length)
const targetReplicas = computed(() => app.value?.replicas ?? 1)
/** The first failed step, used to show a prominent failure summary. */
const failedStep = computed(() => state.value?.steps?.find((s) => s.status === 'error'))

/** True when removing the target container will be undone by self-healing. */
const removeWillRecreate = computed(
  () => !!removeDialog.target && removeDialog.target.source !== 'docker' && healingEnabled.value,
)
const removeDialogDetails = computed(() => {
  const c = removeDialog.target
  if (!c) return []
  const lines: string[] = []
  if (c.hostPort) lines.push(`Port :${c.hostPort} will be released.`)
  if (removeWillRecreate.value) {
    lines.push(`Self-healing is on — a replacement will be created automatically to keep ${targetReplicas.value} replica(s) running.`)
    lines.push('Pause self-healing first if you want to scale down instead.')
  } else if (c.source === 'docker') {
    lines.push('This container is no longer managed by the app and will not be recreated.')
  } else {
    lines.push('Self-healing is paused, so no replacement will be created.')
  }
  lines.push('The action cannot be undone.')
  return lines
})

async function toggleHealing() {
  if (!state.value || togglingHealing.value) return
  togglingHealing.value = true
  const next = !healingEnabled.value
  try {
    await setAppHealing(appId.value, next)
    await refreshStatus()
  } catch (e: any) {
    containersError.value = e?.response?.data?.error ?? 'Failed to update self-healing'
  } finally {
    togglingHealing.value = false
  }
}

async function loadContainers() {
  if (!appId.value) return
  loadingContainers.value = true
  try {
    containers.value = await getAppContainers(appId.value)
    containersError.value = null
  } catch (e: any) {
    containersError.value = e?.response?.data?.error ?? e?.message ?? 'Failed to load containers'
  } finally {
    loadingContainers.value = false
  }
}

async function load() {
  loading.value = true
  try {
    const apps = await listApplications()
    app.value = apps.find((a) => a.id === appId.value) ?? null
    const states = await getDeployStatus()
    state.value = states.find((s) => s.appId === appId.value)
    await loadContainers()
  } catch (e: any) {
    if (e?.response?.status === 401) router.push('/login')
  } finally {
    loading.value = false
  }
}

async function refreshStatus() {
  try {
    const states = await getDeployStatus()
    state.value = states.find((s) => s.appId === appId.value)
  } catch { /* ignore */ }
  await loadContainers()
}

function removeContainer(c: ContainerState) {
  if (!c.containerId || removingId.value) return
  removeDialog.target = c
  removeDialog.error = ''
  removeDialog.open = true
}

function closeRemoveDialog() {
  if (removeDialog.loading) return
  removeDialog.open = false
  removeDialog.error = ''
  removeDialog.target = null
}

async function confirmRemoveContainer() {
  const c = removeDialog.target
  if (!c?.containerId || removeDialog.loading) return
  removeDialog.loading = true
  removeDialog.error = ''
  removingId.value = c.id
  containersError.value = null
  try {
    await removeAppContainer(appId.value, c.containerId)
    removeDialog.open = false
    removeDialog.target = null
    await refreshStatus()
  } catch (e: any) {
    removeDialog.error = e?.response?.data?.error ?? 'Failed to remove container'
  } finally {
    removeDialog.loading = false
    removingId.value = null
  }
}

async function restartContainer(c: ContainerState) {
  if (!c.containerId || restartingId.value) return
  restartingId.value = c.id
  containersError.value = null
  try {
    await restartAppContainer(appId.value, c.containerId)
    await refreshStatus()
  } catch (e: any) {
    containersError.value = e?.response?.data?.error ?? 'Failed to restart container'
  } finally {
    restartingId.value = null
  }
}

async function deploy() {
  if (deploying.value) return
  deploying.value = true
  try {
    await deployApplication(appId.value)
    await refreshStatus()
  } finally {
    deploying.value = false
  }
}

async function destroy() {
  confirmDialog.open = true
}

function closeConfirm() {
  if (confirmDialog.loading) return
  confirmDialog.open = false
  confirmDialog.error = ''
}

async function confirmDestroy() {
  if (confirmDialog.loading) return
  confirmDialog.loading = true
  confirmDialog.error = ''
  try {
    await destroyApplication(appId.value)
    await refreshStatus()
    confirmDialog.open = false
  } catch (e: any) {
    confirmDialog.error = e?.response?.data?.error ?? 'Failed to destroy'
  } finally {
    confirmDialog.loading = false
  }
}

function statusMeta(status: string): { label: string; icon: string; cls: string; spin: boolean } {
  switch (status) {
    case 'building': return { label: 'Building', icon: 'mdi:hammer-wrench', cls: 'bg-blue-500/10 text-blue-400', spin: true }
    case 'starting': return { label: 'Starting', icon: 'mdi:progress-clock', cls: 'bg-yellow-500/10 text-yellow-400', spin: true }
    case 'healthcheck': return { label: 'Health check', icon: 'mdi:heart-broken', cls: 'bg-amber-500/10 text-amber-400', spin: false }
    case 'running': return { label: 'Healthy', icon: 'mdi:heart', cls: 'bg-emerald-500/10 text-emerald-400', spin: false }
    case 'stopping': return { label: 'Stopping', icon: 'mdi:stop-circle-outline', cls: 'bg-red-500/10 text-red-400', spin: true }
    case 'destroyed': return { label: 'Destroyed', icon: 'mdi:trash-can-outline', cls: 'bg-white/5 text-muted', spin: false }
    case 'error': return { label: 'Error', icon: 'mdi:alert-circle', cls: 'bg-red-500/10 text-red-400', spin: false }
    default: return { label: status, icon: 'mdi:circle-outline', cls: 'bg-white/5 text-muted', spin: false }
  }
}

function stepMeta(status: string): { icon: string; cls: string; spin: boolean } {
  switch (status) {
    case 'done': return { icon: 'mdi:check-circle', cls: 'text-emerald-400', spin: false }
    case 'running': return { icon: 'mdi:loading', cls: 'text-cyan', spin: true }
    case 'error': return { icon: 'mdi:alert-circle', cls: 'text-red-400', spin: false }
    default: return { icon: 'mdi:circle-outline', cls: 'text-white/30', spin: false }
  }
}

onMounted(async () => {
  if (!getToken() && !(await isAuthenticated())) { router.push('/login'); return }
  load()
  clockTimer = setInterval(() => { now.value = Date.now() }, 1000)
  unsubscribe = subscribeStatusStream((event) => {
    if (event.type === 'deploy') void refreshStatus()
    else if (event.type === 'reload') void load()
  })
})

onBeforeUnmount(() => {
  if (unsubscribe) unsubscribe()
  if (clockTimer) clearInterval(clockTimer)
})
</script>

<template>
  <div class="flex h-screen overflow-hidden bg-bg">
    <Sidebar active="deploy" />
    <div class="flex min-w-0 flex-1 flex-col">
      <header class="flex h-16 shrink-0 items-center justify-between border-b border-border bg-bg/95 px-4 backdrop-blur-sm sm:px-6">
        <div class="flex items-center gap-3">
          <button @click="router.push('/deploy')" class="flex items-center gap-1 rounded-lg border border-border px-2.5 py-1.5 text-sm text-white/70 transition hover:border-cyan hover:text-cyan focus:outline-none focus:ring-2 focus:ring-cyan/30" title="Back to Deploy">
            <Icon icon="mdi:arrow-left" class="h-4 w-4" />
            Back
          </button>
          <div>
            <h1 class="text-xl font-bold leading-tight text-white sm:text-2xl">{{ app?.name ?? 'Application' }}</h1>
            <p class="text-xs leading-tight text-muted sm:text-sm">{{ app?.repo }} · {{ app?.branch }}</p>
          </div>
        </div>
        <div class="flex gap-2">
          <button
            @click="deploy"
            :disabled="deploying"
            class="flex items-center gap-1.5 rounded-lg bg-cyan px-3 py-1.5 text-sm font-semibold text-navy transition hover:bg-cyan-400 focus:outline-none focus:ring-2 focus:ring-cyan/40 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Icon :icon="deploying ? 'mdi:loading' : 'mdi:rocket-launch-outline'" class="h-4 w-4" :class="{ 'animate-spin': deploying }" />
            {{ deploying ? 'Deploying...' : 'Deploy' }}
          </button>
          <button
            v-if="state"
            @click="destroy"
            class="flex items-center gap-1.5 rounded-lg border border-red-400/40 px-3 py-1.5 text-sm text-red-400 transition hover:border-red-400 hover:bg-red-400/10 focus:outline-none focus:ring-2 focus:ring-red-400/30"
          >
            <Icon icon="mdi:stop-circle-outline" class="h-4 w-4" />
            Destroy
          </button>
        </div>
      </header>

      <div class="flex-1 overflow-y-auto">
        <main class="mx-auto w-full max-w-[1600px] space-y-4 p-4 sm:p-6">
          <div v-if="loading" class="flex flex-col items-center justify-center gap-3 rounded-2xl border border-border/70 bg-bg/40 px-6 py-16 text-center">
            <Icon icon="mdi:loading" class="h-8 w-8 animate-spin text-cyan" />
            <p class="text-sm text-muted">Loading application</p>
          </div>
          <template v-else-if="app">
            <!-- Routing map -->
            <DeployTopology :app="app" :state="state" :containers="containers" @changed="load" />

            <!-- Deploy steps -->
            <div v-if="state?.steps?.length" class="rounded-xl border border-border/70 bg-bg/40 p-4">
              <div class="mb-3 flex items-center gap-2">
                <Icon icon="mdi:list-status" class="h-4 w-4 shrink-0 text-cyan" />
                <h3 class="text-xs font-semibold uppercase tracking-wide text-white/80">Deploy progress</h3>
                <span class="rounded-full bg-white/5 px-1.5 py-0.5 text-[10px] font-medium text-muted">v{{ state.version }}</span>
                <span class="hidden text-xs text-muted sm:inline">— build, start and health check</span>
              </div>

              <!-- Failure summary -->
              <p
                v-if="failedStep"
                role="alert"
                class="mb-3 flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2.5 text-sm text-red-300"
              >
                <Icon icon="mdi:alert-circle-outline" class="mt-0.5 h-4 w-4 shrink-0" />
                <span class="min-w-0">
                  <span class="font-semibold">Deploy failed — {{ failedStep.label }}</span>
                  <span class="mt-0.5 block break-all font-mono text-xs text-red-300/90">{{ failedStep.detail || 'No error detail was returned.' }}</span>
                </span>
              </p>

              <ol class="space-y-1.5">
                <li v-for="step in state.steps" :key="step.key" class="flex items-start gap-2 text-sm">
                  <Icon :icon="stepMeta(step.status).icon" class="mt-0.5 h-4 w-4 shrink-0" :class="[stepMeta(step.status).cls, { 'animate-spin': stepMeta(step.status).spin }]" />
                  <div class="min-w-0">
                    <span class="font-medium" :class="step.status === 'done' ? 'text-emerald-400' : step.status === 'error' ? 'text-red-400' : step.status === 'running' ? 'text-cyan' : 'text-white/50'">
                      {{ step.label }}
                    </span>
                    <span v-if="step.detail" class="ml-2 break-all font-mono text-xs" :class="step.status === 'error' ? 'text-red-400' : step.status === 'done' ? 'text-emerald-400/80' : 'text-muted'">{{ step.detail }}</span>
                  </div>
                </li>
              </ol>
            </div>

            <!-- Containers detail (all containers tagged with this app id, incl. leftovers) -->
            <div class="rounded-xl border border-border/70 bg-bg/40 p-4">
              <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                  <Icon icon="mdi:docker" class="h-4 w-4 shrink-0 text-cyan" />
                  <h3 class="text-xs font-semibold uppercase tracking-wide text-white/80">Containers</h3>
                  <span class="rounded-full bg-white/5 px-1.5 py-0.5 text-[10px] font-medium text-muted">{{ containers.length }}</span>
                  <span v-if="leftoverCount > 0" class="rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-400">
                    {{ leftoverCount }} not running
                  </span>
                </div>
                <button
                  @click="loadContainers"
                  :disabled="loadingContainers"
                  class="flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-xs text-white/70 transition hover:border-cyan hover:text-cyan focus:outline-none focus:ring-2 focus:ring-cyan/30 disabled:opacity-50"
                  title="Refresh container list"
                >
                  <Icon :icon="loadingContainers ? 'mdi:loading' : 'mdi:refresh'" class="h-3.5 w-3.5" :class="{ 'animate-spin': loadingContainers }" />
                  Refresh
                </button>
              </div>

              <div v-if="containersError" role="alert" class="mb-3 flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2.5 text-sm text-red-300">
                <Icon icon="mdi:alert-circle-outline" class="mt-0.5 h-4 w-4 shrink-0" />
                <span class="min-w-0 break-all">{{ containersError }}</span>
              </div>

              <!-- Self-healing status: replicas are recreated automatically -->
              <div
                v-if="state"
                class="mb-3 flex flex-wrap items-center gap-2 rounded-lg border px-2.5 py-2 text-xs"
                :class="healingEnabled ? 'border-emerald-400/30 bg-emerald-500/5' : 'border-border bg-white/5'"
              >
                <Icon
                  :icon="healingEnabled ? 'mdi:shield-refresh' : 'mdi:shield-off-outline'"
                  class="h-3.5 w-3.5"
                  :class="healingEnabled ? 'text-emerald-400' : 'text-muted'"
                />
                <span class="font-medium" :class="healingEnabled ? 'text-emerald-400' : 'text-white/60'">
                  Self-healing {{ healingEnabled ? 'on' : 'paused' }}
                </span>
                <span class="text-muted">
                  {{ runningCount }}/{{ targetReplicas }} replicas running<span v-if="healingEnabled"> — removed containers are recreated automatically</span>
                </span>
                <button
                  @click="toggleHealing"
                  :disabled="togglingHealing"
                  class="ml-auto flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-white/70 transition hover:border-cyan hover:text-cyan focus:outline-none focus:ring-2 focus:ring-cyan/30 disabled:opacity-50"
                  :title="healingEnabled ? 'Pause automatic recreation' : 'Resume automatic recreation'"
                >
                  <Icon :icon="togglingHealing ? 'mdi:loading' : healingEnabled ? 'mdi:pause' : 'mdi:play'" class="h-3 w-3" :class="{ 'animate-spin': togglingHealing }" />
                  {{ healingEnabled ? 'Pause' : 'Resume' }}
                </button>
              </div>

              <div v-if="loadingContainers && containers.length === 0" class="flex items-center justify-center gap-2 py-6 text-sm text-muted">
                <Icon icon="mdi:loading" class="h-4 w-4 animate-spin text-cyan" />
                Loading containers
              </div>
              <div v-else-if="containers.length === 0" class="flex flex-col items-center justify-center rounded-xl border border-dashed border-border-light bg-card/40 px-4 py-8 text-center text-sm text-muted">
                <Icon icon="mdi:docker" class="mb-2 h-6 w-6 text-muted" />
                No containers yet — click Deploy to build and run.
              </div>
              <div v-else class="space-y-2">
                <div
                  v-for="c in containers"
                  :key="c.id"
                  class="flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-sm"
                  :class="c.source === 'docker' && c.status !== 'running' ? 'border-amber-400/40 bg-amber-500/5' : 'border-border bg-bg/50'"
                >
                  <span class="flex items-center gap-1.5 rounded-full px-2.5 py-1 font-medium" :class="statusMeta(c.status).cls">
                    <Icon :icon="statusMeta(c.status).icon" class="h-3.5 w-3.5" :class="{ 'animate-spin': statusMeta(c.status).spin }" />
                    {{ c.name }}
                  </span>
                  <span class="rounded-full bg-white/5 px-2 py-0.5 font-medium text-white/60">{{ statusMeta(c.status).label }}</span>
                  <span v-if="c.version" class="rounded-full bg-white/5 px-2 py-0.5 font-mono text-[11px] text-muted">v{{ c.version }}</span>
                  <span v-if="c.hostPort" class="rounded-full bg-white/5 px-2 py-0.5 font-mono text-muted">:{{ c.hostPort }}</span>
                  <span v-if="c.started_at" class="flex items-center gap-1 rounded-full bg-white/5 px-2 py-0.5 text-muted" title="Uptime">
                    <Icon icon="mdi:clock-outline" class="h-3 w-3" />
                    {{ formatUptime(c.started_at, now) }}
                  </span>
                  <span
                    v-if="c.restarts"
                    class="flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                    :class="c.restarts >= 3 ? 'bg-red-500/10 text-red-400' : 'bg-amber-500/10 text-amber-400'"
                    :title="c.last_restart_at ? `Restarted ${c.restarts} time(s) — last at ${new Date(c.last_restart_at).toLocaleTimeString()}` : `Restarted ${c.restarts} time(s)`"
                  >
                    <Icon icon="mdi:restart" class="h-3 w-3" />
                    {{ c.restarts }} restart{{ c.restarts === 1 ? '' : 's' }}
                  </span>
                  <span v-if="c.source === 'docker' && c.status !== 'running'" class="flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-400" title="This container belongs to the app but is no longer running">
                    <Icon icon="mdi:alert-outline" class="h-3 w-3" />
                    not running
                  </span>
                  <span v-if="c.error" class="min-w-0 break-all text-xs text-red-400" :title="c.error">{{ c.error }}</span>
                  <span
                    v-if="c.source !== 'docker' && healingEnabled"
                    class="flex items-center gap-1 rounded-full bg-cyan-500/10 px-2 py-0.5 text-[11px] font-medium text-cyan"
                    title="Self-healing is on — removing this container will recreate a replacement automatically"
                  >
                    <Icon icon="mdi:autorenew" class="h-3 w-3" />
                    auto-recreate
                  </span>
                  <button
                    v-if="c.containerId && c.source !== 'docker'"
                    @click="restartContainer(c)"
                    :disabled="restartingId === c.id || removingId === c.id"
                    class="ml-auto flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-xs text-white/70 transition hover:border-cyan hover:text-cyan disabled:opacity-50"
                    :title="`Restart ${c.name} in place (keeps its port and id)`"
                  >
                    <Icon :icon="restartingId === c.id ? 'mdi:loading' : 'mdi:restart'" class="h-3.5 w-3.5" :class="{ 'animate-spin': restartingId === c.id }" />
                    Restart
                  </button>
                  <button
                    v-if="c.containerId"
                    @click="removeContainer(c)"
                    :disabled="removingId === c.id || restartingId === c.id"
                    class="flex items-center gap-1 rounded-lg border border-red-400/40 px-2 py-1 text-xs text-red-400 hover:border-red-400 hover:bg-red-400/10 disabled:opacity-50"
                    :class="c.source === 'docker' ? 'ml-auto' : ''"
                    :title="c.source === 'docker' ? `Force remove ${c.name}` : `Remove ${c.name} (a replacement will be created)`"
                  >
                    <Icon :icon="removingId === c.id ? 'mdi:loading' : 'mdi:delete-outline'" class="h-3.5 w-3.5" :class="{ 'animate-spin': removingId === c.id }" />
                    Remove
                  </button>
                </div>
              </div>
            </div>
          </template>
          <div v-else class="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border-light bg-card/40 px-6 py-16 text-center">
            <div class="mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-bg">
              <Icon icon="mdi:cube-off-outline" class="h-8 w-8 text-muted" />
            </div>
            <h3 class="mb-1 text-lg font-semibold text-white">Application not found</h3>
            <p class="max-w-sm text-sm text-muted">This application may have been deleted. Go back to Deploy to pick another one.</p>
          </div>
        </main>
      </div>
    </div>

    <ConfirmDialog
      :open="confirmDialog.open"
      icon="mdi:stop-circle-outline"
      title="Destroy deployment?"
      :message="`Stop and remove all containers for “${app?.name ?? 'this application'}”. The application configuration is kept, so you can deploy it again later.`"
      :details="[
        app?.repo ? `Repository: ${app.repo}${app.branch ? ' · ' + app.branch : ''}` : '',
        'Running containers will be stopped and removed.',
        'The image and app settings are preserved.',
      ].filter(Boolean)"
      :confirm-text="app?.name ?? ''"
      confirm-label="Destroy"
      cancel-label="Cancel"
      tone="danger"
      :loading="confirmDialog.loading"
      :error="confirmDialog.error"
      @confirm="confirmDestroy"
      @cancel="closeConfirm"
    />

    <ConfirmDialog
      :open="removeDialog.open"
      icon="mdi:delete-outline"
      :title="`Remove container “${removeDialog.target?.name ?? ''}”?`"
      :message="removeWillRecreate
        ? 'This container will be stopped and removed, then recreated automatically by self-healing.'
        : 'This container will be stopped and removed.'"
      :details="removeDialogDetails"
      confirm-label="Remove container"
      cancel-label="Cancel"
      tone="danger"
      :loading="removeDialog.loading"
      :error="removeDialog.error"
      @confirm="confirmRemoveContainer"
      @cancel="closeRemoveDialog"
    />
  </div>
</template>
