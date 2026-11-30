import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/* The doop CLI (cli/doop.ts) as one native executable via scriptc: no Node.js needed where
   it runs, which is what agents and CI install. Lands next to the bundled doop.mjs in
   public/cli, so a server can hand it out the same way. Needs `scriptc` on PATH
   (npm i -g scriptc); `scriptc coverage cli/doop.ts` reports what compiled statically. */
const rootUrl = new URL('../', import.meta.url)
const root = fileURLToPath(rootUrl)
mkdirSync(fileURLToPath(new URL('public/cli/', rootUrl)), { recursive: true })
const out = fileURLToPath(new URL('public/cli/doop', rootUrl))
const { version } = JSON.parse(readFileSync(new URL('cli/package.json', rootUrl), 'utf8'))

const result = spawnSync(
  'scriptc',
  [
    'build',
    'cli/doop.ts',
    '-o',
    out,
    '--strip',
    '--no-keep-llvm',
    '--define',
    `process.env.DOOP_CLI_VERSION=${JSON.stringify(version)}`,
  ],
  {
    cwd: root,
    stdio: 'inherit',
  },
)
if (result.error || result.status !== 0) {
  console.error('scriptc build failed — is `scriptc` on PATH? (npm i -g scriptc)')
  process.exit(result.status ?? 1)
}
const mb = (statSync(out).size / 1024 / 1024).toFixed(1)
console.log(`Built the native doop CLI ${version} at public/cli/doop (${mb} MB)`)
