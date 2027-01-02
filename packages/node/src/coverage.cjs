'use strict';

// Function Coverage: the functions that ran while serving the requests of one Request Key.
//
// V8 precise coverage (`Profiler.takePreciseCoverage` through `node:inspector`) resets its
// counters on every take, so each take is the delta since the previous one. The Sensor takes
// one whenever the Request Key changes (the first request of the next key arrives), when no
// keyed request has been active for `idleMs`, and at shutdown, and files the delta under the
// key that was current. Each delta is sent to rat as log records, one per source file:
//
//   attributes: stalker.signal=function_coverage, stalker.request_key, <the key's baggage
//               entries>, code.filepath, stalker.coverage.granularity (function|script),
//               stalker.coverage.exact (false when requests of two keys overlapped),
//               service.name
//   body:       {"functions":[{"name","line","column","endLine","endColumn","count"}]}
//               (1-based; the end is the position after the last character)
//
// It is exact only on an Isolated Process, or when requests run one at a time.
// Bun: JavaScriptCore's precise coverage reports no function names and offsets into text Stalker
// cannot read, so under Bun the function entries are counted by instrumenting the product's files
// as they load (`bun-coverage.cjs`). The records have the same shape. A file that cannot be
// instrumented, or that was loaded before the Sensor, is reported whole (`granularity=script`, empty `functions`) from JavaScriptCore's
// precise coverage, which is started only when such a file appears.

const fs = require('node:fs');
const path = require('node:path');
const inspector = require('node:inspector');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { installBunCounters } = require('./bun-coverage.cjs');
const { logs, propagation, ROOT_CONTEXT, SeverityNumber, SpanKind } = require('@opentelemetry/api');

const SIGNAL = 'function_coverage';
const FUNCTIONS_PER_RECORD = 120; // keeps one record far below rat's 32 KiB body limit
const OWN_DIR = pathToFileURL(path.resolve(__dirname, '..')).href;
const REGISTER = path.resolve(__dirname, '../register.mjs');
const SOURCE_FILE = /\.[cm]?[jt]sx?$/;

class Lines {
  constructor() {
    this._starts = new Map(); // path -> sorted line start offsets, or null when unreadable
  }
  _load(file) {
    if (this._starts.has(file)) return this._starts.get(file);
    let starts = null;
    try {
      const src = fs.readFileSync(file, 'utf8');
      starts = [0];
      for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) starts.push(i + 1);
    } catch {}
    this._starts.set(file, starts);
    return starts;
  }
  /** Offset -> {line, column}, 1-based, or null when the file cannot be read. */
  at(file, offset) {
    const starts = this._load(file);
    if (!starts) return null;
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo + 1, column: offset - starts[lo] + 1 };
  }
}

function toFilePath(url) {
  if (url.startsWith('file://')) {
    try {
      return fileURLToPath(url);
    } catch {
      return null;
    }
  }
  return path.isAbsolute(url) ? url : null;
}

/** Whether a script belongs to the product (not node internals, Stalker or, by default, node_modules). */
function wantedScript(url, includeDeps) {
  if (!url || url.startsWith('node:') || url.startsWith('internal/') || url.startsWith(OWN_DIR)) return false;
  if (!url.startsWith('file://') && !path.isAbsolute(url)) return false;
  if (!includeDeps && url.includes('/node_modules/')) return false;
  return true;
}

class CoverageTracker {
  /**
   * @param {{coverageKeys: string[], coverageIdleMs: number, coverageDeps: boolean, serviceName: string}} cfg
   */
  constructor(cfg) {
    this._cfg = cfg;
    this._isBun = typeof Bun !== 'undefined';
    this._lines = new Lines();
    this._current = null; // { key, attrs, exact }
    this._active = new Map(); // span id -> key of requests in flight
    this._timer = null;
    this._session = null;
    this._counters = null; // Bun: the function entry counters
    this._wholeFiles = new Set(); // Bun: files not instrumented, reported per file
  }

  start() {
    if (this._isBun) {
      this._counters = installBunCounters(this._cfg, (file) => this._wholeFile(file));
      if (this._counters) {
        this._reportEarlyFiles();
        return true;
      }
      // This Bun cannot instrument: report every file whole.
    }
    return this._startSession();
  }

  /** Starts V8 or JavaScriptCore precise coverage through the inspector. */
  _startSession() {
    if (this._session) return true;
    const fail = (err) => {
      this._session = null;
      console.warn(`[stalker] Function Coverage is not available on this runtime: ${err && err.message}`);
      return false;
    };
    try {
      this._session = new inspector.Session();
      this._session.connect();
    } catch (err) {
      return fail(err);
    }
    // Commands are processed in order. The last take starts from zero: what ran while
    // loading the product is not a request.
    this._ready = Promise.all([
      this._post('Profiler.enable'),
      this._post('Profiler.startPreciseCoverage', { callCount: true, detailed: false }),
      this._post('Profiler.takePreciseCoverage'),
    ]).then(() => true, fail);
    return true;
  }

  /**
   * Bun: product files that loaded before this Sensor cannot be instrumented any more. Bun runs the
   * preloads of `bunfig.toml` before those of the command line, so this happens when one of them
   * imports product code. JavaScriptCore still sees the functions that run for the first time from
   * now on, so these files are reported whole, and the user is told how to get all of it.
   */
  _reportEarlyFiles() {
    const early = Object.keys(require.cache).filter((file) => SOURCE_FILE.test(file) && wantedScript(pathToFileURL(file).href, this._cfg.coverageDeps));
    if (early.length === 0) return;
    for (const file of early) this._wholeFile(file);
    const shown = early.slice(0, 3).join(', ') + (early.length > 3 ? ` and ${early.length - 3} more` : '');
    console.warn(
      `[stalker] loaded before the Sensor, so their functions are not counted: ${shown}. ` +
        `Make the Sensor the first entry of \`preload\` in bunfig.toml: "${REGISTER}"`,
    );
  }

  /** Bun: a product file that could not be instrumented. Whole-file data starts with the first one. */
  _wholeFile(file) {
    this._wholeFiles.add(file);
    this._startSession();
  }

  /**
   * Sends one inspector command. The command is issued synchronously, so the snapshot
   * covers exactly what ran before this call, in Node (the reply is synchronous) and in
   * Bun (the reply comes later, but commands are processed in order).
   */
  _post(method, params) {
    return new Promise((resolve, reject) => {
      this._session.post(method, params, (err, result) => (err ? reject(err) : resolve(result)));
    });
  }

  /** What ran since the last take: function counters (Bun) and precise coverage scripts. */
  _take() {
    const counters = this._counters ? this._counters.take() : null; // synchronous: ends the window now
    if (!this._session) return Promise.resolve({ counters, scripts: [] });
    return this._post('Profiler.takePreciseCoverage').then((res) => ({ counters, scripts: res ? res.result : [] }));
  }

  /** The Request Key of a request, from its baggage, or null when it has none. */
  keyOf(parentContext) {
    const bag = propagation.getBaggage(parentContext);
    if (!bag) return null;
    const attrs = {};
    for (const name of this._cfg.coverageKeys) {
      const entry = bag.getEntry(name);
      if (entry) attrs[name] = entry.value;
    }
    const names = Object.keys(attrs);
    if (names.length === 0) return null;
    return { key: names.map((n) => `${n}=${attrs[n]}`).join(','), attrs };
  }

  /** A server span starts. */
  enter(spanId, parentContext) {
    const next = this.keyOf(parentContext);
    if (!next) return;
    this._clearTimer();
    if (!this._current || this._current.key !== next.key) {
      const overlapped = [...this._active.values()].some((k) => k !== next.key);
      this._flush(this._current && overlapped ? { ...this._current, exact: false } : this._current);
      this._current = { ...next, exact: !overlapped };
    } else if ([...this._active.values()].some((k) => k !== next.key)) {
      this._current.exact = false;
    }
    this._active.set(spanId, next.key);
  }

  /** A server span ends. */
  leave(spanId) {
    if (!this._active.delete(spanId)) return;
    if (this._active.size === 0) this._armTimer();
  }

  _armTimer() {
    this._clearTimer();
    this._timer = setTimeout(() => this.flush(), this._cfg.coverageIdleMs);
    this._timer.unref();
  }

  _clearTimer() {
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
  }

  /** Takes a delta and files it under the current Request Key. Resolves when it is emitted. */
  flush() {
    this._clearTimer();
    const owner = this._current;
    this._current = null;
    return this._flush(owner);
  }

  /** Issues the take now, files the result under `owner` when it arrives. */
  _flush(owner) {
    if (!this._session && !this._counters) return Promise.resolve();
    return this._take()
      .then((taken) => this._file(owner, taken))
      .catch((err) => console.warn(`[stalker] taking Function Coverage failed: ${err && err.stack}`));
  }

  _file(owner, { counters, scripts }) {
    if (!owner) return; // ran outside any keyed request: dropped
    if (counters) {
      for (const [file, functions] of counters) {
        functions.sort((a, b) => a.line - b.line || a.column - b.column);
        this._emit(owner, file, functions, 'function');
      }
    }
    for (const script of scripts) {
      if (!wantedScript(script.url, this._cfg.coverageDeps)) continue;
      const file = toFilePath(script.url);
      // With counters, JavaScriptCore's data is used only for the files they could not cover.
      if (this._counters && !(file && this._wholeFiles.has(file))) continue;
      const functions = [];
      let ran = false;
      for (const fn of script.functions) {
        const range = fn.ranges[0];
        if (!range || range.count <= 0) continue;
        ran = true;
        if (this._isBun) break; // one whole-script entry; per-function counts do not exist
        const pos = file ? this._lines.at(file, range.startOffset) : null;
        const end = file ? this._lines.at(file, range.endOffset) : null;
        functions.push({
          name: fn.functionName || '(anonymous)',
          line: pos ? pos.line : null,
          column: pos ? pos.column : null,
          endLine: end?.line,
          endColumn: end?.column,
          count: range.count,
        });
      }
      if (!ran) continue;
      this._emit(owner, file ?? script.url, functions, this._isBun ? 'script' : 'function');
    }
  }

  _emit(owner, filepath, functions, granularity) {
    const base = {
      ...owner.attrs,
      'stalker.signal': SIGNAL,
      'stalker.request_key': owner.key,
      'code.filepath': filepath,
      'stalker.coverage.granularity': granularity,
      'stalker.coverage.exact': owner.exact,
      'service.name': this._cfg.serviceName,
    };
    const chunks = [];
    for (let i = 0; i < Math.max(functions.length, 1); i += FUNCTIONS_PER_RECORD) {
      chunks.push(functions.slice(i, i + FUNCTIONS_PER_RECORD));
    }
    for (const chunk of chunks) {
      logs.getLogger('@slopkit/stalker/coverage').emit({
        context: ROOT_CONTEXT, // not the request that triggered the take
        severityNumber: SeverityNumber.INFO,
        severityText: 'INFO',
        body: JSON.stringify({ functions: chunk }),
        attributes: base,
      });
    }
  }
}

/**
 * Span processor that tells the tracker when keyed server requests start and end.
 */
class CoverageSpanProcessor {
  constructor(tracker) {
    this._tracker = tracker;
  }
  onStart(span, parentContext) {
    if (span.kind === SpanKind.SERVER) this._tracker.enter(span.spanContext().spanId, parentContext);
  }
  onEnd(span) {
    if (span.kind === SpanKind.SERVER) this._tracker.leave(span.spanContext().spanId);
  }
  forceFlush() {
    return Promise.resolve();
  }
  shutdown() {
    return Promise.resolve();
  }
}

module.exports = { CoverageTracker, CoverageSpanProcessor, wantedScript, Lines };
