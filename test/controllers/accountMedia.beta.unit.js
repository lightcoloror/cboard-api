'use strict';

const assert = require('assert').strict;
const { promises: fs } = require('fs');
const { tmpdir } = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const swaggerTools = require('swagger-tools');
const YAML = require('yamljs');
const { MAX_FILE_BYTES } = require('../../api/helpers/accountMediaStorage');
const { accountMediaSwaggerMetadata } = require('../../api/helpers/accountMediaMultipart');
const { getAccountMedia, uploadAccountMedia } = require('../../api/controllers/media');
const { createHttpErrorHandler } = require('../../api/helpers/httpErrorResponse');

const OWNER = '100000000000000000000001';
const OTHER = '200000000000000000000002';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jKUgAAAAASUVORK5CYII=',
  'base64'
);

describe('Beta account media HTTP', function() {
  let app;
  let root;
  const originalRoot = process.env.BETA_ACCOUNT_MEDIA_ROOT;
  const originalTrial = process.env.CARE_PUBLIC_TRIAL_ENABLED;
  const originalAzure = process.env.AZURE_STORAGE_CONNECTION_STRING;

  before(function(done) {
    app = express();
    swaggerTools.initializeMiddleware(YAML.load('./api/swagger/swagger.yaml'), middleware => {
      app.use(accountMediaSwaggerMetadata(middleware.swaggerMetadata()));
      app.use(middleware.swaggerSecurity({
        Bearer(req, _definition, token, next) {
          if (token === 'Bearer owner' || token === 'Bearer another-session' || token === 'Bearer other') {
            req.user = { id: { toString: () => token === 'Bearer other' ? OTHER : OWNER } };
            return next();
          }
          next(Object.assign(new Error('Denied'), { statusCode: 401 }));
        }
      }));
      app.post('/media', uploadAccountMedia);
      app.get('/media/:mediaId', getAccountMedia);
      app.use(createHttpErrorHandler());
      done();
    });
  });

  beforeEach(async function() {
    root = await fs.mkdtemp(path.join(process.env.TEST_TMP_ROOT || tmpdir(), 'account-media-'));
    process.env.BETA_ACCOUNT_MEDIA_ROOT = root;
    process.env.CARE_PUBLIC_TRIAL_ENABLED = 'false';
    delete process.env.AZURE_STORAGE_CONNECTION_STRING;
  });

  afterEach(async function() {
    for (const [name, original] of [['BETA_ACCOUNT_MEDIA_ROOT', originalRoot],
      ['CARE_PUBLIC_TRIAL_ENABLED', originalTrial], ['AZURE_STORAGE_CONNECTION_STRING', originalAzure]]) {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    }
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  function upload(bytes = png) {
    return request(app).post('/media').set('Authorization', 'Bearer owner')
      .attach('file', bytes, { filename: 'photo.png', contentType: 'image/png' });
  }

  it('returns a stable URL and serves actual bytes only to the owner with Bearer authorization', async function() {
    const uploaded = await upload().expect(200);
    assert.match(uploaded.body.url, /^\/api\/media\/[a-f0-9-]+\.png$/);
    const url = uploaded.body.url.slice('/api'.length);
    const response = await request(app).get(url).set('Authorization', 'Bearer another-session')
      .expect('Content-Type', 'image/png').expect('X-Content-Type-Options', 'nosniff').expect(200);
    assert.deepEqual(response.body, png);
    const partial = await request(app).get(url).set('Authorization', 'Bearer owner')
      .set('Range', 'bytes=0-7').expect(206);
    assert.deepEqual(partial.body, png.subarray(0, 8));
    await request(app).get(url).set('Authorization', 'Bearer other').expect(404);
    await request(app).get(url).expect(401);
    await request(app).get('/media/missing').set('Authorization', 'Bearer owner').expect(404);
  });

  it('admits exactly 5 MB, rejects one more byte with 413 and leaves no partial file', async function() {
    const exact = Buffer.alloc(MAX_FILE_BYTES);
    png.copy(exact);
    await upload(exact).expect(200);
    const oversized = Buffer.alloc(MAX_FILE_BYTES + 1);
    png.copy(oversized);
    const rejected = await upload(oversized).expect(413);
    assert.deepEqual(rejected.body, {
      code: 'MEDIA_FILE_TOO_LARGE', message: '单个文件不能超过 5 MB'
    });
    assert.equal((await fs.readdir(path.join(root, OWNER))).length, 1);
  });

  it('serializes concurrent writes at the 150 MB account boundary', async function() {
    this.timeout(10000);
    const directory = path.join(root, OWNER);
    await fs.mkdir(directory);
    for (let i = 0; i < 29; i += 1) {
      const file = await fs.open(path.join(directory, i.toString(16).padStart(36, '0') + '.png'), 'wx');
      try {
        await file.truncate(MAX_FILE_BYTES);
      } finally {
        await file.close();
      }
    }
    await fs.writeFile(path.join(directory, '.upload-interrupted'), png);
    const exact = Buffer.alloc(MAX_FILE_BYTES);
    png.copy(exact);
    const responses = await Promise.all([upload(exact), upload(exact)]);
    assert.deepEqual(responses.map(value => value.status).sort(), [200, 413]);
    assert.deepEqual(responses.find(value => value.status === 413).body, {
      code: 'MEDIA_QUOTA_EXCEEDED', message: '此账号的媒体存储已达到 150 MB 上限'
    });
    assert.equal((await fs.readdir(directory)).length, 30);
    await upload().expect(413);
    await request(app).post('/media').set('Authorization', 'Bearer other')
      .attach('file', png, 'other.png').expect(200);
  });

  it('checks authorization before parsing and rejects malformed multipart, extra fields and spoofed media', async function() {
    await request(app).post('/media').set('Content-Type', 'multipart/form-data')
      .send('malformed').expect(401);
    await request(app).post('/media').set('Authorization', 'Bearer owner')
      .set('Content-Type', 'multipart/form-data').send('malformed').expect(400);
    await request(app).post('/media').set('Authorization', 'Bearer owner')
      .attach('file', png, 'good.png').field('extra', 'field').expect(400);
    await request(app).post('/media').set('Authorization', 'Bearer owner')
      .attach('file', png, 'good.png').attach('file', png, 'extra.png').expect(400);
    await upload(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')).expect(400);
    assert.deepEqual(await fs.readdir(root), []);
  });
});
