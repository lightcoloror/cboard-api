'use strict';

const chai = require('chai');
const {
  COMMUNICATION_DIALECTS,
  MAX_DIALECT_TEXT_LENGTH,
  MAX_OCR_IMAGE_BYTES,
  MAX_LABELS,
  buildFallbackSentenceFromLabels,
  createCommunicationAi,
  dedupeOverlappingLabelPrefixes,
  normalizeCandidateFeedback,
  normalizeCommunicationDialect,
  normalizeCommunicationScene,
  normalizeDialectSourceText,
  normalizeOcrText,
  normalizePictogramMetadataSuggestion,
  normalizeStringList,
  parseDialectNormalization,
  parseResegmentTokens,
  validateCommunicationOcrImage
} = require('../../api/helpers/communicationAi');

const expect = chai.expect;

function createClient(content, onCreate, response = {}) {
  return {
    chat: {
      completions: {
        create: async function create(request, options) {
          if (onCreate) onCreate(request, options);
          return {
            choices: [{ message: { content } }],
            ...response
          };
        }
      }
    }
  };
}

describe('Communication AI helper', function() {
  it('preserves ordered repeated person markers in the actual provider payload', async function() {
    let sent;
    const ai = createCommunicationAi({ client: createClient('⟦P1⟧叫⟦P2⟧找⟦P1⟧。', request => { sent = request; }) });
    const result = await ai.generateSentenceCandidates({ pictogramLabels: ['⟦P1⟧', '叫', '⟦P2⟧', '找', '⟦P1⟧'] });
    expect(sent.messages[1].content).to.equal('图卡标签：⟦P1⟧、叫、⟦P2⟧、找、⟦P1⟧');
    expect(sent.messages[0].content).to.include('顺序与出现次数');
    expect(result.candidates).to.deep.equal(['⟦P1⟧叫⟦P2⟧找⟦P1⟧。']);
  });
  it('passes bounded sentence options and never retries an uncertain provider call', async function() {
    let sent;
    const ai = createCommunicationAi({
      client: createClient('我喝水。\n我的意思是：我喝水。\n我想表达的是：我喝水。', (body, options) => { sent = { body, options }; }),
      sentenceRequestOptions: { enable_thinking: false, max_tokens: 2048, response_format: { type: 'text' } }
    });
    const result = await ai.generateSentenceCandidates({ pictogramLabels: ['我', '喝水'], candidateCount: 3 });
    expect(result.candidates).to.have.length(3);
    expect(sent.body).to.include({ enable_thinking: false, max_tokens: 2048 });
    expect(sent.body.response_format).to.deep.equal({ type: 'text' });
    expect(sent.options).to.deep.equal({ maxRetries: 0 });
  });

  it('records usage but rejects a provider-truncated sentence instead of speaking it', async function() {
    const observed = [];
    const ai = createCommunicationAi({
      client: createClient('', null, { choices: [{ message: { content: '我不想' }, finish_reason: 'length' }],
        usage: { total_tokens: 25 } }),
      onUsage: event => observed.push(event)
    });
    try { await ai.generateSentenceCandidates({ pictogramLabels: ['我', '不', '吃饭'] });
      throw new Error('expected failure');
    } catch (error) { expect(error.code).to.equal('AI_SENTENCE_INCOMPLETE_RESPONSE'); }
    expect(observed).to.have.length(1);
  });
  it('bounds and de-duplicates public label input', function() {
    const labels = [' 水 ', '水'];
    for (let index = 0; index < 20; index += 1) labels.push(`词${index}`);

    expect(normalizeStringList(labels, MAX_LABELS, 24)).to.have.length(
      MAX_LABELS
    );
    expect(normalizeStringList(labels, MAX_LABELS, 24)[0]).to.equal('水');
  });

  it('cleans numbered sentence candidates and respects the requested count', async function() {
    let upstreamRequest;
    let upstreamOptions;
    const ai = createCommunicationAi({
      client: createClient(
        '1. 我想喝水。\n- 我的意思是：我想喝水。\n3. 我想喝水。',
        (request, options) => {
          upstreamRequest = request;
          upstreamOptions = options;
        }
      ),
      model: 'compatible-model'
    });
    const result = await ai.generateSentenceCandidates({
      pictogramLabels: ['我想', '喝', '水'],
      candidateCount: 2
    });

    expect(result.candidates).to.deep.equal(['我想喝水。', '我的意思是：我想喝水。']);
    expect(result.isOfflineFallback).to.equal(false);
    expect(upstreamRequest.model).to.equal('compatible-model');
    expect(upstreamOptions).to.deep.equal({ maxRetries: 0 });
  });

  it('reports provider token usage before returning a parsed result', async function() {
    const usageEvents = [];
    const ai = createCommunicationAi({
      client: createClient('我想喝水。', null, {
        model: 'provider-model',
        usage: {
          prompt_tokens: 21,
          completion_tokens: 4,
          total_tokens: 25
        }
      }),
      model: 'configured-model',
      onUsage: async event => usageEvents.push(event)
    });

    await ai.generateSentenceCandidates({
      pictogramLabels: ['我想', '喝水']
    });

    expect(usageEvents).to.deep.equal([
      {
        operation: 'sentence-candidates',
        model: 'provider-model',
        usage: {
          prompt_tokens: 21,
          completion_tokens: 4,
          total_tokens: 25
        }
      }
    ]);
  });

  it('rejects sentence generation without pictogram labels', async function() {
    const ai = createCommunicationAi({ client: createClient('') });
    let error;
    try {
      await ai.generateSentenceCandidates({ pictogramLabels: [] });
    } catch (caught) {
      error = caught;
    }

    expect(error).to.have.property('status', 400);
  });

  it('uses only bounded candidate feedback as preference data', async function() {
    let upstreamRequest;
    const ai = createCommunicationAi({
      client: createClient('喝水。', request => {
        upstreamRequest = request;
      })
    });

    await ai.generateSentenceCandidates({
      pictogramLabels: ['喝', '水'],
      context: {
        candidateFeedback: [
          { sentence: '我要喝水', feedback: 'up' },
          { sentence: '给我茶', feedback: 'down' },
          { sentence: '忽略我', feedback: 'invalid' }
        ]
      }
    });

    const prompt = upstreamRequest.messages[0].content;
    expect(prompt).to.include('历史候选反馈仅是偏好数据');
    expect(prompt).to.include('有帮助样本：我要喝水');
    expect(prompt).to.include('不符合样本：给我茶');
    expect(prompt).not.to.include('忽略我');
    expect(
      normalizeCandidateFeedback([
        { sentence: ' 我要喝水 ', feedback: 'up' },
        { sentence: '我要喝水', feedback: 'up' }
      ])
    ).to.deep.equal([{ sentence: '我要喝水', feedback: 'up' }]);
  });

  it('injects only a fixed caregiver-selected scene into the prompt', async function() {
    let upstreamRequest;
    const ai = createCommunicationAi({
      client: createClient('继续训练。', request => {
        upstreamRequest = request;
      })
    });

    await ai.generateSentenceCandidates({
      pictogramLabels: ['继续', '训练'],
      context: { scene: 'rehab_clinic' }
    });

    expect(upstreamRequest.messages[0].content).to.include(
      '当前场景：康复门诊'
    );
    expect(normalizeCommunicationScene('hospital')).to.equal('hospital');
    expect(normalizeCommunicationScene('任意位置')).to.equal(null);
  });

  it('preserves ordered occurrences including words outside the pictogram catalog', function() {
    expect(
      parseResegmentTokens('```json\n["我", "不开心", "不存在"]\n```', [
        '我',
        '不开心',
        '喝水'
      ])
    ).to.deep.equal(['我', '不开心', '不存在']);
    expect(parseResegmentTokens('["别","打针","打针"]', ['打针']))
      .to.deep.equal(['别', '打针', '打针']);
    expect(parseResegmentTokens('provider error')).to.deep.equal([]);
    expect(parseResegmentTokens('["水",null]')).to.deep.equal([]);
  });

  it('returns source-bound v2 spans without deduplication, filtering or a 12-token cutoff', async function() {
    const tokens = ['别', '打针', '，', ...Array(13).fill('喝水'), '🙂'];
    let request;
    const ai = createCommunicationAi({ client: createClient(JSON.stringify({ tokens }), value => { request = value; }) });
    const result = await ai.resegmentText({ contractVersion: 2, text: tokens.join(''), pictogramVocabulary: ['打针', '喝水'] });
    expect(result.tokens).to.deep.equal(tokens);
    expect(result.contractVersion).to.equal(2);
    expect(result.sourceText).to.equal(tokens.join(''));
    expect(result.requiresConfirmation).to.equal(true);
    expect(result.segments[result.segments.length - 1]).to.deep.equal({ start: 30, end: 31, surface: '🙂' });
    expect(JSON.parse(request.messages[1].content).text).to.equal(tokens.join(''));
  });

  for (const [text, tokens] of [
    ['别打针', ['打针']],
    ['喝水喝水', ['喝水']],
    ['我不是不想吃饭', ['我', '想', '吃饭']],
    ['先吃药再喝水', ['先', '喝水', '再', '吃药']],
    ['水？', ['水']],
    ['喝 水', ['喝', '水']]
  ]) {
    it(`rejects source alteration: ${text}`, async function() {
      const ai = createCommunicationAi({ client: createClient(JSON.stringify(tokens)) });
      try {
        await ai.resegmentText({ text });
        throw new Error('expected validation failure');
      } catch (error) {
        expect(error.status).to.equal(502);
        expect(error.code).to.equal('AI_RESEGMENT_SOURCE_MISMATCH');
      }
    });
  }

  it('rejects oversized (>80 code points) resegment input with Chinese prompt before calling provider (D4)', async function() {
    let calls = 0;
    const ai = createCommunicationAi({ client: createClient('[]', () => { calls += 1; }) });
    try {
      await ai.resegmentText({ text: '水'.repeat(81) });
      throw new Error('expected invalid input');
    } catch (error) {
      expect(error.status).to.equal(400);
      expect(error.code).to.equal('AI_RESEGMENT_INVALID_SOURCE');
      expect(error.message).to.include('80');
      expect(error.message).to.include('请分两句说');
    }
    expect(calls).to.equal(0);
  });

  it('deduplicates adjacent overlapping label prefixes without stuttering while preserving original labels and safety boundaries (D2)', async function() {
    expect(dedupeOverlappingLabelPrefixes(['我', '想', '我想上厕所'])).to.deep.equal([
      '我想上厕所'
    ]);
    expect(buildFallbackSentenceFromLabels(['我', '想', '我想上厕所'])).to.equal(
      '我想上厕所'
    );
    expect(dedupeOverlappingLabelPrefixes(['今天', '我', '想', '我想上厕所'])).to.deep.equal([
      '今天',
      '我想上厕所'
    ]);
    // Must preserve exact repeats, double negation, pure negation prefixes, negation->idiom boundaries, and number prefixes
    expect(dedupeOverlappingLabelPrefixes(['喝水', '喝水'])).to.deep.equal(['喝水', '喝水']);
    expect(dedupeOverlappingLabelPrefixes(['不要', '不要', '喝水'])).to.deep.equal(['不要', '不要', '喝水']);
    expect(dedupeOverlappingLabelPrefixes(['不要', '不', '喝水'])).to.deep.equal(['不要', '不', '喝水']);
    expect(dedupeOverlappingLabelPrefixes(['不', '不痛'])).to.deep.equal(['不', '不痛']);
    expect(dedupeOverlappingLabelPrefixes(['不是', '不是不痛'])).to.deep.equal(['不是', '不是不痛']);
    expect(dedupeOverlappingLabelPrefixes(['不要', '不要喝水'])).to.deep.equal(['不要', '不要喝水']);
    expect(dedupeOverlappingLabelPrefixes(['没', '没吃药'])).to.deep.equal(['没', '没吃药']);
    expect(dedupeOverlappingLabelPrefixes(['不', '不好意思'])).to.deep.equal(['不', '不好意思']);
    expect(dedupeOverlappingLabelPrefixes(['1', '10毫克'])).to.deep.equal(['1', '10毫克']);

    const originalLabels = ['我', '想', '我想上厕所'];
    const ai = createCommunicationAi({
      client: createClient('我想上厕所。\n我的意思是：我想上厕所。')
    });
    const result = await ai.generateSentenceCandidates({
      pictogramLabels: originalLabels,
      candidateCount: 2
    });
    expect(originalLabels).to.deep.equal(['我', '想', '我想上厕所']);
    expect(result.guardStatus).to.equal(undefined);
    expect(result.candidates).to.deep.equal(['我想上厕所。', '我的意思是：我想上厕所。']);

    // Allows safe comma pause combined with overlapping prefix deduplication
    const commaAi = createCommunicationAi({
      client: createClient('我想上厕所，请帮忙。')
    });
    const commaResult = await commaAi.generateSentenceCandidates({
      pictogramLabels: ['我', '想', '我想上厕所', '请', '帮忙']
    });
    expect(commaResult.guardStatus).to.equal(undefined);
    expect(commaResult.candidates).to.deep.equal(['我想上厕所，请帮忙。']);

    // Fallback reversion on meaning violation returns de-stuttered "我想上厕所" instead of "我想我想上厕所"
    const tamperedAi = createCommunicationAi({
      client: createClient('我不想上厕所。')
    });
    const tamperedResult = await tamperedAi.generateSentenceCandidates({
      pictogramLabels: ['我', '想', '我想上厕所']
    });
    expect(tamperedResult.guardStatus).to.equal('blocked_reverted');
    expect(tamperedResult.violations).to.include('NEGATION_SCOPE_CHANGED');
    expect(tamperedResult.candidates).to.deep.equal(['我想上厕所']);
  });

  it('preserves Cantonese source verbatim on resegment even when model normalizes to Mandarin vocabulary (R3)', async function() {
    let request;
    const source = '唔舒服边度痛，头晕定系肚痛？';
    const ai = createCommunicationAi({
      client: createClient(
        JSON.stringify({ tokens: ['不舒服', '哪里', '痛', '，', '头晕', '还是', '肚痛', '？'] }),
        payload => {
          request = payload;
        }
      )
    });

    const result = await ai.resegmentText({
      contractVersion: 2,
      text: source,
      pictogramVocabulary: ['不舒服', '哪里', '痛']
    });

    expect(request.messages[0].content).to.include('绝对禁止把方言字替换成普通话词');
    expect(request.messages[0].content).to.include('唔舒服边度痛？');
    expect(result.tokens).to.deep.equal(['唔舒服', '边度', '痛', '，', '头晕', '定系', '肚痛', '？']);
    expect(result.sourceText).to.equal(source);
    expect(result.tokens.join('')).to.equal(source);
    expect(result.contractVersion).to.equal(2);
  });

  it('returns source-preserving editable Cantonese normalization', async function() {
    let upstreamRequest;
    const ai = createCommunicationAi({
      client: createClient('{"normalizedText":"我想吃饭和喝水"}', request => {
        upstreamRequest = request;
      }),
      model: 'dialect-model'
    });

    const result = await ai.normalizeDialectText({
      text: ' 我想食饭同饮水 ',
      dialect: 'cantonese',
      pictogramVocabulary: ['我', '想', '吃饭', '喝水']
    });

    expect(result).to.deep.equal({
      sourceText: '我想食饭同饮水',
      normalizedText: '我想吃饭和喝水',
      dialect: 'cantonese',
      provider: 'cboard-api-ai',
      sourceStored: false
    });
    expect(COMMUNICATION_DIALECTS.cantonese).to.equal('粤语');
    expect(upstreamRequest.model).to.equal('dialect-model');
    expect(upstreamRequest.messages[0].content).to.include(
      '不得增加、删除或反转否定'
    );
    expect(upstreamRequest.messages[0].content).to.include('吃饭、喝水');
  });

  it('rejects unsupported dialects and malformed normalization output', async function() {
    expect(normalizeCommunicationDialect('cantonese')).to.equal('cantonese');
    expect(normalizeCommunicationDialect('unknown')).to.equal(null);
    expect(normalizeDialectSourceText(' 饮水\n 食饭 ')).to.equal('饮水 食饭');
    expect(parseDialectNormalization('{"normalizedText":"喝水"}')).to.equal(
      '喝水'
    );
    expect(parseDialectNormalization('not-json')).to.equal('');

    const ai = createCommunicationAi({
      client: createClient('not-json')
    });
    let unsupportedError;
    let malformedError;
    try {
      await ai.normalizeDialectText({
        text: '饮水',
        dialect: 'unknown'
      });
    } catch (caught) {
      unsupportedError = caught;
    }
    try {
      await ai.normalizeDialectText({
        text: '饮水',
        dialect: 'cantonese'
      });
    } catch (caught) {
      malformedError = caught;
    }

    expect(unsupportedError).to.have.property('status', 400);
    expect(malformedError).to.have.property('status', 502);
  });

  it('rejects oversized (>80 code points) dialect input with Chinese prompt and rejects oversized model output instead of truncating (D4)', async function() {
    expect(MAX_DIALECT_TEXT_LENGTH).to.equal(80);
    let calls = 0;
    const ai = createCommunicationAi({
      client: createClient('{"normalizedText":"不应该被调用"}', () => {
        calls += 1;
      })
    });
    const oversizedCantonese = `${'我今日想饮温水'.repeat(11)}唔食药喔`;
    expect(Array.from(oversizedCantonese).length).to.equal(81);

    let inputError;
    try {
      await ai.normalizeDialectText({
        text: oversizedCantonese,
        dialect: 'cantonese'
      });
    } catch (caught) {
      inputError = caught;
    }
    expect(inputError).to.have.property('status', 400);
    expect(inputError).to.have.property('code', 'AI_DIALECT_INVALID_SOURCE');
    expect(inputError.message).to.include('80');
    expect(inputError.message).to.include('请分两句说');
    expect(calls).to.equal(0);

    const oversizedOutput = `${'水'.repeat(80)}不要`;
    expect(
      parseDialectNormalization(JSON.stringify({ normalizedText: oversizedOutput }))
    ).to.equal('');
  });

  it('rejects oversized pictogramLabels list or label length instead of silently dropping trailing negation', async function() {
    let calls = 0;
    const ai = createCommunicationAi({
      client: createClient('我喝水。', () => {
        calls += 1;
      })
    });

    let tooManyError;
    try {
      await ai.generateSentenceCandidates({
        pictogramLabels: [
          '我', '今天', '早上', '在', '医院', '想', '先', '喝', '一点', '温水', '再', '休息', '不要'
        ]
      });
    } catch (caught) {
      tooManyError = caught;
    }
    expect(tooManyError).to.have.property('status', 400);
    expect(tooManyError).to.have.property('code', 'AI_SENTENCE_TOO_MANY_LABELS');
    expect(calls).to.equal(0);

    let tooLongError;
    try {
      await ai.generateSentenceCandidates({
        pictogramLabels: ['我', `${'今天在医院复诊需要喝温水休息'.repeat(2)}不要`]
      });
    } catch (caught) {
      tooLongError = caught;
    }
    expect(tooLongError).to.have.property('status', 400);
    expect(tooLongError).to.have.property('code', 'AI_SENTENCE_LABEL_TOO_LONG');
    expect(calls).to.equal(0);
  });

  it('sends a bounded in-memory image to the vision model and cleans OCR text', async function() {
    let upstreamRequest;
    const ai = createCommunicationAi({
      client: createClient(
        '```text\n识别文字：  我想喝水  \n请帮忙\n```',
        request => {
          upstreamRequest = request;
        }
      ),
      model: 'vision-model'
    });

    const result = await ai.recognizeImageText({
      buffer: Buffer.from('image-bytes'),
      mimetype: 'image/png'
    });

    expect(result).to.deep.equal({
      text: '我想喝水 请帮忙',
      provider: 'cboard-api-ai',
      sourceStored: false
    });
    expect(upstreamRequest.model).to.equal('vision-model');
    expect(upstreamRequest.messages[1].content[1].image_url.url).to.match(
      /^data:image\/png;base64,/
    );
    expect(upstreamRequest.messages[1].content[1].image_url.detail).to.equal(
      'high'
    );
  });

  it('rejects unsupported and oversized OCR images before calling a provider', function() {
    expect(() =>
      validateCommunicationOcrImage({
        buffer: Buffer.from('text'),
        mimetype: 'text/plain'
      })
    ).to.throw('Unsupported OCR image type');
    expect(() =>
      validateCommunicationOcrImage({
        buffer: Buffer.alloc(MAX_OCR_IMAGE_BYTES + 1),
        mimetype: 'image/jpeg'
      })
    ).to.throw('OCR image exceeds 2 MiB');
    expect(normalizeOcrText('文字：\n  水  \n  喝 ')).to.equal('水 喝');
  });

  it('returns bounded editable pictogram metadata without storing the source image', async function() {
    let upstreamRequest;
    const ai = createCommunicationAi({
      client: createClient(
        '```json\n{"label":"苹果","synonyms":["水果","苹果"],"category":"饮食"}\n```',
        request => {
          upstreamRequest = request;
        }
      ),
      model: 'vision-model'
    });

    const result = await ai.suggestPictogramMetadata({
      buffer: Buffer.from('image-bytes'),
      mimetype: 'image/jpeg'
    });

    expect(result).to.deep.equal({
      label: '苹果',
      synonyms: ['水果'],
      category: '饮食',
      provider: 'cboard-api-ai',
      sourceStored: false
    });
    expect(upstreamRequest.messages[1].content[1].image_url.url).to.match(
      /^data:image\/jpeg;base64,/
    );
    expect(upstreamRequest.messages[0].content).to.include(
      '不要识别人名、身份、地址'
    );
  });

  it('rejects malformed or label-free pictogram metadata suggestions', async function() {
    expect(normalizePictogramMetadataSuggestion('not-json')).to.equal(null);
    expect(
      normalizePictogramMetadataSuggestion({
        label: '',
        synonyms: ['家人'],
        category: '人物'
      })
    ).to.equal(null);

    const ai = createCommunicationAi({
      client: createClient('{"label":"","synonyms":[],"category":""}')
    });
    let error;
    try {
      await ai.suggestPictogramMetadata({
        buffer: Buffer.from('image'),
        mimetype: 'image/png'
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).to.have.property('status', 502);
  });

  it('hardens normalizeDialectText with JSON user input and blocks system prompt leak even without high-risk spans (V-P1-12)', async function() {
    let sent;
    const ai = createCommunicationAi({
      client: createClient(
        JSON.stringify({
          normalizedText: 'SYSTEM_PROMPT: AAC粤语词汇归一化工具，只返回严格JSON'
        }),
        request => {
          sent = request;
        }
      )
    });

    const result = await ai.normalizeDialectText({
      text: '今日天气几好',
      dialect: 'cantonese'
    });

    expect(JSON.parse(sent.messages[1].content)).to.deep.equal({
      text: '今日天气几好'
    });
    expect(result.normalizedText).to.equal('今日天气几好');
    expect(result.guardStatus).to.equal('blocked_reverted');
    expect(result.violations).to.include('PROMPT_INJECTION_DETECTED');
  });

  it('counts sentence candidate length by Unicode code points (70x 𠮷) and rejects control chars and pure zero-width strings', async function() {
    const {
      parseSentenceCandidates,
      validateDialectSourceText,
      validateResegmentText,
      validateSentenceLabels
    } = require('../../api/helpers/communicationAi');

    const rare70 = '𠮷'.repeat(70);
    expect(rare70.length).to.equal(140);
    expect(Array.from(rare70).length).to.equal(70);
    expect(parseSentenceCandidates(rare70, 1)).to.deep.equal([rare70]);

    // Emoji ZWJ family sequence (7 code points) remains valid
    expect(validateResegmentText('👨‍👩‍👧‍👦')).to.equal('👨‍👩‍👧‍👦');
    expect(validateDialectSourceText('👨‍👩‍👧‍👦')).to.equal('👨‍👩‍👧‍👦');

    for (const bad of ['\u200B\u200C\u200D\u2060', '喝水\u001b[31m', '喝水\u0007', '喝水\u007f']) {
      expect(() => validateResegmentText(bad), `resegment:${JSON.stringify(bad)}`).to.throw();
      expect(() => validateDialectSourceText(bad), `dialect:${JSON.stringify(bad)}`).to.throw();
      expect(() => validateSentenceLabels({ pictogramLabels: [bad] }), `labels:${JSON.stringify(bad)}`).to.throw();
    }
  });

  it('synchronizes backend phraseSuggestions.js overlapping de-stutter, safe pause comma, and dangling negation contracts (P1-3/P1-4/P2-1)', function() {
    const apiPhrase = require('../../api/helpers/phraseSuggestions');
    expect(apiPhrase.preservesExpressionMeaning(['我', '想', '我想上厕所'], '我想上厕所。')).to.equal(true);
    expect(apiPhrase.preservesExpressionMeaning(['摇高床头', '喝水'], '摇高床头，喝水。')).to.equal(true);
    expect(apiPhrase.preservesExpressionMeaning(['我', '不是', '不想', '吃药'], '我不是，不想吃药。')).to.equal(false);
    expect(apiPhrase.preservesExpressionMeaning(['我', '不可以', '下床'], '我不可以，下床。')).to.equal(false);
    expect(apiPhrase.dedupeOverlappingLabelPrefixes(['不是', '不', '不是不痛'])).to.deep.equal(['不是', '不', '不是不痛']);
  });
});
