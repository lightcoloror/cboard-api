'use strict';

const { RateLimiterMongo } = require('rate-limiter-flexible');
const {
  hashRateLimitIdentity
} = require('./communicationEnhancementRateLimit');
const {
  createGlobalDailyBudget,
  getUtcDailyWindow
} = require('./globalDailyBudget');

const DEFAULT_POINTS_PER_MINUTE = 120;
const DEFAULT_GLOBAL_DAILY_POINTS = 50000;
const MINUTE_DURATION_SECONDS = 60;

// Public / proxy routes that trigger outbound network calls, external API keys,
// optional VLM visual review, or Sharp CPU image normalization.
const PUBLIC_COST_OPERATION_COSTS = Object.freeze({
  translate: 2,
  searchPictograms: 2,
  searchGlobalSymbols: 2,
  getArasaacImage: 1,
  getGlobalSymbolsImage: 1,
  getOpenSymbolsImage: 1,
  getPublicBoardTileImage: 1
});

function boundedInteger(value, fallback, minimum, maximum) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum
    ? parsed
    : fallback;
}

function resolvePublicCostRouteRateLimitConfig(
  env = process.env,
  environment = process.env.NODE_ENV
) {
  const setting = String(env.PUBLIC_COST_ROUTE_RATE_LIMIT_ENABLED || '')
    .trim()
    .toLowerCase();
  const enabled =
    setting === 'true' ||
    (!setting && String(environment || '').toLowerCase() === 'production');

  return Object.freeze({
    enabled,
    pointsPerMinute: boundedInteger(
      env.PUBLIC_COST_ROUTE_POINTS_PER_MINUTE,
      DEFAULT_POINTS_PER_MINUTE,
      1,
      100000
    ),
    globalDailyPoints: boundedInteger(
      env.PUBLIC_COST_ROUTE_GLOBAL_DAILY_POINTS,
      DEFAULT_GLOBAL_DAILY_POINTS,
      1,
      100000000
    )
  });
}

function getPublicCostOperationCost(req) {
  const operationId =
    req &&
    req.swagger &&
    req.swagger.operation &&
    req.swagger.operation.operationId;
  return PUBLIC_COST_OPERATION_COSTS[operationId] || 0;
}

function isRateLimitRejection(value) {
  return Boolean(
    value &&
      !(value instanceof Error) &&
      Number.isFinite(Number(value.msBeforeNext))
  );
}

function createPublicCostRouteMongoLimiter({
  storeClient,
  config,
  RateLimiterClass = RateLimiterMongo
}) {
  if (!storeClient) {
    throw new TypeError('Mongo connection is required for public cost route limits');
  }
  return new RateLimiterClass({
    storeClient,
    keyPrefix: 'public_cost_route_minute',
    tableName: 'publicCostRouteMinuteLimits',
    points: config.pointsPerMinute,
    duration: MINUTE_DURATION_SECONDS
  });
}

function resolveCallerIdentity(req) {
  const userId = req && req.user && req.user.id;
  if (userId) return `user:${String(userId)}`;
  const ip = (req && req.ip) || 'unknown';
  return `ip:${String(ip)}`;
}

function createPublicCostRouteRateLimitMiddleware(options = {}) {
  const config =
    options.config ||
    resolvePublicCostRouteRateLimitConfig(options.env, options.environment);
  const now = options.now || (() => new Date());
  const minuteLimiter = config.enabled
    ? options.minuteLimiter ||
      createPublicCostRouteMongoLimiter({
        storeClient: options.storeClient,
        config,
        RateLimiterClass: options.RateLimiterClass
      })
    : null;
  const globalBudget = config.enabled
    ? options.globalBudget ||
      createGlobalDailyBudget(
        options.storeClient,
        'publicCostRouteDailyBudgets',
        config.globalDailyPoints
      )
    : null;

  const middleware = async function publicCostRouteRateLimit(req, res, next) {
    const cost = getPublicCostOperationCost(req);
    if (!config.enabled || !cost) return next();

    const identityHash = hashRateLimitIdentity(resolveCallerIdentity(req));
    let minuteResult;
    try {
      minuteResult = await minuteLimiter.consume(identityHash, cost);
    } catch (error) {
      if (isRateLimitRejection(error)) {
        const retryAfter = Math.max(
          1,
          Math.ceil(Number(error.msBeforeNext) / 1000)
        );
        res.set('Cache-Control', 'no-store');
        res.set('Retry-After', String(retryAfter));
        res.set('X-RateLimit-Scope', 'public-proxy-minute');
        res.set('RateLimit-Limit', String(config.pointsPerMinute));
        res.set('RateLimit-Remaining', '0');
        return res.status(429).json({
          error: {
            code: 'PUBLIC_ROUTE_RATE_LIMITED',
            message: 'Too many requests, please retry later'
          }
        });
      }
      res.set('Cache-Control', 'no-store');
      return res.status(503).json({
        error: {
          code: 'PUBLIC_ROUTE_RATE_LIMIT_UNAVAILABLE',
          message: 'Rate limit service is temporarily unavailable'
        }
      });
    }

    const { key, retryAfter } = getUtcDailyWindow(now());
    let chargedGlobal = false;
    try {
      chargedGlobal = await globalBudget.consume(key, cost);
    } catch (error) {
      res.set('Cache-Control', 'no-store');
      return res.status(503).json({
        error: {
          code: 'PUBLIC_ROUTE_RATE_LIMIT_UNAVAILABLE',
          message: 'Rate limit service is temporarily unavailable'
        }
      });
    }

    if (!chargedGlobal) {
      res.set('Cache-Control', 'no-store');
      res.set('Retry-After', String(retryAfter));
      res.set('X-RateLimit-Scope', 'public-proxy-global-day');
      return res.status(429).json({
        error: {
          code: 'PUBLIC_ROUTE_GLOBAL_DAILY_LIMIT_EXCEEDED',
          message: 'Daily public proxy quota exceeded, please retry tomorrow'
        }
      });
    }

    res.set('RateLimit-Limit', String(config.pointsPerMinute));
    res.set(
      'RateLimit-Remaining',
      String(Math.max(0, Number(minuteResult && minuteResult.remainingPoints) || 0))
    );
    return next();
  };

  middleware.config = config;
  return middleware;
}

module.exports = {
  DEFAULT_GLOBAL_DAILY_POINTS,
  DEFAULT_POINTS_PER_MINUTE,
  MINUTE_DURATION_SECONDS,
  PUBLIC_COST_OPERATION_COSTS,
  createPublicCostRouteMongoLimiter,
  createPublicCostRouteRateLimitMiddleware,
  getPublicCostOperationCost,
  resolvePublicCostRouteRateLimitConfig
};
