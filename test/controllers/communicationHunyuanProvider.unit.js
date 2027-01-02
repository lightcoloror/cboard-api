'use strict';

const chai = require('chai');
const nock = require('nock');
const gptController = require('../../api/controllers/gpt');
const communicationAiUsage = require('../../api/helpers/communicationAiUsage');
const {
  DEFAULT_DASHSCOPE_BASE_URL,
  DEFAULT_HUNYUAN_BASE_URL,
  DEFAULT_HUNYUAN_FAST_MODEL,
  DEFAULT_HUNYUAN_SEMANTIC_MODEL,
  DEFAULT_VOLCENGINE_ARK_BASE_URL,
  createCommunicationAiProvider,
  resolveCommunicationAiConfig
} = require('../../api/helpers/communicationAiProvider');
const {
  SUPPORTED_TEXT_BUDGET_PROVIDERS,
  resolveCommunicationAiBudgetPolicy
} = require('../../api/helpers/communicationAiBudgetPolicy');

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
      set(key, val) {
        value.headers[key] = val;
        return this;
      }
    }
  };
}

describe('Tencent Hunyuan explicit text AI provider support', function() {
  const ENV_KEYS = [
    'AI_PROVIDER',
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
    'DASHSCOPE_API_KEY',
    'DASHSCOPE_BASE_URL',
    'VOLCENGINE_ARK_API_KEY',
    'VOLCENGINE_ARK_BASE_URL',
    'HUNYUAN_API_KEY',
    'HUNYUAN_BASE_URL',
    'HUNYUAN_FAST_MODEL',
    'HUNYUAN_SEMANTIC_MODEL',
    'AZURE_OPENAI_API_KEY',
    'AZURE_OPENAI_ENDPOINT',
    'AI_BUDGET_TIER',
    'AI_ALLOWLIST_ENABLED',
    'AI_ALLOWLIST_USER_IDS',
    'AI_DAILY_COST_CAP_CNY',
    'AI_DAILY_IMAGE_MAX_COUNT',
    'AI_DAILY_TEXT_MAX_COUNT',
    'AI_MAX_CONCURRENCY',
    'AI_ESTIMATED_COST_PER_TEXT_CNY'
  ];
  const savedEnv = {};

  beforeEach(function() {
    ENV_KEYS.forEach(key => {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    });
    gptController.resetDailyBudgetGuard();
  });

  afterEach(function() {
    nock.cleanAll();
    ENV_KEYS.forEach(key => {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    });
    gptController.resetDailyBudgetGuard();
  });

  it('resolves explicit AI_PROVIDER=hunyuan defaults and custom overrides without inheriting foreign env vars', function() {
    expect(DEFAULT_HUNYUAN_BASE_URL).to.equal(
      'https://api.hunyuan.cloud.tencent.com/v1'
    );
    expect(DEFAULT_HUNYUAN_FAST_MODEL).to.equal('hunyuan-lite');
    expect(DEFAULT_HUNYUAN_SEMANTIC_MODEL).to.equal('hunyuan-turbos-latest');

    const defaultCfg = resolveCommunicationAiConfig({
      AI_PROVIDER: 'hunyuan',
      HUNYUAN_API_KEY: 'hy-fixture-key',
      AI_API_KEY: 'foreign-openai-key',
      AI_BASE_URL: 'https://foreign.example.invalid/v1',
      AI_MODEL: 'qwen-plus',
      AI_FAST_MODEL: 'qwen-turbo',
      AI_SEMANTIC_MODEL: 'qwen-max',
      AI_REQUEST_TIMEOUT_MS: '12000',
      AI_FAST_TIMEOUT_MS: '1800',
      AI_SEMANTIC_TIMEOUT_MS: '9000'
    });
    expect(defaultCfg).to.include({
      kind: 'tencent-hunyuan',
      apiKey: 'hy-fixture-key',
      baseUrl: DEFAULT_HUNYUAN_BASE_URL,
      model: 'hunyuan-turbos-latest',
      fastModel: 'hunyuan-lite',
      semanticModel: 'hunyuan-turbos-latest',
      timeoutMs: 12000,
      fastTimeoutMs: 1800,
      semanticTimeoutMs: 9000
    });

    const customCfg = resolveCommunicationAiConfig({
      AI_PROVIDER: 'tencent-hunyuan',
      HUNYUAN_API_KEY: 'hy-custom-fixture-key',
      HUNYUAN_BASE_URL: 'https://hunyuan-gateway.example.invalid/v1/',
      HUNYUAN_FAST_MODEL: 'hunyuan-lite-2026',
      HUNYUAN_SEMANTIC_MODEL: 'hunyuan-turbo-2026'
    });
    expect(customCfg).to.include({
      kind: 'tencent-hunyuan',
      apiKey: 'hy-custom-fixture-key',
      baseUrl: 'https://hunyuan-gateway.example.invalid/v1',
      model: 'hunyuan-turbo-2026',
      fastModel: 'hunyuan-lite-2026',
      semanticModel: 'hunyuan-turbo-2026'
    });

    const ctorCalls = [];
    const provider = createCommunicationAiProvider({
      env: {
        AI_PROVIDER: 'HUNYUAN',
        HUNYUAN_API_KEY: 'hy-sdk-fixture-key'
      },
      sdk: {
        OpenAI: function MockOpenAI(opts) {
          ctorCalls.push(opts);
        },
        AzureOpenAI: function UnexpectedAzure() {
          throw new Error('AzureOpenAI should not be called for hunyuan');
        }
      }
    });
    expect(provider).to.include({
      provider: 'tencent-hunyuan',
      model: 'hunyuan-turbos-latest',
      fastModel: 'hunyuan-lite',
      semanticModel: 'hunyuan-turbos-latest',
      baseUrl: DEFAULT_HUNYUAN_BASE_URL
    });
    expect(ctorCalls).to.have.lengthOf(1);
    expect(ctorCalls[0]).to.deep.equal({
      apiKey: 'hy-sdk-fixture-key',
      timeout: 15000,
      maxRetries: 1,
      baseURL: DEFAULT_HUNYUAN_BASE_URL
    });
  });

  it('fails closed when HUNYUAN_API_KEY is missing, base URL is unsafe, provider is unset, or provider is unknown', async function() {
    // Missing HUNYUAN_API_KEY must fail closed even when other provider keys exist
    expect(
      resolveCommunicationAiConfig({
        AI_PROVIDER: 'hunyuan',
        HUNYUAN_API_KEY: '   ',
        AI_API_KEY: 'foreign-ai-key',
        DASHSCOPE_API_KEY: 'foreign-ds-key',
        VOLCENGINE_ARK_API_KEY: 'foreign-vk-key',
        AZURE_OPENAI_API_KEY: 'foreign-az-key',
        AZURE_OPENAI_ENDPOINT: 'https://azure.example.invalid'
      })
    ).to.equal(null);

    // HUNYUAN_API_KEY alone without explicit AI_PROVIDER=hunyuan never auto-enables
    expect(
      resolveCommunicationAiConfig({
        HUNYUAN_API_KEY: 'hy-opt-in-only-key'
      })
    ).to.equal(null);

    // Unsafe HUNYUAN_BASE_URL fails closed in production
    for (const badUrl of [
      'http://api.hunyuan.cloud.tencent.com/v1',
      'https://127.0.0.1/v1',
      'https://169.254.169.254/v1',
      'https://user:pass@api.hunyuan.cloud.tencent.com/v1'
    ]) {
      expect(
        resolveCommunicationAiConfig({
          NODE_ENV: 'production',
          AI_PROVIDER: 'hunyuan',
          HUNYUAN_API_KEY: 'hy-fixture-key',
          HUNYUAN_BASE_URL: badUrl
        }),
        badUrl
      ).to.equal(null);
    }

    // Unknown AI_PROVIDER remains fail-closed even when HUNYUAN_API_KEY is set
    expect(
      resolveCommunicationAiConfig({
        AI_PROVIDER: 'unapproved-vendor',
        HUNYUAN_API_KEY: 'hy-fixture-key',
        AI_API_KEY: 'ai-fixture-key',
        AI_MODEL: 'gpt-4o-mini'
      })
    ).to.equal(null);

    // Controller boundary returns 503 when AI_PROVIDER=hunyuan lacks HUNYUAN_API_KEY
    process.env.AI_PROVIDER = 'hunyuan';
    process.env.AI_API_KEY = 'foreign-should-not-activate';
    const harness = createResponseHarness();
    await gptController.resegmentCommunicationText(
      { body: { text: '我想喝水' }, user: { id: 'u-1' } },
      harness.response
    );
    expect(harness.value.statusCode).to.equal(503);
    expect(harness.value.body.error.message).to.equal(
      'Communication AI is not configured'
    );
  });

  it('echoes sanitized hunyuan metadata on /gpt/communication/health with zero secret or allowlist leakage', function() {
    process.env.AI_PROVIDER = 'hunyuan';
    process.env.HUNYUAN_API_KEY = 'hy-super-secret-fixture-value';
    process.env.HUNYUAN_BASE_URL =
      'https://api.hunyuan.cloud.tencent.com/v1?api_key=leaked-query-secret#frag';
    process.env.AI_BUDGET_TIER = 'low-5cny-day';
    process.env.AI_ALLOWLIST_ENABLED = 'true';
    process.env.AI_ALLOWLIST_USER_IDS = 'review-user-1,review-user-2';

    const harness = createResponseHarness();
    gptController.getCommunicationAiHealth(null, harness.response);

    expect(harness.value.statusCode).to.equal(200);
    expect(harness.value.body).to.include({
      configured: true,
      provider: 'tencent-hunyuan',
      model: 'hunyuan-turbos-latest',
      fastModel: 'hunyuan-lite',
      semanticModel: 'hunyuan-turbos-latest',
      fastTimeoutMs: 2000,
      baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
      aiBudgetTier: 'low-5cny-day',
      aiDailyCostCapCny: 5,
      aiDailyTextMaxCount: 200,
      aiMaxConcurrency: 1,
      aiAllowlistEnabled: true,
      aiAllowlistCount: 2,
      aiBudgetHardCapValid: true
    });

    const serialized = JSON.stringify(harness.value.body);
    expect(serialized).not.to.include('hy-super-secret-fixture-value');
    expect(serialized).not.to.include('leaked-query-secret');
    expect(serialized).not.to.include('review-user-1');
    expect(serialized).not.to.include('review-user-2');
    expect(harness.value.body).not.to.have.any.keys(
      'apiKey',
      'allowlistUserIds'
    );

    // Missing HUNYUAN_API_KEY shows safe unconfigured state on /health
    delete process.env.HUNYUAN_API_KEY;
    const unconfigured = createResponseHarness();
    gptController.getCommunicationAiHealth(null, unconfigured.response);
    expect(unconfigured.value.statusCode).to.equal(200);
    expect(unconfigured.value.body).to.include({
      configured: false,
      provider: 'none',
      model: '',
      fastModel: '',
      semanticModel: '',
      baseUrl: ''
    });
  });

  it('reuses budget/allowlist guard, fast/semantic routing, timeout refund, and highRiskSpanGuard under AI_PROVIDER=hunyuan', async function() {
    expect(SUPPORTED_TEXT_BUDGET_PROVIDERS).to.include.members([
      'dashscope-qwen',
      'volcengine-ark',
      'tencent-hunyuan'
    ]);

    const origin = 'https://hunyuan-mock.example.invalid';
    process.env.AI_PROVIDER = 'hunyuan';
    process.env.HUNYUAN_API_KEY = 'hy-mock-runtime-key';
    process.env.HUNYUAN_BASE_URL = origin + '/v1';
    process.env.AI_FAST_TIMEOUT_MS = '500';
    process.env.AI_BUDGET_TIER = 'low-5cny-day';
    process.env.AI_ALLOWLIST_ENABLED = 'true';
    process.env.AI_ALLOWLIST_USER_IDS = 'wechat-review-user';
    process.env.AI_DAILY_TEXT_MAX_COUNT = '5';
    process.env.AI_MAX_CONCURRENCY = '1';

    const policy = resolveCommunicationAiBudgetPolicy(process.env);
    expect(policy.dailyCostCapCny).to.equal(5);
    expect(policy.hardCapValid).to.equal(true);

    const originalSettle = communicationAiUsage.settleAndRecordCommunicationAiUsage;
    const recordedProviders = [];
    communicationAiUsage.settleAndRecordCommunicationAiUsage = async ({
      provider,
      event
    }) => {
      recordedProviders.push({
        provider: provider.provider,
        operation: event.operation,
        model: event.model
      });
    };

    try {
      // 1) Non-allowlisted user blocked before upstream call
      const hForbidden = createResponseHarness();
      await gptController.resegmentCommunicationText(
        { body: { text: '我想喝水' }, user: { id: 'outsider' } },
        hForbidden.response
      );
      expect(hForbidden.value.statusCode).to.equal(403);
      expect(hForbidden.value.body.error.code).to.equal('AI_ALLOWLIST_REQUIRED');

      // 2) Resegment routes to fastModel (hunyuan-lite) with json_object compatibility (D6)
      let seenResegmentBody = null;
      const resegScope = nock(origin)
        .post('/v1/chat/completions', body => {
          seenResegmentBody = body;
          return true;
        })
        .reply(200, {
          choices: [
            {
              message: { content: '{"tokens":["我","想","喝水"]}' },
              finish_reason: 'stop'
            }
          ],
          usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 }
        });

      const hReseg = createResponseHarness();
      await gptController.resegmentCommunicationText(
        { body: { text: '我想喝水' }, user: { id: 'wechat-review-user' } },
        hReseg.response
      );
      expect(resegScope.isDone()).to.equal(true);
      expect(hReseg.value.statusCode).to.equal(200);
      expect(seenResegmentBody.model).to.equal('hunyuan-lite');
      expect(seenResegmentBody.response_format).to.deep.equal({ type: 'json_object' });
      expect(hReseg.value.body.tokens).to.deep.equal(['我', '想', '喝水']);

      // 3) Sentences route to semanticModel (hunyuan-turbos-latest) and enforce highRiskSpanGuard
      let seenSentenceModel = null;
      const sentenceScope = nock(origin)
        .post('/v1/chat/completions', body => {
          seenSentenceModel = body.model;
          return true;
        })
        .reply(200, {
          choices: [
            {
              message: { content: '我要吃药。' },
              finish_reason: 'stop'
            }
          ],
          usage: { prompt_tokens: 14, completion_tokens: 5, total_tokens: 19 }
        });

      const hSentence = createResponseHarness();
      await gptController.generateCommunicationSentences(
        {
          body: { pictogramLabels: ['我', '不要', '吃药'] },
          user: { id: 'wechat-review-user' }
        },
        hSentence.response
      );
      expect(sentenceScope.isDone()).to.equal(true);
      expect(hSentence.value.statusCode).to.equal(200);
      expect(seenSentenceModel).to.equal('hunyuan-turbos-latest');
      expect(hSentence.value.body.guardStatus).to.equal('blocked_reverted');
      expect(hSentence.value.body.violations).to.include(
        'NEGATION_SCOPE_CHANGED'
      );

      // 4) Soft timeout on recommend-tiles uses json_object (D6), degrades 504, and conservatively retains text budget (D1)
      let seenRecommendBody = null;
      const slowScope = nock(origin)
        .post('/v1/chat/completions', body => {
          seenRecommendBody = body;
          return true;
        })
        .delayConnection(900)
        .reply(200, {
          choices: [
            {
              message: { content: '{"tileIds":["t1"]}' },
              finish_reason: 'stop'
            }
          ]
        });

      const hTimeout = createResponseHarness();
      await gptController.recommendCommunicationTiles(
        {
          body: {
            candidates: [{ id: 't1', label: '喝水' }],
            selectedLabels: ['我']
          },
          user: { id: 'wechat-review-user' }
        },
        hTimeout.response
      );
      expect(hTimeout.value.statusCode).to.equal(504);
      expect(hTimeout.value.body.degraded).to.equal(true);
      expect(hTimeout.value.body.degradedReason).to.equal('timeout');
      expect(seenRecommendBody.response_format).to.deep.equal({ type: 'json_object' });
      expect(slowScope.pendingMocks()).to.be.an('array');

      const hHealth = createResponseHarness();
      gptController.getCommunicationAiHealth(null, hHealth.response);
      // D1: 504 soft timeout conservatively retains daily budget pre-charge (2 completed + 1 timed-out = 3)
      expect(hHealth.value.body.aiDailyTextUsedCount).to.equal(3);
      expect(hHealth.value.body.aiActiveConcurrency).to.equal(0);
      expect(recordedProviders.map(r => r.provider)).to.deep.equal([
        'tencent-hunyuan',
        'tencent-hunyuan'
      ]);
    } finally {
      communicationAiUsage.settleAndRecordCommunicationAiUsage = originalSettle;
    }
  });

  it('downgrades json_schema to json_object compatibility mode on Tencent Hunyuan across JSON routes (D6)', async function() {
    const {
      resolveRecommendRequestOptions,
      resolveResegmentRequestOptions
    } = require('../../api/helpers/communicationAiProvider');

    expect(
      resolveResegmentRequestOptions('{"response_format":"json_schema"}', {
        provider: 'tencent-hunyuan'
      }).response_format
    ).to.deep.equal({ type: 'json_object' });
    expect(
      resolveRecommendRequestOptions('{"response_format":"json_schema"}', undefined, {
        provider: 'tencent-hunyuan'
      }).response_format
    ).to.deep.equal({ type: 'json_object' });
    // Non-Hunyuan providers keep json_schema unchanged
    expect(
      resolveRecommendRequestOptions('{"response_format":"json_schema"}', undefined, {
        provider: 'dashscope-qwen'
      }).response_format.type
    ).to.equal('json_schema');

    const origin = 'https://hunyuan-json-compat.example.invalid';
    process.env.AI_PROVIDER = 'hunyuan';
    process.env.HUNYUAN_API_KEY = 'hy-json-compat-key';
    process.env.HUNYUAN_BASE_URL = origin + '/v1';
    process.env.AI_RESEGMENT_REQUEST_OPTIONS = '{"response_format":"json_schema"}';
    process.env.AI_RECOMMEND_REQUEST_OPTIONS = '{"response_format":"json_schema"}';
    const originalSettle = communicationAiUsage.settleAndRecordCommunicationAiUsage;
    communicationAiUsage.settleAndRecordCommunicationAiUsage = async () => {};

    const capturedFormats = [];
    try {
      const scope = nock(origin)
        .post('/v1/chat/completions', body => {
          capturedFormats.push(body.response_format);
          return true;
        })
        .reply(200, {
          choices: [{ message: { content: '{"tileIds":["t1"]}' }, finish_reason: 'stop' }],
          usage: { total_tokens: 15 }
        })
        .post('/v1/chat/completions', body => {
          capturedFormats.push(body.response_format);
          return true;
        })
        .reply(200, {
          choices: [{ message: { content: '{"tokens":["我","喝水"]}' }, finish_reason: 'stop' }],
          usage: { total_tokens: 15 }
        })
        .post('/v1/chat/completions', body => {
          capturedFormats.push(body.response_format);
          return true;
        })
        .reply(200, {
          choices: [{ message: { content: '{"normalizedText":"我想喝水"}' }, finish_reason: 'stop' }],
          usage: { total_tokens: 15 }
        });

      const hRec = createResponseHarness();
      await gptController.recommendCommunicationTiles(
        { body: { candidates: [{ id: 't1', label: '喝水' }], selectedLabels: ['我'] }, user: { id: 'u1' } },
        hRec.response
      );
      expect(hRec.value.statusCode).to.equal(200);

      const hReseg = createResponseHarness();
      await gptController.resegmentCommunicationText(
        { body: { text: '我喝水' }, user: { id: 'u1' } },
        hReseg.response
      );
      expect(hReseg.value.statusCode).to.equal(200);

      const hDialect = createResponseHarness();
      await gptController.normalizeCommunicationDialectText(
        { body: { text: '我想饮水', dialect: 'cantonese' }, user: { id: 'u1' } },
        hDialect.response
      );
      expect(hDialect.value.statusCode).to.equal(200);

      expect(scope.isDone()).to.equal(true);
      expect(capturedFormats).to.deep.equal([
        { type: 'json_object' },
        { type: 'json_object' },
        { type: 'json_object' }
      ]);
    } finally {
      delete process.env.AI_RESEGMENT_REQUEST_OPTIONS;
      delete process.env.AI_RECOMMEND_REQUEST_OPTIONS;
      communicationAiUsage.settleAndRecordCommunicationAiUsage = originalSettle;
    }
  });

  it('preserves DashScope and Volcengine resolution 100% unchanged when HUNYUAN_* env vars coexist', function() {
    const sharedHunyuanEnv = {
      HUNYUAN_API_KEY: 'hy-coexist-fixture-key',
      HUNYUAN_BASE_URL: 'https://api.hunyuan.cloud.tencent.com/v1',
      HUNYUAN_FAST_MODEL: 'hunyuan-lite',
      HUNYUAN_SEMANTIC_MODEL: 'hunyuan-turbos-latest'
    };

    const dashCfg = resolveCommunicationAiConfig({
      ...sharedHunyuanEnv,
      AI_PROVIDER: 'dashscope',
      DASHSCOPE_API_KEY: 'ds-regression-key',
      AI_MODEL: 'qwen-plus',
      AI_FAST_MODEL: 'qwen-turbo'
    });
    expect(dashCfg).to.include({
      kind: 'dashscope-qwen',
      apiKey: 'ds-regression-key',
      baseUrl: DEFAULT_DASHSCOPE_BASE_URL,
      model: 'qwen-plus',
      fastModel: 'qwen-turbo',
      semanticModel: 'qwen-plus'
    });

    const bailianCfg = resolveCommunicationAiConfig({
      ...sharedHunyuanEnv,
      AI_PROVIDER: 'bailian',
      DASHSCOPE_API_KEY: 'ds-regression-key',
      AI_MODEL: 'qwen-plus'
    });
    expect(bailianCfg).to.include({
      kind: 'dashscope-qwen',
      baseUrl: DEFAULT_DASHSCOPE_BASE_URL,
      model: 'qwen-plus'
    });

    const volcCfg = resolveCommunicationAiConfig({
      ...sharedHunyuanEnv,
      AI_PROVIDER: 'volcengine',
      VOLCENGINE_ARK_API_KEY: 'vk-regression-key',
      AI_MODEL: 'doubao-1-5-pro-32k',
      AI_SEMANTIC_MODEL: 'doubao-1-5-pro-256k'
    });
    expect(volcCfg).to.include({
      kind: 'volcengine-ark',
      apiKey: 'vk-regression-key',
      baseUrl: DEFAULT_VOLCENGINE_ARK_BASE_URL,
      model: 'doubao-1-5-pro-32k',
      fastModel: 'doubao-1-5-pro-32k',
      semanticModel: 'doubao-1-5-pro-256k'
    });

    const doubaoCfg = resolveCommunicationAiConfig({
      ...sharedHunyuanEnv,
      AI_PROVIDER: 'doubao',
      VOLCENGINE_ARK_API_KEY: 'vk-regression-key',
      AI_MODEL: 'doubao-1-5-pro-32k'
    });
    expect(doubaoCfg).to.include({
      kind: 'volcengine-ark',
      baseUrl: DEFAULT_VOLCENGINE_ARK_BASE_URL,
      model: 'doubao-1-5-pro-32k'
    });
  });
});
