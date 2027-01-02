# ADR: Rust Function Coverage is attributed per request by serializing measured requests

**Status:** Accepted. An opt-in second mode: [Background Work](./2027-01-02-rust-background-work-windows-adr.md)  
**Date:** 2026-12-02  
**Deciders:** SlopKit maintainers  

## Context

Hunt needs the functions a Step's requests ran in a Rust service. `-C instrument-coverage` keeps one counter array per process. The LLVM profile runtime can zero it (`__llvm_profile_reset_counters`) and copy it (`__llvm_profile_write_buffer`), but the increments are plain stores with no notion of request, task or thread, so two requests running at once add into the same counters. Atomic counters exist only on nightly and would still be shared. There is no per-request view to ask for. (V8's precise coverage has the same shape: global, reset on read. The Node Sensor handles it by taking a delta when the Request Key changes and marking overlap as inexact.)

## Decision

- Reset the counters when a measured request (one with a Request Key in its baggage) starts, copy them when its handler returns, and file the result under the Request Key.
- Make that exact by **serializing measured requests**: the layer holds a process-wide async lock from reset to copy. Concurrent keyed requests queue. This is the default (`STALKER_COVERAGE_SERIALIZE=1`); Hunt's runs are controlled and send a Step's requests one after another, so it costs little.
- Requests without a Request Key are not queued. A record is marked `exact=false` when any such request overlapped the window, or when serialization is off. Hunt can then treat the data as a superset.
- Convert the profile after the lock is released (about 25 ms), and by default before answering the request, so rat has the records when the response reaches the caller.
- Do not try to attribute concurrent requests statistically or by sampling.

## Alternatives considered

- **Delta by Request Key change, as the Node Sensor does.** Needs a trigger when a step ends; the Rust service sees no such event, and the lock gives the same exactness with a simpler rule. **Rejected.**
- **A sampling profiler per request** (perf/eBPF, S4). Statistical, misses short calls. **Not this Sensor.**
- **Per-request counter copies** (patching codegen or a custom `-Z` build). **Not available on stable.**
- **A control endpoint that dumps on demand.** Puts Hunt in the loop of the Sensor; the baggage already says what the request is. **Deferred.**

## Consequences

- Throughput of measured requests is limited to one at a time; a slow handler blocks the next keyed request. Production traffic (no baggage) is unaffected, but instrumented binaries are not for production anyway.
- Anything running while no measured request is in flight is lost, and background work that outlives its request is credited to the next measured one. Hunt should run the service as an Isolated Process and keep other callers off it.
- Rust services need a line of code (`.layer(coverage.layer())`): this Sensor is not code-free like the Node/Bun one, because a compiled binary has no preload hook.
- The LLVM tools must be the same version as rustc's LLVM.
