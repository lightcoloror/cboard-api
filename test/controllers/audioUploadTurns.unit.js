'use strict';

const assert = require('assert').strict;
const { createHash } = require('crypto');
const express = require('express');
const request = require('supertest');
const nock = require('nock');
const { createAudioUploadRouter, createCommunicationTurnMiddleware } = require('../../api/controllers/audioUploads');
const { generateCommunicationSentences, synthesizeCommunicationSpeech } = require('../../api/controllers/gpt');
const communicationAiUsage = require('../../api/helpers/communicationAiUsage');
const { createAudioUploadSessionStore, createMemoryAudioUploadStorage } = require('../../api/helpers/audioUploadSessionStore');
const { createTurnInterruptControl } = require('../../api/helpers/turnInterruptControl');

const digest = buffer => createHash('sha256').update(buffer).digest('hex');
const audio = Buffer.from('ID3test-audio');
const key = { accountScope: 'alice', audioId: 'audio-1' };
const turn = { turnId: 'turn-1', generation: 1 };
const init = { ...turn, contentType: 'audio/mpeg', totalBytes: audio.length, sha256: digest(audio) };
const base = '/gpt/communication';
const upload = base + '/audio-uploads/' + key.audioId;
const interrupt = base + '/turns/' + turn.turnId + '/interrupt';

function deferred() {
  let resolve;
  const promise = new Promise(complete => { resolve = complete; });
  return { promise, resolve };
}

function fixture({ recognize = async () => ({ text: 'synthetic transcript' }), meterRecognition, maxAccountBytes } = {}) {
  const app = express();
  const turnControl = createTurnInterruptControl();
  const storage = createMemoryAudioUploadStorage({ maxAccountBytes });
  const writes = [];
  const store = createAudioUploadSessionStore({
    turnControl,
    storage: {
      ...storage,
      transact(input, update) {
        return storage.transact(input, session => {
          const change = update(session);
          if (change.session) writes.push(change.session.recognitionStatus);
          return change;
        });
      }
    }
  });
  const authenticateBearer = async (req, token) => {
    const id = { 'Bearer alice': 'alice', 'Bearer bob': 'bob' }[token];
    if (!id) return false;
    req.user = { id, role: 'user' };
    return true;
  };

  app.use(express.json());
  app.use(base, createAudioUploadRouter({
    store, turnControl, authenticateBearer, meterRecognition,
    getAsrProvider: () => ({ recognize })
  }));
  const withTurn = operationId => [
    async (req, res, next) => {
      await authenticateBearer(req, req.get('Authorization'));
      req.swagger = { operation: { operationId } };
      next();
    },
    createCommunicationTurnMiddleware(turnControl)
  ];
  app.post(base + '/speech', ...withTurn('synthesizeCommunicationSpeech'), synthesizeCommunicationSpeech);
  app.post(base + '/sentences', ...withTurn('generateCommunicationSentences'), generateCommunicationSentences);

  return { client: request(app), store, turnControl, writes };
}

function asAlice(test) {
  return test.set('Authorization', 'Bearer alice');
}

function put(client, offset, bytes, sha = digest(bytes)) {
  return asAlice(client.put(upload)).set('Content-Type', 'application/octet-stream')
    .set('Upload-Offset', String(offset)).set('X-Chunk-Sha256', sha).send(bytes);
}

async function uploadAll(client, body = init) {
  await asAlice(client.post(upload)).send(body).expect(200);
  await put(client, 0, audio).expect(200);
}

describe('Resumable communication audio uploads', () => {
  it('initializes, resumes by HEAD/GET, seals, and returns the verified bytes to ASR', async () => {
    let recognized;
    const { client } = fixture({ recognize: async input => {
      recognized = input;
      return { text: 'synthetic transcript' };
    } });
    const created = await asAlice(client.post(upload)).send(init).expect(200);
    assert.equal(created.body.uploadOffset, 0);
    assert.equal(created.body.status, 'uploading');

    await put(client, 0, audio.subarray(0, 3)).expect(200, { uploadOffset: 3 });
    await asAlice(client.head(upload)).expect('Upload-Offset', '3')
      .expect('Upload-Length', String(audio.length)).expect('Upload-Status', 'uploading').expect(200);
    const resumed = await asAlice(client.get(upload)).expect(200);
    assert.equal(resumed.body.uploadOffset, 3);
    await put(client, resumed.body.uploadOffset, audio.subarray(3)).expect(200);

    const sealed = await asAlice(client.post(upload + '/commit')).expect(200);
    assert.equal(sealed.body.status, 'sealed');
    assert.match(sealed.body.audioReceipt, /^audio_/);
    assert.match(sealed.body.recognitionId, /^asr_/);
    assert.equal(sealed.body.recognitionStatus, 'completed');
    assert.deepEqual(recognized, { buffer: audio, mimetype: init.contentType });
    assert.deepEqual(sealed.body.recognitionResult, { text: 'synthetic transcript' });
    await asAlice(client.post(upload)).send(init).expect(200, sealed.body);
  });

  it('replays the original ACK after later chunks and rejects different bytes at a prior offset', async () => {
    const { client } = fixture();
    await asAlice(client.post(upload)).send(init).expect(200);
    const first = audio.subarray(0, 3);
    await put(client, 0, first).expect(200, { uploadOffset: 3 });
    await put(client, 3, audio.subarray(3)).expect(200);
    await put(client, 0, first).expect('Upload-Offset', '3').expect(200, { uploadOffset: 3 });
    await put(client, 0, Buffer.from('BAD'), digest(first))
      .expect('Upload-Offset', String(audio.length))
      .expect(409, { code: 'UPLOAD_CHUNK_CONFLICT', uploadOffset: audio.length });
    await asAlice(client.post(upload + '/commit')).expect(200);
    await put(client, 0, first).expect(200, { uploadOffset: 3 });
  });

  it('returns the authoritative offset on conflict and accepts a resumed chunk at that offset', async () => {
    const { client } = fixture();
    await asAlice(client.post(upload)).send(init).expect(200);
    await put(client, 0, audio.subarray(0, 3)).expect(200);
    const conflict = await put(client, 1, audio.subarray(1))
      .expect('Upload-Offset', '3')
      .expect(409, { code: 'UPLOAD_OFFSET_CONFLICT', uploadOffset: 3 });
    await put(client, conflict.body.uploadOffset, audio.subarray(conflict.body.uploadOffset)).expect(200);
    await asAlice(client.post(upload + '/commit')).expect(200);
    await asAlice(client.post(upload)).send({ ...init, totalBytes: audio.length + 1 })
      .expect(409, { code: 'UPLOAD_METADATA_CONFLICT', uploadOffset: audio.length });
  });

  it('seals and runs ASR only once across concurrent and repeated commits', async () => {
    const ready = deferred();
    const result = deferred();
    let calls = 0;
    let metered = 0;
    const { client } = fixture({
      recognize: () => {
        calls += 1;
        ready.resolve();
        return result.promise;
      },
      meterRecognition: (req, res, next) => {
        assert.equal(req.swagger.operation.operationId, 'recognizeCommunicationDialectAudio');
        metered += 1;
        return next();
      }
    });
    await uploadAll(client);
    const first = asAlice(client.post(upload + '/commit')).then(response => response);
    await ready.promise;
    let duplicate;
    try {
      duplicate = await asAlice(client.post(upload + '/commit')).expect(200);
      assert.equal(duplicate.body.recognitionStatus, 'running');
    } finally {
      result.resolve({ text: 'finished' });
    }
    const completed = await first;
    const replay = await asAlice(client.post(upload + '/commit')).expect(200);
    assert.equal(completed.status, 200);
    assert.equal(duplicate.body.audioReceipt, completed.body.audioReceipt);
    assert.equal(duplicate.body.recognitionId, completed.body.recognitionId);
    assert.deepEqual(replay.body, completed.body);
    assert.equal(calls, 1);
    assert.equal(metered, 1);
  });

  it('can reclaim a sealed job after metering prevents provider execution', async () => {
    let metered = 0;
    let called = 0;
    const { client } = fixture({
      meterRecognition: (req, res, next) => {
        metered += 1;
        return metered === 1 ? res.sendStatus(429) : next();
      },
      recognize: async () => {
        called += 1;
        return { text: 'synthetic transcript' };
      }
    });
    await uploadAll(client);
    await asAlice(client.post(upload + '/commit')).expect(429);
    const queued = await asAlice(client.get(upload)).expect(200);
    assert.equal(queued.body.recognitionStatus, 'queued');
    const completed = await asAlice(client.post(upload + '/commit')).expect(200);
    assert.equal(completed.body.recognitionId, queued.body.recognitionId);
    assert.equal(completed.body.audioReceipt, queued.body.audioReceipt);
    assert.equal(called, 1);
  });

  for (const [errorProperties, status] of [
    [{ status: 503 }, 503],
    [{ status: 429 }, 429],
    [{ status: 408 }, 408],
    [{ name: 'TimeoutError' }, 500],
    [{ code: 'ECONNRESET' }, 500]
  ]) {
    it('retries the same sealed audio after ' + (errorProperties.code || errorProperties.name || status), async () => {
      let attempts = 0;
      const billedAttempts = new Set();
      const { client } = fixture({
        meterRecognition(req, res, next) {
          const requestId = req.get('Idempotency-Key');
          assert.ok(requestId);
          assert.ok(!billedAttempts.has(requestId));
          billedAttempts.add(requestId);
          return next();
        },
        recognize: async file => {
          assert.deepEqual(file.buffer, audio);
          if (++attempts === 1) throw Object.assign(new Error('synthetic failure'), errorProperties);
          return { text: 'synthetic transcript' };
        }
      });
      const commit = () => asAlice(client.post(upload + '/commit')).set('Idempotency-Key', 'original-key');

      await uploadAll(client);
      await commit().expect(status);
      const queued = await asAlice(client.get(upload)).expect(200);
      assert.equal(queued.body.recognitionStatus, 'queued');
      assert.equal(queued.body.recognitionError, undefined);
      const completed = await commit().expect(200);
      assert.equal(completed.body.recognitionStatus, 'completed');
      assert.equal(completed.body.recognitionId, queued.body.recognitionId);
      assert.equal(completed.body.audioReceipt, queued.body.audioReceipt);
      await commit().expect(200, completed.body);
      assert.equal(attempts, 2);
      assert.equal(billedAttempts.size, 2);
    });
  }

  for (const status of [413, 415, 422]) {
    it('finalizes a deterministic ASR rejection and frees bytes after HTTP ' + status, async () => {
      let attempts = 0;
      const { client } = fixture({
        maxAccountBytes: audio.length,
        recognize: async () => {
          attempts += 1;
          throw Object.assign(new Error('invalid audio'), { status });
        }
      });
      await uploadAll(client);
      await asAlice(client.post(upload + '/commit')).expect(status);
      await asAlice(client.post(upload + '/commit')).expect('Recognition-Status', 'failed').expect(200);
      assert.equal(attempts, 1);
      await asAlice(client.post(upload + '-next')).send(init).expect(200);
      const nextChunk = asAlice(client.put(upload + '-next')).set('Content-Type', 'application/octet-stream')
        .set('Upload-Offset', '0').set('X-Chunk-Sha256', digest(audio)).send(audio);
      await nextChunk.expect(200);
    });
  }

  it('frees sealed revoked audio immediately and keeps its checksum and chunk acknowledgments', async () => {
    const { client, store } = fixture({ maxAccountBytes: audio.length });
    await uploadAll(client);
    const sealed = await store.commitUpload(key);
    await asAlice(client.post(interrupt)).send({ generation: 1, opId: 'stop-sealed' }).expect(200);
    const nextKey = { ...key, audioId: 'audio-2' };
    await store.initSession({ ...init, ...nextKey, generation: 2 });
    assert.deepEqual(await store.appendChunk({
      ...nextKey, expectedOffset: 0, chunkSha256: digest(audio), chunkBuffer: audio
    }), { uploadOffset: audio.length });

    const revoked = await asAlice(client.post(upload + '/commit')).expect(200);
    assert.equal(revoked.body.recognitionStatus, 'revoked');
    assert.equal(revoked.body.audioReceipt, sealed.audioReceipt);
    await put(client, 0, audio).expect(200, { uploadOffset: audio.length });
    await asAlice(client.post(upload)).send({ ...init, sha256: 'a'.repeat(64) }).expect(409);
  });

  it('rejects incorrect chunk and whole-file SHA-256 without running ASR', async () => {
    const { client } = fixture({ recognize: () => assert.fail('invalid audio must not reach ASR') });
    const invalid = '0'.repeat(64);
    await asAlice(client.post(upload)).send({ ...init, sha256: invalid }).expect(200);
    await put(client, 0, audio, invalid).expect(422, { code: 'UPLOAD_CHUNK_CHECKSUM_MISMATCH' });
    await asAlice(client.post(upload + '/commit')).expect(409, { code: 'UPLOAD_INCOMPLETE', uploadOffset: 0 });
    await put(client, 0, audio).expect(200);
    await asAlice(client.post(upload + '/commit')).expect(422, { code: 'UPLOAD_CHECKSUM_MISMATCH' });
    const response = await asAlice(client.get(upload)).expect(200);
    assert.equal(response.body.audioReceipt, null);
    assert.equal(response.body.recognitionId, null);
  });

  it('isolates account scope even when the caller supplies a different account scope', async () => {
    const { client } = fixture();
    await client.post(upload).send(init).expect(401);
    await uploadAll(client, { ...init, accountScope: 'bob' });
    await client.get(upload).set('Authorization', 'Bearer bob').expect(404);
    await client.post(interrupt).set('Authorization', 'Bearer bob')
      .send({ ...turn, opId: 'same-op', accountScope: 'alice' }).expect(200);
    await asAlice(client.post(upload + '/commit')).expect(200);
  });

  it('resumes and seals an existing upload after an offline interrupt without starting ASR', async () => {
    let recognized = 0;
    let metered = 0;
    const { client } = fixture({
      recognize: async () => { recognized += 1; },
      meterRecognition: (req, res, next) => { metered += 1; return next(); }
    });
    await asAlice(client.post(upload)).send(init).expect(200);
    await put(client, 0, audio.subarray(0, 3)).expect(200);
    await asAlice(client.post(interrupt)).send({ generation: 1, opId: 'offline-stop' }).expect(200);
    await asAlice(client.post(base + '/audio-uploads/new-id')).send(init)
      .expect(409, { code: 'TURN_REVOKED', activeFloorGeneration: 2 });

    await asAlice(client.post(upload)).send(init).expect(200);
    await asAlice(client.head(upload)).expect('Upload-Offset', '3')
      .expect('Recognition-Status', 'revoked').expect(200);
    const status = await asAlice(client.get(upload)).expect(200);
    assert.equal(status.body.recognitionStatus, 'revoked');
    await put(client, status.body.uploadOffset, audio.subarray(3)).expect(200);

    const sealed = await asAlice(client.post(upload + '/commit'))
      .expect('Recognition-Status', 'revoked').expect(200);
    assert.equal(sealed.body.status, 'sealed');
    assert.match(sealed.body.audioReceipt, /^audio_/);
    assert.equal(sealed.body.recognitionResult, undefined);
    await asAlice(client.post(upload + '/commit')).expect(200, sealed.body);
    await asAlice(client.get(upload)).expect(200, sealed.body);
    await asAlice(client.post(upload)).send(init).expect(200, sealed.body);
    assert.equal(recognized, 0);
    assert.equal(metered, 0);
  });

  it('releases an ASR claim when an interrupt arrives during metering', async () => {
    const metering = deferred();
    const resume = deferred();
    let released = 0;
    const { client } = fixture({
      recognize: () => assert.fail('revoked audio must not reach the provider'),
      meterRecognition: async (req, res, next) => {
        req.careUsage = { releaseUnexecuted: async () => { released += 1; } };
        metering.resolve();
        await resume.promise;
        return next();
      }
    });
    await uploadAll(client);
    const commit = asAlice(client.post(upload + '/commit')).then(response => response);
    await metering.promise;
    try {
      await asAlice(client.post(interrupt)).send({ generation: 1, opId: 'during-metering' }).expect(200);
    } finally {
      resume.resolve();
    }
    const sealed = await commit;
    assert.equal(sealed.status, 200);
    assert.equal(sealed.body.recognitionStatus, 'revoked');
    assert.match(sealed.body.audioReceipt, /^audio_/);
    assert.equal(released, 1);
    await asAlice(client.post(upload + '/commit')).expect(200, sealed.body);
  });

  it('removes a completed transcript from subsequent status reads after an interrupt', async () => {
    const { client } = fixture();
    await uploadAll(client);
    const completed = await asAlice(client.post(upload + '/commit')).expect(200);
    assert(completed.body.recognitionResult);
    await asAlice(client.post(interrupt)).send({ generation: 1, opId: 'after-completion' }).expect(200);
    const revoked = await asAlice(client.get(upload)).expect(200);
    assert.equal(revoked.body.audioReceipt, completed.body.audioReceipt);
    assert.equal(revoked.body.recognitionStatus, 'revoked');
    assert.equal(revoked.body.recognitionResult, undefined);
  });

  it('does not submit or deliver ASR that finishes after an interrupt', async () => {
    const ready = deferred();
    const result = deferred();
    const { client, writes } = fixture({ recognize: () => {
      ready.resolve();
      return result.promise;
    } });
    await uploadAll(client);
    const commit = asAlice(client.post(upload + '/commit')).then(response => response);
    await ready.promise;
    try {
      await asAlice(client.post(interrupt)).send({ generation: 1, opId: 'stop-1', playedPrefix: 'prefix' })
        .expect(200, { revoked: true, opId: 'stop-1', activeFloorGeneration: 2 });
    } finally {
      result.resolve({ text: 'late synthetic transcript' });
    }
    const stale = await commit;
    assert.equal(stale.status, 200);
    assert.equal(stale.body.recognitionStatus, 'revoked');
    assert.equal(stale.body.recognitionResult, undefined);
    assert.match(stale.body.audioReceipt, /^audio_/);
    assert(!writes.includes('completed'));
    await asAlice(client.get(upload)).expect(200, stale.body);
  });

  it('ignores a repeated old interrupt and rejects use of its opId for a different generation', async () => {
    const { client, turnControl } = fixture();
    const old = { generation: 1, opId: 'stop-1' };
    await asAlice(client.post(interrupt)).send(old).expect(200);
    await uploadAll(client, { ...init, generation: 2 });
    await asAlice(client.post(interrupt)).send(old)
      .expect(200, { revoked: true, opId: 'stop-1', activeFloorGeneration: 2 });
    await asAlice(client.post(interrupt)).send({ ...old, generation: 2 }).expect(409);
    await assert.rejects(() => turnControl.assertTurnStillActive({ ...key, ...turn, generation: 0 }),
      { code: 'TURN_REVOKED', activeFloorGeneration: 2 });
    await asAlice(client.post(upload + '/commit')).expect(200);
  });

  it('withholds a late sentence result from the existing reply controller', async () => {
    const { client } = fixture();
    const accountingReached = deferred();
    const accountingFinished = deferred();
    const previousUsage = communicationAiUsage.settleAndRecordCommunicationAiUsage;
    const env = {
      AI_API_KEY: process.env.AI_API_KEY,
      AI_BASE_URL: process.env.AI_BASE_URL,
      AI_MODEL: process.env.AI_MODEL
    };
    process.env.AI_API_KEY = 'synthetic-reply-test';
    process.env.AI_BASE_URL = 'https://reply.example.test/v1';
    process.env.AI_MODEL = 'synthetic';
    communicationAiUsage.settleAndRecordCommunicationAiUsage = () => {
      accountingReached.resolve();
      return accountingFinished.promise;
    };
    const stub = nock('https://reply.example.test')
      .post('/v1/chat/completions')
      .reply(200, { choices: [{ message: { content: '饮水。' } }] });

    try {
      const pending = asAlice(client.post(base + '/sentences')).set('X-Turn-Id', turn.turnId)
        .set('X-Turn-Generation', '1').send({ pictogramLabels: ['饮水'] }).then(response => response);
      const phase = await Promise.race([
        accountingReached.promise.then(() => 'accounting'), pending.then(() => 'response')
      ]);
      assert.equal(phase, 'accounting');
      try {
        await asAlice(client.post(interrupt)).send({ generation: 1, opId: 'stop-reply' }).expect(200);
      } finally {
        accountingFinished.resolve();
      }
      const stale = await pending;
      assert.equal(stale.status, 409);
      assert.equal(stale.body.error.code, 'TURN_REVOKED');
      assert(stub.isDone());
    } finally {
      nock.cleanAll();
      communicationAiUsage.settleAndRecordCommunicationAiUsage = previousUsage;
      for (const [name, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('withholds a late TTS response from the existing controller', async () => {
    const { client } = fixture();
    const ready = deferred();
    const result = deferred();
    const savedFetch = global.fetch;
    const changes = {
      AI_TTS_PROVIDER: 'openai-compatible',
      AI_TTS_API_KEY: 'synthetic-generation-test',
      AI_TTS_BASE_URL: 'https://tts.example.test/v1',
      AI_TTS_MODEL: 'synthetic'
    };
    const savedEnv = Object.fromEntries(Object.keys(changes).map(name => [name, process.env[name]]));
    Object.assign(process.env, changes);
    global.fetch = () => {
      ready.resolve();
      return result.promise;
    };
    try {
      const pending = asAlice(client.post(base + '/speech')).set('X-Turn-Id', turn.turnId)
        .set('X-Turn-Generation', '1').send({ text: 'Synthetic input' }).then(response => response);
      const phase = await Promise.race([ready.promise.then(() => 'provider'), pending.then(() => 'response')]);
      assert.equal(phase, 'provider');
      try {
        await asAlice(client.post(interrupt)).send({ generation: 1, opId: 'stop-tts' }).expect(200);
      } finally {
        result.resolve(new Response(Buffer.from('synthetic MP3'), {
          status: 200, headers: { 'Content-Type': 'audio/mpeg' }
        }));
      }
      const stale = await pending;
      assert.equal(stale.status, 409);
      assert.equal(stale.body.error.code, 'TURN_REVOKED');
    } finally {
      global.fetch = savedFetch;
      for (const [name, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
