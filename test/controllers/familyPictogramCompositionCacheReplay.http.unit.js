'use strict';

const assert = require('assert').strict;
const crypto = require('crypto');
const express = require('express');
const mockery = require('mockery');
const nock = require('nock');
const request = require('supertest');
const { createCareBudget } = require('../../api/helpers/careBudget');
const { createCareCrypto } = require('../../api/helpers/careCrypto');
const { createCareAiMetering } = require('../../api/helpers/careAiMetering');
const { DAY } = require('../../api/helpers/carePolicy');
const family = require('../../api/helpers/familyPictogramComposition');
const { createConfirmedPictogramCache } = require('../../api/helpers/pictogramRegenPipeline');

const operation = 'draftCommunicationPictogramComposition';
const endpoint = '/gpt/communication/pictogram-composition-draft';
const id = 'cai_' + '1'.repeat(64);
const price = { fixedUnits: 1, reservationUnits: 10, tokensPerUnit: 10 };
const label = '糖果';
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const clone = item => item && JSON.parse(JSON.stringify(item));
const profiles = {
  'test-owner-a': { id: 'profile-a', fundingId: 'fund-a', familyId: 'family-a', permissions: ['library.edit'] },
  'test-owner-b': { id: 'profile-b', fundingId: 'fund-b', familyId: 'family-b', permissions: ['library.edit'] }
};

function loadController(runtime, resolver, calls) {
  const controllerPath = require.resolve('../../api/controllers/gpt');
  const original = require.cache[controllerPath];
  mockery.enable({ warnOnReplace: false, warnOnUnregistered: false });
  mockery.registerMock('../helpers/familyPictogramComposition', {
    ...family,
    getFamilyCompositionRuntime: () => { calls.runtime++; return runtime; },
    resolveFamilyPictogramScope: req => family.resolveFamilyPictogramScope(req, resolver)
  });
  mockery.registerMock('../helpers/communicationAiProvider', {
    createCommunicationAiProvider: () => { calls.provider++; assert.fail('Unexpected generation on a duplicate'); }
  });
  try {
    delete require.cache[controllerPath];
    return require(controllerPath);
  } finally {
    if (original) require.cache[controllerPath] = original;
    else delete require.cache[controllerPath];
    mockery.deregisterMock('../helpers/familyPictogramComposition');
    mockery.deregisterMock('../helpers/communicationAiProvider');
    mockery.disable();
  }
}

describe('Tier 1 composition duplicate HTTP cache recovery', function () {
  let app, budget, runtime, resolver, calls, denyFamilyLibrary;

  before(function () {
    nock.disableNetConnect();
    nock.enableNetConnect('127.0.0.1');
  });
  after(function () { nock.enableNetConnect(); });
  afterEach(function () { runtime?.close(); });

  beforeEach(async function () {
    const docs = new Map();
    calls = { provider: 0, runtime: 0, meterSettlements: 0, recipe: 0 };
    denyFamilyLibrary = false;
    resolver = {
      profiles: async actor => profiles[actor] ? [profiles[actor]] : [],
      entitlements: async () => ({ syncWrite: !denyFamilyLibrary })
    };
    runtime = family.createFamilyPictogramComposition({
      cache: createConfirmedPictogramCache({ dbPath: ':memory:' }),
      embedQuery: async () => { calls.recipe++; assert.fail('Unexpected planning on a duplicate'); }
    });
    budget = createCareBudget({
      now: () => DAY,
      encryption: createCareCrypto({ test: '1'.repeat(64) }, 'test'),
      store: {
        get: async key => clone(docs.get(key)),
        create: async value => { docs.set(value._id, clone(value)); return true; },
        cas: async (key, rev, value) => {
          if (docs.get(key)?.rev !== rev) return false;
          docs.set(key, { ...docs.get(key), ...clone(value) });
          return true;
        }
      }
    });
    for (const [actor, profile] of Object.entries(profiles)) {
      await budget.provision(profile.fundingId, {
        owner: actor, familyId: profile.familyId, kind: 'family', weeklyLimit: 100, startsAt: DAY, expiresAt: 10 * DAY
      });
    }

    const controller = loadController(runtime, resolver, calls);
    app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.user = { id: req.get('X-Test-Actor') };
      req.swagger = { operation: { operationId: operation } };
      next();
    });
    app.use(createCareAiMetering({
      env: { CARE_NEXT_ENABLED: 'true', CARE_AI_PRICE_POLICY: JSON.stringify({ suggestCommunicationPictogramMetadata: price }) },
      runtimeFactory: () => ({
        reserve: (...args) => budget.reserve(...args),
        settle: (...args) => { calls.meterSettlements++; return budget.settle(...args); }
      }),
      authorizeProfile: async (actor, profileId, fundingId) => {
        if (profiles[actor]?.id !== profileId || profiles[actor]?.fundingId !== fundingId) {
          throw Object.assign(new Error('Denied funding'), { status: 403, code: 'PROFILE_ACCESS_DENIED' });
        }
      }
    }));
    app.post(endpoint, controller.draftCommunicationPictogramComposition);
  });

  async function historicalReceipt(actor, status) {
    const profile = profiles[actor];
    const fingerprint = digest(JSON.stringify({ body: { label }, operation, price }));
    await budget.reserve(profile.fundingId, { actor, profileId: profile.id, requestId: id,
      units: price.reservationUnits, fingerprint });
    if (status !== 'reserved') {
      await budget.settle(profile.fundingId, actor, id, status === 'released' ? 0 : 2);
    }
  }

  function submit(actor, text = label, fundingId = profiles[actor].fundingId) {
    return request(app).post(endpoint).set('X-Test-Actor', actor).set('X-Care-Profile-Id', profiles[actor].id)
      .set('X-Care-Funding-Id', fundingId).set('Idempotency-Key', id).send({ label: text });
  }

  async function createDraft(actor) {
    const scope = await family.resolveFamilyPictogramScope({ user: { id: actor }, get: () => profiles[actor].id }, resolver);
    const draft = await runtime.draft({ label }, scope, async () => ({
      passed: true, top1Hit: true, needsLabel: false, reason: 'top1_exact', responseId: 'original-blind-receipt'
    }));
    return { draft, scope };
  }

  it('serves the confirmed bytes of a settled request without additional model calls or usage writes', async function () {
    const actor = 'test-owner-a';
    await historicalReceipt(actor, 'settled');
    const { draft, scope } = await createDraft(actor);
    const original = await runtime.confirm({ draftId: draft.draftId }, scope);
    const response = await submit(actor).expect(200);
    assert.equal(response.body.status, 'cache_hit');
    assert.equal(response.body.useScope, 'family-private');
    assert.equal(response.body.sha256, original.sha256);
    assert.equal(response.body.imageBase64, original.imageBase64);
    assert.equal(response.body.gate.responseId, original.gate.responseId);
    assert.equal(response.body.draftId, undefined);
    assert.equal(response.headers['cache-control'], 'no-store, private');
    assert.equal(response.headers['x-care-usage-state'], 'completed');
    assert.equal(response.headers['x-care-idempotency-replayed'], 'true');
    const budgetAfter = await budget.snapshot(profiles[actor].fundingId, actor, profiles[actor].id);
    assert.equal(budgetAfter.weeklyUsed, 2);
    assert.deepEqual(budgetAfter.pendingRequests, []);
    assert.deepEqual(calls, { provider: 0, runtime: 1, meterSettlements: 0, recipe: 0 });
  });

  it('preserves pending, missing-image, cross-family and conflicting-fingerprint denials', async function () {
    const a = 'test-owner-a';
    const b = 'test-owner-b';
    await historicalReceipt(a, 'settled');
    const { draft, scope } = await createDraft(a);
    const absent = await submit(a).expect(409);
    assert.deepEqual(absent.body, { code: 'AI_REQUEST_ALREADY_COMPLETED' });
    assert.equal(absent.headers['x-care-idempotency-replayed'], undefined);
    await runtime.confirm({ draftId: draft.draftId }, scope);

    await historicalReceipt(b, 'reserved');
    const pending = await submit(b).expect(409);
    assert.deepEqual(pending.body, { code: 'AI_REQUEST_PENDING_RECONCILIATION' });
    assert.equal(pending.headers['x-care-usage-state'], 'pending');
    assert.equal(calls.runtime, 1);
    await budget.settle(profiles[b].fundingId, b, id, 0);
    assert.deepEqual((await submit(b).expect(409)).body, { code: 'AI_REQUEST_ALREADY_COMPLETED' });
    assert.deepEqual((await submit(a, '毛巾').expect(409)).body, { code: 'USAGE_ID_REUSED' });
    assert.deepEqual((await submit(b, label, profiles[a].fundingId).expect(403)).body, { code: 'PROFILE_ACCESS_DENIED' });
    denyFamilyLibrary = true;
    assert.equal((await submit(a).expect(403)).body.error.code, 'SUBSCRIPTION_EXPIRED');
    assert.equal(calls.provider, 0);
    assert.equal(calls.meterSettlements, 0);
    assert.equal(calls.recipe, 0);
  });
});
