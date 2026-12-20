'use strict';

const { RateLimiterMongo } = require('rate-limiter-flexible');
const {
  hashRateLimitIdentity
} = require('./communicationEnhancementRateLimit');

const { createGlobalDailyBudget, getUtcDailyWindow } = require('./globalDailyBudget');

const DEFAULT_GLOBAL_DAILY_CAP = 100;
const MAX_GLOBAL_DAILY_CAP = 10000000;

function resolvePhoneVerificationGlobalDailyCap(env = process.env) {
  const cap = Number(env.PHONE_VERIFICATION_GLOBAL_DAILY_CAP);
  return Number.isSafeInteger(cap) && cap >= 1 && cap <= MAX_GLOBAL_DAILY_CAP
    ? cap
    : DEFAULT_GLOBAL_DAILY_CAP;
}

const RESEND_SECONDS = 60;
const PHONE_DAILY_LIMIT = 2;
const IP_HOURLY_LIMIT = 20;
const CONFIRM_IP_HOURLY_LIMIT = 60;

function createPhoneVerificationMongoLimiters({
  storeClient,
  env,
  RateLimiterClass = RateLimiterMongo,
  includeConfirmLimiter = false
}) {
  if (!storeClient) {
    throw new TypeError(
      'Mongo connection is required for phone verification limits'
    );
  }
  const limiters = {
    globalDaily: createGlobalDailyBudget(
      storeClient, 'phoneVerificationGlobalDailyBudgets', resolvePhoneVerificationGlobalDailyCap(env)
    ),
    resend: new RateLimiterClass({
      storeClient,
      keyPrefix: 'phone_verification_resend',
      tableName: 'phoneVerificationResendLimits',
      points: 1,
      duration: RESEND_SECONDS
    }),
    phoneDaily: new RateLimiterClass({
      storeClient,
      keyPrefix: 'phone_verification_phone_day',
      tableName: 'phoneVerificationPhoneDailyLimits',
      points: PHONE_DAILY_LIMIT,
      duration: 24 * 60 * 60
    }),
    ipHourly: new RateLimiterClass({
      storeClient,
      keyPrefix: 'phone_verification_ip_hour',
      tableName: 'phoneVerificationIpHourlyLimits',
      points: IP_HOURLY_LIMIT,
      duration: 60 * 60
    })
  };
  if (includeConfirmLimiter) {
    limiters.confirmIpHourly = new RateLimiterClass({
      storeClient,
      keyPrefix: 'phone_verification_confirm_ip_hour',
      tableName: 'phoneVerificationConfirmIpHourlyLimits',
      points: CONFIRM_IP_HOURLY_LIMIT,
      duration: 60 * 60
    });
  }
  return limiters;
}

function isLimiterRejection(value) {
  return Boolean(
    value &&
      !(value instanceof Error) &&
      Number.isFinite(Number(value.msBeforeNext))
  );
}

function createLimitError(rejection) {
  const error = new Error('Too many phone verification requests.');
  error.status = 429;
  error.code = 'PHONE_VERIFICATION_RATE_LIMITED';
  error.retryAfter = Math.max(
    1,
    Math.ceil(Number(rejection.msBeforeNext) / 1000)
  );
  return error;
}

async function consumeLimiter(limiter, key) {
  try {
    return await limiter.consume(key, 1);
  } catch (error) {
    if (isLimiterRejection(error)) throw createLimitError(error);
    const unavailable = new Error(
      'Phone verification rate limit store is unavailable.'
    );
    unavailable.status = 503;
    unavailable.code = 'PHONE_VERIFICATION_RATE_LIMIT_UNAVAILABLE';
    throw unavailable;
  }
}

async function consumePhoneVerificationSendLimits({ limiters, phone, ip }) {
  const phoneKey = hashRateLimitIdentity(`phone:${phone}`);
  const ipKey = hashRateLimitIdentity(`ip:${String(ip || 'unknown')}`);
  await consumeLimiter(limiters.ipHourly, ipKey);
  await consumeLimiter(limiters.phoneDaily, phoneKey);
  await consumeLimiter(limiters.resend, phoneKey);
}

async function consumePhoneVerificationGlobalSendLimit({ limiters, now }) {
  const { key, retryAfter } = getUtcDailyWindow(now);
  let allowed;
  try {
    allowed = await limiters.globalDaily.consume(key, 1);
  } catch (error) {
    throw Object.assign(new Error('Phone verification rate limit store is unavailable.'), {
      status: 503,
      code: 'PHONE_VERIFICATION_RATE_LIMIT_UNAVAILABLE'
    });
  }
  if (!allowed) {
    throw Object.assign(new Error('今天的短信验证码发送额度已用完，请稍后再试。'), {
      status: 429,
      code: 'PHONE_VERIFICATION_GLOBAL_DAILY_CAP_EXCEEDED',
      retryAfter
    });
  }
}

async function consumePhoneVerificationConfirmLimit({ limiters, ip }) {
  if (!limiters || !limiters.confirmIpHourly) return;
  const ipKey = hashRateLimitIdentity(`confirm-ip:${String(ip || 'unknown')}`);
  await consumeLimiter(limiters.confirmIpHourly, ipKey);
}

module.exports = {
  CONFIRM_IP_HOURLY_LIMIT,
  consumePhoneVerificationConfirmLimit,
  consumePhoneVerificationGlobalSendLimit,
  resolvePhoneVerificationGlobalDailyCap,
  IP_HOURLY_LIMIT,
  PHONE_DAILY_LIMIT,
  RESEND_SECONDS,
  consumePhoneVerificationSendLimits,
  createPhoneVerificationMongoLimiters,
  isLimiterRejection
};
