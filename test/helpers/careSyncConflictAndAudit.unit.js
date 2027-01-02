'use strict';

const assert = require('assert').strict;
const crypto = require('crypto');
const { fixture, setup, invite, command, newId } = require('./careCollaborationFixture');
const careController = require('../../api/controllers/care');
const careRuntime = require('../../api/helpers/careRuntime');

function makePngAsset(mediaId) {
  const bytes = Buffer.from('89504e470d0a1a0a00000000', 'hex');
  return {
    mediaId,
    type: 'image/png',
    data: bytes.toString('base64'),
    sha256: crypto.createHash('sha256').update(bytes).digest('hex')
  };
}

describe('care workspace optimistic conflict detection and audit change summaries (Q1-A)', () => {
  it('returns 409 CARE_SYNC_CONFLICT with latest revision on expectedRevision and ifMatchVersion mismatch across board, tile, personal gallery and media', async () => {
    const f = fixture();
    const { profile } = await setup(f);
    await invite(f, profile.id, 'caregiverB');

    await f.service.command('familyA', profile.id, command('tile-1', { label: '喝水' }));
    await f.service.command('familyA', profile.id, {
      ...command('daily', { name: '日常', tileIds: ['tile-1'] }),
      kind: 'board'
    });
    const before = await f.service.snapshot('caregiverB', profile.id);
    assert.equal(before.cursor, before.revision);
    const staleRevision = before.revision;

    // Session A updates personal image preferences, advancing workspace revision.
    const asset = makePngAsset('personal-img-1');
    await f.service.upload('familyA', profile.id, asset);
    await f.service.command('familyA', profile.id, {
      action: 'put',
      kind: 'preference',
      resourceId: 'personalImagePreferences',
      baseVersion: 0,
      operationId: newId(),
      expectedRevision: staleRevision + 1,
      value: { items: [{ label: '喝水', mediaId: asset.mediaId }] }
    });
    const latest = await f.service.snapshot('familyA', profile.id);
    assert.equal(latest.revision, staleRevision + 2);

    // Session B modifies board with stale expectedRevision -> 409 CARE_SYNC_CONFLICT.
    const boardConflict = await f.service.command('caregiverB', profile.id, {
      action: 'put',
      kind: 'board',
      resourceId: 'daily',
      baseVersion: 1,
      operationId: newId(),
      expectedRevision: staleRevision,
      value: { name: '日常', tileIds: ['tile-1'] }
    });
    assert.equal(boardConflict.conflict, true);
    assert.equal(boardConflict.code, 'CARE_SYNC_CONFLICT');
    assert.equal(boardConflict.reason, 'REVISION_MISMATCH');
    assert.equal(boardConflict.expectedRevision, staleRevision);
    assert.equal(boardConflict.currentRevision, latest.revision);
    assert.equal(boardConflict.cursor, latest.revision);
    assert.equal(boardConflict.current.id, 'daily');
    assert.equal(boardConflict.current.version, 1);

    // Session B deletes tile with stale ifMatchVersion -> 409 CARE_SYNC_CONFLICT.
    const tileDeleteConflict = await f.service.command('caregiverB', profile.id, {
      action: 'delete',
      kind: 'tile',
      resourceId: 'tile-1',
      baseVersion: 1,
      operationId: newId(),
      ifMatchVersion: staleRevision
    });
    assert.equal(tileDeleteConflict.conflict, true);
    assert.equal(tileDeleteConflict.code, 'CARE_SYNC_CONFLICT');
    assert.equal(tileDeleteConflict.reason, 'REVISION_MISMATCH');
    assert.equal(tileDeleteConflict.currentRevision, latest.revision);
    assert.equal(tileDeleteConflict.current.deleted, false);

    // Session B writes personalImagePreferences with stale If-Match header -> 409 CARE_SYNC_CONFLICT.
    const prefConflict = await f.service.command(
      'caregiverB',
      profile.id,
      {
        action: 'put',
        kind: 'preference',
        resourceId: 'personalImagePreferences',
        baseVersion: 1,
        operationId: newId(),
        value: { items: [] }
      },
      { ifMatch: `"${staleRevision}"` }
    );
    assert.equal(prefConflict.conflict, true);
    assert.equal(prefConflict.code, 'CARE_SYNC_CONFLICT');
    assert.equal(prefConflict.currentRevision, latest.revision);

    // Stale deleteMedia with expectedRevision must not delete or remove blob.
    const unusedAsset = makePngAsset('unused-img');
    await f.service.upload('familyA', profile.id, unusedAsset);
    const afterUpload = await f.service.snapshot('familyA', profile.id);
    const mediaDeleteConflict = await f.service.deleteMedia('caregiverB', profile.id, unusedAsset.mediaId, {
      expectedRevision: staleRevision
    });
    assert.equal(mediaDeleteConflict.conflict, true);
    assert.equal(mediaDeleteConflict.code, 'CARE_SYNC_CONFLICT');
    assert.equal(mediaDeleteConflict.currentRevision, afterUpload.revision);
    assert.equal((await f.service.download('familyA', profile.id, unusedAsset.mediaId)).data, unusedAsset.data);

    // Stale upload with expectedRevision must not write blob.
    const blobsBefore = Object.keys(f.blobs).length;
    const uploadConflict = await f.service.upload('caregiverB', profile.id, {
      ...makePngAsset('rejected-upload'),
      expectedRevision: staleRevision
    });
    assert.equal(uploadConflict.conflict, true);
    assert.equal(uploadConflict.code, 'CARE_SYNC_CONFLICT');
    assert.equal(uploadConflict.currentRevision, afterUpload.revision);
    assert.equal(Object.keys(f.blobs).length, blobsBefore);

    // Stale personal favorite write with expectedRevision -> 409 CARE_SYNC_CONFLICT.
    const favConflict = await f.service.favorite('caregiverB', profile.id, {
      operationId: newId(),
      action: 'put',
      resourceId: 'fav-1',
      baseVersion: 0,
      expectedRevision: staleRevision,
      value: { sentence: '我要喝水' }
    });
    assert.equal(favConflict.conflict, true);
    assert.equal(favConflict.code, 'CARE_SYNC_CONFLICT');
    assert.equal(favConflict.currentRevision, afterUpload.revision);

    // Refreshing revision succeeds and idempotent replay with original expectedRevision returns cached receipt.
    const deleteOp = {
      action: 'delete',
      kind: 'tile',
      resourceId: 'tile-1',
      baseVersion: 1,
      operationId: newId(),
      expectedRevision: afterUpload.revision
    };
    const deleted = await f.service.command('caregiverB', profile.id, deleteOp);
    assert.equal(deleted.resource.deleted, true);
    assert.equal(deleted.resource.version, 2);
    const replayed = await f.service.command('caregiverB', profile.id, deleteOp);
    assert.deepEqual(replayed, deleted);
  });

  it('rejects malformed or contradictory revision preconditions with 400 INVALID_REVISION', async () => {
    const f = fixture();
    const { profile } = await setup(f);

    for (const [bodyExtra, options] of [
      [{ expectedRevision: -1 }, {}],
      [{ expectedRevision: '1' }, {}],
      [{ ifMatchVersion: 1.5 }, {}],
      [{ expectedRevision: 1, ifMatchVersion: 2 }, {}],
      [{ expectedRevision: 1 }, { ifMatch: '"2"' }],
      [{}, { ifMatch: 'not-a-number' }]
    ]) {
      await assert.rejects(
        f.service.command('familyA', profile.id, { ...command('t-bad'), ...bodyExtra }, options),
        error => error.status === 400 && error.code === 'INVALID_REVISION'
      );
    }
  });

  it('preserves full backward compatibility for legacy clients omitting revision fields and classifies concurrent delete/edit conflicts', async () => {
    const f = fixture();
    const { profile } = await setup(f);
    await invite(f, profile.id, 'caregiverB');

    // Legacy client without expectedRevision/ifMatchVersion creates and edits smoothly across two sessions.
    await f.service.command('familyA', profile.id, command('card-a', { label: '喝水' }, 0));
    await f.service.command('caregiverB', profile.id, command('card-b', { label: '休息' }, 0));

    // Concurrent edit vs delete on same tile without expectedRevision:
    // Session A edits card-a (v1 -> v2), Session B attempts delete at stale baseVersion 1 -> 409 CARE_SYNC_CONFLICT.
    await f.service.command('familyA', profile.id, command('card-a', { label: '喝温水' }, 1));
    const staleDelete = await f.service.command('caregiverB', profile.id, {
      action: 'delete',
      kind: 'tile',
      resourceId: 'card-a',
      baseVersion: 1,
      operationId: newId()
    });
    assert.equal(staleDelete.conflict, true);
    assert.equal(staleDelete.code, 'CARE_SYNC_CONFLICT');
    assert.equal(staleDelete.reason, 'VERSION_MISMATCH');
    assert.equal(staleDelete.current.version, 2);
    assert.equal(staleDelete.currentRevision, (await f.service.snapshot('familyA', profile.id)).revision);

    // Session A deletes card-b (v1 -> v2 tombstone), Session B tries to edit card-b -> 409 RESOURCE_DELETED.
    await f.service.command('familyA', profile.id, {
      action: 'delete',
      kind: 'tile',
      resourceId: 'card-b',
      baseVersion: 1,
      operationId: newId()
    });
    const editAfterDelete = await f.service.command('caregiverB', profile.id, command('card-b', { label: '想休息' }, 1));
    assert.equal(editAfterDelete.conflict, true);
    assert.equal(editAfterDelete.code, 'CARE_SYNC_CONFLICT');
    assert.equal(editAfterDelete.reason, 'RESOURCE_DELETED');
    assert.equal(editAfterDelete.current.deleted, true);

    // Personal favorite legacy baseVersion conflict also returns CARE_SYNC_CONFLICT.
    await f.service.favorite('familyA', profile.id, {
      operationId: newId(),
      action: 'put',
      resourceId: 'pf-1',
      baseVersion: 0,
      value: { sentence: '合成句一' }
    });
    const favConflict = await f.service.favorite('familyA', profile.id, {
      operationId: newId(),
      action: 'put',
      resourceId: 'pf-1',
      baseVersion: 0,
      value: { sentence: '合成句二' }
    });
    assert.equal(favConflict.conflict, true);
    assert.equal(favConflict.code, 'CARE_SYNC_CONFLICT');
    assert.equal(favConflict.reason, 'VERSION_MISMATCH');
  });

  it('records privacy-safe audit change summaries (actor, time, kind, changeType, versions) for edits and deletions without leaking content', async () => {
    const f = fixture();
    const { profile } = await setup(f);
    await invite(f, profile.id, 'caregiverB');

    const asset = makePngAsset('audit-img');
    await f.service.upload('familyA', profile.id, asset);
    await f.service.command('familyA', profile.id, command('tile-audit', { label: '隐私词卡文本', mediaId: asset.mediaId }, 0));
    await f.service.command('caregiverB', profile.id, command('tile-audit', { label: '更新后的词卡文本', mediaId: asset.mediaId }, 1));
    await f.service.command('familyA', profile.id, {
      action: 'delete',
      kind: 'tile',
      resourceId: 'tile-audit',
      baseVersion: 2,
      operationId: newId()
    });
    await f.service.deleteMedia('familyA', profile.id, asset.mediaId);
    await f.service.favorite('familyA', profile.id, {
      operationId: newId(),
      action: 'put',
      resourceId: 'fav-audit',
      baseVersion: 0,
      value: { sentence: '隐私表达原句' }
    });
    await f.service.favorite('familyA', profile.id, {
      operationId: newId(),
      action: 'delete',
      resourceId: 'fav-audit',
      baseVersion: 1
    });

    const auditResult = await f.service.audit('familyA', profile.id);
    assert(Number.isSafeInteger(auditResult.currentRevision));
    const serialized = JSON.stringify(auditResult.items);
    assert(!serialized.includes('隐私词卡文本'));
    assert(!serialized.includes('更新后的词卡文本'));
    assert(!serialized.includes('隐私表达原句'));

    const tileEvents = auditResult.items.filter(item => item.target === 'tile-audit');
    assert.equal(tileEvents.length, 3);
    assert.deepEqual(
      tileEvents.map(item => [item.actor, item.kind, item.changeType, item.previousVersion, item.version]),
      [
        ['familyA', 'tile', 'create', 0, 1],
        ['caregiverB', 'tile', 'update', 1, 2],
        ['familyA', 'tile', 'delete', 2, 3]
      ]
    );
    for (const item of tileEvents) {
      assert.equal(typeof item.at, 'number');
      assert.equal(item.summary.actor, item.actor);
      assert.equal(item.summary.at, item.at);
      assert.equal(item.summary.kind, 'tile');
      assert.equal(item.summary.changeType, item.changeType);
      assert.equal(item.summary.target, 'tile-audit');
    }

    const mediaEvents = auditResult.items.filter(item => item.target === asset.mediaId);
    assert.deepEqual(
      mediaEvents.map(item => [item.kind, item.changeType, item.action]),
      [
        ['media', 'create', 'media.upload'],
        ['media', 'delete', 'media.delete']
      ]
    );

    const favEvents = auditResult.items.filter(item => item.target === 'fav-audit');
    assert.deepEqual(
      favEvents.map(item => [item.kind, item.changeType, item.previousVersion, item.version]),
      [
        ['personalFavorite', 'create', 0, 1],
        ['personalFavorite', 'delete', 1, 2]
      ]
    );

    // Incremental audit query via `since` returns only newer profile revisions.
    const cutoff = tileEvents[0].revision;
    const incremental = await f.service.audit('familyA', profile.id, cutoff);
    assert(incremental.items.every(item => item.revision > cutoff));
    assert(incremental.items.some(item => item.target === 'tile-audit' && item.changeType === 'delete'));
  });

  it('wires HTTP ETag, If-Match 409 CARE_SYNC_CONFLICT, and audit since query through care controller', async () => {
    const f = fixture();
    const { profile } = await setup(f);
    const originalEnabled = process.env.CARE_COLLABORATION_ENABLED;
    const originalCreateRuntime = careRuntime.createRuntime;
    process.env.CARE_COLLABORATION_ENABLED = 'true';
    careRuntime.createRuntime = () => f.service;

    const makeRes = () => ({
      statusCode: 200,
      headers: {},
      body: null,
      set(name, value) { this.headers[name.toLowerCase()] = value; return this; },
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; return this; }
    });

    try {
      const snapRes = makeRes();
      await careController.getProfile({
        user: { id: 'familyA' },
        swagger: { params: { profileId: { value: profile.id } } },
        query: {}
      }, snapRes);
      assert.equal(snapRes.statusCode, 200);
      assert.equal(snapRes.headers.etag, '"0"');
      assert.equal(snapRes.body.revision, 0);

      // Advance revision to 1.
      const okRes = makeRes();
      await careController.command({
        user: { id: 'familyA' },
        swagger: { params: { profileId: { value: profile.id } } },
        query: {},
        headers: { 'if-match': '"0"' },
        get: name => (name.toLowerCase() === 'if-match' ? '"0"' : undefined),
        body: command('http-tile', { label: '你好' }, 0)
      }, okRes);
      assert.equal(okRes.statusCode, 200);

      // Send stale If-Match: "0" -> HTTP 409 CARE_SYNC_CONFLICT with currentRevision: 1.
      const conflictRes = makeRes();
      await careController.command({
        user: { id: 'familyA' },
        swagger: { params: { profileId: { value: profile.id } } },
        query: {},
        headers: { 'if-match': '"0"' },
        get: name => (name.toLowerCase() === 'if-match' ? '"0"' : undefined),
        body: command('http-tile', { label: '改名' }, 1)
      }, conflictRes);
      assert.equal(conflictRes.statusCode, 409);
      assert.equal(conflictRes.body.code, 'CARE_SYNC_CONFLICT');
      assert.equal(conflictRes.body.currentRevision, 1);
      assert.equal(conflictRes.body.cursor, 1);

      const auditRes = makeRes();
      await careController.getAudit({
        user: { id: 'familyA' },
        swagger: { params: { profileId: { value: profile.id } } },
        query: { since: '0' }
      }, auditRes);
      assert.equal(auditRes.statusCode, 200);
      assert.equal(auditRes.body.items.length, 1);
      assert.equal(auditRes.body.items[0].changeType, 'create');
    } finally {
      careRuntime.createRuntime = originalCreateRuntime;
      if (originalEnabled === undefined) delete process.env.CARE_COLLABORATION_ENABLED;
      else process.env.CARE_COLLABORATION_ENABLED = originalEnabled;
    }
  });
});
