'use strict';

const util = require('node:util');
const { logs, SeverityNumber } = require('@opentelemetry/api');

const LEVELS = {
  debug: [SeverityNumber.DEBUG, 'DEBUG'],
  log: [SeverityNumber.INFO, 'INFO'],
  info: [SeverityNumber.INFO, 'INFO'],
  warn: [SeverityNumber.WARN, 'WARN'],
  error: [SeverityNumber.ERROR, 'ERROR'],
};

/**
 * Sends console.debug/log/info/warn/error to rat as log records, inside the
 * active span's trace context. The original console output is untouched.
 */
function captureConsole() {
  const logger = logs.getLogger('@slopkit/stalker/console');
  for (const [method, [severityNumber, severityText]] of Object.entries(LEVELS)) {
    const original = console[method];
    if (typeof original !== 'function' || original.__stalker) continue;
    const wrapped = function (...args) {
      try {
        logger.emit({
          severityNumber,
          severityText,
          body: util.format(...args),
          attributes: { 'log.source': `console.${method}` },
        });
      } catch {
        // Logging must never break the product.
      }
      return original.apply(this, args);
    };
    wrapped.__stalker = true;
    console[method] = wrapped;
  }
}

module.exports = { captureConsole };
