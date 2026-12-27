'use strict';

const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const User = require('../../api/models/User');
const Device = require('../../api/models/DeviceSession');
const Board = require('../../api/models/Board');
const controller = require('../../api/controllers/board');

describe('W21 Mongoose board save boundary without a database', function() {
  const actor = '1234567890abcdef12345678';
  const owner = 'owner@example.test';
  const boardId = '1234567890abcdef12345679';
  const sid = 'b'.repeat(48);
  let original, prior, writes, revoked, revokeDuringValidation;
  const query = fn => ({
    select() { return this; },
    lean() { return this; },
    async exec() { return fn(); }
  });

  beforeEach(function() {
    prior = process.env.CARE_LIFECYCLE_TRANSACTIONS_ENABLED;
    process.env.CARE_LIFECYCLE_TRANSACTIONS_ENABLED = 'false';
    writes = [];
    revoked = revokeDuringValidation = false;
    original = [User.find, User.findOne, Device.findOne, Board.findOne,
      Board.collection.insertOne, Board.collection.updateOne];
    User.findOne = () => query(() => ({ email: owner, role: 'user', authVersion: 1 }));
    Device.findOne = () => query(() => revoked ? null : { _id: sid, expiresAt: new Date(Date.now() + 10000) });
    User.find = () => query(() => {
      if (revokeDuringValidation) revoked = true;
      return [{ email: owner }];
    });
    Board.findOne = () => query(() => Board.hydrate({
      _id: new mongoose.Types.ObjectId(boardId), email: owner, name: 'before', author: 'synthetic'
    }));
    // Keep the actual model, validators, middleware and Mongoose query builder.
    Board.collection.insertOne = (doc, options, callback) => {
      writes.push({ op: 'insert', doc });
      callback(null, { insertedId: doc._id, result: { ok: 1, n: 1 } });
    };
    Board.collection.updateOne = (filter, update, options, callback) => {
      writes.push({ op: 'update', filter, update });
      callback(null, { result: { ok: 1, n: 1, nModified: 1 } });
    };
  });
  afterEach(function() {
    [User.find, User.findOne, Device.findOne, Board.findOne,
      Board.collection.insertOne, Board.collection.updateOne] = original;
    if (prior === undefined) delete process.env.CARE_LIFECYCLE_TRANSACTIONS_ENABLED;
    else process.env.CARE_LIFECYCLE_TRANSACTIONS_ENABLED = prior;
  });

  async function run(action) {
    const req = {
      user: { id: actor, email: owner, role: 'user', isAdmin: false },
      auth: { id: actor, sid, email: owner, authVersion: 1 },
      swagger: { params: { id: { value: boardId } } },
      body: { author: 'synthetic', name: 'after', email: 'other@example.test' }
    };
    const res = {
      status(code) { this.code = code; return this; },
      json(data) { this.data = data; return this; }
    };
    await controller[action](req, res);
    return res;
  }

  it('rejects a revocation during asynchronous owner validation before insertOne', async function() {
    revokeDuringValidation = true;
    const res = await run('createBoard');
    assert.equal(revoked, true);
    assert.deepEqual(writes, []);
    assert.equal(res.code, 401);
  });

  it('retains ownership on creation and in the real updateOne filter', async function() {
    assert.equal((await run('createBoard')).code, 200);
    assert.equal((await run('updateBoard')).code, 200);
    assert.equal(writes.length, 2);
    assert.equal(writes[0].doc.email, owner);
    assert.equal(String(writes[1].filter._id), boardId);
    assert.equal(writes[1].filter.email, owner);
    assert.equal(writes[1].update.$set.name, 'after');
    assert.equal(writes[1].update.$set.email, undefined);
  });
});
