'use strict';
const assert = require('assert').strict;
const sharp = require('sharp');
const { createPictogramSearch } = require('../../api/helpers/pictogramSearch');
const { classify, createVisualReview } = require('../../api/helpers/pictogramVisualReview');

describe('cross-library picture comparison', () => {
  it('queries other configured libraries even with a reviewed ARASAAC hit and caches the comparison', async () => {
    const calls = [];
    const search = createPictogramSearch({
      opensymbolsSecret: 'synthetic', globalSymbolsApiKey: 'synthetic',
      globalSymbolsProxySecret: 'synthetic', reviewer: null,
      http: {
        post: async () => ({ data: { access_token: 'synthetic' } }),
        get: async url => {
          calls.push(url);
          if (url.includes('opensymbols.org')) return { data: [{
            id: 'mirror', name: '安静', repo_key: 'mulberry', license: 'CC BY-SA 4.0',
            image_url: 'https://www.opensymbols.org/example.png'
          }] };
          if (url.includes('arasaac.org')) return { data: [{ _id: 37828, keywords: [{ keyword: '安静' }] }] };
          return { data: [] };
        }
      }
    });
    const response = await search.comparePictograms(['安静', '安静']);
    assert.deepEqual(response.completedTokens, ['安静']);
    assert(calls.some(url => url.includes('/labels/search')));
    assert(calls.some(url => url.includes('opensymbols.org')));
    assert(response.results.some(r => r.pictogram.source.provider === 'arasaac'));
    assert(response.results.some(r => r.pictogram.source.provider === 'opensymbols'));
    const count = calls.length;
    await search.comparePictograms(['安静']);
    assert.equal(calls.length, count);
  });
  it('offers a distinct next batch without sending individual rejections', async () => {
    const search = createPictogramSearch({ reviewer: null, opensymbolsSecret: 'synthetic',
      http: { post: async () => ({ data: { access_token: 'fixture' } }),
        get: async url => ({ data: [1, 2, 3, 4].map(id => url.includes('opensymbols.org')
          ? { id, name: '水杯', repo_key: 'mulberry', license: 'CC BY-SA 4.0',
            image_url: 'https://www.opensymbols.org/' + id + '.png' }
          : { _id: id, keywords: [{ keyword: '水杯' }] }) }) } });
    const first = await search.comparePictograms(['水杯']);
    assert.deepEqual(first.moreTokens, ['水杯']);
    assert.deepEqual(first.completedTokens, []);
    const second = await search.comparePictograms(['水杯'], [1]);
    assert.deepEqual(second.completedTokens, ['水杯']);
    assert.equal(new Set([...first.results, ...second.results].map(r => r.pictogram.id)).size, 8);
  });
  it('preserves partial results but never treats a failed library as exhaustive', async () => {
    const search = createPictogramSearch({ reviewer: null, opensymbolsSecret: '',
      http: { get: async () => { throw Error('offline'); } } });
    const result = await search.comparePictograms(['安静']);
    assert.deepEqual(result.completedTokens, []);
    assert(result.results.length);
  });
  it('drops misleading pictures before returning suggestions', async () => {
    const search = createPictogramSearch({ reviewer: async () => 'blocked', opensymbolsSecret: '',
      http: { get: async url => url.endsWith('.png') ? { data: Buffer.from('image') } : { data: [] } } });
    assert.deepEqual((await search.comparePictograms(['安静'])).results, []);
  });
  it('keeps a failed visual provider visible as unchecked and retries instead of caching failure', async () => {
    let calls = 0;
    const create = async () => {
      if (++calls === 1) throw Error('offline');
      return { choices: [{ message: { content: '安静' } }] };
    };
    const review = createVisualReview({ model: 'fixture', limit: 2, client: { chat: { completions: { create } } } });
    const png = await sharp({ create: { width: 75, height: 75, channels: 3, background: 'blue' } }).png().toBuffer();
    assert.equal(await review('安静', png), 'unchecked');
    assert.equal(await review('安静', png), 'clear');
    assert.equal(calls, 2);
  });
  it('uses 72px label-free inputs, re-scores the same pixels for a different word and caps spend', async () => {
    const calls = [];
    const create = async body => {
      calls.push(body);
      return { choices: [{ message: { content: '轮椅' } }] };
    };
    const review = createVisualReview({ model: 'fixture', limit: 2, client: { chat: { completions: { create } } } });
    const png = await sharp({ create: { width: 230, height: 80, channels: 3, background: 'red' } }).png().toBuffer();
    assert.equal(await review('不舒服', png), 'blocked');
    assert.equal(await review('轮椅', png), 'clear');
    assert.equal(calls.length, 1);
    const [img, prompt] = calls[0].messages[0].content;
    assert(!prompt.text.includes('不舒服'));
    assert(!/冒犯|中指|轮椅/.test(prompt.text));
    assert(prompt.text.includes('关键物品'));
    const meta = await sharp(Buffer.from(img.image_url.url.split(',')[1], 'base64')).metadata();
    assert.deepEqual([meta.width, meta.height], [72, 72]);
    await review('轮椅', png, { privateImage: true });
    assert.equal(await review('轮椅', png, { privateImage: true }), 'unchecked');
    assert.equal(calls.length, 2);
  });
  for (const [label, wrong] of [
    ['请安静','竖中指'], ['不舒服','轮椅'], ['开窗','关窗'], ['关窗','开窗'],
    ['给我水','我给你水'], ['我给你水','给我水'], ['眼镜盒','眼镜'], ['轮椅坐垫','轮椅'],
    ['充电宝','插头'], ['折叠拐杖','糖果'], ['流泪','大哭'],
    ...['喝水','吃饭','吃药','上厕所','起床','下床','出门','开门','关门','开灯','关灯',
      '坐下','躺下','站起来','洗澡','洗脸','刷牙','打针','抽血','开窗','关窗','走路',
      '说话','看电视','睡觉','翻身','按摩','换衣服','穿鞋','脱鞋','吃水果','喝牛奶',
      '喝茶','喝咖啡','吃糖','听音乐','看书','打电话','回家','去医院'].map(action => ['不要' + action, action])
  ]) {
    it('synthetic confusion: ' + label + ' vs ' + wrong, () => {
      assert.equal(classify(label, [wrong]), 'blocked');
      assert.equal(classify(label, [label]), 'clear');
    });
  }
  it('keeps blind descriptions separate from confirmed intent', () => {
    assert.equal(classify('不舒服', ['坐轮椅的人', '红色轮椅']), 'blocked');
    assert.equal(classify('不舒服', ['紧张出汗', '汗滴']), 'uncertain');
    assert.equal(classify('请安静', ['保持安静', '食指抵唇']), 'ambiguous');
    assert.notEqual(classify('给我水', ['递水', '箭头朝右']), 'clear');
  });
  it('flags alternate meanings instead of asserting a diagnosis', () => {
    assert.equal(classify('不舒服', ['不舒服', '发烧']), 'ambiguous');
  });
});
