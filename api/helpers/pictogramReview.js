'use strict';

const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const axios = require('axios');
const manifest = require('../data/pictogramReviewAssets/manifest.json');
const { createPictogramSearch, loadArasaacImage } = require('./pictogramSearch');
const { createCuratedPictogramPack } = require('./curatedPictogramPack');
const { normalizePublicPictogramImage } = require('./pictogramImage');

const assetRoot = path.join(__dirname, '../data/pictogramReviewAssets');
const curatedPack = createCuratedPictogramPack();
const MAX_REVIEW_CANDIDATES = 4;
const SHA256 = /^[a-f0-9]{64}$/u;
const verdicts = new Set(['match', 'conflict', 'uncertain']);
const publicSearch = createPictogramSearch({
  http: {
    get(url, options) {
      return axios.get(url, { ...options, maxRedirects: 0 });
    }
  }
});

function reviewError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function boundedText(value, max) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/u.test(value)) return null;
  const normalized = value.trim();
  return normalized && Array.from(normalized).length <= max ? normalized : null;
}

function publicAssetSource(id) {
  if (typeof id !== 'string') return null;
  if (Object.prototype.hasOwnProperty.call(manifest, id)) return { kind: 'bundled', key: id.slice(1) };
  const curatedMatch = id.match(/^\/pictograms\/curated\/([a-z0-9_-]{1,64})\/image$/u);
  if (curatedMatch && id === curatedMatch[0]) return { kind: 'curated', key: curatedMatch[1] };
  const curatedStaticMatch = id.match(/^\/symbols\/curated-v1\/assets\/([a-z0-9_-]{1,64}\.(?:png|gif))$/iu);
  if (curatedStaticMatch && id === curatedStaticMatch[0]) return { kind: 'curated-static', key: curatedStaticMatch[1] };
  const pathMatch = id.match(/^\/pictograms\/(arasaac|opensymbols|globalsymbols)\/([a-zA-Z0-9_.-]{1,4096})\/image$/u);
  if (!pathMatch || id !== pathMatch[0]) return null;
  const [, kind, key] = pathMatch;
  if (kind === 'arasaac' && !/^\d{1,12}$/u.test(key)) return null;
  return { kind, key };
}

function validatePictogramReviewRequest(input) {
  const features = input?.criticalFeatures === undefined ? [] : input.criticalFeatures;
  const intent = boundedText(input?.intent, 120);
  const candidates = input?.candidates;
  if (!intent || !Array.isArray(features) || features.length > 6 || features.some(item => !boundedText(item, 64)) ||
      !Array.isArray(candidates) || !candidates.length || candidates.length > MAX_REVIEW_CANDIDATES ||
      candidates.some(item => !item || !publicAssetSource(item.id) || typeof item.sha256 !== 'string' || !SHA256.test(item.sha256)) ||
      new Set(candidates.map(item => item.id)).size !== candidates.length) {
    throw reviewError(400, 'PICTOGRAM_REVIEW_INVALID_REQUEST', 'Provide distinct public pictograms, SHA-256 digests and a bounded intent');
  }
  return {
    intent,
    criticalFeatures: features.map(feature => feature.trim()),
    candidates: candidates.map(({ id, sha256 }) => ({ id, sha256 }))
  };
}

async function loadPublicReviewAsset(source, { pack = curatedPack, entry = null } = {}) {
  switch (source.kind) {
    case 'bundled': return fs.readFile(path.join(assetRoot, source.key));
    case 'curated': return (await pack.loadImage(source.key)).buffer;
    case 'curated-static': {
      const target = entry || pack.getEntryByPackagedFile(source.key);
      if (!target) throw reviewError(422, 'PICTOGRAM_REVIEW_ASSET_UNAVAILABLE', 'A curated candidate image is unavailable');
      return (await pack.loadImage(target.slug)).buffer;
    }
    case 'arasaac': return (await loadArasaacImage(source.key)).buffer;
    case 'opensymbols': return (await publicSearch.loadOpenSymbolsImage(source.key)).buffer;
    case 'globalsymbols': return (await publicSearch.loadGlobalSymbolsImage(source.key)).buffer;
    default: throw new Error('Unknown public image source');
  }
}

async function resolvePictogramReviewRequest(input, { load, pack = curatedPack } = {}) {
  const request = validatePictogramReviewRequest(input);
  const candidates = await Promise.all(request.candidates.map(async candidate => {
    const source = publicAssetSource(candidate.id);
    if (source.kind === 'bundled' && manifest[candidate.id] !== candidate.sha256) {
      throw reviewError(422, 'PICTOGRAM_REVIEW_ASSET_MISMATCH', 'A candidate image changed before review');
    }
    let curatedEntry = null;
    if (source.kind === 'curated' || source.kind === 'curated-static') {
      curatedEntry = source.kind === 'curated'
        ? pack.getEntryBySlug(source.key)
        : pack.getEntryByPackagedFile(source.key);
      if (!curatedEntry || curatedEntry.readyForSelfHost !== true ||
          curatedEntry.classification !== 'passed_top1_exact' || !curatedEntry.auditSha256) {
        throw reviewError(422, 'PICTOGRAM_REVIEW_ASSET_UNAVAILABLE', 'A curated candidate image is unavailable or unaudited');
      }
      if (candidate.sha256 !== curatedEntry.auditSha256) {
        throw reviewError(422, 'PICTOGRAM_REVIEW_ASSET_MISMATCH', 'A curated candidate digest does not match the audited manifest');
      }
    }
    let bytes;
    try {
      bytes = load
        ? await load(source, { entry: curatedEntry })
        : await loadPublicReviewAsset(source, { pack, entry: curatedEntry });
      if (!Buffer.isBuffer(bytes) || !bytes.length) throw new Error('Invalid source image');
    } catch (error) {
      if (error && error.code === 'PICTOGRAM_REVIEW_ASSET_MISMATCH') {
        throw reviewError(422, 'PICTOGRAM_REVIEW_ASSET_MISMATCH', 'A candidate image changed before review');
      }
      throw reviewError(422, 'PICTOGRAM_REVIEW_ASSET_UNAVAILABLE', 'A public candidate image is unavailable');
    }
    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    if (digest !== candidate.sha256 || (curatedEntry && digest !== curatedEntry.auditSha256)) {
      throw reviewError(422, 'PICTOGRAM_REVIEW_ASSET_MISMATCH', 'A candidate image changed before review');
    }
    if (curatedEntry &&
        request.criticalFeatures.length === 0 &&
        curatedEntry.containsReadableText === false &&
        curatedEntry.term.trim() === request.intent.trim()) {
      return {
        ...candidate,
        buffer: null,
        reusableReview: {
          id: candidate.id,
          sha256: candidate.sha256,
          verdict: 'match',
          observed: `已审核静态图：${curatedEntry.term}`
        }
      };
    }
    let image;
    try {
      image = await normalizePublicPictogramImage(bytes);
    } catch (error) {
      throw reviewError(422, 'PICTOGRAM_REVIEW_ASSET_UNAVAILABLE', 'A public candidate image could not be rendered');
    }
    return { ...candidate, buffer: image.buffer };
  }));
  return { ...request, candidates };
}

function normalizePublicPictogramReviews(value) {
  const rows = value?.reviews;
  if (!Array.isArray(rows) || !rows.length || rows.length > MAX_REVIEW_CANDIDATES ||
      rows.some(row => !row || !publicAssetSource(row.id) || typeof row.sha256 !== 'string' || !SHA256.test(row.sha256) ||
        !verdicts.has(row.verdict) || !boundedText(row.observed, 96)) ||
      new Set(rows.map(row => row.id)).size !== rows.length) return null;
  return { reviews: rows.map(({ id, sha256, verdict, observed }) => ({ id, sha256, verdict, observed: observed.trim() })) };
}

function parsePictogramReviewVerdicts(raw, candidates) {
  let rows;
  try { rows = JSON.parse(raw).reviews; } catch (error) { return null; }
  if (!Array.isArray(rows) || rows.length !== candidates.length ||
      rows.some(row => !row || !Number.isInteger(row.index) || row.index < 1 || row.index > candidates.length) ||
      new Set(rows.map(row => row.index)).size !== candidates.length) return null;
  const indexed = new Map(rows.map(row => [row.index, row]));
  return normalizePublicPictogramReviews({
    reviews: candidates.map(({ id, sha256 }, index) => {
      const { verdict, observed } = indexed.get(index + 1);
      return { id, sha256, verdict, observed };
    })
  });
}

module.exports = {
  MAX_REVIEW_CANDIDATES,
  normalizePublicPictogramReviews,
  parsePictogramReviewVerdicts,
  resolvePictogramReviewRequest,
  validatePictogramReviewRequest
};
