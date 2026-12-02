# Plan 05 — Native-vs-baseline metrics comparison

Continuous measurement so the scriptc-native serving setup and the upstream/stable baseline can be
compared after several days of real use each. Machine-local state lives in
`~/.local/share/doop-native/metrics/`; this document is the durable design.

## Pieces

- `scripts/metrics-sample.mjs` — long-running sampler (oxmgr process `doop-metrics`). Once a minute
  it records pid, RSS, cumulative CPU time and instantaneous CPU for every process whose
  executable-plus-first-argument matches a pattern group in its JSON config, appending rows to
  `samples.jsonl`. Config is re-read every sample, so the baseline phase is captured by editing
  patterns live. Matching looks at the first two command tokens only, so shells or editors that
  merely mention a pattern never match.
- `scripts/metrics-summary.mjs` — per-day tables: mean/peak RSS and CPU seconds per group (with
  restart-safe CPU accrual), plus request/fallback/MCP activity parsed from the native server's
  `[metrics]` log lines.
- Server-side logging in `server/native/app.ts`: one machine-parseable line per API request
  (`kind=req`), per fallback forward (`kind=fallback`), per native MCP tool call (`kind=mcp`) and
  per forwarded MCP call (`kind=mcp-fallback`). oxmgr captures stdout with timestamps. Besides
  measuring what the fallback offload actually costs, the request counts record usage intensity,
  which is what makes the two phases comparable at all.

## Groups

`native` (the scriptc binary), `fallback` (its lazy upstream child — part of the native setup's
cost), `upstream` (the stable server during the baseline phase; patterns edited when that phase
starts, per the README in the metrics directory).

## Baseline-phase procedure

1. `oxmgr stop doop-native`; the sampler keeps running.
2. Start upstream stable however it will really be used, then inspect `ps` and edit the `upstream`
   patterns in the sampler config to match every process of that setup.
3. Optionally roll `samples.jsonl` aside per phase; the summary already groups per day.
4. Compare with `node metrics-summary.mjs`: mean/peak RSS and CPU per day per group, normalized
   against the request counts of each phase.
