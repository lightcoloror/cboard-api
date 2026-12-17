'use strict';

const assert = require('assert').strict;
const express = require('express');
const request = require('supertest');
const nock = require('nock');
const swaggerTools = require('swagger-tools');
const YAML = require('yamljs');
const controller = require('../../api/controllers/gpt');
const { parseOmniAudioResponse } = require('../../api/helpers/communicationOmniAudioProvider');

function makeFakeWebmBuffer() {
  return Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
    Buffer.alloc(64, 0x22)
  ]);
}

describe('Omni Audio HTTP route (real swagger-tools + validator + router)', function() {
  this.timeout(10000);
  let app;
  const origin = 'https://omni-audio-http.example.invalid';
  const envKeys = [
    'COMMUNICATION_OMNI_AUDIO_ENABLED',
    'COMMUNICATION_OMNI_AUDIO_API_KEY',
    'COMMUNICATION_OMNI_AUDIO_BASE_URL',
    'COMMUNICATION_OMNI_AUDIO_MODEL',
    'COMMUNICATION_OMNI_AUDIO_TIMEOUT_MS'
  ];
  const saved = {};

  before(function(done) {
    envKeys.forEach(k => {
      saved[k] = process.env[k];
    });
    process.env.COMMUNICATION_OMNI_AUDIO_API_KEY = 'synthetic-omni-key';
    process.env.COMMUNICATION_OMNI_AUDIO_BASE_URL = `${origin}/v1`;
    process.env.COMMUNICATION_OMNI_AUDIO_MODEL = 'qwen3.8-omni-flash';
    process.env.COMMUNICATION_OMNI_AUDIO_TIMEOUT_MS = '8000';

    nock.disableNetConnect();
    nock.enableNetConnect('127.0.0.1');

    app = express();
    swaggerTools.initializeMiddleware(
      YAML.load('./api/swagger/swagger.yaml'),
      middleware => {
        app.use(middleware.swaggerMetadata());
        app.use((req, res, next) => {
          req.user = { id: 'synthetic-user' };
          next();
        });
        app.use(middleware.swaggerValidator());
        app.use(
          middleware.swaggerRouter({
            controllers: './api/controllers'
          })
        );
        app.use((error, req, res, next) => {
          if (!error) return next();
          return res
            .status(error.status || 400)
            .json({ error: { message: error.message } });
        });
        done();
      }
    );
  });

  after(function() {
    nock.cleanAll();
    nock.enableNetConnect();
    envKeys.forEach(k => {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    });
  });

  it('accepts multipart webm audio + context + vocabulary through swaggerValidator and returns 200 JSON', async function() {
    const sseBody = [
      'data: ' +
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion.chunk',
          choices: [
            {
              index: 0,
              delta: {
                content: JSON.stringify({
                  transcript: '我不舒服，不要吃饭，帮我倒杯热水。',
                  intent: '表达身体不适并拒绝吃饭，请求热水',
                  concepts: ['我不舒服', '不要', '吃饭', '热水'],
                  polarity: 'mixed',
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

    let capturedBody = null;
    const scope = nock(origin)
      .post('/v1/chat/completions', body => {
        capturedBody = body;
        return true;
      })
      .reply(200, sseBody, { 'Content-Type': 'text/event-stream' });

    const res = await request(app)
      .post('/gpt/communication/omni-audio')
      .attach('audio', makeFakeWebmBuffer(), {
        filename: 'utterance.webm',
        contentType: 'audio/webm'
      })
      .field('context', JSON.stringify(['家属：想吃点什么？']))
      .field(
        'pictogramVocabulary',
        JSON.stringify(['我不舒服', '不要', '吃饭', '热水'])
      );

    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(scope.isDone());
    assert.equal(capturedBody.model, 'qwen3.8-omni-flash');
    assert.equal(capturedBody.enable_thinking, false);
    assert.deepEqual(capturedBody.modalities, ['text']);
    assert.equal(
      capturedBody.messages[1].content[0].input_audio.format,
      'webm'
    );
    assert.deepEqual(res.body.concepts, []);
    assert.equal(res.body.intent, res.body.transcript);
    assert.equal(res.body.guardStatus, 'blocked_reverted');
    assert.ok(res.body.violations.includes('NEGATION_SCOPE_CHANGED'));
    assert.equal(res.body.needClarify, true);
    assert.equal(res.body.polarity, 'mixed');
    assert.equal(res.body.hasNegation, true);
    assert.equal(res.body.audioStored, false);
    assert.equal(res.body.providerProcessing, true);
    assert.match(String(res.headers['cache-control'] || ''), /no-store/i);
  });

  it('independently blocks a changed intent or a changed concept sequence', () => {
    for (const changes of [{ intent: '继续服用阿司匹林' }, { concepts: ['服用', '阿司匹林'] }]) {
      const result = parseOmniAudioResponse(JSON.stringify({
        transcript: '停止服用阿司匹林',
        intent: '停止服用阿司匹林',
        concepts: ['停止', '服用', '阿司匹林'],
        has_negation: false,
        ...changes
      }), 'fixture');
      assert.equal(result.hasNegation, true);
      assert.equal(result.guardStatus, 'blocked_reverted');
      assert.equal(result.intent, result.transcript);
      assert.deepEqual(result.concepts, []);
      assert.ok(result.violations.includes('MEDICATION_SPAN_CHANGED'));
    }
  });

  it('treats transcript negation as true even when the model denies it and the text is preserved', () => {
    const result = parseOmniAudioResponse(JSON.stringify({
      transcript: '不要喝水',
      intent: '不要喝水',
      concepts: ['不要', '喝水'],
      polarity: 'negative',
      has_negation: false
    }), 'fixture');
    assert.equal(result.hasNegation, true);
    assert.equal(result.guardStatus, undefined);
    assert.deepEqual(result.concepts, ['不要', '喝水']);
  });

  it('rejects unsupported audio signature with 415', async function() {
    const res = await request(app)
      .post('/gpt/communication/omni-audio')
      .attach('audio', Buffer.from('plain text not audio'), {
        filename: 'bad.webm',
        contentType: 'audio/webm'
      });

    assert.equal(res.status, 415);
  });

  it('returns 503 when omni audio is not configured', async function() {
    const prevKey = process.env.COMMUNICATION_OMNI_AUDIO_API_KEY;
    const prevEnabled = process.env.COMMUNICATION_OMNI_AUDIO_ENABLED;
    delete process.env.COMMUNICATION_OMNI_AUDIO_API_KEY;
    delete process.env.COMMUNICATION_OMNI_AUDIO_ENABLED;

    try {
      const res = await request(app)
        .post('/gpt/communication/omni-audio')
        .attach('audio', makeFakeWebmBuffer(), {
          filename: 'utterance.webm',
          contentType: 'audio/webm'
        });
      assert.equal(res.status, 503);
    } finally {
      process.env.COMMUNICATION_OMNI_AUDIO_API_KEY = prevKey;
      if (prevEnabled !== undefined) {
        process.env.COMMUNICATION_OMNI_AUDIO_ENABLED = prevEnabled;
      }
    }
  });
});
