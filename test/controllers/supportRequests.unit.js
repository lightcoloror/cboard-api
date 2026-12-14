'use strict';
const assert = require('assert').strict;
const express = require('express');
const request = require('supertest');
const crypto = require('crypto');
const { normalizeSubmission, createSupportService, createSupportRouter, recordSupportReply } = require('../../api/helpers/supportRequests');
function memoryModel() {
  const rows = new Map();
  let failRead = false, failWrite = false, failReadAfterWrite = false;
  const clone = x => x ? { ...x, audit: (x.audit || []).slice() } : null;
  return { rows, setFailRead: v => { failRead = v; }, setFailReadAfterWrite: v => { failReadAfterWrite = v; }, setFailWrite: v => { failWrite = v; },
    async init() {},
    async updateOne(filter, update) {
      if (failWrite) throw new Error('private payload must not leak');
      if (!rows.has(filter._id)) rows.set(filter._id, { ...update.$setOnInsert, verifiedUserId: '' });
      if (failReadAfterWrite) { failRead = true; failReadAfterWrite = false; }
    },
    findById(id) { return { async lean() { if (failRead) throw new Error('read failure'); return clone(rows.get(id)); } }; },
    findOneAndUpdate(filter, update) { return { async lean() {
      if (failWrite) throw new Error('write failure');
      const old = rows.get(filter._id);
      if (!old || old.revision !== filter.revision || (filter.expiresAt && !(old.expiresAt > filter.expiresAt.$gt))) return null;
      const next = { ...old, ...update.$set, revision: old.revision + update.$inc.revision,
        audit: update.$push ? [...old.audit, update.$push.audit] : old.audit };
      rows.set(filter._id, next); return clone(next);
    } }; }
  };
}
const submission = (kind = 'privacy') => ({ id: crypto.randomUUID(), recoveryCode: crypto.randomBytes(32).toString('hex'), kind,
  message: '合成申请：请说明如何删除我选定的沟通草稿。', accountEmail: kind === 'privacy' ? '' : 'synthetic@example.test', consent: true, clientCreatedAt: Date.now() });
describe('support intake (unit / injected storage, not Mongo durability)', function() {
  it('validates exact fields and never accepts object identities, secrets or attachments', () => {
    const value = submission();
    assert.equal(normalizeSubmission(value).kind, 'privacy');
    for (const changed of [{ id: { $ne: null } }, { recoveryCode: 'short' }, { consent: false }, { kind: 'admin' }, { password: 'secret' }, { file: 'data:' }, { message: 'x'.repeat(2001) }]) {
      assert.throws(() => normalizeSubmission({ ...value, ...changed }));
    }
    assert.throws(() => normalizeSubmission({ ...value, kind: 'account_deletion' }), /ACCOUNT_EMAIL_REQUIRED/);
  });
  it('coalesces concurrent submissions without replacing original content or exposing private fields', async () => {
    const model = memoryModel(), service = createSupportService({ model }), value = submission();
    const results = await Promise.all(Array.from({ length: 12 }, () => service.submit(value)));
    assert.equal(model.rows.size, 1); assert(results.every(x => x.id === value.id));
    assert(!JSON.stringify(results).includes(value.recoveryCode)); assert(!JSON.stringify(results).includes(value.message));
    await assert.rejects(service.submit({ ...value, message: 'different' }), { code: 'REQUEST_CONFLICT' });
    await assert.rejects(service.submit({ ...value, recoveryCode: 'f'.repeat(64) }), { code: 'REQUEST_NOT_FOUND' });
    assert.equal(model.rows.get(value.id).message, value.message);
  });
  it('does not claim success when write or readback fails and recovers same ID after lost receipt', async () => {
    const model = memoryModel(), service = createSupportService({ model }), value = submission();
    model.setFailWrite(true); await assert.rejects(service.submit(value)); assert.equal(model.rows.size, 0);
    model.setFailWrite(false); model.setFailReadAfterWrite(true); await assert.rejects(service.submit(value)); assert.equal(model.rows.size, 1);
    model.setFailRead(false); assert.equal((await service.submit(value)).id, value.id); assert.equal(model.rows.size, 1);
  });
  it('returns uniform missing/expired/wrong-code response and never exposes request text', async () => {
    const model = memoryModel(); let time = new Date('2026-01-01T00:00:00Z');
    const service = createSupportService({ model, now: () => time }), value = { ...submission(), clientCreatedAt: time.getTime() }; await service.submit(value);
    await assert.rejects(service.lookup({ ...value, recoveryCode: '0'.repeat(64) }), { code: 'REQUEST_NOT_FOUND', status: 404 });
    await assert.rejects(service.lookup(submission()), { code: 'REQUEST_NOT_FOUND', status: 404 });
    time = new Date('2026-07-01T00:00:00Z'); await assert.rejects(service.lookup(value), { code: 'REQUEST_NOT_FOUND', status: 404 });
    model.rows.delete(value.id); await assert.rejects(service.submit(value), { code: 'REQUEST_NOT_FOUND', status: 404 });
  });
  it('requires actual authenticated account matching; a recovery code alone cannot verify or delete', async () => {
    const model = memoryModel(), service = createSupportService({ model }), value = submission('account_deletion'); await service.submit(value);
    await assert.rejects(service.verify(value, null), { code: 'LOGIN_REQUIRED' });
    await assert.rejects(service.verify(value, { id: 'wrong', email: 'other@example.test' }), { code: 'SUPPORT_ACCOUNT_MISMATCH' });
    const user = { id: 'synthetic-user', email: value.accountEmail };
    await recordSupportReply({ model, id: value.id, operationId: crypto.randomUUID(), expectedRevision: 1, status: 'replied', reply: '请登录核验后继续', operator: 'synthetic', note: '未执行删除' });
    assert.equal((await service.verify(value, user)).status, 'identity_verified');
    assert.equal((await service.verify(value, user)).revision, 3);
    assert.equal(model.rows.size, 1); assert.equal(model.rows.get(value.id).verifiedUserId, user.id);
  });
  it('operator CAS, idempotent receipt-loss retry and closed-state guard preserve newer replies', async () => {
    const model = memoryModel(), service = createSupportService({ model }), value = submission(); await service.submit(value);
    const op = { model, id: value.id, operationId: crypto.randomUUID(), expectedRevision: 1, status: 'replied', reply: '<script>synthetic</script>', operator: 'synthetic-operator', note: '合成核对，不执行删除' };
    assert.equal((await recordSupportReply(op)).revision, 2);
    assert.equal((await recordSupportReply(op)).revision, 2);
    await assert.rejects(recordSupportReply({ ...op, operationId: crypto.randomUUID() }), { code: 'SUPPORT_REVISION_CONFLICT' });
    await recordSupportReply({ ...op, expectedRevision: 2, operationId: crypto.randomUUID(), status: 'closed', reply: '已答复，未执行删除' });
    assert.equal((await recordSupportReply(op)).status, 'closed');
    await assert.rejects(recordSupportReply({ ...op, expectedRevision: 3, operationId: crypto.randomUUID() }), { code: 'SUPPORT_STATE_CONFLICT' });
  });
  it('prevents unverified deletion requests entering processing', async () => {
    const model = memoryModel(), service = createSupportService({ model }), value = submission('data_deletion'); await service.submit(value);
    await assert.rejects(recordSupportReply({ model, id: value.id, operationId: crypto.randomUUID(), expectedRevision: 1, status: 'in_review', reply: '核对中', operator: 'synthetic', note: '合成测试' }), { code: 'SUPPORT_VERIFICATION_REQUIRED' });
    assert.equal(model.rows.get(value.id).revision, 1);
  });
  it('HTTP validates origins, malformed bodies, credentials and fail-closed limiter/store errors', async () => {
    const model = memoryModel(); let limited = false;
    const app = express(); app.use('/support', createSupportRouter({ model, enabled: true,
      limiter: { consume: async () => { if (limited) throw { msBeforeNext: 4000 }; } },
      authenticate: async (req, token) => { if (token !== 'Bearer synthetic-token') return false; req.user = { id: 'synthetic-user', email: 'synthetic@example.test' }; return true; }
    }));
    const value = submission('account_deletion');
    assert.equal((await request(app).post('/support/requests').set('Origin', 'https://evil.test').send(value)).status, 403);
    assert.equal((await request(app).post('/support/requests').set('Origin', 'null').send(value)).status, 403);
    assert.equal((await request(app).post('/support/requests').type('text').send('x')).status, 415);
    assert.equal((await request(app).post('/support/requests').type('json').send('{')).status, 400);
    assert.equal((await request(app).post('/support/requests').send({ ...value, message: 'x'.repeat(14000) })).status, 413);
    const saved = await request(app).post('/support/requests').send(value); assert.equal(saved.status, 201); assert.equal(saved.headers['cache-control'], 'no-store');
    assert.equal((await request(app).post('/support/requests/verify').send(value)).status, 401);
    assert.equal((await request(app).post('/support/requests/verify').set('Authorization', 'Bearer synthetic-token').send(value)).body.status, 'identity_verified');
    limited = true; const cap = await request(app).post('/support/requests/status').send(value); assert.equal(cap.status, 429); assert.equal(cap.headers['retry-after'], '4');
    limited = false; model.setFailWrite(true); const failed = await request(app).post('/support/requests').send(submission()); assert.equal(failed.status, 503); assert(!JSON.stringify(failed.body).includes('private payload'));
  });
  it('keeps public intake off by default', async () => {
    const app = express(); app.use('/support', createSupportRouter({ model: memoryModel() }));
    assert.equal((await request(app).post('/support/requests').send(submission())).body.code, 'SUPPORT_NOT_ENABLED');
  });
});
module.exports = { memoryModel, submission };
