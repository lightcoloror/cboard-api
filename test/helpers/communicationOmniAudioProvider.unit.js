'use strict';

const assert = require('assert');
const { isSafeClientError, markSafeClientError } = require('../../api/helpers/errorSanitizer');
const {
  DEFAULT_OMNI_AUDIO_MODEL,
  DEFAULT_OMNI_AUDIO_TIMEOUT_MS,
  createCommunicationOmniAudioProvider,
  mapOmniAudioError,
  parseOmniAudioResponse,
  resolveOmniAudioConfiguration,
  validateOmniAudioFile
} = require('../../api/helpers/communicationOmniAudioProvider');

function makeFakeMp3Buffer() {
  return Buffer.concat([Buffer.from('ID3', 'ascii'), Buffer.alloc(64, 0x11)]);
}

async function* makeChunkStream(chunks, usage) {
  for (const content of chunks) {
    yield { choices: [{ delta: { content } }] };
  }
  if (usage) {
    yield { choices: [], usage };
  }
}

describe('communicationOmniAudioProvider', () => {
  it('stays disabled unless explicitly opted in via env', () => {
    assert.strictEqual(resolveOmniAudioConfiguration({}), null);
    assert.strictEqual(
      resolveOmniAudioConfiguration({ DASHSCOPE_API_KEY: 'sk-test' }),
      null
    );
    const enabled = resolveOmniAudioConfiguration({
      COMMUNICATION_OMNI_AUDIO_ENABLED: 'true',
      DASHSCOPE_API_KEY: 'sk-test'
    });
    assert.ok(enabled);
    assert.strictEqual(enabled.model, DEFAULT_OMNI_AUDIO_MODEL);
    assert.strictEqual(enabled.timeoutMs, DEFAULT_OMNI_AUDIO_TIMEOUT_MS);
  });

  it('sends enable_thinking=false and modalities=[text] with audio and context', async () => {
    let capturedPayload = null;
    const fakeClient = {
      chat: {
        completions: {
          async create(payload) {
            capturedPayload = payload;
            return makeChunkStream([
              '{"transcript":"还是有点，麻烦帮我叫一下医生。",',
              '"intent":"仍然头痛，请求叫医生",',
              '"concepts":["头痛","请叫医生"],',
              '"polarity":"affirmative",',
              '"has_negation":false,',
              '"need_clarify":false}'
            ]);
          }
        }
      }
    };

    const provider = createCommunicationOmniAudioProvider({
      env: {
        COMMUNICATION_OMNI_AUDIO_API_KEY: 'sk-omni-test',
        COMMUNICATION_OMNI_AUDIO_TIMEOUT_MS: '8000'
      },
      client: fakeClient
    });

    const result = await provider.understand(
      { buffer: makeFakeMp3Buffer(), mimetype: 'audio/mpeg' },
      {
        context: JSON.stringify(['护士：头还痛不痛？']),
        pictogramVocabulary: JSON.stringify(['头痛', '请叫医生', '不要'])
      }
    );

    assert.strictEqual(capturedPayload.model, 'qwen3.8-omni-flash');
    assert.deepStrictEqual(capturedPayload.modalities, ['text']);
    assert.strictEqual(capturedPayload.enable_thinking, false);
    assert.strictEqual(capturedPayload.stream, true);
    assert.deepStrictEqual(capturedPayload.stream_options, { include_usage: true });
    assert.strictEqual(
      capturedPayload.messages[1].content[0].input_audio.format,
      'mp3'
    );
    assert.ok(capturedPayload.messages[1].content[1].text.includes('头还痛不痛'));
    assert.deepStrictEqual(result.concepts, ['头痛', '请叫医生']);
    assert.strictEqual(result.polarity, 'affirmative');
    assert.strictEqual(result.hasNegation, false);
    assert.strictEqual(result.audioStored, false);
    assert.strictEqual(result.providerProcessing, true);
  });

  it('validates audio mime/signature and rejects invalid files', () => {
    assert.throws(() => validateOmniAudioFile(null), err => err.status === 400);
    assert.throws(
      () =>
        validateOmniAudioFile({
          buffer: Buffer.from('not-an-mp3'),
          mimetype: 'audio/mpeg'
        }),
      err => err.status === 415
    );
  });

  it('parses mixed polarity and infers hasNegation safely', () => {
    const parsed = parseOmniAudioResponse(
      '{"transcript":"我不舒服，不要吃饭","intent":"不适拒食","concepts":["我不舒服","不要","吃饭"],"polarity":"mixed","need_clarify":false}',
      'qwen3.8-omni-flash'
    );
    assert.strictEqual(parsed.polarity, 'mixed');
    assert.strictEqual(parsed.hasNegation, true);
  });

  it('does not misclassify Cantonese polite phrases (唔好意思/唔该) as negation while preserving real negation', () => {
    for (const payload of [
      {
        transcript: '唔好意思，帮我开窗',
        intent: '请帮我开窗',
        concepts: ['开窗'],
        polarity: 'affirmative',
        has_negation: false,
        need_clarify: false
      },
      {
        transcript: '唔该帮我拿杯温水',
        intent: '请帮我拿杯温水',
        concepts: ['温水'],
        polarity: 'affirmative',
        has_negation: false,
        need_clarify: false
      },
      {
        transcript: '唔該你幫我開窗',
        intent: '请你帮我开窗',
        concepts: ['请你', '开窗'],
        polarity: 'affirmative',
        has_negation: false,
        need_clarify: false
      }
    ]) {
      const parsed = parseOmniAudioResponse(
        JSON.stringify(payload),
        'qwen3.8-omni-flash'
      );
      assert.strictEqual(parsed.hasNegation, false, payload.transcript);
      assert.strictEqual(parsed.guardStatus, undefined, payload.transcript);
      assert.deepStrictEqual(parsed.concepts, payload.concepts, payload.transcript);
    }

    const politeWithNegation = parseOmniAudioResponse(
      JSON.stringify({
        transcript: '唔好意思，我不要吃饭',
        intent: '我不要吃饭',
        concepts: ['不要', '吃饭'],
        polarity: 'negative',
        has_negation: false,
        need_clarify: false
      }),
      'qwen3.8-omni-flash'
    );
    assert.strictEqual(politeWithNegation.hasNegation, true);

    const realProhibition = parseOmniAudioResponse(
      JSON.stringify({
        transcript: '唔好开窗',
        intent: '不要开窗',
        concepts: ['不要', '开窗'],
        polarity: 'negative',
        has_negation: false,
        need_clarify: false
      }),
      'qwen3.8-omni-flash'
    );
    assert.strictEqual(realProhibition.hasNegation, true);
  });

  it('maps timeout aborts to 504 OMNI_AUDIO_TIMEOUT', async () => {
    const fakeClient = {
      chat: {
        completions: {
          async create() {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            throw err;
          }
        }
      }
    };
    const provider = createCommunicationOmniAudioProvider({
      env: { COMMUNICATION_OMNI_AUDIO_API_KEY: 'sk-omni-test' },
      client: fakeClient
    });
    await assert.rejects(
      () =>
        provider.understand({
          buffer: makeFakeMp3Buffer(),
          mimetype: 'audio/mpeg'
        }),
      err => err.status === 504 && err.code === 'OMNI_AUDIO_TIMEOUT'
    );
  });

  it('enforces validateOutboundUrl SSRF guards on base URL configuration', () => {
    const validConfig = resolveOmniAudioConfiguration({
      COMMUNICATION_OMNI_AUDIO_API_KEY: 'test-omni-key',
      COMMUNICATION_OMNI_AUDIO_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1/'
    });
    assert.ok(validConfig);
    assert.strictEqual(
      validConfig.baseUrl,
      'https://dashscope.aliyuncs.com/compatible-mode/v1'
    );

    for (const blockedUrl of [
      'http://dashscope.aliyuncs.com/compatible-mode/v1',
      'https://127.0.0.1:8080/v1',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.1/v1',
      'https://192.168.1.10/v1',
      'https://localhost/v1'
    ]) {
      assert.strictEqual(
        resolveOmniAudioConfiguration({
          COMMUNICATION_OMNI_AUDIO_API_KEY: 'test-omni-key',
          COMMUNICATION_OMNI_AUDIO_BASE_URL: blockedUrl,
          NODE_ENV: 'test'
        }),
        null,
        `expected blocked base URL: ${blockedUrl}`
      );
    }

    const loopbackAllowed = resolveOmniAudioConfiguration({
      COMMUNICATION_OMNI_AUDIO_API_KEY: 'test-omni-key',
      COMMUNICATION_OMNI_AUDIO_BASE_URL: 'http://127.0.0.1:8080/v1/',
      OUTBOUND_ALLOW_LOOPBACK_PROVIDERS: 'true',
      NODE_ENV: 'test'
    });
    assert.ok(loopbackAllowed);
    assert.strictEqual(loopbackAllowed.baseUrl, 'http://127.0.0.1:8080/v1');

    assert.strictEqual(
      resolveOmniAudioConfiguration({
        COMMUNICATION_OMNI_AUDIO_API_KEY: 'test-omni-key',
        COMMUNICATION_OMNI_AUDIO_BASE_URL: 'http://127.0.0.1:8080/v1',
        OUTBOUND_ALLOW_LOOPBACK_PROVIDERS: 'true',
        NODE_ENV: 'production'
      }),
      null
    );
  });

  it('maps 429 retryAfter, 503 OMNI_UNAVAILABLE, preserves safe errors, and hides raw 5xx details', async () => {
    const rateLimited = mapOmniAudioError({
      status: 429,
      headers: { 'retry-after': '17' },
      message: 'internal quota detail'
    });
    assert.strictEqual(rateLimited.status, 429);
    assert.strictEqual(rateLimited.retryAfter, 17);
    assert.strictEqual(isSafeClientError(rateLimited), true);

    const rateLimitedDefault = mapOmniAudioError({ status: 429 });
    assert.strictEqual(rateLimitedDefault.status, 429);
    assert.strictEqual(rateLimitedDefault.retryAfter, 30);

    const unavailable = mapOmniAudioError({ status: 503, message: 'down' });
    assert.strictEqual(unavailable.status, 503);
    assert.strictEqual(unavailable.code, 'OMNI_UNAVAILABLE');
    assert.strictEqual(isSafeClientError(unavailable), true);

    const safeOriginal = markSafeClientError(
      Object.assign(new Error('safe msg'), { status: 400, code: 'CUSTOM_SAFE' })
    );
    assert.strictEqual(mapOmniAudioError(safeOriginal), safeOriginal);

    const generic = mapOmniAudioError({ status: 500, message: 'secret backend trace' });
    assert.strictEqual(generic.status, 502);
    assert.strictEqual(isSafeClientError(generic), true);
    assert.ok(!generic.message.includes('secret backend trace'));

    const provider = createCommunicationOmniAudioProvider({
      env: { COMMUNICATION_OMNI_AUDIO_API_KEY: 'test-omni-key' },
      client: {
        chat: {
          completions: {
            async create() {
              const err = new Error('upstream unavailable');
              err.status = 503;
              throw err;
            }
          }
        }
      }
    });
    await assert.rejects(
      () => provider.understand({ buffer: makeFakeMp3Buffer(), mimetype: 'audio/mpeg' }),
      err => err.status === 503 && err.code === 'OMNI_UNAVAILABLE'
    );
  });

  it('invokes metering.beforeProvider before request and awaits metering.onUsage with streamed usage', async () => {
    const events = [];
    const expectedUsage = { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 };
    const provider = createCommunicationOmniAudioProvider({
      env: { COMMUNICATION_OMNI_AUDIO_API_KEY: 'test-omni-key' },
      client: {
        chat: {
          completions: {
            async create() {
              events.push('provider');
              return makeChunkStream(
                [
                  '{"transcript":"我想喝水","intent":"请求喝水","concepts":["喝水"],"polarity":"affirmative","has_negation":false,"need_clarify":false}'
                ],
                expectedUsage
              );
            }
          }
        }
      }
    });

    const result = await provider.understand(
      { buffer: makeFakeMp3Buffer(), mimetype: 'audio/mpeg' },
      {},
      {
        beforeProvider() {
          events.push('beforeProvider');
        },
        async onUsage(usage) {
          events.push(['onUsage', usage]);
        }
      }
    );
    assert.strictEqual(result.transcript, '我想喝水');
    assert.deepStrictEqual(events, [
      'beforeProvider',
      'provider',
      ['onUsage', expectedUsage]
    ]);

    const failureEvents = [];
    const failingProvider = createCommunicationOmniAudioProvider({
      env: { COMMUNICATION_OMNI_AUDIO_API_KEY: 'test-omni-key' },
      client: {
        chat: {
          completions: {
            async create() {
              failureEvents.push('provider');
              const err = new Error('rate limited');
              err.status = 429;
              err.headers = { 'retry-after': '12' };
              throw err;
            }
          }
        }
      }
    });
    await assert.rejects(
      () =>
        failingProvider.understand(
          { buffer: makeFakeMp3Buffer(), mimetype: 'audio/mpeg' },
          {},
          {
            beforeProvider() {
              failureEvents.push('beforeProvider');
            },
            async onUsage() {
              failureEvents.push('onUsage');
            }
          }
        ),
      err => err.status === 429 && err.retryAfter === 12
    );
    assert.deepStrictEqual(failureEvents, ['beforeProvider', 'provider']);
  });
});
