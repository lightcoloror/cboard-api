'use strict';

const { expect } = require('chai');
const {
  getMulberryPart,
  loadMulberryPartIndex,
  searchMulberryParts
} = require('../../api/helpers/mulberryPartIndex');
const { planSymbolComposition } = require('../../api/helpers/pictogramComposer');

describe('Mulberry Crowdin outlier audit & Step 7 semantic cleanup', function () {
  this.timeout(15000);

  it('leaves zero trailing punctuation on all 3436 indexed Mulberry Chinese labels', function () {
    const indexDoc = loadMulberryPartIndex();
    expect(indexDoc.parts).to.have.lengthOf(3436);
    const bad = indexDoc.parts.filter(p => /[。！？!?.:：;；,，…]+$/.test(String(p.zh || '')));
    expect(bad.map(p => `${p.file}:${p.zh}`)).to.deep.equal([]);
  });

  it('rescues high-value everyday care/body/household parts and blocks poisoned Crowdin queries', function () {
    const curatedChecks = [
      ['slippers', '拖鞋'],
      ['shower', '淋浴'],
      ['shower_gel', '沐浴露'],
      ['mouthwash', '漱口水'],
      ['hand_cream', '护手霜'],
      ['frying_pan', '平底锅'],
      ['broom', '扫帚'],
      ['mop', '拖把'],
      ['garlic', '大蒜'],
      ['mushroom', '蘑菇'],
      ['charge', '电荷'],
      ['electric_charger', '充电器'],
      ['loud', '大声'],
      ['traffic_lights', '红绿灯'],
      ['bladder', '膀胱'],
      ['bib', '围嘴'],
      ['sing_to', '唱歌'],
      ['yawn_to', '打哈欠'],
      ['shave_to', '刮胡子'],
      ['toilet_go_to_the', '上厕所']
    ];

    for (const [partId, expectedZh] of curatedChecks) {
      const part = getMulberryPart(partId);
      expect(part, `${partId} must exist`).to.not.equal(null);
      expect(part.zh, `${partId}.zh`).to.equal(expectedZh);
      expect(part.trustTier, `${partId}.trustTier`).to.equal('trusted_curated');
    }

    const poisonedBlocked = [
      { query: '滑块', blockedFile: 'slippers.svg' },
      { query: '阵雨', blockedFile: 'shower.svg' },
      { query: '阵雨', blockedFile: 'shower_gel.svg' },
      { query: '鼠标高亮', blockedFile: 'mouthwash.svg' },
      { query: '手动火车', blockedFile: 'hand_cream.svg' },
      { query: '正在边框', blockedFile: 'frying_pan.svg' },
      { query: '布鲁姆文', blockedFile: 'broom.svg' },
      { query: '模组', blockedFile: 'mop.svg' },
      { query: '冲锋', blockedFile: 'charge.svg' },
      { query: '充电', blockedFile: 'charge.svg' },
      { query: '流量灯', blockedFile: 'traffic_lights.svg' },
      { query: '致命者', blockedFile: 'bladder.svg' },
      { query: '号码布', blockedFile: 'bib.svg' },
      { query: '唱片机', blockedFile: 'sing_,_to.svg' },
      { query: '沙子', blockedFile: 'shave_,_to.svg' }
    ];

    for (const { query, blockedFile } of poisonedBlocked) {
      const res = searchMulberryParts(query, { limit: 12 });
      const files = res.candidates.map(c => c.file);
      expect(files, `${query} must not return ${blockedFile}`).to.not.include(blockedFile);
    }

    const chargingRes = searchMulberryParts('充电', { limit: 5 });
    expect(chargingRes.candidates.map(c => c.partId)).to.include('electric_charger');
    expect(chargingRes.candidates.map(c => c.partId)).to.not.include('charge');
  });

  it('deterministically locks open verb-object negations to negate_thought and resolves 调高音量', function () {
    const negExpectations = [
      { label: '不要开窗', expectedHead: 'window' },
      { label: '不想出门', expectedHead: 'go_outside_to' },
      { label: '不要打针', expectedHead: 'syringe' }
    ];
    for (const item of negExpectations) {
      const recipe = planSymbolComposition(item.label);
      expect(recipe.op, item.label).to.equal('negate_thought');
      expect(recipe.head, item.label).to.equal(item.expectedHead);
      expect(recipe.needsRegenFallback, item.label).to.equal(false);
    }

    const volumeRecipe = planSymbolComposition('调高音量');
    expect(volumeRecipe.op).to.equal('modify_attr');
    expect(volumeRecipe.head).to.equal('loud');
    expect(volumeRecipe.modifier).to.equal('up');
    expect(volumeRecipe.needsRegenFallback).to.equal(false);
  });
});
