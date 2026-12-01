#!/usr/bin/env node
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { spawnSync } from 'node:child_process'

const output = process.env.DOOP_NATIVE_OUTPUT ?? 'public/native/doopd'
mkdirSync(dirname(output), { recursive: true })

const result = spawnSync('scriptc', ['build', 'server/native/app.ts', '-o', output, '--strip', '--no-keep-llvm'], {
  stdio: 'inherit',
})
if (result.error) throw result.error
if (result.status !== 0) process.exit(result.status ?? 1)
console.log(`Built the native doop server at ${output}`)
