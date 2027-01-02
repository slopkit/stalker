# Architecture Decision Records

Accepted ADRs for SlopKit Stalker. Vocabulary: [`../../CONTEXT.md`](../../CONTEXT.md).

| ADR | Title |
|---|---|
| [2026-12-01](./2026-12-01-sensors-only-rat-stores-adr.md) | Code-free Sensors only; rat stores and queries |
| [2026-12-01](./2026-12-01-node-bun-preload-adr.md) | The Node/Bun Sensor is one preload package with its own OTLP JSON exporter |
| [2026-12-01](./2026-12-01-export-bypasses-proxy-adr.md) | Stalker's export to rat never goes through the proxy |
| [2026-12-01](./2026-12-01-function-coverage-adr.md) | Function Coverage is V8 precise-coverage deltas, sent to rat as log records |
| [2026-12-02](./2026-12-02-rust-coverage-serialized-requests-adr.md) | Rust Function Coverage is attributed per request by serializing measured requests |
| [2026-12-02](./2026-12-02-ebpf-sensors-collector-json-adr.md) | eBPF Sensors send OTLP JSON to rat through the Collector; rat adapts the profiles signal |
| [2026-12-02](./2026-12-02-ebpf-request-key-baggage-read-adr.md) | eBPF spans get the Request Key from the baggage header they read; downstream spans are found by trace id |
| [2026-12-04](./2026-12-04-bun-function-counters-adr.md) | Bun Function Coverage counts function entries with an `onLoad` instrumentation hook |
| [2026-12-05](./2026-12-05-stalker-cli-adr.md) | The `stalker` CLI is a Node script in `@slopkit/stalker`, shipped through cram |
| [2026-12-20](./2026-12-20-cli-telemetry-adr.md) | The `stalker` CLI sends anonymous command telemetry; the Sensor never does |
| [2026-12-30](./2026-12-30-rust-cli-in-the-binary-adr.md) | The `stalker` binary runs a Rust CLI; the Node script stays the npm `bin` |
| [2027-01-02](./2027-01-02-rust-background-work-windows-adr.md) | The Rust Sensor can file Background Work under the current Request Key, by comparing copies of the counters |
