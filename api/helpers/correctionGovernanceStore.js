'use strict';

const { isDeepStrictEqual } = require('util');
const { fail } = require('./carePolicy');
const { guardHighRiskSpans } = require('./highRiskSpanGuard');
const reviewed = require('../data/picinterpreterReviewedArasaac.json');

const labelsByPictogram = new Map();
const catalogLabels = {
  ...reviewed.concepts,
  ...Object.fromEntries(Object.entries(reviewed.aliases).map(([label, concept]) => [label, reviewed.concepts[concept]]))
};
for (const [label, ids] of Object.entries(catalogLabels)) {
  for (const id of ids) {
    const key = `arasaac:${id}`;
    if (!labelsByPictogram.has(key)) labelsByPictogram.set(key, []);
    labelsByPictogram.get(key).push(label);
  }
}

const ACTIONS = ['replace', 'remove'];
const REASONS = ['caregiver_confirmed', 'incorrect_mapping', 'insufficient_evidence'];
const TRANSITIONS = {
  draft: ['pending_review'],
  pending_review: ['approved', 'rejected', 'conflicted', 'withdrawn'],
  approved: ['revoked']
};

function validId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value) &&
    value !== 'constructor' && value !== 'prototype';
}

function assertBody(body, keys) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== keys.length ||
      !keys.every(key => Object.prototype.hasOwnProperty.call(body, key))) {
    fail(400, 'INVALID_CORRECTION_INPUT');
  }
}

function assertRevision(value) {
  if (!Number.isSafeInteger(value) || value < 0) fail(400, 'INVALID_CORRECTION_REVISION');
}

function transition(proposal, status) {
  if (!(TRANSITIONS[proposal.status] || []).includes(status)) {
    fail(409, 'CORRECTION_TRANSITION_CONFLICT');
  }
  proposal.status = status;
  proposal.proposalRevision++;
}

function proposalView(proposal) {
  const { proposedBy, reviewedAgainst, ...view } = proposal;
  return view;
}

function assertProposalRevision(proposal, revision) {
  assertRevision(revision);
  if (proposal.proposalRevision !== revision) fail(409, 'CORRECTION_PROPOSAL_REVISION_CONFLICT');
}

function blocksHighRisk(proposal) {
  const before = labelsByPictogram.get(proposal.beforePictogramId);
  const after = proposal.proposedAction === 'remove' ? [''] : labelsByPictogram.get(proposal.afterPictogramId);
  return before.some(source => after.some(candidate => !guardHighRiskSpans(source, candidate).passed));
}

// State lives inside the sealed CareProfile document. The caller retries
// from a fresh document after a failed compare-and-swap.
function createCorrectionGovernanceStore(savedState, { workspaceId, profileId, now }) {
  const state = savedState || { scopeVersion: 0, proposals: {}, rules: {}, tombstones: {}, reviewKeys: {}, decisions: {} };
  const unchanged = value => ({ noWrite: true, value });
  const changed = value => ({ state, value });
  const keyFor = value => `key:${value}`;
  const snapshot = () => ({
    workspaceId, profileId, scopeVersion: state.scopeVersion,
    rules: Object.values(state.rules),
    tombstones: Object.values(state.tombstones)
  });
  const staleScope = () => ({ conflict: true, code: 'CORRECTION_SCOPE_VERSION_CONFLICT', scopeVersion: state.scopeVersion });
  const ruleRevision = key => (state.rules[key] || state.tombstones[key] || {}).ruleRevision || 0;
  function getProposal(id) {
    if (!validId(id)) fail(400, 'INVALID_CORRECTION_PROPOSAL_ID');
    const proposal = state.proposals[keyFor(id)];
    if (!proposal) fail(404, 'CORRECTION_PROPOSAL_NOT_FOUND');
    return proposal;
  }

  return {
    list(actor, canReview) {
      return Object.values(state.proposals)
        .filter(proposal => canReview || proposal.proposedBy === actor)
        .map(proposalView);
    },
    snapshot,
    confirmSnapshot(body) {
      assertBody(body, ['workspaceId', 'profileId', 'scopeVersion', 'rules', 'tombstones']);
      assertRevision(body.scopeVersion);
      // Snapshots are server-owned. A write-back only acknowledges the exact current view.
      return isDeepStrictEqual(body, snapshot()) ? unchanged(snapshot()) : unchanged(staleScope());
    },
    create(actor, body) {
      assertBody(body, ['proposalId', 'ruleKey', 'proposedAction', 'beforePictogramId', 'afterPictogramId', 'baseRevision', 'scopeVersion']);
      assertRevision(body.scopeVersion);
      assertRevision(body.baseRevision);
      if (!validId(body.proposalId) || !validId(body.ruleKey) || !ACTIONS.includes(body.proposedAction) ||
          !labelsByPictogram.has(body.beforePictogramId) ||
          (body.proposedAction === 'replace'
            ? !labelsByPictogram.has(body.afterPictogramId) || body.afterPictogramId === body.beforePictogramId
            : body.afterPictogramId !== null)) {
        fail(400, 'INVALID_CORRECTION_PROPOSAL');
      }
      if (body.scopeVersion !== state.scopeVersion) return unchanged(staleScope());
      const key = keyFor(body.proposalId);
      const existing = state.proposals[key];
      const { scopeVersion, ...input } = body;
      if (existing) {
        if (existing.proposedBy !== actor || Object.keys(input).some(field => input[field] !== existing[field])) {
          fail(409, 'CORRECTION_PROPOSAL_ID_REUSED');
        }
        return unchanged(proposalView(existing));
      }
      const ruleKey = keyFor(input.ruleKey);
      if (input.baseRevision > ruleRevision(ruleKey)) fail(409, 'CORRECTION_RULE_CONFLICT');
      const proposal = {
        ...input, workspaceId, profileId, status: 'draft', proposalRevision: 1, proposedBy: actor,
        reviewedAgainst: (state.decisions[ruleKey] || {}).proposalId || null
      };
      state.proposals[key] = proposal;
      return changed(proposalView(proposal));
    },
    submit(actor, id, body) {
      assertBody(body, ['proposalRevision']);
      const proposal = getProposal(id);
      if (proposal.proposedBy !== actor) fail(403, 'CORRECTION_AUTHOR_REQUIRED');
      assertProposalRevision(proposal, body.proposalRevision);
      transition(proposal, 'pending_review');
      return changed(proposalView(proposal));
    },
    withdraw(actor, id, body) {
      assertBody(body, ['proposalRevision']);
      const proposal = getProposal(id);
      if (proposal.proposedBy !== actor) fail(403, 'CORRECTION_AUTHOR_REQUIRED');
      assertProposalRevision(proposal, body.proposalRevision);
      transition(proposal, 'withdrawn');
      return changed(proposalView(proposal));
    },
    review(actor, id, body) {
      assertBody(body, ['proposalRevision', 'decision', 'reasonCode', 'idempotencyKey']);
      assertRevision(body.proposalRevision);
      if (!['approve', 'reject'].includes(body.decision) || !REASONS.includes(body.reasonCode) ||
          !validId(body.idempotencyKey)) fail(400, 'INVALID_CORRECTION_REVIEW');
      const proposal = getProposal(id);
      const reviewKey = `${actor}:${body.idempotencyKey}`;
      const previousId = state.reviewKeys[reviewKey];
      if (previousId) {
        const review = previousId === id ? proposal.review : null;
        if (!review || Object.keys(body).some(field => body[field] !== review[field])) {
          fail(409, 'CORRECTION_REVIEW_KEY_REUSED');
        }
        return unchanged(reviewResult(proposal));
      }
      assertProposalRevision(proposal, body.proposalRevision);
      if (proposal.status !== 'pending_review') fail(409, 'CORRECTION_TRANSITION_CONFLICT');
      const key = keyFor(proposal.ruleKey);
      const previousDecision = state.decisions[key];
      let status = body.decision === 'approve' ? 'approved' : 'rejected';
      if (proposal.baseRevision !== ruleRevision(key) ||
          (status === 'approved' && state.rules[key]) ||
          (previousDecision && previousDecision.baseRevision === proposal.baseRevision &&
           previousDecision.proposalId !== proposal.reviewedAgainst &&
           previousDecision.decision !== body.decision)) {
        status = 'conflicted';
        proposal.conflictCode = 'CORRECTION_RULE_CONFLICT';
      } else if (status === 'approved' && blocksHighRisk(proposal)) {
        status = 'rejected';
        proposal.conflictCode = 'CORRECTION_HIGH_RISK_BLOCKED';
      } else if (!previousDecision || previousDecision.baseRevision !== proposal.baseRevision ||
                 previousDecision.decision !== body.decision) {
        state.decisions[key] = { baseRevision: proposal.baseRevision, decision: body.decision, proposalId: id };
      }
      transition(proposal, status);
      proposal.review = { proposalId: id, reviewerId: actor, reviewedAt: new Date(now()).toISOString(), ...body };
      state.reviewKeys[reviewKey] = id;
      if (status === 'approved') {
        state.scopeVersion++;
        state.rules[key] = {
          ruleKey: proposal.ruleKey, proposedAction: proposal.proposedAction,
          beforePictogramId: proposal.beforePictogramId, afterPictogramId: proposal.afterPictogramId,
          ruleRevision: proposal.baseRevision + 1, sourceProposalId: id, scopeVersion: state.scopeVersion
        };
      }
      return changed(reviewResult(proposal));
    },
    revoke(id, body) {
      assertBody(body, ['scopeVersion']);
      assertRevision(body.scopeVersion);
      const proposal = getProposal(id);
      if (proposal.status === 'revoked') return unchanged({ proposal: proposalView(proposal), ...snapshot() });
      if (body.scopeVersion !== state.scopeVersion) return unchanged(staleScope());
      const key = keyFor(proposal.ruleKey);
      const rule = state.rules[key];
      if (!rule || rule.sourceProposalId !== id) fail(409, 'CORRECTION_RULE_NOT_ACTIVE');
      transition(proposal, 'revoked');
      delete state.rules[key];
      state.scopeVersion++;
      state.tombstones[key] = {
        ruleKey: proposal.ruleKey, ruleRevision: rule.ruleRevision + 1,
        sourceProposalId: id, scopeVersion: state.scopeVersion
      };
      return changed({ proposal: proposalView(proposal), ...snapshot() });
    }
  };

  function reviewResult(proposal) {
    return {
      proposal: proposalView(proposal),
      scopeVersion: state.scopeVersion,
      ...(proposal.conflictCode ? { conflict: true, code: proposal.conflictCode } : {})
    };
  }
}

module.exports = { createCorrectionGovernanceStore };
