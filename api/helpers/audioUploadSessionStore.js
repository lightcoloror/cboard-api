'use strict';

const { createHash, randomUUID } = require('crypto');
const { turnError, validId, validateTurn } = require('./turnInterruptControl');

const MAX_AUDIO_BYTES = 3 * 1024 * 1024;
const MAX_CHUNK_BYTES = 512 * 1024;
const MAX_CHUNKS = 256;
const UPLOAD_IDLE_MS = 30 * 60 * 1000;
const SEALED_RETENTION_MS = 24 * 60 * 60 * 1000;
const FALLBACK_WINDOW_MS = 5 * 60 * 1000;
const FALLBACK_ERRORS = new Set(['OMNI_TIMEOUT', 'OMNI_UNAVAILABLE']);
const RECOGNITION_LEASE_MS = 5 * 60 * 1000;

const sha256 = value => createHash('sha256').update(value).digest('hex');
const normalizeDigest = value => {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value)) {
    throw turnError(400, 'INVALID_SHA256');
  }
  return value.toLowerCase();
};

function releaseAudioBytes(session) {
  return {
    ...session,
    bufferedBytes: 0,
    chunks: session.chunks.map(({ bytes, ...ack }) => ack)
  };
}

function releaseExpiredFallback(session, time) {
  if (session?.recognitionRoute === 'omni' && session.bufferedBytes &&
    session.fallbackUntil && session.fallbackUntil <= time) {
    return releaseAudioBytes(session);
  }
  return session;
}

function revokeRecognition(session) {
  const { recognitionResult, recognitionError, ...metadata } = releaseAudioBytes(session);
  return { ...metadata, recognitionStatus: 'revoked', leaseUntil: null };
}

// Adapters must serialize transact() per accountScope/audioId, applying the
// returned session and exposing its value atomically. A read returns only value.
// Returning or throwing without a session change must leave stored data untouched.
function createMemoryAudioUploadStorage({
  now = Date.now, maxSessions = 2048, maxSessionsPerAccount = 128,
  maxBufferedBytes = 96 * 1024 * 1024, maxAccountBytes = 12 * 1024 * 1024
} = {}) {
  const entries = new Map();
  const accounts = new Map();
  let bufferedBytes = 0;
  let nextCleanup = 0;
  const pending = new Map();

  function store(key, accountScope, previous, session) {
    const account = accounts.get(accountScope) || { count: 0, bytes: 0 };
    const count = account.count + Number(Boolean(session)) - Number(Boolean(previous));
    const byteChange = (session ? session.bufferedBytes : 0) - (previous ? previous.bufferedBytes : 0);
    if (entries.size + Number(!previous) > maxSessions || count > maxSessionsPerAccount ||
      bufferedBytes + byteChange > maxBufferedBytes || account.bytes + byteChange > maxAccountBytes) {
      throw turnError(429, 'UPLOAD_CAPACITY_EXCEEDED');
    }

    bufferedBytes += byteChange;
    if (count) accounts.set(accountScope, { count, bytes: account.bytes + byteChange });
    else accounts.delete(accountScope);
    if (session) entries.set(key, session);
    else entries.delete(key);
  }

  function transact(input, update) {
    const key = JSON.stringify([input.accountScope, input.audioId]);
    const operation = (pending.get(key) || Promise.resolve()).then(() => apply(input, update));
    const settled = operation.catch(() => {});
    pending.set(key, settled);
    return operation.finally(() => {
      if (pending.get(key) === settled) pending.delete(key);
    });
  }

  async function apply({ accountScope, audioId }, update) {
    const time = now();
    const key = JSON.stringify([accountScope, audioId]);
    if (time >= nextCleanup) {
      for (const [entryKey, entry] of entries) {
        if (entry.expiresAt <= time && !pending.has(entryKey)) store(entryKey, entry.accountScope, entry, null);
      }
      nextCleanup = time + 60000;
    }

    let previous = entries.get(key);
    if (previous && previous.expiresAt <= time) {
      store(key, accountScope, previous, null);
      previous = undefined;
    }
    const { session, value } = await update(previous);
    if (session) store(key, accountScope, previous, session);
    return value;
  }

  async function revokeSealedRecognitions({ accountScope, turnId, activeFloorGeneration }) {
    const matches = session => session?.accountScope === accountScope && session.turnId === turnId &&
      (session.status === 'sealed' || session.protectedRecording) && session.generation < activeFloorGeneration &&
      session.recognitionStatus !== 'revoked';
    const jobs = [...entries.values()].filter(matches).map(({ audioId }) =>
      transact({ accountScope, audioId }, session => matches(session) ? { session: revokeRecognition(session) } : {})
    );
    await Promise.all(jobs);
  }

  return { transact, revokeSealedRecognitions };
}

function publicSession(session) {
  return {
    audioId: session.audioId,
    ...(session.semantic && { recognitionGrant: {
      protocol: 'omni-asr-v1', accountScope: session.accountScope, audioId: session.audioId,
      purpose: session.purpose, authorized: session.recognitionStatus !== 'revoked',
      omniAudioConfigured: true, asrFallback: true
    } }),
    ...(session.recognitionRoute && { recognitionRoute: session.recognitionRoute }),
    turnId: session.turnId,
    generation: session.generation,
    uploadOffset: session.uploadOffset,
    totalBytes: session.totalBytes,
    status: session.status,
    audioReceipt: session.audioReceipt || null,
    recognitionId: session.recognitionId || null,
    recognitionStatus: session.recognitionStatus || null,
    ...(session.recognitionResult ? { recognitionResult: session.recognitionResult } : {}),
    ...(session.recognitionError ? { recognitionError: session.recognitionError } : {})
  };
}

async function isRecognitionRevoked(turnControl, turn) {
  try {
    await turnControl.assertTurnStillActive(turn);
    return false;
  } catch (error) {
    if (error.code !== 'TURN_REVOKED') throw error;
    return true;
  }
}

function hideRevokedRecognition(status) {
  const { recognitionResult, recognitionError, ...transport } = status;
  if (transport.recognitionGrant) {
    transport.recognitionGrant = { ...transport.recognitionGrant, authorized: false };
  }
  return { ...transport, recognitionStatus: 'revoked' };
}

function createAudioUploadSessionStore({
  turnControl, storage, now = Date.now, leaseMs = RECOGNITION_LEASE_MS, authorizeRecording
} = {}) {
  // A server-side decision for this recording and BOTH requested operations.
  // Never treat client purpose, health, payment or a bearer alone as consent.
  async function permitted(session) {
    if (!authorizeRecording) return !session.protectedRecording && !session.semantic;
    const { accountScope, audioId, turnId, generation, purpose, sha256 } = session;
    return await authorizeRecording({
      accountScope, audioId, turnId, generation, purpose, sha256,
      operations: session.semantic ? ['omni', 'asr'] : ['asr']
    }) === true;
  }

  const adapter = storage || createMemoryAudioUploadStorage({ now });

  function transact(input, update, requireSession = true) {
    if (!validId(input.accountScope) || !validId(input.audioId)) {
      throw turnError(400, 'INVALID_UPLOAD_ID');
    }
    return adapter.transact(input, async session => {
      if (!session && requireSession) throw turnError(404, 'UPLOAD_NOT_FOUND');
      let current = session;
      try {
        if (session && session.recognitionStatus !== 'revoked') {
          if (((session.status === 'sealed' || session.protectedRecording) &&
            await isRecognitionRevoked(turnControl, session)) || !await permitted(session)) {
            current = revokeRecognition(session);
          } else if (session.semantic && session.leaseUntil <= now() && (session.recognitionStatus === 'running' ||
            (session.recognitionRoute === 'asr' && session.recognitionStatus === 'queued'))) {
            // An expired claim may have reached the provider. Do not dispatch it again.
            current = { ...releaseAudioBytes(session), recognitionStatus: 'failed',
              recognitionError: 'RECOGNITION_OUTCOME_UNKNOWN', leaseUntil: null };
          }
        }
        current = releaseExpiredFallback(current, now());
        const change = await update(current);
        const next = releaseExpiredFallback(change.session || current, now());
        return { session: next === session ? undefined : next, value: { response: change.value } };
      } catch (error) {
        current = releaseExpiredFallback(current, now());
        if (current === session) throw error;
        // Persist revocation or expiry even when the original operation fails.
        // Surface the original error only after the storage write succeeds.
        return { session: current, value: { error } };
      }
    }).then(outcome => {
      if ('error' in outcome) throw outcome.error;
      return outcome.response;
    });
  }

  async function statusOf(session) {
    const status = publicSession(session);
    if (session.recognitionStatus === 'running' && session.leaseUntil <= now()) {
      status.recognitionStatus = 'queued';
    }
    return await isRecognitionRevoked(turnControl, session) ? hideRevokedRecognition(status) : status;
  }

  async function initSession(input, supportsOmni = false) {
    const purpose = input.purpose ?? null;
    if (purpose !== null && !['picture', 'price'].includes(purpose)) {
      throw turnError(400, 'INVALID_RECOGNITION_PURPOSE');
    }
    validateTurn(input);
    const { accountScope, audioId, totalBytes, turnId, generation } = input;
    const digest = normalizeDigest(input.sha256);
    const contentType = typeof input.contentType === 'string'
      ? input.contentType.trim().toLowerCase() : '';
    if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) {
      throw turnError(400, 'INVALID_UPLOAD_LENGTH');
    }
    if (totalBytes > MAX_AUDIO_BYTES) throw turnError(413, 'UPLOAD_TOO_LARGE');
    if (!/^audio\/[a-z0-9.+-]{1,40}$/.test(contentType)) {
      throw turnError(415, 'INVALID_AUDIO_CONTENT_TYPE');
    }

    return transact(input, async existing => {
      if (existing) {
        if (existing.sha256 !== digest || existing.totalBytes !== totalBytes ||
          existing.contentType !== contentType || existing.turnId !== turnId ||
          existing.generation !== generation || (existing.purpose ?? null) !== purpose) {
          throw Object.assign(turnError(409, 'UPLOAD_METADATA_CONFLICT'), {
            uploadOffset: existing.uploadOffset
          });
        }
        return { value: await statusOf(existing) };
      }

      await turnControl.assertTurnStillActive(input);
      const session = {
        accountScope, audioId, totalBytes, turnId, generation, contentType, sha256: digest,
        purpose, protectedRecording: Boolean(authorizeRecording),
        semantic: Boolean(authorizeRecording && accountScope !== 'guest' && purpose && supportsOmni === true),
        status: 'uploading', uploadOffset: 0, bufferedBytes: 0, chunks: [],
        expiresAt: now() + UPLOAD_IDLE_MS
      };
      const authorized = await permitted(session) ? session : revokeRecognition(session);
      return { session: authorized, value: publicSession(authorized) };
    }, false);
  }

  function getSessionStatus(input) {
    return transact(input, async session => ({ value: await statusOf(session) }));
  }

  async function appendChunk(input) {
    const { expectedOffset, chunkBuffer } = input;
    const digest = normalizeDigest(input.chunkSha256);
    if (!Number.isSafeInteger(expectedOffset) || expectedOffset < 0 ||
      !Buffer.isBuffer(chunkBuffer) || !chunkBuffer.length) {
      throw turnError(400, 'INVALID_UPLOAD_CHUNK');
    }
    if (chunkBuffer.length > MAX_CHUNK_BYTES) throw turnError(413, 'UPLOAD_CHUNK_TOO_LARGE');
    const bytes = Buffer.from(chunkBuffer);
    const computedDigest = sha256(bytes);

    return transact(input, session => {
      if ((authorizeRecording || session.protectedRecording) && session.recognitionStatus === 'revoked') {
        return { value: publicSession(session) };
      }
      const conflict = code => Object.assign(turnError(409, code), {
        uploadOffset: session.uploadOffset
      });
      if (expectedOffset !== session.uploadOffset || session.status === 'sealed') {
        const previous = session.chunks.find(chunk => chunk.offset === expectedOffset);
        if (previous && (previous.sha256 !== digest || digest !== computedDigest ||
          previous.length !== bytes.length)) {
          throw conflict('UPLOAD_CHUNK_CONFLICT');
        }
        if (previous) return { value: { uploadOffset: previous.offset + previous.length } };
        throw conflict('UPLOAD_OFFSET_CONFLICT');
      }
      if (computedDigest !== digest) throw turnError(422, 'UPLOAD_CHUNK_CHECKSUM_MISMATCH');
      const uploadOffset = expectedOffset + bytes.length;
      if (uploadOffset > session.totalBytes) throw conflict('UPLOAD_LENGTH_EXCEEDED');
      if (session.chunks.length >= MAX_CHUNKS) throw conflict('UPLOAD_CHUNK_LIMIT');

      return {
        session: {
          ...session, uploadOffset, bufferedBytes: uploadOffset,
          chunks: [...session.chunks, { offset: expectedOffset, sha256: digest, length: bytes.length, bytes }],
          expiresAt: now() + UPLOAD_IDLE_MS
        },
        value: { uploadOffset }
      };
    });
  }

  function commitUpload(input, request = {}) {
    return transact(input, async session => {
      if ((authorizeRecording || session.protectedRecording) && session.recognitionStatus === 'revoked') {
        return { value: publicSession(session) };
      }
      if (!session.semantic && request.route !== undefined) throw turnError(403, 'NO_RECOGNITION_GRANT');
      if (session.semantic && request.route === 'asr') {
        if (!session.recognitionId || request.recognitionId !== session.recognitionId ||
          request.idempotencyKey !== session.audioId + '-asr') {
          throw turnError(409, 'INVALID_FALLBACK_ID');
        }
        if (session.recognitionRoute === 'asr') return { value: await statusOf(session) };
        if (session.recognitionRoute !== 'omni' || !session.bufferedBytes ||
          !(session.fallbackUntil > now()) || !(session.recognitionStatus === 'completed' ||
            (session.recognitionStatus === 'failed' && FALLBACK_ERRORS.has(session.recognitionError)))) {
          throw turnError(409, 'FALLBACK_NOT_AVAILABLE');
        }
        // Compare and transition in the storage transaction. Retain the original receipt and ID.
        const { recognitionResult, recognitionError, fallbackUntil, ...retained } = session;
        const fallback = { ...retained, recognitionRoute: 'asr', recognitionStatus: 'queued',
          recognitionAttempt: 0, attemptId: null, leaseUntil: now() + leaseMs };
        return { session: fallback, value: publicSession(fallback) };
      }
      if (session.semantic && (request.route !== 'omni' || request.purpose !== session.purpose ||
        request.timeoutMs !== (session.purpose === 'price' ? 2400 : 9000))) {
        throw turnError(409, 'INVALID_OMNI_REQUEST');
      }
      if (session.status === 'sealed') return { value: await statusOf(session) };
      if (session.uploadOffset !== session.totalBytes) {
        throw Object.assign(turnError(409, 'UPLOAD_INCOMPLETE'), { uploadOffset: session.uploadOffset });
      }
      const hash = createHash('sha256');
      for (const chunk of session.chunks) hash.update(chunk.bytes);
      if (hash.digest('hex') !== session.sha256) {
        throw turnError(422, 'UPLOAD_CHECKSUM_MISMATCH');
      }

      const identity = sha256(JSON.stringify([session.accountScope, session.audioId, session.sha256]));
      const sealed = {
        ...session, status: 'sealed', audioReceipt: 'audio_' + identity,
        recognitionId: 'asr_' + identity,
        ...(session.semantic && { recognitionRoute: 'omni', timeoutMs: request.timeoutMs }),
        recognitionStatus: 'queued',
        expiresAt: now() + SEALED_RETENTION_MS
      };
      const committed = await isRecognitionRevoked(turnControl, session) ? revokeRecognition(sealed) : sealed;
      return { session: committed, value: publicSession(committed) };
    });
  }

  function takeRecognition(input, route, atCapacity = false) {
    return transact(input, session => {
      if (session.recognitionRoute !== route) return { value: null };
      if (atCapacity && route === 'asr' && session.recognitionStatus === 'queued') {
        return { session: { ...releaseAudioBytes(session), recognitionStatus: 'failed',
          recognitionError: 'ASR_CAPACITY_EXCEEDED', leaseUntil: null }, value: null };
      }
      const expired = !session.semantic && session.recognitionStatus === 'running' && session.leaseUntil <= now();
      if (session.recognitionStatus !== 'queued' && !expired) return { value: null };
      const buffer = Buffer.concat(session.chunks.map(chunk => chunk.bytes), session.totalBytes);
      const attemptId = randomUUID();
      const running = {
        ...session, recognitionStatus: 'running', attemptId, leaseUntil: now() + leaseMs,
        recognitionAttempt: (session.recognitionAttempt || 0) + Number(expired)
      };
      return {
        session: running,
        value: {
          audio: { buffer, mimetype: session.contentType },
          turnId: session.turnId, generation: session.generation,
          route: session.recognitionRoute, purpose: session.purpose, timeoutMs: session.timeoutMs,
          attempt: running.recognitionAttempt, attemptId
        }
      };
    });
  }

  function ownsRecognition(session, attemptId) {
    return session.recognitionStatus === 'running' && session.attemptId === attemptId &&
      session.leaseUntil > now();
  }

  function renewRecognition(input, attemptId) {
    return transact(input, session => ownsRecognition(session, attemptId)
      ? { session: { ...session, leaseUntil: now() + leaseMs }, value: true }
      : { value: false });
  }

  function releaseUnstartedRecognition(input, attemptId) {
    return transact(input, session => {
      if (!ownsRecognition(session, attemptId)) return {};
      if (session.recognitionRoute === 'asr') {
        // REC only polls after an uncertain fallback ACK, never re-POSTs it.
        return { session: { ...releaseAudioBytes(session), recognitionStatus: 'failed',
          recognitionError: 'ASR_NOT_STARTED', attemptId: null, leaseUntil: null } };
      }
      return { session: { ...session, recognitionStatus: 'queued', attemptId: null, leaseUntil: null } };
    });
  }

  function finishRecognition(input, { attemptId, result, errorCode, retryable = false }) {
    return transact(input, async session => {
      if (!ownsRecognition(session, attemptId)) return { value: await statusOf(session) };
      if (result?.refused || result?.revoked || result?.cancelled || errorCode === 'TURN_REVOKED') {
        const revoked = revokeRecognition(session);
        return { session: revoked, value: publicSession(revoked) };
      }
      if (retryable && !session.semantic) {
        const queued = {
          ...session, recognitionStatus: 'queued', attemptId: null, leaseUntil: null,
          recognitionAttempt: (session.recognitionAttempt || 0) + 1
        };
        return { session: queued, value: publicSession(queued) };
      }
      // No ACK endpoint exists in REC. Limit use of retained bytes to five minutes.
      // Drop on expiry at next access, or via the existing sealed-session TTL.
      const retain = session.recognitionRoute === 'omni' && (result || FALLBACK_ERRORS.has(errorCode));
      const completed = {
        ...(retain ? { ...session, fallbackUntil: now() + FALLBACK_WINDOW_MS } : releaseAudioBytes(session)),
        leaseUntil: null,
        recognitionStatus: result ? 'completed' : 'failed',
        recognitionResult: result,
        recognitionError: errorCode
      };
      return { session: completed, value: publicSession(completed) };
    });
  }

  function revokeSealedRecognitions(turn) {
    return adapter.revokeSealedRecognitions?.(turn, revokeRecognition);
  }

  return {
    initSession, getSessionStatus, appendChunk, commitUpload, takeRecognition,
    renewRecognition, releaseUnstartedRecognition, finishRecognition, revokeSealedRecognitions
  };
}

module.exports = {
  createAudioUploadSessionStore, createMemoryAudioUploadStorage,
  isRecognitionRevoked, hideRevokedRecognition, MAX_CHUNK_BYTES
};
