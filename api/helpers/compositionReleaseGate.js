'use strict';

const { extractHighRiskSpans } = require('./highRiskSpanGuard');

function assessCompositionRelease({ sourceText, candidates, approvedTemplates = [] }) {
  const { negations, medication, quantities } = extractHighRiskSpans(sourceText);
  const roleText = sourceText.normalize('NFKC').replace(/\s+/g, '');
  const roles = /(?:(?:我|你|您|他|她|佢|我们|你们|他们).*?(?:給|给|畀|遞|递|送|递交|拿|还|還|交|借).*?(?:我|你|您|他|她|佢))|(?:給|给|畀|遞|递|送|递交|还|還|交|借)(?:我|你|您|他|她|佢)/.test(roleText);
  const risks = [
    ...(quantities.length ? ['quantity'] : []),
    ...(negations.length ? ['negation'] : []),
    ...(medication.length ? ['medication'] : []),
    ...(roles ? ['role_direction'] : [])
  ];
  if (!risks.length) return null;

  const abstain = reason => ({ decision: 'abstain', reason, fallbackText: sourceText });
  if (candidates.some(card => card && (
    card.semantics?.relation === 'conflict' ||
    ['conflict', 'drift_pending_review'].includes(card.assetIdentity?.reviewStatus)
  ))) return abstain('composition_conflict');

  const templates = approvedTemplates.filter(template =>
    template.sourceText === sourceText && template.reviewVersion &&
    risks.every(risk => template.risks?.includes(risk))
  );
  if (!templates.length) return abstain('reviewed_template_missing');
  if (!candidates.length || candidates.some(card =>
    card?.assetIdentity?.reviewStatus !== 'approved_equivalent' ||
    card.assetIdentity.abstainEligibility !== true ||
    !card.assetIdentity.assetId || !card.assetIdentity.reviewVersion
  )) return abstain('composition_unchecked');

  const matched = templates.find(template =>
    Array.isArray(template.assets) && template.assets.length === candidates.length &&
    template.assets.every((reviewed, index) => {
      const asset = candidates[index].assetIdentity;
      return reviewed.assetId === asset.assetId && reviewed.reviewVersion === asset.reviewVersion;
    })
  );
  if (!matched) return abstain('composition_conflict');
  return { decision: 'approved_equivalent', reviewVersion: matched.reviewVersion };
}

module.exports = { assessCompositionRelease };
