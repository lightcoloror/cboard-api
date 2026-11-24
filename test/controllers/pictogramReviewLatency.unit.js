'use strict';

const assert = require('assert');
const axios = require('axios');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const pictogram = require('../../api/controllers/pictogram');
const { createPictogramSearch } = require('../../api/helpers/pictogramSearch');
const { resolvePictogramReviewRequest } = require('../../api/helpers/pictogramReview');

const image = fs.readFileSync(path.join(__dirname,
  '../../api/data/pictogramReviewAssets/symbols/tuyujia/eyeglasses-case.png'));
const sha256 = crypto.createHash('sha256').update(image).digest('hex');
const candidate = id => ({ id: `/pictograms/arasaac/${id}/image`, sha256 });
const imageResponse = data => ({ data, headers: { 'content-type': 'image/png' } });

describe('Public pictogram review asset latency', function() {
  it('starts four loads together and retains candidate order when they resolve backwards', async function() {
    const release = new Map();
    const candidates = ['1', '2', '3', '4'].map(candidate);
    const reviewing = resolvePictogramReviewRequest({ intent: '找眼镜盒', candidates }, {
      load: source => new Promise(resolve => release.set(source.key, resolve))
    });
    assert.deepStrictEqual([...release.keys()], ['1', '2', '3', '4']);
    [...release.values()].reverse().forEach(resolve => resolve(image));
    const result = await reviewing;
    assert.deepStrictEqual(result.candidates.map(({ id }) => id), candidates.map(({ id }) => id));
  });

  it('rejects the batch when one fetched image differs from the submitted digest', async function() {
    const candidates = [candidate('1'), { ...candidate('2'), sha256: 'a'.repeat(64) }];
    await assert.rejects(
      resolvePictogramReviewRequest({ intent: '找眼镜盒', candidates }, { load: async () => image }),
      { status: 422, code: 'PICTOGRAM_REVIEW_ASSET_MISMATCH' }
    );
  });

  it('shares an in-flight ARASAAC fetch between actual image GET and review', async function() {
    const id = '900000000001';
    const original = axios.get;
    let completeFetch;
    let calls = 0;
    axios.get = async (url, options) => {
      calls++;
      assert.strictEqual(url, `https://static.arasaac.org/pictograms/${id}/${id}_300.png`);
      assert.strictEqual(options.maxRedirects, 0);
      return new Promise(resolve => { completeFetch = resolve; });
    };
    const res = {
      set() {},
      status(code) { assert.strictEqual(code, 200); return this; },
      send(bytes) { assert.deepStrictEqual(bytes, image); }
    };
    try {
      const getting = pictogram.getArasaacImage({ params: { id } }, res);
      const reviewing = resolvePictogramReviewRequest({ intent: '找眼镜盒', candidates: [candidate(id)] });
      assert.strictEqual(calls, 1);
      completeFetch(imageResponse(image));
      await Promise.all([getting, reviewing]);
      await pictogram.getArasaacImage({ params: { id } }, res);
      assert.strictEqual(calls, 1);
    } finally {
      axios.get = original;
    }
  });

  it('evicts bytes at the cap or expiry and does not cache failures', async function() {
    const bytes = Buffer.alloc(2 * 1024 * 1024);
    let currentTime = 0;
    let calls = 0;
    const search = createPictogramSearch({
      now: () => currentTime,
      http: { async get(url) {
        calls++;
        if (url.endsWith('/7_300.png')) throw new Error('unavailable');
        return imageResponse(bytes);
      } }
    });
    for (const id of ['1', '2', '3', '4', '5']) await search.loadArasaacImage(id);
    await search.loadArasaacImage('2');
    assert.strictEqual(calls, 5);
    await search.loadArasaacImage('1');
    assert.strictEqual(calls, 6);
    currentTime = 30000;
    await search.loadArasaacImage('1');
    assert.strictEqual(calls, 7);
    await assert.rejects(search.loadArasaacImage('7'), { status: 502 });
    await assert.rejects(search.loadArasaacImage('7'), { status: 502 });
    assert.strictEqual(calls, 9);
  });
});
