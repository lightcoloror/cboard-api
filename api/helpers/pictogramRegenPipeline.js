'use strict';

const sharp = require('sharp');
const { createHash } = require('crypto');
const { generationBlock, routePictogram } = require('./pictogramRouting');
const { measureAacThumbnail } = require('./aacThumbnail');
const { hasRedCrossOnLightGround } = require('./aacRedCross');
const { verifyIconicityByBlindBackTranslation } = require('./pictogramIconicityGate');
const { isPngBuffer, normalizePublicPictogramImage, MAX_PICTOGRAM_IMAGE_BYTES } = require('./pictogramImage');
const { buildReferenceEditPrompt } = require('./communicationPictogramGenerationProvider');

function assertNoPersonalIdentityLeak(input) {
  if (input.containsPersonalPhoto || input.hasRealPersonAvatar || input.devicePrivatePhoto) {
    throw Object.assign(new Error('Personal photos cannot be uploaded for cloud image editing'),
      { status: 403, code: 'PRIVACY_PERSONAL_PHOTO_BLOCKED' });
  }
}

function anonymizePersonReferenceLabel(label, names = []) {
  const unique = [...new Set((Array.isArray(names) ? names : []).filter(n => typeof n === 'string' && n.trim()))]
    .sort((a, b) => b.length - a.length);
  let sanitizedLabel = label;
  const replacements = [];
  for (const name of unique) {
    if (!sanitizedLabel.includes(name)) continue;
    const alias = 'PERSON_' + (replacements.length + 1);
    sanitizedLabel = sanitizedLabel.split(name).join(alias);
    replacements.push({ name, alias });
  }
  return { sanitizedLabel, replacements };
}

async function inspectThumbnail(buffer) {
  const image = sharp(buffer, { limitInputPixels: 4096 * 4096, failOn: 'warning' });
  const pixels = await image.clone()
    .resize(60, 60, { fit: 'contain', background: 'white' }).toColourspace('srgb')
    .flatten({ background: 'white' }).ensureAlpha().raw().toBuffer();
  const thumbnail = measureAacThumbnail(pixels);
  const large = await image.resize(300, 300, { fit: 'contain', background: 'white' }).toColourspace('srgb')
    .flatten({ background: 'white' }).ensureAlpha().raw().toBuffer();
  if (hasRedCrossOnLightGround(large, 300, 300)) thumbnail.issues.push('red_cross');
  return { thumbnail, pixels };
}

// Only the trusted caller can provide a composition/reference adapter. An HTTP
// body cannot select a model, supply a prompt, mark a review passed or save a
// draft. The public build has no local Mulberry composition index or cache.
function createTwoTierPictogramPipeline({
  generationProvider, imageEditClient, compose, vlmClient, vlmModel
} = {}) {
  return {
    async resolveMissingPictogram(input = {}, context = {}) {
      const route = routePictogram(input);
      const block = generationBlock(input, route);
      if (block) return { status: 'routed', route, block, blockedImageNotReturned: true };
      assertNoPersonalIdentityLeak(input);
      const { sanitizedLabel } = anonymizePersonReferenceLabel(input.label, input.registeredPersonNames);
      const request = { label: sanitizedLabel, libraryStatus: 'missing' };
      let reference;
      if (compose) {
        const composed = await compose(sanitizedLabel, { format: 'png', includeLabel: false, includeNoLabelPng: true });
        reference = composed.noLabelPngBuffer;
        if (!isPngBuffer(reference) || reference.length > MAX_PICTOGRAM_IMAGE_BYTES) {
          throw Object.assign(new Error('A label-free PNG reference is required'), { status: 422 });
        }
      }
      if (reference && !imageEditClient?.editFromReference || !reference && !generationProvider?.generate) {
        throw Object.assign(new Error('Requested pictogram provider is not configured'), { status: 503 });
      }

      await context.beforeProvider?.();
      const providerContext = {
        userId: context.userId,
        ...(context.signal ? { signal: context.signal } : {})
      };
      const result = reference
        ? await imageEditClient.editFromReference({
          ...request, referencePngBuffer: reference, isAnimatedAction: false,
          prompt: buildReferenceEditPrompt(request)
        }, providerContext)
        : await generationProvider.generate(request, providerContext);
      await context.onUsage?.(result.usage);
      const bytes = result.buffer || (result.imageBase64
        ? Buffer.from(result.imageBase64, 'base64')
        : (await normalizePublicPictogramImage(result.rawImageBuffer)).buffer);
      if (!isPngBuffer(bytes) || bytes.length > MAX_PICTOGRAM_IMAGE_BYTES) {
        throw Object.assign(new Error('Invalid pictogram output'), { status: 502 });
      }
      const { thumbnail, pixels } = await inspectThumbnail(bytes);
      const reject = gate => ({
        status: 'circuit_broken', circuitBroken: true, blockedImageNotReturned: true, route, gate, thumbnail
      });
      if (thumbnail.issues.length) return reject({ passed: false, reason: 'thumbnail_failed' });
      let gate = { passed: null, reason: 'unchecked' };
      if (vlmClient) {
        const labelFreePngBuffer = await sharp(pixels, { raw: { width: 60, height: 60, channels: 4 } }).png().toBuffer();
        gate = await verifyIconicityByBlindBackTranslation({
          labelFreePngBuffer, targetLabel: sanitizedLabel, vlmClient, model: vlmModel
        });
        if (!gate.passed) return reject(gate);
      }
      const digest = buffer => createHash('sha256').update(buffer).digest('hex');
      const draft = {
        imageBase64: bytes.toString('base64'), mimeType: 'image/png',
        generationId: result.generationId, provider: result.provider, model: result.model,
        useScope: result.useScope, sourceStored: result.sourceStored,
        publicLicenseDeclared: result.publicLicenseDeclared, providerTermsApply: result.providerTermsApply,
        route
      };
      return {
        status: 'ready_for_caregiver_confirm', needsCaregiverConfirm: true,
        tier: reference ? 'reference_edit' : 'generation', route, gate, thumbnail, draft,
        evidence: {
          referenceSha256: reference ? digest(reference) : null,
          rawSha256: result.rawImageBuffer ? digest(result.rawImageBuffer) : result.rawSha256 || null,
          finalSha256: digest(bytes), blindScore: null, humanReviewed: false
        }
      };
    }
  };
}

module.exports = {
  anonymizePersonReferenceLabel, assertNoPersonalIdentityLeak, createTwoTierPictogramPipeline,
  inspectThumbnail, routePictogram
};
