# ADR: The Node/Bun Sensor is one preload package with its own OTLP JSON exporter

**Status:** Accepted  
**Date:** 2026-12-01  
**Deciders:** SlopKit maintainers  

## Context

The Node/Bun Sensor must load without product code changes: `node --require`, `node --import` and `bun --preload`. It must forward baggage, copy baggage onto spans, and send OTLP JSON to rat. Measured against rat (see [`../rat.md`](../rat.md)): rat accepts only JSON, refuses bodies over 32 KiB, and discards the OTLP resource. Bun's `Bun.serve` and native `fetch` emit no instrumentation events.

## Decision

- One npm package, `@slopkit/stalker`, with a single entry `@slopkit/stalker/register` that resolves to `register.cjs` (require), or `register.mjs` (import, and the `bun` condition). The code is plain CommonJS so that no build step is needed and `require` works first.
- It runs `NodeSDK` with `@opentelemetry/auto-instrumentations-node` (`fs`, `dns` and `net` off), a fixed W3C tracecontext + baggage propagator, and metrics off.
- It ships its own span and log exporters instead of the stock OTLP HTTP exporters. They send JSON, uncompressed, and split a batch until each body is under 30 000 bytes, so they never hit rat's 32 KiB limit.
- A span processor and a log processor copy baggage entries onto the span or record as attributes (all keys by default, `STALKER_BAGGAGE_KEYS` narrows it), and write `service.name` as an attribute because rat drops the resource.
- `console.*` calls are forwarded as log records, inside the active trace context. This is the only code-free log source for products that do not use pino, winston or bunyan.
- On Bun, the preload wraps `Bun.serve` (`fetch` and `routes` handlers) and the global `fetch` with spans and header propagation, using the OpenTelemetry API.
- ES module instrumentation on Node uses the loader hooks of `import-in-the-middle`, which the preload registers itself, so no `--experimental-loader` flag is needed. It registers the synchronous hooks (`module.registerHooks`) where they work: Node 22.22.3, 24.11.1, 25.1.0, 26.0.0 and newer. Older versions get `module.register` with `@opentelemetry/instrumentation/hook.mjs`, which Node 26 deprecates.

## Alternatives considered

- **Stock OTLP exporters.** They would hit the 32 KiB limit with default batch sizes and drop resource data. **Rejected.**
- **Fix rat to take bigger bodies and keep the resource.** Possible later, but Stalker should work against rat as it is. **Deferred.**
- **A TypeScript package with a build step.** More moving parts for a preload that must load before anything else. **Rejected for now.**

## Consequences

- We depend on OpenTelemetry JS versions that are all new together (API 1.10, SDK 0.301, sdk-trace 3.x). `@opentelemetry/api` 1.10 now includes the logs API, so `@opentelemetry/api-logs` must not be used.
- The Bun wrapper covers handlers and `fetch` calls, not WebSockets or response streaming time.
- The `Bun.serve` wrapper replaces `Bun.serve`, so a product that stores a reference to the original before the preload runs is not covered. `--preload` runs first, so this should not happen.
