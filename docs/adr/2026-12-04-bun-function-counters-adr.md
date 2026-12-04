# ADR: Bun Function Coverage counts function entries with an `onLoad` instrumentation hook

**Status:** Accepted  
**Date:** 2026-12-04  
**Deciders:** SlopKit maintainers  

## Context

Under Bun, Function Coverage was per file only (see [the Function Coverage ADR](./2026-12-01-function-coverage-adr.md)), so a Mapping Run of a Bun web listed no functions per Step. Checked on Bun 1.4.4: `Profiler.takePreciseCoverage` returns one entry per script with an empty function name and offsets into the text Bun printed after transpiling TypeScript. Stalker cannot read that text, so it cannot turn offsets into the lines and names of the product's source. `Bun.plugin`'s `onLoad` hook sees every `.ts`/`.js` file the product imports after the preload and can return different text for it.

## Decision

- With `STALKER_COVERAGE=1` under Bun, the preload registers a `Bun.plugin` `onLoad` hook that returns each product file with one counter bump (`__stalkerCov[n]++`) inserted at the start of every function body (`;`-statement for block bodies, a `<0?0:` prefix for expression-bodied arrows).
- A small tokenizer and structural walk (`function-finder.cjs`) finds the function bodies; it has no dependency, and a test compares its function starts to V8 precise coverage on a file with every function form.
- Insertions never add a newline, so the line of every function, stack trace and record is the line of the original source.
- The counters are one `Uint32Array`. A delta reads and zeroes it at the same moments as the V8 delta on Node, and files records of the same shape (`granularity=function`).
- Every instrumented file is run through Bun's own transpiler. A counter that does not survive (it sat in a type) is dropped. A file that still does not parse, and every JSX/TSX file, is left uninstrumented and reported whole (`granularity=script`) from JavaScriptCore's precise coverage, which is started only when such a file appears.
- Stalker's own files and `node_modules` (unless `STALKER_COVERAGE_DEPS=1`) are not instrumented.

## Alternatives considered

- **Map JavaScriptCore's offsets back to source with a source map.** Not found in Bun 1.4.4 as something a preload can read. **Rejected.**
- **A full parser (`Bun.Transpiler.scan`, acorn, typescript).** `Bun.Transpiler` exposes no function positions, and a parser is a dependency the preload must carry. **Rejected for a finder plus a transpile check.**
- **Run the Bun product under Node for Mapping Runs.** A different runtime from the one the product ships on. **Rejected as the only answer.**
- **`bun:jsc` sampling profiler.** Statistical; it misses short calls. **Not done.**
- **`bun build` the product with counters.** Changes how the product is started. **Rejected.**

## Consequences

- Function-level data under Bun needs no change to the product's start command beyond the preload it already has.
- The cost moves to load time (a tokenizer pass and one transpile per file) and to one array increment per call. Not measured on a real product.
- The finder is not a full parser. A source it misreads either fails the transpile check and falls back to whole-file, or, in the worst case, a function is missing or misnamed. The finder test and the transpile check bound this; a JavaScript form it mishandles is a bug to fix there.
- JSX/TSX files are reported whole until the finder reads JSX.
- Files that load before the preload has run are not counted.
