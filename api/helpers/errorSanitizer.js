'use strict';

const SAFE_ERROR_SYMBOL = Symbol.for('cboard.safeClientError');
const SAFE_CODE_PATTERN = /^[A-Z0-9_]{1,80}$/;

const SENSITIVE_PATTERNS = [
  // Authorization headers & common API key / secret formats
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/i,
  /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}/,
  /\b(?:AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|AKID[0-9A-Za-z]{16,}|gh[pousr]_[A-Za-z0-9]{16,})/,
  /\b(?:api[_-]?key|x-api-key|access[_-]?token|secret[_-]?key|client[_-]?secret|password|passwd|signature|sig|accountkey|sharedaccesssignature)\s*[:=]\s*[^\s,;'"&]+/i,
  // Connection strings
  /\b(?:mongodb(?:\+srv)?|redis|rediss|postgres(?:ql)?|mysql|amqp|amqps):\/\/[^\s'"]+/i,
  // Internal / private URLs or IP literals
  /https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|192\.168(?:\.\d{1,3}){2}|169\.254(?:\.\d{1,3}){2}|\[::1\]|\[f[cd][0-9a-f:]+\])/i,
  /\b(?:127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|192\.168(?:\.\d{1,3}){2}|169\.254\.169\.254)\b/,
  // Stack frames & local filesystem paths
  /\n\s+at\s+\S+/,
  /(?:^|[\s(])(?:[A-Za-z]:\\|\/(?:Users|home|app|srv|var|etc|opt|usr)\/)[^\s)]+/,
  // Low-level network/driver error leaks
  /\b(?:ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|ECONNRESET|EAI_AGAIN|MongoServerError|MongoNetworkError|MongooseServerSelectionError)\b/
];

function markSafeClientError(error) {
  if (error && typeof error === 'object') {
    error[SAFE_ERROR_SYMBOL] = true;
  }
  return error;
}

function isSafeClientError(error) {
  return Boolean(error && typeof error === 'object' && error[SAFE_ERROR_SYMBOL] === true);
}

function createSafeHttpError(message, status, code, extras = {}) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  if (extras && typeof extras === 'object') {
    Object.assign(error, extras);
  }
  return markSafeClientError(error);
}

function containsSensitiveDetails(value) {
  const text = String(value || '');
  if (!text) return false;
  return SENSITIVE_PATTERNS.some(pattern => pattern.test(text));
}

function redactSensitiveText(value, maxLength = 200) {
  const raw = String(value || '').split(/\r?\n/)[0].trim();
  if (!raw) return '';
  let text = raw
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]')
    .replace(/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}/g, '[REDACTED_KEY]')
    .replace(/\b(?:AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|AKID[0-9A-Za-z]{16,}|gh[pousr]_[A-Za-z0-9]{16,})/g, '[REDACTED_KEY]')
    .replace(
      /\b(api[_-]?key|x-api-key|access[_-]?token|secret[_-]?key|client[_-]?secret|password|passwd|signature|sig|accountkey|sharedaccesssignature)(\s*[:=]\s*)[^\s,;'"&]+/gi,
      '$1$2[REDACTED]'
    )
    .replace(
      /\b(?:mongodb(?:\+srv)?|redis|rediss|postgres(?:ql)?|mysql|amqp|amqps):\/\/[^\s'"]+/gi,
      '[REDACTED_URI]'
    )
    .replace(
      /https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|192\.168(?:\.\d{1,3}){2}|169\.254(?:\.\d{1,3}){2}|\[::1\]|\[f[cd][0-9a-f:]+\])(?::\d+)?[^\s'"]*/gi,
      '[REDACTED_INTERNAL_URL]'
    )
    .replace(
      /\b(?:127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|192\.168(?:\.\d{1,3}){2}|169\.254\.169\.254)\b/g,
      '[REDACTED_IP]'
    )
    .replace(/(?:[A-Za-z]:\\|\/(?:Users|home|app|srv|var|etc|opt|usr)\/)[^\s)'"]+/g, '[REDACTED_PATH]');

  if (text.length > maxLength) {
    text = `${text.slice(0, maxLength - 3)}...`;
  }
  return text;
}

function sanitizeErrorCode(code, fallback) {
  return typeof code === 'string' && SAFE_CODE_PATTERN.test(code)
    ? code
    : fallback;
}

function sanitizeHttpErrorMessage(error, status, fallbackMessage) {
  const fallback = String(fallbackMessage || 'Request failed');
  const rawMessage =
    error && typeof error.message === 'string' ? error.message.trim() : '';
  if (!rawMessage) return fallback;
  if (containsSensitiveDetails(rawMessage)) return fallback;
  // For non-safe 5xx errors (or unknown error instances), never reflect arbitrary internals.
  if (status >= 500 && !isSafeClientError(error)) {
    return fallback;
  }
  // Even for 4xx, reject multiline messages (e.g. stack traces) or overly long upstream dumps.
  if (/[\r\n]/.test(rawMessage) || rawMessage.length > 240) {
    return fallback;
  }
  return rawMessage;
}

function extractRetryAfterSeconds(error, fallback = 30) {
  const direct = Number(error && error.retryAfter);
  if (Number.isFinite(direct) && direct >= 1) {
    return Math.min(300, Math.ceil(direct));
  }
  const headers =
    (error && error.headers) ||
    (error && error.response && error.response.headers) ||
    null;
  let headerValue = null;
  if (headers) {
    if (typeof headers.get === 'function') {
      headerValue = headers.get('retry-after');
    } else {
      headerValue = headers['retry-after'] || headers['Retry-After'];
    }
  }
  const parsed = Number(headerValue);
  if (Number.isFinite(parsed) && parsed >= 1) {
    return Math.min(300, Math.ceil(parsed));
  }
  return fallback;
}

function mapUpstreamAiError(error, defaultMessage = 'Communication AI request failed') {
  if (isSafeClientError(error)) return error;

  const status = Number(
    (error && error.status) ||
      (error && error.statusCode) ||
      (error && error.response && error.response.status)
  );
  const detail = [
    error && error.name,
    error && error.code,
    error && error.type,
    error && error.message
  ]
    .filter(Boolean)
    .join(' ');

  if (status === 429) {
    return createSafeHttpError(
      'Communication AI rate limit reached',
      429,
      'AI_UPSTREAM_RATE_LIMITED',
      { retryAfter: extractRetryAfterSeconds(error, 30) }
    );
  }
  if (status === 504 || /abort|timeout|timed out|ECONNABORTED|ETIMEDOUT/i.test(detail)) {
    return createSafeHttpError(
      'Communication AI request timed out',
      504,
      'AI_UPSTREAM_TIMEOUT'
    );
  }
  if (status === 503) {
    return createSafeHttpError(
      'Communication AI service is temporarily unavailable',
      503,
      'AI_UPSTREAM_UNAVAILABLE'
    );
  }
  if (status === 500) {
    return createSafeHttpError(defaultMessage, 500, 'AI_UPSTREAM_FAILED');
  }
  // Never reflect upstream 401/403 (bad server credentials) or arbitrary 4xx/5xx messages
  return createSafeHttpError(defaultMessage, 502, 'AI_UPSTREAM_FAILED');
}

function sanitizeLogError(error) {
  if (!error || typeof error !== 'object') {
    return redactSensitiveText(error) || 'Unknown error';
  }
  const parts = [];
  if (error.name && /^[A-Za-z0-9_.-]{1,64}$/.test(String(error.name))) {
    parts.push(String(error.name));
  }
  const code = sanitizeErrorCode(error.code, '');
  if (code) parts.push(`code=${code}`);
  const status = Number(error.status || error.statusCode || (error.response && error.response.status));
  if (Number.isInteger(status) && status >= 100 && status <= 599) {
    parts.push(`status=${status}`);
  }
  const msg = redactSensitiveText(error.message, 160);
  if (msg) parts.push(msg);
  return parts.join(' ') || 'Error';
}

module.exports = {
  SAFE_ERROR_SYMBOL,
  containsSensitiveDetails,
  createSafeHttpError,
  extractRetryAfterSeconds,
  isSafeClientError,
  mapUpstreamAiError,
  markSafeClientError,
  redactSensitiveText,
  sanitizeErrorCode,
  sanitizeHttpErrorMessage,
  sanitizeLogError
};
