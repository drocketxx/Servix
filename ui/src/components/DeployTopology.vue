<script setup lang="ts">
import { computed, ref, onMounted, onBeforeUnmount, watch } from 'vue'
import { Icon } from '@iconify/vue'
import { useI18n } from 'vue-i18n'
import {
  formatUptime, linkAppDomain,
  type AppDeploymentState, type ContainerState, type AppDomainLink,
} from '../api'

const props = defineProps<{
  app: any
  state: AppDeploymentState | undefined
  /** Full container list (incl. untracked leftovers). Falls back to `state.containers`. */
  containers?: ContainerState[]
}>()

const emit = defineEmits<{
  (e: 'changed'): void
}>()

const { t } = useI18n()

// Reactive clock so uptime labels tick every second.
const now = ref(Date.now())
let timer: ReturnType<typeof setInterval> | null = null
onMounted(() => {
  timer = setInterval(() => { now.value = Date.now() }, 1000)
})
onBeforeUnmount(() => {
  if (timer) clearInterval(timer)
})

// Layout constants (px)
const COL_W = 200
const NODE_H = 48
const GAP_X = 110
const GAP_Y = 14
const PAD = 20

interface TopoNode {
  id: string
  col: number
  y: number
  label: string
  sub: string
  icon: string
  status: string
  /** Domain nodes only: how the domain routes to the app. */
  role?: AppDomainLink['role']
  /** Domain nodes only: whether Cloudflare proxy is enabled. */
  cloudflare?: boolean
}

interface Edge {
  d: string
  /** Whether this edge is "connected" (colored) or pending (gray) */
  connected: boolean
}

/** Domains whose locations route to this app, from the server (falls back to the app's own domain). */
const domains = computed<AppDomainLink[]>(() => {
  const list: AppDomainLink[] = Array.isArray(props.app?.domains) ? props.app.domains : []
  if (list.length > 0) return list
  return props.app?.domain
    ? [{ server_name: props.app.domain, role: 'app', ssl: false }]
    : []
})

const layout = computed(() => {
  const containers = (props.containers ?? props.state?.containers ?? []).filter((c) => c.status !== 'destroyed')
  const domainList = domains.value
  const hasDomain = domainList.length > 0

  // Dynamic columns: only include columns that actually have nodes, so the whole
  // graph is centered horizontally regardless of whether a domain node exists.
  const columnCount = (hasDomain ? 1 : 0) + 1 /* app */ + (containers.length > 0 ? 1 : 0)
  const width = columnCount * COL_W + Math.max(0, columnCount - 1) * GAP_X + PAD * 2
  const colX = (index: number) => PAD + index * (COL_W + GAP_X)

  const domainCol = hasDomain ? colX(0) : -1
  const appCol = colX(hasDomain ? 1 : 0)
  const containerCol = colX((hasDomain ? 1 : 0) + 1)

  const colHeight = (n: number) => n * NODE_H + Math.max(0, n - 1) * GAP_Y
  const containerCount = Math.max(1, containers.length)
  const domainCount = Math.max(1, domainList.length)
  const totalH = Math.max(140, colHeight(Math.max(containerCount, domainCount)) + PAD * 2)

  const centerY = (i: number, count: number) => {
    const offset = (totalH - colHeight(count)) / 2
    return offset + i * (NODE_H + GAP_Y) + NODE_H / 2
  }

  const nodes: TopoNode[] = []
  domainList.forEach((d, i) => {
    const sub = d.ssl ? 'https · ssl' : 'http'
    nodes.push({
      id: `domain-${d.server_name}`,
      col: domainCol,
      y: centerY(i, domainCount),
      label: d.server_name,
      sub,
      icon: 'mdi:earth',
      status: 'ok',
      role: d.role,
      cloudflare: d.cloudflare === true,
    })
  })
  nodes.push({ id: 'app', col: appCol, y: centerY(0, 1), label: props.app.name, sub: `v${props.state?.version ?? 0}`, icon: 'mdi:cube-outline', status: props.state?.active ? 'ok' : 'idle' })
  const currentTime = now.value
  containers.forEach((c, i) => {
    const parts: string[] = []
    if (c.hostPort) parts.push(`:${c.hostPort}`)
    if (c.status === 'running' && c.started_at) parts.push(formatUptime(c.started_at, currentTime))
    else parts.push(statusLabel(c.status))
    const sub = parts.join(' · ')
    nodes.push({ id: c.id, col: containerCol, y: centerY(i, containerCount), label: c.name, sub, icon: 'mdi:server', status: c.status })
  })

  const domainNodes = nodes.filter((n) => n.col === domainCol)
  const app = nodes.find((n) => n.id === 'app')
  const containerNodes = nodes.filter((n) => n.col === containerCol)

  // Edges always render. Each edge is "connected" (colored + animated) only when
  // its target is actually serving:
  //  - domain -> app: connected when the deploy is active
  //  - app -> container: connected only when that container is running
  // Otherwise the edge is shown in gray ("not connected yet").
  const active = props.state?.active === true
  const edges: Edge[] = []
  const mkEdge = (a: TopoNode, b: TopoNode, connected: boolean) => {
    const x1 = a.col + COL_W
    const y1 = a.y
    const x2 = b.col
    const y2 = b.y
    const bend = Math.max(24, Math.abs(y2 - y1) * 0.4)
    edges.push({ d: `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`, connected })
  }
  for (const d of domainNodes) if (app) mkEdge(d, app, active)
  for (const c of containerNodes) if (app) mkEdge(app, c, c.status === 'running')

  return { nodes, edges, height: totalH, width, active }
})

function nodeStyle(n: TopoNode) {
  return {
    left: `${n.col}px`,
    top: `${n.y}px`,
    width: `${COL_W}px`,
    height: `${NODE_H}px`,
    transform: 'translateY(-50%)',
  }
}

function statusColor(status: string): string {
  switch (status) {
    case 'running': return 'border-emerald-400/40'
    case 'error': return 'border-red-400/40'
    case 'ok': return 'border-cyan/40'
    case 'building': return 'border-blue-400/40'
    case 'starting': return 'border-yellow-400/40'
    case 'healthcheck': return 'border-yellow-400/40'
    case 'stopping': return 'border-red-400/40'
    default: return 'border-border'
  }
}

// Status icon (heart = healthy, broken heart = health check failing, etc.)
function statusIcon(status: string): string {
  switch (status) {
    case 'running': return 'mdi:heart'
    case 'healthcheck': return 'mdi:heart-broken'
    case 'starting': return 'mdi:progress-clock'
    case 'building': return 'mdi:hammer-wrench'
    case 'stopping': return 'mdi:stop-circle-outline'
    case 'error': return 'mdi:alert-circle'
    case 'destroyed': return 'mdi:trash-can-outline'
    default: return 'mdi:circle-outline'
  }
}

function statusIconColor(status: string): string {
  switch (status) {
    case 'running': return 'text-emerald-400'
    case 'healthcheck': return 'text-amber-400'
    case 'starting': return 'text-yellow-400'
    case 'building': return 'text-blue-400'
    case 'stopping': return 'text-red-400'
    case 'error': return 'text-red-400'
    default: return 'text-muted'
  }
}

function statusLabel(status: string): string {
  switch (status) {
    case 'running': return 'running'
    case 'building': return 'building'
    case 'starting': return 'starting'
    case 'healthcheck': return 'health check'
    case 'stopping': return 'stopping'
    case 'error': return 'error'
    case 'destroyed': return 'destroyed'
    default: return status
  }
}

// Distinct icon background per node type/status
function iconBg(n: TopoNode): string {
  if (n.id.startsWith('domain-')) return 'bg-gradient-to-br from-blue-600 to-indigo-500'
  if (n.id === 'app') return 'bg-gradient-to-br from-cyan to-blue-600'
  switch (n.status) {
    case 'running': return 'bg-gradient-to-br from-emerald-500 to-teal-600'
    case 'error': return 'bg-gradient-to-br from-red-500 to-rose-600'
    case 'building': return 'bg-gradient-to-br from-blue-500 to-indigo-600'
    case 'starting':
    case 'healthcheck': return 'bg-gradient-to-br from-amber-500 to-orange-600'
    default: return 'bg-gradient-to-br from-slate-500 to-slate-600'
  }
}

// --- Add domains ---
const DOMAIN_RE = /^(\*\.)?([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i

const addOpen = ref(false)
const newDomain = ref('')
const newSsl = ref(true)
const newCloudflare = ref(true)
const addBusy = ref(false)
const addError = ref('')
const addWarnings = ref<string[]>([])
const addInput = ref<HTMLInputElement | null>(null)
const actionNotice = ref('')

watch(addOpen, async (open) => {
  if (open) {
    await new Promise((r) => setTimeout(r, 0))
    addInput.value?.focus()
  }
})

function toggleAdd() {
  addOpen.value = !addOpen.value
  addError.value = ''
  addWarnings.value = []
  actionNotice.value = ''
  if (!addOpen.value) newDomain.value = ''
}

const normalizedNewDomain = computed(() => newDomain.value.trim().toLowerCase().replace(/\.+$/, ''))

const addValidation = computed(() => {
  const d = normalizedNewDomain.value
  if (!d) return ''
  if (!DOMAIN_RE.test(d)) return 'Enter a valid domain, e.g. app.example.com'
  if (domains.value.some((x) => x.server_name.toLowerCase() === d)) return 'This domain is already linked'
  return ''
})

async function submitAdd() {
  if (addBusy.value) return
  const d = normalizedNewDomain.value
  if (!d || addValidation.value) {
    addError.value = addValidation.value || 'Enter a domain'
    return
  }
  addBusy.value = true
  addError.value = ''
  addWarnings.value = []
  try {
    const res = await linkAppDomain(props.app.id, d, newSsl.value, newCloudflare.value)
    addOpen.value = false
    newDomain.value = ''
    actionNotice.value = `${d} linked — it now routes to ${props.app.name}`
    addWarnings.value = res.warnings ?? []
    emit('changed')
  } catch (e: any) {
    addError.value = e?.response?.data?.error ?? 'Failed to link the domain'
  } finally {
    addBusy.value = false
  }
}
</script>

<template>
  <div class="relative overflow-hidden rounded-xl border border-border bg-card">
    <div class="flex flex-wrap items-start justify-between gap-2 border-b border-border/60 px-4 py-2.5">
      <div class="min-w-0">
        <h3 class="flex items-center gap-2 text-sm font-semibold text-white">
          <Icon icon="mdi:lan-connect" class="h-4 w-4 text-cyan" />
          {{ t('routing.title') }}
        </h3>
        <p class="text-[11px] text-muted">{{ t('routing.subtitle') }}</p>
      </div>
      <button
        @click="toggleAdd"
        :aria-expanded="addOpen"
        class="flex shrink-0 items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-xs text-white/70 transition hover:border-cyan hover:text-cyan focus:outline-none focus:ring-2 focus:ring-cyan/30"
        :title="addOpen ? 'Close the add-domain form' : 'Link an existing domain to this app'"
      >
        <Icon :icon="addOpen ? 'mdi:close' : 'mdi:plus'" class="h-3.5 w-3.5" />
        {{ addOpen ? t('common.cancel') : t('routing.addDomain') }}
      </button>
    </div>

    <!-- Inline add-domain form -->
    <div v-if="addOpen" class="border-b border-border/60 bg-bg/40 px-4 py-3">
      <form class="flex flex-col gap-2 sm:flex-row sm:items-start" @submit.prevent="submitAdd">
        <div class="min-w-0 flex-1">
          <div class="relative">
            <Icon icon="mdi:earth" class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
            <input
              ref="addInput"
              v-model="newDomain"
              type="text"
              inputmode="url"
              autocomplete="off"
              spellcheck="false"
              placeholder="app.example.com"
              :disabled="addBusy"
              :aria-invalid="Boolean(addValidation)"
              class="w-full rounded-lg border bg-input py-2 pl-9 pr-3 text-sm text-white placeholder-white/40 transition focus:outline-none focus:ring-2 disabled:cursor-not-allowed disabled:opacity-50"
              :class="addValidation ? 'border-red-400/60 focus:border-red-400 focus:ring-red-400/20' : 'border-border focus:border-cyan focus:ring-cyan/20'"
              @keydown.esc="toggleAdd"
            />
          </div>
          <p v-if="addValidation" class="mt-1 text-[11px] text-red-400">{{ addValidation }}</p>
        </div>
        <label class="flex shrink-0 items-center gap-2 py-2 text-xs text-white/70">
          <input v-model="newSsl" type="checkbox" :disabled="addBusy" class="h-3.5 w-3.5 rounded border-border bg-input accent-cyan" />
          {{ t('routing.httpsLetsEncrypt') }}
        </label>
        <label class="flex shrink-0 items-center gap-2 py-2 text-xs text-white/70">
          <input v-model="newCloudflare" type="checkbox" :disabled="addBusy" class="h-3.5 w-3.5 rounded border-border bg-input accent-cyan" />
          {{ t('routing.configureCloudflare') }}
        </label>
        <button
          type="submit"
          :disabled="addBusy || !normalizedNewDomain || Boolean(addValidation)"
          class="flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-cyan px-3 py-2 text-sm font-semibold text-navy transition hover:bg-cyan-400 focus:outline-none focus:ring-2 focus:ring-cyan/40 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Icon :icon="addBusy ? 'mdi:loading' : 'mdi:link-variant'" class="h-4 w-4" :class="{ 'animate-spin': addBusy }" />
          {{ addBusy ? t('common.loading') : t('routing.linkDomain') }}
        </button>
      </form>
      <p v-if="addError" role="alert" class="mt-2 flex items-start gap-1.5 text-[11px] text-red-400">
        <Icon icon="mdi:alert-circle-outline" class="mt-px h-3.5 w-3.5 shrink-0" />
        <span class="min-w-0 break-all">{{ addError }}</span>
      </p>
      <p v-else class="mt-1 text-[11px] text-muted">
        With Cloudflare enabled, Servix creates the DNS record, proxy and SSL mode automatically. Without it, point the domain's DNS at this server yourself.
      </p>
    </div>

    <div v-if="actionNotice" role="status" class="flex items-start gap-1.5 border-b border-border/60 bg-emerald-500/10 px-4 py-2 text-[11px] text-emerald-300">
      <Icon icon="mdi:check-circle-outline" class="mt-px h-3.5 w-3.5 shrink-0" />
      <span class="min-w-0 break-all">{{ actionNotice }}</span>
    </div>
    <div v-if="addWarnings.length" role="alert" class="border-b border-border/60 bg-amber-500/10 px-4 py-2 text-[11px] text-amber-300">
      <div class="flex items-start gap-1.5">
        <Icon icon="mdi:alert-outline" class="mt-px h-3.5 w-3.5 shrink-0" />
        <div class="min-w-0 space-y-1">
          <p v-for="(w, i) in addWarnings" :key="i" class="break-all">{{ w }}</p>
        </div>
      </div>
    </div>

    <div class="overflow-x-auto">
      <div class="relative mx-auto" :style="{ width: `${layout.width}px`, height: `${layout.height}px` }">
        <svg class="absolute inset-0" :width="layout.width" :height="layout.height" :viewBox="`0 0 ${layout.width} ${layout.height}`">
          <defs>
            <marker id="dt-arrow-on" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" markerUnits="strokeWidth" orient="auto">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="#2dd4bf" />
            </marker>
            <marker id="dt-arrow-off" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" markerUnits="strokeWidth" orient="auto">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="#64748b" />
            </marker>
          </defs>
          <!-- Edge: gray (not connected) or colored (connected) — per edge -->
          <path
            v-for="(e, i) in layout.edges"
            :key="`base-${i}`"
            :d="e.d"
            fill="none"
            :stroke="e.connected ? '#2dd4bf' : '#64748b'"
            stroke-width="2"
            stroke-linecap="round"
            :stroke-opacity="e.connected ? 0.3 : 0.6"
            :stroke-dasharray="e.connected ? undefined : '3 5'"
            :marker-end="e.connected ? 'url(#dt-arrow-on)' : 'url(#dt-arrow-off)'"
          />
          <!-- Animated flow (only for connected edges) -->
          <path
            v-for="(e, i) in layout.edges"
            v-show="e.connected"
            :key="`flow-${i}`"
            class="dt-flow"
            :d="e.d"
            fill="none"
            stroke-width="2.5"
            stroke-linecap="round"
          />
        </svg>

        <div
          v-for="n in layout.nodes"
          :key="n.id"
          class="group absolute flex items-center gap-2 overflow-hidden rounded-xl border bg-bg/90 px-3 backdrop-blur-sm"
          :class="statusColor(n.status)"
          :style="nodeStyle(n)"
        >
          <div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-white" :class="iconBg(n)">
            <Icon :icon="n.icon" class="h-4 w-4" />
          </div>
          <div class="min-w-0 flex-1">
            <p class="flex items-center gap-1 truncate text-xs font-semibold text-white" :title="n.label">
              <span class="truncate">{{ n.label }}</span>
              <!-- Status icon for containers: heart = healthy, broken heart = health check failing -->
              <Icon
                v-if="n.id !== 'app' && !n.id.startsWith('domain-')"
                :icon="statusIcon(n.status)"
                class="h-3.5 w-3.5 shrink-0"
                :class="statusIconColor(n.status)"
                :title="statusLabel(n.status)"
              />
              <Icon
                v-if="n.cloudflare"
                icon="mdi:cloud-check-outline"
                class="h-3.5 w-3.5 shrink-0 text-orange-400"
                title="Proxied by Cloudflare"
              />
            </p>
            <p class="truncate font-mono text-[10px] text-muted">{{ n.sub }}</p>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* Animated flow dashes travelling along the bezier edges */
.dt-flow {
  stroke: #5eead4;
  stroke-dasharray: 6 14;
  opacity: 1;
  animation: dt-dash 1.2s linear infinite;
}

@keyframes dt-dash {
  from {
    stroke-dashoffset: 40;
  }
  to {
    stroke-dashoffset: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .dt-flow {
    animation: none;
    opacity: 0;
  }
}
</style>
