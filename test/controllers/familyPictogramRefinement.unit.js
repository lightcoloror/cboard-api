
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const sharp = require('sharp');
const { createIndependentPictogramEditor } = require('../../api/helpers/communicationPictogramGenerationProvider');
const { createConfirmedPictogramCache } = require('../../api/helpers/pictogramRegenPipeline');
const { composeMissingPictogram, planSymbolComposition } = require('../../api/helpers/pictogramComposer');
const { loadCleanMulberrySvg } = require('../../api/helpers/mulberryPartIndex');
const { createCompositionVisionVerifier, createFamilyPictogramComposition } = require('../../api/helpers/familyPictogramComposition');

const family = { actorId: 'actor-a', profileId: 'profile-a', scopeId: 'family-a' };
const otherFamily = { actorId: 'actor-b', profileId: 'profile-b', scopeId: 'family-b' };
const editInput = label => ({ label, refine: true, allowCloudEdit: true });
const env = {
  COMMUNICATION_PICTOGRAM_TIER2_ENABLED: 'true',
  COMMUNICATION_PICTOGRAM_TIER2_PUBLIC_TERMS: JSON.stringify(['打伞', '眼镜盒', '不要吃药', '降血压']),
  AI_IMAGE_MODEL: 'gpt-image-1',
  AI_IMAGE_API_KEY: 'fixture-editor-key',
  AI_IMAGE_BASE_URL: 'https://images.example/v1',
  AI_API_KEY: 'fixture-text-key',
  AI_BASE_URL: 'https://vision.example/v1'
};
const hash = buffer => crypto.createHash('sha256').update(buffer).digest('hex');
const white = '#ffffff';

function picture(panel = false, swap = false, variant = '') {
  const left = '<rect x="55" y="22" width="40" height="105" fill="#001369"/>';
  const repeating = '<rect x="215" y="22" width="40" height="105" fill="#001369"/>';
  const right = '<circle cx="235" cy="75" r="44" fill="#ff5014"/>';
  const content = panel ? left + (swap ? repeating : right) : variant || left;
  const width = panel ? 320 : 160;
  return sharp(Buffer.from('<svg width="' + width + '" height="160" xmlns="http://www.w3.org/2000/svg">' + content + '</svg>'))
    .flatten({ background: white }).png().toBuffer();
}

function harness(output, visionGuess, { editorUsage = { total_tokens: 150 }, visionUsage = { total_tokens: 50 } } = {}) {
  const calls = { edit: [], vision: [], usage: [], marks: 0 };
  const onUsage = async event => calls.usage.push(event);
  const markStarted = () => { calls.marks += 1; };
  const editor = createIndependentPictogramEditor({ env, sdk: { OpenAI: class {
    constructor(opts) {
      assert.strictEqual(opts.apiKey, 'fixture-editor-key');
      assert.strictEqual(opts.baseURL, 'https://images.example/v1');
      this.images = { edit: async (body, opts) => {
        calls.edit.push({ body, opts });
        return { data: [{ b64_json: output.toString('base64') }], usage: editorUsage };
      } };
    }
  } } });
  const verify = createCompositionVisionVerifier({ model: 'deepseek-flash', client: {
    chat: { completions: { create: async (body, opts) => {
      calls.vision.push({ body, opts });
      return { id: 'fixture-model-response', usage: visionUsage,
        choices: [{ message: { content: JSON.stringify(visionGuess) } }] };
    } } }
  } }, onUsage, markStarted, { requireUsage: true });
  return { calls, verify, refinement: { env, editor, markStarted, onUsage } };
}

describe('Family pictogram Tier 2 dual reference and reviewed media', function() {
  let service;
  beforeEach(function() {
    service = createFamilyPictogramComposition({ cache: createConfirmedPictogramCache() });
  });
  afterEach(function() { service.close(); });

  it('edits with genuine layout first and original Mulberry second, then checks both exact saved GIF frames', async function() {
    const output = await picture(true);
    const { calls, verify, refinement } = harness(output,
      { guesses: ['打伞'], sequenceConsistent: true, containsReadableText: false });
    const draft = await service.draft(editInput('打伞'), family, verify, null, refinement);
    assert.strictEqual(draft.status, 'ready_for_caregiver_confirm', JSON.stringify(draft));
    assert.strictEqual(draft.tier, 'tier2');
    assert.strictEqual(draft.mimeType, 'image/gif');
    assert.strictEqual(draft.gate.reviewMode, 'ordered-gif-frames');
    assert.strictEqual(draft.source, 'local-composition');
    assert.strictEqual(draft.useScope, 'family-private');

    const { body: request, opts } = calls.edit[0];
    assert.strictEqual(request.image.length, 2);
    assert.deepStrictEqual(request.image.map(file => file.name), ['01-layout.png', '02-mulberry.png']);
    assert.strictEqual(request.size, '1536x1024');
    assert.strictEqual(opts.maxRetries, 0);
    assert.strictEqual(opts.timeout, 28000);
    assert.strictEqual(calls.vision[0].opts.timeout, 12000);
    assert(!request.prompt.includes(family.profileId) && !request.prompt.includes(family.actorId));
    const [seenLayout, seenOriginal] = await Promise.all(request.image.map(async file => Buffer.from(await file.arrayBuffer())));
    const recipe = planSymbolComposition('打伞');
    const composed = await composeMissingPictogram('打伞', {
      recipe, format: 'png', includeLabel: false, includeNoLabelPng: true
    });
    const renderRef = bytes => sharp(bytes).resize(300, 300, { fit: 'contain', background: white })
      .flatten({ background: white }).png({ compressionLevel: 9 }).toBuffer();
    assert.deepStrictEqual(seenLayout, await renderRef(composed.noLabelPngBuffer));
    assert.deepStrictEqual(seenOriginal, await renderRef(Buffer.from(loadCleanMulberrySvg(recipe.referencePartId))));
    assert(!seenLayout.equals(seenOriginal));
    const finalBytes = Buffer.from(draft.imageBase64, 'base64');
    assert.strictEqual(hash(finalBytes), draft.gate.sha256);
    const requestFrames = calls.vision[0].body.messages[0].content;
    assert.strictEqual(requestFrames.length, 3);
    assert(!JSON.stringify(requestFrames).includes('打伞'));
    const frames = await Promise.all([0, 1].map(page => sharp(finalBytes, { page, pages: 1 }).png().toBuffer()));
    assert(!frames[0].equals(frames[1]));
    frames.forEach((frame, page) => assert.strictEqual(requestFrames[page].image_url.url,
      'data:image/png;base64,' + frame.toString('base64')));
    assert.deepStrictEqual(calls.usage.map(row => [row.operation, row.usage.total_tokens]),
      [['pictogram-composition-edit', 150], ['pictogram-composition-review', 50]]);
    assert.strictEqual(calls.marks, 2);

    await assert.rejects(service.confirm({ draftId: draft.draftId }, otherFamily), { status: 404 });
    await assert.rejects(service.confirm({ draftId: draft.draftId, sha256: draft.sha256 }, family), { status: 400 });
    const saved = await service.confirm({ draftId: draft.draftId }, family);
    assert.strictEqual(saved.sha256, draft.sha256);
    assert.strictEqual(saved.imageBase64, draft.imageBase64);
    assert.strictEqual((await service.draft(editInput('打伞'), { ...family, actorId: 'another' }, null, null,
      { env })).status, 'cache_hit');
    await assert.rejects(service.draft(editInput('打伞'), otherFamily, null, null, { env }), { code: 'COMPOSITION_EDITOR_REQUIRED' });
    assert.strictEqual((await service.draft({ label: '打伞' }, family)).status, 'pending_manual_review');
    assert.strictEqual(calls.edit.length, 1);
    assert.strictEqual(calls.vision.length, 1);
  });

  it('reviews and stores the same PNG raster of final SVG, with no post-review label overlay', async function() {
    const { verify, refinement, calls } = harness(await picture(), { guesses: ['降血压'], containsReadableText: false });
    const draft = await service.draft(editInput('降血压'), family, verify, null, refinement);
    assert.strictEqual(draft.status, 'ready_for_caregiver_confirm', JSON.stringify(draft));
    assert.strictEqual(draft.mimeType, 'image/png');
    assert.strictEqual(draft.gate.reviewMode, 'final-svg-raster');
    assert.match(draft.gate.vectorSha256, /^[a-f0-9]{64}$/);
    assert.strictEqual(draft.sha256, draft.gate.sha256);
    assert.strictEqual(calls.vision[0].body.messages[0].content[0].image_url.url,
      'data:image/png;base64,' + draft.imageBase64);
    assert.strictEqual((await service.confirm({ draftId: draft.draftId }, family)).sha256, draft.sha256);
  });

  it('fails closed before cloud disclosure for disabled, missing consent, private labels, absent editor or missing vision', async function() {
    const { verify, refinement, calls } = harness(await picture(true),
      { guesses: ['打伞'], sequenceConsistent: true, containsReadableText: false });
    const input = editInput('打伞');
    for (const [body, vlm, config, code] of [
      [input, verify, { ...refinement, env: {} }, 'COMPOSITION_TIER2_DISABLED'],
      [{ ...input, allowCloudEdit: false }, verify, refinement, 'COMPOSITION_CLOUD_EDIT_CONSENT_REQUIRED'],
      [editInput('小林'), verify, refinement, 'COMPOSITION_REFINEMENT_PUBLIC_LABEL_REQUIRED'],
      [{ ...input, imageBase64: 'test' }, verify, refinement, 'INVALID_COMPOSITION_LABEL'],
      [input, verify, { ...refinement, editor: null }, 'COMPOSITION_EDITOR_REQUIRED'],
      [input, null, refinement, 'COMPOSITION_VISION_UNAVAILABLE']
    ]) await assert.rejects(service.draft(body, family, vlm, null, config), { code });
    assert.strictEqual(calls.marks, 0);
  });

  it('keeps text, wrong polarity, incomplete animation, missing metering and malformed media out of confirmation', async function() {
    const sprite = await picture(true);
    for (const [label, output, guess, reason, opts] of [
      ['打伞', sprite, { guesses: ['打伞'], sequenceConsistent: false, containsReadableText: false }, 'frame_sequence_unconfirmed'],
      ['打伞', sprite, { guesses: ['打伞'], sequenceConsistent: true, containsReadableText: true }, 'readable_text_not_ruled_out'],
      ['打伞', sprite, { guesses: ['我不想打伞'], sequenceConsistent: true, containsReadableText: false }, 'refinement_wording_mismatch'],
      ['打伞', sprite, { guesses: ['打伞'], sequenceConsistent: true }, 'readable_text_not_ruled_out'],
      ['不要吃药', await picture(), { guesses: ['吃药'], containsReadableText: false }, 'refinement_polarity_mismatch'],
      ['打伞', await picture(true, true), {}, 'refinement_media_invalid'],
      ['打伞', sprite, {}, 'editor_usage_unavailable', { editorUsage: { input_tokens: 6 } }],
      ['打伞', sprite, {}, 'editor_usage_unavailable', { editorUsage: { input_tokens: 90, output_tokens: 60, total_tokens: 30 } }],
      ['打伞', sprite, {}, 'editor_usage_unavailable', { editorUsage: { input_tokens: 600000000, output_tokens: 600000000 } }],
      ['打伞', sprite, { guesses: ['打伞'], sequenceConsistent: true, containsReadableText: false }, 'vision_usage_unavailable',
        { visionUsage: { prompt_tokens: 6 } }]
    ]) {
      const { verify, refinement, calls } = harness(output, guess, opts);
      const response = await service.draft(editInput(label), family, verify, null, refinement);
      assert.strictEqual(response.gate.reason, reason, JSON.stringify(response));
      assert.strictEqual(response.gate.passed, false);
      assert.strictEqual(response.draftId, undefined);
      assert.strictEqual(response.imageBase64, undefined);
      if (reason === 'editor_usage_unavailable') assert.strictEqual(calls.vision.length, 0);
    }
  });

  it('recovers only exact live family, actor and profile draft bytes and expires the pointer on restart', async function() {
    const { verify, refinement, calls } = harness(await picture(), { guesses: ['降血压'], containsReadableText: false });
    const input = editInput('降血压');
    const draft = await service.draft(input, family, verify, null, refinement);
    const receipt = { status: draft.status, draftId: draft.draftId, sha256: draft.sha256 };
    assert.deepStrictEqual(service.recoverRefinement(receipt, input, family), draft);
    for (const [scope, hashOverride] of [
      [otherFamily, receipt.sha256],
      [{ ...family, profileId: 'other-profile' }, receipt.sha256],
      [{ ...family, actorId: 'other-actor' }, receipt.sha256],
      [family, 'b'.repeat(64)]
    ]) assert.throws(() => service.recoverRefinement({ ...receipt, sha256: hashOverride }, input, scope),
      { code: 'COMPOSITION_REFINEMENT_PREVIEW_EXPIRED' });
    await service.confirm({ draftId: draft.draftId }, family);
    const cached = await service.draft(input, family, null, null, { env });
    assert.deepStrictEqual(service.recoverRefinement({ status: 'cache_hit', sha256: cached.sha256 }, input, family), cached);
    assert.strictEqual(calls.edit.length, 1);
    assert.strictEqual(calls.vision.length, 1);
    service.close();
    service = createFamilyPictogramComposition({ cache: createConfirmedPictogramCache() });
    assert.throws(() => service.recoverRefinement(receipt, input, family),
      { code: 'COMPOSITION_REFINEMENT_PREVIEW_EXPIRED' });
  });

  it('never replaces another caregiver draft already committed for the same family and public label', async function() {
    const first = harness(await picture(), { guesses: ['降血压'], containsReadableText: false });
    const second = harness(await picture(false, false, '<circle cx="80" cy="80" r="42" fill="#fa503c"/>'),
      { guesses: ['降血压'], containsReadableText: false });
    const a = await service.draft(editInput('降血压'), family, first.verify, null, first.refinement);
    const b = await service.draft(editInput('降血压'), family, second.verify, null, second.refinement);
    assert.notStrictEqual(a.sha256, b.sha256);
    const receipts = await Promise.allSettled([a, b].map(draft => service.confirm({ draftId: draft.draftId }, family)));
    const winners = receipts.filter(receipt => receipt.status === 'fulfilled');
    const losers = receipts.filter(receipt => receipt.status === 'rejected');
    assert.strictEqual(winners.length, 1);
    assert.strictEqual(losers[0].reason.code, 'COMPOSITION_ALREADY_CONFIRMED');
    assert.strictEqual((await service.draft(editInput('降血压'), family, null, null, { env })).sha256, winners[0].value.sha256);
  });

  it('refuses a shared text credential and identical editor references without calling the SDK', async function() {
    const raw = await picture();
    const { refinement, calls } = harness(raw, {});
    assert.strictEqual(createIndependentPictogramEditor({ env: { ...env, AI_IMAGE_API_KEY: env.AI_API_KEY,
      AI_IMAGE_BASE_URL: env.AI_BASE_URL } }), null);
    assert.strictEqual(createIndependentPictogramEditor({ env: { ...env, AI_IMAGE_BASE_URL: '' } }), null);
    await assert.rejects(refinement.editor.editFromReference({ label: '打伞', layoutPngBuffer: raw,
      originalPngBuffer: raw, isAnimatedAction: true }), { status: 422 });
    assert.strictEqual(calls.edit.length, 0);
  });

  it('routes 不想吃药 with dual references, negate_thought static prompt guidance, confirmation, and cross-family isolation', async function() {
    const r23Env = { ...env, COMMUNICATION_PICTOGRAM_TIER2_PUBLIC_TERMS: JSON.stringify(['打伞', '眼镜盒', '不想吃药', '降血压']) };
    const { verify, refinement, calls } = harness(await picture(), { guesses: ['不想吃药'], containsReadableText: false });
    refinement.env = r23Env;
    const draft = await service.draft(editInput('不想吃药'), family, verify, null, refinement);
    assert.strictEqual(draft.status, 'ready_for_caregiver_confirm', JSON.stringify(draft));
    assert.strictEqual(draft.mimeType, 'image/png');
    assert.strictEqual(draft.gate.reviewMode, 'final-svg-raster');

    const { body: request } = calls.edit[0];
    assert.deepStrictEqual(request.image.map(file => file.name), ['01-layout.png', '02-mulberry.png']);
    assert.strictEqual(request.size, '1024x1024');
    assert(request.prompt.includes('extra-thick uniform black outlines'));
    assert(request.prompt.includes('turning their head away'));
    assert(!request.prompt.includes(family.profileId) && !request.prompt.includes(family.actorId));

    const [seenLayout, seenOriginal] = await Promise.all(request.image.map(async file => Buffer.from(await file.arrayBuffer())));
    const recipe = planSymbolComposition('不想吃药');
    assert.strictEqual(recipe.op, 'negate_thought');
    const composed = await composeMissingPictogram('不想吃药', { recipe, format: 'png', includeLabel: false, includeNoLabelPng: true });
    const renderRef = bytes => sharp(bytes).resize(300, 300, { fit: 'contain', background: white })
      .flatten({ background: white }).png({ compressionLevel: 9 }).toBuffer();
    assert.deepStrictEqual(seenLayout, await renderRef(composed.noLabelPngBuffer));
    assert.deepStrictEqual(seenOriginal, await renderRef(Buffer.from(loadCleanMulberrySvg(recipe.referencePartId))));
    assert(!seenLayout.equals(seenOriginal));

    const confirmed = await service.confirm({ draftId: draft.draftId }, family);
    assert.strictEqual(confirmed.sha256, draft.sha256);
    const readHit = service.readConfirmedRefinement({ label: '不想吃药' }, { ...family, actorId: 'other-member' }, r23Env);
    assert.strictEqual(readHit.status, 'cache_hit');
    assert.strictEqual(readHit.sha256, draft.sha256);
    assert.throws(() => service.readConfirmedRefinement({ label: '不想吃药' }, otherFamily, r23Env),
      { code: 'COMPOSITION_CONFIRMED_NOT_FOUND' });
    assert.strictEqual(calls.edit.length, 1);
    assert.strictEqual(calls.vision.length, 1);
  });

  it('blocks 不想吃药 polarity reversals, modal confusions, unrelated guesses, and readable text', async function() {
    const r23Env = { ...env, COMMUNICATION_PICTOGRAM_TIER2_PUBLIC_TERMS: JSON.stringify(['不想吃药']) };
    const staticRaw = await picture();
    for (const [guess, expectedReason] of [
      [{ guesses: ['吃药'], containsReadableText: false }, 'refinement_polarity_mismatch'],
      [{ guesses: ['正在吃药'], containsReadableText: false }, 'refinement_polarity_mismatch'],
      [{ guesses: ['不能吃药'], containsReadableText: false }, 'forbidden_confusion'],
      [{ guesses: ['不要吃药'], containsReadableText: false }, 'forbidden_confusion'],
      [{ guesses: ['禁止吃药'], containsReadableText: false }, 'forbidden_confusion'],
      [{ guesses: ['停药'], containsReadableText: false }, 'refinement_polarity_mismatch'],
      [{ guesses: ['禁止酒驾'], containsReadableText: false }, 'unrelated_guesses'],
      [{ guesses: ['拒绝毒品', '禁毒'], containsReadableText: false }, 'unrelated_guesses'],
      [{ guesses: ['讲解演示', '教学', '展示方案'], containsReadableText: false }, 'refinement_polarity_mismatch'],
      [{ guesses: ['不想吃药'], containsReadableText: true }, 'readable_text_not_ruled_out']
    ]) {
      const { verify, refinement } = harness(staticRaw, guess);
      refinement.env = r23Env;
      const blocked = await service.draft(editInput('不想吃药'), family, verify, null, refinement);
      assert.strictEqual(blocked.status, 'blocked', JSON.stringify(blocked));
      assert.strictEqual(blocked.gate.passed, false);
      assert.strictEqual(blocked.gate.reason, expectedReason);
      assert.strictEqual(blocked.draftId, undefined);
      assert.strictEqual(blocked.imageBase64, undefined);
    }
  });

  it('retains reviewed 不想吃药 aliases only on Tier 2 top1 exact match and rejects all negative controls and Tier 1', async function() {
    const r23Env = { ...env, COMMUNICATION_PICTOGRAM_TIER2_PUBLIC_TERMS: JSON.stringify(['打伞', '不想吃药']) };
    const staticRaw = await picture();
    for (const aliasGuess of [['拒绝药物', '拒绝吃药', '对药物说不'], ['拒绝吃药']]) {
      const { verify, refinement } = harness(staticRaw, { guesses: aliasGuess, containsReadableText: false });
      refinement.env = r23Env;
      const draft = await service.draft(editInput('不想吃药'), family, verify, null, refinement);
      assert.strictEqual(draft.status, 'ready_for_caregiver_confirm', JSON.stringify(draft));
      assert.strictEqual(draft.gate.passed, true);
      assert.strictEqual(draft.gate.reason, 'top1_exact');
    }

    for (const [label, guess, expectedReason, opts] of [
      ['不想吃药', { guesses: ['不要看病', '拒绝药物'], containsReadableText: false }, 'top3_exact'],
      ['不想吃药', { guesses: ['吃药', '拒绝吃药'], containsReadableText: false }, 'refinement_polarity_mismatch'],
      ['不想吃药', { guesses: ['医生拒绝吃药'], containsReadableText: false }, 'refinement_polarity_mismatch'],
      ['不想吃药', { guesses: ['拒绝吃药吧'], containsReadableText: false }, 'refinement_wording_mismatch'],
      ['不想吃药', { guesses: ['拒绝药物包装'], containsReadableText: false }, 'refinement_wording_mismatch'],
      ['不想吃药', { guesses: ['拒绝药物', '拒绝吃药'], containsReadableText: true }, 'readable_text_not_ruled_out'],
      ['不想吃药', { guesses: ['拒绝药物'], containsReadableText: false }, 'vision_usage_unavailable', { visionUsage: null }],
      ['打伞', { guesses: ['拒绝打伞'], sequenceConsistent: true, containsReadableText: false }, 'refinement_polarity_mismatch']
    ]) {
      const targetRaw = label === '打伞' ? await picture(true) : staticRaw;
      const { verify, refinement } = harness(targetRaw, guess, opts);
      refinement.env = r23Env;
      const blocked = await service.draft(editInput(label), family, verify, null, refinement);
      assert.strictEqual(blocked.status, 'blocked', JSON.stringify(blocked));
      assert.strictEqual(blocked.gate.passed, false);
      assert.strictEqual(blocked.gate.reason, expectedReason);
      assert.strictEqual(blocked.draftId, undefined);
      assert.strictEqual(blocked.imageBase64, undefined);
    }

    const tier1Verify = createCompositionVisionVerifier({ model: 'deepseek-flash', client: {
      chat: { completions: { create: async () => ({ id: 'tier1-drug-fixture', usage: { total_tokens: 30 },
        choices: [{ message: { content: '拒绝药物' } }] }) } }
    } }, async () => {}, () => {}, { requireUsage: true });
    const tier1 = await service.draft({ label: '不想吃药' }, family, tier1Verify);
    assert.strictEqual(tier1.gate.passed, false);
    assert.strictEqual(tier1.gate.reason, 'shared_morpheme');
    assert.strictEqual(tier1.draftId, undefined);
  });

  it('keeps 眼镜盒 action mixing and bare-object confusion blocked', async function() {
    const sprite = await picture(true);
    for (const [guess, expectedReason] of [
      [{ guesses: ['眼镜盒开合', '眼镜放入盒中'], sequenceConsistent: true, containsReadableText: false }, 'refinement_wording_mismatch'],
      [{ guesses: ['眼镜放入盒中'], sequenceConsistent: true, containsReadableText: false }, 'forbidden_confusion'],
      [{ guesses: ['眼镜'], sequenceConsistent: true, containsReadableText: false }, 'forbidden_confusion']
    ]) {
      const { verify, refinement } = harness(sprite, guess);
      const blocked = await service.draft(editInput('眼镜盒'), family, verify, null, refinement);
      assert.strictEqual(blocked.status, 'blocked', JSON.stringify(blocked));
      assert.strictEqual(blocked.gate.passed, false);
      assert.strictEqual(blocked.gate.reason, expectedReason);
      assert.strictEqual(blocked.draftId, undefined);
      assert.strictEqual(blocked.imageBase64, undefined);
    }
  });

  it('retains R22 reviewed 打伞 alias only on Tier 2 top1 exact match and rejects all negative controls', async function() {
    const sprite = await picture(true);
    const positive = harness(sprite, { guesses: ['撑伞挡雨', '下雨打伞'], sequenceConsistent: true, containsReadableText: false });
    const draft = await service.draft(editInput('打伞'), family, positive.verify, null, positive.refinement);
    assert.strictEqual(draft.status, 'ready_for_caregiver_confirm');
    assert.strictEqual(draft.gate.passed, true);

    for (const [guess, expectedReason, opts] of [
      [{ guesses: ['下雨', '撑伞挡雨'], sequenceConsistent: true, containsReadableText: false }, 'top3_exact'],
      [{ guesses: ['正在撑伞挡雨'], sequenceConsistent: true, containsReadableText: false }, 'refinement_wording_mismatch'],
      [{ guesses: ['不撑伞挡雨'], sequenceConsistent: true, containsReadableText: false }, 'refinement_polarity_mismatch'],
      [{ guesses: ['撑伞挡雨'], sequenceConsistent: false, containsReadableText: false }, 'frame_sequence_unconfirmed'],
      [{ guesses: ['撑伞挡雨'], sequenceConsistent: true, containsReadableText: true }, 'readable_text_not_ruled_out'],
      [{ guesses: ['撑伞挡雨'], sequenceConsistent: true, containsReadableText: false }, 'vision_usage_unavailable', { visionUsage: null }]
    ]) {
      const { verify, refinement } = harness(sprite, guess, opts);
      const blocked = await service.draft(editInput('打伞'), family, verify, null, refinement);
      assert.strictEqual(blocked.status, 'blocked', JSON.stringify(blocked));
      assert.strictEqual(blocked.gate.passed, false);
      assert.strictEqual(blocked.gate.reason, expectedReason);
      assert.strictEqual(blocked.draftId, undefined);
    }

    const tier1Verify = createCompositionVisionVerifier({ model: 'deepseek-flash', client: {
      chat: { completions: { create: async () => ({ id: 'tier1-fixture', usage: { total_tokens: 30 },
        choices: [{ message: { content: '撑伞挡雨' } }] }) } }
    } }, async () => {}, () => {}, { requireUsage: true });
    const tier1 = await service.draft({ label: '打伞' }, family, tier1Verify);
    assert.strictEqual(tier1.gate.passed, false);
    assert.strictEqual(tier1.gate.reason, 'shared_morpheme');
    assert.strictEqual(tier1.draftId, undefined);
  });

  it('propagates refinement deadline errors without falling back or caching', async function() {
    const { verify, refinement } = harness(await picture(), { guesses: ['不想吃药'], containsReadableText: false });
    refinement.env = { ...env, COMMUNICATION_PICTOGRAM_TIER2_PUBLIC_TERMS: JSON.stringify(['不想吃药']) };
    refinement.editor = {
      model: 'gpt-image-1',
      provider: 'openai-compatible',
      async editFromReference() {
        throw Object.assign(new Error('COMPOSITION_REFINEMENT_DEADLINE'), {
          status: 504,
          code: 'COMPOSITION_REFINEMENT_DEADLINE'
        });
      }
    };
    await assert.rejects(service.draft(editInput('不想吃药'), family, verify, null, refinement), {
      status: 504,
      code: 'COMPOSITION_REFINEMENT_DEADLINE'
    });
  });
});
