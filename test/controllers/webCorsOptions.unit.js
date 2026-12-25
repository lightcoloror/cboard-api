'use strict';

const { expect } = require('chai');
const cors = require('cors');
const express = require('express');
const request = require('supertest');
const webCorsOptions = require('../../api/helpers/webCorsOptions');

const stable = 'https://app.example.test';
const beta = 'https://beta.example.test';
const ios = 'capacitor://ios.example.test';
const builder = 'https://builder.example.test';

const EXPECTED_EXPOSED_HEADERS = [
  'Request-Context',
  'RateLimit-Limit',
  'RateLimit-Remaining',
  'Retry-After',
  'X-Monthly-Quota-Limit',
  'X-Monthly-Quota-Remaining',
  'X-RateLimit-Scope'
];

const EXPECTED_APP_EXPOSED_HEADERS = [
  ...EXPECTED_EXPOSED_HEADERS,
  'Upload-Offset',
  'Upload-Length',
  'Upload-Status',
  'Audio-Receipt',
  'Recognition-Id',
  'Recognition-Status'
];

function createApp(env, optionsFactory = webCorsOptions) {
  const app = express();
  app.use(cors(optionsFactory(env)));
  app.get('/', (_req, res) => res.sendStatus(200));
  return app;
}

describe('Web channel CORS', function() {
  it('allows browser preflight from both configured origins and rejects a lookalike', async function() {
    const app = createApp({ CBOARD_APP_URL: stable, CBOARD_BETA_APP_URL: beta });
    for (const origin of [stable, beta]) {
      await request(app)
        .options('/')
        .set('Origin', origin)
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'authorization,content-type')
        .expect(204)
        .expect('Access-Control-Allow-Origin', origin)
        .expect('Access-Control-Allow-Headers', 'authorization,content-type');
    }
    const rejected = await request(app).get('/').set('Origin', `${beta}.invalid`);
    expect(rejected.headers).not.to.have.property('access-control-allow-origin');
  });

  it('keeps the existing single-origin configuration usable without enabling beta', async function() {
    const app = createApp({ CBOARD_APP_URL: stable });
    await request(app).get('/').set('Origin', stable).expect('Access-Control-Allow-Origin', stable);
    const rejected = await request(app).get('/').set('Origin', beta);
    expect(rejected.headers).not.to.have.property('access-control-allow-origin');
  });

  it('allows CBOARD_IOS_APP_URL and CBUILDER_APP_URL, filters empty origins, and exposes expected headers', async function() {
    const env = {
      CBOARD_APP_URL: stable,
      CBOARD_BETA_APP_URL: '',
      CBOARD_IOS_APP_URL: ios,
      CBUILDER_APP_URL: builder
    };
    const options = webCorsOptions(env);
    expect(options.origin).to.deep.equal([stable, ios, builder]);
    expect(options.exposedHeaders).to.deep.equal(EXPECTED_EXPOSED_HEADERS);

    const app = createApp(env);
    for (const origin of [stable, ios, builder]) {
      const response = await request(app)
        .get('/')
        .set('Origin', origin)
        .expect(200)
        .expect('Access-Control-Allow-Origin', origin);
      expect(response.headers['access-control-expose-headers']).to.equal(
        EXPECTED_EXPOSED_HEADERS.join(',')
      );
    }

    for (const blocked of [beta, `${ios}.invalid`, `${builder}.invalid`]) {
      const rejected = await request(app).get('/').set('Origin', blocked);
      expect(rejected.headers).not.to.have.property('access-control-allow-origin');
    }
  });

  it('deduplicates merged app CORS exposed headers while preserving the four-origin allowlist', async function() {
    const env = {
      CBOARD_APP_URL: stable,
      CBOARD_BETA_APP_URL: beta,
      CBOARD_IOS_APP_URL: ios,
      CBUILDER_APP_URL: builder
    };
    const options = webCorsOptions.createAppCorsOptions(env);
    expect(options.origin).to.deep.equal([stable, beta, ios, builder]);
    expect(options.exposedHeaders).to.deep.equal(EXPECTED_APP_EXPOSED_HEADERS);
    expect(options.exposedHeaders).to.have.lengthOf(13);
    expect(new Set(options.exposedHeaders).size).to.equal(13);

    const app = createApp(env, webCorsOptions.createAppCorsOptions);
    for (const origin of [stable, beta, ios, builder]) {
      const response = await request(app)
        .get('/')
        .set('Origin', origin)
        .expect(200)
        .expect('Access-Control-Allow-Origin', origin);
      const exposed = response.headers['access-control-expose-headers']
        .split(',')
        .map(header => header.trim())
        .filter(Boolean);
      expect(exposed).to.deep.equal(EXPECTED_APP_EXPOSED_HEADERS);
      expect(new Set(exposed).size).to.equal(13);
    }

    for (const blocked of [`${stable}.invalid`, `${beta}.invalid`, `${ios}.invalid`, `${builder}.invalid`]) {
      const rejected = await request(app).get('/').set('Origin', blocked);
      expect(rejected.headers).not.to.have.property('access-control-allow-origin');
    }
  });
});
