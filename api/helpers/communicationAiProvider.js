'use strict';

const { OpenAI, AzureOpenAI } = require('openai');
const { validateOutboundUrl } = require('./outboundUrlGuard');
const { markSafeClientError } = require('./errorSanitizer');

const DEFAULT_AI_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_DASHSCOPE_BASE_URL =
  'https://dashscope.aliyuncs.com/compatible-mode/v1';
const DEFAULT_VOLCENGINE_ARK_BASE_URL =
  'https://ark.cn-beijing.volces.com/api/v3';
const DEFAULT_HUNYUAN_BASE_URL = 'https://api.hunyuan.cloud.tencent.com/v1';
const DEFAULT_HUNYUAN_FAST_MODEL = 'hunyuan-lite';
const DEFAULT_HUNYUAN_SEMANTIC_MODEL = 'hunyuan-turbos-latest';
const DEFAULT_AI_MODEL = 'gpt-4o-mini';
const DEFAULT_AI_TIMEOUT_MS = 15000;
const DEFAULT_FAST_AI_TIMEOUT_MS = 2000;
const MIN_AI_TIMEOUT_MS = 1000;
const MAX_AI_TIMEOUT_MS = 60000;
const MIN_FAST_AI_TIMEOUT_MS = 500;
const MAX_FAST_AI_TIMEOUT_MS = 10000;

function isHunyuanProviderKind(provider) {
  const normalized = String(provider || '').trim().toLowerCase();
  return normalized === 'tencent-hunyuan' || normalized === 'hunyuan';
}

// Adapt VKP's bounded provider options to the existing JS SDK. This is
// server configuration, never request-body input or a model-routing override.
function resolveResegmentRequestOptions(value, { provider } = {}) {
  if (value === undefined || value === '') return {};
  const invalid = () => markSafeClientError(Object.assign(
    new Error('Invalid server resegmentation request options'),
    { status: 503, code: 'AI_RESEGMENT_CONFIGURATION_INVALID' }
  ));
  let raw;
  try { raw = JSON.parse(value); } catch (_) { throw invalid(); }
  const allowed = ['enable_thinking', 'thinking_budget', 'reasoning_effort',
    'thinking_mode', 'max_tokens', 'response_format'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      Object.keys(raw).some(key => !allowed.includes(key))) throw invalid();
  const options = {};
  for (const key of ['max_tokens', 'thinking_budget']) {
    if (raw[key] !== undefined) {
      if (!Number.isInteger(raw[key]) || raw[key] < 128 || raw[key] > 8192)
        throw invalid();
      options[key] = raw[key];
    }
  }
  if (raw.enable_thinking !== undefined) {
    if (typeof raw.enable_thinking !== 'boolean') throw invalid();
    options.enable_thinking = raw.enable_thinking;
  }
  if (raw.thinking_mode !== undefined) {
    if (!['enabled', 'disabled'].includes(raw.thinking_mode) ||
        raw.enable_thinking !== undefined) throw invalid();
    options.thinking = { type: raw.thinking_mode };
  }
  if (raw.reasoning_effort !== undefined) {
    if (!['low', 'medium', 'high', 'max'].includes(raw.reasoning_effort))
      throw invalid();
    options.reasoning_effort = raw.reasoning_effort;
  }
  if ((raw.enable_thinking === false || raw.thinking_mode === 'disabled') &&
      (raw.thinking_budget !== undefined || raw.reasoning_effort !== undefined))
    throw invalid();
  if (raw.response_format !== undefined) {
    if (!['text', 'json_object', 'json_schema'].includes(raw.response_format))
      throw invalid();
    // D6: Tencent Hunyuan uses json_object compatibility mode to avoid json_schema risk.
    if (raw.response_format === 'json_schema' && isHunyuanProviderKind(provider)) {
      options.response_format = { type: 'json_object' };
    } else {
      options.response_format = { type: raw.response_format };
      if (raw.response_format === 'json_schema') {
        // Same tokens schema used in the frozen VKP comparison; source/order
        // validation still happens independently in resegmentationContract.
        options.response_format.json_schema = {
          name: 'tuyujia_segmentation', strict: true,
          schema: { type: 'object', properties: {
            tokens: { type: 'array', items: { type: 'string' } }
          }, required: ['tokens'], additionalProperties: false }
        };
      }
    }
  }
  return options;
}

// Sentence generation shares the existing bounded provider configuration,
// but its established wire contract is one sentence per line, not tokens JSON.
function resolveSentenceRequestOptions(value, resegmentValue) {
  const explicit = value !== undefined && value !== '';
  let options;
  try {
    options = resolveResegmentRequestOptions(explicit ? value : resegmentValue);
    if (explicit && options.response_format && options.response_format.type !== 'text') {
      throw new Error('Sentence output must use the existing text contract');
    }
  } catch (_) {
    throw markSafeClientError(Object.assign(new Error('Invalid server sentence request options'), {
      status: 503, code: 'AI_SENTENCE_CONFIGURATION_INVALID'
    }));
  }
  if (options.response_format) options.response_format = { type: 'text' };
  return options;
}

// Tile recommendation shares the bounded provider allowlist, enforcing the
// strict tileIds JSON schema (or json_object compatibility mode on Hunyuan).
function resolveRecommendRequestOptions(value, resegmentValue, { provider } = {}) {
  const explicit = value !== undefined && value !== '';
  let options;
  try {
    options = resolveResegmentRequestOptions(explicit ? value : resegmentValue, {
      provider
    });
    if (explicit && options.response_format && options.response_format.type === 'text') {
      throw new Error('Recommendation output must use JSON format');
    }
  } catch (_) {
    throw markSafeClientError(Object.assign(new Error('Invalid server recommendation request options'), {
      status: 503, code: 'AI_RECOMMEND_CONFIGURATION_INVALID'
    }));
  }
  if (options.response_format && options.response_format.type === 'json_schema') {
    if (isHunyuanProviderKind(provider)) {
      options.response_format = { type: 'json_object' };
    } else {
      options.response_format = {
        type: 'json_schema',
        json_schema: {
          name: 'tuyujia_tile_recommendation',
          strict: true,
          schema: {
            type: 'object',
            properties: {
              tileIds: { type: 'array', items: { type: 'string' } }
            },
            required: ['tileIds'],
            additionalProperties: false
          }
        }
      };
    }
  }
  return options;
}

function normalizeText(value) {
  return String(value || '').trim();
}

function normalizeBaseUrl(value, fallback, env = process.env) {
  const candidate = normalizeText(value) || fallback;
  const allowLoopback =
    env &&
    env.OUTBOUND_ALLOW_LOOPBACK_PROVIDERS === 'true' &&
    String(env.NODE_ENV || process.env.NODE_ENV || '').toLowerCase() !==
      'production';
  const url = validateOutboundUrl(candidate, {
    allowHttp: allowLoopback,
    allowLoopback
  });
  return url ? url.toString().replace(/\/+$/, '') : '';
}

function normalizeTimeout(value) {
  const timeout = Number(value);
  if (!Number.isFinite(timeout)) return DEFAULT_AI_TIMEOUT_MS;
  return Math.max(
    MIN_AI_TIMEOUT_MS,
    Math.min(MAX_AI_TIMEOUT_MS, Math.round(timeout))
  );
}

function normalizeFastTimeout(value) {
  const timeout = Number(value);
  if (!Number.isFinite(timeout)) return DEFAULT_FAST_AI_TIMEOUT_MS;
  return Math.max(
    MIN_FAST_AI_TIMEOUT_MS,
    Math.min(MAX_FAST_AI_TIMEOUT_MS, Math.round(timeout))
  );
}

function resolveModelTiers(baseModel, env = process.env) {
  const fastModel =
    normalizeText(env.AI_FAST_MODEL) ||
    normalizeText(env.AI_MODEL_FAST) ||
    baseModel;
  const semanticModel =
    normalizeText(env.AI_SEMANTIC_MODEL) ||
    normalizeText(env.AI_MODEL_SEMANTIC) ||
    baseModel;
  return { fastModel, semanticModel };
}

function normalizeTextProviderName(value) {
  const raw = normalizeText(value).toLowerCase();
  if (!raw) return '';
  if (raw === 'dashscope' || raw === 'bailian') return 'dashscope';
  if (raw === 'volcengine' || raw === 'ark' || raw === 'doubao') {
    return 'volcengine';
  }
  if (raw === 'hunyuan' || raw === 'tencent-hunyuan') {
    return 'hunyuan';
  }
  if (raw === 'openai-compatible' || raw === 'openai') {
    return 'openai-compatible';
  }
  if (raw === 'azure-openai' || raw === 'azure') return 'azure-openai';
  return 'invalid';
}

function buildTextConfig(kind, apiKey, baseUrl, model, env, extras = {}) {
  const timeoutMs = normalizeTimeout(env.AI_REQUEST_TIMEOUT_MS);
  const { fastModel, semanticModel } = resolveModelTiers(model, env);
  const fastTimeoutMs = normalizeFastTimeout(env.AI_FAST_TIMEOUT_MS);
  const semanticTimeoutMs = normalizeText(env.AI_SEMANTIC_TIMEOUT_MS)
    ? normalizeTimeout(env.AI_SEMANTIC_TIMEOUT_MS)
    : timeoutMs;
  return {
    kind,
    apiKey,
    baseUrl,
    model,
    fastModel,
    semanticModel,
    timeoutMs,
    fastTimeoutMs,
    semanticTimeoutMs,
    ...extras
  };
}

function resolveCommunicationAiConfig(env = process.env) {
  const requested = normalizeTextProviderName(env.AI_PROVIDER);
  if (requested === 'invalid') return null;

  if (requested === 'dashscope') {
    const apiKey =
      normalizeText(env.DASHSCOPE_API_KEY) || normalizeText(env.AI_API_KEY);
    const model = normalizeText(env.AI_MODEL);
    if (!apiKey || !model) return null;
    const baseUrl = normalizeBaseUrl(
      env.DASHSCOPE_BASE_URL || env.AI_BASE_URL,
      DEFAULT_DASHSCOPE_BASE_URL,
      env
    );
    if (!baseUrl) return null;
    return buildTextConfig('dashscope-qwen', apiKey, baseUrl, model, env);
  }

  if (requested === 'volcengine') {
    const apiKey =
      normalizeText(env.VOLCENGINE_ARK_API_KEY) ||
      normalizeText(env.AI_API_KEY);
    const model = normalizeText(env.AI_MODEL);
    if (!apiKey || !model) return null;
    const baseUrl = normalizeBaseUrl(
      env.VOLCENGINE_ARK_BASE_URL || env.AI_BASE_URL,
      DEFAULT_VOLCENGINE_ARK_BASE_URL,
      env
    );
    if (!baseUrl) return null;
    return buildTextConfig('volcengine-ark', apiKey, baseUrl, model, env);
  }

  // Optional Tencent Hunyuan (OpenAI-compatible) text provider, reserved for
  // explicit switch during WeChat Mini Program "AI 生成" category review.
  // Requires dedicated HUNYUAN_API_KEY (fail-closed; never reuses other keys).
  if (requested === 'hunyuan') {
    const apiKey = normalizeText(env.HUNYUAN_API_KEY);
    if (!apiKey) return null;
    const baseUrl = normalizeBaseUrl(
      env.HUNYUAN_BASE_URL,
      DEFAULT_HUNYUAN_BASE_URL,
      env
    );
    if (!baseUrl) return null;
    const fastModel =
      normalizeText(env.HUNYUAN_FAST_MODEL) || DEFAULT_HUNYUAN_FAST_MODEL;
    const semanticModel =
      normalizeText(env.HUNYUAN_SEMANTIC_MODEL) ||
      DEFAULT_HUNYUAN_SEMANTIC_MODEL;
    return buildTextConfig(
      'tencent-hunyuan',
      apiKey,
      baseUrl,
      semanticModel,
      env,
      { fastModel, semanticModel }
    );
  }

  if (requested !== 'azure-openai') {
    const compatibleKey = normalizeText(env.AI_API_KEY);
    if (compatibleKey) {
      const baseUrl = normalizeBaseUrl(
        env.AI_BASE_URL,
        DEFAULT_AI_BASE_URL,
        env
      );
      if (!baseUrl) return null;

      const model = normalizeText(env.AI_MODEL) || DEFAULT_AI_MODEL;
      return buildTextConfig(
        'openai-compatible',
        compatibleKey,
        baseUrl,
        model,
        env
      );
    }
    if (requested === 'openai-compatible') return null;
  }

  const azureKey = normalizeText(env.AZURE_OPENAI_API_KEY);
  if (!azureKey) return null;

  const baseUrl = normalizeBaseUrl(env.AZURE_OPENAI_ENDPOINT, '', env);
  if (!baseUrl) return null;

  const model =
    normalizeText(env.AZURE_OPENAI_DEPLOYMENT) || DEFAULT_AI_MODEL;
  return buildTextConfig('azure-openai', azureKey, baseUrl, model, env, {
    apiVersion: normalizeText(env.AZURE_OPENAI_API_VERSION) || '2024-02-01'
  });
}

function createCommunicationAiProvider({
  env = process.env,
  sdk = { OpenAI, AzureOpenAI }
} = {}) {
  const config = resolveCommunicationAiConfig(env);
  if (!config) return null;

  const sharedOptions = {
    apiKey: config.apiKey,
    timeout: config.timeoutMs,
    maxRetries: 1
  };
  const client =
    config.kind === 'azure-openai'
      ? new sdk.AzureOpenAI({
          ...sharedOptions,
          endpoint: config.baseUrl,
          apiVersion: config.apiVersion,
          deployment: config.model
        })
      : new sdk.OpenAI({
          ...sharedOptions,
          baseURL: config.baseUrl
        });

  return {
    client,
    provider: config.kind,
    model: config.model,
    fastModel: config.fastModel,
    semanticModel: config.semanticModel,
    baseUrl: config.baseUrl,
    timeoutMs: config.timeoutMs,
    fastTimeoutMs: config.fastTimeoutMs,
    semanticTimeoutMs: config.semanticTimeoutMs
  };
}

module.exports = {
  DEFAULT_AI_BASE_URL,
  DEFAULT_AI_MODEL,
  DEFAULT_AI_TIMEOUT_MS,
  DEFAULT_DASHSCOPE_BASE_URL,
  DEFAULT_FAST_AI_TIMEOUT_MS,
  DEFAULT_HUNYUAN_BASE_URL,
  DEFAULT_HUNYUAN_FAST_MODEL,
  DEFAULT_HUNYUAN_SEMANTIC_MODEL,
  DEFAULT_VOLCENGINE_ARK_BASE_URL,
  createCommunicationAiProvider,
  normalizeBaseUrl,
  normalizeFastTimeout,
  normalizeTimeout,
  resolveRecommendRequestOptions,
  resolveResegmentRequestOptions,
  resolveSentenceRequestOptions,
  resolveCommunicationAiConfig
};
