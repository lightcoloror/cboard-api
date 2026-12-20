'use strict';

const assert = require('assert').strict;
const { EventEmitter } = require('events');
const { createCommunicationOmniAudioProvider } = require('../../api/helpers/communicationOmniAudioProvider');
const { createGlobalDailyBudget } = require('../../api/helpers/globalDailyBudget');
const {
  createCommunicationEnhancementRateLimitMiddleware,
  resolveCommunicationEnhancementRateLimitConfig
} = require('../../api/helpers/communicationEnhancementRateLimit');
const {
  GLOBAL_QUOTA_EXCEEDED,
  createCommunicationAiTokenQuotaMiddleware,
  createCommunicationAiTokenQuotaService,
  resolveCommunicationAiTokenQuotaConfig
} = require('../../api/helpers/communicationAiTokenQuota');
const {
  createPhoneVerificationMongoLimiters,
  resolvePhoneVerificationGlobalDailyCap
} = require('../../api/helpers/phoneVerificationRateLimit');
const { createPhoneVerificationService } = require('../../api/helpers/phoneVerificationService');
const { createPhoneVerificationController } = require('../../api/controllers/phoneVerification');

function fakeMongo() {
  const collections = new Map();
  return {
    async used(collection, key) { return collections.get(collection)?.get(key) || 0; },
    collection(name) {
      if (!collections.has(name)) collections.set(name, new Map());
      const entries = collections.get(name);
      return {
        async updateOne(filter, update) {
          const { _id: key, consumed } = filter;
          if (update.$setOnInsert) {
            if (!entries.has(key)) entries.set(key, update.$setOnInsert.consumed);
            return { n: 1 };
          }
          const current = entries.get(key);
          if (current === undefined ||
            (consumed?.$lte !== undefined && current > consumed.$lte) ||
            (consumed?.$gte !== undefined && current < consumed.$gte)) return { n: 0 };
          entries.set(key, current + update.$inc.consumed);
          return { n: 1 };
        }
      };
    }
  };
}

function response() {
  return Object.assign(new EventEmitter(), {
    statusCode: 200,
    headers: {},
    set(key, value) { this.headers[key] = value; },
    status(statusCode) { this.statusCode = statusCode; return this; },
    json(body) { this.body = body; }
  });
}

function request(userId, operationId = 'resegmentCommunicationText') {
  return { user: userId && { id: userId }, swagger: { operation: { operationId } } };
}

const day = '2026-12-18:global';
const lastSecond = new Date('2026-12-18T23:59:59Z');

describe('Global daily budget circuit breakers', function() {
  it('admits only the configured count across concurrent workers sharing Mongo', async function() {
    const mongo = fakeMongo();
    const a = createGlobalDailyBudget(mongo, 'shared', 2);
    const b = createGlobalDailyBudget(mongo, 'shared', 2);
    const admissions = await Promise.all([a, b, a, b].map(budget => budget.consume(day, 1)));
    assert.equal(admissions.filter(Boolean).length, 2);
    assert.equal(await mongo.used('shared', day), 2);
  });

  it('enforces weighted points for different users in Care mode and resets at UTC midnight', async function() {
    const storeClient = fakeMongo();
    let date = lastSecond;
    const middleware = createCommunicationEnhancementRateLimitMiddleware({
      storeClient, now: () => date, env: { CARE_NEXT_ENABLED: 'true' },
      config: resolveCommunicationEnhancementRateLimitConfig({
        COMMUNICATION_ENHANCEMENT_GLOBAL_DAILY_POINTS: '10'
      }, 'production'),
      limiters: {
        minute: { consume: async () => ({}) },
        monthly: { consume: async () => assert.fail('Care must use its own ledger') }
      }
    });
    let admitted = 0;
    const next = () => admitted++;
    await middleware(request('a', 'generateCommunicationPictogram'), response(), next);
    await middleware(request('b'), response(), next);
    const denied = response();
    await middleware(request('c'), denied, next);
    assert.equal(admitted, 2);
    assert.equal(denied.statusCode, 429);
    assert.equal(denied.headers['Retry-After'], '1');
    assert.equal(denied.body.error.code, 'COMMUNICATION_ENHANCEMENT_GLOBAL_DAILY_LIMIT_EXCEEDED');
    const unauthenticated = response();
    await middleware(request(null, 'generateCommunicationPictogram'), unauthenticated, next);
    assert.equal(unauthenticated.statusCode, 403);
    date = new Date('2026-12-19T00:00:00Z');
    await middleware(request('c'), response(), next);
    assert.equal(admitted, 3);
  });

  it('refunds token differences across accounts, keeps uncertain spending and isolates the next UTC day', async function() {
    const storeClient = fakeMongo();
    let date = lastSecond;
    const settings = {
      storeClient, now: () => date, lifecycleEnabled: () => false,
      limiter: { consume: async () => ({ remainingPoints: 100 }), reward: async () => {}, penalty: async () => {} },
      config: {
        enabled: true, monthlyTokens: 100, globalDailyTokens: 10,
        textReservationTokens: 6, imageReservationTokens: 6
      }
    };
    const a = createCommunicationAiTokenQuotaService(settings);
    const b = createCommunicationAiTokenQuotaService(settings);
    const reserve = (service, userId, globalOnly = false) =>
      service.reserve({ userId, operationId: 'resegmentCommunicationText', globalOnly });
    const collection = 'communicationAiDailyTokenBudgets';
    const first = await reserve(a, 'a');
    const middleware = createCommunicationAiTokenQuotaMiddleware({
      config: settings.config, service: b, env: { CARE_NEXT_ENABLED: 'true' }
    });
    const denied = response();
    await middleware(request('b'), denied, () => assert.fail('Care must not write a receipt'));
    assert.equal(denied.statusCode, 429);
    assert.equal(denied.body.error.code, GLOBAL_QUOTA_EXCEEDED);
    assert.equal(denied.headers['Retry-After'], '1');
    assert.equal(denied.headers['X-AI-Token-Quota-Limit'], undefined);
    await a.settleReservation(first, { total_tokens: 4 });
    const second = await reserve(b, 'b', true);
    await b.releaseReservation(second);
    const third = await reserve(b, 'b', true);
    const requestInFlight = request('different-day');
    date = new Date('2026-12-19T00:00:00Z');
    await middleware(requestInFlight, response(), () => b.markProviderStarted(requestInFlight.communicationAiTokenQuotaReservation));
    assert.equal(requestInFlight.communicationAiTokenQuotaReservation.globalOnly, true);
    await b.settleReservation(third, { total_tokens: 7 });
    assert.equal(await storeClient.used(collection, day), 11);
    assert.equal(await storeClient.used(collection, '2026-12-19:global'), 6);
    await b.releaseReservation(requestInFlight.communicationAiTokenQuotaReservation);
    assert.equal(await storeClient.used(collection, '2026-12-19:global'), 6);
  });

  it('lets an in-flight provider account for usage after client disconnection', async function() {
    const storeClient = fakeMongo();
    const config = resolveCommunicationAiTokenQuotaConfig({}, 'production');
    const middleware = createCommunicationAiTokenQuotaMiddleware({
      config, storeClient, limiter: {}, now: () => lastSecond
    });
    const req = { ...request('a'), careUsage: {} };
    const res = response();
    await middleware(req, res, () => req.communicationAiTokenQuotaService
      .markProviderStarted(req.communicationAiTokenQuotaReservation));
    res.emit('close');
    await req.communicationAiTokenQuotaService.settleReservation(
      req.communicationAiTokenQuotaReservation, { total_tokens: 13 }
    );
    assert.equal(await storeClient.used('communicationAiDailyTokenBudgets', day), 13);
  });

  it('rejects SMS across distinct phone and IP pairs before provider dispatch', async function() {
    const seenLocal = [];
    class LocalLimiter {
      async consume(key) { seenLocal.push(key); }
    }
    const storeClient = fakeMongo();
    const limiters = createPhoneVerificationMongoLimiters({
      storeClient, RateLimiterClass: LocalLimiter,
      env: { PHONE_VERIFICATION_GLOBAL_DAILY_CAP: '1' }
    });
    let sent = 0;
    const service = createPhoneVerificationService({
      configuration: { available: true, hashSecret: 'synthetic-test-only' },
      limiters, now: () => lastSecond,
      repository: { create: async () => {}, setProviderRequestId: async () => {} },
      provider: { id: 'fake', sendCode: async () => { sent++; } }
    });
    const controller = createPhoneVerificationController(service);
    const allowed = response();
    const denied = response();
    await controller.requestPhoneVerification({ body: { phone: '13800138000' }, ip: '192.0.2.1' }, allowed);
    await controller.requestPhoneVerification({ body: { phone: '13800138001' }, ip: '192.0.2.2' }, denied);
    assert.equal(allowed.statusCode, 200);
    assert.equal(denied.statusCode, 429);
    assert.equal(denied.headers['Retry-After'], '1');
    assert.equal(denied.body.error.code, 'PHONE_VERIFICATION_GLOBAL_DAILY_CAP_EXCEEDED');
    assert.equal(sent, 1);
    assert.equal(new Set(seenLocal).size, 4);
  });

  it('settles the final usage from a streaming audio LLM without adding a legacy monthly charge', async function() {
    const storeClient = fakeMongo();
    const config = resolveCommunicationAiTokenQuotaConfig({}, 'production');
    const middleware = createCommunicationAiTokenQuotaMiddleware({
      config, storeClient, limiter: {}, env: {}, now: () => lastSecond
    });
    const req = request('audio-user', 'understandCommunicationOmniAudio');
    await middleware(req, response(), () => {});
    assert.equal(req.communicationAiTokenQuotaReservation.globalOnly, true);
    const service = req.communicationAiTokenQuotaService;
    const reservation = req.communicationAiTokenQuotaReservation;
    const provider = createCommunicationOmniAudioProvider({
      configuration: { model: 'synthetic-audio-model', timeoutMs: 1000 },
      client: { chat: { completions: { async *create() {
        yield { choices: [{ delta: { content: 'invalid response' } }] };
        yield { choices: [], usage: { total_tokens: 21 } };
      } } } }
    });
    await assert.rejects(provider.understand({
      buffer: Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64)]),
      mimetype: 'audio/mpeg'
    }, {}, {
      beforeProvider: () => service.markProviderStarted(reservation),
      onUsage: usage => service.settleReservation(reservation, usage)
    }), { code: 'OMNI_AUDIO_INVALID_OUTPUT' });
    assert.equal(await storeClient.used('communicationAiDailyTokenBudgets', day), 21);
  });

  it('fails closed when the daily quota store is unavailable', async function() {
    const budget = { consume: async () => { throw new Error('synthetic storage details'); } };
    const points = createCommunicationEnhancementRateLimitMiddleware({
      globalBudget: budget, config: resolveCommunicationEnhancementRateLimitConfig({}, 'production'),
      limiters: { minute: { consume: async () => ({}) } }
    });
    const tokens = createCommunicationAiTokenQuotaMiddleware({
      globalBudget: budget, config: resolveCommunicationAiTokenQuotaConfig({}, 'production'), limiter: {}
    });
    for (const middleware of [points, tokens]) {
      const res = response();
      await middleware(request('a'), res, () => assert.fail('Provider must not run'));
      assert.equal(res.statusCode, 503);
      assert.doesNotMatch(JSON.stringify(res.body), /synthetic storage details/);
    }
  });

  it('uses safe defaults for invalid settings and honors explicit disablement', async function() {
    const env = {
      COMMUNICATION_ENHANCEMENT_GLOBAL_DAILY_POINTS: '10000001',
      COMMUNICATION_AI_GLOBAL_DAILY_TOKEN_QUOTA: '1.5',
      PHONE_VERIFICATION_GLOBAL_DAILY_CAP: '0',
      COMMUNICATION_ENHANCEMENT_RATE_LIMIT_ENABLED: 'false',
      COMMUNICATION_AI_TOKEN_QUOTA_ENABLED: 'false'
    };
    const points = resolveCommunicationEnhancementRateLimitConfig(env, 'production');
    const tokens = resolveCommunicationAiTokenQuotaConfig(env, 'production');
    assert.equal(points.globalDailyPoints, 3000);
    assert.equal(tokens.globalDailyTokens, 2000000);
    assert.equal(resolvePhoneVerificationGlobalDailyCap(env), 100);
    assert.equal(resolvePhoneVerificationGlobalDailyCap({ PHONE_VERIFICATION_GLOBAL_DAILY_CAP: '10' }), 10);
    let passed = 0;
    await createCommunicationEnhancementRateLimitMiddleware({ config: points })(request('a'), response(), () => passed++);
    await createCommunicationAiTokenQuotaMiddleware({ config: tokens })(request('a'), response(), () => passed++);
    assert.equal(passed, 2);
  });
});
