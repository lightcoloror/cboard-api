'use strict';

const assert = require('assert').strict;
const crypto = require('crypto');
const { fixture, setup, command, newId } = require('./careCollaborationFixture');

describe('care media GIF/WebP 5 MiB limit and missingTokens sync', () => {
  it('accepts GIF89a and GIF87a private media, rejects spoofed magic bytes, and enforces 5 MiB cap on WebP', async () => {
    const f = fixture();
    const { profile } = await setup(f);
    const gif89 = Buffer.from(
      'GIF89a\x01\x00\x01\x00\x80\x00\x00\xff\xff\xff\x00\x00\x00!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;',
      'binary'
    );
    const gif87 = Buffer.from('GIF87a\x01\x00\x01\x00\x00\x00\x00;', 'binary');

    for (const [mediaId, bytes] of [
      ['private-gif89', gif89],
      ['private-gif87', gif87]
    ]) {
      const asset = {
        mediaId,
        visibility: 'private',
        type: 'image/gif',
        data: bytes.toString('base64'),
        sha256: crypto.createHash('sha256').update(bytes).digest('hex')
      };
      await f.service.upload('familyA', profile.id, asset);
      const downloaded = await f.service.download('familyA', profile.id, mediaId);
      assert.equal(downloaded.type, 'image/gif');
      assert.equal(downloaded.data, asset.data);
    }

    const fakeGif = Buffer.from('not-a-gif-payload');
    await assert.rejects(
      f.service.upload('familyA', profile.id, {
        mediaId: 'spoofed-gif',
        visibility: 'private',
        type: 'image/gif',
        data: fakeGif.toString('base64'),
        sha256: crypto.createHash('sha256').update(fakeGif).digest('hex')
      }),
      error => error.code === 'INVALID_IMAGE'
    );

    const shortWebp = Buffer.from('RIFF1234', 'ascii');
    await assert.rejects(
      f.service.upload('familyA', profile.id, {
        mediaId: 'short-webp',
        visibility: 'private',
        type: 'image/webp',
        data: shortWebp.toString('base64'),
        sha256: crypto.createHash('sha256').update(shortWebp).digest('hex')
      }),
      error => error.code === 'INVALID_IMAGE'
    );

    const maxWebp = Buffer.alloc(5 * 1024 * 1024);
    maxWebp.write('RIFF', 0, 'ascii');
    maxWebp.write('WEBP', 8, 'ascii');
    await f.service.upload('familyA', profile.id, {
      mediaId: 'max-webp',
      visibility: 'private',
      type: 'image/webp',
      data: maxWebp.toString('base64'),
      sha256: crypto.createHash('sha256').update(maxWebp).digest('hex')
    });

    const overWebp = Buffer.alloc(5 * 1024 * 1024 + 1);
    overWebp.write('RIFF', 0, 'ascii');
    overWebp.write('WEBP', 8, 'ascii');
    await assert.rejects(
      f.service.upload('familyA', profile.id, {
        mediaId: 'over-webp',
        visibility: 'private',
        type: 'image/webp',
        data: overWebp.toString('base64'),
        sha256: crypto.createHash('sha256').update(overWebp).digest('hex')
      }),
      error => error.code === 'INVALID_MEDIA' || error.code === 'MEDIA_CHECKSUM_MISMATCH'
    );
  });

  it('preserves mediaType on synced tiles and syncs missingTokens with media validation and backward compatibility', async () => {
    const f = fixture();
    const { profile } = await setup(f);
    const gif89 = Buffer.from(
      'GIF89a\x01\x00\x01\x00\x80\x00\x00\xff\xff\xff\x00\x00\x00!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;',
      'binary'
    );
    await f.service.upload('familyA', profile.id, {
      mediaId: 'gif-wave',
      visibility: 'private',
      type: 'image/gif',
      data: gif89.toString('base64'),
      sha256: crypto.createHash('sha256').update(gif89).digest('hex')
    });

    await f.service.command(
      'familyA',
      profile.id,
      command('gif-tile', { label: '挥手', mediaId: 'gif-wave', mediaType: 'gif' })
    );
    await f.service.command('familyA', profile.id, {
      action: 'put',
      kind: 'preference',
      resourceId: 'personalImagePreferences',
      baseVersion: 0,
      operationId: newId(),
      value: { items: [{ label: '喝水', mediaId: 'gif-wave' }] }
    });
    await f.service.command('familyA', profile.id, {
      action: 'put',
      kind: 'preference',
      resourceId: 'missingTokens',
      baseVersion: 0,
      operationId: newId(),
      value: {
        items: [{ token: '挥手', status: 'resolved', mediaId: 'gif-wave', mediaType: 'gif' }]
      }
    });

    await assert.rejects(
      f.service.command('familyA', profile.id, {
        action: 'put',
        kind: 'preference',
        resourceId: 'missingTokens',
        baseVersion: 1,
        operationId: newId(),
        value: {
          items: [{ token: '缺图', status: 'resolved', mediaId: 'unregistered-id', mediaType: 'gif' }]
        }
      }),
      error => error.code === 'MEDIA_NOT_READY'
    );

    const snapshot = await f.service.snapshot('familyA', profile.id);
    const tile = snapshot.resources.find(r => r.kind === 'tile' && r.id === 'gif-tile');
    const missingPref = snapshot.resources.find(
      r => r.kind === 'preference' && r.id === 'missingTokens'
    );
    const legacyPref = snapshot.resources.find(
      r => r.kind === 'preference' && r.id === 'personalImagePreferences'
    );

    assert.equal(tile.value.mediaType, 'gif');
    assert.deepEqual(missingPref.value.items, [
      { token: '挥手', status: 'resolved', mediaId: 'gif-wave', mediaType: 'gif' }
    ]);
    assert.deepEqual(legacyPref.value.items, [{ label: '喝水', mediaId: 'gif-wave' }]);
  });
});
