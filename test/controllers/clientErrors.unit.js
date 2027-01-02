'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const chai = require('chai');
const express = require('express');
const request = require('supertest');
const swaggerTools = require('swagger-tools');
const YAML = require('yamljs');

const {
  ALLOWED_FIELDS,
  MAX_MESSAGE_LENGTH,
  MAX_PAYLOAD_BYTES,
  MAX_STACK_LINES,
  createClientErrorSink,
  createClientErrorsRouter,
  normalizeClientErrorReport
} = require('../../api/helpers/clientErrors');
const clientErrorsController = require('../../api/controllers/clientErrors');

const expect = chai.expect;

describe('Privacy-compliant client error intake (POST /api/client-errors)', function() {
  function buildTestApp(options = {}) {
    const app = express();
    app.set('trust proxy', false);
    const router = createClientErrorsRouter({
      env: {
        NODE_ENV: 'test',
        CLIENT_ERROR_REPORT_RATE_LIMIT_POINTS: String(options.rateLimitPoints || 5),
        CLIENT_ERROR_REPORT_RATE_LIMIT_DURATION_SEC: '60',
        ...(options.env || {})
      },
      environment: 'test',
      now: options.now,
      sink: options.sink,
      limiter: options.limiter
    });
    app.use('/api/client-errors', router);
    return { app, router };
  }

  it('accepts valid anonymous Web/WeApp/Beta reports with 202 and isolates test storage in memory', async function() {
    const { app, router } = buildTestApp();
    expect(router.sink.mode).to.equal('memory');

    for (const channel of ['web', 'weapp', 'beta']) {
      const res = await request(app)
        .post('/api/client-errors')
        .send({
          appVersion: '2027.01.02-rc1',
          channel,
          route: '/board/main',
          errorName: 'TypeError',
          errorCode: 'ERR_RENDER',
          message: 'Cannot read property label of undefined',
          stack: 'TypeError: boom\n    at render (https://app.tuyujia.com.cn/static/js/board.js:42:13)',
          platform: 'wechat-ios',
          timestamp: new Date().toISOString()
        })
        .expect(202);

      expect(res.headers['cache-control']).to.equal('no-store');
      expect(res.headers['x-content-type-options']).to.equal('nosniff');
      expect(res.body).to.include({ accepted: true });
      expect(res.body.id).to.match(/^[a-f0-9]{16}$/);
      expect(res.body.receivedAt).to.be.a('string');
      expect(res.body).not.to.have.any.keys('message', 'stack', 'route');
    }

    const entries = router.sink.getEntries();
    expect(entries).to.have.lengthOf(3);
    expect(entries.map(item => item.channel)).to.deep.equal(['web', 'weapp', 'beta']);
  });

  it('enforces strict field whitelist and strips PII, Authorization, tokens, base64, dialogue, and stack excess', async function() {
    const { app, router } = buildTestApp();
    const originalLog = console.log;
    const originalWarn = console.warn;
    const originalError = console.error;
    const capturedConsole = [];
    console.log = (...args) => capturedConsole.push(args.join(' '));
    console.warn = (...args) => capturedConsole.push(args.join(' '));
    console.error = (...args) => capturedConsole.push(args.join(' '));

    const syntheticJwt = [
      'eyJhbGciOiJIUzI1NiJ9',
      'eyJzdWIiOiJ1c2VyMSJ9',
      'syntheticSig1234'
    ].join('.');
    const longStack = [
      `Error: Bearer ${syntheticJwt} 13800138000 我想喝水不要吃药`,
      ...Array.from(
        { length: 15 },
        (_, idx) =>
          `    at fn${idx} (https://app.tuyujia.com.cn/static/js/chunk-${idx}.js?token=leak${idx}#frag:1${idx}:2${idx})`
      ),
      '    at localFn (C:\\Users\\alice_secret\\src\\board.js:99:8)'
    ].join('\n');

    const sensitiveMessage = [
      'Auth failed Authorization: Bearer synthetic-bearer-token-99999',
      `jwt=${syntheticJwt}`,
      'phone 13800138000',
      'email patient@example.com',
      'id 110105199001011234',
      '⟦P1⟧ 姓名：张三',
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ',
      '我今天下午不想吃降压药，帮我拿温水过来',
      'tail-padding-'.repeat(25)
    ].join(' ');

    try {
      const res = await request(app)
        .post('/api/client-errors')
        .set('Authorization', 'Bearer header-secret-token-should-never-store')
        .set('Cookie', 'sessionId=secret-cookie-value')
        .send({
          appVersion: '1.3.1',
          channel: 'web',
          route: 'https://app.tuyujia.com.cn/board/patient@example.com?token=query-secret&phone=13800138000#dialog=hello',
          errorName: 'NetworkError',
          errorCode: 'HTTP_504',
          message: sensitiveMessage,
          stack: longStack,
          platform: 'web-desktop',
          timestamp: new Date().toISOString(),
          // Forbidden extra fields that must be silently stripped
          dialogText: '患者私密对话正文内容',
          transcript: '语音转写原文内容',
          pictogramLabels: ['我', '痛', '不要', '打针'],
          photo: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/',
          imageBase64: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          authorization: 'Bearer body-secret-token-12345',
          token: 'body-token-abcdef',
          userId: 'user-private-id-123'
        })
        .expect(202);

      expect(res.body.accepted).to.equal(true);
    } finally {
      console.log = originalLog;
      console.warn = originalWarn;
      console.error = originalError;
    }

    const entries = router.sink.getEntries();
    expect(entries).to.have.lengthOf(1);
    const stored = entries[0];
    const serialized = JSON.stringify(stored);

    // Strictly whitelisted keys (+ server-assigned id/receivedAt)
    expect(Object.keys(stored).sort()).to.deep.equal(
      [...ALLOWED_FIELDS, 'id', 'receivedAt'].sort()
    );

    // Route strips origin, query, hash, and PII path segments
    expect(stored.route).to.equal('/board/[redacted]');
    expect(stored.route).not.to.include('?');
    expect(stored.route).not.to.include('#');

    // Message length <= 200 code points
    expect(Array.from(stored.message).length).to.be.at.most(MAX_MESSAGE_LENGTH);

    // Stack keeps at most 10 sanitized filename+line frames and no query/message/OS username
    const stackLines = stored.stack.split('\n').filter(Boolean);
    expect(stackLines).to.have.lengthOf(MAX_STACK_LINES);
    expect(stackLines[0]).to.equal('js/chunk-0.js:10:20');
    expect(stackLines[9]).to.equal('js/chunk-9.js:19:29');

    // Zero leakage of any PII, tokens, Authorization, dialogue, cards, or base64
    for (const forbidden of [
      'header-secret-token',
      'body-secret-token',
      'synthetic-bearer-token',
      'secret-cookie-value',
      'query-secret',
      'eyJhbGci',
      '13800138000',
      'patient@example.com',
      '110105199001011234',
      '⟦P1⟧',
      '张三',
      '降压药',
      '患者私密对话',
      '语音转写',
      '打针',
      'iVBORw0KGgo',
      '/9j/4AAQ',
      'alice_secret',
      'body-token-abcdef',
      'user-private-id-123'
    ]) {
      expect(serialized, `must not contain ${forbidden}`).not.to.include(forbidden);
    }

    // Never prints sensitive data to console
    expect(capturedConsole.join('\n')).to.equal('');

    // Verify local Windows path username is also stripped when in top 10
    const normalizedWin = normalizeClientErrorReport({
      channel: 'weapp',
      errorName: 'ReferenceError',
      stack: 'Error: secret\n    at localFn (C:\\Users\\alice_secret\\src\\board.js:99:8)'
    });
    expect(normalizedWin.stack).to.equal('board.js:99:8');
    expect(normalizedWin.stack).not.to.include('alice_secret');
  });

  it('rejects payloads exceeding 8 KB with HTTP 413 before storage', async function() {
    const { app, router } = buildTestApp();
    const oversizedPayload = {
      channel: 'web',
      errorName: 'QuotaError',
      message: 'x'.repeat(MAX_PAYLOAD_BYTES + 256)
    };

    const res = await request(app)
      .post('/api/client-errors')
      .send(oversizedPayload)
      .expect(413);

    expect(res.body.error.code).to.equal('CLIENT_ERROR_PAYLOAD_TOO_LARGE');
    expect(router.sink.getEntries()).to.have.lengthOf(0);
  });

  it('enforces per-IP rate limiting with HTTP 429 and Retry-After', async function() {
    const { app, router } = buildTestApp({ rateLimitPoints: 2 });
    const payload = {
      channel: 'beta',
      errorName: 'Error',
      message: 'Network timeout'
    };

    await request(app).post('/api/client-errors').send(payload).expect(202);
    await request(app).post('/api/client-errors').send(payload).expect(202);

    const limited = await request(app)
      .post('/api/client-errors')
      .send(payload)
      .expect(429);

    expect(limited.body.error.code).to.equal('CLIENT_ERROR_RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).to.be.at.least(1);
    expect(limited.headers['x-ratelimit-scope']).to.equal('client-error-ip');
    expect(router.sink.getEntries()).to.have.lengthOf(2);
  });

  it('rejects invalid channel, empty error payload, malformed JSON, and non-JSON Content-Type', async function() {
    const { app } = buildTestApp({ rateLimitPoints: 20 });

    await request(app)
      .post('/api/client-errors')
      .send({ channel: 'desktop-unknown', errorName: 'Error' })
      .expect(400);

    await request(app)
      .post('/api/client-errors')
      .send({ channel: 'web', route: '/board' })
      .expect(400);

    await request(app)
      .post('/api/client-errors')
      .set('Content-Type', 'application/json')
      .send('{"channel":"web",')
      .expect(400);

    await request(app)
      .post('/api/client-errors')
      .set('Content-Type', 'text/plain')
      .send('plain text crash')
      .expect(415);
  });

  it('rotates daily JSONL files, enforces daily caps, and prunes expired days in an isolated temp dir', function() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cboard-client-errors-'));
    let nowMs = Date.UTC(2027, 0, 1, 10, 0, 0);

    try {
      const sink = createClientErrorSink({
        mode: 'file',
        dir: tmpDir,
        maxEntriesPerDay: 2,
        maxBytesPerDay: 4096,
        maxRetainedDays: 2,
        now: () => new Date(nowMs)
      });

      const mk = tag =>
        normalizeClientErrorReport(
          { channel: 'web', errorName: 'Err', errorCode: tag, message: `msg-${tag}` },
          { now: () => new Date(nowMs) }
        );

      // Day 1: 2 entries stored, 3rd dropped by daily cap
      expect(sink.write(mk('d1-1')).stored).to.equal(true);
      expect(sink.write(mk('d1-2')).stored).to.equal(true);
      expect(sink.write(mk('d1-3'))).to.include({
        stored: false,
        reason: 'daily_cap_reached'
      });
      expect(sink.getStats()).to.include({
        day: '2027-01-01',
        entries: 2,
        dropped: 1
      });

      // Day 2: rotates to new daily file
      nowMs += 24 * 60 * 60 * 1000;
      expect(sink.write(mk('d2-1')).stored).to.equal(true);

      // Day 3: rotates and prunes Day 1 because maxRetainedDays=2
      nowMs += 24 * 60 * 60 * 1000;
      expect(sink.write(mk('d3-1')).stored).to.equal(true);

      const remainingFiles = fs.readdirSync(tmpDir).sort();
      expect(remainingFiles).to.deep.equal([
        'client-errors-2027-01-02.jsonl',
        'client-errors-2027-01-03.jsonl'
      ]);

      const day3Lines = fs
        .readFileSync(path.join(tmpDir, 'client-errors-2027-01-03.jsonl'), 'utf8')
        .trim()
        .split('\n');
      expect(day3Lines).to.have.lengthOf(1);
      expect(JSON.parse(day3Lines[0]).errorCode).to.equal('d3-1');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('matches the Swagger specification and handles POST /api/client-errors through swagger-tools', function(done) {
    clientErrorsController.resetClientErrorState();
    const spec = YAML.load('./api/swagger/swagger.yaml');
    expect(spec.paths['/api/client-errors'].post.operationId).to.equal('reportClientError');
    expect(spec.paths['/api/client-errors'].post.security).to.equal(undefined);

    const swaggerApp = express();
    swaggerApp.use(express.json({ limit: '16kb' }));
    swaggerTools.initializeMiddleware(spec, middleware => {
      swaggerApp.use(middleware.swaggerMetadata());
      swaggerApp.use(middleware.swaggerValidator());
      swaggerApp.use(
        middleware.swaggerRouter({
          controllers: './api/controllers',
          useStubs: false
        })
      );
      swaggerApp.use((err, _req, res, _next) => {
        res.status(err.status || 400).json({ error: { code: 'INVALID_CLIENT_ERROR_PAYLOAD', message: 'Invalid payload' } });
      });

      Promise.resolve()
        .then(async () => {
          const ok = await request(swaggerApp)
            .post('/api/client-errors')
            .send({
              channel: 'weapp',
              appVersion: '1.3.1',
              route: '/pages/board/index?debug=1',
              errorName: 'TypeError',
              message: 'Render error'
            })
            .expect(202);
          expect(ok.body.accepted).to.equal(true);

          await request(swaggerApp)
            .post('/api/client-errors')
            .send({ channel: 'invalid-channel', errorName: 'TypeError' })
            .expect(400);

          clientErrorsController.resetClientErrorState();
          done();
        })
        .catch(done);
    });
  });
});
