#!/usr/bin/env node
/* Continuous process-metrics sampler for comparing doop serving setups.
 *
 * Samples RSS and cumulative CPU time for every process matching a group in
 * the config file, once per interval, appending one JSON row per process to
 * the output JSONL. The config is re-read every sample, so a later baseline
 * phase (upstream stable server) is captured by editing the patterns while
 * this sampler keeps running unchanged.
 *
 * Usage: node metrics-sample.mjs [config.json]
 * Config default: metrics-processes.json beside this script. */
import { execFile } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const here = dirname(fileURLToPath(import.meta.url))
const configPath = process.argv[2] ?? join(here, 'metrics-processes.json')

const DEFAULT_CONFIG = {
  out: join(here, 'samples.jsonl'),
  intervalMs: 60_000,
  groups: {
    native: ['doop-native/doopd'],
    fallback: ['fallback/server.mjs'],
    upstream: ['/doop/server', 'doop.git', 'doop-app'],
  },
}

const loadConfig = () => {
  if (!existsSync(configPath)) writeFileSync(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n')
  try {
    return { ...DEFAULT_CONFIG, ...JSON.parse(readFileSync(configPath, 'utf8')) }
  } catch {
    return DEFAULT_CONFIG
  }
}

/* macOS/Linux ps CPU time: mm:ss.cs, hh:mm:ss or dd-hh:mm:ss — normalize to seconds. */
const cpuSeconds = (raw) => {
  const value = raw.trim()
  const daysSplit = value.split('-')
  const days = daysSplit.length > 1 ? Number(daysSplit[0]) : 0
  const parts = (daysSplit.length > 1 ? daysSplit[1] : daysSplit[0]).split(':').map(Number)
  const secs = parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts.length === 2 ? parts[0] * 60 + parts[1] : parts[0]
  return days * 86_400 + secs
}

const sample = async () => {
  const config = loadConfig()
  const { stdout } = await run('ps', ['-eo', 'pid=,rss=,time=,pcpu=,command='], { maxBuffer: 8 * 1024 * 1024 })
  const ts = Date.now()
  const rows = []
  const seen = new Set()
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(line)
    if (!match) continue
    const [, pid, rssKb, time, pcpu, cmd] = match
    /* match the executable and its first argument only: a `bash -c` wrapper or
       an editor grep that merely mentions a pattern in its command string is
       never the process being measured */
    const target = cmd.split(/\s+/).slice(0, 2).join(' ')
    for (const [group, patterns] of Object.entries(config.groups)) {
      if (!patterns.some((pattern) => target.includes(pattern))) continue
      const key = `${group}:${pid}`
      if (seen.has(key)) continue
      seen.add(key)
      rows.push({ ts, group, pid: Number(pid), rssKb: Number(rssKb), cpuSec: cpuSeconds(time), pcpu: Number(pcpu), cmd: cmd.slice(0, 200) })
    }
  }
  mkdirSync(dirname(config.out), { recursive: true })
  if (rows.length) appendFileSync(config.out, rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
}

const config = loadConfig()
await sample()
setInterval(() => sample().catch(() => {}), config.intervalMs)
console.log(`metrics sampler running, writing ${config.out} every ${config.intervalMs / 1000}s`)
