'use strict';

// Function Coverage on Bun, by counting function entries.
//
// JavaScriptCore's precise coverage cannot be mapped back to the source: it reports no function
// names, and its offsets point into text that Bun printed after transpiling, which Stalker cannot
// read. So under Bun, a `Bun.plugin` `onLoad` hook inserts one counter bump at the start of every
// function body of the product's files (`function-finder.cjs` finds them):
//
//   function pay(x) { __stalkerCov[12]++; ...      (statement bodies)
//   (x) => __stalkerCov[13]++<0?0:x + 1            (expression bodies)
//
// An insertion never adds a newline, so line numbers of the original source stay right. The
// counters live in one typed array that the Sensor snapshots and zeroes, exactly like the V8
// precise-coverage deltas of the Node path.
//
// Every instrumented file is checked: the instrumented text is transpiled by Bun's own
// transpiler, and a counter that does not survive (it landed in a type) is taken out again. A
// file that cannot be instrumented (text the finder cannot read) is left as it was and
// reported as a whole file by the fallback in `coverage.cjs`.

const fs = require('node:fs');
const path = require('node:path');
const { findFunctions } = require('./function-finder.cjs');

const GLOBAL = '__stalkerCov';
const OWN_DIR = path.resolve(__dirname, '..') + path.sep;
// Bun's printer writes a round index like 10000 as 1e4.
const COUNTER = new RegExp(`${GLOBAL}\\[([0-9.e+]+)\\]`, 'g');
// Bun reads JSX in .js files too (not in .mjs or .cjs), so they need the `jsx` loader, not `js`.
const LOADERS = { '.ts': 'ts', '.mts': 'ts', '.cts': 'ts', '.js': 'jsx', '.mjs': 'js', '.cjs': 'js', '.tsx': 'tsx', '.jsx': 'jsx' };

class LineTable {
  constructor(src) {
    this.starts = [0];
    for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) this.starts.push(i + 1);
  }
  /** Offset -> 1-based line and column. */
  at(offset) {
    let lo = 0;
    let hi = this.starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo + 1, column: offset - this.starts[lo] + 1 };
  }
}

/**
 * Inserts the counters. `fns` are findFunctions() results with an `id` each.
 * @returns {{text: string, spans: Map<number, [number, number]>}} the new text, and where each counter sits in it
 */
function insertCounters(src, fns) {
  const sorted = [...fns].sort((a, b) => a.at - b.at || a.start - b.start);
  const spans = new Map();
  let out = '';
  let last = 0;
  for (const fn of sorted) {
    out += src.slice(last, fn.at);
    const add = fn.mode === 'stmt' ? `${GLOBAL}[${fn.id}]++;` : `${GLOBAL}[${fn.id}]++<0?0:`;
    spans.set(fn.id, [out.length, out.length + add.length]);
    out += add;
    last = fn.at;
  }
  return { text: out + src.slice(last), spans };
}

class BunCounters {
  /**
   * @param {{coverageDeps: boolean}} cfg
   * @param {(file: string) => void} onFallback called for a product file that is left whole
   */
  constructor(cfg, onFallback) {
    this._cfg = cfg;
    this._onFallback = onFallback;
    this._fns = []; // id -> {file, name, line, column}
    this._counts = new Uint32Array(1024);
    this._files = new Set(); // instrumented files
    globalThis[GLOBAL] = this._counts;
  }

  /** Product files only: not Stalker itself, and not dependencies unless asked. */
  wants(file) {
    if (file.startsWith(OWN_DIR)) return false;
    if (!this._cfg.coverageDeps && file.includes(`${path.sep}node_modules${path.sep}`)) return false;
    return true;
  }

  isInstrumented(file) {
    return this._files.has(file);
  }

  _reserve(count) {
    const need = this._fns.length + count;
    if (need <= this._counts.length) return;
    let size = this._counts.length;
    while (size < need) size *= 2;
    const bigger = new Uint32Array(size);
    bigger.set(this._counts);
    this._counts = bigger;
    globalThis[GLOBAL] = bigger;
  }

  /**
   * @returns {string | null} the instrumented text, or null when the file is left as it is
   */
  instrument(file, src, loader) {
    const found = findFunctions(src, { typescript: loader === 'ts' || loader === 'tsx', jsx: loader === 'jsx' || loader === 'tsx' });
    if (!found.ok) return null;
    if (found.functions.length === 0) return src; // nothing to count
    // `error`: Bun throws its warnings too, and `<a {...props} key={k} />` is only a warning.
    const transpiler = new Bun.Transpiler({ loader, logLevel: 'error' });
    let live = found.functions;
    const base = this._fns.length;
    for (let round = 0; round < 8; round++) {
      live.forEach((fn, i) => (fn.id = base + i));
      this._reserve(live.length);
      const { text, spans } = insertCounters(src, live);
      let printed;
      try {
        printed = transpiler.transformSync(text);
      } catch (err) {
        // Some counters broke the file (they sat in a type). Take out the ones on the lines the
        // errors point at.
        const bad = new Set();
        const lines = new LineTable(text);
        for (const e of err.errors ?? [err]) {
          const line = e && e.position && e.position.line;
          if (typeof line !== 'number' || line < 1 || line > lines.starts.length) continue;
          const from = lines.starts[line - 1];
          const to = lines.starts[line] ?? text.length;
          for (const [id, [a, b]] of spans) if (a < to && b > from) bad.add(id);
        }
        const rest = live.filter((fn) => !bad.has(fn.id));
        if (bad.size === 0 || rest.length === live.length) return null; // cannot tell which
        live = rest;
        if (live.length === 0) return null;
        continue;
      }
      const seen = new Set();
      for (const m of printed.matchAll(COUNTER)) seen.add(Number(m[1]));
      const kept = live.filter((fn) => seen.has(fn.id));
      if (kept.length === live.length) {
        const lines = new LineTable(src);
        for (const fn of live) {
          const pos = lines.at(fn.start);
          this._fns.push({ file, name: fn.name, line: pos.line, column: pos.column });
        }
        this._files.add(file);
        return text;
      }
      live = kept; // some counters sat in types and were erased: drop those and check again
      if (live.length === 0) return null;
    }
    return null;
  }

  /** The functions that ran since the last take, per file, and zeroes the counters. */
  take() {
    const byFile = new Map();
    const n = this._fns.length;
    for (let id = 0; id < n; id++) {
      const count = this._counts[id];
      if (count === 0) continue;
      const fn = this._fns[id];
      let list = byFile.get(fn.file);
      if (!list) byFile.set(fn.file, (list = []));
      list.push({ name: fn.name, line: fn.line, column: fn.column, count });
    }
    this._counts.fill(0, 0, n);
    return byFile;
  }
}

function loaderFor(file) {
  return LOADERS[path.extname(file)];
}

/**
 * Registers the `onLoad` hook. Must run before the product's first file loads (a preload does).
 * @returns {BunCounters | null} null when this Bun cannot do it
 */
function installBunCounters(cfg, onFallback) {
  if (typeof Bun === 'undefined' || typeof Bun.plugin !== 'function' || typeof Bun.Transpiler !== 'function') return null;
  const counters = new BunCounters(cfg, onFallback);
  const filter = cfg.coverageDeps ? /\.[cm]?[jt]sx?$/ : /^(?!.*[\\/]node_modules[\\/]).*\.[cm]?[jt]sx?$/;
  Bun.plugin({
    name: '@slopkit/stalker/coverage',
    setup(build) {
      build.onLoad({ filter }, (args) => {
        const file = args.path;
        const loader = loaderFor(file) ?? 'js';
        let src = fs.readFileSync(file, 'utf8');
        if (counters.wants(file)) {
          let text = null;
          try {
            text = counters.instrument(file, src, loader);
          } catch {}
          if (text !== null) src = text;
          else onFallback(file);
        }
        return { contents: src, loader };
      });
    },
  });
  return counters;
}

module.exports = { installBunCounters, BunCounters, insertCounters, GLOBAL };
