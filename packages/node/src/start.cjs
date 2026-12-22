'use strict';

const { diag, DiagConsoleLogger, DiagLogLevel, propagation } = require('@opentelemetry/api');
const {
  CompositePropagator,
  W3CTraceContextPropagator,
  W3CBaggagePropagator,
  diagLogLevelFromString,
  getStringFromEnv,
} = require('@opentelemetry/core');
const { NodeSDK } = require('@opentelemetry/sdk-node');
const { BatchSpanProcessor } = require('@opentelemetry/sdk-trace');
const { BatchLogRecordProcessor } = require('@opentelemetry/sdk-logs');
const { resourceFromAttributes } = require('@opentelemetry/resources');
const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node');
const { loadConfig } = require('./config.cjs');
const { createSpanExporter, createLogExporter, nativeFetch } = require('./exporters.cjs');
const { BaggageSpanProcessor, BaggageLogRecordProcessor } = require('./baggage.cjs');
const { captureConsole } = require('./console-logs.cjs');
const { installBun } = require('./bun.cjs');
const { CoverageTracker, CoverageSpanProcessor } = require('./coverage.cjs');

// On globalThis, not in the module: `stalker run` and a `preload` in bunfig.toml can load two copies
// of this package into one process, and only the first may start.
const STARTED = Symbol.for('@slopkit/stalker/started');

// Instrumentations that are noisy and add no request-level meaning.
const DEFAULT_OFF = ['fs', 'dns', 'net'];

function instrumentations() {
  const config = {};
  for (const name of DEFAULT_OFF) {
    config[`@opentelemetry/instrumentation-${name}`] = { enabled: false };
  }
  return getNodeAutoInstrumentations(config);
}

function signalHandlers(sdk, coverage) {
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try {
      if (coverage) await coverage.flush(); // before the SDK shuts down, so the records are exported
      await sdk.shutdown();
    } catch (err) {
      diag.error('stalker: shutdown failed', err);
    }
  };
  process.once('beforeExit', shutdown);
  for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130]]) {
    process.on(signal, () => {
      // Flush first. Exit ourselves only when the product has no handler of its own.
      const alone = process.listenerCount(signal) === 1;
      shutdown().then(() => {
        if (alone) process.exit(code);
      });
    });
  }
}

/**
 * Starts the Sensor. Safe to call twice. Returns the config in use, or null when disabled.
 */
function start(env = process.env) {
  if (globalThis[STARTED]) return globalThis[STARTED].cfg;
  const cfg = loadConfig(env);
  if (cfg.disabled) return null;

  const logLevel = getStringFromEnv('OTEL_LOG_LEVEL');
  if (logLevel) diag.setLogger(new DiagConsoleLogger(), { logLevel: diagLogLevelFromString(logLevel) });
  else diag.setLogger(new DiagConsoleLogger(), { logLevel: DiagLogLevel.ERROR });

  const coverage = cfg.coverage ? new CoverageTracker(cfg) : null;

  const sdk = new NodeSDK({
    serviceName: cfg.serviceName,
    textMapPropagator: new CompositePropagator({
      propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
    }),
    instrumentations: [instrumentations()],
    // Metrics are not part of this slice; without this the SDK would default to OTLP on :4318.
    metricReaders: [],
    spanProcessors: [
      new BaggageSpanProcessor(cfg.baggageKeys, cfg.serviceName),
      ...(coverage ? [new CoverageSpanProcessor(coverage)] : []),
      new BatchSpanProcessor({
        exporter: createSpanExporter(cfg),
        scheduledDelayMillis: cfg.flushIntervalMs,
        maxExportBatchSize: 64,
      }),
    ],
    logRecordProcessors: [
      new BaggageLogRecordProcessor(cfg.baggageKeys, cfg.serviceName),
      new BatchLogRecordProcessor({
        exporter: createLogExporter(cfg),
        scheduledDelayMillis: cfg.flushIntervalMs,
        maxExportBatchSize: 64,
      }),
    ],
  });
  sdk.start();
  if (coverage) coverage.start(); // after the SDK is up: loading the product is not a request
  signalHandlers(sdk, coverage);
  if (cfg.captureConsole) captureConsole();
  if (cfg.wrapBun) installBun(nativeFetch);
  globalThis[STARTED] = { cfg, sdk };
  return cfg;
}

module.exports = { start };
