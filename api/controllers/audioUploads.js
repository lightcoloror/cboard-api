'use strict';

const express = require('express');
const { createHash } = require('crypto');
const { MAX_CHUNK_BYTES, isRecognitionRevoked, hideRevokedRecognition } = require('../helpers/audioUploadSessionStore');
const { normalizeCommunicationAiUsage } = require('../helpers/communicationAiUsage');
const { turnError } = require('../helpers/turnInterruptControl');

const UPLOAD = '/audio-uploads/:audioId';
const ASR_OPERATION = 'recognizeCommunicationDialectAudio';
const TERMINAL_ASR_STATUSES = new Set([400, 413, 415, 422]);
const TURN_OPERATIONS = new Set([
  ASR_OPERATION, 'generateCommunicationSentences', 'resegmentCommunicationText',
  'normalizeCommunicationDialectText', 'editPhrase', 'synthesizeCommunicationSpeech',
  'understandCommunicationOmniAudio', 'generateCommunicationPictogram', 'recognizeCommunicationImageText',
  'suggestCommunicationPictogramMetadata', 'removeCommunicationImageBackground'
]);

function sendError(res, error) {
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599
    ? error.status : 500;
  const code = error.code && /^[A-Z0-9_]+$/.test(error.code)
    ? error.code : 'AUDIO_UPLOAD_REQUEST_FAILED';
  if (error.uploadOffset !== undefined) res.set('Upload-Offset', String(error.uploadOffset));
  return res.status(status).json({
    code,
    ...(error.uploadOffset !== undefined ? { uploadOffset: error.uploadOffset } : {}),
    ...(error.activeFloorGeneration !== undefined ? { activeFloorGeneration: error.activeFloorGeneration } : {})
  });
}

function accountScope(req) {
  if (!req.user || !req.user.id) throw turnError(401, 'LOGIN_REQUIRED');
  return String(req.user.id);
}

function parseOffset(value) {
  return typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : NaN;
}

function createCommunicationTurnMiddleware(turnControl) {
  return async (req, res, next) => {
    const operation = req.swagger && req.swagger.operation && req.swagger.operation.operationId;
    const turnId = req.get('X-Turn-Id');
    const generation = req.get('X-Turn-Generation');
    if (!TURN_OPERATIONS.has(operation) || (turnId === undefined && generation === undefined)) return next();

    res.set('Cache-Control', 'no-store, private');
    try {
      const turn = { accountScope: accountScope(req), turnId, generation: parseOffset(generation) };
      req.assertCommunicationTurnActive = () => turnControl.assertTurnStillActive(turn);
      await req.assertCommunicationTurnActive();
      return next();
    } catch (error) {
      return sendError(res, error);
    }
  };
}

async function understandRecording(provider, job, metering) {
  const controller = new AbortController();
  let timer;
  let started = false;
  const markStarted = () => {
    if (started) return;
    started = true;
    metering?.beforeProvider?.();
  };
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(turnError(504, 'OMNI_TIMEOUT'));
        controller.abort();
      }, job.timeoutMs);
    });
    // No board data, hints or vocabulary cross the upload boundary.
    const providerCall = metering
      ? provider.understand(
          job.audio,
          { purpose: job.purpose, signal: controller.signal },
          { beforeProvider: markStarted, onUsage: metering.onUsage }
        )
      : provider.understand(job.audio, { purpose: job.purpose, signal: controller.signal });
    const result = await Promise.race([providerCall, deadline]);
    markStarted();
    if (result?.refused || result?.revoked || result?.cancelled) return { revoked: true };
    if (!result || (result.purpose != null && result.purpose !== job.purpose)) {
      throw turnError(502, 'OMNI_UNAVAILABLE');
    }
    return {
      purpose: job.purpose, transcript: result.transcript ?? result.text ?? '',
      needClarify: Boolean(result.needClarify || result.guardStatus === 'blocked_reverted'),
      ...(job.purpose === 'picture' && { concepts: result.concepts })
    };
  } catch (error) {
    if (![400, 413, 415].includes(error?.status)) markStarted();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function recognitionFailure(route, error) {
  if (error.refused || error.revoked || error.cancelled || [401, 403].includes(error.status) ||
    ['TURN_REVOKED', 'RECORDING_REFUSED', 'RECORDING_REVOKED'].includes(error.code)) return 'TURN_REVOKED';
  if (route === 'omni') {
    if (error.status === 504 || ['OMNI_AUDIO_TIMEOUT', 'OMNI_TIMEOUT'].includes(error.code)) return 'OMNI_TIMEOUT';
    if ([502, 503].includes(error.status) || ['OMNI_UNAVAILABLE', 'OMNI_AUDIO_INVALID_OUTPUT'].includes(error.code)) {
      return 'OMNI_UNAVAILABLE';
    }
    return 'OMNI_RECOGNITION_FAILED';
  }
  return 'ASR_RECOGNITION_FAILED';
}

function createAudioUploadRouter({
  store, turnControl, authenticateBearer, getAsrProvider, getOmniProvider = () => null,
  meterRecognition = (req, res, next) => next(),
  maxConcurrentRecognitions = 16
}) {
  const router = express.Router();
  const parseChunk = express.raw({ type: 'application/octet-stream', limit: MAX_CHUNK_BYTES, inflate: false });
  let activeRecognitions = 0;

  const handle = action => async (req, res, next) => {
    try {
      await action(req, res);
    } catch (error) {
      if (res.headersSent) return next(error);
      return sendError(res, error);
    }
  };

  // Keep native parsing on PUT. Existing Swagger routes retain their parsers.
  const requireBearer = async (req, res, next) => {
    res.set('Cache-Control', 'no-store, private');
    res.set('X-Content-Type-Options', 'nosniff');
    try {
      if (!await authenticateBearer(req, req.get('Authorization'))) {
        return sendError(res, turnError(401, 'LOGIN_REQUIRED'));
      }
    } catch (_) {
      return sendError(res, turnError(503, 'SESSION_STORAGE_UNAVAILABLE'));
    }
    if (!req.user || !['user', 'admin'].includes(req.user.role)) {
      return sendError(res, turnError(403, 'USER_ACCESS_FORBIDDEN'));
    }
    return next();
  };

  const uploadKey = req => ({ accountScope: accountScope(req), audioId: req.params.audioId });
  const sendStatus = async (res, key, status, head = false) => {
    const turn = { accountScope: key.accountScope, turnId: status.turnId, generation: status.generation };
    if (await isRecognitionRevoked(turnControl, turn)) status = hideRevokedRecognition(status);
    res.set('Upload-Offset', String(status.uploadOffset));
    res.set('Upload-Length', String(status.totalBytes));
    res.set('Upload-Status', status.status);
    if (status.audioReceipt) res.set('Audio-Receipt', status.audioReceipt);
    if (status.recognitionId) res.set('Recognition-Id', status.recognitionId);
    if (status.recognitionStatus) res.set('Recognition-Status', status.recognitionStatus);
    return head ? res.status(200).end() : res.status(200).json(status);
  };

  router.post(UPLOAD, requireBearer, handle(async (req, res) => {
    const key = uploadKey(req);
    const supportsOmni = Boolean(req.body?.purpose && getOmniProvider()?.understand && getAsrProvider()?.recognize);
    const status = await store.initSession({ ...req.body, ...key }, supportsOmni);
    await sendStatus(res, key, status);
  }));

  const getStatus = head => handle(async (req, res) => {
    const key = uploadKey(req);
    await sendStatus(res, key, await store.getSessionStatus(key), head);
  });
  router.head(UPLOAD, requireBearer, getStatus(true));
  router.get(UPLOAD, requireBearer, getStatus(false));

  router.put(UPLOAD, requireBearer, parseChunk, handle(async (req, res) => {
    if (!req.is('application/octet-stream')) throw turnError(415, 'BINARY_CHUNK_REQUIRED');
    const ack = await store.appendChunk({
      ...uploadKey(req),
      expectedOffset: parseOffset(req.get('Upload-Offset')),
      chunkSha256: req.get('X-Chunk-Sha256'),
      chunkBuffer: req.body
    });
    res.set('Upload-Offset', String(ack.uploadOffset));
    res.status(200).json(ack);
  }));

  router.post(UPLOAD + '/commit', requireBearer, handle(async (req, res) => {
    const key = uploadKey(req);
    const { route, recognitionId, purpose, timeoutMs } = req.body || {};
    const status = await store.commitUpload(key, {
      route, recognitionId, purpose, timeoutMs, idempotencyKey: req.get('Idempotency-Key')
    });
    if (status.recognitionStatus !== 'queued' || status.recognitionRoute !== route) {
      return sendStatus(res, key, status);
    }
    if (activeRecognitions >= maxConcurrentRecognitions) {
      if (route === 'asr') {
        await store.takeRecognition(key, route, true);
        return sendStatus(res, key, await store.getSessionStatus(key));
      }
      return sendStatus(res, key, status);
    }

    activeRecognitions += 1;
    let job;
    try {
      job = await store.takeRecognition(key, route);
    } catch (error) {
      activeRecognitions -= 1;
      throw error;
    }
    if (!job) {
      activeRecognitions -= 1;
      return sendStatus(res, key, await store.getSessionStatus(key));
    }

    // Charge only the actual claimed operation. Replays and reads never re-enter metering.
    const operationId = job.route === 'omni' ? 'understandCommunicationOmniAudio' : ASR_OPERATION;
    req.swagger = { operation: { operationId } };
    req.body = { recognitionId: status.recognitionId };
    const requestId = req.get('Idempotency-Key');
    if (job.attempt && requestId) {
      // Keep the original receipt for reconciliation and meter this new provider call separately.
      req.headers['idempotency-key'] = 'asr_' + createHash('sha256')
        .update(JSON.stringify([requestId, status.recognitionId, job.attempt])).digest('hex');
    }
    let providerStarted = false;
    let heartbeat;
    let renewal;
    try {
      // Metering either awaits run or handles the rejection itself. A rejected
      // or abandoned request can release its claim before calling the provider.
      await meterRecognition(req, res, async () => {
        const releaseUnexecuted = async () => {
          if (req.communicationAiTokenQuotaService) {
            await req.communicationAiTokenQuotaService
              .releaseReservation(req.communicationAiTokenQuotaReservation)
              .catch(() => {});
          }
          if (req.careUsage) await req.careUsage.releaseUnexecuted();
        };
        if (res.destroyed) {
          await releaseUnexecuted();
          return;
        }

        const turn = { ...key, turnId: job.turnId, generation: job.generation };
        if (await isRecognitionRevoked(turnControl, turn)) {
          await releaseUnexecuted();
          if (!res.destroyed) return sendStatus(res, key, await store.getSessionStatus(key));
          return;
        }
        if (!await store.renewRecognition(key, job.attemptId)) {
          await releaseUnexecuted();
          if (!res.destroyed) return sendStatus(res, key, await store.getSessionStatus(key));
          return;
        }
        const provider = job.route === 'omni' ? getOmniProvider() : getAsrProvider();
        if (!provider && job.route) {
          await releaseUnexecuted();
          const failed = await store.finishRecognition(key, {
            attemptId: job.attemptId, errorCode: job.route === 'omni' ? 'OMNI_UNAVAILABLE' : 'ASR_NOT_CONFIGURED'
          });
          return sendStatus(res, key, failed);
        }
        if (!provider) {
          await releaseUnexecuted();
          throw turnError(503, 'ASR_NOT_CONFIGURED');
        }
        providerStarted = true;
        let omniUpstreamStarted = false;
        const omniMetering =
          job.route === 'omni' && (req.communicationAiTokenQuotaService || req.careUsage)
            ? {
                beforeProvider: () => {
                  omniUpstreamStarted = true;
                  req.communicationAiTokenQuotaService?.markProviderStarted?.(
                    req.communicationAiTokenQuotaReservation
                  );
                  if (req.careUsage?.markProviderStarted) req.careUsage.markProviderStarted();
                },
                onUsage: async usage => {
                  if (req.careUsage?.observe) {
                    await req.careUsage.observe(normalizeCommunicationAiUsage(usage));
                  }
                  await req.communicationAiTokenQuotaService?.settleReservation?.(
                    req.communicationAiTokenQuotaReservation,
                    usage
                  );
                }
              }
            : undefined;
        if (job.route !== 'omni' && req.careUsage?.markProviderStarted) {
          req.careUsage.markProviderStarted();
        }
        heartbeat = setInterval(() => {
          if (renewal) return;
          renewal = store.renewRecognition(key, job.attemptId).catch(() => false).finally(() => { renewal = null; });
        }, 30000);
        heartbeat.unref();
        let result;
        try {
          result = job.route === 'omni'
            ? await understandRecording(provider, job, omniMetering)
            : await provider.recognize(job.audio);
        } catch (error) {
          if (job.route === 'omni' && omniMetering && !omniUpstreamStarted) {
            await releaseUnexecuted();
          }
          const failed = await store.finishRecognition(key, {
            attemptId: job.attemptId,
            errorCode: job.route ? recognitionFailure(job.route, error) : error.code || 'ASR_RECOGNITION_FAILED',
            retryable: !job.route && !TERMINAL_ASR_STATUSES.has(error.status)
          });
          // Return the sealed receipt even on a negotiated timeout. REC decides whether to fall back.
          if (job.route && !res.destroyed) return sendStatus(res, key, failed);
          if (!res.destroyed) {
            if (await isRecognitionRevoked(turnControl, turn)) return sendStatus(res, key, failed);
            return sendError(res, error);
          }
          return;
        }
        const completed = await store.finishRecognition(key, { attemptId: job.attemptId, result });
        if (!res.destroyed) return sendStatus(res, key, completed);
      });
    } finally {
      try {
        clearInterval(heartbeat);
        if (renewal) await renewal;
        if (!providerStarted) await store.releaseUnstartedRecognition(key, job.attemptId);
      } finally {
        activeRecognitions -= 1;
      }
    }
  }));

  router.post('/turns/:turnId/interrupt', requireBearer, handle(async (req, res) => {
    const { generation, opId, playedPrefix } = req.body || {};
    const account = accountScope(req);
    const { turnId } = req.params;
    const result = await turnControl.interruptTurn({
      accountScope: account, turnId, generation, opId, playedPrefix
    });
    await store.revokeSealedRecognitions({ accountScope: account, turnId, activeFloorGeneration: result.activeFloorGeneration });
    res.status(200).json(result);
  }));

  return router;
}

module.exports = { createAudioUploadRouter, createCommunicationTurnMiddleware };
