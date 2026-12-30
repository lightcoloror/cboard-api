'use strict';
const assert = require('assert').strict;
const sharp = require('sharp');
const { parseObservation, needsSecondLook } = require('../../api/helpers/pictogramObservation');
const { scoreReply, createTieredReviewer, createVisualReview, configuredReviewer } =
  require('../../api/helpers/pictogramVisualReview');
const { prioritize, hints } = require('../../api/helpers/pictogramReviewHints');
const { createPictogramSearch } = require('../../api/helpers/pictogramSearch');
const samples = require('../fixtures/vision100.json');
const replay = require('../../scripts/replayVision100.cjs');

describe('public symbol blind review regression', () => {
  it('separates action, objects and arrow regardless of list truncation', () => {
    const r = parseObservation('递水，玻璃杯、举手示意，箭头朝左');
    assert.equal(r.action, '递水');
    assert.equal(r.objects, '玻璃杯、举手示意');
    assert.equal(r.arrow, '左');
    assert.equal(parseObservation('关门,门,无箭头').arrow, null);
    assert.equal(parseObservation('递水,从左到右').arrow, '右');
    assert.equal(scoreReply('给我水','递水,向左,向右',{speakerOnLeft:true}), 'uncertain');
    assert.equal(scoreReply('给我水','递水,箭头朝右'), 'uncertain');
    assert.equal(scoreReply('你把水递给我','递水,箭头朝右',{speakerOnLeft:true}), 'blocked');
    assert.equal(scoreReply('我把水递给你','递水,箭头朝左',{speakerOnLeft:true}), 'blocked');
  });
  for(const [a,b] of [['开门','关门'],['开灯','关灯'],['调暗','调亮'],['上楼','下楼'],
    ['护士','医生'],['摘帽','戴帽子'],['推','拉'],['热饮','冷饮'],['请安静','喊叫']]) {
    it('rejects both directions of '+a+' / '+b, () => {
      assert.equal(scoreReply(a,b),'blocked');
      assert.equal(scoreReply(b,a),'blocked');
      assert.equal(scoreReply(a,a),'clear');
    });
  }
  it('does not read a generic switch as a definite action', () => {
    for (const target of ['开灯', '关灯']) {
      for (const observation of ['开关灯，吊灯', '開關燈', '开或关灯']) {
        const score = scoreReply(target, observation);
        assert.notEqual(score, 'blocked');
        assert.notEqual(score, 'clear');
      }
    }
    assert.notEqual(scoreReply('开灯','按下开关，手指'), 'clear');
    assert.equal(scoreReply('使用手机','禁止使用手机，斜杠'), 'blocked');
    assert.equal(scoreReply('禁止使用手机','禁止使用手机'), 'clear');
    assert.equal(scoreReply('关灯','无'), 'unchecked');
  });
  it('re-scores the same cached reply with and without known layout', async () => {
    let calls=0;
    const create=async () => {
      calls++;
      return {choices:[{message:{content:'递水，玻璃杯、举手示意，箭头朝左'}}]};
    };
    const image=await sharp({create:{width:10,height:10,channels:3,background:'red'}}).png().toBuffer();
    const review=createVisualReview({model:'fixture',limit:1,client:{chat:{completions:{create}}}});
    assert.equal(await review('我给你水',image), 'uncertain');
    assert.equal(await review('我给你水',image,{speakerOnLeft:true}), 'blocked');
    assert.equal(calls,1);
  });
  it('uses a separate quota only for public high-risk uncertainty', async () => {
    assert.equal(configuredReviewer({}),null);
    assert.equal(needsSecondLook('眼镜盒','uncertain'),true);
    let calls=0;
    const tier=createTieredReviewer(async (label,buf,opts)=>opts.status,
      async ()=>{calls++;return 'blocked';});
    for(const status of ['unchecked','clear','blocked'])
      assert.equal(await tier('开灯',null,{status}),status);
    await tier('开灯',null,{status:'uncertain',privateImage:true});
    await tier('手表',null,{status:'ambiguous'});
    assert.equal(calls,0);
    assert.equal(await tier('开灯',null,{status:'ambiguous'}),'uncertain');
    assert.equal(calls,1);
    const failing=createTieredReviewer(async ()=>'ambiguous',async ()=>{throw Error('offline');});
    assert.equal(await failing('关门'), 'ambiguous');
  });
  it('limits the opt-in Flash/Plus profile independently and keeps private images single-pass', async () => {
    const calls=[];
    const create=async body=>{
      calls.push(body.model);
      return {choices:[{message:{content:body.model==='qwen3.6-flash'?'推门，手':'开门，手'}}]};
    };
    const env={PICTOGRAM_REVIEW_BASE_URL:'https://example.invalid',PICTOGRAM_REVIEW_API_KEY:'fixture',
      PICTOGRAM_REVIEW_PROFILE:'qwen-flash-plus',PICTOGRAM_REVIEW_DAILY_LIMIT:3,PICTOGRAM_REVIEW_SECOND_DAILY_LIMIT:1};
    const review=configuredReviewer(env,()=>({chat:{completions:{create}}}));
    const png=color=>sharp({create:{width:12,height:12,channels:3,background:color}}).png().toBuffer();
    assert.equal(await review('关门',await png('red')), 'uncertain');
    assert.equal(await review('关门',await png('blue')), 'ambiguous');
    await review('关门',await png('blue'),{privateImage:true});
    assert.equal(await review('关门',await png('green')), 'unchecked');
    assert.deepEqual(calls,['qwen3.6-flash','qwen3-vl-plus','qwen3.6-flash','qwen3.6-flash']);
  });
  it('prefers reviewed evidence and never manufactures unavailable alternatives', () => {
    const reviewed={source:{originalId:'1'},semantics:{relation:'reviewed'}};
    const normal={source:{originalId:'2'}}, chosen={source:{originalId:'6053'}};
    assert.deepEqual(prioritize('下楼',[normal,chosen,reviewed]),[reviewed,chosen,normal]);
    assert.deepEqual(prioritize('下楼',[normal]),[normal]);
    assert.deepEqual(prioritize('关门',[{source:{originalId:'35787'}},normal]),[normal]);
  });
  it('uses English hints on empty Chinese results in comparison search', async () => {
    const calls=[];
    const search=createPictogramSearch({reviewer:null,opensymbolsSecret:'',globalSymbolsApiKey:'',
      http:{get:async url=>{calls.push(url);return {data:[]};}}});
    await search.comparePictograms(['下楼']);
    assert(calls.some(url=>decodeURIComponent(url).endsWith('/go down')));
  });
  it('replays 200 frozen responses and preserves the original comparison', async () => {
    assert.equal(new Set(samples.map(r=>r.hash)).size,100);
    const rows=await replay();
    assert.equal(rows.length,100);
    assert.equal(rows.filter(r=>r.flash.before[1]==='blocked').length,21);
    assert.equal(rows.filter(r=>r.plus.before[1]==='blocked').length,20);
    assert(rows.every(r=>r.contrast!=='clear'));
    assert(rows.filter(r=>r.contrast==='blocked').length>=32);
    assert(rows.filter(r=>r.targetSecond).length<=30);
    assert.deepEqual(rows.filter(r=>r.target==='blocked').map(r=>r.n),[28,57,80]);
    for(const row of rows.slice(10,12)) {
      assert.equal(row.flash.contrast,'blocked');
      assert.equal(row.plus.contrast,'blocked');
      assert.notEqual(row.target,'blocked');
    }
    for(const n of [47,73,88]) assert.equal(rows[n-1].target,'uncertain');
    for(const n of [2,3,9,14,17,20,21,23,28,47,48,49,50,51,53,57,61,62,63,65,77,78,80,82,84,85,87,88,92,93,94,100])
      assert(hints[rows[n-1].label]);
  });
});

describe('visual details vs competing interpretations', () => {
  const replies = require('../fixtures/nurseBlindReplies.json');
  it('recognizes all 42 held replies for the two capped nurse symbols', () => {
    assert.equal(replies.length, 42);
    assert.equal(new Set(replies.map(r => r.hash)).size, 2);
    for (const {reply} of replies) {
      assert.equal(scoreReply('护士', reply), 'clear', reply);
      assert.equal(scoreReply('医生', reply), 'blocked', reply);
    }
  });
  it('does not infer a role from clothing, a procedure or a competing diagnosis', () => {
    for (const raw of ['护士帽，白大褂','医护人员，注射器','护士，医生','护士，护士帽，白大褂，医生',
      '护士，护士帽、注射器','护士，护士帽，可能是医生','护士，护士帽，箭头朝左'])
      assert.notEqual(scoreReply('护士',raw),'clear',raw);
    assert.equal(scoreReply('护士','医生，白大褂'),'blocked');
    assert.equal(scoreReply('医生','医生，白大褂'),'ambiguous');
    assert.equal(scoreReply('不舒服','不舒服，发烧'),'ambiguous');
    assert.equal(scoreReply('护士','护士，护士帽，白色制服'),'clear');
    assert.equal(scoreReply('刷牙','刷牙，牙刷'),'clear');
    assert.equal(scoreReply('刷牙','刷牙，洗脸'),'ambiguous');
  });
});

describe('stairs and cold drinks at card size', () => {
  it('requires an explicit descent, never inferring it from a lateral arrow', () => {
    assert.equal(scoreReply('下楼', '下楼梯，人形、台阶、箭头，箭头朝右'), 'clear');
    assert.equal(scoreReply('下楼', '上楼梯，人，箭头朝右'), 'blocked');
    for (const reply of ['楼梯，台阶，箭头朝右', '下滑趋势，楼梯', '下楼梯，上楼', '下楼，箭头朝左，箭头朝右'])
      assert.notEqual(scoreReply('下楼', reply), 'clear');
  });
  it('keeps beverage guesses distinct from generic cold drinks', () => {
    assert.equal(scoreReply('冷饮', '冰镇饮料，玻璃杯，冰块'), 'clear');
    assert.equal(scoreReply('冷饮', '热饮，玻璃杯'), 'blocked');
    for (const reply of ['冰水', '加冰', '冰茶，冰块', '冰镇橙汁', '冷饮，冰红茶', '玻璃杯，冰块'])
      assert.notEqual(scoreReply('冷饮', reply), 'clear');
  });
});

describe('follow-up review of ambiguous ARASAAC candidates', () => {
  it('does not boost known misreadings over alternatives or demote explicit selections', () => {
    for (const [token, originalId] of [['关门','24021'], ['洗脸','34775']]) {
      const weak = { source: { originalId } };
      const other = { source: { originalId: '100' } };
      const reviewed = { ...weak, semantics: { relation: 'reviewed' } };
      assert.deepEqual(prioritize(token, [weak, other, reviewed]), [reviewed, other, weak]);
    }
    const normal = { source: { originalId: '99' } };
    const full = { source: { originalId: '4688' } };
    assert.deepEqual(prioritize('装满', [normal, full]), [normal, full]);
  });
});
