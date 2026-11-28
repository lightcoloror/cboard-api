'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEFAULT_PACK_DIR = path.resolve(__dirname, '../data/curatedPictogramPack');
const SLUG_RE = /^[a-z0-9_-]{1,64}$/;
const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex');
const GIF87_MAGIC = Buffer.from('GIF87a', 'ascii');
const GIF89_MAGIC = Buffer.from('GIF89a', 'ascii');
const MAX_CANDIDATES_PER_TOKEN = 4;

function createHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function normalizeTerm(value) {
  return String(value || '').trim();
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function detectImageFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return null;
  if (buf.subarray(0, 8).equals(PNG_MAGIC)) return 'image/png';
  const head6 = buf.subarray(0, 6);
  if (head6.equals(GIF87_MAGIC) || head6.equals(GIF89_MAGIC)) return 'image/gif';
  return null;
}

function resolveAttributionMeta(item) {
  if (item.tier === 'L0a_local_mulberry' || item.tier === 'L0a_local_mulberry_motion') {
    return {
      provider: 'mulberry',
      name: 'Mulberry Symbols',
      license: 'CC BY-SA 2.0',
      licenseUrl: 'https://creativecommons.org/licenses/by-sa/2.0/',
      author: 'Mulberry Symbols',
      authorUrl: 'https://mulberrysymbols.org/',
      sourceUrl: 'https://mulberrysymbols.org/',
      repoKey: 'mulberry'
    };
  }
  return {
    provider: 'tuyujia-curated',
    name: 'TuYuJia Curated Pack',
    license: String(item.license || 'TuYuJia Curated Static (96x10 Vectorized)').trim(),
    licenseUrl: null,
    author: 'TuYuJia',
    authorUrl: null,
    sourceUrl: `https://tuyujia.local/curated-pack/${encodeURIComponent(item.slug)}`,
    repoKey: 'curated-v1'
  };
}

/**
 * Load and serve audited L0a/L0b curated pictograms without outbound network access.
 */
function createCuratedPictogramPack(options = {}) {
  const packDir = path.resolve(
    String(options.packDir || process.env.CURATED_PICTOGRAM_PACK_DIR || DEFAULT_PACK_DIR)
  );
  const manifestPath = path.join(packDir, 'manifest.v1.json');
  const assetsDir = path.join(packDir, 'assets');
  const assetsDirWithSep = assetsDir.endsWith(path.sep) ? assetsDir : `${assetsDir}${path.sep}`;

  let cachedState = null;

  function loadState() {
    if (cachedState) return cachedState;
    const byToken = new Map();
    const bySlug = new Map();
    const byFileName = new Map();

    if (!fs.existsSync(manifestPath)) {
      cachedState = { byToken, bySlug, byFileName };
      return cachedState;
    }

    const doc = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const assets = Array.isArray(doc?.assets) ? doc.assets : [];

    for (const item of assets) {
      if (
        !item ||
        item.readyForSelfHost !== true ||
        item.classification !== 'passed_top1_exact' ||
        typeof item.slug !== 'string' ||
        !SLUG_RE.test(item.slug)
      ) {
        continue;
      }

      const fileName = path.basename(String(item.packagedFile || '').trim());
      if (!fileName || !/\.(png|gif)$/i.test(fileName)) continue;
      const absPath = path.resolve(assetsDir, fileName);
      if (!absPath.startsWith(assetsDirWithSep)) continue;

      const meta = resolveAttributionMeta(item);
      const aliases = Array.isArray(item.aliases)
        ? item.aliases.map(normalizeTerm).filter(Boolean)
        : [];
      const term = normalizeTerm(item.term);
      if (!term) continue;

      const entry = {
        term,
        aliases,
        slug: item.slug,
        tier: item.tier,
        provider: meta.provider,
        attributionName: meta.name,
        license: meta.license,
        licenseUrl: meta.licenseUrl,
        author: meta.author,
        authorUrl: meta.authorUrl,
        sourceUrl: meta.sourceUrl,
        repoKey: meta.repoKey,
        fileName,
        contentType: fileName.toLowerCase().endsWith('.gif') ? 'image/gif' : 'image/png',
        mediaType:
          item.mediaType || (fileName.toLowerCase().endsWith('.gif') ? 'gif' : 'image'),
        animatedSvgFile: item.animatedSvgFile ? path.basename(String(item.animatedSvgFile).trim()) : null,
        auditSha256: item.auditSha256 || null,
        containsReadableText: item.containsReadableText,
        guesses: Array.isArray(item.guesses) ? item.guesses.slice() : [],
        responseId: item.responseId || null,
        readyForSelfHost: item.readyForSelfHost === true,
        classification: item.classification || null
      };

      if (!bySlug.has(entry.slug)) {
        bySlug.set(entry.slug, entry);
      }
      if (!byFileName.has(entry.fileName.toLowerCase())) {
        byFileName.set(entry.fileName.toLowerCase(), entry);
      }
      for (const key of [term, ...aliases]) {
        if (!byToken.has(key)) byToken.set(key, []);
        const list = byToken.get(key);
        if (!list.some(x => x.slug === entry.slug)) {
          list.push(entry);
        }
      }
    }

    cachedState = { byToken, bySlug, byFileName };
    return cachedState;
  }

  function isAuditedEntry(entry) {
    return Boolean(
      entry &&
        entry.readyForSelfHost === true &&
        entry.classification === 'passed_top1_exact' &&
        typeof entry.auditSha256 === 'string' &&
        /^[a-f0-9]{64}$/u.test(entry.auditSha256)
    );
  }

  function getEntryBySlug(slugValue) {
    const slug = normalizeTerm(slugValue);
    if (!SLUG_RE.test(slug)) return null;
    const entry = loadState().bySlug.get(slug);
    return isAuditedEntry(entry) ? { ...entry } : null;
  }

  function getEntryByPackagedFile(fileNameValue) {
    const fileName = path.basename(String(fileNameValue || '').trim()).toLowerCase();
    if (!fileName) return null;
    const entry = loadState().byFileName.get(fileName);
    return isAuditedEntry(entry) ? { ...entry } : null;
  }

  function findByToken(token) {
    const key = normalizeTerm(token);
    if (!key) return [];
    const { byToken } = loadState();
    const list = byToken.get(key) || [];
    return list.slice(0, MAX_CANDIDATES_PER_TOKEN).map(item => ({ ...item }));
  }

  async function loadImage(slugValue) {
    const slug = normalizeTerm(slugValue);
    if (!SLUG_RE.test(slug)) {
      throw createHttpError(400, 'Invalid curated pictogram slug');
    }
    const { bySlug } = loadState();
    const entry = bySlug.get(slug);
    if (!entry) {
      throw createHttpError(404, 'Curated pictogram not found');
    }
    const resolvedPath = path.resolve(assetsDir, entry.fileName);
    if (!resolvedPath.startsWith(assetsDirWithSep) || !fs.existsSync(resolvedPath)) {
      throw createHttpError(404, 'Curated pictogram asset unavailable');
    }
    const buffer = fs.readFileSync(resolvedPath);
    const detectedType = detectImageFormat(buffer);
    if (!detectedType) {
      throw createHttpError(502, 'Invalid curated pictogram asset format');
    }
    const digest = sha256(buffer);
    if (entry.auditSha256 && digest !== entry.auditSha256) {
      const mismatchErr = createHttpError(422, 'Curated pictogram digest mismatch');
      mismatchErr.code = 'PICTOGRAM_REVIEW_ASSET_MISMATCH';
      throw mismatchErr;
    }
    return {
      buffer,
      contentType: detectedType,
      sha256: digest
    };
  }

  return {
    findByToken,
    getEntryBySlug,
    getEntryByPackagedFile,
    loadImage,
    listSlugs: () => Array.from(loadState().bySlug.keys())
  };
}

module.exports = {
  DEFAULT_PACK_DIR,
  SLUG_RE,
  createCuratedPictogramPack
};
