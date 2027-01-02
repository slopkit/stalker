# Rust Sensor: `stalker-rust`

Function Coverage per Request Key for a Rust service, built with `-C instrument-coverage`. Unlike the Node/Bun Sensor it needs **one line in the product** (a tower layer), because a compiled binary has no preload hook. Crate: [`packages/rust`](../packages/rust). Example: [`examples/rust-server`](../examples/rust-server).

## Use it

```toml
# Cargo.toml
stalker-rust = { git = "https://gitlab.techtailors.net/slopkit/stalker.git", tag = "0.1.0" }
```

```rust
let coverage = stalker_rust::Coverage::from_env();
let app = Router::new().route("/path-a", get(handler)).layer(coverage.layer());
```

`coverage.layer()` is any `tower::Layer` over `http::Request` services (axum, hyper, tonic).

Without tower, or in a middleware of your own, give it the request's headers and the handler's future. It does the same as the layer. The future must not have run yet, or what it did before is not seen; the future of an `async fn` has not.

```rust
async fn with_coverage(State(coverage): State<Coverage>, request: Request, next: Next) -> Response {
    let headers = request.headers().clone();
    coverage.measure_request(&headers, next.run(request)).await
}
```

Put it outside every other middleware, so their work is measured too. For work that did not come as HTTP, `coverage.measure(Some(RequestKey::new(entries, None)), future)` takes the key itself.

Build with coverage and run:

```console
$ packages/rust/scripts/stalker-rust-build -p my-service       # cargo build with RUSTFLAGS="-C instrument-coverage", into target/coverage
$ STALKER_COVERAGE=1 STALKER_ENDPOINT=http://127.0.0.1:7410 target/coverage/debug/my-service
$ curl -H 'baggage: hunt.scenario=signup,hunt.step=1' localhost:8080/path-a
$ curl 'localhost:7410/v1/coverage?scenario=signup&step=1'     # rat's read API
```

Without `-C instrument-coverage` the crate compiles to a no-op (`build.rs` checks the flags) and `STALKER_COVERAGE=1` prints a warning. The helper uses its own target dir so the normal build is untouched. Instrumented binaries are bigger and slower; do not ship them.

**Tools.** Reading the counters needs `llvm-profdata` and `llvm-cov` from the **same LLVM as rustc** (`rustc -vV` shows it). The dev shell adds `llvmPackages_latest.llvm`; elsewhere `rustup component add llvm-tools` and point `LLVM_PROFDATA` / `LLVM_COV` at `$(rustc --print sysroot)/lib/rustlib/<host>/bin/`. A tool older than rustc's LLVM cannot read the profile.

## How it works

1. A request whose `baggage` has a configured entry (default `hunt.scenario`, `hunt.step`) is a **measured request**. Others pass through untouched.
2. The layer takes a process-wide lock, calls `__llvm_profile_reset_counters`, runs the handler, then copies the counters with `__llvm_profile_write_buffer` and releases the lock. (These come from the profile runtime that `-C instrument-coverage` links in; no extra crate.)
3. The raw profile is turned into functions: `llvm-profdata merge -sparse -text` gives the executed functions and their entry counts; the function's file and span come from `llvm-cov export` on the binary, read **once** at startup in a background thread and cached. Only your own code is kept; the standard library, `~/.cargo`, `/nix/store` and `vendor/` are dropped unless `STALKER_COVERAGE_DEPS=1`. About 25 ms per request on the example.
4. The functions are sent to rat's `POST /v1/coverage` ([docs/rat.md](rat.md)), one record per file: `service`, `traceId` (from `traceparent`), `requestKey`, `scenario`, `step`, `file`, `functions` (`name` demangled, `line`, `column`, `endLine`, `endColumn`, `count`), `exact`, `language: "rust"`.

By default the response is returned **after** the records are sent, so when the caller sees the response rat can already answer for that Request Key. `STALKER_COVERAGE_ASYNC=1` sends in the background (and `coverage.flush().await` waits).

## Background Work: `STALKER_COVERAGE_BACKGROUND=1`

By default the Sensor sees only what runs while a measured request is in flight. Tasks that a handler spawns, queues, timers, websocket messages and the body of a server-sent-events stream run outside it and are lost. Turn this mode on when missing code is worse than too much code, such as for a map from code to the Scenarios that use it. Use it with one key per Scenario:

```console
$ STALKER_COVERAGE=1 STALKER_COVERAGE_BACKGROUND=1 STALKER_COVERAGE_KEYS=hunt.scenario my-service
```

**The rule.** The counters are never reset. Time is cut into windows, and everything that ran in a window belongs to the Request Key that was current:

- A key becomes current when its first request starts, and stays current until a request with another key starts. That request ends the window. Requests of the same key share a window, at the same time or one after another.
- Requests without a key, and all work outside requests, belong to the current key.
- What ran before the first key, which is startup and early health checks, is filed under the Request Key `stalker.window=startup`, with no Scenario. Every Scenario depends on it, so a reader should count it as used by all.
- When a request is still in its handler while the key changes, the new window belongs to both keys. A stream or websocket whose handler has returned is Background Work: it belongs to the current key only.
- When a key comes back within 10 seconds of its last request, it joins the current one and the window belongs to both. That is a late request, and it must not take the Background Work of the current Scenario away.
- A function ran when any of its counters changed. An async worker that waits in a loop is entered once in its life, so its entry counter alone would hide it. `count` is the number of entries, and at least 1.

Every record has `exact=false` and no `traceId`: a window is a superset of what the Scenario needed, and it holds many traces. Play one Scenario at a time. With several at once, a window belongs to all that have a request in flight, but Background Work of the others is not theirs.

**Requests do not wait.** They run at once, also with the same key. Only the request that starts a window copies the counters (see [Cost](#cost)). A thread of its own, `stalker-coverage`, converts the copies and sends them. `STALKER_COVERAGE_SERIALIZE` and `STALKER_COVERAGE_ASYNC` have no effect.

**When records are delivered.** At each change of key, when no request with a key started or ended for `STALKER_COVERAGE_IDLE_MS` (1 second), and then again after 2, 4, 8... seconds for work that is still going on. Also when `main` returns or the process calls `exit`, for which the process waits up to 30 seconds. A process that SIGTERM kills delivers nothing: handle the signal, as a server with a graceful shutdown does.

**How a reader knows that it has everything.** Ask for it; a delay is only a guess, because the conversion and rat need seconds. Both of these take what ran until now and wait until rat has it:

- Send any request with the baggage entry `stalker.flush=1`, such as `curl -H 'baggage: stalker.flush=1' localhost:8080/health`. Its response comes after the delivery. Give it a long timeout.
- In the service, `coverage.flush().await`. It is false when rat did not take everything.

The request is never failed, so a reader cannot see from its response that rat refused something; stderr says so. What could not be sent is kept and sent again with the next window.

**What it cannot see.** Code that runs once and is kept, such as a cache, a lazily opened connection or a task started by the first request that needs it, is filed under the Scenario that came first, although later ones use the result.

### Cost

Measured on 2027-01-02 with a debug build of Pile's server (580 MB, 398,000 functions with its dependencies, 33 MB of counters and function data) on a busy machine:

| | |
|---|---|
| A request that starts a new key | 1 to 15 ms, 3 to 12 ms of it to copy the counters |
| Any other request | no difference seen: 200 requests in 0.05 to 0.09 s, with the Sensor off and on |
| Converting one window, on the Sensor's thread | 0.8 to 1.7 s |
| Reading the coverage map once, at the start, on the same thread | 15 to 20 s, 4 s of it in `llvm-cov` and the rest in reading its 257 MB of JSON. The first deliveries wait for it |
| Memory | 33 MB for each copy that waits, 4 at most. Then a new key shares the window of the current one instead of making another |
| Sending to rat | as long as rat needs to store it ([rat.md](rat.md)) |

In the default mode each request with a key takes 0.8 to 1.5 s on the same build, because it waits for its own conversion.

## Concurrency: counters are global

The profile counters belong to the process, are plain (non-atomic) increments, and cannot be read per task or per thread. The rest of this section is about the default mode. There, Function Coverage is exact only when **one measured request runs at a time**. See [the ADR](adr/2026-12-02-rust-coverage-serialized-requests-adr.md).

- By default (`STALKER_COVERAGE_SERIALIZE=1`) the layer queues measured requests behind a lock, so concurrent keyed requests never mix, at the cost of throughput. Fine for Hunt's controlled runs.
- Requests with **no** Request Key are not queued. If one overlaps a measured request, its work is in the counters and the record is sent with `exact=false`. Health checks and the like are the usual cause.
- `STALKER_COVERAGE_SERIALIZE=0` removes the lock; overlapping measured requests then reset each other's counters, and every record is `exact=false`.
- Work done with no measured request in flight (background tasks, startup) is dropped. Work a handler spawns that outlives the response lands in whichever request is measured next. The response body is not covered if it streams after the handler returns.
- Run the service as an Isolated Process (one Environment per Hunt run) and keep other callers off it while Hunt is measuring.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `STALKER_COVERAGE` | `0` | `1` turns on measuring. |
| `STALKER_ENDPOINT` | `http://127.0.0.1:7410` | rat. Only `http://` (no TLS, no proxy). |
| `STALKER_WRITE_KEY` | | Sent as Basic auth. |
| `STALKER_COVERAGE_KEYS` | `hunt.scenario,hunt.step` | Baggage entries that make up a Request Key. |
| `STALKER_COVERAGE_SERIALIZE` | `1` | Measured requests run one at a time. |
| `STALKER_COVERAGE_ASYNC` | `0` | `1` answers before the records are sent. |
| `STALKER_COVERAGE_BACKGROUND` | `0` | `1` also files [Background Work](#background-work-stalker_coverage_background1). The two settings above have no effect then. |
| `STALKER_COVERAGE_IDLE_MS` | `1000` | With `STALKER_COVERAGE_BACKGROUND`: deliver after this long without a keyed request. |
| `STALKER_COVERAGE_DEPS` | `0` | `1` keeps dependency and std functions. |
| `STALKER_COVERAGE_DEBUG` | | Print timings to stderr. |
| `OTEL_SERVICE_NAME` | executable file name | `service`. |
| `LLVM_PROFDATA`, `LLVM_COV` | from `PATH` | The LLVM tools. |

Failures (rat down, tools missing) are printed to stderr and the request is never failed. In the default mode the records are dropped; with `STALKER_COVERAGE_BACKGROUND` they are sent again.

## Check it

`packages/rust/test/e2e.sh` (in `devenv shell`) builds the example with coverage, starts rat from `../analytics` and the example, sends requests with different Request Keys, reads each key back from rat, sends eight concurrent keyed requests to check they do not mix, and checks `STALKER_COVERAGE_BACKGROUND` with a task that outlives its response. `packages/rust/test/instrumented.sh` runs the tests of the crate in an Instrumented Build against a small stand-in for rat. Plain `cargo test` there skips those that need counters.

## Using it in hunt-demo's api

hunt-demo's api is axum 0.8 on tokio, so it fits as is. It would take: `stalker-rust` as a path dependency; `let coverage = stalker_rust::Coverage::from_env();` and `.layer(coverage.layer())` on the `Router` in `app::router` (or in `main.rs` around it, so tests are unaffected); a coverage build in the stack profile's api process (`stalker-rust-build` instead of `cargo build --quiet`, with `target/coverage/debug/hunt-demo-api` handed to `jetlag run`); `STALKER_COVERAGE=1` and `STALKER_ENDPOINT` in that process, and `llvm-profdata`/`llvm-cov` on its `PATH` (add `llvmPackages_latest.llvm` to the stack shell). Notes: the api already forwards `baggage` on its own outgoing calls and does not touch it for inbound requests, so the layer sees it unchanged; `NO_PROXY=127.0.0.1` is irrelevant because the Sensor's POST is a plain TCP connection to rat; under Jetlag a shifted clock shifts the `time` of the records but not what Hunt queries by (Scenario, Step, trace id); `/health` runs a database query and has no baggage, so a poll during a measured request makes that record `exact=false`.
