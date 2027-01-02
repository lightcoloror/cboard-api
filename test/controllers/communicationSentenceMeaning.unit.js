'use strict';
const assert = require('assert').strict;
const { createCommunicationAi } = require('../../api/helpers/communicationAi');
const { filterFaithfulExpressionCandidates } = require('../../api/helpers/phraseSuggestions');

describe('Sentence meaning boundary with actual provider adapter', function() {
  function fixture(content) {
    const calls = [], usage = [], starts = [];
    const ai = createCommunicationAi({
      client: { chat: { completions: { create: async (body, options) => {
        calls.push({ body, options });
        return { choices: [{ message: { content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 } };
      } } } }, onUsage: event => usage.push(event), onSentenceProviderStart: () => starts.push(true)
    });
    return { ai, calls, usage, starts };
  }

  it('rejects the recorded pain-degree/time drift without another model call or lost usage', async function() {
    const f = fixture('我好痛。\n我现在很痛。\n我痛死了。');
    await assert.rejects(f.ai.generateSentenceCandidates({ pictogramLabels: ['我', '痛'] }),
      error => error.code === 'AI_SENTENCE_MEANING_MISMATCH' && error.status === 502);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.calls[0].options, { maxRetries: 0 });
    assert.equal(f.usage.length, 1);
    assert.equal(f.usage[0].usage.total_tokens, 40);
    assert(f.calls[0].body.messages[0].content.includes('不为凑数改意'));
  });

  it('returns fewer valid alternatives rather than padding with invented facts', async function() {
    const f = fixture('我好痛。\n我痛。\n我现在很痛。');
    const result = await f.ai.generateSentenceCandidates({ pictogramLabels: ['我', '痛'] });
    assert.deepEqual(result.candidates, ['我痛。']);
    assert.equal(f.calls.length, 1);
  });

  it('returns only distinct reviewed clarifications and sends the scene for ranking', async function() {
    const f = fixture('这是我的耳机。\n请把耳机递给我。\n请把耳机递给我。\n我要买耳机。');
    const result = await f.ai.generateSentenceCandidates({
      pictogramLabels: ['我', '耳机'], candidateMode: 'clarification',
      candidateCount: 2, context: { scene: 'home', recentSentences: ['你沙发上的耳机是谁的？'] }
    });
    assert.deepEqual(result.candidates, ['这是我的耳机。', '请把耳机递给我。']);
    assert.equal(JSON.parse(f.calls[0].body.messages[1].content).scene, '家庭');
    assert(!f.calls[0].body.messages[0].content.includes('我的意思是'));
  });

  it('preserves valid medication/negation clarification (C2/T3.06) and directional clarification while blocking tampered output', async function() {
    const f1 = fixture('2 1');
    const result1 = await f1.ai.generateSentenceCandidates({
      pictogramLabels: ['我', '不', '药'],
      candidateMode: 'clarification',
      candidateCount: 2,
      context: { scene: 'hospital', recentSentences: ['桌上的药是不是你的？'] }
    });
    assert.deepEqual(result1.candidates, ['那不是我的药。', '我不想吃药。']);
    assert.equal(result1.guardStatus, undefined);
    assert.equal(result1.clarificationQuestions.length, 3);
    assert.deepEqual(JSON.parse(f1.calls[0].body.messages[1].content).recentSentences, ['桌上的药是不是你的？']);

    // Tampered output dropping negation must still be blocked and reverted
    const fTampered = fixture('我想吃药。');
    const resultTampered = await fTampered.ai.generateSentenceCandidates({
      pictogramLabels: ['我', '不', '药'],
      candidateMode: 'clarification',
      candidateCount: 2,
      context: { scene: 'hospital', recentSentences: ['现在够钟吃药了，该吃药了吗？'] }
    });
    assert.equal(resultTampered.guardStatus, 'blocked_reverted');
    assert(resultTampered.violations.includes('NEGATION_SCOPE_CHANGED'));

    const f2 = fixture('妈妈把水杯递给我。\n我把水杯递给妈妈。');
    const result2 = await f2.ai.generateSentenceCandidates({
      pictogramLabels: ['我', '妈妈', '水杯'],
      candidateMode: 'clarification',
      candidateCount: 2,
      context: { recentSentences: ['妈妈现在把水杯递给你吗？'] }
    });
    assert.deepEqual(result2.candidates, ['妈妈把水杯递给我。', '我把水杯递给妈妈。']);
  });

  it('allows multi-clause comma sentences (P3/P4) without false-positive reversion', async function() {
    const f3 = fixture('唔好开空调，我没带外套。\n我的意思是：唔好开空调，我没带外套。');
    const r3 = await f3.ai.generateSentenceCandidates({
      pictogramLabels: ['唔好', '开空调', '我', '没', '带外套'],
      context: { scene: 'hospital' }
    });
    assert.equal(r3.guardStatus, undefined);
    assert.deepEqual(r3.candidates, ['唔好开空调，我没带外套。', '我的意思是：唔好开空调，我没带外套。']);

    const f4 = fixture('我吃降压药1片，不加量。');
    const r4 = await f4.ai.generateSentenceCandidates({
      pictogramLabels: ['我', '吃', '降压药', '1片', '不', '加量'],
      context: { scene: 'home' }
    });
    assert.equal(r4.guardStatus, undefined);
    assert.deepEqual(r4.candidates, ['我吃降压药1片，不加量。']);
  });

  it('ranks the confirmed allowance by model indices without losing an omitted alternative', async function() {
    const f = fixture('2。');
    const result = await f.ai.generateSentenceCandidates({
      pictogramLabels: ['我', '水'], candidateMode: 'clarification',
      candidateCount: 2, context: { recentSentences: ['你要我把什么递给你？'] }
    });
    assert.deepEqual(result.candidates, ['请把水递给我。', '我想喝水。']);
    assert.equal(f.calls[0].body.temperature, 0);
    assert.deepEqual(JSON.parse(f.calls[0].body.messages[1].content).recentSentences, ['你要我把什么递给你？']);
    assert.equal(f.usage.length, 1);
  });

  it('keeps the online provider idle when the cards already have one clear reading', async function() {
    const f = fixture('我需要我的耳机。');
    await assert.rejects(f.ai.generateSentenceCandidates({
      pictogramLabels: ['我', '需要', '我的', '耳机'], candidateMode: 'clarification'
    }), error => error.code === 'AI_SENTENCE_NO_CLARIFICATIONS' && error.status === 422);
    assert.equal(f.calls.length, 0);
  });

  it('supports empty-context single-sentence clarification without charging the provider', async function() {
    const f = fixture('2 1');
    const result = await f.ai.generateSentenceCandidates({
      pictogramLabels: ['我', '水'],
      candidateMode: 'clarification',
      context: { recentSentences: [] }
    });
    assert.deepEqual(result.candidates, ['我想喝水。', '请把水递给我。']);
    assert.equal(result.contextMode, 'single-sentence');
    assert.equal(result.isOfflineFallback, true);
    assert.equal(result.requiresConfirmation, true);
    assert.equal(result.sourceStored, false);
    assert(Array.isArray(result.clarificationQuestions) && result.clarificationQuestions.length >= 2);
    assert.deepEqual([f.calls.length, f.starts.length, f.usage.length], [0, 0, 0]);
  });

  it('keeps unclear or unrelated non-empty context out of the provider and usage hooks', async function() {
    const f = fixture('2 1');
    for (const recentSentences of [['你中午吃什么？'], ['你要我把钥匙递给你吗？'], ['可能是你要的水，还没核对。']]) {
      await assert.rejects(f.ai.generateSentenceCandidates({
        pictogramLabels: ['我', '水'], candidateMode: 'clarification', context: { recentSentences }
      }), error => error.code === 'AI_SENTENCE_CONTEXT_INSUFFICIENT' && error.status === 422);
    }
    assert.deepEqual([f.calls.length, f.starts.length, f.usage.length], [0, 0, 0]);
  });

  it('rejects new actions, time and duplicate frames for a clarification', async function() {
    const f = fixture('我现在要买耳机。\n我的意思是：我耳机。');
    await assert.rejects(f.ai.generateSentenceCandidates({
      pictogramLabels: ['我', '耳机'], candidateMode: 'clarification',
      context: { recentSentences: ['桌上的耳机是你的吗？'] }
    }), error => error.code === 'AI_SENTENCE_MEANING_MISMATCH');
    assert.equal(f.usage.length, 1);
  });

  it('does not hide unsupported trailing content by truncating the response to 120 characters', async function() {
    const labels = Array(5).fill('水'.repeat(24));
    const f = fixture(labels.join('') + '现在很痛。');
    await assert.rejects(f.ai.generateSentenceCandidates({ pictogramLabels: labels }),
      error => error.code === 'AI_SENTENCE_INCOMPLETE_RESPONSE');
    assert.equal(f.calls.length, 1); assert.equal(f.usage.length, 1);
  });

  it('keeps anonymous people, order and repeated mentions while screening the provider output', async function() {
    const f = fixture('⟦P2⟧叫⟦P1⟧找⟦P1⟧。\n⟦P1⟧叫⟦P2⟧找⟦P1⟧。\n⟦P1⟧叫⟦P2⟧找他。');
    const result = await f.ai.generateSentenceCandidates({ pictogramLabels: ['⟦P1⟧', '叫', '⟦P2⟧', '找', '⟦P1⟧'] });
    assert.deepEqual(result.candidates, ['⟦P1⟧叫⟦P2⟧找⟦P1⟧。', '⟦P1⟧叫⟦P2⟧找⟦P1⟧']);
    assert.equal(result.guardStatus, 'blocked_reverted');
    assert(result.violations.includes('PERSON_ROLE_CHANGED'));
    assert.equal(f.usage.length, 1);
  });

  it('does not allow scene or prior feedback to add time or degree', async function() {
    const f = fixture('我现在很痛。\n我痛。');
    const result = await f.ai.generateSentenceCandidates({ pictogramLabels: ['我', '痛'],
      context: { scene: 'hospital', recentSentences: ['现在很痛'], candidateFeedback: [{ sentence: '我好痛', feedback: 'up' }] } });
    assert.deepEqual(result.candidates, ['我痛。']);
  });

  it('uses the vendored shared contract for negation, quantity and ordered roles', function() {
    assert.deepEqual(filterFaithfulExpressionCandidates(['我', '今晚', '不', '回家', '吃饭'],
      ['我今晚回家不吃饭。', '我不回家吃饭。', '我今晚不回家吃饭。']), ['我今晚不回家吃饭。']);
    assert.deepEqual(filterFaithfulExpressionCandidates(['请', '给', '我', '两杯', '水'],
      ['请给我水。', '请给我一杯水。', '请给我两杯水。']), ['请给我两杯水。']);
  });
});
