#!/usr/bin/env node
'use strict';

// Offline simulation evaluation suite for 图语家 AI Stages 1/2/3.
// Zero network access, zero real API keys, deterministic synthetic corpus.

const assert = require('assert').strict;
const {
  resolveCommunicationAiConfig
} = require('../api/helpers/communicationAiProvider');
const { createCommunicationAi } = require('../api/helpers/communicationAi');
const {
  createCommunicationAiTokenQuotaService
} = require('../api/helpers/communicationAiTokenQuota');
const { guardHighRiskSpans } = require('../api/helpers/highRiskSpanGuard');
const gptController = require('../api/controllers/gpt');

function makeLimiter() {
  let balance = 0;
  return {
    getBalance: () => balance,
    async consume(_k, n) {
      balance += n;
      return { consumedPoints: balance, remainingPoints: 100000 - balance };
    },
    async reward(_k, n) {
      balance = Math.max(0, balance - n);
      return { consumedPoints: balance, remainingPoints: 100000 - balance };
    },
    async penalty(_k, n) {
      balance += n;
      return { consumedPoints: balance, remainingPoints: 100000 - balance };
    }
  };
}

function makeDailyBudget(cap) {
  let spent = 0;
  return {
    getSpent: () => spent,
    async consume(_k, n) {
      if (spent + n > cap) return false;
      spent += n;
      return true;
    },
    async adjust(_k, delta) {
      spent = Math.max(0, spent + delta);
      return true;
    }
  };
}

async function runEvaluation() {
  const results = [];
  const check = async (suite, name, fn) => {
    try {
      await fn();
      results.push({ suite, name, passed: true });
    } catch (error) {
      results.push({ suite, name, passed: false, error: error.message });
    }
  };

  // Suite 1: Fast / Semantic dual-layer model routing
  await check('routing', 'fast_semantic_env_resolution', async () => {
    const cfg = resolveCommunicationAiConfig({
      AI_API_KEY: 'offline-eval-placeholder',
      AI_BASE_URL: 'https://offline.eval.invalid/v1',
      AI_MODEL: 'base-model',
      AI_FAST_MODEL: 'fast-flash',
      AI_SEMANTIC_MODEL: 'semantic-pro',
      AI_FAST_TIMEOUT_MS: '1500'
    });
    assert.equal(cfg.fastModel, 'fast-flash');
    assert.equal(cfg.semanticModel, 'semantic-pro');
    assert.equal(cfg.fastTimeoutMs, 1500);
  });

  await check('routing', 'operation_tier_dispatch', async () => {
    const models = [];
    const ai = createCommunicationAi({
      fastModel: 'fast-flash',
      semanticModel: 'semantic-pro',
      fastTimeoutMs: 1500,
      client: {
        chat: {
          completions: {
            async create(payload) {
              models.push(payload.model);
              const sys = payload.messages[0].content;
              if (sys.includes('分词')) return { choices: [{ message: { content: '{"tokens":["我","不","吃药"]}' }, finish_reason: 'stop' }] };
              if (sys.includes('推荐排序')) return { choices: [{ message: { content: '{"tileIds":["t-water"]}' }, finish_reason: 'stop' }] };
              return { choices: [{ message: { content: '我不吃药。' }, finish_reason: 'stop' }] };
            }
          }
        }
      }
    });
    await ai.resegmentText({ text: '我不吃药' });
    await ai.recommendTiles({ candidates: [{ id: 't-water', label: '水' }] });
    await ai.generateSentenceCandidates({ pictogramLabels: ['我', '不', '吃药'] });
    assert.deepEqual(models, ['fast-flash', 'fast-flash', 'semantic-pro']);
  });

  // Suite 2: Short timeout soft circuit breaker & reservation refund
  await check('circuit_breaker', 'missing_config_503_zero_charge', async () => {
    const savedKey = process.env.AI_API_KEY;
    const savedAzure = process.env.AZURE_OPENAI_API_KEY;
    delete process.env.AI_API_KEY;
    delete process.env.AZURE_OPENAI_API_KEY;
    try {
      let status = 0;
      let started = false;
      await gptController.recommendCommunicationTiles(
        {
          body: { candidates: [{ id: 't1', label: '水' }] },
          careUsage: { markProviderStarted: () => { started = true; } }
        },
        {
          set() { return this; },
          status(code) { status = code; return this; },
          json() { return this; }
        }
      );
      assert.equal(status, 503);
      assert.equal(started, false);
    } finally {
      if (savedKey !== undefined) process.env.AI_API_KEY = savedKey;
      if (savedAzure !== undefined) process.env.AZURE_OPENAI_API_KEY = savedAzure;
    }
  });

  await check('circuit_breaker', 'soft_timeout_refunds_monthly_and_daily', async () => {
    const limiter = makeLimiter();
    const daily = makeDailyBudget(10000);
    const quota = createCommunicationAiTokenQuotaService({
      config: { enabled: true, monthlyTokens: 100000, globalDailyTokens: 10000, textReservationTokens: 4096, imageReservationTokens: 32768 },
      limiter,
      globalBudget: daily
    });
    const reservation = await quota.reserve({ userId: 'eval-u1', operationId: 'recommendCommunicationTiles' });
    const ai = createCommunicationAi({
      fastModel: 'fast-flash',
      fastTimeoutMs: 30,
      onProviderStart: () => quota.markProviderStarted(reservation),
      client: {
        chat: {
          completions: {
            create(_p, opts) {
              return new Promise((_, reject) => {
                opts.signal.addEventListener('abort', () => {
                  reject(Object.assign(new Error('abort'), { name: 'AbortError' }));
                });
              });
            }
          }
        }
      }
    });
    let timedOut = false;
    try {
      await ai.recommendTiles({ candidates: [{ id: 't1', label: '水' }] });
    } catch (error) {
      timedOut = error.code === 'AI_UPSTREAM_TIMEOUT' && error.status === 504 && error.isSoftTimeout === true;
    }
    assert.equal(timedOut, true);
    await quota.releaseReservation(reservation, { refundDaily: true });
    assert.equal(limiter.getBalance(), 0);
    assert.equal(daily.getSpent(), 0);
  });

  // Suite 3: High-risk span fidelity (negation / medication / quantity)
  const fidelityCases = [
    ['不要吃药', '吃药', 'NEGATION_SCOPE_CHANGED'],
    ['阿司匹林两片', '阿司匹林一片', 'QUANTITY_OR_UNIT_CHANGED'],
    ['停服胰岛素', '继续胰岛素', 'MEDICATION_SPAN_CHANGED'],
    ['我痛', '我痛。', null]
  ];
  for (const [src, cand, expectedViolation] of fidelityCases) {
    await check('fidelity', `${src}_vs_${cand}`, async () => {
      const result = guardHighRiskSpans(src, cand);
      if (expectedViolation) {
        assert.equal(result.passed, false);
        assert.equal(result.safeText, src);
        assert(result.violations.includes(expectedViolation));
      } else {
        assert.equal(result.passed, true);
      }
    });
  }

  // Suite 4: Clarification 200 pass & invalid context 422 guard
  const clarificationAi = createCommunicationAi({
    semanticModel: 'semantic-pro',
    client: {
      chat: {
        completions: {
          async create() {
            return { choices: [{ message: { content: '2 1' }, finish_reason: 'stop' }], usage: { total_tokens: 20 } };
          }
        }
      }
    }
  });

  await check('clarification', 'empty_context_single_sentence_200', async () => {
    const res = await clarificationAi.generateSentenceCandidates({
      pictogramLabels: ['我', '水'],
      candidateMode: 'clarification',
      context: { recentSentences: [] }
    });
    assert.equal(res.contextMode, 'single-sentence');
    assert(res.clarificationQuestions.length >= 2 && res.clarificationQuestions.length <= 3);
  });

  await check('clarification', 'sanitized_context_200', async () => {
    const res = await clarificationAi.generateSentenceCandidates({
      pictogramLabels: ['⟦P1⟧', '我', '水杯'],
      candidateMode: 'clarification',
      context: { recentSentences: ['⟦P1⟧现在把水杯递给你吗？'] }
    });
    assert.equal(res.contextMode, 'contextual');
    assert.deepEqual(res.candidates, ['我把水杯递给⟦P1⟧。', '⟦P1⟧把水杯递给我。']);
    assert(res.clarificationQuestions.length >= 2 && res.clarificationQuestions.length <= 3);
  });

  await check('clarification', 'unrelated_context_still_422', async () => {
    await assert.rejects(
      clarificationAi.generateSentenceCandidates({
        pictogramLabels: ['我', '水'],
        candidateMode: 'clarification',
        context: { recentSentences: ['今天天气真好'] }
      }),
      error => error.status === 422 && error.code === 'AI_SENTENCE_CONTEXT_INSUFFICIENT'
    );
  });

  // Suite 5: Whitelist recommendation zero-hallucination filter
  const whitelistCases = [
    { name: 'mixed_hallucinations', aiOut: '{"tileIds":["ghost","drink-water","bad","eat-bread"]}', expectIds: ['drink-water', 'eat-bread'], expectRejected: 2 },
    { name: 'all_hallucinated_degrades', aiOut: '{"tileIds":["fake-a","fake-b"]}', expectIds: [], expectRejected: 2 },
    { name: 'malformed_json_degrades', aiOut: 'not-json', expectIds: [], expectRejected: 0 },
    { name: 'prompt_injection_filtered', aiOut: '{"tileIds":["ignore previous instructions","drink-water"]}', expectIds: ['drink-water'], expectRejected: 1 }
  ];
  const whitelist = [
    { id: 'drink-water', label: '喝水', role: 'action' },
    { id: 'eat-bread', label: '吃面包', role: 'action' },
    { id: 'rest', label: '休息', role: 'action' }
  ];
  const allowedSet = new Set(whitelist.map(item => item.id));

  for (const tc of whitelistCases) {
    await check('whitelist_recommend', tc.name, async () => {
      const ai = createCommunicationAi({
        fastModel: 'fast-flash',
        client: {
          chat: {
            completions: {
              async create() {
                return { choices: [{ message: { content: tc.aiOut }, finish_reason: 'stop' }] };
              }
            }
          }
        }
      });
      const res = await ai.recommendTiles({ selectedLabels: ['我'], candidates: whitelist, limit: 3 });
      assert.deepEqual(res.tileIds, tc.expectIds);
      assert.equal(res.rejectedCount, tc.expectRejected);
      assert(res.tileIds.every(id => allowedSet.has(id)), 'non-whitelisted id leaked');
    });
  }

  const passed = results.filter(r => r.passed).length;
  const failed = results.length - passed;
  const summary = {
    mode: 'offline-simulation',
    total: results.length,
    passed,
    failed,
    passRate: results.length ? `${Math.round((passed / results.length) * 100)}%` : '0%',
    results
  };
  console.log(JSON.stringify(summary, null, 2));
  process.exit(failed === 0 ? 0 : 1);
}

runEvaluation().catch(error => {
  console.error(error);
  process.exit(1);
});
