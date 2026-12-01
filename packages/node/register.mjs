// node --import @slopkit/stalker/register app.mjs
// bun --preload @slopkit/stalker/register app.ts
//
// Node needs import-in-the-middle's loader hook so that ES modules are
// instrumented too. It must be registered before the SDK starts.
import { register } from 'node:module';
import { createRequire } from 'node:module';

if (typeof Bun === 'undefined' && typeof register === 'function') {
  try {
    register('@opentelemetry/instrumentation/hook.mjs', import.meta.url);
  } catch (err) {
    console.warn('[stalker] ESM loader hook not registered; ES modules are not instrumented:', err.message);
  }
}

createRequire(import.meta.url)('./src/start.cjs').start();
