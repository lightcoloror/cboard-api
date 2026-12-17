'use strict';

const { createRuntime, policyFromEnvironment } = require('../helpers/careTrialRuntime');
const { validatePolicy } = require('../helpers/careTrialClaim');
const { createCareTrialRateLimitRuntime, consumeCareTrialLimits } = require('../helpers/careTrialRateLimit');
const { authenticated, requireAdmin } = require('../helpers/userAccess');

const trialEnabled = env => env.CARE_NEXT_ENABLED === 'true' && env.CARE_PUBLIC_TRIAL_ENABLED === 'true';

function createCareTrialController({ env = process.env, runtimeFactory = createRuntime, policyReader = policyFromEnvironment, limiters, limiterRuntimeFactory = createCareTrialRateLimitRuntime, consumeLimits = consumeCareTrialLimits } = {}) {
  let cachedLimiters = limiters;
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!req.user || !req.user.id) return res.status(401).json({ code: 'LOGIN_REQUIRED' });
    if (!trialEnabled(env)) return res.status(503).json({ code: 'CARE_TRIAL_DISABLED' });
    const policy = validatePolicy(policyReader());
    if (!policy) return res.status(503).json({ code: 'TRIAL_NOT_CONFIGURED' });
    try {
      // Kept in this controller closure: it is still Mongo-backed, but a
      // request does not recreate rate-limiter indexes or connection setup.
      if (!cachedLimiters) cachedLimiters = limiterRuntimeFactory().limiters;
      await consumeLimits({ limiters: cachedLimiters, accountId: String(req.user.id), ip: req.ip });
      const result = await runtimeFactory({ policy }).claim(String(req.user.id), req.body && req.body.familyId);
      return res.status(200).json(result);
    } catch (error) {
      if (error.retryAfter) res.set('Retry-After', String(error.retryAfter));
      return res.status(error.status || 503).json({ code: error.code || 'CARE_TRIAL_UNAVAILABLE' });
    }
  };
}

exports.claimCareTrial = createCareTrialController();
exports.createCareTrialController = createCareTrialController;

function createCareTrialApprovalController({ env = process.env, approvalFactory = require('../helpers/careTrialApprovals').createRuntime } = {}) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const access = requireAdmin(req);
    if (!access.ok) return res.status(access.status).json({ code: access.body.error.code });
    if (!trialEnabled(env)) return res.status(503).json({ code: 'CARE_TRIAL_DISABLED' });
    const body = req.body || {};
    try {
      if (req.method === 'GET') return res.status(200).json({ items: await approvalFactory().list() });
      if (body.action === 'approve' || body.action === 'approve-request') return res.status(200).json(await approvalFactory().approve(access.id, body));
      if (body.action === 'reject-request') return res.status(200).json(await approvalFactory().rejectRequest(access.id, body));
      if (body.action === 'revoke') return res.status(200).json(await approvalFactory().revoke(access.id, body.accountId));
      return res.status(400).json({ code: 'INVALID_TRIAL_APPROVAL' });
    } catch (error) {
      return res.status(error.status || 503).json({ code: error.status ? error.code : 'TRIAL_APPROVAL_UNAVAILABLE' });
    }
  };
}

exports.manageCareTrialApproval = createCareTrialApprovalController();
exports.listCareTrialApprovals = exports.manageCareTrialApproval;
exports.createCareTrialApprovalController = createCareTrialApprovalController;

async function careTrialRequest(req, res) {
  res.set('Cache-Control', 'no-store');
  const access = authenticated(req);
  if (!access.ok) return res.status(access.status).json({ code: access.body.error.code });
  if (!trialEnabled(process.env)) return res.status(503).json({ code: 'CARE_TRIAL_DISABLED' });
  try {
    const runtime = require('../helpers/careTrialApprovals').createRuntime();
    const result = await (req.method === 'GET' ? runtime.read(access.id) : runtime.submit(access.id));
    return res.status(200).json(result);
  } catch (error) {
    return res.status(error.status || 503).json({ code: error.status ? error.code : 'TRIAL_APPROVAL_UNAVAILABLE' });
  }
}

exports.getCareTrialRequest = careTrialRequest;
exports.submitCareTrialRequest = careTrialRequest;
