'use strict';

const { performance } = require('perf_hooks');
const { createRuntime } = require('../helpers/careRuntime');
const { createStructuredPrivacyTelemetry, latencyBucket } = require('../helpers/structuredPrivacyTelemetry');

const telemetry = createStructuredPrivacyTelemetry(line => process.stdout.write(line));

function createCorrectionHandlers({
  runtime = createRuntime,
  enabled = () => process.env.CARE_COLLABORATION_ENABLED === 'true',
  emit = telemetry.emit
} = {}) {
  const handle = (operation, stage) => async (req, res) => {
    const start = performance.now();
    let status = 503;
    let outcome = 'error';
    let result = { code: 'CARE_DISABLED' };
    res.set('Cache-Control', 'no-store, private');
    if (enabled()) {
      try {
        const params = req.swagger.params;
        result = await runtime().corrections(
          String(req.user.id), params.profileId.value, operation, req.body,
          params.proposalId && params.proposalId.value
        );
        status = result.conflict ? 409 : 200;
        outcome = result.code === 'CORRECTION_HIGH_RISK_BLOCKED' ? 'blocked' : result.conflict ? 'conflict' : 'ok';
      } catch (error) {
        status = [400, 403, 404, 409, 413].includes(error.status) ? error.status : 503;
        result = { code: status === 503 ? 'CORRECTION_STORAGE_UNAVAILABLE' : error.code };
        outcome = status === 409 ? 'conflict' : status < 500 ? 'denied' : 'error';
      }
    }
    emit({
      schema: 'communication_v1', event: 'correction_governance', axis: 'caregiver_correction',
      stage, outcome, latencyBucket: latencyBucket(performance.now() - start), count: 1
    });
    return res.status(status).json(result);
  };

  return {
    listCorrectionProposals: handle('list', 'list'),
    getCorrectionSnapshot: handle('snapshot', 'snapshot'),
    acknowledgeCorrectionSnapshot: handle('confirmSnapshot', 'snapshot_ack'),
    createCorrectionProposal: handle('create', 'draft'),
    submitCorrectionProposal: handle('submit', 'submit'),
    withdrawCorrectionProposal: handle('withdraw', 'withdraw'),
    reviewCorrectionProposal: handle('review', 'review'),
    revokeCorrectionProposal: handle('revoke', 'revoke')
  };
}

module.exports = { ...createCorrectionHandlers(), createCorrectionHandlers };
