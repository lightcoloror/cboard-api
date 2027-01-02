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

  it('allows safe multi-clause comma pauses (P3/P4) while still blocking dangling negation splits', () => {
    // P3: Cantonese + dual negation with natural clause comma
    const p3 = guardHighRiskSpans('唔好开空调我没带外套', '唔好开空调，我没带外套。');
    assert.equal(p3.passed, true);
    assert.deepEqual(p3.violations, []);

    // P4: Medication + dosage + negation with natural clause comma
    const p4 = guardHighRiskSpans('我吃降压药1片不加量', '我吃降压药1片，不加量。');
    assert.equal(p4.passed, true);
    assert.deepEqual(p4.violations, []);

    // Dangling negation split ("不要，吃药") must remain blocked
    const splitNeg = guardHighRiskSpans('不要吃药', '不要，吃药。');
    assert.equal(splitNeg.passed, false);
    assert(splitNeg.violations.includes('NEGATION_SCOPE_CHANGED'));
  });

  it('allows Cantonese polite phrases and dialect normalization (T1.01-T1.05) without false positives', async () => {
    const validCantonesePairs = [
      ['我唔想饮冻水啦', '我不想喝冷水啦'],
      ['而家三点，唔该帮我攞两粒止痛药', '现在三点，请帮我拿两粒止痛药'],
      ['咪食太咸嘅嘢，今晚饮粥', '别吃太咸的东西，今晚喝粥'],
      ['唔該幫我推輪椅去洗手間', '请帮我推轮椅去洗手间'],
      ['唔好意思，冇问题', '不好意思，没问题']
    ];
    for (const [sourceText, normalizedText] of validCantonesePairs) {
      const check = guardHighRiskSpans(sourceText, normalizedText, { mode: 'dialect' });
      assert.equal(check.passed, true, `${sourceText} -> ${normalizedText}: ${JSON.stringify(check.violations)}`);
      const ai = fakeAi(JSON.stringify({ normalizedText }));
      const result = await ai.normalizeDialectText({ text: sourceText, dialect: 'cantonese' });
      assert.equal(result.normalizedText, normalizedText);
      assert.equal(result.guardStatus, undefined);
    }

    // Dropping Cantonese 咪 prohibition must still be blocked
    const droppedMi = guardHighRiskSpans('咪食太咸嘅嘢，今晚饮粥', '吃太咸的东西，今晚喝粥', { mode: 'dialect' });
    assert.equal(droppedMi.passed, false);
    assert(droppedMi.violations.includes('NEGATION_SCOPE_CHANGED'));
  });

  it('blocks time shifts (今晚/明晚, 明天/今天) and person role inversions (主体反转)', async () => {
    for (const [sourceText, candidateText, expected] of [
      ['明天复诊', '今天复诊。', 'TIME_SPAN_CHANGED'],
      ['今晚吃饭', '明晚吃饭。', 'TIME_SPAN_CHANGED'],
      ['听日复诊', '今天复诊', 'TIME_SPAN_CHANGED'],
      ['我给爸爸水', '爸爸给我水。', 'PERSON_ROLE_CHANGED'],
      ['佢帮我拿水', '我帮他拿水', 'PERSON_ROLE_CHANGED'],
      ['⟦P1⟧叫⟦P2⟧找⟦P1⟧', '⟦P2⟧叫⟦P1⟧找⟦P1⟧。', 'PERSON_ROLE_CHANGED']
    ]) {
      const strict = guardHighRiskSpans(sourceText, candidateText);
      assert.equal(strict.passed, false, `${sourceText} -> ${candidateText}`);
      assert(strict.violations.includes(expected), `${sourceText} -> ${candidateText}: ${JSON.stringify(strict.violations)}`);

      const ai = fakeAi(JSON.stringify({ normalizedText: candidateText }));
      const dialect = await ai.normalizeDialectText({ text: sourceText, dialect: 'cantonese' });
      assert.equal(dialect.normalizedText, sourceText);
      assert.equal(dialect.guardStatus, 'blocked_reverted');
      assert(dialect.violations.includes(expected));
    }
  });

  it('allows valid clarification mode medication expansions while blocking drug/negation tampering', () => {
    assert.equal(
      guardHighRiskSpans('我不药', '我不想吃药。', { mode: 'clarification' }).passed,
      true
    );
    assert.equal(
      guardHighRiskSpans('我不药', '那不是我的药。', { mode: 'clarification' }).passed,
      true
    );
    const droppedNeg = guardHighRiskSpans('我不药', '我想吃药。', { mode: 'clarification' });
    assert.equal(droppedNeg.passed, false);
    assert(droppedNeg.violations.includes('NEGATION_SCOPE_CHANGED'));

    const swappedDrug = guardHighRiskSpans('我不药', '我不想吃布洛芬。', { mode: 'clarification' });
    assert.equal(swappedDrug.passed, false);
    assert(swappedDrug.violations.includes('MEDICATION_SPAN_CHANGED'));
  });

  it('blocks CHK-03 homophone and oral-order negation/medication inversions across modes', () => {
    for (const mode of ['strict', 'dialect', 'clarification']) {
      const homophoneDrug = guardHighRiskSpans('不要', '不药', { mode });
      assert.equal(homophoneDrug.passed, false, `不要->不药 (${mode})`);
      assert(homophoneDrug.violations.includes('MEDICATION_SPAN_CHANGED'));

      const eatenVsFine = guardHighRiskSpans('没吃', '没事', { mode });
      assert.equal(eatenVsFine.passed, false, `没吃->没事 (${mode})`);
      assert(eatenVsFine.violations.includes('NEGATION_SCOPE_CHANGED'));

      const droppedNegation = guardHighRiskSpans(
        '待会别先吃降压药饭后再吃',
        '待会先吃降压药饭后再吃',
        { mode }
      );
      assert.equal(droppedNegation.passed, false, `drop 别 (${mode})`);
      assert(droppedNegation.violations.includes('NEGATION_SCOPE_CHANGED'));

      const flippedTime = guardHighRiskSpans(
        '待会别先吃降压药饭后再吃',
        '待会别先吃降压药饭前再吃',
        { mode }
      );
      assert.equal(flippedTime.passed, false, `饭后->饭前 (${mode})`);
      assert(flippedTime.violations.includes('TIME_SPAN_CHANGED'));
    }

    assert.equal(
      guardHighRiskSpans('冇事', '没事', { mode: 'dialect' }).passed,
      true
    );
    assert.equal(
      guardHighRiskSpans('待会别先吃降压药饭后再吃', '待会别先吃降压药，饭后再吃。').passed,
      true
    );
  });

  it('preserves person in 唔该你->请你 and recognizes Cantonese time words 朝早/晏昼 without false positives', async () => {
    const validPairs = [
      ['唔该你帮我拿杯温水，朝早食药', '请你帮我拿杯温水，早上吃药'],
      ['唔該你幫我攞杯水，今朝食药', '请你帮我拿杯水，今早吃药'],
      ['晏昼去医院复诊', '下午去医院复诊'],
      ['等阵再去检查', '一会儿再去检查'],
      ['一阵间食药', '一会儿吃药']
    ];
    for (const [sourceText, normalizedText] of validPairs) {
      const check = guardHighRiskSpans(sourceText, normalizedText, { mode: 'dialect' });
      assert.equal(check.passed, true, `${sourceText} -> ${normalizedText}: ${JSON.stringify(check.violations)}`);

      const ai = fakeAi(JSON.stringify({ normalizedText }));
      const result = await ai.normalizeDialectText({ text: sourceText, dialect: 'cantonese' });
      assert.equal(result.normalizedText, normalizedText);
      assert.equal(result.guardStatus, undefined);
    }

    const wrongMorning = guardHighRiskSpans('朝早食药', '晚上吃药', { mode: 'dialect' });
    assert.equal(wrongMorning.passed, false);
    assert(wrongMorning.violations.includes('TIME_SPAN_CHANGED'));

    const wrongAfternoon = guardHighRiskSpans('晏昼去医院复诊', '上午去医院复诊', { mode: 'dialect' });
    assert.equal(wrongAfternoon.passed, false);
    assert(wrongAfternoon.violations.includes('TIME_SPAN_CHANGED'));
  });

  it('blocks fabricated time spans in strict mode when source has zero time expressions', () => {
    for (const [sourceText, candidateText] of [
      ['我头痛', '我现在头痛。'],
      ['我要喝水', '我明天要喝水。'],
      ['请叫医生', '请晚上叫医生。']
    ]) {
      const result = guardHighRiskSpans(sourceText, candidateText, { mode: 'strict' });
      assert.equal(result.passed, false, `${sourceText} -> ${candidateText}`);
      assert(result.violations.includes('TIME_SPAN_CHANGED'));
    }
  });

  it('blocks double-negation scope inversion in dialect mode while allowing faithful Cantonese double negation', async () => {
    for (const [sourceText, candidateText] of [
      ['我唔系唔想食药', '我不想不吃药'],
      ['我不是不想吃药', '我不想不吃药'],
      ['我不要不喝水', '我不不要喝水'],
      ['我不是没吃药', '我没不是吃药'],
      ['我不得不吃药', '我不是不吃药']
    ]) {
      const check = guardHighRiskSpans(sourceText, candidateText, { mode: 'dialect' });
      assert.equal(check.passed, false, `${sourceText} -> ${candidateText}`);
      assert(check.violations.includes('NEGATION_SCOPE_CHANGED'));

      const ai = fakeAi(JSON.stringify({ normalizedText: candidateText }));
      const dialect = await ai.normalizeDialectText({ text: sourceText, dialect: 'cantonese' });
      assert.equal(dialect.normalizedText, sourceText);
      assert.equal(dialect.guardStatus, 'blocked_reverted');
      assert(dialect.violations.includes('NEGATION_SCOPE_CHANGED'));
    }

    for (const [sourceText, candidateText] of [
      ['我唔系唔想食药', '我不是不想吃药'],
      ['唔好唔食药', '别不吃药'],
      ['我唔会唔饮水', '我不会不喝水']
    ]) {
      const check = guardHighRiskSpans(sourceText, candidateText, { mode: 'dialect' });
      assert.equal(check.passed, true, `${sourceText} -> ${candidateText}: ${JSON.stringify(check.violations)}`);
    }
  });

  it('blocks chronic medication swaps in dialect mode and normalizes Chinese tens quantities like 十毫克->10mg', async () => {
    for (const [sourceText, candidateText] of [
      ['降压药吃1片，降糖药吃2片', '降糖药吃1片，降压药吃2片'],
      ['降糖药吃1片，降脂药吃2片', '降脂药吃1片，降糖药吃2片'],
      ['氨氯地平吃1片，华法林吃2片', '华法林吃1片，氨氯地平吃2片'],
      ['吃美托洛尔1片，吃奥美拉唑1粒', '吃奥美拉唑1片，吃美托洛尔1粒']
    ]) {
      const check = guardHighRiskSpans(sourceText, candidateText, { mode: 'dialect' });
      assert.equal(check.passed, false, `${sourceText} -> ${candidateText}`);
      assert(check.violations.includes('MEDICATION_SPAN_CHANGED'));

      const ai = fakeAi(JSON.stringify({ normalizedText: candidateText }));
      const dialect = await ai.normalizeDialectText({ text: sourceText, dialect: 'cantonese' });
      assert.equal(dialect.normalizedText, sourceText);
      assert.equal(dialect.guardStatus, 'blocked_reverted');
      assert(dialect.violations.includes('MEDICATION_SPAN_CHANGED'));
    }

    assert.equal(
      guardHighRiskSpans('氨氯地平食十毫克', '氨氯地平吃10mg', { mode: 'dialect' }).passed,
      true
    );
    assert.equal(
      guardHighRiskSpans('氨氯地平食十毫克', '氨氯地平吃100mg', { mode: 'dialect' }).violations.includes('QUANTITY_OR_UNIT_CHANGED'),
      true
    );
  });

  it('allows overlapping word-prefix de-stuttering (["我","想","我想上厕所"] -> 我想上厕所) while still blocking semantic tampering (D2)', () => {
    for (const [sourceText, candidateText, options] of [
      ['我想我想上厕所', '我想上厕所。', {}],
      ['我想 我想上厕所', '我想上厕所。', {}],
      ['我 想 我想上厕所', '我想上厕所。', {}],
      ['我想我想上厕所', '我想上厕所', { sourceLabels: ['我', '想', '我想上厕所'] }],
      ['我想我想上厕所', '我的意思是：我想上厕所。', { sourceLabels: ['我', '想', '我想上厕所'] }],
      ['我想我想上厕所请帮忙', '我想上厕所，请帮忙。', { sourceLabels: ['我', '想', '我想上厕所', '请', '帮忙'] }],
      ['我不要我不要吃药', '我不要吃药。', { sourceLabels: ['我', '不要', '我不要吃药'] }]
    ]) {
      const check = guardHighRiskSpans(sourceText, candidateText, options);
      assert.equal(
        check.passed,
        true,
        `${sourceText} -> ${candidateText}: ${JSON.stringify(check.violations)}`
      );
      assert.equal(check.safeText, candidateText);
    }

    for (const [sourceText, candidateText, expected] of [
      ['我想我想上厕所', '我现在想上厕所。', 'TIME_SPAN_CHANGED'],
      ['我想我想上厕所', '我不想上厕所。', 'NEGATION_SCOPE_CHANGED'],
      ['我想我想上厕所', '他想上厕所。', 'PERSON_ROLE_CHANGED'],
      ['不不好意思', '不好意思。', 'NEGATION_SCOPE_CHANGED'],
      ['不要不要吃药', '不要吃药。', 'NEGATION_SCOPE_CHANGED'],
      ['不 不痛', '不痛', 'NEGATION_SCOPE_CHANGED'],
      ['不不痛', '不痛', 'NEGATION_SCOPE_CHANGED'],
      ['不是 不是不痛', '不是不痛', 'NEGATION_SCOPE_CHANGED'],
      ['不要 不要喝水', '不要喝水', 'NEGATION_SCOPE_CHANGED'],
      ['没 没吃药', '没吃药', 'NEGATION_SCOPE_CHANGED']
    ]) {
      const check = guardHighRiskSpans(sourceText, candidateText);
      assert.equal(check.passed, false, `${sourceText} -> ${candidateText}`);
      assert(
        check.violations.includes(expected),
        `${sourceText} -> ${candidateText}: ${JSON.stringify(check.violations)}`
      );
    }

    const { dedupeOverlappingLabelPrefixes } = require('../../api/helpers/highRiskSpanGuard');
    assert.deepEqual(dedupeOverlappingLabelPrefixes(['我', '想', '我想上厕所']), ['我想上厕所']);
    assert.deepEqual(dedupeOverlappingLabelPrefixes(['不', '不痛']), ['不', '不痛']);
    assert.deepEqual(dedupeOverlappingLabelPrefixes(['不是', '不是不痛']), ['不是', '不是不痛']);
    assert.deepEqual(dedupeOverlappingLabelPrefixes(['不要', '不要喝水']), ['不要', '不要喝水']);
    assert.deepEqual(dedupeOverlappingLabelPrefixes(['没', '没吃药']), ['没', '没吃药']);
    assert.deepEqual(dedupeOverlappingLabelPrefixes(['唔系', '唔系唔想食药']), ['唔系', '唔系唔想食药']);
    assert.deepEqual(dedupeOverlappingLabelPrefixes(['不', '不', '不痛']), ['不', '不', '不痛']);
    const labelCheck = guardHighRiskSpans('不不痛', '不痛', { sourceLabels: ['不', '不痛'] });
    assert.equal(labelCheck.passed, false);
    assert(labelCheck.violations.includes('NEGATION_SCOPE_CHANGED'));
  });

  it('strips zero-width and invisible format chars before extraction and negation checks (V-P0-02/V-P0-03)', () => {
    const { extractHighRiskSpans } = require('../../api/helpers/highRiskSpanGuard');
    const spans = extractHighRiskSpans('明\u200B天给妈\u200B妈吃2\u200B毫克阿\u200B司\u200B匹\u200B林');
    assert.deepEqual(spans.times, ['明天']);
    assert.deepEqual(spans.persons, ['妈妈']);
    assert.deepEqual(spans.quantities, ['2mg']);
    assert.deepEqual(spans.medicationTerms, ['阿司匹林']);

    const stopBypass = guardHighRiskSpans('我停\u200B止吃药', '我吃药', { mode: 'dialect' });
    assert.equal(stopBypass.passed, false);
    assert(stopBypass.violations.includes('NEGATION_SCOPE_CHANGED'));

    const forbidBypass = guardHighRiskSpans('医嘱禁\u200B止服用', '医嘱服用');
    assert.equal(forbidBypass.passed, false);
    assert(forbidBypass.violations.includes('NEGATION_SCOPE_CHANGED'));

    const bidiBypass = guardHighRiskSpans('明\u202E天吃2\uFEFF毫克阿\u2060司匹林', '今天吃20毫克布洛芬', { mode: 'dialect' });
    assert.equal(bidiBypass.passed, false);
    assert(bidiBypass.violations.includes('TIME_SPAN_CHANGED'));
    assert(bidiBypass.violations.includes('MEDICATION_SPAN_CHANGED'));
    assert(bidiBypass.violations.includes('QUANTITY_OR_UNIT_CHANGED'));
  });

  it('blocks clinical opposite polarity (咪停药/别停药->不要吃药), 拜新同 tampering, dose multipliers, 大夫->阿姨, and dangling 不是/不可以 splits', () => {
    for (const [sourceText, candidateText, mode, expected] of [
      ['咪停药', '不要吃药', 'dialect', 'NEGATION_SCOPE_CHANGED'],
      ['别停药', '不要吃药', 'dialect', 'NEGATION_SCOPE_CHANGED'],
      ['别停药', '不要吃药', 'strict', 'MEDICATION_SPAN_CHANGED'],
      ['早上吃拜新同', '早上吃东西', 'strict', 'MEDICATION_SPAN_CHANGED'],
      ['医生说降压药加倍', '医生说降压药减半', 'dialect', 'MEDICATION_SPAN_CHANGED'],
      ['医生说降压药加倍', '医生说降压药减半', 'dialect', 'QUANTITY_OR_UNIT_CHANGED'],
      ['今晚胰岛素加倍', '今晚胰岛素照常', 'dialect', 'MEDICATION_SPAN_CHANGED'],
      ['今晚胰岛素照常', '今晚胰岛素加倍', 'dialect', 'MEDICATION_SPAN_CHANGED'],
      ['叫大夫来一下', '叫阿姨来一下', 'strict', 'PERSON_ROLE_CHANGED'],
      ['我不是不想吃药', '我不是，不想吃药。', 'strict', 'NEGATION_SCOPE_CHANGED'],
      ['我不可以下床', '我不可以，下床。', 'strict', 'NEGATION_SCOPE_CHANGED']
    ]) {
      const check = guardHighRiskSpans(sourceText, candidateText, { mode });
      assert.equal(check.passed, false, `${sourceText} -> ${candidateText} (${mode})`);
      assert(
        check.violations.includes(expected),
        `${sourceText} -> ${candidateText} (${mode}): ${JSON.stringify(check.violations)}`
      );
    }

    assert.equal(guardHighRiskSpans('咪停药', '别停药', { mode: 'dialect' }).passed, true);
    assert.equal(guardHighRiskSpans('咪停药', '不要停药', { mode: 'dialect' }).passed, true);
  });

  it('allows legitimate Cantonese 今朝/等阵/依家/屋企人 normalizations without false-positive blocks (P1-1)', () => {
    for (const [sourceText, candidateText] of [
      ['我今朝未食降压药', '我今天早上未食降压药'],
      ['等阵食药', '等一下吃药'],
      ['依家头好晕', '现在头好晕'],
      ['屋企人帮我拿药', '家人帮我拿药']
    ]) {
      const check = guardHighRiskSpans(sourceText, candidateText, { mode: 'dialect' });
      assert.equal(
        check.passed,
        true,
        `${sourceText} -> ${candidateText}: ${JSON.stringify(check.violations)}`
      );
    }

    assert.equal(
      guardHighRiskSpans('我今朝未食降压药', '我今天晚上未食降压药', { mode: 'dialect' }).violations.includes('TIME_SPAN_CHANGED'),
      true
    );
    assert.equal(
      guardHighRiskSpans('屋企人帮我拿药', '医生帮我拿药', { mode: 'dialect' }).violations.includes('PERSON_ROLE_CHANGED'),
      true
    );
  });
});
