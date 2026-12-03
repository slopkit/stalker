#!/usr/bin/env bash
# Run the eBPF Sensors (OBI spans, the eBPF profiler) as plain processes against a local rat,
# for development without Kubernetes. See docs/ebpf.md.
#
#   scripts/ebpf-local.sh fetch    download pinned, checksummed binaries into .stalker/bin (linux/amd64)
#   scripts/ebpf-local.sh check    validate every config with the real binaries; report kernel prerequisites
#   scripts/ebpf-local.sh up       start Collector + OBI + profiler (needs root, see below)
#   scripts/ebpf-local.sh status | down
#
# `up` loads eBPF programs, which needs CAP_BPF/CAP_PERFMON/CAP_SYS_ADMIN: run it as root,
#   sudo -E scripts/ebpf-local.sh up
# Everything else runs as a normal user.
#
# Environment
#   STALKER_ENDPOINT      rat base URL (default http://127.0.0.1:7410)
#   STALKER_WRITE_KEY     rat write key, when rat has COLLECTOR_WRITE_KEYS
#   STALKER_TARGET_PORT   OBI instruments the process that listens on this port
#   STALKER_TARGET_EXE    ...or the executables matching this glob (e.g. '*/api'); one of the two is required for OBI
#   STALKER_ONLY          `obi` or `profiler` to start just one of them
#   STALKER_OBI_BIN, STALKER_OTELCOL_BIN, STALKER_PROFILER_BIN   use these binaries instead of .stalker/bin
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STATE="${STALKER_STATE_DIR:-$ROOT/.stalker}"
BIN="$STATE/bin"
RUN="$STATE/run"
CFG_COLLECTOR="$ROOT/deploy/kubernetes/config/obi-collector.yaml"
CFG_OBI="$ROOT/deploy/local/obi.yaml"
CFG_PROFILER="$ROOT/deploy/local/profiler.yaml"

OBI_VERSION=1.0.0
OTELCOL_VERSION=0.166.0
OBI_SHA256_AMD64=962a7f05245ccfec0c1c54c4d3671fa22cd497d807e78fc23eddffbe5593a10f
OTELCOL_K8S_SHA256_AMD64=e07a857b3e6db1d08c909741e28db7f2e3e0657736e30c67e31432d8d535f508
PROFILER_SHA256_AMD64=d0f999c721d8a3bc8a6f20f822c510fca8cfc40231f497dd09d7d65b7c470bd6

OBI_BIN="${STALKER_OBI_BIN:-$BIN/obi}"
OTELCOL_BIN="${STALKER_OTELCOL_BIN:-$BIN/otelcol-k8s}"
PROFILER_BIN="${STALKER_PROFILER_BIN:-$BIN/otelcol-ebpf-profiler}"

export STALKER_ENDPOINT="${STALKER_ENDPOINT:-http://127.0.0.1:7410}"
if [ -n "${STALKER_WRITE_KEY:-}" ]; then
  STALKER_RAT_BASIC="$(printf '%s:' "$STALKER_WRITE_KEY" | base64 -w0)"
  export STALKER_RAT_BASIC
fi

die() { echo "ebpf-local: $*" >&2; exit 1; }

fetch_one() { # url sha256 archive-member dest
  local url="$1" sha="$2" member="$3" dest="$4" tmp
  [ -x "$dest" ] && { echo "have $dest"; return; }
  [ "$(uname -m)" = x86_64 ] || die "fetch pins linux/amd64 checksums; on $(uname -m) set STALKER_OBI_BIN, STALKER_OTELCOL_BIN and STALKER_PROFILER_BIN"
  tmp="$(mktemp -d)"
  echo "downloading $url"
  curl -fsSL -o "$tmp/a.tgz" "$url"
  echo "$sha  $tmp/a.tgz" | sha256sum -c - >/dev/null || die "checksum mismatch for $url"
  tar -xzf "$tmp/a.tgz" -C "$tmp" "$member"
  mkdir -p "$(dirname "$dest")"
  install -m 755 "$tmp/$member" "$dest"
  rm -rf "$tmp"
}

cmd_fetch() {
  local gh=https://github.com/open-telemetry
  fetch_one "$gh/opentelemetry-ebpf-instrumentation/releases/download/v$OBI_VERSION/obi-v$OBI_VERSION-linux-amd64.tar.gz" "$OBI_SHA256_AMD64" obi "$BIN/obi"
  fetch_one "$gh/opentelemetry-collector-releases/releases/download/v$OTELCOL_VERSION/otelcol-k8s_${OTELCOL_VERSION}_linux_amd64.tar.gz" "$OTELCOL_K8S_SHA256_AMD64" otelcol-k8s "$BIN/otelcol-k8s"
  fetch_one "$gh/opentelemetry-collector-releases/releases/download/v$OTELCOL_VERSION/otelcol-ebpf-profiler_${OTELCOL_VERSION}_linux_amd64.tar.gz" "$PROFILER_SHA256_AMD64" otelcol-ebpf-profiler "$BIN/otelcol-ebpf-profiler"
}

need_bin() { [ -x "$1" ] || die "$1 not found; run: scripts/ebpf-local.sh fetch"; }

cmd_check() {
  need_bin "$OTELCOL_BIN"; need_bin "$PROFILER_BIN"
  echo "== Collector config (spans: Request Key parsing, JSON to rat)"
  "$OTELCOL_BIN" validate --config="$CFG_COLLECTOR" && echo ok
  echo "== profiler config (OTLP profiles as JSON to rat)"
  "$PROFILER_BIN" validate --feature-gates=+service.profilesSupport --config="$CFG_PROFILER" && echo ok
  echo "== kernel prerequisites for the eBPF part"
  echo "kernel:                       $(uname -r) (OBI needs 5.8+; context propagation 5.17+; profiler 5.10+)"
  if [ -e /sys/kernel/btf/vmlinux ]; then echo "BTF (CONFIG_DEBUG_INFO_BTF):  present"; else echo "BTF (CONFIG_DEBUG_INFO_BTF):  MISSING, OBI will not start"; fi
  echo "unprivileged_bpf_disabled:    $(cat /proc/sys/kernel/unprivileged_bpf_disabled 2>/dev/null || echo ?) (1 or 2 = eBPF needs CAP_BPF)"
  echo "perf_event_paranoid:          $(cat /proc/sys/kernel/perf_event_paranoid 2>/dev/null || echo ?) (>1 needs CAP_SYS_ADMIN or OBI's tracefs fallback)"
  echo "kptr_restrict:                $(cat /proc/sys/kernel/kptr_restrict 2>/dev/null || echo ?) (>0 needs CAP_SYSLOG for kernel symbols)"
  echo "running as uid:               $(id -u) ($([ "$(id -u)" = 0 ] && echo root || echo 'not root: `up` will refuse'))"
}

start() { # name log cmd...
  local name="$1" log="$RUN/$1.log"; shift
  nohup "$@" >"$log" 2>&1 &
  echo $! >"$RUN/$name.pid"
  echo "started $name (pid $!), log $log"
}

cmd_up() {
  [ "$(id -u)" = 0 ] || die "eBPF needs root (CAP_BPF, CAP_PERFMON, CAP_SYS_ADMIN). Run: sudo -E $0 up"
  mkdir -p "$RUN"
  local only="${STALKER_ONLY:-}"
  if [ "$only" != profiler ]; then
    need_bin "$OBI_BIN"; need_bin "$OTELCOL_BIN"
    [ -n "${STALKER_TARGET_PORT:-}${STALKER_TARGET_EXE:-}" ] || die "set STALKER_TARGET_PORT=<port> or STALKER_TARGET_EXE='<glob>' so OBI knows what to instrument"
    start collector "$OTELCOL_BIN" --config="$CFG_COLLECTOR"
    local obi_env=(OTEL_EBPF_ENFORCE_SYS_CAPS=true)
    [ -n "${STALKER_TARGET_PORT:-}" ] && obi_env+=("OTEL_EBPF_OPEN_PORT=$STALKER_TARGET_PORT")
    [ -n "${STALKER_TARGET_EXE:-}" ] && obi_env+=("OTEL_EBPF_AUTO_TARGET_EXE=$STALKER_TARGET_EXE")
    start obi env "${obi_env[@]}" "$OBI_BIN" -config "$CFG_OBI"
  fi
  if [ "$only" != obi ]; then
    need_bin "$PROFILER_BIN"
    start profiler "$PROFILER_BIN" --feature-gates=+service.profilesSupport --config="$CFG_PROFILER"
  fi
  sleep 2
  cmd_status
}

cmd_status() {
  local any=0 f
  for f in collector obi profiler; do
    [ -f "$RUN/$f.pid" ] || continue
    any=1
    if kill -0 "$(cat "$RUN/$f.pid")" 2>/dev/null; then echo "$f: running (pid $(cat "$RUN/$f.pid"))"
    else echo "$f: exited; last log lines:"; tail -n 5 "$RUN/$f.log" | cut -c1-300 | sed 's/^/    /'; fi
  done
  [ "$any" = 1 ] || echo "nothing started (state in $RUN)"
}

cmd_down() {
  local f
  for f in profiler obi collector; do
    [ -f "$RUN/$f.pid" ] || continue
    kill "$(cat "$RUN/$f.pid")" 2>/dev/null && echo "stopped $f" || true
    rm -f "$RUN/$f.pid"
  done
}

case "${1:-}" in
  fetch) cmd_fetch ;;
  check) cmd_check ;;
  up) cmd_up ;;
  status) cmd_status ;;
  down) cmd_down ;;
  *) sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
