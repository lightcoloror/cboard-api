'use strict';

const assert = require('assert').strict;
const { createCommunicationAi } = require('../../api/helpers/communicationAi');
const { guardHighRiskSpans } = require('../../api/helpers/highRiskSpanGuard');

const fakeAi = content => createCommunicationAi({
  client: { chat: { completions: { create: async () => ({ choices: [{ message: { content } }] }) } } }
});

describe('High-risk expression spans', () => {
  const cases = [
    ['唔好飲水', '喝水', 'NEGATION_SCOPE_CHANGED'],
    ['我喝水', '我不喝水', 'NEGATION_SCOPE_CHANGED'],
    ['不喝水，喝茶', '喝水，不喝茶', 'NEGATION_SCOPE_CHANGED'],
    ['不要不喝水', '不要喝水', 'NEGATION_SCOPE_CHANGED'],
    ['服用阿司匹林半片', '服用布洛芬半片', 'MEDICATION_SPAN_CHANGED'],
    ['注射胰岛素5毫升', '注射胰岛素5mg', 'QUANTITY_OR_UNIT_CHANGED'],
    ['我想要两杯水', '我想要三杯水', 'QUANTITY_OR_UNIT_CHANGED'],
    ['半小时后见', '半天后见', 'QUANTITY_OR_UNIT_CHANGED'],
    ['两杯水和三杯茶', '两杯茶和三杯水', 'QUANTITY_OR_UNIT_CHANGED'],
    ['下午三点见', '下午见', 'QUANTITY_OR_UNIT_CHANGED']
  ];
  for (const [sourceText, candidateText, violation] of cases) {
    it('blocks ' + violation + ' for ' + sourceText, async () => {
      const result = guardHighRiskSpans(sourceText, candidateText);
      assert.equal(result.passed, false);
      assert.equal(result.guardStatus, 'blocked_reverted');
      assert.equal(result.safeText, sourceText);
      assert(result.violations.includes(violation));

      const ai = fakeAi(JSON.stringify({ normalizedText: candidateText }));
      const dialect = await ai.normalizeDialectText({ text: ' ' + sourceText + ' ', dialect: 'cantonese' });
      assert.equal(dialect.normalizedText, sourceText);
      assert.equal(dialect.guardStatus, 'blocked_reverted');
      assert(dialect.violations.includes(violation));
    });
  }

  it('protects English negation and Chinese stop words', () => {
    for (const word of ['not', 'no', "don't", 'don’t', 'never']) {
      assert(guardHighRiskSpans(word + ' call', 'call').violations.includes('NEGATION_SCOPE_CHANGED'));
    }
    for (const word of ['停止', '禁止', '拒绝', '免', '非', '否', '咪']) {
      assert(guardHighRiskSpans(word + '进食', '进食').violations.includes('NEGATION_SCOPE_CHANGED'));
    }
    assert.equal(guardHighRiskSpans('note the noise', 'notice the sound').passed, true);
  });

  it('matches a cleaned dialect source before deciding whether to revert', async () => {
    const ai = fakeAi('{"normalizedText":"不要喝水"}');
    const result = await ai.normalizeDialectText({ text: ' \u0000唔好飲水 ', dialect: 'cantonese' });
    assert.equal(result.normalizedText, '不要喝水');
    assert.equal(result.guardStatus, undefined);
  });

  it('allows supported Cantonese negation and quantity forms with the same scope', () => {
    assert.equal(guardHighRiskSpans('唔好飲兩杯水', '不要喝2杯水。').passed, true);
    assert.equal(guardHighRiskSpans('服药0.5毫升', '服药0.5ml。').passed, true);
  });

  it('returns the original expression and reason codes for a generated sentence', async () => {
    const ai = fakeAi('要喝三杯水。\n我的意思是：不要喝两杯水。');
    const result = await ai.generateSentenceCandidates({ pictogramLabels: ['不要', '喝', '两', '杯水'] });
    assert.deepEqual(result.candidates, ['我的意思是：不要喝两杯水。', '不要喝两杯水']);
    assert.equal(result.guardStatus, 'blocked_reverted');
    assert(result.violations.includes('NEGATION_SCOPE_CHANGED'));
    assert(result.violations.includes('QUANTITY_OR_UNIT_CHANGED'));
  });
});
