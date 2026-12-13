<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { Icon } from '@iconify/vue'
import { getSystemInfo, installDocker, type DockerInstallPlan } from '../api'

/**
 * Warns that Docker is missing (needed to build/deploy apps) and offers a
 * one-click install on Linux hosts where Servix runs as root.
 */
const loading = ref(true)
const available = ref(true)
const error = ref<string | null>(null)
const plan = ref<DockerInstallPlan | null>(null)
const installing = ref(false)
const log = ref('')
const result = ref<'idle' | 'ok' | 'failed'>('idle')
const dismissed = ref(false)

const canInstall = computed(() => plan.value?.supported === true)

// Keep the log pinned to the newest line while the install runs.
const logEl = ref<HTMLElement | null>(null)
let pinnedToBottom = true

function onLogScroll() {
  const el = logEl.value
  if (!el) return
  pinnedToBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24
}

watch(
  () => log.value,
  async () => {
    if (!pinnedToBottom) return
    await nextTick()
    const el = logEl.value
    if (el) el.scrollTop = el.scrollHeight
  },
)

async function refresh() {
  loading.value = true
  try {
    const info = await getSystemInfo()
    available.value = info.docker.available
    error.value = info.docker.error ?? null
    plan.value = info.docker.install ?? null
  } catch (e: any) {
    // The banner must never block the page: hide it if the probe fails.
    available.value = true
    error.value = e?.response?.data?.error ?? null
  } finally {
    loading.value = false
  }
}

async function install() {
  if (installing.value) return
  installing.value = true
  log.value = ''
  result.value = 'idle'
  try {
    const { ok } = await installDocker((e) => {
      if (e.event === 'log' && e.data.chunk) log.value += e.data.chunk
    })
    result.value = ok ? 'ok' : 'failed'
    if (ok) await refresh()
  } catch (e: any) {
    result.value = 'failed'
    log.value += `\n${e?.message ?? 'install failed'}`
  } finally {
    installing.value = false
  }
}

onMounted(refresh)
</script>

<template>
  <div v-if="!loading && !available && !dismissed" class="mb-4 rounded-xl border border-amber-400/40 bg-amber-500/10 p-4">
    <div class="flex items-start gap-3">
      <Icon icon="mdi:docker" class="mt-0.5 h-6 w-6 shrink-0 text-amber-400" />
      <div class="min-w-0 flex-1">
        <p class="text-sm font-semibold text-amber-300">Docker is not available</p>
        <p class="mt-1 text-xs leading-5 text-amber-200/80">
          Building and running apps needs Docker.
          <template v-if="error">{{ error }}</template>
        </p>

        <!-- Install from here (Linux + root) -->
        <div v-if="canInstall" class="mt-3">
          <button
            type="button"
            @click="install"
            :disabled="installing"
            class="flex items-center gap-2 rounded-lg bg-amber-400 px-3 py-2 text-sm font-semibold text-navy transition hover:bg-amber-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 disabled:cursor-not-allowed disabled:opacity-60"
          >
            <Icon :icon="installing ? 'mdi:loading' : 'mdi:download'" class="h-4 w-4" :class="{ 'animate-spin': installing }" />
            {{ installing ? 'Installing Docker…' : 'Install Docker' }}
          </button>
          <p class="mt-1.5 text-[11px] text-amber-200/60">
            Runs <code class="font-mono">{{ plan?.method }}</code> as root on this server.
          </p>
        </div>

        <!-- Manual install -->
        <div v-else class="mt-3 flex flex-wrap items-center gap-2">
          <p class="text-xs text-amber-200/80">{{ plan?.reason ?? 'Install Docker manually, then reload this page.' }}</p>
          <a
            href="https://docs.docker.com/engine/install/"
            target="_blank"
            rel="noopener noreferrer"
            class="flex items-center gap-1.5 rounded-lg border border-amber-400/40 px-3 py-1.5 text-xs font-medium text-amber-300 transition hover:bg-amber-400/10"
          >
            <Icon icon="mdi:open-in-new" class="h-3.5 w-3.5" />
            Docker install guide
          </a>
        </div>

        <!-- Progress / result -->
        <div v-if="installing || log" class="mt-3">
          <pre
            ref="logEl"
            @scroll="onLogScroll"
            class="max-h-48 overflow-auto rounded-lg bg-black/40 p-3 font-mono text-[11px] leading-4 text-white/70"
          >{{ log }}</pre>
        </div>
        <p v-if="result === 'ok'" class="mt-2 flex items-center gap-1.5 text-xs text-emerald-400">
          <Icon icon="mdi:check-circle" class="h-4 w-4" />
          Docker installed — reloading…
        </p>
        <p v-else-if="result === 'failed'" class="mt-2 flex items-center gap-1.5 text-xs text-red-400">
          <Icon icon="mdi:alert-circle" class="h-4 w-4" />
          Install failed — see the output above, or install Docker manually.
        </p>
      </div>
      <button
        type="button"
        @click="dismissed = true"
        class="shrink-0 rounded-lg p-1 text-amber-300/60 transition hover:bg-amber-400/10 hover:text-amber-300"
        aria-label="Dismiss"
      >
        <Icon icon="mdi:close" class="h-4 w-4" />
      </button>
    </div>
  </div>
</template>
