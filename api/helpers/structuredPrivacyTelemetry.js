'use strict';

const ALLOWED = new Map([
  ['schema', new Set(['communication_v1'])],
  ['event', new Set(['correction_governance'])],
  ['axis', new Set(['caregiver_correction'])],
  ['outcome', new Set(['ok', 'conflict', 'blocked', 'denied', 'error'])],
  ['stage', new Set(['list', 'snapshot', 'snapshot_ack', 'draft', 'submit', 'withdraw', 'review', 'revoke'])],
  ['latencyBucket', new Set(['lt_10ms', 'lt_100ms', 'lt_1s', 'gte_1s'])],
  ['count', new Set([1])]
]);

function rebuild(payload) {
  try {
    if (!payload) return null;
    const prototype = Object.getPrototypeOf(payload);
    if (prototype !== null && prototype !== Object.prototype) return null;
    const keys = Reflect.ownKeys(payload);
    if (keys.length !== ALLOWED.size) return null;

    const clean = Object.create(null);
    for (const key of keys) {
      const values = ALLOWED.get(key);
      if (!values) return null;
      const descriptor = Object.getOwnPropertyDescriptor(payload, key);
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value') ||
          !values.has(descriptor.value)) return null;
      clean[key] = descriptor.value;
    }
    return clean;
  } catch (_) {
    return null;
  }
}

function createStructuredPrivacyTelemetry(write) {
  let rejectedCount = 0;

  function reject() {
    rejectedCount = Math.min(Number.MAX_SAFE_INTEGER, rejectedCount + 1);
    return false;
  }

  function dispatch(payload) {
    const clean = rebuild(payload);
    if (!clean) return reject();
    try {
      write(JSON.stringify(clean) + '\n');
      return true;
    } catch (_) {
      // A sink failure must not change the application response or log its exception.
      return false;
    }
  }

  return {
    emit(payload) {
      const clean = rebuild(payload);
      return clean ? dispatch(clean) : reject();
    },
    getRejectedCount: () => rejectedCount
  };
}

function latencyBucket(milliseconds) {
  if (milliseconds < 10) return 'lt_10ms';
  if (milliseconds < 100) return 'lt_100ms';
  if (milliseconds < 1000) return 'lt_1s';
  return 'gte_1s';
}

module.exports = { createStructuredPrivacyTelemetry, latencyBucket };
