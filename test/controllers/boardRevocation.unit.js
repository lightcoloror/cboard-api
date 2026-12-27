'use strict';

const assert = require('node:assert/strict');
const mockery = require('mockery');
const { seeds } = require('../testProperty');

const actor = '1234567890abcdef12345678';
const sid = 'a'.repeat(48);
const owner = 'owner@example.test';
const transaction = { synthetic: true };
const token = { id: actor, email: owner, sid, authVersion: 3 };
const operations = ['createBoard', 'updateBoard', 'deleteBoard'];
const denials = ['revoked', 'expired', 'version', 'role', 'owner', 'missing', 'unavailable'];

describe('W21 board write authority at the mutation boundary', () => {
  let controller, prior, state;

  function step(phase) {
    if (phase === state.at) state.failure = state.deny;
  }

  // Only storage and media are simulated. Real controllers, account checks and
  // device-session predicates must reject before the first unauthorized effect.
  function authorizations(kind) {
    function query(filter, update, options) {
      return {
        select() { return this; },
        lean() { return this; },
        async exec() {
          if (state.failure === 'unavailable') throw new Error('synthetic unavailable');
          if (kind === 'device' && state.failure === 'conflict') {
            throw Object.assign(new Error('synthetic write conflict'), {
              hasErrorLabel: name => name === 'TransientTransactionError'
            });
          }
          if (update) state.locks.push({ kind, filter, update, options });
          if (kind === 'user') {
            if (state.failure === 'missing') return null;
            return {
              _id: actor, email: state.failure === 'owner' ? 'other@example.test' : owner,
              role: state.failure === 'role' ? 'user' : state.currentRole,
              authVersion: state.failure === 'version' ? 4 : 3
            };
          }
          // Simulate the stored session independently of the controller.
          const revokedAt = state.failure === 'revoked' ? new Date() : null;
          const expiresAt = new Date(Date.now() + (state.failure === 'expired' ? -10000 : 10000));
          if (filter._id !== sid || filter.user !== actor ||
              filter.revokedAt !== revokedAt || !(expiresAt > filter.expiresAt?.$gt)) return null;
          // The query matched when sent. The device expires before its reply.
          if (state.failure === 'expired-in-flight') Date.now = () => expiresAt.getTime();
          return { _id: sid, expiresAt };
        }
      };
    }
    return { findOne: query, findOneAndUpdate: query };
  }

  class Board {
    constructor(data) { Object.assign(this, data); }
    static findOne() {
      return {
        session() { return this; },
        async exec() {
          step('read');
          return new Board({ email: owner, name: 'before' });
        }
      };
    }
    async save() { state.effects.push('save'); return this; }
    toJSON() { return { name: this.name }; }
    static findOneAndRemove(query, callback) {
      state.effects.push('delete');
      callback(null, { id: 'board' });
    }
    static findOneAndDelete() {
      return {
        session() { return this; },
        async exec() { state.effects.push('delete'); return { id: 'board' }; }
      };
    }
  }

  before(() => {
    prior = process.env.CARE_LIFECYCLE_TRANSACTIONS_ENABLED;
    mockery.enable({ useCleanCache: true, warnOnReplace: false, warnOnUnregistered: false });
    mockery.registerMock('../models/Board', Board);
    mockery.registerMock('../models/User', authorizations('user'));
    mockery.registerMock('../models/DeviceSession', authorizations('device'));
    mockery.registerMock('../helpers/legacyAccountWrite', {
      async withLegacyAccountWrite(id, emails, callback) {
        step('account');
        try {
          return await callback(state.tx ? transaction : null);
        } catch (error) {
          if (!state.tx || !error.hasErrorLabel?.('TransientTransactionError')) throw error;
          state.retried = true;
          state.failure = 'revoked';
          return callback(transaction);
        }
      }
    });
    mockery.registerMock('../helpers/imageProcessor', {
      hasBase64Images: () => state.media,
      async processBase64Images(tiles) {
        state.effects.push('image');
        step('upload');
        return { tiles };
      }
    });
    controller = require('../../api/controllers/board');
  });

  after(() => {
    mockery.deregisterAll();
    mockery.disable();
    if (prior === undefined) delete process.env.CARE_LIFECYCLE_TRANSACTIONS_ENABLED;
    else process.env.CARE_LIFECYCLE_TRANSACTIONS_ENABLED = prior;
  });

  async function run(operation, tx, at, deny, media = false, override = {}) {
    state = { at, deny, tx, media, effects: [], locks: [], currentRole: override.user?.role || 'admin' };
    process.env.CARE_LIFECYCLE_TRANSACTIONS_ENABLED = String(tx);
    const req = {
      auth: { ...token },
      user: { id: actor, email: owner, role: 'admin', isAdmin: true },
      body: { name: 'after', tiles: [], email: owner },
      swagger: { params: { id: { value: 'board' } } },
      ...override
    };
    const res = {
      status(code) { this.code = code; return this; },
      json(data) { this.data = data; return this; }
    };
    step('entry');
    const now = Date.now;
    try { await controller[operation](req, res); }
    finally { Date.now = now; }
    return res;
  }

  it('rejects withdrawn authority before every write or upload, including retries', () =>
    seeds(214000, 512, pick => {
      const operation = operations[pick(3)];
      const tx = !!pick(2);
      const stages = operation === 'updateBoard' ? ['entry', 'read', 'upload', 'account']
        : operation === 'deleteBoard' && !tx ? ['entry'] : ['entry', 'account'];
      return [[operation, tx, stages[pick(stages.length)], denials[pick(denials.length)]]];
    }, async trace => {
      for (const [op, tx, at, deny] of trace) {
        const res = await run(op, tx, at, deny, op === 'updateBoard' && (at !== 'account' || tx));
        assert.deepEqual(state.effects, at === 'upload' ? ['image'] : []);
        assert.equal(res.code, deny === 'unavailable' ? 503 : 401);
        const retry = await run(op, tx, 'entry', deny, op === 'updateBoard');
        assert.deepEqual(state.effects, []);
        assert.equal(retry.code, res.code);
      }
    }));

  it('exhausts operation × storage mode × revocation and positive controls', async () => {
    for (const op of operations) {
      for (const tx of [false, true]) {
        for (const denial of denials) {
          const res = await run(op, tx, 'entry', denial);
          assert.deepEqual(state.effects, []);
          assert.equal(res.code, denial === 'unavailable' ? 503 : 401);
        }
        const ok = await run(op, tx, 'never', null);
        assert.equal(ok.code, 200);
        assert.deepEqual(state.effects, [op === 'deleteBoard' ? 'delete' : 'save']);
        assert.deepEqual(state.locks.map(lock => lock.kind), tx ? ['user', 'device'] : []);
        for (const lock of state.locks) {
          assert.equal(lock.options.session, transaction);
          assert.equal(lock.update.$inc.boardWriteRev, 1);
          assert.equal(lock.filter._id, lock.kind === 'user' ? actor : sid);
        }
      }
    }
  });

  it('denies missing, inconsistent or expired identity even with a valid device', async () => {
    for (const auth of [null, {}, { ...token, id: 'other' },
      { ...token, exp: 1 }, { ...token, sid: '' }]) {
      const res = await run('createBoard', false, 'never', null, false, { auth });
      assert.deepEqual(state.effects, []);
      assert.equal(res.code, 401);
    }
  });

  it('revalidates every operation after a transient transaction conflict', async () => {
    for (const op of operations) {
      const res = await run(op, true, 'account', 'conflict');
      assert.equal(state.retried, true);
      assert.equal(res.code, 401);
      assert.deepEqual(state.effects, []);
      assert.equal(state.locks.filter(lock => lock.kind === 'user').length, 2);
    }
  });

  it('rechecks expiry after a delayed session read without blocking authorized owners', async () => {
    const user = { id: actor, email: owner, role: 'user', isAdmin: false };
    for (const tx of [false, true]) {
      for (const operation of operations) {
        const late = await run(operation, tx, 'entry', 'expired-in-flight', false, { user });
        assert.deepEqual(state.effects, []);
        assert.equal(late.code, 401);
        const ok = await run(operation, tx, 'never', null, false, { user });
        assert.equal(ok.code, 200);
        assert.deepEqual(state.effects, [operation === 'deleteBoard' ? 'delete' : 'save']);
      }
    }
  });
});
