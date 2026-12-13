<script setup lang="ts">
import { ref, watch, nextTick } from 'vue'
import { Icon } from '@iconify/vue'

const props = withDefaults(defineProps<{
  open: boolean
  title: string
  message?: string
  /** Extra detail lines shown in a muted list. */
  details?: string[]
  confirmLabel?: string
  cancelLabel?: string
  /** Visual severity — `danger` uses the red destructive treatment. */
  tone?: 'danger' | 'warning'
  /** When set, the user must type this exact text to enable the confirm button. */
  confirmText?: string
  /** Shows a spinner and disables both buttons. */
  loading?: boolean
  /** Error message shown inside the dialog. */
  error?: string
  icon?: string
}>(), {
  message: '',
  details: () => [],
  confirmLabel: 'Confirm',
  cancelLabel: 'Cancel',
  tone: 'danger',
  confirmText: '',
  loading: false,
  error: '',
  icon: '',
})

const emit = defineEmits<{ confirm: []; cancel: [] }>()

const typed = ref('')
const inputEl = ref<HTMLInputElement | null>(null)
const cancelEl = ref<HTMLButtonElement | null>(null)

const canConfirm = () => !props.confirmText || typed.value.trim() === props.confirmText

watch(() => props.open, async (open) => {
  if (!open) return
  typed.value = ''
  await nextTick()
  // Focus the text input when confirmation is required, otherwise the safe action.
  if (props.confirmText) inputEl.value?.focus()
  else cancelEl.value?.focus()
})

function onConfirm() {
  if (props.loading || !canConfirm()) return
  emit('confirm')
}

function onCancel() {
  if (props.loading) return
  emit('cancel')
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    e.stopPropagation()
    onCancel()
  }
}
</script>

<template>
  <div
    v-if="open"
    class="fixed inset-0 z-[70] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
    @click.self="onCancel"
    @keydown="onKeydown"
  >
    <div
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="confirm-dialog-title"
      :aria-describedby="message ? 'confirm-dialog-desc' : undefined"
      class="w-full max-w-md overflow-hidden rounded-2xl border border-border bg-card shadow-modal"
    >
      <div class="flex items-start gap-3 px-5 py-4 sm:px-6">
        <div
          class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
          :class="tone === 'danger' ? 'bg-red-500/10 text-red-400' : 'bg-amber-500/10 text-amber-400'"
        >
          <Icon :icon="icon || (tone === 'danger' ? 'mdi:alert-outline' : 'mdi:alert-circle-outline')" class="h-5 w-5" />
        </div>
        <div class="min-w-0 flex-1">
          <h2 id="confirm-dialog-title" class="text-base font-bold leading-tight text-white">{{ title }}</h2>
          <p v-if="message" id="confirm-dialog-desc" class="mt-1 break-words text-sm text-muted">{{ message }}</p>
        </div>
        <button
          type="button"
          @click="onCancel"
          :disabled="loading"
          class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-white/50 transition hover:bg-white/5 hover:text-white focus:outline-none focus:ring-2 focus:ring-cyan/30 disabled:opacity-50"
          aria-label="Close"
        >
          <Icon icon="mdi:close" class="h-5 w-5" />
        </button>
      </div>

      <div v-if="details.length || confirmText || error" class="space-y-3 px-5 pb-1 sm:px-6">
        <ul v-if="details.length" class="space-y-1.5 rounded-lg border border-border/70 bg-bg/40 p-3 text-xs text-white/70">
          <li v-for="(d, i) in details" :key="i" class="flex items-start gap-2">
            <Icon icon="mdi:circle-small" class="mt-0.5 h-3.5 w-3.5 shrink-0 text-cyan" />
            <span class="break-words">{{ d }}</span>
          </li>
        </ul>

        <div v-if="confirmText">
          <label for="confirm-dialog-input" class="mb-1 block text-xs font-medium uppercase tracking-wide text-muted">
            Type <span class="font-mono normal-case text-cyan">{{ confirmText }}</span> to confirm
          </label>
          <input
            id="confirm-dialog-input"
            ref="inputEl"
            v-model="typed"
            type="text"
            autocomplete="off"
            spellcheck="false"
            :disabled="loading"
            class="w-full rounded-lg border border-border bg-input px-3 py-2 font-mono text-sm text-white placeholder-white/40 transition focus:border-cyan focus:ring-2 focus:ring-cyan/20 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
            @keyup.enter="onConfirm"
          />
        </div>

        <p
          v-if="error"
          role="alert"
          class="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2.5 text-sm text-red-300"
        >
          <Icon icon="mdi:alert-circle-outline" class="mt-0.5 h-4 w-4 shrink-0" />
          <span class="min-w-0 break-words">{{ error }}</span>
        </p>
      </div>

      <div class="flex items-center justify-end gap-2 px-5 py-4 sm:px-6">
        <button
          ref="cancelEl"
          type="button"
          @click="onCancel"
          :disabled="loading"
          class="rounded-lg border border-border px-4 py-2 text-sm text-white/70 transition hover:bg-white/5 hover:text-white focus:outline-none focus:ring-2 focus:ring-cyan/30 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {{ cancelLabel }}
        </button>
        <button
          type="button"
          @click="onConfirm"
          :disabled="loading || !canConfirm()"
          class="flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-semibold transition focus:outline-none focus:ring-2 disabled:cursor-not-allowed disabled:opacity-50"
          :class="tone === 'danger'
            ? 'bg-red-500 text-white hover:bg-red-400 focus:ring-red-500/40'
            : 'bg-cyan text-navy hover:bg-cyan-400 focus:ring-cyan/40'"
        >
          <Icon v-if="loading" icon="mdi:loading" class="h-4 w-4 animate-spin" />
          {{ loading ? 'Working...' : confirmLabel }}
        </button>
      </div>
    </div>
  </div>
</template>
