'use strict';

const { RateLimiterMongo } = require('rate-limiter-flexible');
const { withMongoSession } = require('./rateLimiterMongoSession');
const {
  getUtcMonth,
  normalizeCommunicationAiUsage
} = require('./communicationAiUsage');
const {
  buildMonthlyRateLimitKey,
  hashRateLimitIdentity,
  millisecondsUntilNextUtcMonth
} = require('./communicationEnhancementRateLimit');

const { createGlobalDailyBudget, getUtcDailyWindow } = require('./globalDailyBudget');
const { isLocalOfflineClarificationRequest } = require('./communicationAi');

const GLOBAL_QUOTA_EXCEEDED = 'COMMUNICATION_AI_GLOBAL_DAILY_TOKEN_QUOTA_EXCEEDED';
const DEFAULT_GLOBAL_DAILY_TOKEN_QUOTA = 2000000;
const DEFAULT_MONTHLY_TOKEN_QUOTA = 1000000;
const DEFAULT_TEXT_TOKEN_RESERVATION = 4096;
const DEFAULT_IMAGE_TOKEN_RESERVATION = 32768;
const MAX_MONTHLY_TOKEN_QUOTA = 1000000000;
const MONTH_RETENTION_SECONDS = 32 * 24 * 60 * 60;
const OMNI_AUDIO_OPERATION = 'understandCommunicationOmniAudio';
const AI_TOKEN_OPERATION_KINDS = Object.freeze({
  editPhrase: 'text',
  generateCommunicationSentences: 'text',
  normalizeCommunicationDialectText: 'text',
  recommendCommunicationTiles: 'text',
  recognizeCommunicationImageText: 'image',
  resegmentCommunicationText: 'text',
  suggestCommunicationPictogramMetadata: 'image',
  generateCommunicationPictogram: 'image',
  [OMNI_AUDIO_OPERATION]: 'image'
});

function boundedInteger(value, fallback, minimum, maximum) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum
    ? parsed
    : fallback;
}

function resolveCommunicationAiTokenQuotaConfig(
  env = process.env,
  environment = process.env.NODE_ENV
) {
  const setting = String(env.COMMUNICATION_AI_TOKEN_QUOTA_ENABLED || '')
    .trim()
    .toLowerCase();
  const enabled =
    setting === 'true' ||
    (!setting && String(environment || '').toLowerCase() === 'production');
  const monthlyTokens = boundedInteger(
    env.COMMUNICATION_AI_MONTHLY_TOKEN_QUOTA,
    DEFAULT_MONTHLY_TOKEN_QUOTA,
    1,
    MAX_MONTHLY_TOKEN_QUOTA
  );

  return Object.freeze({
    enabled,
    monthlyTokens,
    globalDailyTokens: boundedInteger(
      env.COMMUNICATION_AI_GLOBAL_DAILY_TOKEN_QUOTA,
      DEFAULT_GLOBAL_DAILY_TOKEN_QUOTA,
      1,
      MAX_MONTHLY_TOKEN_QUOTA
    ),
    textReservationTokens: Math.min(
      monthlyTokens,
      boundedInteger(
        env.COMMUNICATION_AI_TEXT_TOKEN_RESERVATION,
        DEFAULT_TEXT_TOKEN_RESERVATION,
        1,
        MAX_MONTHLY_TOKEN_QUOTA
      )
    ),
    imageReservationTokens: Math.min(
      monthlyTokens,
      boundedInteger(
        env.COMMUNICATION_AI_IMAGE_TOKEN_RESERVATION,
        DEFAULT_IMAGE_TOKEN_RESERVATION,
        1,
        MAX_MONTHLY_TOKEN_QUOTA
      )
    )
  });
}

function getSwaggerOperationId(req) {
  return String(
    (req &&
      req.swagger &&
      req.swagger.operation &&
      req.swagger.operation.operationId) ||
      ''
  ).trim();
}

function getRequestTokenReservation(req, config) {
  const operationId = getSwaggerOperationId(req);
  // D3: 0-LLM local offline single-sentence clarification consumes zero tokens.
  if (
    operationId === 'generateCommunicationSentences' &&
    isLocalOfflineClarificationRequest(req && req.body)
  ) {
    return 0;
  }
  const kind = AI_TOKEN_OPERATION_KINDS[operationId];
  if (kind === 'image') return config.imageReservationTokens;
  if (kind === 'text') return config.textReservationTokens;
  return 0;
}

function getNextUtcMonth(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
}

function secondsUntilNextUtcMonth(value = new Date()) {
  return Math.max(1, Math.ceil(millisecondsUntilNextUtcMonth(value) / 1000));
}

function isRateLimitRejection(value) {
  return Boolean(
    value &&
      !(value instanceof Error) &&
      Number.isFinite(Number(value.msBeforeNext))
  );
}

function createTokenQuotaError(code, message, status, retryAfter) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  if (retryAfter) error.retryAfter = retryAfter;
  return error;
}

function createCommunicationAiTokenQuotaLimiter({
  storeClient,
  config,
  RateLimiterClass = RateLimiterMongo
}) {
  if (!storeClient) {
    throw new TypeError('Mongo connection is required for AI token quota');
  }
  return new RateLimiterClass({
    storeClient,
    keyPrefix: 'communication_ai_token_month',
    tableName: 'communicationAiMonthlyTokenQuotas',
    points: config.monthlyTokens,
    duration: MONTH_RETENTION_SECONDS
  });
}

function createQuotaSnapshot(config, now, consumedTokens = 0) {
  const normalizedConsumed = Math.max(
    0,
    Math.min(
      Number.MAX_SAFE_INTEGER,
      Number.isFinite(Number(consumedTokens))
        ? Math.floor(Number(consumedTokens))
        : 0
    )
  );
  return {
    enabled: config.enabled,
    month: getUtcMonth(now),
    limitTokens: config.monthlyTokens,
    consumedTokens: normalizedConsumed,
    remainingTokens: Math.max(0, config.monthlyTokens - normalizedConsumed),
    resetAt: getNextUtcMonth(now).toISOString()
  };
}

function runReservationExclusive(reservation, operation) {
  const pending = reservation.pending.then(operation, operation);
  reservation.pending = pending.catch(() => {});
  return pending;
}

function createCommunicationAiTokenQuotaService({
  config = resolveCommunicationAiTokenQuotaConfig(),
  limiter,
  globalBudget,
  storeClient,
  RateLimiterClass,
  lifecycle = null,
  lifecycleEnabled = () => process.env.CARE_LIFECYCLE_TRANSACTIONS_ENABLED === 'true',
  now = () => new Date()
} = {}) {
  const quotaLimiter = config.enabled
    ? limiter ||
      createCommunicationAiTokenQuotaLimiter({
        storeClient,
        config,
        RateLimiterClass
      })
    : null;

  const dailyBudget = config.enabled
    ? globalBudget || createGlobalDailyBudget(
        storeClient, 'communicationAiDailyTokenBudgets', config.globalDailyTokens
      )
    : null;

  function unavailable() {
    return createTokenQuotaError(
      'COMMUNICATION_AI_TOKEN_QUOTA_UNAVAILABLE',
      'Communication AI token quota is temporarily unavailable',
      503
    );
  }

  async function withQuotaWrite(userId, operation) {
    if (!lifecycleEnabled()) return operation(quotaLimiter);
    const activeLifecycle = lifecycle || require('./careFamilyLifecycle').createCareFamilyLifecycle(
      storeClient ? { connection: storeClient } : {}
    );
    return activeLifecycle.withOpenAccount(userId, session =>
      operation(withMongoSession(quotaLimiter, session)));
  }

  function rethrowLifecycleError(error) {
    if (error && ['ACCOUNT_CLOSING', 'ACCOUNT_CLOSED', 'ACCOUNT_CLOSE_CONFLICT'].includes(error.code)) {
      throw error;
    }
  }

  function createKey(userId, date) {
    return buildMonthlyRateLimitKey(hashRateLimitIdentity(userId), date);
  }

  async function reserve({ userId, operationId, globalOnly = operationId === OMNI_AUDIO_OPERATION }) {
    const normalizedUserId = String(userId || '').trim();
    if (!normalizedUserId) {
      throw new TypeError('AI token quota requires a user');
    }
    const request = {
      swagger: { operation: { operationId } }
    };
    const reservationTokens = getRequestTokenReservation(request, config);
    if (!config.enabled || !reservationTokens) return null;

    const reservedAt = now();
    const key = createKey(normalizedUserId, reservedAt);
    const daily = getUtcDailyWindow(reservedAt);
    let allowed;
    try {
      allowed = await dailyBudget.consume(daily.key, reservationTokens);
    } catch (error) {
      throw unavailable();
    }
    if (!allowed) {
      throw createTokenQuotaError(
        GLOBAL_QUOTA_EXCEEDED,
        '今天的全站云端 AI 额度已用完，请暂时使用本地分词或拼接。',
        429,
        daily.retryAfter
      );
    }

    const transactional = lifecycleEnabled();
    let result;
    try {
      if (!globalOnly) result = await withQuotaWrite(normalizedUserId, scopedLimiter =>
        scopedLimiter.consume(key, reservationTokens, {
          customDuration: secondsUntilNextUtcMonth(reservedAt)
        }));
    } catch (error) {
      // No upstream call can occur on this path. Failure to refund is safe
      // for the cap because it leaves the global reservation charged.
      await dailyBudget.adjust(daily.key, -reservationTokens).catch(() => {});
      rethrowLifecycleError(error);
      if (isRateLimitRejection(error)) {
        try {
          // A rejected transaction already rolled its increment back.
          if (!transactional) await quotaLimiter.reward(key, reservationTokens);
        } catch (refundError) {
          throw createTokenQuotaError(
            'COMMUNICATION_AI_TOKEN_QUOTA_UNAVAILABLE',
            'Communication AI token quota is temporarily unavailable',
            503
          );
        }
        throw createTokenQuotaError(
          'COMMUNICATION_AI_TOKEN_QUOTA_EXCEEDED',
          'Monthly communication AI token quota exceeded',
          429,
          secondsUntilNextUtcMonth(reservedAt)
        );
      }
      throw createTokenQuotaError(
        'COMMUNICATION_AI_TOKEN_QUOTA_UNAVAILABLE',
        'Communication AI token quota is temporarily unavailable',
        503
      );
    }

    return {
      userId: normalizedUserId,
      key,
      dailyKey: daily.key,
      globalOnly,
      month: getUtcMonth(reservedAt),
      tokens: reservationTokens,
      remainingTokens: Math.max(
        0,
        Number(result && result.remainingPoints) || 0
      ),
      state: 'reserved',
      pending: Promise.resolve()
    };
  }

  function markProviderStarted(reservation) {
    if (!reservation) return;
    if (reservation.state !== 'reserved') throw unavailable();
    reservation.providerStarted = true;
  }

  async function adjustDailyOnce(reservation, difference) {
    if (!difference || reservation.dailyAdjusted) return;
    // Never replay an increment if Mongo applied it before a network error.
    reservation.dailyAdjusted = true;
    await dailyBudget.adjust(reservation.dailyKey, difference);
  }

  async function settleReservation(reservation, usage) {
    if (!reservation) return null;
    return runReservationExclusive(reservation, async () => {
      if (reservation.state !== 'reserved') return null;
      reservation.state = 'settling';
      const normalizedUsage = normalizeCommunicationAiUsage(usage);
      const actualTokens = normalizedUsage.reported
        ? normalizedUsage.totalTokens
        : reservation.tokens;
      const difference = reservation.tokens - actualTokens;

      try {
        await adjustDailyOnce(reservation, -difference);
        if (!reservation.globalOnly) await withQuotaWrite(reservation.userId, async scopedLimiter => {
          if (difference > 0) {
            await scopedLimiter.reward(reservation.key, difference);
          } else if (difference < 0) {
            await scopedLimiter.penalty(reservation.key, -difference);
          }
        });
        reservation.state = 'settled';
        reservation.actualTokens = actualTokens;
        reservation.providerReported = normalizedUsage.reported;
        return {
          actualTokens,
          providerReported: normalizedUsage.reported
        };
      } catch (error) {
        reservation.state = 'reserved';
        rethrowLifecycleError(error);
        throw createTokenQuotaError(
          'COMMUNICATION_AI_TOKEN_QUOTA_UNAVAILABLE',
          'Communication AI token quota is temporarily unavailable',
          503
        );
      }
    });
  }

  async function releaseReservation(reservation, { refundDaily = false } = {}) {
    if (!reservation) return false;
    return runReservationExclusive(reservation, async () => {
      if (reservation.state !== 'reserved') return false;
      reservation.state = 'releasing';
      try {
        if (!reservation.providerStarted || refundDaily === true) {
          await adjustDailyOnce(reservation, -reservation.tokens);
        }
        if (!reservation.globalOnly) await withQuotaWrite(reservation.userId, scopedLimiter =>
          scopedLimiter.reward(reservation.key, reservation.tokens));
        reservation.state = 'released';
        return true;
      } catch (error) {
        reservation.state = 'reserved';
        rethrowLifecycleError(error);
        throw createTokenQuotaError(
          'COMMUNICATION_AI_TOKEN_QUOTA_UNAVAILABLE',
          'Communication AI token quota is temporarily unavailable',
          503
        );
      }
    });
  }

  async function getStatus({ userId }) {
    const statusAt = now();
    if (!config.enabled) return createQuotaSnapshot(config, statusAt);
    const normalizedUserId = String(userId || '').trim();
    if (!normalizedUserId) {
      throw new TypeError('AI token quota requires a user');
    }

    try {
      const result = await quotaLimiter.get(
        createKey(normalizedUserId, statusAt)
      );
      return createQuotaSnapshot(
        config,
        statusAt,
        result && result.consumedPoints
      );
    } catch (error) {
      throw createTokenQuotaError(
        'COMMUNICATION_AI_TOKEN_QUOTA_UNAVAILABLE',
        'Communication AI token quota is temporarily unavailable',
        503
      );
    }
  }

  async function deleteUserQuota({ userId }) {
    if (!config.enabled && !lifecycleEnabled()) return false;
    const normalizedUserId = String(userId || '').trim();
    if (!normalizedUserId) {
      throw new TypeError('AI token quota requires a user');
    }
    try {
      if (lifecycleEnabled()) {
        // Closure has already fenced writers. Remove every monthly key, not
        // merely this month's key; TTL deletion is asynchronous.
        const connection = storeClient || require('mongoose').connection;
        const account = await connection.collection('careaccountlifecycles')
          .findOne({ _id: normalizedUserId });
        if (!account || !['closing', 'closed'].includes(account.status)) {
          throw new Error('Account closure must fence quota writers before cleanup');
        }
        const cleanupLimiter = quotaLimiter || limiter || createCommunicationAiTokenQuotaLimiter({
          storeClient, config, RateLimiterClass
        });
        if (!(cleanupLimiter instanceof RateLimiterMongo) || !cleanupLimiter._collection) {
          throw new Error('Mongo quota collection required for lifecycle cleanup');
        }
        const prefix = cleanupLimiter.getKey('').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const result = await cleanupLimiter._collection.deleteMany({ key: {
          $regex: `^${prefix}\\d{4}-\\d{2}:${hashRateLimitIdentity(normalizedUserId)}$`
        } });
        return result.deletedCount > 0;
      }
      return Boolean(
        await quotaLimiter.delete(createKey(normalizedUserId, now()))
      );
    } catch (error) {
      throw createTokenQuotaError(
        'COMMUNICATION_AI_TOKEN_QUOTA_UNAVAILABLE',
        'Communication AI token quota is temporarily unavailable',
        503
      );
    }
  }

  return {
    config,
    deleteUserQuota,
    getStatus,
    markProviderStarted,
    releaseReservation,
    reserve,
    settleReservation
  };
}

function sendQuotaError(res, error, config) {
  if (error.retryAfter) {
    res.set('Retry-After', String(error.retryAfter));
  }
  const global = error.code === GLOBAL_QUOTA_EXCEEDED;
  res.set('X-RateLimit-Scope', global ? 'ai-token-global-day' : 'ai-token-month');
  if (!global) res.set('X-AI-Token-Quota-Limit', String(config.monthlyTokens));
  if (!global && error.status === 429) {
    res.set('X-AI-Token-Quota-Remaining', '0');
  }
  return res.status(error.status || 503).json({
    error: {
      code: error.code || 'COMMUNICATION_AI_TOKEN_QUOTA_UNAVAILABLE',
      message: error.message
    }
  });
}

function createCommunicationAiTokenQuotaMiddleware(options = {}) {
  const config =
    options.config ||
    resolveCommunicationAiTokenQuotaConfig(options.env, options.environment);
  const service =
    options.service ||
    createCommunicationAiTokenQuotaService({
      config,
      limiter: options.limiter,
      globalBudget: options.globalBudget,
      storeClient: options.storeClient,
      RateLimiterClass: options.RateLimiterClass,
      now: options.now
    });

  const middleware = async function communicationAiTokenQuota(req, res, next) {
    req.communicationAiTokenQuotaService = service;
    const reservationTokens = getRequestTokenReservation(req, config);
    if (!config.enabled || !reservationTokens) return next();

    const userId = req && req.user && req.user.id;
    if (!userId) {
      return res.status(403).json({
        error: {
          code: 'COMMUNICATION_AUTH_REQUIRED',
          message: 'Authenticated user is required'
        }
      });
    }

    const operationId = getSwaggerOperationId(req);
    const globalOnly = operationId === OMNI_AUDIO_OPERATION || Boolean(req.careUsage) ||
      (options.env || process.env).CARE_NEXT_ENABLED === 'true';
    let reservation;
    try {
      reservation = await service.reserve({
        userId,
        operationId,
        globalOnly
      });
    } catch (error) {
      return sendQuotaError(res, error, config);
    }

    req.communicationAiTokenQuotaReservation = reservation;
    if (!globalOnly) {
      res.set('X-AI-Token-Quota-Limit', String(config.monthlyTokens));
      res.set('X-AI-Token-Quota-Remaining', String(reservation.remainingTokens));
      res.set('X-AI-Token-Quota-Reserved', String(reservation.tokens));
    }

    const releaseUnusedReservation = () => {
      service.releaseReservation(reservation).catch(() => {});
    };
    if (res.destroyed) {
      releaseUnusedReservation();
      return;
    }
    if (typeof res.once === 'function') {
      res.once('finish', releaseUnusedReservation);
      res.once('close', () => {
        // A disconnected client can still leave a billable upstream call in flight.
        if (!reservation.providerStarted) releaseUnusedReservation();
      });
    }
    return next();
  };

  middleware.config = config;
  middleware.service = service;
  return middleware;
}

module.exports = {
  AI_TOKEN_OPERATION_KINDS,
  GLOBAL_QUOTA_EXCEEDED,
  DEFAULT_IMAGE_TOKEN_RESERVATION,
  DEFAULT_MONTHLY_TOKEN_QUOTA,
  DEFAULT_TEXT_TOKEN_RESERVATION,
  MAX_MONTHLY_TOKEN_QUOTA,
  MONTH_RETENTION_SECONDS,
  createCommunicationAiTokenQuotaLimiter,
  createCommunicationAiTokenQuotaMiddleware,
  createCommunicationAiTokenQuotaService,
  createQuotaSnapshot,
  getRequestTokenReservation,
  getSwaggerOperationId,
  resolveCommunicationAiTokenQuotaConfig,
  secondsUntilNextUtcMonth
};
