'use strict';

const { createHash } = require('crypto');
const bodyParser = require('body-parser');
const chai = require('chai');
const express = require('express');
const request = require('supertest');
const swaggerTools = require('swagger-tools');
const YAML = require('yamljs');

const pictogramSearch = require('../../api/helpers/pictogramSearch');

const expect = chai.expect;

describe('Pictogram routes', function() {
  let app;
  let originalCompare;
  let originalSearch;
  let originalLoadImage;
  let originalLoadGlobalSymbolsImage;
  let originalLoadOpenSymbolsImage;
  let originalSearchGlobalSymbols;

  before(function(done) {
    originalCompare = pictogramSearch.comparePictograms;
    originalSearch = pictogramSearch.searchRuntimePictograms;
    originalLoadImage = pictogramSearch.loadArasaacImage;
    originalLoadGlobalSymbolsImage = pictogramSearch.loadGlobalSymbolsImage;
    originalLoadOpenSymbolsImage = pictogramSearch.loadOpenSymbolsImage;
    originalSearchGlobalSymbols = pictogramSearch.searchGlobalSymbolsLabels;
    app = express();
    app.use(bodyParser.json());

    swaggerTools.initializeMiddleware(
      YAML.load('./api/swagger/swagger.yaml'),
      function initialize(middleware) {
        app.use(middleware.swaggerMetadata());
        app.use(middleware.swaggerValidator());
        app.use(
          middleware.swaggerRouter({
            controllers: './test/fixtures/pictogramControllers',
            useStubs: false
          })
        );
        done();
      }
    );
  });

  afterEach(function() {
    pictogramSearch.comparePictograms = originalCompare;
    pictogramSearch.searchRuntimePictograms = originalSearch;
    pictogramSearch.loadArasaacImage = originalLoadImage;
    pictogramSearch.loadGlobalSymbolsImage = originalLoadGlobalSymbolsImage;
    pictogramSearch.loadOpenSymbolsImage = originalLoadOpenSymbolsImage;
    pictogramSearch.searchGlobalSymbolsLabels = originalSearchGlobalSymbols;
  });

  it('exposes the bounded missing-word search through Swagger routing', async function() {
    pictogramSearch.searchRuntimePictograms = async function search(tokens) {
      return [{ token: tokens[0], pictogram: { id: 'runtime-test' } }];
    };

    const response = await request(app)
      .post('/pictograms/search')
      .send({ tokens: ['苹果'] })
      .expect('Content-Type', /json/)
      .expect(200);

    expect(response.body.results[0].token).to.equal('苹果');
  });

  it('routes explicit comparison requests without changing legacy requests', async function() {
    const saved = pictogramSearch.comparePictograms;
    try {
      pictogramSearch.comparePictograms = async tokens => ({ results: [], completedTokens: tokens });
      const response = await request(app).post('/pictograms/search')
        .send({ tokens: ['水'], compareLibraries: true }).expect(200);
      expect(response.body.completedTokens).to.deep.equal(['水']);
    } finally { pictogramSearch.comparePictograms = saved; }
  });

  it('returns the original token sequence when a risky composition abstains', async function() {
    pictogramSearch.searchRuntimePictograms = async () => [];
    const response = await request(app)
      .post('/pictograms/search')
      .send({ tokens: ['你', '递给', '我'] })
      .expect(200);
    expect(response.body).to.deep.equal({
      results: [],
      composition: {
        decision: 'abstain',
        reason: 'reviewed_template_missing',
        fallbackText: '你递给我'
      }
    });
  });

  it('passes the requested digest to the image proxy', async function() {
    const sha256 = 'a'.repeat(64);
    pictogramSearch.loadArasaacImage = async (id, options) => {
      expect(id).to.equal('123');
      expect(options.expectedSha256).to.equal(sha256);
      throw Object.assign(new Error('Pictogram bytes changed'), { status: 409 });
    };
    await request(app).get('/pictograms/arasaac/123/image').query({ sha256 }).expect(409);
    await request(app).get('/pictograms/arasaac/123/image').query({ sha256: 'invalid' }).expect(400);
  });

  it('returns digest-bound comparison results and rejects changed proxy bytes', async function() {
    const asset = Buffer.from('comparison image fixture');
    let proxyBytes = asset;
    const search = pictogramSearch.createPictogramSearch({
      reviewer: null,
      opensymbolsSecret: '',
      globalSymbolsApiKey: '',
      http: { get: async url => url.includes('static.arasaac.org')
        ? { data: proxyBytes, headers: { 'content-type': 'image/png' } }
        : { data: [{ _id: 37828, keywords: [{ keyword: '安静' }] }] } }
    });
    pictogramSearch.comparePictograms = search.comparePictograms;
    pictogramSearch.loadArasaacImage = search.loadArasaacImage;
    const response = await request(app).post('/pictograms/search')
      .send({ tokens: ['安静'], compareLibraries: true }).expect(200);
    const card = response.body.results.find(row => row.pictogram.source.originalId === '37828').pictogram;
    const digest = createHash('sha256').update(asset).digest('hex');
    expect(card.assetIdentity.sha256).to.equal(digest);
    expect(card.assetIdentity.abstainEligibility).to.equal(false);
    expect(card.imageUrl).to.equal('/pictograms/arasaac/37828/image?sha256=' + digest);
    const imageResponse = await request(app).get(card.imageUrl).expect(200);
    expect(imageResponse.body).to.deep.equal(asset);
    proxyBytes = Buffer.from('updated comparison image fixture');
    await request(app).get(card.imageUrl).expect(409);
  });

  it('rejects unsafe proxy ids at the public contract boundary', async function() {
    await request(app)
      .get('/pictograms/arasaac/not-a-number/image')
      .expect(400);
  });

  it('returns a validated image with cache headers', async function() {
    pictogramSearch.loadArasaacImage = async function loadImage() {
      return { buffer: Buffer.from('png'), contentType: 'image/png' };
    };

    const response = await request(app)
      .get('/pictograms/arasaac/123/image')
      .expect('Content-Type', /image\/png/)
      .expect('Cache-Control', /max-age=86400/)
      .expect(200);

    expect(response.body.toString()).to.equal('png');
  });

  it('routes an HMAC-shaped OpenSymbols image token with cache headers', async function() {
    pictogramSearch.loadOpenSymbolsImage = async function loadImage() {
      return {
        buffer: Buffer.from('png'),
        contentType: 'image/png'
      };
    };
    const token = `candidate.${'a'.repeat(32)}`;

    const response = await request(app)
      .get(`/pictograms/opensymbols/${token}/image`)
      .expect('Content-Type', /image\/png/)
      .expect('Cache-Control', /max-age=86400/)
      .expect(200);

    expect(response.body.toString()).to.equal('png');
  });

  it('routes the bounded Global Symbols editor search', async function() {
    pictogramSearch.searchGlobalSymbolsLabels = async function search() {
      return [{ id: 42, text: 'apple', picto: { id: 314 } }];
    };

    const response = await request(app)
      .post('/pictograms/globalsymbols/search')
      .send({ query: 'apple', language: 'eng', limit: 5 })
      .expect('Content-Type', /json/)
      .expect(200);

    expect(response.body.results[0]).to.include({ id: 42, text: 'apple' });
  });

  it('routes an HMAC-shaped Global Symbols image token with cache headers', async function() {
    pictogramSearch.loadGlobalSymbolsImage = async function loadImage() {
      return { buffer: Buffer.from('png'), contentType: 'image/png' };
    };
    const token = `candidate.${'a'.repeat(32)}`;

    const response = await request(app)
      .get(`/pictograms/globalsymbols/${token}/image`)
      .expect('Content-Type', /image\/png/)
      .expect('Cache-Control', /max-age=86400/)
      .expect(200);

    expect(response.body.toString()).to.equal('png');
  });
});
