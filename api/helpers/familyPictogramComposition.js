'use strict';

const crypto = require('crypto');
const path = require('path');
const {
  createConfirmedPictogramCache, prepareReferenceEditInputs, prepareTier2ReviewMedia
} = require('./pictogramRegenPipeline');
const { createAutoBgeEmbedder, createHttpBgeEmbedder } = require('./mulberryBgeEmbedder');
const { MAX_TOKENS_PER_RESPONSE } = require('./communicationAiUsage');
const { searchMulberryParts } = require('./mulberryPartIndex');
const {
  createSymbolRecipePlanner, parseRecipeJson
} = require('./pictogramRecipePlanner');
const {
  composeMissingPictogram,
  planSymbolComposition,
  sanitizeCompositionLabel,
  summarizeSourceParts
} = require('./pictogramComposer');
const { normalizePublicPictogramImage, isPngBuffer } = require('./pictogramImage');
const {
  buildForbiddenConfusionsForLabel,
  verifyIconicityByBlindBackTranslation
} = require('./pictogramIconicityGate');

const REFINEMENT_VISION_TIMEOUT_MS = 12000;
const DRAFT_TTL_MS = 10 * 60 * 1000;
const MAX_DRAFTS = 100;
const SOURCE = 'local-composition';
const NEGATION = /^(?:不想|不要|别|不|没|勿|禁止|拒绝)/u;
const REVIEWED_TIER2_TOP1_ALIASES = new Map([
  ['打伞', ['撑伞挡雨']],
  ['不想吃药', ['拒绝吃药', '拒绝药物']]
]);

function compositionError(status, code) {
  return Object.assign(new Error(code), { status, code });
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

async function resolveFamilyPictogramScope(req, runtime = require('./careRuntime').createRuntime()) {
  const actorId = String(req.user?.id || req.user?._id || '');
  if (!actorId) throw compositionError(401, 'LOGIN_REQUIRED');
  const profileId = req.get('X-Care-Profile-Id');
  if (!profileId) throw compositionError(400, 'INVALID_PROFILE');
  const profile = (await runtime.profiles(actorId)).find(item => item.id === profileId);
  if (!profile?.familyId || !profile.permissions?.includes('library.edit')) {
    throw compositionError(403, 'PROFILE_ACCESS_DENIED');
  }
  if (!(await runtime.entitlements(actorId, profileId)).syncWrite) {
    throw compositionError(403, 'SUBSCRIPTION_EXPIRED');
  }
  return { actorId, profileId, scopeId: `composition-family:${sha256(profile.familyId)}` };
}

function readLabel(input, allowed = ['label']) {
  const raw = typeof input?.label === 'string' ? input.label.trim() : '';
  const label = sanitizeCompositionLabel(raw);
  if (!label || raw !== label || /[\u0000-\u001f\u007f]/u.test(raw) ||
      Object.keys(input).some(key => !allowed.includes(key))) {
    throw compositionError(400, 'INVALID_COMPOSITION_LABEL');
  }
  return label;
}

function imageResponse(status, label, imageBuffer, {
  gate, draftId, planner, bgeUsed = false, mimeType = 'image/png', tier
} = {}) {
  return {
    source: SOURCE,
    useScope: 'family-private',
    status,
    label,
    cacheHit: status === 'cache_hit',
    bgeUsed,
    ...(tier ? { tier } : {}),
    ...(imageBuffer ? {
      mimeType,
      imageBase64: imageBuffer.toString('base64'),
      sha256: sha256(imageBuffer)
    } : {}),
    ...(draftId ? { draftId } : {}),
    ...(gate ? { gate } : {}),
    ...(planner ? { planner } : {})
  };
}

async function planFamilyRecipe(label, embedQuery) {
  const recipe = planSymbolComposition(label);
  if (recipe.ruleId !== 'rule_regen_no_library_match' || NEGATION.test(label) || !embedQuery) {
    return { recipe, bgeUsed: false };
  }
  try {
    const queryVector = await embedQuery(label);
    const result = searchMulberryParts(label, { limit: 1, queryVector });
    const match = result.candidates[0];
    if (!match?.autoComposeAllowed || match.matchReason !== 'bge_semantic') return { recipe, bgeUsed: false };
    return {
      recipe: { ...recipe, ruleId: 'rule_bge_candidate', mode: 'compose', op: 'single_part',
        head: match.partId, referencePartId: match.partId, motion: 'pulse_head',
        needsRegenFallback: false, sourceParts: summarizeSourceParts([match.partId]) },
      bgeUsed: true
    };
  } catch (error) {
    return { recipe, bgeUsed: false };
  }
}

const PAPER_RECIPE_MAX_TOKENS = 75;

function recipePlannerEnabled(env) {
  return env.COMMUNICATION_PICTOGRAM_RECIPE_PLANNER_ENABLED === 'true';
}

function readPublicRecipeTerms(env, key = 'COMMUNICATION_PICTOGRAM_RECIPE_PUBLIC_TERMS') {
  const raw = env[key];
  if (typeof raw !== 'string' || raw.length > 4096) return new Set();
  try {
    const terms = JSON.parse(raw);
    if (!Array.isArray(terms) || terms.length > 128 || terms.some(term =>
      typeof term !== 'string' || !/^[\p{Script=Han}a-zA-Z0-9-]{1,24}$/u.test(term) ||
      sanitizeCompositionLabel(term) !== term)) return new Set();
    return new Set(terms);
  } catch (_) {
    return new Set();
  }
}

function hasActualCompositionUsage(usage) {
  const count = value => Number.isSafeInteger(value) && value >= 0 && value <= MAX_TOKENS_PER_RESPONSE;
  const total = usage?.total_tokens;
  const input = usage?.prompt_tokens ?? usage?.input_tokens;
  const output = usage?.completion_tokens ?? usage?.output_tokens;
  const componentsKnown = count(input) && count(output);
  if (total !== undefined) return count(total) && (!componentsKnown || total === input + output);
  return componentsKnown && count(input + output);
}

function createCompositionRecipePlanner(provider, onUsage, markStarted, env = process.env) {
  if (!recipePlannerEnabled(env) || provider?.model !== 'deepseek-flash') return null;
  const publicTerms = readPublicRecipeTerms(env);
  if (!publicTerms.size) return null;

  return async (label, deterministicRecipe, embedQuery) => {
    if (!publicTerms.has(label)) return null;
    let called = false;
    let usageKnown = false;
    let responseId;
    let accountingError;
    let needsRegen = false;
    const planner = createSymbolRecipePlanner({
      model: provider.model, embedQuery, maxTokens: PAPER_RECIPE_MAX_TOKENS,
      llmClient: { chat: { completions: { create: async (body, options) => {
        called = true;
        markStarted();
        const result = await provider.client.chat.completions.create({
          ...body, thinking: { type: 'disabled' }
        }, { ...options, maxRetries: 0 });
        responseId = result?.id;
        usageKnown = hasActualCompositionUsage(result?.usage);
        try {
          await onUsage({ operation: 'pictogram-composition-planning', model: provider.model,
            usage: usageKnown ? result.usage : null });
        } catch (error) {
          accountingError = error;
          throw error;
        }
        const raw = parseRecipeJson(result?.choices?.[0]?.message?.content);
        needsRegen = raw?.needsRegen === true;
        return result;
      } } } }
    });
    const planned = await planner.planOpenVocabRecipe({ label, sanitizedLabel: label, deterministicRecipe });
    if (accountingError) throw accountingError;
    if (!called) return null;
    const used = Boolean(usageKnown && planned.usedLlm && !needsRegen && !planned.recipe?.needsRegenFallback);
    return {
      recipe: used ? planned.recipe : deterministicRecipe,
      unresolvedUsage: !usageKnown,
      audit: { used, model: provider.model, responseId, maxTokens: PAPER_RECIPE_MAX_TOKENS,
        reason: !usageKnown ? 'planner_usage_unavailable' : needsRegen ? 'recipe_needs_regeneration' :
          used ? 'recipe_accepted' : planned.fallbackReason || 'recipe_rejected' }
    };
  };
}

function createFamilyPictogramComposition({ cache, embedQuery, now = Date.now }) {
  const drafts = new Map();

  function evictExpired() {
    for (const [id, draft] of drafts) {
      if (draft.expiresAt <= now()) drafts.delete(id);
    }
  }

  function createDraft(scope, label, buffer, recipe, { gate, planner, bgeUsed, tier, mimeType, cacheScope }) {
    evictExpired();
    if (drafts.size >= MAX_DRAFTS) throw compositionError(429, 'COMPOSITION_DRAFT_CAPACITY');
    const draftId = crypto.randomUUID();
    drafts.set(draftId, { scope, label, buffer, gate, recipe, planner, bgeUsed, tier, mimeType,
      cacheScope, expiresAt: now() + DRAFT_TTL_MS });
    return imageResponse('ready_for_caregiver_confirm', label, buffer, { gate, draftId, planner, bgeUsed, tier, mimeType });
  }

  function readConfirmedTier2(label, scope, expectedHash) {
    const cached = cache.getConfirmed(scope.scopeId + ':reference-edit', label);
    if (!cached?.iconicity?.passed || (expectedHash && cached.iconicity.sha256 !== expectedHash) ||
        cached.iconicity.sha256 !== sha256(cached.imageBuffer) ||
        !((cached.mimeType === 'image/gif' && cached.iconicity.reviewMode === 'ordered-gif-frames') ||
          (cached.mimeType === 'image/png' && cached.iconicity.reviewMode === 'final-svg-raster'))) return null;
    return imageResponse('cache_hit', label, cached.imageBuffer, {
      gate: cached.iconicity, tier: 'tier2', mimeType: cached.mimeType
    });
  }

  async function draftRefinement(input, scope, verify, refinement) {
    const label = readLabel(input, ['label', 'refine', 'allowCloudEdit']);
    if (input.allowCloudEdit !== true) throw compositionError(403, 'COMPOSITION_CLOUD_EDIT_CONSENT_REQUIRED');
    if (refinement?.env?.COMMUNICATION_PICTOGRAM_TIER2_ENABLED !== 'true') {
      throw compositionError(503, 'COMPOSITION_TIER2_DISABLED');
    }
    if (!readPublicRecipeTerms(refinement.env, 'COMMUNICATION_PICTOGRAM_TIER2_PUBLIC_TERMS').has(label)) {
      throw compositionError(422, 'COMPOSITION_REFINEMENT_PUBLIC_LABEL_REQUIRED');
    }
    const tier = 'tier2';
    const cacheScope = scope.scopeId + ':reference-edit';
    const cached = readConfirmedTier2(label, scope);
    if (cached) return cached;
    if (!refinement?.editor) throw compositionError(503, 'COMPOSITION_EDITOR_REQUIRED');
    if (!verify) throw compositionError(503, 'COMPOSITION_VISION_UNAVAILABLE');

    const { recipe, bgeUsed } = await planFamilyRecipe(label, embedQuery);
    const pending = (reason, status = 'pending_manual_review') =>
      imageResponse(status, label, null, { tier, bgeUsed, gate: { passed: false, reason } });
    if (NEGATION.test(label) && recipe.op !== 'negate_thought') return pending('negation_not_composed', 'blocked');
    if (recipe.needsRegenFallback) return pending('composition_unresolved');
    const tier1 = await composeMissingPictogram(label, {
      recipe, format: 'png', includeLabel: false, includeNoLabelPng: true
    });
    const references = await prepareReferenceEditInputs(tier1);
    if (!references) return pending('distinct_public_references_unavailable');

    evictExpired();
    if (drafts.size >= MAX_DRAFTS) throw compositionError(429, 'COMPOSITION_DRAFT_CAPACITY');
    const isAnimatedAction = ['act_with', 'container_put', 'sequence_ab'].includes(recipe.op);
    let measured = false;
    let result;
    try {
      result = await refinement.editor.editFromReference({
        label, ...references, isAnimatedAction, recipeOp: recipe.op
      }, {
        signal: refinement.signal,
        markStarted: refinement.markStarted,
        onUsage: async usage => {
          measured = hasActualCompositionUsage(usage);
          await refinement.onUsage({ operation: 'pictogram-composition-edit', model: refinement.editor.model,
            provider: refinement.editor.provider, usage: measured ? usage : null });
        }
      });
    } catch (error) {
      if (error?.code === 'COMPOSITION_REFINEMENT_DEADLINE') throw error;
      throw compositionError(502, 'COMPOSITION_REFINEMENT_PROVIDER_FAILED');
    }
    if (!measured) return pending('editor_usage_unavailable');
    refinement.checkBudget?.('vision');

    let media;
    try {
      media = await prepareTier2ReviewMedia(result.rawImageBuffer, label, { isAnimatedAction });
    } catch (_) {
      return pending('refinement_media_invalid', 'blocked');
    }
    const proof = await verify(media.buffer, label, { frames: media.frames, reviewFinalMedia: true });
    refinement.checkBudget?.();
    const topChoice = proof?.guesses?.[0]?.trim();
    const wrongPolarity = Boolean(topChoice) && NEGATION.test(topChoice) !== NEGATION.test(label);
    const wrongWording = Boolean(proof?.top1Hit) && topChoice !== label &&
      !REVIEWED_TIER2_TOP1_ALIASES.get(label)?.includes(topChoice);
    const passed = Boolean(proof?.passed && proof.top1Hit && !proof.needsLabel && proof.responseId &&
      !wrongPolarity && !wrongWording && proof.containsReadableText === false &&
      (!media.frames || proof.sequenceConsistent === true));
    const gate = {
      passed, model: proof?.model, responseId: proof?.responseId, anonymousImage: proof?.containsReadableText === false,
      sha256: sha256(media.buffer),
      reason: wrongPolarity ? 'refinement_polarity_mismatch' : wrongWording ? 'refinement_wording_mismatch' :
        proof?.reason || 'visual_proof_missing',
      reviewMode: media.reviewMode,
      ...(media.vectorSha256 ? { vectorSha256: media.vectorSha256 } : {})
    };
    if (!passed) return imageResponse('blocked', label, null, { tier, bgeUsed, gate });

    return createDraft(scope, label, media.buffer, recipe, { gate, tier, mimeType: media.mimeType, cacheScope, bgeUsed });
  }

  function readConfirmedTier1(label, scope) {
    const cached = cache.getConfirmed(scope.scopeId, label);
    if (cached?.mimeType !== 'image/png' || !cached.iconicity?.passed ||
        cached.iconicity.sha256 !== sha256(cached.imageBuffer)) return null;
    return imageResponse('cache_hit', label, cached.imageBuffer, { gate: cached.iconicity });
  }

  return {
    recoverConfirmedTier1(input, scope) {
      return readConfirmedTier1(readLabel(input), scope);
    },
    readConfirmedRefinement(input, scope, env = process.env) {
      const label = readLabel(input);
      const available = env.COMMUNICATION_PICTOGRAM_TIER2_ENABLED === 'true' &&
        readPublicRecipeTerms(env, 'COMMUNICATION_PICTOGRAM_TIER2_PUBLIC_TERMS').has(label);
      const confirmed = available && readConfirmedTier2(label, scope);
      if (!confirmed) throw compositionError(404, 'COMPOSITION_CONFIRMED_NOT_FOUND');
      return confirmed;
    },
    async draft(input, scope, verify, planPublicRecipe, refinement) {
      if (input?.refine === true) return draftRefinement(input, scope, verify, refinement);
      const label = readLabel(input);
      const cached = readConfirmedTier1(label, scope);
      if (cached) return cached;
      const local = await planFamilyRecipe(label, embedQuery);
      const planned = verify && planPublicRecipe && !local.bgeUsed
        ? await planPublicRecipe(label, local.recipe, embedQuery) : null;
      const recipe = planned?.recipe || local.recipe;
      const bgeUsed = local.bgeUsed;
      const planner = planned?.audit;
      if (planned?.unresolvedUsage) {
        return imageResponse('pending_manual_review', label, null, { planner,
          gate: { passed: false, reason: 'planner_usage_unavailable' } });
      }
      if (planner?.reason === 'recipe_needs_regeneration') {
        return imageResponse('pending_manual_review', label, null, { planner,
          gate: { passed: false, reason: planner.reason } });
      }
      if (NEGATION.test(label) && recipe.op !== 'negate_thought') {
        return imageResponse('blocked', label, null, { planner, gate: { passed: false, reason: 'negation_not_composed' } });
      }
      if (recipe.needsRegenFallback) {
        return imageResponse('pending_manual_review', label, null, { planner, gate: { passed: false, reason: 'composition_unresolved' } });
      }

      const result = await composeMissingPictogram(label, {
        recipe, format: 'png', includeLabel: false, includeNoLabelPng: true
      });
      const { buffer } = await normalizePublicPictogramImage(result.noLabelPngBuffer);
      if (!isPngBuffer(buffer)) throw compositionError(502, 'COMPOSITION_IMAGE_INVALID');
      const proof = verify ? await verify(buffer, label) : null;
      if (!proof) {
        return imageResponse('pending_manual_review', label, buffer, { planner, bgeUsed, gate: { passed: false, reason: 'vision_unavailable' } });
      }
      const passed = Boolean(proof.passed && proof.top1Hit && !proof.needsLabel);
      const gate = { passed, model: proof.model, responseId: proof.responseId, anonymousImage: true,
        sha256: sha256(buffer), reason: proof.reason };
      if (!passed) {
        const pending = Boolean(proof.passed || proof.needsLabel);
        return imageResponse(pending ? 'pending_manual_review' : 'blocked', label, pending ? buffer : null, { gate, planner, bgeUsed });
      }

      return createDraft(scope, label, buffer, recipe, { gate, planner, bgeUsed });
    },
    recoverRefinement(receipt, input, scope) {
      const label = readLabel(input, ['label', 'refine', 'allowCloudEdit']);
      if (input.allowCloudEdit !== true) throw compositionError(403, 'COMPOSITION_CLOUD_EDIT_CONSENT_REQUIRED');
      const { status, reason, draftId, sha256: expectedHash } = receipt;
      if (expectedHash && (status === 'cache_hit' || status === 'ready_for_caregiver_confirm')) {
        const confirmed = readConfirmedTier2(label, scope, expectedHash);
        if (confirmed) return confirmed;
      }
      if (status === 'ready_for_caregiver_confirm') {
        evictExpired();
        const row = drafts.get(draftId);
        if (row?.tier === 'tier2' && row.label === label && row.gate.sha256 === expectedHash && sha256(row.buffer) === expectedHash &&
            ['scopeId', 'actorId', 'profileId'].every(key => row.scope[key] === scope[key])) {
          return imageResponse(status, label, row.buffer, { gate: row.gate, draftId, tier: row.tier,
            mimeType: row.mimeType, bgeUsed: row.bgeUsed });
        }
      } else if (['blocked', 'pending_manual_review'].includes(status)) {
        return imageResponse(status, label, null, { tier: 'tier2', gate: { passed: false, reason } });
      }
      throw compositionError(410, 'COMPOSITION_REFINEMENT_PREVIEW_EXPIRED');
    },
    async confirm(input, scope) {
      const draftId = input?.draftId;
      if (typeof draftId !== 'string' || !/^[a-f0-9-]{36}$/u.test(draftId) || Object.keys(input).some(key => key !== 'draftId')) {
        throw compositionError(400, 'INVALID_COMPOSITION_DRAFT');
      }
      evictExpired();
      const row = drafts.get(draftId);
      if (!row || ['scopeId', 'actorId', 'profileId'].some(key => row.scope[key] !== scope[key])) {
        throw compositionError(404, 'COMPOSITION_DRAFT_NOT_FOUND');
      }
      if (!row.confirming) {
        row.confirming = (async () => {
          const cacheScope = row.cacheScope || scope.scopeId;
          const existing = cache.getConfirmed(cacheScope, row.label);
          if (existing && existing.iconicity?.sha256 !== row.gate.sha256) {
            throw compositionError(409, 'COMPOSITION_ALREADY_CONFIRMED');
          }
          if (!existing) await cache.saveConfirmed(cacheScope, {
            label: row.label, imageBuffer: row.buffer, mimeType: row.mimeType || 'image/png',
            tier: row.tier === 'tier2' ? 'family_reference_edit_confirmed' : 'family_mulberry_confirmed',
            recipe: row.recipe, iconicity: row.gate, license: row.recipe.license, attribution: row.recipe.attribution,
            onlyIfAbsent: true, expectedSha256: row.gate.sha256
          });
          const saved = cache.getConfirmed(cacheScope, row.label);
          if (saved && saved.iconicity?.sha256 !== row.gate.sha256) {
            throw compositionError(409, 'COMPOSITION_ALREADY_CONFIRMED');
          }
          if (!saved || saved.iconicity.sha256 !== sha256(saved.imageBuffer)) {
            throw compositionError(503, 'COMPOSITION_PERSISTENCE_UNAVAILABLE');
          }
          return imageResponse('confirmed', row.label, saved.imageBuffer, { gate: saved.iconicity,
            planner: row.planner, bgeUsed: row.bgeUsed, mimeType: saved.mimeType, tier: row.tier });
        })().catch(error => { row.confirming = null; throw error; });
      }
      return row.confirming;
    },
    close() { cache.close(); }
  };
}

function createCompositionVisionVerifier(provider, onUsage, markStarted, { requireUsage = false, signal } = {}) {
  if (provider?.model !== 'deepseek-flash') return null;
  return async (buffer, label, { frames, reviewFinalMedia } = {}) => {
    let responseId;
    let proof;
    try {
      proof = await verifyIconicityByBlindBackTranslation({
        labelFreePngBuffer: buffer,
        orderedPngFrames: frames, reviewFinalMedia,
        targetLabel: label,
        forbiddenConfusions: buildForbiddenConfusionsForLabel(label),
        model: provider.model,
        ...(reviewFinalMedia ? {
          timeoutMs: REFINEMENT_VISION_TIMEOUT_MS,
          allowedSynonyms: REVIEWED_TIER2_TOP1_ALIASES.get(label) || []
        } : {}),
        vlmClient: { chat: { completions: { create: async (body, options) => {
          markStarted();
          const result = await provider.client.chat.completions.create({
            ...body, thinking: { type: 'disabled' }, max_tokens: 128
          }, { ...options, maxRetries: 0, ...(signal ? { signal } : {}) });
          responseId = result?.id;
          return result;
        } } } }
      });
    } catch (error) {
      // Provider may have executed before failing. Preserve the pending reservation.
      throw compositionError(502, 'COMPOSITION_VISION_UNAVAILABLE');
    }
    await onUsage({ operation: 'pictogram-composition-review', model: provider.model, usage: proof.usage });
    if (requireUsage && !hasActualCompositionUsage(proof.usage)) {
      return { passed: false, top1Hit: false, needsLabel: true,
        reason: 'vision_usage_unavailable', model: provider.model, responseId };
    }
    return { ...proof, model: provider.model, responseId };
  };
}

let runtime;
let runtimeEnvSignature = null;
function getFamilyCompositionRuntime(env = process.env) {
  if (env.COMMUNICATION_PICTOGRAM_COMPOSITION_ENABLED !== 'true' || env.CARE_NEXT_ENABLED !== 'true') {
    throw compositionError(503, 'PICTOGRAM_COMPOSITION_NOT_ENABLED');
  }
  const dbPath = String(env.COMMUNICATION_PICTOGRAM_COMPOSITION_DB || '').trim() ||
    path.join(__dirname, '../data/familyCompositionPictograms.sqlite');
  const httpUrl = String(env.PICTOGRAM_BGE_HTTP_URL || '').trim();
  const modelPath = String(env.PICTOGRAM_BGE_MODEL_PATH || '').trim();
  const sig = `${dbPath}|${httpUrl}|${modelPath}`;
  if (!runtime || runtimeEnvSignature !== sig) {
    const cache = createConfirmedPictogramCache({ dbPath });
    const embedder = httpUrl
      ? createHttpBgeEmbedder({
          url: httpUrl,
          apiKey: String(env.PICTOGRAM_BGE_API_KEY || '').trim(),
          timeoutMs: Number(env.PICTOGRAM_BGE_TIMEOUT_MS) || 2500
        })
      : modelPath
        ? createAutoBgeEmbedder({
            modelPath,
            depsPath: env.PICTOGRAM_BGE_DEPS_PATH,
            pythonBin: env.PICTOGRAM_BGE_PYTHON_BIN
          })
        : null;
    runtime = createFamilyPictogramComposition({ cache, embedQuery: embedder && (text => embedder.embed(text)) });
    runtimeEnvSignature = sig;
  }
  return runtime;
}

module.exports = { createCompositionRecipePlanner, createCompositionVisionVerifier, hasActualCompositionUsage, recipePlannerEnabled, createFamilyPictogramComposition, getFamilyCompositionRuntime, resolveFamilyPictogramScope };
