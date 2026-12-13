<script setup lang="ts">
import { ref, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { Icon } from '@iconify/vue'
import { getStatus, setPassword, login, isAuthenticated } from '../api'

const router = useRouter()
const isFirstRun = ref(false)
const password = ref('')
const error = ref('')
const loading = ref(false)
const showPassword = ref(false)

onMounted(async () => {
  try {
    const status = await getStatus()
    isFirstRun.value = !status.passwordSet
    // A valid session cookie survives reloads — skip the login form.
    if (status.passwordSet && (await isAuthenticated())) {
      router.replace('/setup')
    }
  } catch {
    /* ignore */
  }
})

async function submit() {
  error.value = ''
  if (password.value.length < 8) {
    error.value = 'Password must be at least 8 characters'
    return
  }
  loading.value = true
  try {
    if (isFirstRun.value) {
      await setPassword(password.value)
    } else {
      await login(password.value)
    }
    router.push('/setup')
  } catch (e: any) {
    error.value = e?.response?.data?.error ?? 'Login failed'
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <div class="flex min-h-screen items-center justify-center bg-bg p-4 sm:p-6">
    <!-- Background glow (subtle) -->
    <div class="pointer-events-none fixed inset-0 overflow-hidden">
      <div class="absolute -top-32 left-1/2 h-96 w-96 -translate-x-1/2 rounded-full bg-blue/10 blur-3xl"></div>
      <div class="absolute bottom-0 right-0 h-72 w-72 rounded-full bg-cyan/5 blur-3xl"></div>
    </div>

    <div class="relative w-full max-w-sm">
      <div class="mb-6 flex flex-col items-center text-center">
        <img src="/logo_w.png" alt="Servix" class="mb-4 h-16 w-auto drop-shadow-lg" />
        <p class="mt-1 text-sm text-muted">
          {{ isFirstRun ? 'Set your admin password to begin' : 'Sign in to continue' }}
        </p>
      </div>

      <div class="rounded-2xl border border-border bg-card p-6 shadow-modal">
        <form @submit.prevent="submit" class="space-y-4">
          <div>
            <label for="login-password" class="mb-1 block text-xs font-medium uppercase tracking-wide text-muted">Password</label>
            <div class="relative">
              <Icon icon="mdi:lock-outline" class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
              <input
                id="login-password"
                v-model="password"
                :type="showPassword ? 'text' : 'password'"
                placeholder="Enter your password"
                autocomplete="current-password"
                class="w-full rounded-lg border border-border bg-input py-2 pl-9 pr-10 text-sm text-white placeholder-white/40 transition focus:border-cyan focus:ring-2 focus:ring-cyan/20 focus:outline-none"
              />
              <button
                type="button"
                @click="showPassword = !showPassword"
                class="absolute right-2 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-muted transition hover:bg-white/5 hover:text-white focus:outline-none focus:ring-2 focus:ring-cyan/30"
                aria-label="Toggle password visibility"
              >
                <Icon :icon="showPassword ? 'mdi:eye-off-outline' : 'mdi:eye-outline'" class="h-4 w-4" />
              </button>
            </div>
          </div>

          <div v-if="error" role="alert" class="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2.5 text-sm text-red-300">
            <Icon icon="mdi:alert-circle-outline" class="mt-0.5 h-4 w-4 shrink-0" />
            <span class="min-w-0 break-words">{{ error }}</span>
          </div>

          <button
            type="submit"
            :disabled="loading"
            class="flex w-full items-center justify-center gap-1.5 rounded-lg bg-cyan px-4 py-2.5 text-sm font-semibold text-navy transition hover:bg-cyan-400 focus:outline-none focus:ring-2 focus:ring-cyan/40 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Icon v-if="loading" icon="mdi:loading" class="h-4 w-4 animate-spin" />
            <Icon v-else icon="mdi:login-variant" class="h-4 w-4" />
            {{ loading ? 'Please wait...' : isFirstRun ? 'Set Password' : 'Sign In' }}
          </button>
        </form>
      </div>

      <p class="mt-4 text-center text-xs text-white/50">Powered by Servix</p>
    </div>
  </div>
</template>