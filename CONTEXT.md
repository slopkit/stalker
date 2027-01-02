# SlopKit Stalker

Stalker collects observability data from running software without the product team writing instrumentation code, and sends it to rat for storage and querying.

## Language

**Sensor**:
A Stalker component that watches one kind of running software (a Node or Bun process, a Rust binary, every process on a node) and produces Signals from it without code changes.
_Avoid_: agent, probe, exporter, instrumentation

**Attach**:
To start a Node or Bun service with the Node/Bun Sensor loaded and nothing installed into the product, which is what `stalker run -- <command>` does.
_Avoid_: wrap, inject, instrument

**Kernel Sensor**:
A Sensor that watches every process on a machine from the kernel (eBPF), so it works for any language and needs no change to the product or its build. It sees requests only as bytes, so it cannot read a product's own context.
_Avoid_: agent, daemon, host agent

**Signal**:
One kind of observability data Stalker produces: traces, logs, metrics, continuous profiles, or Function Coverage.
_Avoid_: telemetry type, data stream

**Function Coverage**:
The set of functions (with their files) that ran while serving one request or a group of requests that share a Request Key.
_Avoid_: code coverage, call graph, profile

**Request Key**:
The identity that Stalker files a request's Signals under, taken from the request's trace context and baggage (for example, a Hunt Scenario and Step).
A Kernel Sensor can read the Request Key only from the first request that carries it; the rest of that trace is found by trace id.
_Avoid_: correlation id, tag, label

**Background Work**:
What a service does outside the handling of a request that carries a Request Key: a task that outlives its response, a queue, a timer, a stream. It can only be filed under the Request Key that was current while it ran.
_Avoid_: async work, side effects

**Window**:
A stretch of time whose Function Coverage is filed together. It belongs to the Request Keys that were current in it, or to startup, before the first one.
_Avoid_: delta, dump, interval

**Profile**:
Samples of which stacks the CPU was running in a service over a time window, with a count per stack. Not Function Coverage: it says where time went, not which functions ran for a Request Key.
_Avoid_: flame graph, trace

**Isolated Process**:
A product process that serves requests from one Request Key at a time, so that its Function Coverage cannot mix with anything else.
_Avoid_: sandbox, dedicated replica

**Instrumented Build**:
A binary compiled so it counts which functions run (Rust `-C instrument-coverage`). The Rust Sensor works only on one, and is exact only for the Request Keys that reach it one at a time.
_Avoid_: debug build, coverage build

**rat**:
The slopkit collector and store that Stalker sends every Signal to. Stalker does not store or query data itself.
_Avoid_: backend, database, sink
