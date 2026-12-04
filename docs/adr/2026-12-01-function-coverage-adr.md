# ADR: Function Coverage is V8 precise-coverage deltas, sent to rat as log records

**Status:** Accepted  
**Date:** 2026-12-01  
**Deciders:** SlopKit maintainers  

## Context

Hunt needs the functions that ran for one Scenario step (a Request Key). The research recommends V8 precise coverage through `node:inspector`, with a delta per step ([research](../../../hunt/docs/research/auto-instrumentation-node-bun.md)). Measured here: on Node, `Profiler.takePreciseCoverage` returns per-function call counts and resets on every take. On Bun 1.4.4 the same calls succeed, and they reset too, but JavaScriptCore reports one whole-script entry per script (`count` 0 or 1), never per-function data. `Session.post` is synchronous on Node and asynchronous (but processed in order) on Bun. rat has no table for coverage yet (R2).

## Decision

- Opt in with `STALKER_COVERAGE=1`. The Sensor starts precise coverage with `callCount:true, detailed:false` after the OpenTelemetry SDK is up.
- A Request Key is the values of `STALKER_COVERAGE_KEYS` (default `hunt.scenario`, `hunt.step`) in the baggage of an incoming server request.
- A delta is taken when the first request of a different Request Key starts, after `STALKER_COVERAGE_IDLE_MS` without a keyed request, and at shutdown, and is filed under the key that was current. It is marked `stalker.coverage.exact=false` when requests of two keys overlapped.
- The delta goes to rat as OTLP log records, one per source file, with the key's baggage entries and `stalker.signal=function_coverage` as attributes and `{"functions":[{name,line,column,count}]}` as the body. R2 can move it to a table without a change to the Sensor's collection side.
- Under Bun the first version reported per file (`granularity=script`, no functions). Superseded for Bun by [the function counters ADR](./2026-12-04-bun-function-counters-adr.md): per-function records, per file only as a fallback.

## Alternatives considered

- **`NODE_V8_COVERAGE`.** Writes only at process exit. **Rejected.**
- **A control endpoint that tells the Sensor when a step ends.** Needs product-side routing or a side port; the baggage already says when the key changes. **Deferred.** The idle timer covers the last step.
- **A new OTLP signal or a rat-specific endpoint now.** Needs rat changes before R2's schema exists. **Rejected for now.** Log records need none.
- **Sampling profiler (`bun:jsc`) for Bun.** Statistical, so it can miss short calls. **Not done.**

## Consequences

- Function Coverage is exact only on an Isolated Process or with one request at a time. Concurrent requests of different keys mix, and the record says so.
- Anything that ran with no keyed request in flight is dropped, including real background work of a step that outlives its request.
- On Bun, Hunt first learned only which files a step touched; see the function counters ADR.
- Precise coverage with call counts costs CPU: about 0.16 ms per request on a no-op loopback handler. A real product is not measured.
- Log rows are not deduplicated by rat. A retried batch can store a coverage record twice.
