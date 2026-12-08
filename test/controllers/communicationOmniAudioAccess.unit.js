'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const os = require('os');
const path = require('path');
const YAML = require('yamljs');
const nock = require('nock');
const { understandCommunicationOmniAudio } = require('../../api/controllers/gpt');
const { DEFAULT_OMNI_AUDIO_BASE_URL } = require('../../api/helpers/communicationOmniAudioProvider');

describe('Omni audio access', function() {
  const owner = { id: '0'.repeat(24), isAdmin: true };
  const settings = ['COMMUNICATION_ADMIN_AI_USER_ID', 'COMMUNICATION_ADMIN_OMNI_AUDIO_KEY_FILE', 'DASHSCOPE_API_KEY'];
  const previous = {};
  let temp;

  beforeEach(function() {
    for (const name of settings) previous[name] = process.env[name];
    process.env.COMMUNICATION_ADMIN_AI_USER_ID = owner.id;
    process.env.DASHSCOPE_API_KEY = 'synthetic-shared-key';
    delete process.env.COMMUNICATION_ADMIN_OMNI_AUDIO_KEY_FILE;
    nock.disableNetConnect();
  });

  afterEach(function() {
    nock.cleanAll();
    nock.enableNetConnect();
    for (const name of settings) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    if (temp) {
      fs.rmSync(path.join(temp, 'key'), { force: true });
      fs.rmdirSync(temp);
      temp = undefined;
    }
  });

  function response() {
    return {
      setHeader() {},
      set() {},
      status(code) { this.code = code; return this; },
      json(body) { this.body = body; return this; }
    };
  }

  it('rejects ordinary users and admins outside the configured account', async function() {
    const schema = YAML.load('api/swagger/swagger.yaml');
    assert.deepEqual(schema.paths['/gpt/communication/omni-audio'].post['x-security-scopes'], ['admin']);
    const res = response();
    await understandCommunicationOmniAudio({ user: { ...owner, isAdmin: false } }, res);
    assert.equal(res.code, 403);
    await understandCommunicationOmniAudio({ user: { ...owner, id: '1'.repeat(24) } }, res);
    assert.equal(res.code, 403);
  });

  it('returns unavailable when only a shared credential exists', async function() {
    const res = response();
    await understandCommunicationOmniAudio({ user: owner }, res);
    assert.equal(res.code, 503);
  });

  for (const purpose of ['communication', 'price']) {
    it(`uses the dedicated audio credential for ${purpose}`, async function() {
      temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuyujia-omni-test-'));
      const keyFile = path.join(temp, 'key');
      fs.writeFileSync(keyFile, 'synthetic-admin-only-key', { mode: 0o600 });
      process.env.COMMUNICATION_ADMIN_OMNI_AUDIO_KEY_FILE = keyFile;

      const endpoint = new URL(DEFAULT_OMNI_AUDIO_BASE_URL);
      const price = purpose === 'price';
      const providerResult = JSON.stringify(price
        ? { transcript: '十蚊三斤，两蚊半一个', need_clarify: false }
        : { transcript: '不要喝水', concepts: ['不要', '喝水'] });
      const stream = `data: ${JSON.stringify({ choices: [{ delta: { content: providerResult } }] })}\n\ndata: [DONE]\n\n`;
      const upstream = nock(endpoint.origin, { reqheaders: { authorization: 'Bearer synthetic-admin-only-key' } })
        .post(endpoint.pathname.replace(/\/$/u, '') + '/chat/completions', body =>
          body.messages[1].content[0].type === 'input_audio' &&
          body.enable_thinking === false &&
          body.messages[0].content.includes(price ? '严禁换算' : 'AAC'))
        .reply(200, stream, { 'Content-Type': 'text/event-stream' });

      const buffer = Buffer.alloc(50);
      buffer.write('RIFF', 0);
      buffer.write('WAVE', 8);
      const audio = { buffer, size: buffer.length, mimetype: 'audio/wav', originalname: 'synthetic.wav' };
      const res = response();
      await understandCommunicationOmniAudio({ user: owner, files: { audio: [audio] }, body: { purpose } }, res);
      assert.ok(upstream.isDone());
      assert.equal(res.code, 200);
      if (price) {
        assert.equal(res.body.purpose, 'price');
        assert.equal(res.body.transcript, '十蚊三斤，两蚊半一个');
        assert.equal(res.body.needClarify, false);
        assert.equal(res.body.concepts, undefined);
      } else {
        assert.deepEqual(res.body.concepts, ['不要', '喝水']);
      }
    });
  }
});
