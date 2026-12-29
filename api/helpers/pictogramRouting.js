'use strict';

const { analyzeLabel, compactLabel } = require('./aacPictogramPolicy');
const { assessCompositionRelease } = require('./compositionReleaseGate');
const { extractHighRiskSpans } = require('./highRiskSpanGuard');

function routePictogram(input = {}) {
  const raw = typeof input.label === 'string' ? input.label.trim() : '';
  if (!raw || raw.length > 24 || !compactLabel(raw)) {
    throw Object.assign(new Error('label must be 1-24 characters'), { status: 400, code: 'INVALID_LABEL' });
  }
  const { label, direction, risks, needsScene, knownGap } = analyzeLabel(raw, input.category);
  const { medication, quantities, negations } = extractHighRiskSpans(raw);
  const composition = assessCompositionRelease({ sourceText: raw, candidates: [] });
  if (medication.length && !risks.includes('medical')) risks.push('medical');
  if (quantities.length && !risks.includes('quantity')) risks.push('quantity');
  if (negations.length && !risks.includes('negation') && !/^(?:别针|別針|不丹)$/.test(label)) risks.push('negation');
  const drift = input.reviewedLabel !== undefined && compactLabel(input.reviewedLabel) !== label;
  if (drift) risks.push('label_drift');
  if (input.sourceConflict === true) risks.push('source_conflict');

  // An explicit lookup outcome outranks the offline lexical hint. A timeout is
  // never a miss. Hard sentence/role/polarity guards outrank every lookup result.
  const missing = input.libraryStatus === 'missing' || (input.libraryStatus === undefined && knownGap);
  let strategy = missing ? 'generate' : 'original';
  if (needsScene || input.category === 'function_word' || composition?.decision === 'abstain' &&
      (missing || risks.length)) strategy = 'scene';
  if (direction && strategy !== 'scene') strategy = 'dual_state';
  const requiresBlindAB = risks.length > 0;
  const recommendation = drift || input.sourceConflict === true ? 'verify_label'
    : strategy === 'dual_state' ? 'show_before_after'
      : strategy === 'scene' ? 'use_sentence_card'
        : input.libraryStatus === 'failed' ? 'retry_lookup'
          : strategy === 'original' ? 'use_original' : 'generate_candidate';
  return {
    bucket: requiresBlindAB ? 'blind_ab' : strategy,
    strategy, recommendation, risks,
    allowSingleImage: recommendation === 'generate_candidate' && !composition,
    requiresBlindAB,
    requiresHumanReview: requiresBlindAB
  };
}

function generationBlock(input, route = routePictogram(input)) {
  if (route.allowSingleImage) return null;
  const fallbackText = input.label.trim();
  const prior = assessCompositionRelease({ sourceText: fallbackText, candidates: [] });
  return {
    code: 'PICTOGRAM_COMPOSITION_ABSTAINED',
    ...(prior || { decision: 'abstain', reason: route.recommendation, fallbackText }),
    route
  };
}

function requireGenerationRoute(input) {
  const route = routePictogram(input);
  const block = generationBlock(input, route);
  if (block) throw Object.assign(new Error('Pictogram requires a different presentation'), block, { status: 422 });
  return route;
}

module.exports = { routePictogram, generationBlock, requireGenerationRoute };
