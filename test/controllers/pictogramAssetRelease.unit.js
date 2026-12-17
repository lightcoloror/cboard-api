'use strict';

const assert = require('assert').strict;
const { createHash } = require('crypto');
const { createPictogramSearch } = require('../../api/helpers/pictogramSearch');
const { assessCompositionRelease } = require('../../api/helpers/compositionReleaseGate');

const oldBytes = Buffer.from('synthetic original image');
const newBytes = Buffer.from('different image for the same upstream ID');
const sha = buffer => createHash('sha256').update(buffer).digest('hex');

function fixture(options = {}) {
  const images = new Map([[101, oldBytes], [102, oldBytes]]);
  const reviewCalls = [];
  const imageUrls = [];
  const search = createPictogramSearch({
    opensymbolsSecret: '',
    globalSymbolsApiKey: '',
    http: {
      async get(url, request) {
        if (request.responseType === 'arraybuffer') {
          imageUrls.push(url);
          const id = Number(url.split('/').at(-2));
          return { data: images.get(id), headers: { 'content-type': 'image/png' } };
        }
        return { data: [101, 102].map(_id => ({ _id, keywords: [{ keyword: '样例' }] })) };
      }
    },
    reviewAsset: async review => {
      reviewCalls.push(review);
      return {
        token: review.token, sha256: review.sha256, reviewVersion: 'fixture-v1',
        decision: 'approved_equivalent',
        phash: { algorithm: 'fixture', version: '1', preprocessVersion: '1', bits: '0101' }
      };
    },
    ...options
  });
  return { images, imageUrls, reviewCalls, search };
}

describe('Pictogram byte identity and composition release', () => {
  it('merges different URLs with identical original bytes before visual review and retains attribution', async () => {
    const { imageUrls, reviewCalls, search } = fixture();
    const rows = await search.searchRuntimePictograms(['样例']);
    assert.equal(new Set(imageUrls).size, 2);
    assert.equal(rows.length, 1);
    assert.equal(reviewCalls.length, 1);
    assert.deepEqual(reviewCalls[0].bytes, oldBytes);
    const card = rows[0].pictogram;
    assert.deepEqual(card.sourceAttributions.map(item => item.originalId), ['101', '102']);
    assert.equal(card.assetIdentity.assetId, 'sha256:' + sha(oldBytes));
    assert.equal(card.assetIdentity.sha256, sha(oldBytes));
    assert.match(card.imageUrl, new RegExp('sha256=' + sha(oldBytes) + '$'));
    assert.equal(card.assetIdentity.sourceRef, 'arasaac:arasaac:101');
    assert.equal(card.assetIdentity.sourceLicense, card.source.license);
    assert.equal(card.assetIdentity.reviewStatus, 'approved_equivalent');
    assert.equal(card.assetIdentity.reviewVersion, 'fixture-v1');
    assert.equal(card.assetIdentity.phash.bits, '0101');
  });

  it('quarantines the same source ID with new bytes and rejects serving drifted bytes for the old digest', async () => {
    const { images, reviewCalls, search } = fixture();
    await search.searchRuntimePictograms(['样例']);
    images.set(101, newBytes);

    const rows = await search.searchRuntimePictograms(['样例']);
    const card = rows.map(row => row.pictogram).find(item => item.source.originalId === '101');
    assert.equal(card.assetIdentity.reviewStatus, 'drift_pending_review');
    assert.equal(card.assetIdentity.sha256, sha(newBytes));
    assert.equal(card.assetIdentity.abstainEligibility, false);
    assert.equal(card.semantics.requiresReview, true);
    assert(reviewCalls.every(review => review.sha256 === sha(oldBytes)));
    await assert.rejects(search.loadArasaacImage('101', { expectedSha256: sha(oldBytes) }), { status: 409 });
  });

  it('does not approve an unchecked budget, timeout, exception, or mismatched review', async () => {
    for (const options of [
      { visualBudget: 0 },
      { visualTimeoutMs: 10, reviewAsset: () => new Promise(() => {}) },
      { reviewAsset: () => { throw new Error('fixture exception'); } },
      { reviewAsset: async () => ({ decision: 'approved_equivalent', sha256: sha(newBytes), reviewVersion: 'old' }) }
    ]) {
      const { search } = fixture(options);
      const [{ pictogram }] = await search.searchRuntimePictograms(['样例']);
      assert.equal(pictogram.assetIdentity.reviewStatus, 'unchecked');
      assert.equal(pictogram.assetIdentity.abstainEligibility, false);
      assert.equal(pictogram.semantics.requiresReview, true);
    }
  });

  for (const [tokens, fallbackText] of [
    [['两', '杯', '水'], '两杯水'],
    [['不要', '喝'], '不要喝'],
    [['你', '递给', '我'], '你递给我']
  ]) {
    it('abstains from the unreviewed composition ' + fallbackText, async () => {
      const { search } = fixture();
      const results = await search.searchRuntimePictograms(tokens);
      assert.deepEqual(search.getCompositionDecision(tokens, results), {
        decision: 'abstain', reason: 'reviewed_template_missing', fallbackText
      });
    });
  }

  it('requires approved equivalent cards and the reviewed order even with a reviewed template', () => {
    const asset = (id, approved = true) => ({ assetIdentity: {
      assetId: id, reviewVersion: 'image-v1',
      reviewStatus: approved ? 'approved_equivalent' : 'unchecked',
      abstainEligibility: approved
    } });
    const sourceText = '不要喝';
    const assets = [asset('sha256:negative'), asset('sha256:drink')];
    const approvedTemplates = [{
      sourceText, risks: ['negation'], reviewVersion: 'template-v1',
      assets: assets.map(card => card.assetIdentity)
    }];
    const decide = candidates => assessCompositionRelease({ sourceText, candidates, approvedTemplates });

    assert.deepEqual(decide(assets), { decision: 'approved_equivalent', reviewVersion: 'template-v1' });
    assert.equal(decide([...assets].reverse()).reason, 'composition_conflict');
    assert.equal(decide([assets[0], asset('sha256:drink', false)]).reason, 'composition_unchecked');
    assert.equal(decide([assets[0], { ...assets[1], semantics: { relation: 'conflict' } }]).reason, 'composition_conflict');
  });

  it('requires the reviewed template to cover medication as well as negation', () => {
    const sourceText = '不用阿司匹林';
    const assetIdentity = {
      assetId: 'sha256:reviewed', reviewVersion: 'image-v1',
      reviewStatus: 'approved_equivalent', abstainEligibility: true
    };
    const candidates = [{ assetIdentity }];
    const template = { sourceText, reviewVersion: 'template-v1', assets: [assetIdentity] };
    const decide = risks => assessCompositionRelease({
      sourceText, candidates, approvedTemplates: [{ ...template, risks }]
    });

    assert.equal(decide(['negation']).reason, 'reviewed_template_missing');
    assert.deepEqual(decide(['negation', 'medication']), {
      decision: 'approved_equivalent', reviewVersion: 'template-v1'
    });
  });
});
