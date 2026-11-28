'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { expect } = require('chai');

const {
  getMulberryVisualFingerprint,
  searchMulberryParts,
  scoreSiglipInt8TopK
} = require('../../api/helpers/mulberryPartIndex');

const DATA_DIR = path.resolve(__dirname, '../../api/data');

function dequantizeRow(binBuf, meta, partId) {
  const idx = meta.partIds.indexOf(partId);
  expect(idx).to.be.at.least(0);
  const { dim, scales } = meta;
  const vec = new Array(dim);
  const offset = idx * dim;
  const scale = scales[idx];
  for (let d = 0; d < dim; d += 1) {
    vec[d] = binBuf.readInt8(offset + d) * scale;
  }
  return vec;
}

describe('Mulberry 3,436 multimodal visual fingerprints + SigLIP/BGE int8 retrieval', function() {
  it('loads all 3,436 visual fingerprints, SigLIP int8, and VisualDesc BGE int8 artifacts', function() {
    const fpGz = path.join(DATA_DIR, 'mulberryVisualFingerprints.json.gz');
    const sigMetaPath = path.join(DATA_DIR, 'mulberryVisualSiglipMeta.json');
    const sigBinPath = path.join(DATA_DIR, 'mulberryVisualSiglipInt8.bin');
    const vBgeMetaPath = path.join(DATA_DIR, 'mulberryVisualDescBgeMeta.json');
    const vBgeBinPath = path.join(DATA_DIR, 'mulberryVisualDescBgeInt8.bin');

    expect(fs.existsSync(fpGz)).to.equal(true);
    expect(fs.existsSync(sigMetaPath)).to.equal(true);
    expect(fs.existsSync(sigBinPath)).to.equal(true);
    expect(fs.existsSync(vBgeMetaPath)).to.equal(true);
    expect(fs.existsSync(vBgeBinPath)).to.equal(true);

    const fpDoc = JSON.parse(zlib.gunzipSync(fs.readFileSync(fpGz)).toString('utf8'));
    const sigMeta = JSON.parse(fs.readFileSync(sigMetaPath, 'utf8'));
    const vBgeMeta = JSON.parse(fs.readFileSync(vBgeMetaPath, 'utf8'));

    expect(fpDoc.count).to.equal(3436);
    expect(Object.keys(fpDoc.byPartId)).to.have.length(3436);
    expect(sigMeta.count).to.equal(3436);
    expect(sigMeta.dim).to.equal(768);
    expect(fs.statSync(sigBinPath).size).to.equal(3436 * 768);
    expect(vBgeMeta.count).to.equal(3436);
    expect(vBgeMeta.dim).to.equal(512);
    expect(fs.statSync(vBgeBinPath).size).to.equal(3436 * 512);

    const glassesFp = getMulberryVisualFingerprint('glasses');
    expect(glassesFp).to.be.an('object');
    expect(glassesFp.visualDesc).to.be.a('string').and.not.equal('');
  });

  it('enforces mustNotRepresent hard negatives for 眼镜盒, 盒子, and 眼镜 in <25ms per query warm', function() {
    // Warm up lazy in-memory caches as in the live API server process
    searchMulberryParts('水', { allowSuspect: true, limit: 1 });
    const t0 = Date.now();
    const resCase = searchMulberryParts('眼镜盒', { allowSuspect: true, limit: 25 });
    const caseMs = Date.now() - t0;

    const t1 = Date.now();
    const resBox = searchMulberryParts('盒子', { allowSuspect: true, limit: 25 });
    const boxMs = Date.now() - t1;

    const t2 = Date.now();
    const resGlasses = searchMulberryParts('眼镜', { allowSuspect: true, limit: 25 });
    const glassesMs = Date.now() - t2;

    expect(caseMs).to.be.below(25);
    expect(boxMs).to.be.below(25);
    expect(glassesMs).to.be.below(25);

    const caseFiles = resCase.candidates.map(c => c.file);
    const boxFiles = resBox.candidates.map(c => c.file);
    const glassesFiles = resGlasses.candidates.map(c => c.file);

    expect(caseFiles).to.not.include('box_,_to.svg');
    expect(caseFiles).to.not.include('eye.svg');
    expect(boxFiles).to.not.include('box_,_to.svg');
    expect(glassesFiles).to.not.include('wine_glass.svg');
    expect(glassesFiles).to.not.include('glass.svg');
  });

  it('supports SigLIP Top-K and RRF multimodal search under 25ms warm', function() {
    const bgeMeta = JSON.parse(
      fs.readFileSync(path.join(DATA_DIR, 'mulberrySymbolPartBgeMeta.json'), 'utf8')
    );
    const bgeBin = fs.readFileSync(path.join(DATA_DIR, 'mulberrySymbolPartBgeInt8.bin'));
    const sigMeta = JSON.parse(
      fs.readFileSync(path.join(DATA_DIR, 'mulberryVisualSiglipMeta.json'), 'utf8')
    );
    const sigBin = fs.readFileSync(path.join(DATA_DIR, 'mulberryVisualSiglipInt8.bin'));

    const targetId = bgeMeta.partIds.includes('glasses') ? 'glasses' : bgeMeta.partIds[0];
    const queryVec = dequantizeRow(bgeBin, bgeMeta, targetId);
    const sigVec = dequantizeRow(sigBin, sigMeta, targetId);

    // Warm up dense BGE + VisualDesc BGE + SigLIP int8 buffers
    scoreSiglipInt8TopK(sigVec, { limit: 1, allowSuspect: true });
    searchMulberryParts('眼镜', { queryVector: queryVec, siglipQueryVector: sigVec, limit: 1, allowSuspect: true });

    const tSig = Date.now();
    const sigTop = scoreSiglipInt8TopK(sigVec, { limit: 5, allowSuspect: true });
    const sigElapsedMs = Date.now() - tSig;

    const tSearch = Date.now();
    const searchRes = searchMulberryParts('眼镜', {
      queryVector: queryVec,
      siglipQueryVector: sigVec,
      limit: 5,
      allowSuspect: true
    });
    const searchElapsedMs = Date.now() - tSearch;

    expect(sigElapsedMs).to.be.below(25);
    expect(searchElapsedMs).to.be.below(25);
    expect(sigTop.length).to.be.greaterThan(0);
    expect(sigTop[0].partId).to.equal(targetId);
    expect(sigTop[0].visualDesc).to.be.a('string').and.not.equal('');
    expect(searchRes.candidates.length).to.be.greaterThan(0);
    expect(searchRes.candidates[0].partId).to.equal(targetId);
    expect(searchRes.candidates[0].visualDesc).to.be.a('string').and.not.equal('');
  });
});
