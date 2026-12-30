'use strict';

const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../../..');

// Every `stalker` the tests start inherits this: the CLI's usage telemetry never leaves a test run.
process.env.DO_NOT_TRACK ??= '1';
const REGISTER_CJS = path.join(ROOT, 'packages/node/register.cjs');
const REGISTER_MJS = path.join(ROOT, 'packages/node/register.mjs');

/** Mirrors rat's OTLP ingest: JSON only, no gzip, bodies over 32 KiB are refused. */
async function startReceiver({ writeKey, limit = 32768 } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const entry = { path: req.url, headers: req.headers, bytes: raw.length, body: null, status: 200 };
      requests.push(entry);
      if (writeKey) {
        const decoded = Buffer.from((req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString();
        if (decoded.replace(/:$/, '') !== writeKey) entry.status = 401;
      }
      if (raw.length > limit) entry.status = 413;
      if (req.headers['content-encoding']) entry.status = 400;
      if (entry.status === 200) {
        try {
          entry.body = JSON.parse(raw.toString());
        } catch {
          entry.status = 400;
        }
      }
      res.statusCode = entry.status;
      res.end(entry.status === 200 ? '{"success":true}' : 'no');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const accepted = (suffix) => requests.filter((r) => r.status === 200 && r.path === suffix);
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    spans: () =>
      accepted('/v1/traces').flatMap((r) =>
        r.body.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans)),
      ),
    logs: () =>
      accepted('/v1/logs').flatMap((r) =>
        r.body.resourceLogs.flatMap((rl) => rl.scopeLogs.flatMap((sl) => sl.logRecords)),
      ),
    stop: () => new Promise((r) => server.close(r)),
  };
}

function attr(record, key) {
  const a = (record.attributes ?? []).find((x) => x.key === key);
  if (!a) return undefined;
  const v = a.value;
  return v.stringValue ?? v.intValue ?? v.boolValue ?? v.doubleValue;
}

function hasBun() {
  return spawnSync('bun', ['--version'], { stdio: 'ignore' }).status === 0;
}

const SERVERS = {
  'node-cjs': (e) => ['node', ['--require', REGISTER_CJS, path.join(ROOT, 'examples/node-server.cjs')], e],
  'node-esm': (e) => ['node', ['--import', REGISTER_MJS, path.join(ROOT, 'examples/node-server.mjs')], e],
  'bun-whole-file': (e) => ['bun', ['--preload', REGISTER_MJS, path.join(ROOT, 'examples/bun-whole-file-server.ts')], e],
  'bun-early': (e) => ['bun', ['--preload', REGISTER_MJS, 'server.ts'], e, 'examples/bun-early'],
  'bun-sensor-first': (e) => ['bun', ['--config=sensor-first.toml', 'server.ts'], e, 'examples/bun-early'],
  'bun-ts': (e) => ['bun', ['--preload', REGISTER_MJS, path.join(ROOT, 'examples/bun-ts-server.ts')], e],
  bun: (e) => ['bun', ['--preload', REGISTER_MJS, path.join(ROOT, 'examples/bun-server.ts')], e],
};

/** Starts an example server under a Sensor. `stop()` sends SIGTERM and waits, which flushes. */
async function startServer(kind, env = {}) {
  const [cmd, args, e, dir = '.'] = SERVERS[kind](env);
  const child = spawn(cmd, args, {
    cwd: path.join(ROOT, dir),
    env: { ...process.env, PORT: '0', OTEL_SERVICE_NAME: `example-${kind}`, STALKER_FLUSH_INTERVAL_MS: '200', ...e },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stderr.on('data', (c) => (err += c));
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${kind} did not start\n${out}\n${err}`)), 20000);
    child.stdout.on('data', (c) => {
      out += c;
      const m = /listening (\d+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    child.on('exit', (code) => reject(new Error(`${kind} exited ${code}\n${out}\n${err}`)));
  });
  return {
    port,
    stderr: () => err,
    stop: () =>
      new Promise((resolve) => {
        child.removeAllListeners('exit');
        child.on('exit', resolve);
        child.kill('SIGTERM');
      }),
  };
}

function get(port, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: urlPath, headers, agent: false }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }));
      })
      .on('error', reject);
  });
}

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** A fake forward proxy that records what it is asked for and answers 502. */
async function startProxy() {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.statusCode = 502;
    res.end('no');
  });
  server.on('connect', (req, socket) => {
    seen.push(`CONNECT ${req.url}`);
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, stop: () => new Promise((r) => server.close(r)) };
}

module.exports = { ROOT, REGISTER_MJS, startReceiver, startProxy, startServer, get, attr, hasBun, freePort };
