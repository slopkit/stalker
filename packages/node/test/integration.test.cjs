'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { ROOT, REGISTER_MJS, startReceiver, startProxy, startServer, get, attr, hasBun } = require('./helpers.cjs');

const TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
const PARENT_SPAN = 'b7ad6b7169203331';
const INCOMING = {
  traceparent: `00-${TRACE_ID}-${PARENT_SPAN}-01`,
  baggage: 'hunt.scenario=signup,hunt.step=3',
};

const KINDS = ['node-cjs', 'node-esm', ...(hasBun() ? ['bun'] : [])];
const SERVER = 2;
const CLIENT = 3;

for (const kind of KINDS) {
  test(`${kind}: spans, baggage attributes, propagation and logs reach the receiver`, async () => {
    const receiver = await startReceiver({ writeKey: 'sk_test' });
    const server = await startServer(kind, { STALKER_ENDPOINT: receiver.url, STALKER_WRITE_KEY: 'sk_test' });
    try {
      const res = await get(server.port, '/work', INCOMING);
      assert.equal(res.status, 200);

      // The outgoing call carries the same trace, a new span id, and the baggage.
      const seen = res.body.echo;
      const [, traceId, echoParent] = seen.traceparent.match(/^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/);
      assert.equal(traceId, TRACE_ID);
      assert.notEqual(echoParent, PARENT_SPAN);
      assert.match(seen.baggage, /hunt\.scenario=signup/);
      assert.match(seen.baggage, /hunt\.step=3/);
    } finally {
      await server.stop(); // flushes on SIGTERM
    }
    try {
      const spans = receiver.spans().filter((s) => s.traceId === TRACE_ID);
      const work = spans.find((s) => s.kind === SERVER && attr(s, 'url.path') === '/work');
      const client = spans.find((s) => s.kind === CLIENT && String(attr(s, 'url.full')).endsWith('/echo'));
      const echo = spans.find((s) => s.kind === SERVER && attr(s, 'url.path') === '/echo');
      assert.ok(work, 'server span for /work');
      assert.ok(client, 'client span for the outgoing call');
      assert.ok(echo, 'server span for /echo');

      assert.equal(work.parentSpanId, PARENT_SPAN, 'server span continues the incoming traceparent');
      assert.equal(client.parentSpanId, work.spanId);
      assert.equal(echo.parentSpanId, client.spanId, 'downstream server span is a child of the client span');

      for (const s of [work, client, echo]) {
        assert.equal(attr(s, 'hunt.scenario'), 'signup', `${s.name} carries hunt.scenario`);
        assert.equal(attr(s, 'hunt.step'), '3');
        assert.equal(attr(s, 'service.name'), `example-${kind}`);
      }
      assert.equal(attr(work, 'http.response.status_code'), 200);

      const log = receiver.logs().find((l) => l.body?.stringValue === 'handling /work');
      assert.ok(log, 'console.log became a log record');
      assert.equal(log.traceId, TRACE_ID);
      assert.equal(log.spanId, work.spanId);
      assert.equal(attr(log, 'hunt.step'), '3');
      assert.equal(attr(log, 'service.name'), `example-${kind}`);

      assert.ok(receiver.requests.every((r) => r.status === 200), 'rat-like receiver accepted every batch');
    } finally {
      await receiver.stop();
    }
  });
}

// A named import of a built-in is only instrumented through the loader hooks, unlike the default
// import in the ESM example. Without `registerHooks`, Node looks like 22.12 and takes the fallback.
const NO_SYNC_HOOKS = 'data:text/javascript,import module from "node:module"; delete module.registerHooks;';
for (const [name, preload] of [
  ['the loader hooks this Node supports', []],
  ['the module.register() fallback', ['--import', NO_SYNC_HOOKS]],
]) {
  test(`node-esm: named imports are instrumented with ${name}`, () => {
    const app = `
      import { get } from 'node:http';
      import { isWrapped } from '@opentelemetry/instrumentation';
      console.log('wrapped', isWrapped(get));
      setImmediate(() => process.exit()); // after a warning had its turn to print`;
    const args = [...preload, '--import', REGISTER_MJS, '--input-type=module', '--eval', app];
    const { stdout, stderr } = spawnSync('node', args, { cwd: ROOT, encoding: 'utf8' });
    assert.match(stdout, /wrapped true/, stderr);
    if (preload.length === 0) assert.doesNotMatch(stderr, /DeprecationWarning/);
  });
}

test('node-cjs: node:http client calls are traced and propagate too', async () => {
  const receiver = await startReceiver();
  const server = await startServer('node-cjs', { STALKER_ENDPOINT: receiver.url });
  try {
    const res = await get(server.port, '/work-http', INCOMING);
    assert.match(res.body.echo.traceparent, new RegExp(`^00-${TRACE_ID}-`));
    assert.match(res.body.echo.baggage, /hunt\.step=3/);
  } finally {
    await server.stop();
    await receiver.stop();
  }
  const client = receiver.spans().find((s) => s.kind === CLIENT && String(attr(s, 'url.full')).endsWith('/echo'));
  assert.ok(client);
  assert.equal(attr(client, 'hunt.scenario'), 'signup');
});

test('a request without trace context starts a new trace and has no hunt attributes', async () => {
  const receiver = await startReceiver();
  const server = await startServer('node-cjs', { STALKER_ENDPOINT: receiver.url });
  try {
    await get(server.port, '/work');
  } finally {
    await server.stop();
    await receiver.stop();
  }
  const work = receiver.spans().find((s) => s.kind === SERVER && attr(s, 'url.path') === '/work');
  assert.ok(work);
  assert.equal(work.parentSpanId ?? '', '');
  assert.equal(attr(work, 'hunt.scenario'), undefined);
});

test('STALKER_BAGGAGE_KEYS limits which entries become attributes (propagation is unaffected)', async () => {
  const receiver = await startReceiver();
  const server = await startServer('node-cjs', { STALKER_ENDPOINT: receiver.url, STALKER_BAGGAGE_KEYS: 'hunt.step' });
  try {
    const res = await get(server.port, '/work', INCOMING);
    assert.match(res.body.echo.baggage, /hunt\.scenario=signup/);
  } finally {
    await server.stop();
    await receiver.stop();
  }
  const work = receiver.spans().find((s) => s.kind === SERVER && attr(s, 'url.path') === '/work');
  assert.equal(attr(work, 'hunt.step'), '3');
  assert.equal(attr(work, 'hunt.scenario'), undefined);
});

test('STALKER_DISABLED=1 sends nothing and does not touch the request', async () => {
  const receiver = await startReceiver();
  const server = await startServer('node-cjs', { STALKER_ENDPOINT: receiver.url, STALKER_DISABLED: '1' });
  try {
    const res = await get(server.port, '/work', INCOMING);
    assert.equal(res.body.echo.traceparent, null);
  } finally {
    await server.stop();
    await receiver.stop();
  }
  assert.equal(receiver.requests.length, 0);
});

test('an unreachable rat does not break the product', async () => {
  const server = await startServer('node-cjs', { STALKER_ENDPOINT: 'http://127.0.0.1:1' });
  try {
    const res = await get(server.port, '/work', INCOMING);
    assert.equal(res.status, 200);
  } finally {
    await server.stop();
  }
});

// Decoy sets HTTP(S)_PROXY (and the product needs NODE_USE_ENV_PROXY=1 to honour it).
// Telemetry to rat must not go through it, even when NO_PROXY does not list rat.
for (const kind of ['node-cjs', ...(hasBun() ? ['bun'] : [])]) {
  test(`${kind}: export to rat bypasses HTTP_PROXY, STALKER_USE_PROXY=1 opts back in`, async () => {
    const proxy = await startProxy();
    const proxyEnv = {
      HTTP_PROXY: proxy.url,
      HTTPS_PROXY: proxy.url,
      http_proxy: proxy.url,
      https_proxy: proxy.url,
      NODE_USE_ENV_PROXY: '1',
      NO_PROXY: '',
      no_proxy: '',
    };
    try {
      const direct = await startReceiver();
      const server = await startServer(kind, { ...proxyEnv, STALKER_ENDPOINT: direct.url });
      try {
        // /echo makes no outgoing call, so every request the proxy sees comes from the exporter.
        assert.equal((await get(server.port, '/echo', INCOMING)).status, 200);
      } finally {
        await server.stop();
        await direct.stop();
      }
      assert.ok(direct.spans().some((s) => s.traceId === TRACE_ID), 'rat got the spans directly');
      assert.deepEqual(proxy.seen, [], 'nothing went through the proxy');

      const viaProxy = await startServer(kind, { ...proxyEnv, STALKER_ENDPOINT: 'http://127.0.0.1:9', STALKER_USE_PROXY: '1' });
      try {
        await get(viaProxy.port, '/echo', INCOMING);
      } finally {
        await viaProxy.stop();
      }
      assert.ok(
        proxy.seen.some((l) => l.includes('/v1/traces') || l.startsWith('CONNECT 127.0.0.1:9')),
        `exporter used the proxy when asked to (saw ${JSON.stringify(proxy.seen)})`,
      );
    } finally {
      await proxy.stop();
    }
  });
}
