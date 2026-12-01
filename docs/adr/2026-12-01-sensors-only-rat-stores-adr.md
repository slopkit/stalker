# ADR: Stalker is code-free Sensors only; rat stores and queries

**Status:** Accepted  
**Date:** 2026-12-01  
**Deciders:** SlopKit maintainers  

## Context

Hunt needs per-request Function Coverage, and we want general observability (traces, logs, metrics, profiles) without the product team writing instrumentation code, much like hud.io. hud.io is closed source, supports Node and Python only, and does not cover Rust. rat already ingests OTLP into DuckDB and serves dashboards. Research: [`slopkit-test/docs/research/auto-instrumentation-node-bun.md`](../../../slopkit-test/docs/research/auto-instrumentation-node-bun.md) and [`auto-instrumentation-rust-ebpf.md`](../../../slopkit-test/docs/research/auto-instrumentation-rust-ebpf.md).

## Decision

Stalker is only the collecting side. Every Sensor sends OTLP to **rat**, and Stalker has no database or query API of its own. v1 Signals: traces, logs, metrics, continuous profiles and Function Coverage.

v1 Sensors:
- **Node/Bun preload:** OpenTelemetry auto-instrumentation with baggage propagation, plus V8 precise-coverage deltas keyed by Request Key. Bun's coverage support is unproven, and `Bun.serve` needs wrapping.
- **Rust coverage build helper:** builds with `-C instrument-coverage` and resets and dumps the counters at each Request Key boundary.
- **Node-level eBPF:** OBI (formerly Grafana Beyla) for language-agnostic spans, plus an eBPF profiler.

Function Coverage is exact only on Isolated Processes, or when requests run one at a time.

## Alternatives considered

- **A full stack with its own collector and storage.** It would duplicate rat. **Rejected.**
- **Merging Stalker into rat.** That mixes running privileged Sensors with running storage. **Rejected.**
- **hud.io.** Closed source, no Rust. **Inspiration only.**

## Consequences

- rat must handle high-cardinality coverage and profile data. Its schema and catalog need new tables for Function Coverage.
- The eBPF Sensors need privileged DaemonSets and kernel 5.17 or later.
- The Rust Sensor changes the build, so what it measures is not exactly the binary that ships.
