import { type CrxPlugin, crx, defineManifest } from '@crxjs/vite-plugin'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import { build, defineConfig } from 'vite'
import manifest from './manifest.config.ts'

const components = () => svelte({ configFile: false, compilerOptions: { fragments: 'tree' } })

export async function bundle(entry: string) {
  const result = await build({
    configFile: false,
    logLevel: 'error',
    plugins: [components()],
    build: { write: false, lib: { entry, formats: ['iife'], name: 'hermes' } },
  })
  if (!Array.isArray(result) || result.length !== 1 || result[0].output.length !== 1) {
    throw new Error(`Expected one standalone script for ${entry}`)
  }
  return result[0].output[0].code
}

const standaloneContent: CrxPlugin = {
  name: 'standalone-svelte-content',
  apply: 'build',
  enforce: 'post',
  transformCrxManifest: (input) => ({ ...input, content_scripts: [] }),
  async renderCrxManifest(output) {
    const compile = async (entry: string) => {
      const fileName = entry.replace(/\.ts$/, '.js')
      this.emitFile({ type: 'asset', fileName, source: await bundle(entry) })
      return fileName
    }
    const content_scripts = await Promise.all(
      manifest.content_scripts.map(async (script) => ({ ...script, js: await Promise.all(script.js.map(compile)) })),
    )
    return { ...output, content_scripts }
  },
}

export default defineConfig({
  plugins: [components(), crx({ manifest: defineManifest(manifest) }), standaloneContent],
  server: { cors: { origin: /^chrome-extension:\/\/[a-p]{32}$/ } },
})
