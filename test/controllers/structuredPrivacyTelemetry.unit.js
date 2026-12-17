'use strict';

const assert = require('assert').strict;
const { createStructuredPrivacyTelemetry, latencyBucket } = require('../../api/helpers/structuredPrivacyTelemetry');

const allowed = {
  schema: 'communication_v1', event: 'correction_governance', axis: 'caregiver_correction',
  outcome: 'ok', stage: 'review', latencyBucket: 'lt_10ms', count: 1
};

describe('structured privacy telemetry', function() {
  it('emits only a rebuilt event with allowed fields and primitive values', function() {
    const output = [];
    const telemetry = createStructuredPrivacyTelemetry(line => output.push(line));
    const source = { ...allowed };
    assert.equal(telemetry.emit(source), true);
    source.event = 'changed after sending';
    assert.deepEqual(output.map(line => JSON.parse(line)), [allowed]);
    assert.equal(telemetry.getRejectedCount(), 0);
    assert.deepEqual([0, 10, 100, 1000].map(latencyBucket), ['lt_10ms', 'lt_100ms', 'lt_1s', 'gte_1s']);
  });

  it('drops complete canary events across all keys and values without serializing or retaining any input', function() {
    const output = [];
    const telemetry = createStructuredPrivacyTelemetry(line => output.push(line));
    const canaries = [
      ['patientName', 'Synthetic Patient 李示例'],
      ['phone', '13900000000'],
      ['medication', 'CANARY 二甲双胍'],
      ['audioPath', 'D:/synthetic/private/recording-canary.wav'],
      ['url', 'https://example.invalid/private-canary.pcm'],
      ['pcm', Buffer.from('PCM_CANARY_BYTES')],
      ['transcript', 'free transcript canary'],
      ['message', 'unexpected error canary'],
      ['userId', 'canary-user-id'],
      ['stableHash', '0123456789abcdef'.repeat(4)]
    ];
    let attempts = 0;
    function reject(payload) {
      attempts++;
      assert.equal(telemetry.emit(payload), false);
    }
    for (const [key, value] of canaries) {
      reject({ ...allowed, [key]: value });
      for (const field of Object.keys(allowed)) reject({ ...allowed, [field]: value });
    }
    reject({ ...allowed, count: 13900000000 });
    reject({ ...allowed, count: 2 });
    reject({ ...allowed, [Symbol('hidden')]: canaries[0][1] });
    reject(Object.defineProperty({ ...allowed }, 'debug', { value: canaries[0][1] }));
    reject(Object.assign(Object.create({ transcript: canaries[0][1] }), allowed));
    let touched = false;
    reject(Object.defineProperty({ ...allowed }, 'event', {
      enumerable: true, get() { touched = true; throw new Error(canaries[0][1]); }
    }));
    assert.equal(touched, false);
    reject(new Proxy(allowed, { ownKeys() { throw new Error(canaries[0][1]); } }));
    assert.equal(telemetry.getRejectedCount(), attempts);
    assert.deepEqual(output, []);
    assert.equal(telemetry.emit(allowed), true);
    const serialized = output.join('') + JSON.stringify(telemetry.getRejectedCount());
    for (const [key, value] of canaries) {
      assert.ok(!serialized.includes(key));
      assert.ok(!serialized.includes(String(value)));
    }
    assert.deepEqual(output.map(line => JSON.parse(line)), [allowed]);
  });

  it('drops sink failures without returning or logging an exception string', function() {
    const telemetry = createStructuredPrivacyTelemetry(() => { throw new Error('synthetic exception with audio path'); });
    assert.equal(telemetry.emit(allowed), false);
    assert.equal(telemetry.getRejectedCount(), 0);
  });
});
