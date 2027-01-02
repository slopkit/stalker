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
      assert.deepEqual([fn.line, fn.column, fn.endLine, fn.endColumn], [18, 1, 20, 2], 'the source of onlyInA');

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
  test('bun: Function Coverage is per function, with the same record shape as V8 precise coverage', async () => {
    const receiver = await startReceiver();
    const server = await startServer('bun', { STALKER_ENDPOINT: receiver.url, STALKER_COVERAGE: '1' });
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

      const rec = records.find((r) => r.key === step1 && /examples/.test(r.file));
      const fn = rec.functions.find((f) => f.name === 'onlyInA');
      assert.equal(fn.count, 2, 'called twice by the two step-1 requests');
      assert.equal(fn.line, 4, 'the line of `function onlyInA` in examples/bun-server.ts');
      assert.equal(fn.column, 1);
      assert.deepEqual([fn.endLine, fn.endColumn], [6, 2], 'after its closing brace');
      assert.equal(rec.granularity, 'function');
      assert.equal(rec.exact, true, 'requests ran one at a time');
      assert.equal(attr(rec.attrs, 'hunt.scenario'), 'signup');
      assert.equal(attr(rec.attrs, 'service.name'), 'example-bun');
      assert.ok(records.every((r) => r.granularity === 'function'), 'no file had to fall back to whole-file data');
      assert.ok(records.every((r) => !r.file.includes('/packages/node/src/')), "Stalker's own code is left out");
      assert.ok(records.every((r) => !r.file.includes('/node_modules/')), 'dependencies are left out');
    } finally {
      await receiver.stop();
    }
  });

  test('bun: the instrumented product still runs unchanged, and nothing is instrumented when coverage is off', async () => {
    const receiver = await startReceiver();
    const on = await startServer('bun-ts', { STALKER_ENDPOINT: receiver.url, STALKER_COVERAGE: '1' });
    const off = await startServer('bun-ts', { STALKER_ENDPOINT: receiver.url });
    try {
      const expected = await get(off.port, '/work', key(1));
      assert.equal(expected.status, 200);
      assert.equal(expected.body.cov, undefined, 'the counters do not exist without coverage');
      const got = await get(on.port, '/work', key(1));
      const { cov, ...answer } = got.body;
      assert.deepEqual(answer, expected.body, 'the same answer with counters');
      assert.equal(cov, true, 'the counters are there with coverage on');
      await get(on.port, '/other', key(2));
    } finally {
      await on.stop();
      await off.stop();
      await receiver.stop();
    }
    const records = coverage(receiver);
    const w = new Set(records.filter((r) => r.key.endsWith('step=1')).flatMap((r) => r.functions.map((f) => f.name)));
    const o = new Set(records.filter((r) => r.key.endsWith('step=2')).flatMap((r) => r.functions.map((f) => f.name)));
    for (const name of ['unwrap', 'mapAll', 'identity', 'handleWork', 'twice', 'Greeter', 'greet', 'shout']) {
      assert.ok(w.has(name), `step 1 ran ${name} (saw ${[...w]})`);
    }
    assert.ok(o.has('handleOther') && !o.has('handleWork'), `step 2 ran handleOther only (saw ${[...o]})`);
    assert.ok(!w.has('neverCalled') && !o.has('neverCalled'));
    assert.ok(records.every((r) => r.granularity === 'function'));
  });

  test('bun: JSX is counted per function; a file that cannot be instrumented is reported whole', async () => {
    const receiver = await startReceiver();
    const server = await startServer('bun-whole-file', { STALKER_ENDPOINT: receiver.url, STALKER_COVERAGE: '1' });
    let widget;
    try {
      widget = await get(server.port, '/widget', key(1));
      await get(server.port, '/quote', key(2));
    } finally {
      await server.stop();
      await receiver.stop();
    }
    assert.equal(widget.body.widget, '<ul><li>don\'t "count" <b>a</b> here</li></ul>', 'the JSX renders as it does without Stalker');
    const find = (step, name) => coverage(receiver).find((r) => r.key.endsWith(`step=${step}`) && r.file.endsWith(name));
    const tsx = find(1, 'widget.tsx');
    assert.equal(tsx.granularity, 'function');
    assert.deepEqual(tsx.functions.map((f) => `${f.name}@${f.line}-${f.endLine}`), ['h@5-6', 'Item@8-10', 'Widget@12-18', '(anonymous)@14-16']);
    const own = find(1, 'bun-whole-file-server.ts');
    assert.equal(own.granularity, 'function');
    assert.ok(own.functions.some((f) => f.name === 'ownFunction'));
    const whole = find(2, 'unreadable.js');
    assert.equal(whole.granularity, 'script');
    assert.deepEqual(whole.functions, []);
  });

  test('bun: a file that loaded before the Sensor is reported whole, with a warning that names it', async () => {
    const receiver = await startReceiver();
    const server = await startServer('bun-early', { STALKER_ENDPOINT: receiver.url, STALKER_COVERAGE: '1' });
    try {
      await get(server.port, '/', key(1));
    } finally {
      await server.stop();
      await receiver.stop();
    }
    const setup = coverage(receiver).find((r) => r.file.endsWith('bun-early/setup.ts'));
    assert.equal(setup.granularity, 'script');
    assert.match(server.stderr(), /loaded before the Sensor.*bun-early\/setup\.ts.*first entry of `preload` in bunfig\.toml/);
  });

  test('bun: with the Sensor first in bunfig.toml, files of the other preloads are counted per function', async () => {
    const receiver = await startReceiver();
    const server = await startServer('bun-sensor-first', { STALKER_ENDPOINT: receiver.url, STALKER_COVERAGE: '1' });
    try {
      await get(server.port, '/', key(1));
    } finally {
      await server.stop();
      await receiver.stop();
    }
    const setup = coverage(receiver).find((r) => r.file.endsWith('bun-early/setup.ts'));
    assert.equal(setup.granularity, 'function');
    assert.deepEqual(setup.functions.map((f) => `${f.name}@${f.line}`), ['fromSetup@2']);
    assert.doesNotMatch(server.stderr(), /loaded before the Sensor/);
  });
}
