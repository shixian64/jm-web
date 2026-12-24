'use strict';

// 传入已审查过的旧版本目录（只需 public/ 和 lib/static-assets.js）。
// 仅在回环站点用合成的 IndexedDB 数据演练 SW 跨版本更新，不访问线上数据。
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { fixtureServer, seedLibrary } = require('./ux-browser.test');

async function run(chromium, previousRoot) {
  assert(previousRoot, '请指定旧版本测试目录');
  const before = {};
  const after = {};
  const old = await fixtureServer(before, {
    // 先在直连源站的 no-cache 规则下安装旧版外壳，升级阶段切换到公网 no-store 规则。
    bareCacheControl: 'no-cache',
    publicDir: path.resolve(previousRoot, 'public'),
    staticAssets: require(path.resolve(previousRoot, 'lib/static-assets.js')).createStaticAssets,
  });
  const next = await fixtureServer(after);
  // 未变的 CSS 会直接命中浏览器 immutable 缓存，无法模拟网络故障。
  // 选本次变化的版本化资源；仅 SW 变化时使用每次 reload 的清单。
  const faultUrl = Object.entries(after.imports)
    .find(([key, url]) => /\.(?:css|js)$/.test(key) && url !== before.imports[key])?.[1] || '/manifest.webmanifest';
  let phase = 'old';
  let broken = 0;
  const server = http.createServer((req, res) => {
    if (phase === 'broken' && req.url === faultUrl) {
      broken++;
      const type = faultUrl.includes('.js?') ? 'text/javascript' : faultUrl.includes('.css?') ? 'text/css' : 'application/manifest+json';
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      return res.end('/* wrong release */');
    }
    (phase === 'old' ? old : next).emit('request', req, res);
  });
  let browser;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({
      args: ['--disable-background-networking', '--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=127.0.0.1'],
    });
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    ctx.setDefaultTimeout(12000);
    const errors = [];
    ctx.on('page', tab => tab.on('pageerror', error => errors.push(error.message)));
    await ctx.addInitScript(() => {
      if (location.protocol !== 'http:') return;
      localStorage.setItem('jmw_setting', JSON.stringify({
        onboardingCompleted: true, readMode: 'page', readerToolbarAutoHide: false,
      }));
      localStorage.setItem('jmw_reader_tutorial_dismissed_v1', '1');
    });
    const tab = await ctx.newPage();
    await tab.goto(origin + '/#/search');
    await tab.waitForFunction(() => !!navigator.serviceWorker.controller);
    await tab.evaluate(seedLibrary);
    const shellNames = () => tab.evaluate(async () => (await caches.keys()).filter(n => n.startsWith('jmw-shell-')).sort());
    const previous = await shellNames();
    assert(previous.length);
    await tab.evaluate(() => caches.open('fixture-unrelated'));
    const update = () => tab.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('SW 更新超时')), 10000);
        registration.addEventListener('updatefound', () => {
          const worker = registration.installing;
          worker.addEventListener('statechange', () => {
            if (!['activated', 'redundant'].includes(worker.state)) return;
            clearTimeout(timer);
            resolve(worker.state);
          });
        }, { once: true });
        registration.update().catch(reject);
      });
    });
    phase = 'broken';
    assert.equal(await update(), 'redundant');
    assert(broken > 0);
    const afterFailure = await shellNames();
    assert(previous.every(n => afterFailure.includes(n)), '失败的升级不得删除旧外壳');
    phase = 'new';
    assert.equal(await update(), 'activated');
    const current = await shellNames();
    assert(!current.some(name => previous.includes(name)), '完成激活才清理旧版本外壳');
    assert.equal(await tab.evaluate(() => caches.has('fixture-unrelated')), true);
    await ctx.setOffline(true);
    const offline = await ctx.newPage();
    await offline.goto(origin + '/#/offline/7/701');
    await offline.waitForFunction(() => document.querySelector('.r-center')?.textContent === '2 / 3');
    await offline.goto(origin + '/#/downloads');
    await offline.locator('.offline-album').filter({ hasText: 'Sample A' }).waitFor();
    await offline.waitForFunction(() => [...document.styleSheets].some(s => s.href?.includes('/css/offline.css?v=')));
    assert.deepEqual(errors, []);
    console.log('跨版本安装失败保护、再次升级与断网保留阅读进度通过', previous, '→', current);
  } finally {
    await browser?.close();
    server.close();
  }
}

module.exports = run;
if (require.main === module) {
  run(require('playwright').chromium, process.argv[2]).catch(e => { console.error(e); process.exitCode = 1; });
}
