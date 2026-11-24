'use strict';
const assert = require('assert').strict;
const { EventEmitter } = require('events');
const { createCareAiMetering, OPERATIONS } = require('../../api/helpers/careAiMetering');
// Generic metering lifecycle stays compatible; replayable text is covered by HTTP tests.
function fixture() {
  const calls = []; let receipt = null;
  const service = {
    reserve: async () => receipt ? { ...receipt, duplicate: true } : (receipt = { status: 'reserved' }),
    settle: async (funding, actor, request, units) => { calls.push(units); receipt.status = units ? 'settled' : 'released'; }
  };
  const middleware = createCareAiMetering({ env: { CARE_NEXT_ENABLED: 'true', CARE_AI_PRICE_POLICY: JSON.stringify({ editPhrase: { reservationUnits: 10, fixedUnits: 1, tokensPerUnit: 10 } }) },
    runtimeFactory: () => service, authorizeProfile: async () => {} });
  const req = { user: { id: 'actor' }, headers: { 'x-care-funding-id': 'fund', 'x-care-profile-id': 'patient', 'idempotency-key': 'request' },
    swagger: { operation: { operationId: 'editPhrase' } }, body: { labels: ['合成'] } };
  const res = new EventEmitter(); res.statusCode = 200; res.set = () => res;
  res.status = code => { res.statusCode = code; return res; }; res.json = value => { res.body = value; return res; };
  return { middleware, req, res, calls };
}
describe('AI quota request lifecycle', () => {
  it('refuses every online AI operation when trial and family billing flags disagree', async () => {
    for (const enabled of [undefined, 'false']) {
      const middleware = createCareAiMetering({ env: {
        CARE_PUBLIC_TRIAL_ENABLED: 'true', CARE_NEXT_ENABLED: enabled
      }, runtimeFactory: () => assert.fail('must not reserve'),
      authorizeProfile: () => assert.fail('must not authorize') });
      for (const operationId of OPERATIONS) {
        const f = fixture();
        const headers = {};
        f.res.set = (key, value) => { headers[key] = value; return f.res; };
        f.req.swagger.operation.operationId = operationId;
        await middleware(f.req, f.res, () => assert.fail('must not call provider'));
        assert.equal(f.res.statusCode, 503);
        assert.equal(f.res.body.code, 'CARE_TRIAL_CONFIGURATION_INVALID');
        assert.equal(headers['Cache-Control'], 'no-store');
      }
    }
  });
  it('preserves non-AI requests and explicitly non-trial legacy behavior', async () => {
    for (const [env, operationId] of [
      [{ CARE_PUBLIC_TRIAL_ENABLED: 'true' }, 'health'],
      [{ CARE_PUBLIC_TRIAL_ENABLED: 'false' }, 'generateCommunicationSentences']
    ]) {
      const f = fixture(); let continued = false;
      f.req.headers = {};
      f.req.swagger.operation.operationId = operationId;
      await createCareAiMetering({ env })(f.req, f.res, () => { continued = true; });
      assert.equal(continued, true);
    }
  });
  it('refuses stable Care text requests when family billing is disabled instead of falling through to legacy', async () => {
    for (const operationId of ['generateCommunicationSentences', 'resegmentCommunicationText']) {
      for (const headers of [
        { 'idempotency-key': 'cai_' + 'a'.repeat(64) },
        { 'x-care-profile-id': 'patient' },
        { 'x-care-funding-id': 'fund' }
      ]) {
        const f = fixture(); f.req.headers = headers; f.req.swagger.operation.operationId = operationId;
        await createCareAiMetering({ env: { CARE_NEXT_ENABLED: 'false' },
          authorizeProfile: () => assert.fail('must not authorize'),
          runtimeFactory: () => assert.fail('must not reserve') })(f.req, f.res,
          () => assert.fail('must not execute the provider or legacy meter'));
        assert.equal(f.res.statusCode, 503);
        assert.equal(f.res.body.code, 'CARE_TRIAL_CONFIGURATION_INVALID');
      }
    }
  });
  it('releases validation or configuration failures before any provider execution', async () => {
    const f = fixture(); await f.middleware(f.req, f.res, () => {});
    f.res.statusCode = 503; f.res.emit('finish'); await Promise.resolve();
    assert.deepEqual(f.calls, [0]);
  });
  it('retains uncertain provider timeouts for explicit reconciliation', async () => {
    const f = fixture(); await f.middleware(f.req, f.res, () => {});
    f.req.careUsage.markProviderStarted(); f.res.statusCode = 504; f.res.emit('finish');
    assert.deepEqual(f.calls, []);
    await f.middleware(f.req, f.res, () => assert.fail('provider must not execute twice'));
    assert.equal(f.res.body.code, 'AI_REQUEST_PENDING_RECONCILIATION');
  });
  it('settles observed usage once and rejects an identical completed request', async () => {
    const f = fixture(); await f.middleware(f.req, f.res, () => {});
    f.req.careUsage.markProviderStarted(); await f.req.careUsage.observe({ reported: true, totalTokens: 23 });
    f.res.emit('finish'); await Promise.resolve(); assert.deepEqual(f.calls, [3]);
    await f.middleware(f.req, f.res, () => assert.fail('provider must not execute twice'));
    assert.equal(f.res.body.code, 'AI_REQUEST_ALREADY_COMPLETED');
  });
  it('rejects missing explicit funding before reserving any balance', async () => {
    const f = fixture(); delete f.req.headers['x-care-funding-id'];
    await f.middleware(f.req, f.res, () => assert.fail('missing funding'));
    assert.equal(f.res.body.code, 'EXPLICIT_FUNDING_REQUIRED'); assert.deepEqual(f.calls, []);
  });
  it('settles a known provider response rejected by source validation without a second execution', async () => {
    const f = fixture(); await f.middleware(f.req, f.res, () => {});
    f.req.careUsage.markProviderStarted();
    await f.req.careUsage.observe({ reported: true, totalTokens: 23 });
    f.res.statusCode = 502; f.res.emit('finish'); f.res.emit('close'); await Promise.resolve();
    assert.deepEqual(f.calls, [3]);
    await f.middleware(f.req, f.res, () => assert.fail('known rejected response must not execute twice'));
    assert.equal(f.res.body.code, 'AI_REQUEST_ALREADY_COMPLETED');
  });
  it('keeps missing, unreported, or malformed usage pending after a business failure', async () => {
    for (const usage of [undefined, { totalTokens: 0 }, { reported: false, totalTokens: 0 },
      { reported: true, totalTokens: -1 }, { reported: true, totalTokens: 1.5 },
      { reported: true, totalTokens: '23' }, { reported: true, totalTokens: NaN },
      { reported: true, totalTokens: Number.MAX_SAFE_INTEGER + 1 }]) {
      const f = fixture(); await f.middleware(f.req, f.res, () => {});
      f.req.careUsage.markProviderStarted(); await f.req.careUsage.observe(usage);
      f.res.statusCode = 502; f.res.emit('finish'); await Promise.resolve();
      assert.deepEqual(f.calls, []);
    }
  });
  it('uses the configured fixed minimum when the provider explicitly reports zero tokens', async () => {
    const f = fixture(); await f.middleware(f.req, f.res, () => {});
    f.req.careUsage.markProviderStarted(); await f.req.careUsage.observe({ reported: true, totalTokens: 0 });
    f.res.statusCode = 502; f.res.emit('finish'); await Promise.resolve();
    assert.deepEqual(f.calls, [1]);
  });
  it('meters and replays one sanitized public pictogram review without a second provider invocation', async () => {
    const f = fixture();
    const id = '/symbols/tuyujia/toilet-now.png';
    const response = { reviews: [{ id, sha256: 'a'.repeat(64), verdict: 'match', observed: '有人急着去厕所' }] };
    const writes = [];
    let receipt = null;
    const service = {
      reserve: async (_funding, request) => {
        assert.equal(request.units, 7);
        if (receipt) return { ...receipt, duplicate: true };
        return (receipt = { status: 'reserved' });
      },
      complete: async (_funding, _actor, _request, units, record) => {
        writes.push(units);
        receipt = { status: 'settled', response: record };
      }
    };
    const middleware = createCareAiMetering({
      env: { CARE_NEXT_ENABLED: 'true', CARE_AI_PRICE_POLICY: JSON.stringify({
        suggestCommunicationPictogramMetadata: { reservationUnits: 7, fixedUnits: 2 }
      }) },
      runtimeFactory: () => service, authorizeProfile: async () => {}
    });
    f.req.swagger.operation.operationId = 'reviewCommunicationPictograms';
    await middleware(f.req, f.res, () => {});
    f.req.careUsage.markProviderStarted();
    await f.req.careUsage.observe({ reported: true, totalTokens: 23 });
    f.res.json({ ...response, internal: 'discard' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(writes, [2]);
    assert.deepEqual(f.res.body, response);
    const replay = fixture();
    await middleware(f.req, replay.res, () => assert.fail('Provider must not be called twice'));
    assert.deepEqual(replay.res.body, response);
    assert.deepEqual(writes, [2]);
  });
  for (const providerStarted of [false, true]) {
    const expectedUnits = providerStarted ? 2 : 0;
    const path = providerStarted ? 'live review without usage' : 'audited static reuse';
    it(`settles ${path} once at ${expectedUnits} units and replays its response`, async () => {
      const f = fixture();
      const response = { reviews: [{
        id: '/pictograms/curated/walking_frame/image',
        sha256: 'a'.repeat(64), verdict: 'match', observed: '助行器'
      }] };
      const completions = [];
      let receipt = { status: 'reserved' };
      const service = {
        reserve: async () => ({ ...receipt, duplicate: !!receipt.response }),
        complete: async (_funding, _actor, _request, units, saved) => {
          completions.push(units);
          receipt = { status: units ? 'settled' : 'released', response: saved };
        }
      };
      const middleware = createCareAiMetering({
        env: { CARE_NEXT_ENABLED: 'true', CARE_AI_PRICE_POLICY: JSON.stringify({
          suggestCommunicationPictogramMetadata: { reservationUnits: 7, fixedUnits: 2 }
        }) },
        runtimeFactory: () => service, authorizeProfile: async () => {}
      });
      f.req.swagger.operation.operationId = 'reviewCommunicationPictograms';
      await middleware(f.req, f.res, () => {});
      if (providerStarted) f.req.careUsage.markProviderStarted();
      f.req.careUsage.markReviewedPictogramReuse?.();
      f.res.json({ ...response, internal: 'discard' });
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(f.res.body, response);

      const replay = fixture();
      await middleware(f.req, replay.res, () => assert.fail('Must replay the saved response'));
      assert.deepEqual(replay.res.body, response);
      assert.deepEqual(completions, [expectedUnits]);
    });
  }
  it('keeps the old draft price alias when planning is disabled, then combines measured token usage only under explicit planning pricing', async () => {
    const operationId = 'draftCommunicationPictogramComposition';
    const prices = { suggestCommunicationPictogramMetadata: { reservationUnits: 11, fixedUnits: 2, tokensPerUnit: 10 } };
    for (const sample of [
      { on: false, receiptPrice: prices, uses: [21], expected: [3], reserve: 11 },
      { on: true, receiptPrice: { ...prices, [operationId]: { reservationUnits: 18, fixedUnits: 1, tokensPerUnit: 10 } },
        uses: [23, 43], expected: [7], reserve: 18 },
      { on: true, receiptPrice: { ...prices, [operationId]: { reservationUnits: 18, fixedUnits: 1, tokensPerUnit: 10 } },
        uses: [23, null], expected: [], reserve: 18 },
      { on: true, receiptPrice: { ...prices, [operationId]: { reservationUnits: 18, fixedUnits: 1, tokensPerUnit: 10 } },
        uses: [], expected: [0], reserve: 18 }
    ]) {
      const f = fixture();
      const writes = [];
      const service = {
        reserve: async (_id, claim) => { assert.equal(claim.units, sample.reserve); return {}; },
        settle: async (_id, _actor, _request, units) => { writes.push(units); }
      };
      const middleware = createCareAiMetering({ env: { CARE_NEXT_ENABLED: 'true',
        COMMUNICATION_PICTOGRAM_RECIPE_PLANNER_ENABLED: sample.on ? 'true' : 'false',
        CARE_AI_PRICE_POLICY: JSON.stringify(sample.receiptPrice) },
        runtimeFactory: () => service, authorizeProfile: async () => {} });
      f.req.swagger.operation.operationId = operationId;
      await middleware(f.req, f.res, () => {});
      for (const tokens of sample.uses) {
        f.req.careUsage.markProviderStarted();
        await f.req.careUsage.observe({ reported: tokens !== null, totalTokens: tokens });
      }
      f.res.emit('finish');
      assert.deepEqual(writes, sample.expected);
    }
    const f = fixture();
    f.req.swagger.operation.operationId = operationId;
    await createCareAiMetering({ env: { CARE_NEXT_ENABLED: 'true', COMMUNICATION_PICTOGRAM_RECIPE_PLANNER_ENABLED: 'true',
      CARE_AI_PRICE_POLICY: JSON.stringify(prices) }, runtimeFactory: () => assert.fail('unpriced planner reservation') })(
      f.req, f.res, () => assert.fail('unpriced planner'));
    assert.equal(f.res.body.code, 'AI_PRICE_POLICY_NOT_CONFIGURED');
  });
  const refinementOperation = 'draftCommunicationPictogramComposition';
  const refinementPrice = { reservationUnits: 20, fixedUnits: 1, tokensPerUnit: 10 };
  const refinementBase = { CARE_NEXT_ENABLED: 'true' };
  const confirmedCandidate = {
    status: 'ready_for_caregiver_confirm',
    draftId: '0'.repeat(36),
    sha256: 'a'.repeat(64),
    imageBase64: 'mock-media-must-not-be-written'
  };
  const flushed = () => new Promise(resolve => setImmediate(resolve));

  function refinementFixture({ price = refinementPrice, timeout, authorizeProfile } = {}) {
    const claims = [];
    const completions = [];
    let receipt;
    let authorizations = 0;
    const middleware = createCareAiMetering({
      env: { ...refinementBase, CARE_AI_PRICE_POLICY: JSON.stringify({
        refineCommunicationPictogramComposition: price
      }) },
      refinementTimeoutMs: timeout,
      authorizeProfile: async (...args) => {
        authorizations += 1;
        if (authorizeProfile) await authorizeProfile(...args);
      },
      runtimeFactory: () => ({
        reserve: async (_, claim) => {
          claims.push(claim);
          if (receipt) return { ...receipt, duplicate: true };
          receipt = { status: 'reserved' };
          return receipt;
        },
        complete: async (_, actor, requestId, units, response) => {
          completions.push({ actor, requestId, units, response });
          receipt = { status: units ? 'settled' : 'released', response };
        }
      })
    });
    function fresh() {
      const f = fixture();
      f.req.swagger.operation.operationId = refinementOperation;
      f.req.body.refine = true;
      f.req.body.allowCloudEdit = true;
      return f;
    }
    return { fresh, middleware, claims, completions, get authorizations() { return authorizations; } };
  }

  it('requires explicit refinement pricing and adequate token headroom before authorizing a provider', async () => {
    for (const [policy, code] of [
      [{ [refinementOperation]: refinementPrice }, 'AI_PRICE_POLICY_NOT_CONFIGURED'],
      [{ refineCommunicationPictogramComposition: { ...refinementPrice, reservationUnits: 12 } }, 'COMPOSITION_REFINEMENT_RESERVATION_INVALID']
    ]) {
      const { fresh } = refinementFixture();
      const f = fresh();
      await createCareAiMetering({ env: { ...refinementBase, CARE_AI_PRICE_POLICY: JSON.stringify(policy) },
        runtimeFactory: () => assert.fail('unpriced refinement reservation') })(
        f.req, f.res, () => assert.fail('unpriced refinement'));
      assert.equal(f.res.body.code, code);
    }
  });

  it('finalizes disconnected requests with known terminal usage and reauthorizes an exact replay pointer without storing image bytes', async () => {
    const env = refinementFixture();
    const f = env.fresh();
    await env.middleware(f.req, f.res, () => {});
    f.req.careUsage.markProviderStarted();
    f.res.emit('close');
    await f.req.careUsage.observe({ reported: true, totalTokens: 40 });
    assert.equal(env.completions.length, 0);
    f.req.careUsage.markProviderStarted();
    assert.equal(env.completions.length, 0);
    await f.req.careUsage.observe({ reported: true, totalTokens: 53 });
    f.res.json(confirmedCandidate);
    f.res.emit('finish');
    await flushed();
    assert.equal(f.res.body, undefined);
    assert.equal(env.claims[0].units, 20);
    assert.deepEqual(env.completions, [{ actor: 'actor', requestId: 'request', units: 10, response: {
      status: 200, body: { status: confirmedCandidate.status, draftId: confirmedCandidate.draftId, sha256: confirmedCandidate.sha256 }
    } }]);
    const replay = env.fresh();
    await env.middleware(replay.req, replay.res, () => {
      assert.deepEqual(replay.req.careUsage.refinementReplay, env.completions[0].response);
      assert.equal(replay.req.careUsage.markProviderStarted, undefined);
      replay.req.careUsage.endRefinementReplay();
    });
    assert.equal(env.authorizations, 2);
    assert.equal(env.claims[0].fingerprint, env.claims[1].fingerprint);
    assert.equal(env.completions.length, 1);
  });

  it('holds unknown and excessive provider usage without a successful draft or a duplicate retry', async () => {
    for (const [visionUsage, code] of [
      [null, 'AI_REQUEST_PENDING_RECONCILIATION'],
      [180, 'COMPOSITION_REFINEMENT_RESERVATION_EXCEEDED']
    ]) {
      const env = refinementFixture();
      const f = env.fresh();
      await env.middleware(f.req, f.res, () => {});
      f.req.careUsage.markProviderStarted();
      await f.req.careUsage.observe({ reported: true, totalTokens: 40 });
      f.req.careUsage.markProviderStarted();
      if (visionUsage === null) f.res.emit('close');
      await f.req.careUsage.observe({ reported: visionUsage !== null, totalTokens: visionUsage });
      assert.throws(() => f.req.careUsage.checkRefinementBudget(), { code });
      f.res.json(confirmedCandidate);
      await flushed();
      if (visionUsage === null) {
        assert.equal(f.res.body, undefined);
      } else {
        assert.equal(f.res.statusCode, 409);
        assert.equal(f.res.body.error.code, code);
        assert.equal(f.res.body.draftId, undefined);
      }

      const replay = env.fresh();
      await env.middleware(replay.req, replay.res, () => assert.fail('must not execute again'));
      assert.equal(replay.res.body.code, 'AI_REQUEST_PENDING_RECONCILIATION');
      assert.equal(env.completions.length, 0);
    }
  });

  it('blocks the second call when only the editor fits and settles only that known call', async () => {
    const env = refinementFixture();
    const f = env.fresh();
    await env.middleware(f.req, f.res, () => {});
    f.req.careUsage.markProviderStarted();
    await f.req.careUsage.observe({ reported: true, totalTokens: 90 });
    assert.throws(() => f.req.careUsage.markProviderStarted(), {
      code: 'COMPOSITION_REFINEMENT_REVIEW_RESERVE_REQUIRED'
    });
    f.res.status(409).json({ error: { code: 'COMPOSITION_REFINEMENT_REVIEW_RESERVE_REQUIRED' } });
    await flushed();
    assert.equal(env.completions[0].units, 9);
    assert.equal(env.completions[0].response.body.error.code, 'COMPOSITION_REFINEMENT_REVIEW_RESERVE_REQUIRED');
  });

  it('records zero usage and prevents work starting after a pre-provider disconnect', async () => {
    const env = refinementFixture();
    const f = env.fresh();
    await env.middleware(f.req, f.res, () => {});
    f.res.emit('close');
    assert.throws(() => f.req.careUsage.markProviderStarted(), { code: 'COMPOSITION_REFINEMENT_DEADLINE' });
    await flushed();
    assert.equal(env.completions[0].units, 0);
    assert.equal(env.completions.length, 1);
  });

  it('applies an end-to-end deadline but settles known usage if the paid response returns late', async () => {
    const env = refinementFixture({ timeout: 15 });
    const f = env.fresh();
    await env.middleware(f.req, f.res, () => {});
    f.req.careUsage.markProviderStarted();
    await new Promise(resolve => f.req.careUsage.refinementSignal.addEventListener('abort', resolve, { once: true }));
    assert.equal(f.res.statusCode, 504);
    assert.equal(f.res.body.error.code, 'COMPOSITION_REFINEMENT_DEADLINE');
    assert.equal(env.completions.length, 0);
    await f.req.careUsage.observe({ reported: true, totalTokens: 50 });
    assert.throws(() => f.req.careUsage.markProviderStarted(), { code: 'COMPOSITION_REFINEMENT_DEADLINE' });
    f.res.status(504).json({ error: { code: 'COMPOSITION_REFINEMENT_DEADLINE' } });
    await flushed();
    assert.equal(f.res.statusCode, 504);
    assert.equal(env.completions[0].units, 5);
    assert.equal(env.completions[0].response.body.error.code, 'COMPOSITION_REFINEMENT_DEADLINE');
  });

  it('keeps the existing fixed-price settlement for successful responses without token usage', async () => {
    const f = fixture(); await f.middleware(f.req, f.res, () => {});
    f.req.careUsage.markProviderStarted(); await f.req.careUsage.observe({ reported: false, totalTokens: 0 });
    f.res.emit('finish'); await Promise.resolve();
    assert.deepEqual(f.calls, [1]);
  });
});
