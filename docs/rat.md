# Running rat locally

Stalker sends every Signal to **rat**. This page covers what Stalker needs from rat: how to start it, which endpoints it exposes, and how to read the data back. Everything below was verified against the `analytics` checkout (`collector/src/http.ts`, `otel.ts`, `config.ts`) with Bun 1.4.4.

## Start it

The Rust crate `crates/slopkit-analytics` in that repo is only the Rust *client* for events and metrics. It is not the collector. The collector is the Bun program in `collector/`; the published `rat` binary is the same code compiled with `bun build --compile` (`bun run compile:rat`) plus the panel.

rat's collector is a Bun program. There is no build step: run it from the `analytics` checkout. The published `rat` binary (`rat.slopkit.dev/install.sh`) does the same, but it was not installed here, so this page covers the checkout only.

```console
$ cd analytics
$ bun install                       # once
$ COLLECTOR_DUCKDB_PATH=/tmp/rat.duckdb bash scripts/with-libstdcxx bun run collector/src/main.ts
collector listening on http://127.0.0.1:7410
```

- `scripts/with-libstdcxx` only sets `LD_LIBRARY_PATH` to a `libstdc++.so.6` from `/nix/store` when the system has none. DuckDB's native module needs it on Nix.
- Without `COLLECTOR_DUCKDB_PATH` the store is `collector.duckdb` in the working directory.
- `GET /health` answers `ok`, and `starting` while the database still opens; until then every other route answers 503. Any other `GET` is a 404.
- The collector also serves Quack (DuckDB's remote protocol) on `localhost:9494` with token `panel-token`, which is how the panel and our tests read data back.

## Process snippet for the stack profile

The stack profile imports `analytics` as a non-flake path input, so it reaches the checkout through `${toString inputs.analytics}`. Add this to `profiles/hunt/devenv.nix`. It is not applied yet; the same text is in [`rat.devenv.nix.example`](./rat.devenv.nix.example).

```nix
# Snippet for the stack profile (profiles/hunt/devenv.nix). Not applied by this repo.
# `inputs.analytics` is the path input declared in profiles/hunt/devenv.yaml.
{ config, inputs, ... }:
{
  processes.rat = {
    # rat is the Bun collector in the analytics checkout. libstdc++ is not on the
    # default library path on Nix, so go through scripts/with-libstdcxx.
    exec = ''
      export COLLECTOR_HTTP_HOST=127.0.0.1
      export COLLECTOR_HTTP_PORT=7410
      # Local data in the devenv state dir. Delete it to start empty.
      mkdir -p "${config.devenv.state}/rat"
      export COLLECTOR_DUCKDB_PATH="${config.devenv.state}/rat/collector.duckdb"
      cd ${toString inputs.analytics}
      [ -d node_modules ] || bun install --frozen-lockfile
      exec bash scripts/with-libstdcxx bun run collector/src/main.ts
    '';
    process-compose.readiness_probe = {
      http_get = {
        host = "127.0.0.1";
        port = 7410;
        path = "/health";
      };
      initial_delay_seconds = 2;
      period_seconds = 2;
    };
  };

  # Every product process started from the stack shell sends its Signals here.
  env.STALKER_ENDPOINT = "http://127.0.0.1:7410";
}
```

Checked: the snippet parses (`nix-instantiate --parse`), and the exact command in `exec` was run by hand. `bun install` needs network the first time, and DuckDB downloads its `quack` extension on the first read-back. `scripts/with-libstdcxx` finds a `libstdc++.so.6` in `/nix/store` by search; the alternative is `LD_LIBRARY_PATH = lib.makeLibraryPath [ pkgs.stdenv.cc.cc.lib ]` on the process.

## Endpoints Stalker uses

All are `POST` on `http://127.0.0.1:7410`. Bodies are **OTLP JSON**.

| Path | Body | Stored in |
|---|---|---|
| `/v1/traces` | `{"resourceSpans":[{"scopeSpans":[{"spans":[...]}]}]}` | `otel_spans` (one row per span) |
| `/v1/logs` | `{"resourceLogs":[{"scopeLogs":[{"logRecords":[...]}]}]}` | `otel_logs` (one row per record) |
| `/v1/metrics` | `{"resourceMetrics":[...]}` (also a thin `{"metrics":[{name,value}]}` envelope) | `metrics` |

A success is HTTP 200 with `{"success":true}`. The OTLP/HTTP standard paths (`/v1/traces`, `/v1/logs`, `/v1/metrics`) are the same as rat's, so `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:7410` works with a stock exporter too.

### Constraints that shape the Sensor

- **JSON only.** `application/x-protobuf` and `Content-Encoding: gzip` bodies get 400 (rat does `JSON.parse` on the raw body). Stock OTLP exporters must be set to `http/json`, uncompressed.
- **32 KiB body limit** on every route except `/v1/batch` (`validateBodySize`). Larger bodies get 413. Stalker's own exporter splits batches under 30 000 bytes. A stock exporter with its default batch of 512 spans will hit 413.
- **Auth.** With no `COLLECTOR_WRITE_KEYS`, nothing is checked and data goes to instance `local`. With keys set, every request needs `Authorization: Basic base64("<write key>:")` (the key is the user part), else 401. The key picks the instance. Stalker: `STALKER_WRITE_KEY`.
- **Resource attributes are dropped.** rat stores only the span object (or log record). `service.name`, `host.*` and `process.*` from the OTLP `resource` are not kept, and neither is the instrumentation scope. Stalker therefore also writes `service.name` onto every span and log record as an attribute.
- **Trace id for logs.** `otel_logs` has no `trace_id` column; the id is inside `payload` (`payload.traceId`). Spans have `trace_id` and `span_id` columns.
- **Storing Function Coverage is slow on a disk.** rat writes each function in a transaction of its own. Measured on 2027-01-02: 60 to 90 ms per function with its database on a busy btrfs disk, 4 ms on a tmpfs. Put `COLLECTOR_DUCKDB_PATH` on a tmpfs for a Mapping Run.
- **Dedup.** A span is keyed by `traceId` + `spanId`, so a retried batch is idempotent. A log record is keyed by a fresh UUID unless it has a `messageId` field, so a retried log batch duplicates.
- CORS is open on `/v1/*`.

## Reading data back

rat has no query API on port 7410. Use Quack from any DuckDB client:

```sql
INSTALL quack; LOAD quack;
ATTACH 'quack:localhost' AS rat (TOKEN 'panel-token', READ_ONLY);
SELECT trace_id, span_id, payload::JSON FROM rat.main.otel_spans ORDER BY start_time;
```

Spans of one Request Key (the baggage attributes live inside `payload`; this query was run against real rat):

```sql
SELECT trace_id, json_extract_string(p, '$.name') AS name, json_extract_string(p, '$.kind') AS kind
FROM (SELECT trace_id, payload::JSON AS p FROM rat.main.otel_spans)
WHERE list_contains(
  list_transform(from_json(json_extract(p, '$.attributes'), '["JSON"]'),
    a -> json_extract_string(a, '$.key') || '=' || json_extract_string(a, '$.value.stringValue')),
  'hunt.scenario=signup');
```

`packages/node/test/rat.test.cjs` does this against a rat started on random ports (`COLLECTOR_QUACK_URI=quack:127.0.0.1:<port>`, `COLLECTOR_QUACK_TOKENS=local:<token>`). The collector must be the only process with the `.duckdb` file open.

## Function Coverage and profiles in rat (R2)

rat has fixed-schema tables for them (`function_coverage`, `profile_samples`); the table and wire shapes are in the analytics repo's `docs/signals.md`.

- S2 still sends Function Coverage as OTLP log records on `/v1/logs`. rat recognises `stalker.signal=function_coverage` and files those records in `function_coverage`; they are no longer in `otel_logs`. The Rust Sensor posts the flat shape to `POST /v1/coverage`.
- Read it back over HTTP: `GET /v1/coverage?trace_id=&request_key=&scenario=&step=&service=&file=` (all optional; same `Authorization` as ingest) returns `{"files":[{"service","file","granularity","functions":[{"name","line","column","endLine","endColumn","count"}]}]}`, counts summed over deltas. Or query the tables over Quack.
- `trace_id` is set by the Rust Sensor; the Node Sensor files by Request Key only, so Hunt should query by Scenario and Step.
- Profiles: `POST /v1/profiles` (flat shape) and `POST /v1development/profiles` (the OTLP profiles signal as JSON, sent by the eBPF profiler through a Collector; 16 MiB limit). See [ebpf.md](ebpf.md).
- Only the `local` instance exists without write keys; the hunt stack can stay on that.
