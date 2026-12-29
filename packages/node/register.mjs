// node --import @slopkit/stalker/register app.mjs
// bun --preload @slopkit/stalker/register app.ts
//
// Node needs import-in-the-middle's loader hooks so that ES modules are
// instrumented too. They must be registered before the SDK starts.
import module, { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/**
 * import-in-the-middle's synchronous loader, or null where only the asynchronous one works.
 *
 * It is loaded from where @opentelemetry/instrumentation finds it: the hooks only reach the
 * instrumentations when both use the same copy. `require`, because a top-level `await` here would let
 * a product that imports this file run its next import before the Sensor has started.
 */
function syncLoader() {
  if (typeof module.registerHooks !== 'function') return null; // Node before 22.15
  try {
    const requireFromOtel = createRequire(require.resolve('@opentelemetry/instrumentation'));
    const loader = requireFromOtel('import-in-the-middle/register-hooks.mjs');
    return loader.supportsSyncHooks() ? loader : null;
  } catch {
    return null; // import-in-the-middle 3.0, which @opentelemetry/instrumentation also accepts, has no such file
  }
}

if (typeof Bun === 'undefined') {
  try {
    const loader = syncLoader();
    if (loader) loader.register();
    // Deprecated since Node 26, and the only way on Node older than 22.22.3, 24.11.1 or 25.1.0.
    else module.register('@opentelemetry/instrumentation/hook.mjs', import.meta.url);
  } catch (err) {
    console.warn('[stalker] ESM loader hook not registered; ES modules are not instrumented:', err.message);
  }
}

require('./src/start.cjs').start();
