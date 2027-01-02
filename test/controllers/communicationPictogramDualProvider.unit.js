'use strict';

const chai = require('chai');
const sharp = require('sharp');
const gptController = require('../../api/controllers/gpt');
const {
  DEFAULT_DASHSCOPE_BASE_URL,
  DEFAULT_VOLCENGINE_ARK_BASE_URL,
  resolveCommunicationAiConfig
} = require('../../api/helpers/communicationAiProvider');
const {
  createDailyBudgetGuard,
  getBudgetHealthSummary,
  resolveCommunicationAiBudgetPolicy
} = require('../../api/helpers/communicationAiBudgetPolicy');
const {
  createCommunicationPictogramGenerationProvider,
  safeDownloadImageUrl
} = require('../../api/helpers/communicationPictogramGenerationProvider');

const expect = chai.expect;

async function createPng(width = 64, height = 64) {
  return sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 30, g: 120, b: 200, alpha: 1 }
    }
  })
    .png()
    .toBuffer();
}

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
      set(k, v) {
        value.headers[k] = v;
        return this;
      }
    }
  };
}

describe('Dual-provider text/image (DashScope + Volcengine Seedream) and CNY 5/day budget policy', function() {
  const ENV_KEYS = [
    'AI_PROVIDER',
    'AI_API_KEY',
    'AI_BASE_URL',
    'AI_MODEL',
    'AI_IMAGE_PROVIDER',
    'AI_IMAGE_FALLBACK_PROVIDER',
    'AI_IMAGE_API_KEY',
    'AI_IMAGE_BASE_URL',
    'AI_IMAGE_MODEL',
    'AI_IMAGE_REQUEST_TIMEOUT_MS',
    'DASHSCOPE_API_KEY',
    'DASHSCOPE_BASE_URL',
    'DASHSCOPE_IMAGE_BASE_URL',
    'DASHSCOPE_IMAGE_MODEL',
    'VOLCENGINE_ARK_API_KEY',
    'VOLCENGINE_ARK_BASE_URL',
    'VOLCENGINE_IMAGE_MODEL',
    'AI_BUDGET_TIER',
    'AI_ALLOWLIST_ENABLED',
    'AI_ALLOWLIST_USER_IDS',
    'AI_DAILY_COST_CAP_CNY',
    'AI_DAILY_IMAGE_MAX_COUNT',
    'AI_DAILY_TEXT_MAX_COUNT',
    'AI_MAX_CONCURRENCY',
    'AI_ESTIMATED_COST_PER_IMAGE_CNY',
    'AI_ESTIMATED_COST_PER_TEXT_CNY'
  ];
  const savedEnv = {};

  beforeEach(function() {
    ENV_KEYS.forEach(k => {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    });
  });

  afterEach(function() {
    ENV_KEYS.forEach(k => {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    });
  });

  it('resolves DashScope Qwen and Volcengine Ark text configs explicitly and fails closed on unknown provider', function() {
    const dashCfg = resolveCommunicationAiConfig({
      AI_PROVIDER: 'bailian',
      DASHSCOPE_API_KEY: 'ds-fixture-key',
      AI_MODEL: 'qwen-plus'
    });
    expect(dashCfg).to.include({
      kind: 'dashscope-qwen',
      baseUrl: DEFAULT_DASHSCOPE_BASE_URL,
      model: 'qwen-plus'
    });

    const volcCfg = resolveCommunicationAiConfig({
      AI_PROVIDER: 'ark',
      VOLCENGINE_ARK_API_KEY: 'vk-fixture-key',
      AI_MODEL: 'doubao-1-5-pro-32k'
    });
    expect(volcCfg).to.include({
      kind: 'volcengine-ark',
      baseUrl: DEFAULT_VOLCENGINE_ARK_BASE_URL,
      model: 'doubao-1-5-pro-32k'
    });

    expect(
      resolveCommunicationAiConfig({
        AI_PROVIDER: 'unapproved-vendor',
        AI_API_KEY: 'should-not-use',
        AI_MODEL: 'gpt-4o-mini'
      })
    ).to.equal(null);
  });

  it('generates Volcengine Doubao Seedream via b64_json with maxRetries=0 and device-private metadata', async function() {
    const png = await createPng(128, 128);
    const calls = [];
    const fakeSdk = {
      OpenAI: function MockOpenAI(opts) {
        calls.push({ ctor: opts });
        this.images = {
          generate: async (body, reqOpts) => {
            calls.push({ body, reqOpts });
            return {
              data: [{ b64_json: png.toString('base64') }],
              usage: { total_tokens: 100 }
            };
          }
        };
      }
    };

    const provider = createCommunicationPictogramGenerationProvider({
      env: {
        AI_IMAGE_PROVIDER: 'doubao',
        VOLCENGINE_ARK_API_KEY: 'ark-fixture-key',
        VOLCENGINE_IMAGE_MODEL: 'doubao-seedream-3-0-t2i-250415'
      },
      sdk: fakeSdk
    });

    expect(provider.provider).to.equal('volcengine-seedream');
    expect(provider.model).to.equal('doubao-seedream-3-0-t2i-250415');
    expect(calls[0].ctor.baseURL).to.equal(DEFAULT_VOLCENGINE_ARK_BASE_URL);
    expect(calls[0].ctor.maxRetries).to.equal(0);

    const out = await provider.generate(
      { label: '水杯', libraryStatus: 'missing' },
      { userId: 'u-1' }
    );
    const meta = await sharp(Buffer.from(out.imageBase64, 'base64')).metadata();
    expect(meta).to.include({ format: 'png', width: 300, height: 300 });
    expect(out).to.include({
      provider: 'volcengine-seedream',
      model: 'doubao-seedream-3-0-t2i-250415',
      usedFallback: false,
      useScope: 'device-private',
      sourceStored: false,
      publicLicenseDeclared: false,
      providerTermsApply: true
    });
    expect(calls[1].body).to.include({
      model: 'doubao-seedream-3-0-t2i-250415',
      size: '1024x1024',
      response_format: 'b64_json',
      watermark: false
    });
    expect(calls[1].body).not.to.have.any.keys('quality', 'background', 'output_format');
    expect(calls[1].reqOpts.maxRetries).to.equal(0);
    expect(calls[1].reqOpts.timeout).to.equal(30000);
    expect(calls[1].reqOpts.signal).to.exist;
  });

  it('downloads Seedream URL response safely and normalizes to 300x300 PNG', async function() {
    const png = await createPng(96, 96);
    const downloadedUrls = [];
    const fakeSdk = {
      OpenAI: function MockOpenAI() {
        this.images = {
          generate: async () => ({
            data: [{ url: 'https://ark-cdn.volces.example/generated/cup.png' }]
          })
        };
      }
    };

    const provider = createCommunicationPictogramGenerationProvider({
      env: {
        AI_IMAGE_PROVIDER: 'volcengine',
        VOLCENGINE_ARK_API_KEY: 'ark-fixture-key',
        VOLCENGINE_IMAGE_MODEL: 'doubao-seedream-4-0-250828'
      },
      sdk: fakeSdk,
      downloadImageUrl: async (url, opts) => {
        downloadedUrls.push({ url, hasSignal: Boolean(opts.signal) });
        return png;
      }
    });

    const out = await provider.generate(
      { label: '苹果', libraryStatus: 'missing' },
      { userId: 'u-2' }
    );
    const meta = await sharp(Buffer.from(out.imageBase64, 'base64')).metadata();
    expect(meta).to.include({ format: 'png', width: 300, height: 300 });
    expect(downloadedUrls).to.have.lengthOf(1);
    expect(downloadedUrls[0].hasSignal).to.equal(true);
    expect(out.provider).to.equal('volcengine-seedream');
  });

  it('blocks unsafe image download URLs, redirects, and non-raster content types', async function() {
    for (const badUrl of [
      'http://ark-cdn.example/a.png',
      'https://127.0.0.1/a.png',
      'https://169.254.169.254/latest/meta-data',
      'https://user:pass@ark-cdn.example/a.png'
    ]) {
      let err;
      try {
        await safeDownloadImageUrl(badUrl, {
          env: { NODE_ENV: 'production' },
          timeoutMs: 5000,
          httpGet: async () => {
            throw new Error('must not call httpGet');
          }
        });
      } catch (caught) {
        err = caught;
      }
      expect(err).to.have.property('status', 502);
    }

    for (const badResp of [
      { status: 302, headers: { 'content-type': 'image/png' }, data: Buffer.from('x') },
      { status: 200, headers: { 'content-type': 'text/html' }, data: Buffer.from('<html/>') },
      { status: 200, headers: { 'content-type': 'image/svg+xml' }, data: Buffer.from('<svg/>') }
    ]) {
      let err;
      try {
        await safeDownloadImageUrl('https://ark-cdn.example/img', {
          env: { NODE_ENV: 'production' },
          timeoutMs: 5000,
          httpGet: async () => badResp
        });
      } catch (caught) {
        err = caught;
      }
      expect(err).to.have.property('status', 502);
    }
  });

  it('fails closed when AI_IMAGE_PROVIDER is invalid or missing its own key (no silent fallback)', function() {
    expect(
      createCommunicationPictogramGenerationProvider({
        env: {
          AI_IMAGE_PROVIDER: 'unknown-cloud',
          AI_API_KEY: 'generic-key',
          AI_IMAGE_MODEL: 'gpt-image-1'
        }
      })
    ).to.equal(null);

    expect(
      createCommunicationPictogramGenerationProvider({
        env: {
          AI_IMAGE_PROVIDER: 'volcengine',
          AI_API_KEY: 'dashscope-key-must-not-leak',
          AI_IMAGE_MODEL: 'qwen-image'
        }
      })
    ).to.equal(null);
  });

  it('switches to explicit fallback provider only on retryable upstream errors, never without opt-in or on 400/abort', async function() {
    const png = await createPng(48, 48);
    let primaryError = Object.assign(new Error('rate limited'), { status: 503 });
    let fallbackCalls = 0;

    const fakeSdk = {
      OpenAI: function MockOpenAI(opts) {
        const isDash = opts.baseURL.includes('dashscope');
        this.images = {
          generate: async () => {
            if (isDash) throw primaryError;
            fallbackCalls += 1;
            return { data: [{ b64_json: png.toString('base64') }] };
          }
        };
      }
    };

    // Without AI_IMAGE_FALLBACK_PROVIDER: even with VOLCENGINE_ARK_API_KEY present, no silent switch!
    const noFallback = createCommunicationPictogramGenerationProvider({
      env: {
        AI_IMAGE_PROVIDER: 'dashscope',
        DASHSCOPE_API_KEY: 'ds-fixture-key',
        DASHSCOPE_IMAGE_MODEL: 'qwen-image',
        VOLCENGINE_ARK_API_KEY: 'ark-fixture-key',
        VOLCENGINE_IMAGE_MODEL: 'doubao-seedream-3-0-t2i-250415'
      },
      sdk: fakeSdk
    });
    expect(noFallback.fallbackConfigured).to.equal(false);
    let noFbErr;
    try {
      await noFallback.generate({ label: '水', libraryStatus: 'missing' });
    } catch (caught) {
      noFbErr = caught;
    }
    expect(noFbErr).to.have.property('status', 502);
    expect(fallbackCalls).to.equal(0);

    // With explicit AI_IMAGE_FALLBACK_PROVIDER=volcengine: retryable error falls back once
    const withFallback = createCommunicationPictogramGenerationProvider({
      env: {
        AI_IMAGE_PROVIDER: 'dashscope',
        AI_IMAGE_FALLBACK_PROVIDER: 'volcengine',
        DASHSCOPE_API_KEY: 'ds-fixture-key',
        DASHSCOPE_IMAGE_MODEL: 'qwen-image',
        VOLCENGINE_ARK_API_KEY: 'ark-fixture-key',
        VOLCENGINE_IMAGE_MODEL: 'doubao-seedream-3-0-t2i-250415'
      },
      sdk: fakeSdk
    });
    expect(withFallback.fallbackConfigured).to.equal(true);
    expect(withFallback.fallbackProvider).to.equal('volcengine-seedream');

    const fbOut = await withFallback.generate({ label: '水', libraryStatus: 'missing' });
    expect(fbOut.usedFallback).to.equal(true);
    expect(fbOut.provider).to.equal('volcengine-seedream');
    expect(fallbackCalls).to.equal(1);

    // Caller abort must NOT trigger fallback
    const ac = new AbortController();
    ac.abort();
    let abortErr;
    try {
      await withFallback.generate(
        { label: '水', libraryStatus: 'missing' },
        { signal: ac.signal }
      );
    } catch (caught) {
      abortErr = caught;
    }
    expect(abortErr).to.include({ status: 499, code: 'AI_REQUEST_ABORTED' });
    expect(fallbackCalls).to.equal(1);
  });

  it('enforces CNY 5/day low-budget allowlist tier, concurrency cap, cost cap, and refund', function() {
    const policy = resolveCommunicationAiBudgetPolicy({
      AI_BUDGET_TIER: 'low-5cny-day',
      AI_DAILY_COST_CAP_CNY: '999', // must be hard-capped to 5
      AI_ALLOWLIST_ENABLED: 'true',
      AI_ALLOWLIST_USER_IDS: 'alice, bob',
      AI_DAILY_IMAGE_MAX_COUNT: '2',
      AI_DAILY_TEXT_MAX_COUNT: '2',
      AI_MAX_CONCURRENCY: '1',
      AI_ESTIMATED_COST_PER_IMAGE_CNY: '0.25',
      AI_ESTIMATED_COST_PER_TEXT_CNY: '0.005'
    });
    expect(policy.dailyCostCapCny).to.equal(5);
    expect(policy.hardCapValid).to.equal(true);
    expect(policy.allowlistCount).to.equal(2);

    let nowMs = Date.UTC(2027, 0, 2, 10, 0, 0);
    const guard = createDailyBudgetGuard({ now: () => new Date(nowMs) });

    // Non-allowlisted user blocked
    expect(() => guard.reserve(policy, { userId: 'charlie', kind: 'image' })).to.throw(
      /approved accounts/
    );

    // Allowlisted user consumes slot 1
    const t1 = guard.reserve(policy, { userId: 'alice', kind: 'image' });
    // Concurrency cap 1 blocks simultaneous request
    expect(() => guard.reserve(policy, { userId: 'bob', kind: 'image' })).to.throw(
      /concurrency limit/
    );
    // Refund + release restores both count/cost and concurrency
    guard.refund(t1);
    guard.releaseConcurrency(t1);
    expect(guard.getState()).to.include({
      imageCount: 0,
      estimatedSpentCny: 0,
      activeConcurrency: 0
    });

    // Consume 2 images then 3rd fails daily image cap
    const a = guard.reserve(policy, { userId: 'alice', kind: 'image' });
    guard.releaseConcurrency(a);
    const b = guard.reserve(policy, { userId: 'bob', kind: 'image' });
    guard.releaseConcurrency(b);
    expect(() => guard.reserve(policy, { userId: 'alice', kind: 'image' })).to.throw(
      /Daily pictogram generation limit/
    );

    // Next UTC day resets counters
    nowMs += 24 * 60 * 60 * 1000;
    const nextDay = guard.reserve(policy, { userId: 'alice', kind: 'image' });
    guard.releaseConcurrency(nextDay);
    expect(guard.getState().imageCount).to.equal(1);

    // Health summary omits user IDs
    const summary = getBudgetHealthSummary(policy);
    expect(JSON.stringify(summary)).not.to.include('alice');
    expect(JSON.stringify(summary)).not.to.include('bob');
    expect(summary).to.deep.equal({
      aiBudgetTier: 'low-5cny-day',
      aiDailyCostCapCny: 5,
      aiDailyImageMaxCount: 2,
      aiDailyTextMaxCount: 2,
      aiMaxConcurrency: 1,
      aiAllowlistEnabled: true,
      aiAllowlistCount: 2,
      aiBudgetHardCapValid: true
    });
  });

  it('reports dual-provider + CNY 5/day tier on /gpt/communication/health without leaking keys, URLs, or allowlist IDs', function() {
    process.env.AI_PROVIDER = 'dashscope';
    process.env.DASHSCOPE_API_KEY = 'secret-dashscope-token';
    process.env.AI_MODEL = 'qwen-plus';
    process.env.AI_IMAGE_PROVIDER = 'dashscope';
    process.env.AI_IMAGE_FALLBACK_PROVIDER = 'volcengine';
    process.env.DASHSCOPE_IMAGE_MODEL = 'qwen-image';
    process.env.VOLCENGINE_ARK_API_KEY = 'secret-volcengine-token';
    process.env.VOLCENGINE_IMAGE_MODEL = 'doubao-seedream-3-0-t2i-250415';
    process.env.AI_BUDGET_TIER = 'low-5cny-day';
    process.env.AI_ALLOWLIST_ENABLED = 'true';
    process.env.AI_ALLOWLIST_USER_IDS = 'private-user-alpha,private-user-beta';

    const harness = createResponseHarness();
    gptController.getCommunicationAiHealth(null, harness.response);

    expect(harness.value.statusCode).to.equal(200);
    expect(harness.value.body).to.include({
      configured: true,
      provider: 'dashscope-qwen',
      model: 'qwen-plus',
      imageAiConfigured: true,
      imageAiProvider: 'dashscope-qwen-image',
      imageAiModel: 'qwen-image',
      imageAiFallbackConfigured: true,
      imageAiFallbackProvider: 'volcengine-seedream',
      imageAiFallbackModel: 'doubao-seedream-3-0-t2i-250415',
      aiBudgetTier: 'low-5cny-day',
      aiDailyCostCapCny: 5,
      aiDailyImageMaxCount: 16,
      aiDailyTextMaxCount: 200,
      aiMaxConcurrency: 1,
      aiAllowlistEnabled: true,
      aiAllowlistCount: 2,
      aiBudgetHardCapValid: true
    });

    const serialized = JSON.stringify(harness.value.body);
    expect(serialized).not.to.include('secret-dashscope-token');
    expect(serialized).not.to.include('secret-volcengine-token');
    expect(serialized).not.to.include('private-user-alpha');
    expect(serialized).not.to.include('private-user-beta');
    expect(serialized).not.to.include('ark.cn-beijing.volces.com');
    expect(harness.value.body).not.to.have.any.keys(
      'apiKey',
      'imageAiBaseUrl',
      'imageAiFallbackBaseUrl',
      'allowlistUserIds'
    );
  });

  it('rejects non-allowlisted user at controller boundary with 403 before calling provider', async function() {
    process.env.AI_IMAGE_PROVIDER = 'volcengine';
    process.env.VOLCENGINE_ARK_API_KEY = 'ark-fixture-key';
    process.env.VOLCENGINE_IMAGE_MODEL = 'doubao-seedream-3-0-t2i-250415';
    process.env.AI_BUDGET_TIER = 'low-5cny-day';
    process.env.AI_ALLOWLIST_ENABLED = 'true';
    process.env.AI_ALLOWLIST_USER_IDS = 'approved-caregiver-1';

    const harness = createResponseHarness();
    await gptController.generateCommunicationPictogram(
      { body: { label: '水杯' }, user: { id: 'unauthorized-user' } },
      harness.response
    );

    expect(harness.value.statusCode).to.equal(403);
    expect(harness.value.body.error.code).to.equal('AI_ALLOWLIST_REQUIRED');
  });
});
