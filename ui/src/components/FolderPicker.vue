<script setup lang="ts">
import { ref, onMounted } from 'vue'
import { Icon } from '@iconify/vue'
import { browseDir, type BrowseResult } from '../api'

const emit = defineEmits<{ select: [path: string]; close: [] }>()

const data = ref<BrowseResult | null>(null)
const loading = ref(false)
const error = ref('')

async function load(path?: string) {
  loading.value = true
  error.value = ''
  try {
    data.value = await browseDir(path)
  } catch (e: any) {
    error.value = e?.response?.data?.error ?? 'Failed to read folder'
  } finally {
    loading.value = false
  }
}

onMounted(() => load())

function goUp() {
  if (data.value?.parent) load(data.value.parent)
}

function choose() {
  if (data.value) emit('select', data.value.path)
}
</script>

<template>
  <div class="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4" @click.self="emit('close')">
    <div class="flex max-h-[80vh] w-full max-w-lg flex-col rounded-2xl border border-border bg-card shadow-modal">
      <div class="flex items-center justify-between border-b border-border px-5 py-3">
        <h3 class="font-semibold text-white">Select folder</h3>
        <button @click="emit('close')" class="text-white/50 hover:text-white" aria-label="Close">
          <Icon icon="mdi:close" class="h-5 w-5" />
        </button>
      </div>

      <!-- Current path -->
      <div class="flex items-center gap-2 border-b border-border px-5 py-2">
        <button
          @click="goUp"
          :disabled="!data?.parent"
          class="flex items-center gap-1 rounded border border-border px-2 py-1 text-xs text-white/70 transition hover:border-cyan hover:text-cyan disabled:opacity-40"
        >
          <Icon icon="mdi:arrow-up" class="h-3.5 w-3.5" />
          Up
        </button>
        <code class="flex-1 truncate rounded bg-input px-2 py-1 text-xs text-cyan">{{ data?.path ?? '...' }}</code>
      </div>

      <!-- Drives (Windows) -->
      <div v-if="data?.drives?.length" class="flex flex-wrap gap-1 border-b border-border px-5 py-2">
        <button
          v-for="d in data.drives"
          :key="d"
          @click="load(d)"
          class="rounded border border-border px-2 py-0.5 text-xs text-white/70 hover:border-cyan hover:text-cyan"
        >
          {{ d }}
        </button>
      </div>

      <!-- Entries -->
      <div class="flex-1 overflow-y-auto p-2">
        <p v-if="loading" class="flex items-center justify-center gap-2 p-4 text-sm text-muted">
          <Icon icon="mdi:loading" class="h-4 w-4 animate-spin text-cyan" />
          Loading...
        </p>
        <p v-else-if="error" class="p-4 text-sm text-red-400">{{ error }}</p>
        <p v-else-if="!data?.entries.length" class="p-4 text-sm text-muted">No subfolders</p>
        <button
          v-for="e in data?.entries"
          :key="e.path"
          @click="load(e.path)"
          class="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm text-white/80 transition hover:bg-input"
        >
          <Icon icon="mdi:folder-outline" class="h-4 w-4 text-cyan" />
          {{ e.name }}
        </button>
      </div>

      <div class="flex justify-end gap-2 border-t border-border px-5 py-3">
        <button @click="emit('close')" class="rounded-lg border border-border px-3 py-1.5 text-sm text-white/70 hover:border-white">Cancel</button>
        <button @click="choose" class="rounded-lg bg-cyan px-3 py-1.5 text-sm font-semibold text-navy transition hover:bg-cyan-400 focus:outline-none focus:ring-2 focus:ring-cyan/40">Use this folder</button>
      </div>
    </div>
  </div>
</template>
