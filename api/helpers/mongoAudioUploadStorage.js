'use strict';

const { randomUUID } = require('node:crypto');
const { indexedCollection, expiryIndex, duplicateKey, durableWrite } = require('./mongoPersistence');
const { turnError } = require('./turnInterruptControl');

function createMongoAudioUploadStorage(connection, { crypto, now = Date.now } = {}) {
  const getCollection = indexedCollection(connection, 'audio_sessions', [
    [{ accountScope: 1, audioId: 1 }, { unique: true }], expiryIndex,
    [{ accountScope: 1, turnId: 1, status: 1, generation: 1 }, {}]
  ]);

  function context({ accountScope, audioId }, version) {
    return JSON.stringify(['audio_sessions', accountScope, audioId, version]);
  }

  function encode(session, version) {
    const { uploadOffset, expiresAt, leaseUntil, chunks, recognitionResult, recognitionError, ...metadata } = session;
    const payload = {
      bytes: chunks.map(chunk => chunk.bytes?.toString('base64') ?? null), recognitionResult, recognitionError
    };
    return {
      ...metadata, version, offset: uploadOffset, expiresAt: new Date(expiresAt),
      leaseUntil: leaseUntil == null ? null : new Date(leaseUntil),
      chunks: chunks.map(({ bytes, ...chunk }) => chunk),
      sealedPayload: crypto.seal(payload, context(metadata, version))
    };
  }

  function decode(document) {
    const { _id, version, offset, expiresAt, leaseUntil, chunks, sealedPayload, ...metadata } = document;
    const { bytes, recognitionResult, recognitionError } = crypto.open(sealedPayload, context(metadata, version));
    return {
      ...metadata, uploadOffset: offset, expiresAt: +expiresAt, leaseUntil: leaseUntil == null ? null : +leaseUntil,
      chunks: chunks.map((chunk, index) => bytes[index] === null ? chunk : {
        ...chunk, bytes: Buffer.from(bytes[index], 'base64')
      }),
      recognitionResult, recognitionError
    };
  }

  async function transact({ accountScope, audioId }, update) {
    const collection = await getCollection();
    const key = { accountScope, audioId };
    for (let retry = 0; retry < 16; retry++) {
      const previous = await collection.findOne(key, { readPreference: 'primary' });
      const live = previous?.expiresAt > now();
      const { session, value } = await update(live ? decode(previous) : undefined);
      if (!session) return value;

      const version = randomUUID();
      const next = encode(session, version);
      if (previous) {
        // Compare the version and expiry so only one writer can advance
        // the offset or claim recognition from a given document.
        const time = new Date(now());
        const expiry = live ? { $gt: time } : { $lte: time };
        const result = await collection.replaceOne({ ...key, version: previous.version, expiresAt: expiry }, next, durableWrite);
        if (result.matchedCount === 1 || result.result?.n === 1) return value;
      } else {
        try {
          await collection.insertOne(next, durableWrite);
          return value;
        } catch (error) {
          duplicateKey(error);
        }
      }
    }
    throw turnError(503, 'UPLOAD_STORAGE_BUSY');
  }

  async function revokeSealedRecognitions({ accountScope, turnId, activeFloorGeneration }, revokeRecognition) {
    const collection = await getCollection();
    const cursor = collection.find({
      accountScope, turnId, generation: { $lt: activeFloorGeneration },
      $or: [{ status: 'sealed' }, { status: 'uploading', protectedRecording: true }],
      recognitionStatus: { $ne: 'revoked' }, expiresAt: { $gt: new Date(now()) }
    }, { projection: { audioId: 1 }, readPreference: 'primary' });
    try {
      while (await cursor.hasNext()) {
        const { audioId } = await cursor.next();
        await transact({ accountScope, audioId }, session => {
          if (!session || session.turnId !== turnId ||
            (session.status !== 'sealed' && !session.protectedRecording) ||
            session.generation >= activeFloorGeneration || session.recognitionStatus === 'revoked') return {};
          return { session: revokeRecognition(session) };
        });
      }
    } finally {
      await cursor.close();
    }
  }

  return { transact, revokeSealedRecognitions };
}

module.exports = { createMongoAudioUploadStorage };
