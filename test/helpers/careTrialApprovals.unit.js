'use strict';

const assert = require('assert').strict;
const { createCareTrialApprovals, createRuntime } = require('../../api/helpers/careTrialApprovals');

describe('care trial approval persistence contract', function() {
  it('resolves registered identifiers uniquely, converts days, and lists masked approvals', async function() {
    const id = 'a'.repeat(24);
    const expectedEmail = 'member@example.test';
    let found = [{ _id: id }];
    let lastUpdate;
    const lookups = [];
    const users = {
      find(query) {
        if (query._id?.$in) return { toArray: async () => [{ _id: id, email: expectedEmail }] };
        lookups.push(query);
        return { limit: n => { assert.equal(n, 2); return { toArray: async () => found }; } };
      },
      findOne: async query => query._id === id ? { _id: id } : null
    };
    const approvals = {
      async updateOne(filter, value) { assert.equal(filter._id, id); lastUpdate = value.$set; },
      find: query => ({ sort: () => ({ limit: n => {
        assert.equal(n, 100);
        return { toArray: async () => query.requestedAt ? [] : [{ _id: id, ...lastUpdate }] };
      } }) })
    };
    const store = createRuntime({ connection: { collection: name => name === 'users' ? users : approvals }, now: () => 1000 });
    await store.approve('admin', { email: 'Member@Example.Test', validDays: 7 });
    assert.deepEqual(lookups.at(-1), { email: expectedEmail });
    assert.deepEqual(await store.list(), [{ accountId: id, familyId: null, approvedAt: 1000,
      claimUntil: 1000 + 7 * 86400000, status: 'approved', emailHint: 'm***@example.test' }]);
    await store.approve('admin', { phone: '13900000000', validDays: 1 });
    assert.deepEqual(lookups.at(-1), { phone: '13900000000' });
    found = [{ _id: id }, { _id: 'b'.repeat(24) }];
    await assert.rejects(store.approve('admin', { phone: '13900000000', validDays: 1 }), error => error.code === 'TRIAL_ACCOUNT_AMBIGUOUS');
    await assert.rejects(store.approve('admin', { accountId: id, email: expectedEmail, validDays: 1 }), error => error.code === 'INVALID_TRIAL_APPROVAL');
  });

  it('atomically binds an approved unbound family and recovers the same receipt after expiry', async function() {
    let row;
    const collection = {
      async findOneAndUpdate(filter, { $set }, options) {
        assert.deepEqual(options, { returnOriginal: false });
        assert.deepEqual(filter, { _id: 'member', claimId: null, revokedAt: null,
          claimUntil: { $gt: filter.claimUntil.$gt }, familyId: { $in: [null, $set.familyId] } });
        if (row) return { value: null };
        row = $set;
        return { value: row };
      },
      async findOne(query) { return row.familyId === query.familyId && row.claimId === query.claimId ? row : null; }
    };
    const store = createCareTrialApprovals({ collection });
    assert.equal(await store.bind('member', 'first-family', 'claim-a', 1000), 1000);
    assert.equal(await store.bind('member', 'first-family', 'claim-a', 9000), 1000);
    await assert.rejects(store.bind('member', 'other-family', 'claim-b', 2000), error => error.code === 'TRIAL_APPROVAL_REQUIRED');
  });

  it('stores unassigned approvals and prevents overwriting a binding or revoking it mid-claim', async function() {
    let update;
    const collection = {
      async updateOne(filter, value, options) {
        if (update && options?.upsert) throw Object.assign(new Error('duplicate'), { code: 11000 });
        if (!options?.upsert) return { matchedCount: 0 };
        assert.deepEqual(filter, { _id: 'member', claimId: null });
        update = value;
      },
      async findOne() { return { claimId: 'claim-a' }; }
    };
    const store = createCareTrialApprovals({ collection, now: () => 1000 });
    assert.deepEqual(await store.approve('admin', { accountId: 'member', claimUntil: 1200 }),
      { accountId: 'member', familyId: null, claimUntil: 1200 });
    assert.equal(update.$set.approvedBy, 'admin');
    await assert.rejects(store.approve('admin', { accountId: 'member', claimUntil: 1300 }), error => error.code === 'TRIAL_APPROVAL_ALREADY_BOUND');
    await assert.rejects(store.revoke('admin', 'member'), error => error.code === 'TRIAL_APPROVAL_ALREADY_BOUND');
    await assert.rejects(store.approve('admin', { accountId: 'member', claimUntil: 999 }), error => error.code === 'INVALID_TRIAL_APPROVAL');
  });

  it('submits pending requests idempotently, reads all statuses, and rethrows duplicate errors in a session', async function() {
    const rows = new Map();
    const collection = {
      async updateOne(filter, value, options) {
        assert.deepEqual(options, { upsert: true });
        if (!rows.has(filter._id)) {
          rows.set(filter._id, { _id: filter._id, ...value.$setOnInsert });
        }
        return { matchedCount: 1 };
      },
      async findOne(query) {
        return rows.get(query._id) || null;
      }
    };
    let currentTime = 1000;
    const store = createCareTrialApprovals({ collection, now: () => currentTime });

    assert.deepEqual(await store.read('missing'), { status: 'none' });
    assert.deepEqual(await store.submit('req-user'), { status: 'pending', requestedAt: 1000 });
    currentTime = 2000;
    assert.deepEqual(await store.submit('req-user'), { status: 'pending', requestedAt: 1000 });

    rows.set('approved-user', { _id: 'approved-user', requestedAt: 1000, approvedAt: 1500, claimUntil: 3000, claimId: null, revokedAt: null });
    assert.deepEqual(await store.read('approved-user'), { status: 'approved', requestedAt: 1000, claimUntil: 3000 });

    currentTime = 3000;
    assert.deepEqual(await store.read('approved-user'), { status: 'expired', requestedAt: 1000, claimUntil: 3000 });

    rows.set('bound-user', { _id: 'bound-user', requestedAt: 1000, approvedAt: 1500, claimUntil: 5000, claimId: 'claim-1', revokedAt: null });
    assert.deepEqual(await store.read('bound-user'), { status: 'bound', requestedAt: 1000, claimUntil: 5000 });

    rows.set('rejected-user', { _id: 'rejected-user', requestedAt: 1000, approvedAt: null, claimUntil: null, claimId: null, revokedAt: 2100 });
    assert.deepEqual(await store.read('rejected-user'), { status: 'rejected', requestedAt: 1000 });

    rows.set('revoked-user', { _id: 'revoked-user', requestedAt: 1000, approvedAt: 1500, claimUntil: 5000, claimId: null, revokedAt: 2100 });
    assert.deepEqual(await store.read('revoked-user'), { status: 'revoked', requestedAt: 1000, claimUntil: 5000 });

    await assert.rejects(store.submit('bad/id'), error => error.code === 'INVALID_TRIAL_APPROVAL');

    const dupCollection = {
      async updateOne() { throw Object.assign(new Error('dup'), { code: 11000 }); },
      async findOne() { return { _id: 'req-user', requestedAt: 1000, approvedAt: null, claimId: null, revokedAt: null }; }
    };
    const noSessionStore = createCareTrialApprovals({ collection: dupCollection, now: () => 1000 });
    assert.deepEqual(await noSessionStore.submit('req-user'), { status: 'pending', requestedAt: 1000 });

    const sessionStore = createCareTrialApprovals({ collection: dupCollection, now: () => 1000, session: { id: 'tx-1' } });
    await assert.rejects(sessionStore.submit('req-user'), error => error.code === 11000);
  });

  it('approves and rejects queued requests only when the pending request still matches', async function() {
    const id = 'c'.repeat(24);
    let row = { _id: id, requestedAt: 500, approvedAt: null, revokedAt: null, claimId: null, familyId: null, claimUntil: null };
    const users = {
      find: () => ({ limit: () => ({ toArray: async () => [{ _id: id }] }) }),
      findOne: async query => String(query._id) === id ? { _id: id } : null
    };
    let expectUpsertFalse = true;
    const approvals = {
      async updateOne(filter, value, options) {
        if (expectUpsertFalse) {
          assert.equal(options?.upsert, false);
        } else {
          assert.equal(options, undefined);
        }
        const matches =
          row &&
          String(row._id) === filter._id &&
          row.requestedAt === filter.requestedAt &&
          row.approvedAt === filter.approvedAt &&
          row.revokedAt === filter.revokedAt &&
          row.claimId === filter.claimId;
        if (!matches) return { matchedCount: 0 };
        row = { ...row, ...value.$set };
        return { matchedCount: 1 };
      },
      async findOne(query) { return row && row._id === query._id ? row : null; }
    };
    const runtime = createRuntime({ connection: { collection: name => name === 'users' ? users : approvals }, now: () => 1000 });

    await assert.rejects(
      runtime.approve('admin', { action: 'approve-request', accountId: id, requestedAt: 500, familyId: 'fam-1', validDays: 3 }),
      error => error.code === 'INVALID_TRIAL_APPROVAL'
    );
    await assert.rejects(
      runtime.approve('admin', { action: 'approve-request', accountId: id, requestedAt: 999, validDays: 3 }),
      error => error.code === 'TRIAL_REQUEST_CHANGED'
    );
    assert.deepEqual(
      await runtime.approve('admin', { action: 'approve-request', accountId: id, requestedAt: 500, validDays: 3 }),
      { accountId: id, familyId: null, claimUntil: 1000 + 3 * 86400000 }
    );
    assert.equal(row.approvedBy, 'admin');

    row = { _id: id, requestedAt: 600, approvedAt: null, revokedAt: null, claimId: null, familyId: null, claimUntil: null };
    expectUpsertFalse = false;
    const store = createCareTrialApprovals({ collection: approvals, now: () => 1200 });
    await assert.rejects(
      store.rejectRequest('bad/actor', { accountId: id, requestedAt: 600 }),
      error => error.code === 'INVALID_TRIAL_APPROVAL'
    );
    await assert.rejects(
      store.rejectRequest('admin', { accountId: id, requestedAt: 601 }),
      error => error.code === 'TRIAL_REQUEST_CHANGED'
    );
    assert.deepEqual(await store.rejectRequest('admin', { accountId: id, requestedAt: 600 }), {
      accountId: id,
      status: 'rejected'
    });
    assert.equal(row.revokedAt, 1200);
    assert.equal(row.revokedBy, 'admin');
    assert.deepEqual(await store.read(id), { status: 'rejected', requestedAt: 600 });
  });

  it('wraps runtime submit and approve in lifecycle transactions when enabled', async function() {
    const previousFlag = process.env.CARE_LIFECYCLE_TRANSACTIONS_ENABLED;
    process.env.CARE_LIFECYCLE_TRANSACTIONS_ENABLED = 'true';
    try {
      const id = 'd'.repeat(24);
      const fakeSession = {
        async withTransaction(fn) { return fn(fakeSession); },
        async endSession() {}
      };
      const seenSessions = [];
      let endCalls = 0;
      fakeSession.endSession = async () => { endCalls += 1; };

      const accountLifecycles = {
        async findOne() { return { _id: id, status: 'open', lifecycleRev: 0 }; },
        async updateOne() { return { matchedCount: 1 }; }
      };
      const users = {
        find: () => ({ limit: () => ({ toArray: async () => [{ _id: id }] }) }),
        async findOne(query, options) {
          seenSessions.push(['users.findOne', options?.session]);
          return String(query._id) === id ? { _id: id } : null;
        }
      };
      const rows = new Map();
      const approvals = {
        async updateOne(filter, value, options) {
          seenSessions.push(['approvals.updateOne', options?.session]);
          const current = rows.get(filter._id) || value.$setOnInsert || {};
          rows.set(filter._id, { _id: filter._id, ...current, ...(value.$set || {}) });
          return { matchedCount: 1 };
        },
        async findOne(query, options) {
          seenSessions.push(['approvals.findOne', options?.session]);
          return rows.get(query._id) || null;
        }
      };
      const connection = {
        async startSession() { return fakeSession; },
        collection(name) {
          if (name === 'users') return users;
          if (name === 'careaccountlifecycles') return accountLifecycles;
          return approvals;
        }
      };
      const runtime = createRuntime({ connection, now: () => 2000 });

      const submitted = await runtime.submit(id);
      assert.deepEqual(submitted, { status: 'pending', requestedAt: 2000 });
      const approved = await runtime.approve('admin', { accountId: id, validDays: 2 });
      assert.deepEqual(approved, { accountId: id, familyId: null, claimUntil: 2000 + 2 * 86400000 });
      assert.equal(endCalls, 2);
      assert.ok(seenSessions.length >= 4);
      for (const [, session] of seenSessions) {
        assert.equal(session, fakeSession);
      }
    } finally {
      if (previousFlag === undefined) {
        delete process.env.CARE_LIFECYCLE_TRANSACTIONS_ENABLED;
      } else {
        process.env.CARE_LIFECYCLE_TRANSACTIONS_ENABLED = previousFlag;
      }
    }
  });
});
