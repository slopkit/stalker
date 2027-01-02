'use strict';

// Runs the same scenario against the real rat collector. Opt in with STALKER_TEST_RAT=1.
// rat is started from the analytics checkout (RAT_DIR, default ../analytics in the stack)
// on random ports with a temporary DuckDB. Reading the data back goes through Quack,
// which DuckDB installs from its extension repository on first use (needs network once).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ROOT, startServer, get, freePort, hasBun } = require('./helpers.cjs');

const RAT_DIR = process.env.RAT_DIR ?? path.resolve(ROOT, '../analytics');
const enabled = process.env.STALKER_TEST_RAT === '1';

const TRACE_PREFIX = '0af7651916cd43dd8448eb211c80319';
const INCOMING = { baggage: 'hunt.scenario=signup,hunt.step=3' };

async function startRat() {
  const http = await freePort();
  const quack = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stalker-rat-'));
  const child = spawn('bash', ['scripts/with-libstdcxx', 'bun', 'run', 'collector/src/main.ts'], {
    cwd: RAT_DIR,
    env: {
      ...process.env,
      COLLECTOR_HTTP_PORT: String(http),
      COLLECTOR_DUCKDB_PATH: path.join(dir, 'collector.duckdb'),
      COLLECTOR_QUACK_URI: `quack:127.0.0.1:${quack}`,
      COLLECTOR_QUACK_TOKENS: 'local:test-token',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (c) => (log += c));
  child.stderr.on('data', (c) => (log += c));
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    try {
      // While its database opens, rat is healthy, says `starting` and refuses data.
      up = (await (await fetch(`http://127.0.0.1:${http}/health`)).text()) === 'ok';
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

const kinds = ['node-cjs', 'node-esm', ...(hasBun() ? ['bun'] : [])];

test('real rat: spans and logs from every runtime are stored with baggage attributes', { skip: !enabled, timeout: 180000 }, async () => {
  const rat = await startRat();
  try {
    for (const [i, kind] of kinds.entries()) {
      const server = await startServer(kind, { STALKER_ENDPOINT: rat.url });
      try {
        const res = await get(server.port, '/work', {
          ...INCOMING,
          traceparent: `00-${TRACE_PREFIX}${i}-b7ad6b7169203331-01`,
        });
        assert.equal(res.status, 200);
      } finally {
        await server.stop();
      }
    }
    for (const [i, kind] of kinds.entries()) {
      const traceId = `${TRACE_PREFIX}${i}`;
      const spans = await rat.query(
        `SELECT payload::JSON AS p FROM rat.main.otel_spans WHERE trace_id = '${traceId}' ORDER BY start_time`,
      );
      const parsed = spans.map((r) => JSON.parse(r.p));
      assert.equal(parsed.filter((s) => s.kind === 2).length, 2, `${kind}: server spans for /work and /echo`);
      assert.equal(parsed.filter((s) => s.kind === 3).length, 1, `${kind}: one client span`);
      for (const s of parsed) {
        const a = Object.fromEntries(s.attributes.map((x) => [x.key, x.value.stringValue]));
        assert.equal(a['hunt.scenario'], 'signup', `${kind}: ${s.name}`);
        assert.equal(a['hunt.step'], '3');
        assert.equal(a['service.name'], `example-${kind}`);
      }
      const logs = await rat.query(
        `SELECT payload::JSON AS p FROM rat.main.otel_logs WHERE json_extract_string(payload::JSON, '$.traceId') = '${traceId}'`,
      );
      assert.ok(logs.length >= 1, `${kind}: a log record filed under the trace`);
    }
  } finally {
    await rat.stop();
  }
});

test('real rat: Function Coverage records are stored under their Request Key', { skip: !enabled, timeout: 180000 }, async () => {
  const rat = await startRat();
  try {
    for (const kind of kinds) {
      const server = await startServer(kind, { STALKER_ENDPOINT: rat.url, STALKER_COVERAGE: '1', OTEL_SERVICE_NAME: `cov-${kind}` });
      try {
        await get(server.port, '/path-a', { baggage: 'hunt.scenario=signup,hunt.step=5' });
      } finally {
        await server.stop(); // shutdown files the last Request Key
      }
    }
    for (const kind of kinds) {
      // R2: rat files these records in function_coverage, one row per function.
      const rows = await rat.query(
        `SELECT service, scenario, step, request_key, file, function_name, granularity
         FROM rat.main.function_coverage WHERE service = 'cov-${kind}' AND file LIKE '%examples%'`,
      );
      assert.ok(rows.length >= 1, `${kind}: a coverage row for the example server`);
      assert.equal(rows[0].request_key, 'hunt.scenario=signup,hunt.step=5');
      assert.equal(rows[0].scenario, 'signup');
      assert.equal(rows[0].step, '5');
      assert.ok(rows.every((r) => r.granularity === 'function'), `${kind}: per function`);
      assert.ok(rows.some((r) => r.function_name === 'onlyInA'), `${kind}: onlyInA is in the rows (saw ${rows.map((r) => r.function_name)})`);
    }
  } finally {
    await rat.stop();
  }
});

test('real rat: two Request Keys on a Bun server read back different function sets from GET /v1/coverage', { skip: !enabled || !hasBun(), timeout: 180000 }, async () => {
  const rat = await startRat();
  try {
    const server = await startServer('bun', { STALKER_ENDPOINT: rat.url, STALKER_COVERAGE: '1', OTEL_SERVICE_NAME: 'cov-bun-keys', STALKER_COVERAGE_KEYS: 'hunt.run,hunt.scenario,hunt.step' });
    try {
      await get(server.port, '/path-a', { baggage: 'hunt.run=r1,hunt.scenario=signup,hunt.step=1' });
      await get(server.port, '/path-b', { baggage: 'hunt.run=r1,hunt.scenario=signup,hunt.step=2' });
    } finally {
      await server.stop();
    }
    const read = async (step) => {
      const key = `hunt.run=r1,hunt.scenario=signup,hunt.step=${step}`;
      const res = await fetch(`${rat.url}/v1/coverage?request_key=${encodeURIComponent(key)}&service=cov-bun-keys`);
      assert.equal(res.status, 200);
      const { files } = await res.json();
      return files.filter((f) => /examples/.test(f.file));
    };
    const [one, two] = [await read(1), await read(2)];
    const names = (files) => new Set(files.flatMap((f) => f.functions.map((fn) => fn.name)));
    assert.ok(one.every((f) => f.granularity === 'function'));
    assert.ok(names(one).has('onlyInA') && !names(one).has('onlyInB'), `step 1: ${[...names(one)]}`);
    assert.ok(names(two).has('onlyInB') && !names(two).has('onlyInA'), `step 2: ${[...names(two)]}`);
    const a = one.flatMap((f) => f.functions).find((fn) => fn.name === 'onlyInA');
    assert.deepEqual([a.line, a.endLine, a.endColumn], [4, 6, 2]);
    assert.equal(a.count, 1);
  } finally {
    await rat.stop();
  }
});
