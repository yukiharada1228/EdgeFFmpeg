# Development validation, 2026-12-04

The darwin-arm64 full development report completed successfully for the source
captured by commit `61e7e701abdf60d285db0508e5f6403f6721861a` (the runner retained
its parent HEAD while testing the dirty snapshot). Source SHA256:
`bff36cb5786befc1a8652bccc50f4328d142fdb39b34929343fe0fef55a9a226`.
Source and reference artifacts were stable throughout the run.

| Suite | Passed | Not applicable | Failed |
|---|---:|---:|---:|
| Unit | 3104 | 11 | 0 |
| Integration | 2081 | 0 | 0 |
| Differential | 1671 | 24 | 0 |
| Workers | 1230 | 0 | 0 |

Type checks, declarations, lint, boundaries, worker types and bundle checks also
passed. FATE executed five supported definitions successfully; 2,222 explicit
definitions remain unexecuted. Platform exclusions are not passing evidence.

Report run: `2026-12-04T13-04-11.677Z-d55f791b-c3d3-4667-813f-2ecf103f779f`.
Raw JSON, suite logs and generated report remain in the local `.build/evidence`
run directory. This document summarizes those results; it is not the raw report.

Later PBM timing/rate changes and image source checks have separate scoped
verification. This run does not establish their full-project status, Linux PNG
parity, production Cloudflare behavior or full FFmpeg compatibility. The Linux
PNG discovery comparison currently has six byte differences and 19 timeouts,
with 382 passing tests and no skips; no Linux PNG reference pins were promoted.
