<script setup lang="ts">
import { ref, onMounted } from 'vue'
import { Icon } from '@iconify/vue'
import { scanPorts, scanLan, type ScannedPort, type LanScanResult } from '../api'

const emit = defineEmits<{ select: [url: string]; close: [] }>()

const ports = ref<ScannedPort[]>([])
const loading = ref(true)
const error = ref('')

const lanMode = ref(false)
const lanSubnets = ref<string[]>([])
const lanHosts = ref<LanScanResult['hosts']>([])
const lanLoading = ref(false)
const lanError = ref('')

async function scan() {
  loading.value = true
  error.value = ''
  try {
    ports.value = await scanPorts()
  } catch (e: any) {
    error.value = e?.response?.data?.error ?? 'Scan failed'
  } finally {
    loading.value = false
  }
}

async function scanNetwork() {
  lanMode.value = true
  lanLoading.value = true
  lanError.value = ''
  lanHosts.value = []
  lanSubnets.value = []
  try {
    const result = await scanLan()
    lanSubnets.value = result.subnets ?? []
    lanHosts.value = result.hosts ?? []
  } catch (e: any) {
    lanError.value = e?.response?.data?.error ?? 'LAN scan failed'
  } finally {
    lanLoading.value = false
  }
}

function backToLocal() {
  lanMode.value = false
}

onMounted(scan)
</script>

<template>
  <div class="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4" @click.self="emit('close')">
    <div class="flex max-h-[80vh] w-full max-w-md flex-col rounded-2xl border border-border bg-card shadow-modal">
      <div class="flex items-center justify-between border-b border-border px-5 py-3">
        <div>
          <h3 class="font-semibold text-white">{{ lanMode ? 'Scan LAN' : 'Scan open ports' }}</h3>
          <p class="text-xs text-muted">{{ lanMode ? 'Services on other devices in your network' : 'Services listening on this machine' }}</p>
        </div>
        <button @click="emit('close')" class="text-white/50 hover:text-white" aria-label="Close">
          <Icon icon="mdi:close" class="h-5 w-5" />
        </button>
      </div>

      <div class="flex-1 overflow-y-auto p-2">
        <!-- Local scan -->
        <template v-if="!lanMode">
          <p v-if="loading" class="flex items-center gap-2 p-4 text-sm text-muted">
            <Icon icon="mdi:loading" class="h-4 w-4 animate-spin" />
            Scanning...
          </p>
          <p v-else-if="error" class="p-4 text-sm text-red-400">{{ error }}</p>
          <p v-else-if="ports.length === 0" class="p-4 text-sm text-muted">No open ports found</p>
          <button
            v-for="p in ports"
            :key="p.port"
            @click="emit('select', p.url)"
            class="flex w-full items-center justify-between rounded-lg px-3 py-2 text-left transition hover:bg-input"
          >
            <span class="flex items-center gap-2">
              <Icon icon="mdi:lan-connect" class="h-4 w-4 text-cyan" />
              <span class="font-mono text-sm text-white">:{{ p.port }}</span>
            </span>
            <span class="font-mono text-xs text-muted">{{ p.url }}</span>
          </button>
        </template>

        <!-- LAN scan -->
        <template v-else>
          <p v-if="lanLoading" class="flex items-center gap-2 p-4 text-sm text-muted">
            <Icon icon="mdi:loading" class="h-4 w-4 animate-spin" />
            Scanning network… this may take a moment
          </p>
          <p v-else-if="lanError" class="p-4 text-sm text-red-400">{{ lanError }}</p>
          <template v-else>
            <p v-if="lanSubnets.length" class="px-3 pb-2 text-xs text-muted">
              Subnet{{ lanSubnets.length === 1 ? '' : 's' }}: <span class="font-mono text-white/70">{{ lanSubnets.join(', ') }}</span>
            </p>
            <p v-if="lanHosts.length === 0" class="p-4 text-sm text-muted">No open services found on the network</p>
            <button
              v-for="h in lanHosts"
              :key="`${h.host}:${h.port}`"
              @click="emit('select', h.url)"
              class="flex w-full items-center justify-between rounded-lg px-3 py-2 text-left transition hover:bg-input"
            >
              <span class="flex min-w-0 items-center gap-2">
                <Icon icon="mdi:server-network" class="h-4 w-4 shrink-0 text-cyan" />
                <span class="truncate font-mono text-sm text-white">{{ h.host }}:{{ h.port }}</span>
              </span>
              <span class="ml-2 shrink-0 font-mono text-xs text-muted">http</span>
            </button>
          </template>
        </template>
      </div>

      <div class="flex justify-between gap-2 border-t border-border px-5 py-3">
        <div class="flex gap-2">
          <button
            @click="lanMode ? scanNetwork() : scan()"
            class="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm text-white/70 hover:border-cyan hover:text-cyan"
          >
            <Icon icon="mdi:refresh" class="h-4 w-4" />
            {{ lanMode ? 'Rescan LAN' : 'Rescan' }}
          </button>
          <button
            @click="lanMode ? backToLocal() : scanNetwork()"
            class="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm text-white/70 hover:border-cyan hover:text-cyan"
          >
            <Icon :icon="lanMode ? 'mdi:laptop' : 'mdi:lan-connect'" class="h-4 w-4" />
            {{ lanMode ? 'Local ports' : 'Scan LAN' }}
          </button>
        </div>
        <button @click="emit('close')" class="rounded-lg border border-border px-3 py-1.5 text-sm text-white/70 hover:border-white">Close</button>
      </div>
    </div>
  </div>
</template>
