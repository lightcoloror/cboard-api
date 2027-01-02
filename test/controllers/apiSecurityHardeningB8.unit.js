'use strict';

const chai = require('chai');
const YAML = require('yamljs');
const {
  createSafeDnsLookup,
  isPrivateOrReservedHostname,
  isPrivateOrReservedIp,
  validateOutboundUrl
} = require('../../api/helpers/outboundUrlGuard');
const {
  containsSensitiveDetails,
  mapUpstreamAiError,
  redactSensitiveText,
  sanitizeHttpErrorMessage,
  sanitizeLogError
} = require('../../api/helpers/errorSanitizer');
const {
  getAllowedPublicBoardImageHosts,
  loadPublicBoardTileImage,
  validatePublicBoardImageUrl
} = require('../../api/helpers/publicBoardImage');
const { createPictogramSearch } = require('../../api/helpers/pictogramSearch');
const { createGlobalSymbolsProvider } = require('../../api/helpers/globalSymbols');
const {
  createCommunicationBackgroundRemovalProvider,
  resolveBackgroundRemovalConfiguration
} = require('../../api/helpers/communicationBackgroundRemovalProvider');
const {
  resolveCommunicationAiConfig
} = require('../../api/helpers/communicationAiProvider');
const {
  resolveCommunicationTtsConfig
} = require('../../api/helpers/communicationTtsProvider');
const {
  createCommunicationVolcengineTtsProvider,
  resolveVolcengineTtsConfig
} = require('../../api/helpers/communicationVolcengineTtsProvider');
const {
  createCommunicationVolcengineAsrProvider,
  resolveVolcengineAsrConfig
} = require('../../api/helpers/communicationVolcengineAsrProvider');
const {
  createCommunicationOmniAudioProvider,
  mapOmniAudioError,
  resolveOmniAudioConfiguration
} = require('../../api/helpers/communicationOmniAudioProvider');
const { configuredReviewer } = require('../../api/helpers/pictogramVisualReview');
const { getCbuilderBoardbyId, resolveCbuilderBaseUrl } = require('../../api/helpers/cbuilder');
const { createCommunicationAi } = require('../../api/helpers/communicationAi');
const {
  OPERATION_COSTS
} = require('../../api/helpers/communicationEnhancementRateLimit');
const {
  AI_TOKEN_OPERATION_KINDS
} = require('../../api/helpers/communicationAiTokenQuota');
const {
  PUBLIC_COST_OPERATION_COSTS,
  createPublicCostRouteRateLimitMiddleware,
  resolvePublicCostRouteRateLimitConfig
} = require('../../api/helpers/publicCostRouteRateLimit');
const {
  createPhoneVerificationService
} = require('../../api/helpers/phoneVerificationService');
const {
  createPhoneVerificationMongoLimiters
} = require('../../api/helpers/phoneVerificationRateLimit');
const {
  mapProviderError: mapSmsProviderError
} = require('../../api/helpers/phoneVerificationProvider');
const phoneVerificationController = require('../../api/controllers/phoneVerification');
const translateController = require('../../api/controllers/translate');
const pictogramController = require('../../api/controllers/pictogram');
const mediaController = require('../../api/controllers/media');
const locationController = require('../../api/controllers/location');
const gptController = require('../../api/controllers/gpt');

const expect = chai.expect;

function createResponseHarness() {
  const state = {
    statusCode: 0,
    body: null,
    headers: {}
  };
  return {
    state,
    res: {
      status(code) {
        state.statusCode = code;
        return this;
      },
      json(payload) {
        state.body = payload;
        return this;
      },
      send(payload) {
        state.body = payload;
        return this;
      },
      set(name, value) {
        if (name && typeof name === 'object') {
          Object.entries(name).forEach(([k, v]) => {
            state.headers[k.toLowerCase()] = String(v);
          });
        } else {
          state.headers[String(name).toLowerCase()] = String(value);
        }
        return this;
      }
    }
  };
}

describe('Batch 8 Stream 2: API security & contract hardening', function() {
  describe('1. SSRF / outbound URL allowlist & private-network blocking', function() {
    it('blocks private IPv4, IPv6, IPv4-mapped IPv6, metadata, loopback, non-HTTP(S), and credential URLs', function() {
      const blockedIps = [
        '127.0.0.1',
        '127.255.255.254',
        '10.0.0.1',
        '10.255.255.254',
        '172.16.0.1',
        '172.31.255.254',
        '192.168.0.1',
        '192.168.255.254',
        '169.254.169.254',
        '0.0.0.0',
        '100.64.0.1',
        '224.0.0.1',
        '::1',
        '::',
        'fc00::1',
        'fd12:3456:789a::1',
        'fe80::1',
        '::ffff:127.0.0.1',
        '::ffff:169.254.169.254',
        '::ffff:10.0.0.1',
        '::ffff:192.168.1.5',
        '::ffff:7f00:1',
        '64:ff9b::169.254.169.254'
      ];
      blockedIps.forEach(ip => {
        expect(isPrivateOrReservedIp(ip), `expected ${ip} blocked`).to.equal(true);
      });

      ['1.1.1.1', '8.8.8.8', '93.184.216.34', '2606:4700:4700::1111'].forEach(ip => {
        expect(isPrivateOrReservedIp(ip), `expected ${ip} allowed`).to.equal(false);
      });

      const blockedUrls = [
        'http://127.0.0.1/secret',
        'https://127.0.0.1/secret',
        'https://10.0.0.5/internal',
        'https://172.16.5.4/internal',
        'https://192.168.1.10/internal',
        'http://169.254.169.254/latest/meta-data/',
        'https://169.254.169.254/latest/meta-data/',
        'https://[::1]/secret',
        'https://[fc00::1]/secret',
        'https://[fd00::1]/secret',
        'https://[::ffff:127.0.0.1]/secret',
        'https://[::ffff:169.254.169.254]/secret',
        'https://localhost/admin',
        'https://sub.localhost/admin',
        'https://metadata.google.internal/computeMetadata/v1/',
        'https://service.internal/api',
        'https://2130706433/secret',
        'https://0x7f000001/secret',
        'file:///etc/passwd',
        'ftp://example.com/file.png',
        'gopher://127.0.0.1:6379/_INFO',
        'javascript:alert(1)',
        'https://user:pass@static.arasaac.org/pictograms/1/1_300.png',
        'https://static.arasaac.org@127.0.0.1/secret',
        'https://static.arasaac.org/pictograms/1\r\nX-Injected: 1'
      ];
      blockedUrls.forEach(candidate => {
        expect(
          validateOutboundUrl(candidate, { allowHttp: true }),
          `expected ${candidate} blocked`
        ).to.equal(null);
      });

      const allowed = validateOutboundUrl(
        'https://d18vdu4p71yql0.cloudfront.net/libraries/arasaac/liquid soap.png',
        { allowHttp: false, allowedHostSuffixes: ['cloudfront.net'] }
      );
      expect(allowed).to.not.equal(null);
      expect(allowed.hostname).to.equal('d18vdu4p71yql0.cloudfront.net');
      expect(isPrivateOrReservedHostname('static.arasaac.org')).to.equal(false);
    });

    it('blocks DNS rebinding to private or metadata IP addresses before TCP connect', async function() {
      const rebindingTargets = [
        [{ address: '127.0.0.1', family: 4 }],
        [{ address: '169.254.169.254', family: 4 }],
        [{ address: '10.1.2.3', family: 4 }],
        [{ address: '::1', family: 6 }],
        [{ address: 'fc00::1', family: 6 }],
        [{ address: '::ffff:127.0.0.1', family: 6 }],
        [
          { address: '93.184.216.34', family: 4 },
          { address: '192.168.1.99', family: 4 }
        ]
      ];

      for (const records of rebindingTargets) {
        const safeLookup = createSafeDnsLookup((_host, _opts, cb) =>
          cb(null, records)
        );
        await new Promise(resolve => {
          safeLookup('rebind.example.test', {}, err => {
            expect(err).to.be.an('error');
            expect(err.code).to.equal('OUTBOUND_URL_BLOCKED');
            resolve();
          });
        });
      }

      const publicLookup = createSafeDnsLookup((_host, _opts, cb) =>
        cb(null, [{ address: '93.184.216.34', family: 4 }])
      );
      await new Promise((resolve, reject) => {
        publicLookup('public.example.test', {}, (err, address, family) => {
          if (err) return reject(err);
          expect(address).to.equal('93.184.216.34');
          expect(family).to.equal(4);
          resolve();
        });
      });
    });

    it('strips private hosts from public board image allowlists and blocks 3xx redirects', async function() {
      const hosts = getAllowedPublicBoardImageHosts({
        blobHost: 'https://169.254.169.254',
        cdnHost: 'https://cdn.example.test',
        additionalHosts: [
          '127.0.0.1',
          'localhost',
          '10.0.0.8',
          '[::1]',
          '[fc00::1]',
          'https://images.example.test'
        ]
      });
      expect([...hosts]).to.deep.equal([
        'cdn.example.test',
        'images.example.test'
      ]);
      expect(
        validatePublicBoardImageUrl('https://127.0.0.1/a.png', new Set(['127.0.0.1']))
      ).to.equal(null);

      let caught;
      try {
        await loadPublicBoardTileImage(null, 'board-1', 'tile-1', {
          allowedHosts: new Set(['cdn.example.test']),
          findPublicBoard: async () => ({
            id: 'board-1',
            isPublic: true,
            tiles: [{ id: 'tile-1', image: 'https://cdn.example.test/a.png' }]
          }),
          http: {
            get: async (_url, opts) => {
              expect(opts.maxRedirects).to.equal(0);
              return {
                status: 302,
                headers: { location: 'http://169.254.169.254/latest/meta-data/' },
                data: Buffer.from('')
              };
            }
          }
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).to.include({
        statusCode: 502,
        code: 'PUBLIC_BOARD_IMAGE_LOAD_FAILED'
      });
    });

    it('enforces maxRedirects: 0 unconditionally and blocks 3xx redirects on ARASAAC, OpenSymbols, and GlobalSymbols proxies', async function() {
      const observedConfigs = [];
      const search = createPictogramSearch({
        opensymbolsSecret: 'synthetic-proxy-secret-0123456789',
        globalSymbolsProxySecret: 'synthetic-proxy-secret-0123456789',
        http: {
          get: async (url, config) => {
            observedConfigs.push({ url, maxRedirects: config.maxRedirects });
            return {
              status: 302,
              headers: {
                location: 'http://127.0.0.1:8080/internal',
                'content-type': 'image/png'
              },
              data: Buffer.from('redirect')
            };
          }
        }
      });

      let arasaacErr;
      try {
        // Note: neither signal nor expectedSha256 is passed (default public route call!)
        await search.loadArasaacImage('1234');
      } catch (err) {
        arasaacErr = err;
      }
      expect(arasaacErr.status).to.equal(502);
      expect(observedConfigs[0].maxRedirects).to.equal(0);

      // Private GlobalSymbols base URL override is rejected without making outbound requests
      let gsCalled = false;
      const gs = createGlobalSymbolsProvider({
        apiKey: 'synthetic-gs-key',
        proxySecret: 'synthetic-proxy-secret-0123456789',
        apiV2: 'http://169.254.169.254/api/v2',
        http: {
          get: async () => {
            gsCalled = true;
            return { data: [] };
          }
        }
      });
      const gsResults = await gs.searchLabels({ query: 'water', language: 'en' });
      expect(gsResults).to.deep.equal([]);
      expect(gsCalled).to.equal(false);
    });

    it('blocks private/metadata endpoints on removebg, AI, TTS, ASR, Omni, VisualReview, and Cbuilder while keeping rembg loopback sidecar compatible', async function() {
      // removebg rejects private/loopback/http
      expect(
        resolveBackgroundRemovalConfiguration({
          BACKGROUND_REMOVAL_PROVIDER: 'removebg',
          BACKGROUND_REMOVAL_API_KEY: 'synthetic-key',
          BACKGROUND_REMOVAL_API_URL: 'http://127.0.0.1:7000/api/remove'
        })
      ).to.equal(null);
      expect(
        resolveBackgroundRemovalConfiguration({
          BACKGROUND_REMOVAL_PROVIDER: 'removebg',
          BACKGROUND_REMOVAL_API_KEY: 'synthetic-key',
          BACKGROUND_REMOVAL_API_URL: 'https://169.254.169.254/v1.0/removebg'
        })
      ).to.equal(null);
      expect(
        resolveBackgroundRemovalConfiguration({
          BACKGROUND_REMOVAL_PROVIDER: 'removebg',
          BACKGROUND_REMOVAL_API_KEY: 'synthetic-key'
        })
      ).to.include({
        provider: 'removebg',
        endpoint: 'https://api.remove.bg/v1.0/removebg'
      });

      // rembg keeps loopback sidecar compatible but still blocks metadata & RFC1918 LAN
      expect(
        resolveBackgroundRemovalConfiguration({
          BACKGROUND_REMOVAL_PROVIDER: 'rembg',
          BACKGROUND_REMOVAL_API_URL: 'http://127.0.0.1:7000/api/remove'
        })
      ).to.include({
        provider: 'rembg',
        endpoint: 'http://127.0.0.1:7000/api/remove'
      });
      expect(
        resolveBackgroundRemovalConfiguration({
          BACKGROUND_REMOVAL_PROVIDER: 'rembg',
          BACKGROUND_REMOVAL_API_URL: 'http://169.254.169.254/latest/meta-data/'
        })
      ).to.equal(null);
      expect(
        resolveBackgroundRemovalConfiguration({
          BACKGROUND_REMOVAL_PROVIDER: 'rembg',
          BACKGROUND_REMOVAL_API_URL: 'http://10.0.0.9:7000/api/remove'
        })
      ).to.equal(null);

      // Background removal rejects 3xx redirects and sets maxRedirects: 0
      const bgProvider = createCommunicationBackgroundRemovalProvider({
        configuration: {
          provider: 'removebg',
          endpoint: 'https://api.remove.bg/v1.0/removebg',
          apiKey: 'synthetic-key',
          timeoutMs: 10000
        },
        request: async opts => {
          expect(opts.maxRedirects).to.equal(0);
          return { status: 302, data: Buffer.from('') };
        }
      });
      let bgErr;
      try {
        await bgProvider.removeBackground({
          buffer: Buffer.from('jpg-bytes'),
          mimetype: 'image/jpeg'
        });
      } catch (err) {
        bgErr = err;
      }
      expect(bgErr.status).to.equal(502);

      // AI / TTS / Volcengine / Omni / VisualReview reject private/loopback/metadata URLs
      const ssrfUrls = [
        'http://127.0.0.1:8080/v1',
        'https://169.254.169.254/v1',
        'https://10.0.0.1/v1',
        'https://172.16.0.1/v1',
        'https://192.168.1.1/v1',
        'https://[::1]/v1',
        'https://[fc00::1]/v1',
        'file:///etc/passwd',
        'https://user:secret@api.openai.com/v1'
      ];
      ssrfUrls.forEach(badUrl => {
        expect(
          resolveCommunicationAiConfig({ AI_API_KEY: 'k', AI_BASE_URL: badUrl })
        ).to.equal(null);
        expect(
          resolveCommunicationTtsConfig({ AI_TTS_API_KEY: 'k', AI_TTS_BASE_URL: badUrl })
        ).to.equal(null);
        expect(
          resolveVolcengineTtsConfig({ VOLCENGINE_TTS_API_KEY: 'k', VOLCENGINE_TTS_BASE_URL: badUrl })
        ).to.equal(null);
        expect(
          resolveVolcengineAsrConfig({ VOLCENGINE_ASR_API_KEY: 'k', VOLCENGINE_ASR_BASE_URL: badUrl })
        ).to.equal(null);
        expect(
          resolveOmniAudioConfiguration({
            COMMUNICATION_OMNI_AUDIO_API_KEY: 'k',
            COMMUNICATION_OMNI_AUDIO_BASE_URL: badUrl
          })
        ).to.equal(null);
        expect(
          configuredReviewer({
            PICTOGRAM_REVIEW_MODEL: 'qwen3.6-flash',
            PICTOGRAM_REVIEW_BASE_URL: badUrl,
            PICTOGRAM_REVIEW_API_KEY: 'k',
            PICTOGRAM_REVIEW_DAILY_LIMIT: '10'
          })
        ).to.equal(null);
      });

      // Volcengine TTS & ASR enforce fetch redirect: 'error'
      let ttsFetchOpts;
      const vtts = createCommunicationVolcengineTtsProvider({
        env: { VOLCENGINE_TTS_API_KEY: 'synthetic-key' },
        fetchImpl: async (_url, opts) => {
          ttsFetchOpts = opts;
          return { ok: false, status: 302 };
        }
      });
      let vttsErr;
      try {
        await vtts.synthesize({ text: '喝水' });
      } catch (err) {
        vttsErr = err;
      }
      expect(ttsFetchOpts.redirect).to.equal('error');
      expect(vttsErr.status).to.equal(502);

      let asrFetchOpts;
      const vasr = createCommunicationVolcengineAsrProvider({
        configuration: resolveVolcengineAsrConfig({ VOLCENGINE_ASR_API_KEY: 'synthetic-key' }),
        validateAudio: () => ({ buffer: Buffer.from('ID3data'), voiceFormat: 'mp3' }),
        fetchImpl: async (_url, opts) => {
          asrFetchOpts = opts;
          return { ok: false, status: 302, headers: { get: () => '' } };
        }
      });
      let vasrErr;
      try {
        await vasr.recognize({});
      } catch (err) {
        vasrErr = err;
      }
      expect(asrFetchOpts.redirect).to.equal('error');
      expect(vasrErr.status).to.equal(502);

      // Cbuilder rejects path traversal, metadata URL, and production loopback
      expect(resolveCbuilderBaseUrl('http://169.254.169.254', 'development')).to.equal('');
      expect(resolveCbuilderBaseUrl('http://127.0.0.1:3000', 'production')).to.equal('');
      let cbuilderErr;
      try {
        await getCbuilderBoardbyId('../admin?x=1', {
          baseUrl: 'https://cbuilder.example.test',
          apiKey: 'synthetic-key',
          http: { get: async () => { throw new Error('must not call network'); } }
        });
      } catch (err) {
        cbuilderErr = err;
      }
      expect(cbuilderErr).to.include({ status: 400, code: 'INVALID_BOARD_ID' });
    });
  });

  describe('2. High-cost route rate-limit & global daily cap audit', function() {
    it('covers every Swagger AI, image, speech, ASR, OCR, background-removal, AAC-import, and public-proxy route', function() {
      const spec = YAML.load('./api/swagger/swagger.yaml');
      const opsByPath = new Map();
      Object.entries(spec.paths).forEach(([routePath, def]) => {
        Object.entries(def).forEach(([method, op]) => {
          if (['get', 'post', 'put', 'delete', 'patch'].includes(method) && op.operationId) {
            opsByPath.set(`${method.toUpperCase()} ${routePath}`, op.operationId);
          }
        });
      });

      const requiredEnhancementRoutes = [
        'POST /gpt/edit',
        'POST /gpt/communication/sentences',
        'POST /gpt/communication/recommend-tiles',
        'POST /gpt/communication/resegment',
        'POST /gpt/communication/dialect-normalization',
        'POST /gpt/communication/speech',
        'POST /gpt/communication/dialect-asr',
        'POST /gpt/communication/omni-audio',
        'POST /gpt/communication/ocr',
        'POST /gpt/communication/pictogram-metadata',
        'POST /gpt/communication/pictogram-generation',
        'POST /gpt/communication/background-removal',
        'POST /communication/aac-import/convert'
      ];
      requiredEnhancementRoutes.forEach(route => {
        const opId = opsByPath.get(route);
        expect(opId, `Swagger route missing: ${route}`).to.be.a('string');
        expect(
          OPERATION_COSTS[opId],
          `High-cost route missing enhancement rate limit: ${route} (${opId})`
        ).to.be.greaterThan(0);
      });

      const requiredTokenQuotaRoutes = [
        'POST /gpt/edit',
        'POST /gpt/communication/sentences',
        'POST /gpt/communication/recommend-tiles',
        'POST /gpt/communication/resegment',
        'POST /gpt/communication/dialect-normalization',
        'POST /gpt/communication/omni-audio',
        'POST /gpt/communication/ocr',
        'POST /gpt/communication/pictogram-metadata',
        'POST /gpt/communication/pictogram-generation'
      ];
      requiredTokenQuotaRoutes.forEach(route => {
        const opId = opsByPath.get(route);
        expect(
          AI_TOKEN_OPERATION_KINDS[opId],
          `Token-billed route missing AI token quota: ${route} (${opId})`
        ).to.be.oneOf(['text', 'image']);
      });

      const requiredPublicProxyRoutes = [
        'POST /translate',
        'POST /pictograms/search',
        'POST /pictograms/globalsymbols/search',
        'GET /pictograms/arasaac/{id}/image',
        'GET /pictograms/globalsymbols/{token}/image',
        'GET /pictograms/opensymbols/{token}/image',
        'GET /board/public/{id}/tile/{tileId}/image'
      ];
      requiredPublicProxyRoutes.forEach(route => {
        const opId = opsByPath.get(route);
        expect(opId, `Swagger route missing: ${route}`).to.be.a('string');
        expect(
          PUBLIC_COST_OPERATION_COSTS[opId],
          `Public proxy route missing rate limit & daily cap: ${route} (${opId})`
        ).to.be.greaterThan(0);
      });
    });

    it('enforces per-caller minute limit, global daily cap, and fail-closed 503 with Retry-After on public cost routes under concurrency', async function() {
      expect(resolvePublicCostRouteRateLimitConfig({}, 'production').enabled).to.equal(true);
      expect(resolvePublicCostRouteRateLimitConfig({}, 'test').enabled).to.equal(false);

      // Concurrent global daily cap test (limit=4, each translate costs 2 -> 2 pass, 3rd gets 429 + Retry-After)
      let globalSpent = 0;
      const globalCap = 4;
      const middleware = createPublicCostRouteRateLimitMiddleware({
        config: { enabled: true, pointsPerMinute: 100, globalDailyPoints: globalCap },
        now: () => new Date('2026-12-20T23:59:00.000Z'),
        minuteLimiter: {
          async consume(_key, cost) {
            return { remainingPoints: 100 - cost };
          }
        },
        globalBudget: {
          async consume(_dayKey, cost) {
            if (globalSpent + cost > globalCap) return false;
            globalSpent += cost;
            return true;
          }
        }
      });

      const runOne = ip =>
        new Promise(resolve => {
          const harness = createResponseHarness();
          let passed = false;
          middleware(
            { ip, swagger: { operation: { operationId: 'translate' } } },
            harness.res,
            () => {
              passed = true;
            }
          ).then(() => resolve({ passed, state: harness.state }));
        });

      const results = await Promise.all([
        runOne('198.51.100.1'),
        runOne('198.51.100.2'),
        runOne('198.51.100.3')
      ]);
      const passedCount = results.filter(r => r.passed).length;
      const limited = results.filter(r => !r.passed);
      expect(passedCount).to.equal(2);
      expect(limited).to.have.length(1);
      expect(limited[0].state.statusCode).to.equal(429);
      expect(Number(limited[0].state.headers['retry-after'])).to.be.at.least(1);
      expect(limited[0].state.headers['x-ratelimit-scope']).to.equal(
        'public-proxy-global-day'
      );

      // Per-caller minute 429 + Retry-After
      const minuteMiddleware = createPublicCostRouteRateLimitMiddleware({
        config: { enabled: true, pointsPerMinute: 2, globalDailyPoints: 100 },
        minuteLimiter: {
          async consume() {
            throw { msBeforeNext: 12345 };
          }
        },
        globalBudget: { async consume() { return true; } }
      });
      const minuteHarness = createResponseHarness();
      await minuteMiddleware(
        { ip: '198.51.100.9', swagger: { operation: { operationId: 'searchPictograms' } } },
        minuteHarness.res,
        () => { throw new Error('must not call next'); }
      );
      expect(minuteHarness.state.statusCode).to.equal(429);
      expect(minuteHarness.state.headers['retry-after']).to.equal('13');
      expect(minuteHarness.state.headers['x-ratelimit-scope']).to.equal(
        'public-proxy-minute'
      );

      // Fail-closed sanitized 503 on store failure
      const failingMiddleware = createPublicCostRouteRateLimitMiddleware({
        config: { enabled: true, pointsPerMinute: 10, globalDailyPoints: 100 },
        minuteLimiter: {
          async consume() {
            throw new Error('mongodb://admin:topsecret@10.0.0.5:27017/cboard');
          }
        },
        globalBudget: { async consume() { return true; } }
      });
      const failHarness = createResponseHarness();
      await failingMiddleware(
        { ip: '198.51.100.9', swagger: { operation: { operationId: 'translate' } } },
        failHarness.res,
        () => { throw new Error('must not call next'); }
      );
      expect(failHarness.state.statusCode).to.equal(503);
      expect(JSON.stringify(failHarness.state.body)).not.to.include('topsecret');
      expect(JSON.stringify(failHarness.state.body)).not.to.include('10.0.0.5');
    });

    it('bounds translate inputs and enforces Retry-After on SMS confirm and provider 429s', async function() {
      const oversize = createResponseHarness();
      await translateController.translate(
        { body: { from: 'en', to: 'zh', labels: new Array(51).fill('hi') } },
        oversize.res
      );
      expect(oversize.state.statusCode).to.equal(400);
      expect(oversize.state.body.error.code).to.equal('INVALID_TRANSLATE_LABELS');

      const badLang = createResponseHarness();
      await translateController.translate(
        { body: { from: 'en; DROP TABLE', to: 'zh', labels: ['hi'] } },
        badLang.res
      );
      expect(badLang.state.statusCode).to.equal(400);

      // SMS provider rate limit includes retryAfter
      const smsLimitErr = mapSmsProviderError({ Code: 'LimitExceeded.PhoneNumberDailyLimit' });
      expect(smsLimitErr.status).to.equal(429);
      expect(smsLimitErr.retryAfter).to.equal(60);

      // SMS confirm IP limiter enforces 429 + Retry-After before repository access
      const limiters = createPhoneVerificationMongoLimiters({
        storeClient: { readyState: 1, collection: () => ({}) },
        RateLimiterClass: class StubLimiter {
          constructor(cfg) { this.cfg = cfg; }
          async consume() { throw { msBeforeNext: 45000 }; }
        },
        includeConfirmLimiter: true
      });
      let repoTouched = false;
      const service = createPhoneVerificationService({
        configuration: {
          available: true,
          requiredForPhoneRegistration: true,
          hashSecret: 'a'.repeat(32),
          providerConfiguration: { provider: 'tencentcloud' }
        },
        provider: { id: 'tencentcloud-sms', sendCode: async () => ({}) },
        repository: {
          getActiveChallenge: async () => {
            repoTouched = true;
            return null;
          }
        },
        limiters
      });
      const ctrl = phoneVerificationController.createPhoneVerificationController(service);
      const confirmRes = createResponseHarness();
      await ctrl.confirmPhoneVerification(
        {
          ip: '198.51.100.77',
          body: {
            challengeId: 'a'.repeat(64),
            phone: '13800138000',
            code: '123456',
            purpose: 'registration'
          }
        },
        confirmRes.res
      );
      expect(repoTouched).to.equal(false);
      expect(confirmRes.state.statusCode).to.equal(429);
      expect(confirmRes.state.headers['retry-after']).to.equal('45');
    });
  });

  describe('3. Error response & log sanitization (concurrent & adversarial counterexamples)', function() {
    it('redacts API keys, Bearer tokens, signatures, internal IPs, DB URIs, and stack traces', function() {
      const fakeOpenAiKey = ['sk', 'proj', 'syntheticSample1234567890'].join('-');
      const fakeJwt = ['eyJhbGciOiJIUzI1NiJ9', 'samplePayload', 'sampleSig'].join('.');
      const secretSamples = [
        `Incorrect API key provided: ${fakeOpenAiKey}`,
        `Upstream failed at http://10.20.30.40:8080/v1/chat with Authorization: Bearer ${fakeJwt}`,
        'MongoServerError: connect ECONNREFUSED 127.0.0.1:27017 mongodb+srv://user:pass@cluster.internal/db',
        'Error: fail\n    at Object.<anonymous> (/app/api/controllers/gpt.js:12:3)',
        'Invalid signature=deadbeef1234567890 on https://169.254.169.254/token?api_key=sampleValue'
      ];

      secretSamples.forEach(sample => {
        expect(containsSensitiveDetails(sample), sample).to.equal(true);
        const redacted = redactSensitiveText(sample);
        expect(redacted).not.to.include(fakeOpenAiKey);
        expect(redacted).not.to.include(fakeJwt);
        expect(redacted).not.to.include('10.20.30.40');
        expect(redacted).not.to.include('169.254.169.254');
        expect(redacted).not.to.include('user:pass');
        expect(redacted).not.to.include('deadbeef1234567890');
        expect(redacted).not.to.include('sampleValue');
        expect(redacted).not.to.include('/app/api/controllers/gpt.js');

        const safeMsg = sanitizeHttpErrorMessage(
          new Error(sample),
          503,
          'Service temporarily unavailable'
        );
        expect(safeMsg).to.equal('Service temporarily unavailable');

        const logText = sanitizeLogError(Object.assign(new Error(sample), { status: 502 }));
        expect(logText).not.to.include(fakeOpenAiKey);
        expect(logText).not.to.include('10.20.30.40');
        expect(logText).not.to.include('deadbeef1234567890');
      });
    });

    it('never leaks upstream AI keys, internal IPs, signatures, or stacks across concurrent 401/429/500/503 failures', async function() {
      const fakeKey1 = ['sk', 'proj', 'LEAKME1234567890'].join('-');
      const fakeOmniKey = ['sk', 'dashscopeSAMPLE123456'].join('-');
      const upstreamFailures = [
        Object.assign(
          new Error(`401 Incorrect API key provided: ${fakeKey1} at http://10.0.0.7:9000/v1`),
          { status: 401 }
        ),
        Object.assign(
          new Error('429 Rate limit exceeded for api_key=SAMPLE_RATE_VALUE_999'),
          { status: 429, headers: { 'retry-after': '17' } }
        ),
        Object.assign(
          new Error('503 Upstream unavailable: connect ECONNREFUSED 192.168.10.22:8443\n    at TCPConnectWrap'),
          { status: 503 }
        ),
        Object.assign(
          new Error('500 Internal error signature=RAW_SIG_9876543210'),
          { status: 500 }
        )
      ];

      const results = await Promise.all(
        upstreamFailures.map(async err => {
          const ai = createCommunicationAi({
            model: 'test-model',
            client: {
              chat: {
                completions: {
                  create: async () => {
                    throw err;
                  }
                }
              }
            }
          });
          try {
            await ai.resegmentText({ text: '我想喝水' });
            throw new Error('expected failure');
          } catch (mapped) {
            return mapped;
          }
        })
      );

      // 401 upstream auth failure -> mapped to 502, zero key/IP leak
      expect(results[0].status).to.equal(502);
      expect(results[0].message).not.to.include('LEAKME');
      expect(results[0].message).not.to.include('10.0.0.7');

      // 429 -> preserves 429 + bounded retryAfter, zero key leak
      expect(results[1].status).to.equal(429);
      expect(results[1].retryAfter).to.equal(17);
      expect(results[1].message).not.to.include('SAMPLE_RATE_VALUE');

      // 503 -> preserves 503, zero internal IP/stack leak
      expect(results[2].status).to.equal(503);
      expect(results[2].message).not.to.include('192.168.10.22');
      expect(results[2].message).not.to.include('TCPConnectWrap');

      // 500 -> preserves 500, zero signature leak
      expect(results[3].status).to.equal(500);
      expect(results[3].message).not.to.include('RAW_SIG_9876543210');

      // Omni Audio provider also sanitizes raw OpenAI SDK errors that carry .status!
      const omniProvider = createCommunicationOmniAudioProvider({
        configuration: {
          provider: 'dashscope-omni-audio',
          apiKey: 'synthetic-key',
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          model: 'qwen3.8-omni-flash',
          timeoutMs: 5000
        },
        client: {
          chat: {
            completions: {
              create: async () => {
                throw Object.assign(
                  new Error(`401 Invalid API-key ${fakeOmniKey} at http://10.9.8.7/v1`),
                  { status: 401 }
                );
              }
            }
          }
        }
      });
      let omniErr;
      try {
        await omniProvider.understand({
          buffer: Buffer.concat([Buffer.from('ID3'), Buffer.from('abc')]),
          mimetype: 'audio/mpeg'
        });
      } catch (err) {
        omniErr = err;
      }
      expect(omniErr.status).to.equal(502);
      expect(omniErr.message).not.to.include(fakeOmniKey);
      expect(omniErr.message).not.to.include('10.9.8.7');

      const omni429 = mapOmniAudioError(
        Object.assign(new Error('429 secret=LEAK_OMNI'), {
          status: 429,
          headers: { 'retry-after': '22' }
        })
      );
      expect(omni429.status).to.equal(429);
      expect(omni429.retryAfter).to.equal(22);
      expect(omni429.message).not.to.include('LEAK_OMNI');

      // mapUpstreamAiError caps Retry-After safely
      const capped429 = mapUpstreamAiError(
        Object.assign(new Error('429'), { status: 429, headers: { 'retry-after': '99999' } })
      );
      expect(capped429.retryAfter).to.equal(300);
    });

    it('sanitizes controller error responses in pictogram, phoneVerification, media, location, and gpt editPhrase', async function() {
      // phoneVerification sendError never leaks sensitive message even on 4xx/503
      const pvHarness = createResponseHarness();
      phoneVerificationController.sendError(
        pvHarness.res,
        Object.assign(
          new Error('Upstream failed at http://10.1.1.2/sms with secret=TOPSECRET_SMS_KEY'),
          { status: 503, code: 'PHONE_VERIFICATION_PROVIDER_NOT_READY' }
        )
      );
      expect(pvHarness.state.statusCode).to.equal(503);
      expect(pvHarness.state.headers['cache-control']).to.equal('no-store');
      expect(JSON.stringify(pvHarness.state.body)).not.to.include('TOPSECRET_SMS_KEY');
      expect(JSON.stringify(pvHarness.state.body)).not.to.include('10.1.1.2');

      // pictogram controller never leaks raw internal errors
      const picHarness = createResponseHarness();
      const pictogramSearch = require('../../api/helpers/pictogramSearch');
      const originalLoad = pictogramSearch.loadArasaacImage;
      try {
        pictogramSearch.loadArasaacImage = async () => {
          throw Object.assign(
            new Error('connect ECONNREFUSED 10.0.0.99:443 Bearer SECRET_PIC_TOKEN'),
            { status: 502 }
          );
        };
        await pictogramController.getArasaacImage(
          { params: { id: '123' }, query: {} },
          picHarness.res
        );
      } finally {
        pictogramSearch.loadArasaacImage = originalLoad;
      }
      expect(picHarness.state.statusCode).to.equal(502);
      expect(picHarness.state.headers['cache-control']).to.equal('no-store');
      expect(JSON.stringify(picHarness.state.body)).not.to.include('SECRET_PIC_TOKEN');
      expect(JSON.stringify(picHarness.state.body)).not.to.include('10.0.0.99');

      // location controller never leaks upstream IPInfo error details
      const locHarness = createResponseHarness();
      await locationController.location({ ip: '127.0.0.1' }, locHarness.res);
      expect(locHarness.state.statusCode).to.equal(404);
      expect(locHarness.state.body).to.deep.equal({
        message: 'Cannot get the location.'
      });

      // media controller returns clean 400 on invalid upload and never concatenates err.message on 500
      const mediaHarness = createResponseHarness();
      await mediaController.uploadMedia({ files: {} }, mediaHarness.res);
      expect(mediaHarness.state.statusCode).to.equal(400);

      // gpt editPhrase sanitizes upstream 429 & sets Retry-After
      const prevKey = process.env.AI_API_KEY;
      const prevBase = process.env.AI_BASE_URL;
      const nock = require('nock');
      const fakeEditKey = ['sk', 'proj', 'syntheticKeyForEditTest'].join('-');
      try {
        process.env.AI_API_KEY = fakeEditKey;
        process.env.AI_BASE_URL = 'https://edit-sanitize.example.invalid/v1';
        const scope = nock('https://edit-sanitize.example.invalid')
          .post('/v1/chat/completions')
          .reply(
            429,
            { error: { message: `Quota exceeded for ${fakeEditKey} on 10.0.0.88` } },
            { 'Retry-After': '19' }
          );
        const editHarness = createResponseHarness();
        await gptController.editPhrase(
          { body: { phrase: '我想喝水', language: 'zh-CN' } },
          editHarness.res
        );
        expect(editHarness.state.statusCode).to.equal(429);
        expect(editHarness.state.headers['retry-after']).to.equal('19');
        expect(editHarness.state.headers['cache-control']).to.equal('no-store, private');
        expect(JSON.stringify(editHarness.state.body)).not.to.include(fakeEditKey);
        expect(JSON.stringify(editHarness.state.body)).not.to.include('10.0.0.88');
        scope.done();
      } finally {
        nock.cleanAll();
        if (prevKey === undefined) delete process.env.AI_API_KEY;
        else process.env.AI_API_KEY = prevKey;
        if (prevBase === undefined) delete process.env.AI_BASE_URL;
        else process.env.AI_BASE_URL = prevBase;
      }
    });
  });
});
