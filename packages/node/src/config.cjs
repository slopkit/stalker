'use strict';

const path = require('node:path');

const DEFAULT_ENDPOINT = 'http://127.0.0.1:7410';
// rat rejects OTLP bodies over 32 KiB (collector/src/validate.ts), so stay under it.
const DEFAULT_MAX_BODY_BYTES = 30000;

function flag(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return !/^(0|false|no|off)$/i.test(value);
}

function int(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function trimSlash(url) {
  return url.replace(/\/+$/, '');
}

/** A value that is not valid percent-encoding, such as `100%`, was not encoded: use it as written. */
function decode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseHeaders(raw) {
  const out = {};
  for (const part of (raw ?? '').split(',')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    out[part.slice(0, i).trim().toLowerCase()] = decode(part.slice(i + 1).trim());
  }
  return out;
}

function serviceNameFrom(env, argv1) {
  if (env.OTEL_SERVICE_NAME) return env.OTEL_SERVICE_NAME;
  const fromResource = parseHeaders(env.OTEL_RESOURCE_ATTRIBUTES)['service.name'];
  if (fromResource) return fromResource;
  const base = argv1 ? path.basename(argv1, path.extname(argv1)) : '';
  return base || 'unknown_service';
}

/**
 * Reads STALKER_* and OTEL_* environment variables into one config object.
 * STALKER_* wins over the standard OTEL_* variable of the same meaning.
 */
function loadConfig(env = process.env, argv1 = process.argv[1]) {
  const base = trimSlash(env.STALKER_ENDPOINT || env.OTEL_EXPORTER_OTLP_ENDPOINT || DEFAULT_ENDPOINT);
  const headers = parseHeaders(env.OTEL_EXPORTER_OTLP_HEADERS);
  if (env.STALKER_WRITE_KEY) {
    // rat reads the write key as the user of HTTP Basic auth.
    headers.authorization = `Basic ${Buffer.from(`${env.STALKER_WRITE_KEY}:`).toString('base64')}`;
  }
  const keys = (env.STALKER_BAGGAGE_KEYS ?? '*')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    disabled: flag(env.STALKER_DISABLED, false) || env.OTEL_SDK_DISABLED === 'true',
    tracesUrl: env.STALKER_ENDPOINT
      ? `${base}/v1/traces`
      : env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || `${base}/v1/traces`,
    logsUrl: env.STALKER_ENDPOINT
      ? `${base}/v1/logs`
      : env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT || `${base}/v1/logs`,
    headers,
    baggageKeys: keys,
    captureConsole: flag(env.STALKER_CAPTURE_CONSOLE, true),
    wrapBun: flag(env.STALKER_BUN_WRAP, true),
    flushIntervalMs: int(env.STALKER_FLUSH_INTERVAL_MS, 1000),
    maxBodyBytes: int(env.STALKER_MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES),
    serviceName: serviceNameFrom(env, argv1),
    useProxy: flag(env.STALKER_USE_PROXY, false),
    coverage: flag(env.STALKER_COVERAGE, false),
    // The baggage entries that make up a Request Key for Function Coverage.
    coverageKeys: (env.STALKER_COVERAGE_KEYS ?? 'hunt.scenario,hunt.step')
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean),
    coverageIdleMs: int(env.STALKER_COVERAGE_IDLE_MS, 1000),
    coverageDeps: flag(env.STALKER_COVERAGE_DEPS, false),
  };
}

/** Whether a baggage key is copied onto spans and logs. Entries are exact names or `prefix*`. */
function keyMatcher(patterns) {
  const exact = new Set();
  const prefixes = [];
  let all = false;
  for (const p of patterns) {
    if (p === '*') all = true;
    else if (p.endsWith('*')) prefixes.push(p.slice(0, -1));
    else exact.add(p);
  }
  return (key) => all || exact.has(key) || prefixes.some((p) => key.startsWith(p));
}

module.exports = { loadConfig, keyMatcher, parseHeaders, DEFAULT_ENDPOINT };
