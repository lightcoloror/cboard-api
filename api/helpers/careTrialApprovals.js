'use strict';

const { DAY, fail } = require('./carePolicy');
const { isValidMainlandChinaPhone, normalizeMainlandChinaPhone } = require('./userPhone');

const valid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value) &&
  !['__proto__', 'constructor', 'prototype'].includes(value);

function trialStatus(row, time) {
  if (!row) return 'none';
  if (row.claimId) return 'bound';
  if (row.revokedAt != null) return row.approvedAt == null ? 'rejected' : 'revoked';
  if (row.approvedAt == null && row.requestedAt != null) return 'pending';
  return row.claimUntil <= time ? 'expired' : 'approved';
}

function pendingRequest(accountId, requestedAt) {
  if (!valid(accountId) || !Number.isSafeInteger(requestedAt) || requestedAt < 1) {
    fail(400, 'INVALID_TRIAL_APPROVAL');
  }
  return { _id: accountId, requestedAt, approvedAt: null, revokedAt: null, claimId: null };
}

function lookupFilter(body, ObjectId) {
  if (['accountId', 'email', 'phone'].filter(key => body[key] !== undefined).length !== 1) {
    fail(400, 'INVALID_TRIAL_APPROVAL');
  }
  if (typeof body.accountId === 'string' && /^[a-f0-9]{24}$/.test(body.accountId)) return { _id: new ObjectId(body.accountId) };
  if (typeof body.email === 'string') {
    const email = body.email.trim().toLowerCase();
    if (email.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(email)) return { email };
  }
  if (typeof body.phone === 'string' && /^\d{11}$/.test(body.phone.trim()) && isValidMainlandChinaPhone(body.phone)) {
    return { phone: normalizeMainlandChinaPhone(body.phone.trim()) };
  }
  fail(400, 'INVALID_TRIAL_APPROVAL');
}

function createCareTrialApprovals({ collection, now = Date.now, session }) {
  const sessionOptions = session ? { session } : {};
  async function read(accountId) {
    const row = await collection.findOne({ _id: accountId }, sessionOptions);
    return {
      status: trialStatus(row, now()),
      ...(Number.isSafeInteger(row?.requestedAt) ? { requestedAt: row.requestedAt } : {}),
      ...(Number.isSafeInteger(row?.claimUntil) ? { claimUntil: row.claimUntil } : {})
    };
  }
  return {
    read,
    async submit(accountId) {
      if (!valid(accountId)) fail(400, 'INVALID_TRIAL_APPROVAL');
      try {
        await collection.updateOne({ _id: accountId }, {
          $setOnInsert: { requestedAt: now(), approvedAt: null, claimUntil: null, familyId: null,
            claimId: null, boundAt: null, revokedAt: null }
        }, { upsert: true, ...sessionOptions });
      } catch (error) {
        if (session || error.code !== 11000) throw error;
      }
      return read(accountId);
    },
    async approve(actor, { accountId, familyId = null, claimUntil, requestedAt }) {
      const approvedAt = now();
      if (!valid(actor) || !valid(accountId) || (familyId !== null && !valid(familyId)) ||
          !Number.isSafeInteger(claimUntil) || claimUntil <= approvedAt) fail(400, 'INVALID_TRIAL_APPROVAL');
      try {
        const fromQueue = requestedAt !== undefined;
        const filter = fromQueue ? pendingRequest(accountId, requestedAt) : { _id: accountId, claimId: null };
        const result = await collection.updateOne(filter, {
          $set: { familyId, claimUntil, approvedAt, approvedBy: actor, revokedAt: null, revokedBy: null },
          $setOnInsert: { claimId: null, boundAt: null }
        }, { upsert: !fromQueue, ...sessionOptions });
        if (fromQueue && !(result.matchedCount ?? result.result?.n)) fail(409, 'TRIAL_REQUEST_CHANGED');
      } catch (error) {
        if (error.code === 11000) fail(409, 'TRIAL_APPROVAL_ALREADY_BOUND');
        throw error;
      }
      return { accountId, familyId, claimUntil };
    },
    async rejectRequest(actor, { accountId, requestedAt }) {
      if (!valid(actor)) fail(400, 'INVALID_TRIAL_APPROVAL');
      const result = await collection.updateOne(pendingRequest(accountId, requestedAt),
        { $set: { revokedAt: now(), revokedBy: actor } });
      if (!(result.matchedCount ?? result.result?.n)) fail(409, 'TRIAL_REQUEST_CHANGED');
      return { accountId, status: 'rejected' };
    },
    async revoke(actor, accountId) {
      if (!valid(actor) || !valid(accountId)) fail(400, 'INVALID_TRIAL_APPROVAL');
      const result = await collection.updateOne({ _id: accountId, claimId: null, revokedAt: null },
        { $set: { revokedAt: now(), revokedBy: actor } });
      if (!(result.matchedCount ?? result.result?.n)) {
        const existing = await collection.findOne({ _id: accountId });
        if (!existing) fail(404, 'TRIAL_APPROVAL_NOT_FOUND');
        if (existing.claimId) fail(409, 'TRIAL_APPROVAL_ALREADY_BOUND');
        if (!existing.revokedAt) fail(409, 'RETRY_CONCURRENT_CHANGE');
      }
      return { accountId, revoked: true };
    },
    async bind(accountId, familyId, claimId, startedAt) {
      const result = await collection.findOneAndUpdate({ _id: accountId, claimId: null, revokedAt: null,
        claimUntil: { $gt: startedAt }, familyId: { $in: [null, familyId] } },
        { $set: { familyId, claimId, boundAt: startedAt } }, { returnOriginal: false });
      const bound = result && (result.value === undefined ? result : result.value);
      if (bound) return bound.boundAt;
      // The binding may have committed before the caller received its result.
      const previous = await collection.findOne({ _id: accountId, familyId, claimId });
      if (!previous) fail(403, 'TRIAL_APPROVAL_REQUIRED');
      return previous.boundAt;
    }
  };
}

function createRuntime({ connection, now = Date.now } = {}) {
  const mongoose = require('mongoose');
  connection = connection || mongoose.connection;
  const ObjectId = mongoose.Types.ObjectId;
  const users = connection.collection('users');
  const collection = connection.collection('caretrialapprovals');
  const store = createCareTrialApprovals({ collection, now });
  return {
    ...store,
    async submit(accountId) {
      if (process.env.CARE_LIFECYCLE_TRANSACTIONS_ENABLED !== 'true') return store.submit(accountId);
      const { createCareFamilyLifecycle } = require('./careFamilyLifecycle');
      return createCareFamilyLifecycle({ connection }).withOpenAccount(accountId,
        session => createCareTrialApprovals({ collection, session, now }).submit(accountId));
    },
    async approve(actor, body) {
      const fromQueue = body.action === 'approve-request';
      if (fromQueue) {
        pendingRequest(body.accountId, body.requestedAt);
        if (body.familyId !== undefined) fail(400, 'INVALID_TRIAL_APPROVAL');
      }
      const lookup = lookupFilter(body, ObjectId);
      if ((body.claimUntil === undefined) === (body.validDays === undefined) ||
          (body.validDays !== undefined && (!Number.isSafeInteger(body.validDays) || body.validDays < 1))) {
        fail(400, 'INVALID_TRIAL_APPROVAL');
      }
      const claimUntil = body.claimUntil ?? (now() + body.validDays * DAY);
      const matches = await users.find(lookup, { projection: { _id: 1 } }).limit(2).toArray();
      if (!matches.length) fail(404, 'TRIAL_ACCOUNT_NOT_FOUND');
      if (matches.length !== 1) fail(409, 'TRIAL_ACCOUNT_AMBIGUOUS');
      const accountId = String(matches[0]._id);
      const approveExistingUser = async session => {
        const user = await users.findOne({ ...lookup, _id: matches[0]._id },
          { projection: { _id: 1 }, ...(session ? { session } : {}) });
        if (!user) fail(404, 'TRIAL_ACCOUNT_NOT_FOUND');
        return createCareTrialApprovals({ collection, session, now }).approve(actor,
          { familyId: body.familyId, accountId, claimUntil, requestedAt: fromQueue ? body.requestedAt : undefined });
      };
      if (process.env.CARE_LIFECYCLE_TRANSACTIONS_ENABLED === 'true') {
        const { createCareFamilyLifecycle } = require('./careFamilyLifecycle');
        return createCareFamilyLifecycle({ connection }).withOpenFamilyAccounts(null, [accountId], approveExistingUser);
      }
      return approveExistingUser();
    },
    async list() {
      const pending = await collection.find({ requestedAt: { $exists: true }, approvedAt: null, revokedAt: null, claimId: null })
        .sort({ requestedAt: 1, _id: 1 }).limit(100).toArray();
      const recent = pending.length === 100 ? [] : await collection.find({ _id: { $nin: pending.map(row => row._id) } })
        .sort({ approvedAt: -1, _id: 1 }).limit(100 - pending.length).toArray();
      const rows = [...pending, ...recent];
      const ids = rows.filter(row => /^[a-f0-9]{24}$/.test(String(row._id))).map(row => new ObjectId(row._id));
      const accounts = await users.find({ _id: { $in: ids } }, { projection: { email: 1 } }).toArray();
      const emailById = new Map(accounts.map(account => [String(account._id), account.email]));
      const time = now();
      return rows.map(row => {
        const email = emailById.get(row._id);
        const separator = typeof email === 'string' ? email.lastIndexOf('@') : -1;
        return { accountId: row._id, familyId: row.familyId, approvedAt: row.approvedAt, claimUntil: row.claimUntil,
          ...(Number.isSafeInteger(row.requestedAt) ? { requestedAt: row.requestedAt } : {}),
          status: trialStatus(row, time),
          emailHint: separator > 0 ? `${email[0]}***${email.slice(separator)}` : null };
      });
    }
  };
}

module.exports = { createCareTrialApprovals, createRuntime };
