'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { ROOT, startReceiver, get, attr, hasBun } = require('./helpers.cjs');
const { version } = require('../package.json');

const CLI = path.join(ROOT, 'packages/node/bin/stalker.cjs');
const REGISTER_MJS = path.join(ROOT, 'packages/node/register.mjs');

function stalker(args, { env = {}, input } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    input,
    env: { ...process.env, ...env },
  });
}

test('--version prints the package version', () => {
  const r = stalker(['--version']);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, `stalker ${version}\n`);
});

test('--help and no arguments print usage and exit 0', () => {
  for (const args of [['--help'], []]) {
    const r = stalker(args);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /^stalker \d+\.\d+\.\d+\n/);
    assert.match(r.stdout, /stalker run \[--\] <command>/);
  }
});

test('an unknown command exits 2 with usage on stderr', () => {
  const r = stalker(['frobnicate']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown command frobnicate/);
});

test('run without a command exits 2', () => {
  for (const args of [['run'], ['run', '--']]) {
    const r = stalker(args);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /no command given/);
  }
});

test('run passes the child exit code through', () => {
  assert.equal(stalker(['run', '--', 'node', '-e', 'process.exit(7)']).status, 7);
  assert.equal(stalker(['run', 'node', '-e', 'process.exit(0)']).status, 0, '`--` is optional');
});

test('run reports a command that does not exist as 127', () => {
  const r = stalker(['run', '--', 'stalker-no-such-command']);
  assert.equal(r.status, 127);
  assert.match(r.stderr, /cannot run stalker-no-such-command: not found/);
});

test('run exits like a shell when the child is killed by a signal', () => {
  const r = stalker(['run', '--', 'sh', '-c', 'kill -TERM $$']);
  assert.equal(r.status, 128 + 15);
});

test('run adds the preload to NODE_OPTIONS and BUN_OPTIONS and leaves the rest of the environment alone', () => {
  const r = stalker(['run', '--', 'sh', '-c', 'echo "$NODE_OPTIONS|$BUN_OPTIONS|$STALKER_ENDPOINT|$STALKER_COVERAGE|$OTHER"'], {
    env: {
      NODE_OPTIONS: '--max-old-space-size=256',
      BUN_OPTIONS: '--smol',
      STALKER_ENDPOINT: 'http://rat.example:7410',
      STALKER_COVERAGE: '1',
      OTHER: 'kept',
    },
  });
  assert.equal(r.status, 0);
  assert.equal(
    r.stdout.trim(),
    `--max-old-space-size=256 --import=${REGISTER_MJS}|--smol --preload=${REGISTER_MJS}|http://rat.example:7410|1|kept`,
  );
});

test('run starts with only the preload when the options were not set', () => {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.BUN_OPTIONS;
  const r = spawnSync(process.execPath, [CLI, 'run', '--', 'sh', '-c', 'echo "$NODE_OPTIONS|$BUN_OPTIONS"'], { encoding: 'utf8', env });
  assert.equal(r.stdout.trim(), `--import=${REGISTER_MJS}|--preload=${REGISTER_MJS}`);
});

test('run takes the CLI\'s own Node directory off PATH and does not pass STALKER_OWN_NODE_DIR on', () => {
  const own = '/opt/stalker-own-node/bin';
  const r = stalker(['run', '--', 'sh', '-c', 'echo "$PATH|${STALKER_OWN_NODE_DIR-unset}"'], {
    env: { STALKER_OWN_NODE_DIR: own, PATH: `${own}:${process.env.PATH}` },
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), `${process.env.PATH}|unset`);
});

/** Starts `stalker run -- <runtime> <example>` and waits for the example's `listening <port>` line. */
async function startUnderStalker(runtime, args, env) {
  const child = spawn(process.execPath, [CLI, 'run', '--', runtime, ...args], {
    cwd: ROOT,
    env: { ...process.env, PORT: '0', STALKER_FLUSH_INTERVAL_MS: '200', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stderr.on('data', (c) => (err += c));
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${runtime} did not start\n${out}\n${err}`)), 20000);
    child.stdout.on('data', (c) => {
      out += c;
      const m = /listening (\d+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    child.on('exit', (code) => reject(new Error(`${runtime} exited ${code}\n${out}\n${err}`)));
  });
  return {
    port,
    stop: () =>
      new Promise((resolve) => {
        child.removeAllListeners('exit');
        child.on('exit', (code, signal) => resolve({ code, signal }));
        child.kill('SIGTERM');
      }),
  };
}

const TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
const INCOMING = { traceparent: `00-${TRACE_ID}-b7ad6b7169203331-01`, baggage: 'hunt.scenario=signup,hunt.step=3' };

const TARGETS = [
  ['node-cjs', 'node', ['examples/node-server.cjs']],
  ['node-esm', 'node', ['examples/node-server.mjs']],
  ...(hasBun() ? [['bun', 'bun', ['run', 'examples/bun-server.ts']]] : []),
];

for (const [kind, runtime, args] of TARGETS) {
  test(`run attaches the Sensor to ${kind} with no preload flag on the command`, async () => {
    const receiver = await startReceiver();
    const server = await startUnderStalker(runtime, args, {
      STALKER_ENDPOINT: receiver.url,
      OTEL_SERVICE_NAME: `cli-${kind}`,
    });
    try {
      const res = await get(server.port, '/work', INCOMING);
      assert.equal(res.status, 200);
      assert.match(res.body.echo.traceparent, new RegExp(`^00-${TRACE_ID}-`), 'trace context is propagated');
      assert.match(res.body.echo.baggage, /hunt\.scenario=signup/);
    } finally {
      await server.stop(); // stalker forwards SIGTERM; the Sensor flushes
    }
    try {
      const work = receiver.spans().find((s) => s.traceId === TRACE_ID && attr(s, 'url.path') === '/work');
      assert.ok(work, 'the server span for /work reached the receiver');
      assert.equal(attr(work, 'hunt.scenario'), 'signup');
      assert.equal(attr(work, 'service.name'), `cli-${kind}`);
    } finally {
      await receiver.stop();
    }
  });
}

test('run with STALKER_COVERAGE=1 files Function Coverage per Request Key', async () => {
  const receiver = await startReceiver();
  const server = await startUnderStalker('node', ['examples/node-server.cjs'], {
    STALKER_ENDPOINT: receiver.url,
    STALKER_COVERAGE: '1',
    STALKER_COVERAGE_IDLE_MS: '300',
  });
  try {
    await get(server.port, '/path-a', { baggage: 'hunt.scenario=signup,hunt.step=1' });
    await new Promise((r) => setTimeout(r, 800));
    await get(server.port, '/path-b', { baggage: 'hunt.scenario=signup,hunt.step=2' });
    await new Promise((r) => setTimeout(r, 800));
  } finally {
    await server.stop();
  }
  try {
    const coverage = receiver.logs().filter((l) => attr(l, 'stalker.signal') === 'function_coverage');
    const names = (step) =>
      coverage
        .filter((l) => attr(l, 'hunt.step') === step)
        .flatMap((l) => JSON.parse(l.body.stringValue).functions.map((f) => f.name))
        .filter((n) => n.startsWith('only'));
    assert.deepEqual(names('1'), ['onlyInA']);
    assert.deepEqual(names('2'), ['onlyInB']);
  } finally {
    await receiver.stop();
  }
});
