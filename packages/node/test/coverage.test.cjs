'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startReceiver, startServer, get, attr, hasBun } = require('./helpers.cjs');

const key = (step) => ({ baggage: `hunt.scenario=signup,hunt.step=${step}` });

/** Function Coverage records (log records) from the receiver, as {key, file, functions, attrs}. */
function coverage(receiver) {
  return receiver
    .logs()
    .filter((l) => attr(l, 'stalker.signal') === 'function_coverage')
    .map((l) => ({
      key: attr(l, 'stalker.request_key'),
      file: attr(l, 'code.filepath'),
      granularity: attr(l, 'stalker.coverage.granularity'),
      exact: attr(l, 'stalker.coverage.exact'),
      attrs: l,
      functions: JSON.parse(l.body.stringValue).functions,
    }));
}

const names = (records, k) =>
  new Set(records.filter((r) => r.key === k && /examples/.test(r.file)).flatMap((r) => r.functions.map((f) => f.name)));

for (const kind of ['node-cjs', 'node-esm']) {
  test(`${kind}: Function Coverage is filed under the Request Key of the requests that ran it`, async () => {
    const receiver = await startReceiver();
    const server = await startServer(kind, { STALKER_ENDPOINT: receiver.url, STALKER_COVERAGE: '1' });
    try {
      await get(server.port, '/path-a', key(1));
      await get(server.port, '/path-a', key(1));
      await get(server.port, '/path-b', key(2)); // key change: step 1 is filed now
    } finally {
      await server.stop(); // shutdown files step 2
    }
    try {
      const records = coverage(receiver);
      const step1 = 'hunt.scenario=signup,hunt.step=1';
      const step2 = 'hunt.scenario=signup,hunt.step=2';
      const a = names(records, step1);
      const b = names(records, step2);
      assert.ok(a.has('onlyInA'), `step 1 ran onlyInA (saw ${[...a]})`);
      assert.ok(!a.has('onlyInB'), 'step 1 did not run onlyInB');
      assert.ok(b.has('onlyInB'), `step 2 ran onlyInB (saw ${[...b]})`);
      assert.ok(!b.has('onlyInA'), 'step 2 did not run onlyInA');

      const fn = records.find((r) => r.key === step1 && /examples/.test(r.file)).functions.find((f) => f.name === 'onlyInA');
      assert.equal(fn.count, 2, 'called twice by the two step-1 requests');
      assert.ok(fn.line > 0 && fn.column > 0, 'has a source position');

      const rec = records.find((r) => r.key === step1);
      assert.equal(rec.granularity, 'function');
      assert.equal(rec.exact, true, 'requests ran one at a time');
      assert.equal(attr(rec.attrs, 'hunt.scenario'), 'signup');
      assert.equal(attr(rec.attrs, 'hunt.step'), '1');
      assert.equal(attr(rec.attrs, 'service.name'), `example-${kind}`);
      assert.ok(records.every((r) => !r.file.includes('/packages/node/src/')), "Stalker's own code is left out");
      assert.ok(records.every((r) => !r.file.includes('/node_modules/')), 'dependencies are left out');
    } finally {
      await receiver.stop();
    }
  });
}

test('an idle Isolated Process files the last step without a key change', async () => {
  const receiver = await startReceiver();
  const server = await startServer('node-cjs', {
    STALKER_ENDPOINT: receiver.url,
    STALKER_COVERAGE: '1',
    STALKER_COVERAGE_IDLE_MS: '300',
  });
  try {
    await get(server.port, '/path-a', key(7));
    await new Promise((r) => setTimeout(r, 1500)); // idle flush, then the log batch export
    assert.ok(names(coverage(receiver), 'hunt.scenario=signup,hunt.step=7').has('onlyInA'), 'filed before shutdown');
  } finally {
    await server.stop();
    await receiver.stop();
  }
});

test('overlapping requests of two keys are marked as not exact', async () => {
  const receiver = await startReceiver();
  const server = await startServer('node-cjs', {
    STALKER_ENDPOINT: receiver.url,
    STALKER_COVERAGE: '1',
  });
  try {
    // /slow holds step 1 open while step 2 arrives.
    const slow = get(server.port, '/slow', key(1));
    await new Promise((r) => setTimeout(r, 100));
    await get(server.port, '/path-b', key(2));
    await slow;
  } finally {
    await server.stop();
  }
  try {
    const records = coverage(receiver);
    assert.ok(records.length > 0);
    assert.ok(records.every((r) => r.exact === false), 'both windows overlapped');
  } finally {
    await receiver.stop();
  }
});

test('requests without a Request Key are not filed, and Function Coverage is off by default', async () => {
  const receiver = await startReceiver();
  const server = await startServer('node-cjs', { STALKER_ENDPOINT: receiver.url, STALKER_COVERAGE: '1' });
  const off = await startServer('node-cjs', { STALKER_ENDPOINT: receiver.url });
  try {
    await get(server.port, '/path-a'); // no baggage
    await get(off.port, '/path-a', key(1));
  } finally {
    await server.stop();
    await off.stop();
    await receiver.stop();
  }
  assert.equal(coverage(receiver).length, 0);
});

if (hasBun()) {
  test('bun: Function Coverage is per file, because JavaScriptCore reports no per-function data', async () => {
    const receiver = await startReceiver();
    const server = await startServer('bun', { STALKER_ENDPOINT: receiver.url, STALKER_COVERAGE: '1' });
    try {
      await get(server.port, '/path-a', key(1));
      await get(server.port, '/path-b', key(2));
    } finally {
      await server.stop();
      await receiver.stop();
    }
    const records = coverage(receiver).filter((r) => /examples/.test(r.file));
    assert.ok(records.some((r) => r.key.endsWith('step=1')), 'step 1 filed');
    assert.ok(records.some((r) => r.key.endsWith('step=2')), 'step 2 filed');
    assert.ok(records.every((r) => r.granularity === 'script' && r.functions.length === 0));
  });
}
