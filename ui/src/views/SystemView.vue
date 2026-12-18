<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { useRouter } from 'vue-router'
import { Icon } from '@iconify/vue'
import { getSystemInfo, getToken, isAuthenticated, type SystemInfo } from '../api'
import Sidebar from '../components/Sidebar.vue'
import DockerMissingBanner from '../components/DockerMissingBanner.vue'

const router = useRouter()

const info = ref<SystemInfo | null>(null)
const loading = ref(true)
const error = ref('')
const live = ref(true)
const intervalMs = ref(2000)
const lastUpdated = ref<number | null>(null)
let timer: ReturnType<typeof setInterval> | null = null

/** CPU history for the sparkline (last 30 samples). */
const cpuHistory = ref<number[]>([])
/** Network throughput history (rx, tx) for the sparkline. */
const netRxHistory = ref<number[]>([])
const netTxHistory = ref<number[]>([])

async function refresh() {
  try {
    const data = await getSystemInfo()
    info.value = data
    lastUpdated.value = data.timestamp
    error.value = ''
    cpuHistory.value = [...cpuHistory.value, data.cpu.usage].slice(-30)
    netRxHistory.value = [...netRxHistory.value, data.network.totals.rxRate].slice(-30)
    netTxHistory.value = [...netTxHistory.value, data.network.totals.txRate].slice(-30)
  } catch (e: any) {
    if (e?.response?.status === 401) {
      router.push('/login')
      return
    }
    error.value = e?.response?.data?.error ?? 'Failed to load system information'
  } finally {
    loading.value = false
  }
}

function startTimer() {
  stopTimer()
  if (live.value) timer = setInterval(refresh, intervalMs.value)
}

function stopTimer() {
  if (timer) clearInterval(timer)
  timer = null
}

function setInterval_(ms: number) {
  intervalMs.value = ms
  startTimer()
}

onMounted(async () => {
  if (!getToken() && !(await isAuthenticated())) {
    router.push('/login')
    return
  }
  void refresh()
  startTimer()
})

onUnmounted(stopTimer)

// --- Formatting ---
function bytes(n: number | null | undefined): string {
  if (n == null) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`
}

function rate(n: number): string {
  return `${bytes(n)}/s`
}

function duration(seconds: number): string {
  const d = Math.floor(seconds / 86400)
  const h = Math.floor((seconds % 86400) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}

function usageColor(pct: number): string {
  if (pct >= 90) return 'text-red-400'
  if (pct >= 75) return 'text-amber-400'
  return 'text-emerald-400'
}

function barColor(pct: number): string {
  if (pct >= 90) return 'bg-red-500'
  if (pct >= 75) return 'bg-amber-500'
  return 'bg-emerald-500'
}

/** Build an SVG polyline for a sparkline from a series of values. */
function sparkline(values: number[], width = 240, height = 48): string {
  if (values.length < 2) return ''
  const max = Math.max(1, ...values)
  const step = width / (values.length - 1)
  return values
    .map((v, i) => `${(i * step).toFixed(1)},${(height - (v / max) * (height - 4) - 2).toFixed(1)}`)
    .join(' ')
}

const externalInterfaces = computed(() => info.value?.network.interfaces.filter((i) => !i.internal) ?? [])
const internalInterfaces = computed(() => info.value?.network.interfaces.filter((i) => i.internal) ?? [])

const docker = computed(() => info.value?.docker)
</script>

<template>
  <div class="flex h-screen overflow-hidden bg-bg">
    <Sidebar active="system" />
    <div class="flex min-w-0 flex-1 flex-col">
      <header class="flex h-16 shrink-0 items-center justify-between border-b border-border bg-bg/95 px-4 backdrop-blur-sm sm:px-6">
        <div class="min-w-0">
          <h1 class="text-xl font-bold leading-tight text-white sm:text-2xl">System</h1>
          <p class="truncate text-xs leading-tight text-muted sm:text-sm">
            Live host, network and Docker status
            <span v-if="lastUpdated" class="hidden sm:inline">· updated {{ new Date(lastUpdated).toLocaleTimeString() }}</span>
          </p>
        </div>
        <div class="flex shrink-0 items-center gap-2">
          <label class="hidden items-center gap-2 rounded-lg border border-border px-3 py-1.5 text-xs text-white/70 sm:flex">
            <input v-model="live" type="checkbox" @change="startTimer" class="h-3.5 w-3.5 rounded accent-cyan" />
            <span>Live</span>
          </label>
          <select
            :value="intervalMs"
            @change="setInterval_(Number(($event.target as HTMLSelectElement).value))"
            class="rounded-lg border border-border bg-input px-2 py-1.5 text-xs text-white focus:border-cyan focus:outline-none"
            aria-label="Refresh interval"
          >
            <option :value="1000">1s</option>
            <option :value="2000">2s</option>
            <option :value="5000">5s</option>
            <option :value="10000">10s</option>
          </select>
          <button
            @click="refresh"
            :disabled="loading && !info"
            class="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm text-white/70 transition hover:border-cyan hover:text-cyan disabled:opacity-50"
          >
            <Icon :icon="loading && !info ? 'mdi:loading' : 'mdi:refresh'" class="h-4 w-4" :class="{ 'animate-spin': loading && !info }" />
            <span class="hidden sm:inline">Refresh</span>
          </button>
        </div>
      </header>

      <div class="flex-1 overflow-y-auto">
        <main class="mx-auto w-full max-w-[1600px] space-y-4 p-4 sm:p-6">
          <DockerMissingBanner />
          <p v-if="error" role="alert" class="flex items-start gap-1.5 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-300">
            <Icon icon="mdi:alert-circle-outline" class="mt-0.5 h-4 w-4 shrink-0" />
            <span class="min-w-0 break-all">{{ error }}</span>
          </p>

          <div v-if="loading && !info" class="flex flex-col items-center justify-center gap-3 rounded-2xl border border-border/70 bg-bg/40 px-6 py-16 text-center">
            <Icon icon="mdi:loading" class="h-8 w-8 animate-spin text-cyan" />
            <p class="text-sm text-muted">Collecting system information</p>
          </div>

          <template v-else-if="info">
            <!-- Host + process -->
            <section class="grid gap-4 lg:grid-cols-2">
              <div class="rounded-xl border border-border/70 bg-bg/40 p-4">
                <div class="mb-3 flex items-center gap-2">
                  <Icon icon="mdi:server-network" class="h-4 w-4 shrink-0 text-cyan" />
                  <h3 class="text-xs font-semibold uppercase tracking-wide text-white/80">Host</h3>
                </div>
                <dl class="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                  <dt class="text-muted">Hostname</dt><dd class="truncate font-mono text-white">{{ info.host.hostname }}</dd>
                  <dt class="text-muted">OS</dt><dd class="truncate text-white">{{ info.host.type }} {{ info.host.release }}</dd>
                  <dt class="text-muted">Platform</dt><dd class="font-mono text-white">{{ info.host.platform }} · {{ info.host.arch }}</dd>
                  <dt class="text-muted">Uptime</dt><dd class="text-white">{{ duration(info.host.uptime) }}</dd>
                  <dt class="text-muted">CPU model</dt><dd class="col-span-1 truncate text-white" :title="info.cpu.model">{{ info.cpu.model }}</dd>
                  <dt class="text-muted">Cores</dt><dd class="text-white">{{ info.cpu.cores }}</dd>
                </dl>
              </div>

              <div class="rounded-xl border border-border/70 bg-bg/40 p-4">
                <div class="mb-3 flex items-center gap-2">
                  <Icon icon="mdi:application-cog-outline" class="h-4 w-4 shrink-0 text-cyan" />
                  <h3 class="text-xs font-semibold uppercase tracking-wide text-white/80">Servix process</h3>
                </div>
                <dl class="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                  <dt class="text-muted">PID</dt><dd class="font-mono text-white">{{ info.process.pid }}</dd>
                  <dt class="text-muted">Node.js</dt><dd class="font-mono text-white">{{ info.process.node }}</dd>
                  <dt class="text-muted">Uptime</dt><dd class="text-white">{{ duration(info.process.uptime) }}</dd>
                  <dt class="text-muted">RSS</dt><dd class="text-white">{{ bytes(info.process.rss) }}</dd>
                  <dt class="text-muted">Heap</dt><dd class="text-white">{{ bytes(info.process.heapUsed) }} / {{ bytes(info.process.heapTotal) }}</dd>
                  <dt class="text-muted">Load avg</dt><dd class="font-mono text-white">{{ info.cpu.load.join(' · ') }}</dd>
                </dl>
              </div>
            </section>

            <!-- CPU / RAM / Disk -->
            <section class="grid gap-4 lg:grid-cols-3">
              <div class="rounded-xl border border-border/70 bg-bg/40 p-4">
                <div class="mb-2 flex items-center justify-between">
                  <div class="flex items-center gap-2">
                    <Icon icon="mdi:cpu-64-bit" class="h-4 w-4 shrink-0 text-cyan" />
                    <h3 class="text-xs font-semibold uppercase tracking-wide text-white/80">CPU</h3>
                  </div>
                  <span class="text-lg font-bold tabular-nums" :class="usageColor(info.cpu.usage)">{{ info.cpu.usage }}%</span>
                </div>
                <div class="h-2 overflow-hidden rounded-full bg-white/10">
                  <div class="h-full rounded-full transition-all" :class="barColor(info.cpu.usage)" :style="{ width: `${info.cpu.usage}%` }" />
                </div>
                <svg class="mt-3 w-full" viewBox="0 0 240 48" preserveAspectRatio="none" height="48" aria-hidden="true">
                  <polyline :points="sparkline(cpuHistory)" fill="none" stroke="#2dd4bf" stroke-width="2" stroke-linejoin="round" />
                </svg>
              </div>

              <div class="rounded-xl border border-border/70 bg-bg/40 p-4">
                <div class="mb-2 flex items-center justify-between">
                  <div class="flex items-center gap-2">
                    <Icon icon="mdi:memory" class="h-4 w-4 shrink-0 text-cyan" />
                    <h3 class="text-xs font-semibold uppercase tracking-wide text-white/80">Memory</h3>
                  </div>
                  <span class="text-lg font-bold tabular-nums" :class="usageColor(info.memory.usage)">{{ info.memory.usage }}%</span>
                </div>
                <div class="h-2 overflow-hidden rounded-full bg-white/10">
                  <div class="h-full rounded-full transition-all" :class="barColor(info.memory.usage)" :style="{ width: `${info.memory.usage}%` }" />
                </div>
                <p class="mt-3 text-xs text-muted">
                  <span class="text-white">{{ bytes(info.memory.used) }}</span> used of {{ bytes(info.memory.total) }}
                </p>
                <p class="text-xs text-muted">{{ bytes(info.memory.free) }} free</p>
              </div>

              <div class="rounded-xl border border-border/70 bg-bg/40 p-4">
                <div class="mb-2 flex items-center justify-between">
                  <div class="flex items-center gap-2">
                    <Icon icon="mdi:harddisk" class="h-4 w-4 shrink-0 text-cyan" />
                    <h3 class="text-xs font-semibold uppercase tracking-wide text-white/80">Disk</h3>
                  </div>
                  <span v-if="info.disk" class="text-lg font-bold tabular-nums" :class="usageColor(info.disk.usage)">{{ info.disk.usage }}%</span>
                </div>
                <template v-if="info.disk">
                  <div class="h-2 overflow-hidden rounded-full bg-white/10">
                    <div class="h-full rounded-full transition-all" :class="barColor(info.disk.usage)" :style="{ width: `${info.disk.usage}%` }" />
                  </div>
                  <p class="mt-3 text-xs text-muted">
                    <span class="text-white">{{ bytes(info.disk.used) }}</span> used of {{ bytes(info.disk.total) }}
                  </p>
                  <p class="truncate text-xs text-muted" :title="info.disk.mount">{{ bytes(info.disk.free) }} free · {{ info.disk.mount }}</p>
                </template>
                <p v-else class="mt-3 text-xs text-muted">Disk usage unavailable on this platform.</p>
              </div>
            </section>

            <!-- Network -->
            <section class="rounded-xl border border-border/70 bg-bg/40 p-4">
              <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                  <Icon icon="mdi:lan" class="h-4 w-4 shrink-0 text-cyan" />
                  <h3 class="text-xs font-semibold uppercase tracking-wide text-white/80">Network</h3>
                </div>
                <div class="flex items-center gap-4 text-xs">
                  <span class="flex items-center gap-1 text-emerald-400">
                    <Icon icon="mdi:arrow-down" class="h-3.5 w-3.5" />
                    {{ rate(info.network.totals.rxRate) }}
                  </span>
                  <span class="flex items-center gap-1 text-blue-400">
                    <Icon icon="mdi:arrow-up" class="h-3.5 w-3.5" />
                    {{ rate(info.network.totals.txRate) }}
                  </span>
                </div>
              </div>

              <div class="grid gap-4 lg:grid-cols-2">
                <div>
                  <svg class="w-full" viewBox="0 0 240 56" preserveAspectRatio="none" height="56" aria-hidden="true">
                    <polyline :points="sparkline(netRxHistory, 240, 56)" fill="none" stroke="#34d399" stroke-width="2" stroke-linejoin="round" />
                    <polyline :points="sparkline(netTxHistory, 240, 56)" fill="none" stroke="#60a5fa" stroke-width="2" stroke-linejoin="round" />
                  </svg>
                  <p class="mt-1 text-[11px] text-muted">
                    Total received {{ bytes(info.network.totals.rxBytes) }} · sent {{ bytes(info.network.totals.txBytes) }}
                  </p>
                </div>
                <div class="overflow-hidden rounded-lg border border-border/60">
                  <table class="w-full text-left text-xs">
                    <thead class="bg-white/5 text-muted">
                      <tr>
                        <th class="px-3 py-1.5 font-medium">Interface</th>
                        <th class="px-3 py-1.5 font-medium">Address</th>
                        <th class="px-3 py-1.5 font-medium">MAC</th>
                      </tr>
                    </thead>
                    <tbody class="divide-y divide-border/50">
                      <tr v-for="iface in externalInterfaces" :key="`${iface.name}-${iface.address}`">
                        <td class="px-3 py-1.5 text-white">{{ iface.name }}</td>
                        <td class="px-3 py-1.5 font-mono text-white/80">{{ iface.address }}</td>
                        <td class="px-3 py-1.5 font-mono text-muted">{{ iface.mac }}</td>
                      </tr>
                      <tr v-if="externalInterfaces.length === 0">
                        <td colspan="3" class="px-3 py-3 text-center text-muted">No external network interfaces</td>
                      </tr>
                    </tbody>
                  </table>
                  <p v-if="internalInterfaces.length" class="border-t border-border/50 px-3 py-1.5 text-[11px] text-muted">
                    + {{ internalInterfaces.length }} loopback interface(s)
                  </p>
                </div>
              </div>
            </section>

            <!-- Docker -->
            <section class="rounded-xl border border-border/70 bg-bg/40 p-4">
              <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                  <Icon icon="mdi:docker" class="h-4 w-4 shrink-0 text-cyan" />
                  <h3 class="text-xs font-semibold uppercase tracking-wide text-white/80">Docker</h3>
                </div>
                <span
                  class="flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                  :class="docker?.available ? 'bg-emerald-500/10 text-emerald-400' : 'bg-red-500/10 text-red-400'"
                >
                  <Icon :icon="docker?.available ? 'mdi:check-circle' : 'mdi:alert-circle'" class="h-3.5 w-3.5" />
                  {{ docker?.available ? 'Connected' : 'Unavailable' }}
                </span>
              </div>

              <p v-if="!docker?.available" class="flex items-start gap-1.5 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                <Icon icon="mdi:alert-circle-outline" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span class="min-w-0 break-all">{{ docker?.error ?? 'Docker daemon is not reachable' }}</span>
              </p>

              <div v-else class="grid gap-4 lg:grid-cols-2">
                <dl class="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                  <dt class="text-muted">Server version</dt><dd class="font-mono text-white">{{ docker.serverVersion ?? '—' }}</dd>
                  <dt class="text-muted">Client version</dt><dd class="font-mono text-white">{{ docker.clientVersion ?? '—' }}</dd>
                  <dt class="text-muted">API version</dt><dd class="font-mono text-white">{{ docker.apiVersion ?? '—' }}</dd>
                  <dt class="text-muted">OS</dt><dd class="text-white">{{ docker.os ?? '—' }}</dd>
                  <dt class="text-muted">Kernel</dt><dd class="truncate font-mono text-white" :title="docker.kernel ?? ''">{{ docker.kernel ?? '—' }}</dd>
                  <dt class="text-muted">Storage driver</dt><dd class="text-white">{{ docker.storageDriver ?? '—' }}</dd>
                  <dt class="text-muted">Docker CPUs</dt><dd class="text-white">{{ docker.cpus ?? '—' }}</dd>
                  <dt class="text-muted">Docker memory</dt><dd class="text-white">{{ bytes(docker.memory) }}</dd>
                </dl>
                <div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <div class="rounded-lg border border-border/60 bg-card/40 p-3">
                    <p class="text-[11px] text-muted">Containers</p>
                    <p class="text-xl font-bold text-white">{{ docker.containers?.total ?? 0 }}</p>
                  </div>
                  <div class="rounded-lg border border-border/60 bg-card/40 p-3">
                    <p class="text-[11px] text-muted">Running</p>
                    <p class="text-xl font-bold text-emerald-400">{{ docker.containers?.running ?? 0 }}</p>
                  </div>
                  <div class="rounded-lg border border-border/60 bg-card/40 p-3">
                    <p class="text-[11px] text-muted">Stopped</p>
                    <p class="text-xl font-bold text-muted">{{ docker.containers?.stopped ?? 0 }}</p>
                  </div>
                  <div class="rounded-lg border border-border/60 bg-card/40 p-3">
                    <p class="text-[11px] text-muted">Images</p>
                    <p class="text-xl font-bold text-white">{{ docker.images ?? 0 }}</p>
                  </div>
                </div>
              </div>
            </section>
          </template>
        </main>
      </div>
    </div>
  </div>
</template>
