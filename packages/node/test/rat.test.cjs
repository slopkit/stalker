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
      up = (await fetch(`http://127.0.0.1:${http}/health`)).ok;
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
      const rows = await rat.query(
        `SELECT payload::JSON AS p FROM rat.main.otel_logs
         WHERE json_extract_string(payload::JSON, '$.body.stringValue') LIKE '{"functions"%'
           AND list_contains(
             list_transform(from_json(json_extract(payload::JSON, '$.attributes'), '["JSON"]'),
               a -> json_extract_string(a, '$.key') || '=' || json_extract_string(a, '$.value.stringValue')),
             'service.name=cov-${kind}')`,
      );
      const records = rows.map((r) => JSON.parse(r.p));
      const examples = records.filter((p) => p.attributes.some((a) => a.key === 'code.filepath' && /examples/.test(a.value.stringValue)));
      assert.ok(examples.length >= 1, `${kind}: a coverage record for the example server`);
      const a = Object.fromEntries(examples[0].attributes.map((x) => [x.key, x.value.stringValue ?? x.value.boolValue]));
      assert.equal(a['stalker.signal'], 'function_coverage');
      assert.equal(a['stalker.request_key'], 'hunt.scenario=signup,hunt.step=5');
      assert.equal(a['hunt.step'], '5');
      const fns = JSON.parse(examples[0].body.stringValue).functions.map((f) => f.name);
      if (kind !== 'bun') assert.ok(fns.includes('onlyInA'), `${kind}: onlyInA is in the record (saw ${fns})`);
    }
  } finally {
    await rat.stop();
  }
});
