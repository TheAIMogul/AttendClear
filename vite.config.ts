import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

import { cloudflare } from '@cloudflare/vite-plugin'

const appMode =
  process.env.CLOUDFLARE_ENV === 'staging' || process.env.CLOUDFLARE_ENV === 'production'
    ? 'product'
    : 'demo'

// https://vite.dev/config/
export default defineConfig({
  define: {
    __APP_MODE__: JSON.stringify(appMode),
  },
  plugins: [react(), cloudflare()],
})