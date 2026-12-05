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

`coverage.layer()` is any `tower::Layer` over `http::Request` services (axum, hyper, tonic). For a framework without tower, wrap the work in `coverage.measure(key, async { ... })`, with `RequestKey::from_headers(&headers, &keys)`.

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

## Concurrency: counters are global

The profile counters belong to the process, are plain (non-atomic) increments, and cannot be read per task or per thread. So Function Coverage is exact only when **one measured request runs at a time**. See [the ADR](adr/2026-12-02-rust-coverage-serialized-requests-adr.md).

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
| `STALKER_COVERAGE_DEPS` | `0` | `1` keeps dependency and std functions. |
| `STALKER_COVERAGE_DEBUG` | | Print timings to stderr. |
| `OTEL_SERVICE_NAME` | executable file name | `service`. |
| `LLVM_PROFDATA`, `LLVM_COV` | from `PATH` | The LLVM tools. |

Failures (rat down, tools missing) are printed to stderr and dropped; the request is never failed.

## Check it

`packages/rust/test/e2e.sh` (in `devenv shell`) builds the example with coverage, starts rat from `../analytics` and the example, sends requests with different Request Keys, reads each key back from rat, and sends eight concurrent keyed requests to check they do not mix. `cargo test` in `packages/rust` runs the unit tests.

## Using it in hunt-demo's api

hunt-demo's api is axum 0.8 on tokio, so it fits as is. It would take: `stalker-rust` as a path dependency; `let coverage = stalker_rust::Coverage::from_env();` and `.layer(coverage.layer())` on the `Router` in `app::router` (or in `main.rs` around it, so tests are unaffected); a coverage build in the stack profile's api process (`stalker-rust-build` instead of `cargo build --quiet`, with `target/coverage/debug/hunt-demo-api` handed to `jetlag run`); `STALKER_COVERAGE=1` and `STALKER_ENDPOINT` in that process, and `llvm-profdata`/`llvm-cov` on its `PATH` (add `llvmPackages_latest.llvm` to the stack shell). Notes: the api already forwards `baggage` on its own outgoing calls and does not touch it for inbound requests, so the layer sees it unchanged; `NO_PROXY=127.0.0.1` is irrelevant because the Sensor's POST is a plain TCP connection to rat; under Jetlag a shifted clock shifts the `time` of the records but not what Hunt queries by (Scenario, Step, trace id); `/health` runs a database query and has no baggage, so a poll during a measured request makes that record `exact=false`.
