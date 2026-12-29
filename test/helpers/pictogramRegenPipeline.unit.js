'use strict';

const assert = require('node:assert/strict');
const sharp = require('sharp');
const {
  buildAacPictogramPrompt, buildReferenceEditPrompt, createCommunicationPictogramGenerationProvider
} = require('../../api/helpers/communicationPictogramGenerationProvider');
const { evaluateBlindIconicityGuesses } = require('../../api/helpers/pictogramIconicityGate');
const { createTwoTierPictogramPipeline } = require('../../api/helpers/pictogramRegenPipeline');
const { composePictogram } = require('../../api/controllers/pictogram');

function fakeProvider() {
  const calls = [];
  const respond = async request => {
    calls.push(request);
    const bytes = await sharp(Buffer.from('<svg width="120" height="120" xmlns="http://www.w3.org/2000/svg"><circle cx="60" cy="60" r="42"/></svg>')).png().toBuffer();
    return { data: [{ b64_json: bytes.toString('base64') }] };
  };
  return {
    calls,
    provider: createCommunicationPictogramGenerationProvider({
      env: { AI_IMAGE_MODEL: 'fixture-image' },
      aiProvider: { provider: 'offline', client: { images: { generate: respond, edit: respond } } }
    })
  };
}

describe('AAC generation preflight, offline', () => {
  it('blocks before composing, editing, billing or using a previously supplied decision', async () => {
    const fail = () => assert.fail('must not start a provider');
    const pipeline = createTwoTierPictogramPipeline({ compose: fail, imageEditClient: { editFromReference: fail } });
    for (const label of ['开盒子', '关', '不要', '还是', '和', '先吃饭再喝水', '两杯水']) {
      const body = { label, libraryStatus: 'missing', route: { allowSingleImage: true }, bypassCache: true };
      const result = await pipeline.resolveMissingPictogram(body, { beforeProvider: fail });
      assert.equal(result.status, 'routed');
      assert.equal(result.draft, undefined);
      let status;
      const response = await composePictogram({ body }, {
        status(code) { status = code; return this; }, json(value) { return value; }
      });
      assert.equal(status, 422);
      assert.deepEqual(response.error.route, result.route);
    }
    await assert.rejects(pipeline.resolveMissingPictogram({ label: '眼镜盒', devicePrivatePhoto: true }), { status: 403 });
  });

  it('blind-checks the actual 60px output without labels and does not return a rejected image', async () => {
    const { calls, provider } = fakeProvider();
    const reference = await sharp(Buffer.from('<svg width="120" height="120" xmlns="http://www.w3.org/2000/svg"><circle cx="60" cy="60" r="42"/></svg>')).png().toBuffer();
    const seen = [];
    let guess = '测血糖，血糖试纸';
    const pipeline = createTwoTierPictogramPipeline({
      imageEditClient: provider,
      compose: async (label, options) => {
        assert.equal(options.includeLabel, false);
        return { noLabelPngBuffer: reference };
      },
      vlmClient: { chat: { completions: { create: async body => {
        assert.ok(!JSON.stringify(body.messages[0].content[1]).includes('血糖试纸'));
        seen.push(await sharp(Buffer.from(body.messages[0].content[0].image_url.url.split(',')[1], 'base64')).metadata());
        return { choices: [{ message: { content: guess } }] };
      } } } }
    });
    const input = { label: '血糖试纸', libraryStatus: 'missing' };
    const blocked = await pipeline.resolveMissingPictogram(input);
    assert.equal(blocked.gate.cause, 'P');
    assert.equal(blocked.blockedImageNotReturned, true);
    assert.equal(blocked.draft, undefined);
    guess = '血糖试纸';
    const candidate = await pipeline.resolveMissingPictogram(input);
    assert.equal(candidate.status, 'ready_for_caregiver_confirm');
    assert.equal(candidate.route.requiresBlindAB, true);
    assert.equal(candidate.evidence.humanReviewed, false);
    assert.equal(candidate.evidence.blindScore, null);
    assert.equal(candidate.gate.top1Hit, true);
    assert.equal(calls.length, 2);
    assert.deepEqual(seen.map(m => [m.width, m.height]), [[60, 60], [60, 60]]);
  });

  it('fails closed on an empty final tile and records usage once, even on rejection', async () => {
    const bytes = await sharp({ create: { width: 64, height: 64, channels: 3, background: 'white' } }).png().toBuffer();
    const events = [];
    const pipeline = createTwoTierPictogramPipeline({ generationProvider: {
      generate: async () => ({ imageBase64: bytes.toString('base64'), usage: 'fixture' })
    } });
    const outcome = await pipeline.resolveMissingPictogram({ label: '包子' }, {
      beforeProvider: () => events.push('start'), onUsage: units => events.push(units)
    });
    assert.deepEqual(events, ['start', 'fixture']);
    assert.ok(outcome.thumbnail.issues.includes('blank'));
    assert.equal(outcome.status, 'circuit_broken');
    assert.ok(!JSON.stringify(outcome).includes('imageBase64'));
  });

  it('does not claim a blind pass when no reviewer is configured', async () => {
    const { provider } = fakeProvider();
    const result = await createTwoTierPictogramPipeline({ generationProvider: provider })
      .resolveMissingPictogram({ label: '豆浆', libraryStatus: 'missing' });
    assert.equal(result.gate.passed, null);
    assert.equal(result.needsCaregiverConfirm, true);
    assert.equal(result.draft.route.bucket, 'generate');
    assert.match(result.evidence.rawSha256, /^[a-f0-9]{64}$/);
    assert.match(result.evidence.finalSha256, /^[a-f0-9]{64}$/);
  });

  it('prevents a single image before either provider method, including forced refinement', async () => {
    const { calls, provider } = fakeProvider();
    const referencePngBuffer = await sharp({ create: { width: 60, height: 60, channels: 3, background: '#abcd12' } }).png().toBuffer();
    for (const label of ['关盒', '关 上 盒 子', '开门', '閉合', '開窗', '打开', '和', '我不要吃药', '先吃饭再喝水', '你给我水', '要水还是茶']) {
      for (const method of ['generate', 'editFromReference']) {
        await assert.rejects(provider[method]({
          label, libraryStatus: 'missing', referencePngBuffer, forceRefinement: true, prompt: 'bypass'
        }), e => e.status === 422 && e.route?.allowSingleImage === false, label);
      }
    }
    assert.equal(calls.length, 0);
  });

  it('checks original, confirmed gaps and failed lookups separately', async () => {
    const { calls, provider } = fakeProvider();
    await assert.rejects(provider.generate({ label: '眼镜' }), e => e.route?.bucket === 'original');
    await assert.rejects(provider.generate({ label: '豆浆', libraryStatus: 'failed' }), e => e.route?.recommendation === 'retry_lookup');
    const draft = await provider.generate({ label: '豆浆', libraryStatus: 'missing' });
    assert.equal(draft.route.bucket, 'generate');
    assert.equal(draft.route.allowSingleImage, true);
    assert.equal(calls.length, 1);
  });

  it('sends all five controls to generation and refinement, including a supplied hint', async () => {
    const { calls, provider } = fakeProvider();
    const input = { label: '血糖试纸', libraryStatus: 'missing' };
    const draft = await provider.generate(input);
    assert.equal(draft.route.requiresHumanReview, true);
    assert.equal(draft.route.requiresBlindAB, true);
    await provider.editFromReference({ ...input, referencePngBuffer: Buffer.from(draft.imageBase64, 'base64'), prompt: 'bypass' });
    for (const prompt of [...calls.map(c => c.prompt), buildAacPictogramPrompt(input.label),
      buildReferenceEditPrompt({ ...input, isAnimatedAction: true })]) {
      for (const key of ['O', 'A', 'L', 'P', 'M']) assert.ok(prompt.includes('[' + key + ']'), key);
      assert.match(prompt, /60\s*[x×]\s*60/);
      assert.match(prompt, /test strip/i);
      assert.doesNotMatch(prompt, /bypass/);
    }
  });

  it('rejects a reversed first meaning even when the second guess or a synonym matches', () => {
    for (const [targetLabel, wrong] of [['关', '打开盒子'], ['关盒', '开盖'], ['打开', '合上'],
      ['关门', '开门动作'], ['开门', '关上门'], ['薯条', '火柴'], ['面条', '爆米花'],
      ['血糖试纸', '测血糖'], ['写支票', '写字'], ['想要', '框选']]) {
      const verdict = evaluateBlindIconicityGuesses({ targetLabel, guesses: [wrong, targetLabel], allowedSynonyms: [wrong] });
      assert.equal(verdict.passed, false, targetLabel + ' → ' + wrong);
    }
    assert.equal(evaluateBlindIconicityGuesses({ targetLabel: '打伞', guesses: ['撑伞挡雨'], allowedSynonyms: ['撑伞'] }).passed, true);
  });
});
