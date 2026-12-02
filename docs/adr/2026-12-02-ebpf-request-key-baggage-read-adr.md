# ADR: eBPF spans get the Request Key from the baggage header they read; downstream spans are found by trace id

**Status:** Accepted  
**Date:** 2026-12-02  
**Deciders:** SlopKit maintainers  

## Context

A Request Key (Hunt's Scenario and Step) travels in W3C `baggage` next to `traceparent`. The Node and Rust Sensors see the application's context and copy baggage onto every span. OBI sees only bytes on the wire: it propagates `traceparent` between services, not `baggage`, and a product that has no instrumentation does not forward baggage.

## Decision

OBI records the request's `baggage` header (the only header it is allowed to keep) and the Collector sidecar turns it into `hunt.scenario`, `hunt.step` and `stalker.request_key` on that span. A span whose request had no `baggage` has no Request Key. Consumers (Hunt) find every span of a Step by `trace_id`: take the trace ids of spans carrying the Request Key, then all spans of those traces.

## Alternatives considered

- **Inject baggage with OBI.** OBI does not support it.
- **Spread the Request Key to every span of the trace in the Collector.** It needs the whole trace in one place (tail grouping across nodes). **Rejected;** a trace-id join in rat does the same later.

## Consequences

- The Request Key is on the first hop only. Hunt must send a distinct `traceparent` per Step (it does, H6) so that trace id and Request Key identify each other.
- Profiles carry no Request Key; they relate to Steps by service and time window.
