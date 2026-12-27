'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const express = require('express');
const request = require('supertest');

const {
  createAudioUploadRouter
} = require('../../api/controllers/audioUploads');
const {
  createAudioUploadSessionStore,
  createMemoryAudioUploadStorage
} = require('../../api/helpers/audioUploadSessionStore');
const {
  createMongoAudioUploadStorage
} = require('../../api/helpers/mongoAudioUploadStorage');
const {
  createTurnInterruptControl,
  createMongoTurnInterruptStorage
} = require('../../api/helpers/turnInterruptControl');
const { createCareCrypto } = require('../../api/helpers/careCrypto');
const {
  createCommunicationOmniAudioProvider
} = require('../../api/helpers/communicationOmniAudioProvider');
const {
  createCommunicationEnhancementRateLimitMiddleware
} = require('../../api/helpers/communicationEnhancementRateLimit');
const {
  GLOBAL_QUOTA_EXCEEDED,
  createCommunicationAiTokenQuotaMiddleware,
  createCommunicationAiTokenQuotaService
} = require('../../api/helpers/communicationAiTokenQuota');
const { createCareAiMetering } = require('../../api/helpers/careAiMetering');

const FALLBACK_WINDOW_MS = 5 * 60 * 1000;
const BASE_PATH = '/gpt/communication';

function makeSyntheticWav() {
  const wav = Buffer.alloc(50);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(42, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(6, 40);
  wav.writeInt16LE(1, 44);
  wav.writeInt16LE(-1, 48);
  return wav;
}

const WAV = makeSyntheticWav();
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const WAV_SHA = sha256(WAV);

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createSharedMongo() {
  const collections = new Map();
  const findQueries = [];

  function collection(name) {
    if (collections.has(name)) return collections.get(name);
    const rows = [];
    const uniqueIndexes = [];
    const ttlFields = [];

    const matches = (doc, query) =>
      Object.entries(query).every(([key, value]) => {
        if (key === '$or') {
          return value.some(branch => matches(doc, branch));
        }
        if (!value || typeof value !== 'object' || value instanceof Date) {
          return doc[key] === value;
        }
        return Object.entries(value).every(([operator, operand]) => {
          switch (operator) {
            case '$gt':
              return doc[key] > operand;
            case '$lt':
              return doc[key] < operand;
            case '$lte':
              return doc[key] <= operand;
            case '$ne':
              return doc[key] !== operand;
            default:
              throw new Error('Unsupported operator ' + operator);
          }
        });
      });

    function insert(doc) {
      if (
        uniqueIndexes.some(fields =>
          rows.some(row => fields.every(field => row[field] === doc[field]))
        )
      ) {
        throw Object.assign(new Error('duplicate key'), { code: 11000 });
      }
      rows.push(structuredClone(doc));
    }

    const handle = {
      rows,
      async createIndex(keys, options = {}) {
        if (options.unique) uniqueIndexes.push(Object.keys(keys));
        if (options.expireAfterSeconds === 0) {
          ttlFields.push(...Object.keys(keys));
        }
      },
      async findOne(query) {
        await Promise.resolve();
        return structuredClone(rows.find(doc => matches(doc, query)) || null);
      },
      find(query) {
        findQueries.push({ collection: name, query: structuredClone(query) });
        const matched = structuredClone(rows.filter(doc => matches(doc, query)));
        return {
          hasNext: async () => matched.length > 0,
          next: async () => matched.shift(),
          close: async () => {}
        };
      },
      async insertOne(doc) {
        await Promise.resolve();
        insert(doc);
      },
      async deleteOne(query) {
        await Promise.resolve();
        const index = rows.findIndex(doc => matches(doc, query));
        if (index >= 0) rows.splice(index, 1);
      },
      async replaceOne(query, next) {
        await Promise.resolve();
        const index = rows.findIndex(doc => matches(doc, query));
        if (index < 0) return { matchedCount: 0 };
        rows[index] = structuredClone(next);
        return { matchedCount: 1 };
      },
      async updateOne(query, update, { upsert = false } = {}) {
        await Promise.resolve();
        const existing = rows.find(doc => matches(doc, query));
        if (!existing && !upsert) return { matchedCount: 0 };
        const target = existing || { ...query, ...update.$setOnInsert };
        Object.assign(target, structuredClone(update.$set || {}));
        for (const [key, value] of Object.entries(update.$max || {})) {
          if (!(key in target) || value > target[key]) {
            target[key] = structuredClone(value);
          }
        }
        if (!existing) insert(target);
        return { matchedCount: Number(Boolean(existing)) };
      }
    };

    collections.set(name, handle);
    return handle;
  }

  return {
    connection: () => ({ collection }),
    collection,
    findQueries
  };
}

function createBudgetMongo() {
  const tables = new Map();
  return {
    used(tableName, key) {
      return tables.get(tableName)?.get(key) || 0;
    },
    collection(name) {
      if (!tables.has(name)) tables.set(name, new Map());
      const entries = tables.get(name);
      return {
        async updateOne(filter, update) {
          await Promise.resolve();
          const { _id: key, consumed } = filter;
          if (update.$setOnInsert) {
            if (!entries.has(key)) entries.set(key, update.$setOnInsert.consumed);
            return { matchedCount: 1, n: 1 };
          }
          const current = entries.get(key);
          if (
            current === undefined ||
            (consumed?.$lte !== undefined && current > consumed.$lte) ||
            (consumed?.$gte !== undefined && current < consumed.$gte)
          ) {
            return { matchedCount: 0, n: 0 };
          }
          entries.set(key, current + update.$inc.consumed);
          return { matchedCount: 1, n: 1 };
        }
      };
    }
  };
}

function createMemoryLimiter(points, msBeforeNext = 60000) {
  const usage = new Map();
  return {
    usage,
    async consume(key, amount = 1) {
      await Promise.resolve();
      const current = usage.get(key) || 0;
      if (current + amount > points) {
        throw { remainingPoints: 0, msBeforeNext, consumedPoints: current };
      }
      const next = current + amount;
      usage.set(key, next);
      return { remainingPoints: points - next, consumedPoints: next };
    },
    async reward(key, amount = 1) {
      const current = usage.get(key) || 0;
      usage.set(key, Math.max(0, current - amount));
    },
    async penalty(key, amount = 1) {
      const current = usage.get(key) || 0;
      usage.set(key, current + amount);
    }
  };
}

function buildAppInstance({
  now = Date.now,
  storage,
  turnControl,
  authorizeRecording,
  getOmniProvider,
  getAsrProvider,
  meterRecognition,
  maxConcurrentRecognitions,
  leaseMs
} = {}) {
  const activeTurnControl = turnControl || createTurnInterruptControl({ now });
  const activeStorage = storage || createMemoryAudioUploadStorage({ now });
  const store = createAudioUploadSessionStore({
    turnControl: activeTurnControl,
    storage: activeStorage,
    now,
    leaseMs,
    authorizeRecording
  });

  const authenticateBearer = async (req, header) => {
    const actors = {
      'Bearer alice': { id: 'alice', role: 'user' },
      'Bearer bob': { id: 'bob', role: 'user' },
      'Bearer guest': { id: 'guest', role: 'user' },
      'Bearer viewer': { id: 'viewer', role: 'viewer' }
    };
    const user = actors[header];
    if (!user) return false;
    req.user = { ...user };
    return true;
  };

  const app = express();
  app.use(express.json());
  app.use(
    BASE_PATH,
    createAudioUploadRouter({
      store,
      turnControl: activeTurnControl,
      authenticateBearer,
      getAsrProvider,
      getOmniProvider,
      meterRecognition,
      maxConcurrentRecognitions
    })
  );

  return {
    client: request(app),
    store,
    storage: activeStorage,
    turnControl: activeTurnControl
  };
}

async function uploadChunks(client, audioId, chunks, token = 'Bearer alice') {
  let offset = 0;
  for (const part of chunks) {
    const res = await client
      .put(`${BASE_PATH}/audio-uploads/${audioId}`)
      .set('Authorization', token)
      .set('Content-Type', 'application/octet-stream')
      .set('Upload-Offset', String(offset))
      .set('X-Chunk-Sha256', sha256(part))
      .send(part)
      .expect(200);
    offset = res.body.uploadOffset;
  }
  return offset;
}

describe('N21 semantic communication audio upload HTTP protocol (omni-asr-v1)', function() {
  const crypto = createCareCrypto({ synthetic: '7'.repeat(64) }, 'synthetic');

  function openEncryptedAudioDoc(doc) {
    const {
      _id,
      version,
      offset,
      expiresAt,
      leaseUntil,
      chunks,
      sealedPayload,
      ...metadata
    } = doc;
    return crypto.open(
      sealedPayload,
      JSON.stringify([
        'audio_sessions',
        metadata.accountScope,
        metadata.audioId,
        version
      ])
    );
  }

  it('negotiates omni-asr-v1 grants for picture (9000ms) and price (2400ms) without forwarding vocabulary or board hints', async function() {
    const omniCalls = [];
    const decisions = [];
    const { client } = buildAppInstance({
      authorizeRecording: async decisionInput => {
        decisions.push(decisionInput);
        return true;
      },
      getAsrProvider: () => ({
        recognize: async () => ({ text: '合成回退转写' })
      }),
      getOmniProvider: () => ({
        understand: async (file, input) => {
          omniCalls.push({
            sha: sha256(file.buffer),
            mimetype: file.mimetype,
            keys: Object.keys(input).sort(),
            purpose: input.purpose,
            hasAbortSignal: input.signal instanceof AbortSignal
          });
          if (input.purpose === 'price') {
            return { transcript: '十八块五', concepts: ['忽略图卡字段'] };
          }
          return {
            transcript: '我想喝温水',
            concepts: ['喝水', '温水'],
            needClarify: false
          };
        }
      })
    });

    // 1) Picture session across 3 resumable chunks (19 + 19 + 12 = 50 bytes)
    const initPicture = await client
      .post(`${BASE_PATH}/audio-uploads/pic-1`)
      .set('Authorization', 'Bearer alice')
      .send({
        sha256: WAV_SHA,
        totalBytes: WAV.length,
        contentType: 'audio/wav',
        turnId: 'turn-pic',
        generation: 1,
        purpose: 'picture',
        pictogramVocabulary: ['私密词表不应透传'],
        context: ['私密上下文不应透传']
      })
      .expect(200);

    assert.deepEqual(initPicture.body.recognitionGrant, {
      protocol: 'omni-asr-v1',
      accountScope: 'alice',
      audioId: 'pic-1',
      purpose: 'picture',
      authorized: true,
      omniAudioConfigured: true,
      asrFallback: true
    });
    assert.deepEqual(decisions[0].operations, ['omni', 'asr']);

    const finalOffset = await uploadChunks(client, 'pic-1', [
      WAV.subarray(0, 19),
      WAV.subarray(19, 38),
      WAV.subarray(38)
    ]);
    assert.equal(finalOffset, 50);

    const committedPicture = await client
      .post(`${BASE_PATH}/audio-uploads/pic-1/commit`)
      .set('Authorization', 'Bearer alice')
      .send({ route: 'omni', purpose: 'picture', timeoutMs: 9000 })
      .expect(200);

    assert.equal(committedPicture.body.status, 'sealed');
    assert.equal(committedPicture.body.recognitionRoute, 'omni');
    assert.equal(committedPicture.body.recognitionStatus, 'completed');
    assert.deepEqual(committedPicture.body.recognitionResult, {
      purpose: 'picture',
      transcript: '我想喝温水',
      needClarify: false,
      concepts: ['喝水', '温水']
    });

    // 2) Price session enforces 2400ms timeout contract and strips picture concepts
    const initPrice = await client
      .post(`${BASE_PATH}/audio-uploads/price-1`)
      .set('Authorization', 'Bearer alice')
      .send({
        sha256: WAV_SHA,
        totalBytes: WAV.length,
        contentType: 'audio/wav',
        turnId: 'turn-price',
        generation: 1,
        purpose: 'price'
      })
      .expect(200);
    assert.equal(initPrice.body.recognitionGrant.purpose, 'price');

    await uploadChunks(client, 'price-1', [WAV]);
    await client
      .post(`${BASE_PATH}/audio-uploads/price-1/commit`)
      .set('Authorization', 'Bearer alice')
      .send({ route: 'omni', purpose: 'price', timeoutMs: 9000 })
      .expect(409, { code: 'INVALID_OMNI_REQUEST' });

    const committedPrice = await client
      .post(`${BASE_PATH}/audio-uploads/price-1/commit`)
      .set('Authorization', 'Bearer alice')
      .send({ route: 'omni', purpose: 'price', timeoutMs: 2400 })
      .expect(200);
    assert.deepEqual(committedPrice.body.recognitionResult, {
      purpose: 'price',
      transcript: '十八块五',
      needClarify: false
    });

    assert.equal(omniCalls.length, 2);
    for (const call of omniCalls) {
      assert.equal(call.sha, WAV_SHA);
      assert.equal(call.mimetype, 'audio/wav');
      assert.deepEqual(call.keys, ['purpose', 'signal']);
      assert.equal(call.hasAbortSignal, true);
    }
  });

  it('enforces grant boundaries, blocks forged consent/account fields, and keeps legacy ASR 100% compatible', async function() {
    let asrCalls = 0;
    // Without authorizeRecording policy, no semantic grant is issued and legacy ASR runs cleanly.
    const legacyApp = buildAppInstance({
      getAsrProvider: () => ({
        recognize: async () => {
          asrCalls += 1;
          return { text: '旧路径方言转写' };
        }
      }),
      getOmniProvider: () => ({
        understand: async () => assert.fail('Omni must not run without server policy')
      })
    });

    const legacyInit = await legacyApp.client
      .post(`${BASE_PATH}/audio-uploads/legacy-1`)
      .set('Authorization', 'Bearer alice')
      .send({
        sha256: WAV_SHA,
        totalBytes: WAV.length,
        contentType: 'audio/wav',
        turnId: 'turn-legacy',
        generation: 0,
        purpose: 'picture'
      })
      .expect(200);
    assert.equal(legacyInit.body.recognitionGrant, undefined);
    await uploadChunks(legacyApp.client, 'legacy-1', [WAV]);
    await legacyApp.client
      .post(`${BASE_PATH}/audio-uploads/legacy-1/commit`)
      .set('Authorization', 'Bearer alice')
      .send({ route: 'omni', purpose: 'picture', timeoutMs: 9000 })
      .expect(403, { code: 'NO_RECOGNITION_GRANT' });

    const legacyCommit = await legacyApp.client
      .post(`${BASE_PATH}/audio-uploads/legacy-1/commit`)
      .set('Authorization', 'Bearer alice')
      .send({})
      .expect(200);
    assert.equal(legacyCommit.body.recognitionStatus, 'completed');
    assert.deepEqual(legacyCommit.body.recognitionResult, { text: '旧路径方言转写' });
    assert.equal(asrCalls, 1);

    // Non-boolean truthy return ('true') and forged client fields must be denied; guest gets no semantic grant.
    let policyReturn = 'true';
    const guarded = buildAppInstance({
      authorizeRecording: async () => policyReturn,
      getAsrProvider: () => ({
        recognize: async () => assert.fail('Denied recording must not reach ASR')
      }),
      getOmniProvider: () => ({
        understand: async () => assert.fail('Denied recording must not reach Omni')
      })
    });

    await guarded.client
      .post(`${BASE_PATH}/audio-uploads/invalid-purpose`)
      .set('Authorization', 'Bearer alice')
      .send({
        sha256: WAV_SHA,
        totalBytes: WAV.length,
        contentType: 'audio/wav',
        turnId: 'turn-1',
        generation: 1,
        purpose: 'chat'
      })
      .expect(400, { code: 'INVALID_RECOGNITION_PURPOSE' });

    await guarded.client
      .post(`${BASE_PATH}/audio-uploads/forbidden-role`)
      .set('Authorization', 'Bearer viewer')
      .send({
        sha256: WAV_SHA,
        totalBytes: WAV.length,
        contentType: 'audio/wav',
        turnId: 'turn-1',
        generation: 1
      })
      .expect(403, { code: 'USER_ACCESS_FORBIDDEN' });

    const forged = await guarded.client
      .post(`${BASE_PATH}/audio-uploads/forged-1`)
      .set('Authorization', 'Bearer alice')
      .send({
        sha256: WAV_SHA,
        totalBytes: WAV.length,
        contentType: 'audio/wav',
        turnId: 'turn-1',
        generation: 1,
        purpose: 'picture',
        accountScope: 'bob',
        authorized: true,
        semantic: true,
        recognitionGrant: { authorized: true }
      })
      .expect(200);

    assert.equal(forged.body.recognitionGrant.accountScope, 'alice');
    assert.equal(forged.body.recognitionGrant.authorized, false);
    assert.equal(forged.body.recognitionStatus, 'revoked');

    // Denied session ignores PUT and commit without buffering bytes.
    const putRevoked = await guarded.client
      .put(`${BASE_PATH}/audio-uploads/forged-1`)
      .set('Authorization', 'Bearer alice')
      .set('Content-Type', 'application/octet-stream')
      .set('Upload-Offset', '0')
      .set('X-Chunk-Sha256', WAV_SHA)
      .send(WAV)
      .expect(200);
    assert.equal(putRevoked.body.recognitionStatus, 'revoked');
    assert.equal(putRevoked.body.uploadOffset, 0);

    // Guest account never receives a semantic grant even when authorizeRecording returns true.
    policyReturn = true;
    const guestInit = await guarded.client
      .post(`${BASE_PATH}/audio-uploads/guest-1`)
      .set('Authorization', 'Bearer guest')
      .send({
        sha256: WAV_SHA,
        totalBytes: WAV.length,
        contentType: 'audio/wav',
        turnId: 'turn-guest',
        generation: 1,
        purpose: 'picture'
      })
      .expect(200);
    assert.equal(guestInit.body.recognitionGrant, undefined);
  });

  it('falls back to ASR on the same recording after clarify/unavailable/timeout, blocks non-fallback statuses, and suppresses late Omni completion', async function() {
    let omniHandler;
    let asrCalls = 0;
    const memory = createMemoryAudioUploadStorage();
    const { client } = buildAppInstance({
      storage: memory,
      authorizeRecording: async () => true,
      getAsrProvider: () => ({
        recognize: async file => {
          asrCalls += 1;
          assert.equal(sha256(file.buffer), WAV_SHA);
          return { text: `回退转写-${asrCalls}` };
        }
      }),
      getOmniProvider: () => ({
        understand: (file, input) => omniHandler(file, input)
      })
    });

    // Case A: Omni guard/clarify -> fallback reuses uploaded bytes and clears them after ASR.
    omniHandler = async () => ({
      transcript: '唔要加水',
      concepts: [],
      guardStatus: 'blocked_reverted'
    });
    await client
      .post(`${BASE_PATH}/audio-uploads/clarify-1`)
      .set('Authorization', 'Bearer alice')
      .send({
        sha256: WAV_SHA,
        totalBytes: WAV.length,
        contentType: 'audio/wav',
        turnId: 't-clarify',
        generation: 1,
        purpose: 'picture'
      })
      .expect(200);
    await uploadChunks(client, 'clarify-1', [WAV]);

    // Changing purpose on existing upload conflicts with 409.
    await client
      .post(`${BASE_PATH}/audio-uploads/clarify-1`)
      .set('Authorization', 'Bearer alice')
      .send({
        sha256: WAV_SHA,
        totalBytes: WAV.length,
        contentType: 'audio/wav',
        turnId: 't-clarify',
        generation: 1,
        purpose: 'price'
      })
      .expect(409, { code: 'UPLOAD_METADATA_CONFLICT', uploadOffset: WAV.length });

    const omniClarify = await client
      .post(`${BASE_PATH}/audio-uploads/clarify-1/commit`)
      .set('Authorization', 'Bearer alice')
      .send({ route: 'omni', purpose: 'picture', timeoutMs: 9000 })
      .expect(200);
    assert.equal(omniClarify.body.recognitionResult.needClarify, true);

    // Wrong fallback ID or wrong Idempotency-Key -> 409 INVALID_FALLBACK_ID; other account -> 404.
    await client
      .post(`${BASE_PATH}/audio-uploads/clarify-1/commit`)
      .set('Authorization', 'Bearer alice')
      .set('Idempotency-Key', 'clarify-1-asr')
      .send({ route: 'asr', recognitionId: 'asr_wrong' })
      .expect(409, { code: 'INVALID_FALLBACK_ID' });
    await client
      .post(`${BASE_PATH}/audio-uploads/clarify-1/commit`)
      .set('Authorization', 'Bearer alice')
      .set('Idempotency-Key', 'wrong-key')
      .send({ route: 'asr', recognitionId: omniClarify.body.recognitionId })
      .expect(409, { code: 'INVALID_FALLBACK_ID' });
    await client
      .post(`${BASE_PATH}/audio-uploads/clarify-1/commit`)
      .set('Authorization', 'Bearer bob')
      .set('Idempotency-Key', 'clarify-1-asr')
      .send({ route: 'asr', recognitionId: omniClarify.body.recognitionId })
      .expect(404, { code: 'UPLOAD_NOT_FOUND' });

    const fallbackOk = await client
      .post(`${BASE_PATH}/audio-uploads/clarify-1/commit`)
      .set('Authorization', 'Bearer alice')
      .set('Idempotency-Key', 'clarify-1-asr')
      .send({ route: 'asr', recognitionId: omniClarify.body.recognitionId })
      .expect(200);
    assert.equal(fallbackOk.body.audioReceipt, omniClarify.body.audioReceipt);
    assert.equal(fallbackOk.body.recognitionId, omniClarify.body.recognitionId);
    assert.equal(fallbackOk.body.recognitionRoute, 'asr');
    assert.equal(fallbackOk.body.recognitionStatus, 'completed');
    assert.deepEqual(fallbackOk.body.recognitionResult, { text: '回退转写-1' });
    const rawAfterAsr = await memory.transact(
      { accountScope: 'alice', audioId: 'clarify-1' },
      session => ({ value: session })
    );
    assert.equal(rawAfterAsr.bufferedBytes, 0);

    // Case B: Omni timeout (504 / deadline abort) -> sealed OMNI_TIMEOUT receipt -> ASR fallback; late Omni cannot overwrite.
    const hung = deferred();
    const { timers } = require('node:test').mock;
    let capturedSignal = null;
    omniHandler = (_file, input) => {
      capturedSignal = input.signal;
      timers.tick(2399);
      assert.equal(capturedSignal.aborted, false);
      timers.tick(1);
      return hung.promise;
    };
    await client
      .post(`${BASE_PATH}/audio-uploads/timeout-price`)
      .set('Authorization', 'Bearer alice')
      .send({
        sha256: WAV_SHA,
        totalBytes: WAV.length,
        contentType: 'audio/wav',
        turnId: 't-timeout',
        generation: 1,
        purpose: 'price'
      })
      .expect(200);
    await uploadChunks(client, 'timeout-price', [WAV]);

    // Advance only after the provider receives the controller's abort signal.
    let timedOut;
    timers.enable({ apis: ['setTimeout'] });
    try {
      timedOut = await client
        .post(`${BASE_PATH}/audio-uploads/timeout-price/commit`)
        .set('Authorization', 'Bearer alice')
        .send({ route: 'omni', purpose: 'price', timeoutMs: 2400 })
        .expect(200);
    } finally {
      timers.reset();
    }
    assert.equal(timedOut.body.recognitionStatus, 'failed');
    assert.equal(timedOut.body.recognitionError, 'OMNI_TIMEOUT');
    assert.equal(capturedSignal.aborted, true);

    const recoveredPrice = await client
      .post(`${BASE_PATH}/audio-uploads/timeout-price/commit`)
      .set('Authorization', 'Bearer alice')
      .set('Idempotency-Key', 'timeout-price-asr')
      .send({ route: 'asr', recognitionId: timedOut.body.recognitionId })
      .expect(200);
    assert.equal(recoveredPrice.body.recognitionRoute, 'asr');
    assert.deepEqual(recoveredPrice.body.recognitionResult, { text: '回退转写-2' });

    hung.resolve({ transcript: '迟到结果不应覆盖' });
    await new Promise(resolve => setImmediate(resolve));
    const afterLate = await client
      .get(`${BASE_PATH}/audio-uploads/timeout-price`)
      .set('Authorization', 'Bearer alice')
      .expect(200);
    assert.deepEqual(afterLate.body.recognitionResult, { text: '回退转写-2' });

    // Case C: Non-fallback errors (400, 403, 422, 429) purge bytes and never escalate to ASR.
    for (const status of [400, 403, 422, 429]) {
      const id = `nonfallback-${status}`;
      omniHandler = async () => {
        throw Object.assign(new Error('non-fallback'), { status });
      };
      await client
        .post(`${BASE_PATH}/audio-uploads/${id}`)
        .set('Authorization', 'Bearer alice')
        .send({
          sha256: WAV_SHA,
          totalBytes: WAV.length,
          contentType: 'audio/wav',
          turnId: `t-${status}`,
          generation: 1,
          purpose: 'picture'
        })
        .expect(200);
      await uploadChunks(client, id, [WAV]);
      const failed = await client
        .post(`${BASE_PATH}/audio-uploads/${id}/commit`)
        .set('Authorization', 'Bearer alice')
        .send({ route: 'omni', purpose: 'picture', timeoutMs: 9000 })
        .expect(200);

      const stored = await memory.transact(
        { accountScope: 'alice', audioId: id },
        session => ({ value: session })
      );
      assert.equal(stored.bufferedBytes, 0);

      if (status === 403) {
        assert.equal(failed.body.recognitionStatus, 'revoked');
      } else {
        assert.equal(failed.body.recognitionStatus, 'failed');
        assert.equal(failed.body.recognitionError, 'OMNI_RECOGNITION_FAILED');
        await client
          .post(`${BASE_PATH}/audio-uploads/${id}/commit`)
          .set('Authorization', 'Bearer alice')
          .set('Idempotency-Key', `${id}-asr`)
          .send({ route: 'asr', recognitionId: failed.body.recognitionId })
          .expect(409, { code: 'FALLBACK_NOT_AVAILABLE' });
      }
    }
    assert.equal(asrCalls, 2);
  });

  it('integrates 3-layer billing (enhancement points + global daily AI token settlement + Care ledger) across Omni and ASR fallback', async function() {
    const budgetMongo = createBudgetMongo();
    const fixedNow = new Date('2026-12-20T08:00:00Z');
    const dayKey = '2026-12-20:global';

    const enhancementRateLimit = createCommunicationEnhancementRateLimitMiddleware({
      storeClient: budgetMongo,
      now: () => fixedNow,
      env: { CARE_NEXT_ENABLED: 'true' },
      config: {
        enabled: true,
        pointsPerMinute: 30,
        monthlyPoints: 300,
        globalDailyPoints: 100
      },
      limiters: {
        minute: createMemoryLimiter(30),
        monthly: createMemoryLimiter(300)
      }
    });

    const tokenQuotaConfig = {
      enabled: true,
      monthlyTokens: 200000,
      globalDailyTokens: 10000,
      textReservationTokens: 4096,
      imageReservationTokens: 8192
    };
    const tokenService = createCommunicationAiTokenQuotaService({
      storeClient: budgetMongo,
      now: () => fixedNow,
      lifecycleEnabled: () => false,
      limiter: createMemoryLimiter(200000),
      config: tokenQuotaConfig
    });
    const aiTokenQuota = createCommunicationAiTokenQuotaMiddleware({
      config: tokenQuotaConfig,
      service: tokenService,
      env: { CARE_NEXT_ENABLED: 'true' }
    });

    const careLedger = new Map();
    const pricePolicy = JSON.stringify({
      editPhrase: { reservationUnits: 1, fixedUnits: 1 },
      generateCommunicationSentences: { reservationUnits: 2, fixedUnits: 2 },
      resegmentCommunicationText: { reservationUnits: 2, fixedUnits: 2 },
      synthesizeCommunicationSpeech: { reservationUnits: 2, fixedUnits: 2 },
      normalizeCommunicationDialectText: { reservationUnits: 2, fixedUnits: 2 },
      recognizeCommunicationDialectAudio: { reservationUnits: 4, fixedUnits: 4 },
      understandCommunicationOmniAudio: {
        reservationUnits: 8,
        fixedUnits: 2,
        tokensPerUnit: 1000
      },
      recognizeCommunicationImageText: { reservationUnits: 4, fixedUnits: 4 },
      suggestCommunicationPictogramMetadata: { reservationUnits: 4, fixedUnits: 4 },
      generateCommunicationPictogram: { reservationUnits: 8, fixedUnits: 8 },
      removeCommunicationImageBackground: { reservationUnits: 4, fixedUnits: 4 }
    });
    const careAiMetering = createCareAiMetering({
      env: {
        CARE_NEXT_ENABLED: 'true',
        CARE_AI_PRICE_POLICY: pricePolicy
      },
      authorizeProfile: async () => true,
      runtimeFactory: () => ({
        async reserve(_fundingId, { requestId, units }) {
          if (careLedger.has(requestId)) {
            return { duplicate: true, status: careLedger.get(requestId).status };
          }
          careLedger.set(requestId, { reserved: units, settled: null, status: 'reserved' });
          return { duplicate: false, status: 'reserved' };
        },
        async settle(_fundingId, _actor, requestId, actualUnits) {
          const entry = careLedger.get(requestId);
          if (entry) {
            entry.settled = actualUnits;
            entry.status = 'completed';
          }
        }
      })
    });

    let reportedTokens = 6200;
    let omniStreamCalls = 0;
    const realOmniProvider = createCommunicationOmniAudioProvider({
      configuration: { model: 'synthetic-omni', timeoutMs: 5000 },
      client: {
        chat: {
          completions: {
            async *create() {
              omniStreamCalls += 1;
              yield {
                choices: [
                  {
                    delta: {
                      content: JSON.stringify({
                        transcript: '帮我拿杯水',
                        intent: '喝水',
                        concepts: ['拿', '水'],
                        polarity: 'affirmative',
                        has_negation: false,
                        need_clarify: true
                      })
                    }
                  }
                ]
              };
              yield { choices: [], usage: { total_tokens: reportedTokens } };
            }
          }
        }
      }
    });

    let asrCalls = 0;
    let allowRecording = true;
    const { client } = buildAppInstance({
      authorizeRecording: async () => allowRecording,
      getOmniProvider: () => realOmniProvider,
      getAsrProvider: () => ({
        recognize: async () => {
          asrCalls += 1;
          return { text: '帮我拿杯水' };
        }
      }),
      meterRecognition: (req, res, next) =>
        enhancementRateLimit(req, res, () =>
          aiTokenQuota(req, res, () => careAiMetering(req, res, next))
        )
    });

    // 1) Omni commit reserves 8192 global tokens, settles to 6200 actual tokens, charges 4 points, and settles Care at ceil(6200/1000)=7 units.
    await client
      .post(`${BASE_PATH}/audio-uploads/billed-1`)
      .set('Authorization', 'Bearer alice')
      .send({
        sha256: WAV_SHA,
        totalBytes: WAV.length,
        contentType: 'audio/wav',
        turnId: 't-bill-1',
        generation: 1,
        purpose: 'picture'
      })
      .expect(200);
    await uploadChunks(client, 'billed-1', [WAV]);

    const omniRes = await client
      .post(`${BASE_PATH}/audio-uploads/billed-1/commit`)
      .set('Authorization', 'Bearer alice')
      .set('X-Care-Funding-Id', 'fund-1')
      .set('X-Care-Profile-Id', 'prof-1')
      .set('Idempotency-Key', 'billed-1-omni')
      .send({ route: 'omni', purpose: 'picture', timeoutMs: 9000 })
      .expect(200);

    assert.equal(omniRes.body.recognitionStatus, 'completed');
    assert.equal(omniRes.body.recognitionResult.needClarify, true);
    assert.equal(omniStreamCalls, 1);
    assert.equal(
      budgetMongo.used('communicationEnhancementDailyBudgets', dayKey),
      4
    );
    assert.equal(
      budgetMongo.used('communicationAiDailyTokenBudgets', dayKey),
      6200
    );
    assert.equal(careLedger.get('billed-1-omni').settled, 7);

    // 2) ASR fallback on the same recording charges 4 enhancement points + Care fixed 4 units, and 0 AI tokens!
    const asrRes = await client
      .post(`${BASE_PATH}/audio-uploads/billed-1/commit`)
      .set('Authorization', 'Bearer alice')
      .set('X-Care-Funding-Id', 'fund-1')
      .set('X-Care-Profile-Id', 'prof-1')
      .set('Idempotency-Key', 'billed-1-asr')
      .send({ route: 'asr', recognitionId: omniRes.body.recognitionId })
      .expect(200);

    assert.equal(asrRes.body.recognitionRoute, 'asr');
    assert.equal(asrRes.body.recognitionStatus, 'completed');
    assert.equal(asrCalls, 1);
    assert.equal(
      budgetMongo.used('communicationEnhancementDailyBudgets', dayKey),
      8
    );
    assert.equal(
      budgetMongo.used('communicationAiDailyTokenBudgets', dayKey),
      6200
    );
    assert.equal(careLedger.get('billed-1-asr').settled, 4);

    // 3) Next Omni request requires 8192 token reservation, exceeding remaining 3800/10000 cap -> 429 before Care receipt or Omni call, releasing claim back to queued.
    await client
      .post(`${BASE_PATH}/audio-uploads/billed-cap`)
      .set('Authorization', 'Bearer alice')
      .send({
        sha256: WAV_SHA,
        totalBytes: WAV.length,
        contentType: 'audio/wav',
        turnId: 't-bill-2',
        generation: 1,
        purpose: 'picture'
      })
      .expect(200);
    await uploadChunks(client, 'billed-cap', [WAV]);

    const cappedRes = await client
      .post(`${BASE_PATH}/audio-uploads/billed-cap/commit`)
      .set('Authorization', 'Bearer alice')
      .set('X-Care-Funding-Id', 'fund-1')
      .set('X-Care-Profile-Id', 'prof-1')
      .set('Idempotency-Key', 'billed-cap-omni')
      .send({ route: 'omni', purpose: 'picture', timeoutMs: 9000 })
      .expect(429);

    assert.equal(cappedRes.body.error.code, GLOBAL_QUOTA_EXCEEDED);
    assert.ok(Number(cappedRes.headers['retry-after']) >= 1);
    assert.equal(careLedger.has('billed-cap-omni'), false);
    assert.equal(omniStreamCalls, 1);

    const stillQueued = await client
      .get(`${BASE_PATH}/audio-uploads/billed-cap`)
      .set('Authorization', 'Bearer alice')
      .expect(200);
    assert.equal(stillQueued.body.recognitionStatus, 'queued');
  });

  it('releases both AI token and Care reservations when consent is withdrawn during metering before provider dispatch', async function() {
    const budgetMongo = createBudgetMongo();
    const fixedNow = new Date('2026-12-20T09:00:00Z');
    const dayKey = '2026-12-20:global';
    const tokenService = createCommunicationAiTokenQuotaService({
      storeClient: budgetMongo,
      now: () => fixedNow,
      lifecycleEnabled: () => false,
      limiter: createMemoryLimiter(200000),
      config: {
        enabled: true,
        monthlyTokens: 200000,
        globalDailyTokens: 50000,
        textReservationTokens: 4096,
        imageReservationTokens: 8192
      }
    });
    const aiTokenQuota = createCommunicationAiTokenQuotaMiddleware({
      config: tokenService.config,
      service: tokenService,
      env: { CARE_NEXT_ENABLED: 'true' }
    });

    const enteredMetering = deferred();
    const resumeMetering = deferred();
    let careReleased = 0;
    let consentAllowed = true;

    const { client } = buildAppInstance({
      authorizeRecording: async () => consentAllowed,
      getOmniProvider: () => ({
        understand: async () => assert.fail('Withdrawn recording must not dispatch to Omni')
      }),
      getAsrProvider: () => ({
        recognize: async () => assert.fail('Withdrawn recording must not dispatch to ASR')
      }),
      meterRecognition: (req, res, next) =>
        aiTokenQuota(req, res, async () => {
          req.careUsage = {
            markProviderStarted() {
              assert.fail('Provider must not start after consent withdrawal');
            },
            async releaseUnexecuted() {
              careReleased += 1;
            }
          };
          enteredMetering.resolve();
          await resumeMetering.promise;
          return next();
        })
    });

    await client
      .post(`${BASE_PATH}/audio-uploads/withdrawn-1`)
      .set('Authorization', 'Bearer alice')
      .send({
        sha256: WAV_SHA,
        totalBytes: WAV.length,
        contentType: 'audio/wav',
        turnId: 't-withdraw',
        generation: 1,
        purpose: 'picture'
      })
      .expect(200);
    await uploadChunks(client, 'withdrawn-1', [WAV]);

    const pendingCommit = client
      .post(`${BASE_PATH}/audio-uploads/withdrawn-1/commit`)
      .set('Authorization', 'Bearer alice')
      .send({ route: 'omni', purpose: 'picture', timeoutMs: 9000 })
      .then(res => res);

    await enteredMetering.promise;
    assert.equal(
      budgetMongo.used('communicationAiDailyTokenBudgets', dayKey),
      8192
    );
    consentAllowed = false;
    resumeMetering.resolve();

    const completed = await pendingCommit;
    assert.equal(completed.status, 200);
    assert.equal(completed.body.recognitionStatus, 'revoked');
    assert.equal(completed.body.recognitionGrant.authorized, false);
    assert.equal(careReleased, 1);
    assert.equal(
      budgetMongo.used('communicationAiDailyTokenBudgets', dayKey),
      0
    );
  });

  it('revokes unsealed uploading protectedRecordings and in-flight recognitions across two Mongo-backed API instances', async function() {
    const mongo = createSharedMongo();
    let time = Date.parse('2026-12-20T10:00:00Z');
    const now = () => time;

    const makePeer = (overrides = {}) => {
      const turnControl = createTurnInterruptControl({
        storage: createMongoTurnInterruptStorage(mongo.connection(), { now })
      });
      const storage = createMongoAudioUploadStorage(mongo.connection(), {
        crypto,
        now
      });
      return buildAppInstance({
        now,
        turnControl,
        storage,
        authorizeRecording: async () => true,
        getAsrProvider: () => ({
          recognize:
            overrides.recognize || (async () => ({ text: '合成转写' }))
        }),
        getOmniProvider: () => ({
          understand:
            overrides.understand ||
            (async () => ({ transcript: '我需要水', concepts: ['水'] }))
        })
      });
    };

    const peerA = makePeer();
    const peerB = makePeer();

    // 1) Unsealed protectedRecording on Peer A (partial chunk uploaded) + unrelated turn upload.
    await peerA.client
      .post(`${BASE_PATH}/audio-uploads/partial-protected`)
      .set('Authorization', 'Bearer alice')
      .send({
        sha256: WAV_SHA,
        totalBytes: WAV.length,
        contentType: 'audio/wav',
        turnId: 'shared-turn',
        generation: 1,
        purpose: 'picture'
      })
      .expect(200);
    await uploadChunks(peerA.client, 'partial-protected', [WAV.subarray(0, 19)]);

    await peerA.client
      .post(`${BASE_PATH}/audio-uploads/other-turn-protected`)
      .set('Authorization', 'Bearer alice')
      .send({
        sha256: WAV_SHA,
        totalBytes: WAV.length,
        contentType: 'audio/wav',
        turnId: 'unrelated-turn',
        generation: 1,
        purpose: 'picture'
      })
      .expect(200);
    await uploadChunks(peerA.client, 'other-turn-protected', [
      WAV.subarray(0, 19)
    ]);

    // Peer B interrupts shared-turn -> Mongo revokeSealedRecognitions must match uploading protectedRecording via $or!
    await peerB.client
      .post(`${BASE_PATH}/turns/shared-turn/interrupt`)
      .set('Authorization', 'Bearer alice')
      .send({ generation: 1, opId: 'peer-b-stop-1' })
      .expect(200, {
        revoked: true,
        opId: 'peer-b-stop-1',
        activeFloorGeneration: 2
      });

    const revokeFind = mongo.findQueries.find(
      entry => entry.collection === 'audio_sessions' && Array.isArray(entry.query.$or)
    );
    assert.ok(revokeFind, 'expected Mongo $or revocation query');
    assert.deepEqual(revokeFind.query.$or, [
      { status: 'sealed' },
      { status: 'uploading', protectedRecording: true }
    ]);

    const revokedDoc = await mongo.collection('audio_sessions').findOne({
      accountScope: 'alice',
      audioId: 'partial-protected'
    });
    assert.equal(revokedDoc.status, 'uploading');
    assert.equal(revokedDoc.protectedRecording, true);
    assert.equal(revokedDoc.bufferedBytes, 0);
    assert.equal(revokedDoc.recognitionStatus, 'revoked');
    assert.deepEqual(openEncryptedAudioDoc(revokedDoc).bytes, [null]);

    // Unrelated turn's encrypted bytes remain untouched.
    const untouchedDoc = await mongo.collection('audio_sessions').findOne({
      accountScope: 'alice',
      audioId: 'other-turn-protected'
    });
    assert.equal(untouchedDoc.bufferedBytes, 19);
    assert.equal(
      Buffer.from(openEncryptedAudioDoc(untouchedDoc).bytes[0], 'base64').length,
      19
    );

    // Subsequent PUT and commit on Peer A stay revoked without buffering or dispatching.
    const putAfterInterrupt = await peerA.client
      .put(`${BASE_PATH}/audio-uploads/partial-protected`)
      .set('Authorization', 'Bearer alice')
      .set('Content-Type', 'application/octet-stream')
      .set('Upload-Offset', '19')
      .set('X-Chunk-Sha256', sha256(WAV.subarray(19)))
      .send(WAV.subarray(19))
      .expect(200);
    assert.equal(putAfterInterrupt.body.recognitionStatus, 'revoked');

    const commitAfterInterrupt = await peerA.client
      .post(`${BASE_PATH}/audio-uploads/partial-protected/commit`)
      .set('Authorization', 'Bearer alice')
      .send({ route: 'omni', purpose: 'picture', timeoutMs: 9000 })
      .expect(200);
    assert.equal(commitAfterInterrupt.body.recognitionStatus, 'revoked');
    assert.equal(commitAfterInterrupt.body.recognitionGrant.authorized, false);

    // 2) Cross-instance interrupt during in-flight Omni purges late result and encrypted bytes.
    const omniEntered = deferred();
    const omniRelease = deferred();
    const peerC = makePeer({
      understand: async () => {
        omniEntered.resolve();
        return omniRelease.promise;
      }
    });

    await peerC.client
      .post(`${BASE_PATH}/audio-uploads/inflight-omni`)
      .set('Authorization', 'Bearer alice')
      .send({
        sha256: WAV_SHA,
        totalBytes: WAV.length,
        contentType: 'audio/wav',
        turnId: 'shared-turn',
        generation: 2,
        purpose: 'picture'
      })
      .expect(200);
    await uploadChunks(peerC.client, 'inflight-omni', [WAV]);

    const inFlightCommit = peerC.client
      .post(`${BASE_PATH}/audio-uploads/inflight-omni/commit`)
      .set('Authorization', 'Bearer alice')
      .send({ route: 'omni', purpose: 'picture', timeoutMs: 9000 })
      .then(res => res);

    await omniEntered.promise;
    await peerB.client
      .post(`${BASE_PATH}/turns/shared-turn/interrupt`)
      .set('Authorization', 'Bearer alice')
      .send({ generation: 2, opId: 'peer-b-stop-2' })
      .expect(200);
    omniRelease.resolve({ transcript: '迟到语义结果', concepts: ['水'] });

    const settledInFlight = await inFlightCommit;
    assert.equal(settledInFlight.body.recognitionStatus, 'revoked');
    assert.equal(settledInFlight.body.recognitionResult, undefined);
    const purgedInFlight = await mongo.collection('audio_sessions').findOne({
      accountScope: 'alice',
      audioId: 'inflight-omni'
    });
    assert.equal(purgedInFlight.bufferedBytes, 0);
    assert.equal(
      openEncryptedAudioDoc(purgedInFlight).recognitionResult,
      undefined
    );
  });

  it('enforces the 5-minute fallback window, N38 expired byte cleanup, concurrent multi-instance commits, and lease/capacity terminal states', async function() {
    const mongo = createSharedMongo();
    let time = Date.parse('2026-12-20T12:00:00Z');
    const now = () => time;
    let omniCalls = 0;
    let asrCalls = 0;
    let omniImpl = async () => ({
      transcript: '我要喝水',
      concepts: ['喝水'],
      needClarify: false
    });

    const makePeer = (opts = {}) => {
      const turnControl = createTurnInterruptControl({
        storage: createMongoTurnInterruptStorage(mongo.connection(), { now })
      });
      const storage = createMongoAudioUploadStorage(mongo.connection(), {
        crypto,
        now
      });
      return buildAppInstance({
        now,
        leaseMs: opts.leaseMs || 60000,
        maxConcurrentRecognitions: opts.maxConcurrentRecognitions,
        turnControl,
        storage,
        authorizeRecording: async () => true,
        getOmniProvider: () => ({
          understand: (...args) => {
            omniCalls += 1;
            return (opts.understand || omniImpl)(...args);
          }
        }),
        getAsrProvider: () => ({
          recognize: async () => {
            asrCalls += 1;
            return { text: '并发安全方言回退' };
          }
        })
      });
    };

    const peerA = makePeer();
    const peerB = makePeer();

    // 1) 5 concurrent Omni commits + 5 concurrent ASR fallback commits across Peer A and Peer B.
    await peerA.client
      .post(`${BASE_PATH}/audio-uploads/concurrent-1`)
      .set('Authorization', 'Bearer alice')
      .send({
        sha256: WAV_SHA,
        totalBytes: WAV.length,
        contentType: 'audio/wav',
        turnId: 't-conc',
        generation: 1,
        purpose: 'picture'
      })
      .expect(200);
    await uploadChunks(peerA.client, 'concurrent-1', [WAV]);

    const omniResponses = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        (idx % 2 === 0 ? peerA : peerB).client
          .post(`${BASE_PATH}/audio-uploads/concurrent-1/commit`)
          .set('Authorization', 'Bearer alice')
          .set('Idempotency-Key', 'conc-omni')
          .send({ route: 'omni', purpose: 'picture', timeoutMs: 9000 })
      )
    );
    for (const res of omniResponses) {
      assert.equal(res.status, 200);
    }
    const recognitionId = omniResponses[0].body.recognitionId;
    assert.equal(omniCalls, 1);

    // Advance to 5m - 1ms (299999 ms): fallback across instances still succeeds once and frees bytes.
    time += FALLBACK_WINDOW_MS - 1;
    const asrResponses = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        (idx % 2 === 0 ? peerB : peerA).client
          .post(`${BASE_PATH}/audio-uploads/concurrent-1/commit`)
          .set('Authorization', 'Bearer alice')
          .set('Idempotency-Key', 'concurrent-1-asr')
          .send({ route: 'asr', recognitionId })
      )
    );
    for (const res of asrResponses) {
      assert.equal(res.status, 200);
      assert.equal(res.body.recognitionId, recognitionId);
    }
    assert.equal(asrCalls, 1);
    const afterConcurrentDoc = await mongo.collection('audio_sessions').findOne({
      accountScope: 'alice',
      audioId: 'concurrent-1'
    });
    assert.equal(afterConcurrentDoc.bufferedBytes, 0);

    // 2) At 5m (300000 ms), rejected fallback durably clears encrypted bytes while preserving receipt & Omni result.
    await peerA.client
      .post(`${BASE_PATH}/audio-uploads/window-expired`)
      .set('Authorization', 'Bearer alice')
      .send({
        sha256: WAV_SHA,
        totalBytes: WAV.length,
        contentType: 'audio/wav',
        turnId: 't-win',
        generation: 1,
        purpose: 'picture'
      })
      .expect(200);
    await uploadChunks(peerA.client, 'window-expired', [WAV]);
    const windowOmni = await peerA.client
      .post(`${BASE_PATH}/audio-uploads/window-expired/commit`)
      .set('Authorization', 'Bearer alice')
      .send({ route: 'omni', purpose: 'picture', timeoutMs: 9000 })
      .expect(200);

    time += FALLBACK_WINDOW_MS;
    await peerB.client
      .post(`${BASE_PATH}/audio-uploads/window-expired/commit`)
      .set('Authorization', 'Bearer alice')
      .set('Idempotency-Key', 'window-expired-asr')
      .send({ route: 'asr', recognitionId: windowOmni.body.recognitionId })
      .expect(409, { code: 'FALLBACK_NOT_AVAILABLE' });

    const cleanedExpiredDoc = await mongo.collection('audio_sessions').findOne({
      accountScope: 'alice',
      audioId: 'window-expired'
    });
    assert.equal(cleanedExpiredDoc.bufferedBytes, 0);
    assert.deepEqual(openEncryptedAudioDoc(cleanedExpiredDoc).bytes, [null]);
    const preservedStatus = await peerA.client
      .get(`${BASE_PATH}/audio-uploads/window-expired`)
      .set('Authorization', 'Bearer alice')
      .expect(200);
    assert.equal(preservedStatus.body.recognitionStatus, 'completed');
    assert.equal(preservedStatus.body.recognitionResult.transcript, '我要喝水');

    // 3) Expired semantic lease transitions to RECOGNITION_OUTCOME_UNKNOWN without re-dispatching.
    const leaseEntered = deferred();
    const slowGate = deferred();
    const shortLeasePeer = makePeer({
      leaseMs: 1000,
      understand: () => {
        leaseEntered.resolve();
        return slowGate.promise;
      }
    });
    await shortLeasePeer.client
      .post(`${BASE_PATH}/audio-uploads/lease-expired`)
      .set('Authorization', 'Bearer alice')
      .send({
        sha256: WAV_SHA,
        totalBytes: WAV.length,
        contentType: 'audio/wav',
        turnId: 't-lease',
        generation: 1,
        purpose: 'picture'
      })
      .expect(200);
    await uploadChunks(shortLeasePeer.client, 'lease-expired', [WAV]);

    const firstLeaseCommit = shortLeasePeer.client
      .post(`${BASE_PATH}/audio-uploads/lease-expired/commit`)
      .set('Authorization', 'Bearer alice')
      .send({ route: 'omni', purpose: 'picture', timeoutMs: 9000 })
      .then(res => res);
    await leaseEntered.promise;
    const callsBeforeReplay = omniCalls;
    time += 1001;

    const unknownOutcome = await peerB.client
      .post(`${BASE_PATH}/audio-uploads/lease-expired/commit`)
      .set('Authorization', 'Bearer alice')
      .send({ route: 'omni', purpose: 'picture', timeoutMs: 9000 })
      .expect(200);
    assert.equal(unknownOutcome.body.recognitionStatus, 'failed');
    assert.equal(
      unknownOutcome.body.recognitionError,
      'RECOGNITION_OUTCOME_UNKNOWN'
    );
    assert.equal(omniCalls, callsBeforeReplay);

    slowGate.resolve({ transcript: '过期租约结果', concepts: ['水'] });
    const firstFinished = await firstLeaseCommit;
    assert.equal(firstFinished.body.recognitionResult, undefined);

    // 4) ASR fallback at capacity transitions to terminal ASR_CAPACITY_EXCEEDED and purges bytes.
    const zeroCapAsrPeer = makePeer({ maxConcurrentRecognitions: 0 });
    await peerA.client
      .post(`${BASE_PATH}/audio-uploads/cap-asr`)
      .set('Authorization', 'Bearer alice')
      .send({
        sha256: WAV_SHA,
        totalBytes: WAV.length,
        contentType: 'audio/wav',
        turnId: 't-cap',
        generation: 1,
        purpose: 'picture'
      })
      .expect(200);
    await uploadChunks(peerA.client, 'cap-asr', [WAV]);
    const capOmni = await peerA.client
      .post(`${BASE_PATH}/audio-uploads/cap-asr/commit`)
      .set('Authorization', 'Bearer alice')
      .send({ route: 'omni', purpose: 'picture', timeoutMs: 9000 })
      .expect(200);

    const capFallback = await zeroCapAsrPeer.client
      .post(`${BASE_PATH}/audio-uploads/cap-asr/commit`)
      .set('Authorization', 'Bearer alice')
      .set('Idempotency-Key', 'cap-asr-asr')
      .send({ route: 'asr', recognitionId: capOmni.body.recognitionId })
      .expect(200);
    assert.equal(capFallback.body.recognitionStatus, 'failed');
    assert.equal(capFallback.body.recognitionError, 'ASR_CAPACITY_EXCEEDED');
    const capDoc = await mongo.collection('audio_sessions').findOne({
      accountScope: 'alice',
      audioId: 'cap-asr'
    });
    assert.equal(capDoc.bufferedBytes, 0);
  });
});
