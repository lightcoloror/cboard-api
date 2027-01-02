'use strict';
const crypto = require('crypto');
const policy = require('./carePolicy');
const { mergeLibraryEdit } = require('./careLibraryMerge');
const { createCorrectionGovernanceStore } = require('./correctionGovernanceStore');
const id = () => crypto.randomBytes(16).toString('hex');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
// Backup import can reorder object keys without changing the operation.
const commandFingerprint = body => hash(JSON.stringify(body, (_, value) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value));
const clone = value => JSON.parse(JSON.stringify(value));
const permissions = ['read', 'library.edit', 'preferences.edit', 'members.manage'];
const fail = (status, code) => { const e = new Error(code); e.status = status; e.code = code; throw e; };
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
function parseRevisionToken(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) fail(400, 'INVALID_REVISION');
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const match = /^(?:W\/)?"?(\d+)"?$/.exec(trimmed);
    if (!match) fail(400, 'INVALID_REVISION');
    const parsed = Number(match[1]);
    if (!Number.isSafeInteger(parsed) || parsed < 0) fail(400, 'INVALID_REVISION');
    return parsed;
  }
  fail(400, 'INVALID_REVISION');
}
function resolveExpectedRevision(body, options = {}) {
  const candidates = [];
  for (const key of ['expectedRevision', 'ifMatchVersion']) {
    if (body && Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined && body[key] !== null) {
      if (!Number.isSafeInteger(body[key]) || body[key] < 0) fail(400, 'INVALID_REVISION');
      candidates.push(body[key]);
    }
    if (options && Object.prototype.hasOwnProperty.call(options, key) && options[key] !== undefined && options[key] !== null && options[key] !== '') {
      candidates.push(parseRevisionToken(options[key]));
    }
  }
  if (options && options.ifMatch !== undefined && options.ifMatch !== null && options.ifMatch !== '') {
    candidates.push(parseRevisionToken(options.ifMatch));
  }
  if (!candidates.length) return undefined;
  const expected = candidates[0];
  if (candidates.some(value => value !== expected)) fail(400, 'INVALID_REVISION');
  return expected;
}
function syncConflict({ doc, current = null, reason = 'VERSION_MISMATCH', expectedRevision, operationId, target } = {}) {
  const currentRevision = doc && Number.isSafeInteger(doc.rev) ? doc.rev : 0;
  return {
    conflict: true,
    code: 'CARE_SYNC_CONFLICT',
    reason,
    currentRevision,
    cursor: currentRevision,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    currentVersion: current && Number.isSafeInteger(current.version) ? current.version : 0,
    current,
    ...(operationId !== undefined ? { operationId } : {}),
    ...(target !== undefined ? { target } : {})
  };
}
const ALLOWED_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
const MAX_MEDIA_BASE64_LENGTH = 4 * Math.ceil(MAX_MEDIA_BYTES / 3);
const hasValidImageMagic = (type, buffer) => {
  if (type === 'image/png') {
    return buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  }
  if (type === 'image/jpeg') {
    return buffer.length >= 3 && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255;
  }
  if (type === 'image/gif') {
    return buffer.length >= 6 && ['GIF87a', 'GIF89a'].includes(buffer.toString('ascii', 0, 6));
  }
  return buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP';
};
function mediaReferences(value, ids = new Set(), depth = 0) {
  if (depth > 24) fail(400, 'INVALID_VALUE_DEPTH');
  if (value && typeof value === 'object') {
    if (value.mediaId) ids.add(value.mediaId);
    for (const item of Object.values(value)) mediaReferences(item, ids, depth + 1);
  }
  return ids;
}
function validateBuiltinImageReferences(value, depth = 0) {
  if (depth > 24) fail(400, 'INVALID_VALUE_DEPTH');
  if (!value || typeof value !== 'object') return;
  if (Object.prototype.hasOwnProperty.call(value, 'builtinImage')) {
    const reference = value.builtinImage;
    const keys = reference && typeof reference === 'object' && !Array.isArray(reference)
      ? Object.keys(reference) : [];
    if (
      keys.length !== 3 ||
      keys.some(key => !['catalog', 'boardId', 'tileId'].includes(key)) ||
      reference.catalog !== 'cboard-default-v1' ||
      !validId(reference.boardId) ||
      !validId(reference.tileId) ||
      ['mediaId', 'image', 'url'].some(key =>
        Object.prototype.hasOwnProperty.call(value, key) &&
        value[key] !== null && value[key] !== ''
      )
    ) fail(400, 'INVALID_BUILTIN_IMAGE');
  }
  for (const item of Object.values(value)) validateBuiltinImageReferences(item, depth + 1);
}
function text(value, max = 100) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail(400, 'INVALID_TEXT');
  return value.trim();
}
function assertAccessibleFamily(family) {
  if (!family) fail(403, 'FAMILY_ACCESS_DENIED');
  const status = family.closure && family.closure.status || 'open';
  if (status === 'closing') fail(409, 'FAMILY_CLOSING');
  if (status === 'closed') fail(403, 'FAMILY_CLOSED');
  if (status !== 'open') fail(403, 'FAMILY_CLOSED');
  return family;
}
function createCareService({ store, encryption, media, mediaQuota = null, now = () => Date.now(), enforceEntitlements = false }) {
  const favorites = require('./careFavorites').createCareFavorites({ store, encryption, now });
  async function familyPolicy(familyId) {
    const family = await store.getFamily(familyId);
    assertAccessibleFamily(family);
    const state = encryption.open(family.sealed, `family:${familyId}`);
    return { family, state, rights: policy.entitlement(state.subscription, now()) };
  }
  async function checkEntitlement(familyId, operation) {
    const { rights } = await familyPolicy(familyId);
    if (enforceEntitlements) policy.requireEntitlement(rights, operation);
  }
  async function load(profileId, user, permission = 'read') {
    if (!validId(profileId)) fail(400, 'INVALID_PROFILE');
    const doc = await store.getProfile(profileId);
    if (!doc) fail(403, 'PROFILE_ACCESS_DENIED');
    const state = encryption.open(doc.sealed, `profile:${profileId}`);
    const family = await store.getFamily(doc.familyId);
    if (!family) fail(403, 'PROFILE_ACCESS_DENIED');
    assertAccessibleFamily(family);
    const previousAdmin = state.adminOwner || doc.owner;
    if (family && family.owner !== previousAdmin) {
      if (state.grants[previousAdmin]) state.grants[previousAdmin] = state.grants[previousAdmin].filter(p => p !== 'members.manage');
      state.grants[family.owner] = [...permissions];
      state.adminOwner = family.owner;
    }
    if (family) doc.owner = family.owner;
    if (state.deleted || !state.grants[user] || !state.grants[user].includes(permission)) fail(403, 'PROFILE_ACCESS_DENIED');
    return { doc, state };
  }
  async function save(doc, state, actor) {
    // Leave room for each active correction's tombstone and revocation audit.
    const revokeReserve = state.corrections ? Object.keys(state.corrections.rules).length * 512 : 0;
    if (Buffer.byteLength(JSON.stringify(state)) + revokeReserve > 5 * 1024 * 1024) fail(413, 'PROFILE_CAPACITY_REACHED');
    const sealed = encryption.seal(state, `profile:${doc._id}`);
    return store.casProfile(doc._id, doc.rev, { sealed, rev: doc.rev + 1, members: Object.keys(state.grants) }, { expectedOwner: doc.owner, actor });
  }
  function audit(state, actor, action, target, revision, details = {}) {
    const at = now();
    const kind = details.kind || action;
    const changeType = details.changeType || action;
    const entry = { actor, action, target, revision, at, kind, changeType };
    if (details.previousVersion !== undefined) entry.previousVersion = details.previousVersion;
    if (details.version !== undefined) entry.version = details.version;
    if (details.merged) entry.merged = true;
    if (details.resolvedAlternatives) entry.resolvedAlternatives = true;
    if (details.mediaType) entry.mediaType = details.mediaType;
    if (details.visibility) entry.visibility = details.visibility;
    entry.summary = {
      actor,
      at,
      action,
      kind,
      changeType,
      target,
      revision,
      ...(details.previousVersion !== undefined ? { previousVersion: details.previousVersion } : {}),
      ...(details.version !== undefined ? { version: details.version } : {})
    };
    state.audit.push(entry);
  }
  function view(doc, state, user, since = -1) {
    return { id: doc._id, familyId: doc.familyId, name: state.name, cursor: doc.rev, revision: doc.rev,
      permissions: state.grants[user], owner: doc.owner === user,
      resources: Object.values(state.resources).filter(r => r.seq > since),
      ...(state.grants[user].includes('members.manage') ? { members: state.grants,
        invitations: Object.entries(state.invites).map(([invitationId, v]) => ({ invitationId,
          expiresAt: v.expiresAt, revoked: v.revoked, acceptedBy: v.acceptedBy, permissions: v.permissions })) } : {}) };
  }
  function referencesMedia(resource, mediaId) {
    return !resource.deleted && (mediaReferences(resource.value).has(mediaId) ||
      resource.alternatives?.some(value => mediaReferences(value).has(mediaId)));
  }
  function accessibleMedia(state, user, mediaId) {
    const entry = state.media && state.media[mediaId];
    return entry && !entry.deleted && (!entry.owner || entry.owner === user ||
      Object.values(state.resources).some(r => referencesMedia(r, mediaId)));
  }
  async function pinFavoriteMedia(profileId, user, value) {
    if (!mediaReferences(value).size) return;
    await mutate(profileId, user, 'read', (state) => {
      for (const mediaId of mediaReferences(value)) {
        if (!validId(mediaId) || !accessibleMedia(state, user, mediaId)) fail(400, 'MEDIA_NOT_READY');
        // Retain pins until explicit storage reconciliation; a concurrent original
        // write must never race physical deletion of its attachment.
        state.media[mediaId].favoritePinned = true;
      }
      return { value: true };
    });
  }
  async function mutate(profileId, user, permission, fn, securityOnly = false) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const { doc, state } = await load(profileId, user, permission);
      if (!securityOnly) await checkEntitlement(doc.familyId, 'write');
      const result = await fn(state, doc);
      if (result.noWrite) return result.value;
      if (await save(doc, state, user)) return result.value;
    }
    fail(409, 'RETRY_CONCURRENT_CHANGE');
  }
  return {
    async corrections(user, profileId, operation, body, proposalId) {
      const openCorrections = (state, doc) => createCorrectionGovernanceStore(state.corrections, {
        workspaceId: doc.familyId, profileId: doc._id, now
      });
      if (['list', 'snapshot', 'confirmSnapshot'].includes(operation)) {
        const { doc, state } = await load(profileId, user);
        await checkEntitlement(doc.familyId, 'download');
        const corrections = openCorrections(state, doc);
        if (operation === 'list') return { proposals: corrections.list(user, state.grants[user].includes('members.manage')) };
        if (operation === 'confirmSnapshot') return corrections.confirmSnapshot(body).value;
        return corrections.snapshot();
      }

      const adminOperation = operation === 'review' || operation === 'revoke';
      return mutate(profileId, user, adminOperation ? 'members.manage' : 'library.edit', (state, doc) => {
        const corrections = openCorrections(state, doc);
        let result;
        switch (operation) {
          case 'create': result = corrections.create(user, body); break;
          case 'submit': result = corrections.submit(user, proposalId, body); break;
          case 'withdraw': result = corrections.withdraw(user, proposalId, body); break;
          case 'review': result = corrections.review(user, proposalId, body); break;
          case 'revoke': result = corrections.revoke(proposalId, body); break;
          default: fail(400, 'UNKNOWN_CORRECTION_OPERATION');
        }
        if (result.noWrite) return result;
        state.corrections = result.state;
        audit(state, user, `correction.${operation}`, proposalId || body.proposalId, doc.rev + 1, {
          kind: 'correction', changeType: operation
        });
        return { value: result.value };
      }, operation === 'revoke' || operation === 'withdraw');
    },
    async transferAdmin(user, profileId, body) {
      if (!validId(body.member) || !validId(body.operationId)) fail(400, 'INVALID_ADMINISTRATOR');
      for (let attempt = 0; attempt < 8; attempt++) {
        const { doc, state } = await load(profileId, user, 'read');
        const { family, state: familyState } = await familyPolicy(doc.familyId);
        familyState.adminReceipts = familyState.adminReceipts || {};
        const key = `${user}:${body.operationId}`;
        if (familyState.adminReceipts[key]) {
          if (familyState.adminReceipts[key] !== body.member) fail(409, 'OPERATION_ID_REUSED');
          return { ok: true };
        }
        if (family.owner !== user || !state.grants[body.member]) fail(403, 'OWNER_REQUIRED');
        // Trial reservation and transfer both compare the same family revision.
        if (familyState.trialClaim) fail(409, 'TRIAL_ADMIN_TRANSFER_RESTRICTED');
        await checkEntitlement(doc.familyId, 'write');
        familyState.adminReceipts[key] = body.member;
        familyState.audit = [...(familyState.audit || []), { actor: user, action: 'administrator.transfer', target: body.member, at: now() }];
        if (await store.casFamily(family._id, family.rev || 0, { owner: body.member, rev: (family.rev || 0) + 1, sealed: encryption.seal(familyState, `family:${family._id}`) })) return { ok: true };
      }
      fail(409, 'RETRY_CONCURRENT_CHANGE');
    },
    async favorites(user, profileId) {
      const { doc } = await load(profileId, user);
      await checkEntitlement(doc.familyId, 'download');
      return { items: (await favorites.list(user)).filter(r => r.profileId === profileId) };
    },
    async favorite(user, profileId, body, options = {}) {
      const expectedRevision = resolveExpectedRevision(body, options);
      const { doc } = await load(profileId, user);
      await checkEntitlement(doc.familyId, 'write');
      if (body.action === 'put') validateBuiltinImageReferences(body.value);
      const replayed = body && validId(body.operationId) ? await favorites.hasReceipt(user, user, body.operationId) : false;
      if (!replayed && expectedRevision !== undefined && doc.rev !== expectedRevision) {
        const current = body && validId(body.resourceId) ? await favorites.get(user, body.resourceId) : null;
        return syncConflict({ doc, current: current && current.profileId === profileId ? current : null,
          reason: 'REVISION_MISMATCH', expectedRevision, operationId: body && body.operationId, target: body && body.resourceId });
      }
      await pinFavoriteMedia(profileId, user, body.value);
      return favorites.write(user, user, body, profileId, { profileRevision: doc.rev, expectedRevision });
    },
    async context(user, body) {
      if (!store.getAccount) fail(503, 'ACCOUNT_STORE_UNAVAILABLE');
      for (let attempt = 0; attempt < 8; attempt++) {
        const doc = await store.getAccount(user);
        const state = doc ? encryption.open(doc.sealed, `account:${user}`) : { selectedProfileId: null };
        if (body !== undefined) {
          if (body.profileId !== null) await load(body.profileId, user);
          state.selectedProfileId = body.profileId;
          const value = { _id: user, rev: doc ? doc.rev + 1 : 0, sealed: encryption.seal(state, `account:${user}`) };
          const accountContext = body.profileId === null ? {} : { mode: 'select-profile', profileId: body.profileId };
          if (!(doc ? await store.casAccount(user, doc.rev, value, accountContext) : await store.createAccount(value, accountContext))) continue;
        }
        if (state.selectedProfileId) {
          try { await load(state.selectedProfileId, user); } catch (e) {
            if (!['PROFILE_ACCESS_DENIED', 'FAMILY_CLOSING', 'FAMILY_CLOSED'].includes(e.code)) throw e;
            return { selectedProfileId: null };
          }
        }
        return { selectedProfileId: state.selectedProfileId };
      }
      fail(409, 'RETRY_CONCURRENT_CHANGE');
    },
    async entitlements(user, profileId) {
      const { doc } = await load(profileId, user);
      return (await familyPolicy(doc.familyId)).rights;
    },
    async families(user) {
      return (await store.listFamilies(user)).filter(doc => {
        const status = doc.closure && doc.closure.status || 'open';
        return status === 'open';
      }).map(doc => ({ id: doc._id,
        name: encryption.open(doc.sealed, `family:${doc._id}`).name }));
    },
    async createFamily(user, body) {
      const familyId = id();
      await store.createFamily({ _id: familyId, owner: user,
        sealed: encryption.seal({ name: text(body.name), payerId: null, subscription: null }, `family:${familyId}`) });
      return { id: familyId };
    },
    async createProfile(user, body) {
      const family = validId(body.familyId) && await store.getFamily(body.familyId);
      if (!family || family.owner !== user) fail(403, 'FAMILY_ACCESS_DENIED');
      await checkEntitlement(family._id, 'write');
      const profileId = id();
      const state = { name: text(body.name), relationships: { [user]: policy.relationship({ role: body.role || 'relative' }) }, grants: { [user]: permissions }, resources: {}, invites: {}, receipts: {}, audit: [] };
      const value = { _id: profileId, familyId: family._id, owner: user, members: [user], rev: 0,
        sealed: encryption.seal(state, `profile:${profileId}`) };
      if (typeof store.createProfileWithCommunicator === 'function') {
        await store.createProfileWithCommunicator(value);
      } else {
        // Communicator uses a shared-care marker and no patient content in legacy fields.
        await store.createCommunicator(profileId, family._id);
        await store.createProfile(value);
      }
      return { id: profileId };
    },
    async profiles(user) {
      const docs = await store.listProfiles(user);
      const items = await Promise.all(docs.map(async item => {
        try {
          const { doc, state } = await load(item._id, user);
          return { id: doc._id, familyId: doc.familyId, name: state.name,
            relationship: (state.relationships || {})[user] || null, permissions: state.grants[user], owner: doc.owner === user };
        } catch (e) {
          if (['PROFILE_ACCESS_DENIED', 'FAMILY_CLOSING', 'FAMILY_CLOSED'].includes(e.code)) return null;
          throw e;
        }
      }));
      return items.filter(Boolean);
    },
    async snapshot(user, profileId, since = -1) {
      const { doc, state } = await load(profileId, user);
      await checkEntitlement(doc.familyId, 'download');
      if (!Number.isSafeInteger(since) || since < -1 || since > doc.rev) fail(400, 'INVALID_CURSOR');
      return { ...view(doc, state, user, since), ...(enforceEntitlements ? { entitlements: (await familyPolicy(doc.familyId)).rights } : {}), relationship: (state.relationships || {})[user] || null };
    },
    async command(user, profileId, body, options = {}) {
      if (!body || !validId(body.operationId)) fail(400, 'INVALID_OPERATION_ID');
      const expectedRevision = resolveExpectedRevision(body, options);
      const action = body.action;
      // Membership commands must never inherit a resource kind's weaker permission.
      const permission = ['invite', 'revokeInvite', 'grant'].includes(action) ? 'members.manage' :
        ['relationship', 'shareFavorite'].includes(action) || (['put', 'delete'].includes(action) && body.kind === 'favorite') ? 'read' :
        body.kind === 'preference' ? 'preferences.edit' : 'library.edit';
      const fingerprint = commandFingerprint(body);
      return mutate(profileId, user, permission, async (state, doc) => {
        const receiptKey = `${user}:${body.operationId}`;
        if (state.receipts[receiptKey]) {
          const old = state.receipts[receiptKey];
          if (old.fingerprint !== fingerprint && old.fingerprint !== hash(JSON.stringify(body))) fail(409, 'OPERATION_ID_REUSED');
          return { noWrite: true, value: old.result };
        }
        if (expectedRevision !== undefined && doc.rev !== expectedRevision) {
          const targetKey = body.kind && validId(body.resourceId) ? `${body.kind}:${body.resourceId}` : null;
          return {
            noWrite: true,
            value: syncConflict({
              doc,
              current: targetKey ? (state.resources[targetKey] || null) : null,
              reason: 'REVISION_MISMATCH',
              expectedRevision,
              operationId: body.operationId,
              ...(body.resourceId ? { target: body.resourceId } : {})
            })
          };
        }
        let result;
        let edit;
        let auditDetails = { kind: action, changeType: action };
        if (action === 'shareFavorite') {
          if (!validId(body.sourceId) || !validId(body.resourceId)) fail(400, 'INVALID_FAVORITE');
          const source = await favorites.get(user, body.sourceId);
          if (!source || source.deleted || source.profileId !== profileId) fail(403, 'FAVORITE_SCOPE_DENIED');
          if (source.version !== body.sourceVersion) {
            return {
              noWrite: true,
              value: syncConflict({
                doc,
                current: source,
                reason: 'FAVORITE_VERSION_MISMATCH',
                expectedRevision,
                operationId: body.operationId,
                target: body.sourceId
              })
            };
          }
          const key = `favorite:${body.resourceId}`;
          if (state.resources[key]) fail(409, 'RESOURCE_EXISTS');
          const resource = { kind: 'favorite', id: body.resourceId, version: 1, seq: doc.rev + 1, deleted: false,
            value: clone(source.value), source: { owner: user, id: source.id, version: source.version }, createdBy: user, updatedBy: user };
          state.resources[key] = resource;
          result = { resource };
          auditDetails = { kind: 'favorite', changeType: 'share', previousVersion: 0, version: resource.version };
        } else if (action === 'relationship') {
          const member = body.member || user;
          if (!state.grants[member] || (member !== user && !state.grants[user].includes('members.manage'))) fail(403, 'PROFILE_ACCESS_DENIED');
          state.relationships = state.relationships || {};
          state.relationships[member] = policy.relationship(body.value);
          result = { relationship: state.relationships[member] };
          auditDetails = { kind: 'relationship', changeType: 'update' };
        } else if (action === 'invite') {
          const granted = body.permissions;
          if (!Array.isArray(granted) || !granted.includes('read') || granted.some(p => !permissions.includes(p))) fail(400, 'INVALID_GRANT');
          // Only the owner can grant membership administration.
          if (granted.includes('members.manage') && user !== doc.owner) fail(403, 'OWNER_REQUIRED');
          const token = crypto.randomBytes(32).toString('hex'); const invitationId = id();
          state.invites[invitationId] = { hash: hash(token), permissions: [...new Set(granted)],
            expiresAt: now() + 72 * 3600000, revoked: false, acceptedBy: null };
          result = { invitationId, token: `${profileId}.${invitationId}.${token}`, expiresAt: state.invites[invitationId].expiresAt };
          auditDetails = { kind: 'invitation', changeType: 'create' };
        } else if (action === 'revokeInvite') {
          if (!validId(body.invitationId) || !state.invites[body.invitationId]) fail(404, 'INVITATION_NOT_FOUND');
          state.invites[body.invitationId].revoked = true; result = { ok: true };
          auditDetails = { kind: 'invitation', changeType: 'revoke' };
        } else if (action === 'grant') {
          const member = body.member;
          if (!validId(member) || member === doc.owner || !state.grants[member]) fail(400, 'INVALID_MEMBER');
          if (user !== doc.owner && (state.grants[member].includes('members.manage') || (body.permissions || []).includes('members.manage'))) fail(403, 'OWNER_REQUIRED');
          if (!Array.isArray(body.permissions) || body.permissions.some(p => !permissions.includes(p)) ||
            (body.permissions.length && !body.permissions.includes('read'))) fail(400, 'INVALID_GRANT');
          if (body.permissions.length) state.grants[member] = [...new Set(body.permissions)]; else delete state.grants[member];
          result = { ok: true };
          auditDetails = { kind: 'member', changeType: body.permissions.length ? 'grant' : 'revoke' };
        } else if (action === 'put' || action === 'delete') {
          if (!['board', 'tile', 'preference', 'favorite', 'handoff'].includes(body.kind) || !validId(body.resourceId) ||
            !Number.isSafeInteger(body.baseVersion) || body.baseVersion < 0) fail(400, 'INVALID_RESOURCE');
          const key = `${body.kind}:${body.resourceId}`;
          const old = state.resources[key];
          const collaborative = ['board', 'tile'].includes(body.kind) && action === 'put' &&
            Object.hasOwn(body, 'libraryParent');
          if (collaborative && body.libraryParent !== null && !validId(body.libraryParent)) fail(400, 'INVALID_RESOURCE');
          if (body.kind === 'handoff' && (action !== 'put' || body.baseVersion !== 0)) fail(400, 'INVALID_HANDOFF');
          if (body.kind === 'favorite' && old && user !== doc.owner && old.createdBy !== user && (!old.source || old.source.owner !== user)) fail(403, 'FAVORITE_ADMIN_REQUIRED');
          if ((!collaborative && ((old ? old.version : 0) !== body.baseVersion ||
              (action === 'put' && old?.alternatives))) || (old && old.deleted)) {
            const reason = old && old.deleted ? 'RESOURCE_DELETED'
              : (old ? old.version : 0) !== body.baseVersion ? 'VERSION_MISMATCH'
              : 'ALTERNATIVES_PENDING';
            return {
              noWrite: true,
              value: syncConflict({
                doc,
                current: old || null,
                reason,
                expectedRevision,
                operationId: body.operationId
              })
            };
          }
          if (action === 'put') {
            if (!body.value || typeof body.value !== 'object' || Array.isArray(body.value) ||
              Buffer.byteLength(JSON.stringify(body.value)) > 256 * 1024) fail(400, 'INVALID_VALUE');
            validateBuiltinImageReferences(body.value);
            for (const mediaId of mediaReferences(body.value)) {
              if (!validId(mediaId) || !accessibleMedia(state, user, mediaId)) fail(400, 'MEDIA_NOT_READY');
            }
            if (body.kind === 'tile') {
              text(body.value.label, 500);
              if (body.value.mediaId && (!validId(body.value.mediaId) || !state.media || !state.media[body.value.mediaId] || state.media[body.value.mediaId].deleted)) fail(400, 'MEDIA_NOT_READY');
              if (body.value.image || body.value.url || body.value.sound || body.value.video) fail(400, 'USE_PRIVATE_MEDIA_ID');
            }
            if (body.kind === 'favorite') text(body.value.sentence, 5000);
            if (body.kind === 'handoff') {
              text(body.value.message, 500);
              if (!Number.isSafeInteger(body.value.turn) || body.value.turn < 1 ||
                  Object.keys(body.value).some(k => !['message', 'turn'].includes(k))) fail(400, 'INVALID_HANDOFF');
            }
            if (body.kind === 'preference' && !policy.SHARED_PREFERENCES.includes(body.resourceId)) fail(400, 'DEVICE_SETTING_NOT_SHARED');
            if (body.kind === 'preference' && body.resourceId === 'speechRate' &&
                (typeof body.value.value !== 'number' || !Number.isFinite(body.value.value) || body.value.value < 0.5 || body.value.value > 2)) fail(400, 'INVALID_SPEECH_RATE');
            if (body.kind === 'preference' && body.resourceId === 'fontSize' && !['normal', 'large', 'extra-large'].includes(body.value.value)) fail(400, 'INVALID_FONT_SIZE');
            if (body.kind === 'preference' && body.resourceId === 'cardDensity' && ![2, 3, 4].includes(body.value.value)) fail(400, 'INVALID_CARD_DENSITY');
            if (body.kind === 'board' && (!Array.isArray(body.value.tileIds) || body.value.tileIds.length > 2000 ||
                body.value.tileIds.some(v => !validId(v)) || new Set(body.value.tileIds).size !== body.value.tileIds.length)) fail(400, 'INVALID_BOARD_ORDER');
          }
          const merged = collaborative && mergeLibraryEdit(state.receipts, user, body, old);
          if (collaborative && !merged) {
            return {
              noWrite: true,
              value: syncConflict({
                doc,
                current: old || null,
                reason: 'MERGE_CONFLICT',
                expectedRevision,
                operationId: body.operationId
              })
            };
          }
          if (merged) {
            edit = merged.edit;
            if (body.kind === 'board' && merged.value.tileIds.length > 2000) fail(400, 'INVALID_BOARD_ORDER');
            if (Buffer.byteLength(JSON.stringify(merged.value)) > 256 * 1024) fail(400, 'INVALID_VALUE');
          }
          const previousVersion = old ? old.version : 0;
          const resource = { kind: body.kind, id: body.resourceId, version: previousVersion + 1,
            deleted: action === 'delete', value: action === 'delete' ? null : clone(merged ? merged.value : body.value),
            ...(merged?.alternatives ? { alternatives: clone(merged.alternatives) } : {}), seq: doc.rev + 1, updatedBy: user,
            createdBy: old ? old.createdBy : user, ...(old && old.source ? { source: old.source } : {}) };
          state.resources[key] = resource; result = { resource, operationId: body.operationId };
          const isMerged = Boolean(merged && merged.edit && Array.isArray(merged.edit.heads) && merged.edit.heads.length > 1);
          const isResolved = Boolean(body.resolveAlternatives === true);
          auditDetails = {
            kind: body.kind,
            changeType: action === 'delete' ? 'delete'
              : isResolved ? 'resolve'
              : isMerged ? 'merge'
              : old ? 'update' : 'create',
            previousVersion,
            version: resource.version,
            merged: isMerged,
            resolvedAlternatives: isResolved
          };
        } else { fail(400, 'UNKNOWN_COMMAND'); }
        audit(state, user, action, body.resourceId || body.member || result.invitationId || body.invitationId, doc.rev + 1, auditDetails);
        state.receipts[receiptKey] = { fingerprint, result, ...(edit ? { edit } : {}) };
        return { value: result };
      }, action === 'revokeInvite' || (action === 'grant' && Array.isArray(body.permissions) && !body.permissions.length));
    },
    async favoriteOriginal(user, profileId, body, options = {}) {
      const expectedRevision = resolveExpectedRevision(body, options);
      const { doc, state } = await load(profileId, user);
      await checkEntitlement(doc.familyId, 'write');
      if (user !== doc.owner) fail(403, 'OWNER_REQUIRED');
      const shared = state.resources[`favorite:${body.sharedId}`];
      if (!shared || !shared.source) fail(404, 'FAVORITE_SOURCE_NOT_FOUND');
      if (body.sharedVersion !== shared.version) fail(409, 'SHARED_FAVORITE_CHANGED');
      // This endpoint authorizes precisely the original linked to this shared
      // item, never an arbitrary account or public template supplied by a client.
      if (body.action === 'put') validateBuiltinImageReferences(body.value);
      const replayed = body && validId(body.operationId) ? await favorites.hasReceipt(shared.source.owner, user, body.operationId) : false;
      if (!replayed && expectedRevision !== undefined && doc.rev !== expectedRevision) {
        const current = await favorites.get(shared.source.owner, shared.source.id);
        return syncConflict({ doc, current: current && current.profileId === profileId ? current : null,
          reason: 'REVISION_MISMATCH', expectedRevision, operationId: body && body.operationId, target: shared.source.id });
      }
      await pinFavoriteMedia(profileId, user, body.value);
      return favorites.write(shared.source.owner, user, { ...body, resourceId: shared.source.id }, profileId,
        { sharedId: body.sharedId, sharedVersion: body.sharedVersion, profileRevision: doc.rev, expectedRevision });
    },
    async accept(user, token) {
      if (typeof token !== 'string') fail(400, 'INVALID_INVITATION');
      const [profileId, invitationId, secret, extra] = token.split('.');
      if (extra || !validId(profileId) || !validId(invitationId) || !/^[a-f0-9]{64}$/.test(secret || '')) fail(400, 'INVALID_INVITATION');
      for (let attempt = 0; attempt < 8; attempt++) {
        const doc = await store.getProfile(profileId); if (!doc) fail(403, 'INVALID_INVITATION');
        const { family, rights } = await familyPolicy(doc.familyId);
        if (enforceEntitlements) policy.requireEntitlement(rights, 'write');
        doc.owner = family.owner;
        const state = encryption.open(doc.sealed, `profile:${profileId}`); const invite = state.invites[invitationId];
        if (state.deleted || !invite || invite.revoked || invite.expiresAt <= now() || invite.hash !== hash(secret)) fail(403, 'INVALID_INVITATION');
        if (invite.acceptedBy) {
          if (invite.acceptedBy === user && state.grants[user]) return { id: profileId };
          fail(403, 'INVITATION_CONSUMED');
        }
        // Re-inviting an existing member must not silently downgrade their grant.
        if (state.grants[user]) fail(409, 'ALREADY_MEMBER');
        state.grants[user] = invite.permissions; invite.acceptedBy = user;
        audit(state, user, 'accept', invitationId, doc.rev + 1, { kind: 'invitation', changeType: 'accept' });
        if (await save(doc, state, user)) return { id: profileId };
      }
      fail(409, 'RETRY_CONCURRENT_CHANGE');
    },
    async audit(user, profileId, since) {
      const { doc, state } = await load(profileId, user); await checkEntitlement(doc.familyId, 'download');
      if (since !== undefined && (!Number.isSafeInteger(since) || since < -1)) fail(400, 'INVALID_CURSOR');
      const family = await familyPolicy(doc.familyId);
      const items = [...state.audit, ...(family.state.audit || []), ...await favorites.audit(user, profileId)];
      if (doc.owner === user) {
        const sources = Object.values(state.resources).filter(r => r.source && r.source.owner !== user);
        for (const owner of new Set(sources.map(r => r.source.owner))) {
          const ids = new Set(sources.filter(r => r.source.owner === owner).map(r => r.source.id));
          items.push(...(await favorites.audit(owner, profileId)).filter(item => item.actor === user && ids.has(item.target)));
        }
      }
      const filtered = since !== undefined && since >= 0
        ? items.filter(item => Number.isSafeInteger(item.revision) && item.revision > since)
        : items;
      return { items: filtered, currentRevision: doc.rev };
    },
    async upload(user, profileId, body, options = {}) {
      const expectedRevision = resolveExpectedRevision(body, options);
      const uploadPermission = body.visibility === 'private' ? 'read' : 'library.edit';
      const { doc: uploadDoc, state: uploadState } = await load(profileId, user, uploadPermission);
      await checkEntitlement(uploadDoc.familyId, 'write');
      if (!validId(body.mediaId) || typeof body.data !== 'string' || !/^[a-f0-9]{64}$/.test(body.sha256 || '') ||
          !ALLOWED_MEDIA_TYPES.includes(body.type) || body.data.length > MAX_MEDIA_BASE64_LENGTH) fail(400, 'INVALID_MEDIA');
      const buffer = Buffer.from(body.data, 'base64');
      // Node's base64 decoder ignores junk/whitespace. We store the submitted
      // text inside the encrypted envelope, so accepting it would let a tiny
      // charged image occupy megabytes of unaccounted storage.
      if (buffer.toString('base64') !== body.data) fail(400, 'INVALID_MEDIA');
      if (!buffer.length || buffer.length > MAX_MEDIA_BYTES || hash(buffer) !== body.sha256) fail(400, 'MEDIA_CHECKSUM_MISMATCH');
      if (!hasValidImageMagic(body.type, buffer)) fail(400, 'INVALID_IMAGE');
      const existing = uploadState.media && uploadState.media[body.mediaId];
      if (existing) {
        if (existing.deleted || existing.sha256 !== body.sha256 || (existing.owner && existing.owner !== user)) fail(409, 'MEDIA_ID_REUSED');
        if (mediaQuota && mediaQuota.available && existing.quotaReservation) {
          await mediaQuota.commit({ familyId: uploadDoc.familyId, key: existing.quotaReservation });
        }
        return { id: body.mediaId, reused: true };
      }
      if (expectedRevision !== undefined && uploadDoc.rev !== expectedRevision) {
        return syncConflict({ doc: uploadDoc, current: null, reason: 'REVISION_MISMATCH', expectedRevision, target: body.mediaId });
      }
      const quotaRequest = { familyId: uploadDoc.familyId, profileId, mediaId: body.mediaId, sha256: body.sha256, size: buffer.length,
        actor: user, owner: body.visibility === 'private' ? user : null, type: body.type };
      let reservation = null;
      if (mediaQuota) {
        reservation = await mediaQuota.reserve(quotaRequest);
        if (reservation.pending && (!reservation.reservation || !reservation.reservation.objectName || typeof media.writeNamed !== 'function')) {
          fail(409, 'MEDIA_UPLOAD_PENDING_RECONCILIATION');
        }
        if (reservation.committed) {
          // A late identical request read the profile before the first writer
          // committed. The retained receipt means it must reload and finalize,
          // never write another object.
          const latest = await load(profileId, user, uploadPermission);
          const registered = latest.state.media && latest.state.media[body.mediaId];
          if (!registered || registered.deleted || registered.sha256 !== body.sha256 ||
              (registered.owner && registered.owner !== user)) {
            fail(503, 'MEDIA_UPLOAD_RECONCILIATION_REQUIRED');
          }
          return { id: body.mediaId, reused: true };
        }
      }
      const context = `media:${profileId}:${body.mediaId}`;
      const namedObjectName = reservation && reservation.reservation && reservation.reservation.objectName;
      const namedReservation = Boolean(namedObjectName && typeof media.writeNamed === 'function');
      // A quota receipt has an object name even for adapters that cannot
      // publish to it. Do not treat that name as a written blob: a failed
      // random-object write must retain its reservation and never delete an
      // unrelated/nonexistent deterministic file.
      let blob = namedReservation ? namedObjectName : null;
      let profileRegistered = false;
      const verifyStored = stored => {
        let envelope; let data;
        try {
          envelope = JSON.parse(stored.toString('utf8'));
          data = encryption.open(envelope, context).data;
        } catch (_) { fail(503, 'MEDIA_UPLOAD_RECONCILIATION_REQUIRED'); }
        if (data !== body.data || hash(Buffer.from(data, 'base64')) !== body.sha256) fail(503, 'MEDIA_UPLOAD_RECONCILIATION_REQUIRED');
      };
      try {
        const sealed = Buffer.from(JSON.stringify(encryption.seal({ data: body.data }, context)));
        if (blob && typeof media.writeNamed === 'function') {
          try {
            await verifyStored(await media.read(blob));
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            await media.writeNamed(blob, sealed);
            await verifyStored(await media.read(blob));
          }
        } else {
          blob = await media.write(sealed);
        }
        const result = await mutate(profileId, user, uploadPermission, (state, doc) => {
          state.media = state.media || {};
          const old = state.media[body.mediaId];
          if (old) {
            if (old.deleted || old.sha256 !== body.sha256 || (old.owner && old.owner !== user)) fail(409, 'MEDIA_ID_REUSED');
            return { noWrite: true, value: { id: body.mediaId, reused: true } };
          }
          state.media[body.mediaId] = { blob, owner: body.visibility === 'private' ? user : null, uploadedBy: user, type: body.type, sha256: body.sha256, size: buffer.length, quotaReservation: reservation && reservation.key, deleted: false };
          audit(state, user, 'media.upload', body.mediaId, doc.rev + 1, {
            kind: 'media',
            changeType: 'create',
            mediaType: body.type,
            visibility: body.visibility === 'private' ? 'private' : 'shared'
          });
          return { value: { id: body.mediaId } };
        });
        profileRegistered = true;
        if (result.reused && !namedReservation) await media.remove(blob);
        if (mediaQuota && mediaQuota.available) await mediaQuota.commit({ familyId: uploadDoc.familyId, key: reservation.key });
        return result;
      } catch (error) {
        if (!profileRegistered && blob && !namedReservation) {
          try {
            await media.remove(blob);
            if (mediaQuota && mediaQuota.available) await mediaQuota.cancel({ familyId: uploadDoc.familyId, key: reservation.key });
          } catch (_) {}
        } else if (!profileRegistered && mediaQuota && mediaQuota.available) {
          // A rejected write may mean the provider stored an object but lost
          // its response. Keep the reservation until reconciliation proves it
          // was not stored; releasing it here could undercount an orphan blob.
          const uncertain = new Error('MEDIA_UPLOAD_RECONCILIATION_REQUIRED');
          uncertain.status = 503;
          uncertain.code = 'MEDIA_UPLOAD_RECONCILIATION_REQUIRED';
          throw uncertain;
        }
        throw error;
      }
    },
    async download(user, profileId, mediaId) {
      const { doc, state } = await load(profileId, user); const entry = state.media && state.media[mediaId];
      await checkEntitlement(doc.familyId, 'download');
      if (!validId(mediaId) || !entry || entry.deleted) fail(404, 'MEDIA_NOT_FOUND');
      if (!accessibleMedia(state, user, mediaId)) fail(403, 'MEDIA_ACCESS_DENIED');
      const envelope = JSON.parse((await media.read(entry.blob)).toString('utf8'));
      const data = encryption.open(envelope, `media:${profileId}:${mediaId}`).data;
      const latest = await load(profileId, user); // Recheck after potentially slow blob retrieval.
      if (!accessibleMedia(latest.state, user, mediaId)) fail(403, 'MEDIA_ACCESS_DENIED');
      await checkEntitlement(doc.familyId, 'download');
      if (hash(Buffer.from(data, 'base64')) !== entry.sha256) fail(503, 'MEDIA_CORRUPT');
      return { data, type: entry.type, sha256: entry.sha256 };
    },
    async deleteMedia(user, profileId, mediaId, options = {}) {
      const expectedRevision = resolveExpectedRevision(options.body, options);
      const { doc: quotaDoc } = await load(profileId, user, 'library.edit');
      // Initialize from the pre-release profile state. Initializing after the
      // tombstone says storageReleased would exclude this entry then subtract
      // it again.
      if (mediaQuota && mediaQuota.available) await mediaQuota.ensureInitialized(quotaDoc.familyId);
      const removed = await mutate(profileId, user, 'library.edit', (state, doc) => {
        if (expectedRevision !== undefined && doc.rev !== expectedRevision) {
          return {
            noWrite: true,
            value: {
              conflictResult: syncConflict({
                doc,
                current: null,
                reason: 'REVISION_MISMATCH',
                expectedRevision,
                target: mediaId
              })
            }
          };
        }
        if (!validId(mediaId) || !state.media || !state.media[mediaId]) fail(404, 'MEDIA_NOT_FOUND');
        const entry = state.media[mediaId];
        if (!entry.deleted) {
          if (entry.favoritePinned) fail(409, 'MEDIA_IN_USE');
          if (Object.values(state.resources).some(r => referencesMedia(r, mediaId))) fail(409, 'MEDIA_IN_USE');
          entry.deleted = true;
          audit(state, user, 'media.delete', mediaId, doc.rev + 1, {
            kind: 'media',
            changeType: 'delete',
            mediaType: entry.type,
            visibility: entry.owner ? 'private' : 'shared'
          });
        }
        return { value: { blob: entry.blob, sha256: entry.sha256, size: entry.size, storageReleased: entry.storageReleased === true } };
      });
      if (removed.conflictResult) return removed.conflictResult;
      // Access is denied by the tombstone before deletion. A storage failure
      // can be retried without exposing the file again or resurrecting its ID.
      await media.remove(removed.blob);
      if (!removed.storageReleased && mediaQuota && mediaQuota.available) {
        await mediaQuota.release({ familyId: quotaDoc.familyId, profileId, mediaId, sha256: removed.sha256, size: removed.size });
      }
      if (!removed.storageReleased) {
        await mutate(profileId, user, 'library.edit', (state, doc) => {
          const entry = state.media && state.media[mediaId];
          if (!entry || !entry.deleted) fail(409, 'MEDIA_DELETE_RETRY_REQUIRED');
          if (entry.storageReleased) return { noWrite: true, value: true };
          entry.storageReleased = true;
          return { value: true };
        });
      }
      return { ok: true };
    }
  };
}
module.exports = { createCareService };
