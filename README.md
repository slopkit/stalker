# SlopKit Stalker

Code-free observability sensors (traces, logs, metrics, profiles, per-request function coverage) that send everything to rat.

Vocabulary: [CONTEXT.md](CONTEXT.md). Decisions: [docs/adr/](docs/adr/). Developed inside the [stack-hunt](https://gitlab.techtailors.net/slopkit/stack-hunt) pot stack.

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

Not covered: `Bun.serve` WebSocket messages, static `routes` responses, the time spent streaming a response body (the server span ends when the handler returns the `Response`), Bun's `Bun.sql`/`bun:sqlite` calls, metrics, profiles, Function Coverage.

Bun's `Bun.serve` span is named `<METHOD>` (or `<METHOD> <route pattern>` for `routes`), with `url.path`, `http.request.method`, `http.response.status_code` and the client address. The wrapper replaces `Bun.serve` and `globalThis.fetch`, so the preload must run first (it does with `--preload`).

### Proxies (Decoy)

Decoy sets `HTTP_PROXY`/`HTTPS_PROXY` so a product's calls to third-party hosts reach it.

- **Node only honours them with `NODE_USE_ENV_PROXY=1`** (Bun reads them natively). That is for the product's own calls and is Decoy's setup helper's job.
- **Stalker's export to rat never uses the proxy.** The exporter uses `node:http(s)` with a dedicated agent, which is never proxied in Node or Bun, so rat at `127.0.0.1` is reached directly even when `NO_PROXY` does not list it. (`fetch` would go through the proxy in both runtimes.) If rat is reachable only through a corporate proxy, set `STALKER_USE_PROXY=1` and keep `NO_PROXY=127.0.0.1,localhost` yourself. See [the ADR](docs/adr/2026-12-01-export-bypasses-proxy-adr.md).

### Run the examples

```console
$ devenv shell
$ npm install
$ PORT=8080 node --require ./packages/node/register.cjs examples/node-server.cjs
$ PORT=8080 node --import  ./packages/node/register.mjs examples/node-server.mjs
$ PORT=8080 bun  --preload ./packages/node/register.mjs examples/bun-server.ts
$ curl -H 'traceparent: 00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' \
       -H 'baggage: hunt.scenario=signup,hunt.step=3' localhost:8080/work
```

`/work` calls the server's own `/echo` and returns the `traceparent` and `baggage` it received, so you can see propagation. Start rat first ([docs/rat.md](docs/rat.md)) to see the data arrive.

## Tests

```console
$ npm test                 # unit tests plus integration tests against a fake rat-like receiver
$ npm run test:rat         # the same scenario against the real rat in ../analytics (needs network once for DuckDB's quack extension)
```

The integration tests start the example servers under Node CJS, Node ESM and Bun, send a request with `traceparent` and `baggage`, and check the spans (parents, baggage attributes), the propagated headers and the log record. The fake receiver behaves like rat: JSON only, no gzip, 32 KiB limit, optional Basic auth. `npm run test:rat` uses `RAT_DIR` (default `../analytics`) and reads the stored rows back over Quack.

## rat

How to run rat locally and what it accepts: [docs/rat.md](docs/rat.md).
