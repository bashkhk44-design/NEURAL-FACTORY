'use strict';

// Provider and database error messages are untrusted: they may contain tokens,
// credentials, request headers, URLs, or customer data. Persist only a fixed,
// non-sensitive summary. Keep the original Error object in memory for control
// flow, but never serialize its message into logs or durable failure fields.
function safeErrorSummary(_error, fallback = 'Operation failed') {
  if (typeof fallback !== 'string' || !/^[A-Za-z][A-Za-z0-9 ]{0,79}$/.test(fallback)) {
    throw new TypeError('A fixed safe error summary is required');
  }
  return fallback;
}

module.exports = { safeErrorSummary };
