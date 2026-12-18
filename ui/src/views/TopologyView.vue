<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue'
import { useRouter } from 'vue-router'
import { Icon } from '@iconify/vue'
import { getConfig, getToken, isAuthenticated } from '../api'
import TopologyGraph from '../components/TopologyGraph.vue'
import Sidebar from '../components/Sidebar.vue'

const router = useRouter()
const config = ref<any>({ wizard: { path: '/c0nfig' }, servers: [] })
const loading = ref(true)
const loadError = ref('')
let timer: any = null

async function refresh() {
  try {
    config.value = await getConfig()
    loadError.value = ''
  } catch (e: any) {
    if (e?.response?.status === 401) {
      router.push('/login')
      return
    }
    loadError.value = e?.response?.data?.error ?? 'Failed to load the network topology'
  } finally {
    loading.value = false
  }
}

onMounted(async () => {
  if (!getToken() && !(await isAuthenticated())) {
    router.push('/login')
    return
  }
  void refresh()
  // Periodically refresh so a newly added domain appears without a manual reload.
  timer = setInterval(() => void refresh(), 5000)
})

onUnmounted(() => {
  if (timer) clearInterval(timer)
})
</script>

<template>
  <div class="flex h-screen overflow-hidden bg-bg">
    <Sidebar active="topology" />

    <div class="flex min-w-0 flex-1 flex-col">
      <header class="flex h-16 shrink-0 items-center justify-between border-b border-border bg-bg/95 px-4 backdrop-blur-sm sm:px-6">
        <div class="min-w-0">
          <h1 class="text-xl font-bold leading-tight text-white sm:text-2xl">Network Topology</h1>
          <p class="truncate text-xs leading-tight text-muted sm:text-sm">Domain to upstream routing map</p>
        </div>
        <div class="flex shrink-0 items-center gap-2">
          <button
            @click="refresh"
            class="flex items-center gap-1.5 rounded-lg bg-cyan px-3 py-1.5 text-sm font-semibold text-navy transition hover:bg-cyan-400 focus:outline-none focus:ring-2 focus:ring-cyan/40 sm:px-4 sm:py-2"
          >
            <Icon icon="mdi:refresh" class="h-4 w-4" />
            Refresh
          </button>
        </div>
      </header>

      <div class="flex-1 overflow-y-auto">
        <main class="mx-auto w-full max-w-[1600px] space-y-4 p-4 sm:p-6">
          <div v-if="loading" class="flex items-center justify-center py-20 text-muted">
            <Icon icon="mdi:loading" class="mr-2 h-5 w-5 animate-spin" />
            Loading topology…
          </div>

          <div v-else-if="loadError" class="rounded-lg border border-red-400/30 bg-red-500/10 p-4 text-sm text-red-300">
            {{ loadError }}
          </div>

          <TopologyGraph v-else :config="config" />
        </main>
      </div>
    </div>
  </div>
</template>
