'use strict';

// 可选：在已提供 Playwright 和 Chromium 的环境中运行 node test/ux-browser.test.js。
// 只启动回环地址的静态服务器。API、阅读记录、离线章节和图片均为测试生成的数据。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createStaticAssets } = require('../lib/static-assets');

const mime = {
  '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

async function fixtureServer(state, {
  publicDir = path.join(__dirname, '..', 'public'), staticAssets = createStaticAssets,
  bareCacheControl = 'no-cache, no-store, must-revalidate',
} = {}) {
  // 按真实服务生成入口、import map 和脚本白名单，让 SW 校验整套静态文件。
  const fileIndex = path.join(publicDir, 'index.html');
  const index = await staticAssets({ publicDir }).loadIndex(fileIndex, await fs.promises.stat(fileIndex));
  const { imports } = JSON.parse(/<script type="importmap">(.+?)<\/script>/.exec(index.body.toString())[1]);
  state.imports = imports;
  const csp = "default-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; "
    + "script-src 'self' " + index.inlineScriptHashes.join(' ');
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const route = url.pathname === '/' ? '/index.html' : url.pathname;
    if (route.startsWith('/api/')) {
      if (state.handleApi?.(url, res)) return;
      const gated = state.blocked && ['/api/me', '/api/home'].includes(route);
      let response = { data: { content: [] } };
      if (gated) response = { needAuth: true, error: '测试门禁' };
      else if (route === '/api/me') response = { user: null };
      else if (route === '/api/search' && url.searchParams.get('q') === '901') {
        state.idSearches++;
        response = { data: { redirect_aid: '901' } };
      } else if (route === '/api/album') response = { data: { id: '901', name: 'Sample 901', series: [] } };
      else if (route === '/api/config') response = { apiHosts: [] };
      else if (route === '/api/home') response = { data: [] };
      res.writeHead(gated ? 401 : 200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(response));
    }

    const type = mime[path.extname(route)];
    const file = path.join(publicDir, route);
    if (!type || !/^\/(?:(?:js|css|icons)\/)?[\w.-]+$/.test(route) || !fs.existsSync(file)) {
      res.writeHead(404);
      return res.end();
    }
    const versioned = /\.(?:js|css)$/.test(route);
    // 复现公网规则：无版本模块强制 no-store，旧的预缓存方式会安装失败。
    const cacheControl = !versioned ? 'no-cache' : !url.searchParams.has('v') ? bareCacheControl
      : imports[route] === route + url.search ? 'public, max-age=31536000, immutable' : 'no-store';
    res.writeHead(200, {
      'Content-Type': type, 'Cache-Control': cacheControl,
      'Content-Security-Policy': csp, 'Vary': 'Accept-Encoding',
    });
    res.end(route === '/index.html' ? index.body : fs.readFileSync(file));
  });
}

async function seedLibrary() {
  const off = await import('/js/offline.js');
  const canvas = document.createElement('canvas');
  canvas.width = 24;
  canvas.height = 48;
  const blob = await new Promise(resolve => canvas.toBlob(resolve));
  await off.putOfflineAlbum({ aid: '7', name: 'Sample A' });
  for (let n = 0; n < 10; n++) {
    const photoId = String(701 + n);
    await off.putOfflineChapter({ aid: '7', photoId, complete: true, imageCount: 3, name: 'Part ' + (n + 1), sort: n });
    for (let index = 0; index < 3; index++) {
      await off.putOfflineImage({ aid: '7', photoId, index, width: 24, height: 48, decoded: true, blob });
    }
  }
  localStorage.setItem('jmw_local_history', JSON.stringify([
    { aid: '7', photoId: '701', name: 'Sample A', page: 1, total: 3 },
    { aid: '9', photoId: '990', name: 'Removed', offline: true },
  ]));
}

async function run(chromium) {
  const state = { blocked: false, idSearches: 0 };
  const server = await fixtureServer(state);
  const errors = [];
  let browser;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({
      args: ['--disable-background-networking', '--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=127.0.0.1'],
    });
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    ctx.setDefaultTimeout(6000);
    ctx.on('request', request => {
      const url = new URL(request.url());
      if (url.protocol.startsWith('http') && url.origin !== origin) errors.push(url.origin);
    });
    ctx.on('page', tab => tab.on('pageerror', error => errors.push(error.message)));
    await ctx.addInitScript(() => {
      if (location.protocol !== 'http:') return;
      if (!localStorage.getItem('jmw_setting')) localStorage.setItem('jmw_setting', JSON.stringify({
        onboardingCompleted: true, readMode: 'page', readerToolbarAutoHide: false,
        blockedTagTemplateList: [{ name: 'TEST_TAG', tagList: ['TEST_FILTER'] }],
      }));
      localStorage.setItem('jmw_reader_tutorial_dismissed_v1', '1');
    });

    let page = await ctx.newPage();
    const open = hash => page.goto(origin + '/' + hash, { waitUntil: 'domcontentloaded' });
    const select = selector => page.locator(selector);
    const atPage = n => page.waitForFunction(num => document.querySelector('.r-center')?.textContent === num + ' / 3', n);
    const inputSelector = '#main .search-input-wrap input';
    await open('#/search');
    await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 15000 });
    await page.evaluate(seedLibrary);

    // 调整空搜索页和已有结果的排除标签，均不改写未提交的关键词、选区。
    for (const hash of ['#/search', '#/search?q=done&o=mr']) {
      await open(hash);
      // WebKit 的同文档 goto 可能先于 hashchange 完成；不能把草稿填在上一个路由的输入框里。
      await page.waitForFunction(({ selector, q }) => document.querySelector(selector)?.value === q,
        { selector: inputSelector, q: hash.includes('?') ? 'done' : '' });
      const input = select(inputSelector);
      await input.fill('draft query');
      await input.evaluate(i => i.setSelectionRange(1, 4));
      await select('.search-exclude-card').getByText('TEST_TAG', { exact: true }).click();
      await select('.search-exclude-card .chip.active').first().waitFor();
      assert.deepEqual(await input.evaluate(i => [i.value, i.selectionStart, i.selectionEnd]), ['draft query', 1, 4]);
    }
    assert.equal(new URLSearchParams(page.url().split('?')[1]).get('q'), 'done');

    await open('#/search');
    await page.waitForFunction(selector => document.querySelector(selector)?.value === '', inputSelector);
    await select(inputSelector).fill('901');
    await select('.search-form button[type=submit]').click();
    await page.waitForURL(origin + '/#/album/901');
    await page.goBack();
    await select(inputSelector).waitFor();
    assert.equal(new URL(page.url()).hash, '#/search');
    assert.equal(state.idSearches, 1);
    console.log('搜索草稿与编号直达返回通过');

    // 新开页面，只用已安装的真实 SW 缓存及本机 IndexedDB。
    await page.close();
    await ctx.setOffline(true);
    page = await ctx.newPage();
    await open('');
    await select('.home-content .error-box').waitFor();
    await select('.home-content a[href="#/offline/7/701"]').waitFor();
    assert.equal(await select('.continue-card').count(), 1, '不能提供已删除章节的离线入口');
    await select('.home-content a[href="#/downloads"]').click();
    await select('.offline-album button.primary').first().click();
    await page.waitForFunction(() => document.querySelector('.r-page-media img')?.naturalWidth === 24);
    await page.setViewportSize({ width: 667, height: 300 });
    await page.waitForFunction(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
    for (const hash of ['#/user', '#/settings']) {
      await open(hash);
      await select('#main .error-box').waitFor();
      await select('#main a[href="#/downloads"]').first().waitFor();
    }
    console.log('离线冷启动、离线阅读与备用入口通过');

    await ctx.setOffline(false);
    await page.setViewportSize({ width: 390, height: 844 });
    await open('#/downloads');
    const book = select('article.offline-album').filter({ hasText: 'Sample A' });
    const boxes = book.locator('input[type=checkbox]');
    await boxes.nth(0).check();
    await boxes.nth(7).check();
    await boxes.nth(7).focus();
    const list = book.locator('.offline-chapter-list');
    const top = await list.evaluate(el => el.scrollTop);
    assert.ok(top > 0);
    await page.evaluate(async () => {
      const off = await import('/js/offline.js');
      const { downloads } = await import('/js/downloads.js');
      await off.putOfflineAlbum({ aid: '8', name: 'Sample B' });
      downloads.dispatchEvent(new CustomEvent('change', { detail: { type: 'complete', task: { aid: '8' }, tasks: [] } }));
    });
    await select('article.offline-album').filter({ hasText: 'Sample B' }).waitFor();
    assert.ok(await boxes.nth(0).isChecked() && await boxes.nth(7).isChecked());
    assert.ok(await boxes.nth(7).evaluate(i => document.activeElement === i));
    assert.equal(await list.evaluate(el => el.scrollTop), top);
    assert.ok(await book.getByText('所选 ZIP', { exact: true }).isEnabled());
    console.log('后台下载刷新后选章、焦点和滚动位置通过');

    await open('#/offline/7/701?page=0');
    await atPage(1);
    await select('.r-fab').focus();
    await page.keyboard.press('Space');
    assert.ok(await select('#reader').evaluate(el => el.classList.contains('toolbar-on')));
    assert.equal(await select('.r-center').textContent(), '1 / 3');
    const shortcuts = await page.evaluate(() => [
      { key: 's', ctrlKey: true }, { key: '+', metaKey: true }, { key: 'ArrowLeft', altKey: true },
      { key: 'a', isComposing: true },
    ].map(options => window.dispatchEvent(new KeyboardEvent('keydown', { ...options, cancelable: true }))));
    assert.ok(shortcuts.every(Boolean));
    await page.evaluate(() => document.activeElement.blur());
    await page.keyboard.press('Space');
    await atPage(2);
    await page.keyboard.press('ArrowRight');
    await atPage(3);
    const length = await page.evaluate(() => history.length);
    await page.keyboard.press('ArrowRight');
    await atPage(1);
    assert.equal(new URL(page.url()).hash, '#/offline/7/702');
    assert.equal(await page.evaluate(() => history.length), length);
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('jmw_reader_progress') || '{}')['7:702']?.page === 1);
    await page.reload();
    await atPage(2);
    await open('#/offline/7/702?page=2');
    await atPage(3);
    await page.reload();
    await atPage(3);
    console.log('按钮空格、系统快捷键、切章刷新与显式深链通过');

    state.blocked = true;
    await page.close();
    page = await ctx.newPage();
    await open('');
    await select('#password-gate-title').waitFor();
    assert.equal(await select('#main').textContent(), '');
    await page.evaluate(() => {
      const settings = JSON.parse(localStorage.getItem('jmw_setting'));
      localStorage.setItem('jmw_setting', JSON.stringify({ ...settings, appLockEnabled: true }));
      localStorage.setItem('jmw_lock_credential', JSON.stringify({ version: 2, credentials: { pin: {} } }));
    });
    state.blocked = false;
    await ctx.setOffline(true);
    await page.reload();
    await select('.local-lock-overlay').waitFor();
    assert.equal(await select('#main').textContent(), '');
    assert.equal(await select('#main a[href="#/downloads"]').count(), 0);
    assert.deepEqual(errors, []);
    console.log('站点门禁和离线应用锁不显示历史或下载入口通过');
  } finally {
    await browser?.close();
    server.close();
  }
}

module.exports = run;
module.exports.fixtureServer = fixtureServer;
module.exports.seedLibrary = seedLibrary;
if (require.main === module) {
  run(require('playwright').chromium).catch(error => { console.error(error); process.exitCode = 1; });
}
