import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const directory = fileURLToPath(new URL('.', import.meta.url))
const result = await build({
  absWorkingDir: directory,
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.js',
  nodePaths: [fileURLToPath(new URL('./node_modules', import.meta.url))],
  bundle: true,
  metafile: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  banner: { js: '#!/usr/bin/env node' }
})

const boundaryViolations = Object.keys(result.metafile.inputs).filter((filename) =>
  /\/src\/main\/(?:bots\/|gitlab\/triage\/gitlab-(?:issue-|.*(?:model|writeback|write-request|decision|queue|runner)))/.test(filename.replaceAll('\\', '/'))
)
if (boundaryViolations.length) {
  throw new Error(`GitLab Connector bundled Bot or write code: ${boundaryViolations.join(', ')}`)
}
