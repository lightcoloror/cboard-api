'use strict';

const assert = require('node:assert/strict');
const { rows } = require('../fixtures/aac-routing-history.json');
const { routePictogram } = require('../../api/helpers/pictogramRouting');

describe('AAC routing, historical targets with independently specified decisions', () => {
  for (const [id, label, firstGuess, bucket, strategy] of rows) {
    it(id + ' ' + label + ' (first guess: ' + firstGuess + ')', () => {
      const route = routePictogram({ label });
      assert.equal(route.bucket, bucket);
      assert.equal(route.strategy, strategy);
      assert.equal(route.allowSingleImage, strategy === 'generate');
      assert.equal(route.requiresBlindAB, bucket === 'blind_ab');
      assert.equal(route.requiresHumanReview, bucket === 'blind_ab');
    });
  }

  it('never turns an available original or a lookup error into a generation request', () => {
    for (const label of ['苹果', '眼镜', '自行车', '喝水', '打伞', '安静', '开水', '开心果', '开关面板', '机关', '关心']) {
      assert.equal(routePictogram({ label }).bucket, 'original', label);
    }
    for (const label of ['眼镜盒', '包子', '馒头', '豆浆', '充电宝']) {
      assert.equal(routePictogram({ label }).bucket, 'generate', label);
      assert.equal(routePictogram({ label, libraryStatus: 'available' }).bucket, 'original', label);
    }
    assert.equal(routePictogram({ label: '新设备', libraryStatus: 'missing' }).bucket, 'generate');
    assert.equal(routePictogram({ label: '新设备' }).allowSingleImage, false);
    assert.equal(routePictogram({ label: '包子', libraryStatus: 'failed' }).allowSingleImage, false);
  });

  it('never allows force switches, miss claims or uncertain senses to bypass the preflight', () => {
    for (const label of ['不', '没', '别', '先', '也', '还是', '只', '想', '一起还是分开', '先洗脸再刷牙',
      '开', '关', '开盒', '关上门', '把盒盖盖上', '关灯', '打开窗户', '打开盒子', '關掉冷氣', '请把门关上',
      '关\u200b门', '关 窗', '合盖', '打开药盒', '你递给我', '唔好食藥', '两杯水', '服用阿司匹林']) {
      const route = routePictogram({ label, libraryStatus: 'missing', forceRefinement: true, isAnimatedAction: true });
      assert.equal(route.allowSingleImage, false, label);
      assert.ok(['scene', 'dual_state'].includes(route.strategy), label);
    }
    const drift = routePictogram({ label: '手电筒', reviewedLabel: '火炬', libraryStatus: 'missing' });
    assert.equal(drift.allowSingleImage, false);
    assert.equal(drift.recommendation, 'verify_label');
    assert.ok(drift.risks.includes('label_drift'));
  });

  it('requires independent A/B and human review for medical, intent and reversals', () => {
    for (const label of ['挂号', '吸痰', '头晕', '发烧', '抽血', '血糖试纸', '轮椅坐垫', '不舒服', '不要水', '关盒', '开盒',
      '停药', '我想要', '紧急求助', '请叫医生', 'SOS', '调亮', '调暗']) {
      const route = routePictogram({ label, libraryStatus: 'missing' });
      assert.equal(route.bucket, 'blind_ab', label);
      assert.ok(route.requiresHumanReview && route.requiresBlindAB, label);
    }
    assert.equal(routePictogram({ label: '关节' }).strategy, 'original');
    assert.equal(routePictogram({ label: '开头' }).strategy, 'scene');
    assert.equal(routePictogram({ label: '别针' }).strategy, 'original');
  });

  it('distinguishes symptoms and care roles from grooming items and unrelated actions', () => {
    for (const label of ['痒', '发痒', '蜜蜂蜇伤', '伤疤', '护理人员', '理疗师', '護理員', '護工', '呕吐']) {
      const route = routePictogram({ label, libraryStatus: 'missing' });
      assert.ok(route.risks.includes('medical') && route.requiresBlindAB && route.requiresHumanReview, label);
    }
    for (const label of ['美甲护理', '护目镜', '护理品', '挠痒', '画画', '烧杯', '针织衫', 'IT助理']) {
      assert.equal(routePictogram({ label }).bucket, 'original', label);
    }
  });

  it('also rejects implicit state changes and preserves negation over the action', () => {
    for (const label of ['拿掉盖子', '解开纽扣', '解锁', '锁上', '关冰箱', '开冰箱', '打开开关',
      '闭上的眼睛', '睁眼', '开合', '关门窗', '开和关', '衣柜门合上', '开冷气', '關冷氣', 'open the lid']) {
      const route = routePictogram({ label, libraryStatus: 'missing' });
      assert.equal(route.strategy, 'dual_state', label);
      assert.ok(!route.allowSingleImage && route.requiresBlindAB && route.requiresHumanReview, label);
    }
    const combined = routePictogram({ label: '不要关门', libraryStatus: 'missing' });
    assert.equal(combined.recommendation, 'use_sentence_card');
    assert.ok(combined.risks.includes('negation') && combined.risks.includes('opposite_action'));
    for (const label of ['敞篷车', '旗帜', '闭路电视', '开罐器', '开车', '盖子', '离开椅子']) {
      assert.equal(routePictogram({ label }).bucket, 'original', label);
    }
  });
});
