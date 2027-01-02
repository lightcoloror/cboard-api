'use strict';
const careRuntime = require('../helpers/careRuntime');
const { consumeAuthRequestLimits, getAuthRequestLimiters } = require('../helpers/authRequestRateLimit');
function handler(fn) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (process.env.CARE_COLLABORATION_ENABLED !== 'true') return res.status(503).json({ code: 'CARE_DISABLED' });
    try {
      const result = await fn(careRuntime.createRuntime(), String(req.user.id), req, res);
      res.status(result && result.conflict ? 409 : 200).json(result);
    } catch (error) {
      if (Number.isSafeInteger(error.retryAfter) && error.retryAfter > 0) res.set('Retry-After', String(error.retryAfter));
      res.status(error.status || 503).json({ code: error.code || 'CARE_STORAGE_UNAVAILABLE' });
    }
  };
}
const profile = req => req.swagger.params.profileId.value;
const revisionOptions = req => ({
  ifMatch: typeof req.get === 'function' ? req.get('if-match') : req.headers && req.headers['if-match'],
  ...(req.query && req.query.expectedRevision !== undefined ? { expectedRevision: req.query.expectedRevision } : {}),
  ...(req.query && req.query.ifMatchVersion !== undefined ? { ifMatchVersion: req.query.ifMatchVersion } : {})
});
exports.listFamilies = handler((s, u) => s.families(u));
exports.getContext = handler((s, u) => s.context(u));
exports.setContext = handler((s, u, r) => s.context(u, r.body));
exports.getEntitlements = handler((s, u, r) => s.entitlements(u, profile(r)));
exports.transferAdministrator = handler((s, u, r) => s.transferAdmin(u, profile(r), r.body));
exports.listFavorites = handler((s, u, r) => s.favorites(u, profile(r)));
exports.writeFavorite = handler((s, u, r) => s.favorite(u, profile(r), r.body, revisionOptions(r)));
exports.writeFavoriteOriginal = handler((s, u, r) => s.favoriteOriginal(u, profile(r), r.body, revisionOptions(r)));
exports.migrationPreview = handler((s, u, r) => require('../helpers/careMigrationPreview').previewCareMigration(
  require('mongoose').connection, { id: u, email: r.user.email }));
exports.createFamily = handler(async (s, u, r) => {
  await consumeAuthRequestLimits({ limiters: getAuthRequestLimiters('familyCreate'), operation: 'familyCreate', email: u, ip: r.ip });
  return s.createFamily(u, r.body);
});
exports.listProfiles = handler((s, u) => s.profiles(u));
exports.createProfile = handler(async (s, u, r) => {
  await consumeAuthRequestLimits({ limiters: getAuthRequestLimiters('profileCreate'), operation: 'profileCreate', email: u, ip: r.ip });
  return s.createProfile(u, r.body);
});
exports.getProfile = handler(async (s, u, r, res) => {
  const result = await s.snapshot(u, profile(r), r.query.since === undefined ? -1 : Number(r.query.since));
  if (Number.isSafeInteger(result && result.cursor)) res.set('ETag', `"${result.cursor}"`);
  return result;
});
exports.command = handler((s, u, r) => s.command(u, profile(r), r.body, revisionOptions(r)));
exports.acceptInvitation = handler(async (s, u, r) => {
  await consumeAuthRequestLimits({ limiters: getAuthRequestLimiters('invitationAccept'), operation: 'invitationAccept', email: u, ip: r.ip });
  return s.accept(u, r.body.token);
});
exports.getAudit = handler((s, u, r) => s.audit(u, profile(r), r.query && r.query.since !== undefined ? Number(r.query.since) : undefined));
exports.uploadMedia = handler((s, u, r) => s.upload(u, profile(r), r.body, revisionOptions(r)));
exports.getMedia = handler((s, u, r) => s.download(u, profile(r), r.swagger.params.mediaId.value));
exports.deleteMedia = handler((s, u, r) => s.deleteMedia(u, profile(r), r.swagger.params.mediaId.value, { ...revisionOptions(r), body: r.body }));
