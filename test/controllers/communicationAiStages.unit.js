'use strict';

const chai = require('chai');
const {
  DEFAULT_FAST_AI_TIMEOUT_MS,
  createCommunicationAiProvider,
  normalizeFastTimeout,
  resolveCommunicationAiConfig,
  resolveRecommendRequestOptions
} = require('../../api/helpers/communicationAiProvider');
const { createCommunicationAi } = require('../../api/helpers/communicationAi');
const {
  filterWhitelistedTileIds,
  normalizeCandidateTiles,
  parseRecommendedTileIds
} = require('../../api/helpers/tileRecommendation');
const {
  OPERATION_COSTS
} = require('../../api/helpers/communicationEnhancementRateLimit');
const {
  AI_TOKEN_OPERATION_KINDS,
  createCommunicationAiTokenQuotaService
} = require('../../api/helpers/communicationAiTokenQuota');
const gptController = require('../../api/controllers/gpt');

const expect = chai.expect;

function createResponseHarness() {
  const value = { statusCode: 0, body: null, headers: {} };
  return {
    value,
    response: {
      status(code) {
        value.statusCode = code;
        return this;
      },
      json(body) {
        value.body = body;
        return body;
      },
      set(name, content) {
        value.headers[name] = content;
        return this;
      }
    }
  };
}

function createFakeLimiter() {
  const calls = [];
  let balance = 0;
  return {
    calls,
    getBalance: () => balance,
    async consume(key, points) {
      calls.push(['consume', key, points]);
      balance += points;
      return { consumedPoints: balance, remainingPoints: 100000 - balance };
    },
    async reward(key, points) {
      calls.push(['reward', key, points]);
      balance = Math.max(0, balance - points);
      return { consumedPoints: balance, remainingPoints: 100000 - balance };
    },
    async penalty(key, points) {
      calls.push(['penalty', key, points]);
      balance += points;
      return { consumedPoints: balance, remainingPoints: 100000 - balance };
    }
  };
}

function createFakeDailyBudget(limit = 100000) {
  let spent = 0;
  const calls = [];
  return {
    calls,
    getSpent: () => spent,
    async consume(key, points) {
      calls.push(['consume', key, points]);
      if (spent + points > limit) return false;
      spent += points;
      return true;
    },
    async adjust(key, delta) {
      calls.push(['adjust', key, delta]);
      spent = Math.max(0, spent + delta);
      return true;
    }
  };
}

const AI_STAGE_ENV_KEYS = [
  'AI_API_KEY',
  'AI_BASE_URL',
  'AI_MODEL',
  'AI_FAST_MODEL',
  'AI_MODEL_FAST',
  'AI_SEMANTIC_MODEL',
  'AI_MODEL_SEMANTIC',
  'AI_REQUEST_TIMEOUT_MS',
  'AI_FAST_TIMEOUT_MS',
  'AI_SEMANTIC_TIMEOUT_MS',
  'AI_RESEGMENT_REQUEST_OPTIONS',
  'AI_RECOMMEND_REQUEST_OPTIONS',
  'AI_SENTENCE_REQUEST_OPTIONS',
  'AZURE_OPENAI_API_KEY',
  'AZURE_OPENAI_ENDPOINT'
];

describe('Communication AI Stage 1/2/3 upgrades', function() {
  const savedEnv = {};

  before(function() {
    AI_STAGE_ENV_KEYS.forEach(key => {
      savedEnv[key] = process.env[key];
    });
  });

  beforeEach(function() {
    AI_STAGE_ENV_KEYS.forEach(key => {
      delete process.env[key];
    });
  });

  after(function() {
    AI_STAGE_ENV_KEYS.forEach(key => {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    });
  });

  describe('Stage 1: Fast / Semantic dual-layer routing & soft timeout', function() {
    it('resolves AI_FAST_MODEL, AI_SEMANTIC_MODEL, aliases, and bounded fast timeout', function() {
      expect(DEFAULT_FAST_AI_TIMEOUT_MS).to.equal(2000);
      expect(normalizeFastTimeout('100')).to.equal(500);
      expect(normalizeFastTimeout('1500')).to.equal(1500);
      expect(normalizeFastTimeout('2500')).to.equal(2500);
      expect(normalizeFastTimeout('99999')).to.equal(10000);
      expect(normalizeFastTimeout('bad')).to.equal(2000);

      const primary = resolveCommunicationAiConfig({
        AI_API_KEY: 'fixture-key',
        AI_BASE_URL: 'https://provider.example/v1',
        AI_MODEL: 'base-model',
        AI_FAST_MODEL: 'fast-flash',
        AI_SEMANTIC_MODEL: 'semantic-pro',
        AI_FAST_TIMEOUT_MS: '1800',
        AI_SEMANTIC_TIMEOUT_MS: '8000'
      });
      expect(primary).to.include({
        model: 'base-model',
        fastModel: 'fast-flash',
        semanticModel: 'semantic-pro',
        fastTimeoutMs: 1800,
        semanticTimeoutMs: 8000
      });

      const alias = resolveCommunicationAiConfig({
        AI_API_KEY: 'fixture-key',
        AI_BASE_URL: 'https://provider.example/v1',
        AI_MODEL: 'base-model',
        AI_MODEL_FAST: 'fast-alias',
        AI_MODEL_SEMANTIC: 'semantic-alias'
      });
      expect(alias).to.include({
        fastModel: 'fast-alias',
        semanticModel: 'semantic-alias',
        fastTimeoutMs: 2000
      });

      const fallback = resolveCommunicationAiConfig({
        AI_API_KEY: 'fixture-key',
        AI_BASE_URL: 'https://provider.example/v1',
        AI_MODEL: 'only-base'
      });
      expect(fallback).to.include({
        fastModel: 'only-base',
        semanticModel: 'only-base'
      });
    });

    it('routes resegment and recommend-tiles to fastModel and sentences/clarification to semanticModel', async function() {
      const seen = [];
      const client = {
        chat: {
          completions: {
            async create(payload, options) {
              seen.push({ model: payload.model, timeout: options && options.timeout, maxRetries: options && options.maxRetries });
              const sys = payload.messages[0].content;
              if (sys.includes('分词')) {
                return { choices: [{ message: { content: '{"tokens":["我","喝水"]}' }, finish_reason: 'stop' }], usage: { total_tokens: 12 } };
              }
              if (sys.includes('推荐排序')) {
                return { choices: [{ message: { content: '{"tileIds":["t1"]}' }, finish_reason: 'stop' }], usage: { total_tokens: 10 } };
              }
              return { choices: [{ message: { content: '我喝水。' }, finish_reason: 'stop' }], usage: { total_tokens: 15 } };
            }
          }
        }
      };
      const usage = [];
      const ai = createCommunicationAi({
        client,
        model: 'base-model',
        fastModel: 'fast-tier',
        semanticModel: 'semantic-tier',
        fastTimeoutMs: 1500,
        semanticTimeoutMs: 6000,
        onUsage: event => usage.push(event)
      });

      await ai.resegmentText({ text: '我喝水' });
      await ai.recommendTiles({ candidates: [{ id: 't1', label: '喝水' }], selectedLabels: ['我'] });
      await ai.generateSentenceCandidates({ pictogramLabels: ['我', '喝水'] });

      expect(seen.map(s => s.model)).to.deep.equal(['fast-tier', 'fast-tier', 'semantic-tier']);
      expect(seen[0].timeout).to.equal(1500);
      expect(seen[1].timeout).to.equal(1500);
      expect(seen[2].timeout).to.equal(6000);
      expect(seen.every(s => s.maxRetries === 0)).to.equal(true);
      expect(usage.map(u => u.model)).to.deep.equal(['fast-tier', 'fast-tier', 'semantic-tier']);
    });

    it('returns 503 safely without invoking provider or mischarging when config is missing', async function() {
      let providerStarted = false;
      const harness = createResponseHarness();
      const quotaService = createCommunicationAiTokenQuotaService({
        config: { enabled: true, monthlyTokens: 100000, globalDailyTokens: 100000, textReservationTokens: 4096, imageReservationTokens: 32768 },
        limiter: createFakeLimiter(),
        globalBudget: createFakeDailyBudget()
      });

      await gptController.recommendCommunicationTiles(
        {
          user: { id: 'user-1' },
          body: { candidates: [{ id: 't1', label: '水' }] },
          communicationAiTokenQuotaService: quotaService,
          careUsage: { markProviderStarted: () => { providerStarted = true; } }
        },
        harness.response
      );

      expect(harness.value.statusCode).to.equal(503);
      expect(providerStarted).to.equal(false);
    });

    it('validates recommendation request options strictly and enforces tileIds json_schema', function() {
      const schema = resolveRecommendRequestOptions('{"enable_thinking":false,"response_format":"json_schema"}');
      expect(schema.enable_thinking).to.equal(false);
      expect(schema.response_format.json_schema.schema.required).to.deep.equal(['tileIds']);
      expect(() => resolveRecommendRequestOptions('{"response_format":"text"}'))
        .to.throw('Invalid server recommendation request options')
        .with.property('code', 'AI_RECOMMEND_CONFIGURATION_INVALID');
    });
  });

  describe('Stage 2: Bidirectional clarification 422 fix', function() {
    it('accepts empty-context single-sentence clarification with 200 and 2-3 clear questions', async function() {
      let calls = 0;
      const ai = createCommunicationAi({
        client: {
          chat: { completions: { async create() { calls += 1; throw new Error('should not call'); } } }
        }
      });

      const result = await ai.generateSentenceCandidates({
        pictogramLabels: ['我', '水'],
        candidateMode: 'clarification',
        candidateCount: 2,
        context: { recentSentences: [] }
      });

      expect(calls).to.equal(0);
      expect(result.contextMode).to.equal('single-sentence');
      expect(result.isOfflineFallback).to.equal(true);
      expect(result.requiresConfirmation).to.equal(true);
      expect(result.sourceStored).to.equal(false);
      expect(result.candidates).to.deep.equal(['我想喝水。', '请把水递给我。']);
      expect(result.clarificationQuestions).to.have.length.within(2, 3);
      expect(result.clarificationQuestions[0]).to.include('还是');
    });

    it('accepts sanitized ⟦P1⟧ recentSentences and returns 2-3 clarification questions', async function() {
      let sent;
      const ai = createCommunicationAi({
        semanticModel: 'semantic-clarify',
        client: {
          chat: {
            completions: {
              async create(payload) {
                sent = payload;
                return {
                  choices: [{ message: { content: '2 1' }, finish_reason: 'stop' }],
                  usage: { total_tokens: 28 }
                };
              }
            }
          }
        }
      });

      const result = await ai.generateSentenceCandidates({
        pictogramLabels: ['⟦P1⟧', '我', '水杯'],
        candidateMode: 'clarification',
        candidateCount: 2,
        context: {
          scene: 'home',
          recentSentences: ['⟦P1⟧现在把水杯递给你吗？']
        }
      });

      expect(sent.model).to.equal('semantic-clarify');
      expect(result.contextMode).to.equal('contextual');
      expect(result.isOfflineFallback).to.equal(false);
      expect(result.requiresConfirmation).to.equal(true);
      expect(result.sourceStored).to.equal(false);
      expect(result.candidates).to.deep.equal(['我把水杯递给⟦P1⟧。', '⟦P1⟧把水杯递给我。']);
      expect(result.clarificationQuestions).to.have.length.within(2, 3);
    });

    it('returns valid single-sentence medication/negation clarification (T3.02) without false-positive reversion', async function() {
      const ai = createCommunicationAi({
        client: {
          chat: { completions: { async create() { throw new Error('should not call'); } } }
        }
      });

      const result = await ai.generateSentenceCandidates({
        pictogramLabels: ['我', '不', '药'],
        candidateMode: 'clarification',
        candidateCount: 2
      });

      expect(result.guardStatus).to.equal(undefined);
      expect(result.candidates).to.deep.equal(['我不想吃药。', '那不是我的药。']);
      expect(result.clarificationQuestions).to.have.length(3);
      expect(result.contextMode).to.equal('single-sentence');
      expect(result.isOfflineFallback).to.equal(true);
    });
  });

  describe('Stage 3: recommend-tiles whitelist ID constraint & timeout refund', function() {
    it('registers recommendCommunicationTiles in rate limit and token quota registries', function() {
      expect(OPERATION_COSTS.recommendCommunicationTiles).to.equal(1);
      expect(AI_TOKEN_OPERATION_KINDS.recommendCommunicationTiles).to.equal('text');
    });

    it('filters AI output strictly to exact whitelist IDs with zero hallucination', function() {
      const { allowedIds } = normalizeCandidateTiles([
        { id: 'tile-water', label: '水', role: 'object' },
        { id: 'tile-cup', label: '杯子' },
        { id: 'tile-water', label: '重复水' },
        { id: '', label: '空ID' },
        { id: 'bad\nid', label: '控制字符' }
      ]);
      expect([...allowedIds]).to.deep.equal(['tile-water', 'tile-cup']);

      const parsed = parseRecommendedTileIds('```json\n{"tileIds":["ghost","tile-cup","TILE-WATER",123,"tile-water","tile-cup"]}\n```');
      expect(parsed.valid).to.equal(true);
      const filtered = filterWhitelistedTileIds(parsed.rawIds, allowedIds, 4);
      expect(filtered).to.deep.equal({
        tileIds: ['tile-cup', 'tile-water'],
        rejectedCount: 3
      });

      // Selected tile IDs are excluded from both normalized candidates and whitelist filter
      const deduped = normalizeCandidateTiles(
        [
          { id: 'tile-water', label: '水' },
          { id: 'tile-cup', label: '杯子' },
          { id: 'tile-pain', label: '痛' }
        ],
        { excludeTileIds: ['tile-water'] }
      );
      expect([...deduped.allowedIds]).to.deep.equal(['tile-cup', 'tile-pain']);
      const filteredNoSelected = filterWhitelistedTileIds(
        ['tile-water', 'tile-pain', 'tile-cup'],
        allowedIds,
        4,
        { excludeTileIds: ['tile-water'] }
      );
      expect(filteredNoSelected).to.deep.equal({
        tileIds: ['tile-cup'],
        rejectedCount: 2
      });
    });

    it('excludes selectedTileIds at backend boundary and instructs semantic relevance over list order', async function() {
      let sentPayload;
      let providerCalls = 0;
      const ai = createCommunicationAi({
        fastModel: 'fast-rec',
        client: {
          chat: {
            completions: {
              async create(payload) {
                providerCalls += 1;
                sentPayload = payload;
                // Simulate model still echoing an already-selected tile ID
                return {
                  choices: [{ message: { content: '{"tileIds":["t_water","t_pain","t_head"]}' }, finish_reason: 'stop' }],
                  usage: { total_tokens: 18 }
                };
              }
            }
          }
        }
      });

      const result = await ai.recommendTiles({
        selectedLabels: ['喝水', '很'],
        selectedTileIds: ['t_water'],
        candidates: [
          { id: 't_water', label: '喝水' },
          { id: 't_head', label: '头' },
          { id: 't_pain', label: '痛' }
        ],
        context: { scene: 'rehab_clinic', recentSentences: ['哪里不舒服？头还是肚子？'] },
        limit: 3
      });

      expect(providerCalls).to.equal(1);
      expect(sentPayload.messages[0].content).to.include('按语义相关度');
      expect(sentPayload.messages[0].content).to.include('禁止按 candidates 候选列表的先后顺序');
      const userJson = JSON.parse(sentPayload.messages[1].content);
      expect(userJson.candidates.map(c => c.id)).to.deep.equal(['t_head', 't_pain']);
      expect(result.tileIds).to.deep.equal(['t_pain', 't_head']);
      expect(result.rejectedCount).to.equal(1);

      // When all candidates are already selected, skip upstream call cleanly
      const allSelected = await ai.recommendTiles({
        selectedTileIds: ['t_water'],
        candidates: [{ id: 't_water', label: '喝水' }],
        limit: 2
      });
      expect(providerCalls).to.equal(1);
      expect(allSelected).to.include({
        degraded: true,
        degradedReason: 'empty_output',
        isOfflineFallback: true
      });
      expect(allSelected.tileIds).to.deep.equal([]);
    });

    it('degrades safely when AI returns only hallucinated IDs', async function() {
      const ai = createCommunicationAi({
        fastModel: 'fast-rec',
        client: {
          chat: {
            completions: {
              async create() {
                return {
                  choices: [{ message: { content: '{"tileIds":["fake-1","fake-2"]}' }, finish_reason: 'stop' }],
                  usage: { total_tokens: 18 }
                };
              }
            }
          }
        }
      });

      const result = await ai.recommendTiles({
        selectedLabels: ['我', '想'],
        candidates: [
          { id: 'drink-water', label: '喝水' },
          { id: 'eat-apple', label: '吃苹果' }
        ],
        limit: 2
      });

      expect(result).to.deep.equal({
        tileIds: [],
        rejectedCount: 2,
        provider: 'cboard-api-ai',
        modelTier: 'fast',
        isOfflineFallback: true,
        degraded: true,
        degradedReason: 'invalid_output',
        sourceStored: false
      });
    });

    it('aborts on short fast timeout and refunds BOTH monthly and global daily concurrency reservations', async function() {
      const limiter = createFakeLimiter();
      const dailyBudget = createFakeDailyBudget(10000);
      const quotaService = createCommunicationAiTokenQuotaService({
        config: {
          enabled: true,
          monthlyTokens: 100000,
          globalDailyTokens: 10000,
          textReservationTokens: 4096,
          imageReservationTokens: 32768
        },
        limiter,
        globalBudget: dailyBudget
      });
      const reservation = await quotaService.reserve({
        userId: 'timeout-user',
        operationId: 'recommendCommunicationTiles'
      });
      expect(limiter.getBalance()).to.equal(4096);
      expect(dailyBudget.getSpent()).to.equal(4096);

      const originalProvider = createCommunicationAiProvider;
      let aborted = false;
      const ai = createCommunicationAi({
        fastModel: 'fast-slow',
        fastTimeoutMs: 40,
        client: {
          chat: {
            completions: {
              create(_payload, options) {
                return new Promise((_, reject) => {
                  const timer = setTimeout(() => reject(new Error('late')), 500);
                  options.signal.addEventListener('abort', () => {
                    aborted = true;
                    clearTimeout(timer);
                    reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
                  });
                });
              }
            }
          }
        },
        onProviderStart: () => quotaService.markProviderStarted(reservation)
      });

      let caught;
      try {
        await ai.recommendTiles({
          candidates: [{ id: 't1', label: '喝水' }],
          selectedLabels: ['我']
        });
      } catch (error) {
        caught = error;
      }

      expect(aborted).to.equal(true);
      expect(caught).to.include({ status: 504, code: 'AI_UPSTREAM_TIMEOUT', isSoftTimeout: true });
      await quotaService.releaseReservation(reservation, { refundDaily: true });
      expect(reservation.state).to.equal('released');
      expect(limiter.getBalance()).to.equal(0);
      expect(dailyBudget.getSpent()).to.equal(0);
      expect(originalProvider).to.be.a('function');
    });

    it('enforces global daily cap on concurrent recommend-tiles requests without mischarging', async function() {
      const limiter = createFakeLimiter();
      const dailyBudget = createFakeDailyBudget(4096);
      const quotaService = createCommunicationAiTokenQuotaService({
        config: {
          enabled: true,
          monthlyTokens: 100000,
          globalDailyTokens: 4096,
          textReservationTokens: 4096,
          imageReservationTokens: 32768
        },
        limiter,
        globalBudget: dailyBudget
      });

      const outcomes = await Promise.allSettled([
        quotaService.reserve({ userId: 'u1', operationId: 'recommendCommunicationTiles' }),
        quotaService.reserve({ userId: 'u2', operationId: 'recommendCommunicationTiles' })
      ]);

      const fulfilled = outcomes.filter(item => item.status === 'fulfilled');
      const rejected = outcomes.filter(item => item.status === 'rejected');
      expect(fulfilled).to.have.length(1);
      expect(rejected).to.have.length(1);
      expect(rejected[0].reason.code).to.equal('COMMUNICATION_AI_GLOBAL_DAILY_TOKEN_QUOTA_EXCEEDED');
      expect(dailyBudget.getSpent()).to.equal(4096);
    });

    it('deduplicates selectedTileIds before truncating and enforces code-point slicing and URI rejection on candidates (V-P2-01/02/06)', async function() {
      let sentPayload;
      const ai = createCommunicationAi({
        fastModel: 'fast-rec',
        client: {
          chat: {
            completions: {
              async create(payload) {
                sentPayload = payload;
                return {
                  choices: [{ message: { content: '{"tileIds":["t_warm","t_cup"]}' }, finish_reason: 'stop' }],
                  usage: { total_tokens: 14 }
                };
              }
            }
          }
        }
      });

      const repeatedSelected = [...Array(12).fill('t_water'), 't_warm'];
      const result = await ai.recommendTiles({
        selectedTileIds: repeatedSelected,
        candidates: [
          { id: 't_water', label: '水' },
          { id: 't_warm', label: '温水' },
          { id: 't_cup', label: '水'.repeat(23) + '😀' },
          { id: 'https://evil.example/a.png', label: '坏ID' },
          { id: 't_img', label: 'data:image/png;base64,AAAA' }
        ],
        limit: 3
      });

      const sent = JSON.parse(sentPayload.messages[1].content);
      expect(sent.selectedTileIds).to.deep.equal(['t_water', 't_warm']);
      expect(sent.candidates.map(c => c.id)).to.deep.equal(['t_cup']);
      expect(sent.candidates[0].label).to.equal('水'.repeat(23) + '😀');
      expect(result.tileIds).to.deep.equal(['t_cup']);
      expect(result.rejectedCount).to.equal(1);

      const { candidates: normalized } = normalizeCandidateTiles([
        { id: 't_emoji', label: '水'.repeat(23) + '😀多出来' },
        { id: 't_zw', label: '\u200B\u200C\u200D' },
        { id: 't_url', label: 'https://example.com/x' }
      ]);
      expect(normalized).to.deep.equal([{ id: 't_emoji', label: '水'.repeat(23) + '😀' }]);
      expect(normalized[0].label.endsWith('\uD83D')).to.equal(false);
    });
  });
});
