'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { crc32, deflateSync } = require('node:zlib');
const { createCareSync } = require('../../../cboard/src/common/communicationSupport/careSync');
const { addCareHandoff, careHandoffs, undoCareMove } = require('../../../cboard/src/common/communicationSupport/careHandoff');
const { fixture, setup, invite, command } = require('../helpers/careCollaborationFixture');

const actors = ['familyA', 'night'];
const initial = ['no', 'water', 'help'];
const board = tileIds => ({ name: '日常', tileIds });

// Small valid PNGs with distinct pixels. Never reuse a production media fixture.
function photo(id, seed, shift) {
  function chunk(type, payload) {
    const out = Buffer.alloc(payload.length + 12);
    out.writeUInt32BE(payload.length);
    out.write(type, 4);
    payload.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
    return out;
  }
  const bytes = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from('00000001000000010802000000', 'hex')),
    chunk('IDAT', deflateSync(Buffer.from([0, seed & 255, shift * 255, 93]))),
    chunk('IEND', Buffer.alloc(0))
  ]);
  return { mediaId: id, type: 'image/png', data: bytes.toString('base64'),
    sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}

async function workspace() {
  const f = fixture();
  const { family, profile } = await setup(f);
  await invite(f, profile.id, actors[1]);
  for (const id of initial) await f.service.command(actors[0], profile.id, command(id, { label: id }));
  await f.service.command(actors[0], profile.id, { ...command('daily', board(initial)), kind: 'board' });
  return { ...f, familyId: family.id, profileId: profile.id };
}

async function device({ service, familyId, profileId }, accountId, seed) {
  const disk = new Map();
  let serial = 0;
  const device = { online: true, budget: Infinity, received: new Set(), lost: false };
  const options = {
    familyId, profileId, accountId, currentAccount: () => accountId,
    storage: { get: async key => disk.get(key), set: async (key, value) => disk.set(key, value) },
    newId: () => [accountId, seed, ++serial].join('-'),
    async request(path, method, op) {
      if (!device.online) throw new Error('offline');
      try {
        if (method === 'GET') {
          if (path.includes('/media/')) return await service.download(accountId, profileId, path.split('/').pop());
          return await service.snapshot(accountId, profileId, path.includes('?') ? Number(path.split('=')[1]) : -1);
        }
        if (path.endsWith('/media')) {
          const result = await service.upload(accountId, profileId, op);
          assert.equal((await service.upload(accountId, profileId, op)).reused, true);
          return result;
        }
        assert(path.endsWith('/commands'));
        if (!device.budget) throw new Error('offline');
        device.budget--;
        const send = () => service.command(accountId, profileId, op);
        const result = await send();
        if (result.conflict) throw Object.assign(new Error('conflict'), { status: 409, data: result });
        assert.deepEqual(await send(), result, 'duplicate command must replay the receipt');
        device.received.add(op.operationId);
        if (op.kind === 'board' && !device.lost) {
          device.lost = true;
          throw new Error('lost acknowledgement');
        }
        if (op.kind === 'handoff' && !device.lostNote) {
          device.lostNote = true;
          throw new Error('lost acknowledgement');
        }
        return result;
      } catch (error) {
        if (error.code && error.status) error.data = { code: error.code };
        throw error;
      }
    }
  };
  device.restart = async () => {
    device.client = createCareSync(options);
    await device.client.init();
  };
  await device.restart();
  await device.client.sync();
  return device;
}

async function runShift(seed, schedule) {
  const f = await workspace();
  const devices = await Promise.all(actors.map(actor => device(f, actor, seed)));
  const photos = actors.map((actor, i) => photo('photo-' + actor + '-' + seed, seed, i));
  const ids = photos.map(p => 'tile-' + p.mediaId);
  const expected = new Set();
  const notes = actors.map(actor => actor + '-note-' + seed);
  const labels = actors.map(actor => actor + '-help-' + seed);
  for (const [i, d] of devices.entries()) {
    d.online = false;
    const { client } = d;
    const time = 1700000000000 + seed + (i ? -1 : 1) * 86400000 * (1 + seed % 20);
    await client.addBoardTile('daily', ids[i],
      { label: '照片' + i, mediaId: photos[i].mediaId, createdAt: time }, photos[i]);
    const layout = [...initial, ids[i]];
    // Move one of the original cards and undo the move offline. Returning to
    // our own old layout must not undo the other caregiver's photo insertion.
    const moved = layout.slice();
    const index = (seed + i) % 2;
    [moved[index], moved[index + 1]] = [moved[index + 1], moved[index]];
    await client.edit('board', 'daily', board(moved));
    const undo = { boardId: 'daily', left: layout[index], right: layout[index + 1] };
    await undoCareMove(client, undo);
    await undoCareMove(client, undo);
    await addCareHandoff(client, notes[i], '交接 ' + notes[i]);
    await addCareHandoff(client, notes[i], '交接 ' + notes[i]);
    await client.edit('tile', 'help', { label: labels[i] });
    if (seed % 3 === i) await client.edit('tile', 'help', { label: 'help' });
    await assert.rejects(client.sync(), /offline/);
    for (const op of client.archive().queue) expected.add(op.operationId);
    await d.restart();
    d.online = true;
  }
  for (const [i, budget] of schedule) {
    const d = devices[i];
    d.budget = budget;
    try {
      await d.client.sync();
    } catch (error) {
      if (!['offline', 'lost acknowledgement'].includes(error.message)) throw error;
      await d.restart();
    }
  }
  for (const d of devices) d.budget = Infinity;
  for (let pass = 0; pass < 5; pass++) {
    for (const d of devices) {
      try { await d.client.sync(); } catch (error) {
        if (error.message !== 'lost acknowledgement') throw error;
        await d.restart();
      }
    }
  }
  const snapshot = await f.service.snapshot(actors[0], f.profileId);
  const server = snapshot.resources.find(r => r.kind === 'board');
  assert.deepEqual(server.value.tileIds.slice(0, 3), initial, 'undo changed the original cards');
  assert.deepEqual(server.value.tileIds.slice(3).sort(), ids.slice().sort(), 'photo missing from shared board');
  assert.equal(server.version, 7, 'missing or duplicate board writes');
  const help = snapshot.resources.find(r => r.id === 'help');
  const change = seed % 3;
  assert.equal(help.value.label, labels[change === 0 ? 1 : 0]);
  if (change === 2) assert.deepEqual(help.alternatives, labels.map(label => ({ label })));
  else assert.equal(help.alternatives, undefined);
  for (const d of devices) {
    assert(d.lost && d.lostNote, 'did not exercise lost response');
    const view = d.client.view();
    assert.deepEqual(view.queue, []);
    assert.deepEqual(view.conflicts, []);
    assert.deepEqual(view.resources['board:daily'], server);
    assert.deepEqual(view.resources['tile:help'], help);
    assert.deepEqual(careHandoffs(view).map(r => [r.id, r.value.message, r.value.turn]),
      notes.map(note => [note, '交接 ' + note, 1]));
    for (const [i, id] of ids.entries()) {
      const tile = view.resources['tile:' + id];
      assert.equal(tile.value.mediaId, 'image-' + photos[i].sha256);
      assert.equal(view.media[tile.value.mediaId].data, photos[i].data);
    }
  }
  assert.deepEqual(new Set(devices.flatMap(d => [...d.received])), expected);
  const audit = (await f.service.audit(actors[1], f.profileId)).items;
  assert.equal(audit.filter(a => a.action === 'put' && a.target === 'daily').length, 7);
  assert.equal(audit.filter(a => notes.includes(a.target)).length, 2);
  assert.equal(audit.filter(a => a.action === 'put').length, expected.size + 4);
  assert(!JSON.stringify(audit).includes('交接 '));
  assert.equal(Object.keys(f.blobs).length, 2);
  return { board: server.value, tile: help.value, alternatives: help.alternatives,
    attachments: ids.map(id => snapshot.resources.find(r => r.id === id).value.mediaId),
    messages: careHandoffs(devices[0].client.view()).map(r => r.value) };
}

describe('dual caregiver offline handoff', () => {
  it('accepts a note once across concurrent retries and a re-keyed backup, never an overwrite', async () => {
    const f = await workspace();
    const send = (actor, body) => f.service.command(actor, f.profileId, body);
    const note = { operationId: 'entry', kind: 'handoff', action: 'put', resourceId: 'msg',
      baseVersion: 0, value: { turn: 1, message: '先看常用图板' } };
    const [one, two] = await Promise.all(actors.map(() => send(actors[0], note)));
    assert.deepEqual(one, two);
    assert.deepEqual(await send(actors[0], {
      ...Object.fromEntries(Object.entries(note).reverse()), value: { message: note.value.message, turn: 1 }
    }), one);
    await assert.rejects(send(actors[0], { ...note, value: { ...note.value, message: '替换' } }),
      e => e.code === 'OPERATION_ID_REUSED');
    assert((await send(actors[1], note)).conflict);
    for (const action of ['put', 'delete']) {
      await assert.rejects(send(actors[1], { ...note, action, baseVersion: 1 }), e => e.code === 'INVALID_HANDOFF');
    }
    await assert.rejects(send(actors[1], { ...note, resourceId: 'bad',
      value: { ...note.value, history: ['never uploaded'] } }), e => e.code === 'INVALID_HANDOFF');
    await invite(f, f.profileId, 'readOnly', ['read']);
    await assert.rejects(send('readOnly', note), e => e.code === 'PROFILE_ACCESS_DENIED');
    const audit = (await f.service.audit(actors[0], f.profileId)).items;
    assert.equal(audit.filter(item => item.target === 'msg').length, 1);
    const record = (await f.service.snapshot(actors[1], f.profileId)).resources.find(item => item.id === 'msg');
    assert.deepEqual(record.value, note.value);
  });

  it('rejects another actor’s parent, a different card, future versions and stale writes across a tombstone', async () => {
    const f = await workspace();
    const put = { ...command('no', { label: '不要' }, 1), libraryParent: null };
    const send = (actor, op) => f.service.command(actor, f.profileId, op);
    await send(actors[0], put);
    const next = { ...command('no', { label: '再改' }, 2), libraryParent: put.operationId };
    assert((await send(actors[1], next)).conflict);
    assert((await send(actors[0], { ...next, resourceId: 'help', baseVersion: 1 })).conflict);
    assert((await send(actors[0], { ...next, baseVersion: 4 })).conflict);
    await send(actors[1], { ...command('no', {}, 2), action: 'delete' });
    const conflict = await send(actors[0], next);
    assert(conflict.conflict && conflict.current.deleted);
    assert.deepEqual(await send(actors[0], put), { operationId: put.operationId,
      resource: { id: 'no', version: 2, kind: 'tile', seq: conflict.current.seq - 1, deleted: false,
        createdBy: actors[0], updatedBy: actors[0], value: put.value } });
    const copy = (await f.service.snapshot(actors[0], f.profileId)).resources.find(r => r.id === 'no');
    assert(copy.deleted);
  });

  it('keeps both PNGs when independent new cards accidentally claim the same live media ID', async () => {
    const assignments = [];
    for (const order of [[0, 1], [1, 0]]) {
      const f = await workspace();
      const pair = await Promise.all(actors.map(actor => device(f, actor, 71)));
      const images = actors.map((actor, i) => photo('collision', 71, i));
      for (const [i, d] of pair.entries()) {
        d.lost = d.lostNote = true;
        await d.client.addBoardTile('daily', actors[i], { label: actors[i], mediaId: 'collision' }, images[i]);
        await addCareHandoff(d.client, 'note-' + actors[i], actors[i]);
      }
      for (const i of order) await pair[i].client.sync();
      for (const d of pair) {
        await d.restart();
        await d.client.sync();
        const view = d.client.view();
        assert.deepEqual(view.queue, []);
        assert.deepEqual(view.conflicts, []);
        assert.equal(careHandoffs(view).length, 2);
        assert.deepEqual(view.resources['board:daily'].value.tileIds, [...initial, ...actors]);
        for (const [i, actor] of actors.entries()) {
          const mediaId = view.resources['tile:' + actor].value.mediaId;
          assert.equal(view.media[mediaId].data, images[i].data);
          assert.equal(view.media[mediaId].pending, false);
        }
      }
      assert.equal(Object.keys(f.blobs).length, 2);
      assignments.push(actors.map(actor => pair[0].client.view().resources['tile:' + actor].value.mediaId));
    }
    assert.deepEqual(assignments[0], assignments[1], 'arrival order changed the attachment identities');
    assert.deepEqual(assignments[0], actors.map((actor, i) => 'image-' + photo('collision', 71, i).sha256));
  });

  it('still separates a previously queued legacy photo from another live card without rebinding that card', async () => {
    const f = await workspace();
    const [day, night] = await Promise.all(actors.map(actor => device(f, actor, 72)));
    const images = actors.map((actor, i) => photo('legacy', 72, i));
    for (const [i, d] of [day, night].entries()) {
      d.lost = true;
      await d.client.addMedia(images[i]);
      await d.client.edit('tile', actors[i], { label: actors[i], mediaId: 'legacy' });
      await d.client.edit('board', 'daily', board([...initial, actors[i]]));
    }
    await day.client.sync();
    await night.client.sync();
    await day.client.sync();
    for (const d of [day, night]) {
      const view = d.client.view();
      assert.deepEqual(view.queue, []);
      assert.deepEqual(view.conflicts, []);
      assert.equal(view.resources['tile:familyA'].value.mediaId, 'legacy');
      assert.equal(view.media.legacy.data, images[0].data);
      assert.equal(view.media[view.resources['tile:night'].value.mediaId].data, images[1].data);
    }
  });

  it('separates a shared legacy photo on both devices after a lost response without rebinding the other PNG', async () => {
    const f = await workspace();
    const [day, night] = await Promise.all(actors.map(actor => device(f, actor, 73)));
    const [remote, local] = actors.map((actor, i) => photo('legacy', 73, i));
    day.lost = true;
    await day.client.addMedia(remote);
    await day.client.edit('tile', 'day', { label: '白班', mediaId: 'legacy' });
    await day.client.edit('board', 'daily', board([...initial, 'day']));
    await night.client.addMedia(local);
    for (const id of ['first', 'second']) {
      await night.client.edit('tile', id, { label: id, mediaId: 'legacy' });
    }
    await night.client.edit('board', 'daily', board([...initial, 'first', 'second']));
    await day.client.sync();
    await assert.rejects(night.client.sync(), /lost acknowledgement/);
    await night.restart();
    await night.client.sync({ automatic: true });
    await day.client.sync();
    const replacement = 'photo-' + local.sha256;
    for (const d of [day, night]) {
      const { resources, media, queue, conflicts } = d.client.view();
      assert.deepEqual(queue, []);
      assert.deepEqual(conflicts, []);
      assert.deepEqual(resources['board:daily'].value.tileIds, [...initial, 'day', 'first', 'second']);
      assert.equal(resources['tile:day'].value.mediaId, 'legacy');
      assert.equal(media.legacy.data, remote.data);
      for (const id of ['first', 'second']) assert.equal(resources['tile:' + id].value.mediaId, replacement);
      assert.equal(media[replacement].data, local.data);
      assert.equal(media[replacement].pending, false);
    }
    assert.equal(Object.keys(f.blobs).length, 2);
  });

  it('a remote undo inverts the observed pair while keeping a third, concurrently inserted photo', async () => {
    for (const reverse of [false, true]) {
      const f = await workspace();
      const [a, b] = await Promise.all(actors.map(actor => device(f, actor, 10)));
      a.lost = b.lost = true;
      await a.client.edit('board', 'daily', board(['water', 'no', 'help']));
      await a.client.sync();
      await b.client.sync();
      const undo = { boardId: 'daily', left: 'no', right: 'water' };
      await undoCareMove(b.client, undo);
      await a.client.addMedia(photo('later', 10, 0));
      await a.client.edit('tile', 'new', { label: '照片', mediaId: 'later' });
      await a.client.edit('board', 'daily', board(['water', 'no', 'help', 'new']));
      const pair = reverse ? [b, a] : [a, b];
      await Promise.all(pair.map(d => d.client.sync()));
      await Promise.all(pair.map(d => d.client.sync()));
      await undoCareMove(b.client, undo);
      for (const d of pair) {
        const view = d.client.view();
        assert.deepEqual(view.queue, []);
        assert.deepEqual(view.resources['board:daily'].value.tileIds, [...initial, 'new']);
        assert.equal(view.media.later.data, photo('later', 10, 0).data);
      }
    }
  });

  it('both new photos survive same-ID edits as complete, recoverable choices until acknowledged selection', async () => {
    const f = await workspace();
    const send = (actor, op) => f.service.command(actor, f.profileId, op);
    const values = [];
    for (const [i, actor] of actors.entries()) {
      const asset = photo('choice-' + i, 42, i);
      await f.service.upload(actor, f.profileId, asset);
      values.push({ label: '图卡' + i, mediaId: asset.mediaId });
    }
    await Promise.all([1, 0].map(i => send(actors[i], {
      ...command('single', values[i]), libraryParent: null
    })));
    const { resources } = await f.service.snapshot(actors[1], f.profileId);
    const merged = resources.find(r => r.id === 'single');
    assert.deepEqual(merged.value, values[0]);
    assert.deepEqual(merged.alternatives, values);
    await assert.rejects(f.service.deleteMedia(actors[0], f.profileId, values[1].mediaId),
      e => e.code === 'MEDIA_IN_USE');
    const renamed = await send(actors[0], { ...command('single', { ...values[0], label: '新名字' }, 2),
      libraryParent: null });
    assert.deepEqual(renamed.resource.alternatives, [...values, renamed.resource.value]);
    const stale = await send(actors[1], { ...command('single', values[1], 2), libraryParent: null,
      resolveAlternatives: true });
    assert(stale.conflict, 'do not choose on behalf of an unseen revision');
    const chosen = await send(actors[1], { ...command('single', values[1], 3), libraryParent: null,
      resolveAlternatives: true });
    assert.deepEqual(chosen.resource.value, values[1]);
    assert.equal(chosen.resource.alternatives, undefined);
  });

  it('resolves an exact second board alternative in either delivery order, once and only at its revision', async () => {
    const choices = [
      { name: '早班', tileIds: ['water', 'no', 'help'] },
      { name: '晚班', tileIds: ['help', 'water', 'no'] }
    ];
    for (const order of [[0, 1], [1, 0]]) {
      const f = await workspace();
      const put = (value, version) => ({ ...command('daily', value, version), kind: 'board', libraryParent: null });
      const send = (i, body) => f.service.command(actors[i], f.profileId, body);
      await send(order[0], put(choices[order[0]], 1));
      const { resource } = await send(order[1], put(choices[order[1]], 1));
      assert.deepEqual(resource.alternatives, choices);
      assert.deepEqual(resource.value, choices[0]);
      const choose = { ...put(resource.alternatives[1], resource.version), resolveAlternatives: true };
      for (const invalid of [
        { baseVersion: resource.version - 1 },
        { libraryParent: 'unseen' },
        { value: { ...choices[1], name: 'other' } },
        { value: { ...choices[1], tileIds: initial } }
      ]) {
        const rejected = await send(1, { ...choose, ...invalid });
        assert(rejected.conflict);
        assert.deepEqual(rejected.current, resource);
      }
      const selected = await send(1, choose);
      assert(!selected.conflict, 'the observed second board order must be selectable');
      assert.deepEqual(selected.resource.value, choices[1]);
      assert.equal(selected.resource.version, resource.version + 1);
      assert.equal(selected.resource.alternatives, undefined);
      assert.deepEqual(await send(1, choose), selected);
      assert((await send(0, { ...put(choices[1], selected.resource.version), resolveAlternatives: true })).conflict);
    }
  });

  it('applies a chosen board order without dropping concurrent or later additions or restoring removed cards', async () => {
    const f = await workspace();
    const send = (i, value, version, resolve = false) => f.service.command(actors[i], f.profileId, {
      ...command('daily', value, version), kind: 'board', libraryParent: null, resolveAlternatives: resolve
    });
    await send(0, { name: '早班', tileIds: ['water', 'no', 'day-photo', 'help'] }, 1);
    const merged = await send(1, { name: '晚班', tileIds: ['night-photo', 'help', 'water', 'no'] }, 1);
    const edited = await send(0, { ...merged.resource.value,
      tileIds: ['water', 'later', 'day-photo', 'night-photo', 'help'] }, 3);
    const chosen = await send(1, edited.resource.alternatives[1], 4, true);
    assert(!chosen.conflict, 'accept the order even when the board gained cards');
    assert.deepEqual(chosen.resource.value, {
      name: '晚班', tileIds: ['later', 'day-photo', 'night-photo', 'help', 'water']
    });
    assert.equal(chosen.resource.alternatives, undefined);
  });

  it('merges first board creation and keeps both manual orders visible across a later photo insert', async () => {
    for (const order of [[0, 1], [1, 0]]) {
      const f = await workspace();
      const send = (i, body) => f.service.command(actors[i], f.profileId, {
        ...body, kind: 'board', libraryParent: null
      });
      for (const i of order) {
        await send(i, command('first', board([initial[i]])));
      }
      const first = (await f.service.snapshot(actors[0], f.profileId)).resources.find(r => r.id === 'first');
      assert.deepEqual(first.value.tileIds, ['no', 'water']);
      const choices = [
        { name: '早班', tileIds: ['water', 'no', 'early', 'help'] },
        { name: '晚班', tileIds: ['late', 'no', 'help', 'water'] }
      ];
      let result;
      for (const i of order) result = await send(i, command('daily', choices[i], 1));
      assert.deepEqual(result.resource.value, { name: '早班', tileIds: ['water', 'late', 'no', 'early', 'help'] });
      assert.deepEqual(result.resource.alternatives, choices);
      const extended = { ...result.resource.value, tileIds: [...result.resource.value.tileIds, 'extra'] };
      const next = await send(1, command('daily', extended, 3));
      assert.deepEqual(next.resource.alternatives, choices, 'appending a card is not confirmation');
      const confirmed = await send(0, { ...command('daily', extended, 4), resolveAlternatives: true });
      assert.deepEqual(confirmed.resource.value, extended);
      assert.equal(confirmed.resource.alternatives, undefined);
    }
  });

  it('converges across 128 seeds, reversed and shuffled deliveries with retries and crossing undos', async function () {
    this.timeout(120000);
    const failures = [];
    for (let seed = 320800; seed < 320928; seed++) {
      let state = seed;
      const draw = n => ((state = (Math.imul(1664525, state) + 1013904223) >>> 0) >>> 8) % n;
      const schedules = [
        [[0, 10], [0, 10], [1, 10], [1, 10]],
        [[1, 10], [1, 10], [0, 10], [0, 10]],
        Array.from({ length: 10 }, () => [draw(2), 1 + draw(3)])
      ];
      let first;
      for (const [index, schedule] of schedules.entries()) {
        try {
          const result = await runShift(seed, schedule);
          if (first) assert.deepEqual(result, first, 'delivery changed the result');
          first = result;
        } catch (error) {
          failures.push({ seed, index, error });
        }
      }
    }
    if (failures.length) {
      const { seed, index, error } = failures[0];
      throw new Error(failures.length + '/384 failed in ' + new Set(failures.map(f => f.seed)).size +
        '/128 seeds. First seed ' + seed + ', schedule ' + index + ': ' + error.stack);
    }
  });
});
