'use strict';

const MAX_RECOMMEND_CANDIDATES = 120;
const MAX_RECOMMEND_LIMIT = 12;
const DEFAULT_RECOMMEND_LIMIT = 6;
const MAX_TILE_ID_LENGTH = 64;
const MAX_TILE_LABEL_LENGTH = 24;
const MAX_TILE_ROLE_LENGTH = 24;
const UNSAFE_ID_CHARS_RE = /[\u0000-\u001f\u007f]/;
const INVISIBLE_FORMAT_CHARS_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD]/g;
const UNSAFE_URI_RE = /(?:data:[a-z0-9.+-]+\/[a-z0-9.+-]+|https?:\/\/|blob:|wxfile:\/\/)/i;

function sliceCodePoints(text, maxLength) {
  const chars = Array.from(String(text || ''));
  return chars.length <= maxLength ? chars.join('') : chars.slice(0, maxLength).join('');
}

function hasVisibleText(text) {
  return Boolean(String(text || '').replace(INVISIBLE_FORMAT_CHARS_RE, '').trim());
}

function normalizeExcludedTileIds(values) {
  const excluded = new Set();
  if (!values) return excluded;
  const list =
    values instanceof Set
      ? Array.from(values)
      : Array.isArray(values)
        ? values
        : [];
  list.forEach(entry => {
    const id = typeof entry === 'string' ? entry.trim() : '';
    if (
      id &&
      hasVisibleText(id) &&
      Array.from(id).length <= MAX_TILE_ID_LENGTH &&
      !UNSAFE_ID_CHARS_RE.test(id) &&
      !UNSAFE_URI_RE.test(id)
    ) {
      excluded.add(id);
    }
  });
  return excluded;
}

function normalizeCandidateTiles(values, options = {}) {
  const candidates = [];
  const allowedIds = new Set();
  const excludedIds = normalizeExcludedTileIds(
    options && options.excludeTileIds
  );

  (Array.isArray(values) ? values : []).forEach(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
    const rawId = typeof entry.id === 'string' ? entry.id : '';
    const id = rawId.trim();
    const rawLabel = typeof entry.label === 'string' ? entry.label : '';
    const label = sliceCodePoints(
      rawLabel.trim().replace(/\s+/g, ' '),
      MAX_TILE_LABEL_LENGTH
    );
    const rawRole = typeof entry.role === 'string' ? entry.role : '';
    const role = sliceCodePoints(
      rawRole.trim().replace(/\s+/g, ' '),
      MAX_TILE_ROLE_LENGTH
    );

    if (
      !id ||
      !hasVisibleText(id) ||
      Array.from(id).length > MAX_TILE_ID_LENGTH ||
      UNSAFE_ID_CHARS_RE.test(rawId) ||
      UNSAFE_URI_RE.test(id) ||
      !label ||
      !hasVisibleText(label) ||
      UNSAFE_ID_CHARS_RE.test(rawLabel) ||
      UNSAFE_URI_RE.test(rawLabel) ||
      excludedIds.has(id) ||
      allowedIds.has(id) ||
      candidates.length >= MAX_RECOMMEND_CANDIDATES
    ) {
      return;
    }

    allowedIds.add(id);
    candidates.push(role && !UNSAFE_ID_CHARS_RE.test(rawRole) ? { id, label, role } : { id, label });
  });

  return { candidates, allowedIds };
}

function normalizeRecommendLimit(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_RECOMMEND_LIMIT;
  return Math.max(1, Math.min(MAX_RECOMMEND_LIMIT, Math.round(parsed)));
}

function parseRecommendedTileIds(content) {
  const raw = String(content || '').trim();
  if (!raw) return { valid: false, rawIds: [] };
  const fenced = raw.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  let parsed;
  try {
    parsed = JSON.parse(fenced ? fenced[1] : raw);
  } catch (_) {
    return { valid: false, rawIds: [] };
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    !Array.isArray(parsed.tileIds)
  ) {
    return { valid: false, rawIds: [] };
  }
  return { valid: true, rawIds: parsed.tileIds };
}

function filterWhitelistedTileIds(
  rawIds,
  allowedIds,
  limit = DEFAULT_RECOMMEND_LIMIT,
  options = {}
) {
  const maxItems = normalizeRecommendLimit(limit);
  const allowedSet = allowedIds instanceof Set ? allowedIds : new Set(allowedIds);
  const excludedIds = normalizeExcludedTileIds(
    options && options.excludeTileIds
  );
  const tileIds = [];
  const seen = new Set();
  let rejectedCount = 0;

  (Array.isArray(rawIds) ? rawIds : []).forEach(item => {
    if (
      typeof item !== 'string' ||
      excludedIds.has(item) ||
      !allowedSet.has(item)
    ) {
      rejectedCount += 1;
      return;
    }
    if (seen.has(item)) return;
    seen.add(item);
    if (tileIds.length < maxItems) tileIds.push(item);
  });

  return { tileIds, rejectedCount };
}

module.exports = {
  DEFAULT_RECOMMEND_LIMIT,
  MAX_RECOMMEND_CANDIDATES,
  MAX_RECOMMEND_LIMIT,
  MAX_TILE_ID_LENGTH,
  MAX_TILE_LABEL_LENGTH,
  MAX_TILE_ROLE_LENGTH,
  filterWhitelistedTileIds,
  normalizeCandidateTiles,
  normalizeRecommendLimit,
  parseRecommendedTileIds
};
