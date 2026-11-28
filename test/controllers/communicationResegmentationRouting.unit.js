'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { expect } = require('chai');
const nock = require('nock');
const gptController = require('../../api/controllers/gpt');
const communicationAiUsage = require('../../api/helpers/communicationAiUsage');

function createResponseHarness() {
  const value = {
    statusCode: 0,
    body: null,
    headers: {}
  };
  return {
    value,
    response: {
      status(statusCode) {
        value.statusCode = statusCode;
        return this;
      },
      json(body) {
        value.body = body;
        return body;
      },
      set(name, content) {
        value.headers[name] = content;
        return this;
      },
      send(body) {
        value.body = body;
        return body;
      }
    }
  };
}

describe('Communication resegmentation provider routing', function() {
  const ENV_KEYS = [
    'AI_API_KEY',
    'AI_BASE_URL',
    'AI_MODEL',
    'AI_RESEGMENT_REQUEST_OPTIONS',
    'COMMUNICATION_ADMIN_AI_USER_ID',
    'COMMUNICATION_ADMIN_AI_KEY_FILE',
    'COMMUNICATION_ADMIN_AI_BASE_URL',
    'COMMUNICATION_ADMIN_AI_MODEL'
  ];
  const saved = {};
  const originalSettleUsage = communicationAiUsage.settleAndRecordCommunicationAiUsage;
  const adminKeyFile = path.join(os.tmpdir(), `cboard-reseg-admin-key-${process.pid}.txt`);
  const missingAdminKeyFile = path.join(os.tmpdir(), `cboard-reseg-admin-missing-${process.pid}.txt`);
  let usageEvents = [];

  before(function() {
    ENV_KEYS.forEach(key => {
      saved[key] = process.env[key];
    });
    fs.writeFileSync(adminKeyFile, 'synthetic-admin-key\n', 'utf8');
    if (fs.existsSync(missingAdminKeyFile)) fs.unlinkSync(missingAdminKeyFile);
    nock.disableNetConnect();
    nock.enableNetConnect('127.0.0.1');
    communicationAiUsage.settleAndRecordCommunicationAiUsage = async value => {
      usageEvents.push(value.event);
    };
  });

  beforeEach(function() {
    usageEvents = [];
    nock.cleanAll();
    process.env.AI_API_KEY = 'synthetic-platform-key';
    process.env.AI_BASE_URL = 'https://platform-reseg.example.invalid/v1';
    process.env.AI_MODEL = 'synthetic-platform-model';
    delete process.env.AI_RESEGMENT_REQUEST_OPTIONS;
    process.env.COMMUNICATION_ADMIN_AI_USER_ID = '507f1f77bcf86cd799439012';
    process.env.COMMUNICATION_ADMIN_AI_KEY_FILE = adminKeyFile;
    process.env.COMMUNICATION_ADMIN_AI_BASE_URL = 'https://admin-reseg.example.invalid/v1';
    process.env.COMMUNICATION_ADMIN_AI_MODEL = 'synthetic-admin-model';
  });

  after(function() {
    nock.cleanAll();
    nock.enableNetConnect();
    communicationAiUsage.settleAndRecordCommunicationAiUsage = originalSettleUsage;
    if (fs.existsSync(adminKeyFile)) fs.unlinkSync(adminKeyFile);
    ENV_KEYS.forEach(key => {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    });
  });

  it('normal user routes resegmentation to platform provider and forwards options', async function() {
    process.env.AI_RESEGMENT_REQUEST_OPTIONS = '{"max_tokens":256}';
    let sentBody = null;
    let sentAuth = null;
    const platformScope = nock('https://platform-reseg.example.invalid')
      .post('/v1/chat/completions', body => {
        sentBody = body;
        return true;
      })
      .reply(200, function() {
        const auth = this.req.headers.authorization;
        sentAuth = Array.isArray(auth) ? auth[0] : auth;
        return {
          choices: [{ message: { content: JSON.stringify({ tokens: ['请', '喝水'] }) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
        };
      });
    const adminScope = nock('https://admin-reseg.example.invalid')
      .post('/v1/chat/completions')
      .reply(200, { choices: [] });

    let starts = 0;
    const { response, value } = createResponseHarness();
    await gptController.resegmentCommunicationText(
      {
        user: { id: '507f1f77bcf86cd799439011', isAdmin: false },
        body: { text: '请喝水' },
        careUsage: { markProviderStarted() { starts += 1; } }
      },
      response
    );

    expect(value.statusCode).to.equal(200);
    expect(value.body.tokens).to.deep.equal(['请', '喝水']);
    expect(starts).to.equal(1);
    expect(sentAuth).to.equal('Bearer synthetic-platform-key');
    expect(sentBody.max_tokens).to.equal(256);
    expect(platformScope.isDone()).to.equal(true);
    expect(adminScope.isDone()).to.equal(false);
    expect(usageEvents).to.have.length(1);
  });

  it('pinned admin routes resegmentation to admin provider without touching platform key', async function() {
    let sentAuth = null;
    const platformScope = nock('https://platform-reseg.example.invalid')
      .post('/v1/chat/completions')
      .reply(200, { choices: [] });
    const adminScope = nock('https://admin-reseg.example.invalid')
      .post('/v1/chat/completions')
      .reply(200, function() {
        const auth = this.req.headers.authorization;
        sentAuth = Array.isArray(auth) ? auth[0] : auth;
        return {
          choices: [{ message: { content: JSON.stringify({ tokens: ['先', '喝水'] }) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 }
        };
      });

    let starts = 0;
    const { response, value } = createResponseHarness();
    await gptController.resegmentCommunicationText(
      {
        user: { id: '507f1f77bcf86cd799439012', isAdmin: true },
        body: { text: '先喝水' },
        careUsage: { markProviderStarted() { starts += 1; } }
      },
      response
    );

    expect(value.statusCode).to.equal(200);
    expect(value.body.tokens).to.deep.equal(['先', '喝水']);
    expect(starts).to.equal(1);
    expect(sentAuth).to.equal('Bearer synthetic-admin-key');
    expect(adminScope.isDone()).to.equal(true);
    expect(platformScope.isDone()).to.equal(false);
    expect(usageEvents).to.have.length(1);
  });

  it('pinned admin fails closed with 503 when admin key file is missing and never falls back to platform', async function() {
    process.env.COMMUNICATION_ADMIN_AI_KEY_FILE = missingAdminKeyFile;
    const platformScope = nock('https://platform-reseg.example.invalid')
      .post('/v1/chat/completions')
      .reply(200, {
        choices: [{ message: { content: JSON.stringify({ tokens: ['喝水'] }) }, finish_reason: 'stop' }]
      });

    let starts = 0;
    const { response, value } = createResponseHarness();
    await gptController.resegmentCommunicationText(
      {
        user: { id: '507f1f77bcf86cd799439012', isAdmin: true },
        body: { text: '喝水' },
        careUsage: { markProviderStarted() { starts += 1; } }
      },
      response
    );

    expect(value.statusCode).to.equal(503);
    expect(value.body.error.message).to.include('Communication AI is not configured');
    expect(starts).to.equal(0);
    expect(platformScope.isDone()).to.equal(false);
    expect(usageEvents).to.have.length(0);
  });
});
