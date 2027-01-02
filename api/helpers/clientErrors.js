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
const FILE_LOCK_TIMEOUT_MS = 1500;
const FILE_LOCK_STALE_MS = 10000;
const SYNC_WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));

const NAME_PROSE_STOPWORDS = new Set([
  'failed',
  'error',
  'timeout',
  'timed',
  'not',
  'found',
  'is',
  'was',
  'were',
  'are',
  'has',
  'had',
  'have',
  'cannot',
  'could',
  'did',
  'does',
  'thrown',
  'occurred',
  'rejected',
  'aborted',
  'missing',
  'invalid',
  'null',
  'undefined',
  'at',
  'in',
  'on',
  'for',
  'from',
  'with',
  'to',
  'of',
  'by',
  'and',
  'or',
  'the',
  'when',
  'while'
]);

const TECHNICAL_TITLE_CASE_WORDS = new Set([
  'Abort',
  'Access',
  'Action',
  'After',
  'Agent',
  'Android',
  'Api',
  'Archive',
  'Array',
  'Asset',
  'Audio',
  'Auth',
  'Backup',
  'Bad',
  'Board',
  'Body',
  'Boolean',
  'Build',
  'Bundle',
  'Cache',
  'Cannot',
  'Canvas',
  'Card',
  'Care',
  'Channel',
  'Check',
  'Chrome',
  'Chunk',
  'Client',
  'Code',
  'Component',
  'Config',
  'Conflict',
  'Connection',
  'Content',
  'Context',
  'Cors',
  'Crash',
  'Data',
  'Database',
  'Debug',
  'Denied',
  'Deploy',
  'Device',
  'Disk',
  'Dispatch',
  'Document',
  'Download',
  'Edge',
  'Element',
  'Empty',
  'Error',
  'Event',
  'Exceeded',
  'Exception',
  'Export',
  'Express',
  'Failed',
  'Fatal',
  'Fetch',
  'Field',
  'File',
  'Firefox',
  'Font',
  'Forbidden',
  'Found',
  'Frame',
  'Function',
  'Gateway',
  'Google',
  'Header',
  'Health',
  'Hook',
  'Http',
  'Illegal',
  'Image',
  'Import',
  'Indexed',
  'Info',
  'Internal',
  'Invalid',
  'Key',
  'Layout',
  'Legacy',
  'Limit',
  'Linux',
  'Local',
  'Log',
  'Malformed',
  'Many',
  'Media',
  'Memory',
  'Method',
  'Mismatch',
  'Missing',
  'Mock',
  'Model',
  'Module',
  'Mongo',
  'Native',
  'Network',
  'Node',
  'Not',
  'Null',
  'Number',
  'Object',
  'Option',
  'Overflow',
  'Page',
  'Param',
  'Path',
  'Payload',
  'Platform',
  'Play',
  'Probe',
  'Process',
  'Profile',
  'Promise',
  'Provider',
  'Proxy',
  'Query',
  'Quota',
  'Range',
  'Rate',
  'React',
  'Read',
  'Redis',
  'Redux',
  'Reference',
  'Rejection',
  'Release',
  'Render',
  'Request',
  'Response',
  'Restore',
  'Route',
  'Safari',
  'Sample',
  'Schema',
  'Screen',
  'Script',
  'Server',
  'Service',
  'Session',
  'Setting',
  'Socket',
  'Speech',
  'Stack',
  'State',
  'Status',
  'Storage',
  'Store',
  'String',
  'Style',
  'Swagger',
  'Sync',
  'Syntax',
  'Synthesis',
  'System',
  'Test',
  'Tile',
  'Timeout',
  'Token',
  'Too',
  'Trace',
  'Type',
  'Unauthorized',
  'Unavailable',
  'Undefined',
  'Unexpected',
  'Unhandled',
  'Unknown',
  'Upload',
  'User',
  'Validation',
  'Value',
  'Version',
  'View',
  'Voice',
  'Warn',
  'Web',
  'Window',
  'Windows',
  'Worker'
]);

function sleepSync(ms) {
  Atomics.wait(SYNC_WAIT_ARRAY, 0, 0, Math.max(1, ms));
}

function unlinkSyncQuiet(filePath) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.unlinkSync(filePath);
      return;
    } catch (error) {
      if (!error || error.code === 'ENOENT') return;
      if (error.code === 'EPERM' || error.code === 'EBUSY') {
        sleepSync(2 * (attempt + 1));
        continue;
      }
      return;
    }
  }
}

function acquireFileLockSync(lockPath) {
  const deadline = Date.now() + FILE_LOCK_TIMEOUT_MS;
  let attempt = 0;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeSync(fd, `${process.pid}\n`);
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (error) {
      if (!error || error.code !== 'EEXIST') {
        return false;
      }
      try {
        const stat = fs.lstatSync(lockPath);
        if (Date.now() - stat.mtimeMs > FILE_LOCK_STALE_MS) {
          unlinkSyncQuiet(lockPath);
          continue;
        }
      } catch (_) {
        // Lock was released concurrently; retry immediately.
        continue;
      }
      if (Date.now() >= deadline) {
        return false;
      }
      attempt += 1;
      sleepSync(Math.min(12, 2 + attempt));
    }
  }
}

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

  // 1) Embedded data URLs / blob URLs / photos / base64 payloads
  text = text.replace(
    /data:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[a-z0-9.+-]+=[^;,\s]+)*;base64,[A-Za-z0-9+/=_-]+/gi,
    '[redacted-media]'
  );
  text = text.replace(/\bblob:[^\s"'<>()[\]{}]+/gi, '[redacted-media]');

  // 1b) Strip URL query strings, hashes, credentials, and sensitive/percent-encoded path segments
  text = text.replace(/\bhttps?:\/\/[^\s"'<>()[\]{}]+/gi, rawUrl => {
    const withoutQueryHash = rawUrl.split('#')[0].split('?')[0];
    try {
      const parsed = new URL(withoutQueryHash);
      const safePath = sanitizeRoute(parsed.pathname || '/');
      return `${parsed.protocol}//${parsed.host}${safePath || '/'}`;
    } catch (_) {
      return withoutQueryHash.replace(/%[0-9A-Fa-f]{2}/g, '');
    }
  });

  // 1c) Strip query strings, hashes, and sensitive/percent-encoded segments from embedded relative routes
  text = text.replace(
    /(?<=^|[\s=:'"(\[,;])(?:\/[^\s"'<>()[\]{},;]*|[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._~:%-]+)+)(?:[?#][^\s"'<>()[\]{},;]*)?/g,
    rawRelPath => {
      if (!/[?#]|%[0-9A-Fa-f]{2}/.test(rawRelPath)) {
        return rawRelPath;
      }
      const sanitized = sanitizeRoute(rawRelPath);
      return sanitized || '/';
    }
  );
  // 1d) Defense-in-depth: redact any residual percent-encoded multi-byte UTF-8 sequences
  text = text.replace(/(?:%[89A-Fa-f][0-9A-Fa-f](?:%[0-9A-Fa-f]{2})+)+/g, '[redacted-encoded]');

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

  // 4) Chinese ID card numbers (contiguous or segmented 18-digit with trailing X/x, and 15-digit legacy)
  text = text.replace(
    /(?<!\d)[1-9]\d{5}(?:[- \u00A0]+)?(?:19|20)\d{2}(?:[- \u00A0]+)?(?:0[1-9]|1[0-2])(?:[- \u00A0]+)?(?:0[1-9]|[12]\d|3[01])(?:[- \u00A0]+)?\d{3}[\dXx](?![\dA-Za-z])/g,
    '[redacted-id]'
  );
  text = text.replace(
    /(?<!\d)[1-9]\d{5}(?:[- \u00A0]+)?\d{2}(?:[- \u00A0]+)?(?:0[1-9]|1[0-2])(?:[- \u00A0]+)?(?:0[1-9]|[12]\d|3[01])(?:[- \u00A0]+)?\d{3}(?!\d)/g,
    '[redacted-id]'
  );

  // 4b) Medical record / inpatient / outpatient numbers (MRN, 病历号, 住院号, 门诊号)
  text = text.replace(
    /(?:病历号|病歷號|住院号|住院號|门诊号|門診號|就诊号|就診號|医疗号|醫療號|病例号|病例號|mrn|medical[_\s-]*record(?:[_\s-]*(?:no|num|number|id))?|chart[_\s-]*(?:no|num|number|id)|patient[_\s-]*id)\s*[:：=#]?\s*[A-Za-z0-9][A-Za-z0-9._-]{2,31}/gi,
    '[redacted-mrn]'
  );
  text = text.replace(
    /\b(?:MRN|HOSP|ZY|BL|MZ|PT|PAT)[-_]?[A-Za-z0-9]{4,24}\b/gi,
    match => (/\d{3,}/.test(match) ? '[redacted-mrn]' : match)
  );

  // 4c) Ward / bed / room numbers (e.g. 302床, 302号床, 12病床, 508病房, 床号:302, bed 302)
  text = text.replace(
    /(?:病房|病区|病區|床号|床號|房号|房號|病床)\s*[:：=#]?\s*(?=[A-Za-z0-9._-]*\d)[A-Za-z0-9][A-Za-z0-9._-]{0,16}(?:号|號)?(?:床|病床|病房|室)?/g,
    '[redacted-ward]'
  );
  text = text.replace(
    /\b(?:ward|bed)(?:[_\s-]*(?:no|num|number|id))?\s*[:=#]?\s*(?=[A-Za-z0-9._-]*\d)[A-Za-z0-9][A-Za-z0-9._-]{0,10}\b/gi,
    '[redacted-ward]'
  );
  text = text.replace(
    /(?<![A-Za-z0-9])(?:[A-Za-z]{1,4}[- ]?)?\d{1,4}(?:号|號)?(?:床|病床|病房|室)/g,
    '[redacted-ward]'
  );

  // 5) Mobile & landline phone numbers (contiguous, 2-part, or 3-part separated)
  text = text.replace(
    /(?<!\d)(?:\+?86[- ]?)?1[3-9]\d(?:[- ]?\d){8}(?!\d)/g,
    '[redacted-phone]'
  );
  text = text.replace(
    /(?<!\d)(?:\+\d{1,3}[- ]?)?\d{3,4}[- ]\d{3,4}[- ]\d{3,4}(?!\d)/g,
    '[redacted-phone]'
  );
  text = text.replace(
    /(?<!\d)(?:\+?86[- ]?)?0\d{2,3}[- ]\d{7,8}(?!\d)/g,
    '[redacted-phone]'
  );

  // 6) Name placeholders and labeled / parenthesized / unlabeled personal names
  text = text.replace(/⟦P\d+⟧/g, '[redacted-name]');
  text = text.replace(/\[P\d+\]/g, '[redacted-name]');
  text = text.replace(
    /(?:姓名|患者|病人|家属|联系人|用户名|昵称|收件人|name|patient|caregiver|guardian|contact|recipient)\s*[:：=]\s*([^\s,;，。！？()[\]{}]{1,24}(?:\s+[^\s,;，。！？()[\]{}]{1,24}){0,2})/gi,
    (_match, captured) => {
      const parts = String(captured || '').split(/\s+/).filter(Boolean);
      if (parts.length <= 1) return '[redacted-name]';
      const firstIsLatin = /^[A-Za-z][A-Za-z'’.-]*$/.test(parts[0]);
      if (!firstIsLatin) {
        return `[redacted-name] ${parts.slice(1).join(' ')}`;
      }
      const firstIsLower = /^[a-z][a-z'’.-]*$/.test(parts[0]);
      let consumeEnd = 1;
      for (let i = 1; i < parts.length; i += 1) {
        const token = parts[i];
        const isTitleOrUpperName = /^[A-Z][A-Za-z'’.-]{0,23}$/.test(token);
        const isLowerName =
          firstIsLower &&
          /^[a-z][a-z'’.-]{1,23}$/.test(token) &&
          !NAME_PROSE_STOPWORDS.has(token.toLowerCase());
        if (isTitleOrUpperName || isLowerName) {
          consumeEnd = i + 1;
        } else {
          break;
        }
      }
      const trailing = parts.slice(consumeEnd);
      return trailing.length ? `[redacted-name] ${trailing.join(' ')}` : '[redacted-name]';
    }
  );
  // 6b) Parenthesized English personal names, e.g. 患者陈明 (Leo Li), 家属郑桂兰(Chloe Doe)
  text = text.replace(
    /([(\（])\s*(?:(?:Dr|Mr|Mrs|Ms)\.?\s+)?([A-Z][a-z'’-]{1,18})(?:\s+([A-Z][a-z'’-]{1,18}))(?:\s+([A-Z][a-z'’-]{1,18}))?\s*([)\）])/g,
    (match, open, first, second, third, close) => {
      const tokens = [first, second, third].filter(Boolean);
      if (tokens.every(tok => TECHNICAL_TITLE_CASE_WORDS.has(tok))) {
        return match;
      }
      return `${open}[redacted-name]${close}`;
    }
  );
  text = text.replace(
    /(?<=[\u3400-\u9fff]\s*)([(\（])\s*([A-Z][a-z'’-]{1,18})\s*([)\）])/g,
    (match, open, token, close) =>
      TECHNICAL_TITLE_CASE_WORDS.has(token) ? match : `${open}[redacted-name]${close}`
  );
  // 6c) Unlabeled TitleCase English name pairs (excluding technical terms)
  text = text.replace(
    /\b([A-Z][a-z]{1,18})\s+([A-Z][a-z]{1,18})(?:\s+([A-Z][a-z]{1,18}))?\b/g,
    (match, first, second, third) => {
      const tokens = [first, second, third].filter(Boolean);
      if (tokens.some(tok => TECHNICAL_TITLE_CASE_WORDS.has(tok))) {
        return match;
      }
      return '[redacted-name]';
    }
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

  // Redact any sensitive path segments (emails, phones, IDs, MRNs, percent-encoded UTF-8/CJK, long tokens/UUIDs)
  const segments = pathname
    .replace(/\\+/g, '/')
    .split('/')
    .map(segment => {
      if (!segment) return '';
      if (/%[89A-Fa-f][0-9A-Fa-f]/.test(segment)) {
        return '[redacted]';
      }
      let decoded = segment;
      if (/%[0-9A-Fa-f]{2}/.test(segment)) {
        try {
          decoded = decodeURIComponent(segment);
        } catch (_) {
          return '[redacted]';
        }
      }
      for (const candidate of [segment, decoded]) {
        const compactIdCandidate = candidate.replace(/[- \u00A0]+/g, '');
        if (
          /@/.test(candidate) ||
          /^(?:\+?86[- ]?)?1[3-9]\d(?:[- ]?\d){8}$/.test(candidate) ||
          /^[1-9]\d{14}(?:\d{2}[\dXx])?$/.test(compactIdCandidate) ||
          /^(?:MRN|HOSP|ZY|BL|MZ|PT|PAT)[-_]?[A-Za-z0-9]{4,24}$/i.test(candidate) && /\d{3,}/.test(candidate) ||
          /^(?:[A-Za-z]{1,4}[- ]?)?\d{1,4}(?:号|號)?(?:床|病床|病房|室)$/.test(candidate) ||
          /^eyJ[A-Za-z0-9_-]{6,}\./.test(candidate) ||
          /^[a-f0-9]{24,}$/i.test(candidate) ||
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidate) ||
          /[^\x20-\x7e]/.test(candidate) ||
          /[\u3400-\u4dbf\u4e00-\u9fff]/.test(candidate) ||
          candidate.length > 48
        ) {
          return '[redacted]';
        }
      }
      const stripped = segment
        .replace(/%[0-9A-Fa-f]{2}/g, '')
        .replace(/[^A-Za-z0-9._~:@-]/g, '');
      return stripped || '[redacted]';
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
      const lockPath = path.join(
        resolvedDir,
        `.${DAILY_FILE_PREFIX}${activeDay}.lock`
      );

      try {
        fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
      } catch (_) {
        droppedToday += 1;
        return { stored: false, reason: 'sink_unavailable', day: activeDay };
      }

      if (!acquireFileLockSync(lockPath)) {
        droppedToday += 1;
        return { stored: false, reason: 'sink_unavailable', day: activeDay };
      }

      try {
        let diskBytes = 0;
        let fileExists = false;
        try {
          const stat = fs.lstatSync(filePath);
          if (!stat.isFile()) {
            droppedToday += 1;
            return { stored: false, reason: 'sink_unavailable', day: activeDay };
          }
          diskBytes = stat.size;
          fileExists = true;
        } catch (error) {
          if (!error || error.code !== 'ENOENT') {
            droppedToday += 1;
            return { stored: false, reason: 'sink_unavailable', day: activeDay };
          }
        }

        if (diskBytes !== bytesToday) {
          bytesToday = diskBytes;
          if (!fileExists || diskBytes === 0) {
            countToday = 0;
          } else if (diskBytes <= maxBytesPerDay * 2) {
            const content = fs.readFileSync(filePath, 'utf8');
            countToday = content ? content.split('\n').filter(Boolean).length : 0;
          } else {
            countToday = maxEntriesPerDay;
          }
        }

        if (
          countToday >= maxEntriesPerDay ||
          diskBytes >= maxBytesPerDay ||
          diskBytes + lineBytes > maxBytesPerDay
        ) {
          bytesToday = diskBytes;
          droppedToday += 1;
          return { stored: false, reason: 'daily_cap_reached', day: activeDay };
        }

        fs.appendFileSync(filePath, line, { encoding: 'utf8', mode: 0o600 });
        bytesToday = diskBytes + lineBytes;
        countToday += 1;
        pruneOldDailyFiles(activeDay);
        return { stored: true, day: activeDay, filePath };
      } catch (_) {
        droppedToday += 1;
        return { stored: false, reason: 'sink_unavailable', day: activeDay };
      } finally {
        unlinkSyncQuiet(lockPath);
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
