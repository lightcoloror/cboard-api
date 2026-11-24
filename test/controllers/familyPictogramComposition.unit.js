'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createConfirmedPictogramCache } = require('../../api/helpers/pictogramRegenPipeline');
const {
  createCompositionRecipePlanner, createCompositionVisionVerifier, createFamilyPictogramComposition, resolveFamilyPictogramScope
} = require('../../api/helpers/familyPictogramComposition');

const a = { actorId: 'actor-a', profileId: 'profile-a', scopeId: 'family-a' };
const b = { actorId: 'actor-b', profileId: 'profile-b', scopeId: 'family-b' };

function mockVision(content, onCall = () => {}) {
  return createCompositionVisionVerifier({
    model: 'deepseek-flash', client: { chat: { completions: { create: async (body, opts) => {
      onCall(body, opts);
      return { id: 'fixture-vision-1', usage: { total_tokens: 20 }, choices: [{ message: { content } }] };
    } } } }
  }, async () => {}, () => {});
}

describe('Family local pictogram composition', function() {
  it('uses anonymous actual image bytes, binds exact caregiver draft and preserves same family reuse after reopening SQLite', async function() {
    const file = path.join(os.tmpdir(), `tuyujia-family-composition-${crypto.randomUUID()}.sqlite`);
    let service = createFamilyPictogramComposition({ cache: createConfirmedPictogramCache({ dbPath: file }) });
    try {
      let seen;
      const draft = await service.draft({ label: '打伞' }, a, mockVision('打伞', (body, options) => {
        seen = body;
        assert.strictEqual(options.maxRetries, 0);
      }));
      assert.strictEqual(draft.status, 'ready_for_caregiver_confirm');
      assert(draft.draftId);
      assert.strictEqual(draft.gate.responseId, 'fixture-vision-1');
      assert.strictEqual(draft.sha256, draft.gate.sha256);
      assert(!JSON.stringify(seen).includes('打伞'));
      assert.strictEqual(seen.messages[0].content[0].image_url.url, `data:image/png;base64,${draft.imageBase64}`);
      assert.strictEqual(service.recoverConfirmedTier1({ label: '打伞' }, a), null);
      await assert.rejects(service.confirm({ draftId: draft.draftId }, b), { status: 404 });
      await assert.rejects(service.confirm({ draftId: draft.draftId, imageBase64: 'QUJD' }, a), { status: 400 });
      const confirmed = await service.confirm({ draftId: draft.draftId }, a);
      assert.strictEqual(confirmed.sha256, draft.sha256);
      assert.deepStrictEqual(await service.confirm({ draftId: draft.draftId }, a), confirmed);
      service.close();
      service = createFamilyPictogramComposition({ cache: createConfirmedPictogramCache({ dbPath: file }) });
      const reused = await service.draft({ label: '打伞' }, { ...a, actorId: 'another-caregiver' }, async () => assert.fail());
      assert.deepStrictEqual(service.recoverConfirmedTier1({ label: '打伞' }, a), reused);
      assert.strictEqual(service.recoverConfirmedTier1({ label: '打伞' }, b), null);
      assert.throws(() => service.recoverConfirmedTier1({ label: '打伞', refine: true }, a), { status: 400 });
      assert.strictEqual(reused.status, 'cache_hit');
      assert.strictEqual(reused.sha256, draft.sha256);
      assert.strictEqual(reused.imageBase64, draft.imageBase64);
      const other = await service.draft({ label: '打伞' }, b);
      assert.strictEqual(other.status, 'pending_manual_review');
      assert.strictEqual(other.draftId, undefined);
    } finally {
      service.close();
      fs.rmSync(file, { force: true });
    }
  });

  it('blocks loss of negation and never mints a token for an uncertain or unverified drawing', async function() {
    const service = createFamilyPictogramComposition({ cache: createConfirmedPictogramCache({ dbPath: ':memory:' }) });
    try {
      const wrong = await service.draft({ label: '不要吃药' }, a, mockVision('吃药'));
      assert.strictEqual(wrong.status, 'blocked');
      assert.strictEqual(wrong.gate.reason, 'negation_swallowed');
      assert.strictEqual(wrong.imageBase64, undefined);
      assert.strictEqual(wrong.draftId, undefined);
      const pending = await service.draft({ label: '眼镜盒' }, a);
      assert.strictEqual(pending.status, 'pending_manual_review');
      assert(!pending.gate.passed);
      assert.strictEqual(pending.draftId, undefined);
      const opposite = await service.draft({ label: '眼镜盒' }, a, mockVision('眼镜'));
      assert.strictEqual(opposite.status, 'blocked');
      assert.strictEqual(opposite.draftId, undefined);
    } finally { service.close(); }
  });

  const plannerLabel = '眼镜收纳袋';
  const plannerEnv = {
    COMMUNICATION_PICTOGRAM_RECIPE_PLANNER_ENABLED: 'true',
    COMMUNICATION_PICTOGRAM_RECIPE_PUBLIC_TERMS: JSON.stringify([plannerLabel])
  };

  function mockPlanner(raw, { env = plannerEnv, usage = { total_tokens: 20 }, onCall = () => {} } = {}) {
    return createCompositionRecipePlanner({ model: 'deepseek-flash', client: { chat: { completions: {
      create: async (body, options) => {
        onCall(body, options);
        return { id: 'fixture-plan-1', usage, choices: [{ message: { content: JSON.stringify(raw) } }] };
      }
    } } } }, async () => {}, () => {}, env);
  }

  it('plans one short public recipe, then independently verifies the PNG and bypasses both steps on confirmed reuse', async function() {
    const service = createFamilyPictogramComposition({ cache: createConfirmedPictogramCache({ dbPath: ':memory:' }) });
    try {
      let plans = 0;
      let checks = 0;
      const raw = { op: 'container_put', head: 'glasses', context: 'cleaning_box', needsRegen: false };
      const planner = mockPlanner(raw, { onCall(body, options) {
        plans += 1;
        assert.strictEqual(body.max_tokens, 75);
        assert.strictEqual(options.maxRetries, 0);
        assert(body.messages[1].content.includes(plannerLabel));
        assert(body.messages[1].content.includes('glasses'));
        assert(!body.messages[1].content.includes('actor-a'));
        assert(!JSON.stringify(body).includes('image_url'));
      } });
      const verifier = mockVision(plannerLabel, body => {
        checks += 1;
        assert(!JSON.stringify(body).includes(plannerLabel));
      });
      const draft = await service.draft({ label: plannerLabel }, a, verifier, planner);
      assert.strictEqual(draft.status, 'ready_for_caregiver_confirm');
      assert.deepStrictEqual(draft.planner, { used: true, model: 'deepseek-flash', responseId: 'fixture-plan-1',
        maxTokens: 75, reason: 'recipe_accepted' });
      assert.strictEqual(draft.sha256, draft.gate.sha256);
      const saved = await service.confirm({ draftId: draft.draftId }, a);
      const reused = await service.draft({ label: plannerLabel }, a, verifier, planner);
      assert.strictEqual(reused.status, 'cache_hit');
      assert.strictEqual(reused.sha256, saved.sha256);
      assert.deepStrictEqual([plans, checks], [1, 1]);
    } finally { service.close(); }
  });

  it('sends no non-allowlisted label or request when the planner is disabled, unsafe, or has no visual provider', async function() {
    const service = createFamilyPictogramComposition({ cache: createConfirmedPictogramCache({ dbPath: ':memory:' }) });
    try {
      const forbiddenCall = () => assert.fail('unexpected planner egress');
      const planner = mockPlanner({}, { onCall: forbiddenCall });
      const disabled = mockPlanner({}, { env: {}, onCall: forbiddenCall });
      const invalid = mockPlanner({}, { env: { ...plannerEnv, COMMUNICATION_PICTOGRAM_RECIPE_PUBLIC_TERMS: '[null]' }, onCall: forbiddenCall });
      assert.strictEqual(disabled, null);
      assert.strictEqual(invalid, null);
      const noProvider = await service.draft({ label: plannerLabel }, a, null, planner);
      assert.strictEqual(noProvider.status, 'pending_manual_review');
      assert.strictEqual(noProvider.draftId, undefined);
      const privateCandidate = await service.draft({ label: '床边手机架' }, a, mockVision('床边手机架'), planner);
      assert.strictEqual(privateCandidate.status, 'pending_manual_review');
      assert.strictEqual(privateCandidate.planner, undefined);
      await assert.rejects(service.draft({ label: plannerLabel, publicTerms: ['另一个人名'] }, a, mockVision(plannerLabel), planner), { status: 400 });
    } finally { service.close(); }
  });

  it('blocks an invented part, a deliberate regeneration request, and missing planner usage before any vision confirmation', async function() {
    const service = createFamilyPictogramComposition({ cache: createConfirmedPictogramCache({ dbPath: ':memory:' }) });
    const noVision = async () => assert.fail('unverified recipe reached vision');
    try {
      const raw = { op: 'container_put', head: 'glasses', context: 'cleaning_box', needsRegen: false };
      for (const [planner, reason] of [
        [mockPlanner({ ...raw, head: 'nonexistent-part' }), 'hallucinated_or_disallowed_part'],
        [mockPlanner({ ...raw, needsRegen: true }), 'recipe_needs_regeneration'],
        [mockPlanner(raw, { usage: { prompt_tokens: 20 } }), 'planner_usage_unavailable']
      ]) {
        const draft = await service.draft({ label: plannerLabel }, a, noVision, planner);
        assert.strictEqual(draft.status, 'pending_manual_review');
        assert.strictEqual(draft.draftId, undefined);
        assert.strictEqual(draft.planner.used, false);
        assert.strictEqual(draft.planner.reason, reason);
      }
    } finally { service.close(); }
  });

  it('derives authority from authenticated profile grants, ignores posted scope and requires family edit entitlement', async function() {
    const req = { get: () => 'pa', user: { id: 'aa' }, body: { familyId: 'client-family' } };
    const runtime = { profiles: async actor => {
      assert.strictEqual(actor, 'aa');
      return [{ id: 'pa', familyId: 'server-family', permissions: ['read', 'library.edit'] }];
    }, entitlements: async () => ({ syncWrite: true }) };
    const valid = await resolveFamilyPictogramScope(req, runtime);
    assert.strictEqual(valid.scopeId, `composition-family:${crypto.createHash('sha256').update('server-family').digest('hex')}`);
    await assert.rejects(resolveFamilyPictogramScope({ ...req, get: () => 'pb' }, runtime), { status: 403 });
    await assert.rejects(resolveFamilyPictogramScope(req, { ...runtime,
      profiles: async () => [{ id: 'pa', familyId: 'server-family', permissions: ['read'] }]
    }), { status: 403 });
  });
});
