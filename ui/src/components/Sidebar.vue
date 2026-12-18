<script setup lang="ts">
import { ref } from 'vue'
import { RouterLink, useRouter } from 'vue-router'
import { Icon } from '@iconify/vue'
import { useI18n } from 'vue-i18n'
import { logout as apiLogout } from '../api'

defineProps<{
  active: 'domains' | 'general' | 'dashboard' | 'application' | 'deploy' | 'system' | 'topology'
}>()

const mobileOpen = ref(false)
const { t } = useI18n()
const router = useRouter()

async function logout() {
  mobileOpen.value = false
  try {
    await apiLogout()
  } finally {
    router.push('/login')
  }
}
</script>

<template>
  <!-- Mobile overlay -->
  <div
    v-if="mobileOpen"
    class="fixed inset-0 z-40 bg-black/60 lg:hidden"
    @click="mobileOpen = false"
  ></div>

  <!-- Sidebar -->
  <aside
    class="fixed inset-y-0 left-0 z-50 flex w-64 shrink-0 -translate-x-full flex-col border-r border-border bg-navy transition-transform duration-200 lg:static lg:translate-x-0"
    :class="mobileOpen ? 'translate-x-0' : ''"
  >
    <div class="flex h-16 shrink-0 items-center justify-between border-b border-border px-5">
      <img src="/logo_w.png" alt="Servix" class="h-8 w-auto" />
      <button @click="mobileOpen = false" class="text-white/50 hover:text-white lg:hidden" aria-label="Close menu">
        <Icon icon="mdi:close" class="h-5 w-5" />
      </button>
    </div>

    <nav class="flex-1 space-y-1 overflow-y-auto p-3">
      <p class="px-3 pb-1 pt-2 text-xs font-semibold uppercase tracking-wider text-white/50">{{ t('nav.settings') }}</p>

      <RouterLink
        to="/setup?tab=domains"
        @click="mobileOpen = false"
        class="flex w-full items-center gap-3 rounded-lg border-l-2 border-transparent px-3 py-2 text-sm font-medium transition"
        :class="active === 'domains' ? 'nav-item-active' : 'text-white/60 hover:bg-white/5 hover:text-white'"
      >
        <Icon icon="mdi:web" class="h-5 w-5 shrink-0" />
        {{ t('nav.domains') }}
      </RouterLink>

      <RouterLink
        to="/setup?tab=general"
        @click="mobileOpen = false"
        class="flex w-full items-center gap-3 rounded-lg border-l-2 border-transparent px-3 py-2 text-sm font-medium transition"
        :class="active === 'general' ? 'nav-item-active' : 'text-white/60 hover:bg-white/5 hover:text-white'"
      >
        <Icon icon="mdi:cog-outline" class="h-5 w-5 shrink-0" />
        {{ t('nav.general') }}
      </RouterLink>

      <p class="px-3 pb-1 pt-4 text-xs font-semibold uppercase tracking-wider text-white/50">{{ t('nav.deployment') }}</p>

      <RouterLink
        to="/application"
        @click="mobileOpen = false"
        class="flex w-full items-center gap-3 rounded-lg border-l-2 border-transparent px-3 py-2 text-sm font-medium transition"
        :class="active === 'application' ? 'nav-item-active' : 'text-white/60 hover:bg-white/5 hover:text-white'"
      >
        <Icon icon="mdi:cube-outline" class="h-5 w-5 shrink-0" />
        {{ t('nav.application') }}
      </RouterLink>

      <RouterLink
        to="/deploy"
        @click="mobileOpen = false"
        class="flex w-full items-center gap-3 rounded-lg border-l-2 border-transparent px-3 py-2 text-sm font-medium transition"
        :class="active === 'deploy' ? 'nav-item-active' : 'text-white/60 hover:bg-white/5 hover:text-white'"
      >
        <Icon icon="mdi:rocket-launch-outline" class="h-5 w-5 shrink-0" />
        {{ t('nav.deploy') }}
      </RouterLink>

      <p class="px-3 pb-1 pt-4 text-xs font-semibold uppercase tracking-wider text-white/50">{{ t('nav.monitoring') }}</p>

      <RouterLink
        to="/topology"
        @click="mobileOpen = false"
        class="flex w-full items-center gap-3 rounded-lg border-l-2 border-transparent px-3 py-2 text-sm font-medium transition"
        :class="active === 'topology' ? 'nav-item-active' : 'text-white/60 hover:bg-white/5 hover:text-white'"
      >
        <Icon icon="mdi:graph-outline" class="h-5 w-5 shrink-0" />
        Network Topology
      </RouterLink>

      <RouterLink
        to="/dashboard"
        @click="mobileOpen = false"
        class="flex w-full items-center gap-3 rounded-lg border-l-2 border-transparent px-3 py-2 text-sm font-medium transition"
        :class="active === 'dashboard' ? 'nav-item-active' : 'text-white/60 hover:bg-white/5 hover:text-white'"
      >
        <Icon icon="mdi:chart-box-outline" class="h-5 w-5 shrink-0" />
        {{ t('nav.dashboard') }}
      </RouterLink>

      <RouterLink
        to="/system"
        @click="mobileOpen = false"
        class="flex w-full items-center gap-3 rounded-lg border-l-2 border-transparent px-3 py-2 text-sm font-medium transition"
        :class="active === 'system' ? 'nav-item-active' : 'text-white/60 hover:bg-white/5 hover:text-white'"
      >
        <Icon icon="mdi:server-network" class="h-5 w-5 shrink-0" />
        {{ t('nav.system') }}
      </RouterLink>
    </nav>

    <div class="border-t border-border p-3">
      <button
        @click="logout"
        class="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium text-white/60 transition hover:bg-red-500/10 hover:text-red-400 focus:outline-none focus:ring-2 focus:ring-red-400/30"
        title="Sign out of the admin panel"
      >
        <Icon icon="mdi:logout" class="h-5 w-5 shrink-0" />
        {{ t('nav.logout') }}
      </button>
    </div>
  </aside>

  <!-- Mobile hamburger -->
  <button
    @click="mobileOpen = true"
    class="fixed left-4 top-4 z-30 rounded-lg border border-border bg-card p-2 text-white lg:hidden"
    aria-label="Open menu"
  >
    <Icon icon="mdi:menu" class="h-5 w-5" />
  </button>
</template>