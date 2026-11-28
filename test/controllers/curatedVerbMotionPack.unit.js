'use strict';

const chai = require('chai');
const fs = require('fs');
const path = require('path');
const { createCuratedPictogramPack } = require('../../api/helpers/curatedPictogramPack');
const { createPictogramSearch } = require('../../api/helpers/pictogramSearch');
const { validateAnimatedGifBuffer } = require('../../api/helpers/pictogramImage');

const expect = chai.expect;

describe('Curated 30 verb micro-animations pack', function() {
  this.timeout(20000);

  const pack = createCuratedPictogramPack();
  const manifestPath = path.resolve(__dirname, '../../api/data/curatedPictogramPack/manifest.v1.json');
  const assetsDir = path.resolve(__dirname, '../../api/data/curatedPictogramPack/assets');

  it('contains all 30 validated 4-frame GIF89a and animated SVG verb entries alongside static entries', async function() {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const motionEntries = manifest.assets.filter(a => a.tier === 'L0a_local_mulberry_motion');
    const staticReady = manifest.assets.filter(a => a.tier !== 'L0a_local_mulberry_motion' && a.readyForSelfHost === true);

    expect(staticReady).to.have.length(37);
    expect(motionEntries).to.have.length(30);

    for (const entry of motionEntries) {
      expect(entry.readyForSelfHost).to.equal(true);
      expect(entry.classification).to.equal('passed_top1_exact');
      expect(entry.mediaType).to.equal('gif');
      expect(entry.license).to.equal('CC BY-SA 2.0');

      const loaded = await pack.loadImage(entry.slug);
      expect(loaded.contentType).to.equal('image/gif');
      const gifCheck = await validateAnimatedGifBuffer(loaded.buffer);
      expect(gifCheck.valid, `${entry.slug} invalid GIF`).to.equal(true);
      expect(gifCheck.pages).to.be.within(2, 4);

      const svgPath = path.join(assetsDir, path.basename(entry.animatedSvgFile));
      expect(fs.existsSync(svgPath), `Missing animated SVG for ${entry.slug}`).to.equal(true);
      const svgText = fs.readFileSync(svgPath, 'utf8');
      expect(svgText).to.include('<svg');
      expect(svgText).to.include('prefers-reduced-motion');
    }
  });

  it('serves animated verb pictograms ahead of remote lookup with Mulberry attribution and mediaType gif', async function() {
    const search = createPictogramSearch({
      enableCuratedPack: true,
      http: { get: async () => { throw new Error('network should not be called'); } }
    });

    for (const token of ['开窗', '关窗', '喝水', '倒热水', '别吃药', '测血压']) {
      const results = await search.searchRuntimePictograms([token]);
      expect(results.length).to.be.at.least(1);
      const top = results[0].pictogram;
      expect(top.mediaType).to.equal('gif');
      expect(top.source.provider).to.equal('mulberry');
      expect(top.source.license).to.equal('CC BY-SA 2.0');
      expect(top.imageUrl).to.match(/^\/pictograms\/curated\/[a-z0-9_]+\/image$/);
    }

    // Legacy static glasses_case still works unchanged
    const gc = await search.searchRuntimePictograms(['眼镜盒']);
    expect(gc[0].pictogram.imageUrl).to.equal('/pictograms/curated/glasses_case/image');
  });
});
