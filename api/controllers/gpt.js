const { createCommunicationAi } = require('../helpers/communicationAi');
const {
  isPinnedCommunicationAiAdmin,
  getPinnedCommunicationAiProvider,
  readAdminKey
} = require('../helpers/adminCommunicationAiProvider');
const { createCommunicationOmniAudioProvider } = require('../helpers/communicationOmniAudioProvider');
const {
  createCompositionRecipePlanner, createCompositionVisionVerifier, getFamilyCompositionRuntime,
  hasActualCompositionUsage, recipePlannerEnabled, resolveFamilyPictogramScope
} = require('../helpers/familyPictogramComposition');
const { normalizePublicPictogramReviews, resolvePictogramReviewRequest } = require('../helpers/pictogramReview');
const { validateResegmentSource } = require('../helpers/resegmentationContract');
const {
  createCommunicationAiProvider,
  resolveResegmentRequestOptions,
  resolveSentenceRequestOptions
} = require('../helpers/communicationAiProvider');
const {
  createCommunicationPictogramGenerationProvider, createIndependentPictogramEditor
} = require('../helpers/communicationPictogramGenerationProvider');
const {
  createCommunicationBackgroundRemovalProvider
} = require('../helpers/communicationBackgroundRemovalProvider');
const {
  createCommunicationDialectAsrProvider
} = require('../helpers/communicationDialectAsrProvider');
const {
  createCommunicationTtsProvider
} = require('../helpers/communicationTtsProvider');
const {
  resolveCommunicationEnhancementRateLimitConfig
} = require('../helpers/communicationEnhancementRateLimit');
const {
  createQuotaSnapshot,
  resolveCommunicationAiTokenQuotaConfig
} = require('../helpers/communicationAiTokenQuota');
const communicationAiUsage = require('../helpers/communicationAiUsage');

const AI_ENV_KEYS = [
  'AI_API_KEY',
  'AI_BASE_URL',
  'AI_MODEL',
  'AI_REQUEST_TIMEOUT_MS',
  'AZURE_OPENAI_API_KEY',
  'AZURE_OPENAI_ENDPOINT',
  'AZURE_OPENAI_API_VERSION',
  'AZURE_OPENAI_DEPLOYMENT'
];
const BACKGROUND_REMOVAL_ENV_KEYS = [
  'BACKGROUND_REMOVAL_PROVIDER',
  'BACKGROUND_REMOVAL_API_URL',
  'BACKGROUND_REMOVAL_API_KEY',
  'BACKGROUND_REMOVAL_TIMEOUT_MS'
];
const PICTOGRAM_GENERATION_ENV_KEYS = [
  ...AI_ENV_KEYS,
  'AI_IMAGE_API_KEY',
  'AI_IMAGE_BASE_URL',
  'AI_IMAGE_MODEL',
  'AI_IMAGE_REQUEST_TIMEOUT_MS',
  'AZURE_OPENAI_IMAGE_DEPLOYMENT'
];
const DIALECT_ASR_ENV_KEYS = [
  'COMMUNICATION_DIALECT_ASR_PROVIDER',
  'COMMUNICATION_DIALECT_ASR_TIMEOUT_SECONDS',
  'COMMUNICATION_TENCENTCLOUD_ASR_REGION',
  'COMMUNICATION_TENCENTCLOUD_ASR_SECRET_ID',
  'COMMUNICATION_TENCENTCLOUD_ASR_SECRET_KEY',
  'VOLCENGINE_ASR_API_KEY',
  'VOLCENGINE_ASR_APP_KEY',
  'VOLCENGINE_ASR_ACCESS_KEY',
  'VOLCENGINE_ASR_BASE_URL',
  'VOLCENGINE_ASR_RESOURCE_ID',
  'TENCENTCLOUD_SECRET_ID',
  'TENCENTCLOUD_SECRET_KEY'
];
const TTS_ENV_KEYS = [
  'AI_TTS_PROVIDER',
  'AI_TTS_API_KEY',
  'AI_TTS_BASE_URL',
  'AI_TTS_MODEL',
  'AI_TTS_VOICE',
  'AI_TTS_VOICES',
  'AI_TTS_TIMEOUT_MS',
  'AI_API_KEY',
  'AI_BASE_URL',
  'VOLCENGINE_TTS_API_KEY',
  'VOLCENGINE_TTS_BASE_URL',
  'VOLCENGINE_TTS_RESOURCE_ID',
  'VOLCENGINE_TTS_VOICE',
  'VOLCENGINE_TTS_VOICES',
  'VOLCENGINE_TTS_TIMEOUT_MS'
];

let cachedProvider = null;
let cachedProviderSignature = null;
let cachedPictogramGenerationProvider = null;
let cachedPictogramGenerationProviderSignature = null;
let cachedBackgroundRemovalProvider = null;
let cachedBackgroundRemovalProviderSignature = null;
let cachedDialectAsrProvider = null;
let cachedDialectAsrProviderSignature = null;
let cachedTtsProvider = null;
let cachedTtsProviderSignature = null;

function getCommunicationAiProvider() {
  const signature = AI_ENV_KEYS.map(key => process.env[key] || '').join('\n');
  if (signature !== cachedProviderSignature) {
    cachedProvider = createCommunicationAiProvider();
    cachedProviderSignature = signature;
  }
  return cachedProvider;
}

function createCommunicationAiUsageError() {
  const error = new Error('AI usage accounting is temporarily unavailable');
  error.status = 503;
  return error;
}

async function recordCommunicationAiUsage(req, provider, event) {
  try {
    await communicationAiUsage.settleAndRecordCommunicationAiUsage({
      req,
      provider,
      event
    });
  } catch (error) {
    throw createCommunicationAiUsageError();
  }
}

function getCommunicationAi(req, resegmentRequestOptions, sentenceRequestOptions,
  provider = getCommunicationAiProvider()) {
  return provider
    ? createCommunicationAi({
        client: provider.client,
        model: provider.model,
        baseUrl: provider.baseUrl,
        resegmentRequestOptions,
        sentenceRequestOptions,
        onCompositionProviderStart: () => {
          if (req.careUsage) req.careUsage.markProviderStarted();
        },
        onUsage: event => recordCommunicationAiUsage(req, provider, event)
      })
    : null;
}

function getLaunchCommunicationAi(req, sentenceRequestOptions, resegmentRequestOptions) {
  const provider = isPinnedCommunicationAiAdmin(req.user)
    ? getPinnedCommunicationAiProvider()
    : getCommunicationAiProvider();
  if (!provider) return null;
  return getCommunicationAi(req, resegmentRequestOptions, sentenceRequestOptions, provider);
}

function getOmniAudioProviderForUser(user) {
  if (!isPinnedCommunicationAiAdmin(user)) return null;
  const key = readAdminKey(process.env.COMMUNICATION_ADMIN_OMNI_AUDIO_KEY_FILE?.trim());
  if (!key) return null;
  return createCommunicationOmniAudioProvider({
    env: { COMMUNICATION_OMNI_AUDIO_API_KEY: key }
  });
}

function getCommunicationPictogramGenerationProvider() {
  const signature = JSON.stringify(
    PICTOGRAM_GENERATION_ENV_KEYS.map(key => process.env[key])
  );
  if (signature !== cachedPictogramGenerationProviderSignature) {
    cachedPictogramGenerationProvider = createCommunicationPictogramGenerationProvider();
    cachedPictogramGenerationProviderSignature = signature;
  }
  return cachedPictogramGenerationProvider;
}

function getCommunicationBackgroundRemovalProvider() {
  const signature = BACKGROUND_REMOVAL_ENV_KEYS.map(
    key => process.env[key] || ''
  ).join('\n');
  if (signature !== cachedBackgroundRemovalProviderSignature) {
    cachedBackgroundRemovalProvider = createCommunicationBackgroundRemovalProvider();
    cachedBackgroundRemovalProviderSignature = signature;
  }
  return cachedBackgroundRemovalProvider;
}

function getCommunicationDialectAsrProvider() {
  const signature = DIALECT_ASR_ENV_KEYS.map(
    key => process.env[key] || ''
  ).join('\n');
  if (signature !== cachedDialectAsrProviderSignature) {
    cachedDialectAsrProvider = createCommunicationDialectAsrProvider();
    cachedDialectAsrProviderSignature = signature;
  }
  return cachedDialectAsrProvider;
}

function getCommunicationTtsProvider() {
  const signature = TTS_ENV_KEYS.map(key => process.env[key] || '').join('\n');
  if (signature !== cachedTtsProviderSignature) {
    cachedTtsProvider = createCommunicationTtsProvider();
    cachedTtsProviderSignature = signature;
  }
  return cachedTtsProvider;
}

module.exports = {
  editPhrase,
  getCommunicationAiHealth,
  getCommunicationAiUsage,
  generateCommunicationPictogram,
  draftCommunicationPictogramComposition,
  confirmCommunicationPictogramComposition,
  getConfirmedCommunicationPictogramComposition,
  generateCommunicationSentences,
  normalizeCommunicationDialectText,
  removeCommunicationImageBackground,
  recognizeCommunicationDialectAudio,
  understandCommunicationOmniAudio,
  recognizeCommunicationImageText,
  resegmentCommunicationText,
  reviewCommunicationPictograms,
  synthesizeCommunicationSpeech,
  suggestCommunicationPictogramMetadata
};

function getCommunicationAiHealth(req, res) {
  const provider = getCommunicationAiProvider();
  const pictogramGenerationProvider = getCommunicationPictogramGenerationProvider();
  const backgroundRemovalProvider = getCommunicationBackgroundRemovalProvider();
  const dialectAsrProvider = getCommunicationDialectAsrProvider();
  const speechProvider = getCommunicationTtsProvider();
  const rateLimit = resolveCommunicationEnhancementRateLimitConfig();
  const tokenQuota = resolveCommunicationAiTokenQuotaConfig();
  return res.status(200).json({
    configured: Boolean(provider),
    provider: provider ? provider.provider : 'none',
    model: provider ? provider.model : '',
    baseUrl: provider ? provider.baseUrl : '',
    imageAiConfigured: Boolean(pictogramGenerationProvider),
    imageAiProvider: pictogramGenerationProvider
      ? pictogramGenerationProvider.provider
      : 'none',
    imageAiModel: pictogramGenerationProvider
      ? pictogramGenerationProvider.model
      : '',
    dialectAsrConfigured: Boolean(dialectAsrProvider),
    omniAudioConfigured: Boolean(getOmniAudioProviderForUser(req.user)),
    dialectAsrProvider: dialectAsrProvider
      ? dialectAsrProvider.provider
      : 'none',
    dialectAsrEngine: dialectAsrProvider ? dialectAsrProvider.engine : '',
    backgroundRemovalConfigured: Boolean(backgroundRemovalProvider),
    backgroundRemovalProvider: backgroundRemovalProvider
      ? backgroundRemovalProvider.provider
      : 'none',
    speechConfigured: Boolean(speechProvider),
    speechProvider: speechProvider ? speechProvider.provider : 'none',
    speechModel: speechProvider ? speechProvider.model : '',
    speechVoice: speechProvider ? speechProvider.defaultVoice : '',
    speechVoices: speechProvider ? speechProvider.voices : [],
    enhancementRateLimitEnabled: rateLimit.enabled,
    enhancementPointsPerMinute: rateLimit.pointsPerMinute,
    enhancementMonthlyPoints: rateLimit.monthlyPoints,
    aiTokenQuotaEnabled: tokenQuota.enabled,
    aiMonthlyTokenQuota: tokenQuota.monthlyTokens,
    aiTextTokenReservation: tokenQuota.textReservationTokens,
    aiImageTokenReservation: tokenQuota.imageReservationTokens
  });
}

async function getCommunicationAiUsage(req, res) {
  if (process.env.CARE_NEXT_ENABLED === 'true') return res.status(409).json({ code: 'USE_FUNDING_USAGE', message: 'Select a profile and query its explicit funding account.' });
  if (!req || !req.user || !req.user.id) {
    return res.status(401).json({
      error: { message: 'Authentication is required' }
    });
  }

  try {
    const usage = await communicationAiUsage.getMonthlyUsage({
      userId: req.user.id
    });
    const quotaService = req.communicationAiTokenQuotaService;
    const tokenQuota = quotaService
      ? await quotaService.getStatus({ userId: req.user.id })
      : createQuotaSnapshot(
          resolveCommunicationAiTokenQuotaConfig({}, 'test'),
          new Date()
        );
    return res.status(200).json({ ...usage, tokenQuota });
  } catch (error) {
    return sendCommunicationAiError(res, createCommunicationAiUsageError());
  }
}

function sendCommunicationAiError(res, error) {
  const status = error && Number.isInteger(error.status) ? error.status : 502;
  return res.status(status).json({
    error: {
      ...(error && error.code ? { code: error.code } : {}),
      message: (error && error.message) || 'Communication AI request failed'
    }
  });
}

function setCommunicationPrivateResponseHeaders(res) {
  res.set('Cache-Control', 'no-store, private');
  res.set('X-Content-Type-Options', 'nosniff');
}

async function generateCommunicationSentences(req, res) {
  setCommunicationPrivateResponseHeaders(res);
  try {
    const options = resolveSentenceRequestOptions(
      process.env.AI_SENTENCE_REQUEST_OPTIONS, process.env.AI_RESEGMENT_REQUEST_OPTIONS
    );
    const communicationAi = getLaunchCommunicationAi(req, options);
    if (!communicationAi) {
      return sendCommunicationAiError(res, {
        status: 503,
        message: 'Communication AI is not configured'
      });
    }
    const reviewedSelection = ['compose-question', 'clarification', 'pictogram-rank'].includes(req.body?.candidateMode);
    if (req.careUsage && !reviewedSelection) {
      req.careUsage.markProviderStarted();
    }
    const input = process.env.CARE_NEXT_ENABLED === 'true' && !reviewedSelection
      ? { ...req.body, context: { scene: req.body?.context?.scene } }
      : req.body;
    return res
      .status(200)
      .json(await communicationAi.generateSentenceCandidates(input));
  } catch (error) {
    return sendCommunicationAiError(res, error);
  }
}

async function draftCommunicationPictogramComposition(req, res) {
  const replay = req.careUsage?.refinementReplay;
  const refinementSignal = req.careUsage?.refinementSignal;
  try {
    if (refinementSignal && (refinementSignal.aborted || res.destroyed)) {
      if (replay) return;
      throw Object.assign(new Error('COMPOSITION_REFINEMENT_DEADLINE'), {
        status: 504, code: 'COMPOSITION_REFINEMENT_DEADLINE'
      });
    }
    setCommunicationPrivateResponseHeaders(res);
    const runtime = getFamilyCompositionRuntime();
    const scope = await resolveFamilyPictogramScope(req);
    if (!req.careUsage) throw Object.assign(new Error('FUNDING_UNAVAILABLE'), { status: 503 });
    if (replay) {
      if (refinementSignal.aborted || res.destroyed) return;
      if (replay.status < 400 && process.env.COMMUNICATION_PICTOGRAM_TIER2_ENABLED !== 'true') {
        throw Object.assign(new Error('COMPOSITION_TIER2_DISABLED'), { status: 503, code: 'COMPOSITION_TIER2_DISABLED' });
      }
      const body = replay.status >= 400 ? replay.body : runtime.recoverRefinement(replay.body, req.body, scope);
      return res.status(replay.status).json(body);
    }
    if (req.careUsage.confirmedCompositionReplay) {
      const cached = runtime.recoverConfirmedTier1(req.body, scope);
      if (!cached) return res.status(409).json({ code: 'AI_REQUEST_ALREADY_COMPLETED' });
      res.set('X-Care-Idempotency-Replayed', 'true');
      return res.status(200).json(cached);
    }
    const provider = isPinnedCommunicationAiAdmin(req.user)
      ? getPinnedCommunicationAiProvider()
      : getCommunicationAiProvider();
    if (!provider) {
      return sendCommunicationAiError(res, {
        status: 503,
        message: 'Communication AI is not configured'
      });
    }
    const refining = req.body?.refine === true;
    const requireUsage = refining || recipePlannerEnabled(process.env);
    const onUsage = event => recordCommunicationAiUsage(req, provider,
      requireUsage && !hasActualCompositionUsage(event.usage) ? { ...event, usage: null } : event);
    const markStarted = () => req.careUsage.markProviderStarted();
    const verify = createCompositionVisionVerifier(provider, onUsage, markStarted, { requireUsage, signal: refinementSignal });
    const planner = refining ? null : createCompositionRecipePlanner(provider, onUsage, markStarted);
    const refinement = refining ? { env: process.env, onUsage, markStarted,
      signal: refinementSignal, checkBudget: req.careUsage.checkRefinementBudget,
      editor: process.env.COMMUNICATION_PICTOGRAM_TIER2_ENABLED === 'true' && req.body.allowCloudEdit === true
        ? createIndependentPictogramEditor() : null } : undefined;
    return res.status(200).json(await runtime.draft(req.body, scope, verify, planner, refinement));
  } catch (error) {
    if (replay && (refinementSignal.aborted || res.destroyed)) return;
    return sendCommunicationAiError(res, error);
  } finally {
    req.careUsage?.endRefinementReplay?.();
  }
}

async function confirmCommunicationPictogramComposition(req, res) {
  setCommunicationPrivateResponseHeaders(res);
  try {
    const runtime = getFamilyCompositionRuntime();
    const scope = await resolveFamilyPictogramScope(req);
    return res.status(200).json(await runtime.confirm(req.body, scope));
  } catch (error) {
    return sendCommunicationAiError(res, error);
  }
}

async function getConfirmedCommunicationPictogramComposition(req, res) {
  setCommunicationPrivateResponseHeaders(res);
  try {
    const scope = await resolveFamilyPictogramScope(req);
    const runtime = getFamilyCompositionRuntime();
    return res.status(200).json(runtime.readConfirmedRefinement(req.query, scope));
  } catch (error) {
    return sendCommunicationAiError(res, error);
  }
}

async function generateCommunicationPictogram(req, res) {
  const provider = getCommunicationPictogramGenerationProvider();
  if (!provider) {
    return sendCommunicationAiError(res, {
      status: 503,
      message: 'Pictogram generation is not configured'
    });
  }

  try {
    if (req.careUsage) req.careUsage.markProviderStarted();
    const result = await provider.generate(req.body, {
      userId: req && req.user && req.user.id
    });
    const { usage, ...payload } = result;
    await recordCommunicationAiUsage(req, provider, {
      operation: 'pictogram-generation',
      model: provider.model,
      usage
    });
    setCommunicationPrivateResponseHeaders(res);
    return res.status(200).json(payload);
  } catch (error) {
    return sendCommunicationAiError(res, error);
  }
}

async function resegmentCommunicationText(req, res) {
  setCommunicationPrivateResponseHeaders(res);
  if (!validateResegmentSource(req.body && req.body.text)) {
    return sendCommunicationAiError(res, {
      status: 400,
      code: 'AI_RESEGMENT_INVALID_SOURCE',
      message: 'text must contain 1-120 Unicode code points'
    });
  }
  if (req.body.contractVersion !== undefined && ![1, 2].includes(req.body.contractVersion)) {
    return sendCommunicationAiError(res, {
      status: 400,
      code: 'AI_RESEGMENT_UNSUPPORTED_VERSION',
      message: 'Unsupported resegmentation contract'
    });
  }
  try {
    const options = resolveResegmentRequestOptions(process.env.AI_RESEGMENT_REQUEST_OPTIONS);
    const communicationAi = getLaunchCommunicationAi(req, undefined, options);
    if (!communicationAi) {
      return sendCommunicationAiError(res, {
        status: 503,
        message: 'Communication AI is not configured'
      });
    }
    if (req.careUsage) req.careUsage.markProviderStarted();
    return res.status(200).json(await communicationAi.resegmentText(req.body));
  } catch (error) {
    return sendCommunicationAiError(res, error);
  }
}

async function normalizeCommunicationDialectText(req, res) {
  const communicationAi = getCommunicationAi(req);
  if (!communicationAi) {
    return sendCommunicationAiError(res, {
      status: 503,
      message: 'Communication AI is not configured'
    });
  }

  try {
    if (req.careUsage) req.careUsage.markProviderStarted();
    return res
      .status(200)
      .json(await communicationAi.normalizeDialectText(req.body));
  } catch (error) {
    return sendCommunicationAiError(res, error);
  }
}

async function understandCommunicationOmniAudio(req, res) {
  setCommunicationPrivateResponseHeaders(res);
  if (!isPinnedCommunicationAiAdmin(req.user)) {
    return res.status(403).json({ code: 'USER_ACCESS_FORBIDDEN' });
  }
  const provider = getOmniAudioProviderForUser(req.user);
  if (!provider) {
    return res.status(503).json({ code: 'OMNI_AUDIO_UNAVAILABLE' });
  }
  try {
    const result = await provider.understand(req.files?.audio?.[0], {
      pictogramVocabulary: req.body?.pictogramVocabulary,
      purpose: req.body?.purpose
    });
    return res.status(200).json(result);
  } catch (error) {
    return sendCommunicationAiError(res, error);
  }
}

async function recognizeCommunicationDialectAudio(req, res) {
  const provider = getCommunicationDialectAsrProvider();
  if (!provider) {
    return sendCommunicationAiError(res, {
      status: 503,
      message: 'Dialect ASR is not configured'
    });
  }

  try {
    const audio = req && req.files && req.files.audio && req.files.audio[0];
    if (req.careUsage) req.careUsage.markProviderStarted();
    const result = await provider.recognize(audio);
    setCommunicationPrivateResponseHeaders(res);
    return res.status(200).json(result);
  } catch (error) {
    return sendCommunicationAiError(res, error);
  }
}

async function recognizeCommunicationImageText(req, res) {
  const communicationAi = getCommunicationAi(req);
  if (!communicationAi) {
    return sendCommunicationAiError(res, {
      status: 503,
      message: 'Communication AI is not configured'
    });
  }

  try {
    const image = req && req.files && req.files.image && req.files.image[0];
    if (req.careUsage) req.careUsage.markProviderStarted();
    const result = await communicationAi.recognizeImageText(image);
    setCommunicationPrivateResponseHeaders(res);
    return res.status(200).json(result);
  } catch (error) {
    return sendCommunicationAiError(res, error);
  }
}

async function reviewCommunicationPictograms(req, res) {
  setCommunicationPrivateResponseHeaders(res);
  if (process.env.COMMUNICATION_PICTOGRAM_REVIEW_ENABLED !== 'true') {
    return sendCommunicationAiError(res, { status: 503, code: 'PICTOGRAM_REVIEW_DISABLED', message: 'Communication pictogram review is disabled' });
  }
  const communicationAi = getLaunchCommunicationAi(req);
  if (!communicationAi) {
    return sendCommunicationAiError(res, { status: 503, message: 'Communication AI is not configured' });
  }
  try {
    const input = await resolvePictogramReviewRequest(req.body);
    const visionCandidates = input.candidates.filter(candidate => !candidate.reusableReview);
    if (visionCandidates.length === 0) {
      const reusableOnly = normalizePublicPictogramReviews({
        reviews: input.candidates.map(candidate => candidate.reusableReview)
      });
      if (!reusableOnly) {
        return sendCommunicationAiError(res, { status: 500, message: 'Failed to prepare pictogram review' });
      }
      req.careUsage?.markReviewedPictogramReuse?.();
      return res.status(200).json(reusableOnly);
    }
    if (req.careUsage) req.careUsage.markProviderStarted();
    const liveResult = await communicationAi.reviewPictograms({
      ...input,
      candidates: visionCandidates
    });
    const liveById = new Map((liveResult?.reviews || []).map(row => [row.id, row]));
    const merged = normalizePublicPictogramReviews({
      reviews: input.candidates.map(candidate => candidate.reusableReview || liveById.get(candidate.id))
    });
    if (!merged) {
      return sendCommunicationAiError(res, { status: 502, message: 'AI returned an invalid pictogram review' });
    }
    return res.status(200).json(merged);
  } catch (error) {
    return sendCommunicationAiError(res, error);
  }
}

async function suggestCommunicationPictogramMetadata(req, res) {
  const communicationAi = getCommunicationAi(req);
  if (!communicationAi) {
    return sendCommunicationAiError(res, {
      status: 503,
      message: 'Communication AI is not configured'
    });
  }

  try {
    const image = req && req.files && req.files.image && req.files.image[0];
    if (req.careUsage) req.careUsage.markProviderStarted();
    const result = await communicationAi.suggestPictogramMetadata(image);
    setCommunicationPrivateResponseHeaders(res);
    return res.status(200).json(result);
  } catch (error) {
    return sendCommunicationAiError(res, error);
  }
}

async function removeCommunicationImageBackground(req, res) {
  const provider = getCommunicationBackgroundRemovalProvider();
  if (!provider) {
    return sendCommunicationAiError(res, {
      status: 503,
      message: 'Background removal is not configured'
    });
  }

  try {
    const image = req && req.files && req.files.image && req.files.image[0];
    if (req.careUsage) req.careUsage.markProviderStarted();
    const result = await provider.removeBackground(image);
    setCommunicationPrivateResponseHeaders(res);
    return res.status(200).json(result);
  } catch (error) {
    return sendCommunicationAiError(res, error);
  }
}

async function synthesizeCommunicationSpeech(req, res) {
  const provider = getCommunicationTtsProvider();
  if (!provider) {
    return sendCommunicationAiError(res, {
      status: 503,
      message: 'Communication speech is not configured'
    });
  }

  try {
    if (req.careUsage) req.careUsage.markProviderStarted();
    const result = await provider.synthesize(req.body);
    res.set('Content-Type', result.contentType);
    setCommunicationPrivateResponseHeaders(res);
    return res.status(200).send(result.data);
  } catch (error) {
    return sendCommunicationAiError(res, error);
  }
}

async function editPhrase(req, res) {
  const phraseToEdit = req.body.phrase;
  const phraseLanguage = req.body.language;
  if (!phraseToEdit) {
    return res.status(400).json();
  }

  const provider = getCommunicationAiProvider();
  if (!provider) {
    return res.status(503).json({
      error: { message: 'Communication AI is not configured' }
    });
  }

  try {
    if (req.careUsage) req.careUsage.markProviderStarted();
    const response = await provider.client.chat.completions.create({
      model: provider.model,
      messages: [
        {
          role: 'user',
          content: `grammatically improve this phrase: '${phraseToEdit}'. The result should be in '${phraseLanguage}'. Don't add additional information to the phrase.`
        }
      ],
      max_tokens: 50,
      temperature: 0
    });

    await recordCommunicationAiUsage(req, provider, {
      operation: 'edit-phrase',
      model: response.model || provider.model,
      usage: response.usage || null
    });

    const editedPhrase = response.choices[0]?.message?.content;
    if (editedPhrase) return res.status(200).json({ phrase: editedPhrase });
    return sendCommunicationAiError(res, {
      status: 502,
      message: 'AI returned no edited phrase'
    });
  } catch (error) {
    return sendCommunicationAiError(res, error);
  }
}
