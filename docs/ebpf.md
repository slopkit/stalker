# eBPF Sensors: OBI spans and the profiler (S4)

Two node-level Sensors that watch products from the kernel, with no change to the product or its build, so they work for any language (Rust and Go services included):

- **OBI** (OpenTelemetry eBPF Instrumentation, formerly Grafana Beyla) produces spans for HTTP, gRPC, SQL, Redis, Kafka and more, and injects `traceparent` into outgoing requests.
- **The eBPF profiler** (`opentelemetry-ebpf-profiler`, shipped as the `otelcol-ebpf-profiler` Collector distribution) samples the CPU stacks of every process on the node.

Both run as a Kubernetes DaemonSet ([`deploy/kubernetes/`](../deploy/kubernetes)) or as local processes ([`scripts/ebpf-local.sh`](../scripts/ebpf-local.sh)). Both send to rat ([rat.md](rat.md)). Why this shape: [the ADR](adr/2026-12-02-ebpf-sensors-collector-json-adr.md).

```
   per node
   ┌───────────────────────────────────────────────┐
   │ pod stalker-obi                               │
   │   obi ──OTLP/protobuf──► otelcol (sidecar) ───┼─OTLP JSON─►  POST /v1/traces               ┐
   │   (eBPF, hostPID)        parses Request Key,  │                                            │  rat
   │                          copies service.name  │                                            │  (:7410)
   ├───────────────────────────────────────────────┤                                            │
   │ pod stalker-profiler                          │                                            │
   │   profiling receiver ──► otlp_http exporter ──┼─OTLP profiles JSON─► POST /v1development/profiles ┘
   │   (eBPF, hostPID)                             │
   └───────────────────────────────────────────────┘
```

## Deploy on Kubernetes

```console
$ kubectl kustomize deploy/kubernetes          # inspect what will be applied
$ kubectl apply -k deploy/kubernetes
```

1. **Point it at rat.** The default is `http://rat.hunt.svc.cluster.local:7410`, set by the `stalker-env` ConfigMap in [`kustomization.yaml`](../deploy/kubernetes/kustomization.yaml). Change that literal in an overlay.
2. **Write key (optional).** If rat has `COLLECTOR_WRITE_KEYS`: `kubectl -n stalker create secret generic stalker-rat --from-literal=basic="$(printf '%s:' "$WRITE_KEY" | base64)"`. Both agents read it when the Secret exists.
3. **Opt workloads in to OBI.** OBI instruments pods labelled `slopkit.dev/stalker: "true"` (in the pod template). Edit `discovery.instrument` in [`config/obi.yaml`](../deploy/kubernetes/config/obi.yaml) to select by namespace or deployment instead. The profiler samples everything on the node, no opt-in.
4. **If your runtime strips capabilities**, use `kubectl apply -k deploy/kubernetes-privileged`, which sets `privileged: true` on both agents.

Pinned versions: OBI `v1.0.0` (`otel/ebpf-instrument`), Collector distributions `0.166.0` (`otel/opentelemetry-collector-k8s`, `otel/opentelemetry-collector-ebpf-profiler`). Config is OBI **v1** (frozen format; v2 only on releases that enable it).

## Privileges

Both agents run as root in the container, with `hostPID: true` and an explicit capability list instead of `privileged`. The `stalker` namespace carries the `pod-security.kubernetes.io/enforce: privileged` label because the baseline and restricted levels forbid host PID, host paths and these capabilities.

**OBI** (list from the OpenTelemetry OBI security page, v1.0.0):

| Capability | Why |
|---|---|
| `CAP_BPF` | load eBPF programs and maps |
| `CAP_PERFMON` | attach kprobes/uprobes, read perf events, direct packet access in TC programs |
| `CAP_NET_RAW` | `AF_PACKET` sockets for socket filters |
| `CAP_NET_ADMIN` | TC programs that inject `traceparent` |
| `CAP_DAC_READ_SEARCH` | `/proc/self/mem`, to detect the kernel's features |
| `CAP_CHECKPOINT_RESTORE` | `/proc/<pid>` symlinks of other processes |
| `CAP_SYS_PTRACE` | `/proc/<pid>/exe` and the executable's symbols |
| `CAP_SYS_ADMIN` | `bpf_probe_write_user` (Go traceparent injection); probes when `perf_event_paranoid` is above 1 (Debian-based kernels use 3) |
| `CAP_SYS_RESOURCE` | locked memory on kernels older than 5.11 |

Plus: `hostPID: true` (see every pod's processes) and a `/sys/kernel/tracing` host mount (required for context propagation on kernels 6.6.128+, 6.12.75+, 6.18.14+ and 6.19+; without it OBI turns propagation off). `OTEL_EBPF_ENFORCE_SYS_CAPS=true` makes OBI exit with the list of missing capabilities rather than half-work. Kernel: 5.8+ with BTF (`/sys/kernel/btf/vmlinux`); `traceparent` header propagation needs 5.17+.

**Profiler** (upstream says: "root, or `CAP_SYS_ADMIN`, `CAP_PERFMON` and/or `CAP_BPF`, access to `/proc`", and in Kubernetes `hostPID: true` with privileged or explicit capabilities plus kernel filesystems as needed):

| Capability | Why |
|---|---|
| `CAP_BPF`, `CAP_PERFMON` | load eBPF, perf-event sampling |
| `CAP_SYS_ADMIN` | covers kernels where `perf_event_open`/eBPF need more than PERFMON |
| `CAP_SYS_PTRACE` | other processes' memory maps and executables under `/proc` |
| `CAP_SYSLOG` | kernel symbol addresses when `kptr_restrict` is set. Run without it, the profiler stops with `failed to read kernel symbols: unable to read kallsyms addresses - check capabilities`, which is how this one was found |
| `CAP_SYS_RESOURCE` | locked memory on kernels older than 5.11 |

Plus `hostPID: true`, and read-only `/sys/kernel/debug` and `/sys/fs/bpf` host mounts as a precaution (upstream mentions mounting kernel filesystems "as needed"; they are not proven necessary, drop them if a node has none). Kernel 5.10+.

None of these capability sets was run on a cluster here. They come from upstream documentation, and the OBI list is what OBI itself checks at start. If a runtime confines the container so that a listed capability does not take effect, use the privileged overlay.

## Request Keys on eBPF spans

A Hunt Step sends `traceparent` and `baggage` (`hunt.scenario`, `hunt.step`; H6). What survives with a zero-code Sensor:

- **OBI reads, but does not forward, `baggage`.** It records the incoming request's `baggage` header ([`config/obi.yaml`](../deploy/kubernetes/config/obi.yaml): `track_request_headers` plus an `include` rule for that one header; no other header is stored), and the Collector sidecar parses `hunt.scenario` and `hunt.step` out of it into span attributes plus `stalker.request_key=hunt.scenario=..,hunt.step=..`, the same shape the Node and Rust Sensors use. The raw header is not stored.
- **Only the span whose request carried the header has the Request Key.** OBI injects `traceparent` into the product's outgoing calls (`ebpf.context_propagation: headers`) but not `baggage`, and the product does not forward it. So the downstream spans (the SQL call, the call to the next service) share the trace id but have no `hunt.*` attributes. Hunt finds all spans of a Step by taking the `trace_id` of the spans with that Request Key, then every span with that trace id.
- A request with only one of `hunt.scenario`/`hunt.step` gets that attribute but no `stalker.request_key`.
- `service.name`, `k8s.namespace.name`, `k8s.pod.name`, `k8s.node.name` are copied from the OTLP resource onto each span because rat does not keep the resource.

```sql
-- every span of the Step (rat's Quack read-back, see rat.md)
SELECT * FROM rat.main.otel_spans WHERE trace_id IN (
  SELECT trace_id FROM rat.main.otel_spans
  WHERE json_extract_string(payload::JSON, '$.attributes') LIKE '%hunt.scenario%');
```

## Profiles in rat

The profiler exports the OTLP **profiles** signal (alpha, `service.profilesSupport` feature gate). The Collector's `otlp_http` exporter sends it as JSON to `<endpoint>/v1development/profiles`; rat's adapter (`collector/src/otlp_profiles.ts` in `analytics`, documented in its `docs/signals.md`) writes one `profile_samples` row per distinct stack. What to know when reading them:

- Frames are leaf first. Interpreted and Go frames carry function names; **native code is not symbolized by the profiler** (no debug info is read), so a Rust or C frame is `<binary>+0x<address>`. Symbolize offline against the build's symbols.
- `service` is `service.name` if present, else the Deployment/StatefulSet/DaemonSet name (added by the `k8s_attributes` processor), else the executable name. On a plain host it is the executable name.
- There is no Request Key on profile rows: the profiler samples the node, not requests. `trace_id` is set only when the profiler could read a span context for the sample, which needs OBI to publish it (`ebpf.populate_trace_context: true`, a cost on Node.js) and a profiler that reads OBI's pinned map. That link was not verified, is not enabled in this config, and `trace_id` is expected to be empty. Relate profiles to a Step by service and time window.
- The profiler sends one request per 10 s per node (`reporter_interval`), unbatched. rat accepts up to 16 MiB for profile routes (32 KiB elsewhere).

## Run locally, without Kubernetes

```console
$ scripts/ebpf-local.sh fetch       # pinned, sha256-checked binaries into .stalker/bin (linux/amd64)
$ scripts/ebpf-local.sh check       # configs validated by the real binaries + kernel prerequisites
$ sudo -E STALKER_TARGET_PORT=4100 scripts/ebpf-local.sh up      # needs root
$ scripts/ebpf-local.sh status
$ scripts/ebpf-local.sh down
```

`up` starts the Collector, OBI (instrumenting whichever process listens on `STALKER_TARGET_PORT`, or the executables matching `STALKER_TARGET_EXE`) and the profiler, all against rat at `STALKER_ENDPOINT` (default `http://127.0.0.1:7410`). `STALKER_ONLY=obi|profiler` starts one. Logs and pids are under `.stalker/run/`. It refuses to run unprivileged and prints the `sudo` command; `fetch` and `check` need no privileges.

With the stack profile, start `pot up hunt` first so rat is on `:7410`. Note that Jetlag-wrapped and Decoy-proxied processes are still plain processes to eBPF.

## What was verified, and what was not

Verified on this machine (kernel 7.3.5 without BTF, `unprivileged_bpf_disabled=2`, no root, no cluster):

- `kubectl kustomize deploy/kubernetes` and `deploy/kubernetes-privileged` render; all 13 resources pass `kubeconform -strict`; `npm run test:ebpf` asserts the privileges, images and ConfigMap wiring.
- The Collector config is accepted by the real `otelcol-k8s` 0.166.0 (`validate`); the profiler configs (Kubernetes and local) by the real `otelcol-ebpf-profiler` 0.166.0 with the feature gate.
- OBI configs load in the real OBI v1.0.0 and pass OBI's own JSON schema in strict mode (`check-jsonschema --schemafile` on `devdocs/config/config-schema.json` with `additionalProperties: false`, which also catches typos that OBI's own loader ignores).
- **Real Collector to real rat**, with OBI-shaped spans (header as a string array): Request Key, `service.name` and pod attributes arrive as stored rows (`npm run test:ebpf:rat`).
- **Profiles**: the rat adapter is tested with a payload produced by the Collector's own pprofile JSON marshaler, the encoder the exporter uses (analytics `collector/tests/otlp_profiles.test.ts`, and from here `npm run test:ebpf:rat`).
- Unprivileged runs fail the way the docs say: the profiler stops with the kallsyms error above, OBI with `kernel does not support BTF (CONFIG_DEBUG_INFO_BTF)` (this kernel has none, so OBI would not start here even as root).

**Not verified: the eBPF runtime itself.** Nothing here has loaded an eBPF program, so these are untested: that OBI discovers and instruments a real product, what the `http.request.header.baggage` attribute looks like in real OBI output (handled as a string array or a string), `traceparent` propagation between two services, real profiler output (native frames, linking to traces), the capability lists on a real runtime, the `k8s_attributes` container-id association in the profiler pipeline, and the pods themselves on a cluster. Run `scripts/ebpf-local.sh check` first on the target machine, then `up` as root; ask for a node with a BTF kernel (5.17+ for header propagation) and root.

OBI-to-Collector uses OTLP protobuf, which the real OBI would send; the tests post JSON to the Collector's receiver, which decodes to the same data model.
