<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { useRouter } from 'vue-router'
import { Icon } from '@iconify/vue'
import { getLogsPage, exportLogsCsv, getToken, isAuthenticated, getMetrics, subscribeStatusStream, type LogEntry, type MetricsResponse } from '../api'
import Sidebar from '../components/Sidebar.vue'

const router = useRouter()
const logs = ref<LogEntry[]>([])
const total = ref(0)
const filterPath = ref('')
const filterHost = ref('')
const filterIp = ref('')
const autoRefresh = ref(true)
const pageSize = ref(50)
const offset = ref(0)
const exporting = ref(false)
const loadError = ref('')
const metrics = ref<MetricsResponse | null>(null)
let timer: any = null
let unsubStream: (() => void) | null = null

const page = computed(() => Math.floor(offset.value / pageSize.value) + 1)
const pageCount = computed(() => Math.max(1, Math.ceil(total.value / pageSize.value)))

async function refresh() {
  try {
    const res = await getLogsPage({
      ...(filterPath.value ? { path: filterPath.value } : {}),
      ...(filterHost.value ? { host: filterHost.value } : {}),
      ...(filterIp.value ? { ip: filterIp.value } : {}),
      limit: pageSize.value,
      offset: offset.value,
    })
    logs.value = res.entries
    total.value = res.total
    loadError.value = ''
  } catch (e: any) {
    if (e?.response?.status === 401) {
      router.push('/login')
      return
    }
    loadError.value = e?.response?.data?.error ?? 'Failed to load the request log'
  }
}

function applyFilters() {
  offset.value = 0
  void refresh()
}

function prevPage() {
  if (offset.value === 0) return
  offset.value = Math.max(0, offset.value - pageSize.value)
  void refresh()
}

function nextPage() {
  if (offset.value + pageSize.value >= total.value) return
  offset.value += pageSize.value
  void refresh()
}

async function downloadCsv() {
  if (exporting.value) return
  exporting.value = true
  loadError.value = ''
  try {
    const blob = await exportLogsCsv({
      ...(filterPath.value ? { path: filterPath.value } : {}),
      ...(filterHost.value ? { host: filterHost.value } : {}),
      ...(filterIp.value ? { ip: filterIp.value } : {}),
    })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `servix-access-log-${new Date().toISOString().slice(0, 10)}.csv`
    a.click()
    URL.revokeObjectURL(url)
  } catch (e: any) {
    loadError.value = e?.response?.data?.error ?? 'Failed to export the log'
  } finally {
    exporting.value = false
  }
}

async function loadMetrics() {
  try {
    metrics.value = await getMetrics()
  } catch {
    /* metrics are best-effort */
  }
}

onMounted(async () => {
  if (!getToken() && !(await isAuthenticated())) {
    router.push('/login')
    return
  }
  refresh()
  void loadMetrics()
  // Realtime: refresh the log + metrics when the server reports a new request
  // (throttled to ~1/sec server-side), instead of polling every 2s.
  unsubStream = subscribeStatusStream((event) => {
    if (event.type === 'request') {
      if (autoRefresh.value) refresh()
      void loadMetrics()
    }
  })
  timer = setInterval(() => {
    if (autoRefresh.value) refresh()
    void loadMetrics()
  }, 5000)
})

onUnmounted(() => {
  if (timer) clearInterval(timer)
  if (unsubStream) unsubStream()
})

const stats = computed(() => {
  const totalCount = total.value
  const success = logs.value.filter((l) => l.status < 400).length
  const errors = logs.value.filter((l) => l.status >= 400).length
  const avg = logs.value.length
    ? Math.round(logs.value.reduce((s, l) => s + (l.duration || 0), 0) / logs.value.length)
    : 0
  return { total: totalCount, success, errors, avg }
})

function statusColor(status: number): string {
  if (status < 300) return 'text-cyan'
  if (status < 400) return 'text-yellow-400'
  return 'text-red-400'
}

function methodColor(method: string): string {
  const m = (method || '').toUpperCase()
  if (m === 'GET') return 'text-cyan'
  if (m === 'POST') return 'text-blue-400'
  if (m === 'PUT' || m === 'PATCH') return 'text-yellow-400'
  if (m === 'DELETE') return 'text-red-400'
  return 'text-white/70'
}
</script>

<template>
  <div class="flex h-screen overflow-hidden bg-bg">
    <Sidebar active="dashboard" />

    <div class="flex min-w-0 flex-1 flex-col">
      <!-- Fixed header -->
      <header class="flex h-16 shrink-0 items-center justify-between border-b border-border bg-bg/95 px-4 backdrop-blur-sm sm:px-6">
        <div class="min-w-0">
          <h1 class="text-xl font-bold leading-tight text-white sm:text-2xl">Dashboard</h1>
          <p class="truncate text-xs leading-tight text-muted sm:text-sm">Live request log — updates every 2 seconds</p>
        </div>
        <div class="flex shrink-0 items-center gap-2 sm:gap-3">
          <label class="hidden items-center gap-2 rounded-lg border border-border px-3 py-1.5 text-xs text-white/70 transition hover:border-cyan hover:text-cyan sm:flex">
            <input v-model="autoRefresh" type="checkbox" class="h-3.5 w-3.5 rounded accent-cyan" />
            <span>Auto-refresh</span>
          </label>
          <button
            @click="downloadCsv"
            :disabled="exporting"
            class="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm text-white/70 transition hover:border-cyan hover:text-cyan disabled:opacity-50 sm:py-2"
            title="Export the filtered log as CSV"
          >
            <Icon :icon="exporting ? 'mdi:loading' : 'mdi:download'" class="h-4 w-4" :class="{ 'animate-spin': exporting }" />
            <span class="hidden sm:inline">Export CSV</span>
          </button>
          <button
            @click="refresh"
            class="flex items-center gap-1.5 rounded-lg bg-cyan px-3 py-1.5 text-sm font-semibold text-navy transition hover:bg-cyan-400 focus:outline-none focus:ring-2 focus:ring-cyan/40 disabled:cursor-not-allowed disabled:opacity-50 sm:px-4 sm:py-2"
          >
            <Icon icon="mdi:refresh" class="h-4 w-4" />
            Refresh
          </button>
        </div>
      </header>

      <!-- Scrollable content -->
      <div class="flex-1 overflow-y-auto">
        <main class="mx-auto w-full max-w-[1600px] space-y-4 p-4 sm:p-6">
          <!-- Stats -->
          <section class="rounded-xl border border-border/70 bg-bg/40 p-4">
            <div class="mb-3 flex items-center gap-2">
              <Icon icon="mdi:chart-box-outline" class="h-4 w-4 shrink-0 text-cyan" />
              <h3 class="text-xs font-semibold uppercase tracking-wide text-white/80">Overview</h3>
              <span class="hidden text-xs text-muted sm:inline">— traffic summary for the loaded window</span>
            </div>
            <div class="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <div class="rounded-xl border border-border/70 bg-card/60 p-3 sm:p-4">
                <div class="flex items-center gap-2 text-muted">
                  <Icon icon="mdi:speedometer" class="h-4 w-4 shrink-0" />
                  <span class="text-xs font-medium uppercase tracking-wide">Req / sec</span>
                </div>
                <p class="mt-2 text-2xl font-bold tabular-nums text-cyan">{{ metrics?.requests?.perSecond ?? 0 }}</p>
              </div>
              <div class="rounded-xl border border-border/70 bg-card/60 p-3 sm:p-4">
                <div class="flex items-center gap-2 text-muted">
                  <Icon icon="mdi:chart-timeline-variant" class="h-4 w-4 shrink-0" />
                  <span class="text-xs font-medium uppercase tracking-wide">Req / min</span>
                </div>
                <p class="mt-2 text-2xl font-bold tabular-nums text-cyan">{{ metrics?.requests?.perMinute ?? 0 }}</p>
              </div>
              <div class="rounded-xl border border-border/70 bg-card/60 p-3 sm:p-4">
                <div class="flex items-center gap-2 text-muted">
                  <Icon icon="mdi:chart-line" class="h-4 w-4 shrink-0" />
                  <span class="text-xs font-medium uppercase tracking-wide">Total</span>
                </div>
                <p class="mt-2 text-2xl font-bold tabular-nums text-white">{{ stats.total }}</p>
              </div>
              <div class="rounded-xl border border-border/70 bg-card/60 p-3 sm:p-4">
                <div class="flex items-center gap-2 text-muted">
                  <Icon icon="mdi:alert-circle-outline" class="h-4 w-4 shrink-0" />
                  <span class="text-xs font-medium uppercase tracking-wide">Error rate</span>
                </div>
                <p class="mt-2 text-2xl font-bold tabular-nums" :class="(metrics?.requests?.errorRate ?? 0) > 0 ? 'text-red-400' : 'text-white'">{{ metrics?.requests?.errorRate ?? 0 }}%</p>
              </div>
              <div class="rounded-xl border border-border/70 bg-card/60 p-3 sm:p-4">
                <div class="flex items-center gap-2 text-muted">
                  <Icon icon="mdi:check-circle-outline" class="h-4 w-4 shrink-0" />
                  <span class="text-xs font-medium uppercase tracking-wide">Success</span>
                </div>
                <p class="mt-2 text-2xl font-bold tabular-nums text-cyan">{{ stats.success }}</p>
              </div>
              <div class="rounded-xl border border-border/70 bg-card/60 p-3 sm:p-4">
                <div class="flex items-center gap-2 text-muted">
                  <Icon icon="mdi:alert-circle-outline" class="h-4 w-4 shrink-0" />
                  <span class="text-xs font-medium uppercase tracking-wide">Errors</span>
                </div>
                <p class="mt-2 text-2xl font-bold tabular-nums" :class="stats.errors > 0 ? 'text-red-400' : 'text-white'">{{ stats.errors }}</p>
              </div>
              <div class="rounded-xl border border-border/70 bg-card/60 p-3 sm:p-4">
                <div class="flex items-center gap-2 text-muted">
                  <Icon icon="mdi:timer-outline" class="h-4 w-4 shrink-0" />
                  <span class="text-xs font-medium uppercase tracking-wide">Avg (ms)</span>
                </div>
                <p class="mt-2 text-2xl font-bold tabular-nums text-white">{{ stats.avg }}</p>
              </div>
              <div class="rounded-xl border border-border/70 bg-card/60 p-3 sm:p-4">
                <div class="flex items-center gap-2 text-muted">
                  <Icon icon="mdi:clock-outline" class="h-4 w-4 shrink-0" />
                  <span class="text-xs font-medium uppercase tracking-wide">Req / hour</span>
                </div>
                <p class="mt-2 text-2xl font-bold tabular-nums text-white">{{ metrics?.requests?.perHour ?? 0 }}</p>
              </div>
            </div>
          </section>

          <!-- Filters -->
          <section class="rounded-xl border border-border/70 bg-bg/40 p-4">
            <div class="mb-3 flex items-center gap-2">
              <Icon icon="mdi:filter-variant" class="h-4 w-4 shrink-0 text-cyan" />
              <h3 class="text-xs font-semibold uppercase tracking-wide text-white/80">Filters</h3>
              <span class="hidden text-xs text-muted sm:inline">— press Enter to apply</span>
            </div>
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label class="mb-1 block text-xs font-medium uppercase tracking-wide text-muted">Path</label>
                <div class="relative">
                  <Icon icon="mdi:magnify" class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                  <input
                    v-model="filterPath"
                    @keyup.enter="applyFilters"
                    placeholder="Filter by path"
                    class="w-full rounded-lg border border-border bg-input py-2 pl-9 pr-3 text-sm text-white placeholder-white/40 transition focus:border-cyan focus:ring-2 focus:ring-cyan/20 focus:outline-none"
                  />
                </div>
              </div>
              <div>
                <label class="mb-1 block text-xs font-medium uppercase tracking-wide text-muted">Host</label>
                <div class="relative">
                  <Icon icon="mdi:earth" class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                  <input
                    v-model="filterHost"
                    @keyup.enter="applyFilters"
                    placeholder="Filter by host"
                    class="w-full rounded-lg border border-border bg-input py-2 pl-9 pr-3 text-sm text-white placeholder-white/40 transition focus:border-cyan focus:ring-2 focus:ring-cyan/20 focus:outline-none"
                  />
                </div>
              </div>
              <div>
                <label class="mb-1 block text-xs font-medium uppercase tracking-wide text-muted">Client IP</label>
                <div class="relative">
                  <Icon icon="mdi:ip-network-outline" class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
                  <input
                    v-model="filterIp"
                    @keyup.enter="applyFilters"
                    placeholder="Filter by IP"
                    class="w-full rounded-lg border border-border bg-input py-2 pl-9 pr-3 text-sm text-white placeholder-white/40 transition focus:border-cyan focus:ring-2 focus:ring-cyan/20 focus:outline-none"
                  />
                </div>
              </div>
            </div>
          </section>

          <!-- Requests -->
          <section class="rounded-xl border border-border/70 bg-bg/40 p-4">
            <div class="mb-3 flex items-center gap-2">
              <Icon icon="mdi:format-list-bulleted" class="h-4 w-4 shrink-0 text-cyan" />
              <h3 class="text-xs font-semibold uppercase tracking-wide text-white/80">Requests</h3>
              <span class="hidden text-xs text-muted sm:inline">— newest first</span>
              <span class="ml-auto rounded-full bg-white/5 px-2 py-0.5 text-[11px] font-medium text-muted">{{ total }}</span>
            </div>

            <p v-if="loadError" role="alert" class="mb-3 flex items-start gap-1.5 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-300">
              <Icon icon="mdi:alert-circle-outline" class="mt-0.5 h-4 w-4 shrink-0" />
              <span class="min-w-0 break-all">{{ loadError }}</span>
            </p>

            <div v-if="logs.length === 0" class="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border-light bg-card/40 px-6 py-16 text-center">
              <div class="mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-bg">
                <Icon icon="mdi:chart-box-outline" class="h-8 w-8 text-muted" />
              </div>
              <h3 class="mb-1 text-lg font-semibold text-white">No requests yet</h3>
              <p class="max-w-sm text-sm text-muted">Requests will appear here as soon as traffic reaches your proxied domains.</p>
            </div>

            <div v-else class="overflow-hidden rounded-xl border border-border bg-card">
              <div class="overflow-x-auto">
                <table class="w-full text-left text-sm">
                  <thead class="border-b border-border bg-input text-xs uppercase tracking-wide text-white/60">
                    <tr>
                      <th class="px-4 py-3 font-medium">Time</th>
                      <th class="px-4 py-3 font-medium">IP</th>
                      <th class="px-4 py-3 font-medium">Method</th>
                      <th class="px-4 py-3 font-medium">Path</th>
                      <th class="px-4 py-3 font-medium">Status</th>
                      <th class="px-4 py-3 font-medium">Host</th>
                      <th class="px-4 py-3 text-right font-medium">Duration</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="(log, i) in logs" :key="i" class="border-b border-border transition hover:bg-bg/50">
                      <td class="whitespace-nowrap px-4 py-2.5 text-white/60">{{ new Date(log.timestamp).toLocaleTimeString() }}</td>
                      <td class="whitespace-nowrap px-4 py-2.5">
                        <button
                          v-if="log.ip"
                          @click="filterIp = log.ip; applyFilters()"
                          class="rounded font-mono text-xs text-cyan transition hover:underline"
                          :title="`Filter by ${log.ip}`"
                        >
                          {{ log.ip }}
                        </button>
                        <span v-else class="text-xs text-muted">—</span>
                      </td>
                      <td class="px-4 py-2.5"><span :class="methodColor(log.method)" class="font-mono text-xs font-semibold">{{ log.method }}</span></td>
                      <td class="px-4 py-2.5 font-mono text-xs text-white">{{ log.path }}</td>
                      <td class="px-4 py-2.5"><span :class="statusColor(log.status)" class="font-semibold">{{ log.status }}</span></td>
                      <td class="px-4 py-2.5 text-white/70">{{ log.host }}</td>
                      <td class="px-4 py-2.5 text-right text-white/60">{{ log.duration }} ms</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <!-- Pagination -->
              <div class="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-2.5 text-xs text-muted">
                <div class="flex items-center gap-2">
                  <span>Rows per page</span>
                  <select
                    v-model.number="pageSize"
                    @change="applyFilters"
                    class="rounded border border-border bg-input px-2 py-1 text-white focus:border-cyan focus:outline-none"
                  >
                    <option :value="25">25</option>
                    <option :value="50">50</option>
                    <option :value="100">100</option>
                  </select>
                </div>
                <div class="flex items-center gap-2">
                  <span>Page {{ page }} of {{ pageCount }} · {{ total }} total</span>
                  <button
                    @click="prevPage"
                    :disabled="offset === 0"
                    class="rounded border border-border px-2 py-1 text-white/70 transition hover:border-cyan hover:text-cyan disabled:cursor-not-allowed disabled:opacity-40"
                    aria-label="Previous page"
                  >
                    <Icon icon="mdi:chevron-left" class="h-4 w-4" />
                  </button>
                  <button
                    @click="nextPage"
                    :disabled="offset + pageSize >= total"
                    class="rounded border border-border px-2 py-1 text-white/70 transition hover:border-cyan hover:text-cyan disabled:cursor-not-allowed disabled:opacity-40"
                    aria-label="Next page"
                  >
                    <Icon icon="mdi:chevron-right" class="h-4 w-4" />
                  </button>
                </div>
              </div>
            </div>
          </section>
        </main>
      </div>
    </div>
  </div>
</template>