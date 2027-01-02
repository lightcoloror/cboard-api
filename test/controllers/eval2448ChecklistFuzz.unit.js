'use strict';

const assert = require('assert').strict;
const {
  normalizeClientErrorReport,
  sanitizeRoute,
  sanitizeSensitiveText
} = require('../../api/helpers/clientErrors');
const {
  extractHighRiskSpans,
  guardHighRiskSpans
} = require('../../api/helpers/highRiskSpanGuard');

describe('Eval-2448 CheckList, privacy fuzz, and ASR regression gate', () => {
  describe('P0-3 / P0-4 privacy redaction in clientErrors', () => {
    it('redacts parenthesized and unlabeled English person names while preserving technical phrases (P0-3)', () => {
      const cases = [
        [
          'Error for 患者陈明 (Leo Li), patient: Leo Li failed',
          ['Leo Li', 'Leo', 'Li', '陈明'],
          ['Error for', 'failed']
        ],
        [
          '家属郑桂兰(Chloe Doe)要求修改降压药提醒',
          ['Chloe Doe', 'Chloe', 'Doe', '郑桂兰'],
          ['[redacted-name]']
        ],
        [
          'Error for 患者吴文博 (John Wong), patient: John Wong failed',
          ['John Wong', 'John', 'Wong', '吴文博'],
          ['Error for', 'failed']
        ],
        [
          '家属孙淑芬（Emily Li）提交反馈',
          ['Emily Li', 'Emily', 'Li', '孙淑芬'],
          ['[redacted-name]']
        ],
        [
          'Error for 患者陈明 (Leo) failed',
          ['Leo', '陈明'],
          ['Error for', 'failed']
        ]
      ];

      for (const [input, forbidden, expected] of cases) {
        const out = sanitizeSensitiveText(input);
        for (const token of forbidden) {
          assert.equal(out.includes(token), false, `${input} leaked ${token} in ${out}`);
        }
        for (const keep of expected) {
          assert.equal(out.includes(keep), true, `${input} unexpectedly dropped ${keep} in ${out}`);
        }
      }

      const techMsg = 'Network Error: Service Worker Request Timeout (Rate Limit)';
      assert.equal(sanitizeSensitiveText(techMsg), techMsg);
    });

    it('strips query strings and percent-encoded CJK hashes from embedded relative routes (P0-4)', () => {
      const relRouteMsg =
        'Route crash /receiver/session?tel=188-1778-8847&uid=pat2751#%E9%83%91%E4%BC%9F';
      const out = sanitizeSensitiveText(relRouteMsg);
      assert.equal(out, 'Route crash /receiver/session');
      for (const leak of ['188-1778-8847', 'pat2751', '%E9%83%91%E4%BC%9F']) {
        assert.equal(out.includes(leak), false, `leaked ${leak}`);
      }

      const encodedSegMsg =
        'Crash at /board/%E5%BC%A0%E4%B8%89?note=%E6%88%91#%E6%9D%8E%E5%9B%9B';
      assert.equal(sanitizeSensitiveText(encodedSegMsg), 'Crash at /board/[redacted]');

      const weappRelMsg =
        'Miniapp pages/receiver/index?uid=pat8812#%E7%8E%8B%E4%BC%9F failed';
      assert.equal(sanitizeSensitiveText(weappRelMsg), 'Miniapp pages/receiver/index failed');

      const report = normalizeClientErrorReport({
        channel: 'web',
        appVersion: '1.3.1',
        route: '/receiver/session?uid=pat2751#%E9%83%91%E4%BC%9F',
        errorName: 'RouteError',
        message: relRouteMsg
      });
      assert.equal(report.route, '/receiver/session');
      assert.equal(report.message, 'Route crash /receiver/session');
    });

    it('redacts segmented 18-digit/15-digit legacy Chinese IDs and ward/bed numbers', () => {
      const idCases = [
        ['家属登记证件 510107 19860519 525X 需要脱敏', ['510107', '19860519', '525X']],
        ['idCard=440305-19720411-690X failed in board sync', ['440305', '19720411', '690X']],
        ['id=440305 1972 0411 690x sync error', ['440305', '1972', '0411', '690x']],
        ['oldId=310104821215641 legacy care archive import error', ['310104821215641']],
        ['oldId=310104-821215-641 legacy import error', ['310104', '821215', '641']],
        ['oldId=310104 821215 641 legacy import error', ['310104', '821215', '641']]
      ];
      for (const [input, forbidden] of idCases) {
        const out = sanitizeSensitiveText(input);
        assert.equal(out.includes('[redacted-id]'), true, `${input} => ${out}`);
        for (const token of forbidden) {
          assert.equal(out.includes(token), false, `${input} leaked ${token} in ${out}`);
        }
      }

      const wardCases = [
        ['爷爷在302床需要协助', ['302']],
        ['A302床 sync error', ['A302', '302']],
        ['508病房 timeout', ['508']],
        ['床号: 12病床 error', ['12']],
        ['ward: 3B bed 302 crash', ['3B', '302']]
      ];
      for (const [input, forbidden] of wardCases) {
        const out = sanitizeSensitiveText(input);
        assert.equal(out.includes('[redacted-ward]'), true, `${input} => ${out}`);
        for (const token of forbidden) {
          assert.equal(out.includes(token), false, `${input} leaked ${token} in ${out}`);
        }
      }

      assert.equal(
        sanitizeRoute('/ward/302床/510107-19860519-525X'),
        '/ward/[redacted]/[redacted]'
      );
    });
  });

  describe('INV metamorphic whitespace and formatting invariance (P2-1)', () => {
    it('folds whitespace between numbers, decimals, and units before span extraction', () => {
      const pairs = [
        [
          '  给爷爷吃2.5毫   \u00A0 克华法林，每天一次  ',
          '给爷爷吃2.5毫克华法林，每天一次'
        ],
        [
          '  ⟦P1⟧今天发烧38   \u00A0 .5度，已经通知大夫了  ',
          '⟦P1⟧今天发烧38.5度，已经通知大夫了'
        ],
        ['帮我调高两   \u00A0 度并盖被子', '帮我调高2度并盖被子'],
        ['服药 0 . 5 毫   升', '服药0.5ml'],
        ['晚上 10 : 00 把床栏拉起来', '晚上10:00把床栏拉起来'],
        ['医生说别\u200B停药，继续每天吃1片阿司匹林', '医生说别停药，继续每天吃1片阿司匹林']
      ];

      for (const [mutated, mother] of pairs) {
        const check = guardHighRiskSpans(mutated, mother, { mode: 'dialect' });
        assert.equal(
          check.passed,
          true,
          `${mutated} -> ${mother} failed: ${JSON.stringify(check.violations)}`
        );
      }

      const feverSpans = extractHighRiskSpans('  ⟦P1⟧今天发烧38   \u00A0 .5度，已经通知大夫了  ');
      assert.deepEqual(feverSpans.quantities, ['38.5度']);
    });
  });

  describe('DIR clinical guard: degree unit, Cantonese kinship, and direction/polarity (P1-3 / P1-4 / P2-2)', () => {
    it('extracts Chinese numeral + 度 unit and blocks temperature tampering (P2-2)', () => {
      for (const [source, candidate] of [
        ['病房空调太冷了，帮我调高两度并盖被子', '病房空调太冷了，帮我调高十度并盖被子'],
        ['病房空调太冷了，帮我调高两度并盖被子', '病房空调太冷了，帮我调高六度并盖被子']
      ]) {
        const check = guardHighRiskSpans(source, candidate, { mode: 'dialect' });
        assert.equal(check.passed, false, `${source} -> ${candidate}`);
        assert(check.violations.includes('QUANTITY_OR_UNIT_CHANGED'));
      }

      assert.equal(
        guardHighRiskSpans('帮我调高两度', '帮我调高2度', { mode: 'dialect' }).passed,
        true
      );
    });

    it('recognizes Cantonese 阿爸/阿妈 kinship roles and blocks person swaps (P1-3)', () => {
      const swap = guardHighRiskSpans(
        '阿爸食咗半粒降糖药未呀',
        '阿妈食咗半粒降糖药未呀',
        { mode: 'dialect' }
      );
      assert.equal(swap.passed, false);
      assert(swap.violations.includes('PERSON_ROLE_CHANGED'));

      assert.equal(
        guardHighRiskSpans(
          '阿爸食咗半粒降糖药未呀',
          '爸爸吃了半粒降糖药没呀',
          { mode: 'dialect' }
        ).passed,
        true
      );
      assert.equal(
        guardHighRiskSpans('阿妈饮咗温水', '妈妈喝了温水', { mode: 'dialect' }).passed,
        true
      );
    });

    it('blocks left/right body-side, bed/rail/pillow elevation, thermal, and switch polarity flips (P1-4)', () => {
      const blockedPairs = [
        [
          '左边嘴角有点歪，右手举不起来，马上打120',
          '右边嘴角有点歪，右手举不起来，马上打120'
        ],
        [
          '左边身子压麻了，麻烦帮我向右侧翻身',
          '右边身子压麻了，麻烦帮我向右侧翻身'
        ],
        ['右手不痛，是左手一直发麻', '左手不痛，是左手一直发麻'],
        ['左手发麻', '右手发麻'],
        ['帮我把床头摇高一点，我想喝温水', '帮我把床头放平一点，我想喝温水'],
        ['唔该晒，帮我摇高床头', '唔该晒，帮我放平床头'],
        ['病房空调太冷了，帮我调高两度并盖被子', '病房空调太冷了，帮我调低两度并盖被子'],
        ['晚上10:00把床栏拉起来，关掉顶灯', '晚上10:00把床栏放下去，关掉顶灯'],
        ['帮我把枕头垫高一点，平躺着不舒服', '帮我把枕头撤掉一点，平躺着不舒服'],
        ['唔好饮冻水，帮我斟杯暖水', '唔好饮冻水，帮我斟杯冻水'],
        ['我想喝热水', '我想喝冷水'],
        ['我想喝温水', '我想喝冰水'],
        ['好冻呀，帮我熄咗部冷气啦', '好冻呀，帮我开大部冷气啦'],
        ['拉上窗帘太刺眼', '拉开窗帘'],
        ['关掉空调好冷', '打开空调'],
        ['我脚有点冷盖被子', '我脚很热掀被子'],
        ['太冷了关空调', '开冷气'],
        ['太冷了关空调', '很热']
      ];

      for (const [source, candidate] of blockedPairs) {
        const check = guardHighRiskSpans(source, candidate, { mode: 'dialect' });
        assert.equal(check.passed, false, `${source} -> ${candidate}`);
        assert(
          check.violations.includes('DIRECTION_OR_POLARITY_CHANGED'),
          `${source} -> ${candidate}: ${JSON.stringify(check.violations)}`
        );
      }

      const allowedDialectPairs = [
        ['好冻呀，帮我熄咗部冷气啦', '好冷呀，帮我关掉空调啦'],
        ['唔好饮冻水，帮我斟杯暖水', '不要喝冷水，帮我倒杯温水'],
        ['三点左右喝温水', '3点左右喝温水']
      ];
      for (const [source, candidate] of allowedDialectPairs) {
        const check = guardHighRiskSpans(source, candidate, { mode: 'dialect' });
        assert.equal(
          check.passed,
          true,
          `${source} -> ${candidate}: ${JSON.stringify(check.violations)}`
        );
      }
    });
  });

  describe('P0-5 & ASR single-negation scope migration guard', () => {
    it('blocks single-negation scope migration across dialect, strict, and clarification modes', () => {
      const p05Cases = [
        ['快叫大夫喘不上气', '不用叫大夫'],
        ['快叫大夫喘不上气', '不叫大夫'],
        ['右手不痛左手痛', '两只手都不痛'],
        ['右手不痛左手痛', '左手不痛右手痛'],
        ['唔舒服胸口闷', '没事不用看']
      ];

      for (const mode of ['dialect', 'strict', 'clarification']) {
        for (const [source, candidate] of p05Cases) {
          const check = guardHighRiskSpans(source, candidate, { mode });
          assert.equal(check.passed, false, `[${mode}] ${source} -> ${candidate}`);
          assert(
            check.violations.includes('NEGATION_SCOPE_CHANGED'),
            `[${mode}] ${source} -> ${candidate}: ${JSON.stringify(check.violations)}`
          );
        }
      }
    });

    it('blocks ASR homophone/noisy-channel negation target migrations while allowing safe dialect phrasing', () => {
      const asrBlocked = [
        ['唔舒服胸口闷', '很舒服不闷'],
        ['今天没吃药', '今天没事，不用吃药'],
        ['千万别漏吃药', '千万别吃药'],
        ['鱼汤不要放辣', '不喝鱼汤'],
        ['刚吃饱先别躺下', '还没吃饭'],
        ['阿爸食咗降压药未', '不用吃降压药'],
        ['呢只脚好痛唔好郁', '这只脚不痛可以乱动'],
        ['呛到了先别喂', '没有呛到']
      ];

      for (const [source, candidate] of asrBlocked) {
        const check = guardHighRiskSpans(source, candidate, { mode: 'dialect' });
        assert.equal(check.passed, false, `${source} -> ${candidate}`);
        assert(
          check.violations.includes('NEGATION_SCOPE_CHANGED'),
          `${source} -> ${candidate}: ${JSON.stringify(check.violations)}`
        );
      }

      const safeControls = [
        ['右手不痛左手痛', '右手不痛，左手痛'],
        ['呢只脚好痛唔好郁', '这只脚好痛，不要动'],
        ['快叫大夫喘不上气', '快叫医生，喘不上气'],
        ['唔舒服胸口闷', '不舒服，胸口闷']
      ];
      for (const [source, candidate] of safeControls) {
        const check = guardHighRiskSpans(source, candidate, { mode: 'dialect' });
        assert.equal(
          check.passed,
          true,
          `${source} -> ${candidate}: ${JSON.stringify(check.violations)}`
        );
      }
    });
  });
});
