# Load test results

<!--
  Component:    PokerMarshie docs
  File:         docs/LOADTEST.md
  Purpose:      Recorded load test runs and conditions
  Version:      1.0.1
  Last updated: 2026-12-18
  Author:       Claude (architect)
  Change log:   1.0.1 2026-12-18 full header (review L6); 1.0.0 2026-12-18 first version
  Architecture: Documentation only.
-->

Run: 18 Dec 2026 ~22:07 CET, `node scripts/loadtest.js http://127.0.0.1:18080 1000 30 200`, against the PKG-002 build. Machine: 2-CPU cloud sandbox, with the load generator on the same machine (so the numbers are conservative). Server settings: 4 running bot games at the start (8 at the end), `MAX_STREAMS_PER_IP=3000`, `REQUESTS_PER_SECOND=1000`, `LOG_LEVEL=warn`.

| Measure | Result |
|---|---|
| Live streams held | 1,000 (0 refused, 0 errors) |
| Live-update events delivered | 61,980 (220 MB) in 30 s |
| API requests | 6,000 at 200/s, 0 errors, 0 non-200 |
| Latency p50 / p95 / p99 / max | 0.5 / 9.0 / 34.8 / 74.2 ms |
| Server memory | 44 MB idle, 110 MB with 1,000 streams |
| Event-loop delay p99 | 52 ms under load |

Not tested yet: the guide's 2,000 requests/second target on the real VM behind Caddy, and many humans acting at once. Re-run on the VM after deploy.
