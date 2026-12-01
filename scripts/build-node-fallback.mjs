import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()
const out = join(root, 'fallback')
rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })
writeFileSync(join(out, 'package.json'), JSON.stringify({ name: 'doop-node-fallback', private: true, type: 'module' }))

execFileSync(
  'bunx',
  [
    'esbuild',
    'server/index.ts',
    '--bundle',
    '--platform=node',
    '--format=esm',
    `--banner:js=import { createRequire as __fallbackCreateRequire } from "node:module"; globalThis.require = __fallbackCreateRequire(import.meta.url);`,
    '--external:sharp',
    '--external:detect-libc',
    '--external:@electric-sql/pglite',
    `--outfile=${join(out, 'server.mjs')}`,
  ],
  { cwd: root, stdio: 'inherit' },
)

cpSync(join(root, 'server/db/migrations'), join(out, 'migrations'), { recursive: true })
cpSync(join(root, 'server/stallWatcher.mjs'), join(out, 'stallWatcher.mjs'))
cpSync(join(root, 'server/backgrounds.json'), join(out, 'backgrounds.json'))

execFileSync(
  'npm',
  ['install', '--omit=dev', '--legacy-peer-deps', '--no-audit', '--no-fund', 'sharp', '@electric-sql/pglite'],
  { cwd: out, stdio: 'inherit' },
)

console.log(`built ${out}`)
