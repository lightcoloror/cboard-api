'use strict';

const { createHash } = require('crypto');
const sharp = require('sharp');
const {
  MAX_ANIMATED_GIF_BYTES,
  MAX_ANIMATED_GIF_DIMENSION,
  MAX_ANIMATED_GIF_FRAMES,
  MAX_PICTOGRAM_IMAGE_BYTES,
  MAX_PICTOGRAM_INPUT_PIXELS,
  MIN_ANIMATED_GIF_FRAME_DELAY_MS,
  normalizePublicPictogramImage
} = require('./pictogramImage');

const MIME_TYPES = {
  gif: 'image/gif', webp: 'image/webp', png: 'image/png', jpeg: 'image/jpeg'
};
const LICENSE = /^(?:CC[ -]0(?:[ -]1\.0)?|CC[ -]BY(?:-NC)?(?:-SA)?(?:[ -][1-4]\.0)?|self-authored|ai-generated-reviewed)$/i;

function reviewError(code, message, status = 422) {
  return Object.assign(new Error(message), { code, status });
}

function assetDigest(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function prepareFinalAsset(buffer, mimeType, includeFrames = false) {
  const invalidImage = () => reviewError('INVALID_IMAGE', '图片格式或大小无效', 400);
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_PICTOGRAM_IMAGE_BYTES) {
    throw invalidImage();
  }
  const input = Buffer.from(buffer);
  try {
    const options = { failOn: 'warning', limitInputPixels: MAX_PICTOGRAM_INPUT_PIXELS };
    const metadata = await sharp(input, { ...options, animated: true }).metadata();
    const { format, pages = 1, width, pageHeight, delay = [] } = metadata;
    if (!Object.hasOwn(MIME_TYPES, format) || MIME_TYPES[format] !== mimeType) throw invalidImage();
    const animated = pages > 1;
    if (animated && (
      !['gif', 'webp'].includes(format) ||
      input.length > MAX_ANIMATED_GIF_BYTES ||
      pages > MAX_ANIMATED_GIF_FRAMES ||
      width > MAX_ANIMATED_GIF_DIMENSION ||
      pageHeight > MAX_ANIMATED_GIF_DIMENSION ||
      delay.length !== pages ||
      delay.some(ms => ms < MIN_ANIMATED_GIF_FRAME_DELAY_MS)
    )) {
      throw reviewError('INVALID_ANIMATION', '动图的帧数、尺寸、时长或大小超出审核范围');
    }
    const normalized = animated
      ? { buffer: input, contentType: mimeType }
      : await normalizePublicPictogramImage(input);
    const frames = [];
    let staticFallback = null;
    if (animated) {
      for (let page = 0; page < pages; page += 1) {
        const png = await sharp(input, { ...options, page, pages: 1 }).png().toBuffer();
        if (page === 0) staticFallback = png;
        if (includeFrames) frames.push({ imageBase64: png.toString('base64'), delayMs: delay[page] });
      }
    }
    return {
      ...normalized, animated, frameCount: pages, frames, staticFallback,
      assetSha256: assetDigest(normalized.buffer)
    };
  } catch (error) {
    if (error.status) throw error;
    throw invalidImage();
  }
}

function readFinalReview(entry, asset) {
  const source = typeof entry.source === 'string' ? entry.source.trim() : '';
  const license = typeof entry.license === 'string' ? entry.license.trim() : '';
  const reviewedBy = typeof entry.reviewedBy === 'string' ? entry.reviewedBy.trim() : '';
  const reviewedAt = typeof entry.reviewedAt === 'string' ? entry.reviewedAt : '';
  const reviewTime = Date.parse(reviewedAt);
  if (!source || source.length > 500 || !LICENSE.test(license)) {
    throw reviewError('PROVENANCE_REQUIRED', '须登记可核查的来源和适用许可');
  }
  if (/^CC[ -]BY/i.test(license) && !(typeof entry.attribution === 'string' && entry.attribution.trim())) {
    throw reviewError('PROVENANCE_REQUIRED', '署名许可须登记署名内容');
  }
  if (!reviewedBy || reviewedBy.length > 128 || !Number.isFinite(reviewTime) ||
      reviewedAt !== new Date(reviewTime).toISOString() || reviewTime > Date.now() ||
      entry.assetSha256 !== asset.assetSha256) {
    throw reviewError('FINAL_REVIEW_REQUIRED', '须由人工终审并绑定当前成品的摘要');
  }
  if (asset.animated && (entry.frameReviewStatus !== 'passed' ||
      entry.reviewedFrameCount !== asset.frameCount || entry.staticFallbackVerified !== true)) {
    throw reviewError('ANIMATION_REVIEW_REQUIRED', '须逐帧及按播放顺序审核动图，并确认首帧静态兜底');
  }
  return {
    source, license, reviewedBy, reviewedAt, assetSha256: asset.assetSha256,
    frameReviewStatus: asset.animated ? 'passed' : 'not_applicable',
    reviewedFrameCount: asset.animated ? asset.frameCount : 0,
    staticFallbackVerified: asset.animated
  };
}

module.exports = { assetDigest, prepareFinalAsset, readFinalReview };
