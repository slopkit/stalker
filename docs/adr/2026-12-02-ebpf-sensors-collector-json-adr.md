# ADR: eBPF Sensors send OTLP JSON to rat through the Collector; rat adapts the profiles signal

**Status:** Accepted  
**Date:** 2026-12-02  
**Deciders:** SlopKit maintainers  

## Context

S4 adds node-level Sensors: OBI (OpenTelemetry eBPF Instrumentation) for spans and the OpenTelemetry eBPF profiler for CPU profiles. rat ingests only OTLP **JSON**, uncompressed, with a 32 KiB body limit, and drops OTLP resource attributes ([docs/rat.md](../rat.md)). What the tools can export:

- OBI v1.0.0 can export traces as `http/json`, `http/protobuf` or gRPC. Its batch limit counts spans, not bytes. It records HTTP request headers as span attributes (`http.request.header.<name>`, a string array) but has no notion of Hunt's baggage. Service identity is on the resource.
- The profiler is only distributed as an OpenTelemetry Collector distribution (`otelcol-ebpf-profiler`, receiver `profiling`), exporting the OTLP profiles signal (alpha, `v1development`) through Collector exporters. The Collector's `otlp_http` exporter can send profiles as JSON, with `compression: none`, to `/v1development/profiles`.
- The profiles signal is dictionary based (stacks, locations, functions, mappings, links, strings), not the flat shape of rat's `POST /v1/profiles`.

## Decision

- **Spans:** OBI sends protobuf to an OpenTelemetry Collector sidecar on `127.0.0.1` in the same pod. The sidecar parses `hunt.scenario`/`hunt.step` out of the recorded `baggage` header (transform processor), copies `service.name` and Kubernetes attributes from the resource onto the span, batches 16 spans at most, and exports JSON to rat's `/v1/traces`.
- **Profiles:** the profiler's Collector exports JSON straight to rat at `/v1development/profiles`. rat gets an adapter (analytics `collector/src/otlp_profiles.ts`) that resolves the dictionary into `profile_samples` rows, and a 16 MiB body limit on profile routes.
- **No protobuf or gzip in rat.** rat stays JSON-only; the Collector is the converter.
- Config is OBI v1 (frozen format) and pinned versions: OBI v1.0.0, Collector distributions 0.166.0.

## Alternatives considered

- **OBI straight to rat with `http/json`.** Possible, but the Request Key would stay inside a header array attribute, `service.name` would be lost with the resource, and a count-based batch can exceed 32 KiB. All three would need rat changes that are specific to OBI. **Rejected.**
- **Protobuf ingest in rat.** One more decoder and schema in the Bun collector, and the profiler would still need a Collector. **Rejected.**
- **A node-wide Collector Deployment instead of a sidecar.** An extra network hop and a Service to run, for no gain. **Rejected;** the sidecar is also what the local mode runs.
- **A converter for the profiler in Stalker (flat `/v1/profiles` shape).** A second moving part that would duplicate rat's table knowledge. **Rejected.**

## Consequences

- Each node runs two pods (OBI plus Collector, and the profiler), all privileged by capability list, not by `privileged` (the overlay `deploy/kubernetes-privileged` switches to privileged).
- The eBPF runtime cannot be exercised without root and a BTF kernel; see [docs/ebpf.md](../ebpf.md) for what was verified and what was not.
- The profiles signal is alpha: its JSON shape (for instance, resource attributes written in dictionary form) can change between Collector versions. Pins keep it stable; the adapter accepts both resource attribute forms seen so far.
- Native frames reach rat as addresses, not names.
