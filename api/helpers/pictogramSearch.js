'use strict';

const crypto = require('crypto');
const axios = require('axios');
const { URL } = require('url');
const {
  getEnglishFallback,
  getReviewedArasaacIds
} = require('./pictogramLexicon');
const {
  normalizePublicPictogramAttribution
} = require('./pictogramAttribution');
const { normalizePublicPictogramImage } = require('./pictogramImage');
const { createGlobalSymbolsProvider } = require('./globalSymbols');
const { buildArasaacSemanticFields, buildPictogramSemantics, rankPictogramCandidates, getSemanticCandidateQueries, assessPictogramCandidate } = require('./pictogramSemantics');

const {
  assertPictogramDigest, createAssetSourceRegistry, createPictogramAssetIdentity, normalizePerceptualHash
} = require('./pictogramAssetIdentity');
const { assessCompositionRelease } = require('./compositionReleaseGate');
const {
  defaultSafeAgents,
  isRedirectStatus,
  validateOutboundUrl
} = require('./outboundUrlGuard');
const { markSafeClientError } = require('./errorSanitizer');

const ARASAAC_API = 'https://api.arasaac.org/v1';
const ARASAAC_STATIC = 'https://static.arasaac.org/pictograms';
const OPENSYMBOLS_API = 'https://www.opensymbols.org';
const OPENSYMBOLS_ALLOWED_REPOS = new Set(['arasaac', 'mulberry', 'sclera']);
const OPENSYMBOLS_IMAGE_HOST_SUFFIXES = [
  'opensymbols.org',
  'cloudfront.net',
  'amazonaws.com'
];
const OPENSYMBOLS_SIGNATURE_LENGTH = 32;
const MAX_OPENSYMBOLS_TOKEN_LENGTH = 4096;
const REQUEST_TIMEOUT_MS = 8000;
const MAX_QUERY_TOKENS = 12;
const MAX_TOKEN_LENGTH = 24;
const MAX_PICTOGRAM_CANDIDATES_PER_TOKEN = 4;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const DEFAULT_SEARCH_CACHE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_NEGATIVE_CACHE_TTL_MS = 15 * 1000;
const DEFAULT_MAX_SEARCH_CACHE_ENTRIES = 256;
const SKIP_TOKENS = new Set([
  '，',
  '。',
  '！',
  '？',
  ',',
  '.',
  '!',
  '?',
  '、',
  '的',
  '了',
  '吗',
  '呢',
  '啊',
  '呀'
]);

function createHttpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return markSafeClientError(error);
}

function normalizeToken(value) {
  if (typeof value !== 'string') return null;

  const token = value
    .trim()
    .replace(/^[\s,，。？！!?、]+|[\s,，。？！!?、]+$/g, '');

  if (!token || token.length > MAX_TOKEN_LENGTH || SKIP_TOKENS.has(token)) {
    return null;
  }

  return token;
}

function normalizeTokens(tokens) {
  const result = [];
  const seen = new Set();

  for (const value of Array.isArray(tokens) ? tokens : []) {
    const token = normalizeToken(value);
    if (!token || seen.has(token)) continue;

    seen.add(token);
    result.push(token);
    if (result.length >= MAX_QUERY_TOKENS) break;
  }

  return result;
}

function normalizeArasaacQuery(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function normalizePositiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

function stableId(provider, originalId, token) {
  const hash = crypto
    .createHash('sha1')
    .update(`${provider}:${originalId}:${token}`)
    .digest('hex')
    .slice(0, 12);
  return `runtime_${provider}_${hash}`;
}

function buildArasaacPictogram(token, query, locale, id, item = {}) {
  const semanticFields = buildArasaacSemanticFields(token, query, locale, id, item);
  return {
    id: stableId('arasaac', String(id), token),
    imageUrl: `/pictograms/arasaac/${id}/image`,
    ...semanticFields,
    categoryId: 'daily',
    categoryIds: ['daily'],
    synonyms: [],
    source: {
      provider: 'arasaac',
      originalId: String(id),
      name: 'ARASAAC',
      license: 'CC BY-NC-SA 4.0',
      licenseUrl: 'https://creativecommons.org/licenses/by-nc-sa/4.0/',
      author: 'Sergio Palao',
      authorUrl: 'https://arasaac.org/',
      sourceUrl: `https://arasaac.org/pictograms/${id}`,
      repoKey: 'arasaac'
    },
    usageCount: 0,
    lastUsedAt: Date.now()
  };
}

function normalizeOpenSymbolsImageUrl(value) {
  const parsed = validateOutboundUrl(value, {
    allowHttp: false,
    disallowPort: true,
    allowedHostSuffixes: OPENSYMBOLS_IMAGE_HOST_SUFFIXES
  });
  return parsed ? parsed.toString() : null;
}

function encodeBase64Url(value) {
  return Buffer.from(value, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function decodeBase64Url(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padding = (4 - (base64.length % 4)) % 4;
  return Buffer.from(base64 + '='.repeat(padding), 'base64').toString('utf8');
}

function createOpenSymbolsImageToken(imageUrl, secret) {
  const normalizedUrl = normalizeOpenSymbolsImageUrl(imageUrl);
  if (!normalizedUrl || !secret) return null;

  const payload = encodeBase64Url(normalizedUrl);
  const signature = crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('hex')
    .slice(0, OPENSYMBOLS_SIGNATURE_LENGTH);
  return `${payload}.${signature}`;
}

function readOpenSymbolsImageToken(value, secret) {
  const token = String(value || '').trim();
  const match = token.match(/^([A-Za-z0-9_-]+)\.([a-f0-9]{32})$/);
  if (!secret || !match || token.length > MAX_OPENSYMBOLS_TOKEN_LENGTH) {
    return null;
  }

  const expected = crypto
    .createHmac('sha256', secret)
    .update(match[1])
    .digest('hex')
    .slice(0, OPENSYMBOLS_SIGNATURE_LENGTH);
  const actualBuffer = Buffer.from(match[2], 'utf8');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  if (
    actualBuffer.length !== expectedBuffer.length ||
    !crypto.timingSafeEqual(actualBuffer, expectedBuffer)
  ) {
    return null;
  }

  try {
    return normalizeOpenSymbolsImageUrl(decodeBase64Url(match[1]));
  } catch (error) {
    return null;
  }
}

function resolveOpenSymbolsSourceUrl(item) {
  const detailsUrl = String(item.details_url || '').trim();
  if (detailsUrl.startsWith('/')) return `${OPENSYMBOLS_API}${detailsUrl}`;
  if (/^https?:\/\//i.test(detailsUrl)) return detailsUrl;

  const sourceUrl = String(item.source_url || '').trim();
  return /^https?:\/\//i.test(sourceUrl) ? sourceUrl : OPENSYMBOLS_API;
}

function buildOpenSymbolsPictogram(
  token,
  query,
  locale,
  item,
  opensymbolsSecret
) {
  const originalId = String(item.symbol_key || item.id || '').trim();
  const repoKey = String(item.repo_key || '').trim();
  const license = String(item.license || '').trim();
  const remoteImageUrl = normalizeOpenSymbolsImageUrl(item.image_url);
  const imageToken = createOpenSymbolsImageToken(
    remoteImageUrl,
    opensymbolsSecret
  );
  if (
    !originalId ||
    !OPENSYMBOLS_ALLOWED_REPOS.has(repoKey) ||
    !license ||
    !imageToken
  ) {
    return null;
  }

  return {
    id: stableId('opensymbols', originalId, token),
    imageUrl: `/pictograms/opensymbols/${imageToken}/image`,
    label: String(item.name || '').trim() || `图片 #${originalId}`,
    semantics: buildPictogramSemantics({
      token, query, locale, provider: 'opensymbols', originalId,
      sourceLabels: [item.name]
    }),
    labels: {
      zh: locale === 'zh' && item.name ? [item.name] : [],
      en: locale === 'en' && item.name ? [item.name] : []
    },
    categoryId: 'daily',
    categoryIds: ['daily'],
    synonyms: [],
    source: {
      provider: 'opensymbols',
      originalId,
      name: `OpenSymbols / ${repoKey}`,
      license,
      licenseUrl: item.license_url || null,
      author: item.author || null,
      authorUrl: item.author_url || null,
      sourceUrl: resolveOpenSymbolsSourceUrl(item),
      repoKey
    },
    usageCount: 0,
    lastUsedAt: Date.now()
  };
}

async function boundedAttempt(action, timeoutMs) {
  const controller = new AbortController();
  let timeout;
  try {
    return await Promise.race([
      new Promise(resolve => {
        timeout = setTimeout(() => {
          controller.abort();
          resolve(null);
        }, timeoutMs);
      }),
      Promise.resolve().then(() => action(controller.signal)).catch(() => null)
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

function createPictogramSearch(options = {}) {
  const assetSources = options.assetSources || createAssetSourceRegistry({ storage: options.assetBaselineStorage });
  const reviewAsset = options.reviewAsset;
  const approvedTemplates = options.approvedTemplates || [];
  const imageBudget = normalizePositiveInteger(options.imageBudget, 12);
  const visualBudget = Number.isInteger(options.visualBudget) && options.visualBudget >= 0
    ? options.visualBudget : 4;
  const imageTimeoutMs = normalizePositiveInteger(options.imageTimeoutMs, 1500);
  const visualTimeoutMs = normalizePositiveInteger(options.visualTimeoutMs, 1500);
  const http = (options && options.http) || axios;
  const safeTransportOptions =
    options && options.http
      ? {}
      : {
          httpAgent: defaultSafeAgents.httpAgent,
          httpsAgent: defaultSafeAgents.httpsAgent
        };
  const timeoutMs = (options && options.timeoutMs) || REQUEST_TIMEOUT_MS;
  const now =
    options && typeof options.now === 'function' ? options.now : Date.now;
  const searchCacheTtlMs = normalizePositiveInteger(
    options && options.searchCacheTtlMs,
    DEFAULT_SEARCH_CACHE_TTL_MS
  );
  const negativeCacheTtlMs = normalizePositiveInteger(
    options && options.negativeCacheTtlMs,
    DEFAULT_NEGATIVE_CACHE_TTL_MS
  );
  const maxSearchCacheEntries = normalizePositiveInteger(
    options && options.maxSearchCacheEntries,
    DEFAULT_MAX_SEARCH_CACHE_ENTRIES
  );
  const opensymbolsSecret = String(
    options &&
      Object.prototype.hasOwnProperty.call(options, 'opensymbolsSecret')
      ? options.opensymbolsSecret || ''
      : process.env.OPENSYMBOLS_SECRET || ''
  ).trim();
  const globalSymbols = createGlobalSymbolsProvider({
    ...(options && options.http ? { http: options.http } : {}),
    timeoutMs,
    now,
    apiKey:
      options &&
      Object.prototype.hasOwnProperty.call(options, 'globalSymbolsApiKey')
        ? options.globalSymbolsApiKey
        : undefined,
    proxySecret:
      options &&
      Object.prototype.hasOwnProperty.call(options, 'globalSymbolsProxySecret')
        ? options.globalSymbolsProxySecret
        : undefined,
    apiV2: options && options.globalSymbolsApiV2,
    apiV1: options && options.globalSymbolsApiV1,
    allowLegacyRuntime: options && options.globalSymbolsAllowLegacyRuntime,
    cacheTtlMs: searchCacheTtlMs,
    negativeCacheTtlMs,
    maxCacheEntries: maxSearchCacheEntries
  });
  let opensymbolsAccessToken = null;
  let opensymbolsAccessTokenPromise = null;
  const searchCache = new Map();
  const inFlightSearches = new Map();
  const inFlightImages = new Map();

  function readCachedSearch(token) {
    const cached = searchCache.get(token);
    if (!cached) return { hit: false, pictograms: [] };
    if (cached.expiresAt <= now()) {
      searchCache.delete(token);
      return { hit: false, pictograms: [] };
    }

    searchCache.delete(token);
    searchCache.set(token, cached);
    return { hit: true, pictograms: cached.pictograms };
  }

  function cacheSearch(token, pictograms) {
    searchCache.delete(token);
    searchCache.set(token, {
      pictograms,
      expiresAt:
        now() + (pictograms.length ? searchCacheTtlMs : negativeCacheTtlMs)
    });
    while (searchCache.size > maxSearchCacheEntries) {
      searchCache.delete(searchCache.keys().next().value);
    }
  }

  async function requestArasaac(token, query, locale, reportFailure) {
    const normalizedQuery = normalizeArasaacQuery(query);
    if (!normalizedQuery) return [];
    const reviewedIds = locale === 'zh' ? getReviewedArasaacIds(token) : [];

    // Reuse cboard-ai-engine's ranked-search strategy, while preserving the
    // broader legacy endpoint as a compatibility fallback. Reviewed IDs come
    // from PicInterpreter's caregiver-verified evaluation set and stay first.
    for (const endpoint of ['bestsearch', 'search']) {
      const url = `${ARASAAC_API}/pictograms/${locale}/${endpoint}/${encodeURIComponent(
        normalizedQuery
      )}`;

      try {
        const response = await http.get(url, {
          timeout: timeoutMs,
          maxRedirects: 0,
          ...safeTransportOptions,
          headers: { Accept: 'application/json' }
        });
        const items = response && response.data;
        if (!Array.isArray(items) && reportFailure) reportFailure();
        if (!Array.isArray(items) || items.length === 0) {
          if (reviewedIds.length) break;
          continue;
        }

        const seen = new Set();
        const candidates = rankPictogramCandidates(token, reviewedIds
          .concat(items.map(item => Number(item && (item._id || item.id))))
          .filter(id => {
            if (!Number.isInteger(id) || id <= 0 || seen.has(id)) return false;
            seen.add(id);
            return true;
          })
          .map(id => buildArasaacPictogram(token, normalizedQuery, locale, id,
            items.find(item => Number(item && (item._id || item.id)) === id) || {})),
          { limit: MAX_PICTOGRAM_CANDIDATES_PER_TOKEN });
        if (candidates.length) return candidates;
      } catch (error) {
        if (reportFailure && error.response?.status !== 404) reportFailure();
        if (reviewedIds.length) break;
        // Continue to the broad endpoint, then the existing language fallback.
      }
    }

    return rankPictogramCandidates(token, reviewedIds.map(id =>
      buildArasaacPictogram(token, normalizedQuery, locale, id)
    ), { limit: MAX_PICTOGRAM_CANDIDATES_PER_TOKEN });
  }

  async function getOpenSymbolsAccessToken(rejectedAccessToken = null) {
    if (!opensymbolsSecret) return null;
    if (opensymbolsAccessTokenPromise) {
      return opensymbolsAccessTokenPromise;
    }
    if (opensymbolsAccessToken && !rejectedAccessToken) {
      return opensymbolsAccessToken;
    }
    if (
      rejectedAccessToken &&
      opensymbolsAccessToken &&
      opensymbolsAccessToken !== rejectedAccessToken
    ) {
      return opensymbolsAccessToken;
    }
    if (opensymbolsAccessToken === rejectedAccessToken) {
      opensymbolsAccessToken = null;
    }

    const pending = Promise.resolve()
      .then(() =>
        http.post(`${OPENSYMBOLS_API}/api/v2/token`, null, {
          timeout: timeoutMs,
          maxRedirects: 0,
          ...safeTransportOptions,
          params: { secret: opensymbolsSecret },
          headers: { Accept: 'application/json' }
        })
      )
      .then(response => {
        const accessToken = String(
          response && response.data && response.data.access_token
            ? response.data.access_token
            : ''
        ).trim();
        opensymbolsAccessToken = accessToken || null;
        return opensymbolsAccessToken;
      })
      .catch(() => null)
      .finally(() => {
        if (opensymbolsAccessTokenPromise === pending) {
          opensymbolsAccessTokenPromise = null;
        }
      });
    opensymbolsAccessTokenPromise = pending;
    return pending;
  }

  async function requestOpenSymbolsItems(query, locale, accessToken) {
    const response = await http.get(`${OPENSYMBOLS_API}/api/v2/symbols`, {
      timeout: timeoutMs,
      maxRedirects: 0,
      ...safeTransportOptions,
      params: { q: query, locale, safe: 1 },
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${accessToken}`
      }
    });
    return response && response.data;
  }

  async function requestOpenSymbols(token, query, locale, strict = false) {
    let accessToken = await getOpenSymbolsAccessToken();
    if (!accessToken && strict && opensymbolsSecret) throw Error('OpenSymbols unavailable');
    if (!accessToken) return [];

    let items;
    try {
      items = await requestOpenSymbolsItems(query, locale, accessToken);
    } catch (error) {
      if (!(error && error.response && error.response.status === 401)) {
        if (strict) throw error;
        return [];
      }

      accessToken = await getOpenSymbolsAccessToken(accessToken);
      if (!accessToken && strict) throw error;
      if (!accessToken) return [];
      try {
        items = await requestOpenSymbolsItems(query, locale, accessToken);
      } catch (retryError) {
        if (strict) throw retryError;
        return [];
      }
    }

    if (!Array.isArray(items) && strict) throw Error('Invalid OpenSymbols response');
    if (!Array.isArray(items)) return [];
    const pictograms = [];
    const seen = new Set();
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const pictogram = buildOpenSymbolsPictogram(
        token,
        query,
        locale,
        item,
        opensymbolsSecret
      );
      if (!pictogram || seen.has(pictogram.id)) continue;
      seen.add(pictogram.id);
      pictograms.push(pictogram);
    }
    return rankPictogramCandidates(token, pictograms, { limit: MAX_PICTOGRAM_CANDIDATES_PER_TOKEN });
  }

  async function searchOpenSymbols(token) {
    const chineseResult = await requestOpenSymbols(token, token, 'zh');
    if (chineseResult.length) return chineseResult;

    const fallback = getEnglishFallback(token);
    if (!fallback) return [];
    return requestOpenSymbols(token, fallback, 'en');
  }

  async function requestGlobalSymbols(token, query, locale, strict = false) {
    const items = await globalSymbols.searchRuntimePictograms({
      token,
      query,
      locale,
      // A bounded retrieval pool; semantic filtering happens before the UI cap.
      limit: 20, strict
    });
    return rankPictogramCandidates(token, items.map(item => ({
      id: stableId('globalsymbols', item.originalId, token),
      imageUrl: item.imageUrl,
      label: item.label || `图片 #${item.originalId}`,
      semantics: buildPictogramSemantics({
        token, query, locale, provider: 'globalsymbols', originalId: item.originalId,
        sourceLabels: [item.label]
      }),
      labels: {
        zh: locale === 'zh' && item.label ? [item.label] : [],
        en: locale === 'en' && item.label ? [item.label] : []
      },
      categoryId: 'daily',
      categoryIds: ['daily'],
      synonyms: [],
      source: item.source,
      usageCount: 0,
      lastUsedAt: Date.now()
    })), { limit: MAX_PICTOGRAM_CANDIDATES_PER_TOKEN });
  }

  async function searchGlobalSymbols(token) {
    const chineseResult = await requestGlobalSymbols(token, token, 'zh');
    if (chineseResult.length) return chineseResult;

    const fallback = getEnglishFallback(token);
    if (!fallback) return [];
    return requestGlobalSymbols(token, fallback, 'en');
  }

  // The comparison route is opt-in; legacy clients keep their ordered fallback.
  const review = options?.reviewer === undefined
    ? require('./pictogramVisualReview').reviewer : options.reviewer;
  const comparisons = new Map();
  const { hints, prioritize } = require('./pictogramReviewHints');

  async function compareOne(token, page) {
    let complete = true;
    const failed = () => { complete = false; };
    const hint = Object.prototype.hasOwnProperty.call(hints, token) ? hints[token] : null;
    const fallback = getEnglishFallback(token) || hint;
    async function lookup(provider) {
      try {
        const items = await provider(token, token, 'zh', true);
        if (items.length || !fallback) return items;
        return await provider(token, fallback, 'en', true);
      } catch (_) { failed(); return []; }
    }
    async function arasaac() {
      const items = await requestArasaac(token, token, 'zh', failed);
      const strong = () => items.some(item => assessPictogramCandidate(token, item).tier <= 2);
      for (const q of new Set([fallback, ...getSemanticCandidateQueries(token)])) {
        if (strong()) break;
        if (q) items.push(...await requestArasaac(token, q, 'en', failed));
      }
      return prioritize(token, items);
    }
    const groups = await Promise.all([arasaac(), lookup(requestGlobalSymbols), lookup(requestOpenSymbols)]);
    // Give each provider a first slot before spending the four-image review budget.
    const pool = [];
    for (let i = 0; i < MAX_PICTOGRAM_CANDIDATES_PER_TOKEN; i++) {
      for (const group of groups) {
        const item = group[i];
        const source = item && normalizePublicPictogramAttribution(item.source);
        if (source && !/unknown|unspecified|mixed|unlicensed|未声明|未知|^n\/?a$/i.test(source.license))
          pool.push({ ...item, source });
      }
    }
    const ranked = rankPictogramCandidates(token, pool, { limit: pool.length });
    const firstFromEach = groups.map((group, index) => {
      const matches = ranked.filter(p => group.some(item => item.id === p.id));
      return index === 0 ? prioritize(token, matches)[0] : matches[0];
    }).filter(Boolean);
    const ordered = [...new Set([...firstFromEach, ...ranked])];
    const shortlist = ordered.slice(page * 4, page * 4 + 4);
    const hasMore = ordered.length > page * 4 + 4;
    const images = new Map();
    const pictures = await Promise.all(shortlist.map(async item => {
      if (!review) return item;
      try {
        const image = await loadCandidateImage(item);
        if (!image) throw new Error('Comparison asset unavailable');
        const reviewImage = item.source.provider === 'arasaac'
          ? image : await normalizePublicPictogramImage(image.buffer);
        const visualReview = await review(token, reviewImage.buffer);
        if (visualReview === 'blocked') return null;
        images.set(item.imageUrl, image);
        return { ...item, visualReview };
      } catch (_) {
        failed();
        return null;
      }
    }));
    const rankedPictures = rankPictogramCandidates(token, pictures.filter(Boolean));
    const inspected = await inspectCandidates(rankedPictures.map(pictogram => ({ token, pictogram })), images);
    return { complete, hasMore, pictures: inspected.map(({ pictogram }) => pictogram) };
  }

  async function comparePictograms(tokens, pages = []) {
    const results = [], completedTokens = [], moreTokens = [];
    const terms = normalizeTokens(tokens);
    for (const token of terms) {
      const index = tokens.findIndex(value => normalizeToken(value) === token);
      const page = [1, 2].includes(pages?.[index]) ? pages[index] : 0;
      const key = JSON.stringify([token, page]);
      let entry = comparisons.get(key);
      if (!entry || entry.until <= now()) {
        entry = { until: Infinity, request: compareOne(token, page) };
        comparisons.set(key, entry);
        if (comparisons.size > maxSearchCacheEntries) comparisons.delete(comparisons.keys().next().value);
        entry.request.then(({ complete, pictures }) => {
          const ready = complete && pictures.length && !pictures.some(p => p.visualReview === 'unchecked');
          entry.until = now() + (ready ? searchCacheTtlMs : negativeCacheTtlMs);
        }, () => { entry.until = 0; });
      }
      const { complete, pictures, hasMore } = await entry.request;
      if (complete && hasMore) moreTokens.push(token);
      else if (complete) completedTokens.push(token);
      for (const pictogram of pictures) {
        const { assetIdentity } = pictogram;
        const drift = await assetSources.hasDrift(assetIdentity.sourceRef, assetIdentity.sha256);
        const sourceAttributions = pictogram.sourceAttributions && await Promise.all(
          pictogram.sourceAttributions.map(async source => ({
            ...source, driftPendingReview: await assetSources.hasDrift(source.sourceRef, assetIdentity.sha256)
          }))
        );
        results.push({ token, pictogram: drift ? {
          ...pictogram,
          visualReview: 'unchecked',
          semantics: { ...pictogram.semantics, requiresReview: true },
          assetIdentity: { ...assetIdentity, reviewStatus: 'drift_pending_review', abstainEligibility: false },
          sourceAttributions
        } : { ...pictogram, ...(sourceAttributions ? { sourceAttributions } : {}) } });
      }
    }
    return { results, completedTokens, moreTokens };
  }

  async function searchOne(token) {
    // A partial scene (night without today, arrival without home) must not
    // prevent later providers from returning a more complete candidate.
    const pool = [];
    const collect = items => {
      pool.push(...items);
      return rankPictogramCandidates(token, pool, { limit: MAX_PICTOGRAM_CANDIDATES_PER_TOKEN });
    };
    const hasStrong = items => items.some(item => {
      const assessment = assessPictogramCandidate(token, item);
      return assessment.eligible &&
        (assessment.tier <= 2 || assessment.reason === 'source-label-match');
    });
    let ranked = collect(await requestArasaac(token, token, 'zh'));
    if (hasStrong(ranked)) return ranked;

    const fallback = getEnglishFallback(token);
    if (fallback) {
      ranked = collect(await requestArasaac(token, fallback, 'en'));
      if (hasStrong(ranked)) return ranked;
    }

    // Reuse the same source-aware candidate filter and image proxy; collect
    // audited strong and approximate choices without granting auto-adoption.
    for (const query of getSemanticCandidateQueries(token)) {
      ranked = collect(await requestArasaac(token, query, 'en'));
    }
    if (hasStrong(ranked)) return ranked;

    ranked = collect(await searchGlobalSymbols(token));
    if (hasStrong(ranked)) return ranked;

    return collect(await searchOpenSymbols(token));
  }

  async function searchOneCached(token) {
    const cached = readCachedSearch(token);
    if (cached.hit) return cached.pictograms;
    if (inFlightSearches.has(token)) {
      return inFlightSearches.get(token);
    }

    const pending = searchOne(token)
      .then(pictograms => {
        const normalized = (Array.isArray(pictograms) ? pictograms : [])
          .map(pictogram => {
            const source =
              pictogram &&
              normalizePublicPictogramAttribution(pictogram.source);
            return pictogram && source ? { ...pictogram, source } : null;
          })
          .filter(Boolean)
          .slice(0, MAX_PICTOGRAM_CANDIDATES_PER_TOKEN);
        cacheSearch(token, normalized);
        return normalized;
      })
      .finally(() => {
        if (inFlightSearches.get(token) === pending) {
          inFlightSearches.delete(token);
        }
      });
    inFlightSearches.set(token, pending);
    return pending;
  }

  async function loadCandidateBytes(pictogram, request) {
    const { provider, originalId } = pictogram.source;
    if (provider === 'arasaac') return loadArasaacImage(originalId, request);
    const token = pictogram.imageUrl.split('/')[3];
    if (provider === 'opensymbols') return loadOpenSymbolsImage(token, { ...request, raw: true });
    if (provider === 'globalsymbols') return globalSymbols.loadImage(token, { ...request, raw: true });
    return null;
  }

  function loadCandidateImage(pictogram) {
    const url = pictogram.imageUrl;
    if (inFlightImages.has(url)) return inFlightImages.get(url);
    const pending = boundedAttempt(signal => loadCandidateBytes(pictogram, { signal }), imageTimeoutMs)
      .finally(() => inFlightImages.delete(url));
    inFlightImages.set(url, pending);
    return pending;
  }

  async function inspectCandidates(results, imageLoads = new Map()) {
    // Fetch a bounded pool of original bytes before spending visual reviews.
    const byToken = new Map();
    for (const { token, pictogram } of results) {
      if (!byToken.has(token)) byToken.set(token, []);
      byToken.get(token).push(pictogram);
    }
    const byUrl = new Map();
    for (let rank = 0; rank < MAX_PICTOGRAM_CANDIDATES_PER_TOKEN; rank += 1) {
      for (const pictograms of byToken.values()) {
        const pictogram = pictograms[rank];
        if (pictogram && !byUrl.has(pictogram.imageUrl)) byUrl.set(pictogram.imageUrl, pictogram);
      }
    }
    const urls = [...byUrl.values()].filter(item => !imageLoads.has(item.imageUrl))
      .slice(0, Math.max(0, imageBudget - imageLoads.size));
    const images = await Promise.all(urls.map(loadCandidateImage));
    images.forEach((image, index) => {
      if (Buffer.isBuffer(image?.buffer) && image.buffer.length) {
        imageLoads.set(urls[index].imageUrl, image);
      }
    });

    const groups = new Map();
    const entries = results.map(({ token, pictogram }, index) => {
      const image = imageLoads.get(pictogram.imageUrl);
      const identity = createPictogramAssetIdentity(pictogram.source, image?.buffer);
      const tracked = identity.sha256 && assetSources.observe(identity.sourceRef, identity.sha256);
      const key = JSON.stringify([token, identity.sha256 || index]);
      const entry = { token, pictogram, image, identity, tracked };
      const group = groups.get(key) || [];
      group.push(entry);
      groups.set(key, group);
      return entry;
    });

    await Promise.all(entries.map(async entry => {
      entry.drift = await assetSources.hasDrift(entry.identity.sourceRef, entry.identity.sha256);
    }));

    const reviews = new Map();
    if (reviewAsset) {
      const reviewable = [...groups.entries()].filter(([, group]) =>
        group.some(entry => entry.tracked && !entry.drift)
      ).slice(0, visualBudget);
      await Promise.all(reviewable.map(async ([key, group]) => {
        const entry = group.find(item => item.tracked && !item.drift);
        if (!entry) return;
        const { token, image, identity } = entry;
        const review = await boundedAttempt(signal => reviewAsset({
          token, bytes: Buffer.from(image.buffer), contentType: image.contentType, sha256: identity.sha256, signal
        }), visualTimeoutMs);
        if (review?.sha256 === identity.sha256 && review.token === token &&
          typeof review.reviewVersion === 'string' && review.reviewVersion.trim()) {
          if (review.decision === 'approved_equivalent' && assetSources.approve &&
            !await assetSources.approve(identity.sourceRef, identity.sha256, review.reviewVersion)) {
            entry.drift = true;
            return;
          }
          reviews.set(key, review);
        }
      }));
    }

    const attributionByDigest = new Map();
    for (const { pictogram, identity, drift } of entries) {
      if (!identity.sha256) continue;
      const attributions = attributionByDigest.get(identity.sha256) || new Map();
      attributions.set(identity.sourceRef, {
        ...pictogram.source,
        sourceRef: identity.sourceRef,
        driftPendingReview: drift
      });
      attributionByDigest.set(identity.sha256, attributions);
    }

    return [...groups.entries()].map(([key, group]) => {
      const preferred = group.find(entry => entry.tracked && !entry.drift);
      const { token, pictogram, identity, drift } = preferred || group[0];
      const review = reviews.get(key);
      if (drift) {
        identity.reviewStatus = 'drift_pending_review';
      } else if (preferred && review) {
        identity.phash = normalizePerceptualHash(review.phash);
        if (review.decision === 'approved_equivalent' || review.decision === 'conflict') {
          identity.reviewStatus = review.decision;
          identity.reviewVersion = review.reviewVersion;
          identity.abstainEligibility = review.decision === 'approved_equivalent';
        }
      }
      return {
        token,
        pictogram: {
          ...pictogram,
          ...(drift && pictogram.visualReview ? { visualReview: 'unchecked' } : {}),
          ...(identity.sha256 ? {
            imageUrl: pictogram.imageUrl + '?sha256=' + identity.sha256,
            sourceAttributions: [...attributionByDigest.get(identity.sha256).values()]
          } : {}),
          semantics: {
            ...pictogram.semantics,
            requiresReview: !identity.abstainEligibility
          },
          assetIdentity: identity
        }
      };
    });
  }

  function getCompositionDecision(tokens, results) {
    const sequence = (Array.isArray(tokens) ? tokens : []).slice(0, MAX_QUERY_TOKENS)
      .filter(token => typeof token === 'string')
      .map(token => token.slice(0, MAX_TOKEN_LENGTH));
    const sourceText = sequence.join('');
    const candidates = sequence.map(normalizeToken).filter(Boolean).map(token => {
      const options = results.filter(result => result.token === token).map(result => result.pictogram);
      return options.find(card => card.assetIdentity?.abstainEligibility) || options[0];
    });
    return assessCompositionRelease({ sourceText, candidates, approvedTemplates });
  }

  async function searchRuntimePictograms(tokens) {
    const results = [];

    for (const token of normalizeTokens(tokens)) {
      const pictograms = await searchOneCached(token);
      pictograms.forEach(pictogram => results.push({ token, pictogram }));
    }

    return inspectCandidates(results);
  }

  async function loadArasaacImage(id, { signal, expectedSha256 } = {}) {
    const normalizedId = String(id || '').trim();
    if (!/^\d{1,12}$/.test(normalizedId)) {
      throw createHttpError(400, 'Invalid ARASAAC pictogram id');
    }

    const url = `${ARASAAC_STATIC}/${normalizedId}/${normalizedId}_300.png`;
    let response;

    try {
      response = await http.get(url, {
        timeout: timeoutMs,
        responseType: 'arraybuffer',
        signal,
        maxRedirects: 0,
        ...safeTransportOptions,
        maxContentLength: MAX_IMAGE_BYTES,
        maxBodyLength: MAX_IMAGE_BYTES,
        headers: { Accept: 'image/png' }
      });
    } catch (error) {
      throw createHttpError(502, 'Unable to load ARASAAC pictogram');
    }
    if (isRedirectStatus(response && response.status)) {
      throw createHttpError(502, 'Unable to load ARASAAC pictogram');
    }

    const contentType = String(
      (response.headers && response.headers['content-type']) || 'image/png'
    ).split(';')[0];
    const buffer = Buffer.isBuffer(response.data) ||
      response.data instanceof ArrayBuffer || ArrayBuffer.isView(response.data)
      ? Buffer.from(response.data) : Buffer.alloc(0);

    if (!contentType.startsWith('image/') || !buffer.length || buffer.length > MAX_IMAGE_BYTES) {
      throw createHttpError(502, 'Invalid ARASAAC pictogram response');
    }

    assertPictogramDigest(buffer, expectedSha256);
    return { buffer, contentType };
  }

  async function loadOpenSymbolsImage(token, { signal, raw = false, expectedSha256 } = {}) {
    if (!opensymbolsSecret) {
      throw createHttpError(503, 'OpenSymbols search is not configured');
    }

    const url = readOpenSymbolsImageToken(token, opensymbolsSecret);
    if (!url) {
      throw createHttpError(400, 'Invalid OpenSymbols image token');
    }

    let response;
    try {
      response = await http.get(url, {
        timeout: timeoutMs,
        responseType: 'arraybuffer',
        signal,
        maxRedirects: 0,
        ...safeTransportOptions,
        maxContentLength: MAX_IMAGE_BYTES,
        maxBodyLength: MAX_IMAGE_BYTES,
        headers: { Accept: 'image/*' }
      });
    } catch (error) {
      throw createHttpError(502, 'Unable to load OpenSymbols pictogram');
    }
    if (isRedirectStatus(response && response.status)) {
      throw createHttpError(502, 'Unable to load OpenSymbols pictogram');
    }

    const contentType = String(
      (response.headers && response.headers['content-type']) || ''
    ).split(';')[0];
    const buffer = Buffer.isBuffer(response.data) ||
      response.data instanceof ArrayBuffer || ArrayBuffer.isView(response.data)
      ? Buffer.from(response.data) : Buffer.alloc(0);
    if (
      !contentType.startsWith('image/') ||
      !buffer.length ||
      buffer.length > MAX_IMAGE_BYTES
    ) {
      throw createHttpError(502, 'Invalid OpenSymbols pictogram response');
    }

    assertPictogramDigest(buffer, expectedSha256);
    if (raw) return { buffer, contentType };
    try {
      return await normalizePublicPictogramImage(buffer);
    } catch (error) {
      throw createHttpError(502, 'Invalid OpenSymbols pictogram response');
    }
  }

  return {
    comparePictograms,
    loadArasaacImage,
    loadGlobalSymbolsImage: globalSymbols.loadImage,
    loadOpenSymbolsImage,
    searchGlobalSymbolsLabels: globalSymbols.searchLabels,
    searchRuntimePictograms,
    getCompositionDecision
  };
}

const defaultSearch = createPictogramSearch();

module.exports = {
  MAX_QUERY_TOKENS,
  MAX_TOKEN_LENGTH,
  MAX_PICTOGRAM_CANDIDATES_PER_TOKEN,
  createPictogramSearch,
  normalizeTokens,
  comparePictograms: defaultSearch.comparePictograms,
  loadArasaacImage: defaultSearch.loadArasaacImage,
  loadGlobalSymbolsImage: defaultSearch.loadGlobalSymbolsImage,
  loadOpenSymbolsImage: defaultSearch.loadOpenSymbolsImage,
  searchGlobalSymbolsLabels: defaultSearch.searchGlobalSymbolsLabels,
  getCompositionDecision: defaultSearch.getCompositionDecision,
  searchRuntimePictograms: defaultSearch.searchRuntimePictograms
};
