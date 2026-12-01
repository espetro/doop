# Native benchmark evidence

Benchmark run: GitHub Actions `native-bench.yml` run `46718910419`, commit `1fecae5757f10f27d0d5c14ef5524c315aa04fce` (`beta/native-cli`), artifact `native-bench-results`. Raw JSON is in the CI artifact; this file is the committed comparison evidence required by the native release plan.

## Package footprint

| package footprint                                                                      | compressed tar.gz | uncompressed |
| -------------------------------------------------------------------------------------- | ----------------: | -----------: |
| native Linux x64 release files (`doopd`, `doop`, web `dist`, `fallback/`)              |            43 MiB |      120 MiB |
| upstream production `node_modules` only, excluding application source and built client |           109 MiB |      499 MiB |

The upstream comparison is conservative: it omits the upstream application source and built web assets, yet is still about 2.5x larger compressed and 4.2x larger uncompressed. The native release does not package libnode or a Node runtime. Its optional upstream fallback bundle uses the system's `node` executable and starts lazily only when an unimplemented long-tail `/api/*` route is hit.

## Process and load measurements

| startup         | ready ms | RSS at ready | RSS after idle |  peak RSS | startup CPU cores | idle CPU cores |
| --------------- | -------: | -----------: | -------------: | --------: | ----------------: | -------------: |
| production-cold |     5853 |    896.8 MiB |      896.8 MiB | 896.8 MiB |             1.538 |          0.004 |
| production-warm |   2492.2 |    468.3 MiB |      468.4 MiB | 483.2 MiB |               1.6 |          0.004 |
| native-cold     |     45.8 |     12.8 MiB |       12.8 MiB |  12.8 MiB |                 0 |              0 |
| native-warm     |     46.1 |     12.8 MiB |       12.8 MiB |  12.8 MiB |                 0 |              0 |

| workload            | server     |  req/s | p50 ms | p95 ms | CPU cores |  peak RSS |   end RSS | errors |
| ------------------- | ---------- | -----: | -----: | -----: | --------: | --------: | --------: | -----: |
| healthz             | production | 6457.6 |   2.13 |   7.23 |     0.498 | 477.5 MiB | 477.5 MiB |      0 |
| healthz             | native     | 6697.6 |   1.85 |   6.61 |     0.513 |    14 MiB |    14 MiB |      0 |
| mcp get_profile     | production |  423.9 |  34.75 |  69.69 |     1.683 | 866.5 MiB | 866.4 MiB |      0 |
| mcp get_profile     | native     | 4969.4 |   2.67 |   8.21 |     0.657 |  14.4 MiB |  14.4 MiB |      0 |
| frame raw read      | production | 1405.3 |  10.81 |  21.53 |       1.1 |   756 MiB |   756 MiB |      0 |
| frame raw read      | native     | 4420.3 |   3.14 |   7.55 |     0.884 |  14.6 MiB |  14.6 MiB |      0 |
| frame rendered read | production | 1419.6 |   9.88 |  20.45 |     1.078 |   752 MiB | 741.7 MiB |      0 |
| frame rendered read | native     | 4077.1 |   3.32 |   7.58 |     0.899 |  14.7 MiB |  14.7 MiB |      0 |
| frame write         | production |    287 |  51.25 | 101.62 |     1.097 | 541.1 MiB |   541 MiB |      0 |
| frame write         | native     |  419.5 |  38.84 |  47.99 |     0.411 |  17.6 MiB |  17.5 MiB |      0 |

## Interpretation

- Native startup is about 54x faster than the upstream Node server warm (46 ms vs 2.49 s) and 128x faster cold (45.8 ms vs 5.85 s).
- Native idle/ready RSS is about 37x smaller warm (12.8 MiB vs 468 MiB).
- Under the measured load-bearing workloads, native peak RSS stays at 14–17.6 MiB versus 477–866 MiB for the upstream server.
- Native throughput is higher for health, MCP profile, frame reads and frame writes; latency is lower in every measured scenario.
- These process measurements cover the native load-bearing data plane. They intentionally do not charge the lazy upstream fallback child unless a long-tail route starts it; fallback-backed compatibility routes have upstream-like resource cost while that child is running.
