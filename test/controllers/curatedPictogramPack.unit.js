'use strict';

const chai = require('chai');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createCuratedPictogramPack } = require('../../api/helpers/curatedPictogramPack');
const { createPictogramSearch, loadCuratedImage } = require('../../api/helpers/pictogramSearch');
const { normalizePublicPictogramAttribution } = require('../../api/helpers/pictogramAttribution');

const expect = chai.expect;

describe('Curated pictogram pack (L0a/L0b local self-hosted)', function() {
  it('loads all readyForSelfHost manifest assets cleanly and serves PNG/GIF images', async function() {
    const pack = createCuratedPictogramPack();
    const manifestPath = path.resolve(__dirname, '../../api/data/curatedPictogramPack/manifest.v1.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const readyAssets = manifest.assets.filter(a => a.readyForSelfHost && a.classification === 'passed_top1_exact');

    expect(readyAssets.length).to.equal(67);
    expect(pack.listSlugs()).to.have.length(readyAssets.length);

    const png = await loadCuratedImage('hospital');
    expect(png.contentType).to.equal('image/png');
    expect(png.buffer.subarray(0, 8)).to.deep.equal(Buffer.from('89504e470d0a1a0a', 'hex'));

    const gif = await loadCuratedImage('use_umbrella');
    expect(gif.contentType).to.equal('image/gif');
    expect(gif.buffer.subarray(0, 3).toString('ascii')).to.equal('GIF');
  });

  it('rejects invalid slugs with 400 and missing slugs with 404', async function() {
    const pack = createCuratedPictogramPack();
    let badError;
    try {
      await pack.loadImage('../etc/passwd');
    } catch (err) {
      badError = err;
    }
    expect(badError && badError.status).to.equal(400);

    let missingError;
    try {
      await pack.loadImage('nonexistent_slug_xyz');
    } catch (err) {
      missingError = err;
    }
    expect(missingError && missingError.status).to.equal(404);
  });

  it('resolves curated L0a/L0b terms and aliases locally with zero outbound HTTP calls', async function() {
    let outboundCalls = 0;
    const search = createPictogramSearch({
      enableCuratedPack: true,
      http: {
        get: async () => {
          outboundCalls += 1;
          throw new Error('must not call overseas providers on curated hit');
        },
        post: async () => {
          outboundCalls += 1;
          throw new Error('must not call overseas providers on curated hit');
        }
      }
    });

    const tokens = ['医院', '冷', '枕头', '头晕', '助行器', '下楼', '发烧', '看电视', '拒绝吃药'];
    const results = await search.searchRuntimePictograms(tokens);

    expect(outboundCalls).to.equal(0);
    expect(results.map(r => r.token)).to.deep.equal(tokens);

    const hospital = results.find(r => r.token === '医院').pictogram;
    expect(hospital.imageUrl).to.equal('/pictograms/curated/hospital/image');
    expect(hospital.source.provider).to.equal('tuyujia-curated');
    expect(normalizePublicPictogramAttribution(hospital.source)).to.not.equal(null);

    const walkingFrame = results.find(r => r.token === '助行器').pictogram;
    expect(walkingFrame.imageUrl).to.equal('/pictograms/curated/walking_frame/image');
    expect(walkingFrame.source.provider).to.equal('mulberry');
    expect(walkingFrame.source.license).to.equal('CC BY-SA 2.0');
  });

  it('falls back to upstream providers when a token is absent from the curated pack', async function() {
    const requestedUrls = [];
    const search = createPictogramSearch({
      enableCuratedPack: true,
      http: {
        get: async url => {
          requestedUrls.push(url);
          if (url.includes('/zh/bestsearch/')) {
            return { data: [{ _id: 9876, keywords: [{ keyword: '未收录词' }] }] };
          }
          return { data: [] };
        }
      }
    });

    const results = await search.searchRuntimePictograms(['未收录词']);
    expect(requestedUrls.some(u => u.includes('api.arasaac.org'))).to.equal(true);
    expect(results).to.have.length(1);
    expect(results[0].pictogram.imageUrl).to.equal('/pictograms/arasaac/9876/image');
  });

  it('exposes audited lookup helpers and fails closed with 422 on tampered curated bytes', async function() {
    const pack = createCuratedPictogramPack();
    const glassesCase = pack.getEntryBySlug('glasses_case');
    expect(glassesCase).to.be.an('object');
    expect(glassesCase.term).to.equal('眼镜盒');
    expect(glassesCase.containsReadableText).to.equal(false);
    expect(pack.getEntryByPackagedFile('glasses.png').slug).to.equal('glasses');
    expect(pack.getEntryBySlug('nonexistent_slug_xyz')).to.equal(null);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'curated-tamper-'));
    try {
      const assetsDir = path.join(tmpRoot, 'assets');
      fs.mkdirSync(assetsDir, { recursive: true });
      const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
      fs.writeFileSync(path.join(assetsDir, 'sample.png'), pngBytes);
      fs.writeFileSync(
        path.join(tmpRoot, 'manifest.v1.json'),
        JSON.stringify({
          assets: [
            {
              term: '示例',
              slug: 'sample',
              tier: 'L0b_pregenerated_static',
              readyForSelfHost: true,
              classification: 'passed_top1_exact',
              containsReadableText: false,
              packagedFile: 'assets/sample.png',
              auditSha256: crypto.createHash('sha256').update(Buffer.from('different-bytes')).digest('hex')
            },
            {
              term: '未审核',
              slug: 'unaudited',
              tier: 'L0b_pregenerated_static',
              readyForSelfHost: false,
              classification: 'needs_review',
              packagedFile: 'assets/sample.png',
              auditSha256: crypto.createHash('sha256').update(pngBytes).digest('hex')
            }
          ]
        })
      );
      const customPack = createCuratedPictogramPack({ packDir: tmpRoot });
      expect(customPack.getEntryBySlug('unaudited')).to.equal(null);
      let mismatchError;
      try {
        await customPack.loadImage('sample');
      } catch (err) {
        mismatchError = err;
      }
      expect(mismatchError && mismatchError.status).to.equal(422);
      expect(mismatchError && mismatchError.code).to.equal('PICTOGRAM_REVIEW_ASSET_MISMATCH');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
