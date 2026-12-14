'use strict';

const assert = require('assert').strict;
const { createCareTrialApprovals, createRuntime } = require('../../api/helpers/careTrialApprovals');

describe('care trial approval persistence contract', function() {
  it('resolves registered identifiers uniquely, converts days, and lists masked approvals', async function() {
    const id = 'a'.repeat(24); const expectedEmail = 'member@example.test';
    let found = [{ _id: id }]; let lastUpdate;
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
    await store.approve('admin', { phone: '10100000000', validDays: 1 });
    assert.deepEqual(lookups.at(-1), { phone: '10100000000' });
    found = [{ _id: id }, { _id: 'b'.repeat(24) }];
    await assert.rejects(store.approve('admin', { phone: '10100000000', validDays: 1 }), error => error.code === 'TRIAL_ACCOUNT_AMBIGUOUS');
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
});
