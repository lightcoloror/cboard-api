'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { RateLimiterMemory, RateLimiterMongo } = require('rate-limiter-flexible');
const {
  hashRateLimitIdentity,
  isLimiterRejection
} = require('./authRequestRateLimit');

const ALLOWED_FIELDS = Object.freeze([
  'appVersion',
  'channel',
  'route',
  'errorName',
  'errorCode',
  'message',
  'stack',
  'platform',
  'timestamp'
]);
const ALLOWED_CHANNELS = Object.freeze(['web', 'weapp', 'beta']);
const MAX_PAYLOAD_BYTES = 8 * 1024;
const MAX_APP_VERSION_LENGTH = 48;
const STRICT_APP_VERSION_RE = /^[0-9A-Za-z._-]{1,48}$/;
const MAX_ROUTE_LENGTH = 160;
const MAX_ERROR_NAME_LENGTH = 80;
const MAX_ERROR_CODE_LENGTH = 64;
const MAX_MESSAGE_LENGTH = 200;
const MAX_PLATFORM_LENGTH = 64;
const MAX_STACK_LINES = 10;
const MAX_STACK_SCAN_LINES = 60;
const MAX_STACK_FRAME_LENGTH = 120;

const DEFAULT_RATE_LIMIT_POINTS = 30;
const DEFAULT_RATE_LIMIT_DURATION_SEC = 60;
const DEFAULT_MAX_ENTRIES_PER_DAY = 2000;
const DEFAULT_MAX_BYTES_PER_DAY = 2 * 1024 * 1024;
const DEFAULT_MAX_RETAINED_DAYS = 7;

const MAX_PAST_SKEW_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

const DAILY_FILE_PREFIX = 'client-errors-';
const DAILY_FILE_SUFFIX = '.jsonl';
const DAILY_FILE_RE = /^client-errors-(\d{4}-\d{2}-\d{2})\.jsonl$/;

function boundedInteger(value, fallback, minimum, maximum) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum
    ? parsed
    : fallback;
}

function truncateCodePoints(text, maxLength) {
  const chars = Array.from(String(text || ''));
  return chars.length <= maxLength ? chars.join('') : chars.slice(0, maxLength).join('');
}

function stripControlChars(text) {
  return String(text || '').replace(/[\u0000-\u001f\u007f]/g, ' ');
}

function utcDayKey(date = new Date()) {
  const value = date instanceof Date ? date : new Date(date);
  return value.toISOString().slice(0, 10);
}

function createValidationError(message, code = 'INVALID_CLIENT_ERROR_PAYLOAD', status = 400) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  return error;
}

function sanitizeSensitiveText(
  rawValue,
  {
    maxLength = MAX_MESSAGE_LENGTH,
    stripLongChinese = true,
    stripChinese = true
  } = {}
) {
  let text = stripControlChars(rawValue);
  if (!text.trim()) return '';

  // 1) Embedded data URLs / photos / base64 payloads
  text = text.replace(
    /data:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[a-z0-9.+-]+=[^;,\s]+)*;base64,[A-Za-z0-9+/=_-]+/gi,
    '[redacted-media]'
  );

  // 2) Authorization / Bearer / JWT / API keys / key=value secrets
  text = text.replace(/\bauthorization\s*[:=]\s*(?:bearer\s+)?[^\s,;]+/gi, '[redacted-auth]');
  text = text.replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, '[redacted-auth]');
  text = text.replace(
    /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\b/g,
    '[redacted-token]'
  );
  text = text.replace(
    /\b(?:access_?token|refresh_?token|id_?token|auth_?token|token|secret|password|passwd|pwd|api_?key|x-api-key|cookie|session_?id)\s*[:=]\s*["']?[^\s"'&,;]+["']?/gi,
    '[redacted-secret]'
  );
  text = text.replace(
    /\b(?:sk|pk|ak|ghp|gho|ghu|ghs|xox[baprs]|AKID|AIza)[A-Za-z0-9_-]{12,}\b/g,
    '[redacted-key]'
  );

  // 3) Emails
  text = text.replace(
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    '[redacted-email]'
  );

  // 4) Chinese ID card numbers (18-digit and 15-digit)
  text = text.replace(
    /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g,
    '[redacted-id]'
  );
  text = text.replace(
    /(?<!\d)[1-9]\d{5}\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}(?!\d)/g,
    '[redacted-id]'
  );

  // 5) Mobile & landline phone numbers
  text = text.replace(
    /(?<!\d)(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)/g,
    '[redacted-phone]'
  );
  text = text.replace(
    /(?<!\d)(?:\+\d{1,3}[- ]?)?\d{3,4}[- ]\d{3,4}[- ]\d{3,4}(?!\d)/g,
    '[redacted-phone]'
  );

  // 6) Name placeholders and labeled personal names
  text = text.replace(/⟦P\d+⟧/g, '[redacted-name]');
  text = text.replace(/\[P\d+\]/g, '[redacted-name]');
  text = text.replace(
    /(?:姓名|患者|病人|家属|联系人|用户名|昵称|收件人|name|patient|caregiver)\s*[:：=]\s*[^\s,;，。！？]{1,24}/gi,
    '[redacted-name]'
  );

  // 7) Standalone base64 blobs
  text = text.replace(
    /(?<![A-Za-z0-9/_.-])[A-Za-z0-9+/]{32,}={0,2}(?![A-Za-z0-9/_.-])/g,
    '[redacted-blob]'
  );

  // 8) Long Chinese sentences (>= 8 Han characters) that may contain AAC dialogue or card speech
  if (stripLongChinese) {
    text = text.replace(
      /[\u4e00-\u9fff][\u4e00-\u9fff0-9\s，。！？、；：“”‘’（）()—…·,.!?-]{6,}[\u4e00-\u9fff。！？!?]?/g,
      match => {
        const hanCount = (match.match(/[\u4e00-\u9fff]/g) || []).length;
        return hanCount >= 8 ? '[redacted-text]' : match;
      }
    );
  }

  // 9) Any remaining short CJK / mixed CJK-English fragments
  if (stripChinese) {
    text = text.replace(/[\u3400-\u4dbf\u4e00-\u9fff]+/g, '[redacted-cjk]');
  }

  text = text.replace(/\s+/g, ' ').trim();
  return truncateCodePoints(text, maxLength);
}

function sanitizeRoute(rawRoute) {
  const cleaned = stripControlChars(rawRoute).trim();
  if (!cleaned) return '';

  let pathname = cleaned;
  // Strip scheme + authority when a full URL is submitted
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(pathname)) {
    try {
      pathname = new URL(pathname).pathname || '/';
    } catch (_) {
      pathname = pathname.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '');
    }
  }
  // Always strip hash and query fragments
  pathname = pathname.split('#')[0].split('?')[0].trim();
  if (!pathname) return '';

  // Redact any sensitive path segments (emails, phones, IDs, long tokens/UUIDs)
  const segments = pathname
    .replace(/\\+/g, '/')
    .split('/')
    .map(segment => {
      if (!segment) return '';
      if (
        /@/.test(segment) ||
        /^(?:\+?86)?1[3-9]\d{9}$/.test(segment) ||
        /^[1-9]\d{14}(?:\d{2}[\dXx])?$/.test(segment) ||
        /^eyJ[A-Za-z0-9_-]{6,}\./.test(segment) ||
        /^[a-f0-9]{24,}$/i.test(segment) ||
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment) ||
        segment.length > 48
      ) {
        return '[redacted]';
      }
      if (/[\u3400-\u4dbf\u4e00-\u9fff]/.test(segment)) {
        return '[redacted]';
      }
      return segment.replace(/[^A-Za-z0-9._~:@-]/g, '');
    });

  const normalized = segments.join('/').replace(/\/{2,}/g, '/');
  return truncateCodePoints(normalized, MAX_ROUTE_LENGTH);
}

function sanitizeStack(rawStack) {
  if (typeof rawStack !== 'string' || !rawStack.trim()) return '';
  const lines = rawStack.split(/\r?\n/).slice(0, MAX_STACK_SCAN_LINES);
  const frames = [];

  for (const rawLine of lines) {
    if (frames.length >= MAX_STACK_LINES) break;
    const line = stripControlChars(rawLine)
      .replace(/\\+/g, '/')
      .trim()
      .slice(0, 512);
    if (!line) continue;

    // Strip query strings and hashes before extracting basename:line[:col]
    const withoutQuery = line
      .replace(/[?#][^\s)]*?(?=:\d{1,7}(?::\d{1,7})?(?:[)\s]|$))/g, '')
      .replace(/[?#][^\s)]*/g, '');
    const match = withoutQuery.match(
      /([^\s()]+?\.(?:js|mjs|cjs|ts|tsx|jsx|vue|wxs|html|wasm)):(\d{1,7})(?::(\d{1,7}))?/i
    );
    if (!match) continue;

    let filePath = match[1];
    const lineNumber = match[2];
    const colNumber = match[3];

    // Strip URL origin (including file:/// and bare origin with no path)
    filePath = filePath
      .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*(?:\/|$)/i, '')
      .replace(/^[A-Za-z]:/, '');

    // Strip all local/parent directories; keep sanitized ASCII basename only
    const parts = filePath
      .split('/')
      .filter(Boolean)
      .filter(part => part !== '.' && part !== '..');
    if (!parts.length) continue;

    const rawBase = parts[parts.length - 1];
    const safeBase = rawBase
      .replace(/%[0-9A-Fa-f]{2}/g, '')
      .replace(/[^A-Za-z0-9._-]/g, '')
      .replace(/\.{2,}/g, '.');
    if (!safeBase || !/^[A-Za-z0-9_-]/.test(safeBase)) continue;
    const stem = safeBase.replace(
      /\.(?:js|mjs|cjs|ts|tsx|jsx|vue|wxs|html|wasm)$/i,
      ''
    );
    if (!stem || !/[A-Za-z0-9]/.test(stem)) continue;

    const frame = colNumber
      ? `${safeBase}:${lineNumber}:${colNumber}`
      : `${safeBase}:${lineNumber}`;
    frames.push(truncateCodePoints(frame, MAX_STACK_FRAME_LENGTH));
  }

  return frames.join('\n');
}

function sanitizeAppVersion(rawValue) {
  if (typeof rawValue !== 'string' || /[\u0000-\u001f\u007f]/.test(rawValue)) {
    return 'unknown';
  }
  const cleaned = rawValue.trim();
  if (!cleaned || !STRICT_APP_VERSION_RE.test(cleaned)) return 'unknown';
  return cleaned;
}

function sanitizePlatform(rawValue) {
  const redacted = sanitizeSensitiveText(rawValue, {
    maxLength: MAX_PLATFORM_LENGTH,
    stripLongChinese: true
  });
  if (!redacted) return '';
  return truncateCodePoints(
    redacted.replace(/[^A-Za-z0-9._ /()[\]-]/g, '').replace(/\s+/g, ' ').trim(),
    MAX_PLATFORM_LENGTH
  );
}

function sanitizeTimestamp(rawValue, nowDate) {
  const fallback = nowDate.toISOString();
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return fallback;
  }
  let parsedMs = NaN;
  if (typeof rawValue === 'number' && Number.isFinite(rawValue)) {
    parsedMs = rawValue < 1e12 ? rawValue * 1000 : rawValue;
  } else if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (/^\d{10,13}$/.test(trimmed)) {
      const numeric = Number(trimmed);
      parsedMs = trimmed.length <= 10 ? numeric * 1000 : numeric;
    } else {
      parsedMs = Date.parse(trimmed);
    }
  } else {
    throw createValidationError('timestamp must be an ISO string or epoch timestamp');
  }

  if (!Number.isFinite(parsedMs)) {
    return fallback;
  }
  const nowMs = nowDate.getTime();
  if (parsedMs < nowMs - MAX_PAST_SKEW_MS || parsedMs > nowMs + MAX_FUTURE_SKEW_MS) {
    return fallback;
  }
  return new Date(parsedMs).toISOString();
}

function assertOptionalString(body, field, { allowFiniteNumber = false } = {}) {
  if (!Object.prototype.hasOwnProperty.call(body, field)) return undefined;
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  if (allowFiniteNumber && typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  throw createValidationError(`${field} must be a string`);
}

function normalizeClientErrorReport(rawBody, { now = () => new Date() } = {}) {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw createValidationError('Client error payload must be a JSON object');
  }
  const proto = Object.getPrototypeOf(rawBody);
  if (proto !== null && proto !== Object.prototype) {
    throw createValidationError('Client error payload must be a plain JSON object');
  }

  const rawChannel = assertOptionalString(rawBody, 'channel');
  const channel = String(rawChannel || '').trim().toLowerCase();
  if (!ALLOWED_CHANNELS.includes(channel)) {
    throw createValidationError('channel must be one of web, weapp, or beta');
  }

  const rawAppVersion = assertOptionalString(rawBody, 'appVersion');
  const rawRoute = assertOptionalString(rawBody, 'route');
  const rawErrorName = assertOptionalString(rawBody, 'errorName');
  const rawErrorCode = assertOptionalString(rawBody, 'errorCode', {
    allowFiniteNumber: true
  });
  const rawMessage = assertOptionalString(rawBody, 'message');
  const rawStack = assertOptionalString(rawBody, 'stack');
  const rawPlatform = assertOptionalString(rawBody, 'platform');
  const rawTimestamp = Object.prototype.hasOwnProperty.call(rawBody, 'timestamp')
    ? rawBody.timestamp
    : undefined;

  const nowDate = now();
  const appVersion =
    rawAppVersion !== undefined ? sanitizeAppVersion(rawAppVersion) : 'unknown';
  const route = rawRoute ? sanitizeRoute(rawRoute) : '';
  const errorName = rawErrorName
    ? sanitizeSensitiveText(rawErrorName, {
        maxLength: MAX_ERROR_NAME_LENGTH,
        stripLongChinese: true
      })
    : '';
  const errorCode = rawErrorCode
    ? sanitizeSensitiveText(rawErrorCode, {
        maxLength: MAX_ERROR_CODE_LENGTH,
        stripLongChinese: true
      })
    : '';
  const message = rawMessage
    ? sanitizeSensitiveText(rawMessage, {
        maxLength: MAX_MESSAGE_LENGTH,
        stripLongChinese: true
      })
    : '';
  const stack = rawStack ? sanitizeStack(rawStack) : '';
  const platform = rawPlatform ? sanitizePlatform(rawPlatform) : '';
  const timestamp = sanitizeTimestamp(rawTimestamp, nowDate);

  if (!errorName && !errorCode && !message) {
    throw createValidationError(
      'At least one of errorName, errorCode, or message is required'
    );
  }

  return {
    id: crypto.randomBytes(8).toString('hex'),
    receivedAt: nowDate.toISOString(),
    appVersion,
    channel,
    route,
    errorName,
    errorCode,
    message,
    stack,
    platform,
    timestamp
  };
}

function resolveClientErrorConfig(env = process.env, environment = process.env.NODE_ENV) {
  const normalizedEnv = String(environment || env.NODE_ENV || '').trim().toLowerCase();
  const isTest = normalizedEnv === 'test';
  const configuredDir = String(env.CLIENT_ERROR_LOG_DIR || '').trim();
  return Object.freeze({
    isTest,
    rateLimitPoints: boundedInteger(
      env.CLIENT_ERROR_REPORT_RATE_LIMIT_POINTS,
      DEFAULT_RATE_LIMIT_POINTS,
      1,
      10000
    ),
    rateLimitDurationSec: boundedInteger(
      env.CLIENT_ERROR_REPORT_RATE_LIMIT_DURATION_SEC,
      DEFAULT_RATE_LIMIT_DURATION_SEC,
      1,
      86400
    ),
    maxEntriesPerDay: boundedInteger(
      env.CLIENT_ERROR_MAX_ENTRIES_PER_DAY,
      DEFAULT_MAX_ENTRIES_PER_DAY,
      1,
      100000
    ),
    maxBytesPerDay: boundedInteger(
      env.CLIENT_ERROR_MAX_BYTES_PER_DAY,
      DEFAULT_MAX_BYTES_PER_DAY,
      1024,
      50 * 1024 * 1024
    ),
    maxRetainedDays: boundedInteger(
      env.CLIENT_ERROR_MAX_RETAINED_DAYS,
      DEFAULT_MAX_RETAINED_DAYS,
      1,
      30
    ),
    logDir: isTest
      ? ''
      : configuredDir || path.join(os.tmpdir(), 'cboard-api-client-errors')
  });
}

function createClientErrorSink({
  mode,
  dir = '',
  maxEntriesPerDay = DEFAULT_MAX_ENTRIES_PER_DAY,
  maxBytesPerDay = DEFAULT_MAX_BYTES_PER_DAY,
  maxRetainedDays = DEFAULT_MAX_RETAINED_DAYS,
  now = () => new Date()
} = {}) {
  const effectiveMode = mode || (dir ? 'file' : 'memory');
  const resolvedDir = dir ? path.resolve(String(dir)) : '';

  let activeDay = utcDayKey(now());
  let entries = [];
  let bytesToday = 0;
  let countToday = 0;
  let droppedToday = 0;
  let prunedForDay = null;

  function pruneOldDailyFiles(today) {
    if (effectiveMode !== 'file' || !resolvedDir) return;
    if (prunedForDay === today) return;
    prunedForDay = today;
    try {
      if (!fs.existsSync(resolvedDir)) return;
      const files = fs
        .readdirSync(resolvedDir)
        .filter(name => DAILY_FILE_RE.test(name))
        .sort();
      if (files.length <= maxRetainedDays) return;
      const toRemove = files.slice(0, files.length - maxRetainedDays);
      for (const name of toRemove) {
        try {
          fs.unlinkSync(path.join(resolvedDir, name));
        } catch (_) {
          // Best-effort retention cleanup.
        }
      }
    } catch (_) {
      // Never leak filesystem details.
    }
  }

  function syncFileCountersForDay(day) {
    if (effectiveMode !== 'file' || !resolvedDir) return;
    const filePath = path.join(resolvedDir, `${DAILY_FILE_PREFIX}${day}${DAILY_FILE_SUFFIX}`);
    try {
      if (!fs.existsSync(filePath)) {
        bytesToday = 0;
        countToday = 0;
        return;
      }
      const stat = fs.lstatSync(filePath);
      if (!stat.isFile()) {
        bytesToday = 0;
        countToday = 0;
        return;
      }
      bytesToday = stat.size;
      if (stat.size <= maxBytesPerDay * 2) {
        const content = fs.readFileSync(filePath, 'utf8');
        countToday = content ? content.split('\n').filter(Boolean).length : 0;
      } else {
        countToday = maxEntriesPerDay;
      }
    } catch (_) {
      bytesToday = 0;
      countToday = 0;
    }
  }

  function rollDayIfNeeded() {
    const today = utcDayKey(now());
    if (today !== activeDay) {
      activeDay = today;
      entries = [];
      bytesToday = 0;
      countToday = 0;
      droppedToday = 0;
      prunedForDay = null;
      if (effectiveMode === 'file') {
        syncFileCountersForDay(today);
      }
    }
  }

  if (effectiveMode === 'file') {
    syncFileCountersForDay(activeDay);
  }

  return {
    mode: effectiveMode,
    write(record) {
      rollDayIfNeeded();
      const line = `${JSON.stringify(record)}\n`;
      const lineBytes = Buffer.byteLength(line, 'utf8');

      if (effectiveMode === 'memory') {
        if (lineBytes > maxBytesPerDay) {
          droppedToday += 1;
          return { stored: false, reason: 'daily_cap_reached' };
        }
        entries.push({ record, line, bytes: lineBytes });
        bytesToday += lineBytes;
        countToday += 1;
        while (
          entries.length > maxEntriesPerDay ||
          (bytesToday > maxBytesPerDay && entries.length > 1)
        ) {
          const evicted = entries.shift();
          bytesToday = Math.max(0, bytesToday - evicted.bytes);
        }
        return { stored: true, day: activeDay };
      }

      const filePath = path.join(
        resolvedDir,
        `${DAILY_FILE_PREFIX}${activeDay}${DAILY_FILE_SUFFIX}`
      );
      let diskBytes = 0;
      try {
        const stat = fs.lstatSync(filePath);
        if (!stat.isFile()) {
          droppedToday += 1;
          return { stored: false, reason: 'sink_unavailable', day: activeDay };
        }
        diskBytes = stat.size;
      } catch (error) {
        if (!error || error.code !== 'ENOENT') {
          droppedToday += 1;
          return { stored: false, reason: 'sink_unavailable', day: activeDay };
        }
      }

      const effectiveBytes = Math.max(bytesToday, diskBytes);
      if (
        countToday >= maxEntriesPerDay ||
        diskBytes >= maxBytesPerDay ||
        effectiveBytes + lineBytes > maxBytesPerDay
      ) {
        bytesToday = effectiveBytes;
        droppedToday += 1;
        return { stored: false, reason: 'daily_cap_reached', day: activeDay };
      }

      try {
        fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
        fs.appendFileSync(filePath, line, { encoding: 'utf8', mode: 0o600 });
        bytesToday = effectiveBytes + lineBytes;
        countToday += 1;
        pruneOldDailyFiles(activeDay);
        return { stored: true, day: activeDay, filePath };
      } catch (_) {
        droppedToday += 1;
        return { stored: false, reason: 'sink_unavailable', day: activeDay };
      }
    },
    getEntries() {
      rollDayIfNeeded();
      if (effectiveMode === 'memory') {
        return entries.map(item => ({ ...item.record }));
      }
      const filePath = path.join(
        resolvedDir,
        `${DAILY_FILE_PREFIX}${activeDay}${DAILY_FILE_SUFFIX}`
      );
      try {
        if (!fs.existsSync(filePath)) return [];
        return fs
          .readFileSync(filePath, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map(line => JSON.parse(line));
      } catch (_) {
        return [];
      }
    },
    getStats() {
      rollDayIfNeeded();
      return {
        mode: effectiveMode,
        day: activeDay,
        entries: effectiveMode === 'memory' ? entries.length : countToday,
        bytes: bytesToday,
        dropped: droppedToday
      };
    },
    clear() {
      activeDay = utcDayKey(now());
      entries = [];
      bytesToday = 0;
      countToday = 0;
      droppedToday = 0;
      prunedForDay = null;
    }
  };
}

function createClientErrorRateLimiter({
  storeClient,
  config,
  RateLimiterClass
} = {}) {
  const memoryLimiter = new RateLimiterMemory({
    keyPrefix: 'client_error_ip_mem',
    points: config.rateLimitPoints,
    duration: config.rateLimitDurationSec
  });

  if (RateLimiterClass) {
    return new RateLimiterClass({
      storeClient,
      keyPrefix: 'client_error_ip',
      tableName: 'clientErrorIpLimits',
      points: config.rateLimitPoints,
      duration: config.rateLimitDurationSec
    });
  }

  const canUseMongo =
    !config.isTest &&
    storeClient &&
    [1, 2].includes(Number(storeClient.readyState));
  if (!canUseMongo) {
    return memoryLimiter;
  }

  return new RateLimiterMongo({
    storeClient,
    keyPrefix: 'client_error_ip',
    tableName: 'clientErrorIpLimits',
    points: config.rateLimitPoints,
    duration: config.rateLimitDurationSec,
    insuranceLimiter: memoryLimiter
  });
}

function createClientErrorHandler(options = {}) {
  const config =
    options.config ||
    resolveClientErrorConfig(options.env, options.environment);
  const now = options.now || (() => new Date());
  const sink =
    options.sink ||
    createClientErrorSink({
      mode: config.isTest ? 'memory' : 'file',
      dir: config.isTest ? '' : config.logDir,
      maxEntriesPerDay: config.maxEntriesPerDay,
      maxBytesPerDay: config.maxBytesPerDay,
      maxRetainedDays: config.maxRetainedDays,
      now
    });
  let limiter = options.limiter || null;

  function getLimiter() {
    if (!limiter) {
      limiter = createClientErrorRateLimiter({
        storeClient: options.storeClient,
        config,
        RateLimiterClass: options.RateLimiterClass
      });
    }
    return limiter;
  }

  async function handleReportClientError(req, res) {
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');

    const contentType =
      typeof req.get === 'function'
        ? req.get('Content-Type')
        : req.headers && (req.headers['content-type'] || req.headers['Content-Type']);
    if (contentType && typeof req.is === 'function' && !req.is('application/json')) {
      return res.status(415).json({
        error: {
          code: 'JSON_REQUIRED',
          message: 'Content-Type must be application/json'
        }
      });
    }

    const declaredLength = Number(
      typeof req.get === 'function'
        ? req.get('Content-Length')
        : req.headers && (req.headers['content-length'] || req.headers['Content-Length'])
    );
    if (Number.isFinite(declaredLength) && declaredLength > MAX_PAYLOAD_BYTES) {
      return res.status(413).json({
        error: {
          code: 'CLIENT_ERROR_PAYLOAD_TOO_LARGE',
          message: 'Client error payload exceeds 8 KB limit'
        }
      });
    }

    const rawBytes =
      typeof req.rawBodyBytes === 'number'
        ? req.rawBodyBytes
        : req.body !== undefined
          ? Buffer.byteLength(JSON.stringify(req.body), 'utf8')
          : 0;
    if (rawBytes > MAX_PAYLOAD_BYTES) {
      return res.status(413).json({
        error: {
          code: 'CLIENT_ERROR_PAYLOAD_TOO_LARGE',
          message: 'Client error payload exceeds 8 KB limit'
        }
      });
    }

    const ipKey = hashRateLimitIdentity(
      `client_error_ip:${String((req && req.ip) || 'unknown')}`
    );
    try {
      await getLimiter().consume(ipKey, 1);
    } catch (error) {
      if (isLimiterRejection(error)) {
        const retryAfter = Math.max(
          1,
          Math.ceil(Number(error.msBeforeNext) / 1000)
        );
        res.set('Retry-After', String(retryAfter));
        res.set('X-RateLimit-Scope', 'client-error-ip');
        return res.status(429).json({
          error: {
            code: 'CLIENT_ERROR_RATE_LIMITED',
            message: 'Too many client error reports, please retry later'
          }
        });
      }
      return res.status(503).json({
        error: {
          code: 'CLIENT_ERROR_RATE_LIMIT_UNAVAILABLE',
          message: 'Client error intake is temporarily unavailable'
        }
      });
    }

    let sanitized;
    try {
      sanitized = normalizeClientErrorReport(req && req.body, { now });
    } catch (error) {
      return res.status(error.status || 400).json({
        error: {
          code: error.code || 'INVALID_CLIENT_ERROR_PAYLOAD',
          message: error.message || 'Invalid client error payload'
        }
      });
    }

    sink.write(sanitized);

    return res.status(202).json({
      accepted: true,
      id: sanitized.id,
      receivedAt: sanitized.receivedAt
    });
  }

  handleReportClientError.sink = sink;
  handleReportClientError.config = config;
  handleReportClientError.reset = () => {
    sink.clear();
    limiter = options.limiter || null;
  };
  return handleReportClientError;
}

function createClientErrorsRouter(options = {}) {
  const router = express.Router();
  const handler = createClientErrorHandler(options);

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    next();
  });

  router.use(
    express.json({
      limit: `${MAX_PAYLOAD_BYTES}b`,
      strict: true,
      verify(req, _res, buf) {
        req.rawBodyBytes = buf ? buf.length : 0;
      }
    })
  );

  router.post('/', handler);

  router.use((error, _req, res, _next) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    if (error && (error.type === 'entity.too.large' || error.status === 413)) {
      return res.status(413).json({
        error: {
          code: 'CLIENT_ERROR_PAYLOAD_TOO_LARGE',
          message: 'Client error payload exceeds 8 KB limit'
        }
      });
    }
    return res.status(400).json({
      error: {
        code: 'INVALID_CLIENT_ERROR_PAYLOAD',
        message: 'Invalid client error payload'
      }
    });
  });

  router.handler = handler;
  router.sink = handler.sink;
  return router;
}

module.exports = {
  ALLOWED_CHANNELS,
  ALLOWED_FIELDS,
  DEFAULT_MAX_BYTES_PER_DAY,
  DEFAULT_MAX_ENTRIES_PER_DAY,
  DEFAULT_MAX_RETAINED_DAYS,
  DEFAULT_RATE_LIMIT_DURATION_SEC,
  DEFAULT_RATE_LIMIT_POINTS,
  MAX_APP_VERSION_LENGTH,
  MAX_MESSAGE_LENGTH,
  MAX_PAYLOAD_BYTES,
  MAX_STACK_LINES,
  STRICT_APP_VERSION_RE,
  createClientErrorHandler,
  createClientErrorRateLimiter,
  createClientErrorSink,
  createClientErrorsRouter,
  normalizeClientErrorReport,
  resolveClientErrorConfig,
  sanitizeAppVersion,
  sanitizePlatform,
  sanitizeRoute,
  sanitizeSensitiveText,
  sanitizeStack
};
