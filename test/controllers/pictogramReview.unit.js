'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const nock = require('nock');
const manifest = require('../../api/data/pictogramReviewAssets/manifest.json');
const { createCuratedPictogramPack } = require('../../api/helpers/curatedPictogramPack');
const { createCommunicationAi } = require('../../api/helpers/communicationAi');
const communicationAiUsage = require('../../api/helpers/communicationAiUsage');
const gptController = require('../../api/controllers/gpt');
const {
  parsePictogramReviewVerdicts,
  resolvePictogramReviewRequest
} = require('../../api/helpers/pictogramReview');

const input = {
  intent: '找眼镜盒',
  criticalFeatures: ['展示容纳眼镜的盒子'],
  candidates: ['/symbols/tuyujia/eyeglasses-case.png', '/symbols/mulberry/glasses.svg']
    .map(id => ({ id, sha256: manifest[id] }))
};

function client(create) {
  return { chat: { completions: { create } } };
}

function providerResult(reviews) {
  return { choices: [{ message: { content: JSON.stringify({ reviews }) } }], usage: { total_tokens: 44 } };
}

describe('Public pictogram visual review', function() {
  it('verifies packaged hashes before giving actual images to the model and echoes the original identities', async function() {
    let sent;
    const usage = [];
    const ai = createCommunicationAi({
      client: client(async (body, options) => {
        sent = body;
        assert.deepStrictEqual(options, { maxRetries: 0 });
        return providerResult([
          { index: 2, verdict: 'conflict', observed: '只有眼镜' },
          { index: 1, verdict: 'match', observed: '眼镜放在打开的盒子里' }
        ]);
      }),
      model: 'fixture-vision',
      onUsage: value => usage.push(value)
    });
    const resolved = await resolvePictogramReviewRequest(input);
    const output = await ai.reviewPictograms(resolved);
    assert.strictEqual(sent.model, 'fixture-vision');
    assert.strictEqual(sent.messages[1].content.filter(item => item.type === 'image_url').length, 2);
    assert(!JSON.stringify(sent).includes('eyeglasses-case'));
    assert(!JSON.stringify(sent).includes(input.candidates[0].sha256));
    assert.deepStrictEqual(output.reviews.map(row => row.verdict), ['match', 'conflict']);
    for (const [index, row] of output.reviews.entries()) {
      assert.strictEqual(row.id, input.candidates[index].id);
      assert.strictEqual(row.sha256, input.candidates[index].sha256);
      assert(sent.messages[1].content.filter(item => item.type === 'image_url')[index].image_url.url
        .endsWith(resolved.candidates[index].buffer.toString('base64')));
    }
    assert.strictEqual(usage[0].operation, 'pictogram-review');
  });

  it('rejects non-registered sources and changed bytes before invoking the model', async function() {
    await assert.rejects(resolvePictogramReviewRequest({
      ...input, candidates: [{ id: '/symbols/private/family.png', sha256: 'a'.repeat(64) }]
    }, { load: () => assert.fail('Unexpected image resolution') }), { status: 400 });
    await assert.rejects(resolvePictogramReviewRequest({
      ...input, candidates: [{ ...input.candidates[0], sha256: 'a'.repeat(64) }]
    }, { load: () => assert.fail('Unexpected image resolution') }), { status: 422, code: 'PICTOGRAM_REVIEW_ASSET_MISMATCH' });
  });

  it('uses direct JSON review for four images only on the configured DeepSeek Flash endpoint', async function() {
    const candidates = [5601, 7293, 31702, 31714].map((id, index) => ({
      id: `/pictograms/arasaac/${id}/image`,
      sha256: String(index + 1).repeat(64),
      buffer: Buffer.from(`public image ${id}`)
    }));
    const reviews = candidates.map((_, index) => ({ index: index + 1, verdict: 'match', observed: '人在打针' }));
    async function review(model, baseUrl, thinking) {
      const ai = createCommunicationAi({ client: client(async (body, options) => {
        assert.deepStrictEqual(body.thinking, thinking);
        assert.deepStrictEqual(body.response_format, { type: 'json_object' });
        assert.strictEqual(body.max_tokens, 640);
        assert.deepStrictEqual(options, { maxRetries: 0 });
        assert.strictEqual(body.messages[1].content.filter(part => part.type === 'image_url').length, 4);
        return providerResult(reviews.slice().reverse());
      }), model, baseUrl });
      const result = await ai.reviewPictograms({ ...input, candidates });
      assert.deepStrictEqual(result.reviews.map(({ id, sha256 }) => ({ id, sha256 })),
        candidates.map(({ id, sha256 }) => ({ id, sha256 })));
    }
    await review('deepseek-flash', 'https://api.deepseek.com', { type: 'disabled' });
    await review('deepseek-flash', 'https://api.deepseek.com/v1', { type: 'disabled' });
    await review('deepseek-flash', 'https://api.deepseek.com.other.test', undefined);
    await review('other-model', 'https://api.deepseek.com', undefined);
  });

  it('resolves official catalogue IDs through the appropriate loader and refuses mismatched proxy content', async function() {
    const source = { id: '/pictograms/arasaac/11162/image', sha256: 'a'.repeat(64) };
    await assert.rejects(resolvePictogramReviewRequest({ ...input, candidates: [source] }, {
      load(descriptor) {
        assert.deepStrictEqual(descriptor, { kind: 'arasaac', key: '11162' });
        return Buffer.from('changed image');
      }
    }), { status: 422, code: 'PICTOGRAM_REVIEW_ASSET_MISMATCH' });
  });

  it('rejects missing or reused indexes and preserves an explicit uncertain verdict', async function() {
    const row = { index: 1, verdict: 'uncertain', observed: '画面动作不明' };
    assert.strictEqual(parsePictogramReviewVerdicts(JSON.stringify({ reviews: [row, row] }), input.candidates), null);
    assert.strictEqual(parsePictogramReviewVerdicts(JSON.stringify({ reviews: [row] }), input.candidates), null);
    const resolved = await resolvePictogramReviewRequest({ ...input, candidates: input.candidates.slice(0, 1) });
    const ai = createCommunicationAi({ client: client(async () => providerResult([row])) });
    const output = await ai.reviewPictograms(resolved);
    assert.strictEqual(output.reviews[0].verdict, 'uncertain');
  });

  it('does not expose provider errors or accept an invalid model verdict', async function() {
    const resolved = await resolvePictogramReviewRequest({ ...input, candidates: input.candidates.slice(0, 1) });
    const throwing = createCommunicationAi({ client: client(async () => { throw new Error('provider private body'); }) });
    await assert.rejects(throwing.reviewPictograms(resolved), { status: 502, message: 'Pictogram review provider failed' });
    const malformed = createCommunicationAi({ client: client(async () => providerResult([{ index: 1, verdict: 'yes' }])) });
    await assert.rejects(malformed.reviewPictograms(resolved), { status: 502, message: 'AI returned an invalid pictogram review' });
  });

  it('resolves curated /pictograms/curated and /symbols/curated-v1 candidates locally for contextual vision review', async function() {
    const pack = createCuratedPictogramPack();
    const caseEntry = pack.getEntryBySlug('glasses_case');
    const glassesEntry = pack.getEntryBySlug('glasses');
    const contextualInput = {
      intent: '眼镜盒',
      criticalFeatures: ['要看得到用于装眼镜的盒子；单独一副眼镜不是眼镜盒'],
      candidates: [
        { id: '/pictograms/curated/glasses_case/image', sha256: caseEntry.auditSha256 },
        { id: '/symbols/curated-v1/assets/glasses.png', sha256: glassesEntry.auditSha256 }
      ]
    };

    const resolved = await resolvePictogramReviewRequest(contextualInput);
    assert.strictEqual(resolved.candidates.length, 2);
    assert.strictEqual(resolved.candidates[0].reusableReview, undefined);
    assert.strictEqual(resolved.candidates[1].reusableReview, undefined);
    assert(Buffer.isBuffer(resolved.candidates[0].buffer) && resolved.candidates[0].buffer.length > 0);
    assert(Buffer.isBuffer(resolved.candidates[1].buffer) && resolved.candidates[1].buffer.length > 0);

    let capturedBody;
    const ai = createCommunicationAi({
      client: client(async body => {
        capturedBody = body;
        return providerResult([
          { index: 1, verdict: 'match', observed: '带盒子的眼镜盒' },
          { index: 2, verdict: 'conflict', observed: '只有一副眼镜' }
        ]);
      })
    });
    const output = await ai.reviewPictograms(resolved);
    assert.strictEqual(capturedBody.messages[1].content.filter(item => item.type === 'image_url').length, 2);
    assert.deepStrictEqual(output.reviews.map(r => r.verdict), ['match', 'conflict']);
    assert.strictEqual(output.reviews[0].id, '/pictograms/curated/glasses_case/image');
    assert.strictEqual(output.reviews[1].id, '/symbols/curated-v1/assets/glasses.png');
  });

  it('reuses audited curated verdicts only when criticalFeatures are empty and term matches intent', async function() {
    const pack = createCuratedPictogramPack();
    const walker = pack.getEntryBySlug('walking_frame');

    const exactReuse = await resolvePictogramReviewRequest({
      intent: '助行器',
      criticalFeatures: [],
      candidates: [{ id: '/pictograms/curated/walking_frame/image', sha256: walker.auditSha256 }]
    });
    assert.deepStrictEqual(exactReuse.candidates[0].reusableReview, {
      id: '/pictograms/curated/walking_frame/image',
      sha256: walker.auditSha256,
      verdict: 'match',
      observed: '已审核静态图：助行器'
    });
    assert.strictEqual(exactReuse.candidates[0].buffer, null);

    const mismatchedIntent = await resolvePictogramReviewRequest({
      intent: '拐杖',
      criticalFeatures: [],
      candidates: [{ id: '/pictograms/curated/walking_frame/image', sha256: walker.auditSha256 }]
    });
    assert.strictEqual(mismatchedIntent.candidates[0].reusableReview, undefined);
    assert(Buffer.isBuffer(mismatchedIntent.candidates[0].buffer));

    const caseEntry = pack.getEntryBySlug('glasses_case');
    const withFeatures = await resolvePictogramReviewRequest({
      intent: '眼镜盒',
      criticalFeatures: ['必须有装眼镜的盒子'],
      candidates: [{ id: '/pictograms/curated/glasses_case/image', sha256: caseEntry.auditSha256 }]
    });
    assert.strictEqual(withFeatures.candidates[0].reusableReview, undefined);
  });

  it('fails closed with 422 on unknown curated slug, unaudited entry, or digest mismatch', async function() {
    const pack = createCuratedPictogramPack();
    const caseEntry = pack.getEntryBySlug('glasses_case');

    await assert.rejects(
      resolvePictogramReviewRequest({
        intent: '眼镜盒',
        criticalFeatures: [],
        candidates: [{ id: '/pictograms/curated/unknown_slug_xyz/image', sha256: caseEntry.auditSha256 }]
      }),
      { status: 422, code: 'PICTOGRAM_REVIEW_ASSET_UNAVAILABLE' }
    );

    await assert.rejects(
      resolvePictogramReviewRequest({
        intent: '眼镜盒',
        criticalFeatures: ['盒子'],
        candidates: [{ id: '/pictograms/curated/glasses_case/image', sha256: 'b'.repeat(64) }]
      }),
      { status: 422, code: 'PICTOGRAM_REVIEW_ASSET_MISMATCH' }
    );

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'curated-review-'));
    try {
      const assetsDir = path.join(tmpRoot, 'assets');
      fs.mkdirSync(assetsDir, { recursive: true });
      const pngBytes = fs.readFileSync(
        path.resolve(__dirname, '../../api/data/curatedPictogramPack/assets/glasses_case.png')
      );
      const validSha = crypto.createHash('sha256').update(pngBytes).digest('hex');
      fs.writeFileSync(path.join(assetsDir, 'unreviewed.png'), pngBytes);
      fs.writeFileSync(
        path.join(tmpRoot, 'manifest.v1.json'),
        JSON.stringify({
          assets: [
            {
              term: '未审核物',
              slug: 'unreviewed',
              tier: 'L0b_pregenerated_static',
              readyForSelfHost: false,
              classification: 'translucent_needs_review',
              containsReadableText: false,
              packagedFile: 'assets/unreviewed.png',
              auditSha256: validSha
            }
          ]
        })
      );
      const customPack = createCuratedPictogramPack({ packDir: tmpRoot });
      await assert.rejects(
        resolvePictogramReviewRequest(
          {
            intent: '未审核物',
            criticalFeatures: [],
            candidates: [{ id: '/pictograms/curated/unreviewed/image', sha256: validSha }]
          },
          { pack: customPack }
        ),
        { status: 422, code: 'PICTOGRAM_REVIEW_ASSET_UNAVAILABLE' }
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('controller skips provider on pure reusable curated review and preserves candidate order on mixed batches', async function() {
    const pack = createCuratedPictogramPack();
    const walker = pack.getEntryBySlug('walking_frame');
    const caseEntry = pack.getEntryBySlug('glasses_case');
    const prevEnv = {
      COMMUNICATION_PICTOGRAM_REVIEW_ENABLED: process.env.COMMUNICATION_PICTOGRAM_REVIEW_ENABLED,
      AI_API_KEY: process.env.AI_API_KEY,
      AI_BASE_URL: process.env.AI_BASE_URL,
      AI_MODEL: process.env.AI_MODEL
    };
    const prevSettle = communicationAiUsage.settleAndRecordCommunicationAiUsage;
    communicationAiUsage.settleAndRecordCommunicationAiUsage = async () => {};
    process.env.COMMUNICATION_PICTOGRAM_REVIEW_ENABLED = 'true';
    process.env.AI_API_KEY = 'synthetic-unit-key';
    process.env.AI_BASE_URL = 'https://ai.example.test/v1';
    process.env.AI_MODEL = 'fixture-vision';

    function runController(body) {
      return new Promise(resolve => {
        let statusCode = null;
        let startedCount = 0;
        const req = {
          body,
          careUsage: {
            markProviderStarted() {
              startedCount += 1;
            },
            observe: async () => {}
          }
        };
        const res = {
          set() { return res; },
          status(code) { statusCode = code; return res; },
          json(payload) { resolve({ statusCode, payload, startedCount }); return res; }
        };
        gptController.reviewCommunicationPictograms(req, res);
      });
    }

    try {
      nock.cleanAll();
      let scope = nock('https://ai.example.test')
        .post('/v1/chat/completions')
        .reply(500, 'unexpected provider call');

      const reusedRes = await runController({
        intent: '助行器',
        criticalFeatures: [],
        candidates: [{ id: '/pictograms/curated/walking_frame/image', sha256: walker.auditSha256 }]
      });
      assert.strictEqual(reusedRes.statusCode, 200);
      assert.strictEqual(scope.isDone(), false);
      assert.strictEqual(reusedRes.startedCount, 0);
      assert.strictEqual(reusedRes.payload.reviews[0].verdict, 'match');

      nock.cleanAll();
      let sentBody;
      scope = nock('https://ai.example.test')
        .post('/v1/chat/completions', body => {
          sentBody = body;
          return true;
        })
        .reply(200, {
          id: 'chatcmpl-unit-mixed',
          model: 'fixture-vision',
          usage: { total_tokens: 42 },
          choices: [{
            message: {
              content: JSON.stringify({
                reviews: [{ index: 1, verdict: 'conflict', observed: '眼镜盒' }]
              })
            }
          }]
        });

      const mixedRes = await runController({
        intent: '助行器',
        criticalFeatures: [],
        candidates: [
          { id: '/pictograms/curated/glasses_case/image', sha256: caseEntry.auditSha256 },
          { id: '/pictograms/curated/walking_frame/image', sha256: walker.auditSha256 }
        ]
      });
      assert.strictEqual(mixedRes.statusCode, 200);
      assert.strictEqual(scope.isDone(), true);
      assert.strictEqual(mixedRes.startedCount, 1);
      assert.strictEqual(
        sentBody.messages[1].content.filter(item => item.type === 'image_url').length,
        1
      );
      assert.deepStrictEqual(mixedRes.payload.reviews.map(r => r.id), [
        '/pictograms/curated/glasses_case/image',
        '/pictograms/curated/walking_frame/image'
      ]);
      assert.deepStrictEqual(mixedRes.payload.reviews.map(r => r.verdict), ['conflict', 'match']);
    } finally {
      nock.cleanAll();
      communicationAiUsage.settleAndRecordCommunicationAiUsage = prevSettle;
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
