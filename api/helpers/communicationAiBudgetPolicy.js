'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// D6: `low-5cny-day` is an optional Beta self-test preset (not a fixed cap for
// all users). Production/custom deployments configure global and per-user daily
// cost caps, counts, or point budgets independently via environment variables.
const BETA_SELF_TEST_PRESET_TIER = 'low-5cny-day';
const DEFAULT_LOW_BUDGET_TIER = BETA_SELF_TEST_PRESET_TIER;
const LOW_BUDGET_DAILY_CAP_CNY = 5;
const LOW_BUDGET_DAILY_IMAGE_MAX = 16;
const LOW_BUDGET_DAILY_TEXT_MAX = 200;
const LOW_BUDGET_MAX_CONCURRENCY = 1;
const DEFAULT_ESTIMATED_IMAGE_COST_CNY = 0.25;
const DEFAULT_ESTIMATED_TEXT_COST_CNY = 0.005;
const DEFAULT_POINTS_PER_TEXT = 1;
const DEFAULT_POINTS_PER_IMAGE = 4;
const BUDGET_STATE_SCHEMA_VERSION = 1;
const BUDGET_PRESET_TIERS = Object.freeze({
  [BETA_SELF_TEST_PRESET_TIER]: Object.freeze({
    id: BETA_SELF_TEST_PRESET_TIER,
    scope: 'beta-self-test-preset',
    description:
      'Optional Beta self-test preset capping estimated daily spend at CNY 5/day',
    dailyCostCapCny: LOW_BUDGET_DAILY_CAP_CNY,
    dailyImageMaxCount: LOW_BUDGET_DAILY_IMAGE_MAX,
    dailyTextMaxCount: LOW_BUDGET_DAILY_TEXT_MAX,
    maxConcurrency: LOW_BUDGET_MAX_CONCURRENCY
  })
});
const SUPPORTED_TEXT_BUDGET_PROVIDERS = Object.freeze([
  'dashscope-qwen',
  'volcengine-ark',
  'tencent-hunyuan',
  'openai-compatible',
  'azure-openai'
]);

function normalizeText(value) {
  return String(value || '').trim();
}

function parseBooleanFlag(value) {
  return normalizeText(value).toLowerCase() === 'true';
}

function parseNonNegativeNumber(value, fallback) {
  const raw = normalizeText(value);
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parsePositiveInteger(value, fallback, maximum = 1000000) {
  const raw = normalizeText(value);
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return Math.min(maximum, parsed);
}

function parseAllowlistUserIds(value) {
  const ids = new Set();
  String(value || '')
    .split(/[\s,;]+/)
    .map(item => item.trim())
    .filter(Boolean)
    .forEach(id => ids.add(id));
  return ids;
}

function hashBudgetUserKey(userId) {
  const normalized = normalizeText(userId);
  if (!normalized) return '';
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

function resolveCommunicationAiBudgetPolicy(env = process.env) {
  const budgetTier = normalizeText(env.AI_BUDGET_TIER).toLowerCase();
  const isLowBudgetTier = budgetTier === BETA_SELF_TEST_PRESET_TIER;
  const allowlistEnabled = parseBooleanFlag(env.AI_ALLOWLIST_ENABLED);
  const allowlistUserIds = parseAllowlistUserIds(env.AI_ALLOWLIST_USER_IDS);

  let dailyCostCapCny = parseNonNegativeNumber(
    env.AI_DAILY_COST_CAP_CNY,
    isLowBudgetTier ? LOW_BUDGET_DAILY_CAP_CNY : 0
  );
  if (isLowBudgetTier) {
    dailyCostCapCny =
      dailyCostCapCny > 0
        ? Math.min(dailyCostCapCny, LOW_BUDGET_DAILY_CAP_CNY)
        : LOW_BUDGET_DAILY_CAP_CNY;
  }

  const dailyImageMaxCount = parsePositiveInteger(
    env.AI_DAILY_IMAGE_MAX_COUNT,
    isLowBudgetTier ? LOW_BUDGET_DAILY_IMAGE_MAX : 0,
    100000
  );
  const dailyTextMaxCount = parsePositiveInteger(
    env.AI_DAILY_TEXT_MAX_COUNT,
    isLowBudgetTier ? LOW_BUDGET_DAILY_TEXT_MAX : 0,
    1000000
  );
  const dailyPointsCap = parsePositiveInteger(
    env.AI_DAILY_POINTS_CAP,
    0,
    100000000
  );
  const userDailyCostCapCny = parseNonNegativeNumber(
    env.AI_USER_DAILY_COST_CAP_CNY,
    0
  );
  const userDailyImageMaxCount = parsePositiveInteger(
    env.AI_USER_DAILY_IMAGE_MAX_COUNT,
    0,
    100000
  );
  const userDailyTextMaxCount = parsePositiveInteger(
    env.AI_USER_DAILY_TEXT_MAX_COUNT,
    0,
    1000000
  );
  const userDailyPointsCap = parsePositiveInteger(
    env.AI_USER_DAILY_POINTS_CAP,
    0,
    100000000
  );
  const pointsPerText = parsePositiveInteger(
    env.AI_POINTS_PER_TEXT,
    DEFAULT_POINTS_PER_TEXT,
    1000
  );
  const pointsPerImage = parsePositiveInteger(
    env.AI_POINTS_PER_IMAGE,
    DEFAULT_POINTS_PER_IMAGE,
    1000
  );
  const maxConcurrency = parsePositiveInteger(
    env.AI_MAX_CONCURRENCY,
    isLowBudgetTier ? LOW_BUDGET_MAX_CONCURRENCY : 0,
    1000
  );
  const estimatedCostPerImageCny = parseNonNegativeNumber(
    env.AI_ESTIMATED_COST_PER_IMAGE_CNY,
    DEFAULT_ESTIMATED_IMAGE_COST_CNY
  );
  const estimatedCostPerTextCny = parseNonNegativeNumber(
    env.AI_ESTIMATED_COST_PER_TEXT_CNY,
    DEFAULT_ESTIMATED_TEXT_COST_CNY
  );
  const persistPath = normalizeText(env.AI_BUDGET_PERSIST_PATH);

  const estimatedDailyWorstCaseCny = Number(
    (
      dailyImageMaxCount * estimatedCostPerImageCny +
      dailyTextMaxCount * estimatedCostPerTextCny
    ).toFixed(4)
  );
  const hardCapValid =
    dailyCostCapCny <= 0 || estimatedDailyWorstCaseCny <= dailyCostCapCny + 1e-9;

  return Object.freeze({
    budgetTier,
    isLowBudgetTier,
    isBetaSelfTestPreset: isLowBudgetTier,
    allowlistEnabled,
    allowlistUserIds,
    allowlistCount: allowlistUserIds.size,
    dailyCostCapCny,
    dailyImageMaxCount,
    dailyTextMaxCount,
    dailyPointsCap,
    userDailyCostCapCny,
    userDailyImageMaxCount,
    userDailyTextMaxCount,
    userDailyPointsCap,
    pointsPerText,
    pointsPerImage,
    maxConcurrency,
    estimatedCostPerImageCny,
    estimatedCostPerTextCny,
    estimatedDailyWorstCaseCny,
    hardCapValid,
    persistPath
  });
}

function getBudgetHealthSummary(
  policy = resolveCommunicationAiBudgetPolicy(),
  budgetState = null
) {
  const state =
    budgetState && typeof budgetState.getState === 'function'
      ? budgetState.getState()
      : budgetState;
  // Strictly non-secret read-only summary across all text/image providers
  // (including dashscope-qwen, volcengine-ark, tencent-hunyuan):
  // never include user IDs, keys, file paths, or URLs.
  return {
    aiBudgetTier: policy.budgetTier,
    aiDailyCostCapCny: policy.dailyCostCapCny,
    aiDailyImageMaxCount: policy.dailyImageMaxCount,
    aiDailyTextMaxCount: policy.dailyTextMaxCount,
    aiMaxConcurrency: policy.maxConcurrency,
    aiAllowlistEnabled: policy.allowlistEnabled,
    aiAllowlistCount: policy.allowlistCount,
    aiBudgetHardCapValid: policy.hardCapValid,
    aiDailyTextUsedCount: Number(state && state.textCount) || 0,
    aiDailyImageUsedCount: Number(state && state.imageCount) || 0,
    aiDailyEstimatedSpentCny: Number(state && state.estimatedSpentCny) || 0,
    aiActiveConcurrency: Number(state && state.activeConcurrency) || 0
  };
}

function shouldEnforceDailyBudgetGuard(policy, kind = 'text') {
  if (!policy) return false;
  return Boolean(
    policy.allowlistEnabled ||
      policy.dailyCostCapCny > 0 ||
      policy.dailyPointsCap > 0 ||
      policy.userDailyCostCapCny > 0 ||
      policy.userDailyPointsCap > 0 ||
      (kind === 'image'
        ? policy.dailyImageMaxCount > 0 || policy.userDailyImageMaxCount > 0
        : policy.dailyTextMaxCount > 0 || policy.userDailyTextMaxCount > 0) ||
      policy.maxConcurrency > 0
  );
}

function assertAiAllowlisted(policy, userId) {
  if (!policy || !policy.allowlistEnabled) return;
  const normalizedUserId = normalizeText(userId);
  if (!normalizedUserId || !policy.allowlistUserIds.has(normalizedUserId)) {
    throw createBudgetGuardError(
      'AI_ALLOWLIST_REQUIRED',
      'Communication AI is currently restricted to approved accounts',
      403
    );
  }
}

function utcDayKey(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  return date.toISOString().slice(0, 10);
}

function createBudgetGuardError(code, message, status) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  return error;
}

function sanitizeCounterNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

function sanitizeUserBucket(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { imageCount: 0, textCount: 0, pointsUsed: 0, estimatedSpentCny: 0 };
  }
  return {
    imageCount: Math.floor(sanitizeCounterNumber(raw.imageCount)),
    textCount: Math.floor(sanitizeCounterNumber(raw.textCount)),
    pointsUsed: Math.floor(sanitizeCounterNumber(raw.pointsUsed)),
    estimatedSpentCny: Number(
      sanitizeCounterNumber(raw.estimatedSpentCny).toFixed(6)
    )
  };
}

function createFileBudgetStore(filePath) {
  const resolvedPath = path.resolve(String(filePath));
  return {
    kind: 'file',
    load() {
      try {
        if (!fs.existsSync(resolvedPath)) return null;
        const raw = fs.readFileSync(resolvedPath, 'utf8');
        if (!raw.trim()) return null;
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? parsed
          : null;
      } catch (_) {
        return null;
      }
    },
    save(snapshot) {
      const dir = path.dirname(resolvedPath);
      fs.mkdirSync(dir, { recursive: true });
      const tmpPath = `${resolvedPath}.${process.pid}.${Date.now()}.${crypto
        .randomBytes(4)
        .toString('hex')}.tmp`;
      fs.writeFileSync(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600
      });
      fs.renameSync(tmpPath, resolvedPath);
    }
  };
}

function createMongoBudgetStore(
  storeClient,
  collectionName = 'communicationAiDailyBudgetStates'
) {
  if (!storeClient || typeof storeClient.collection !== 'function') {
    throw new TypeError('Mongo storeClient is required for Mongo budget store');
  }
  return {
    kind: 'mongo',
    async load(day) {
      const doc = await storeClient
        .collection(collectionName)
        .findOne({ _id: String(day) });
      return doc && typeof doc === 'object' ? doc : null;
    },
    async save(snapshot) {
      if (!snapshot || !snapshot.day) return;
      await storeClient.collection(collectionName).updateOne(
        { _id: String(snapshot.day) },
        {
          $set: {
            version: BUDGET_STATE_SCHEMA_VERSION,
            day: snapshot.day,
            imageCount: snapshot.imageCount,
            textCount: snapshot.textCount,
            pointsUsed: snapshot.pointsUsed,
            estimatedSpentCny: snapshot.estimatedSpentCny,
            users: snapshot.users,
            updatedAt: new Date()
          }
        },
        { upsert: true }
      );
    }
  };
}

function resolveDefaultBudgetStore({ store, persistPath, env = process.env } = {}) {
  if (store && typeof store === 'object') return store;
  const explicitPath = normalizeText(persistPath);
  if (explicitPath) return createFileBudgetStore(explicitPath);
  // Test environment defaults to strict in-memory isolation unless an explicit
  // store or persistPath is passed by the caller.
  if (normalizeText(env && env.NODE_ENV).toLowerCase() === 'test') {
    return null;
  }
  const envPath = normalizeText(env && env.AI_BUDGET_PERSIST_PATH);
  if (envPath) return createFileBudgetStore(envPath);
  return null;
}

function createDailyBudgetGuard({
  now = () => new Date(),
  store = null,
  persistPath = '',
  env = process.env
} = {}) {
  const persistenceStore = resolveDefaultBudgetStore({ store, persistPath, env });
  let activeDay = utcDayKey(now());
  let imageCount = 0;
  let textCount = 0;
  let pointsUsed = 0;
  let estimatedSpentCny = 0;
  let activeConcurrency = 0;
  let userUsage = new Map();
  let resetGeneration = 0;
  let hydratedDay = null;
  const inFlightLoads = new Set();

  function createDeltaTracker(day, generation, isInitial) {
    return {
      day,
      generation,
      isInitial,
      mutated: false,
      imageCount: 0,
      textCount: 0,
      pointsUsed: 0,
      estimatedSpentCny: 0,
      users: new Map()
    };
  }

  function recordInFlightDelta({
    day,
    isImage,
    sign,
    unitPoints,
    unitCostCny,
    userKey
  }) {
    if (!inFlightLoads.size) return;
    for (const tracker of inFlightLoads) {
      if (tracker.day !== day) continue;
      tracker.mutated = true;
      if (isImage) {
        tracker.imageCount += sign;
      } else {
        tracker.textCount += sign;
      }
      tracker.pointsUsed += sign * unitPoints;
      tracker.estimatedSpentCny = Number(
        (tracker.estimatedSpentCny + sign * unitCostCny).toFixed(6)
      );
      if (userKey) {
        let userDelta = tracker.users.get(userKey);
        if (!userDelta) {
          userDelta = {
            imageCount: 0,
            textCount: 0,
            pointsUsed: 0,
            estimatedSpentCny: 0
          };
          tracker.users.set(userKey, userDelta);
        }
        if (isImage) {
          userDelta.imageCount += sign;
        } else {
          userDelta.textCount += sign;
        }
        userDelta.pointsUsed += sign * unitPoints;
        userDelta.estimatedSpentCny = Number(
          (userDelta.estimatedSpentCny + sign * unitCostCny).toFixed(6)
        );
      }
    }
  }

  function applySnapshot(snapshot, tracker = null) {
    if (!snapshot || typeof snapshot !== 'object') return false;
    if (snapshot.day !== activeDay) return false;
    if (tracker && tracker.generation !== resetGeneration) return false;
    if (tracker && tracker.isInitial && hydratedDay === activeDay) return false;

    const deltaImage = tracker ? tracker.imageCount : 0;
    const deltaText = tracker ? tracker.textCount : 0;
    const deltaPoints = tracker ? tracker.pointsUsed : 0;
    const deltaSpent = tracker ? tracker.estimatedSpentCny : 0;

    imageCount = Math.max(
      0,
      Math.floor(sanitizeCounterNumber(snapshot.imageCount)) + deltaImage
    );
    textCount = Math.max(
      0,
      Math.floor(sanitizeCounterNumber(snapshot.textCount)) + deltaText
    );
    pointsUsed = Math.max(
      0,
      Math.floor(sanitizeCounterNumber(snapshot.pointsUsed)) + deltaPoints
    );
    estimatedSpentCny = Math.max(
      0,
      Number(
        (sanitizeCounterNumber(snapshot.estimatedSpentCny) + deltaSpent).toFixed(
          6
        )
      )
    );
    const nextUsers = new Map();
    if (
      snapshot.users &&
      typeof snapshot.users === 'object' &&
      !Array.isArray(snapshot.users)
    ) {
      for (const [hashedKey, rawBucket] of Object.entries(snapshot.users)) {
        if (/^[a-f0-9]{64}$/.test(hashedKey)) {
          nextUsers.set(hashedKey, sanitizeUserBucket(rawBucket));
        }
      }
    }
    if (tracker && tracker.users.size) {
      for (const [hashedKey, userDelta] of tracker.users.entries()) {
        const base = nextUsers.get(hashedKey) || {
          imageCount: 0,
          textCount: 0,
          pointsUsed: 0,
          estimatedSpentCny: 0
        };
        nextUsers.set(hashedKey, {
          imageCount: Math.max(0, base.imageCount + userDelta.imageCount),
          textCount: Math.max(0, base.textCount + userDelta.textCount),
          pointsUsed: Math.max(0, base.pointsUsed + userDelta.pointsUsed),
          estimatedSpentCny: Math.max(
            0,
            Number((base.estimatedSpentCny + userDelta.estimatedSpentCny).toFixed(6))
          )
        });
      }
    }
    userUsage = nextUsers;
    hydratedDay = activeDay;
    if (tracker && tracker.mutated) {
      persistSnapshot();
    }
    return true;
  }

  function buildSnapshot() {
    const users = {};
    for (const [hashedKey, bucket] of userUsage.entries()) {
      users[hashedKey] = { ...bucket };
    }
    return {
      version: BUDGET_STATE_SCHEMA_VERSION,
      day: activeDay,
      imageCount,
      textCount,
      pointsUsed,
      estimatedSpentCny,
      users
    };
  }

  function persistSnapshot() {
    if (!persistenceStore || typeof persistenceStore.save !== 'function') return;
    try {
      const result = persistenceStore.save(buildSnapshot());
      if (result && typeof result.catch === 'function') {
        result.catch(() => {});
      }
    } catch (_) {
      // Never crash request handling on transient persistence I/O failure.
    }
  }

  function loadInitialSync() {
    if (!persistenceStore || typeof persistenceStore.load !== 'function') return;
    const tracker = createDeltaTracker(activeDay, resetGeneration, true);
    try {
      const loaded = persistenceStore.load(activeDay);
      if (loaded && typeof loaded.then === 'function') {
        inFlightLoads.add(tracker);
        loaded
          .then(snapshot => {
            inFlightLoads.delete(tracker);
            applySnapshot(snapshot, tracker);
          })
          .catch(() => {
            inFlightLoads.delete(tracker);
          });
      } else {
        applySnapshot(loaded, tracker);
      }
    } catch (_) {
      inFlightLoads.delete(tracker);
      // Start cleanly in memory if persisted file is unreadable or corrupt.
    }
  }

  loadInitialSync();

  function rollDayIfNeeded() {
    const today = utcDayKey(now());
    if (today !== activeDay) {
      activeDay = today;
      imageCount = 0;
      textCount = 0;
      pointsUsed = 0;
      estimatedSpentCny = 0;
      userUsage = new Map();
      hydratedDay = null;
      inFlightLoads.clear();
    }
  }

  function getUserBucket(userKey) {
    if (!userKey) return null;
    if (!userUsage.has(userKey)) {
      userUsage.set(userKey, {
        imageCount: 0,
        textCount: 0,
        pointsUsed: 0,
        estimatedSpentCny: 0
      });
    }
    return userUsage.get(userKey);
  }

  return {
    async hydrate() {
      rollDayIfNeeded();
      if (!persistenceStore || typeof persistenceStore.load !== 'function') {
        return false;
      }
      const tracker = createDeltaTracker(activeDay, resetGeneration, false);
      inFlightLoads.add(tracker);
      try {
        const loaded = await persistenceStore.load(activeDay);
        inFlightLoads.delete(tracker);
        return applySnapshot(loaded, tracker);
      } catch (_) {
        inFlightLoads.delete(tracker);
        return false;
      }
    },

    reserve(policy, { userId, kind = 'image', points } = {}) {
      rollDayIfNeeded();
      const normalizedUserId = normalizeText(userId);
      if (policy.allowlistEnabled) {
        if (!normalizedUserId || !policy.allowlistUserIds.has(normalizedUserId)) {
          throw createBudgetGuardError(
            'AI_ALLOWLIST_REQUIRED',
            'Communication AI is currently restricted to approved accounts',
            403
          );
        }
      }

      if (policy.maxConcurrency > 0 && activeConcurrency >= policy.maxConcurrency) {
        throw createBudgetGuardError(
          'AI_CONCURRENCY_LIMIT_EXCEEDED',
          'Communication AI concurrency limit reached, please retry shortly',
          429
        );
      }

      const isImage = kind === 'image';
      const unitPoints =
        Number.isInteger(points) && points > 0
          ? points
          : isImage
            ? policy.pointsPerImage || DEFAULT_POINTS_PER_IMAGE
            : policy.pointsPerText || DEFAULT_POINTS_PER_TEXT;
      const unitCostCny = isImage
        ? policy.estimatedCostPerImageCny
        : policy.estimatedCostPerTextCny;

      if (isImage && policy.dailyImageMaxCount > 0 && imageCount >= policy.dailyImageMaxCount) {
        throw createBudgetGuardError(
          'AI_DAILY_IMAGE_LIMIT_EXCEEDED',
          'Daily pictogram generation limit reached',
          429
        );
      }
      if (!isImage && policy.dailyTextMaxCount > 0 && textCount >= policy.dailyTextMaxCount) {
        throw createBudgetGuardError(
          'AI_DAILY_TEXT_LIMIT_EXCEEDED',
          'Daily communication AI request limit reached',
          429
        );
      }
      if (
        policy.dailyPointsCap > 0 &&
        pointsUsed + unitPoints > policy.dailyPointsCap
      ) {
        throw createBudgetGuardError(
          'AI_DAILY_POINTS_LIMIT_EXCEEDED',
          'Daily communication AI points limit reached',
          429
        );
      }
      if (
        policy.dailyCostCapCny > 0 &&
        estimatedSpentCny + unitCostCny > policy.dailyCostCapCny + 1e-9
      ) {
        throw createBudgetGuardError(
          'AI_DAILY_COST_CAP_EXCEEDED',
          'Daily communication AI budget cap reached',
          429
        );
      }

      const userKey = hashBudgetUserKey(normalizedUserId);
      const existingUser = userKey ? userUsage.get(userKey) : null;
      const userImageUsed = existingUser ? existingUser.imageCount : 0;
      const userTextUsed = existingUser ? existingUser.textCount : 0;
      const userPointsUsed = existingUser ? existingUser.pointsUsed : 0;
      const userSpentCny = existingUser ? existingUser.estimatedSpentCny : 0;

      if (
        userKey &&
        isImage &&
        policy.userDailyImageMaxCount > 0 &&
        userImageUsed >= policy.userDailyImageMaxCount
      ) {
        throw createBudgetGuardError(
          'AI_USER_DAILY_IMAGE_LIMIT_EXCEEDED',
          'Daily per-user pictogram generation limit reached',
          429
        );
      }
      if (
        userKey &&
        !isImage &&
        policy.userDailyTextMaxCount > 0 &&
        userTextUsed >= policy.userDailyTextMaxCount
      ) {
        throw createBudgetGuardError(
          'AI_USER_DAILY_TEXT_LIMIT_EXCEEDED',
          'Daily per-user communication AI request limit reached',
          429
        );
      }
      if (
        userKey &&
        policy.userDailyPointsCap > 0 &&
        userPointsUsed + unitPoints > policy.userDailyPointsCap
      ) {
        throw createBudgetGuardError(
          'AI_USER_DAILY_POINTS_LIMIT_EXCEEDED',
          'Daily per-user communication AI points limit reached',
          429
        );
      }
      if (
        userKey &&
        policy.userDailyCostCapCny > 0 &&
        userSpentCny + unitCostCny > policy.userDailyCostCapCny + 1e-9
      ) {
        throw createBudgetGuardError(
          'AI_USER_DAILY_COST_CAP_EXCEEDED',
          'Daily per-user communication AI budget cap reached',
          429
        );
      }

      activeConcurrency += 1;
      if (isImage) {
        imageCount += 1;
      } else {
        textCount += 1;
      }
      pointsUsed += unitPoints;
      estimatedSpentCny = Number((estimatedSpentCny + unitCostCny).toFixed(6));

      if (userKey) {
        const bucket = getUserBucket(userKey);
        if (isImage) {
          bucket.imageCount += 1;
        } else {
          bucket.textCount += 1;
        }
        bucket.pointsUsed += unitPoints;
        bucket.estimatedSpentCny = Number(
          (bucket.estimatedSpentCny + unitCostCny).toFixed(6)
        );
      }

      recordInFlightDelta({
        day: activeDay,
        isImage,
        sign: 1,
        unitPoints,
        unitCostCny,
        userKey
      });
      persistSnapshot();

      return {
        day: activeDay,
        kind: isImage ? 'image' : 'text',
        userKey,
        unitPoints,
        unitCostCny,
        concurrencyReleased: false,
        refunded: false
      };
    },

    releaseConcurrency(ticket) {
      if (!ticket || ticket.concurrencyReleased) return;
      ticket.concurrencyReleased = true;
      activeConcurrency = Math.max(0, activeConcurrency - 1);
    },

    refund(ticket) {
      if (!ticket || ticket.refunded) return;
      ticket.refunded = true;
      if (ticket.day !== activeDay) return;
      const isImage = ticket.kind === 'image';
      if (isImage) {
        imageCount = Math.max(0, imageCount - 1);
      } else {
        textCount = Math.max(0, textCount - 1);
      }
      pointsUsed = Math.max(0, pointsUsed - (ticket.unitPoints || 0));
      estimatedSpentCny = Math.max(
        0,
        Number((estimatedSpentCny - ticket.unitCostCny).toFixed(6))
      );
      if (ticket.userKey && userUsage.has(ticket.userKey)) {
        const bucket = userUsage.get(ticket.userKey);
        if (isImage) {
          bucket.imageCount = Math.max(0, bucket.imageCount - 1);
        } else {
          bucket.textCount = Math.max(0, bucket.textCount - 1);
        }
        bucket.pointsUsed = Math.max(0, bucket.pointsUsed - (ticket.unitPoints || 0));
        bucket.estimatedSpentCny = Math.max(
          0,
          Number((bucket.estimatedSpentCny - ticket.unitCostCny).toFixed(6))
        );
      }
      recordInFlightDelta({
        day: activeDay,
        isImage,
        sign: -1,
        unitPoints: ticket.unitPoints || 0,
        unitCostCny: ticket.unitCostCny || 0,
        userKey: ticket.userKey
      });
      persistSnapshot();
    },

    getUserState(userId) {
      rollDayIfNeeded();
      const userKey = hashBudgetUserKey(userId);
      const bucket = userKey ? userUsage.get(userKey) : null;
      return bucket
        ? { day: activeDay, ...bucket }
        : {
            day: activeDay,
            imageCount: 0,
            textCount: 0,
            pointsUsed: 0,
            estimatedSpentCny: 0
          };
    },

    getState() {
      rollDayIfNeeded();
      return {
        day: activeDay,
        imageCount,
        textCount,
        pointsUsed,
        estimatedSpentCny,
        activeConcurrency,
        userCount: userUsage.size,
        persisted: Boolean(persistenceStore)
      };
    },

    reset() {
      resetGeneration += 1;
      activeDay = utcDayKey(now());
      imageCount = 0;
      textCount = 0;
      pointsUsed = 0;
      estimatedSpentCny = 0;
      activeConcurrency = 0;
      userUsage = new Map();
      hydratedDay = null;
      inFlightLoads.clear();
      persistSnapshot();
    }
  };
}

module.exports = {
  BETA_SELF_TEST_PRESET_TIER,
  BUDGET_PRESET_TIERS,
  BUDGET_STATE_SCHEMA_VERSION,
  DEFAULT_ESTIMATED_IMAGE_COST_CNY,
  DEFAULT_ESTIMATED_TEXT_COST_CNY,
  DEFAULT_LOW_BUDGET_TIER,
  DEFAULT_POINTS_PER_IMAGE,
  DEFAULT_POINTS_PER_TEXT,
  LOW_BUDGET_DAILY_CAP_CNY,
  LOW_BUDGET_DAILY_IMAGE_MAX,
  LOW_BUDGET_DAILY_TEXT_MAX,
  LOW_BUDGET_MAX_CONCURRENCY,
  SUPPORTED_TEXT_BUDGET_PROVIDERS,
  assertAiAllowlisted,
  createDailyBudgetGuard,
  createFileBudgetStore,
  createMongoBudgetStore,
  getBudgetHealthSummary,
  hashBudgetUserKey,
  resolveCommunicationAiBudgetPolicy,
  shouldEnforceDailyBudgetGuard
};
