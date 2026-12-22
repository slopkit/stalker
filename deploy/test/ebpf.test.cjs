'use strict';

// Checks for the eBPF Sensors (S4) that need no root and no cluster:
//   * the kustomize base renders with the privileges and wiring docs/ebpf.md promises;
//   * every config is accepted by the real binaries (needs `scripts/ebpf-local.sh fetch`);
//   * the Collector sidecar turns OBI-shaped spans into rat rows with the Request Key
//     (real Collector + real rat, opt in with STALKER_TEST_RAT=1);
//   * a profile payload shaped like the profiler's reaches profile_samples (same opt-in).
// eBPF itself runs in `nix build .#kubernetes-test`, on a cluster in a VM.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const BIN = process.env.STALKER_BIN_DIR ?? path.join(ROOT, '.stalker/bin');
const OTELCOL = process.env.STALKER_OTELCOL_BIN ?? path.join(BIN, 'otelcol-k8s');
const PROFILER = process.env.STALKER_PROFILER_BIN ?? path.join(BIN, 'otelcol-ebpf-profiler');
const RAT_DIR = process.env.RAT_DIR ?? path.resolve(ROOT, '../analytics');
const COLLECTOR_CFG = path.join(ROOT, 'deploy/kubernetes/config/obi-collector.yaml');
const rat = process.env.STALKER_TEST_RAT === '1';
const have = (f) => fs.existsSync(f);
const kubectl = spawnSync('kubectl', ['version', '--client'], { encoding: 'utf8' }).status === 0;

test('kustomize base renders both DaemonSets with the documented privileges', { skip: !kubectl }, () => {
  const r = spawnSync('kubectl', ['kustomize', path.join(ROOT, 'deploy/kubernetes')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout;
  const docs = out.split(/^---$/m);
  const ds = (name) => docs.find((d) => /kind: DaemonSet/.test(d) && new RegExp(`^  name: ${name}$`, 'm').test(d));
  const obi = ds('stalker-obi');
  const prof = ds('stalker-profiler');
  assert.ok(obi && prof, 'both DaemonSets rendered');
  for (const d of [obi, prof]) assert.match(d, /hostPID: true/);
  for (const cap of ['BPF', 'PERFMON', 'NET_ADMIN', 'DAC_READ_SEARCH', 'CHECKPOINT_RESTORE', 'SYS_PTRACE'])
    assert.match(obi, new RegExp(`- ${cap}\\b`), `obi has CAP_${cap}`);
  for (const cap of ['BPF', 'PERFMON', 'SYS_ADMIN', 'DAC_READ_SEARCH', 'SYS_PTRACE'])
    assert.match(prof, new RegExp(`- ${cap}\\b`), `profiler has CAP_${cap}`);
  assert.match(obi, /image: otel\/ebpf-instrument:v\d+\.\d+\.\d+/);
  assert.match(obi, /image: otel\/opentelemetry-collector-k8s:\d+\.\d+\.\d+/);
  assert.match(prof, /--feature-gates=\+service\.profilesSupport/);
  assert.match(prof, /image: otel\/opentelemetry-collector-ebpf-profiler:\d+\.\d+\.\d+/);
  // Every ConfigMap the pods mount is generated under the (hashed) name they reference.
  const names = new Set([...out.matchAll(/^kind: ConfigMap\nmetadata:\n  name: (\S+)/gm)].map((m) => m[1]));
  for (const ref of out.matchAll(/(?:configMapRef|configMap): \{?\s*(?:\n\s+)?name: (\S+?)\}?$/gm)) assert.ok(names.has(ref[1]), `ConfigMap ${ref[1]} exists`);
  assert.doesNotMatch(out, /privileged: true/, 'the base does not run privileged');
});

test('the privileged overlay turns privileged on for both agents', { skip: !kubectl }, () => {
  const r = spawnSync('kubectl', ['kustomize', path.join(ROOT, 'deploy/kubernetes-privileged')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal((r.stdout.match(/privileged: true/g) ?? []).length, 2);
});

test('the real Collector and profiler accept their configs', { skip: !(have(OTELCOL) && have(PROFILER)) }, () => {
  let r = spawnSync(OTELCOL, ['validate', `--config=${COLLECTOR_CFG}`], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  r = spawnSync(PROFILER, ['validate', '--feature-gates=+service.profilesSupport', `--config=${path.join(ROOT, 'deploy/local/profiler.yaml')}`], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  r = spawnSync(PROFILER, ['validate', '--feature-gates=+service.profilesSupport', `--config=${path.join(ROOT, 'deploy/kubernetes/config/profiler.yaml')}`], { encoding: 'utf8', env: { ...process.env, KUBE_NODE_NAME: 'node-1' } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

function freePort() {
  return new Promise((res) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

async function startRat() {
  const http = await freePort();
  const quack = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stalker-ebpf-rat-'));
  const child = spawn('bash', ['scripts/with-libstdcxx', 'bun', 'run', 'collector/src/main.ts'], {
    cwd: RAT_DIR,
    env: { ...process.env, COLLECTOR_HTTP_PORT: String(http), COLLECTOR_DUCKDB_PATH: path.join(dir, 'collector.duckdb'), COLLECTOR_QUACK_URI: `quack:127.0.0.1:${quack}`, COLLECTOR_QUACK_TOKENS: 'local:test-token' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (c) => (log += c));
  child.stderr.on('data', (c) => (log += c));
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    try {
      // rat is healthy before its database is open, and answers 503 on its OTLP routes until then.
      const empty = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"resourceSpans":[]}' };
      up = (await fetch(`http://127.0.0.1:${http}/v1/traces`, empty)).ok;
    } catch {}
    if (!up) {
      if (child.exitCode !== null) throw new Error(`rat exited\n${log}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  assert.ok(up, `rat did not come up\n${log}`);
  return {
    url: `http://127.0.0.1:${http}`,
    async query(sql) {
      const { DuckDBInstance } = require('@duckdb/node-api');
      const db = await DuckDBInstance.create(':memory:');
      const c = await db.connect();
      await c.run('INSTALL quack; LOAD quack');
      await c.run(`ATTACH 'quack:127.0.0.1:${quack}' AS rat (TOKEN 'test-token', READ_ONLY)`);
      const rows = (await c.runAndReadAll(sql)).getRowObjectsJson();
      c.closeSync();
      return rows;
    },
    stop: () => new Promise((r) => (child.once('exit', r), child.kill('SIGTERM'))),
  };
}

const T1 = '0af7651916cd43dd8448eb211c80319c';
const OBI_SPANS = {
  resourceSpans: [
    {
      resource: { attributes: [{ key: 'service.name', value: { stringValue: 'hunt-demo-api' } }, { key: 'k8s.pod.name', value: { stringValue: 'api-7d9' } }, { key: 'k8s.namespace.name', value: { stringValue: 'hunt' } }] },
      scopeSpans: [
        {
          scope: { name: 'go.opentelemetry.io/obi' },
          spans: [
            // What OBI emits for a request that carried `baggage`: the header is a string array attribute.
            { traceId: T1, spanId: 'b7ad6b7169203331', name: 'POST /api/upgrade', kind: 2, startTimeUnixNano: '1790000000000000000', endTimeUnixNano: '1790000000050000000', attributes: [{ key: 'http.request.method', value: { stringValue: 'POST' } }, { key: 'http.request.header.baggage', value: { arrayValue: { values: [{ stringValue: 'userId=7, hunt.scenario=upgrade,hunt.step=2;prop=1' }] } } }] },
            // A downstream call in the same trace: no baggage header reaches it (OBI propagates traceparent only).
            { traceId: T1, spanId: '00f067aa0ba902b7', parentSpanId: 'b7ad6b7169203331', name: 'SELECT', kind: 3, startTimeUnixNano: '1790000000010000000', endTimeUnixNano: '1790000000020000000', attributes: [{ key: 'db.system.name', value: { stringValue: 'postgresql' } }] },
            // A request without a Request Key, and one with only a scenario.
            { traceId: '1af7651916cd43dd8448eb211c80319d', spanId: 'c7ad6b7169203332', name: 'GET /health', kind: 2, startTimeUnixNano: '1790000001000000000', endTimeUnixNano: '1790000001010000000', attributes: [{ key: 'http.request.header.baggage', value: { arrayValue: { values: [{ stringValue: 'foo=bar' }] } } }] },
            { traceId: '2af7651916cd43dd8448eb211c80319e', spanId: 'd7ad6b7169203333', name: 'GET /x', kind: 2, startTimeUnixNano: '1790000002000000000', endTimeUnixNano: '1790000002010000000', attributes: [{ key: 'http.request.header.baggage', value: { stringValue: 'hunt.scenario=only' } }] },
          ],
        },
      ],
    },
  ],
};

test('real Collector + real rat: OBI-shaped spans arrive with the Request Key and service', { skip: !(rat && have(OTELCOL)), timeout: 240000 }, async () => {
  const r = await startRat();
  const port = await freePort();
  const cfg = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'stalker-ebpf-col-')), 'c.yaml');
  fs.writeFileSync(cfg, fs.readFileSync(COLLECTOR_CFG, 'utf8').replace('endpoint: 127.0.0.1:4318', `endpoint: 127.0.0.1:${port}`).replace('endpoint: 127.0.0.1:13133', `endpoint: 127.0.0.1:${await freePort()}`));
  const col = spawn(OTELCOL, [`--config=${cfg}`], { env: { ...process.env, STALKER_ENDPOINT: r.url }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  col.stderr.on('data', (c) => (log += c));
  try {
    for (let i = 0; i < 50 && col.exitCode === null; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/v1/traces`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ resourceSpans: [] }) });
        if (res.ok) break;
      } catch {}
      await new Promise((x) => setTimeout(x, 200));
    }
    assert.equal(col.exitCode, null, `collector exited\n${log}`);
    const res = await fetch(`http://127.0.0.1:${port}/v1/traces`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(OBI_SPANS) });
    assert.equal(res.status, 200, log);
    let rows = [];
    for (let i = 0; i < 40 && rows.length < 4; i++) {
      await new Promise((x) => setTimeout(x, 500));
      rows = await r.query('SELECT trace_id, span_id, payload::JSON AS p FROM rat.main.otel_spans');
    }
    assert.equal(rows.length, 4, `4 spans stored\n${log.slice(-1500)}`);
    const attrs = (spanId) => {
      const s = JSON.parse(rows.find((x) => x.span_id === spanId).p);
      return Object.fromEntries(s.attributes.map((a) => [a.key, a.value.stringValue ?? a.value.arrayValue]));
    };
    const root = attrs('b7ad6b7169203331');
    assert.equal(root['hunt.scenario'], 'upgrade');
    assert.equal(root['hunt.step'], '2');
    assert.equal(root['stalker.request_key'], 'hunt.scenario=upgrade,hunt.step=2');
    assert.equal(root['service.name'], 'hunt-demo-api');
    assert.equal(root['k8s.pod.name'], 'api-7d9');
    assert.equal(root['http.request.header.baggage'], undefined, 'raw header is not stored');
    const child = attrs('00f067aa0ba902b7');
    assert.equal(child['hunt.scenario'], undefined, 'a span whose request had no baggage has no Request Key; join on trace_id');
    assert.equal(child['service.name'], 'hunt-demo-api');
    assert.equal(attrs('c7ad6b7169203332')['hunt.scenario'], undefined);
    const partial = attrs('d7ad6b7169203333');
    assert.equal(partial['hunt.scenario'], 'only');
    assert.equal(partial['stalker.request_key'], undefined, 'no half Request Key');
  } finally {
    col.kill('SIGTERM');
    await r.stop();
  }
});

test('real rat: a profiler-shaped OTLP profiles request lands in profile_samples', { skip: !rat, timeout: 180000 }, async () => {
  const fixture = path.join(RAT_DIR, 'collector/tests/fixtures/otlp-profiles.json');
  assert.ok(have(fixture), `${fixture} (from the analytics change for S4)`);
  const r = await startRat();
  try {
    // The Collector's otlphttp exporter posts here with encoding: json and compression: none.
    const res = await fetch(`${r.url}/v1development/profiles`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: fs.readFileSync(fixture) });
    assert.equal(res.status, 200);
    const rows = await r.query("SELECT service, trace_id, sample_type, value, frames::JSON AS frames FROM rat.main.profile_samples ORDER BY value DESC");
    assert.equal(rows.length, 3);
    assert.equal(rows[0].service, 'hunt-demo-api');
    assert.equal(rows[0].trace_id, T1);
    assert.deepEqual(JSON.parse(rows[0].frames), ['api+0x41a2f0', 'handle_request', 'main']);
  } finally {
    await r.stop();
  }
});

// STALKER_CLUSTER_SEEN=<seen.json>: what the Sensors sent on a real cluster (`nix build .#kubernetes-test`).
const captured = process.env.STALKER_CLUSTER_SEEN;
test('real rat: what the cluster test captured is stored', { skip: !(rat && captured), timeout: 180000 }, async () => {
  const r = await startRat();
  try {
    for (const { path: route, body } of JSON.parse(fs.readFileSync(captured, 'utf8'))) {
      const res = await fetch(r.url + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(res.status, 200, `${route}: ${await res.text()}`);
    }
    const spans = await r.query("SELECT DISTINCT json_extract_string(payload::JSON, '$.attributes') AS a FROM rat.main.otel_spans WHERE trace_id = '0af7651916cd43dd8448eb211c80319c'");
    for (const text of ['hunt.scenario=checkout,hunt.step=2', '"web"', '"api"', '"store"']) assert.ok(spans.some((s) => s.a.includes(text)), `a span has ${text}`);
    const profiles = await r.query("SELECT service, frames::JSON AS frames FROM rat.main.profile_samples WHERE service IN ('web', 'api')");
    const has = (service, frame) => profiles.some((p) => p.service === service && p.frames.includes(frame));
    assert.ok(has('web', 'burnNode'), 'the Node function, under its Deployment');
    assert.ok(has('api', 'main.burnGo'), 'the Go function, under its Deployment');
  } finally {
    await r.stop();
  }
});
