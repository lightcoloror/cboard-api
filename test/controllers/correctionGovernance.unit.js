'use strict';

const assert = require('assert').strict;
const express = require('express');
const request = require('supertest');
const swaggerTools = require('swagger-tools');
const YAML = require('yamljs');
const { createCareCrypto } = require('../../api/helpers/careCrypto');
const { createCareService } = require('../../api/helpers/careService');
const { createCorrectionHandlers } = require('../../api/controllers/correctionGovernance');
const { createStructuredPrivacyTelemetry } = require('../../api/helpers/structuredPrivacyTelemetry');

const profilePath = '/care/profiles/profile-a/corrections';
const proposals = `${profilePath}/proposals`;
const snapshot = `${profilePath}/snapshot`;
const proposalBody = (proposalId, overrides = {}) => ({
  proposalId, ruleKey: 'daily-rule', proposedAction: 'replace',
  beforePictogramId: 'arasaac:3299', afterPictogramId: 'arasaac:3329',
  baseRevision: 0, scopeVersion: 0, ...overrides
});
const reviewBody = (decision = 'approve', idempotencyKey = 'review-a') => ({
  proposalRevision: 2, decision, reasonCode: 'caregiver_confirmed', idempotencyKey
});

describe('caregiver correction governance through the Swagger routes', function() {
  let api;
  let profile;
  let service;
  let lines;
  let casRetries;
  let casBarrier;
  const encryption = createCareCrypto({ fixture: '1'.repeat(64) }, 'fixture');
  const family = {
    _id: 'workspace-a', owner: 'owner',
    sealed: encryption.seal({}, 'family:workspace-a')
  };

  before(function(done) {
    const app = express();
    app.use(express.json());
    const telemetry = createStructuredPrivacyTelemetry(line => lines.push(line));
    const handlers = createCorrectionHandlers({
      runtime: () => service,
      enabled: () => true,
      emit: telemetry.emit
    });
    const controllers = Object.fromEntries(Object.entries(handlers).map(([name, handler]) =>
      [`correctionGovernance_${name}`, handler]));
    swaggerTools.initializeMiddleware(YAML.load('./api/swagger/swagger.yaml'), middleware => {
      app.use(middleware.swaggerMetadata());
      app.use(middleware.swaggerSecurity({ Bearer: (req, _, token, cb) => {
        if (!token) return cb(Object.assign(new Error('Unauthorized'), { statusCode: 401 }));
        req.user = { id: token.replace('Bearer ', '') };
        cb();
      } }));
      app.use(middleware.swaggerRouter({ controllers }));
      app.use((error, req, res, next) => res.status(error.statusCode || 500).json({ code: error.code }));
      api = request(app);
      done();
    });
  });

  beforeEach(function() {
    casRetries = 0;
    casBarrier = null;
    lines = [];
    profile = {
      _id: 'profile-a', familyId: family._id, owner: family.owner, rev: 0,
      sealed: encryption.seal({
        name: 'Synthetic profile', grants: {
          owner: ['read', 'library.edit', 'members.manage'], editor: ['read', 'library.edit'], reader: ['read']
        },
        resources: {}, invites: {}, receipts: {}, audit: []
      }, 'profile:profile-a')
    };
    service = createCareService({
      now: () => 5000,
      encryption,
      store: {
        getFamily: async id => id === family._id ? structuredClone(family) : null,
        getProfile: async id => id === profile._id ? structuredClone(profile) : null,
        casProfile: async (id, rev, update) => {
          if (casBarrier) {
            const barrier = casBarrier;
            if (++barrier.arrivals === 2) { casBarrier = null; barrier.release(); }
            await barrier.wait;
          }
          if (id !== profile._id || rev !== profile.rev) {
            casRetries++;
            return false;
          }
          profile = { ...profile, ...update };
          return true;
        }
      }
    });
  });

  const auth = (req, actor) => req.set('Authorization', `Bearer ${actor}`);
  const post = (path, body, actor = 'editor') => auth(api.post(path), actor).send(body);
  const get = (path, actor = 'reader') => auth(api.get(path), actor);
  const put = body => auth(api.put(snapshot), 'editor').send(body);

  async function pending(id, values) {
    const draft = (await post(proposals, proposalBody(id, values)).expect(200)).body;
    assert.equal(draft.status, 'draft');
    assert.equal(draft.proposalRevision, 1);
    return (await post(`${proposals}/${id}/submit`, { proposalRevision: 1 }).expect(200)).body;
  }

  it('protects a legacy profile, grants proposal and review rights separately, and activates only after approval', async function() {
    await api.get(snapshot).expect(401);
    await get(snapshot, 'outsider').expect(403);
    await post(proposals, proposalBody('p1'), 'reader').expect(403);
    await post(proposals, proposalBody('p1'), 'editor').expect(200);
    await post(`${proposals}/p1/review`, reviewBody('approve', 'early'), 'owner').expect(409);
    await post(`${proposals}/p1/submit`, { proposalRevision: 1 }, 'owner').expect(403);
    const submitted = await post(`${proposals}/p1/submit`, { proposalRevision: 1 }).expect(200);
    assert.equal(submitted.body.status, 'pending_review');
    assert.equal(submitted.body.workspaceId, 'workspace-a');
    assert.equal(submitted.body.profileId, 'profile-a');
    assert.deepEqual((await get(snapshot).expect(200)).body.rules, []);
    assert.deepEqual((await get(proposals).expect(200)).body.proposals, []);
    assert.equal((await get(proposals, 'owner').expect(200)).body.proposals.length, 1);
    await post(`${proposals}/p1/review`, reviewBody(), 'editor').expect(403);
    const first = await post(`${proposals}/p1/review`, reviewBody(), 'owner').expect(200);
    assert.equal(first.body.proposal.status, 'approved');
    assert.equal(first.body.proposal.proposalRevision, 3);
    assert.equal(first.body.scopeVersion, 1);
    assert.deepEqual(first.body.proposal.review, {
      ...reviewBody(), proposalId: 'p1', reviewerId: 'owner', reviewedAt: '1970-01-01T00:00:05.000Z'
    });
    const version = profile.rev;
    const replay = await post(`${proposals}/p1/review`, reviewBody(), 'owner').expect(200);
    assert.deepEqual(replay.body, first.body);
    assert.equal(profile.rev, version);
    const reused = await post(`${proposals}/p1/review`, reviewBody('reject'), 'owner').expect(409);
    assert.equal(reused.body.code, 'CORRECTION_REVIEW_KEY_REUSED');
    const rule = (await get(snapshot).expect(200)).body.rules[0];
    assert.deepEqual(rule, {
      ruleKey: 'daily-rule', proposedAction: 'replace', beforePictogramId: 'arasaac:3299',
      afterPictogramId: 'arasaac:3329', scopeVersion: 1, ruleRevision: 1, sourceProposalId: 'p1'
    });
    assert.equal(profile.corrections, undefined);
    assert.equal(encryption.open(profile.sealed, 'profile:profile-a').corrections.scopeVersion, 1);
    assert.ok(lines.every(line => JSON.parse(line).event === 'correction_governance'));
    assert.ok(lines.every(line => !line.includes('profile-a') && !line.includes('p1')));
  });

  it('withdraws only a pending proposal and keeps it out of active rules', async function() {
    await pending('withdraw-me');
    await post(`${proposals}/withdraw-me/withdraw`, { proposalRevision: 2 }, 'owner').expect(403);
    const result = await post(`${proposals}/withdraw-me/withdraw`, { proposalRevision: 2 }).expect(200);
    assert.equal(result.body.status, 'withdrawn');
    await post(`${proposals}/withdraw-me/review`, reviewBody(), 'owner').expect(409);
    assert.deepEqual((await get(snapshot).expect(200)).body.rules, []);
  });

  it('marks competing opposite decisions conflicted and permits a new proposal after rejection', async function() {
    await pending('reject-me');
    await pending('opposite');
    const rejected = await post(`${proposals}/reject-me/review`, reviewBody('reject'), 'owner').expect(200);
    assert.equal(rejected.body.proposal.status, 'rejected');
    const conflict = await post(`${proposals}/opposite/review`, reviewBody('approve', 'second'), 'owner').expect(409);
    assert.equal(conflict.body.proposal.status, 'conflicted');
    assert.equal(conflict.body.code, 'CORRECTION_RULE_CONFLICT');
    await pending('fresh');
    await post(`${proposals}/fresh/review`, reviewBody('approve', 'third'), 'owner').expect(200);
    assert.equal((await get(snapshot).expect(200)).body.rules[0].sourceProposalId, 'fresh');
  });

  it('allows one concurrent approval and records its competitor as conflicted', async function() {
    await pending('first');
    await pending('second');
    casBarrier = { arrivals: 0 };
    casBarrier.wait = new Promise(resolve => { casBarrier.release = resolve; });
    const results = await Promise.all([
      post(`${proposals}/first/review`, reviewBody('approve', 'first-review'), 'owner'),
      post(`${proposals}/second/review`, reviewBody('approve', 'second-review'), 'owner')
    ]);
    assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
    assert.equal(casRetries, 1);
    assert.equal(results.find(result => result.status === 409).body.proposal.status, 'conflicted');
    assert.equal((await get(snapshot).expect(200)).body.rules.length, 1);
  });

  for (const [kind, picture] of [['negation', '37183'], ['medication', '8163'], ['quantity', '29518'], ['quantity alias', '7209']]) {
    it(`blocks a server-resolved ${kind} rewrite before entering active rules`, async function() {
      await pending('unsafe', { beforePictogramId: `arasaac:${picture}` });
      const result = await post(`${proposals}/unsafe/review`, reviewBody(), 'owner').expect(409);
      assert.equal(result.body.code, 'CORRECTION_HIGH_RISK_BLOCKED');
      assert.equal(result.body.proposal.status, 'rejected');
      assert.equal(result.body.scopeVersion, 0);
      assert.deepEqual((await get(snapshot).expect(200)).body.rules, []);
      assert.ok(lines.some(line => JSON.parse(line).outcome === 'blocked'));
    });
  }

  it('rejects arbitrary pictogram identifiers and client labels', async function() {
    await post(proposals, proposalBody('unknown', { afterPictogramId: 'arasaac:9999999' })).expect(400);
    await post(proposals, { ...proposalBody('fake-label'), afterLabel: 'Synthetic text' }).expect(400);
    await post(proposals, proposalBody('future', { baseRevision: 2 })).expect(409);
  });

  it('revokes atomically, drops the active payload and rejects stale or forged write-backs', async function() {
    await pending('old');
    await pending('stale');
    await post(`${proposals}/old/review`, reviewBody(), 'owner').expect(200);
    const offline = (await get(snapshot).expect(200)).body;
    await put(offline).expect(200);
    await post(`${proposals}/old/revoke`, { scopeVersion: 1 }, 'editor').expect(403);
    const revoked = await post(`${proposals}/old/revoke`, { scopeVersion: 1 }, 'owner').expect(200);
    assert.equal(revoked.body.proposal.status, 'revoked');
    assert.equal(revoked.body.scopeVersion, 2);
    assert.deepEqual(revoked.body.rules, []);
    assert.deepEqual(revoked.body.tombstones, [
      { ruleKey: 'daily-rule', sourceProposalId: 'old', scopeVersion: 2, ruleRevision: 2 }
    ]);
    const rev = profile.rev;
    assert.deepEqual(
      (await post(`${proposals}/old/revoke`, { scopeVersion: 1 }, 'owner').expect(200)).body, revoked.body
    );
    await put(offline).expect(409);
    await put({ ...offline, scopeVersion: 2, tombstones: revoked.body.tombstones }).expect(409);
    const current = (await get(snapshot).expect(200)).body;
    await put({ ...current, workspaceId: 'another-workspace' }).expect(409);
    await put(current).expect(200);
    await post(proposals, proposalBody('old-device', { scopeVersion: 1 })).expect(409);
    assert.equal(profile.rev, rev);
    const stale = await post(`${proposals}/stale/review`, reviewBody('approve', 'stale-key'), 'owner').expect(409);
    assert.equal(stale.body.proposal.status, 'conflicted');
    const replay = await post(`${proposals}/old/review`, reviewBody(), 'owner').expect(200);
    assert.equal(replay.body.proposal.status, 'revoked');
    assert.deepEqual((await get(snapshot).expect(200)).body, current);
    await pending('new', { scopeVersion: 2, baseRevision: 2, proposedAction: 'remove', afterPictogramId: null });
    await post(`${proposals}/new/review`, reviewBody('approve', 'new-review'), 'owner').expect(200);
    const fresh = (await get(snapshot).expect(200)).body;
    assert.equal(fresh.rules[0].ruleRevision, 3);
    assert.equal(fresh.scopeVersion, 3);
    assert.equal(fresh.tombstones[0].ruleRevision, 2);
  });
});
