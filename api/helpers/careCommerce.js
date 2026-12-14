'use strict';

const { createHash } = require('crypto');
const mongoose = require('mongoose');
const { Family, Account } = require('../models/CareWorkspace');
const { createCareBudget } = require('./careBudget');
const { Funding } = require('./careBudgetRuntime');
const { createCareSubscription } = require('./careSubscription');
const { createCareFamilyLifecycle } = require('./careFamilyLifecycle');
const { DAY, entitlement, fail } = require('./carePolicy');

const plan = Object.freeze({ id: 'care-sandbox-30', days: 30, amountFen: 990, points: 100, currency: 'CNY' });
const NATIVE_CHANNEL = 'native_fixture';
const NATIVE_ORDERS = 'carenativeorders';
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id);
const stableId = (prefix, ...parts) => prefix + '-' +
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 40);
const matched = result => (result.matchedCount ?? result.result?.n) === 1;

function publicOrder({ _id, familyId, accountId, status, plan: terms, createdAt, paidAt, refundedAt, period, reversal,
  channel, nativeRefundPending }) {
  return { id: _id, familyId, accountId, status, plan: terms, createdAt, paidAt, refundedAt, period, reversal,
    channel, nativeRefundPending };
}

function createCareCommerce({
  connection = mongoose.connection, encryption = require('./careCrypto').fromEnvironment(),
  lifecycle = createCareFamilyLifecycle({ connection }), now = Date.now
} = {}) {
  const orders = connection.collection('carecommerceorders');
  const funds = Funding.collection;
  const families = Family.collection;
  const accounts = Account.collection;

  function decode(family) {
    return encryption.open(family.sealed, `family:${family._id}`);
  }

  function budget(session, at) {
    return createCareBudget({
      encryption, now: () => at,
      store: {
        get: id => funds.findOne({ _id: id }, { session }),
        create: async doc => { await funds.insertOne(doc, { session }); return true; },
        cas: async (id, rev, doc) => matched(await funds.updateOne({ _id: id, rev }, { $set: doc }, { session }))
      }
    });
  }

  async function trialFor(owner, familyId, session) {
    const account = await accounts.findOne({ _id: owner }, { session });
    if (!account) return null;
    const claim = encryption.open(account.sealed, `account:${owner}`).trialClaim;
    return claim?.familyId === familyId ? claim : null;
  }

  async function readOrder(id, select = {}, session) {
    if (!validId(id)) fail(400, 'INVALID_COMMERCE_ORDER');
    const order = await orders.findOne({ _id: id, ...select }, { session });
    if (!order) fail(404, 'COMMERCE_ORDER_NOT_FOUND');
    return order;
  }

  async function ownerFamily(owner, familyId) {
    if (!validId(familyId)) fail(400, 'INVALID_FAMILY');
    const family = await families.findOne({ _id: familyId, owner });
    if (!family || (family.closure && family.closure.status !== 'open')) fail(404, 'FAMILY_ACCESS_DENIED');
    return family;
  }

  async function saveOrder(order, updates, session) {
    if (!matched(await orders.updateOne({ _id: order._id, status: order.status }, { $set: updates }, { session }))) {
      fail(409, 'RETRY_CONCURRENT_CHANGE');
    }
    return publicOrder({ ...order, ...updates });
  }

  return {
    async overview(owner, familyId) {
      const family = await ownerFamily(owner, familyId);
      const at = now();
      const state = decode(family);
      const trial = await trialFor(owner, familyId);
      const paidFundingId = stableId('commerce-funding', familyId, owner);
      const snapshots = [];
      for (const id of new Set([trial?.fundingId, paidFundingId].filter(Boolean))) {
        if (await funds.findOne({ _id: id, owner, familyId })) {
          snapshots.push(await budget(undefined, at).snapshot(id, owner, null));
        }
      }
      const records = await orders.find({ familyId, accountId: owner }).sort({ createdAt: -1, _id: 1 }).limit(50).toArray();
      return { plan, subscription: entitlement(state.subscription, at),
        availablePoints: snapshots.reduce((sum, item) => sum + item.available, 0),
        orders: records.map(publicOrder) };
    },
    async list() {
      return { orders: (await orders.find({}).sort({ createdAt: -1, _id: 1 }).limit(100).toArray()).map(publicOrder) };
    },
    async create(owner, { familyId, requestId }, { native = false } = {}) {
      if (!validId(familyId) || !validId(requestId)) fail(400, 'INVALID_COMMERCE_ORDER');
      const id = stableId('order', owner, familyId, requestId);
      return lifecycle.withOpenFamilyAccounts(familyId, [owner], async (session, family) => {
        if (family.owner !== owner) fail(404, 'FAMILY_ACCESS_DENIED');
        const prior = await orders.findOne({ _id: id }, { session });
        if (prior) return publicOrder(prior);
        const order = { _id: id, familyId, accountId: owner, plan, status: 'pending', createdAt: now() };
        if (native) order.channel = NATIVE_CHANNEL;
        await orders.insertOne(order, { session });
        return publicOrder(order);
      });
    },
    async pay(owner, orderId, nativePaymentId) {
      const initial = await readOrder(orderId, { accountId: owner });
      return lifecycle.withOpenFamilyAccounts(initial.familyId, [owner], async (session, family) => {
        if (family.owner !== owner) fail(404, 'FAMILY_ACCESS_DENIED');
        const order = await readOrder(orderId, { accountId: owner }, session);
        if (order.channel === NATIVE_CHANNEL) {
          if (!nativePaymentId) fail(409, 'CARE_NATIVE_CHECKOUT_REQUIRED');
          const record = await connection.collection(NATIVE_ORDERS).findOne({ _id: orderId, accountId: owner,
            paymentId: nativePaymentId, state: { $in: ['paid', 'refund_pending', 'refunded'] },
            amountFen: order.plan.amountFen, currency: order.plan.currency }, { session });
          if (!record) fail(409, 'CARE_NATIVE_PAYMENT_MISMATCH');
          if (order.nativePaymentId === nativePaymentId) return publicOrder(order);
        } else if (nativePaymentId) fail(409, 'CARE_NATIVE_PAYMENT_MISMATCH');
        if (order.status === 'paid' && !nativePaymentId) return publicOrder(order);
        if (order.status !== 'pending') fail(409, 'COMMERCE_ORDER_CHANGED');
        if (await orders.findOne({ familyId: family._id, nativeRefundPending: true }, { session })) {
          fail(409, 'CARE_NATIVE_REFUND_PENDING');
        }
        const at = now();
        const base = decode(family);
        const trial = await trialFor(owner, family._id, session);
        if (trial && trial.status !== 'complete') fail(409, 'TRIAL_PENDING_ACTIVATION');
        const trialWindow = trial && base.subscription?.expiresAt === trial.subscriptionExpiresAt &&
          base.subscriptionReceipts?.[trial.subscriptionReceiptId] && !base.commerceOrderId;
        const isRenewal = entitlement(base.subscription, at).state === 'active' && !trialWindow;
        const start = isRenewal ? base.subscription.expiresAt : at;
        const end = start + order.plan.days * DAY;
        const fundingId = trial?.fundingId || stableId('commerce-funding', family._id, owner);
        const wallet = budget(session, at);
        const currentFunding = await funds.findOne({ _id: fundingId }, { session });
        if (currentFunding && (currentFunding.owner !== owner || currentFunding.familyId !== family._id)) {
          fail(409, 'COMMERCE_FUNDING_CHANGED');
        }
        if (!currentFunding) {
          if (trial) fail(503, 'COMMERCE_FUNDING_CHANGED');
          await wallet.provision(fundingId, { owner, familyId: family._id, kind: 'family', weeklyLimit: 0,
            startsAt: start, expiresAt: end });
        }
        await wallet.addPack(fundingId, { id: orderId, type: 'purchased', amount: order.plan.points,
          startsAt: start, expiresAt: end });

        let after;
        const subscription = createCareSubscription({ encryption, store: {
          getFamily: id => families.findOne({ _id: id }, { session }),
          async casFamily(id, rev, doc) {
            const next = encryption.open(doc.sealed, `family:${id}`);
            next.commerceOrderId = orderId;
            after = next.subscription;
            const version = rev === 0 ? { $or: [{ rev: 0 }, { rev: { $exists: false } }] } : { rev };
            return matched(await families.updateOne({ _id: id, ...version },
              { $set: { ...doc, sealed: encryption.seal(next, `family:${id}`) } }, { session }));
          }
        } });
        await subscription.activate({ familyId: family._id, payerId: owner, receiptId: orderId,
          startsAt: start, expiresAt: end, expectedOwner: owner, replaceWindow: !isRenewal });
        return saveOrder(order, { status: 'paid', paidAt: at, fundingId, period: { startsAt: start, expiresAt: end },
          ...(nativePaymentId ? { nativePaymentId } : {}),
          before: { subscription: base.subscription || null, payerId: base.payerId || null, orderId: base.commerceOrderId || null },
          after }, session);
      });
    },
    async refund(actor, orderId, { prepareNative = false, nativeRefundId } = {}) {
      const initial = await readOrder(orderId);
      return lifecycle.withOpenFamilyAccounts(initial.familyId, [actor, initial.accountId], async (session, family) => {
        const order = await readOrder(orderId, {}, session);
        const native = order.channel === NATIVE_CHANNEL;
        if (native !== Boolean(prepareNative || nativeRefundId)) fail(409, 'CARE_NATIVE_REFUND_ROUTE_REQUIRED');
        const provider = connection.collection(NATIVE_ORDERS);
        if (nativeRefundId) {
          const record = await provider.findOne({ _id: orderId, refundId: nativeRefundId,
            refundActor: actor, state: 'refunded', paymentId: order.nativePaymentId }, { session });
          if (!record) fail(409, 'CARE_NATIVE_REFUND_MISMATCH');
        }
        if (order.status === 'refunded') return publicOrder(order);
        if (prepareNative && order.nativeRefundPending) return publicOrder(order);
        const at = now();
        const state = decode(family);
        if (order.status !== 'paid' || order.period.expiresAt <= at || state.commerceOrderId !== orderId ||
          family.owner !== order.accountId || state.payerId !== order.accountId ||
          state.subscription?.startsAt !== order.after.startsAt || state.subscription?.expiresAt !== order.after.expiresAt) {
          fail(409, 'COMMERCE_REFUND_REVIEW');
        }
        const fundsReversed = await budget(session, at).reversePurchasedPack(order.fundingId, orderId,
          { at, activePeriod: order.period.startsAt <= at, checkOnly: prepareNative });
        if (prepareNative) {
          const update = await provider.updateOne({ _id: orderId, state: 'paid', paymentId: order.nativePaymentId },
            { $set: { state: 'refund_pending', refundId: stableId('refund', orderId), refundActor: actor },
              $unset: { pendingEvent: '', nextCheckAt: '' } }, { session });
          if (!matched(update)) fail(409, 'CARE_NATIVE_REFUND_MISMATCH');
          return saveOrder(order, { nativeRefundPending: true }, session);
        }
        state.subscription = order.before.subscription;
        state.payerId = order.before.payerId;
        state.commerceOrderId = order.before.orderId;
        const update = await families.updateOne({ _id: family._id },
          { $set: { sealed: encryption.seal(state, `family:${family._id}`) }, $inc: { rev: 1 } }, { session });
        if (!matched(update)) fail(409, 'RETRY_CONCURRENT_CHANGE');
        return saveOrder(order, { status: 'refunded', refundedAt: at, refundActor: actor,
          ...(nativeRefundId ? { nativeRefundPending: false, nativeRefundId } : {}),
          reversal: { points: fundsReversed.reversedPoints, subscriptionEndsAt: state.subscription?.expiresAt || null } }, session);
      });
    }
  };
}

module.exports = { createCareCommerce, NATIVE_CHANNEL, NATIVE_ORDERS };
