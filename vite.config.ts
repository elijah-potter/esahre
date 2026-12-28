import { crx, defineManifest } from '@crxjs/vite-plugin'
import { defineConfig } from 'vite'
import manifest from './manifest.config.ts'

export default defineConfig({
  plugins: [
    crx({
      manifest: defineManifest(manifest),
      contentScripts: { standaloneFiles: ['src/content.ts'] },
    }),
  ],
  server: { cors: { origin: /^chrome-extension:\/\/[a-p]{32}$/ } },
})
