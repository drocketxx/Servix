import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import VueDevTools from 'vite-plugin-vue-devtools'

// Vue DevTools exposes a devtools RPC endpoint, so it must never be part of a
// production build — only enable it while running the dev server.
export default defineConfig(({ command }) => ({
  plugins: [vue(), ...(command === 'serve' ? [VueDevTools()] : [])],
  base: './',
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:80',
        changeOrigin: true,
      },
    },
  },
}))
