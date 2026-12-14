'use strict';
// Real isolated Mongo + production router/authenticator. Never import app/db.js.
const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mongoose = require('mongoose');
const express = require('express');
const session = require('express-session');
const morgan = require('morgan');
const { RateLimiterMongo } = require('rate-limiter-flexible');
const uri = process.env.CARE_TEST_MONGO_URI || '';
if (!/^mongodb:\/\/127\.0\.0\.1:\d+\/care_test_[a-f0-9]{32}$/.test(uri)) throw new Error('Explicit isolated loopback care_test_<hex> Mongo URI required');
const stage = path.resolve(process.env.SUPPORT_TEST_STAGE || '');
if (!stage.endsWith('tuyujia-support-intake-20261104')) throw new Error('Explicit test output directory required');
const configPath = require.resolve('../../config');
require.cache[configPath] = { id: configPath, filename: configPath, loaded: true, exports: {
  jwt: { secret: crypto.randomBytes(32).toString('hex'), issuer: 'synthetic-support-test' },
  emailTransport: { jsonTransport: true, from: 'noreply@example.test' }, emailVerification: {}, INTERNAL_API_KEY: '', GOOGLE_PLAY_CREDENTIALS: '', env: 'test'
} };
process.env.CARE_LIFECYCLE_TRANSACTIONS_ENABLED = 'false';
const results = [], logs = [];
const passed = name => results.push({ name, status: 'passed' });
let server, ownsDatabase = false;
async function main() {
  await mongoose.connect(uri, { useNewUrlParser: true, useUnifiedTopology: true, useFindAndModify: false, serverSelectionTimeoutMS: 3000 });
  assert.equal((await mongoose.connection.db.listCollections().toArray()).length, 0); ownsDatabase = true;
  const model = require('../../api/models/SupportRequest');
  const User = require('../../api/models/User');
  const DeviceSession = require('../../api/models/DeviceSession');
  await User.init(); await DeviceSession.init();
  const bcrypt = require('bcryptjs');
  const password = 'Synthetic-support-9342';
  const user = await User.create({ name: '合成测试', email: 'support-synthetic@example.test', password: await bcrypt.hash(password, 10), location: { country: 'XX' }, role: 'user' });
  const auth = require('../../api/helpers/auth');
  const sessions = require('../../api/helpers/deviceSessions');
  const authenticate = require('../../api/helpers/authenticateBearer').createBearerAuthenticator({ auth, users: User, sessions });
  const { createSupportRouter, recordSupportReply } = require('../../api/helpers/supportRequests');
  const logger = require('../../api/helpers/httpLogger'); logger.registerHttpLoggerTokens(morgan);
  const limiter = new RateLimiterMongo({ storeClient: mongoose.connection, points: 1000, duration: 3600, keyPrefix: 'synthetic_support', tableName: 'supportSyntheticLimits' });
  const api = express(); api.use(morgan(logger.createHttpLogFormat(), { stream: { write: line => logs.push(line) } }));
  const stopNonce = crypto.randomBytes(24).toString('hex');
  api.post('/__fixture/stop', (req, res) => {
    if (req.get('X-Synthetic-Fixture') !== stopNonce) return res.sendStatus(404);
    res.sendStatus(204); setTimeout(() => process.emit('SIGTERM'), 10);
  });
  const origins = ['http://127.0.0.1:18876'];
  api.use('/api/support', createSupportRouter({ model, storeClient: mongoose.connection, enabled: true, limiter, authenticate, allowedOrigins: origins }));
  api.use(express.json({ limit: '12kb' }));
  const users = require('../../api/controllers/user');
  // Use actual login/logout controllers; Express cookie sessions use test MemoryStore,
  // while bearer device sessions, users and all support state use actual Mongo.
  api.use(session({ secret: crypto.randomBytes(32).toString('hex'), resave: false, saveUninitialized: false }));
  api.post('/api/user/login', users.loginUser);
  api.post('/api/user/logout', async (req, res) => {
    if (!await authenticate(req, req.get('Authorization'))) return res.status(401).json({ code: 'LOGIN_REQUIRED' });
    return users.logoutUser(req, res);
  });
  api.use(express.static(path.join(stage, 'site'), { setHeaders: res => { res.set('Cache-Control', 'no-store'); res.set('X-Frame-Options', 'DENY'); res.set('Content-Security-Policy', "frame-ancestors 'none'"); } }));
  server = api.listen(18876, '127.0.0.1'); await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  const base = 'http://127.0.0.1:18876';
  async function post(route, data, token) {
    const r = await fetch(base + '/api/' + route, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify(data) });
    return { status: r.status, value: await r.json(), retryAfter: r.headers.get('retry-after') };
  }
  const make = kind => ({ id: crypto.randomUUID(), recoveryCode: crypto.randomBytes(32).toString('hex'), kind, accountEmail: kind === 'privacy' ? '' : user.email, message: '合成申请：核对账号与指定草稿，不涉及真实个人。', consent: true, clientCreatedAt: Date.now() });
  const item = make('privacy');
  const batch = await Promise.all(Array.from({ length: 20 }, () => post('support/requests', item)));
  assert(batch.every(r => r.status === 201)); assert.equal(await model.countDocuments({ _id: item.id }), 1); passed('20 concurrent actual-Mongo submissions persist exactly one request');
  assert.equal((await post('support/requests', { ...item, message: 'changed' })).status, 409); passed('changed payload cannot overwrite original');
  const raw = await model.findById(item.id).lean(); assert.equal(raw.message, item.message); assert(!JSON.stringify(raw).includes(item.recoveryCode));
  const indexes = await model.collection.indexes(); assert(indexes.some(x => x.key.expiresAt === 1 && x.expireAfterSeconds === 0)); passed('actual TTL index and no plaintext recovery code in Mongo');
  for (const kind of ['account_deletion', 'data_deletion']) {
    const value = make(kind); assert.equal((await post('support/requests', value)).status, 201);
    assert.equal((await post('support/requests/verify', value, 'invalid')).status, 401);
    const sid = await sessions.create(user.id, 'synthetic-support');
    const token = auth.issueToken({ id: user.id, email: user.email, sid, authVersion: user.authVersion });
    assert.equal((await post('support/requests/verify', value, token)).value.status, 'identity_verified');
    assert.equal((await post('support/requests/verify', value, token)).value.revision, 2);
    await sessions.revoke(user.id, sid); assert.equal((await post('support/requests/verify', value, token)).status, 401);
    passed(kind + ' uses real bearer/User/DeviceSession checks, replay and revocation');
  }
  const emailWrong = { ...make('account_deletion'), accountEmail: 'other@example.test' }; await post('support/requests', emailWrong);
  const sid = await sessions.create(user.id, 'synthetic-wrong-account'); const token = auth.issueToken({ id: user.id, email: user.email, sid, authVersion: 0 });
  assert.equal((await post('support/requests/verify', emailWrong, token)).status, 403); await sessions.revoke(user.id, sid); passed('authenticated wrong account cannot bind a request');
  const reply = { model, id: item.id, operationId: crypto.randomUUID(), expectedRevision: 1, status: 'replied', reply: '<img src=x onerror=alert(1)>合成回复：未执行删除。', operator: 'synthetic-operator', note: '合成咨询答复' };
  await recordSupportReply(reply); await recordSupportReply(reply); assert.equal((await model.findById(item.id).lean()).audit.length, 1);
  await assert.rejects(recordSupportReply({ ...reply, operationId: crypto.randomUUID() }), { code: 'SUPPORT_REVISION_CONFLICT' }); passed('actual-Mongo operator CAS and same-operation replay do not duplicate feedback');
  assert.equal((await post('support/requests/status', { id: item.id, recoveryCode: 'f'.repeat(64) })).status, 404);
  const expired = make('privacy'); await post('support/requests', expired); await model.updateOne({ _id: expired.id }, { $set: { expiresAt: new Date(0) } });
  assert.equal((await post('support/requests/status', expired)).status, 404); passed('wrong code and expired request return same missing response');
  await model.deleteOne({ _id: expired.id });
  assert.equal((await post('support/requests', { ...expired, clientCreatedAt: Date.now() - 181 * 86400000 })).status, 404); passed('expired old submission cannot be recreated after TTL removal');
  const limitedApp = express(); limitedApp.use('/support', createSupportRouter({ model, enabled: true,
    limiter: new RateLimiterMongo({ storeClient: mongoose.connection, points: 1, duration: 60, keyPrefix: 'synthetic_support_cap', tableName: 'supportSyntheticCap' }) }));
  const supertest = require('supertest'); assert.equal((await supertest(limitedApp).post('/support/requests/status').send(item)).status, 200);
  assert.equal((await supertest(limitedApp).post('/support/requests/status').send(item)).status, 429); passed('actual persistent Mongo limiter rejects excess lookups');
  const login = await post('user/login', { email: user.email, password }); assert.equal(login.status, 200); assert(login.value.authToken);
  assert.equal((await post('user/logout', {}, login.value.authToken)).status, 200); passed('existing login/logout controllers run on synthetic Mongo account');
  await new Promise(resolve => setTimeout(resolve, 50)); assert(!logs.join('').includes(item.recoveryCode)); assert(!logs.join('').includes(item.message)); assert(!logs.join('').includes(user.email)); passed('fixed-route HTTP logs omit codes, bodies and email');
  assert.equal(await User.countDocuments({ _id: user._id }), 1); passed('intake/verification/feedback never delete the synthetic account');
  fs.writeFileSync(path.join(stage, 'mongo-integration-results.json'), JSON.stringify({ results, storage: 'actual isolated Mongo', controller: 'actual support router, User/Bearer/DeviceSession and user login/logout', limitations: ['Express cookie session uses isolated in-memory store; production Mongo cookie store not revalidated', 'TTL index and immediate expiry rejection verified; background 180-day timing not simulated by waiting'] }, null, 2));
  if (process.env.SUPPORT_FIXTURE_SERVE === 'true') {
    fs.mkdirSync(path.join(stage, '.private'), { recursive: true });
    fs.writeFileSync(path.join(stage, '.private/fixture.json'), JSON.stringify({ url: base, email: user.email, password, replyId: item.id, replyCode: item.recoveryCode, stopNonce }));
    console.log(JSON.stringify({ ready: true, port: 18876, integrationCases: results.length }));
    // A bounded standalone fixture; its owner closes it after browser acceptance.
    setTimeout(() => process.emit('SIGTERM'), 11 * 60 * 1000).unref();
    await new Promise(resolve => process.once('SIGTERM', resolve));
  }
}
main().catch(e => { console.error('ISOLATED_SUPPORT_TEST_FAILED', e.code || e.message); process.exitCode = 1; }).finally(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  if (ownsDatabase && mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});
