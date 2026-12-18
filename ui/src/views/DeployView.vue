<script setup lang="ts">
import { ref, reactive, computed, onMounted, onBeforeUnmount } from 'vue'
import { useRouter } from 'vue-router'
import { Icon } from '@iconify/vue'
import {
  getToken, isAuthenticated, listApplications, getDeployStatus, deployApplication, destroyApplication,
  subscribeStatusStream, type AppDeploymentState, type DeployStep,
} from '../api'
import Sidebar from '../components/Sidebar.vue'
import DockerMissingBanner from '../components/DockerMissingBanner.vue'
import ConfirmDialog from '../components/ConfirmDialog.vue'

const router = useRouter()
const applications = ref<any[]>([])
const states = ref<AppDeploymentState[]>([])
const appSearch = ref('')
const filteredApplications = computed(() => {
  const q = appSearch.value.trim().toLowerCase()
  if (!q) return applications.value
  return applications.value.filter(
    (a) =>
      String(a.name ?? '').toLowerCase().includes(q) ||
      String(a.repo ?? '').toLowerCase().includes(q) ||
      String(a.branch ?? '').toLowerCase().includes(q) ||
      String(a.domain ?? '').toLowerCase().includes(q),
  )
})
const loading = ref(true)
const deploying = ref<Record<string, boolean>>({})
const confirmDialog = reactive({
  open: false,
  loading: false,
  error: '',
  appId: '',
  appName: '',
  repo: '',
  branch: '',
})
let unsubscribe: (() => void) | null = null

async function load() {
  loading.value = true
  try {
    applications.value = await listApplications()
    states.value = await getDeployStatus()
  } catch (e: any) {
    if (e?.response?.status === 401) router.push('/login')
  } finally {
    loading.value = false
  }
}

async function refreshStatus() {
  try {
    states.value = await getDeployStatus()
  } catch { /* ignore */ }
}

function appState(appId: string): AppDeploymentState | undefined {
  return states.value.find((s) => s.appId === appId)
}

function openDetail(app: any) {
  router.push(`/deploy/${app.id}`)
}

async function deploy(appId: string) {
  if (deploying.value[appId]) return
  deploying.value[appId] = true
  try {
    await deployApplication(appId)
    await refreshStatus()
  } finally {
    deploying.value[appId] = false
  }
}

async function destroy(appId: string) {
  const app = applications.value.find((a) => a.id === appId)
  confirmDialog.appId = appId
  confirmDialog.appName = app?.name ?? 'this application'
  confirmDialog.repo = app?.repo ?? ''
  confirmDialog.branch = app?.branch ?? ''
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
    await destroyApplication(confirmDialog.appId)
    await refreshStatus()
    confirmDialog.open = false
  } catch (e: any) {
    confirmDialog.error = e?.response?.data?.error ?? 'Failed to destroy application'
  } finally {
    confirmDialog.loading = false
  }
}

function statusMeta(status: string): { label: string; icon: string; cls: string; spin: boolean } {
  switch (status) {
    case 'building': return { label: 'Building', icon: 'mdi:hammer-wrench', cls: 'bg-blue-500/10 text-blue-400', spin: true }
    case 'starting': return { label: 'Starting', icon: 'mdi:play-circle-outline', cls: 'bg-yellow-500/10 text-yellow-400', spin: true }
    case 'healthcheck': return { label: 'Health check', icon: 'mdi:heart-pulse', cls: 'bg-yellow-500/10 text-yellow-400', spin: true }
    case 'running': return { label: 'Running', icon: 'mdi:check-circle', cls: 'bg-cyan-500/10 text-cyan', spin: false }
    case 'stopping': return { label: 'Stopping', icon: 'mdi:stop-circle-outline', cls: 'bg-red-500/10 text-red-400', spin: true }
    case 'destroyed': return { label: 'Destroyed', icon: 'mdi:trash-can-outline', cls: 'bg-white/5 text-muted', spin: false }
    case 'error': return { label: 'Error', icon: 'mdi:alert-circle', cls: 'bg-red-500/10 text-red-400', spin: false }
    default: return { label: status, icon: 'mdi:circle-outline', cls: 'bg-white/5 text-muted', spin: false }
  }
}

/** The first step that failed (used for the failure summary banner). */
function failedStep(state: AppDeploymentState): DeployStep | undefined {
  return state.steps?.find((s) => s.status === 'error')
}

onMounted(async () => {
  if (!getToken() && !(await isAuthenticated())) { router.push('/login'); return }
  load()
  unsubscribe = subscribeStatusStream((event) => {
    if (event.type === 'deploy') void refreshStatus()
    else if (event.type === 'reload') void load()
  })
})

onBeforeUnmount(() => {
  if (unsubscribe) unsubscribe()
})
</script>

<template>
  <div class="flex h-screen overflow-hidden bg-bg">
    <Sidebar active="deploy" />
    <div class="flex min-w-0 flex-1 flex-col">
      <header class="flex h-16 shrink-0 items-center justify-between border-b border-border bg-bg/95 px-4 backdrop-blur-sm sm:px-6">
        <div>
          <h1 class="text-xl font-bold leading-tight text-white sm:text-2xl">Deploy</h1>
          <p class="text-xs leading-tight text-muted sm:text-sm">Deployments and container status (realtime)</p>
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
          <button @click="refreshStatus" class="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm text-white/70 transition hover:border-cyan hover:text-cyan focus:outline-none focus:ring-2 focus:ring-cyan/30">
            <Icon icon="mdi:refresh" class="h-4 w-4" />
            Refresh
          </button>
        </div>
      </header>

      <div class="flex-1 overflow-y-auto">
        <main class="mx-auto w-full max-w-[1600px] p-4 sm:p-6">
          <DockerMissingBanner />
          <div v-if="loading" class="flex flex-col items-center justify-center gap-3 rounded-2xl border border-border/70 bg-bg/40 px-6 py-16 text-center">
            <Icon icon="mdi:loading" class="h-8 w-8 animate-spin text-cyan" />
            <p class="text-sm text-muted">Loading applications</p>
          </div>
          <div v-else-if="applications.length === 0" class="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border-light bg-card/40 px-6 py-16 text-center">
            <div class="mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-bg">
              <Icon icon="mdi:rocket-launch-outline" class="h-8 w-8 text-muted" />
            </div>
            <h3 class="mb-1 text-lg font-semibold text-white">No applications to deploy</h3>
            <p class="text-sm text-muted">Create an application first, then deploy it here.</p>
          </div>

          <div v-else-if="filteredApplications.length === 0" class="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border-light bg-card/40 px-6 py-16 text-center">
            <Icon icon="mdi:file-search-outline" class="mb-3 h-8 w-8 text-muted" />
            <p class="text-sm text-muted">No applications match “{{ appSearch }}”.</p>
            <button @click="appSearch = ''" class="mt-3 rounded-lg border border-border px-3 py-1.5 text-xs text-white/70 transition hover:border-cyan hover:text-cyan">
              Clear search
            </button>
          </div>

          <div v-else class="overflow-hidden rounded-xl border border-border/70">
            <div class="overflow-x-auto">
              <table class="w-full text-left text-sm">
                <thead class="border-b border-border bg-white/5 text-xs uppercase tracking-wide text-muted">
                  <tr>
                    <th class="px-4 py-3 font-medium">Application</th>
                    <th class="px-4 py-3 font-medium">Domain</th>
                    <th class="px-4 py-3 font-medium">Status</th>
                    <th class="px-4 py-3 font-medium">Containers</th>
                    <th class="hidden px-4 py-3 font-medium lg:table-cell">Version</th>
                    <th class="px-4 py-3 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-border/60">
                  <tr v-for="app in filteredApplications" :key="app.id" class="transition hover:bg-white/[0.02]">
                    <!-- Application -->
                    <td class="px-4 py-3">
                      <button @click="openDetail(app)" class="flex min-w-0 items-center gap-2.5 text-left" title="View routing map">
                        <div class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-blue-600 to-cyan text-white">
                          <Icon icon="mdi:cube-outline" class="h-4.5 w-4.5" />
                        </div>
                        <div class="min-w-0">
                          <p class="flex items-center gap-1 truncate font-semibold text-white hover:text-cyan">
                            {{ app.name }}
                            <Icon icon="mdi:arrow-expand" class="h-3 w-3 shrink-0 text-muted" />
                          </p>
                          <p class="truncate text-xs text-muted">{{ app.repo }} · {{ app.branch }}</p>
                        </div>
                      </button>
                    </td>

                    <!-- Domain -->
                    <td class="px-4 py-3">
                      <span v-if="app.domain" class="inline-flex max-w-[220px] items-center gap-1.5 truncate rounded-full border border-blue-500/30 bg-blue-500/10 px-2.5 py-1 text-xs font-medium text-blue-400">
                        <Icon icon="mdi:earth" class="h-3.5 w-3.5 shrink-0" />
                        <span class="truncate">{{ app.domain }}</span>
                      </span>
                      <span v-else class="text-xs text-muted">—</span>
                    </td>

                    <!-- Status -->
                    <td class="px-4 py-3">
                      <template v-if="appState(app.id)">
                        <span
                          class="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium"
                          :class="appState(app.id)!.active ? 'bg-cyan-500/10 text-cyan' : (failedStep(appState(app.id)!) ? 'bg-red-500/10 text-red-400' : 'bg-white/5 text-muted')"
                        >
                          <Icon
                            :icon="appState(app.id)!.active ? 'mdi:check-circle' : (failedStep(appState(app.id)!) ? 'mdi:alert-circle' : 'mdi:circle-outline')"
                            class="h-3.5 w-3.5 shrink-0"
                          />
                          {{ appState(app.id)!.active ? 'Active' : (failedStep(appState(app.id)!) ? 'Failed' : 'Inactive') }}
                        </span>
                        <p v-if="failedStep(appState(app.id)!)" class="mt-1 max-w-[220px] truncate text-[11px] text-red-400" :title="failedStep(appState(app.id)!)!.detail">
                          {{ failedStep(appState(app.id)!)!.label }}
                        </p>
                      </template>
                      <span v-else class="inline-flex items-center gap-1.5 rounded-full bg-white/5 px-2.5 py-1 text-xs text-muted">
                        <Icon icon="mdi:circle-outline" class="h-3.5 w-3.5 shrink-0" />
                        Not deployed
                      </span>
                    </td>

                    <!-- Containers -->
                    <td class="px-4 py-3">
                      <div v-if="appState(app.id)?.containers?.length" class="flex flex-wrap gap-1.5">
                        <span
                          v-for="c in appState(app.id)!.containers"
                          :key="c.id"
                          class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                          :class="statusMeta(c.status).cls"
                          :title="`${c.name} · ${statusMeta(c.status).label}${c.hostPort ? ' · :' + c.hostPort : ''}${c.error ? ' · ' + c.error : ''}`"
                        >
                          <Icon :icon="statusMeta(c.status).icon" class="h-3 w-3 shrink-0" :class="{ 'animate-spin': statusMeta(c.status).spin }" />
                          <span class="max-w-[140px] truncate">{{ c.name }}</span>
                          <span v-if="c.hostPort" class="font-mono text-muted">:{{ c.hostPort }}</span>
                        </span>
                      </div>
                      <span v-else class="text-xs text-muted">—</span>
                    </td>

                    <!-- Version -->
                    <td class="hidden px-4 py-3 lg:table-cell">
                      <span v-if="appState(app.id)?.version" class="font-mono text-xs text-white/80">v{{ appState(app.id)!.version }}</span>
                      <span v-else class="text-xs text-muted">—</span>
                    </td>

                    <!-- Actions -->
                    <td class="px-4 py-3">
                      <div class="flex justify-end gap-2">
                        <button
                          @click="deploy(app.id)"
                          :disabled="deploying[app.id]"
                          class="flex items-center gap-1.5 rounded-lg bg-cyan px-3 py-1.5 text-xs font-semibold text-navy transition hover:bg-cyan-400 focus:outline-none focus:ring-2 focus:ring-cyan/40 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <Icon :icon="deploying[app.id] ? 'mdi:loading' : 'mdi:rocket-launch-outline'" class="h-3.5 w-3.5" :class="{ 'animate-spin': deploying[app.id] }" />
                          {{ deploying[app.id] ? 'Deploying…' : 'Deploy' }}
                        </button>
                        <button
                          v-if="appState(app.id)"
                          @click="destroy(app.id)"
                          class="flex items-center gap-1.5 rounded-lg border border-red-400/40 px-3 py-1.5 text-xs text-red-400 transition hover:border-red-400 hover:bg-red-400/10 focus:outline-none focus:ring-2 focus:ring-red-400/30"
                        >
                          <Icon icon="mdi:stop-circle-outline" class="h-3.5 w-3.5" />
                          Destroy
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

    <ConfirmDialog
      :open="confirmDialog.open"
      icon="mdi:stop-circle-outline"
      title="Destroy deployment?"
      :message="`Stop and remove all containers for “${confirmDialog.appName}”. The application configuration is kept, so you can deploy it again later.`"
      :details="[
        confirmDialog.repo ? `Repository: ${confirmDialog.repo}${confirmDialog.branch ? ' · ' + confirmDialog.branch : ''}` : '',
        'Running containers will be stopped and removed.',
        'The image and app settings are preserved.',
      ].filter(Boolean)"
      :confirm-text="confirmDialog.appName"
      confirm-label="Destroy"
      cancel-label="Cancel"
      tone="danger"
      :loading="confirmDialog.loading"
      :error="confirmDialog.error"
      @confirm="confirmDestroy"
      @cancel="closeConfirm"
    />
  </div>
</template>
