import { ref } from 'vue'

export type ThemeMode = 'dark' | 'light'

const STORAGE_KEY = 'servix_theme'
const mode = ref<ThemeMode>('dark')

function apply(next: ThemeMode) {
  mode.value = next
  const root = document.documentElement
  root.classList.toggle('theme-light', next === 'light')
  try {
    localStorage.setItem(STORAGE_KEY, next)
  } catch {
    /* storage unavailable */
  }
}

/** Apply the persisted theme (call once before mounting the app). */
export function initTheme(): void {
  let stored: string | null = null
  try {
    stored = localStorage.getItem(STORAGE_KEY)
  } catch {
    /* ignore */
  }
  apply(stored === 'light' ? 'light' : 'dark')
}

export function useTheme() {
  return {
    mode,
    setTheme: apply,
    toggleTheme: () => apply(mode.value === 'dark' ? 'light' : 'dark'),
  }
}
