#!/usr/bin/env bash
# End to end: rat (from the analytics checkout) + the example service built with
# -C instrument-coverage. Run inside `devenv shell` from the stalker repo root:
#   packages/rust/test/e2e.sh
# ANALYTICS_DIR defaults to ../analytics (the pot thread layout).
set -euo pipefail
root="$(cd "$(dirname "$0")/../../.." && pwd)"
analytics="${ANALYTICS_DIR:-$root/../analytics}"
work="$(mktemp -d)"
rat_port="${RAT_PORT:-7519}"
app_port="${APP_PORT:-8097}"
pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; wait 2>/dev/null || true; rm -rf "$work"; }
trap cleanup EXIT

(cd "$root/examples/rust-server" && "$root/packages/rust/scripts/stalker-rust-build" >/dev/null)
bin="$root/examples/rust-server/target/coverage/debug/stalker-rust-example"

(cd "$analytics" && COLLECTOR_HTTP_PORT=$rat_port COLLECTOR_DUCKDB_PATH="$work/rat.duckdb" \
  COLLECTOR_QUACK_URI=quack:127.0.0.1:$((rat_port + 100)) \
  exec bash scripts/with-libstdcxx bun run collector/src/main.ts) >"$work/rat.log" 2>&1 &
pids+=($!)
# While its database opens, rat is healthy, says `starting` and refuses data.
for _ in $(seq 50); do [ "$(curl -sf "localhost:$rat_port/health")" = ok ] && break; sleep 0.2; done

app() { # [VARIABLE=value...]: the example, on $app_port
  (cd "$work" && exec env STALKER_COVERAGE=1 STALKER_ENDPOINT="http://127.0.0.1:$rat_port" PORT="$app_port" "$@" "$bin") >>"$work/app.log" 2>&1 &
  app=$!
  pids+=("$app")
  for _ in $(seq 50); do curl -sf "localhost:$app_port/health" >/dev/null && break; sleep 0.2; done
}
app

curl -sf -H 'traceparent: 00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' \
  -H 'baggage: hunt.scenario=signup,hunt.step=1' "localhost:$app_port/path-a" >/dev/null
curl -sf -H 'baggage: hunt.scenario=signup,hunt.step=2' "localhost:$app_port/path-b" >/dev/null

q() { curl -sf "localhost:$rat_port/v1/coverage?$1" | jq -r '[.files[].functions[].name] | join("\n")'; }
step1="$(q 'scenario=signup&step=1')"
step2="$(q 'scenario=signup&step=2')"
bytrace="$(q 'trace_id=0af7651916cd43dd8448eb211c80319c')"

fail() { echo "FAIL: $1" >&2; echo "--- app.log"; cat "$work/app.log"; exit 1; }
grep -q 'only_in_a' <<<"$step1" || fail "step 1 missing only_in_a"
grep -q 'only_in_b' <<<"$step1" && fail "step 1 has only_in_b"
grep -q 'only_in_b' <<<"$step2" || fail "step 2 missing only_in_b"
grep -q 'only_in_a' <<<"$step2" && fail "step 2 has only_in_a"
grep -q 'only_in_a' <<<"$bytrace" || fail "trace id lookup missing only_in_a"
# Concurrent keyed requests are serialized by the layer, so they must not mix.
cpids=()
for i in 1 2 3 4 5 6 7 8; do
  route=path-a; [ $((i % 2)) -eq 0 ] && route=path-b
  curl -sf -H "baggage: hunt.scenario=conc,hunt.step=$i" "localhost:$app_port/$route" >/dev/null &
  cpids+=($!)
done
wait "${cpids[@]}"
for i in 1 2 3 4 5 6 7 8; do
  got="$(q "scenario=conc&step=$i")"
  if [ $((i % 2)) -eq 0 ]; then want=only_in_b; other=only_in_a; else want=only_in_a; other=only_in_b; fi
  grep -q "$want" <<<"$got" || fail "concurrent step $i missing $want"
  grep -q "$other" <<<"$got" && fail "concurrent step $i has $other"
done
echo "ok: 8 concurrent keyed requests did not mix"
echo "ok: per-Request-Key Function Coverage in rat (step 1: $(wc -l <<<"$step1") functions, step 2: $(wc -l <<<"$step2"))"

# STALKER_COVERAGE_BACKGROUND=1: what a request leaves running belongs to its Scenario.
kill "$app"; wait "$app" 2>/dev/null || true
app STALKER_COVERAGE_BACKGROUND=1 STALKER_COVERAGE_KEYS=hunt.scenario STALKER_COVERAGE_IDLE_MS=60000
curl -sf -H 'baggage: hunt.scenario=bg-a,hunt.step=1' "localhost:$app_port/later" >/dev/null
sleep 0.5
curl -sf -H 'baggage: hunt.scenario=bg-b,hunt.step=1' "localhost:$app_port/path-b" >/dev/null
curl -sf -H 'baggage: stalker.flush=1' "localhost:$app_port/health" >/dev/null
a="$(q 'request_key=hunt.scenario%3Dbg-a')"
b="$(q 'scenario=bg-b')"
startup="$(q 'request_key=stalker.window%3Dstartup')"
grep -q 'after_response' <<<"$a" || fail "background work missing from its Scenario"
grep -q 'only_in_b' <<<"$a" && fail "Scenario bg-a has only_in_b"
grep -q 'only_in_b' <<<"$b" || fail "Scenario bg-b missing only_in_b"
grep -q 'after_response' <<<"$b" && fail "Scenario bg-b has the background work of bg-a"
grep -q 'main' <<<"$startup" || fail "startup window missing main"
echo "ok: background work is filed under the Scenario that was current, and startup apart"
