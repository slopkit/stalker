'use strict';

// The two `stalker` CLIs, case for case: bin/stalker.cjs (the npm `bin`) and packages/cli (the Rust
// program the packaged binary runs). Every case here runs in both, and they must agree on the exit
// code, the output, what the command they start receives, the files they write and the telemetry
// they send.
//
// The Rust CLI is the file STALKER_RUST_CLI names when it is set (CI passes the Nix package's
// bin/stalker), otherwise a `cargo build` of packages/cli. With neither, the file is skipped.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { ROOT, startReceiver, get, attr, hasBun } = require('./helpers.cjs');
const { version } = require('../package.json');

const SENSOR = 'lib/node_modules/@slopkit/stalker';
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `stalker-parity-${name}-`));

/** The Rust CLI as `<prefix>/bin/stalker`, with the Sensor where it looks for it, or a reason to skip. */
function rustCli() {
  const given = process.env.STALKER_RUST_CLI;
  if (given) {
    const bin = fs.realpathSync(given);
    return { name: 'rust', argv: [bin], register: path.join(bin, '../..', SENSOR, 'register.mjs') };
  }
  if (spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status !== 0) {
    return { skip: 'set STALKER_RUST_CLI to a built packages/cli, or put cargo on PATH' };
  }
  const manifest = path.join(ROOT, 'packages/cli/Cargo.toml');
  const built = spawnSync('cargo', ['build', '--quiet', '--manifest-path', manifest], { stdio: 'inherit' });
  assert.equal(built.status, 0, 'cargo build of packages/cli failed');
  // The layout of the Nix package, with this checkout's Sensor in it.
  const prefix = tmp('prefix');
  fs.mkdirSync(path.join(prefix, 'bin'));
  fs.mkdirSync(path.dirname(path.join(prefix, SENSOR)), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'packages/cli/target/debug/stalker'), path.join(prefix, 'bin/stalker'));
  fs.symlinkSync(path.join(ROOT, 'packages/node'), path.join(prefix, SENSOR));
  return { name: 'rust', argv: [path.join(prefix, 'bin/stalker')], register: path.join(prefix, SENSOR, 'register.mjs') };
}

const NODE = {
  name: 'node',
  argv: [process.execPath, path.join(ROOT, 'packages/node/bin/stalker.cjs')],
  register: path.join(ROOT, 'packages/node/register.mjs'),
};
const RUST = rustCli();
const CLIS = [NODE, RUST];
const both = { skip: RUST.skip };

/** The environment of one case: the caller's, without what a CLI reads, plus `extra`. */
function caseEnv(extra = {}) {
  const env = { ...process.env, DO_NOT_TRACK: '1' };
  for (const name of ['NODE_OPTIONS', 'BUN_OPTIONS', 'SLOPKIT_ANALYTICS', 'SLOPKIT_ANALYTICS_HOST', 'SLOPKIT_ANALYTICS_WRITE_KEY', 'CI']) {
    delete env[name];
  }
  for (const [name, value] of Object.entries(extra)) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  return env;
}

/** Config and data directories of one CLI's own, so both start from the same empty state. */
function home() {
  const dir = tmp('home');
  return { XDG_CONFIG_HOME: path.join(dir, 'config'), XDG_DATA_HOME: path.join(dir, 'data') };
}

/**
 * What a run looked like from outside, with this CLI's Sensor path replaced by a placeholder.
 * A command that cannot start for another reason than "not found" exits 126 in both, with the
 * operating system's message in each runtime's own words; only that wording is left out.
 */
function seen(cli, result) {
  const text = (value) =>
    value
      .replaceAll(cli.register, '<register.mjs>')
      .replace(/^(stalker run: cannot run .*?: )(?!not found\n).*\n/m, '$1<reason>\n');
  return { status: result.status, signal: result.signal, stdout: text(result.stdout), stderr: text(result.stderr) };
}

function run(cli, args, options = {}) {
  const result = spawnSync(cli.argv[0], [...cli.argv.slice(1), ...args], {
    encoding: 'utf8',
    env: caseEnv(options.env),
    input: options.input,
    cwd: options.cwd,
  });
  assert.equal(result.error, undefined);
  return seen(cli, result);
}

/** `run` without blocking this process, for the cases where a CLI talks to a server in it. */
function runAsync(cli, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cli.argv[0], [...cli.argv.slice(1), ...args], { env: caseEnv(options.env), stdio: ['ignore', 'pipe', 'pipe'] });
    const result = { stdout: '', stderr: '' };
    child.stdout.on('data', (chunk) => (result.stdout += chunk));
    child.stderr.on('data', (chunk) => (result.stderr += chunk));
    child.on('error', reject);
    child.on('close', (status, signal) => resolve(seen(cli, { ...result, status, signal })));
  });
}

/** Runs one case in both CLIs, checks that they agree and returns what they did. */
function same(args, options) {
  const [node, rust] = CLIS.map((cli) => run(cli, args, options));
  assert.deepEqual(rust, node, `stalker ${JSON.stringify(args)}`);
  return node;
}

const sh = (script, ...args) => ['run', '--', 'sh', '-c', script, 'sh', ...args];

test('packages/cli has the version of @slopkit/stalker', () => {
  const read = (file) => fs.readFileSync(path.join(ROOT, 'packages/cli', file), 'utf8');
  assert.match(read('Cargo.toml'), new RegExp(`^name = "stalker-cli"\nversion = "${version}"$`, 'm'));
  assert.match(read('Cargo.lock'), new RegExp(`^name = "stalker-cli"\nversion = "${version}"$`, 'm'));
});

test('help, version and unknown commands print the same text with the same exit code', both, () => {
  for (const args of [[], ['--help'], ['-h'], ['help'], ['--help', 'run'], ['help', '--version']]) {
    const r = same(args);
    assert.equal(r.status, 0);
    assert.match(r.stdout, new RegExp(`^stalker ${version.replaceAll('.', '\\.')}\n\nUsage:\n`));
    assert.equal(r.stderr, '');
  }
  for (const args of [['--version'], ['-V'], ['version'], ['--version', '--help'], ['version', 'run']]) {
    assert.deepEqual(same(args), { status: 0, signal: null, stdout: `stalker ${version}\n`, stderr: '' });
  }
  for (const args of [['frobnicate'], ['--frobnicate', 'run'], ['-v'], ['RUN'], [''], ['--'], ['frobnicate', '--help']]) {
    const r = same(args);
    assert.equal(r.status, 2);
    assert.equal(r.stdout, '');
    assert.ok(r.stderr.startsWith(`stalker: unknown command ${args[0]}\n\nstalker ${version}\n`));
  }
});

test('run without a command exits 2 with the same message', both, () => {
  for (const args of [['run'], ['run', '--']]) {
    const r = same(args);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /no command given/);
  }
});

test('run exits with the command\'s exit code, or 128 plus the signal that killed it', both, () => {
  for (const code of [0, 1, 7, 126, 127, 255]) {
    assert.equal(same(sh(`exit ${code}`)).status, code);
  }
  assert.equal(same(['run', 'sh', '-c', 'exit 3']).status, 3, '`--` is optional');
  for (const [name, number] of [['TERM', 15], ['KILL', 9], ['INT', 2], ['HUP', 1], ['USR1', 10]]) {
    assert.equal(same(sh(`kill -${name} $$`)).status, 128 + number);
  }
});

test('a command that cannot start exits 127 (not found) or 126, with the same message', both, () => {
  // `run --help` is not help: everything after `run` is the command.
  for (const command of ['stalker-no-such-command', '/no/such/dir/command', '--', '--help', '--version']) {
    const r = same(['run', '--', command]);
    assert.equal(r.status, 127);
    assert.equal(r.stderr, `stalker run: cannot run ${command}: not found\n`);
  }
  assert.equal(same(['run', '--help']).status, 127);
  const file = path.join(tmp('noexec'), 'not-executable');
  fs.writeFileSync(file, '#!/bin/sh\n', { mode: 0o644 });
  for (const command of [file, path.dirname(file)]) {
    const r = same(['run', '--', command]);
    assert.equal(r.status, 126);
    assert.equal(r.stderr, `stalker run: cannot run ${command}: <reason>\n`);
  }
});

test('run adds the preload after the options already set, and to nothing else', both, () => {
  const show = sh('echo "$NODE_OPTIONS|$BUN_OPTIONS"');
  assert.equal(same(show).stdout, '--import=file://<register.mjs>|--preload=<register.mjs>\n');
  assert.equal(same(show, { env: { NODE_OPTIONS: '', BUN_OPTIONS: '' } }).stdout, '--import=file://<register.mjs>|--preload=<register.mjs>\n');
  assert.equal(
    same(show, { env: { NODE_OPTIONS: '--max-old-space-size=256 --no-warnings', BUN_OPTIONS: '--smol' } }).stdout,
    '--max-old-space-size=256 --no-warnings --import=file://<register.mjs>|--smol --preload=<register.mjs>\n',
  );
  // The whole environment, as `env` itself receives it: the two variables and nothing more.
  // A value of several lines cannot be told apart in `env`'s output, so the case leaves those out.
  const severalLines = Object.keys(process.env).filter((name) => process.env[name].includes('\n'));
  const extra = {
    ...Object.fromEntries(severalLines.map((name) => [name, undefined])),
    ...home(),
    STALKER_ENDPOINT: 'http://rat.example:7410',
    STALKER_COVERAGE: '1',
    OTHER: 'kept  with spaces',
    EMPTY: '',
  };
  // Sorted: the order of the variables is not part of it (Rust hands them on sorted by name).
  const [lines, rust] = CLIS.map((cli) => run(cli, ['run', '--', 'env'], { env: extra }).stdout.split('\n').filter(Boolean).sort());
  assert.deepEqual(rust, lines);
  const expected = { ...caseEnv(extra), NODE_OPTIONS: '--import=file://<register.mjs>', BUN_OPTIONS: '--preload=<register.mjs>' };
  assert.deepEqual(lines, Object.entries(expected).map(([name, value]) => `${name}=${value}`).sort());
});

test('run starts a Node or Bun product from a path with a space, # and % in it', both, () => {
  const prefix = path.join(tmp('odd'), 'a b#c%20d');
  const node = path.join(prefix, 'node');
  const rust = path.join(prefix, SENSOR);
  for (const dir of ['bin', 'src/vendor']) fs.mkdirSync(path.join(node, dir), { recursive: true });
  for (const file of ['bin/stalker.cjs', 'src/vendor/slopkit-analytics-cli.cjs', 'package.json']) {
    fs.copyFileSync(path.join(ROOT, 'packages/node', file), path.join(node, file));
  }
  fs.mkdirSync(rust, { recursive: true });
  fs.mkdirSync(path.join(prefix, 'bin'));
  fs.copyFileSync(RUST.argv[0], path.join(prefix, 'bin/stalker'));
  // Stands in for the Sensor, whose own packages are not next to it here.
  for (const dir of [node, rust]) fs.writeFileSync(path.join(dir, 'register.mjs'), "console.log('preloaded');\n");
  const TMPDIR = tmp('links');
  const root = path.join(TMPDIR, `stalker-${process.geteuid()}`);
  const start = (argv, runtime) => {
    const r = spawnSync(argv[0], [...argv.slice(1), 'run', '--', runtime, '-e', 'process.exit(6)'], { encoding: 'utf8', env: caseEnv({ TMPDIR }) });
    return [r.status, r.stdout, r.stderr];
  };
  for (const argv of [[process.execPath, path.join(node, 'bin/stalker.cjs')], [path.join(prefix, 'bin/stalker')]]) {
    // Bun loads the Sensor through a link, which the second start finds in place.
    for (const runtime of [process.execPath, process.execPath, ...(hasBun() ? ['bun', 'bun'] : [])]) {
      assert.deepEqual(start(argv, runtime), [6, 'preloaded\n', '']);
    }
    // A directory others can write to is not used: they could put their own code behind the link.
    fs.chmodSync(root, 0o777);
    const [status, stdout, stderr] = start(argv, process.execPath);
    assert.deepEqual([status, stdout], [6, 'preloaded\n']);
    assert.match(stderr, /^stalker run: Bun cannot load the Sensor from .*: .* is not a directory only you can write to\n$/);
    fs.rmSync(root, { recursive: true });
  }
});

test('run passes arguments, standard input, output and the working directory through', both, () => {
  const args = ['a b', '--help', '--version', '-h', '--', 'run', '', 'żółć', '$HOME', '*', 'two\nlines'];
  assert.equal(same(sh('printf "<%s>" "$@"', ...args)).stdout, args.map((arg) => `<${arg}>`).join(''));
  assert.equal(same(['run', '--', 'cat'], { input: 'from stdin\n' }).stdout, 'from stdin\n');
  assert.deepEqual(same(sh('echo out; echo err >&2; exit 3')), { status: 3, signal: null, stdout: 'out\n', stderr: 'err\n' });
  const cwd = fs.realpathSync(tmp('cwd'));
  assert.equal(same(['run', '--', 'pwd'], { cwd }).stdout, `${cwd}\n`);
});

/**
 * Starts `stalker run -- sh -c <script>` in a process group of its own and waits for the script to
 * print `ready`. `stop()` kills the group, so a command that outlived its stalker does not stay.
 */
async function start(cli, script) {
  const child = spawn(cli.argv[0], [...cli.argv.slice(1), ...sh(script)], { env: caseEnv(), stdio: ['ignore', 'pipe', 'inherit'], detached: true });
  let stdout = '';
  const exit = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  const stop = () => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // The group is gone already.
    }
  };
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes('ready\n')) resolve();
    });
    exit.then((status) => reject(new Error(`exited before it was ready: ${JSON.stringify(status)}`)));
  });
  return { child, exit, stop, stdout: () => stdout };
}

test('run forwards SIGINT, SIGTERM and SIGHUP to the command, which decides how to exit', both, async () => {
  // The command reports each signal; the first two it survives, the third makes it exit 42.
  const script = `
    n=0
    for s in INT TERM HUP; do trap "echo got $s; n=\\$((n + 1)); [ \\$n -lt 3 ] || exit 42" $s; done
    echo ready
    while :; do sleep 0.02; done`;
  for (const order of [['SIGINT', 'SIGTERM', 'SIGHUP'], ['SIGHUP', 'SIGINT', 'SIGTERM'], ['SIGTERM', 'SIGTERM', 'SIGTERM']]) {
    const results = [];
    for (const cli of CLIS) {
      const running = await start(cli, script);
      try {
        for (const [index, signal] of order.entries()) {
          running.child.kill(signal);
          const expected = order.slice(0, index + 1).map((s) => `got ${s.slice(3)}\n`).join('');
          const deadline = Date.now() + 10000;
          while (!running.stdout().endsWith(expected) && running.child.exitCode === null && running.child.signalCode === null) {
            assert.ok(Date.now() < deadline, `the command of the ${cli.name} CLI did not get ${signal}: ${JSON.stringify(running.stdout())}`);
            await new Promise((r) => setTimeout(r, 10));
          }
        }
        results.push({ ...(await running.exit), stdout: running.stdout() });
      } finally {
        running.stop();
      }
    }
    assert.deepEqual(results[1], results[0]);
    assert.deepEqual(results[0], { code: 42, signal: null, stdout: `ready\n${order.map((s) => `got ${s.slice(3)}\n`).join('')}` });
  }
});

test('analytics shows and changes the setting the same way, in the same file', both, () => {
  const homes = CLIS.map(home);
  const config = (index) => {
    try {
      return fs.readFileSync(path.join(homes[index].XDG_CONFIG_HOME, 'stalker/analytics.toml'), 'utf8');
    } catch {
      return null;
    }
  };
  /** One step in both CLIs, each in its own home: the same result and the same config file after it. */
  const step = (args, env = {}) => {
    const [node, rust] = CLIS.map((cli, index) => run(cli, args, { env: { DO_NOT_TRACK: undefined, ...homes[index], ...env } }));
    assert.deepEqual(rust, node, `stalker ${args.join(' ')}`);
    assert.equal(config(1), config(0));
    return { ...node, config: config(0) };
  };
  const off = { status: 0, signal: null, stdout: 'analytics: off\n', stderr: '' };
  const on = { ...off, stdout: 'analytics: on\n' };
  const overridden = { ...off, stdout: 'analytics: off\n(turned off by DO_NOT_TRACK or SLOPKIT_ANALYTICS)\n' };

  assert.deepEqual(step(['analytics']), { ...on, config: null });
  assert.deepEqual(step(['analytics', 'off']), { ...off, config: 'enabled = false\n' });
  assert.deepEqual(step(['analytics']), { ...off, config: 'enabled = false\n' });
  assert.deepEqual(step(['analytics'], { DO_NOT_TRACK: '1' }), { ...off, config: 'enabled = false\n' });
  assert.deepEqual(step(['analytics', 'on'], { DO_NOT_TRACK: '1' }), { ...on, config: 'enabled = true\n' });
  for (const env of [{ DO_NOT_TRACK: '1' }, { DO_NOT_TRACK: 'yes' }, { SLOPKIT_ANALYTICS: 'off' }, { SLOPKIT_ANALYTICS: 'No' }, { SLOPKIT_ANALYTICS: '0' }]) {
    assert.deepEqual(step(['analytics'], env), { ...overridden, config: 'enabled = true\n' });
  }
  for (const env of [{ DO_NOT_TRACK: '0' }, { DO_NOT_TRACK: 'false' }, { DO_NOT_TRACK: '' }, { SLOPKIT_ANALYTICS: 'on' }, { SLOPKIT_ANALYTICS: '1' }]) {
    assert.deepEqual(step(['analytics'], env), { ...on, config: 'enabled = true\n' });
  }
  for (const args of [['analytics', 'maybe'], ['analytics', 'on', 'off'], ['analytics', '--help'], ['analytics', 'ON'], ['analytics', '']]) {
    assert.deepEqual(step(args), { status: 2, signal: null, stdout: '', stderr: 'usage: stalker analytics [on|off]\n', config: 'enabled = true\n' });
  }
  // A config file somebody edited by hand.
  for (const [text, expected] of [
    ['enabled=false\n', off],
    ['# off for now\n  enabled = false  # really\n', off],
    ['enabled = true\nenabled = false\n', on],
    ['enabled = "false"\n', on],
    ['other = false\n', on],
    ['', on],
  ]) {
    for (const dirs of homes) fs.writeFileSync(path.join(dirs.XDG_CONFIG_HOME, 'stalker/analytics.toml'), text);
    assert.deepEqual(step(['analytics']), { ...expected, config: text });
  }
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;

/**
 * What a CLI sent, without what differs from run to run: ids, times and durations are checked for
 * their form and replaced by a placeholder. Returns the requests by path, and the installation id.
 */
function sent(requests) {
  const ids = new Set();
  const duration = (value) => {
    assert.ok(Number.isInteger(value) && value >= 1, `a duration of at least 1 ms: ${value}`);
    return '<ms>';
  };
  const byPath = {};
  for (const request of [...requests].sort((a, b) => a.path.localeCompare(b.path))) {
    assert.equal(request.status, 200, `${request.path} is JSON the collector accepts`);
    const body = structuredClone(request.body);
    for (const event of body.batch ?? []) {
      assert.match(event.messageId, UUID);
      assert.match(event.anonymousId, UUID);
      assert.match(event.timestamp, TIME);
      ids.add(event.anonymousId);
      Object.assign(event, { messageId: '<uuid>', anonymousId: '<install id>', timestamp: '<time>' });
      for (const name of ['durationMs', 'stalker.cli.duration_ms']) event.properties[name] = duration(event.properties[name]);
    }
    for (const point of body.metrics ?? []) {
      const [id, name] = [point.messageId.slice(0, 36), point.messageId.slice(36)];
      assert.match(id, UUID);
      assert.equal(name, `:${point.name}`);
      assert.match(point.time, TIME);
      Object.assign(point, { messageId: '<uuid>:<name>', time: '<time>' });
      if (point.unit === 'ms') point.value = duration(point.value);
    }
    (byPath[request.path] ??= []).push({
      authorization: request.headers.authorization,
      'content-type': request.headers['content-type'],
      body,
    });
  }
  return { byPath, ids: [...ids] };
}

/** Runs the steps in both CLIs, each with its own home and collector, and compares everything. */
async function sameTelemetry(steps) {
  const results = [];
  for (const cli of CLIS) {
    const receiver = await startReceiver();
    const dirs = home();
    const idFile = path.join(dirs.XDG_DATA_HOME, 'stalker/analytics-install-id');
    const runs = [];
    try {
      for (const { args, env = {}, before } of steps) {
        before?.(dirs);
        const from = receiver.requests.length;
        const result = await runAsync(cli, args, { env: { DO_NOT_TRACK: undefined, SLOPKIT_ANALYTICS_HOST: receiver.url, ...dirs, ...env } });
        const { byPath, ids } = sent(receiver.requests.slice(from));
        const id = fs.existsSync(idFile) ? fs.readFileSync(idFile, 'utf8') : null;
        if (id !== null) {
          assert.match(id, /^[0-9a-f-]{36}\n$/, 'the installation id file is one UUID and a newline');
          assert.equal(fs.statSync(idFile).mode & 0o777, 0o600, 'only the user can read the installation id');
          assert.deepEqual(ids.filter((sentId) => sentId !== id.trim()), [], 'every event carries the stored installation id');
        }
        runs.push({ ...result, requests: byPath, hasInstallId: id !== null });
      }
    } finally {
      await receiver.stop();
    }
    results.push(runs);
  }
  for (const [index, { args }] of steps.entries()) {
    assert.deepEqual(results[1][index], results[0][index], `stalker ${JSON.stringify(args)}`);
  }
  return results[0];
}

const NOTICE = [
  'stalker: anonymous telemetry is enabled by default.',
  'Collected: anonymous installation ID; command name; exit code; duration; tool version; OS and architecture; whether it ran in CI.',
  'Never collected: arguments; paths; file contents; environment variables; tokens or secrets; user identity.',
  'Disable with `stalker analytics off` or DO_NOT_TRACK=1. Aggregates are at https://analytics.slopkit.dev.',
  '',
].join('\n');

test('telemetry sends the same event and metrics, with the same notice on the first run', both, async () => {
  const [first, second, unknown, missing, noCommand, killed, inCi, ownKey] = await sameTelemetry([
    { args: sh('exit 7', 'secret-arg') },
    // Without `--`: the command's own flags do not make telemetry skip `run`.
    { args: ['run', 'sh', '-c', 'true', 'sh', '--help', '--version'] },
    { args: ['frobnicate', 'secret-arg'] },
    { args: ['run', '--', 'stalker-no-such-command'] },
    { args: ['run'] },
    { args: sh('kill -TERM $$') },
    { args: sh('true'), env: { CI: 'true' } },
    { args: sh('true'), env: { CI: '0', SLOPKIT_ANALYTICS_WRITE_KEY: 'sk_other' } },
  ]);
  assert.equal(first.status, 7);
  assert.equal(first.stderr, NOTICE, 'the first run prints the notice');
  assert.equal(second.stderr, '', 'later runs do not');
  const event = (r) => r.requests['/v1/batch'][0].body.batch[0];
  const properties = { product: 'stalker', command: 'run', exitCode: 7, cliVersion: version, os: os.platform(), arch: os.arch(), ci: false };
  assert.deepEqual(event(first).properties, { ...properties, durationMs: '<ms>', 'stalker.cli.command_count': 1, 'stalker.cli.duration_ms': '<ms>' });
  assert.equal(event(first).event, 'cli.command.completed');
  assert.deepEqual(event(first).context, { catalogVersion: '1.0.0' });
  assert.deepEqual(
    first.requests['/v1/metrics'][0].body.metrics.map((point) => [point.name, point.value, point.unit, point.attributes]),
    [['stalker.cli.command_count', 1, 'count', properties], ['stalker.cli.duration_ms', '<ms>', 'ms', properties]],
  );
  const key = (r) => Buffer.from(r.requests['/v1/batch'][0].authorization.replace(/^Basic /, ''), 'base64').toString();
  assert.match(key(first), /^sk_[0-9a-f]{48}:$/, 'the built-in write key');
  assert.equal(key(ownKey), 'sk_other:');
  assert.doesNotMatch(JSON.stringify([first, second, unknown]), /secret-arg|exit 7/, 'arguments are never sent');
  assert.deepEqual([second, unknown, missing, noCommand, killed].map((r) => [event(r).properties.command, event(r).properties.exitCode]), [
    ['run', 0],
    ['', 2],
    ['run', 127],
    ['run', 2],
    ['run', 143],
  ]);
  assert.deepEqual([inCi, ownKey].map((r) => event(r).properties.ci), [true, false]);
});

test('telemetry is skipped for the same commands and turned off by the same settings', both, async () => {
  const quiet = (r) => assert.deepEqual([r.requests, r.hasInstallId, r.stderr.includes('telemetry')], [{}, false, false]);
  // Help, version and `analytics` never record.
  const skipped = [[], ['--help'], ['-h'], ['help'], ['--version'], ['-V'], ['version'], ['analytics'], ['analytics', 'on'], ['analytics', 'maybe']];
  (await sameTelemetry(skipped.map((args) => ({ args })))).forEach(quiet);
  // Every way to opt out, then the values that do not opt out.
  const off = [
    { DO_NOT_TRACK: '1' },
    { DO_NOT_TRACK: 'true' },
    { DO_NOT_TRACK: 'yes' },
    { SLOPKIT_ANALYTICS: 'off' },
    { SLOPKIT_ANALYTICS: 'OFF' },
    { SLOPKIT_ANALYTICS: '0' },
    { SLOPKIT_ANALYTICS: 'false' },
    { SLOPKIT_ANALYTICS: 'no' },
    { DO_NOT_TRACK: '0', SLOPKIT_ANALYTICS: 'off' },
  ];
  (await sameTelemetry(off.map((env) => ({ args: sh('exit 4'), env })))).forEach(quiet);
  for (const env of [{ DO_NOT_TRACK: '0' }, { DO_NOT_TRACK: 'false' }, { DO_NOT_TRACK: '' }, { SLOPKIT_ANALYTICS: 'on' }, { SLOPKIT_ANALYTICS: '' }]) {
    const [r] = await sameTelemetry([{ args: sh('exit 4'), env }]);
    assert.deepEqual([Object.keys(r.requests), r.hasInstallId, r.status], [['/v1/batch', '/v1/metrics'], true, 4], JSON.stringify(env));
  }
  // `analytics off` is remembered: nothing is sent until `analytics on`.
  const [, afterOff, , afterOn] = await sameTelemetry([{ args: ['analytics', 'off'] }, { args: sh('exit 4') }, { args: ['analytics', 'on'] }, { args: sh('exit 4') }]);
  quiet(afterOff);
  assert.deepEqual(Object.keys(afterOn.requests), ['/v1/batch', '/v1/metrics']);
});

test('a collector that fails, is down or never answers changes neither the exit code nor the output', both, async () => {
  const held = [];
  const silent = net.createServer((socket) => held.push(socket));
  await new Promise((resolve) => silent.listen(0, '127.0.0.1', resolve));
  const refused = net.createServer();
  await new Promise((resolve) => refused.listen(0, '127.0.0.1', resolve));
  const closed = `http://127.0.0.1:${refused.address().port}`;
  await new Promise((resolve) => refused.close(resolve));
  try {
    for (const host of [closed, `http://127.0.0.1:${silent.address().port}`, 'http://stalker-no-such-host.invalid', 'not a url']) {
      const results = [];
      for (const cli of CLIS) {
        const started = Date.now();
        results.push(await runAsync(cli, sh('echo done; exit 5'), { env: { DO_NOT_TRACK: undefined, SLOPKIT_ANALYTICS_HOST: host, ...home() } }));
        // One second is the budget for sending; the rest is starting the CLI and the command.
        assert.ok(Date.now() - started < 4000, `${cli.name} with ${host} took ${Date.now() - started} ms`);
      }
      assert.deepEqual(results[1], results[0], host);
      assert.deepEqual(results[0], { status: 5, signal: null, stdout: 'done\n', stderr: NOTICE });
    }
  } finally {
    for (const socket of held) socket.destroy();
    await new Promise((resolve) => silent.close(resolve));
  }
});

/** Whether the Sensor a CLI attaches has its dependencies next to it (no `npm ci`, no Sensor). */
function sensorInstalled(cli) {
  try {
    require.resolve('@opentelemetry/api', { paths: [fs.realpathSync(path.dirname(cli.register))] });
    return true;
  } catch {
    return false;
  }
}

const TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
const TARGETS = [
  ['node-cjs', 'node', ['examples/node-server.cjs']],
  ['node-esm', 'node', ['examples/node-server.mjs']],
  ...(hasBun() ? [['bun', 'bun', ['run', 'examples/bun-server.ts']]] : []),
];

for (const cli of RUST.skip ? [] : CLIS) {
  for (const [kind, runtime, args] of TARGETS) {
    const skip = sensorInstalled(cli) ? false : 'this Sensor has no node_modules';
    test(`the ${cli.name} CLI attaches the Sensor to ${kind}, and its SIGTERM lets the Sensor flush`, { skip }, async () => {
      const receiver = await startReceiver();
      const child = spawn(cli.argv[0], [...cli.argv.slice(1), 'run', '--', runtime, ...args], {
        cwd: ROOT,
        env: caseEnv({ PORT: '0', STALKER_FLUSH_INTERVAL_MS: '200', STALKER_ENDPOINT: receiver.url, OTEL_SERVICE_NAME: `parity-${kind}` }),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const exit = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
      try {
        let output = '';
        child.stderr.on('data', (chunk) => (output += chunk));
        const port = await new Promise((resolve, reject) => {
          child.stdout.on('data', (chunk) => {
            output += chunk;
            const match = /listening (\d+)/.exec(output);
            if (match) resolve(Number(match[1]));
          });
          exit.then((status) => reject(new Error(`${runtime} exited ${JSON.stringify(status)}\n${output}`)));
        });
        const res = await get(port, '/work', { traceparent: `00-${TRACE_ID}-b7ad6b7169203331-01`, baggage: 'hunt.scenario=signup,hunt.step=3' });
        assert.equal(res.status, 200);
        child.kill('SIGTERM');
        assert.equal((await exit).signal, null, 'stalker exits with a code, it is not killed');
        const work = receiver.spans().find((span) => span.traceId === TRACE_ID && attr(span, 'url.path') === '/work');
        assert.ok(work, 'the server span for /work reached the receiver');
        assert.equal(attr(work, 'hunt.scenario'), 'signup');
        assert.equal(attr(work, 'service.name'), `parity-${kind}`);
      } finally {
        child.kill('SIGKILL');
        await receiver.stop();
      }
    });
  }
}
