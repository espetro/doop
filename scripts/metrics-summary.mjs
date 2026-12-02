#!/usr/bin/env node
/* Summarize the sampler's JSONL plus the native server's [metrics] log lines.
 *
 * Usage: node metrics-summary.mjs [--samples path] [--logs path[,path...]] [--since YYYY-MM-DD]
 *
 * Process usage per group per day: mean/peak RSS, CPU seconds accumulated
 * (cumulative-time deltas per pid; a pid restart resets the baseline without
 * losing the CPU already accrued). Server activity per day: request counts
 * by kind and the top fallback paths and MCP tools, parsed from oxmgr logs. */
import { readFileSync, readdirSync } from 'node:fs'

const args = process.argv.slice(2)
const opt = (name, fallbackValue) => {
  const index = args.indexOf(`--${name}`)
  return index >= 0 ? args[index + 1] : fallbackValue
}
const samplesPath = opt('samples', '/Users/josocjoq/.local/share/doop-native/metrics/samples.jsonl')
const logsPath = opt('logs', '/Users/josocjoq/Library/Application Support/oxmgr/logs/doop-native.out.log,/Users/josocjoq/Library/Application Support/oxmgr/logs/doop-native.err.log')
const since = opt('since', '0000-00-00')

const day = (ts) => new Date(ts).toISOString().slice(0, 10)

// ---- process samples ----
const groups = new Map() // group -> day -> { rssSum, rssMax, cpu, n, lastCpu: Map<pid, last> }
try {
  for (const line of readFileSync(samplesPath, 'utf8').split('\n')) {
    if (!line.trim()) continue
    const row = JSON.parse(line)
    const d = day(row.ts)
    if (d < since) continue
    if (!groups.has(row.group)) groups.set(row.group, new Map())
    const days = groups.get(row.group)
    if (!days.has(d)) days.set(d, { rssSum: 0, rssMax: 0, n: 0, cpu: 0, lastCpu: new Map() })
    const bucket = days.get(d)
    bucket.rssSum += row.rssKb
    bucket.rssMax = Math.max(bucket.rssMax, row.rssKb)
    bucket.n += 1
    const last = bucket.lastCpu.get(row.pid)
    if (last !== undefined && row.cpuSec >= last) bucket.cpu += row.cpuSec - last
    bucket.lastCpu.set(row.pid, row.cpuSec)
  }
} catch { /* no samples yet */ }

console.log('## process usage per day\n')
console.log('| group | day | mean RSS | peak RSS | CPU time | samples |')
console.log('|---|---|---|---|---|---|')
for (const [group, days] of [...groups.entries()].sort()) {
  for (const [d, b] of [...days.entries()].sort()) {
    const mib = (kb) => `${(kb / 1024).toFixed(1)} MiB`
    console.log(`| ${group} | ${d} | ${mib(b.rssSum / b.n)} | ${mib(b.rssMax)} | ${b.cpu.toFixed(1)} s | ${b.n} |`)
  }
}

// ---- server [metrics] lines in oxmgr logs ----
const activity = new Map() // day -> { req, fallback, mcp, mcpFallback, fallbackPaths: Map, mcpTools: Map }
for (const file of logsPath.split(',')) {
  let text
  try { text = readFileSync(file.trim(), 'utf8') } catch { continue }
  for (const line of text.split('\n')) {
    const m = /^(\d{4}-\d{2}-\d{2}) .*?\[metrics\] ts=\d+ kind=(\S+)(.*)$/.exec(line)
    if (!m) continue
    const [, d, kind, rest] = m
    if (d < since) continue
    if (!activity.has(d)) activity.set(d, { req: 0, fallback: 0, mcp: 0, mcpFallback: 0, paths: new Map(), tools: new Map() })
    const bucket = activity.get(d)
    if (kind === 'req') bucket.req += 1
    if (kind === 'fallback') {
      bucket.fallback += 1
      const path = /path=(\S+)/.exec(rest)?.[1] ?? '?'
      bucket.paths.set(path, (bucket.paths.get(path) ?? 0) + 1)
    }
    if (kind === 'mcp') {
      bucket.mcp += 1
      const tool = /tool=(\S+)/.exec(rest)?.[1] ?? '?'
      bucket.tools.set(tool, (bucket.tools.get(tool) ?? 0) + 1)
    }
    if (kind === 'mcp-fallback') {
      bucket.mcpFallback += 1
      const tool = /tool=(\S+)/.exec(rest)?.[1] ?? '?'
      bucket.tools.set(`(fallback) ${tool}`, (bucket.tools.get(`(fallback) ${tool}`) ?? 0) + 1)
    }
  }
}

console.log('\n## server activity per day (native phase)\n')
for (const [d, b] of [...activity.entries()].sort()) {
  console.log(`### ${d}: ${b.req} api requests, ${b.fallback} forwarded to fallback, ${b.mcp} native mcp calls, ${b.mcpFallback} forwarded mcp calls`)
  if (b.paths.size) console.log('  fallback paths: ' + [...b.paths.entries()].sort((x, y) => y[1] - x[1]).slice(0, 10).map(([p, n]) => `${p} ×${n}`).join(', '))
  if (b.tools.size) console.log('  mcp tools: ' + [...b.tools.entries()].sort((x, y) => y[1] - x[1]).slice(0, 10).map(([t, n]) => `${t} ×${n}`).join(', '))
}
