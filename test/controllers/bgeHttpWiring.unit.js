'use strict';

const chai = require('chai');
const { createHttpBgeEmbedder } = require('../../api/helpers/mulberryBgeEmbedder');
const { getFamilyCompositionRuntime } = require('../../api/helpers/familyPictogramComposition');

const expect = chai.expect;

describe('HTTP BGE embedder wiring for familyPictogramComposition', function() {
  it('calls OpenAI-compatible /embeddings HTTP server and normalizes 512-dim vector', async function() {
    const fakeVec = Array.from({ length: 512 }, (_, i) => (i === 0 ? 1 : 0));
    const seen = [];
    const embedder = createHttpBgeEmbedder({
      url: 'http://127.0.0.1:19031/embeddings',
      fetchImpl: async (url, init) => {
        seen.push({ url, body: JSON.parse(init.body) });
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [{ embedding: fakeVec }] })
        };
      }
    });

    const vec = await embedder.embed('倒热水');
    expect(vec).to.be.instanceof(Float32Array);
    expect(vec).to.have.length(512);
    expect(vec[0]).to.equal(1);
    expect(seen).to.have.length(1);
    expect(seen[0].url).to.equal('http://127.0.0.1:19031/embeddings');
    expect(seen[0].body.input).to.equal('倒热水');
  });

  it('wires getFamilyCompositionRuntime when PICTOGRAM_BGE_HTTP_URL is provided', function() {
    const runtime = getFamilyCompositionRuntime({
      COMMUNICATION_PICTOGRAM_COMPOSITION_ENABLED: 'true',
      CARE_NEXT_ENABLED: 'true',
      COMMUNICATION_PICTOGRAM_COMPOSITION_DB: ':memory:',
      PICTOGRAM_BGE_HTTP_URL: 'http://127.0.0.1:19031/embeddings'
    });
    expect(runtime).to.be.an('object');
    expect(runtime.draft).to.be.a('function');
  });
});
