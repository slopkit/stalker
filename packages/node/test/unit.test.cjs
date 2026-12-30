'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig, keyMatcher } = require('../src/config.cjs');
const { createSpanExporter } = require('../src/exporters.cjs');
const { startReceiver } = require('./helpers.cjs');
const { TracerProvider, SimpleSpanProcessor, InMemorySpanExporter } = require('@opentelemetry/sdk-trace');

test('config: defaults point at local rat', () => {
  const cfg = loadConfig({}, '/app/server.js');
  assert.equal(cfg.tracesUrl, 'http://127.0.0.1:7410/v1/traces');
  assert.equal(cfg.logsUrl, 'http://127.0.0.1:7410/v1/logs');
  assert.equal(cfg.serviceName, 'server');
  assert.equal(cfg.headers.authorization, undefined);
});

test('config: STALKER_ENDPOINT wins over OTEL_EXPORTER_OTLP_ENDPOINT, write key becomes Basic auth', () => {
  const cfg = loadConfig(
    { STALKER_ENDPOINT: 'https://rat.example/', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://other:4318', STALKER_WRITE_KEY: 'sk_x' },
    '/a.js',
  );
  assert.equal(cfg.tracesUrl, 'https://rat.example/v1/traces');
  assert.equal(cfg.headers.authorization, `Basic ${Buffer.from('sk_x:').toString('base64')}`);
});

test('config: standard OTEL variables are honoured when STALKER_ENDPOINT is unset', () => {
  const cfg = loadConfig(
    {
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'http://logs:1/custom',
      OTEL_EXPORTER_OTLP_HEADERS: 'x-a=1,x-b=2',
      OTEL_SERVICE_NAME: 'shop',
    },
    '/a.js',
  );
  assert.equal(cfg.tracesUrl, 'http://collector:4318/v1/traces');
  assert.equal(cfg.logsUrl, 'http://logs:1/custom');
  assert.deepEqual(cfg.headers, { 'x-a': '1', 'x-b': '2' });
  assert.equal(cfg.serviceName, 'shop');
});

test('config: a value that is not percent-encoded is used as it is written', () => {
  const cfg = loadConfig(
    {
      OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Basic%,x-team=a%20b',
      OTEL_RESOURCE_ATTRIBUTES: 'service.name=100%',
    },
    '/a.js',
  );
  assert.deepEqual(cfg.headers, { authorization: 'Basic%', 'x-team': 'a b' });
  assert.equal(cfg.serviceName, '100%');
});

test('baggage key matcher: exact names, prefixes and *', () => {
  const m = keyMatcher(['hunt.*', 'tenant']);
  assert.ok(m('hunt.step') && m('tenant'));
  assert.ok(!m('other') && !m('tenant2'));
  assert.ok(keyMatcher(['*'])('anything'));
});

test('exporter splits batches so each request stays under the body limit and loses no span', async () => {
  const receiver = await startReceiver({ limit: 32768 });
  const memory = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: memory })] });
  const tracer = provider.getTracer('t');
  for (let i = 0; i < 300; i++) {
    const s = tracer.startSpan(`span-${i}`);
    s.setAttribute('blob', 'x'.repeat(500));
    s.end();
  }
  await provider.forceFlush();
  const finished = memory.getFinishedSpans();
  if (finished.length !== 300) await receiver.stop();
  assert.equal(finished.length, 300);
  const exporter = createSpanExporter({
    tracesUrl: `${receiver.url}/v1/traces`,
    headers: {},
    maxBodyBytes: 30000,
  });
  let result;
  try {
    result = await new Promise((r) => exporter.export(finished, r));
    await exporter.forceFlush();
  } finally {
    await receiver.stop();
  }
  assert.equal(result.code, 0);
  assert.ok(receiver.requests.length > 1, 'was split');
  assert.ok(receiver.requests.every((r) => r.status === 200 && r.bytes <= 30000));
  assert.equal(receiver.spans().length, 300);
});

test('config: the exporter bypasses proxies unless STALKER_USE_PROXY is set', () => {
  assert.equal(loadConfig({}, '/a.js').useProxy, false);
  assert.equal(loadConfig({ HTTPS_PROXY: 'http://p:1', NODE_USE_ENV_PROXY: '1' }, '/a.js').useProxy, false);
  assert.equal(loadConfig({ STALKER_USE_PROXY: '1' }, '/a.js').useProxy, true);
});
