# ADR: The Rust Sensor can file Background Work under the current Request Key, by comparing copies of the counters

**Status:** Accepted  
**Date:** 2027-01-02  
**Deciders:** SlopKit maintainers  

## Context

Pile plays only the Hunt Scenarios that a push affects, from a map of the code each Scenario used. Pile's server does much of its work outside requests: spawned tasks, queues, timers, event streams. The Rust Sensor [resets the counters when a measured request starts and copies them when it ends](./2026-12-02-rust-coverage-serialized-requests-adr.md), so that work is zeroed and never delivered. A map without it leaves out Scenarios that a change breaks. Too much code in the map only plays a Scenario too many.

Converting the counters of a big binary takes about a second, so doing it per request is also too slow there.

## Decision

`STALKER_COVERAGE_BACKGROUND=1` turns on a second mode. The default stays as it is.

- **Never reset.** Each window is the difference between two copies of the counters. Copying and then resetting would lose what other threads count in between.
- **A window belongs to the current Request Key.** It ends when a request with another key starts, after an idle second, on a flush and at exit. It belongs to more than one key when a handler is still running across the change, when a key comes back within 10 seconds, or when four copies already wait to be converted. Whoever cannot be ruled out gets it.
- **A function ran when any of its counters changed**, not only its first. An async worker that waits in a loop is entered once; later rounds move only the counters of its branches.
- **Startup is a window of its own**, `stalker.window=startup`. Filing it under the first Scenario would hide that all depend on it.
- **One thread of the Sensor converts and sends**, in order. Requests only copy memory. What rat does not take is kept and sent again.
- **The reader asks for the rest** with the baggage entry `stalker.flush=1` on any request, or the service calls `coverage.flush()`. The response comes when rat has everything.
- Records have `exact=false` and no trace id.

## Alternatives considered

- **Carry the Request Key into spawned tasks.** Every spawn, queue and timer of the product would need a change, and the counters would still be shared. **Rejected.**
- **Copy and reset, as the Node Sensor's runtime does.** V8 does both in one step; LLVM's runtime does not. **Rejected.**
- **Compare the raw counters in the process, without `llvm-profdata`.** Faster, but it needs the layout of the raw profile, which changes between LLVM versions. Nothing waits for the second it takes. **Not done.**
- **Only a longer idle delay, without a flush.** The conversion, the first read of the coverage map and rat each take seconds that depend on the machine. **Rejected** as the only way.
- **An address of the Sensor's own for the flush.** The layer is generic over the response and cannot make one. A baggage entry works on any address, and in any middleware. **Rejected.**

## Consequences

- The map has too much rather than too little: timers and late requests appear under whichever Scenario was playing.
- Scenarios must still run one at a time.
- Code that runs once and is kept (caches, lazily started tasks) is filed under the first Scenario that needs it. A nightly full run has to catch what this hides.
- A process that is killed without a shutdown loses its last window.
- rat stores one function at a time, and a window of Pile has hundreds, so rat's disk decides how long a Mapping Run's flush takes.
