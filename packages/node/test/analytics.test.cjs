'use strict';

// The `stalker` CLI's own usage telemetry. Every test isolates the config and data directories;
// the one that sends points SLOPKIT_ANALYTICS_HOST at a local receiver, never the hosted collector.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { ROOT, startReceiver } = require('./helpers.cjs');
const { telemetryArgs, KNOWN_PATHS } = require('../bin/stalker.cjs');
const { commandPath } = require('../src/vendor/slopkit-analytics-cli.cjs');

const CLI = path.join(ROOT, 'packages/node/bin/stalker.cjs');

function isolatedEnv(extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stalker-analytics-'));
  return { ...process.env, XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'), DO_NOT_TRACK: '1', ...extra };
}

test('the command path is the subcommand, never its arguments', () => {
  const pathOf = (args) => commandPath(telemetryArgs(args), KNOWN_PATHS);
  assert.equal(pathOf(['run', '--', 'node', 'server.cjs', '--port', '3000']), 'run');
  assert.equal(pathOf(['run', 'analytics']), 'run');
  assert.equal(pathOf(['analytics', 'off']), 'analytics');
  assert.equal(pathOf(['frobnicate', 'secret']), '');
  assert.deepEqual(telemetryArgs(['run', '--', 'node', '--version']), ['run'], 'the child\'s --version does not skip run');
});

test('analytics off is remembered and analytics prints it', () => {
  const env = isolatedEnv();
  const off = spawnSync(process.execPath, [CLI, 'analytics', 'off'], { encoding: 'utf8', env });
  assert.equal(off.status, 0);
  assert.equal(off.stdout, 'analytics: off\n');
  const show = spawnSync(process.execPath, [CLI, 'analytics'], { encoding: 'utf8', env });
  assert.equal(show.status, 0);
  assert.equal(show.stdout, 'analytics: off\n');
  assert.equal(fs.readFileSync(path.join(env.XDG_CONFIG_HOME, 'stalker', 'analytics.toml'), 'utf8'), 'enabled = false\n');
});

test('analytics says when DO_NOT_TRACK turns it off', () => {
  const env = isolatedEnv();
  assert.equal(spawnSync(process.execPath, [CLI, 'analytics', 'on'], { env }).status, 0);
  const show = spawnSync(process.execPath, [CLI, 'analytics'], { encoding: 'utf8', env });
  assert.equal(show.stdout, 'analytics: off\n(turned off by DO_NOT_TRACK or SLOPKIT_ANALYTICS)\n');
});

test('analytics rejects a bad action with exit code 2', () => {
  const env = isolatedEnv();
  for (const args of [['analytics', 'maybe'], ['analytics', 'on', 'off']]) {
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /usage: stalker analytics \[on\|off\]/);
  }
});

function stalkerAsync(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (c) => (stderr += c));
    child.on('exit', (code) => resolve({ code, stderr }));
  });
}

test('run records one cli.command.completed with the exit code and no arguments', async () => {
  const receiver = await startReceiver();
  try {
    const env = isolatedEnv({ SLOPKIT_ANALYTICS_HOST: receiver.url });
    delete env.DO_NOT_TRACK;
    delete env.SLOPKIT_ANALYTICS;
    const r = await stalkerAsync(['run', '--', 'sh', '-c', 'exit 7', 'secret-arg'], env);
    assert.equal(r.code, 7, 'the exit code is unchanged');
    assert.match(r.stderr, /stalker: anonymous telemetry is enabled by default/, 'the first run prints the notice');
    const batch = receiver.requests.find((q) => q.path === '/v1/batch');
    assert.ok(batch, `no /v1/batch request: ${JSON.stringify(receiver.requests.map((q) => q.path))}`);
    const [event] = batch.body.batch;
    assert.equal(event.event, 'cli.command.completed');
    assert.equal(event.properties.product, 'stalker');
    assert.equal(event.properties.command, 'run');
    assert.equal(event.properties.exitCode, 7);
    assert.doesNotMatch(JSON.stringify(receiver.requests.map((q) => q.body)), /secret-arg|exit 7/);
    assert.ok(receiver.requests.some((q) => q.path === '/v1/metrics'));

    const second = await stalkerAsync(['--version'], env);
    assert.equal(second.code, 0);
    assert.equal(receiver.requests.filter((q) => q.path === '/v1/batch').length, 1, '--version records nothing');
  } finally {
    await receiver.stop();
  }
});

test('DO_NOT_TRACK sends nothing', async () => {
  const receiver = await startReceiver();
  try {
    const env = isolatedEnv({ SLOPKIT_ANALYTICS_HOST: receiver.url });
    const r = await stalkerAsync(['run', '--', 'sh', '-c', 'true'], env);
    assert.equal(r.code, 0);
    assert.equal(r.stderr, '');
    assert.equal(receiver.requests.length, 0);
  } finally {
    await receiver.stop();
  }
});
