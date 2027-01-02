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

    // Stack keeps at most 10 sanitized basename+line frames and no query/message/OS username
    const stackLines = stored.stack.split('\n').filter(Boolean);
    expect(stackLines).to.have.lengthOf(MAX_STACK_LINES);
    expect(stackLines[0]).to.equal('chunk-0.js:10:20');
    expect(stackLines[9]).to.equal('chunk-9.js:19:29');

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

  it('enforces strict appVersion whitelist, basename-only ASCII stack frames, and short/mixed CJK redaction', function() {
    // 1) appVersion strict whitelist ^[0-9A-Za-z._-]{1,48}$ else 'unknown'
    for (const validVersion of ['1.3.1', '2027.01.02-rc1_build9', 'a'.repeat(48)]) {
      const normalized = normalizeClientErrorReport({
        channel: 'web',
        appVersion: validVersion,
        errorName: 'Error',
        message: 'ok'
      });
      expect(normalized.appVersion, validVersion).to.equal(validVersion);
    }

    for (const invalidVersion of [
      undefined,
      '',
      '   ',
      '1.3.1+secretbuild',
      '1.3.1 患者张三',
      '1.3.1/dev',
      '1.3.1\n2.0.0',
      'v'.repeat(49)
    ]) {
      const normalized = normalizeClientErrorReport({
        channel: 'web',
        appVersion: invalidVersion,
        errorName: 'Error',
        message: 'ok'
      });
      expect(normalized.appVersion, String(invalidVersion)).to.equal('unknown');
    }

    // 2) Short Chinese & mixed CJK-English fragments -> [redacted-cjk], while retaining PII/token/data-URL stripping
    const mixedReport = normalizeClientErrorReport({
      channel: 'weapp',
      appVersion: '1.3.1',
      errorName: '错误Error',
      errorCode: 'ERR_喝水',
      platform: '微信-iOS',
      message:
        'TTS failed: 喝水 timeout, card 我不要吃药, user patient@example.com phone 13800138000 Bearer secretToken12345 data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=='
    });
    expect(mixedReport.message).to.include('[redacted-cjk]');
    expect(mixedReport.message).to.include('[redacted-email]');
    expect(mixedReport.message).to.include('[redacted-phone]');
    expect(mixedReport.message).to.include('[redacted-auth]');
    expect(mixedReport.message).to.include('[redacted-media]');
    expect(mixedReport.errorName).to.equal('[redacted-cjk]Error');
    expect(mixedReport.errorCode).to.equal('ERR_[redacted-cjk]');
    expect(mixedReport.platform).to.equal('[redacted-cjk]-iOS');
    expect(JSON.stringify(mixedReport)).not.to.match(/[\u3400-\u4dbf\u4e00-\u9fff]/);

    // 3) Stack frames: strictly sanitized ASCII basename only, strip local paths/query/hash/non-ASCII, max 10 lines
    const dirtyStack = [
      'Error: 崩溃消息',
      '    at a (C:\\Users\\张三\\Documents\\project\\app.js:12:3)',
      '    at b (file:///C:/Users/alice/workspace/board.ts:45:6)',
      '    at c (https://app.tuyujia.com.cn/static/患者目录/病历_chunk.js?token=leak:123#frag:77:8)',
      '    at d (/home/李四/纯中文文件名.js:9:1)',
      '    at e (https://app.tuyujia.com.cn/assets/%E5%BC%A0%E4%B8%89_ui.js?a=1#b:21:4)',
      ...Array.from({ length: 12 }, (_, i) => `    at f${i} (/srv/private/dir${i}/mod-${i}.mjs:${i + 1}:2)`)
    ].join('\n');

    const stackReport = normalizeClientErrorReport({
      channel: 'beta',
      appVersion: '1.3.1',
      errorName: 'TypeError',
      stack: dirtyStack
    });
    const frames = stackReport.stack.split('\n').filter(Boolean);
    expect(frames).to.have.lengthOf(MAX_STACK_LINES);
    expect(frames[0]).to.equal('app.js:12:3');
    expect(frames[1]).to.equal('board.ts:45:6');
    expect(frames[2]).to.equal('_chunk.js:77:8');
    // Pure CJK filename line (d) is dropped; %E5%BC%A0%E4%B8%89 stripped to _ui.js
    expect(frames[3]).to.equal('_ui.js:21:4');
    expect(frames[4]).to.equal('mod-0.mjs:1:2');
    for (const frame of frames) {
      expect(frame).not.to.include('/');
      expect(frame).not.to.include('\\');
      expect(frame).not.to.include('?');
      expect(frame).not.to.include('#');
      expect(frame).to.match(/^[A-Za-z0-9._-]+:\d+(?::\d+)?$/);
    }
  });

  it('enforces daily byte hard cap via disk stat across multi-instance workers and restarts without exceeding limit', async function() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cboard-client-errors-cap-'));
    const nowDate = new Date(Date.UTC(2027, 0, 2, 12, 0, 0));
    const dailyFile = path.join(tmpDir, 'client-errors-2027-01-02.jsonl');

    try {
      const sample = normalizeClientErrorReport(
        { channel: 'web', appVersion: '1.3.1', errorName: 'Err', message: 'cap-probe' },
        { now: () => nowDate }
      );
      const singleBytes = Buffer.byteLength(`${JSON.stringify(sample)}\n`, 'utf8');
      const maxBytesPerDay = singleBytes * 2 + 16;

      // Two independent sink instances simulating multi-process workers sharing the same log dir
      const workerA = createClientErrorSink({
        mode: 'file',
        dir: tmpDir,
        maxEntriesPerDay: 100,
        maxBytesPerDay,
        now: () => nowDate
      });
      const workerB = createClientErrorSink({
        mode: 'file',
        dir: tmpDir,
        maxEntriesPerDay: 100,
        maxBytesPerDay,
        now: () => nowDate
      });

      const mk = tag =>
        normalizeClientErrorReport(
          { channel: 'web', appVersion: '1.3.1', errorName: 'Err', message: `cap-${tag}` },
          { now: () => nowDate }
        );

      expect(workerA.write(mk('w1')).stored).to.equal(true);
      expect(workerB.write(mk('w2')).stored).to.equal(true);
      // 3rd write from either worker sees actual on-disk bytes >= cap - lineBytes and skips cleanly
      expect(workerA.write(mk('w3'))).to.include({ stored: false, reason: 'daily_cap_reached' });
      expect(workerB.write(mk('w4'))).to.include({ stored: false, reason: 'daily_cap_reached' });

      const bytesAfterWorkers = fs.statSync(dailyFile).size;
      expect(bytesAfterWorkers).to.be.at.most(maxBytesPerDay);

      // Simulated restart: fresh sink instance + HTTP handler gracefully return 202 without growing file
      const restartedSink = createClientErrorSink({
        mode: 'file',
        dir: tmpDir,
        maxEntriesPerDay: 100,
        maxBytesPerDay,
        now: () => nowDate
      });
      expect(restartedSink.write(mk('after-restart'))).to.include({
        stored: false,
        reason: 'daily_cap_reached'
      });

      const { app } = buildTestApp({
        sink: restartedSink,
        now: () => nowDate
      });
      const res = await request(app)
        .post('/api/client-errors')
        .send({
          channel: 'web',
          appVersion: '1.3.1',
          errorName: 'Err',
          message: 'graceful-after-cap'
        })
        .expect(202);
      expect(res.body.accepted).to.equal(true);
      expect(fs.statSync(dailyFile).size).to.equal(bytesAfterWorkers);
      expect(fs.statSync(dailyFile).size).to.be.at.most(maxBytesPerDay);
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

  it('redacts multi-word English names, MRN, 18-digit X/x IDs, spaced/hyphenated phones, UTF-8 hex routes, and message URL query/hash', function() {
    const report = normalizeClientErrorReport({
      channel: 'web',
      appVersion: '1.3.1',
      route: 'https://app.tuyujia.com.cn/board/张三?token=secret#frag',
      errorName: 'TypeError',
      message: [
        'name: John Doe, patient: Alice Wang failed',
        '病历号: MRN20260819 MRN=HOSP-99812 住院号:ZY-88412',
        'id1=11010119900101123X id2=11010119900101123x',
        'p1=138 00138000 p2=138-0013-8000',
        'url=https://app.tuyujia.com.cn/board/%E5%BC%A0%E4%B8%89?text=%E6%88%91&uid=pat9981#sec_hash'
      ].join(' ')
    });

    expect(report.route).to.equal('/board/[redacted]');
    expect(report.route).not.to.include('E5BCA0E4B889');

    const encodedRouteReport = normalizeClientErrorReport({
      channel: 'web',
      appVersion: '1.3.1',
      route: '/board/%E5%BC%A0%E4%B8%89',
      errorName: 'Error',
      message: 'ok'
    });
    expect(encodedRouteReport.route).to.equal('/board/[redacted]');
    expect(encodedRouteReport.route).not.to.include('E5BCA0E4B889');

    const msg = report.message;
    for (const forbidden of [
      'John',
      'Doe',
      'Alice',
      'Wang',
      'MRN20260819',
      'HOSP-99812',
      'ZY-88412',
      '11010119900101123X',
      '11010119900101123x',
      '138 00138000',
      '138-0013-8000',
      'E5BCA0E4B889',
      'uid=pat9981',
      'sec_hash',
      '%E6%88%91'
    ]) {
      expect(msg, `must not leak ${forbidden}`).not.to.include(forbidden);
    }
    expect(msg).to.include('failed');

    // Also test URL stripping without truncation from long message prefix
    const urlReport = normalizeClientErrorReport({
      channel: 'web',
      appVersion: '1.3.1',
      errorName: 'NetworkError',
      message: 'GET https://app.tuyujia.com.cn/board/%E5%BC%A0%E4%B8%89?text=%E6%88%91&uid=pat9981#sec_hash failed'
    });
    expect(urlReport.message).to.equal('GET https://app.tuyujia.com.cn/board/[redacted] failed');
  });

  it('enforces exact daily byte hard cap across 4 concurrent OS child processes without overflow (B30)', async function() {
    this.timeout(15000);
    const { spawn } = require('child_process');
    const helperPath = path.resolve(__dirname, '../../api/helpers/clientErrors.js');
    const nowIso = '2027-01-02T12:00:00.000Z';
    const sample = normalizeClientErrorReport(
      { channel: 'web', appVersion: '1.3.1', errorName: 'Err', message: 'proc-probe-01' },
      { now: () => new Date(nowIso) }
    );
    const singleBytes = Buffer.byteLength(`${JSON.stringify(sample)}\n`, 'utf8');
    const capBytes = singleBytes * 2;
    const workerScript = [
      `const { createClientErrorSink, normalizeClientErrorReport } = require(${JSON.stringify(helperPath)});`,
      'const dir = process.argv[1];',
      'const cap = Number(process.argv[2]);',
      'const tag = process.argv[3];',
      `const now = () => new Date(${JSON.stringify(nowIso)});`,
      'const sink = createClientErrorSink({ mode: "file", dir, maxEntriesPerDay: 100, maxBytesPerDay: cap, now });',
      'const rec = normalizeClientErrorReport({ channel: "web", appVersion: "1.3.1", errorName: "Err", message: `proc-probe-${tag}` }, { now });',
      'const res = sink.write(rec);',
      'process.stdout.write(JSON.stringify(res));'
    ].join('\n');

    for (let round = 0; round < 6; round += 1) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cboard-client-errors-mp-'));
      try {
        // Seed 1 record so exactly 1 slot remains under capBytes
        const seedSink = createClientErrorSink({
          mode: 'file',
          dir: tmpDir,
          maxEntriesPerDay: 100,
          maxBytesPerDay: capBytes,
          now: () => new Date(nowIso)
        });
        expect(seedSink.write(sample).stored).to.equal(true);

        const results = await Promise.all(
          ['01', '02', '03', '04'].map(
            tag =>
              new Promise((resolve, reject) => {
                const child = spawn(process.execPath, ['-e', workerScript, tmpDir, String(capBytes), tag], {
                  stdio: ['ignore', 'pipe', 'pipe']
                });
                let out = '';
                let err = '';
                child.stdout.on('data', chunk => { out += chunk.toString(); });
                child.stderr.on('data', chunk => { err += chunk.toString(); });
                child.on('error', reject);
                child.on('close', code => {
                  if (code !== 0) return reject(new Error(`worker exit ${code}: ${err}`));
                  resolve(JSON.parse(out));
                });
              })
          )
        );

        const storedCount = results.filter(item => item.stored).length;
        expect(storedCount, `round ${round}`).to.equal(1);
        const dailyFile = path.join(tmpDir, 'client-errors-2027-01-02.jsonl');
        expect(fs.statSync(dailyFile).size, `round ${round} size`).to.be.at.most(capBytes);
        expect(fs.readdirSync(tmpDir)).to.deep.equal(['client-errors-2027-01-02.jsonl']);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });
});
