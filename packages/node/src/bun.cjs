'use strict';

// Bun.serve and Bun's native fetch emit no diagnostics_channel events, so no
// OpenTelemetry instrumentation sees them. This wraps both:
//   - Bun.serve: a SERVER span per request, parented on the incoming traceparent/baggage
//   - fetch:     a CLIENT span per call, with traceparent/baggage injected into the request
// Covered: Bun.serve `fetch` and `routes` function handlers (also after `server.reload`),
// the global `fetch`. Not covered: WebSocket messages, body streaming time, static
// `routes` Responses, `node:http` servers in Bun (those go through the Node instrumentation).

const {
  context,
  propagation,
  trace,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
} = require('@opentelemetry/api');
const { isTracingSuppressed } = require('@opentelemetry/core');

const SCOPE = '@slopkit/stalker/bun';

const headersGetter = {
  get: (carrier, key) => carrier.get(key) ?? undefined,
  keys: (carrier) => [...carrier.keys()],
};
const headersSetter = { set: (carrier, key, value) => carrier.set(key, value) };

function markError(span, err) {
  span.recordException(err instanceof Error ? err : new Error(String(err)));
  span.setStatus({ code: SpanStatusCode.ERROR, message: err && err.message });
}

function finishWithResponse(span, res) {
  if (res && typeof res.status === 'number') {
    span.setAttribute('http.response.status_code', res.status);
    if (res.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
  }
  span.end();
  return res;
}

function wrapHandler(tracer, handler, route) {
  if (typeof handler !== 'function' || handler.__stalker) return handler;
  const wrapped = function (req, server) {
    const url = new URL(req.url);
    const parent = propagation.extract(ROOT_CONTEXT, req.headers, headersGetter);
    const attributes = {
      'http.request.method': req.method,
      'url.path': url.pathname,
      'url.scheme': url.protocol.replace(/:$/, ''),
      'server.address': url.hostname,
      'server.port': Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
    };
    const ua = req.headers.get('user-agent');
    if (ua) attributes['user_agent.original'] = ua;
    if (route) attributes['http.route'] = route;
    try {
      const addr = server && server.requestIP && server.requestIP(req);
      if (addr) attributes['client.address'] = addr.address;
    } catch {}
    const span = tracer.startSpan(
      route ? `${req.method} ${route}` : req.method,
      { kind: SpanKind.SERVER, attributes },
      parent,
    );
    const ctx = trace.setSpan(parent, span);
    let result;
    try {
      result = context.with(ctx, () => handler.call(this, req, server));
    } catch (err) {
      markError(span, err);
      span.end();
      throw err;
    }
    if (result && typeof result.then === 'function') {
      return result.then(
        (res) => finishWithResponse(span, res),
        (err) => {
          markError(span, err);
          span.end();
          throw err;
        },
      );
    }
    return finishWithResponse(span, result);
  };
  wrapped.__stalker = true;
  return wrapped;
}

function wrapRoutes(tracer, routes) {
  if (!routes || typeof routes !== 'object') return routes;
  const out = {};
  for (const [pattern, value] of Object.entries(routes)) {
    if (typeof value === 'function') {
      out[pattern] = wrapHandler(tracer, value, pattern);
    } else if (value && typeof value === 'object' && !(value instanceof Response)) {
      // { GET: handler, POST: handler }
      const perMethod = {};
      for (const [method, h] of Object.entries(value)) {
        perMethod[method] = wrapHandler(tracer, h, pattern);
      }
      out[pattern] = perMethod;
    } else {
      out[pattern] = value;
    }
  }
  return out;
}

function wrapOptions(tracer, options) {
  if (!options || typeof options !== 'object') return options;
  const next = { ...options };
  if (typeof options.fetch === 'function') next.fetch = wrapHandler(tracer, options.fetch);
  if (options.routes) next.routes = wrapRoutes(tracer, options.routes);
  return next;
}

function instrumentServe(tracer) {
  const nativeServe = Bun.serve;
  if (nativeServe.__stalker) return;
  const serve = function serve(options, ...rest) {
    const server = nativeServe.call(this, wrapOptions(tracer, options), ...rest);
    const reload = server.reload;
    if (typeof reload === 'function') {
      server.reload = function (next, ...more) {
        return reload.call(this, wrapOptions(tracer, next), ...more);
      };
    }
    return server;
  };
  serve.__stalker = true;
  Bun.serve = serve; // writable but not configurable in Bun
}

function instrumentFetch(tracer, nativeFetch) {
  if (nativeFetch.__stalker) return;
  const wrapped = function fetch(input, init) {
    if (isTracingSuppressed(context.active())) return nativeFetch(input, init);
    const request = input instanceof Request ? input : null;
    const method = (init && init.method) || (request && request.method) || 'GET';
    let url;
    try {
      url = new URL(request ? request.url : String(input));
    } catch {
      return nativeFetch(input, init);
    }
    const span = tracer.startSpan(method, {
      kind: SpanKind.CLIENT,
      attributes: {
        'http.request.method': method,
        'url.full': `${url.origin}${url.pathname}`,
        'server.address': url.hostname,
        'server.port': Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
      },
    });
    const ctx = trace.setSpan(context.active(), span);
    const headers = new Headers((init && init.headers) || (request && request.headers) || undefined);
    propagation.inject(ctx, headers, headersSetter);
    let call;
    if (request && !(init && init.headers)) {
      call = () => nativeFetch(new Request(request, { headers }), init);
    } else {
      call = () => nativeFetch(input, { ...init, headers });
    }
    let promise;
    try {
      promise = context.with(ctx, call);
    } catch (err) {
      markError(span, err);
      span.end();
      throw err;
    }
    return promise.then(
      (res) => finishWithResponse(span, res),
      (err) => {
        markError(span, err);
        span.end();
        throw err;
      },
    );
  };
  wrapped.__stalker = true;
  Object.assign(wrapped, nativeFetch);
  if (nativeFetch.preconnect) wrapped.preconnect = nativeFetch.preconnect.bind(nativeFetch);
  globalThis.fetch = wrapped;
}

/** @param {typeof fetch} nativeFetch the fetch captured before any wrapping */
function installBun(nativeFetch) {
  if (typeof Bun === 'undefined') return false;
  const tracer = trace.getTracer(SCOPE);
  instrumentServe(tracer);
  instrumentFetch(tracer, nativeFetch);
  return true;
}

module.exports = { installBun };
