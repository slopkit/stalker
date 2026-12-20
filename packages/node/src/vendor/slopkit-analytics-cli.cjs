// Vendored from the SlopKit Analytics TypeScript SDK, `@slopkit/analytics/cli`:
//   https://gitlab.techtailors.net/slopkit/analytics, packages/analytics/src/{cli,index,types,auth,chunk,lifecycle}.ts
//   commit 86ea07a35ac448f7e4d6a29d684262c18480006b
// Transpiled to CommonJS with `bun build src/cli.ts --target=node --format=cjs`; do not edit by hand.
// Replace it with the npm dependency once @slopkit/analytics is published on npmjs.org.
// Only the `stalker` CLI loads this file; the Sensor (register.cjs / register.mjs) never does.
'use strict';
var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __hasOwnProp = Object.prototype.hasOwnProperty;
function __accessProp(key) {
  return this[key];
}
var __toCommonJS = (from) => {
  var entry = (__moduleCache ??= new WeakMap).get(from), desc;
  if (entry)
    return entry;
  entry = __defProp({}, "__esModule", { value: true });
  if (from && typeof from === "object" || typeof from === "function") {
    for (var key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(entry, key))
        __defProp(entry, key, {
          get: __accessProp.bind(from, key),
          enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
        });
  }
  __moduleCache.set(from, entry);
  return entry;
};
var __moduleCache;
var __returnValue = (v) => v;
function __exportSetter(name, newValue) {
  this[name] = __returnValue.bind(null, newValue);
}
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, {
      get: all[name],
      enumerable: true,
      configurable: true,
      set: __exportSetter.bind(all, name)
    });
};

// src/cli.ts
var exports_cli = {};
__export(exports_cli, {
  CATALOG_VERSION: () => CATALOG_VERSION,
  COMMAND_EVENT: () => COMMAND_EVENT,
  DEFAULT_HOST: () => DEFAULT_HOST,
  SEND_BUDGET_MS: () => SEND_BUDGET_MS,
  SKIPPED: () => SKIPPED,
  commandPath: () => commandPath,
  createCliTelemetry: () => createCliTelemetry,
  envOptsOut: () => envOptsOut,
  parseEnabled: () => parseEnabled,
  shouldSkip: () => shouldSkip
});
module.exports = __toCommonJS(exports_cli);
var import_node_crypto = require("node:crypto");
var import_node_fs = require("node:fs");
var import_node_os = require("node:os");
var import_node_path = require("node:path");

// src/auth.ts
function authorizationHeader(writeKey) {
  if (!writeKey)
    return {};
  return { authorization: `Basic ${btoa(`${writeKey}:`)}` };
}

// src/chunk.ts
var encoder = new TextEncoder;
function jsonByteLength(value) {
  return encoder.encode(JSON.stringify(value)).length;
}
function packChunks(items, maxBytes, envelope) {
  const chunks = [];
  let current = [];
  for (const item of items) {
    const next = [...current, item];
    if (jsonByteLength(envelope(next)) <= maxBytes) {
      current = next;
      continue;
    }
    if (current.length > 0)
      chunks.push(current);
    current = [item];
  }
  if (current.length > 0)
    chunks.push(current);
  return chunks;
}

// src/lifecycle.ts
function bindPageLifecycle(flushQuiet) {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return () => {};
  }
  const onHide = () => {
    if (document.visibilityState === "hidden")
      flushQuiet();
  };
  document.addEventListener("visibilitychange", onHide);
  window.addEventListener("pagehide", flushQuiet);
  return () => {
    document.removeEventListener("visibilitychange", onHide);
    window.removeEventListener("pagehide", flushQuiet);
  };
}

// src/types.ts
var SINGLE_ITEM_MAX_BYTES = 32768;
var EVENT_BATCH_MAX_BYTES = 4194304;
var METRIC_BATCH_MAX_BYTES = 32768;
// src/index.ts
function trimHost(host) {
  return host.replace(/\/+$/, "");
}
function createAnalytics(opts) {
  const host = trimHost(opts.host);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const flushIntervalMs = opts.flushIntervalMs ?? 1000;
  const keepalive = typeof document !== "undefined";
  let queue = [];
  function enqueue(kind, body) {
    if (kind === "metric" && (typeof body.value !== "number" || !Number.isFinite(body.value))) {
      return;
    }
    if (kind === "event") {
      const hasIdentity = Boolean(body.userId) || Boolean(body.anonymousId);
      if (!hasIdentity)
        return;
      if (body.type === "track" && (typeof body.event !== "string" || body.event.trim() === "")) {
        return;
      }
    }
    const next = { ...body };
    if (!next.messageId)
      next.messageId = crypto.randomUUID();
    if (kind === "event" && !next.timestamp)
      next.timestamp = new Date().toISOString();
    if (kind === "metric" && !next.time)
      next.time = new Date().toISOString();
    if (jsonByteLength(next) > SINGLE_ITEM_MAX_BYTES)
      return;
    if (kind === "metric" && jsonByteLength({ metrics: [next] }) > METRIC_BATCH_MAX_BYTES)
      return;
    queue.push({ kind, body: next });
  }
  function eventMethod(type) {
    return (body) => enqueue("event", { ...body, type });
  }
  let flush;
  const flushQuiet = () => {
    flush().catch(() => {});
  };
  async function post(path, body) {
    const headers = {
      "content-type": "application/json",
      ...authorizationHeader(opts.writeKey)
    };
    return fetchImpl(`${host}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      keepalive
    });
  }
  function retriable(status) {
    return status >= 500;
  }
  async function postChunk(path, body, items, failed) {
    try {
      const res = await post(path, body);
      if (res.ok)
        return null;
      if (retriable(res.status))
        failed.push(...items);
      return new Error(`${path} ${res.status}`);
    } catch (err) {
      failed.push(...items);
      return err instanceof Error ? err : new Error(String(err));
    }
  }
  let tail = Promise.resolve();
  function runFlush() {
    const run = tail.then(() => flushOnce());
    tail = run.catch(() => {});
    return run;
  }
  flush = runFlush;
  let timer;
  if (flushIntervalMs > 0) {
    timer = setInterval(flushQuiet, flushIntervalMs);
    timer.unref?.();
  }
  const unbindPage = bindPageLifecycle(flushQuiet);
  function close() {
    if (timer)
      clearInterval(timer);
    unbindPage();
  }
  async function flushOnce() {
    if (queue.length === 0)
      return;
    const snapshot = queue;
    queue = [];
    const events = snapshot.filter((i) => i.kind === "event");
    const metrics = snapshot.filter((i) => i.kind === "metric");
    const eventChunks = packChunks(events, EVENT_BATCH_MAX_BYTES, (batch) => ({ batch: batch.map((i) => i.body) }));
    const metricChunks = packChunks(metrics, METRIC_BATCH_MAX_BYTES, (batch) => ({ metrics: batch.map((i) => i.body) }));
    const failed = [];
    const errors = await Promise.all([
      ...eventChunks.map((chunk) => postChunk("/v1/batch", { batch: chunk.map((i) => i.body) }, chunk, failed)),
      ...metricChunks.map((chunk) => postChunk("/v1/metrics", { metrics: chunk.map((i) => i.body) }, chunk, failed))
    ]);
    if (failed.length > 0)
      queue = [...failed, ...queue];
    const first = errors.find((e) => e);
    if (first)
      throw first;
  }
  return {
    events: {
      track: eventMethod("track"),
      identify: eventMethod("identify"),
      page: eventMethod("page"),
      screen: eventMethod("screen"),
      group: eventMethod("group"),
      alias: eventMethod("alias")
    },
    metrics: {
      record(name, value, recordOpts) {
        enqueue("metric", { name, value, ...recordOpts });
      },
      recordMany(points) {
        for (const point of points)
          enqueue("metric", { ...point });
      }
    },
    flush,
    close
  };
}

// src/cli.ts
var DEFAULT_HOST = "https://analytics.slopkit.dev";
var COMMAND_EVENT = "cli.command.completed";
var CATALOG_VERSION = "1.0.0";
var SEND_BUDGET_MS = 1000;
var SKIPPED = [
  "--help",
  "-h",
  "help",
  "--version",
  "-V",
  "version",
  "completion",
  "completions",
  "analytics"
];
function envValue(name) {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}
var falsy = (value) => ["0", "off", "false", "no"].includes(value.toLowerCase());
function envOptsOut() {
  const dnt = envValue("DO_NOT_TRACK");
  const flag = envValue("SLOPKIT_ANALYTICS");
  return dnt !== undefined && !falsy(dnt) || flag !== undefined && falsy(flag);
}
function shouldSkip(args) {
  if (args.length === 0)
    return true;
  let seenWord = false;
  for (const arg of args) {
    if (arg === "--")
      break;
    if (arg === "--help" || arg === "-h")
      return true;
    if (!seenWord && (arg === "--version" || arg === "-V"))
      return true;
    if (!seenWord && !arg.startsWith("-")) {
      if (SKIPPED.includes(arg))
        return true;
      seenWord = true;
    }
  }
  return false;
}
function commandPath(args, known) {
  const start = args.findIndex((arg) => !arg.startsWith("-"));
  const words = start === -1 ? [] : args.slice(start);
  let best = "";
  let bestLength = 0;
  for (const path of known) {
    const parts = path.split(" ");
    if (parts.length > bestLength && parts.every((part, index) => words[index] === part)) {
      best = path;
      bestLength = parts.length;
    }
  }
  return best;
}
function parseEnabled(text) {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.split("#")[0].trim();
    const match = /^enabled\s*=\s*(true|false)$/.exec(line);
    if (match)
      return match[1] === "true";
  }
  return;
}
function safeVersion(value) {
  return /^[0-9][0-9A-Za-z.+-]{0,63}$/.test(value) ? value : "unknown";
}
function hostOs() {
  return import_node_os.platform();
}
function hostArch() {
  return import_node_os.arch();
}
function inCi() {
  const ci = envValue("CI");
  return ci !== undefined && ci !== "0" && ci !== "false";
}
function platformConfigDir() {
  if (import_node_os.platform() === "win32")
    return envValue("APPDATA") ?? import_node_os.homedir();
  return envValue("XDG_CONFIG_HOME") ?? import_node_path.join(import_node_os.homedir(), ".config");
}
function platformDataDir() {
  if (import_node_os.platform() === "win32")
    return envValue("LOCALAPPDATA") ?? import_node_os.homedir();
  return envValue("XDG_DATA_HOME") ?? import_node_path.join(import_node_os.homedir(), ".local", "share");
}
var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function createCliTelemetry(opts) {
  const product = opts.product;
  const host = (envValue("SLOPKIT_ANALYTICS_HOST") ?? DEFAULT_HOST).replace(/\/+$/, "");
  const writeKey = envValue("SLOPKIT_ANALYTICS_WRITE_KEY") ?? opts.writeKey;
  const disableHint = opts.disableHint ?? `${product} analytics off`;
  const log = opts.log ?? ((line) => process.stderr.write(`${line}
`));
  const configPath = import_node_path.join(opts.configDir ?? platformConfigDir(), product, "analytics.toml");
  const installIdPath = import_node_path.join(opts.dataDir ?? platformDataDir(), product, "analytics-install-id");
  function configEnabled() {
    try {
      return parseEnabled(import_node_fs.readFileSync(configPath, "utf8")) ?? true;
    } catch {
      return true;
    }
  }
  function enabled() {
    return !envOptsOut() && configEnabled();
  }
  function setEnabled(value) {
    import_node_fs.mkdirSync(import_node_path.dirname(configPath), { recursive: true });
    import_node_fs.writeFileSync(configPath, `enabled = ${value}
`);
  }
  function noticeLines() {
    return [
      `${product}: anonymous telemetry is enabled by default.`,
      "Collected: anonymous installation ID; command name; exit code; duration; tool version; OS and architecture; whether it ran in CI.",
      "Never collected: arguments; paths; file contents; environment variables; tokens or secrets; user identity.",
      `Disable with \`${disableHint}\` or DO_NOT_TRACK=1. Aggregates are at ${DEFAULT_HOST}.`
    ];
  }
  function installId() {
    try {
      const existing = import_node_fs.readFileSync(installIdPath, "utf8").trim();
      if (UUID.test(existing))
        return existing;
    } catch {}
    const value = import_node_crypto.randomUUID();
    try {
      import_node_fs.mkdirSync(import_node_path.dirname(installIdPath), { recursive: true });
      import_node_fs.writeFileSync(installIdPath, `${value}
`, { mode: 384 });
      import_node_fs.chmodSync(installIdPath, 384);
      for (const line of noticeLines())
        log(line);
    } catch {}
    return value;
  }
  function build(anonymousId, command, exitCode, durationMs) {
    const duration = Math.max(1, Math.round(durationMs));
    const messageId = import_node_crypto.randomUUID();
    const attributes = {
      product,
      command,
      exitCode,
      cliVersion: safeVersion(opts.version),
      os: hostOs(),
      arch: hostArch(),
      ci: inCi()
    };
    const countMetric = `${product}.cli.command_count`;
    const durationMetric = `${product}.cli.duration_ms`;
    const event = {
      anonymousId,
      event: COMMAND_EVENT,
      messageId,
      properties: {
        ...attributes,
        durationMs: duration,
        [countMetric]: 1,
        [durationMetric]: duration
      },
      context: { catalogVersion: CATALOG_VERSION }
    };
    const points = [
      { name: countMetric, value: 1, unit: "count", attributes, messageId: `${messageId}:${countMetric}` },
      {
        name: durationMetric,
        value: duration,
        unit: "ms",
        attributes,
        messageId: `${messageId}:${durationMetric}`
      }
    ];
    return { event, points };
  }
  async function record(command, exitCode, durationMs) {
    try {
      const { event, points } = build(installId(), command, exitCode, durationMs);
      const baseFetch = opts.fetchImpl ?? fetch;
      const analytics = createAnalytics({
        host,
        writeKey,
        flushIntervalMs: 0,
        fetchImpl: (input, init) => baseFetch(input, { ...init, signal: AbortSignal.timeout(SEND_BUDGET_MS) })
      });
      analytics.events.track(event);
      analytics.metrics.recordMany(points);
      let timer;
      await Promise.race([
        analytics.flush().catch(() => {}),
        new Promise((resolve) => {
          timer = setTimeout(resolve, SEND_BUDGET_MS);
        })
      ]);
      if (timer)
        clearTimeout(timer);
      analytics.close();
    } catch {}
  }
  async function run(args, command, fn) {
    if (shouldSkip(args))
      return fn();
    const on = enabled();
    const started = performance.now();
    let code = 1;
    try {
      code = await fn();
      return code;
    } finally {
      if (on)
        await record(command, code, performance.now() - started);
    }
  }
  function command(action, out = (line) => console.log(line)) {
    let value;
    if (action === undefined) {
      value = enabled();
    } else if (action === "on" || action === "off") {
      value = action === "on";
      try {
        setEnabled(value);
      } catch (err) {
        process.stderr.write(`${product}: cannot write ${configPath}: ${String(err)}
`);
        return 1;
      }
    } else {
      process.stderr.write(`usage: ${product} analytics [on|off]
`);
      return 2;
    }
    out(`analytics: ${value ? "on" : "off"}`);
    if (action === undefined && value !== configEnabled()) {
      out("(turned off by DO_NOT_TRACK or SLOPKIT_ANALYTICS)");
    }
    return 0;
  }
  return {
    product,
    configPath,
    installIdPath,
    enabled,
    configEnabled,
    setEnabled,
    noticeLines,
    installId,
    build,
    record,
    run,
    command
  };
}
