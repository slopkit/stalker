'use strict';

const http = require('node:http');
const https = require('node:https');
const { diag, context } = require('@opentelemetry/api');
const { ExportResultCode, suppressTracing } = require('@opentelemetry/core');
const { JsonTraceSerializer, JsonLogsSerializer } = require('@opentelemetry/otlp-transformer');

// Captured at load time so that the Bun fetch wrapper never traces the exporter's own requests.
const nativeFetch = globalThis.fetch;
const nativeConsole = { warn: console.warn.bind(console) };

// Telemetry must never ride the product's HTTP(S)_PROXY (Decoy sets one on purpose to
// intercept third-party hosts). A dedicated agent is never proxied, in Node or Bun;
// only the global agent follows NODE_USE_ENV_PROXY / HTTP_PROXY / NO_PROXY.
const directAgents = { 'http:': new http.Agent(), 'https:': new https.Agent() };

const REQUEST_TIMEOUT_MS = 10000;

let warned = false;
function warnOnce(message) {
  if (warned) return;
  warned = true;
  nativeConsole.warn(`[stalker] ${message} (further export failures are logged at OTel diag level)`);
}

/** One POST. Resolves with the HTTP status, rejects on network errors and timeouts. */
function postOnce(url, headers, body, useProxy) {
  const target = new URL(url);
  const lib = target.protocol === 'https:' ? https : http;
  const options = {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers },
    timeout: REQUEST_TIMEOUT_MS,
  };
  if (!useProxy) options.agent = directAgents[target.protocol];
  return new Promise((resolve, reject) => {
    const req = context.with(suppressTracing(context.active()), () =>
      lib.request(target, options, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
        res.on('error', reject);
      }),
    );
    req.on('timeout', () => req.destroy(new Error(`timed out after ${REQUEST_TIMEOUT_MS} ms`)));
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * POSTs one OTLP JSON body. Retries network errors and 5xx twice. A 4xx is final.
 * @returns {Promise<boolean>} true when rat accepted the batch
 */
async function post(url, headers, body, useProxy) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const status = await postOnce(url, headers, body, useProxy);
      if (status >= 200 && status < 300) return true;
      if (status < 500) {
        warnOnce(`rat rejected OTLP data at ${url}: HTTP ${status}`);
        diag.warn(`stalker: ${url} answered ${status}`);
        return false;
      }
    } catch (err) {
      if (attempt === 2) {
        warnOnce(`cannot reach rat at ${url}: ${err && err.message}`);
        diag.warn(`stalker: export failed: ${err && err.message}`);
      }
    }
    await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
  }
  return false;
}

/**
 * Serializes `items` and sends them, splitting the batch in halves until each
 * request fits `maxBytes`. A single item that is still too big is dropped.
 */
async function send(items, serialize, url, headers, maxBytes, useProxy = false) {
  if (items.length === 0) return true;
  const body = serialize(items);
  if (!body) return true;
  if (Buffer.byteLength(body) <= maxBytes) return post(url, headers, body, useProxy);
  if (items.length === 1) {
    diag.warn(`stalker: dropped one record of ${body.length} bytes (limit ${maxBytes})`);
    return false;
  }
  const mid = items.length >> 1;
  const a = await send(items.slice(0, mid), serialize, url, headers, maxBytes, useProxy);
  const b = await send(items.slice(mid), serialize, url, headers, maxBytes, useProxy);
  return a && b;
}

class RatExporter {
  constructor(url, headers, maxBytes, serialize, useProxy) {
    this._url = url;
    this._headers = headers;
    this._maxBytes = maxBytes;
    this._serialize = serialize;
    this._useProxy = useProxy;
    this._pending = new Set();
  }
  export(items, resultCallback) {
    const p = send(items, this._serialize, this._url, this._headers, this._maxBytes, this._useProxy)
      .then((ok) => resultCallback({ code: ok ? ExportResultCode.SUCCESS : ExportResultCode.FAILED }))
      .catch((error) => resultCallback({ code: ExportResultCode.FAILED, error }))
      .finally(() => this._pending.delete(p));
    this._pending.add(p);
  }
  async forceFlush() {
    await Promise.allSettled([...this._pending]);
  }
  async shutdown() {
    await this.forceFlush();
  }
}

/** OTLP JSON spans to rat's POST /v1/traces. */
function createSpanExporter(cfg) {
  return new RatExporter(
    cfg.tracesUrl,
    cfg.headers,
    cfg.maxBodyBytes,
    (spans) => JsonTraceSerializer.serializeRequest(spans),
    !!cfg.useProxy,
  );
}

/** OTLP JSON log records to rat's POST /v1/logs. */
function createLogExporter(cfg) {
  return new RatExporter(
    cfg.logsUrl,
    cfg.headers,
    cfg.maxBodyBytes,
    (logs) => JsonLogsSerializer.serializeRequest(logs),
    !!cfg.useProxy,
  );
}

module.exports = { createSpanExporter, createLogExporter, nativeFetch, nativeConsole, send };
