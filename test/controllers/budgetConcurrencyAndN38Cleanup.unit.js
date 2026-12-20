'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const sharp = require('sharp');

const { createCareCrypto } = require('../../api/helpers/careCrypto');
const { createCommunicationOmniAudioProvider } = require('../../api/helpers/communicationOmniAudioProvider');
const { createVisualReview } = require('../../api/helpers/pictogramVisualReview');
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
  createPhoneVerificationMongoLimiters
} = require('../../api/helpers/phoneVerificationRateLimit');
const {
  createPhoneVerificationService
} = require('../../api/helpers/phoneVerificationService');
const {
  createPhoneVerificationController
} = require('../../api/controllers/phoneVerification');
const {
  createAudioUploadSessionStore,
  createMemoryAudioUploadStorage
} = require('../../api/helpers/audioUploadSessionStore');
const {
  createMongoAudioUploadStorage
} = require('../../api/helpers/mongoAudioUploadStorage');
const {
  createTurnInterruptControl,
  createMongoTurnInterruptStorage
} = require('../../api/helpers/turnInterruptControl');

const DAY_KEY = '2026-12-18:global';
const NEXT_DAY_KEY = '2026-12-19:global';
const LAST_SECOND = new Date('2026-12-18T23:59:59Z');
const NEXT_DAY = new Date('2026-12-19T00:00:00Z');
const SECRET_LEAK_MARKER = 'mongodb://synthetic-user:synthetic-secret-token@10.0.0.99:27017/internal';
const STACK_LEAK_MARKER = 'at secretInternalDriverFrame (internal_driver.js:42:7)';

function createLeakError() {
  const error = new Error(`${SECRET_LEAK_MARKER}\n    ${STACK_LEAK_MARKER}`);
  error.stack = `Error: ${SECRET_LEAK_MARKER}\n    ${STACK_LEAK_MARKER}`;
  return error;
}

function assertNoLeak(payload) {
  const serialized = JSON.stringify(payload);
  assert.doesNotMatch(serialized, /synthetic-secret-token/);
  assert.doesNotMatch(serialized, /10\.0\.0\.99/);
  assert.doesNotMatch(serialized, /mongodb:\/\//);
  assert.doesNotMatch(serialized, /secretInternalDriverFrame/);
}

function createResponse() {
  return Object.assign(new EventEmitter(), {
    statusCode: 200,
    headers: {},
    body: null,
    set(key, value) {
      this.headers[key] = value;
      return this;
    },
    status(statusCode) {
      this.statusCode = statusCode;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    }
  });
}

function createRequest(userId, operationId = 'resegmentCommunicationText') {
  return {
    user: userId ? { id: userId } : undefined,
    swagger: { operation: { operationId } }
  };
}

function createConcurrentBudgetMongo() {
  const collections = new Map();
  return {
    collections,
    used(collectionName, key) {
      return collections.get(collectionName)?.get(key) || 0;
    },
    keys(collectionName) {
      return [...(collections.get(collectionName)?.keys() || [])];
    },
    collection(name) {
      if (!collections.has(name)) collections.set(name, new Map());
      const entries = collections.get(name);
      return {
        async updateOne(filter, update) {
          // Yield to interleave concurrent workers before atomic document mutation.
          await Promise.resolve();
          const { _id: key, consumed } = filter;
          if (update.$setOnInsert) {
            if (!entries.has(key)) entries.set(key, update.$setOnInsert.consumed);
            return { matchedCount: 1, n: 1 };
          }
          const current = entries.get(key);
          if (
            current === undefined ||
            (consumed?.$lte !== undefined && current > consumed.$lte) ||
            (consumed?.$gte !== undefined && current < consumed.$gte)
          ) {
            return { matchedCount: 0, n: 0 };
          }
          entries.set(key, current + update.$inc.consumed);
          return { matchedCount: 1, n: 1 };
        }
      };
    }
  };
}

function createAtomicMemoryLimiter({ points, msBeforeNext = 60000 }) {
  const usage = new Map();
  return {
    usage,
    async consume(key, amount = 1) {
      await Promise.resolve();
      const current = usage.get(key) || 0;
      if (current + amount > points) {
        throw { remainingPoints: 0, msBeforeNext, consumedPoints: current };
      }
      const next = current + amount;
      usage.set(key, next);
      return { remainingPoints: points - next, consumedPoints: next };
    },
    async reward(key, amount = 1) {
      await Promise.resolve();
      const current = usage.get(key) || 0;
      usage.set(key, Math.max(0, current - amount));
    },
    async penalty(key, amount = 1) {
      await Promise.resolve();
      const current = usage.get(key) || 0;
      usage.set(key, current + amount);
    }
  };
}

function createSharedAudioMongo() {
  const collections = new Map();
  function collection(name) {
    if (collections.has(name)) return collections.get(name);
    const rows = [];
    const uniqueIndexes = [];
    const ttlFields = [];
    let failNextReplaceError = null;
    let alwaysMissReplace = false;

    const matches = (doc, query) => Object.entries(query).every(([key, value]) => {
      if (key === '$or') return value.some(branch => matches(doc, branch));
      if (!value || typeof value !== 'object' || value instanceof Date) return doc[key] === value;
      return Object.entries(value).every(([operator, operand]) => {
        switch (operator) {
          case '$gt': return doc[key] > operand;
          case '$lt': return doc[key] < operand;
          case '$lte': return doc[key] <= operand;
          case '$ne': return doc[key] !== operand;
          default: throw new Error('Unknown filter ' + operator);
        }
      });
    });

    function insert(doc) {
      if (uniqueIndexes.some(fields => rows.some(row => fields.every(field => row[field] === doc[field])))) {
        throw Object.assign(new Error('duplicate key'), { code: 11000 });
      }
      rows.push(structuredClone(doc));
    }

    const handle = {
      rows,
      failNextReplace(error) { failNextReplaceError = error; },
      setAlwaysMissReplace(flag) { alwaysMissReplace = flag; },
      async createIndex(keys, options) {
        if (options.unique) uniqueIndexes.push(Object.keys(keys));
        if (options.expireAfterSeconds === 0) ttlFields.push(...Object.keys(keys));
      },
      async findOne(query) {
        await Promise.resolve();
        return structuredClone(rows.find(doc => matches(doc, query)) || null);
      },
      find(query) {
        const result = structuredClone(rows.filter(doc => matches(doc, query)));
        return { hasNext: async () => result.length > 0, next: async () => result.shift(), close: async () => {} };
      },
      async insertOne(doc) {
        await Promise.resolve();
        insert(doc);
      },
      async deleteOne(query) {
        await Promise.resolve();
        const index = rows.findIndex(doc => matches(doc, query));
        if (index >= 0) rows.splice(index, 1);
      },
      async replaceOne(query, next) {
        await Promise.resolve();
        if (failNextReplaceError) {
          const error = failNextReplaceError;
          failNextReplaceError = null;
          throw error;
        }
        if (alwaysMissReplace) return { matchedCount: 0 };
        const index = rows.findIndex(doc => matches(doc, query));
        if (index < 0) return { matchedCount: 0 };
        rows[index] = structuredClone(next);
        return { matchedCount: 1 };
      },
      async updateOne(query, update, { upsert = false } = {}) {
        await Promise.resolve();
        const old = rows.find(doc => matches(doc, query));
        if (!old && !upsert) return { matchedCount: 0 };
        const next = old || { ...query, ...update.$setOnInsert };
        Object.assign(next, structuredClone(update.$set || {}));
        for (const [key, value] of Object.entries(update.$max || {})) {
          if (!(key in next) || value > next[key]) next[key] = structuredClone(value);
        }
        if (!old) insert(next);
        return { matchedCount: Number(Boolean(old)) };
      },
      sweep(time) {
        for (let index = rows.length - 1; index >= 0; index--) {
          if (ttlFields.some(field => rows[index][field] instanceof Date && +rows[index][field] <= time)) {
            rows.splice(index, 1);
          }
        }
      }
    };
    collections.set(name, handle);
    return handle;
  }
  return {
    connection: () => ({ collection }),
    collection,
    sweep: time => collections.forEach(handle => handle.sweep(time))
  };
}

describe('A02/A03/R-018..R-020 concurrent 429/503 guardrails and N38 cleanup', function() {
  describe('A02/R-019: communication enhancement points concurrency (429 & 503)', function() {
    it('enforces weighted global daily points atomically across concurrent legacy and Care users with 429 + Retry-After', async function() {
      const storeClient = createConcurrentBudgetMongo();
      let currentNow = LAST_SECOND;
      const config = resolveCommunicationEnhancementRateLimitConfig({
        COMMUNICATION_ENHANCEMENT_GLOBAL_DAILY_POINTS: '10',
        COMMUNICATION_ENHANCEMENT_POINTS_PER_MINUTE: '30',
        COMMUNICATION_ENHANCEMENT_MONTHLY_POINTS: '300'
      }, 'production');

      const legacyMiddleware = createCommunicationEnhancementRateLimitMiddleware({
        storeClient,
        now: () => currentNow,
        env: { CARE_NEXT_ENABLED: 'false' },
        config,
        limiters: {
          minute: createAtomicMemoryLimiter({ points: 30 }),
          monthly: createAtomicMemoryLimiter({ points: 300 })
        }
      });
      const careMiddleware = createCommunicationEnhancementRateLimitMiddleware({
        storeClient,
        now: () => currentNow,
        env: { CARE_NEXT_ENABLED: 'true' },
        config,
        limiters: {
          minute: createAtomicMemoryLimiter({ points: 30 }),
          monthly: { consume: async () => assert.fail('Care must bypass legacy monthly points') }
        }
      });

      const jobs = [
        { middleware: careMiddleware, req: createRequest('care-1', 'generateCommunicationPictogram'), cost: 8 },
        { middleware: legacyMiddleware, req: createRequest('legacy-1', 'resegmentCommunicationText'), cost: 2 },
        { middleware: careMiddleware, req: createRequest('care-2', 'resegmentCommunicationText'), cost: 2 },
        { middleware: legacyMiddleware, req: createRequest('legacy-2', 'resegmentCommunicationText'), cost: 2 },
        { middleware: careMiddleware, req: createRequest('care-3', 'resegmentCommunicationText'), cost: 2 },
        { middleware: legacyMiddleware, req: createRequest('legacy-3', 'resegmentCommunicationText'), cost: 2 }
      ];

      let admittedCost = 0;
      const outcomes = await Promise.all(jobs.map(async job => {
        const res = createResponse();
        let passed = false;
        await job.middleware(job.req, res, () => {
          passed = true;
          admittedCost += job.cost;
        });
        return { passed, res, cost: job.cost };
      }));

      const admitted = outcomes.filter(item => item.passed);
      const rejected = outcomes.filter(item => !item.passed);
      assert.equal(admittedCost, 10);
      assert.equal(storeClient.used('communicationEnhancementDailyBudgets', DAY_KEY), 10);
      assert.deepEqual(storeClient.keys('communicationEnhancementDailyBudgets'), [DAY_KEY]);
      assert.ok(admitted.length >= 2 && rejected.length >= 1);

      for (const { res } of rejected) {
        assert.equal(res.statusCode, 429);
        assert.equal(res.headers['Retry-After'], '1');
        assert.equal(res.headers['X-RateLimit-Scope'], 'global-day');
        assert.equal(res.body.error.code, 'COMMUNICATION_ENHANCEMENT_GLOBAL_DAILY_LIMIT_EXCEEDED');
      }

      // UTC midnight resets daily points for retry.
      currentNow = NEXT_DAY;
      let nextDayAdmitted = 0;
      await careMiddleware(
        createRequest('care-retry', 'resegmentCommunicationText'),
        createResponse(),
        () => { nextDayAdmitted += 1; }
      );
      assert.equal(nextDayAdmitted, 1);
      assert.equal(storeClient.used('communicationEnhancementDailyBudgets', NEXT_DAY_KEY), 2);
    });

    it('returns distinct 429 codes + Retry-After for per-user minute and monthly limits under concurrency without leaking global daily points', async function() {
      const storeClient = createConcurrentBudgetMongo();
      const minuteLimiter = createAtomicMemoryLimiter({ points: 4, msBeforeNext: 15000 });
      const monthlyLimiter = createAtomicMemoryLimiter({ points: 4, msBeforeNext: 3600000 });
      const config = {
        enabled: true,
        pointsPerMinute: 4,
        monthlyPoints: 4,
        globalDailyPoints: 100
      };
      const middleware = createCommunicationEnhancementRateLimitMiddleware({
        storeClient,
        now: () => LAST_SECOND,
        env: { CARE_NEXT_ENABLED: 'false' },
        config,
        limiters: { minute: minuteLimiter, monthly: monthlyLimiter }
      });

      // 4 concurrent requests from the same user (cost 2 each, minute cap = 4).
      const minuteBatch = await Promise.all(Array.from({ length: 4 }, async () => {
        const res = createResponse();
        let passed = false;
        await middleware(createRequest('user-minute', 'resegmentCommunicationText'), res, () => { passed = true; });
        return { passed, res };
      }));
      assert.equal(minuteBatch.filter(item => item.passed).length, 2);
      const minuteDenied = minuteBatch.filter(item => !item.passed);
      assert.equal(minuteDenied.length, 2);
      for (const { res } of minuteDenied) {
        assert.equal(res.statusCode, 429);
        assert.equal(res.headers['X-RateLimit-Scope'], 'minute');
        assert.equal(res.headers['Retry-After'], '15');
        assert.equal(res.body.error.code, 'COMMUNICATION_RATE_LIMITED');
      }
      assert.equal(storeClient.used('communicationEnhancementDailyBudgets', DAY_KEY), 4);

      // Now test monthly cap under concurrency (minute cap spacious, monthly cap = 4).
      const monthStore = createConcurrentBudgetMongo();
      const monthMiddleware = createCommunicationEnhancementRateLimitMiddleware({
        storeClient: monthStore,
        now: () => LAST_SECOND,
        env: { CARE_NEXT_ENABLED: 'false' },
        config: { enabled: true, pointsPerMinute: 100, monthlyPoints: 4, globalDailyPoints: 100 },
        limiters: {
          minute: createAtomicMemoryLimiter({ points: 100 }),
          monthly: createAtomicMemoryLimiter({ points: 4, msBeforeNext: 86400000 })
        }
      });

      const monthBatch = await Promise.all(Array.from({ length: 4 }, async () => {
        const res = createResponse();
        let passed = false;
        await monthMiddleware(createRequest('user-month', 'resegmentCommunicationText'), res, () => { passed = true; });
        return { passed, res };
      }));
      assert.equal(monthBatch.filter(item => item.passed).length, 2);
      const monthDenied = monthBatch.filter(item => !item.passed);
      assert.equal(monthDenied.length, 2);
      for (const { res } of monthDenied) {
        assert.equal(res.statusCode, 429);
        assert.equal(res.headers['X-RateLimit-Scope'], 'month');
        assert.ok(Number(res.headers['Retry-After']) >= 1);
        assert.equal(res.body.error.code, 'COMMUNICATION_MONTHLY_QUOTA_EXCEEDED');
      }
      // Monthly rejections must refund their global daily pre-charge.
      assert.equal(monthStore.used('communicationEnhancementDailyBudgets', DAY_KEY), 4);
    });

    it('returns sanitized 503 and refunds global points when monthly or global storage fails', async function() {
      const storeClient = createConcurrentBudgetMongo();
      const failingMonthlyMiddleware = createCommunicationEnhancementRateLimitMiddleware({
        storeClient,
        now: () => LAST_SECOND,
        env: { CARE_NEXT_ENABLED: 'false' },
        config: { enabled: true, pointsPerMinute: 30, monthlyPoints: 300, globalDailyPoints: 100 },
        limiters: {
          minute: createAtomicMemoryLimiter({ points: 30 }),
          monthly: { consume: async () => { throw createLeakError(); } }
        }
      });

      const resMonthly = createResponse();
      await failingMonthlyMiddleware(
        createRequest('user-a', 'generateCommunicationPictogram'),
        resMonthly,
        () => assert.fail('Provider must not execute on monthly store failure')
      );
      assert.equal(resMonthly.statusCode, 503);
      assert.equal(resMonthly.body.error.code, 'COMMUNICATION_RATE_LIMIT_UNAVAILABLE');
      assertNoLeak(resMonthly.body);
      assert.equal(storeClient.used('communicationEnhancementDailyBudgets', DAY_KEY), 0);

      const failingGlobalMiddleware = createCommunicationEnhancementRateLimitMiddleware({
        globalBudget: { consume: async () => { throw createLeakError(); } },
        now: () => LAST_SECOND,
        config: resolveCommunicationEnhancementRateLimitConfig({}, 'production'),
        limiters: { minute: createAtomicMemoryLimiter({ points: 30 }), monthly: createAtomicMemoryLimiter({ points: 300 }) }
      });

      const resGlobal = createResponse();
      await failingGlobalMiddleware(
        createRequest('user-b', 'resegmentCommunicationText'),
        resGlobal,
        () => assert.fail('Provider must not execute on global store failure')
      );
      assert.equal(resGlobal.statusCode, 503);
      assert.equal(resGlobal.body.error.code, 'COMMUNICATION_RATE_LIMIT_UNAVAILABLE');
      assertNoLeak(resGlobal.body);
    });
  });

  describe('A02/R-018/R-019: AI token quota concurrency across legacy, Care, image review, and Omni', function() {
    it('blocks concurrent legacy and Care callers at the shared global daily token cap before Care receipt writes', async function() {
      const storeClient = createConcurrentBudgetMongo();
      const config = {
        enabled: true,
        monthlyTokens: 200000,
        globalDailyTokens: 12000,
        textReservationTokens: 4096,
        imageReservationTokens: 8192
      };
      const service = createCommunicationAiTokenQuotaService({
        storeClient,
        now: () => LAST_SECOND,
        lifecycleEnabled: () => false,
        limiter: createAtomicMemoryLimiter({ points: 200000 }),
        config
      });
      const legacyMiddleware = createCommunicationAiTokenQuotaMiddleware({
        config, service, env: { CARE_NEXT_ENABLED: 'false' }
      });
      const careMiddleware = createCommunicationAiTokenQuotaMiddleware({
        config, service, env: { CARE_NEXT_ENABLED: 'true' }
      });

      let careReceiptsWritten = 0;
      let reservedTotal = 0;
      const batch = [
        { middleware: careMiddleware, req: createRequest('care-img', 'generateCommunicationPictogram'), care: true, tokens: 8192 },
        { middleware: legacyMiddleware, req: createRequest('legacy-txt-1', 'resegmentCommunicationText'), care: false, tokens: 4096 },
        { middleware: careMiddleware, req: createRequest('care-txt-2', 'generateCommunicationSentences'), care: true, tokens: 4096 },
        { middleware: legacyMiddleware, req: createRequest('legacy-txt-3', 'editPhrase'), care: false, tokens: 4096 },
        { middleware: careMiddleware, req: createRequest('care-txt-4', 'resegmentCommunicationText'), care: true, tokens: 4096 }
      ];

      const outcomes = await Promise.all(batch.map(async entry => {
        const res = createResponse();
        let passed = false;
        await entry.middleware(entry.req, res, () => {
          passed = true;
          reservedTotal += entry.tokens;
          if (entry.care) careReceiptsWritten += 1;
        });
        return { passed, res, care: entry.care };
      }));

      assert.ok(reservedTotal <= 12000);
      assert.equal(storeClient.used('communicationAiDailyTokenBudgets', DAY_KEY), reservedTotal);
      const rejected = outcomes.filter(item => !item.passed);
      assert.ok(rejected.length >= 2);
      assert.equal(careReceiptsWritten, outcomes.filter(item => item.passed && item.care).length);
      for (const { res } of rejected) {
        assert.equal(res.statusCode, 429);
        assert.equal(res.headers['Retry-After'], '1');
        assert.equal(res.headers['X-RateLimit-Scope'], 'ai-token-global-day');
        assert.equal(res.headers['X-AI-Token-Quota-Limit'], undefined);
        assert.equal(res.body.error.code, GLOBAL_QUOTA_EXCEEDED);
      }
    });

    it('enforces per-user monthly token 429 under concurrency and refunds the global daily reservation', async function() {
      const storeClient = createConcurrentBudgetMongo();
      const monthlyLimiter = createAtomicMemoryLimiter({ points: 8192, msBeforeNext: 7200000 });
      const config = {
        enabled: true,
        monthlyTokens: 8192,
        globalDailyTokens: 50000,
        textReservationTokens: 4096,
        imageReservationTokens: 8192
      };
      const service = createCommunicationAiTokenQuotaService({
        storeClient,
        now: () => LAST_SECOND,
        lifecycleEnabled: () => false,
        limiter: monthlyLimiter,
        config
      });
      const middleware = createCommunicationAiTokenQuotaMiddleware({
        config, service, env: { CARE_NEXT_ENABLED: 'false' }
      });

      const results = await Promise.all(Array.from({ length: 4 }, async () => {
        const res = createResponse();
        let passed = false;
        await middleware(createRequest('same-user', 'resegmentCommunicationText'), res, () => { passed = true; });
        return { passed, res };
      }));

      assert.equal(results.filter(item => item.passed).length, 2);
      const denied = results.filter(item => !item.passed);
      assert.equal(denied.length, 2);
      for (const { res } of denied) {
        assert.equal(res.statusCode, 429);
        assert.equal(res.headers['X-RateLimit-Scope'], 'ai-token-month');
        assert.ok(Number(res.headers['Retry-After']) >= 1);
        assert.equal(res.body.error.code, 'COMMUNICATION_AI_TOKEN_QUOTA_EXCEEDED');
      }
      assert.equal(storeClient.used('communicationAiDailyTokenBudgets', DAY_KEY), 8192);
    });

    it('blocks subsequent callers after over-reservation settlement, downgrades private visual review to unchecked, and settles Omni usage once', async function() {
      const storeClient = createConcurrentBudgetMongo();
      const config = {
        enabled: true,
        monthlyTokens: 200000,
        globalDailyTokens: 10000,
        textReservationTokens: 4096,
        imageReservationTokens: 4096
      };
      const service = createCommunicationAiTokenQuotaService({
        storeClient,
        now: () => LAST_SECOND,
        lifecycleEnabled: () => false,
        limiter: createAtomicMemoryLimiter({ points: 200000 }),
        config
      });

      // Single Omni streaming call starts with 4096 reservation, settles at 10500 (over cap).
      const omniReservation = await service.reserve({
        userId: 'omni-user',
        operationId: 'understandCommunicationOmniAudio'
      });
      const omniProvider = createCommunicationOmniAudioProvider({
        configuration: { model: 'synthetic-omni-model', timeoutMs: 2000 },
        client: {
          chat: {
            completions: {
              async *create() {
                yield {
                  choices: [{
                    delta: {
                      content: '{"transcript":"要喝水","intent":"饮水","concepts":["喝水"],"polarity":"affirmative","has_negation":false,"need_clarify":false}'
                    }
                  }]
                };
                yield { choices: [], usage: { total_tokens: 10500 } };
              }
            }
          }
        }
      });
      const omniResult = await omniProvider.understand(
        { buffer: Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64)]), mimetype: 'audio/mpeg' },
        {},
        {
          beforeProvider: () => service.markProviderStarted(omniReservation),
          onUsage: usage => service.settleReservation(omniReservation, usage)
        }
      );
      assert.equal(omniResult.transcript, '要喝水');
      assert.equal(storeClient.used('communicationAiDailyTokenBudgets', DAY_KEY), 10500);

      // Concurrent subsequent callers across text, image, and Omni must all receive 429.
      const middleware = createCommunicationAiTokenQuotaMiddleware({
        config, service, env: { CARE_NEXT_ENABLED: 'true' }
      });
      let upstreamInvoked = 0;
      const followups = await Promise.all([
        createRequest('u1', 'resegmentCommunicationText'),
        createRequest('u2', 'generateCommunicationPictogram'),
        createRequest('u3', 'understandCommunicationOmniAudio')
      ].map(async req => {
        const res = createResponse();
        await middleware(req, res, () => { upstreamInvoked += 1; });
        return res;
      }));
      assert.equal(upstreamInvoked, 0);
      for (const res of followups) {
        assert.equal(res.statusCode, 429);
        assert.equal(res.body.error.code, GLOBAL_QUOTA_EXCEEDED);
        assert.equal(res.headers['Retry-After'], '1');
      }

      // Private visual review degrades to unchecked without calling the vision provider.
      let reviewProviderCalls = 0;
      const review = createVisualReview({
        model: 'synthetic-review-model',
        limit: 10,
        now: () => LAST_SECOND.getTime(),
        client: {
          chat: {
            completions: {
              async create() {
                reviewProviderCalls += 1;
                return { choices: [{ message: { content: '喝水' } }], usage: { total_tokens: 100 } };
              }
            }
          }
        }
      });
      const png = await sharp({
        create: { width: 16, height: 16, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } }
      }).png().toBuffer();
      const verdict = await review('喝水', png, {
        privateImage: true,
        async beforeProvider() {
          const r = await service.reserve({
            userId: 'review-user',
            operationId: 'generateCommunicationPictogram',
            globalOnly: true
          });
          service.markProviderStarted(r);
        }
      });
      assert.equal(verdict, 'unchecked');
      assert.equal(reviewProviderCalls, 0);
    });

    it('returns sanitized 503 on store errors, refunds global tokens on monthly error, and prevents double settle/release under concurrency', async function() {
      const storeClient = createConcurrentBudgetMongo();
      const config = {
        enabled: true,
        monthlyTokens: 200000,
        globalDailyTokens: 50000,
        textReservationTokens: 4096,
        imageReservationTokens: 8192
      };

      // Monthly store failure must return 503 without leak and refund global pre-charge.
      const monthlyErrService = createCommunicationAiTokenQuotaService({
        storeClient,
        now: () => LAST_SECOND,
        lifecycleEnabled: () => false,
        limiter: { consume: async () => { throw createLeakError(); } },
        config
      });
      const monthlyErrMiddleware = createCommunicationAiTokenQuotaMiddleware({
        config, service: monthlyErrService, env: { CARE_NEXT_ENABLED: 'false' }
      });
      const res503 = createResponse();
      await monthlyErrMiddleware(
        createRequest('user-err', 'resegmentCommunicationText'),
        res503,
        () => assert.fail('Must not execute provider when monthly token store fails')
      );
      assert.equal(res503.statusCode, 503);
      assert.equal(res503.body.error.code, 'COMMUNICATION_AI_TOKEN_QUOTA_UNAVAILABLE');
      assertNoLeak(res503.body);
      assert.equal(storeClient.used('communicationAiDailyTokenBudgets', DAY_KEY), 0);

      // Global store failure must return 503 without leak.
      const globalErrMiddleware = createCommunicationAiTokenQuotaMiddleware({
        config: resolveCommunicationAiTokenQuotaConfig({}, 'production'),
        globalBudget: { consume: async () => { throw createLeakError(); } },
        limiter: createAtomicMemoryLimiter({ points: 200000 }),
        now: () => LAST_SECOND
      });
      const resGlobal503 = createResponse();
      await globalErrMiddleware(
        createRequest('user-global-err', 'resegmentCommunicationText'),
        resGlobal503,
        () => assert.fail('Must not execute provider when global token store fails')
      );
      assert.equal(resGlobal503.statusCode, 503);
      assert.equal(resGlobal503.body.error.code, 'COMMUNICATION_AI_TOKEN_QUOTA_UNAVAILABLE');
      assertNoLeak(resGlobal503.body);

      // Concurrent settle + release race must settle once (no double deduction or refund).
      const raceMonthly = createAtomicMemoryLimiter({ points: 200000 });
      const raceService = createCommunicationAiTokenQuotaService({
        storeClient,
        now: () => LAST_SECOND,
        lifecycleEnabled: () => false,
        limiter: raceMonthly,
        config
      });
      const reservation = await raceService.reserve({
        userId: 'race-user',
        operationId: 'resegmentCommunicationText',
        globalOnly: false
      });
      raceService.markProviderStarted(reservation);
      await Promise.all([
        raceService.settleReservation(reservation, { total_tokens: 1500 }),
        raceService.settleReservation(reservation, { total_tokens: 1500 }),
        raceService.releaseReservation(reservation),
        raceService.releaseReservation(reservation)
      ]);
      assert.equal(storeClient.used('communicationAiDailyTokenBudgets', DAY_KEY), 1500);
      assert.equal(raceMonthly.usage.get(reservation.key), 1500);
    });
  });

  describe('A03/R-020: SMS verification global daily cap and 429/503 guardrails', function() {
    it('enforces shared cap 100 across registration/login/password-reset under concurrency (99/100/101), zero PII in ledger, and resets at UTC midnight', async function() {
      const storeClient = createConcurrentBudgetMongo();
      let currentNow = LAST_SECOND;
      class AtomicLocalLimiter {
        constructor(options) {
          this.inner = createAtomicMemoryLimiter({
            points: options.points,
            msBeforeNext: options.duration * 1000
          });
        }
        consume(key, amount) { return this.inner.consume(key, amount); }
      }
      const limiters = createPhoneVerificationMongoLimiters({
        storeClient,
        RateLimiterClass: AtomicLocalLimiter,
        env: { PHONE_VERIFICATION_GLOBAL_DAILY_CAP: '100' }
      });

      let providerCalls = 0;
      let createdChallenges = 0;
      const service = createPhoneVerificationService({
        configuration: { available: true, hashSecret: 'synthetic-sms-hash-secret-32-bytes-ok' },
        limiters,
        now: () => currentNow,
        repository: {
          create: async () => { createdChallenges += 1; },
          setProviderRequestId: async () => {},
          remove: async () => {}
        },
        provider: {
          id: 'synthetic-sms',
          sendCode: async () => {
            providerCalls += 1;
            return { requestId: `req-${providerCalls}` };
          }
        }
      });
      const controller = createPhoneVerificationController(service);
      const purposes = ['registration', 'login', 'password-reset'];

      // Seed 98 sends across distinct synthetic phones, IPs, and all three purposes.
      for (let i = 0; i < 98; i++) {
        const res = createResponse();
        await controller.requestPhoneVerification({
          body: { phone: `1380013${String(i).padStart(4, '0')}`, purpose: purposes[i % 3] },
          ip: `192.0.2.${(i % 200) + 1}`
        }, res);
        assert.equal(res.statusCode, 200);
      }
      assert.equal(providerCalls, 98);

      // Fire 6 concurrent requests competing for slots 99 & 100 (101..104 must be rejected).
      const concurrentResponses = await Promise.all(Array.from({ length: 6 }, async (_, idx) => {
        const res = createResponse();
        await controller.requestPhoneVerification({
          body: { phone: `1390013${String(idx).padStart(4, '0')}`, purpose: purposes[idx % 3] },
          ip: `198.51.100.${idx + 1}`
        }, res);
        return res;
      }));

      const okResponses = concurrentResponses.filter(res => res.statusCode === 200);
      const limitedResponses = concurrentResponses.filter(res => res.statusCode === 429);
      assert.equal(okResponses.length, 2);
      assert.equal(limitedResponses.length, 4);
      assert.equal(providerCalls, 100);
      assert.equal(createdChallenges, 100);
      for (const res of limitedResponses) {
        assert.equal(res.headers['Retry-After'], '1');
        assert.equal(res.body.error.code, 'PHONE_VERIFICATION_GLOBAL_DAILY_CAP_EXCEEDED');
      }

      // Global daily ledger must contain ONLY the UTC date key and integer count (no phone or IP).
      const globalKeys = storeClient.keys('phoneVerificationGlobalDailyBudgets');
      assert.deepEqual(globalKeys, [DAY_KEY]);
      const serializedLedger = JSON.stringify([...storeClient.collections.get('phoneVerificationGlobalDailyBudgets').entries()]);
      assert.doesNotMatch(serializedLedger, /1380013|1390013|192\.0\.2\.|198\.51\.100\./);

      // Next UTC day resets cap.
      currentNow = NEXT_DAY;
      const nextDayRes = createResponse();
      await controller.requestPhoneVerification({
        body: { phone: '13900139999', purpose: 'password-reset' },
        ip: '203.0.113.1'
      }, nextDayRes);
      assert.equal(nextDayRes.statusCode, 200);
      assert.equal(providerCalls, 101);
      assert.equal(storeClient.used('phoneVerificationGlobalDailyBudgets', NEXT_DAY_KEY), 1);
    });

    it('rejects concurrent same-phone burst at local resend limiter with 429 + Retry-After without consuming global daily SMS budget', async function() {
      const storeClient = createConcurrentBudgetMongo();
      class AtomicLocalLimiter {
        constructor(options) {
          this.inner = createAtomicMemoryLimiter({
            points: options.points,
            msBeforeNext: options.duration * 1000
          });
        }
        consume(key, amount) { return this.inner.consume(key, amount); }
      }
      const limiters = createPhoneVerificationMongoLimiters({
        storeClient,
        RateLimiterClass: AtomicLocalLimiter,
        env: { PHONE_VERIFICATION_GLOBAL_DAILY_CAP: '100' }
      });

      let providerCalls = 0;
      const service = createPhoneVerificationService({
        configuration: { available: true, hashSecret: 'synthetic-sms-hash-secret-32-bytes-ok' },
        limiters,
        now: () => LAST_SECOND,
        repository: { create: async () => {}, setProviderRequestId: async () => {}, remove: async () => {} },
        provider: { id: 'synthetic-sms', sendCode: async () => { providerCalls += 1; return { requestId: 'r1' }; } }
      });
      const controller = createPhoneVerificationController(service);

      const batch = await Promise.all(Array.from({ length: 4 }, async () => {
        const res = createResponse();
        await controller.requestPhoneVerification({
          body: { phone: '13800138888', purpose: 'login' },
          ip: '198.51.100.50'
        }, res);
        return res;
      }));

      assert.equal(batch.filter(r => r.statusCode === 200).length, 1);
      const denied = batch.filter(r => r.statusCode === 429);
      assert.equal(denied.length, 3);
      for (const res of denied) {
        assert.equal(res.body.error.code, 'PHONE_VERIFICATION_RATE_LIMITED');
        assert.ok(Number(res.headers['Retry-After']) >= 1);
      }
      assert.equal(providerCalls, 1);
      assert.equal(storeClient.used('phoneVerificationGlobalDailyBudgets', DAY_KEY), 1);
    });

    it('fails closed with sanitized 503 on global store error, local store error, and uncertain provider overload (retaining count on uncertain dispatch)', async function() {
      // 1) Global budget store unavailable -> 503, zero challenge/provider calls, no leak.
      let created = 0;
      let sent = 0;
      const globalErrController = createPhoneVerificationController(createPhoneVerificationService({
        configuration: { available: true, hashSecret: 'synthetic-sms-hash-secret-32-bytes-ok' },
        now: () => LAST_SECOND,
        limiters: {
          ipHourly: createAtomicMemoryLimiter({ points: 20 }),
          phoneDaily: createAtomicMemoryLimiter({ points: 2 }),
          resend: createAtomicMemoryLimiter({ points: 1 }),
          globalDaily: { consume: async () => { throw createLeakError(); } }
        },
        repository: { create: async () => { created += 1; }, setProviderRequestId: async () => {} },
        provider: { id: 'synthetic-sms', sendCode: async () => { sent += 1; } }
      }));
      const resGlobal = createResponse();
      await globalErrController.requestPhoneVerification({
        body: { phone: '13800138001', purpose: 'registration' },
        ip: '192.0.2.10'
      }, resGlobal);
      assert.equal(resGlobal.statusCode, 503);
      assert.equal(resGlobal.body.error.code, 'PHONE_VERIFICATION_RATE_LIMIT_UNAVAILABLE');
      assertNoLeak(resGlobal.body);
      assert.equal(created, 0);
      assert.equal(sent, 0);

      // 2) Local limiter unavailable -> 503, global budget untouched, zero provider calls.
      const storeClient = createConcurrentBudgetMongo();
      const localErrController = createPhoneVerificationController(createPhoneVerificationService({
        configuration: { available: true, hashSecret: 'synthetic-sms-hash-secret-32-bytes-ok' },
        now: () => LAST_SECOND,
        limiters: {
          ipHourly: { consume: async () => { throw createLeakError(); } },
          phoneDaily: createAtomicMemoryLimiter({ points: 2 }),
          resend: createAtomicMemoryLimiter({ points: 1 }),
          globalDaily: createPhoneVerificationMongoLimiters({
            storeClient,
            RateLimiterClass: class { consume() {} },
            env: { PHONE_VERIFICATION_GLOBAL_DAILY_CAP: '10' }
          }).globalDaily
        },
        repository: { create: async () => { created += 1; }, setProviderRequestId: async () => {} },
        provider: { id: 'synthetic-sms', sendCode: async () => { sent += 1; } }
      }));
      const resLocal = createResponse();
      await localErrController.requestPhoneVerification({
        body: { phone: '13800138002', purpose: 'login' },
        ip: '192.0.2.11'
      }, resLocal);
      assert.equal(resLocal.statusCode, 503);
      assert.equal(resLocal.body.error.code, 'PHONE_VERIFICATION_RATE_LIMIT_UNAVAILABLE');
      assertNoLeak(resLocal.body);
      assert.equal(storeClient.used('phoneVerificationGlobalDailyBudgets', DAY_KEY), 0);
      assert.equal(sent, 0);

      // 3) Provider throws uncertain overload error -> 503, no leak, challenge cleaned up, global count retained.
      let removedChallenges = 0;
      const providerErrLimiters = createPhoneVerificationMongoLimiters({
        storeClient,
        RateLimiterClass: class { async consume() {} },
        env: { PHONE_VERIFICATION_GLOBAL_DAILY_CAP: '10' }
      });
      const providerErrController = createPhoneVerificationController(createPhoneVerificationService({
        configuration: { available: true, hashSecret: 'synthetic-sms-hash-secret-32-bytes-ok' },
        now: () => LAST_SECOND,
        limiters: providerErrLimiters,
        repository: {
          create: async () => {},
          remove: async () => { removedChallenges += 1; },
          setProviderRequestId: async () => {}
        },
        provider: {
          id: 'synthetic-sms',
          sendCode: async () => { throw createLeakError(); }
        }
      }));
      const resProvider = createResponse();
      await providerErrController.requestPhoneVerification({
        body: { phone: '13800138003', purpose: 'password-reset' },
        ip: '192.0.2.12'
      }, resProvider);
      assert.equal(resProvider.statusCode, 503);
      assert.equal(resProvider.body.error.code, 'PHONE_VERIFICATION_UNAVAILABLE');
      assertNoLeak(resProvider.body);
      assert.equal(removedChallenges, 1);
      assert.equal(storeClient.used('phoneVerificationGlobalDailyBudgets', DAY_KEY), 1);
    });
  });

  describe('N38: recording revocation and expired fallback cleanup under concurrency', function() {
    const audio = Buffer.from('ID3n38-synthetic-audio');
    const audioSha = createHash('sha256').update(audio).digest('hex');
    const accountScope = 'n38-account';
    const baseTurn = { accountScope, turnId: 'n38-turn', generation: 1 };
    const crypto = createCareCrypto({ synthetic: '2'.repeat(64) }, 'synthetic');

    function decodeMongoDoc(doc) {
      const { _id, version, offset, expiresAt, leaseUntil, chunks, sealedPayload, ...metadata } = doc;
      const opened = crypto.open(sealedPayload, JSON.stringify(['audio_sessions', metadata.accountScope, metadata.audioId, version]));
      return { metadata, chunks, opened };
    }

    it('persists revocation cleanup with zero residue even when concurrent callers fail with 409 conflict', async function() {
      const mongo = createSharedAudioMongo();
      let time = 1_766_000_000_000;
      const now = () => time;
      const turnControlA = createTurnInterruptControl({
        storage: createMongoTurnInterruptStorage(mongo.connection(), { now })
      });
      const turnControlB = createTurnInterruptControl({
        storage: createMongoTurnInterruptStorage(mongo.connection(), { now })
      });
      const storeA = createAudioUploadSessionStore({
        turnControl: turnControlA,
        storage: createMongoAudioUploadStorage(mongo.connection(), { crypto, now }),
        now
      });
      const storeB = createAudioUploadSessionStore({
        turnControl: turnControlB,
        storage: createMongoAudioUploadStorage(mongo.connection(), { crypto, now }),
        now
      });

      const key = { accountScope, audioId: 'audio-revoke-conflict' };
      const initPayload = {
        ...key, ...baseTurn, contentType: 'audio/mpeg', totalBytes: audio.length, sha256: audioSha
      };
      await storeA.initSession(initPayload);
      await storeA.appendChunk({ ...key, expectedOffset: 0, chunkSha256: audioSha, chunkBuffer: audio });
      await storeA.commitUpload(key);

      // Revoke the turn floor directly without running background revokeSealedRecognitions
      // so the session still holds raw audio bytes until the next failing operation.
      await turnControlA.interruptTurn({ ...baseTurn, opId: 'n38-stop-1' });

      // Fire concurrent failing operations (metadata conflict + offset conflict) alongside status reads.
      const settled = await Promise.allSettled([
        storeB.initSession({ ...initPayload, totalBytes: audio.length + 1 }),
        storeA.appendChunk({ ...key, expectedOffset: 1, chunkSha256: audioSha, chunkBuffer: audio.subarray(1) }),
        storeB.getSessionStatus(key),
        storeA.commitUpload(key)
      ]);

      assert.equal(settled[0].status, 'rejected');
      assert.equal(settled[0].reason.status, 409);
      assert.equal(settled[0].reason.code, 'UPLOAD_METADATA_CONFLICT');
      assert.equal(settled[1].status, 'rejected');
      assert.equal(settled[1].reason.status, 409);
      assert.equal(settled[1].reason.code, 'UPLOAD_OFFSET_CONFLICT');
      assert.equal(settled[2].status, 'fulfilled');
      assert.equal(settled[2].value.recognitionStatus, 'revoked');
      assert.equal(settled[3].status, 'fulfilled');
      assert.equal(settled[3].value.recognitionStatus, 'revoked');

      const doc = await mongo.collection('audio_sessions').findOne(key);
      assert.equal(doc.bufferedBytes, 0);
      assert.equal(doc.recognitionStatus, 'revoked');
      assert.equal(doc.leaseUntil, null);
      const { opened } = decodeMongoDoc(doc);
      assert.deepEqual(opened.bytes, [null]);
      assert.equal(opened.recognitionResult, undefined);
      assert.equal(opened.recognitionError, undefined);
    });

    it('clears expired Omni fallback bytes even on failing operations or auth errors and restores memory capacity immediately', async function() {
      let time = 1_766_000_000_000;
      const now = () => time;
      const turnControl = createTurnInterruptControl({ now });
      const memory = createMemoryAudioUploadStorage({ now, maxAccountBytes: audio.length });
      let authHook = async () => true;
      const store = createAudioUploadSessionStore({
        turnControl,
        storage: memory,
        now,
        authorizeRecording: input => authHook(input)
      });

      const key = { accountScope, audioId: 'audio-omni-expired' };
      const initPayload = {
        ...key, ...baseTurn, contentType: 'audio/mpeg', totalBytes: audio.length, sha256: audioSha
      };

      // Seed a sealed Omni session retaining fallback bytes for 5 minutes (300000 ms).
      await memory.transact(key, () => ({
        session: {
          ...initPayload,
          status: 'sealed',
          uploadOffset: audio.length,
          bufferedBytes: audio.length,
          chunks: [{ offset: 0, sha256: audioSha, length: audio.length, bytes: Buffer.from(audio) }],
          audioReceipt: 'audio_synthetic',
          recognitionId: 'asr_synthetic',
          recognitionRoute: 'omni',
          recognitionStatus: 'completed',
          recognitionResult: { transcript: 'synthetic omni ok' },
          fallbackUntil: time + 300000,
          expiresAt: time + 24 * 60 * 60 * 1000
        }
      }));

      // 1ms before expiry, bytes remain buffered so capacity is full.
      time += 299999;
      const nextKey = { accountScope, audioId: 'audio-next-capacity' };
      await store.initSession({ ...initPayload, ...nextKey, generation: 2 });
      await assert.rejects(
        () => store.appendChunk({ ...nextKey, expectedOffset: 0, chunkSha256: audioSha, chunkBuffer: audio }),
        { status: 429, code: 'UPLOAD_CAPACITY_EXCEEDED' }
      );

      // Cross the 5-minute window: even when authorizeRecording throws a transient error,
      // N38 persists the expired fallback byte cleanup before surfacing the error.
      time += 1;
      authHook = async () => { throw createLeakError(); };
      await assert.rejects(
        () => store.initSession({ ...initPayload, totalBytes: audio.length + 1 }),
        error => error.message.includes(SECRET_LEAK_MARKER)
      );

      // Memory capacity must now be freed for the next upload!
      authHook = async () => true;
      const appended = await store.appendChunk({
        ...nextKey, expectedOffset: 0, chunkSha256: audioSha, chunkBuffer: audio
      });
      assert.equal(appended.uploadOffset, audio.length);

      // Concurrent status reads after expiry remain idempotent and keep the completed result.
      const [status1, status2] = await Promise.all([
        store.getSessionStatus(key),
        store.getSessionStatus(key)
      ]);
      assert.deepEqual(status1.recognitionResult, { transcript: 'synthetic omni ok' });
      assert.deepEqual(status2.recognitionResult, { transcript: 'synthetic omni ok' });
    });

    it('surfaces cleanup write failure honestly, succeeds idempotently on retry, and returns 503 on persistent CAS contention', async function() {
      const mongo = createSharedAudioMongo();
      let time = 1_766_000_000_000;
      const now = () => time;
      const turnControl = createTurnInterruptControl({
        storage: createMongoTurnInterruptStorage(mongo.connection(), { now })
      });
      const storage = createMongoAudioUploadStorage(mongo.connection(), { crypto, now });
      const store = createAudioUploadSessionStore({ turnControl, storage, now });

      const key = { accountScope, audioId: 'audio-retry-cleanup' };
      const otherKey = { accountScope, audioId: 'audio-other-turn' };
      const initPayload = {
        ...key, ...baseTurn, contentType: 'audio/mpeg', totalBytes: audio.length, sha256: audioSha
      };
      const otherInitPayload = {
        ...otherKey, accountScope, turnId: 'other-turn', generation: 1,
        contentType: 'audio/mpeg', totalBytes: audio.length, sha256: audioSha
      };

      await store.initSession(initPayload);
      await store.appendChunk({ ...key, expectedOffset: 0, chunkSha256: audioSha, chunkBuffer: audio });
      await store.commitUpload(key);

      await store.initSession(otherInitPayload);
      await store.appendChunk({ ...otherKey, expectedOffset: 0, chunkSha256: audioSha, chunkBuffer: audio });
      await store.commitUpload(otherKey);

      await turnControl.interruptTurn({ ...baseTurn, opId: 'n38-write-fail-stop' });

      // Inject transient Mongo write error on first cleanup attempt.
      mongo.collection('audio_sessions').failNextReplace(new Error('transient mongo write failure'));
      await assert.rejects(
        () => store.getSessionStatus(key),
        /transient mongo write failure/
      );
      // Bytes were not falsely marked cleaned when storage write failed.
      const beforeRetry = await mongo.collection('audio_sessions').findOne(key);
      assert.equal(beforeRetry.bufferedBytes, audio.length);

      // Concurrent retries complete cleanup idempotently with zero residue; other turn untouched.
      const retries = await Promise.all([
        store.getSessionStatus(key),
        store.getSessionStatus(key),
        store.commitUpload(key)
      ]);
      for (const status of retries) {
        assert.equal(status.recognitionStatus, 'revoked');
        assert.equal(status.recognitionResult, undefined);
      }
      const afterRetry = await mongo.collection('audio_sessions').findOne(key);
      assert.equal(afterRetry.bufferedBytes, 0);
      assert.equal(afterRetry.recognitionStatus, 'revoked');
      assert.deepEqual(decodeMongoDoc(afterRetry).opened.bytes, [null]);

      const otherDoc = await mongo.collection('audio_sessions').findOne(otherKey);
      assert.equal(otherDoc.bufferedBytes, audio.length);
      assert.equal(otherDoc.recognitionStatus, 'queued');

      // Persistent CAS contention returns controlled 503 UPLOAD_STORAGE_BUSY.
      mongo.collection('audio_sessions').setAlwaysMissReplace(true);
      await assert.rejects(
        () => store.takeRecognition(otherKey),
        { status: 503, code: 'UPLOAD_STORAGE_BUSY' }
      );
      mongo.collection('audio_sessions').setAlwaysMissReplace(false);
    });

    it('clears expired semantic lease audio bytes and persists RECOGNITION_OUTCOME_UNKNOWN even when caller throws', async function() {
      const mongo = createSharedAudioMongo();
      let time = 1_766_000_000_000;
      const now = () => time;
      const turnControl = createTurnInterruptControl({
        storage: createMongoTurnInterruptStorage(mongo.connection(), { now })
      });
      const storage = createMongoAudioUploadStorage(mongo.connection(), { crypto, now });
      const store = createAudioUploadSessionStore({
        turnControl,
        storage,
        now,
        authorizeRecording: async () => true
      });

      const key = { accountScope, audioId: 'audio-semantic-expired-lease' };
      const initPayload = {
        ...key, ...baseTurn, contentType: 'audio/mpeg', totalBytes: audio.length, sha256: audioSha
      };
      await storage.transact(key, () => ({
        session: {
          ...initPayload,
          semantic: true,
          protectedRecording: true,
          purpose: 'picture',
          status: 'sealed',
          uploadOffset: audio.length,
          bufferedBytes: audio.length,
          chunks: [{ offset: 0, sha256: audioSha, length: audio.length, bytes: Buffer.from(audio) }],
          audioReceipt: 'audio_sem',
          recognitionId: 'asr_sem',
          recognitionRoute: 'asr',
          recognitionStatus: 'queued',
          leaseUntil: time + 1000,
          expiresAt: time + 24 * 60 * 60 * 1000
        }
      }));

      time += 1000;
      await assert.rejects(
        () => store.initSession({ ...initPayload, totalBytes: audio.length + 1 }),
        { status: 409, code: 'UPLOAD_METADATA_CONFLICT' }
      );

      const doc = await mongo.collection('audio_sessions').findOne(key);
      assert.equal(doc.bufferedBytes, 0);
      assert.equal(doc.recognitionStatus, 'failed');
      assert.equal(doc.leaseUntil, null);
      const { opened } = decodeMongoDoc(doc);
      assert.deepEqual(opened.bytes, [null]);
      assert.equal(opened.recognitionError, 'RECOGNITION_OUTCOME_UNKNOWN');
    });
  });
});
