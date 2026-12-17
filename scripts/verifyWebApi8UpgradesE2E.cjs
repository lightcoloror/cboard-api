'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const express = require('express');
const nock = require('nock');
const swaggerTools = require('swagger-tools');
const YAML = require('yamljs');

const apiRoot = path.resolve(__dirname, '..');
const webRoot = path.resolve(apiRoot, process.env.E2E_WEB_ROOT || '../wt-cboard-8upgrades-20261216');
const webRequire = createRequire(path.join(webRoot, 'package.json'));
const prefix = '/gpt/communication';
const workspaceId = 'e2e-workspace';
const profileId = 'e2e-profile';
const scope = 'e2e-editor';
const owner = 'e2e-owner';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const transcript = '合成录音转录';
const audio = Buffer.from('ID3-e2e-audio-bytes');
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64');
const drift = Buffer.concat([image, Buffer.from([1])]);

function loadWeb() {
  const babel = webRequire('@babel/core');
  const core = path.join(webRoot, 'src/common/communicationSupport');
  const plugin = webRequire.resolve('@babel/plugin-transform-modules-commonjs');
  const previous = require.extensions['.js'];
  require.extensions['.js'] = (module, filename) => {
    if (!filename.startsWith(core + path.sep)) return previous(module, filename);
    const { code } = babel.transformSync(fs.readFileSync(filename, 'utf8'), {
      filename, babelrc: false, configFile: false, plugins: [plugin]
    });
    module._compile(code, filename);
  };
  try {
    return Object.assign({}, ...[
      'audioOutbox', 'turnInterruptCoordinator', 'explicitConfirmationStateMachine',
      'pictogramReleaseGate', 'correctionMemory'
    ].map(name => require(path.join(core, name + '.js'))));
  } finally {
    require.extensions['.js'] = previous;
  }
}

// Node has no browser IndexedDB. Persist the real outbox rows and Blob bytes
// through its storage port so the outbox can be reconstructed after the ACK loss.
function diskStore(directory, name) {
  const file = path.join(directory, name + '.json');
  let pending = Promise.resolve();
  function read() {
    if (!fs.existsSync(file)) return [];
    return JSON.parse(fs.readFileSync(file, 'utf8')).map(({ storedBlob, ...row }) =>
      storedBlob ? { ...row, blob: new Blob([Buffer.from(storedBlob.bytes, 'base64')], {
        type: storedBlob.type
      }) } : row);
  }
  return {
    async list(accountScope) {
      return read().filter(row => row.accountScope === accountScope);
    },
    update(key, change) {
      const job = pending.then(async () => {
        const rows = read();
        const next = change(rows.find(row => row.key === key));
        if (next === undefined) return;
        const records = rows.filter(row => row.key !== key);
        if (next) records.push(next);
        const serialized = await Promise.all(records.map(async ({ blob, ...row }) =>
          blob ? { ...row, storedBlob: {
            type: blob.type, bytes: Buffer.from(await blob.arrayBuffer()).toString('base64')
          } } : row));
        fs.writeFileSync(file + '.tmp', JSON.stringify(serialized));
        fs.renameSync(file + '.tmp', file);
        return next;
      });
      pending = job.catch(() => {});
      return job;
    }
  };
}

function careStore() {
  const { createCareCrypto } = require('../api/helpers/careCrypto');
  const { createCareService } = require('../api/helpers/careService');
  const encryption = createCareCrypto({ fixture: '1'.repeat(64) }, 'fixture');
  const family = { _id: workspaceId, owner, sealed: encryption.seal({}, 'family:' + workspaceId) };
  let profile = {
    _id: profileId, familyId: workspaceId, owner, rev: 0,
    sealed: encryption.seal({
      name: 'Synthetic E2E', grants: {
        [owner]: ['read', 'library.edit', 'members.manage'],
        [scope]: ['read', 'library.edit']
      },
      resources: {}, invites: {}, receipts: {}, audit: []
    }, 'profile:' + profileId)
  };
  return createCareService({
    encryption,
    store: {
      getFamily: async id => id === workspaceId ? structuredClone(family) : null,
      getProfile: async id => id === profileId ? structuredClone(profile) : null,
      casProfile: async (id, rev, update) => {
        if (id !== profileId || rev !== profile.rev) return false;
        profile = { ...profile, ...update };
        return true;
      }
    }
  });
}

async function createApp(telemetry, recognized) {
  const auth = require('../api/helpers/auth');
  const { createBearerAuthenticator } = require('../api/helpers/authenticateBearer');
  const { createAudioUploadRouter, createCommunicationTurnMiddleware } = require('../api/controllers/audioUploads');
  const { createTurnInterruptControl } = require('../api/helpers/turnInterruptControl');
  const { createAudioUploadSessionStore } = require('../api/helpers/audioUploadSessionStore');
  const { createCorrectionHandlers } = require('../api/controllers/correctionGovernance');
  const { createHttpErrorHandler } = require('../api/helpers/httpErrorResponse');
  const app = express();
  const turnControl = createTurnInterruptControl();
  const authenticateBearer = createBearerAuthenticator({
    auth, users: { getById: async id => [scope, owner].includes(id) ? { id, role: 'user' } : null },
    sessions: { valid: async ({ sid }) => sid === 'fixture-session' }
  });
  app.use(express.json());
  app.use(prefix, createAudioUploadRouter({
    store: createAudioUploadSessionStore({ turnControl }), turnControl, authenticateBearer,
    getAsrProvider: () => ({
      recognize: async ({ buffer, mimetype }) => {
        recognized.push({ buffer, mimetype });
        return { text: transcript };
      }
    })
  }));

  const care = careStore();
  const controllers = {};
  for (const [namespace, handlers] of Object.entries({
    gpt: require('../api/controllers/gpt'),
    pictogram: require('../api/controllers/pictogram'),
    correctionGovernance: createCorrectionHandlers({
      runtime: () => care, enabled: () => true, emit: telemetry.emit
    })
  })) {
    for (const [name, handler] of Object.entries(handlers)) controllers[namespace + '_' + name] = handler;
  }

  const spec = YAML.load(path.join(apiRoot, 'api/swagger/swagger.yaml'));
  spec.paths = Object.fromEntries(Object.entries(spec.paths).filter(([route]) =>
    route.includes('/corrections/') || [
      prefix + '/dialect-normalization', '/pictograms/search', '/pictograms/arasaac/{id}/image'
    ].includes(route)));
  await new Promise(resolve => swaggerTools.initializeMiddleware(spec, middleware => {
    app.use(middleware.swaggerMetadata());
    app.use(middleware.swaggerSecurity({ Bearer: async (req, _, token, next) => {
      if (await authenticateBearer(req, token) && auth.authorizeRequest(req, req.user)) return next();
      next(Object.assign(new Error('Unauthorized'), { statusCode: req.user ? 403 : 401 }));
    } }));
    app.use(createCommunicationTurnMiddleware(turnControl));
    app.use(middleware.swaggerRouter({ controllers }));
    app.use(createHttpErrorHandler());
    resolve();
  }));
  const tokens = Object.fromEntries([scope, owner].map(id => [id, auth.issueToken({
    id, email: id + '@example.test', sid: 'fixture-session'
  })]));
  return { app, tokens };
}

function createClient(origin, tokens, trace) {
  const send = async (url, options = {}) => {
    assert.equal(new URL(url).origin, origin);
    const response = await fetch(url, { ...options, redirect: 'error', signal: options.signal || AbortSignal.timeout(5000) });
    trace.push({ method: options.method || 'GET', path: new URL(url).pathname, status: response.status });
    return response;
  };
  const call = async (method, pathname, status, body, actor = scope) => {
    const headers = { Authorization: 'Bearer ' + tokens[actor] };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await send(origin + pathname, { method, headers, body: JSON.stringify(body) });
    assert.equal(response.status, status, method + ' ' + pathname + ': ' +
      (response.status === status ? '' : await response.clone().text()));
    return response.headers.get('content-type')?.includes('application/json') ? response.json() : response;
  };
  return { origin, tokens, send, call };
}

function outboxFixture(web, client, directory, name, fault) {
  const store = diskStore(directory, name);
  let online = true;
  const events = [];
  const writes = [];
  const errors = [];
  const request = web.createOutboxHttpRequest({
    getIdentity: () => ({ scope, token: client.tokens[scope] }),
    fetch: (url, options) => fault ? fault(client.send, url, options) : client.send(url, options),
    timeoutMs: 5000
  });
  const transport = web.createAudioOutboxTransport({ request, base: client.origin + prefix });
  function create() {
    const outbox = web.createAudioOutbox({
      store: {
        list: store.list,
        async update(key, change) {
          const row = await store.update(key, change);
          if (row?.kind === 'audio') writes.push({ status: row.status, hasBlob: Boolean(row.blob) });
          return row;
        }
      },
      transport, getScope: () => scope, chunkBytes: 4,
      online: () => online, onError: error => errors.push(error)
    });
    outbox.subscribe(event => events.push(event));
    return outbox;
  }
  const enqueue = (outbox, turn) => outbox.enqueue(new Blob([audio], { type: 'audio/mpeg' }), {
    audioId: name, accountScope: scope, draftId: turn.turnId, draftGeneration: turn.generation
  });
  return {
    create, enqueue, request, transport, events, writes, errors, setOnline: value => { online = value; },
    row: async () => (await store.list(scope)).find(row => row.audioId === name)
  };
}

async function resumeAudio(web, client, directory, recognized) {
  const chunks = [];
  let authority;
  let queriedOffset;
  const fixture = outboxFixture(web, client, directory, 'resume', async (send, url, options) => {
    if (options.method !== 'PUT') {
      const response = await send(url, options);
      if (!options.method && queriedOffset === undefined) {
        assert.equal(response.status, 200);
        const status = await response.clone().json();
        assert.equal(Number(response.headers.get('Upload-Offset')), status.uploadOffset);
        queriedOffset = status.uploadOffset;
      }
      return response;
    }
    const offset = options.headers['Upload-Offset'];
    const bytes = Buffer.from(await options.body.arrayBuffer());
    if (chunks.length === 2) {
      const peer = await send(url, options);
      assert.equal(peer.status, 200);
      authority = Number(peer.headers.get('Upload-Offset'));
      await peer.json();
      // The server is ahead of the stale client. Deliver the client's chunk
      // from an overlapping offset to force the real 409/status recovery path.
      options.headers['Upload-Offset'] = String(Number(offset) + 1);
    }
    const response = await send(url, options);
    chunks.push({ offset, bytes, status: response.status, body: await response.clone().json() });
    if (chunks.length === 1) {
      await response.json();
      throw new Error('Synthetic ACK loss after HTTP response');
    }
    return response;
  });
  const outbox = fixture.create();
  await fixture.enqueue(outbox, { turnId: 'e2e-resume', generation: 1 });
  await outbox.wake();
  const interrupted = await fixture.row();
  assert.equal(interrupted.status, 'RETRY_WAIT');
  assert.equal(interrupted.uploadOffset, 0);
  assert.deepEqual(Buffer.from(await interrupted.blob.arrayBuffer()), audio);
  const resumedOutbox = fixture.create();
  await resumedOutbox.retry();
  await resumedOutbox.wake();
  const ready = await fixture.row();
  assert.equal(ready.status, 'RESULT_READY');
  assert.deepEqual(Buffer.from(await ready.blob.arrayBuffer()), audio);
  assert.equal(fixture.writes.some(({ status }) => ['GC_PENDING', 'DONE'].includes(status)), false);

  assert.deepEqual(chunks.slice(0, 2).map(({ offset, status, body }) => ({ offset, status, body })), [
    { offset: '0', status: 200, body: { uploadOffset: 4 } },
    { offset: '0', status: 200, body: { uploadOffset: 4 } }
  ]);
  assert.deepEqual(chunks[0].bytes, chunks[1].bytes);
  assert.equal(authority, 8);
  assert.deepEqual(chunks[2].body, { code: 'UPLOAD_OFFSET_CONFLICT', uploadOffset: authority });
  assert.equal(chunks[2].status, 409);
  assert.equal(queriedOffset, authority);
  assert.equal(chunks[3].offset, String(authority));
  assert.equal(await resumedOutbox.acknowledge(ready.audioId), true);
  const done = await fixture.row();
  assert.equal(done.status, 'DONE');
  assert.equal(Boolean(done.blob), false);
  const replay = await fixture.transport.commit(done);
  assert.match(done.audioReceipt, /^audio_/);
  assert.match(done.recognitionId, /^asr_/);
  assert.equal(replay.audioReceipt, done.audioReceipt);
  assert.equal(replay.recognitionId, done.recognitionId);
  assert.deepEqual(fixture.events.find(event => event.status === 'RESULT_READY').resultPayload, { text: transcript });
  const cleanup = fixture.writes.filter(({ status }) => ['RESULT_READY', 'GC_PENDING', 'DONE'].includes(status));
  assert.deepEqual(cleanup[0], { status: 'RESULT_READY', hasBlob: true });
  const gcPending = cleanup.findIndex(row => row.status === 'GC_PENDING' && row.hasBlob);
  const blobRemoved = cleanup.findIndex(row => row.status === 'GC_PENDING' && !row.hasBlob);
  assert(gcPending > 0 && gcPending < blobRemoved && blobRemoved < cleanup.length - 1);
  assert.deepEqual(cleanup.at(-1), { status: 'DONE', hasBlob: false });
  assert.deepEqual(fixture.errors, []);
  assert.equal(recognized.length, 1);
  assert.equal(recognized[0].mimetype, 'audio/mpeg');
  const digest = sha256(recognized[0].buffer);
  assert.equal(digest, sha256(audio));
  return { ackReplay: 200, offsetConflict: 409, authoritativeOffset: authority, cleanup: 'RESULT_READY → GC_PENDING → DONE', sha256: digest, asrCalls: 1 };
}

async function interruptAudio(web, client, directory, recognized, trace) {
  let paused = false;
  let interruptBody;
  let interruptReceipt;
  const fixture = outboxFixture(web, client, directory, 'interrupt', async (send, url, options) => {
    const response = await send(url, options);
    if (url.endsWith('/interrupt') && url.includes('/turns/')) {
      interruptBody = JSON.parse(options.body);
      interruptReceipt = await response.clone().json();
    }
    if (options.method === 'PUT' && !paused) {
      paused = true;
      fixture.setOnline(false);
    }
    return response;
  });
  const outbox = fixture.create();
  const turns = web.createTurnInterruptCoordinator({ tailMs: 0 });
  let queued;
  turns.configure({ enqueueRevocation: operation => { queued = outbox.enqueueRevocation(operation); return queued; } });
  const old = turns.beginCapture(scope);
  assert.equal(await old.ready(), true);
  turns.endCapture(old);
  let stops = 0;
  assert.equal(typeof turns.registerPlayback(() => { stops++; }), 'function');
  await fixture.enqueue(outbox, old);
  await outbox.wake();
  assert.equal((await fixture.row()).uploadOffset, 4);
  const before = trace.length;
  turns.press();
  await queued;
  await outbox.wake();
  assert.equal(stops, 1);
  assert.equal(turns.playbackToken().generation, old.generation + 1);
  assert.equal(trace.length, before);
  fixture.setOnline(true);
  await outbox.wake();
  // A wake queued during the prior drain's finalization joins its next pass.
  await outbox.wake();
  const op = trace[before];
  assert.equal(op.path, prefix + '/turns/' + old.turnId + '/interrupt');
  assert.equal(op.method, 'POST');
  assert.equal(op.status, 200);
  assert.equal(typeof interruptBody.opId, 'string');
  assert(interruptBody.opId.length > 0);
  assert.equal(interruptBody.generation, old.generation);
  assert.deepEqual(interruptReceipt, {
    revoked: true, opId: interruptBody.opId, activeFloorGeneration: old.generation + 1
  });
  assert.equal(trace[before + 1].method, 'PUT');
  const done = await fixture.row();
  assert.equal(done.status, 'DONE');
  assert.deepEqual(done.resultPayload, { revoked: true });
  const status = await fixture.transport.status(done);
  const replay = await fixture.transport.commit(done);
  assert.equal(status.recognitionStatus, 'revoked');
  assert.equal(status.recognitionResult, undefined);
  assert.match(status.audioReceipt, /^audio_/);
  assert.equal(status.audioReceipt, done.audioReceipt);
  assert.deepEqual(replay, status);
  assert.equal(recognized.length, 1);
  const current = turns.beginCapture(scope);
  assert.equal(await current.ready(), true);
  assert.equal(turns.accepts(current), true);
  assert.equal(turns.accepts({ ...old, text: transcript }), false);
  assert.deepEqual(fixture.errors, []);
  await assert.rejects(fixture.request(client.origin + prefix + '/audio-uploads/revoked-new', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turnId: old.turnId, generation: old.generation, sha256: sha256(audio),
      totalBytes: audio.length, contentType: 'audio/mpeg' })
  }, scope), { status: 409, code: 'TURN_REVOKED' });
  return { interrupt: 200, uploadAndCommit: 200, newStaleSession: 409, playbackStops: stops, staleAsrCalls: 0 };
}

async function guardedConfirmation(web, client) {
  const text = '唔好飲水，食阿司匹林，兩杯水';
  const model = nock('https://e2e-model.invalid').post('/v1/chat/completions', body =>
    body.messages[1].content.includes(text)).reply(200, {
    choices: [{ message: { content: JSON.stringify({ normalizedText: '喝水，吃布洛芬，三杯水' }) } }]
  });
  const result = await client.call('POST', prefix + '/dialect-normalization', 200, { text, dialect: 'cantonese' });
  assert(model.isDone());
  assert.equal(result.sourceText, text);
  assert.equal(result.normalizedText, text);
  assert.equal(result.guardStatus, 'blocked_reverted');
  assert.deepEqual(result.violations, ['NEGATION_SCOPE_CHANGED', 'MEDICATION_SPAN_CHANGED', 'QUANTITY_OR_UNIT_CHANGED']);

  const requiredFields = web.HIGH_RISK_FIELDS;
  const candidate = { id: 'source', text: result.normalizedText, presentedFields: requiredFields };
  const snapshot = { requiredFields, candidates: [candidate] };
  const initial = web.createExplicitConfirmationState({ turnId: 'e2e-confirm', snapshot });
  assert.equal(initial.status, 'unconfirmed');
  assert.equal(initial.selectedCandidateId, null);
  const base = { turnId: initial.turnId, revision: initial.revision, candidateId: candidate.id };
  const request = { ...base, eventId: 2, trigger: 'explicit', snapshotHash: initial.snapshotHash };
  const gate = web.assertCanExecuteConfirmedOutput;
  const step = (state, type, eventId, extra) => web.reduceExplicitConfirmation(state, { ...base, type, eventId, ...extra });
  assert.deepEqual(gate(initial, request), { allowed: false, reason: 'unconfirmed' });
  const focused = step(initial, 'FOCUS_CANDIDATE', 1);
  assert.deepEqual(gate(focused, request), { allowed: false, reason: 'unconfirmed' });
  const confirmed = step(focused, 'EXPLICIT_CONFIRM', 2, { confirmedAt: Date.now() });
  assert.deepEqual(gate(confirmed, { ...request, snapshotHash: 'wrong' }), { allowed: false, reason: 'stale_confirmation' });
  assert.deepEqual(gate(confirmed, { ...request, trigger: 'automatic' }), { allowed: false, reason: 'automatic_output_blocked' });
  assert.deepEqual(gate(confirmed, request), { allowed: true });
  const edited = step(confirmed, 'UPDATE_INPUT_OR_CANDIDATES', 3, {
    snapshot: { ...snapshot, candidates: [{ ...candidate, text: text + '。' }] }
  });
  const withdrawn = step(confirmed, 'WITHDRAW_CONFIRMATION', 4);
  assert.notEqual(edited.snapshotHash, initial.snapshotHash);
  for (const stale of [edited, withdrawn]) {
    assert.deepEqual(gate(stale, request), { allowed: false, reason: 'stale_confirmation' });
  }
  return { normalization: 200, guard: result.guardStatus, violations: result.violations, staleConfirmationRejected: true };
}

async function pictograms(web, client) {
  const images = new Map([['101', image], ['102', image]]);
  const requests = new Set();
  nock('https://api.arasaac.org').persist().get(/^\/v1\/pictograms\//).reply(uri => {
    const keyword = decodeURIComponent(uri.split('/').at(-1));
    return [200, [101, 102].map(_id => ({ _id, keywords: [{ keyword }] }))];
  });
  nock('https://static.arasaac.org').persist().get(/^\/pictograms\/\d+\/\d+_300\.png$/).reply(uri => {
    requests.add(uri);
    return [200, images.get(uri.split('/')[2]) || image, { 'Content-Type': 'image/png' }];
  });
  const search = tokens => client.call('POST', '/pictograms/search', 200, { tokens });
  const token = '样例';
  const original = (await search([token])).results;
  assert.equal(original.length, 1);
  assert.equal(requests.size, 2);
  const card = original[0].pictogram;
  assert.equal(card.assetIdentity.assetId, 'sha256:' + sha256(image));
  assert.deepEqual(card.sourceAttributions.map(source => source.originalId).sort(), ['101', '102']);
  const oldUrl = card.imageUrl;
  const originalResponse = await client.call('GET', oldUrl, 200);
  const bytes = new Uint8Array(await originalResponse.arrayBuffer());
  assert.equal(sha256(bytes), card.assetIdentity.sha256);
  images.set(card.source.originalId, drift);
  const changed = (await search([token])).results.find(row => row.pictogram.source.originalId === card.source.originalId).pictogram;
  assert.equal(changed.assetIdentity.reviewStatus, 'drift_pending_review');
  assert.equal(changed.assetIdentity.sha256, sha256(drift));
  assert.equal(changed.assetIdentity.abstainEligibility, false);
  await client.call('GET', oldUrl, 409);
  images.set(card.source.originalId, image);

  // Independent trusted release fixture. An approved byte match alone does
  // not constitute a review of the ordered multi-card composition.
  const ref = { assetId: card.assetIdentity.assetId, reviewVersion: 1, reviewStatus: 'approved' };
  const displayedAssets = [{ ...ref, displayBytes: bytes }, { ...ref, displayBytes: bytes }];
  const releaseId = 'e2e-release';
  const rows = [
    [['两', '杯', '水'], { quantity: { value: 2, unit: '杯', scope: '水' } }],
    [['不要', '喝'], { negation: { kind: 'prohibition', scope: '喝' } }],
    [['你', '递给', '我'], { direction: { action: '递给', agent: 'listener', recipient: 'speaker' } }]
  ];
  const emptySemantics = { quantity: null, negation: null, direction: null };
  const expressions = rows.map(([tokens, risk]) => ({
    text: tokens.join(''), semantics: { ...emptySemantics, ...risk }
  }));
  const gate = web.createPictogramReleaseGate({
    releaseId, assets: [{ ...ref, sha256: sha256(bytes), mediaType: 'image/png' }],
    expressions, combinations: []
  });
  const abstentions = [];
  const quantitySources = new Set();
  for (const [tokens] of rows) {
    const text = tokens.join('');
    const { composition: api, results } = await search(tokens);
    const ui = gate({ releaseId, text, displayedAssets });
    assert.equal(api.decision, 'abstain');
    assert.equal(api.fallbackText, text);
    assert.deepEqual(ui, { decision: 'abstain', reason: 'missing_semantic_evidence', preserveText: text });
    abstentions.push({ text, api: api.reason, web: ui.reason });
    if (tokens === rows[0][0]) {
      for (const { pictogram } of results) {
        for (const source of pictogram.sourceAttributions || []) quantitySources.add(source.originalId);
      }
    }
  }
  assert(quantitySources.size > 0);
  for (const source of quantitySources) images.set(source, drift);
  const quantityText = expressions[0].text;
  const apiConflict = (await search(rows[0][0])).composition;
  assert.deepEqual(apiConflict, {
    decision: 'abstain', reason: 'composition_conflict', fallbackText: quantityText
  });
  const conflictGate = web.createPictogramReleaseGate({
    releaseId, assets: [{ ...ref, sha256: sha256(bytes), mediaType: 'image/png' }],
    expressions, combinations: [{ assets: [ref, ref], semantics: emptySemantics }]
  });
  const webConflict = conflictGate({ releaseId, text: quantityText, displayedAssets });
  assert.deepEqual(webConflict, { decision: 'abstain', reason: 'quantity_conflict', preserveText: quantityText });
  return { sameBytesOneAsset: true, priorDigest: '200 → 409', drift: changed.assetIdentity.reviewStatus,
    abstentions, conflict: { api: apiConflict.reason, web: webConflict.reason } };
}

async function corrections(web, client) {
  const path = '/care/profiles/' + profileId + '/corrections';
  const proposalId = 'e2e-proposal';
  const url = path + '/proposals/' + proposalId;
  const draft = await client.call('POST', path + '/proposals', 200, {
    proposalId, ruleKey: 'e2e-rule', proposedAction: 'replace',
    beforePictogramId: 'arasaac:3299', afterPictogramId: 'arasaac:3329', baseRevision: 0, scopeVersion: 0
  });
  assert.equal(draft.status, 'draft');
  const pending = await client.call('POST', url + '/submit', 200, { proposalRevision: draft.proposalRevision });
  assert.equal(pending.status, 'pending_review');
  const entries = [{
    id: proposalId, workspaceId, action: 'replace_pictogram', normalizedToken: '水',
    pictogramIdBefore: draft.beforePictogramId, pictogramIdAfter: draft.afterPictogramId,
    learningStatus: 'pending_review', scopeVersion: 0, createdAt: 1
  }];
  const options = { workspaceId, profileId, now: 2 };
  const apply = (snapshot, previous) => web.applyCareCorrectionSnapshot(entries, snapshot, { ...options, previous });
  const unapproved = await client.call('GET', path + '/snapshot', 200);
  assert.deepEqual(unapproved.rules, []);
  const initial = apply(unapproved);
  assert.deepEqual(initial.rules, []);
  assert.equal(initial.pendingProposals.length, 1);
  const approval = await client.call('POST', url + '/review', 200, {
    proposalRevision: pending.proposalRevision, decision: 'approve',
    reasonCode: 'caregiver_confirmed', idempotencyKey: 'e2e-review'
  }, owner);
  assert.equal(approval.proposal.status, 'approved');
  const stale = await client.call('GET', path + '/snapshot', 200);
  const active = apply(stale, initial);
  assert.equal(active.scopeVersion, 1);
  assert.equal(active.rules.length, 1);
  assert.equal(active.rules[0].preferredPictogramId, 'arasaac:3329');
  const revoked = await client.call('POST', url + '/revoke', 200, { scopeVersion: stale.scopeVersion }, owner);
  assert.equal(revoked.proposal.status, 'revoked');
  assert.equal(revoked.scopeVersion, 2);
  assert.deepEqual(revoked.rules, []);
  assert.deepEqual(revoked.tombstones, [{ ruleKey: 'e2e-rule', sourceProposalId: proposalId, scopeVersion: 2, ruleRevision: 2 }]);
  const conflict = await client.call('PUT', path + '/snapshot', 409, stale);
  assert.equal(conflict.code, 'CORRECTION_SCOPE_VERSION_CONFLICT');
  const cleared = apply(revoked, active);
  assert.deepEqual(cleared.rules, []);
  assert.deepEqual(cleared.tombstones, [{ kind: 'rule', target: proposalId, scopeVersion: 2 }]);
  assert.deepEqual(apply(stale, cleared).rules, []);
  assert.deepEqual(apply(stale, cleared).tombstones, cleared.tombstones);
  const reloaded = apply(await client.call('GET', path + '/snapshot', 200));
  assert.deepEqual(reloaded.rules, []);
  assert.deepEqual(reloaded.tombstones, cleared.tombstones);
  return { draftSubmitReviewRevoke: 200, submittedRules: 0, approvedRules: 1, scopeVersions: [1, 2], staleWriteBack: 409, replayedRules: 0 };
}

function privacyGate(telemetry, lines) {
  const base = {
    schema: 'communication_v1', event: 'correction_governance', axis: 'caregiver_correction',
    stage: 'review', outcome: 'ok', latencyBucket: 'lt_10ms', count: 1
  };
  const canary = {
    patientName: '合成患者哨兵甲', phone: '19900000077', medication: '合成药品哨兵乙',
    audioPath: 'C:/synthetic-canary/recording.wav', text: '合成自由文本哨兵丙'
  };
  const allowedFields = Object.keys(base);
  const before = lines.length;
  for (const [key, value] of Object.entries(canary)) {
    assert.equal(telemetry.emit({ ...base, [key]: value }), false);
    for (const field of allowedFields) assert.equal(telemetry.emit({ ...base, [field]: value }), false);
  }
  assert.equal(telemetry.getRejectedCount(), Object.keys(canary).length * (allowedFields.length + 1));
  assert.equal(lines.length, before);
  assert.equal(telemetry.emit(base), true);
  assert.equal(lines.length, before + 1);
  assert.deepEqual(JSON.parse(lines.at(-1)), base);
  for (const line of lines) {
    assert.deepEqual(Object.keys(JSON.parse(line)).sort(), [...allowedFields].sort());
    for (const value of Object.values(canary)) assert.equal(line.includes(value), false);
  }

  const holdout = spawnSync(process.execPath, ['scripts/runHoldoutRedlineGate.cjs'], {
    cwd: webRoot, encoding: 'utf8', timeout: 30000, windowsHide: true
  });
  assert.ifError(holdout.error);
  assert.equal(holdout.status, 0, holdout.stderr || holdout.stdout);
  const report = JSON.parse(holdout.stdout);
  assert.equal(report.status, 'pass');
  assert(report.cases.length > 0);
  assert(report.cases.every(row => row.status === 'pass'));
  return { rejectedEvents: telemetry.getRejectedCount(), emittedLines: lines.length, canaryLeaks: 0,
    holdoutExit: holdout.status, holdoutRuns: report.cases.length };
}

async function main() {
  Object.assign(process.env, {
    NODE_ENV: 'development', JWT_SECRET: 'fixture-jwt-secret-local-e2e',
    JWT_ISSUER: 'fixture-issuer-local-e2e', AI_API_KEY: 'fixture-api-key',
    AI_BASE_URL: 'https://e2e-model.invalid/v1', AI_MODEL: 'fixture',
    AI_REQUEST_TIMEOUT_MS: '1500', CARE_LIFECYCLE_TRANSACTIONS_ENABLED: 'false',
    OPENSYMBOLS_SECRET: '', GLOBALSYMBOLS_API_KEY: '',
    NO_PROXY: '*', no_proxy: '*'
  });
  nock.disableNetConnect();
  const lines = [];
  const recognized = [];
  const trace = [];
  const web = loadWeb();
  const { createStructuredPrivacyTelemetry } = require('../api/helpers/structuredPrivacyTelemetry');
  const telemetry = createStructuredPrivacyTelemetry(line => lines.push(line));
  const usage = require('../api/models/CommunicationAiUsage');
  const originalWrite = usage.findOneAndUpdate;
  const usageWrites = [];
  usage.findOneAndUpdate = async filter => { usageWrites.push(filter); };
  const directory = fs.mkdtempSync(path.join(apiRoot, '.web-api-e2e-'));
  let server;
  try {
    const { app, tokens } = await createApp(telemetry, recognized);
    server = app.listen({ host: '127.0.0.1', port: 0 });
    await require('node:events').once(server, 'listening');
    const { address, port } = server.address();
    assert.equal(address, '127.0.0.1');
    const origin = 'http://' + address + ':' + port;
    nock.enableNetConnect(host => host === address + ':' + port);
    console.log('Listening on ' + origin);
    const client = createClient(origin, tokens, trace);

    const scenarios = [
      () => resumeAudio(web, client, directory, recognized),
      () => interruptAudio(web, client, directory, recognized, trace),
      async () => {
        const result = await guardedConfirmation(web, client);
        assert.equal(usageWrites.length, 1);
        return result;
      },
      () => pictograms(web, client),
      () => corrections(web, client),
      () => privacyGate(telemetry, lines)
    ];
    const failures = [];
    for (const [index, run] of scenarios.entries()) {
      const start = trace.length;
      try {
        const evidence = await run();
        console.log(JSON.stringify({ scenario: index + 1, status: 'PASS', evidence, http: trace.slice(start) }));
      } catch (error) {
        failures.push(error);
        console.error(JSON.stringify({ scenario: index + 1, status: 'FAIL', http: trace.slice(start) }));
        console.error(error);
      }
    }
    assert.equal(failures.length, 0, 'E2E scenarios failed');
  } finally {
    try {
      if (server?.listening) {
        await new Promise((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve());
          server.closeAllConnections();
        });
        assert.equal(server.listening, false);
        console.log('Loopback listener closed');
      }
    } finally {
      usage.findOneAndUpdate = originalWrite;
      nock.cleanAll();
      nock.enableNetConnect();
      for (const record of fs.readdirSync(directory)) fs.unlinkSync(path.join(directory, record));
      fs.rmdirSync(directory);
    }
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
