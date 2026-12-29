import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const API_ROUTES = [
  'embeddings',
  'events',
  'export-comparison',
  'file',
  'folders',
  'health',
  'item',
  'metadata',
  'og-image',
  'presence',
  'preview',
  'rank',
  'refresh',
  'search',
  'sync',
  'table',
  'thumb',
  'views',
]

function devProxy() {
  const port = process.env.LENSLET_DEV_BACKEND_PORT ?? '7070'
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) {
    throw new Error('LENSLET_DEV_BACKEND_PORT must be a port from 1 to 65535')
  }
  // Vite matches the full request URL, including the query string.
  return { [`^/(?:${API_ROUTES.join('|')})(?:[/?]|$)`]: `http://127.0.0.1:${port}` }
}

export default defineConfig(({ command }) => ({
  plugins: [react()],
  test: {
    environment: 'node',
  },
  server: {
    proxy: command === 'serve' ? devProxy() : undefined,
  },
  build: {
    outDir: 'dist',
    // The browse server can start its gallery imports while /health resolves.
    manifest: 'manifest.json',
  }
}))
