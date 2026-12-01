#!/usr/bin/env node
/** Compare the scriptc-native backend with a stable upstream checkout. Example:
 *  git worktree add ../doop-main origin/main
 *  node scripts/bench-native-vs-main.mjs --main-repo ../doop-main --out bench-results
 * The harness writes raw JSON and a compact Markdown table into --out.
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, cpSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { performance } from 'node:perf_hooks'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const args = new Map()
for (let index = 2; index < process.argv.length; index += 2) args.set(process.argv[index], process.argv[index + 1])
const mainRepo = resolve(args.get('--main-repo') ?? join(process.cwd(), '..', 'doop-main'))
const nativeBin = resolve(args.get('--native-bin') ?? join(process.cwd(), 'public', 'native', 'doopd'))
const outDir = resolve(args.get('--out') ?? join(process.cwd(), 'bench-results'))
const durationMs = Number(args.get('--duration-ms') ?? 8000)
const concurrency = Number(args.get('--concurrency') ?? 16)
const startupRuns = Number(args.get('--startup-runs') ?? 4)
const nativePackageDir = args.get('--native-package-dir') ? resolve(args.get('--native-package-dir')) : undefined

if (!existsSync(join(mainRepo, 'server', 'index.ts'))) throw new Error(`main checkout not found at ${mainRepo}`)
if (!existsSync(nativeBin)) throw new Error(`native server binary not found at ${nativeBin}`)
mkdirSync(outDir, { recursive: true })
const scratch = mkdtempSync(join(tmpdir(), 'doop-bench-'))
const clkTck = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim())
const node = process.execPath
const prodKey = 'dpk_bench01234567890123456789012'
const nativeKey = 'dpk_dev_local'

const seedPath = join(scratch, 'seed-main.mjs')
writeFileSync(
  seedPath,
  `import { createHash } from 'node:crypto'
import { initDb, db } from ${JSON.stringify(pathToFileURL(join(mainRepo, 'server/db/index.ts')).href)}
import { user } from ${JSON.stringify(pathToFileURL(join(mainRepo, 'server/db/auth-schema.ts')).href)}
import { agentKeys } from ${JSON.stringify(pathToFileURL(join(mainRepo, 'server/db/schema.ts')).href)}
const secret = ${JSON.stringify(prodKey)}
await initDb()
const now = new Date()
await db.insert(user).values({ id: 'bench-user', name: 'Benchmark User', email: 'benchmark@example.test', emailVerified: true, createdAt: now, updatedAt: now }).onConflictDoNothing()
await db.insert(agentKeys).values({ id: 'bench-key', secretHash: createHash('sha256').update(secret).digest('hex'), userId: 'bench-user', name: 'Benchmark key', start: secret.slice(0, 8), createdAt: Date.now() }).onConflictDoNothing()
process.exit(0)
`,
)

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
const numericPids = () => readdirSync('/proc').filter((entry) => /^\d+$/.test(entry))

function procInfo(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const close = stat.lastIndexOf(')')
    const rest = stat.slice(close + 2).split(/\s+/)
    const status = readFileSync(`/proc/${pid}/status`, 'utf8')
    const rss = Number(/VmRSS:\s+(\d+) kB/.exec(status)?.[1] ?? 0) * 1024
    const hwm = Number(/VmHWM:\s+(\d+) kB/.exec(status)?.[1] ?? 0) * 1024
    return {
      pid: Number(pid),
      ppid: Number(rest[1]),
      rss,
      hwm,
      cpu: (Number(rest[11]) + Number(rest[12])) / clkTck,
    }
  } catch {
    return undefined
  }
}

function treeUsage(rootPid) {
  const infos = new Map()
  for (const pid of numericPids()) {
    const info = procInfo(pid)
    if (info) infos.set(info.pid, info)
  }
  const children = new Map()
  for (const info of infos.values()) {
    const list = children.get(info.ppid) ?? []
    list.push(info.pid)
    children.set(info.ppid, list)
  }
  const total = { rss: 0, hwm: 0, cpu: 0, processes: 0, pids: [] }
  const stack = [rootPid]
  const seen = new Set()
  while (stack.length) {
    const pid = stack.pop()
    if (!pid || seen.has(pid)) continue
    seen.add(pid)
    const info = infos.get(pid)
    if (!info) continue
    total.rss += info.rss
    total.hwm += info.hwm
    total.cpu += info.cpu
    total.processes += 1
    total.pids.push(pid)
    for (const child of children.get(pid) ?? []) stack.push(child)
  }
  return total
}

async function waitForProcess(proc, timeout = 5000) {
  return await new Promise((resolvePromise) => {
    let done = false
    const timer = setTimeout(() => finish('timeout'), timeout)
    const finish = (result) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolvePromise(result)
    }
    proc.on('exit', (code, signal) => finish(code ?? signal ?? 'exit'))
  })
}

async function stopProcess(proc) {
  if (proc.exitCode !== null) return
  for (const pid of treeUsage(proc.pid).pids.reverse()) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      /* the process is already gone */
    }
  }
  const ended = await waitForProcess(proc, 2500)
  if (ended === 'timeout') {
    for (const pid of treeUsage(proc.pid).pids.reverse()) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        /* the process is already gone */
      }
    }
    await waitForProcess(proc, 1500)
  }
}

async function waitHealth(origin, proc, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`server exited with ${proc.exitCode}`)
    try {
      const response = await fetch(`${origin}/healthz`)
      if (response.ok) return
    } catch {
      /* the server is not accepting connections yet */
    }
    await sleep(40)
  }
  throw new Error('server did not become healthy')
}

function spawnServer(kind, cwd, port) {
  mkdirSync(cwd, { recursive: true })
  const env = { ...process.env, PORT: String(port) }
  const proc =
    kind === 'production'
      ? spawn(node, [join(mainRepo, 'server', 'index.ts')], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(nativeBin, [], {
          cwd,
          env: { ...env, DOOP_NATIVE_DB: join(cwd, 'native.sqlite'), DOOP_NATIVE_ORIGIN: `http://127.0.0.1:${port}` },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
  proc.outputText = ''
  proc.stdout.on('data', (chunk) => (proc.outputText += chunk))
  proc.stderr.on('data', (chunk) => (proc.outputText += chunk))
  return proc
}

async function startupMeasurement(kind, mode, run, basePort) {
  const port = basePort + run
  const warmDir = join(scratch, `${kind}-warm-home`)
  const coldDir = join(scratch, `${kind}-cold-${run}`)
  const cwd = mode === 'cold' ? coldDir : warmDir
  if (mode === 'cold') rmSync(cwd, { recursive: true, force: true })
  const origin = `http://127.0.0.1:${port}`
  const startedAt = performance.now()
  const proc = spawnServer(kind, cwd, port)
  try {
    await waitHealth(origin, proc)
    const readyMs = performance.now() - startedAt
    const ready = treeUsage(proc.pid)
    await sleep(2500)
    const idle = treeUsage(proc.pid)
    return {
      kind,
      mode,
      run,
      readyMs,
      readyRss: ready.rss,
      readyHwm: ready.hwm,
      idleRss: idle.rss,
      idleHwm: idle.hwm,
      startupCpuCores: ready.cpu / (readyMs / 1000),
      idleCpuCores: Math.max(0, idle.cpu - ready.cpu) / 2.5,
      processes: idle.processes,
    }
  } catch (error) {
    throw new Error(`${kind} ${mode} startup failed: ${error}\n${proc.outputText}`, { cause: error })
  } finally {
    await stopProcess(proc)
  }
}

async function mcpCall(origin, key, name, argsValue = {}) {
  const response = await fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: argsValue } }),
  })
  const body = await response.json()
  if (!response.ok || body.error)
    throw new Error(`MCP ${name} failed: ${response.status} ${JSON.stringify(body).slice(0, 300)}`)
  const textValue = body.result?.content?.[0]?.text
  try {
    return JSON.parse(textValue)
  } catch {
    return textValue
  }
}

async function createFrame(origin, key, canvasId, html) {
  const response = await fetch(`${origin}/api/v1/canvases/${canvasId}/frames?name=Bench&width=800&height=600`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'text/html', 'doop-agent': 'benchmark' },
    body: html,
  })
  const body = await response.json()
  if (!response.ok) throw new Error(`frame create failed: ${response.status} ${JSON.stringify(body)}`)
  return body.frame
}

function summarizeLatencies(latencies) {
  latencies.sort((a, b) => a - b)
  const pick = (q) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * q))] ?? 0
  return { p50: pick(0.5), p95: pick(0.95), p99: pick(0.99) }
}

async function runLoad(request, secondsConcurrency, ms) {
  const end = performance.now() + ms
  const latencies = []
  let count = 0
  let errors = 0
  let bytes = 0
  const statuses = new Map()
  const workers = Array.from({ length: secondsConcurrency }, async () => {
    while (performance.now() < end) {
      const started = performance.now()
      try {
        const response = await fetch(request.url, {
          method: request.method,
          headers: request.headers,
          body: request.body,
        })
        const payload = await response.arrayBuffer()
        bytes += payload.byteLength
        statuses.set(response.status, (statuses.get(response.status) ?? 0) + 1)
        if (!response.ok) errors += 1
        latencies.push(performance.now() - started)
        count += 1
      } catch {
        errors += 1
      }
    }
  })
  await Promise.all(workers)
  return {
    count,
    errors,
    bytes,
    throughput: count / (ms / 1000),
    ...summarizeLatencies(latencies),
    statuses: Object.fromEntries([...statuses.entries()].sort()),
  }
}

async function measureScenario(label, proc, request, repeats = 2) {
  const runs = []
  for (let repeat = 0; repeat < repeats; repeat += 1) {
    for (let warmup = 0; warmup < Math.min(8, concurrency); warmup += 1) await runLoad(request, 1, 150)
    const before = treeUsage(proc.pid)
    const samples = []
    const started = performance.now()
    const sampler = setInterval(() => samples.push({ at: performance.now(), usage: treeUsage(proc.pid) }), 100)
    const result = await runLoad(request, concurrency, durationMs)
    clearInterval(sampler)
    const after = treeUsage(proc.pid)
    const elapsed = (performance.now() - started) / 1000
    runs.push({
      ...result,
      cpuCores: Math.max(0, after.cpu - before.cpu) / elapsed,
      baselineRss: before.rss,
      endRss: after.rss,
      peakRss: Math.max(before.rss, ...samples.map((sample) => sample.usage.rss)),
      hwm: after.hwm,
    })
    await sleep(700)
  }
  const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]
  return {
    label,
    throughput: median(runs.map((run) => run.throughput)),
    p50: median(runs.map((run) => run.p50)),
    p95: median(runs.map((run) => run.p95)),
    p99: median(runs.map((run) => run.p99)),
    errors: runs.reduce((sum, run) => sum + run.errors, 0),
    cpuCores: median(runs.map((run) => run.cpuCores)),
    baselineRss: median(runs.map((run) => run.baselineRss)),
    endRss: median(runs.map((run) => run.endRss)),
    peakRss: median(runs.map((run) => run.peakRss)),
    hwm: median(runs.map((run) => run.hwm)),
    statuses: runs[0]?.statuses ?? {},
    runs,
  }
}

function directorySize(path) {
  if (!path || !existsSync(path)) return 0
  let total = 0
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name)
    if (entry.isDirectory()) total += directorySize(child)
    else if (entry.isFile()) total += statSync(child).size
  }
  return total
}

const mb = (bytes) => bytes / 1024 / 1024
const round = (value, digits = 2) => Number(value.toFixed(digits))
const medianOf = (rows, key) => rows.map((row) => row[key]).sort((a, b) => a - b)[Math.floor(rows.length / 2)]

async function main() {
  const startupRows = []
  for (const kind of ['production', 'native']) {
    startupRows.push(await startupMeasurement(kind, 'cold', 0, 4820 + (kind === 'native' ? 20 : 0)))
    cpSync(join(scratch, `${kind}-cold-0`), join(scratch, `${kind}-warm-home`), { recursive: true })
    for (let run = 0; run < startupRuns; run += 1)
      startupRows.push(await startupMeasurement(kind, 'warm', run + 1, 4820 + (kind === 'native' ? 20 : 0)))
  }

  const prodPort = 4890
  const nativePort = 4891
  const prodOrigin = `http://127.0.0.1:${prodPort}`
  const nativeOrigin = `http://127.0.0.1:${nativePort}`
  const prodCwd = join(scratch, 'load-production')
  const nativeCwd = join(scratch, 'load-native')
  mkdirSync(prodCwd, { recursive: true })
  execFileSync(node, [seedPath], { cwd: prodCwd, stdio: 'pipe' })
  const prod = spawnServer('production', prodCwd, prodPort)
  const native = spawnServer('native', nativeCwd, nativePort)
  try {
    await Promise.all([waitHealth(prodOrigin, prod), waitHealth(nativeOrigin, native)])

    const html = `<!doctype html><html><head><title>Bench</title><style>body{font-family:sans-serif}.card{color:#334;padding:12px}</style></head><body><main>${Array.from(
      { length: 120 },
      (_, index) =>
        `<section class="card"><h1>Benchmark card ${index}</h1><p>static content for a frame document benchmark</p></section>`,
    ).join('')}</main></body></html>`

    const prodCanvas = await mcpCall(prodOrigin, prodKey, 'create_canvas', { name: 'Bench Canvas' })
    const nativeCanvas = await mcpCall(nativeOrigin, nativeKey, 'create_canvas', { name: 'Bench Canvas' })
    const prodFrame = await createFrame(prodOrigin, prodKey, prodCanvas.id, html)
    const nativeFrame = await createFrame(nativeOrigin, nativeKey, nativeCanvas.id, html)

    const prodAuth = { authorization: `Bearer ${prodKey}`, 'doop-agent': 'benchmark' }
    const nativeAuth = { authorization: `Bearer ${nativeKey}`, 'doop-agent': 'benchmark' }
    const rpcBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_profile', arguments: {} },
    })
    const rpcHeaders = (key) => ({
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    })

    const definitions = (origin, key, frame, auth) => [
      ['healthz', { url: `${origin}/healthz`, method: 'GET', headers: {} }],
      ['mcp get_profile', { url: `${origin}/mcp`, method: 'POST', headers: rpcHeaders(key), body: rpcBody }],
      ['frame raw read', { url: `${origin}/api/v1/frames/${frame.id}/html`, method: 'GET', headers: auth }],
      [
        'frame rendered read',
        { url: `${origin}/api/v1/frames/${frame.id}/html?form=rendered`, method: 'GET', headers: auth },
      ],
      [
        'frame write',
        {
          url: `${origin}/api/v1/frames/${frame.id}/html`,
          method: 'PUT',
          headers: { ...auth, 'content-type': 'text/html' },
          body: html,
        },
      ],
    ]

    const scenarioRows = []
    const serverDefs = [
      ['production', prod, prodOrigin, prodKey, prodFrame, prodAuth],
      ['native', native, nativeOrigin, nativeKey, nativeFrame, nativeAuth],
    ]
    const names = ['healthz', 'mcp get_profile', 'frame raw read', 'frame rendered read', 'frame write']
    for (const name of names) {
      for (const [kind, proc, origin, key, frame, auth] of serverDefs) {
        const request = definitions(origin, key, frame, auth).find(([label]) => label === name)[1]
        scenarioRows.push({ kind, ...(await measureScenario(`${kind} ${name}`, proc, request)) })
      }
    }

    const startupSummary = {}
    for (const kind of ['production', 'native']) {
      for (const mode of ['cold', 'warm']) {
        const rows = startupRows.filter((row) => row.kind === kind && row.mode === mode)
        startupSummary[`${kind}-${mode}`] = {
          runs: rows.length,
          readyMs: medianOf(rows, 'readyMs'),
          readyRssMb: mb(medianOf(rows, 'readyRss')),
          idleRssMb: mb(medianOf(rows, 'idleRss')),
          idleHwmMb: mb(medianOf(rows, 'idleHwm')),
          startupCpuCores: medianOf(rows, 'startupCpuCores'),
          idleCpuCores: medianOf(rows, 'idleCpuCores'),
          processes: medianOf(rows, 'processes'),
        }
      }
    }

    const packageSize = {
      nativeInstallBytes: nativePackageDir ? directorySize(nativePackageDir) : 0,
      upstreamNodeModulesBytes: directorySize(join(mainRepo, 'node_modules')),
    }
    packageSize.ratio = packageSize.nativeInstallBytes && packageSize.upstreamNodeModulesBytes
      ? packageSize.nativeInstallBytes / packageSize.upstreamNodeModulesBytes
      : 0

    const report = {
      generatedAt: new Date().toISOString(),
      environment: {
        hostCpuCount: execFileSync('sh', ['-c', 'nproc'], { encoding: 'utf8' }).trim(),
        node: process.version,
        mainRepo,
        nativeBin,
        concurrency,
        durationMs,
        startupRuns,
      },
      packageSize,
      startupRows,
      startupSummary,
      scenarioRows,
    }
    writeFileSync(join(outDir, 'native-vs-main-benchmark.json'), JSON.stringify(report, null, 2))

    const lines = []
    if (packageSize.nativeInstallBytes) {
      lines.push('| package footprint | MiB |')
      lines.push('|---|---:|')
      lines.push(`| native release install files | ${round(mb(packageSize.nativeInstallBytes), 1)} |`)
      lines.push(`| upstream production checkout node_modules (CI install) | ${round(mb(packageSize.upstreamNodeModulesBytes), 1)} |`)
      lines.push(`| native / upstream footprint ratio | ${round(packageSize.ratio, 3)} |`)
      lines.push('')
    }
    lines.push('| startup | ready ms | RSS at ready | RSS after idle | peak RSS | startup CPU cores | idle CPU cores |')
    lines.push('|---|---:|---:|---:|---:|---:|---:|')
    for (const [key, row] of Object.entries(startupSummary))
      lines.push(
        `| ${key} | ${round(row.readyMs, 1)} | ${round(row.readyRssMb, 1)} MiB | ${round(row.idleRssMb, 1)} MiB | ${round(row.idleHwmMb, 1)} MiB | ${round(row.startupCpuCores, 3)} | ${round(row.idleCpuCores, 4)} |`,
      )
    lines.push('')
    lines.push('| workload | server | req/s | p50 ms | p95 ms | CPU cores | peak RSS | end RSS | errors |')
    lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|')
    for (const row of scenarioRows)
      lines.push(
        `| ${row.label.replace(`${row.kind} `, '')} | ${row.kind} | ${round(row.throughput, 1)} | ${round(row.p50, 2)} | ${round(row.p95, 2)} | ${round(row.cpuCores, 3)} | ${round(mb(row.peakRss), 1)} MiB | ${round(mb(row.endRss), 1)} MiB | ${row.errors} |`,
      )
    writeFileSync(join(outDir, 'native-vs-main-benchmark.md'), lines.join('\n') + '\n')
    console.log(lines.join('\n'))
    console.log(`\nwrote ${join(outDir, 'native-vs-main-benchmark.json')} and .md`)
  } finally {
    await Promise.all([stopProcess(prod), stopProcess(native)])
    rmSync(scratch, { recursive: true, force: true })
  }
}

await main()
