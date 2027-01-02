'use strict';

const DEFAULT_LOW_BUDGET_TIER = 'low-5cny-day';
const LOW_BUDGET_DAILY_CAP_CNY = 5;
const LOW_BUDGET_DAILY_IMAGE_MAX = 16;
const LOW_BUDGET_DAILY_TEXT_MAX = 200;
const LOW_BUDGET_MAX_CONCURRENCY = 1;
const DEFAULT_ESTIMATED_IMAGE_COST_CNY = 0.25;
const DEFAULT_ESTIMATED_TEXT_COST_CNY = 0.005;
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

function resolveCommunicationAiBudgetPolicy(env = process.env) {
  const budgetTier = normalizeText(env.AI_BUDGET_TIER).toLowerCase();
  const isLowBudgetTier = budgetTier === DEFAULT_LOW_BUDGET_TIER;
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
    allowlistEnabled,
    allowlistUserIds,
    allowlistCount: allowlistUserIds.size,
    dailyCostCapCny,
    dailyImageMaxCount,
    dailyTextMaxCount,
    maxConcurrency,
    estimatedCostPerImageCny,
    estimatedCostPerTextCny,
    estimatedDailyWorstCaseCny,
    hardCapValid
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
  // never include user IDs, keys, or URLs.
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
      (kind === 'image'
        ? policy.dailyImageMaxCount > 0
        : policy.dailyTextMaxCount > 0) ||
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

function createDailyBudgetGuard({ now = () => new Date() } = {}) {
  let activeDay = utcDayKey(now());
  let imageCount = 0;
  let textCount = 0;
  let estimatedSpentCny = 0;
  let activeConcurrency = 0;

  function rollDayIfNeeded() {
    const today = utcDayKey(now());
    if (today !== activeDay) {
      activeDay = today;
      imageCount = 0;
      textCount = 0;
      estimatedSpentCny = 0;
    }
  }

  return {
    reserve(policy, { userId, kind = 'image' } = {}) {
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

      const unitCostCny = isImage
        ? policy.estimatedCostPerImageCny
        : policy.estimatedCostPerTextCny;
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

      activeConcurrency += 1;
      if (isImage) {
        imageCount += 1;
      } else {
        textCount += 1;
      }
      estimatedSpentCny = Number((estimatedSpentCny + unitCostCny).toFixed(6));

      return {
        day: activeDay,
        kind: isImage ? 'image' : 'text',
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
      if (ticket.kind === 'image') {
        imageCount = Math.max(0, imageCount - 1);
      } else {
        textCount = Math.max(0, textCount - 1);
      }
      estimatedSpentCny = Math.max(
        0,
        Number((estimatedSpentCny - ticket.unitCostCny).toFixed(6))
      );
    },

    getState() {
      rollDayIfNeeded();
      return {
        day: activeDay,
        imageCount,
        textCount,
        estimatedSpentCny,
        activeConcurrency
      };
    },

    reset() {
      activeDay = utcDayKey(now());
      imageCount = 0;
      textCount = 0;
      estimatedSpentCny = 0;
      activeConcurrency = 0;
    }
  };
}

module.exports = {
  DEFAULT_ESTIMATED_IMAGE_COST_CNY,
  DEFAULT_ESTIMATED_TEXT_COST_CNY,
  DEFAULT_LOW_BUDGET_TIER,
  LOW_BUDGET_DAILY_CAP_CNY,
  LOW_BUDGET_DAILY_IMAGE_MAX,
  LOW_BUDGET_DAILY_TEXT_MAX,
  LOW_BUDGET_MAX_CONCURRENCY,
  SUPPORTED_TEXT_BUDGET_PROVIDERS,
  assertAiAllowlisted,
  createDailyBudgetGuard,
  getBudgetHealthSummary,
  resolveCommunicationAiBudgetPolicy,
  shouldEnforceDailyBudgetGuard
};
