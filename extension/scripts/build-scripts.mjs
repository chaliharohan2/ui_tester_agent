/**
 * Bundles Chrome MV3 background service worker and content/page-monitor scripts
 * as standalone self-contained files into extension/dist/.
 */
import { build } from 'esbuild'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')

await Promise.all([
  build({
    entryPoints: [resolve(root, 'src/background/background.ts')],
    outfile: resolve(root, 'dist/background.js'),
    bundle: true,
    format: 'esm',
    target: 'chrome120',
  }),
  build({
    entryPoints: [resolve(root, 'src/content/content.ts')],
    outfile: resolve(root, 'dist/content.js'),
    bundle: true,
    format: 'iife',
    target: 'chrome120',
  }),
  build({
    entryPoints: [resolve(root, 'src/content/page_monitor.ts')],
    outfile: resolve(root, 'dist/page_monitor.js'),
    bundle: true,
    format: 'iife',
    target: 'chrome120',
  }),
])

console.log('Built background.js, content.js, and page_monitor.js into dist/')
