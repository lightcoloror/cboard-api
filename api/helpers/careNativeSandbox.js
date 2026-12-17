'use strict';

const { createHash, createHmac, timingSafeEqual } = require('node:crypto');
const mongoose = require('mongoose');
const { createCareCommerce, NATIVE_CHANNEL, NATIVE_ORDERS } = require('./careCommerce');
const { fail } = require('./carePolicy');

const NOTICE_ROUTE = '/care/commerce/native/notify';
const ORDERS = 'carecommerceorders';
const orderPattern = /^order-[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;

function commerceEnabled(env = process.env, database = mongoose.connection.name) {
  return env.NODE_ENV !== 'production' && env.CARE_NEXT_ENABLED === 'true' &&
    env.CARE_COLLABORATION_ENABLED === 'true' && env.CARE_LIFECYCLE_TRANSACTIONS_ENABLED === 'true' &&
    env.CARE_COMMERCE_SIMULATED_ENABLED === 'true' &&
    /^mongodb:\/\/(?:127\.0\.0\.1|localhost):\d+\/care_(?:test|sandbox)_[a-z0-9_]+$/.test(env.MONGO_URL || '') &&
    env.MONGO_URL.endsWith('/' + database);
}

function nativeEnabled(env = process.env, database = mongoose.connection.name) {
  return commerceEnabled(env, database) && env.CARE_NATIVE_SIMULATED_ENABLED === 'true' &&
    digestPattern.test(env.CARE_NATIVE_SIMULATION_SECRET || '');
}

function createNativeSandbox({ connection = mongoose.connection, env = process.env, now = Date.now,
  commerce = createCareCommerce({ connection, now }) } = {}) {
  const orders = connection.collection(ORDERS);
  const provider = connection.collection(NATIVE_ORDERS);

  function requireNative() {
    if (!nativeEnabled(env, connection.name)) fail(503, 'CARE_NATIVE_DISABLED');
  }

  function sign({ event, orderId, reference }) {
    return createHmac('sha256', Buffer.from(env.CARE_NATIVE_SIMULATION_SECRET, 'hex'))
      .update(JSON.stringify([event, orderId, reference])).digest('hex');
  }

  async function apply(record, event) {
    if (record.pendingEvent !== event) return;
    if (event === 'payment') await commerce.pay(record.accountId, record._id, record.paymentId);
    else await commerce.refund(record.refundActor, record._id, { nativeRefundId: record.refundId });
    await provider.updateOne({ _id: record._id, pendingEvent: event },
      { $unset: { pendingEvent: '', nextCheckAt: '', lastError: '' } });
  }

  async function notice(body) {
    requireNative();
    const { event, orderId, reference, signature } = body;
    if (!orderPattern.test(orderId) || !['payment', 'refund'].includes(event) ||
      typeof reference !== 'string' || !digestPattern.test(signature || '') ||
      !timingSafeEqual(Buffer.from(sign(body), 'hex'), Buffer.from(signature, 'hex'))) {
      fail(401, 'CARE_NATIVE_NOTICE_INVALID');
    }
    const field = event === 'payment' ? 'paymentId' : 'refundId';
    const record = await provider.findOne({ _id: orderId, [field]: reference });
    if (!record || (event === 'refund' && record.state !== 'refunded')) fail(409, 'CARE_NATIVE_NOTICE_MISMATCH');
    await apply(record, event);
    return { accepted: true };
  }

  async function checkout(owner, orderId) {
    requireNative();
    if (!orderPattern.test(orderId)) fail(400, 'INVALID_COMMERCE_ORDER');
    const order = await orders.findOne({ _id: orderId, accountId: owner, channel: NATIVE_CHANNEL });
    if (!order) fail(404, 'COMMERCE_ORDER_NOT_FOUND');
    if (order.status !== 'pending') fail(409, 'COMMERCE_ORDER_CHANGED');
    const seed = { accountId: owner, amountFen: order.plan.amountFen, currency: order.plan.currency, state: 'pending' };
    await provider.updateOne({ _id: orderId }, { $setOnInsert: seed }, { upsert: true });
    return { codeUrl: `https://native-fixture.invalid/tuyujia/${orderId}`, simulation: true };
  }

  async function recordResult(orderId, event, owner, { waitForNotice = false } = {}) {
    requireNative();
    if (!orderPattern.test(orderId)) fail(400, 'INVALID_COMMERCE_ORDER');
    const payment = event === 'payment';
    if ((payment && !owner) || (!payment && event !== 'refund')) fail(400, 'CARE_NATIVE_EVENT_INVALID');
    const select = payment ? { _id: orderId, accountId: owner } : { _id: orderId };
    const from = payment ? 'pending' : 'refund_pending';
    const to = payment ? 'paid' : 'refunded';
    const at = now();
    const fields = payment ? {
      paymentId: createHash('sha256').update(`care-native:${orderId}`).digest('hex'), providerPaidAt: at
    } : { providerRefundedAt: at };
    await provider.updateOne({ ...select, state: from },
      { $set: { ...fields, state: to, pendingEvent: event, nextCheckAt: at + (waitForNotice ? 5000 : 0) } });
    const record = await provider.findOne({ ...select, state: to });
    if (!record) fail(409, 'CARE_NATIVE_RESULT_MISMATCH');
    return record;
  }

  async function simulate(orderId, event, owner) {
    const record = await recordResult(orderId, event, owner, { waitForNotice: true });
    const reference = event === 'payment' ? record.paymentId : record.refundId;
    const body = { event, orderId, reference };
    const port = Number(env.PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) fail(503, 'CARE_NATIVE_NOTICE_PENDING');
    let response;
    try {
      response = await fetch(`http://127.0.0.1:${port}${NOTICE_ROUTE}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, signature: sign(body) }), signal: AbortSignal.timeout(5000)
      });
    } catch (_) {
      fail(503, 'CARE_NATIVE_NOTICE_PENDING');
    }
    if (response.status === 409) {
      const rejected = await response.json();
      if (rejected.code === 'COMMERCE_REFUND_REVIEW') fail(409, rejected.code);
    }
    if (!response.ok) fail(503, 'CARE_NATIVE_NOTICE_PENDING');
    return { accepted: true };
  }

  async function reconcile() {
    requireNative();
    const records = await provider.find({ pendingEvent: { $in: ['payment', 'refund'] }, nextCheckAt: { $lte: now() } })
      .sort({ nextCheckAt: 1, _id: 1 }).limit(20).toArray();
    for (const record of records) {
      try {
        await apply(record, record.pendingEvent);
      } catch (error) {
        await provider.updateOne({ _id: record._id, pendingEvent: record.pendingEvent }, {
          $set: { nextCheckAt: now() + 60000,
            lastError: /^[A-Z_]+$/.test(error.code || '') ? error.code : 'CARE_NATIVE_UNAVAILABLE' }
        });
      }
    }
  }

  return { checkout, notice, recordResult, simulate, reconcile, sign };
}

function startNativeReconciliation(connection = mongoose.connection) {
  let running = false;
  const tick = async () => {
    if (running || connection.readyState !== 1 || !nativeEnabled(process.env, connection.name)) return;
    running = true;
    try {
      await createNativeSandbox({ connection }).reconcile();
    } catch (_) {
      console.warn('Native sandbox reconciliation will retry.');
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, 15000);
  timer.unref();
  connection.on('connected', tick);
  void tick();
  return () => {
    clearInterval(timer);
    connection.removeListener('connected', tick);
  };
}

module.exports = { commerceEnabled, nativeEnabled, createNativeSandbox, startNativeReconciliation };
