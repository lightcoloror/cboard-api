'use strict';

const assert = require('assert').strict;
const { randomUUID } = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const nock = require('nock');
const request = require('supertest');
const bcrypt = require('bcryptjs');

const mongoUrl = process.env.COMMUNICATION_PROVIDER_ISOLATION_MONGO_TEST_URL;
const describeWithMongo = mongoUrl ? describe : describe.skip;
const platform = { url: 'https://public-model.integration.test', key: 'synthetic-platform-only', model: 'platform-model' };
const admin = { url: 'https://admin-model.integration.test', key: 'synthetic-owner-only', model: 'admin-model' };
const sentenceRoute = '/gpt/communication/sentences';
const visualRoute = '/gpt/communication/pictogram-review';
const sentence = {
  pictogramLabels: ['我', '水'],
  candidateMode: 'compose-question',
  meaningOptions: ['水洒了', '不想喝水', '你要冷水', '想喝热水']
};

describeWithMongo('Communication provider isolation with authenticated HTTP', function () {
  this.timeout(30000);
  let app, User, directory;
  let owner, anotherAdmin, member;
  const ids = [];

  async function seedAccount(role) {
    const email = `tuyujia-provider-${randomUUID()}@example.test`;
    const password = 'synthetic-isolation-password';
    const user = await new User({ name: 'Provider isolation fixture', email, role,
      password: await bcrypt.hash(password, 10), locale: 'en-US', provider: '', isFirstLogin: false,
      location: { country: 'Local test' } }).save();
    ids.push(user.id);
    const login = await request(app).post('/user/login').send({ email, password }).expect(200);
    return { id: user.id, token: login.body.authToken };
  }

  function send(account, route, body) {
    return request(app).post(route).set('Authorization', `Bearer ${account.token}`).send(body);
  }

  function expectProvider(provider, content) {
    return nock(provider.url).post('/v1/chat/completions', body => body.model === provider.model)
      .matchHeader('authorization', `Bearer ${provider.key}`)
      .reply(200, { id: 'synthetic-provider-reply', object: 'chat.completion',
        model: provider.model, choices: [{ index: 0, message: { role: 'assistant', content } }],
        usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } });
  }

  before(async function () {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tuyujia-provider-test-'));
    const keyPath = path.join(directory, 'synthetic-key');
    fs.writeFileSync(keyPath, admin.key, { mode: 0o600 });
    Object.assign(process.env, {
      NODE_ENV: 'test',
      PORT: process.env.COMMUNICATION_PROVIDER_ISOLATION_TEST_PORT || '19133',
      MONGO_URL: mongoUrl,
      API_SESSION_SECRET: 'synthetic-provider-isolation-session',
      JWT_SECRET: 'synthetic-provider-isolation-jwt',
      CARE_NEXT_ENABLED: 'false',
      COMMUNICATION_ENHANCEMENT_RATE_LIMIT_ENABLED: 'false',
      COMMUNICATION_AI_TOKEN_QUOTA_ENABLED: 'false',
      COMMUNICATION_PICTOGRAM_REVIEW_ENABLED: 'true',
      AI_API_KEY: platform.key,
      AI_BASE_URL: `${platform.url}/v1`,
      AI_MODEL: platform.model,
      COMMUNICATION_ADMIN_AI_KEY_FILE: keyPath,
      COMMUNICATION_ADMIN_AI_BASE_URL: `${admin.url}/v1`,
      COMMUNICATION_ADMIN_AI_MODEL: admin.model,
      NO_PROXY: '127.0.0.1,localhost,public-model.integration.test,admin-model.integration.test',
      no_proxy: '127.0.0.1,localhost,public-model.integration.test,admin-model.integration.test'
    });
    nock.disableNetConnect();
    nock.enableNetConnect(/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/u);
    app = require('../../app');
    User = require('../../api/models/User');
    owner = await seedAccount('admin');
    anotherAdmin = await seedAccount('admin');
    member = await seedAccount('user');
    process.env.COMMUNICATION_ADMIN_AI_USER_ID = owner.id;
  });

  after(async function () {
    nock.cleanAll();
    nock.enableNetConnect();
    if (ids.length) await User.deleteMany({ _id: { $in: ids } });
    if (directory) {
      fs.unlinkSync(path.join(directory, 'synthetic-key'));
      fs.rmdirSync(directory);
    }
  });

  it('routes the exact owner and other accounts to different keys on both launch routes', async function () {
    const manifest = require('../../api/data/pictogramReviewAssets/manifest.json');
    const id = '/symbols/tuyujia/eyeglasses-case.png';
    const visual = { intent: '找眼镜盒', criticalFeatures: ['展示眼镜盒'],
      candidates: [{ id, sha256: manifest[id] }] };
    await request(app).post(sentenceRoute).send(sentence).expect(401);
    await request(app).post(visualRoute).send(visual).expect(401);

    const ownerText = expectProvider(admin, '[1,3]');
    const sharedText = expectProvider(platform, '[1,3]');
    const sharedOtherAdmin = expectProvider(platform, '[1,3]');
    const ownerVision = expectProvider(admin, '{"reviews":[{"index":1,"verdict":"match","observed":"眼镜盒"}]}');
    const sharedVision = expectProvider(platform, '{"reviews":[{"index":1,"verdict":"match","observed":"眼镜盒"}]}');
    const responses = await Promise.all([
      send(owner, sentenceRoute, sentence).expect(200),
      send(anotherAdmin, sentenceRoute, sentence).expect(200),
      send(member, sentenceRoute, sentence).set('X-Admin-AI-User-ID', owner.id).expect(200),
      send(owner, visualRoute, visual).expect(200),
      send(member, visualRoute, visual).expect(200)
    ]);
    assert(responses.slice(0, 3).every(response => response.body.isOfflineFallback === false));
    assert(responses.slice(3).every(response => response.body.reviews[0].verdict === 'match'));
    [ownerText, sharedText, sharedOtherAdmin, ownerVision, sharedVision].forEach(scope => scope.done());
  });

  it('keeps each route unavailable when its own credential is missing', async function () {
    delete process.env.AI_API_KEY;
    try {
      const ownerText = expectProvider(admin, '[1,3]');
      await send(owner, sentenceRoute, sentence).expect(200);
      await send(member, sentenceRoute, sentence).expect(503);
      await send(anotherAdmin, sentenceRoute, sentence).expect(503);
      const health = await request(app).get('/gpt/communication/health')
        .set('Authorization', `Bearer ${owner.token}`).expect(200);
      assert.equal(health.body.configured, false);
      ownerText.done();
    } finally {
      process.env.AI_API_KEY = platform.key;
    }

    delete process.env.COMMUNICATION_ADMIN_AI_BASE_URL;
    try {
      const sharedText = expectProvider(platform, '[1,3]');
      await send(owner, sentenceRoute, sentence).expect(503);
      await send(member, sentenceRoute, sentence).expect(200);
      sharedText.done();
    } finally {
      process.env.COMMUNICATION_ADMIN_AI_BASE_URL = `${admin.url}/v1`;
    }
  });

  it('consults the current account role even when the authenticated ID matches', async function () {
    await User.updateOne({ _id: owner.id }, { $set: { role: 'user' } });
    const sharedText = expectProvider(platform, '[1,3]');
    await send(owner, sentenceRoute, sentence).expect(200);
    sharedText.done();
  });

  it('rejects reuse of the private key as a shared credential before serving requests', function () {
    const { assertIndependentAdminCommunicationAiKey } = require('../../api/helpers/adminCommunicationAiProvider');
    process.env.AI_API_KEY = admin.key;
    try {
      assert.throws(assertIndependentAdminCommunicationAiKey, /credential must differ/);
    } finally {
      process.env.AI_API_KEY = platform.key;
    }
  });
});
