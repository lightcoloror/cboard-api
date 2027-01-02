'use strict';

const axios = require('axios');
const chai = require('chai');
const sharp = require('sharp');
const gptController = require('../../api/controllers/gpt');
const communicationAiUsage = require('../../api/helpers/communicationAiUsage');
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
  DASHSCOPE_MULTIMODAL_GENERATION_PATH,
  DEFAULT_DASHSCOPE_IMAGE_BASE_URL,
  createCommunicationPictogramGenerationProvider,
  extractDashscopeNativeImageUrl,
  resolveDashscopeNativeEndpoint,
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
    'HUNYUAN_API_KEY',
    'HUNYUAN_BASE_URL',
    'HUNYUAN_FAST_MODEL',
    'HUNYUAN_SEMANTIC_MODEL',
    'AI_BUDGET_TIER',
    'AI_ALLOWLIST_ENABLED',
    'AI_ALLOWLIST_USER_IDS',
    'AI_DAILY_COST_CAP_CNY',
    'AI_DAILY_IMAGE_MAX_COUNT',
    'AI_DAILY_TEXT_MAX_COUNT',
    'AI_DAILY_POINTS_CAP',
    'AI_USER_DAILY_COST_CAP_CNY',
    'AI_USER_DAILY_IMAGE_MAX_COUNT',
    'AI_USER_DAILY_TEXT_MAX_COUNT',
    'AI_USER_DAILY_POINTS_CAP',
    'AI_POINTS_PER_TEXT',
    'AI_POINTS_PER_IMAGE',
    'AI_MAX_CONCURRENCY',
    'AI_ESTIMATED_COST_PER_IMAGE_CNY',
    'AI_ESTIMATED_COST_PER_TEXT_CNY',
    'COMMUNICATION_OMNI_AUDIO_ENABLED',
    'COMMUNICATION_OMNI_AUDIO_API_KEY',
    'COMMUNICATION_OMNI_AUDIO_BASE_URL',
    'COMMUNICATION_OMNI_AUDIO_MODEL'
  ];
  const savedEnv = {};

  beforeEach(function() {
    ENV_KEYS.forEach(k => {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    });
    gptController.resetDailyBudgetGuard();
  });

  afterEach(function() {
    ENV_KEYS.forEach(k => {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    });
    gptController.resetDailyBudgetGuard();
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

  it('generates DashScope qwen-image-2.0 via native multimodal-generation/generation, downloads URL, and normalizes to 300x300 PNG', async function() {
    const png = await createPng(1024, 1024);
    const postCalls = [];
    const downloadCalls = [];
    const expectedEndpoint = `${DEFAULT_DASHSCOPE_IMAGE_BASE_URL}${DASHSCOPE_MULTIMODAL_GENERATION_PATH}`;
    const sampleUrl = 'https://dashscope-result.oss-cn-wulanchabu.aliyuncs.com/out/water.png';

    const provider = createCommunicationPictogramGenerationProvider({
      env: {
        AI_IMAGE_PROVIDER: 'dashscope',
        DASHSCOPE_API_KEY: 'ds-fixture-key',
        DASHSCOPE_IMAGE_MODEL: 'qwen-image-2.0'
      },
      httpPost: async (url, body, opts) => {
        postCalls.push({ url, body, opts });
        return {
          status: 200,
          headers: {},
          data: {
            usage: { image_count: 1, width: 1024, height: 1024 },
            output: {
              choices: [
                {
                  finish_reason: 'stop',
                  message: {
                    role: 'assistant',
                    content: [{ text: 'ok' }, { image: sampleUrl }]
                  }
                }
              ]
            }
          }
        };
      },
      downloadImageUrl: async (url, opts) => {
        downloadCalls.push({ url, hasSignal: Boolean(opts.signal), timeoutMs: opts.timeoutMs });
        return png;
      }
    });

    expect(provider.provider).to.equal('dashscope-qwen-image');
    expect(provider.model).to.equal('qwen-image-2.0');
    expect(provider.baseUrl).to.equal(DEFAULT_DASHSCOPE_IMAGE_BASE_URL);

    const out = await provider.generate(
      { label: '水杯', libraryStatus: 'missing' },
      { userId: 'u-ds-1' }
    );
    const meta = await sharp(Buffer.from(out.imageBase64, 'base64')).metadata();
    expect(meta).to.include({ format: 'png', width: 300, height: 300 });
    expect(out).to.include({
      provider: 'dashscope-qwen-image',
      model: 'qwen-image-2.0',
      usedFallback: false,
      useScope: 'device-private',
      sourceStored: false,
      publicLicenseDeclared: false,
      providerTermsApply: true
    });
    expect(out.usage).to.deep.equal({ image_count: 1, width: 1024, height: 1024 });

    expect(postCalls).to.have.lengthOf(1);
    expect(postCalls[0].url).to.equal(expectedEndpoint);
    expect(postCalls[0].body.model).to.equal('qwen-image-2.0');
    expect(postCalls[0].body.input.messages).to.have.lengthOf(1);
    expect(postCalls[0].body.input.messages[0].role).to.equal('user');
    expect(postCalls[0].body.input.messages[0].content[0].text).to.include('水杯');
    expect(postCalls[0].body.parameters).to.deep.equal({
      size: '1024*1024',
      n: 1,
      watermark: false
    });
    expect(postCalls[0].opts.headers.Authorization).to.equal('Bearer ds-fixture-key');
    expect(postCalls[0].opts.maxRedirects).to.equal(0);
    expect(postCalls[0].opts.signal).to.exist;
    expect(postCalls[0].opts.timeout).to.be.within(1, 30000);
    expect(downloadCalls).to.have.lengthOf(1);
    expect(downloadCalls[0]).to.include({ url: sampleUrl, hasSignal: true });

    // editFromReference returns 501 cleanly when native target has no SDK client
    let editErr;
    try {
      await provider.editFromReference({
        label: '水杯',
        libraryStatus: 'missing',
        referencePngBuffer: png
      });
    } catch (caught) {
      editErr = caught;
    }
    expect(editErr).to.have.property('status', 501);
  });

  it('maps legacy compatible-mode/v1 DASHSCOPE_IMAGE_BASE_URL to native endpoint and handles malformed responses', async function() {
    expect(
      resolveDashscopeNativeEndpoint('https://dashscope.aliyuncs.com/compatible-mode/v1')
    ).to.equal(
      'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation'
    );
    expect(
      resolveDashscopeNativeEndpoint('https://dashscope-intl.aliyuncs.com/compatible-mode/v1/')
    ).to.equal(
      'https://dashscope-intl.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation'
    );
    expect(
      resolveDashscopeNativeEndpoint('https://dashscope.aliyuncs.com/api/v1')
    ).to.equal(
      'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation'
    );
    expect(
      extractDashscopeNativeImageUrl({ output: { choices: [{ message: { content: [{}] } }] } })
    ).to.equal('');

    const png = await createPng(96, 96);
    const seenUrls = [];
    const seenHttpGetUrls = [];
    const provider = createCommunicationPictogramGenerationProvider({
      env: {
        AI_IMAGE_PROVIDER: 'dashscope',
        DASHSCOPE_API_KEY: 'ds-fixture-key',
        DASHSCOPE_IMAGE_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        DASHSCOPE_IMAGE_MODEL: 'qwen-image-2.0'
      },
      httpPost: async url => {
        seenUrls.push(url);
        return {
          status: 200,
          headers: {},
          data: {
            output: {
              choices: [
                {
                  message: {
                    content: [{ image: 'https://dashscope-result.example/ok.png' }]
                  }
                }
              ]
            }
          }
        };
      },
      downloadImageUrl: (rawUrl, opts) =>
        safeDownloadImageUrl(rawUrl, {
          ...opts,
          env: { NODE_ENV: 'production' },
          httpGet: async url => {
            seenHttpGetUrls.push(url);
            return {
              status: 200,
              headers: { 'content-type': 'image/png' },
              data: png
            };
          }
        })
    });

    const out = await provider.generate({ label: '苹果', libraryStatus: 'missing' });
    const meta = await sharp(Buffer.from(out.imageBase64, 'base64')).metadata();
    expect(meta).to.include({ format: 'png', width: 300, height: 300 });
    expect(seenUrls).to.deep.equal([
      'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation'
    ]);
    expect(seenHttpGetUrls).to.deep.equal(['https://dashscope-result.example/ok.png']);

    // Malformed / HTTP error / redirect / SSRF URL all fail safely with 502
    for (const badResp of [
      { status: 404, headers: {}, data: { code: 'InvalidParameter', message: 'not found' } },
      { status: 302, headers: { location: 'https://evil.example' }, data: {} },
      { status: 200, headers: {}, data: { output: { choices: [] } } },
      {
        status: 200,
        headers: {},
        data: { output: { choices: [{ message: { content: [{ image: 'http://127.0.0.1/secret.png' }] } }] } }
      }
    ]) {
      const badProvider = createCommunicationPictogramGenerationProvider({
        env: {
          AI_IMAGE_PROVIDER: 'dashscope',
          DASHSCOPE_API_KEY: 'ds-fixture-key',
          DASHSCOPE_IMAGE_MODEL: 'qwen-image-2.0'
        },
        httpPost: async () => badResp
      });
      let err;
      try {
        await badProvider.generate({ label: '水', libraryStatus: 'missing' });
      } catch (caught) {
        err = caught;
      }
      expect(err).to.have.property('status', 502);
    }
  });

  it('conservatively retains daily budget and token quota on DashScope 504/502 while refunding explicit unbilled 429 (D1/A02, zero network)', async function() {
    process.env.AI_IMAGE_PROVIDER = 'dashscope';
    process.env.DASHSCOPE_API_KEY = 'ds-refund-fixture-key';
    process.env.DASHSCOPE_IMAGE_MODEL = 'qwen-image-2.0';
    process.env.AI_BUDGET_TIER = 'low-5cny-day';
    process.env.AI_ALLOWLIST_ENABLED = 'true';
    process.env.AI_ALLOWLIST_USER_IDS = 'refund-user-1';
    process.env.AI_DAILY_IMAGE_MAX_COUNT = '3';
    process.env.AI_MAX_CONCURRENCY = '1';

    const originalPost = axios.post;
    const originalGet = axios.get;
    const originalSettleUsage =
      communicationAiUsage.settleAndRecordCommunicationAiUsage;
    const png = await sharp(
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128">' +
          '<rect width="128" height="128" fill="#ffffff"/>' +
          '<circle cx="64" cy="64" r="42" fill="#2563eb" stroke="#111827" stroke-width="6"/>' +
          '</svg>'
      )
    )
      .png()
      .toBuffer();
    let callIndex = 0;

    communicationAiUsage.settleAndRecordCommunicationAiUsage = async () => {};
    axios.post = async (_url, _body, opts) => {
      callIndex += 1;
      if (callIndex === 1) {
        return { status: 500, headers: {}, data: { message: 'upstream error' } };
      }
      if (callIndex === 2) {
        const timeoutErr = new Error('timeout of 30000ms exceeded');
        timeoutErr.code = 'ECONNABORTED';
        throw timeoutErr;
      }
      if (callIndex === 3) {
        return { status: 429, headers: { 'retry-after': '12' }, data: { message: 'rate limited' } };
      }
      expect(opts.maxRedirects).to.equal(0);
      return {
        status: 200,
        headers: {},
        data: {
          output: {
            choices: [
              {
                message: {
                  content: [{ image: 'https://dashscope-result.example/ok.png' }]
                }
              }
            ]
          }
        }
      };
    };
    axios.get = async () => ({
      status: 200,
      headers: { 'content-type': 'image/png' },
      data: png
    });

    try {
      const releases = [];
      const makeReq = id => ({
        body: { label: '喝水', libraryStatus: 'missing' },
        user: { id: 'refund-user-1' },
        communicationAiTokenQuotaReservation: { id, providerStarted: false },
        communicationAiTokenQuotaService: {
          markProviderStarted(reservation) {
            reservation.providerStarted = true;
          },
          releaseReservation: async (reservation, opts) => {
            releases.push({ id: reservation.id, opts });
          }
        }
      });

      // 1) Upstream 500 -> 502: conservatively retains daily budget & daily tokens (refundDaily=false), releases concurrency
      const h1 = createResponseHarness();
      await gptController.generateCommunicationPictogram(makeReq('r-err'), h1.response);
      expect(h1.value.statusCode).to.equal(502);

      // 2) Upstream timeout -> 504: conservatively retains daily budget & daily tokens (refundDaily=false), releases concurrency
      const h2 = createResponseHarness();
      await gptController.generateCommunicationPictogram(makeReq('r-timeout'), h2.response);
      expect(h2.value.statusCode).to.equal(504);

      const healthAfterUncertain = createResponseHarness();
      gptController.getCommunicationAiHealth(null, healthAfterUncertain.response);
      expect(healthAfterUncertain.value.body.aiDailyImageUsedCount).to.equal(2);
      expect(healthAfterUncertain.value.body.aiActiveConcurrency).to.equal(0);

      // 3) Upstream explicit unbilled 429: refunds daily budget & daily tokens (refundDaily=true)
      const h3 = createResponseHarness();
      await gptController.generateCommunicationPictogram(makeReq('r-429'), h3.response);
      expect(h3.value.statusCode).to.equal(429);

      const healthAfter429 = createResponseHarness();
      gptController.getCommunicationAiHealth(null, healthAfter429.response);
      expect(healthAfter429.value.body.aiDailyImageUsedCount).to.equal(2);
      expect(healthAfter429.value.body.aiActiveConcurrency).to.equal(0);

      expect(releases).to.deep.equal([
        { id: 'r-err', opts: { refundDaily: false } },
        { id: 'r-timeout', opts: { refundDaily: false } },
        { id: 'r-429', opts: { refundDaily: true } }
      ]);

      // 4) Because 429 refunded its slot (2/3 used), the 4th request succeeds and consumes slot 3/3
      const h4 = createResponseHarness();
      await gptController.generateCommunicationPictogram(makeReq('r-ok'), h4.response);
      expect(h4.value.statusCode).to.equal(200);
      expect(h4.value.body.provider).to.equal('dashscope-qwen-image');
      expect(h4.value.body.model).to.equal('qwen-image-2.0');
      const h4Meta = await sharp(
        Buffer.from(h4.value.body.imageBase64, 'base64')
      ).metadata();
      expect(h4Meta).to.include({ format: 'png', width: 300, height: 300 });

      // 5) 5th request hits AI_DAILY_IMAGE_LIMIT_EXCEEDED (3/3 used) with zero upstream call
      const h5 = createResponseHarness();
      await gptController.generateCommunicationPictogram(makeReq('r-cap'), h5.response);
      expect(h5.value.statusCode).to.equal(429);
      expect(h5.value.body.error.code).to.equal('AI_DAILY_IMAGE_LIMIT_EXCEEDED');
      expect(callIndex).to.equal(4);
    } finally {
      axios.post = originalPost;
      axios.get = originalGet;
      communicationAiUsage.settleAndRecordCommunicationAiUsage = originalSettleUsage;
    }
  });

  it('enforces D6 per-user and points caps on generateCommunicationPictogram without setting legacy daily caps', async function() {
    const nock = require('nock');
    const origin = 'https://pictogram-d6-guard.fixture.invalid';
    process.env.AI_API_KEY = 'fixture';
    process.env.AI_BASE_URL = origin + '/v1';
    process.env.AI_IMAGE_MODEL = 'fixture-image';
    process.env.AI_USER_DAILY_IMAGE_MAX_COUNT = '1';
    process.env.AI_DAILY_POINTS_CAP = '4';

    const originalSettle = communicationAiUsage.settleAndRecordCommunicationAiUsage;
    communicationAiUsage.settleAndRecordCommunicationAiUsage = async () => {};
    const png = await sharp(
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128">' +
          '<rect width="128" height="128" fill="#ffffff"/>' +
          '<circle cx="64" cy="64" r="42" fill="#2563eb" stroke="#111827" stroke-width="6"/>' +
          '</svg>'
      )
    )
      .png()
      .toBuffer();

    let upstreamHits = 0;
    try {
      const scope = nock(origin)
        .post('/v1/images/generations')
        .reply(200, () => {
          upstreamHits += 1;
          return { data: [{ b64_json: png.toString('base64') }] };
        });

      const h1 = createResponseHarness();
      await gptController.generateCommunicationPictogram(
        { body: { label: '水杯', libraryStatus: 'missing' }, user: { id: 'd6-user-a' } },
        h1.response
      );
      expect(scope.isDone()).to.equal(true);
      expect(h1.value.statusCode).to.equal(200);
      expect(upstreamHits).to.equal(1);

      // 2nd call hits global AI_DAILY_POINTS_CAP=4 (default 4 pts/image) with zero upstream call
      const h2 = createResponseHarness();
      await gptController.generateCommunicationPictogram(
        { body: { label: '水杯', libraryStatus: 'missing' }, user: { id: 'd6-user-b' } },
        h2.response
      );
      expect(h2.value.statusCode).to.equal(429);
      expect(h2.value.body.error.code).to.equal('AI_DAILY_POINTS_LIMIT_EXCEEDED');
      expect(upstreamHits).to.equal(1);

      // With only AI_USER_DAILY_IMAGE_MAX_COUNT=1, same user gets 429 while another user can succeed
      delete process.env.AI_DAILY_POINTS_CAP;
      gptController.resetDailyBudgetGuard();
      const scope2 = nock(origin)
        .post('/v1/images/generations')
        .reply(200, () => {
          upstreamHits += 1;
          return { data: [{ b64_json: png.toString('base64') }] };
        });
      const h3 = createResponseHarness();
      await gptController.generateCommunicationPictogram(
        { body: { label: '水杯', libraryStatus: 'missing' }, user: { id: 'd6-user-a' } },
        h3.response
      );
      expect(scope2.isDone()).to.equal(true);
      expect(h3.value.statusCode).to.equal(200);

      const h4 = createResponseHarness();
      await gptController.generateCommunicationPictogram(
        { body: { label: '水杯', libraryStatus: 'missing' }, user: { id: 'd6-user-a' } },
        h4.response
      );
      expect(h4.value.statusCode).to.equal(429);
      expect(h4.value.body.error.code).to.equal('AI_USER_DAILY_IMAGE_LIMIT_EXCEEDED');
      expect(upstreamHits).to.equal(2);
    } finally {
      communicationAiUsage.settleAndRecordCommunicationAiUsage = originalSettle;
      nock.cleanAll();
    }
  });

  it('switches to explicit fallback provider only on retryable upstream errors, never without opt-in or on 400/abort', async function() {
    const png = await createPng(48, 48);
    let primaryError = Object.assign(new Error('rate limited'), { status: 503 });
    let fallbackCalls = 0;

    const fakeHttpPost = async () => {
      throw primaryError;
    };
    const fakeSdk = {
      OpenAI: function MockOpenAI() {
        this.images = {
          generate: async () => {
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
      sdk: fakeSdk,
      httpPost: fakeHttpPost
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
      sdk: fakeSdk,
      httpPost: fakeHttpPost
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
      aiBudgetHardCapValid: true,
      aiDailyTextUsedCount: 0,
      aiDailyImageUsedCount: 0,
      aiDailyEstimatedSpentCny: 0,
      aiActiveConcurrency: 0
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

  it('enforces AI_ALLOWLIST and dailyBudgetGuard across all 4 text AI routes and exposes dynamic /health counters', async function() {
    const nock = require('nock');
    const origin = 'https://text-budget-guard.fixture.invalid';
    process.env.AI_PROVIDER = 'openai-compatible';
    process.env.AI_API_KEY = 'secret-budget-key';
    process.env.AI_BASE_URL = origin + '/v1';
    process.env.AI_MODEL = 'fixture-text';
    process.env.AI_BUDGET_TIER = 'low-5cny-day';
    process.env.AI_ALLOWLIST_ENABLED = 'true';
    process.env.AI_ALLOWLIST_USER_IDS = 'approved-text-user';
    process.env.AI_DAILY_TEXT_MAX_COUNT = '4';
    process.env.AI_MAX_CONCURRENCY = '1';
    process.env.AI_ESTIMATED_COST_PER_TEXT_CNY = '0.005';

    const originalSettle = communicationAiUsage.settleAndRecordCommunicationAiUsage;
    communicationAiUsage.settleAndRecordCommunicationAiUsage = async () => {};

    try {
      const textRoutes = [
        {
          name: 'resegment',
          fn: gptController.resegmentCommunicationText,
          body: { text: '我想喝水' },
          reply: '{"tokens":["我","想","喝水"]}'
        },
        {
          name: 'sentences',
          fn: gptController.generateCommunicationSentences,
          body: { pictogramLabels: ['我', '喝水'] },
          reply: '我喝水。'
        },
        {
          name: 'recommend-tiles',
          fn: gptController.recommendCommunicationTiles,
          body: { candidates: [{ id: 't1', label: '喝水' }], selectedLabels: ['我'] },
          reply: '{"tileIds":["t1"]}'
        },
        {
          name: 'dialect',
          fn: gptController.normalizeCommunicationDialectText,
          body: { text: '我想饮水', dialect: 'cantonese' },
          reply: '{"normalizedText":"我想喝水"}'
        }
      ];

      // 1) Non-allowlisted user rejected with 403 on ALL 4 text routes (zero upstream calls)
      for (const route of textRoutes) {
        const h = createResponseHarness();
        await route.fn({ body: route.body, user: { id: 'outsider-user' } }, h.response);
        expect(h.value.statusCode, route.name).to.equal(403);
        expect(h.value.body.error.code, route.name).to.equal('AI_ALLOWLIST_REQUIRED');
      }

      // 2) Pure local offline clarification is exempted even for non-allowlisted user and consumes 0 daily count (D3)
      const hLocal = createResponseHarness();
      await gptController.generateCommunicationSentences(
        {
          body: {
            pictogramLabels: ['我', '水'],
            candidateMode: 'clarification',
            context: { recentSentences: [] }
          },
          user: { id: 'outsider-user' }
        },
        hLocal.response
      );
      expect(hLocal.value.statusCode).to.equal(200);
      expect(hLocal.value.body.contextMode).to.equal('single-sentence');

      const hHealthBefore = createResponseHarness();
      gptController.getCommunicationAiHealth(null, hHealthBefore.response);
      expect(hHealthBefore.value.body.aiDailyTextUsedCount).to.equal(0);
      expect(hHealthBefore.value.body.aiDailyEstimatedSpentCny).to.equal(0);
      expect(hHealthBefore.value.body.aiActiveConcurrency).to.equal(0);

      // 3) Allowlisted user succeeds on all 4 routes and updates dynamic counters on /health
      for (const route of textRoutes) {
        const scope = nock(origin)
          .post('/v1/chat/completions')
          .reply(200, {
            choices: [{ message: { content: route.reply }, finish_reason: 'stop' }],
            usage: { total_tokens: 20 }
          });
        const h = createResponseHarness();
        await route.fn({ body: route.body, user: { id: 'approved-text-user' } }, h.response);
        expect(scope.isDone(), route.name).to.equal(true);
        expect(h.value.statusCode, route.name).to.equal(200);
      }

      const hHealthAfter = createResponseHarness();
      gptController.getCommunicationAiHealth(null, hHealthAfter.response);
      expect(hHealthAfter.value.body).to.include({
        aiDailyTextUsedCount: 4,
        aiDailyImageUsedCount: 0,
        aiDailyEstimatedSpentCny: 0.02,
        aiActiveConcurrency: 0
      });
      const serialized = JSON.stringify(hHealthAfter.value.body);
      expect(serialized).not.to.include('secret-budget-key');
      expect(serialized).not.to.include('approved-text-user');

      // 4) 5th text request hits AI_DAILY_TEXT_LIMIT_EXCEEDED (429) without calling upstream
      const hCap = createResponseHarness();
      await gptController.resegmentCommunicationText(
        { body: { text: '我想喝水' }, user: { id: 'approved-text-user' } },
        hCap.response
      );
      expect(hCap.value.statusCode).to.equal(429);
      expect(hCap.value.body.error.code).to.equal('AI_DAILY_TEXT_LIMIT_EXCEEDED');
    } finally {
      communicationAiUsage.settleAndRecordCommunicationAiUsage = originalSettle;
      nock.cleanAll();
    }
  });

  it('enforces AI_ALLOWLIST and dailyBudgetGuard across editPhrase, OCR, pictogram-metadata, and Omni routes', async function() {
    const nock = require('nock');
    const origin = 'https://residual-routes-budget.fixture.invalid';
    process.env.AI_PROVIDER = 'openai-compatible';
    process.env.AI_API_KEY = 'fixture';
    process.env.AI_BASE_URL = origin + '/v1';
    process.env.AI_MODEL = 'fixture-multimodal';
    process.env.COMMUNICATION_OMNI_AUDIO_API_KEY = 'fixture';
    process.env.COMMUNICATION_OMNI_AUDIO_BASE_URL = origin + '/v1';
    process.env.COMMUNICATION_OMNI_AUDIO_MODEL = 'qwen3.8-omni-flash';
    process.env.AI_ALLOWLIST_ENABLED = 'true';
    process.env.AI_ALLOWLIST_USER_IDS = 'approved-residual-user';
    process.env.AI_DAILY_TEXT_MAX_COUNT = '1';
    process.env.AI_DAILY_IMAGE_MAX_COUNT = '3';
    process.env.AI_MAX_CONCURRENCY = '1';

    const originalSettle = communicationAiUsage.settleAndRecordCommunicationAiUsage;
    communicationAiUsage.settleAndRecordCommunicationAiUsage = async () => {};

    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const fakeWebm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(32, 0x11)]);
    const omniSse = [
      'data: ' +
        JSON.stringify({
          choices: [
            {
              delta: {
                content: JSON.stringify({
                  transcript: '我想喝水',
                  intent: '我想喝水',
                  concepts: ['我', '喝水'],
                  polarity: 'affirmative',
                  has_negation: false,
                  need_clarify: false
                })
              }
            }
          ]
        }),
      'data: [DONE]',
      ''
    ].join('\n\n');

    const routes = [
      {
        name: 'editPhrase',
        fn: gptController.editPhrase,
        req: { body: { phrase: '我想喝水', language: 'zh' } },
        replyStatus: 200,
        replyBody: { choices: [{ message: { content: '我想喝水。' } }], usage: { total_tokens: 12 } }
      },
      {
        name: 'ocr',
        fn: gptController.recognizeCommunicationImageText,
        req: { files: { image: [{ buffer: fakePng, mimetype: 'image/png' }] } },
        replyStatus: 200,
        replyBody: { choices: [{ message: { content: '药房' } }], usage: { total_tokens: 20 } }
      },
      {
        name: 'pictogram-metadata',
        fn: gptController.suggestCommunicationPictogramMetadata,
        req: { files: { image: [{ buffer: fakePng, mimetype: 'image/png' }] } },
        replyStatus: 200,
        replyBody: {
          choices: [{ message: { content: '{"label":"水杯","synonyms":["杯子"],"category":"饮食"}' } }],
          usage: { total_tokens: 20 }
        }
      },
      {
        name: 'omni-audio',
        fn: gptController.understandCommunicationOmniAudio,
        req: { body: {}, files: { audio: [{ buffer: fakeWebm, mimetype: 'audio/webm' }] } },
        replyStatus: 200,
        replyBody: omniSse,
        replyHeaders: { 'Content-Type': 'text/event-stream' }
      }
    ];

    try {
      // 1) Non-allowlisted user blocked with 403 on all 4 routes (zero upstream calls)
      for (const route of routes) {
        const h = createResponseHarness();
        await route.fn({ ...route.req, user: { id: 'outsider-residual' } }, h.response);
        expect(h.value.statusCode, route.name).to.equal(403);
        expect(h.value.body.error.code, route.name).to.equal('AI_ALLOWLIST_REQUIRED');
      }

      // 2) Pre-provider validation error (415 invalid image) refunds budget and releases concurrency
      const hInvalid = createResponseHarness();
      await gptController.recognizeCommunicationImageText(
        {
          user: { id: 'approved-residual-user' },
          files: { image: [{ buffer: Buffer.from('not-an-image'), mimetype: 'text/plain' }] }
        },
        hInvalid.response
      );
      expect(hInvalid.value.statusCode).to.equal(415);
      const healthAfterInvalid = createResponseHarness();
      gptController.getCommunicationAiHealth(null, healthAfterInvalid.response);
      expect(healthAfterInvalid.value.body.aiDailyImageUsedCount).to.equal(0);
      expect(healthAfterInvalid.value.body.aiActiveConcurrency).to.equal(0);

      // 3) Allowlisted user succeeds on all 4 routes and updates text/image budget counters
      for (const route of routes) {
        const scope = nock(origin)
          .post('/v1/chat/completions')
          .reply(route.replyStatus, route.replyBody, route.replyHeaders);
        const h = createResponseHarness();
        await route.fn({ ...route.req, user: { id: 'approved-residual-user' } }, h.response);
        expect(scope.isDone(), route.name).to.equal(true);
        expect(h.value.statusCode, route.name).to.equal(200);
      }

      const healthAfterSuccess = createResponseHarness();
      gptController.getCommunicationAiHealth(null, healthAfterSuccess.response);
      expect(healthAfterSuccess.value.body).to.include({
        aiDailyTextUsedCount: 1,
        aiDailyImageUsedCount: 3,
        aiActiveConcurrency: 0
      });

      // 4) Subsequent editPhrase hits daily text limit (429), and subsequent OCR/metadata/Omni hit daily image limit (429)
      const hTextCap = createResponseHarness();
      await gptController.editPhrase(
        { body: { phrase: '我想喝水', language: 'zh' }, user: { id: 'approved-residual-user' } },
        hTextCap.response
      );
      expect(hTextCap.value.statusCode).to.equal(429);
      expect(hTextCap.value.body.error.code).to.equal('AI_DAILY_TEXT_LIMIT_EXCEEDED');

      for (const route of routes.slice(1)) {
        const hImgCap = createResponseHarness();
        await route.fn({ ...route.req, user: { id: 'approved-residual-user' } }, hImgCap.response);
        expect(hImgCap.value.statusCode, route.name).to.equal(429);
        expect(hImgCap.value.body.error.code, route.name).to.equal('AI_DAILY_IMAGE_LIMIT_EXCEEDED');
      }

      // 5) 504 on editPhrase and OCR retains dailyBudgetGuard count while releasing concurrency
      gptController.resetDailyBudgetGuard();
      const scopeEdit504 = nock(origin)
        .post('/v1/chat/completions')
        .reply(504, { error: { message: 'timeout' } });
      const hEdit504 = createResponseHarness();
      await gptController.editPhrase(
        { body: { phrase: '我想喝水', language: 'zh' }, user: { id: 'approved-residual-user' } },
        hEdit504.response
      );
      expect(scopeEdit504.isDone()).to.equal(true);
      expect(hEdit504.value.statusCode).to.equal(504);

      const scopeOcr504 = nock(origin)
        .post('/v1/chat/completions')
        .reply(504, { error: { message: 'timeout' } });
      const hOcr504 = createResponseHarness();
      await gptController.recognizeCommunicationImageText(
        {
          user: { id: 'approved-residual-user' },
          files: { image: [{ buffer: fakePng, mimetype: 'image/png' }] }
        },
        hOcr504.response
      );
      expect(scopeOcr504.isDone()).to.equal(true);
      expect(hOcr504.value.statusCode).to.equal(504);

      const healthAfter504 = createResponseHarness();
      gptController.getCommunicationAiHealth(null, healthAfter504.response);
      expect(healthAfter504.value.body).to.include({
        aiDailyTextUsedCount: 1,
        aiDailyImageUsedCount: 1,
        aiActiveConcurrency: 0
      });
    } finally {
      communicationAiUsage.settleAndRecordCommunicationAiUsage = originalSettle;
      nock.cleanAll();
    }
  });

  it('supports configurable global/per-user points & daily caps, marks low-5cny-day as Beta self-test preset, and persists across restarts with test-env isolation (D6)', async function() {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const {
      BETA_SELF_TEST_PRESET_TIER,
      BUDGET_PRESET_TIERS,
      createMongoBudgetStore,
      hashBudgetUserKey
    } = require('../../api/helpers/communicationAiBudgetPolicy');

    // 1) low-5cny-day is explicitly marked as an optional Beta self-test preset
    expect(BETA_SELF_TEST_PRESET_TIER).to.equal('low-5cny-day');
    expect(BUDGET_PRESET_TIERS['low-5cny-day'].scope).to.equal('beta-self-test-preset');
    const betaPolicy = resolveCommunicationAiBudgetPolicy({ AI_BUDGET_TIER: 'low-5cny-day' });
    expect(betaPolicy.isBetaSelfTestPreset).to.equal(true);

    // 2) Without AI_BUDGET_TIER, global and per-user caps/points are freely configurable
    const customPolicy = resolveCommunicationAiBudgetPolicy({
      AI_DAILY_COST_CAP_CNY: '50',
      AI_DAILY_POINTS_CAP: '10',
      AI_USER_DAILY_POINTS_CAP: '5',
      AI_USER_DAILY_TEXT_MAX_COUNT: '3',
      AI_USER_DAILY_COST_CAP_CNY: '2',
      AI_POINTS_PER_TEXT: '2',
      AI_POINTS_PER_IMAGE: '5',
      AI_ESTIMATED_COST_PER_TEXT_CNY: '0.01'
    });
    expect(customPolicy.isBetaSelfTestPreset).to.equal(false);
    expect(customPolicy.dailyCostCapCny).to.equal(50);
    expect(customPolicy.dailyPointsCap).to.equal(10);
    expect(customPolicy.userDailyPointsCap).to.equal(5);
    expect(customPolicy.userDailyTextMaxCount).to.equal(3);
    expect(customPolicy.pointsPerText).to.equal(2);
    expect(customPolicy.pointsPerImage).to.equal(5);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cboard-budget-d6-'));
    const persistFile = path.join(tmpDir, 'daily-budget.json');
    let nowMs = Date.UTC(2027, 0, 2, 10, 0, 0);

    try {
      // 3) NODE_ENV=test defaults to strict in-memory isolation even if AI_BUDGET_PERSIST_PATH is set
      const isolatedGuard = createDailyBudgetGuard({
        now: () => new Date(nowMs),
        env: { NODE_ENV: 'test', AI_BUDGET_PERSIST_PATH: persistFile }
      });
      const tIso = isolatedGuard.reserve(customPolicy, { userId: 'iso-user', kind: 'text' });
      isolatedGuard.releaseConcurrency(tIso);
      expect(isolatedGuard.getState().persisted).to.equal(false);
      expect(fs.existsSync(persistFile)).to.equal(false);

      // 4) Explicit persistPath persists global & per-user usage across restart (hashed user keys only)
      const guard1 = createDailyBudgetGuard({
        now: () => new Date(nowMs),
        persistPath: persistFile
      });
      const t1 = guard1.reserve(customPolicy, { userId: 'patient-alice', kind: 'text' });
      guard1.releaseConcurrency(t1);
      const t2 = guard1.reserve(customPolicy, { userId: 'patient-alice', kind: 'text' });
      guard1.releaseConcurrency(t2);
      // Alice used 4/5 points -> next text (2 pts) exceeds per-user cap (6 > 5)
      expect(() =>
        guard1.reserve(customPolicy, { userId: 'patient-alice', kind: 'text' })
      ).to.throw(/per-user communication AI points limit/);

      // Bob has his own per-user budget (0/5) and can still use 1 image (5 pts -> global 9/10)
      const tBob = guard1.reserve(customPolicy, { userId: 'patient-bob', kind: 'image' });
      guard1.releaseConcurrency(tBob);

      // Disk file must never contain plaintext user IDs
      const diskRaw = fs.readFileSync(persistFile, 'utf8');
      expect(diskRaw).not.to.include('patient-alice');
      expect(diskRaw).not.to.include('patient-bob');
      expect(diskRaw).to.include(hashBudgetUserKey('patient-alice'));

      // Simulated process restart: guard2 restores exact same-day global & per-user usage
      const guard2 = createDailyBudgetGuard({
        now: () => new Date(nowMs),
        persistPath: persistFile
      });
      expect(guard2.getState()).to.include({
        day: '2027-01-02',
        textCount: 2,
        imageCount: 1,
        pointsUsed: 9,
        activeConcurrency: 0,
        persisted: true
      });
      expect(guard2.getUserState('patient-alice')).to.include({
        textCount: 2,
        pointsUsed: 4
      });
      // Global points 9/10 -> next text (2 pts) hits global points cap after restart
      expect(() =>
        guard2.reserve(customPolicy, { userId: 'patient-charlie', kind: 'text' })
      ).to.throw(/Daily communication AI points limit/);

      // Next UTC day resets counters cleanly after restart
      nowMs += 24 * 60 * 60 * 1000;
      const guardNextDay = createDailyBudgetGuard({
        now: () => new Date(nowMs),
        persistPath: persistFile
      });
      expect(guardNextDay.getState()).to.include({
        day: '2027-01-03',
        textCount: 0,
        imageCount: 0,
        pointsUsed: 0
      });

      // 5) Mongo store hook persists and hydrates cleanly
      const mongoDocs = new Map();
      const fakeMongo = {
        collection() {
          return {
            async findOne(q) {
              return mongoDocs.get(q._id) || null;
            },
            async updateOne(q, update) {
              mongoDocs.set(q._id, { _id: q._id, ...update.$set });
            }
          };
        }
      };
      const mongoStore = createMongoBudgetStore(fakeMongo);
      const mGuard1 = createDailyBudgetGuard({
        now: () => new Date(nowMs),
        store: mongoStore
      });
      const mTicket = mGuard1.reserve(customPolicy, { userId: 'mongo-user', kind: 'text' });
      mGuard1.releaseConcurrency(mTicket);
      await Promise.resolve();

      const mGuard2 = createDailyBudgetGuard({
        now: () => new Date(nowMs),
        store: mongoStore
      });
      await mGuard2.hydrate();
      expect(mGuard2.getState()).to.include({
        textCount: 1,
        pointsUsed: 2
      });
      expect(mGuard2.getUserState('mongo-user')).to.include({
        textCount: 1,
        pointsUsed: 2
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('merges in-flight reservations safely when async budget hydration resolves late (R4 note 3)', async function() {
    const {
      hashBudgetUserKey
    } = require('../../api/helpers/communicationAiBudgetPolicy');
    const customPolicy = resolveCommunicationAiBudgetPolicy({
      AI_DAILY_TEXT_MAX_COUNT: '50',
      AI_POINTS_PER_TEXT: '2',
      AI_ESTIMATED_COST_PER_TEXT_CNY: '0.01'
    });
    const nowDate = new Date(Date.UTC(2027, 0, 2, 10, 0, 0));

    // Case 1: Delayed async store resolves with count 0 after first request already reserved 1
    let resolveZeroLoad;
    const savedSnapshots1 = [];
    const delayedZeroStore = {
      kind: 'mongo',
      load() {
        return new Promise(resolve => {
          resolveZeroLoad = resolve;
        });
      },
      async save(snapshot) {
        savedSnapshots1.push(snapshot);
      }
    };
    const guard1 = createDailyBudgetGuard({
      now: () => nowDate,
      store: delayedZeroStore
    });
    const t1 = guard1.reserve(customPolicy, { userId: 'early-user', kind: 'text' });
    guard1.releaseConcurrency(t1);
    expect(guard1.getState().textCount).to.equal(1);

    resolveZeroLoad({
      version: 1,
      day: '2027-01-02',
      imageCount: 0,
      textCount: 0,
      pointsUsed: 0,
      estimatedSpentCny: 0,
      users: {}
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(guard1.getState()).to.include({
      day: '2027-01-02',
      textCount: 1,
      pointsUsed: 2
    });
    expect(guard1.getUserState('early-user')).to.include({
      textCount: 1,
      pointsUsed: 2
    });

    // Case 2: Delayed async store resolves with prior persisted count 5 after early request reserved +1 -> merged 6
    let resolvePriorLoad;
    const savedSnapshots2 = [];
    const priorUserHash = hashBudgetUserKey('returning-user');
    const delayedPriorStore = {
      kind: 'mongo',
      load() {
        return new Promise(resolve => {
          resolvePriorLoad = resolve;
        });
      },
      async save(snapshot) {
        savedSnapshots2.push(snapshot);
      }
    };
    const guard2 = createDailyBudgetGuard({
      now: () => nowDate,
      store: delayedPriorStore
    });
    const t2 = guard2.reserve(customPolicy, { userId: 'returning-user', kind: 'text' });
    guard2.releaseConcurrency(t2);
    expect(guard2.getState().textCount).to.equal(1);

    resolvePriorLoad({
      version: 1,
      day: '2027-01-02',
      imageCount: 0,
      textCount: 5,
      pointsUsed: 10,
      estimatedSpentCny: 0.05,
      users: {
        [priorUserHash]: {
          imageCount: 0,
          textCount: 5,
          pointsUsed: 10,
          estimatedSpentCny: 0.05
        }
      }
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(guard2.getState()).to.include({
      day: '2027-01-02',
      textCount: 6,
      pointsUsed: 12
    });
    expect(guard2.getUserState('returning-user')).to.include({
      textCount: 6,
      pointsUsed: 12
    });
    // Merged snapshot must be re-persisted so DB catches up from 1 to 6
    expect(savedSnapshots2[savedSnapshots2.length - 1].textCount).to.equal(6);

    // Case 3: reset() invalidates any stale in-flight async load
    let resolveResetLoad;
    const delayedResetStore = {
      kind: 'mongo',
      load() {
        return new Promise(resolve => {
          resolveResetLoad = resolve;
        });
      },
      async save() {}
    };
    const guard3 = createDailyBudgetGuard({
      now: () => nowDate,
      store: delayedResetStore
    });
    guard3.reset();
    resolveResetLoad({
      version: 1,
      day: '2027-01-02',
      imageCount: 3,
      textCount: 9,
      pointsUsed: 20,
      estimatedSpentCny: 1,
      users: {}
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(guard3.getState()).to.include({
      textCount: 0,
      imageCount: 0,
      pointsUsed: 0
    });

    // Case 4: Non-zero in-memory baseline before hydrate() must NOT be double-counted,
    // while concurrent delta during hydrate() must NOT be overwritten
    let resolveBaselineLoad;
    let loadCalls4 = 0;
    const savedSnapshots4 = [];
    const userHash4 = hashBudgetUserKey('baseline-user');
    const baselineStore = {
      kind: 'mongo',
      load() {
        loadCalls4 += 1;
        if (loadCalls4 === 1) {
          // Initial sync/async load resolves cleanly with prior count 3
          return Promise.resolve({
            version: 1,
            day: '2027-01-02',
            imageCount: 0,
            textCount: 3,
            pointsUsed: 6,
            estimatedSpentCny: 0.03,
            users: {
              [userHash4]: {
                imageCount: 0,
                textCount: 3,
                pointsUsed: 6,
                estimatedSpentCny: 0.03
              }
            }
          });
        }
        return new Promise(resolve => {
          resolveBaselineLoad = resolve;
        });
      },
      async save(snapshot) {
        savedSnapshots4.push(snapshot);
      }
    };
    const guard4 = createDailyBudgetGuard({
      now: () => nowDate,
      store: baselineStore
    });
    await guard4.hydrate();
    expect(guard4.getState()).to.include({ textCount: 3, pointsUsed: 6 });

    // Start second hydrate with memory baseline = 3, then reserve +1 concurrently during load
    const secondHydrate = guard4.hydrate();
    const t4 = guard4.reserve(customPolicy, { userId: 'baseline-user', kind: 'text' });
    guard4.releaseConcurrency(t4);
    expect(guard4.getState()).to.include({ textCount: 4, pointsUsed: 8 });

    // Persisted snapshot has peer-updated count 5; only in-flight delta (+1) merges -> 6 (NOT 5, NOT 9)
    resolveBaselineLoad({
      version: 1,
      day: '2027-01-02',
      imageCount: 0,
      textCount: 5,
      pointsUsed: 10,
      estimatedSpentCny: 0.05,
      users: {
        [userHash4]: {
          imageCount: 0,
          textCount: 5,
          pointsUsed: 10,
          estimatedSpentCny: 0.05
        }
      }
    });
    await secondHydrate;
    expect(guard4.getState()).to.include({
      textCount: 6,
      pointsUsed: 12,
      estimatedSpentCny: 0.06
    });
    expect(guard4.getUserState('baseline-user')).to.include({
      textCount: 6,
      pointsUsed: 12,
      estimatedSpentCny: 0.06
    });
    expect(savedSnapshots4[savedSnapshots4.length - 1].textCount).to.equal(6);

    // Third hydrate with stale/equal snapshot and zero concurrent delta must NOT double baseline 6
    const thirdHydrate = guard4.hydrate();
    resolveBaselineLoad({
      version: 1,
      day: '2027-01-02',
      imageCount: 0,
      textCount: 6,
      pointsUsed: 12,
      estimatedSpentCny: 0.06,
      users: {
        [userHash4]: {
          imageCount: 0,
          textCount: 6,
          pointsUsed: 12,
          estimatedSpentCny: 0.06
        }
      }
    });
    await thirdHydrate;
    expect(guard4.getState()).to.include({ textCount: 6, pointsUsed: 12 });

    // Case 5: Overlapping initial load + hydrate() coalesces without dropping pre-hydrate reserves
    let resolveOverlapLoad;
    let overlapLoadCalls = 0;
    const overlapStore = {
      kind: 'mongo',
      load() {
        overlapLoadCalls += 1;
        return new Promise(resolve => {
          resolveOverlapLoad = resolve;
        });
      },
      async save() {}
    };
    const guard5 = createDailyBudgetGuard({
      now: () => nowDate,
      store: overlapStore
    });
    const t5a = guard5.reserve(customPolicy, { userId: 'overlap-user', kind: 'text' });
    guard5.releaseConcurrency(t5a);
    const hydratePromise5 = guard5.hydrate();
    const t5b = guard5.reserve(customPolicy, { userId: 'overlap-user', kind: 'text' });
    guard5.releaseConcurrency(t5b);
    expect(overlapLoadCalls).to.equal(1);

    resolveOverlapLoad({
      version: 1,
      day: '2027-01-02',
      imageCount: 0,
      textCount: 5,
      pointsUsed: 10,
      estimatedSpentCny: 0.05,
      users: {}
    });
    await hydratePromise5;
    expect(guard5.getState()).to.include({ textCount: 7, pointsUsed: 14 });
    expect(guard5.getUserState('overlap-user')).to.include({
      textCount: 2,
      pointsUsed: 4
    });

    // Case 6: Concurrent refund during hydrate() applies negative delta (-1) cleanly
    let resolveRefundLoad;
    const refundUserHash = hashBudgetUserKey('refund-race-user');
    const refundStore = {
      kind: 'mongo',
      load() {
        return new Promise(resolve => {
          resolveRefundLoad = resolve;
        });
      },
      async save() {}
    };
    const guard6 = createDailyBudgetGuard({
      now: () => nowDate,
      store: refundStore
    });
    const t6 = guard6.reserve(customPolicy, { userId: 'refund-race-user', kind: 'text' });
    guard6.releaseConcurrency(t6);
    resolveRefundLoad({
      version: 1,
      day: '2027-01-02',
      imageCount: 0,
      textCount: 4,
      pointsUsed: 8,
      estimatedSpentCny: 0.04,
      users: {
        [refundUserHash]: {
          imageCount: 0,
          textCount: 4,
          pointsUsed: 8,
          estimatedSpentCny: 0.04
        }
      }
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(guard6.getState()).to.include({ textCount: 5, pointsUsed: 10 });

    const refundHydrate = guard6.hydrate();
    guard6.refund(t6);
    resolveRefundLoad({
      version: 1,
      day: '2027-01-02',
      imageCount: 0,
      textCount: 5,
      pointsUsed: 10,
      estimatedSpentCny: 0.05,
      users: {
        [refundUserHash]: {
          imageCount: 0,
          textCount: 5,
          pointsUsed: 10,
          estimatedSpentCny: 0.05
        }
      }
    });
    await refundHydrate;
    expect(guard6.getState()).to.include({ textCount: 4, pointsUsed: 8 });
    expect(guard6.getUserState('refund-race-user')).to.include({
      textCount: 4,
      pointsUsed: 8
    });
  });
});
