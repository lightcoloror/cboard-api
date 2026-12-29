'use strict';

const pictogramSearch = require('../helpers/pictogramSearch');
const { createPictogramAssetIdentity } = require('../helpers/pictogramAssetIdentity');
const { routePictogram, generationBlock } = require('../helpers/pictogramRouting');
const pictogramComposer = require('../helpers/pictogramComposer');
const { sanitizeHttpErrorMessage } = require('../helpers/errorSanitizer');

module.exports = {
  composePictogram,
  getArasaacImage,
  getGlobalSymbolsImage,
  getOpenSymbolsImage,
  searchGlobalSymbols,
  searchPictograms
};

async function composePictogram(req, res) {
  const body = req.body || {};
  const rawLabel = typeof body.label === 'string' ? body.label.trim() : '';
  const collapsed = rawLabel.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!collapsed || collapsed.length > pictogramComposer.MAX_COMPOSITION_LABEL_LENGTH) {
    return res.status(400).json({
      error: { message: 'label must be a non-empty string up to 24 characters' }
    });
  }

  const format =
    body.format !== undefined ? String(body.format).trim().toLowerCase() : 'gif';
  if (!['svg', 'png', 'gif', 'all'].includes(format)) {
    return res.status(400).json({
      error: { message: 'format must be one of svg, png, gif, all' }
    });
  }

  try {
    const input = { label: collapsed, libraryStatus: body.libraryStatus, reviewedLabel: body.reviewedLabel,
      sourceConflict: body.sourceConflict };
    const route = routePictogram(input);
    const block = generationBlock(input, route);
    if (block) return res.status(422).json({ error: block });
    const result = await pictogramComposer.composeMissingPictogram(collapsed, {
      format,
      includeLabel: false
    });

    let mimeType = 'image/gif';
    let imageBuffer = result.gifBuffer;
    let mediaType = 'gif';
    if (format === 'svg') {
      mimeType = 'image/svg+xml';
      imageBuffer = Buffer.from(result.svg, 'utf8');
      mediaType = 'image';
    } else if (format === 'png') {
      mimeType = 'image/png';
      imageBuffer = result.pngBuffer;
      mediaType = 'image';
    }

    return res.status(200).json({
      label: result.recipe.label,
      route,
      mode: result.recipe.mode,
      op: result.recipe.op,
      ruleId: result.recipe.ruleId,
      needsRegenFallback: Boolean(result.recipe.needsRegenFallback),
      referencePartId: result.recipe.referencePartId || null,
      regenHint: result.recipe.regenHint || '',
      mediaType,
      mimeType,
      imageBase64: imageBuffer ? imageBuffer.toString('base64') : '',
      assetIdentity: createPictogramAssetIdentity({
        provider: 'composition',
        originalId: result.recipe.ruleId,
        license: result.recipe.license
      }, imageBuffer?.length ? imageBuffer : undefined),
      svg: result.svg,
      license: result.recipe.license,
      attribution: result.recipe.attribution,
      sourceParts: result.recipe.sourceParts,
      metrics: result.metrics
    });
  } catch (error) {
    if (error.code === 'INVALID_LABEL') return res.status(400).json({ error: { message: error.message } });
    return res.status(500).json({
      error: { message: 'Failed to compose pictogram' }
    });
  }
}

async function searchPictograms(req, res, next) {
  const tokens = req.body && req.body.tokens;
  if (!Array.isArray(tokens)) {
    return res.status(400).json({ error: { message: 'tokens is required' } });
  }

  try {
    const search = req.app?.locals.pictogramSearch || pictogramSearch;
    const response = req.body.compareLibraries === true
      ? await search.comparePictograms(tokens, req.body.pages)
      : { results: await search.searchRuntimePictograms(tokens) };
    const composition = search.getCompositionDecision(tokens, response.results);
    return res.status(200).json({ ...response, ...(composition ? { composition } : {}) });
  } catch (error) {
    return next(error);
  }
}

async function searchGlobalSymbols(req, res) {
  const body = req.body || {};
  const results = await pictogramSearch.searchGlobalSymbolsLabels({
    query: body.query,
    language: body.language,
    limit: body.limit
  });
  return res.status(200).json({ results });
}

async function getArasaacImage(req, res) {
  const id =
    req.swagger && req.swagger.params && req.swagger.params.id
      ? req.swagger.params.id.value
      : req.params.id;

  try {
    const image = await pictogramSearch.loadArasaacImage(id, { expectedSha256: req.query.sha256 });
    res.set('Content-Type', image.contentType);
    res.set('Cache-Control', 'public, max-age=86400, immutable');
    return res.status(200).send(image.buffer);
  } catch (error) {
    const status =
      Number.isInteger(error && error.status) && error.status >= 400 && error.status <= 599
        ? error.status
        : 502;
    res.set('Cache-Control', 'no-store');
    return res.status(status).json({
      error: {
        message: sanitizeHttpErrorMessage(
          error,
          status,
          'Unable to load ARASAAC pictogram'
        )
      }
    });
  }
}

async function getOpenSymbolsImage(req, res) {
  const token =
    req.swagger && req.swagger.params && req.swagger.params.token
      ? req.swagger.params.token.value
      : req.params.token;

  try {
    const image = await pictogramSearch.loadOpenSymbolsImage(token, { expectedSha256: req.query.sha256 });
    res.set('Content-Type', image.contentType);
    res.set('Cache-Control', 'public, max-age=86400, immutable');
    return res.status(200).send(image.buffer);
  } catch (error) {
    const status =
      Number.isInteger(error && error.status) && error.status >= 400 && error.status <= 599
        ? error.status
        : 502;
    res.set('Cache-Control', 'no-store');
    return res.status(status).json({
      error: {
        message: sanitizeHttpErrorMessage(
          error,
          status,
          'Unable to load OpenSymbols pictogram'
        )
      }
    });
  }
}

async function getGlobalSymbolsImage(req, res) {
  const token =
    req.swagger && req.swagger.params && req.swagger.params.token
      ? req.swagger.params.token.value
      : req.params.token;

  try {
    const image = await pictogramSearch.loadGlobalSymbolsImage(token, { expectedSha256: req.query.sha256 });
    res.set('Content-Type', image.contentType);
    res.set('Cache-Control', 'public, max-age=86400, immutable');
    return res.status(200).send(image.buffer);
  } catch (error) {
    const status =
      Number.isInteger(error && error.status) && error.status >= 400 && error.status <= 599
        ? error.status
        : 502;
    res.set('Cache-Control', 'no-store');
    return res.status(status).json({
      error: {
        message: sanitizeHttpErrorMessage(
          error,
          status,
          'Unable to load Global Symbols pictogram'
        )
      }
    });
  }
}
