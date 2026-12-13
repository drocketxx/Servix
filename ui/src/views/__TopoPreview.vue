<script setup lang="ts">
import TopologyGraph from '../components/TopologyGraph.vue'

const config = {
  servers: [
    {
      server_name: 'hoptoweb.quest',
      listen: 443,
      ssl_mode: 'cloudflare',
      cloudflare: { enabled: true, proxy: true },
      locations: [
        { path: '/', proxy_pass: 'http://127.0.0.1:3000', websocket: true },
        { path: '/api', proxy_pass: 'http://127.0.0.1:8080', websocket: false },
      ],
    },
    {
      server_name: 'static.example.com',
      listen: 80,
      ssl_mode: 'letsencrypt',
      locations: [{ path: '/', root: '/var/www/site' }],
    },
    {
      server_name: 'plain.local',
      listen: 80,
      ssl_mode: 'none',
      locations: [{ path: '/', proxy_pass: 'http://127.0.0.1:3000' }],
    },
    {
      server_name: 'upstream.example.org',
      listen: 80,
      ssl_mode: 'none',
      upstream: [{ host: '10.0.0.5', port: 9000 }, { host: '10.0.0.6', port: 9000 }],
      locations: [],
    },
  ],
}
</script>

<template>
  <div class="min-h-screen bg-bg p-6">
    <div class="mx-auto max-w-3xl space-y-6">
      <TopologyGraph :config="config" />
      <TopologyGraph :config="{ servers: [] }" />
    </div>
  </div>
</template>
