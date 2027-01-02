# SlopKit Stalker

[![AI:X, written by AI](https://img.shields.io/badge/AI-EXECUTE-grey?style=flat&logoSize=auto&labelColor=13171f)](https://wito.dev/blog/my-ai-philosophy)

Code-free observability sensors (traces, logs, metrics, profiles, per-request function coverage) that send everything to rat.

Vocabulary: [CONTEXT.md](CONTEXT.md). Decisions: [docs/adr/](docs/adr/). Developed inside the [stack-hunt](https://gitlab.techtailors.net/slopkit/stack-hunt) pot stack.

## Install

Release 0.4.0 ships three ways to use Stalker. The repositories are public and none of them needs an account.

**The `stalker` CLI (Node and Bun, no change to the product):** a single Linux x86-64 binary, from the update channel on stalker.slopkit.dev. It carries the Sensor and no runtime: your service runs on the `node` or `bun` you already have.

```console
$ curl -fsSL https://stalker.slopkit.dev/install.sh | sh
$ stalker --version
stalker 0.4.0
$ stalker update          # later
```

`stalker run -- <command>` Attaches the Sensor to the service the command starts, with nothing installed into the product. It needs Node 22.12 or newer, or Bun, on your PATH. [Usage below.](#the-stalker-cli)

**Node and Bun, as a dependency:** `@slopkit/stalker` is in the project's npm registry, for products that want the Sensor in their `package.json`. Point the `@slopkit` scope at it in the product's `.npmrc`, then install it:

```ini
@slopkit:registry=https://gitlab.techtailors.net/api/v4/projects/slopkit%2Fstalker/packages/npm/
```

```console
$ npm install @slopkit/stalker@0.4.0
```

**Rust:** `stalker-rust` is not on crates.io. Depend on the release tag from the repository:

```toml
[dependencies]
stalker-rust = { git = "https://gitlab.techtailors.net/slopkit/stalker.git", tag = "0.4.0" }
```

Cargo finds the crate in `packages/rust`. Usage: [docs/rust.md](docs/rust.md).

A tag `X.Y.Z` on this repository releases all three at `X.Y.Z`. CI checks that the tag equals the version in `cram.toml` and every file it lists in `version_files`, then packs the `stalker` binary (`nix build .#stalker`, a cram release), moves the `stable` channel, and publishes `@slopkit/stalker` to the registry. The decisions: [the CLI](docs/adr/2026-12-05-stalker-cli-adr.md), [what the binary runs](docs/adr/2026-12-30-rust-cli-in-the-binary-adr.md). How to cut one: [Releasing](#releasing).

## The `stalker` CLI

```console
$ stalker run -- node server.cjs                       # CommonJS or ES modules
$ STALKER_COVERAGE=1 stalker run -- bun run server.ts  # Bun
$ stalker run -- npm start                             # anything that starts node or bun
$ stalker analytics off                                # turn the CLI's usage telemetry off
$ stalker --version
$ stalker --help
```

`stalker run` adds the Sensor's preload to `NODE_OPTIONS` (`--import=<file URL of register.mjs>`) and `BUN_OPTIONS` (`--preload=<register.mjs>`), after any options you already set, and runs the command with every other variable unchanged, so the `STALKER_*` settings below work as they do without the CLI. The command runs on your own `node` or `bun`. `stalker` forwards SIGINT, SIGTERM and SIGHUP, and exits with the command's exit code (128 plus the signal number if a signal ended it, 127 if the command does not exist).

The preload reaches every Node or Bun process the command starts, so `stalker run -- npm start` attaches the Sensor to `npm` as well as to the server.

There are two implementations that do the same: the binary runs `packages/cli` (Rust, a static executable), and the npm package's `bin` is `packages/node/bin/stalker.cjs`. Change them together; `packages/node/test/cli-parity.test.cjs` runs every case in both and compares.

### Telemetry

The `stalker` CLI sends anonymous usage telemetry to SlopKit Analytics (https://analytics.slopkit.dev): one event per command when it ends. The Sensor (`register.cjs`, `register.mjs`), which runs inside your service, sends none; it exports only to the rat endpoint you configure.

- Collected: an anonymous installation ID, the command name (`run`, never its arguments), exit code, duration, tool version, OS and architecture, and whether it ran in CI.
- Never collected: arguments, paths, file contents, environment variables, tokens or secrets, or who you are.

The first command that sends prints a notice on stderr. `--help`, `--version` and `stalker analytics` send nothing. Turn it off with any of:

```console
$ stalker analytics off      # saved in $XDG_CONFIG_HOME/stalker/analytics.toml; `stalker analytics on` turns it back on
$ export DO_NOT_TRACK=1
$ export SLOPKIT_ANALYTICS=off
```

`stalker analytics` prints whether it is on.

## Node and Bun Sensor: `@slopkit/stalker`

Load one preload module. The product needs no code change.

```console
$ node --require @slopkit/stalker/register app.js      # Node, CommonJS
$ node --import  @slopkit/stalker/register app.mjs     # Node, ES modules
$ bun  --preload @slopkit/stalker/register app.ts      # Bun (or `preload = [...]` in bunfig.toml)
$ NODE_OPTIONS="--require @slopkit/stalker/register" node app.js   # when you cannot change the command
```

What it does:

- Starts OpenTelemetry auto-instrumentation (`@opentelemetry/auto-instrumentations-node`: http, undici/fetch, express, koa, pg, redis, mysql, mongodb, and about 30 more; `fs`, `dns` and `net` are off).
- Propagates W3C `traceparent` **and `baggage`**: what comes in on a request goes out on every outgoing HTTP call made while serving it.
- Copies baggage entries (for example `hunt.scenario`, `hunt.step`) onto every span and log record as attributes. This is how a Request Key reaches rat.
- Forwards `console.debug/log/info/warn/error` as log records inside the active trace. Console output itself is unchanged.
- Sends traces to rat's `POST /v1/traces` and logs to `POST /v1/logs` as OTLP JSON. Spans and log records also carry `service.name` as an attribute, because rat does not keep the OTLP resource ([docs/rat.md](docs/rat.md)).
- Flushes every second, on `beforeExit`, and on SIGTERM/SIGINT. If the product has no signal handler of its own, Stalker exits after the flush with the usual code.
- Never breaks the product: if rat is down, export errors are printed once to stderr and dropped.

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `STALKER_ENDPOINT` | `http://127.0.0.1:7410` | rat's base URL. Traces go to `<base>/v1/traces`, logs to `<base>/v1/logs`. |
| `STALKER_WRITE_KEY` | none | rat write key, sent as HTTP Basic auth. Needed only when rat has `COLLECTOR_WRITE_KEYS`. |
| `STALKER_BAGGAGE_KEYS` | `*` | Which baggage entries become attributes: comma-separated names or `prefix*`. Propagation is not affected. |
| `STALKER_CAPTURE_CONSOLE` | `1` | `0` stops console capture. |
| `STALKER_BUN_WRAP` | `1` | `0` stops the Bun.serve and fetch wrappers. |
| `STALKER_FLUSH_INTERVAL_MS` | `1000` | Export interval. |
| `STALKER_MAX_BODY_BYTES` | `30000` | Largest request body sent to rat (rat refuses over 32 KiB). Batches are split to fit. |
| `STALKER_COVERAGE` | `0` | `1` turns on Function Coverage ([below](#function-coverage-s2)). |
| `STALKER_COVERAGE_KEYS` | `hunt.scenario,hunt.step` | The baggage entries that make up a Request Key. |
| `STALKER_COVERAGE_IDLE_MS` | `1000` | Files the last Request Key after this long without a keyed request. |
| `STALKER_COVERAGE_DEPS` | `0` | `1` includes `node_modules` code. |
| `STALKER_USE_PROXY` | `0` | `1` lets the exporter follow `HTTP(S)_PROXY` (see [Proxies](#proxies-decoy)). |
| `STALKER_DISABLED` | `0` | `1` turns the Sensor off. |
| `OTEL_SERVICE_NAME` | file name of the entry script | Service name. `OTEL_RESOURCE_ATTRIBUTES=service.name=...` also works. |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `..._TRACES_ENDPOINT`, `..._LOGS_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` | | Used when `STALKER_ENDPOINT` is not set. Always JSON, never gzip. |
| `OTEL_NODE_ENABLED_INSTRUMENTATIONS`, `OTEL_NODE_DISABLED_INSTRUMENTATIONS`, `OTEL_TRACES_SAMPLER`, `OTEL_LOG_LEVEL`, `OTEL_SDK_DISABLED` | | Passed through to the OpenTelemetry SDK. |

Propagators are fixed to `tracecontext,baggage`; `OTEL_PROPAGATORS` is ignored. Metrics are off in this slice.

### What is and is not covered

| | Node CJS | Node ESM | Bun |
|---|---|---|---|
| Incoming HTTP server span, parented on `traceparent` | yes (`node:http`, express, ...) | yes | yes, via the `Bun.serve` wrapper (`fetch` handler and `routes` function handlers, also after `server.reload`) |
| Outgoing `fetch` span and header propagation | yes (undici) | yes | yes, via the `fetch` wrapper |
| Outgoing `node:http` client | yes | yes | not covered (not tested; use `fetch`) |
| Libraries (express, pg, redis, ...) | yes | yes, through the import-in-the-middle loader hook | only what works through Bun's Node compatibility; untested |
| Baggage on spans and logs | yes | yes | yes |
| `console.*` logs | yes | yes | yes |

Not covered: `Bun.serve` WebSocket messages, static `routes` responses, the time spent streaming a response body (the server span ends when the handler returns the `Response`), Bun's `Bun.sql`/`bun:sqlite` calls, metrics and profiles. Function Coverage on Bun counts functions in the product's own TypeScript and JavaScript files; see below for what it leaves whole.

Bun's `Bun.serve` span is named `<METHOD>` (or `<METHOD> <route pattern>` for `routes`), with `url.path`, `http.request.method`, `http.response.status_code` and the client address. The wrapper replaces `Bun.serve` and `globalThis.fetch`, so the preload must run first (it does with `--preload`).

### Proxies (Decoy)

Decoy sets `HTTP_PROXY`/`HTTPS_PROXY` so a product's calls to third-party hosts reach it.

- **Node only honours them with `NODE_USE_ENV_PROXY=1`** (Bun reads them natively). That is for the product's own calls and is Decoy's setup helper's job.
- **Stalker's export to rat never uses the proxy.** The exporter uses `node:http(s)` with a dedicated agent, which is never proxied in Node or Bun, so rat at `127.0.0.1` is reached directly even when `NO_PROXY` does not list it. (`fetch` would go through the proxy in both runtimes.) If rat is reachable only through a corporate proxy, set `STALKER_USE_PROXY=1` and keep `NO_PROXY=127.0.0.1,localhost` yourself. See [the ADR](docs/adr/2026-12-01-export-bypasses-proxy-adr.md).

### Function Coverage (S2)

`STALKER_COVERAGE=1` records which functions ran while serving the requests of one Request Key. It uses V8 precise coverage (`node:inspector`, `Profiler.takePreciseCoverage`), whose counters reset on every take, so each take is the delta since the previous one.

- A **Request Key** is the values of `STALKER_COVERAGE_KEYS` in the request's baggage (default `hunt.scenario` and `hunt.step`). Requests without any of them are ignored.
- A delta is taken when the first request of a *different* Request Key starts (it is filed under the previous key), when no keyed request has been active for `STALKER_COVERAGE_IDLE_MS`, and at shutdown.
- It is exact only on an **Isolated Process**, or when requests run one at a time. Overlapping requests of two keys are still recorded, with `stalker.coverage.exact=false`. Work that ran with no keyed request in flight (timers, startup) is dropped. Node internals, Stalker itself and, by default, `node_modules` are left out.

Each delta is sent to rat as OTLP logs, one log record per source file (at most 120 functions per record):

| | |
|---|---|
| body | `{"functions":[{"name":"onlyInA","line":8,"column":1,"endLine":10,"endColumn":2,"count":2}]}`. Positions are 1-based, and the end is the position after the function's last character. On Bun the end is left out when Stalker cannot tell it. Anonymous functions are `(anonymous)` |
| `stalker.signal` | `function_coverage` |
| `stalker.request_key` | `hunt.scenario=signup,hunt.step=1` |
| `hunt.scenario`, `hunt.step` | the key's baggage entries, as on spans |
| `code.filepath` | absolute path of the file |
| `stalker.coverage.granularity` | `function`, or `script` for a Bun file that could not be instrumented or loaded before Stalker (empty `functions`) |
| `stalker.coverage.exact` | `true` unless requests of two keys overlapped in the window |
| `service.name` | as on every record |

rat files these records in its `function_coverage` table (R2) and reads them back per Request Key, Scenario, Step or trace id with `GET /v1/coverage` ([docs/rat.md](docs/rat.md)).

**Bun counts function entries itself.** JavaScriptCore's precise coverage has no function names and offsets into text Bun printed after transpiling, so Stalker cannot map it back to the source. Under Bun, with `STALKER_COVERAGE=1`, a `Bun.plugin` `onLoad` hook (registered by the preload, so it applies to everything the product loads afterwards) puts one counter bump at the start of every function body in the product's `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs` files. A delta reads and zeroes the counters, so the records have the same shape as on Node: name, 1-based line and column of the function's start and end, and count. Insertions never add a newline, so lines stay those of the original source, and the product behaves the same (checked by a test). See [the ADR](docs/adr/2026-12-04-bun-function-counters-adr.md).

- Not instrumented: Stalker itself, and `node_modules` unless `STALKER_COVERAGE_DEPS=1`.
- **Product code in another preload:** Bun runs the `preload` list of `bunfig.toml` before the preloads of the command line and of `stalker run`. Files that list has already loaded cannot be instrumented. Stalker warns and names them, and reports them whole; functions that had already run before Stalker loaded are missed. To count them per function, make Stalker the first entry: `preload = ["@slopkit/stalker/register", "./setup.ts"]`. `stalker run` can stay: Stalker starts once.
- A file Stalker cannot instrument, because the finder cannot read its source, is left as it was and reported whole: `granularity=script`, empty `functions`, from JavaScriptCore's precise coverage, which starts only when such a file appears.
- Counters are checked per file by transpiling the instrumented text with Bun's own transpiler. A counter that lands inside a TypeScript type is dropped; if the file cannot be made to parse it falls back to whole-file as above.
- Names: the declared name, the variable or property an arrow or function expression is assigned to, the method name (`get x` for accessors, the class name for a constructor), `[computed]` for a computed key, else `(anonymous)`. A function in a JSX attribute has the attribute's name (`onClick`). A test checks that the finder reports the same function starts and ends as V8 precise coverage.
- Cost: instrumenting happens once per file at load, and a counter bump is one typed-array increment per call. Not measured on a real product.

Overhead on Node, measured with a no-op handler on loopback: about 0.04 ms per request without Stalker, 0.11 ms with Stalker, 0.27 ms with Stalker and coverage. Real handlers will see less relative cost, but it is not measured on a real product.

### Run the examples from a checkout

```console
$ devenv shell
$ npm install
$ PORT=8080 node --require ./packages/node/register.cjs examples/node-server.cjs
$ PORT=8080 node --import  ./packages/node/register.mjs examples/node-server.mjs
$ PORT=8080 bun  --preload ./packages/node/register.mjs examples/bun-server.ts
$ PORT=8080 node packages/node/bin/stalker.cjs run -- node examples/node-server.cjs   # the CLI, from the checkout
$ nix build .#stalker && PORT=8080 result/bin/stalker run -- node examples/node-server.cjs   # the packaged CLI
$ curl -H 'traceparent: 00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' \
       -H 'baggage: hunt.scenario=signup,hunt.step=3' localhost:8080/work
```

`/work` calls the server's own `/echo` and returns the `traceparent` and `baggage` it received, so you can see propagation. Start rat first ([docs/rat.md](docs/rat.md)) to see the data arrive.

## Rust Sensor: `stalker-rust`

Function Coverage for Rust services built with `-C instrument-coverage`: a tower layer resets the profile counters when a request with a Request Key starts, dumps them when it ends, and sends the executed functions to rat. `STALKER_COVERAGE_BACKGROUND=1` also files what runs outside requests (tasks, queues, timers, streams) and lets requests run at once. One line in the product, a build helper, an example service. Details, caveats (global counters) and configuration: [docs/rust.md](docs/rust.md).

## eBPF Sensors: OBI and the profiler

Node-level Sensors for any language: OBI (zero-code spans for HTTP/gRPC/SQL, `traceparent` propagation, the Request Key read from `baggage`) and the OpenTelemetry eBPF profiler (continuous CPU profiles), as a Kubernetes DaemonSet (`kubectl apply -k deploy/kubernetes`) or local processes (`scripts/ebpf-local.sh`). They need root or capabilities and a BTF kernel. `nix build .#kubernetes-test -L` runs both on a cluster in a VM. Everything, privileges included: [docs/ebpf.md](docs/ebpf.md).

## Releasing

A release is one manual pipeline run; nothing is edited by hand.

1. Run a pipeline on `main` with `CRAM_BUMP_PART` set to `patch`, `minor` or `major`: Build → Pipelines → Run pipeline (branch `main`, variable `CRAM_BUMP_PART`), or `glab ci run -b main --variables CRAM_BUMP_PART:minor`.
2. Play the manual `cram:bump` job in that pipeline.

`cram:bump` (from the [`slopkit/cram` release component](https://gitlab.techtailors.net/slopkit/cram)) runs `cram bump stalker <part>`, which rewrites `version` in `cram.toml` and in every `version_files` entry together:

- `nix/package.nix`
- `package-lock.json`
- `packages/cli/Cargo.toml`
- `packages/cli/Cargo.lock`
- `packages/node/package.json`
- `packages/rust/Cargo.toml`
- `packages/rust/Cargo.lock`

It commits the result as `stalker X.Y.Z`, tags that commit `X.Y.Z` and pushes both to `main` with the `CRAM_PUSH_TOKEN` CI variable (a protected, masked project access token named `cram-bump`, role Maintainer, scope `write_repository`, expires 2027-12-01; create a new one before then). If any listed file does not carry the current version, the bump writes nothing and the job lists the offenders.

The tag pipeline then releases `X.Y.Z`: `cram:release` first runs `cram version check stalker --expect "$CI_COMMIT_TAG"` and fails before building if `cram.toml` or a `version_files` entry disagrees with the tag, then builds and publishes the `stalker` binary and moves the `stable` channel, and `cram:npm-publish` pushes `@slopkit/stalker` to the registry (once `cram:release` has passed its check; it skips a version that is already published). The Rust Sensor is released by the tag itself. `nix/package.nix` strips the project's own version from `package-lock.json` before it computes `npmDepsHash`, so a bump never invalidates that hash; update it only when the dependencies change. The examples in this README that name `0.4.0` are written by hand.

To add a file that carries the release version, list it in `version_files` in [`cram.toml`](cram.toml). To check locally: `cram bump stalker patch` then `git diff`, and `cram version check stalker`.

## Tests

```console
$ npm test                 # unit tests, CLI tests, and integration tests against a fake rat-like receiver
$ npm run test:rat         # the same scenario against the real rat in ../analytics (needs network once for DuckDB's quack extension)
$ packages/rust/test/instrumented.sh  # the Rust Sensor in an Instrumented Build; needs llvm-profdata and llvm-cov (`devenv shell`)
$ npm run test:ebpf        # kustomize render and, with `scripts/ebpf-local.sh fetch` done, the real Collector/profiler configs
$ npm run test:ebpf:rat    # plus real Collector -> real rat, and an OTLP profiles request into profile_samples
```

`npm test` sets `DO_NOT_TRACK=1`, so the CLI's telemetry never leaves a test run; the telemetry test sends to a local receiver.

`npm test` includes the parity test of the two CLIs. It builds `packages/cli` with `cargo build`, or takes the executable `STALKER_RUST_CLI` names, as CI does with the Nix package: `STALKER_RUST_CLI="$(nix build --no-link --print-out-paths .#stalker)/bin/stalker" node --test packages/node/test/cli-parity.test.cjs`. Without cargo and without the variable it is skipped.

The integration tests start the example servers under Node CJS, Node ESM and Bun, send a request with `traceparent` and `baggage`, and check the spans (parents, baggage attributes), the propagated headers and the log record. The fake receiver behaves like rat: JSON only, no gzip, 32 KiB limit, optional Basic auth. `npm run test:rat` uses `RAT_DIR` (default `../analytics`) and reads the stored rows back over Quack.

## rat

How to run rat locally and what it accepts: [docs/rat.md](docs/rat.md).
