'use strict';
// Thin integration over the existing Express/Mongoose/validator/limiter stack.
const crypto = require('crypto');
const validator = require('validator');
const express = require('express');
const { RateLimiterMongo } = require('rate-limiter-flexible');
const { hashRateLimitIdentity, isLimiterRejection } = require('./authRequestRateLimit');
const KINDS = ['privacy', 'account_deletion', 'data_deletion'];
const STATUSES = ['received', 'needs_verification', 'identity_verified', 'in_review', 'replied', 'closed'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TOKEN = /^[0-9a-f]{64}$/;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const equalHash = (left, right) => TOKEN.test(left || '') && TOKEN.test(right || '') && crypto.timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
const fail = (code, status = 400) => Object.assign(new Error(code), { code, status });
const cleanText = (value, max) => {
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) throw fail('INVALID_INPUT');
  return value.trim();
};
function identity(input) {
  if (!input || typeof input !== 'object' || !UUID.test(input.id) || !TOKEN.test(input.recoveryCode)) throw fail('INVALID_REQUEST_ID');
  return { id: input.id, tokenHash: hash(input.recoveryCode) };
}
function normalizeSubmission(input) {
  const key = identity(input);
  if (Object.keys(input).some(k => !['id', 'recoveryCode', 'kind', 'message', 'accountEmail', 'consent', 'clientCreatedAt'].includes(k))) throw fail('INVALID_INPUT');
  if (!KINDS.includes(input.kind) || input.consent !== true) throw fail('INVALID_INPUT');
  const message = cleanText(input.message, 2000);
  const accountEmail = cleanText(input.accountEmail || '', 254).toLowerCase();
  if (!message || (accountEmail && !validator.isEmail(accountEmail))) throw fail('INVALID_INPUT');
  if (input.kind !== 'privacy' && !accountEmail) throw fail('ACCOUNT_EMAIL_REQUIRED');
  if (!Number.isSafeInteger(input.clientCreatedAt) || input.clientCreatedAt < 0) throw fail('INVALID_INPUT');
  const payload = { kind: input.kind, message, accountEmail, clientCreatedAt: input.clientCreatedAt };
  return { ...key, ...payload, payloadHash: hash(JSON.stringify(payload)) };
}
function publicRecord(doc) {
  return { id: doc._id, kind: doc.kind, status: doc.status, revision: doc.revision,
    publicReply: doc.publicReply, createdAt: doc.createdAt, updatedAt: doc.updatedAt, expiresAt: doc.expiresAt };
}
function createSupportService({ model, now = () => new Date() }) {
  // init resolves only once and ensures the unique _id and retention indexes.
  let ready;
  const initialize = () => ready || (ready = Promise.resolve().then(async () => {
    await model.init();
    if (model.collection) await model.collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  }).catch(e => { ready = null; throw e; }));
  async function submit(input) {
    const value = normalizeSubmission(input);
    await initialize();
    const at = now();
    const existing = await model.findById(value.id).lean();
    if (!existing && (at.getTime() - value.clientCreatedAt > 86400000 || value.clientCreatedAt > at.getTime() + 300000)) throw fail('REQUEST_NOT_FOUND', 404);
    const expiresAt = new Date(at.getTime() + 180 * 86400000);
    try {
      await model.updateOne({ _id: value.id }, { $setOnInsert: {
        _id: value.id, kind: value.kind, message: value.message, accountEmail: value.accountEmail,
        tokenHash: value.tokenHash, payloadHash: value.payloadHash, status: 'received',
        clientCreatedAt: new Date(value.clientCreatedAt),
        revision: 1, publicReply: '', createdAt: at, updatedAt: at, expiresAt, audit: []
      } }, { upsert: true, writeConcern: { w: 'majority', j: true } });
    } catch (error) { if (error.code !== 11000) throw error; }
    const saved = await model.findById(value.id).lean();
    if (!saved) throw fail('SUPPORT_STORAGE_UNAVAILABLE', 503);
    if (saved.expiresAt <= at || !equalHash(saved.tokenHash, value.tokenHash)) throw fail('REQUEST_NOT_FOUND', 404);
    if (saved.payloadHash !== value.payloadHash) throw fail('REQUEST_CONFLICT', 409);
    if (saved.kind !== value.kind || saved.message !== value.message || saved.accountEmail !== value.accountEmail) throw fail('SUPPORT_STORAGE_UNAVAILABLE', 503);
    return publicRecord(saved);
  }
  async function lookup(input) {
    const key = identity(input);
    const saved = await model.findById(key.id).lean();
    if (!saved || saved.expiresAt <= now() || !equalHash(saved.tokenHash, key.tokenHash)) throw fail('REQUEST_NOT_FOUND', 404);
    return publicRecord(saved);
  }
  async function verify(input, user) {
    const key = identity(input);
    if (!user || !user.id || typeof user.email !== 'string') throw fail('LOGIN_REQUIRED', 401);
    const saved = await model.findById(key.id).lean();
    if (!saved || saved.expiresAt <= now() || !equalHash(saved.tokenHash, key.tokenHash)) throw fail('REQUEST_NOT_FOUND', 404);
    if (!saved.accountEmail || saved.accountEmail !== user.email.trim().toLowerCase()) throw fail('SUPPORT_ACCOUNT_MISMATCH', 403);
    if (saved.verifiedUserId === String(user.id)) return publicRecord(saved);
    if (saved.verifiedUserId || !['received', 'needs_verification', 'replied'].includes(saved.status)) throw fail('SUPPORT_REVISION_CONFLICT', 409);
    const checked = await model.findOneAndUpdate({ _id: key.id, revision: saved.revision, verifiedUserId: { $in: ['', null] } }, {
      $set: { verifiedUserId: String(user.id), verifiedAt: now(), status: 'identity_verified', updatedAt: now() }, $inc: { revision: 1 }
    }, { new: true, writeConcern: { w: 'majority', j: true } }).lean();
    if (!checked) {
      const latest = await model.findById(key.id).lean();
      if (latest && latest.verifiedUserId === String(user.id)) return publicRecord(latest);
      throw fail('SUPPORT_REVISION_CONFLICT', 409);
    }
    const persisted = await model.findById(key.id).lean();
    if (!persisted || persisted.verifiedUserId !== String(user.id) || persisted.revision < checked.revision) throw fail('SUPPORT_STORAGE_UNAVAILABLE', 503);
    return publicRecord(persisted);
  }
  return { submit, lookup, verify };
}
async function recordSupportReply({ model, id, operationId, expectedRevision, status, reply, operator, note, now = new Date() }) {
  if (!UUID.test(id) || !UUID.test(operationId) || !Number.isInteger(expectedRevision) || expectedRevision < 1 || !['needs_verification', 'in_review', 'replied', 'closed'].includes(status)) throw fail('INVALID_INPUT');
  const text = cleanText(reply, 2000);
  const by = cleanText(operator, 80);
  const memo = cleanText(note, 500);
  if (!text || !by || !memo) throw fail('INVALID_INPUT');
  const payloadHash = hash(JSON.stringify([expectedRevision, status, text, by, memo]));
  const alreadyApplied = doc => {
    const old = doc && (doc.audit || []).find(entry => entry.operationId === operationId);
    if (old && old.payloadHash !== payloadHash) throw fail('SUPPORT_REVISION_CONFLICT', 409);
    return Boolean(old);
  };
  const before = await model.findById(id).lean();
  if (!before || before.expiresAt <= now) throw fail('SUPPORT_REVISION_CONFLICT', 409);
  if (alreadyApplied(before)) return publicRecord(before);
  const transitions = { received: ['needs_verification', 'in_review', 'replied'], needs_verification: ['needs_verification', 'replied', 'closed'], identity_verified: ['in_review', 'replied'], in_review: ['in_review', 'replied'], replied: ['replied', 'closed'], closed: [] };
  if (!transitions[before.status] || !transitions[before.status].includes(status)) throw fail('SUPPORT_STATE_CONFLICT', 409);
  if (before.kind !== 'privacy' && status === 'in_review' && !before.verifiedUserId) throw fail('SUPPORT_VERIFICATION_REQUIRED', 409);
  // Records a human response only; this module never calls deletion or revocation.
  const saved = await model.findOneAndUpdate({ _id: id, revision: expectedRevision, expiresAt: { $gt: now } }, {
    $set: { status, publicReply: text, updatedAt: now }, $inc: { revision: 1 },
    $push: { audit: { at: now, operator: by, status, note: memo, operationId, payloadHash } }
  }, { new: true, runValidators: true, writeConcern: { w: 'majority', j: true } }).lean();
  if (!saved) {
    const current = await model.findById(id).lean();
    if (current && current.expiresAt > now && alreadyApplied(current)) return publicRecord(current);
    throw fail('SUPPORT_REVISION_CONFLICT', 409);
  }
  const checked = await model.findById(id).lean();
  if (!checked || checked.revision < saved.revision) throw fail('SUPPORT_STORAGE_UNAVAILABLE', 503);
  return publicRecord(saved);
}
function createSupportRouter({ model, storeClient, enabled = false, allowedOrigins = ['https://tuyujia.com.cn', 'https://app.tuyujia.com.cn'], limiter, now, authenticate }) {
  const router = express.Router();
  const service = createSupportService({ model, now });
  let limits = limiter;
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    if (!(typeof enabled === 'function' ? enabled() : enabled)) return res.status(503).json({ code: 'SUPPORT_NOT_ENABLED' });
    const origin = req.get('Origin');
    if (origin && !allowedOrigins.includes(origin)) return res.status(403).json({ code: 'ORIGIN_NOT_ALLOWED' });
    if (origin) { res.set('Access-Control-Allow-Origin', origin); res.vary('Origin'); }
    if (req.method === 'OPTIONS') {
      res.set('Access-Control-Allow-Methods', 'POST, OPTIONS'); res.set('Access-Control-Allow-Headers', 'Content-Type');
      return res.sendStatus(204);
    }
    next();
  });
  router.use(express.json({ limit: '12kb', strict: true }));
  async function handle(req, res, operation) {
    try {
      if (!req.is('application/json')) throw fail('JSON_REQUIRED', 415);
      if (!limits) limits = new RateLimiterMongo({ storeClient, keyPrefix: 'support_ip', tableName: 'supportRequestHourlyLimits', points: 30, duration: 3600 });
      await limits.consume(hashRateLimitIdentity(`support:${req.ip || 'unknown'}`), 1);
      if (operation === 'verify') {
        const header = req.get('Authorization') || '';
        if (!authenticate || !/^Bearer [^\s]+$/.test(header) || !await authenticate(req, header)) throw fail('LOGIN_REQUIRED', 401);
      }
      const value = await service[operation](req.body, req.user);
      return res.status(operation === 'submit' ? 201 : 200).json(value);
    } catch (error) {
      if (isLimiterRejection(error)) {
        res.set('Retry-After', String(Math.max(1, Math.ceil(error.msBeforeNext / 1000))));
        return res.status(429).json({ code: 'SUPPORT_RATE_LIMITED' });
      }
      const status = Number(error.status);
      const safe = [400, 401, 403, 404, 409, 415].includes(status);
      return res.status(safe ? status : 503).json({ code: safe ? error.code : 'SUPPORT_STORAGE_UNAVAILABLE' });
    }
  }
  router.post('/requests', (req, res) => handle(req, res, 'submit'));
  router.post('/requests/status', (req, res) => handle(req, res, 'lookup'));
  router.post('/requests/verify', (req, res) => handle(req, res, 'verify'));
  router.use((error, req, res, next) => { // Do not reflect payload or parser messages.
    res.status(error.type === 'entity.too.large' ? 413 : 400).json({ code: 'INVALID_INPUT' });
  });
  return router;
}
module.exports = { KINDS, STATUSES, normalizeSubmission, createSupportService, createSupportRouter, recordSupportReply };
