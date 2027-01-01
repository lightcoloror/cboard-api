'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { performance } = require('perf_hooks');

const { createWorkbenchApp } = require('./servePictogramWorkbench.cjs');

const DEFAULT_MODEL_PATH =
  'D:/used-by-codex/outputs/tuyujia-route-validation-20261104/models/bge-small-zh-v1.5';
const DEFAULT_DEPS_PATH =
  'D:/used-by-codex/outputs/tuyujia-route-validation-20261104/python-deps';
const DEFAULT_OUT_DIR =
  'D:/used-by-codex/outputs/tuyujia-step7-audit-e2e-20261121';

function loadPlaywright() {
  const candidates = [
    path.resolve(__dirname, '../../cboard/node_modules/playwright'),
    'playwright'
  ];
  for (const modPath of candidates) {
    try {
      return require(modPath);
    } catch (_) {
      // Try next
    }
  }
  throw new Error('Could not resolve playwright module from cboard/node_modules or default path');
}

function findLocalChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH && fs.existsSync(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH)) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }

  const localAppData = process.env.LOCALAPPDATA || '';
  if (localAppData) {
    const pwCache = path.join(localAppData, 'ms-playwright');
    if (fs.existsSync(pwCache)) {
      const dirs = fs
        .readdirSync(pwCache, { withFileTypes: true })
        .filter(d => d.isDirectory() && /^chromium-\d+$/.test(d.name))
        .sort((a, b) => {
          const revA = Number(a.name.replace('chromium-', ''));
          const revB = Number(b.name.replace('chromium-', ''));
          return revB - revA;
        });
      for (const dir of dirs) {
        for (const sub of ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe']) {
          const candidate = path.join(pwCache, dir.name, sub);
          if (fs.existsSync(candidate)) {
            return candidate;
          }
        }
      }
    }
  }

  const systemCandidates = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
  ];
  for (const exe of systemCandidates) {
    if (fs.existsSync(exe)) {
      return exe;
    }
  }
  return undefined;
}

async function run() {
  const outDir = DEFAULT_OUT_DIR;
  fs.mkdirSync(outDir, { recursive: true });
  const screenshotPath = path.join(outDir, 'step7_playwright_workbench_e2e.png');
  const metricsPath = path.join(outDir, 'step7_playwright_e2e_metrics.json');

  const tmpDbPath = path.join(
    os.tmpdir(),
    `tuyujia-pw-e2e-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`
  );

  const workbench = createWorkbenchApp({
    dbPath: tmpDbPath,
    bgeModelPath: fs.existsSync(DEFAULT_MODEL_PATH) ? DEFAULT_MODEL_PATH : undefined,
    bgeDepsPath: fs.existsSync(DEFAULT_DEPS_PATH) ? DEFAULT_DEPS_PATH : undefined
  });

  const server = await new Promise((resolve, reject) => {
    const s = workbench.app.listen(0, '127.0.0.1', () => resolve(s));
    s.on('error', reject);
  });

  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const playwright = loadPlaywright();
  const executablePath = findLocalChromiumExecutable();
  if (!executablePath) {
    throw new Error('No Chromium/Chrome/Edge executable found on this machine');
  }

  const consoleErrors = [];
  const pageErrors = [];
  const httpErrors = [];

  let browser = null;
  const tStart = performance.now();

  try {
    browser = await playwright.chromium.launch({
      headless: true,
      executablePath,
      args: ['--no-sandbox', '--disable-gpu']
    });

    const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
    const page = await context.newPage();

    page.on('console', msg => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', err => {
      pageErrors.push(String(err && err.message ? err.message : err));
    });
    page.on('response', res => {
      if (res.status() >= 400) {
        httpErrors.push({ url: res.url(), status: res.status() });
      }
    });

    // 1. Open workbench & wait for health + initial preview + initial parts
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => {
      const h = document.getElementById('healthStatus')?.textContent || '';
      const img = document.querySelector('#previewBox img');
      return h.includes('3436') && img && img.complete && img.naturalWidth === 300;
    }, null, { timeout: 25000 });

    const healthText = await page.textContent('#healthStatus');
    assert(healthText.includes('部件库 3436'), `Expected 3436 in health: ${healthText}`);
    assert(healthText.includes('缓存 开启'), `Expected cache open in health: ${healthText}`);
    assert(healthText.includes('BGE 语义就绪'), `Expected BGE ready in health: ${healthText}`);

    // 2. Verify initial '眼镜盒' decoded GIF Data URI 300x300
    const initialImgInfo = await page.$eval('#previewBox img', img => ({
      srcPrefix: img.src.slice(0, 30),
      width: img.naturalWidth,
      height: img.naturalHeight
    }));
    assert(initialImgInfo.srcPrefix.startsWith('data:image/gif;base64,'), 'Initial preview must be animated GIF data URI');
    assert.strictEqual(initialImgInfo.width, 300);
    assert.strictEqual(initialImgInfo.height, 300);

    // 3. Real offline BGE open-vocab search '倒热水' + CSP SVG header check
    await page.fill('#partQueryInput', '倒热水');
    const [searchRes] = await Promise.all([
      page.waitForResponse(res => res.url().includes('/api/pictograms/v2/parts/search') && res.url().includes(encodeURIComponent('倒热水'))),
      page.click('#partSearchBtn')
    ]);
    const searchJson = await searchRes.json();
    assert.strictEqual(searchJson.bgeUsed, true, 'Expected live offline BGE embedder to run');
    const searchedIds = (searchJson.results && searchJson.results.candidates || []).map(c => c.partId);
    assert(
      searchedIds.includes('hot') && searchedIds.includes('kettle') && searchedIds.includes('pour_to'),
      `Expected hot, kettle, pour_to in top candidates for 倒热水, got: ${searchedIds.join(', ')}`
    );

    await page.waitForFunction(() => {
      const grid = document.getElementById('partsGrid');
      const imgs = Array.from(document.querySelectorAll('#partsGrid img'));
      return grid && grid.getAttribute('data-bge-used') === 'true' && imgs.length > 0 && imgs.every(i => i.complete && i.naturalWidth > 0);
    }, null, { timeout: 20000 });

    const partsImgsCheck = await page.$$eval('#partsGrid img', imgs =>
      imgs.map(i => ({ alt: i.alt, w: i.naturalWidth, h: i.naturalHeight }))
    );
    assert(partsImgsCheck.length >= 4 && partsImgsCheck.every(i => i.w > 0 && i.h > 0), 'All CSP SVG thumbnails must decode');

    const svgEndpointHeaders = await page.evaluate(async () => {
      const r = await fetch('/api/pictograms/v2/parts/kettle/svg');
      return {
        status: r.status,
        contentType: r.headers.get('content-type') || '',
        csp: r.headers.get('content-security-policy') || ''
      };
    });
    assert.strictEqual(svgEndpointHeaders.status, 200);
    assert(svgEndpointHeaders.contentType.includes('image/svg+xml'));
    assert(svgEndpointHeaders.csp.includes("default-src 'none'"));

    // 4. Rescued word '拖鞋' resolves cleanly without old Crowdin pollution '滑块'
    await page.fill('#labelInput', '拖鞋');
    const [slippersRes] = await Promise.all([
      page.waitForResponse(res => res.url().includes('/api/pictograms/v2/resolve') && res.request().method() === 'POST'),
      page.click('#resolveBtn')
    ]);
    const slippersJson = await slippersRes.json();
    assert.strictEqual(slippersJson.tier, 'tier1_composed');
    assert.strictEqual(slippersJson.recipe.head, 'slippers');
    await page.waitForFunction(() => {
      const meta = document.getElementById('previewMeta')?.textContent || '';
      const img = document.querySelector('#previewBox img');
      return meta.includes('拖鞋') && !meta.includes('滑块') && img && img.complete && img.naturalWidth === 300;
    });

    // 5. Negation preset '不想吃药' resolves cleanly
    await page.click('.preset-btn[data-word="不想吃药"]');
    await page.waitForFunction(() => {
      const meta = document.getElementById('previewMeta')?.textContent || '';
      const img = document.querySelector('#previewBox img');
      return meta.includes('不想吃药') && img && img.complete && img.naturalWidth === 300;
    });

    // 6. SQLite confirm -> page reload -> cache hit -> screenshot -> delete -> empty
    await page.click('#reviewBtn');
    await page.waitForSelector('#reviewFields', { state: 'visible' });
    await page.fill('#reviewer', 'synthetic-smoke-reviewer');
    for (const check of await page.locator('#reviewFrames input').all()) {
      await check.check();
    }
    await page.check('#reviewPassed');
    await Promise.all([
      page.waitForResponse(res => res.url().includes('/api/pictograms/v2/confirm')),
      page.click('#confirmBtn')
    ]);
    await page.waitForFunction(() => {
      const txt = document.getElementById('cacheList')?.textContent || '';
      return txt.includes('不想吃药');
    });

    await page.reload({ waitUntil: 'networkidle' });
    await page.fill('#labelInput', '不想吃药');
    await Promise.all([
      page.waitForResponse(res => res.url().includes('/api/pictograms/v2/resolve')),
      page.click('#resolveBtn')
    ]);
    await page.waitForFunction(() => {
      const meta = document.getElementById('previewMeta')?.textContent || '';
      const cache = document.getElementById('cacheList')?.textContent || '';
      return meta.includes('缓存命中：是') && cache.includes('不想吃药');
    });

    await page.screenshot({ path: screenshotPath, fullPage: true });
    const cacheTextBeforeDelete = await page.textContent('#cacheList');

    await Promise.all([
      page.waitForResponse(res => res.url().includes('/api/pictograms/v2/confirmed/') && res.request().method() === 'DELETE'),
      page.click('#cacheList button.danger')
    ]);
    await page.waitForFunction(() => {
      const txt = document.getElementById('cacheList')?.textContent || '';
      return txt.includes('暂无已确认词卡');
    });

    assert.strictEqual(consoleErrors.length, 0, `Console errors: ${JSON.stringify(consoleErrors)}`);
    assert.strictEqual(pageErrors.length, 0, `Page errors: ${JSON.stringify(pageErrors)}`);
    assert.strictEqual(httpErrors.length, 0, `HTTP errors: ${JSON.stringify(httpErrors)}`);

    const metrics = {
      generatedAt: new Date().toISOString(),
      elapsedMs: Number((performance.now() - tStart).toFixed(1)),
      executablePath,
      healthText: healthText.trim(),
      initialImgInfo,
      bgeSearchTopIds: searchedIds,
      partsThumbnailsCount: partsImgsCheck.length,
      svgEndpointHeaders,
      rescuedWordResolved: {
        label: '拖鞋',
        tier: slippersJson.tier,
        head: slippersJson.recipe.head
      },
      cacheTextBeforeDelete: cacheTextBeforeDelete.trim(),
      consoleErrorCount: consoleErrors.length,
      pageErrorCount: pageErrors.length,
      httpErrorCount: httpErrors.length,
      screenshotPath
    };

    fs.writeFileSync(metricsPath, JSON.stringify(metrics, null, 2), 'utf8');
    console.log(JSON.stringify(metrics, null, 2));
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    await new Promise(resolve => server.close(() => resolve()));
    workbench.close();
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        if (fs.existsSync(tmpDbPath + suffix)) {
          fs.unlinkSync(tmpDbPath + suffix);
        }
      } catch (_) {
        // Ignore cleanup failure
      }
    }
  }
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
