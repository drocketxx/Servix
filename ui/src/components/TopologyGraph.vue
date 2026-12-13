<script setup lang="ts">
import { computed } from 'vue'
import { Icon } from '@iconify/vue'

const props = defineProps<{
  config: any
}>()

/* ------------------------------------------------------------------ */
/* Layout constants (SVG user units — scaled by viewBox)               */
/* ------------------------------------------------------------------ */
const CARD_W = 210
const CARD_H = 56
const GAP_X = 120
const GAP_Y = 16
const PAD = 24
const COL_LEFT = PAD
const COL_MID = PAD + CARD_W + GAP_X
const COL_RIGHT = COL_MID + CARD_W + GAP_X
const WIDTH = COL_RIGHT + CARD_W + PAD
const MIN_HEIGHT = 120

type SslMode = 'none' | 'cloudflare' | 'letsencrypt'

interface DomainNode {
  kind: 'domain'
  id: string
  key: string
  name: string
  listen: number | string
  ssl: SslMode
  cf: boolean
  locations: number
  y: number
}

interface TargetNode {
  kind: 'target'
  id: string
  key: string
  label: string
  host: string
  port: string
  path: string
  static: boolean
  ws: boolean
  /** Set when this target is a Servix-deployed application. */
  appId?: string
  appName?: string
  /** Number of running containers behind this app. */
  replicas?: number
  y: number
}

interface TopoEdge {
  key: string
  d: string
  x1: number
  y1: number
  x2: number
  y2: number
  ws: boolean
  delay: number
}

interface ContainerNode {
  id: string
  parentId: string
  label: string
  y: number
}

function cleanUrl(url: string): { host: string; port: string } {
  const raw = String(url ?? '').trim()
  if (!raw) return { host: '', port: '' }
  try {
    const u = new URL(raw.includes('://') ? raw : `http://${raw}`)
    return { host: u.hostname, port: u.port || (u.protocol === 'https:' ? '443' : '80') }
  } catch {
    const [host, port] = raw.replace(/^[a-z]+:\/\//i, '').split('/')[0].split(':')
    return { host: host || raw, port: port || '' }
  }
}

function sslModeOf(server: any): SslMode {
  const mode = server?.ssl_mode
  if (mode === 'cloudflare' || mode === 'letsencrypt' || mode === 'none') return mode
  if (server?.cloudflare?.enabled) return 'cloudflare'
  if (server?.ssl) return 'letsencrypt'
  return 'none'
}

/* ------------------------------------------------------------------ */
/* Build nodes + edges                                                 */
/* ------------------------------------------------------------------ */
const graph = computed(() => {
  const servers: any[] = Array.isArray(props.config?.servers) ? props.config.servers : []
  const applications: any[] = Array.isArray(props.config?.applications) ? props.config.applications : []
  const appById = new Map<string, any>(applications.map((a: any) => [a.id, a]))
  const left: DomainNode[] = []
  const right: TargetNode[] = []
  const targetsByKey = new Map<string, TargetNode>()
  const links: { from: DomainNode; to: TargetNode; ws: boolean }[] = []
  const seenLinks = new Set<string>()

  const pushTarget = (t: Omit<TargetNode, 'kind' | 'id' | 'y'>) => {
    const existing = targetsByKey.get(t.key)
    if (existing) {
      if (t.ws) existing.ws = true
      return existing
    }
    const node: TargetNode = { ...t, kind: 'target', id: `t-${targetsByKey.size}`, y: 0 }
    targetsByKey.set(t.key, node)
    right.push(node)
    return node
  }

  let leftY = 0
  servers.forEach((server, si) => {
    const name = String(server?.server_name || '').trim() || 'unnamed domain'
    const ssl = sslModeOf(server)
    const domain: DomainNode = {
      kind: 'domain',
      id: `d-${si}`,
      key: name,
      name,
      listen: server?.listen ?? 80,
      ssl,
      cf: !!server?.cloudflare?.enabled,
      locations: Array.isArray(server?.locations) ? server.locations.length : 0,
      y: 0,
    }
    left.push(domain)

    const domainLinks: { node: TargetNode; ws: boolean }[] = []
    const addLink = (node: TargetNode, ws: boolean) => {
      const k = `${domain.id}->${node.id}`
      if (seenLinks.has(k)) return
      seenLinks.add(k)
      domainLinks.push({ node, ws })
    }

    for (const loc of Array.isArray(server?.locations) ? server.locations : []) {
      const path = String(loc?.path || '/')
      const ws = !!loc?.websocket
      if (loc?.app_id) {
        // Location proxied to a Servix-deployed application.
        const app = appById.get(loc.app_id)
        const name = app?.name ?? loc.app_id
        const node = pushTarget({
          key: `a:${loc.app_id}`,
          label: name,
          host: app?.domain || 'deployed app',
          port: app?.port != null ? String(app.port) : '',
          path,
          static: false,
          ws,
          appId: loc.app_id,
          appName: name,
          replicas: app?.replicas ?? 1,
        })
        addLink(node, ws)
      } else if (loc?.proxy_pass && loc.proxy_pass !== 'upstream') {
        const { host, port } = cleanUrl(loc.proxy_pass)
        const node = pushTarget({
          key: `p:${host}:${port}`,
          label: port ? `${host}:${port}` : host,
          host,
          port,
          path,
          static: false,
          ws,
        })
        addLink(node, ws)
      } else if (loc?.root) {
        const root = String(loc.root)
        const node = pushTarget({
          key: `s:${root}`,
          label: root,
          host: root,
          port: '',
          path,
          static: true,
          ws,
        })
        addLink(node, ws)
      }
    }

    if (Array.isArray(server?.upstream)) {
      for (const up of server.upstream) {
        if (!up?.host) continue
        const port = up?.port != null ? String(up.port) : ''
        const node = pushTarget({
          key: `p:${up.host}:${port}`,
          label: port ? `${up.host}:${port}` : String(up.host),
          host: String(up.host),
          port,
          path: '',
          static: false,
          ws: false,
        })
        addLink(node, false)
      }
    }

    const height = Math.max(CARD_H, domainLinks.length * CARD_H + Math.max(0, domainLinks.length - 1) * GAP_Y)
    domain.y = leftY + height / 2
    leftY += height + 28

    for (const { node, ws } of domainLinks) links.push({ from: domain, to: node, ws })
  })

  // Vertical flow of the right column
  let rightY = 0
  for (const node of right) {
    node.y = rightY + CARD_H / 2
    rightY += CARD_H + GAP_Y
  }

  // Container nodes (third column) — one per replica of a deployed app.
  const containers: ContainerNode[] = []
  for (const node of right) {
    if (!node.appId) continue
    const app = appById.get(node.appId)
    const count = Math.max(1, app?.replicas ?? 1)
    for (let i = 0; i < count; i++) {
      containers.push({
        id: `c-${node.id}-${i}`,
        parentId: node.id,
        label: `${node.appName}-${i + 1}`,
        y: 0,
      })
    }
  }

  // Center the shorter columns against the tallest one
  const leftH = leftY > 0 ? leftY - 28 : 0
  const rightH = rightY > 0 ? rightY - GAP_Y : 0
  const containerH = containers.length * CARD_H + Math.max(0, containers.length - 1) * GAP_Y
  const contentH = Math.max(leftH, rightH, containerH)
  const offsetL = (contentH - leftH) / 2
  const offsetR = (contentH - rightH) / 2
  for (const n of left) n.y += offsetL
  for (const n of right) n.y += offsetR

  // Stack containers next to their app node
  const byParent = new Map<string, ContainerNode[]>()
  for (const c of containers) {
    const list = byParent.get(c.parentId) ?? []
    list.push(c)
    byParent.set(c.parentId, list)
  }
  let cursor = PAD
  for (const node of right) {
    const list = byParent.get(node.id)
    if (!list?.length) continue
    const blockH = list.length * CARD_H + Math.max(0, list.length - 1) * GAP_Y
    const startY = Math.max(cursor, node.y - blockH / 2)
    list.forEach((c, i) => {
      c.y = startY + i * (CARD_H + GAP_Y) + CARD_H / 2
    })
    cursor = startY + blockH + GAP_Y
  }

  const height = Math.max(MIN_HEIGHT, contentH + PAD * 2)

  const x1 = COL_LEFT + CARD_W
  const x2 = COL_MID
  const x3 = COL_RIGHT

  const edges: TopoEdge[] = links.map((l, i) => {
    const y1 = l.from.y
    const y2 = l.to.y
    const bend = Math.max(28, Math.abs(y2 - y1) * 0.45)
    return {
      key: `${l.from.id}-${l.to.id}`,
      d: `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`,
      x1,
      y1,
      x2,
      y2,
      ws: l.ws,
      delay: (i % 6) * 0.3,
    }
  })

  // App → container edges
  const containerEdges: TopoEdge[] = containers.map((c, i) => {
    const parent = right.find((n) => n.id === c.parentId)!
    const y1 = parent.y
    const y2 = c.y
    const bend = Math.max(28, Math.abs(y2 - y1) * 0.45)
    return {
      key: `${parent.id}-${c.id}`,
      d: `M ${x2 + CARD_W} ${y1} C ${x2 + CARD_W + bend} ${y1}, ${x3 - bend} ${y2}, ${x3} ${y2}`,
      x1: x2 + CARD_W,
      y1,
      x2: x3,
      y2,
      ws: false,
      delay: (i % 6) * 0.3,
    }
  })

  const staticCount = right.filter((n) => n.static).length

  return {
    left,
    right,
    containers,
    edges,
    containerEdges,
    height,
    stats: {
      domains: servers.length,
      targets: right.length,
      proxy: right.length - staticCount,
      static: staticCount,
      ws: edges.filter((e) => e.ws).length,
      containers: containers.length,
    },
  }
})

const hasData = computed(() => graph.value.left.length > 0)

const sslMeta: Record<SslMode, { icon: string; label: string; cls: string }> = {
  cloudflare: { icon: 'mdi:shield-check', label: 'Cloudflare', cls: 'text-orange-400' },
  letsencrypt: { icon: 'mdi:shield-check', label: "Let's Encrypt", cls: 'text-cyan-400' },
  none: { icon: 'mdi:shield-off-outline', label: 'No SSL', cls: 'text-amber-400/80' },
}

function sslOf(mode: SslMode) {
  return sslMeta[mode] ?? sslMeta.none
}

function domainStyle(node: { y: number }) {
  // Match the SVG exactly: the viewBox is stretched to fill the container
  // (preserveAspectRatio="none"), so x positions must be percentages too.
  return {
    left: `${(COL_LEFT / WIDTH) * 100}%`,
    top: `${node.y}px`,
    width: `${(CARD_W / WIDTH) * 100}%`,
    transform: 'translateY(-50%)',
  }
}

function targetStyle(node: { y: number }) {
  return {
    left: `${(COL_MID / WIDTH) * 100}%`,
    top: `${node.y}px`,
    width: `${(CARD_W / WIDTH) * 100}%`,
    transform: 'translateY(-50%)',
  }
}

function containerStyle(node: { y: number }) {
  return {
    left: `${(COL_RIGHT / WIDTH) * 100}%`,
    top: `${node.y}px`,
    width: `${(CARD_W / WIDTH) * 100}%`,
    transform: 'translateY(-50%)',
  }
}
</script>

<template>
  <div class="relative overflow-hidden rounded-xl border border-border bg-card">
    <!-- Ambient glows -->
    <div class="pointer-events-none absolute -left-24 -top-24 h-64 w-64 rounded-full bg-blue-600/10 blur-3xl" />
    <div class="pointer-events-none absolute -bottom-24 -right-24 h-64 w-64 rounded-full bg-cyan/10 blur-3xl" />

    <!-- Header -->
    <div class="relative flex flex-wrap items-center justify-between gap-3 border-b border-border/60 px-4 py-3 sm:px-5">
      <div class="flex items-center gap-3">
        <div class="flex h-9 w-9 items-center justify-center rounded-lg bg-gradient-to-br from-blue-600 to-cyan text-white shadow-lg shadow-cyan/20">
          <Icon icon="mdi:lan-connect" class="h-5 w-5" />
        </div>
        <div>
          <h3 class="text-sm font-semibold tracking-wide text-white sm:text-base">Network Topology</h3>
          <p class="text-[11px] text-muted">Domain to upstream routing map</p>
        </div>
      </div>
      <div class="flex flex-wrap items-center gap-1.5 text-[11px] font-medium">
        <span class="rounded-full border border-blue-500/30 bg-blue-500/10 px-2.5 py-1 text-blue-400">
          {{ graph.stats.domains }} domain{{ graph.stats.domains === 1 ? '' : 's' }}
        </span>
        <span class="rounded-full border border-cyan/30 bg-cyan/10 px-2.5 py-1 text-cyan-400">
          {{ graph.stats.targets }} target{{ graph.stats.targets === 1 ? '' : 's' }}
        </span>
        <span v-if="graph.stats.ws" class="flex items-center gap-1 rounded-full border border-violet-400/30 bg-violet-500/10 px-2.5 py-1 text-violet-300">
          <Icon icon="mdi:swap-horizontal" class="h-3 w-3" />
          {{ graph.stats.ws }} ws
        </span>
        <span v-if="graph.stats.containers" class="flex items-center gap-1 rounded-full border border-emerald-400/30 bg-emerald-500/10 px-2.5 py-1 text-emerald-300">
          <Icon icon="mdi:docker" class="h-3 w-3" />
          {{ graph.stats.containers }} container{{ graph.stats.containers === 1 ? '' : 's' }}
        </span>
      </div>
    </div>

    <!-- Graph -->
    <div class="relative px-2 py-4 sm:px-4">
      <div
        v-if="hasData"
        class="relative w-full"
        :style="{ height: `${graph.height}px` }"
      >
        <svg
          class="absolute inset-0 h-full w-full"
          :viewBox="`0 0 ${WIDTH} ${graph.height}`"
          preserveAspectRatio="none"
          role="img"
          aria-label="Topology graph of domains and upstream targets"
        >
          <defs>
            <pattern id="topo-grid" width="24" height="24" patternUnits="userSpaceOnUse">
              <path d="M 24 0 L 0 0 0 24" fill="none" stroke="#475569" stroke-width="0.5" stroke-opacity="0.35" />
            </pattern>
            <radialGradient id="topo-fade" cx="50%" cy="45%" r="75%">
              <stop offset="0%" stop-color="#ffffff" stop-opacity="1" />
              <stop offset="100%" stop-color="#ffffff" stop-opacity="0.25" />
            </radialGradient>
            <mask id="topo-mask">
              <rect :width="WIDTH" :height="graph.height" fill="url(#topo-fade)" />
            </mask>
            <linearGradient id="topo-edge" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stop-color="#3b82f6" stop-opacity="0.35" />
              <stop offset="50%" stop-color="#2dd4bf" stop-opacity="0.95" />
              <stop offset="100%" stop-color="#2dd4bf" stop-opacity="0.55" />
            </linearGradient>
            <linearGradient id="topo-edge-ws" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stop-color="#8b5cf6" stop-opacity="0.35" />
              <stop offset="50%" stop-color="#a78bfa" stop-opacity="0.95" />
              <stop offset="100%" stop-color="#c4b5fd" stop-opacity="0.6" />
            </linearGradient>
            <marker
              id="topo-arrow"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="5"
              markerHeight="5"
              markerUnits="strokeWidth"
              orient="auto"
            >
              <path d="M 0 0 L 10 5 L 0 10 z" fill="#2dd4bf" />
            </marker>
            <marker
              id="topo-arrow-ws"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="5"
              markerHeight="5"
              markerUnits="strokeWidth"
              orient="auto"
            >
              <path d="M 0 0 L 10 5 L 0 10 z" fill="#a78bfa" />
            </marker>
          </defs>

          <!-- Background grid -->
          <rect :width="WIDTH" :height="graph.height" fill="url(#topo-grid)" mask="url(#topo-mask)" />

          <!-- Column labels -->
          <text x="24" y="14" fill="#64748b" font-size="9" font-weight="600" letter-spacing="1.2">DOMAINS</text>
          <text :x="COL_MID" y="14" fill="#64748b" font-size="9" font-weight="600" letter-spacing="1.2">UPSTREAM</text>
          <text v-if="graph.containers.length" :x="COL_RIGHT" y="14" fill="#64748b" font-size="9" font-weight="600" letter-spacing="1.2">CONTAINERS</text>

          <!-- Edges -->
          <g v-for="edge in graph.edges" :key="edge.key">
            <path
              :d="edge.d"
              fill="none"
              :stroke="edge.ws ? 'url(#topo-edge-ws)' : 'url(#topo-edge)'"
              stroke-width="1.6"
              stroke-linecap="round"
              :marker-end="edge.ws ? 'url(#topo-arrow-ws)' : 'url(#topo-arrow)'"
            />
            <path
              class="topo-flow"
              :class="{ 'topo-flow-ws': edge.ws }"
              :d="edge.d"
              fill="none"
              stroke-width="1.6"
              stroke-linecap="round"
              :style="{ animationDelay: `${edge.delay}s` }"
            />
            <circle :cx="edge.x1" :cy="edge.y1" r="2.4" :fill="edge.ws ? '#a78bfa' : '#2dd4bf'" />
          </g>

          <!-- App → container edges -->
          <g v-for="edge in graph.containerEdges" :key="edge.key">
            <path
              :d="edge.d"
              fill="none"
              stroke="url(#topo-edge)"
              stroke-width="1.4"
              stroke-linecap="round"
              marker-end="url(#topo-arrow)"
            />
            <path
              class="topo-flow"
              :d="edge.d"
              fill="none"
              stroke-width="1.4"
              stroke-linecap="round"
              :style="{ animationDelay: `${edge.delay}s` }"
            />
            <circle :cx="edge.x1" :cy="edge.y1" r="2.2" fill="#2dd4bf" />
          </g>
        </svg>

        <!-- Domain nodes (HTML overlay) -->
        <!--
          The card box is a fixed 56px band (CARD_H) centred on the node y, exactly
          matching where edges start. Content is centred inside it, so a card whose
          content is taller than the band never shifts the edge anchor off the node.
        -->
        <div
          v-for="node in graph.left"
          :key="node.id"
          class="topo-node topo-node-domain absolute"
          :style="domainStyle(node)"
        >
          <div class="topo-card flex items-center gap-2.5 rounded-xl border border-blue-500/25 bg-bg/90 px-2.5 py-2 backdrop-blur-sm">
            <div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-blue-600 to-cyan text-white shadow-md shadow-blue-600/30">
              <Icon icon="mdi:web" class="h-[18px] w-[18px]" />
            </div>
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-1">
                <p class="truncate text-[12px] font-semibold leading-tight text-white" :title="node.name">{{ node.name }}</p>
                <Icon v-if="node.cf" icon="mdi:cloud" class="h-3.5 w-3.5 shrink-0 text-orange-400" title="Cloudflare proxied" />
              </div>
              <div class="mt-0.5 flex items-center gap-1.5 text-[10px] leading-none">
                <span class="rounded bg-white/5 px-1 py-0.5 font-mono text-white/60">:{{ node.listen }}</span>
                <span class="flex items-center gap-0.5 font-medium" :class="sslOf(node.ssl).cls">
                  <Icon :icon="sslOf(node.ssl).icon" class="h-3 w-3" />
                  <span class="hidden sm:inline">{{ sslOf(node.ssl).label }}</span>
                </span>
              </div>
            </div>
          </div>
        </div>

        <!-- Target nodes (HTML overlay) -->
        <div
          v-for="node in graph.right"
          :key="node.id"
          class="topo-node topo-node-target absolute"
          :style="targetStyle(node)"
        >
          <div
            class="topo-card flex items-center gap-2.5 rounded-xl border bg-bg/90 px-2.5 py-2 backdrop-blur-sm"
            :class="node.static ? 'border-amber-400/25' : 'border-cyan/25'"
          >
            <div
              class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-white shadow-md"
              :class="node.static
                ? 'bg-gradient-to-br from-amber-500/90 to-orange-600/80 shadow-amber-600/20'
                : 'bg-gradient-to-br from-cyan to-blue-600 shadow-cyan/20'"
            >
              <Icon :icon="node.static ? 'mdi:folder-outline' : 'mdi:server'" class="h-[18px] w-[18px]" />
            </div>
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-1">
                <p class="truncate text-[12px] font-semibold leading-tight text-white" :title="node.label">{{ node.label }}</p>
                <Icon
                  v-if="node.ws"
                  icon="mdi:swap-horizontal"
                  class="h-3.5 w-3.5 shrink-0 text-violet-300"
                  title="WebSocket"
                />
              </div>
              <div class="mt-0.5 flex items-center gap-1.5 text-[10px] leading-none">
                <span v-if="node.path" class="truncate font-mono text-white/50">{{ node.path }}</span>
                <span
                  class="rounded px-1 py-0.5 font-medium"
                  :class="node.static ? 'bg-amber-400/10 text-amber-300' : 'bg-cyan/10 text-cyan-300'"
                >
                  {{ node.static ? 'static' : node.appId ? 'app' : 'proxy' }}
                </span>
                <span v-if="node.appId && node.replicas" class="rounded bg-white/5 px-1 py-0.5 font-mono text-white/50">
                  ×{{ node.replicas }}
                </span>
              </div>
            </div>
          </div>
        </div>

        <!-- Container nodes (HTML overlay) -->
        <div
          v-for="node in graph.containers"
          :key="node.id"
          class="topo-node topo-node-target absolute"
          :style="containerStyle(node)"
        >
          <div class="topo-card flex items-center gap-2.5 rounded-xl border border-emerald-400/25 bg-bg/90 px-2.5 py-2 backdrop-blur-sm">
            <div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-emerald-500 to-teal-600 text-white shadow-md shadow-emerald-600/20">
              <Icon icon="mdi:docker" class="h-[18px] w-[18px]" />
            </div>
            <div class="min-w-0 flex-1">
              <p class="truncate text-[12px] font-semibold leading-tight text-white" :title="node.label">{{ node.label }}</p>
              <div class="mt-0.5 flex items-center gap-1.5 text-[10px] leading-none">
                <span class="rounded bg-emerald-400/10 px-1 py-0.5 font-medium text-emerald-300">container</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Empty state -->
      <div v-else class="flex flex-col items-center justify-center px-6 py-14 text-center">
        <div class="mb-4 flex h-16 w-16 items-center justify-center rounded-2xl border border-dashed border-border-light bg-bg/60">
          <Icon icon="mdi:sitemap-outline" class="h-8 w-8 text-muted" />
        </div>
        <h4 class="mb-1 text-sm font-semibold text-white">No topology yet</h4>
        <p class="max-w-xs text-xs text-muted">Add a domain to visualize how requests flow from your domains to upstream servers.</p>
      </div>
    </div>

    <!-- Legend -->
    <div
      v-if="hasData"
      class="relative flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border/60 px-4 py-3 text-[11px] text-muted sm:px-5"
    >
      <span class="flex items-center gap-1.5">
        <span class="flex h-5 w-5 items-center justify-center rounded bg-gradient-to-br from-blue-600 to-cyan text-white">
          <Icon icon="mdi:web" class="h-3 w-3" />
        </span>
        Domain
      </span>
      <span class="flex items-center gap-1.5">
        <span class="flex h-5 w-5 items-center justify-center rounded bg-gradient-to-br from-cyan to-blue-600 text-white">
          <Icon icon="mdi:server" class="h-3 w-3" />
        </span>
        Proxy upstream
      </span>
      <span class="flex items-center gap-1.5">
        <span class="flex h-5 w-5 items-center justify-center rounded bg-gradient-to-br from-amber-500/90 to-orange-600/80 text-white">
          <Icon icon="mdi:folder-outline" class="h-3 w-3" />
        </span>
        Static files
      </span>
      <span v-if="graph.stats.containers" class="flex items-center gap-1.5">
        <span class="flex h-5 w-5 items-center justify-center rounded bg-gradient-to-br from-emerald-500 to-teal-600 text-white">
          <Icon icon="mdi:docker" class="h-3 w-3" />
        </span>
        Container
      </span>
      <span class="flex items-center gap-1.5">
        <Icon icon="mdi:shield-check" class="h-3.5 w-3.5 text-cyan-400" />
        SSL secured
      </span>
      <span class="flex items-center gap-1.5">
        <Icon icon="mdi:cloud" class="h-3.5 w-3.5 text-orange-400" />
        Cloudflare
      </span>
      <span class="flex items-center gap-1.5">
        <Icon icon="mdi:swap-horizontal" class="h-3.5 w-3.5 text-violet-300" />
        WebSocket
      </span>
    </div>
  </div>
</template>

<style scoped>
.topo-node {
  height: 56px; /* = CARD_H, the exact band the edges are drawn into */
  transition:
    transform 0.25s ease,
    box-shadow 0.25s ease,
    border-color 0.25s ease,
    background-color 0.25s ease;
}

/* Card fills the band and centres its content on the edge anchor */
.topo-card {
  height: 100%;
  box-shadow: 0 4px 14px -6px rgba(0, 0, 0, 0.6);
  transition:
    transform 0.25s ease,
    box-shadow 0.25s ease,
    border-color 0.25s ease,
    background-color 0.25s ease;
}

/* Keep translateY(-50%) while scaling on hover */
.topo-node:hover .topo-card {
  transform: scale(1.03);
  background-color: #0b1220;
}

.topo-node-domain:hover .topo-card {
  border-color: rgba(59, 130, 246, 0.6);
  box-shadow: 0 0 0 1px rgba(59, 130, 246, 0.35), 0 8px 24px -8px rgba(59, 130, 246, 0.55);
}

.topo-node-target:hover .topo-card {
  border-color: rgba(45, 212, 191, 0.6);
  box-shadow: 0 0 0 1px rgba(45, 212, 191, 0.35), 0 8px 24px -8px rgba(45, 212, 191, 0.55);
}

/* Animated flow dashes travelling along the bezier */
.topo-flow {
  stroke: #e0fbf7;
  stroke-dasharray: 4 10;
  opacity: 0.85;
  animation: topo-dash 1.6s linear infinite;
}

.topo-flow-ws {
  stroke: #ede9fe;
}

@keyframes topo-dash {
  from {
    stroke-dashoffset: 28;
  }
  to {
    stroke-dashoffset: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .topo-flow {
    animation: none;
    opacity: 0;
  }
  .topo-node {
    transition: none;
  }
  .topo-card {
    transition: none;
  }
}
</style>
