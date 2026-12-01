'use strict';

const { context, propagation } = require('@opentelemetry/api');
const { keyMatcher } = require('./config.cjs');

function baggageAttributes(ctx, matches) {
  const out = {};
  const bag = propagation.getBaggage(ctx);
  if (!bag) return out;
  for (const [key, entry] of bag.getAllEntries()) {
    if (matches(key)) out[key] = entry.value;
  }
  return out;
}

/**
 * Copies baggage entries (for example `hunt.scenario`, `hunt.step`) onto every
 * span as attributes. rat stores a span's own attributes only, not its resource,
 * so `service.name` is stamped on each span too.
 */
class BaggageSpanProcessor {
  constructor(patterns, serviceName) {
    this._matches = keyMatcher(patterns);
    this._serviceName = serviceName;
  }
  onStart(span, parentContext) {
    span.setAttribute('service.name', this._serviceName);
    span.setAttributes(baggageAttributes(parentContext, this._matches));
  }
  onEnd() {}
  forceFlush() {
    return Promise.resolve();
  }
  shutdown() {
    return Promise.resolve();
  }
}

/** Same for log records, so logs can be filed under the same Request Key. */
class BaggageLogRecordProcessor {
  constructor(patterns, serviceName) {
    this._matches = keyMatcher(patterns);
    this._serviceName = serviceName;
  }
  onEmit(record, ctx) {
    record.setAttribute('service.name', this._serviceName);
    record.setAttributes(baggageAttributes(ctx ?? context.active(), this._matches));
  }
  forceFlush() {
    return Promise.resolve();
  }
  shutdown() {
    return Promise.resolve();
  }
}

module.exports = { BaggageSpanProcessor, BaggageLogRecordProcessor, baggageAttributes };
