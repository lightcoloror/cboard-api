'use strict';

// Live browser + production handlers + disposable Mongo. Only mail delivery
// uses an in-memory transport, and all browser HTTP is restricted to loopback.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const swaggerTools = require('swagger-tools');
const YAML = require('yamljs');
const { chromium } = require('../../../cboard/node_modules/playwright');
const { expect } = require('../../../cboard/node_modules/@playwright/test');

const backendPort = 4193;
const edgeOrigin = process.env.CARE_TEST_WEB_EDGE_ORIGIN;
const origin = edgeOrigin || `http://127.0.0.1:${backendPort}`;
const memberEmail = 'trial-family@example.test';
const adminEmail = 'trial-operator@example.test';
const endpoints = [
  '/user', '/user/{id}', '/user/activate/{url}', '/user/login', '/user/phone-verification',
  '/care/profiles', '/care/families', '/care/trial-requests', '/care/trial-approvals',
  '/care/trial-claims'
];
const commerceEndpoints = ['/care/commerce', '/care/commerce/orders', '/care/commerce/pay',
  '/care/commerce/admin/orders', '/care/commerce/admin/refund'];

function captureLocalMail() {
  const config = require('../../config');
  config.emailTransport = {
    from: 'acceptance@example.test',
    host: '127.0.0.1',
    auth: { user: 'fixture', pass: 'fixture' },
    streamTransport: true, buffer: true, newline: 'unix'
  };
  const nodemailer = require('nodemailer');
  const original = nodemailer.createTransport;
  const messages = [];
  nodemailer.createTransport = options => {
    assert.equal(options.streamTransport, true);
    const transport = original(options);
    const deliver = transport.sendMail.bind(transport);
    transport.sendMail = (mail, callback) => {
      deliver(mail, (error, info) => {
        if (!error && Buffer.isBuffer(info.message)) messages.push({ to: mail.to, text: mail.text });
        callback(error, info);
      });
    };
    return transport;
  };
  return messages;
}

async function createHttpServer(build) {
  const auth = require('../../api/helpers/auth');
  const User = require('../../api/models/User');
  const sessions = require('../../api/helpers/deviceSessions');
  const authenticate = require('../../api/helpers/authenticateBearer')
    .createBearerAuthenticator({ auth, sessions, users: User });
  const app = express();
  const router = express.Router();
  router.use(express.json());
  router.use(session({ secret: crypto.randomBytes(32).toString('hex'), resave: false, saveUninitialized: false }));
  const spec = YAML.load(path.resolve(__dirname, '../../api/swagger/swagger.yaml'));
  const selected = process.env.CARE_TEST_WEB_COMMERCE === 'true' ? [...endpoints, ...commerceEndpoints] : endpoints;
  spec.paths = Object.fromEntries(selected.map(route => [route, spec.paths[route]]));
  for (const method of ['get', 'put']) delete spec.paths['/user'][method];
  await new Promise(resolve => swaggerTools.initializeMiddleware(spec, middleware => {
    router.use(middleware.swaggerMetadata());
    router.use(middleware.swaggerSecurity({
      Bearer: async (req, _, token, callback) => {
        try {
          if (await authenticate(req, token)) {
            if (auth.authorizeRequest(req, req.user)) return callback();
            return callback(Object.assign(new Error('Forbidden'), { statusCode: 403 }));
          }
          return callback(Object.assign(new Error('Unauthorized'), { statusCode: 401 }));
        } catch (_) {
          return callback(Object.assign(new Error('Authentication unavailable'), { statusCode: 503 }));
        }
      }
    }));
    router.use(middleware.swaggerValidator());
    router.use(middleware.swaggerRouter({ controllers: path.resolve(__dirname, '../../api/controllers'), useStubs: false }));
    router.use((error, req, res, next) => {
      const frame = String(error.stack || '').split('\n').find(line => /^\s+at /.test(line));
      console.error('Fixture HTTP failure', error.name, error.code || '', frame || '');
      next(error);
    });
    router.use(require('../../api/helpers/httpErrorResponse').createHttpErrorHandler());
    router.use((req, res) => res.status(404).json({ code: 'FIXTURE_API_NOT_FOUND' }));
    resolve();
  }));
  app.use(edgeOrigin ? '/' : '/api', router);
  if (!edgeOrigin) {
    app.use(express.static(build));
    app.get('*', (_, res) => res.sendFile(path.join(build, 'index.html')));
  }
  return new Promise((resolve, reject) => {
    const server = app.listen(backendPort, '127.0.0.1', () => resolve(server));
    server.once('error', reject);
  });
}

async function main() {
  const uri = process.env.CARE_TEST_MONGO_URI || '';
  const build = process.env.CARE_TEST_WEB_BUILD;
  if (!/^mongodb:\/\/127\.0\.0\.1:\d+\/care_test_[a-f0-9]+$/.test(uri) ||
      !build || !path.isAbsolute(build) || !fs.existsSync(path.join(build, 'index.html')) ||
      (edgeOrigin && !/^https:\/\/127\.0\.0\.1:\d+$/.test(edgeOrigin))) {
    throw new Error('Required: a loopback care_test database and an isolated web build');
  }
  const database = uri.split('/').pop();
  const password = 'Synthet!c-' + crypto.randomBytes(12).toString('hex');
  Object.assign(process.env, {
    NODE_ENV: 'test', MONGO_URL: uri, CBOARD_APP_URL: origin, AUTH_EMAIL_APP_URL: origin,
    JWT_SECRET: crypto.randomBytes(32).toString('hex'),
    CARE_NEXT_ENABLED: 'true', CARE_PUBLIC_TRIAL_ENABLED: 'true',
    CARE_COLLABORATION_ENABLED: 'true', CARE_LIFECYCLE_TRANSACTIONS_ENABLED: 'true',
    CARE_COMMERCE_SIMULATED_ENABLED: process.env.CARE_TEST_WEB_COMMERCE === 'true' ? 'true' : 'false',
    CARE_ENCRYPTION_ACTIVE_KEY: 'test',
    CARE_ENCRYPTION_KEYS: JSON.stringify({ test: crypto.randomBytes(32).toString('hex') }),
    CARE_TRIAL_POLICY_JSON: JSON.stringify({ version: 'web-acceptance', trialUnits: 12,
      weeklyLimit: 4, trialDurationMs: 3 * 86400000, subscriptionDurationMs: 7 * 86400000 })
  });
  const mail = captureLocalMail();
  await mongoose.connect(uri, { useNewUrlParser: true, useUnifiedTopology: true });
  const User = require('../../api/models/User');
  const steps = [];
  const pageErrors = [];
  let blockedExternal = 0;
  let server;
  let browser;
  try {
    await User.create({ name: 'Synthetic Operator', email: adminEmail, role: 'admin',
      password: await bcrypt.hash(password, 8), authVersion: 0 });
    server = await createHttpServer(build);
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    async function openPage() {
      const context = await browser.newContext({ serviceWorkers: 'block', locale: 'en-US',
        // The launcher validates TLS separately against the disposable Caddy CA.
        ignoreHTTPSErrors: Boolean(edgeOrigin) });
      await context.route(/^https?:\/\//, route => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        blockedExternal += 1;
        return route.abort('internetdisconnected');
      });
      const page = await context.newPage();
      page.setDefaultTimeout(12000);
      page.setDefaultNavigationTimeout(20000);
      page.on('pageerror', error => pageErrors.push(error.name));
      page.on('response', response => {
        const target = new URL(response.url());
        if (target.origin === origin && target.pathname === '/api/care/trial-requests' &&
          response.request().method() === 'GET') console.log('Browser GET /care/trial-requests', response.status());
      });
      return page;
    }
    function posted(page, route, click, status = 200) {
      const endpoint = route.startsWith('/user/activate/') ? '/user/activate/:key' : route;
      return Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname === '/api' + route &&
          response.request().method() === 'POST', { timeout: 12000 }).catch(error => {
          throw new Error(`${endpoint} ${error.name}: POST response was not observed`);
        }),
        click()
      ]).then(async ([response]) => {
        if (response.status() !== status) {
          const payload = await response.json().catch(() => ({}));
          const code = payload.error?.code || payload.code;
          const sanitizedCode = /^[A-Z_]+$/.test(code || '') ? code : '';
          throw new Error(`${endpoint} returned HTTP ${response.status()} ${sanitizedCode}`.trim());
        }
        console.log('Browser POST', endpoint, response.status());
        return response;
      });
    }
    async function signIn(page, email) {
      await page.goto(origin + '/login-signup');
      await page.getByRole('button', { name: /^(Login|登录)$/i }).click();
      const form = page.locator('.Login__form');
      await form.locator('[name=email]').fill(email);
      await form.locator('[name=password]').fill(password);
      await posted(page, '/user/login', () => form.locator('button[type=submit]').click());
      await page.waitForURL(url => !url.pathname.startsWith('/login-signup'));
      // Let the real login commit to Redux Persist before navigating away from
      // the login page. Read only whether the active session was saved.
      await page.waitForFunction(() => new Promise(resolve => {
        const request = indexedDB.open('cboard');
        request.onerror = () => resolve(false);
        request.onsuccess = () => {
          const disk = request.result;
          if (!disk.objectStoreNames.contains('cboard_store')) {
            disk.close();
            return resolve(false);
          }
          const tx = disk.transaction('cboard_store', 'readonly');
          const read = tx.objectStore('cboard_store').get('persist:root');
          read.onerror = () => resolve(false);
          read.onsuccess = () => {
            const persisted = JSON.parse(read.result || '{}');
            const app = JSON.parse(persisted.app || '{}');
            resolve(Boolean(app.userData?.authToken));
          };
          tx.oncomplete = () => disk.close();
        };
      }));
      await page.goto(origin + '/care');
    }
    const member = await openPage();
    await member.goto(origin + '/care');
    await member.getByRole('button', { name: '注册或登录', exact: true }).click();
    await member.getByRole('button', { name: /^(Sign Up|注册)$/i }).click();
    const signUp = member.locator('.SignUp__form');
    await signUp.locator('[name=name]').fill('Synthetic Family');
    await signUp.locator('[name=email]').fill(memberEmail);
    await signUp.locator('[name=password]').fill(password);
    await signUp.locator('[name=passwordConfirm]').fill(password);
    await signUp.locator('[name=isTermsAccepted]').check();
    await posted(member, '/user', () => signUp.locator('button[type=submit]').click());
    assert.equal(await User.countDocuments({ email: memberEmail }), 0);
    const envelope = mail.find(item => item.to === memberEmail);
    assert.ok(envelope, 'No activation mail reached the local sink');
    const activation = envelope.text.match(/https?:\/\/[^\s<>()]+\/activate\/[A-Za-z0-9_-]+/);
    assert.ok(activation && new URL(activation[0]).origin === origin, 'Expected a loopback activation link');
    const activationRoute = new URL(activation[0]).pathname;
    await posted(member, '/user' + activationRoute, () => member.goto(activation[0]));
    const user = await User.findOne({ email: memberEmail }).lean();
    assert.ok(user);
    steps.push('browser-registration-and-email-activation');

    await signIn(member, memberEmail);
    await expect(member.getByRole('button', { name: '提交试用申请', exact: true })).toBeVisible();
    const submitted = await posted(member, '/care/trial-requests',
      () => member.getByRole('button', { name: '提交试用申请', exact: true }).click());
    assert.equal((await submitted.json()).status, 'pending');
    await expect(member.getByText('已提交，等待审核。请回来查看进度。')).toBeVisible();
    await expect(member.getByRole('button', { name: '运营 · 试用审批' })).toHaveCount(0);
    steps.push('browser-submit-and-pending-status');

    const admin = await openPage();
    await signIn(admin, adminEmail);
    await admin.getByRole('button', { name: '运营 · 试用审批' }).click();
    const queue = admin.getByRole('list', { name: '待审核申请' });
    await expect(queue).toContainText('t***@example.test');
    await expect(queue).not.toContainText(memberEmail);
    await posted(admin, '/care/trial-approvals', () => queue.getByRole('button', { name: '批准该申请' }).click());
    await expect(admin.getByRole('list', { name: '最近审批记录' })).toContainText('待领取');
    steps.push('browser-admin-approves-masked-queue-row');

    await member.context().close();
    const returningMember = await openPage();
    await signIn(returningMember, memberEmail);
    await expect(returningMember.getByText(/已批准。请由家主/)).toBeVisible();
    await returningMember.getByPlaceholder('家庭或患者档案名称').fill('合成试用家庭');
    await posted(returningMember, '/care/families',
      () => returningMember.getByRole('button', { name: '新建家庭', exact: true }).click());
    const claim = () => posted(returningMember, '/care/trial-claims',
      () => returningMember.getByRole('button', { name: '开通体验', exact: true }).click());
    const receipt = await (await claim()).json();
    assert.equal(receipt.status, 'complete');
    assert.deepEqual(await (await claim()).json(), receipt);
    await returningMember.getByRole('button', { name: '刷新申请状态' }).click();
    await expect(returningMember.getByText(/资格已绑定家庭/)).toBeVisible();
    await admin.getByRole('button', { name: '刷新审批列表' }).click();
    await expect(admin.getByRole('list', { name: '最近审批记录' })).toContainText('已绑定家庭');

    const { store } = require('../../api/helpers/careBudgetRuntime');
    const encryption = require('../../api/helpers/careCrypto').fromEnvironment();
    const funding = await store.get(receipt.fundingId);
    const state = encryption.open(funding.sealed, `funding:${receipt.fundingId}`);
    const packs = Object.values(state.packs).filter(pack => pack.type === 'trial');
    assert.equal(packs.length, 1);
    assert.equal(packs[0].amount, 12);
    assert.equal(state.trialPending, false);
    assert.equal(await mongoose.connection.collection('caretrialapprovals').countDocuments({ _id: String(user._id) }), 1);
    assert.deepEqual(pageErrors, []);
    steps.push('browser-fresh-login-and-family-claim', 'mongo-single-trial-pack-after-replay');
    let commerce;
    if (process.env.CARE_TEST_WEB_COMMERCE === 'true') {
      const buyer = returningMember;
      await buyer.getByRole('button', { name: '套餐与订单', exact: true }).click();
      const shop = buyer.getByRole('region', { name: '套餐与订单' });
      const balance = value => expect(shop.getByText(new RegExp(`当前可用点数\\s*${value}\\s*点`))).toBeVisible();
      const orderRow = (panel, orderId) => panel.getByRole('listitem').filter({ hasText: orderId });
      const readShelf = () => shop.getByRole('button', { name: '刷新订单', exact: true }).click();
      const create = async label => (await posted(buyer, '/care/commerce/orders',
        () => shop.getByRole('button', { name: label, exact: true }).click())).json();
      const pay = order => posted(buyer, '/care/commerce/pay',
        () => orderRow(shop, order.id).getByRole('button', { name: '确认模拟付款', exact: true }).click());
      await expect(shop.getByRole('heading', { name: '家庭套餐 · 30 天' })).toBeVisible();
      await balance(16);
      const trialOriginal = packs[0];
      const first = await create('创建首购订单');
      assert.equal(first.status, 'pending');
      const { Family } = require('../../api/models/CareWorkspace');
      const originalFamily = await Family.findById(first.familyId).lean();
      const trialSubscription = encryption.open(originalFamily.sealed, `family:${first.familyId}`).subscription;
      await balance(16);
      const firstPayment = await pay(first);
      const paid = await firstPayment.json();
      assert.equal(paid.status, 'paid');
      assert.equal(paid.period.startsAt, paid.paidAt);
      assert.equal(paid.period.expiresAt - paid.period.startsAt, 30 * 86400000);
      await balance(116);
      const buyerAuth = await firstPayment.request().headerValue('authorization');
      const replayPayment = await buyer.request.post(origin + '/api/care/commerce/pay', {
        headers: { Authorization: buyerAuth }, data: { orderId: first.id }
      });
      assert.deepEqual(await replayPayment.json(), paid);
      const unauthorizedRefund = await buyer.request.post(origin + '/api/care/commerce/admin/refund', {
        headers: { Authorization: buyerAuth }, data: { orderId: first.id }
      });
      assert.equal(unauthorizedRefund.status(), 403);
      steps.push('browser-first-simulated-payment-immediate-activation-and-idempotent-credit');

      const renewal = await create('创建续购订单');
      const renewed = await (await pay(renewal)).json();
      assert.equal(renewed.period.startsAt, paid.period.expiresAt);
      await expect(orderRow(shop, renewal.id)).toContainText('已续购，待生效');
      await balance(116);
      const { createCareCommerce } = require('../../api/helpers/careCommerce');
      const atRenewal = await createCareCommerce({ now: () => renewed.period.startsAt })
        .overview(String(user._id), first.familyId);
      assert.equal(atRenewal.availablePoints, 100);
      assert.equal(atRenewal.subscription.state, 'active');
      steps.push('browser-renewal-queued-without-early-credit');

      await admin.getByRole('button', { name: '运营 · 模拟订单', exact: true }).click();
      const backoffice = admin.getByRole('region', { name: '模拟订单管理' });
      admin.on('dialog', dialog => dialog.accept());
      const refund = (order, expected = 200) => posted(admin, '/care/commerce/admin/refund',
        () => orderRow(backoffice, order.id).getByRole('button', { name: '模拟退款', exact: true }).click(),
        expected);
      assert.equal((await (await refund(first, 409)).json()).code, 'COMMERCE_REFUND_REVIEW');
      await expect(backoffice.getByRole('alert')).toContainText('需人工核对');
      const refundResponse = await refund(renewal);
      const refunded = await refundResponse.json();
      assert.deepEqual(refunded.reversal, { points: 100, subscriptionEndsAt: paid.period.expiresAt });
      await expect(orderRow(backoffice, renewal.id)).toContainText('已冲销 100 点');
      const replayRefund = await admin.request.post(origin + '/api/care/commerce/admin/refund', {
        headers: { Authorization: await refundResponse.request().headerValue('authorization') }, data: { orderId: renewal.id }
      });
      assert.deepEqual(await replayRefund.json(), refunded);
      await readShelf();
      await expect(orderRow(shop, renewal.id)).toContainText('已退款');
      await balance(116);
      assert.deepEqual((await (await refund(first)).json()).reversal,
        { points: 100, subscriptionEndsAt: trialSubscription.expiresAt });
      await readShelf();
      await balance(16);
      steps.push('browser-refund-reverses-only-that-order-and-preserves-trial');

      const after = encryption.open((await store.get(receipt.fundingId)).sealed, `funding:${receipt.fundingId}`);
      const finalFamily = await Family.findById(first.familyId).lean();
      assert.deepEqual(encryption.open(finalFamily.sealed, `family:${first.familyId}`).subscription, trialSubscription);
      assert.deepEqual(after.packs.find(pack => pack.type === 'trial'), trialOriginal);
      const reversed = after.packs.filter(pack => pack.type === 'purchased' && pack.revokedAt != null);
      assert.equal(reversed.length, 2);
      assert.equal(after.packs.length, 3);
      const commerceOrders = mongoose.connection.collection('carecommerceorders');
      assert.equal(await commerceOrders.countDocuments({ status: 'refunded' }), 2);
      await buyer.getByPlaceholder('家庭或患者档案名称').fill('合成首购家庭');
      const another = await (await posted(buyer, '/care/families',
        () => buyer.getByRole('button', { name: '新建家庭', exact: true }).click())).json();
      const openShop = buyer.getByRole('button', { name: '套餐与订单', exact: true });
      await openShop.click();
      await openShop.click();
      await shop.getByRole('combobox').selectOption(another.id);
      await balance(0);
      const noTrialOrder = await create('创建首购订单');
      const noTrialFamily = await Family.findById(another.id).lean();
      const familyContext = `family:${another.id}`;
      const cleanState = encryption.open(noTrialFamily.sealed, familyContext);
      // Force a conflicting activation receipt after the transaction attempts
      // to write the new wallet and points. Only this disposable DB is modified.
      await Family.collection.updateOne({ _id: another.id }, { $set: {
        sealed: encryption.seal({ ...cleanState, subscriptionReceipts: { [noTrialOrder.id]: 'synthetic-conflict' } },
          familyContext)
      } });
      const failedPay = await posted(buyer, '/care/commerce/pay',
        () => orderRow(shop, noTrialOrder.id).getByRole('button', { name: '确认模拟付款', exact: true }).click(), 409);
      assert.equal((await failedPay.json()).code, 'SUBSCRIPTION_RECEIPT_REUSED');
      const { Funding } = require('../../api/helpers/careBudgetRuntime');
      assert.equal(await Funding.countDocuments({ familyId: another.id }), 0);
      assert.equal((await commerceOrders.findOne({ _id: noTrialOrder.id })).status, 'pending');
      assert.equal(encryption.open((await Family.findById(another.id).lean()).sealed, familyContext).subscription, null);
      await Family.collection.updateOne({ _id: another.id }, { $set: {
        sealed: encryption.seal(cleanState, familyContext)
      } });
      assert.equal((await (await pay(noTrialOrder)).json()).status, 'paid');
      await balance(100);
      assert.equal(await Funding.countDocuments({ familyId: another.id }), 1);
      steps.push('mongo-rolls-back-wallet-and-order-on-activation-failure', 'browser-retries-the-original-order-for-a-new-family');

      assert.deepEqual(pageErrors, []);
      commerce = { firstOrderPoints: 100, renewalPoints: 100, reversedOrders: 2,
        originalTrialPoints: 12, originalTrialExpiryPreserved: true, atomicRollbackAndRetry: true };
    }
    console.log(JSON.stringify({ result: 'passed', steps, trialUnits: packs[0].amount,
      mailTransport: 'in-memory', transport: edgeOrigin ? 'caddy-https-strip-api-prefix' : 'direct-http',
      blockedExternal, pageErrors: pageErrors.length, commerce }));
  } finally {
    if (browser) await browser.close();
    if (server) await new Promise(resolve => server.close(resolve));
    assert.equal(mongoose.connection.name, database);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}

main().catch(error => {
  // Do not print browser payloads, identity tokens or activation links.
  console.error(error.name, String(error.message).split('\n')[0]
    .replace(/\/activate\/[A-Za-z0-9_-]+/g, '/activate/[redacted]'));
  process.exitCode = 1;
});
