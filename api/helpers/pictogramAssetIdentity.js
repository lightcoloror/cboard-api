'use strict';

const { createHash } = require('crypto');

function hashPictogramBytes(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw new TypeError('Expected original image bytes');
  return createHash('sha256').update(bytes).digest('hex');
}

function assertPictogramDigest(bytes, expectedSha256) {
  if (expectedSha256 === undefined) return;
  if (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expectedSha256)) {
    throw Object.assign(new Error('Invalid pictogram SHA-256'), { status: 400 });
  }
  if (hashPictogramBytes(bytes) !== expectedSha256) {
    throw Object.assign(new Error('Pictogram bytes changed'), { status: 409 });
  }
}

function createAssetSourceRegistry({ maxSources = 20000 } = {}) {
  const sources = new Map();
  return {
    observe(sourceRef, sha256) {
      const previous = sources.get(sourceRef);
      if (previous) {
        if (previous.sha256 !== sha256) previous.drift = true;
        return true;
      }
      if (sources.size >= maxSources) return false;
      sources.set(sourceRef, { sha256, drift: false });
      return true;
    },
    hasDrift(sourceRef) {
      return sources.get(sourceRef)?.drift === true;
    }
  };
}

function createPictogramAssetIdentity(source, bytes) {
  const namespace = source.repoKey || 'default';
  const sha256 = bytes ? hashPictogramBytes(bytes) : null;
  return {
    assetId: sha256 ? 'sha256:' + sha256 : null,
    sha256,
    phash: null,
    sourceRef: [source.provider, namespace, source.originalId].map(encodeURIComponent).join(':'),
    sourceLicense: source.license,
    reviewVersion: null,
    reviewStatus: 'unchecked',
    abstainEligibility: false
  };
}

function normalizePerceptualHash(value) {
  if (!value || !['algorithm', 'version', 'preprocessVersion', 'bits'].every(
    field => typeof value[field] === 'string' && value[field].trim()
  )) return null;
  const { algorithm, version, preprocessVersion, bits } = value;
  if (!/^[01]{1,1024}$/.test(bits)) return null;
  return { algorithm, version, preprocessVersion, bits };
}

module.exports = {
  hashPictogramBytes, assertPictogramDigest, createAssetSourceRegistry,
  createPictogramAssetIdentity, normalizePerceptualHash
};
