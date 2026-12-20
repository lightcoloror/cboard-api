'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const express = require('express');
const request = require('supertest');
const { createAudioUploadRouter, createCommunicationTurnMiddleware } = require('../../api/controllers/audioUploads');
const { createCorrectionHandlers } = require('../../api/controllers/correctionGovernance');
const { createAudioUploadSessionStore } = require('../../api/helpers/audioUploadSessionStore');
const { createMongoAudioUploadStorage } = require('../../api/helpers/mongoAudioUploadStorage');
const { createTurnInterruptControl, createMongoTurnInterruptStorage } = require('../../api/helpers/turnInterruptControl');
const { createAssetSourceRegistry, createMongoAssetBaselineStorage } = require('../../api/helpers/pictogramAssetIdentity');
const { createCareCrypto } = require('../../api/helpers/careCrypto');
const { createCareService } = require('../../api/helpers/careService');

function sharedMongo() {
  const collections = new Map();
  function collection(name) {
    if (collections.has(name)) return collections.get(name);
    const rows = [];
    const uniqueIndexes = [];
    const ttlFields = [];
    const matches = (doc, query) => Object.entries(query).every(([key, value]) => {
      if (key === '$or') return value.some(branch => matches(doc, branch));
      if (!value || typeof value !== 'object' || value instanceof Date) return doc[key] === value;
      return Object.entries(value).every(([operator, operand]) => {
        switch (operator) {
          case '$gt': return doc[key] > operand;
          case '$lt': return doc[key] < operand;
          case '$lte': return doc[key] <= operand;
          case '$ne': return doc[key] !== operand;
          default: throw Error('Unknown filter ' + operator);
        }
      });
    });

    function insert(doc) {
      if (uniqueIndexes.some(fields => rows.some(row => fields.every(field => row[field] === doc[field])))) {
        throw Object.assign(new Error('duplicate key'), { code: 11000 });
      }
      rows.push(structuredClone(doc));
    }

    const handle = {
      async createIndex(keys, options) {
        if (options.unique) uniqueIndexes.push(Object.keys(keys));
        if (options.expireAfterSeconds === 0) ttlFields.push(...Object.keys(keys));
      },
      async findOne(query) { return structuredClone(rows.find(doc => matches(doc, query)) || null); },
      find(query) {
        const result = structuredClone(rows.filter(doc => matches(doc, query)));
        return { hasNext: async () => result.length > 0, next: async () => result.shift(), close: async () => {} };
      },
      async insertOne(doc) { insert(doc); },
      async deleteOne(query) {
        const index = rows.findIndex(doc => matches(doc, query));
        if (index >= 0) rows.splice(index, 1);
      },
      async replaceOne(query, next) {
        const index = rows.findIndex(doc => matches(doc, query));
        if (index < 0) return { matchedCount: 0 };
        rows[index] = structuredClone(next);
        return { matchedCount: 1 };
      },
      async updateOne(query, update, { upsert = false } = {}) {
        const old = rows.find(doc => matches(doc, query));
        if (!old && !upsert) return { matchedCount: 0 };
        const next = old || { ...query, ...update.$setOnInsert };
        Object.assign(next, structuredClone(update.$set || {}));
        for (const [key, value] of Object.entries(update.$max || {})) {
          if (!(key in next) || value > next[key]) next[key] = structuredClone(value);
        }
        if (!old) insert(next);
        return { matchedCount: Number(Boolean(old)) };
      },
      sweep(time) {
        for (let index = rows.length - 1; index >= 0; index--) {
          if (ttlFields.some(field => rows[index][field] instanceof Date && +rows[index][field] <= time)) {
            rows.splice(index, 1);
          }
        }
      }
    };
    collections.set(name, handle);
    return handle;
  }
  return { connection: () => ({ collection }), sweep: time => collections.forEach(handle => handle.sweep(time)) };
}

const accountScope = 'synthetic-account';
const turn = { accountScope, turnId: 'shared-turn', generation: 1 };
const uploadKey = { accountScope, audioId: 'resumable' };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = Buffer.from('synthetic audio payload');
const base = '/gpt/communication';
const uploadPath = base + '/audio-uploads/' + uploadKey.audioId;
const interruptPath = base + '/turns/' + turn.turnId + '/interrupt';
const crypto = createCareCrypto({ synthetic: '1'.repeat(64) }, 'synthetic');
const profileId = 'synthetic-profile';
const familyId = 'synthetic-family';
const correction = '/corrections';
const providerResult = { transcript: 'synthetic text' };

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function makeInstance(mongo, now, options = {}) {
  const connection = mongo.connection();
  const turnControl = createTurnInterruptControl({ storage: createMongoTurnInterruptStorage(connection, {
    now, retentionMs: options.retentionMs
  }) });
  const store = createAudioUploadSessionStore({
    turnControl, storage: createMongoAudioUploadStorage(connection, { crypto, now }), now,
    leaseMs: options.leaseMs
  });
  const profiles = connection.collection('care_profiles');
  const families = connection.collection('care_families');
  const care = createCareService({
    encryption: crypto, now,
    store: {
      getFamily: _id => families.findOne({ _id }),
      getProfile: _id => profiles.findOne({ _id }),
      casProfile: async (_id, rev, update) =>
        (await profiles.updateOne({ _id, rev }, { $set: update })).matchedCount === 1
    }
  });
  const handlers = createCorrectionHandlers({ runtime: () => care, enabled: () => true, emit: () => {} });
  const app = express();
  app.use(express.json());
  app.use(base, createAudioUploadRouter({
    turnControl, store, authenticateBearer: async req => {
      req.user = { id: accountScope, role: 'user' };
      return true;
    },
    getAsrProvider: () => ({ recognize: options.recognize || (() => assert.fail('ASR should not run')) }),
    maxConcurrentRecognitions: options.maxConcurrentRecognitions
  }));
  const correctionRoute = (method, route, handler) => app[method](correction + route, (req, res) => {
    req.user = { id: accountScope };
    req.swagger = { params: { profileId: { value: profileId }, proposalId: { value: req.params.id } } };
    return handlers[handler](req, res);
  });
  correctionRoute('post', '/proposals', 'createCorrectionProposal');
  correctionRoute('post', '/proposals/:id/submit', 'submitCorrectionProposal');
  correctionRoute('post', '/proposals/:id/review', 'reviewCorrectionProposal');
  correctionRoute('post', '/proposals/:id/revoke', 'revokeCorrectionProposal');
  correctionRoute('get', '/snapshot', 'getCorrectionSnapshot');
  correctionRoute('put', '/snapshot', 'acknowledgeCorrectionSnapshot');
  app.get('/late', (req, res, next) => {
    req.user = { id: accountScope };
    req.swagger = { operation: { operationId: 'synthesizeCommunicationSpeech' } };
    next();
  }, createCommunicationTurnMiddleware(turnControl), async (req, res) => {
    try {
      await options.lateResult();
      await req.assertCommunicationTurnActive();
      res.send('synthetic stale response');
    } catch (error) {
      res.status(error.status || 500).json({ code: error.code });
    }
  });
  return { client: request(app), store, turnControl };
}

function init(client) {
  return client.post(uploadPath).send({ ...turn, totalBytes: bytes.length, sha256: digest(bytes), contentType: 'audio/wav' });
}

function put(client, offset, chunk) {
  return client.put(uploadPath).set('Content-Type', 'application/octet-stream')
    .set('Upload-Offset', String(offset)).set('X-Chunk-Sha256', digest(chunk)).send(chunk);
}

async function seedCorrections(mongo) {
  const connection = mongo.connection();
  await connection.collection('care_families').insertOne({
    _id: familyId, owner: accountScope, sealed: crypto.seal({}, 'family:' + familyId)
  });
  await connection.collection('care_profiles').insertOne({
    _id: profileId, familyId, owner: accountScope, rev: 0,
    sealed: crypto.seal({
      grants: { [accountScope]: ['read', 'library.edit', 'members.manage'] },
      resources: {}, invites: {}, receipts: {}, audit: []
    }, 'profile:' + profileId)
  });
}

describe('two API instances sharing Mongo persistence', () => {
  let mongo;
  let time;
  const now = () => time;

  beforeEach(() => {
    mongo = sharedMongo();
    time = Date.now();
  });

  it('acknowledges encrypted bytes and resumes from the other instance’s authoritative offset', async () => {
    const a = makeInstance(mongo, now);
    const b = makeInstance(mongo, now);
    await init(a.client).expect(200);
    await put(a.client, 0, bytes.subarray(0, 7)).expect('Upload-Offset', '7').expect(200);
    const persisted = await mongo.connection().collection('audio_sessions').findOne(uploadKey);
    assert.equal(persisted.offset, 7);
    assert.equal(persisted.chunks[0].bytes, undefined);
    assert.equal(persisted.sealedPayload.version, 1);
    await b.client.head(uploadPath).expect('Upload-Offset', '7').expect(200);
    await put(b.client, 7, bytes.subarray(7)).expect('Upload-Offset', String(bytes.length)).expect(200);
    assert.equal((await a.store.commitUpload(uploadKey)).status, 'sealed');
    time += 24 * 60 * 60 * 1000;
    await b.client.get(uploadPath).expect(404);
    assert(await mongo.connection().collection('audio_sessions').findOne(uploadKey), 'TTL sweep has not run');
    mongo.sweep(time);
    assert.equal(await mongo.connection().collection('audio_sessions').findOne(uploadKey), null);
  });

  it('recovers a sealed upload after A exits and recognizes only once under concurrent commits', async () => {
    const a = makeInstance(mongo, now, { maxConcurrentRecognitions: 0 });
    await init(a.client).expect(200);
    await put(a.client, 0, bytes).expect(200);
    await a.client.post(uploadPath + '/commit').expect('Recognition-Status', 'queued').expect(200);

    let calls = 0;
    const entered = deferred();
    const stop = deferred();
    const b = makeInstance(mongo, now, { recognize: async audio => {
      calls++;
      assert.deepEqual(audio.buffer, bytes);
      entered.resolve();
      await stop.promise;
      return providerResult;
    } });
    const running = b.client.post(uploadPath + '/commit').then(response => response);
    const phase = await Promise.race([entered.promise.then(() => 'entered'), running]);
    assert.equal(phase, 'entered');
    try {
      await b.client.post(uploadPath + '/commit').expect('Recognition-Status', 'running').expect(200);
    } finally {
      stop.resolve();
    }
    assert.equal((await running).body.recognitionStatus, 'completed');
    await b.client.post(uploadPath + '/commit').expect('Recognition-Status', 'completed').expect(200);
    assert.equal(calls, 1);
  });

  it('reclaims an expired lease across instances and rejects completion by its prior owner', async () => {
    const a = makeInstance(mongo, now, { leaseMs: 10 });
    const b = makeInstance(mongo, now, { leaseMs: 10 });
    await init(a.client).expect(200);
    await put(a.client, 0, bytes).expect(200);
    await a.store.commitUpload(uploadKey);
    const [first, contender] = await Promise.all([a.store.takeRecognition(uploadKey), b.store.takeRecognition(uploadKey)]);
    assert.equal(Boolean(first) + Boolean(contender), 1);
    const expired = first || contender;
    time += 11;
    const recovered = await b.store.takeRecognition(uploadKey);
    assert.notEqual(recovered.attemptId, expired.attemptId);
    const stale = await a.store.finishRecognition(uploadKey, { attemptId: expired.attemptId, result: { stale: true } });
    assert.equal(stale.recognitionStatus, 'running');
    assert.equal(stale.recognitionResult, undefined);
    assert.deepEqual((await b.store.finishRecognition(uploadKey, {
      attemptId: recovered.attemptId, result: providerResult
    })).recognitionResult, providerResult);
  });

  it('blocks a provider result on B after A advances the floor, including middleware replay', async () => {
    const reached = deferred();
    const finish = deferred();
    const a = makeInstance(mongo, now);
    const b = makeInstance(mongo, now, { lateResult: () => { reached.resolve(); return finish.promise; } });
    const send = () => b.client.get('/late').set('X-Turn-Id', turn.turnId).set('X-Turn-Generation', '1');
    const pending = send().then(response => response);
    const phase = await Promise.race([reached.promise.then(() => 'provider'), pending]);
    assert.equal(phase, 'provider');
    try {
      await a.client.post(interruptPath).send({ generation: 1, opId: 'stop' }).expect(200);
    } finally {
      finish.resolve();
    }
    assert.equal((await pending).body.code, 'TURN_REVOKED');
    await send().expect(409);
    await b.client.post(interruptPath).send({ generation: 2, opId: 'stop' }).expect(409);
  });

  it('drops audio and recognition content when the other instance revokes a running upload', async () => {
    const a = makeInstance(mongo, now);
    const entered = deferred();
    const finish = deferred();
    const b = makeInstance(mongo, now, { recognize: async () => {
      entered.resolve();
      await finish.promise;
      return providerResult;
    } });
    await init(a.client).expect(200);
    await put(a.client, 0, bytes).expect(200);
    const inFlight = b.client.post(uploadPath + '/commit').then(response => response);
    assert.equal(await Promise.race([entered.promise.then(() => 'asr'), inFlight]), 'asr');
    try {
      await a.client.post(interruptPath).send({ generation: 1, opId: 'stop-audio' }).expect(200);
    } finally {
      finish.resolve();
    }
    const response = await inFlight;
    assert.equal(response.body.recognitionStatus, 'revoked');
    assert.equal(response.body.recognitionResult, undefined);
    const session = await mongo.connection().collection('audio_sessions').findOne(uploadKey);
    assert.equal(session.bufferedBytes, 0);
  });

  it('serializes correction approval and revocation across instances and rejects an offline snapshot', async () => {
    await seedCorrections(mongo);
    const { client: a } = makeInstance(mongo, now);
    const { client: b } = makeInstance(mongo, now);
    const proposal = correction + '/proposals/proposal';
    await a.post(correction + '/proposals').send({
      proposalId: 'proposal', ruleKey: 'rule', proposedAction: 'replace', beforePictogramId: 'arasaac:3299',
      afterPictogramId: 'arasaac:3329', baseRevision: 0, scopeVersion: 0
    }).expect(200);
    const pending = await b.post(proposal + '/submit').send({ proposalRevision: 1 }).expect(200);
    const stale = (await a.get(correction + '/snapshot').expect(200)).body;
    const review = {
      proposalRevision: pending.body.proposalRevision, decision: 'approve',
      reasonCode: 'caregiver_confirmed', idempotencyKey: 'review'
    };
    const results = await Promise.all([
      a.post(proposal + '/review').send(review), b.post(proposal + '/revoke').send({ scopeVersion: 1 })
    ]);
    assert.equal(results[0].status, 200);
    if (results[1].status === 409) {
      await b.post(proposal + '/revoke').send({ scopeVersion: 1 }).expect(200);
    } else {
      assert.equal(results[1].status, 200);
    }
    const current = (await a.get(correction + '/snapshot').expect(200)).body;
    assert.equal(current.scopeVersion, 2);
    assert.equal(current.rules.length, 0);
    assert.equal(current.tombstones[0].ruleRevision, 2);
    await b.put(correction + '/snapshot').send(stale).expect(409);
  });

  it('reclaims expired interrupt operations and preserves live floors when the memory LRU evicts', async () => {
    const a = makeInstance(mongo, now, { retentionMs: 10 });
    const b = makeInstance(mongo, now, { retentionMs: 10 });
    await a.turnControl.interruptTurn({ ...turn, opId: 'one' });
    time += 11;
    await b.turnControl.assertTurnStillActive(turn);
    await b.turnControl.interruptTurn({ ...turn, generation: 2, opId: 'one' });
    time += 11;
    mongo.sweep(time);
    assert.equal(await mongo.connection().collection('turn_floors').findOne({ turnId: turn.turnId }), null);
    assert.equal(await mongo.connection().collection('interrupt_ops').findOne({ opId: 'one' }), null);
    await a.turnControl.interruptTurn({ ...turn, opId: 'one' });

    const memory = createTurnInterruptControl({ now, retentionMs: 10, maxOperations: 2, maxOperationsPerAccount: 1 });
    for (let index = 0; index < 9; index++) {
      await memory.interruptTurn({ ...turn, opId: 'operation-' + index });
    }
    await assert.rejects(memory.assertTurnStillActive(turn), { code: 'TURN_REVOKED' });
    time += 11;
    await memory.assertTurnStillActive(turn);
    await memory.interruptTurn({ ...turn, opId: 'after-expiry' });
  });

  it('loads approved asset baselines after restart and observes cross-instance revocation', async () => {
    const storageA = createMongoAssetBaselineStorage(mongo.connection());
    const storageB = createMongoAssetBaselineStorage(mongo.connection());
    const registry = createAssetSourceRegistry({ storage: storageA });
    const fresh = createAssetSourceRegistry({ storage: storageB });
    const sourceRef = 'public:fixture:42';
    const sha256 = digest(Buffer.from('synthetic pictogram'));
    assert.equal(await registry.approve(sourceRef, sha256, 'review-1'), true);
    assert.equal(await fresh.hasDrift(sourceRef, sha256), false);
    assert.equal(await fresh.hasDrift(sourceRef, '0'.repeat(64)), true);
    await storageA.revoke(sourceRef, 'review-1');
    assert.equal(await fresh.hasDrift(sourceRef, sha256), true);
    assert.equal(await fresh.approve(sourceRef, sha256, 'review-2'), false);
  });
});
