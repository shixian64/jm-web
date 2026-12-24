'use strict';

// node test/browse-browser.test.js [--webkit]（可选 Playwright 环境）。
// 除本机回环站点外不访问任何服务，不使用真实账号、图片或浏览记录。
const assert = require('node:assert/strict');
const { fixtureServer } = require('./ux-browser.test');

const titles = ['海风和车站', '今天的星图', '青苔与信使', '向北，去见山', '猫的日记', '深海电台'];
const categories = ['日常', '旅行', '奇幻', '校园', '冒险', '推理'];
const books = (from, count = 20) => Array.from({ length: count }, (_, n) => ({
  id: String(from + n), name: titles[n % titles.length] + ' · ' + (from + n),
  category: { title: categories[n % categories.length] }, author: n % 2 ? '小满' : '青川工作室',
}));
const series = Array.from({ length: 158 }, (_, i) => ({
  id: String(7001 + i), sort: i + 1, name: '第 ' + (i + 1) + ' 话 · ' + titles[i % titles.length],
}));

function createFixture() {
  const requests = [];
  const state = { requests, delay: {}, fail: {}, handleApi(url, res) {
    const endpoint = url.pathname.slice('/api/'.length);
    const query = url.searchParams;
    const p = Number(query.get('page')) || 1;
    const id = query.get('id') || '100';
    requests.push({ endpoint, p, id, prefetch: query.has('prefetch'), usage: query.get('usage'), refresh: query.get('refresh') });
    if (endpoint === 'img') {
      if (query.has('u')) {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(state.png);
      } else {
        const hue = Number(query.get('path')?.match(/\d+/)?.[0] || 0) * 41 % 360;
        res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
        res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 240">' +
          '<rect width="180" height="240" fill="hsl(' + hue + ',38%,72%)"/>' +
          '<circle cx="110" cy="78" r="40" fill="ivory"/><path d="M0 170L70 90L180 190V240H0" fill="#244067"/>' +
          '<path d="M0 190L180 125V240H0" fill="#153348"/></svg>');
      }
      return true;
    }
    let value = { data: {} };
    switch (endpoint) {
      case 'me': value = { user: { id: '1', username: '本机测试' } }; break;
      case 'home': value.data = Array.from({ length: 18 }, (_, i) => ({
        title: ['本周精选', '最新上架', '热门连载', '新作速递'][i % 4], type: 'promote', id: i + 1,
        content: books(100 + i * 40, 30),
      })); break;
      case 'album': value.data = {
        ...books(Number(id), 1)[0], series, series_id: '1', likes: 632, total_views: 135694, comment_total: 42,
        description: '一张来自远方的明信片，让岛上的列车再次出发。', tags: ['旅行', '夏日', '长篇连载', '海边', '友情'],
        related_list: books(900, 10),
      }; break;
      case 'chapter':
        if (!state.legacy && query.has('prefetch') && query.has('minimal')) { value = { code: 200 }; break; }
        if (!state.legacy) value.translation = { available: false };
        value.data = {
          aid: state.chapterAid || '100',
          images: Array.from({ length: state.imageCount || 3 }, (_, n) => ({ url: 'https://example.invalid/media/' + (n + 1) + '.png' })),
        };
        break;
      case 'categories': value.data = { categories: categories.map((name, i) => ({ id: i, name, type: 'slug', slug: 'cat' + i })) }; break;
      case 'week': value.data = { categories: [{ id: 1, title: '本周' }], type: [{ id: 2, title: '新作' }, { id: 3, title: '连载' }] }; break;
      case 'week_filter':
      case 'favorites': value.data = { list: books(p * 100), total: 60, folder_list: { 0: '全部', 1: '想看' } }; break;
      case 'comments': value.data = { list: [], total: 0 }; break;
      case 'search':
      case 'categories_filter':
      case 'promote_list': value.data = { content: p <= 4 ? books(state.repeatSecond && p === 2 ? 100 : p * 100) : [] }; break;
      case 'config': value = { apiHosts: [], translation: { available: false } }; break;
    }
    const status = state.fail[endpoint] || 200;
    const send = () => {
      if (res.destroyed) return;
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(status === 200 ? value : { error: '模拟请求失败', needAuth: status === 401 }));
    };
    if (state.delay[endpoint]) setTimeout(send, state.delay[endpoint]);
    else send();
    return true;
  } };
  return state;
}

async function withSite(engine, check, fixtureOptions) {
  const state = createFixture();
  const server = await fixtureServer(state, fixtureOptions);
  const errors = [];
  let browser;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    browser = await engine.launch(engine.name() === 'webkit' ? {
      proxy: { server: 'http://127.0.0.1:1', bypass: '127.0.0.1,localhost' },
    } : {
      args: ['--disable-background-networking', '--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=127.0.0.1'],
    });
    const createTab = async (width = 390, height = 844, extra = {}) => {
      const ctx = await browser.newContext({
        viewport: { width, height }, isMobile: width < 900, hasTouch: width < 900,
        reducedMotion: 'reduce', serviceWorkers: 'block', ...extra,
      });
      ctx.setDefaultTimeout(5500);
      ctx.on('request', req => {
        const url = new URL(req.url());
        if (url.protocol.startsWith('http') && url.origin !== origin) errors.push(url.origin);
      });
      await ctx.addInitScript(() => {
        if (location.protocol !== 'http:' || localStorage.getItem('jmw_setting')) return;
        localStorage.setItem('jmw_setting', JSON.stringify({
          onboardingCompleted: true, readMode: 'page', readerToolbarAutoHide: false,
        }));
        localStorage.setItem('jmw_reader_tutorial_dismissed_v1', '1');
        localStorage.setItem('jmw_local_history', JSON.stringify(Array.from({ length: 5 }, (_, i) => ({
          aid: String(100 + i), photoId: String(7091 + i), name: '海风和车站 · ' + (100 + i), page: 7, total: 28,
        }))));
      });
      const tab = await ctx.newPage();
      tab.on('pageerror', error => errors.push(error.message));
      state.png ||= Buffer.from(await tab.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 100; canvas.height = 160;
        const paint = canvas.getContext('2d');
        paint.fillStyle = '#446688'; paint.fillRect(0, 0, 100, 160);
        return canvas.toDataURL().split(',')[1];
      }), 'base64');
      return tab;
    };
    const disconnect = () => {
      server.on('connection', socket => socket.destroy());
      server.closeAllConnections();
    };
    await check({ state, origin, createTab, disconnect });
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    server.close();
  }
}

async function checkBrowse({ state, origin, createTab }) {
  const tab = await createTab();
  const open = (route) => tab.goto(origin + '/#/' + route);
  const count = name => state.requests.filter(r => r.endpoint === name).length;
  const grid = tab.locator('.grid a.comic-card');
  const settle = () => tab.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await open('');
  await tab.locator('.home-content .swiper').waitFor();
  await tab.locator('.hscroll:not(.continue-strip) a').first().waitFor();
  await settle();
  const homeElements = await tab.locator('#main *').count();
  assert(homeElements < 1600, '远处的横条不能创建全部作品节点');
  assert(await tab.locator('.shelf-placeholder').count() > 8);
  const strips = tab.locator('.hscroll:not(.continue-strip)');
  const rail = strips.nth(9);
  await rail.evaluate(el => el.scrollIntoView({ block: 'center' }));
  await rail.locator('a').first().waitFor();
  await rail.evaluate(el => { el.scrollLeft = 1000; });
  await settle();
  const before = await rail.evaluate(el => [scrollY, el.scrollLeft]);
  assert(before[0] > 2000 && before[1] > 500);
  await rail.evaluate(el => el.querySelectorAll('a')[8].click());
  await tab.locator('.album-hero').waitFor();
  await tab.locator('.route-back').click();
  await rail.locator('a').first().waitFor();
  await settle();
  const after = await rail.evaluate(el => [scrollY, el.scrollLeft]);
  assert(Math.abs(after[0] - before[0]) < 5 && Math.abs(after[1] - before[1]) < 5,
    '横纵位置恢复：' + JSON.stringify({ before, after }));
  await tab.locator('#tabbar a').first().click();
  await tab.waitForFunction(() => scrollY === 0);
  console.log('长首页延迟挂载、双轴恢复、当前 Tab 回顶通过，主区节点', homeElements);

  await open('search?q=sea');
  await grid.first().waitFor();
  for (const expected of [40, 60]) {
    await tab.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await grid.nth(expected - 1).waitFor();
  }
  const book = grid.nth(47);
  await book.evaluate(el => el.scrollIntoView({ block: 'center' }));
  await settle();
  const y = await tab.evaluate(() => scrollY);
  const searches = count('search');
  const albums = count('album');
  const comments = count('comments');
  await book.click();
  await tab.locator('.album-hero').waitFor();
  assert.equal(await tab.locator('.chapter-list a').count(), 24);
  const albumElements = await tab.locator('#main *').count();
  assert(albumElements < 350);
  assert.equal(count('comments'), comments);
  const config = count('config');
  await tab.locator('.album-read').click();
  await tab.waitForFunction(() => document.querySelector('.r-page-media img')?.naturalWidth === 100);
  assert.equal(count('config'), config, '章节响应包含翻译能力时不应单独再请求配置');
  assert.equal(count('album'), albums + 1, '阅读器复用同一份已经获取的目录');
  assert.equal(await tab.locator('.r-drawer .list button').count(), 0, '关闭状态不构建整个目录');
  await tab.locator('.r-fab').click();
  await tab.locator('.r-topbar [aria-label="打开章节目录"]').click();
  await tab.locator('.r-drawer .list .cur').waitFor();
  await tab.keyboard.press('End');
  assert.equal(await tab.evaluate(() => document.activeElement === document.querySelector('.r-drawer .list button:last-child')), true);
  await tab.keyboard.press('ArrowUp');
  assert.equal(await tab.evaluate(() => document.activeElement === document.querySelector('.r-drawer .list button:nth-last-child(2)')), true);
  const search = tab.locator('.r-drawer-tools input');
  await search.fill('158');
  assert.equal(await tab.locator('.r-drawer .list button').count(), 1);
  await search.press('Escape');
  assert.equal(await tab.locator('.r-drawer .list button').count(), series.length);
  await search.press('Escape');
  await tab.locator('.r-topbar [aria-label="退出阅读器"]').click();
  await tab.locator('.album-hero').waitFor();
  await tab.locator('.route-back').click();
  await book.waitFor();
  await settle();
  assert(Math.abs(await tab.evaluate(() => scrollY) - y) < 3);
  assert.equal(count('search'), searches, '返回第三页不应再请求前三页');
  assert.equal(count('comments'), comments, '未查看评论时不应查询');
  const field = tab.locator('.search-input-wrap input');
  await tab.locator('.mobile-search').click();
  assert.equal(await field.inputValue(), 'sea');
  assert.equal(await field.evaluate(el => document.activeElement === el), true);
  console.log('搜索三页往返、读取缓存、目录筛选通过，详情主区节点', albumElements);

  await open('album/100');
  await tab.locator('.chapter-list a.is-current').waitFor();
  assert.match(await tab.locator('.album-read').getAttribute('href'), /read\/7091/);
  assert.match(await tab.locator('.album-secondary a').getAttribute('href'), /7001\?aid=100&page=0/);
  await tab.locator('.album-directory').click();
  await tab.locator('.last-chapter').click();
  assert.equal(await tab.locator('.chapter-item.is-current').evaluate(el => document.activeElement === el), true);
  const refresh = tab.getByText('刷新章节', { exact: true });
  const heading = await tab.locator('.album-hero').elementHandle();
  await refresh.click();
  await refresh.waitFor();
  assert.equal(state.requests.findLast(r => r.endpoint === 'album').refresh, '1');
  assert(await heading.evaluate(el => el.isConnected), '无变化时不要重建当前视图');
  await tab.getByText('选章下载', { exact: true }).click();
  assert.equal(await refresh.isVisible(), false);
  const boxes = tab.locator('.chapter-list input');
  await boxes.first().check();
  await tab.locator('[aria-label="下一组章节"]').click();
  await boxes.first().check();
  await tab.locator('.chapter-download-tools button').first().click();
  assert.equal(await tab.locator('.chapter-selection-count').textContent(), '已选 2 章');
  assert.equal(await tab.locator('.chapter-list a').count(), 0);
  await tab.locator('.last-chapter').click();
  assert.equal(await tab.locator('.chapter-item.is-current input').evaluate(el => document.activeElement === el), true);
  assert.equal(await tab.locator('.chapter-selection-count').textContent(), '已选 2 章');
  await tab.getByText('取消选择', { exact: true }).click();
  await tab.locator('.hero-comments').click();
  await tab.locator('.comment-composer textarea').waitFor();
  assert.equal(count('comments'), comments + 1);
  console.log('上次章节定位、跨组选择与评论延迟加载通过');

  state.fail.album = 504;
  await open('album/500');
  await tab.locator('.error-box button').waitFor();
  delete state.fail.album;
  await tab.locator('.error-box button').click();
  await tab.locator('.album-read').waitFor();
  state.fail.chapter = 504;
  await tab.locator('.album-read').click();
  await tab.locator('.r-recovery').waitFor();
  delete state.fail.chapter;
  state.legacy = true;
  await tab.locator('.r-recovery .primary').click();
  await tab.waitForFunction(() => document.querySelector('.r-page-media img')?.naturalWidth === 100);
  assert.equal(count('config'), config + 1, '兼容旧版章节接口');
  state.legacy = false;
  await tab.goBack();
  state.delay.chapter = 3500;
  await tab.locator('.album-read').click();
  await tab.locator('.r-loading button').click();
  await tab.locator('.album-hero').waitFor();
  delete state.delay.chapter;
  console.log('弱网重试、旧版兼容与慢请求退出通过');

  // 从外部直接打开章节，详情失败时正文应先可用，并支持只重试目录。
  state.fail.album = 502;
  await open('read/7004?aid=850');
  await tab.waitForFunction(() => document.querySelector('.r-page-media img')?.naturalWidth === 100);
  await tab.locator('.r-fab').click();
  await tab.locator('.r-topbar [aria-label="打开章节目录"]').click();
  await tab.locator('.retry-directory').waitFor();
  const chapters = count('chapter');
  delete state.fail.album;
  await tab.locator('.retry-directory').click();
  await tab.locator('.r-drawer-tools input').waitFor();
  assert.equal(count('chapter'), chapters, '重试目录不能重取正文');
  assert.equal(state.requests.findLast(r => r.endpoint === 'chapter').usage, 'reader');
  console.log('详情故障不阻塞正文、单独重试目录通过');

  await open('favorites');
  const select = tab.locator('.favorite-card-check');
  await select.first().waitFor();
  const favorites = count('favorites');
  const filter = tab.locator('.favorite-search-input');
  await filter.fill('未匹配的书');
  await tab.locator('.favorite-filter-empty').waitFor();
  await settle();
  assert.equal(count('favorites'), favorites);
  await filter.fill('');
  await select.first().check();
  await select.nth(1).check();
  assert.equal(await tab.locator('.comic-card input').count(), 0);
  assert.equal(await tab.locator('.comic-card-stack.is-selected').count(), 2);
  state.delay.favorite = 600;
  await tab.locator('.favorite-selection-actions').getByText('取消收藏').click();
  await tab.locator('.jmw-modal-actions .danger').click();
  await tab.locator('.favorite-selection-bar').getByText('停止', { exact: true }).click();
  await tab.locator('.navigation-update').waitFor();
  assert.equal(count('favorite'), 1, '中止后不能发送第二个切换请求');
  assert.equal(await tab.locator('.comic-card-stack.is-selected').count(), 1);
  await tab.locator('.navigation-update').click();
  await select.first().waitFor();
  assert.equal(count('favorites'), favorites + 1);
  await select.first().check();
  await select.nth(1).check();
  await tab.locator('.favorite-selection-actions').getByText('取消收藏').click();
  await tab.locator('.jmw-modal-actions .danger').click();
  await tab.locator('.favorite-selection-bar').getByText('停止', { exact: true }).waitFor();
  await open('category');
  await tab.locator('.category-grid').waitFor();
  await tab.waitForTimeout(700);
  assert.equal(count('favorite'), 2, '离开收藏页后不能继续批量写操作');
  console.log('收藏过滤、批量停止与离页取消通过');
  delete state.delay.favorite;
  state.fail.favorites = 403;
  await open('album/853');
  await tab.locator('.action-bar .fav').click();
  await tab.waitForFunction(() => !document.querySelector('.action-bar .fav').disabled);
  assert.equal(count('favorite'), 2, '无权获取收藏夹时不能继续写入');
  delete state.fail.favorites;
  await tab.context().close();
}

async function checkPaging({ createTab, origin, state }) {
  const tab = await createTab();
  const count = key => state.requests.filter(r => r.endpoint === key).length;
  await tab.addInitScript(() => Object.defineProperty(navigator, 'connection', { value: { saveData: true } }));
  state.repeatSecond = true;
  const searches = count('search');
  await tab.goto(origin + '/#/search?q=sea');
  const cards = tab.locator('.search-page .grid a');
  await cards.nth(19).waitFor();
  await tab.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  const next = tab.getByRole('button', { name: '加载下一页' });
  await next.waitFor();
  assert.equal(await cards.count(), 20);
  assert.equal(count('search'), searches + 2, '上游重复页不能触发无限请求');
  await next.click();
  await cards.nth(39).waitFor();
  assert.equal(count('search'), searches + 3);
  delete state.repeatSecond;

  await tab.goto(origin + '/#/favorites');
  const select = tab.locator('.favorite-card-check');
  await select.nth(19).waitFor();
  const pages = count('favorites');
  await tab.locator('.favorite-filter-toggle').click();
  state.delay.favorites = 320;
  const load = tab.getByRole('button', { name: '加载全部', exact: true });
  await load.click();
  await tab.getByRole('button', { name: '停止加载' }).click();
  await select.nth(39).waitFor();
  await next.waitFor();
  assert.equal(count('favorites'), pages + 1);
  delete state.delay.favorites;
  await load.click();
  await select.nth(59).waitFor();
  await tab.getByRole('button', { name: '已加载全部' }).waitFor();
  await tab.locator('.favorite-search-input').fill('青川');
  assert.equal(await tab.locator('.comic-card-stack:visible').count(), 30);
  await tab.locator('.favorite-search-input').fill('');
  assert.equal(await tab.locator('.comic-card-stack:visible').count(), 60);
  const writes = count('favorite');
  state.fail.favorite = 504;
  await select.first().check();
  await select.nth(1).check();
  await tab.locator('.favorite-selection-actions').getByText('取消收藏').click();
  await tab.locator('.jmw-modal-actions .danger').click();
  await tab.locator('.navigation-update').waitFor();
  assert.equal(count('favorite'), writes + 1);
  assert(await select.first().isDisabled(), '切换结果未知时必须刷新后再写入');
  delete state.fail.favorite;
  await tab.locator('.navigation-update').click();
  await select.first().waitFor();
  assert(await select.first().isEnabled());
  assert.equal(await tab.locator('link[rel="modulepreload"][href*="reader.js"]').count(), 0);
  await tab.context().close();
  console.log('重复分页、停止加载与续载、收藏切换结果未知、节流模式通过');
}

async function checkNavigation({ createTab, origin, state }) {
  const tab = await createTab(1280, 800);
  const open = route => tab.goto(origin + '/#/' + route);
  await open('');
  const shelf = tab.locator('.home-content > .hscroll:not(.continue-strip)').first();
  await shelf.locator('a').first().waitFor();
  // ResizeObserver 首次测量后才启用按钮，使用真实点击等待可操作，避免越过禁用态。
  await shelf.locator('xpath=preceding-sibling::*[1]').locator('.shelf-arrow').last().click();
  await tab.waitForFunction(() => document.querySelector('.home-content > .hscroll:not(.continue-strip)').scrollLeft > 100);
  const search = tab.locator('.top-search input');
  await search.fill('测试');
  await search.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  assert.equal(new URL(tab.url()).hash, '#/');
  await search.press('Enter');
  await tab.locator('.search-input-wrap').waitFor();
  assert.equal(new URLSearchParams(new URL(tab.url()).hash.split('?')[1]).get('q'), '测试');
  const active = tab.locator('#topbar .search-input-wrap input');
  assert.equal(await tab.locator('#topbar input:visible').count(), 1);
  await active.fill('未提交的搜索词');
  await tab.setViewportSize({ width: 840, height: 740 });
  await tab.locator('#main .search-input-wrap input').waitFor();
  assert.equal(await tab.locator('#main .search-input-wrap input').inputValue(), '未提交的搜索词');
  await tab.setViewportSize({ width: 900, height: 680 });
  await active.waitFor();
  assert.equal(await active.inputValue(), '未提交的搜索词');
  await tab.keyboard.press('/');
  assert.equal(await active.evaluate(el => el === document.activeElement), true);
  await open('week');
  await tab.locator('.pager button').last().click();
  await tab.locator('.grid a[href="#/album/200"]').waitFor();
  await tab.locator('.grid a').first().click();
  await tab.locator('.album-read').waitFor();
  await tab.goBack();
  await tab.locator('.pager .cur').filter({ hasText: '2 / 3' }).waitFor();
  assert.equal(state.requests.findLast(r => r.endpoint === 'week_filter').p, 2);
  await tab.context().close();

  const mobile = await createTab();
  await mobile.addInitScript(() => { delete window.IntersectionObserver; });
  await mobile.goto(origin + '/#/category/list?c=cat1');
  await mobile.locator('.grid a').first().waitFor();
  await mobile.getByText('加载下一页').click();
  await mobile.locator('.grid a').nth(39).waitFor();
  const before = state.requests.filter(r => r.endpoint === 'categories_filter').length;
  await mobile.locator('.grid a').nth(35).click();
  await mobile.locator('.album-read').waitFor();
  await mobile.goBack();
  await mobile.locator('.grid a').nth(39).waitFor();
  assert.equal(state.requests.filter(r => r.endpoint === 'categories_filter').length, before);
  await mobile.context().close();
  console.log('桌面横滑、输入法、周榜页码与无 Observer 的分类分页通过');
}

async function checkLazyRoute({ createTab, origin }) {
  const tab = await createTab();
  let resume;
  const delay = new Promise(resolve => { resume = resolve; });
  await tab.route('**/js/user.js*', async route => { await delay; await route.continue(); });
  await tab.goto(origin + '/#/category');
  await tab.locator('.category-grid').waitFor();
  await tab.locator('#tabbar a[href="#/user"]').click();
  try {
    await tab.locator('#main .loading-state .btn').click();
    await tab.locator('.category-grid').waitFor();
  } finally {
    resume();
  }
  await tab.waitForLoadState('networkidle');
  assert.equal(await tab.locator('.user-page').count(), 0, '迟到的模块不能覆盖新页面');
  await tab.locator('#tabbar a[href="#/user"]').click();
  await tab.locator('.user-page').waitFor();
  await tab.context().close();
  console.log('慢模块退出、迟到响应隔离与再次打开通过');
}

async function checkInterruptedPrefetch({ origin, state, createTab }) {
  const tab = await createTab();
  state.imageCount = 30;
  try {
    await tab.goto(origin + '/#/category');
    await tab.locator('.category-grid').waitFor();
    await tab.evaluate(() => {
      const prefs = JSON.parse(localStorage.getItem('jmw_setting'));
      localStorage.setItem('jmw_setting', JSON.stringify({
        ...prefs, imageDirect: 'off', readMemoryOptEnabled: true, readDecodeConcurrency: 1, prefetchCount: 5,
      }));
    });
    await tab.reload();
    await tab.locator('.category-grid').waitFor();
    await tab.evaluate(() => {
      const request = window.fetch.bind(window);
      const events = window.imageEvents = [];
      window.fetch = (input, options) => {
        const page = Number(new URL(input, location.href).searchParams.get('u')?.match(/\/media\/(\d+)\.png$/)?.[1]);
        if (page) events.push('start:' + page);
        if (page !== 2 && page !== 29) return request(input, options);
        return new Promise((_, reject) => {
          options.signal.addEventListener('abort', () => {
            events.push('abort:' + page);
            reject(new DOMException('cancelled', 'AbortError'));
          }, { once: true });
        });
      };
    });
    await tab.goto(origin + '/#/read/7004?aid=850');
    await tab.waitForFunction(() => window.imageEvents.includes('start:2') && document.querySelector('.pages img')?.naturalWidth === 100);
    await tab.keyboard.press('s');
    await tab.locator('input[aria-label="跳转页码"]').evaluate(el => {
      el.value = '30';
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await tab.waitForFunction(() => document.querySelector('.r-center')?.textContent === '30 / 30'
      && document.querySelector('.pages img')?.naturalWidth === 100 && window.imageEvents.includes('start:29'));
    await tab.goto(origin + '/#/category');
    await tab.locator('.category-grid').waitFor();
    assert.deepEqual(await tab.evaluate(() => window.imageEvents),
      ['start:1', 'start:2', 'abort:2', 'start:30', 'start:29', 'abort:29']);
    console.log('单槽慢预取：跳页和离开时取消旧图，当前页优先，无残余排队请求');
  } finally {
    delete state.imageCount;
    await tab.context().close();
  }
}

async function checkScrollReader({ origin, state, createTab }) {
  const tab = await createTab();
  await tab.goto(origin + '/#/category');
  await tab.locator('.category-grid').waitFor();
  await tab.evaluate(() => {
    const prefs = JSON.parse(localStorage.getItem('jmw_setting'));
    localStorage.setItem('jmw_setting', JSON.stringify({ ...prefs, readMode: 'scroll' }));
  });
  await tab.reload();
  await tab.locator('.category-grid').waitFor();
  const at = n => tab.waitForFunction(k => document.querySelector('.r-center')?.textContent === k + ' / 3', n);
  const nextRequests = () => state.requests.filter(r => r.endpoint === 'chapter' && r.usage === 'next');
  const start = nextRequests().length;
  await tab.goto(origin + '/#/album/610');
  await tab.locator('.album-read').click();
  await tab.waitForFunction(() => document.querySelector('.pages img')?.naturalWidth === 100);
  await tab.keyboard.press('PageDown');
  await at(2);
  await tab.keyboard.press('End');
  await at(3);
  await tab.keyboard.press('Home');
  await at(1);
  await tab.waitForTimeout(1100);
  assert.equal(nextRequests().length, start, '路过末页不可触发预热');
  const response = tab.waitForResponse(r => r.url().includes('usage=next'));
  await tab.keyboard.press('End');
  await at(3);
  assert.deepEqual(await (await response).json(), { code: 200 });
  assert.equal(nextRequests().length, start + 1);
  assert.equal(nextRequests().at(-1).id, '7002');
  await tab.locator('.r-scroll-footer .primary').click();
  await tab.waitForURL('**/#/read/7002?aid=610');
  await at(1);
  await tab.keyboard.press('Escape');
  await tab.locator('.album-read').waitFor();
  assert.equal(new URL(tab.url()).hash, '#/album/610');
  await tab.goto(origin + '/#/read/7158?aid=610');
  await tab.locator('.r-scroll-footer .r-footer-btn').click();
  await tab.locator('.album-hero').waitFor();
  await tab.locator('.route-back').click();
  await tab.locator('.category-grid').waitFor();
  await tab.context().close();
  console.log('长卷按键、快速掠过末页、下一章轻量预热与章尾返回路径通过');
}

async function checkHistory({ origin, createTab }) {
  const tab = await createTab();
  await tab.goto(origin + '/#/category');
  await tab.locator('.category-grid').waitFor();
  await tab.evaluate(() => {
    const rows = Array.from({ length: 200 }, (_, i) => ({
      aid: String(100 + i), photoId: String(7001 + i), name: '本地阅读 · ' + (100 + i), total: 48, page: 16,
    }));
    rows[1] = { AID: '101', chapterId: '7002', name: '旧版', offline: true };
    localStorage.setItem('jmw_local_history', JSON.stringify([null, ...rows]));
    location.hash = '#/local-history';
  });
  const rows = tab.locator('.local-history-item');
  await rows.first().waitFor();
  assert.equal(await rows.count(), 30);
  const elements = await tab.locator('#main *').count();
  assert(elements < 800);
  const remove = rows.first().locator('button');
  await remove.press('Space');
  await tab.locator('.jmw-modal-actions').waitFor();
  assert.equal(new URL(tab.url()).hash, '#/local-history', '删除按钮不能触发详情跳转');
  await tab.keyboard.press('Escape');
  assert.equal(await rows.first().locator('.local-history-album').getAttribute('href'), '#/album/100');
  await remove.press('Enter');
  await tab.locator('.jmw-modal-actions .danger').click();
  assert.equal(await rows.first().locator('.history-resume').getAttribute('href'), '#/offline/101/7002');
  await tab.locator('.history-page > .btn.block').click();
  assert.equal(await rows.count(), 60);
  const search = tab.locator('.local-history-controls input');
  await search.fill('JM277');
  assert.equal(await rows.count(), 1);
  assert.equal(await rows.first().locator('.history-resume').getAttribute('href'), '#/read/7178?aid=277');
  await rows.first().locator('.local-history-album').click();
  await tab.locator('.album-hero').waitFor();
  await tab.goBack();
  await rows.first().waitFor();
  assert.equal(await search.inputValue(), 'JM277');
  await tab.locator('.local-history-head button').click();
  await tab.locator('.jmw-modal-actions .danger').click();
  await tab.locator('.history-page .empty').waitFor();
  assert.equal(await rows.count(), 0);
  assert.equal(await tab.evaluate(() => localStorage.getItem('jmw_local_history')), null);
  await tab.context().close();
  console.log('长历史分页、删除键盘隔离、旧记录与返回筛选通过，历史主区节点', elements);
}

async function checkAccess({ origin, state, createTab }) {
  const tab = await createTab();
  state.fail.me = 401;
  await tab.route('**/js/gate.js*', route => route.abort());
  await tab.goto(origin + '/#/local-history');
  await tab.locator('#main .error-box button').waitFor();
  assert.equal(await tab.locator('.history-page,.continue-strip').count(), 0, '验证模块未能加载不能误当作离线');
  await tab.unroute('**/js/gate.js*');
  await tab.locator('#main .error-box button').click();
  const gate = tab.locator('#password-gate-input');
  await gate.waitFor();
  assert.equal(await gate.evaluate(el => document.activeElement === el), false);
  delete state.fail.me;
  await gate.fill('fixture');
  await gate.press('Enter');
  await tab.locator('.history-page').waitFor();
  state.fail.album = 401;
  await tab.goto(origin + '/#/album/823');
  await gate.waitFor();
  await tab.goto(origin + '/#/local-history');
  assert.equal(await tab.locator('.history-page').count(), 0, '验证前换路由不应绘制本地历史');
  delete state.fail.album;
  await gate.fill('fixture');
  await gate.press('Enter');
  await tab.locator('.history-page').waitFor();
  await tab.context().close();
  console.log('门禁模块加载失败不展示历史、冷启动和运行中重新验证通过');
}

async function checkControls({ origin, createTab }) {
  const tab = await createTab(812, 375);
  await tab.goto(origin + '/#/favorites');
  await tab.locator('.favorite-card-check').first().waitFor();
  assert(await tab.locator('.favorite-card-check').first().evaluate(el => +getComputedStyle(el).opacity > .9),
    '宽屏触摸设备不能依赖悬停才能看到选择框');
  await tab.goto(origin + '/#/album/100');
  await tab.locator('.chapter-item.is-current').waitFor();
  const weakest = await tab.evaluate(async () => {
    const { updateSetting } = await import('/js/store.js');
    // Canvas 将相对色、半透明背景按实际使用方式转换成 sRGB 后再测亮度。
    const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const linear = x => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4;
    const light = (color, base = '#fff') => {
      canvas.fillStyle = base;
      canvas.fillRect(0, 0, 1, 1);
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
      const [r, g, b] = Array.from(canvas.getImageData(0, 0, 1, 1).data).map(x => linear(x / 255));
      return .2126 * r + .7152 * g + .0722 * b;
    };
    let minimum = 21;
    for (const theme of ['light', 'dark']) {
      for (const palette of ['default', 'ocean', 'sunset', 'forest', 'lavender', '#ffffff', '#000000', '#00ff00', '#00ffff']) {
        updateSetting(palette[0] === '#' ? { theme, palette: 'custom', customColors: { primary: palette } } : { theme, palette });
        for (const key of ['.album-read', '.chapter-item.is-current']) {
          const style = getComputedStyle(document.querySelector(key));
          const a = light(style.color);
          const b = light(style.backgroundColor, style.getPropertyValue('--bg'));
          minimum = Math.min(minimum, (Math.max(a, b) + .05) / (Math.min(a, b) + .05));
        }
      }
    }
    return minimum;
  });
  assert(weakest >= 4.5, '阅读主操作与当前章对比度不足：' + weakest);
  console.log('宽屏触摸与 18 组主题/调色板检查通过，抽检最低对比度', weakest.toFixed(2));
  await tab.context().close();
}

async function checkLayouts({ origin, createTab }) {
  const sizes = [[320, 580], [390, 844], [667, 300], [812, 375], [900, 680], [1366, 800]];
  const pages = [
    ['', '.swiper .slide.on'], ['category', '.category-grid'], ['category/list?c=cat1', '.search-page .grid a'],
    ['week', '.pager'], ['search', '.search-input-wrap'], ['search?q=sea', '.search-page .grid a'],
    ['album/100', '.chapter-item.is-current'], ['favorites', '.favorite-card-check'], ['user', '.user-page'],
    ['settings', '.settings-page'], ['downloads', '.download-center'], ['local-history', '.history-page'],
    ['advanced', '.advanced-hub-page'], ['promote/list?id=3', '.grid a'], ['read/7091?aid=100', '.r-page-media img'],
  ];
  const errors = [];
  for (const [width, height] of sizes) {
    const tab = await createTab(width, height, { colorScheme: [390, 812, 1366].includes(width) ? 'dark' : 'light' });
    tab.on('console', m => { if (m.type() === 'error') errors.push([width, m.text()]); });
    for (const [hash, selector] of pages) {
      await tab.goto(origin + '/#/' + hash, { waitUntil: 'domcontentloaded' });
      if (!hash && width === 390) await tab.addStyleTag({ content: ':root{--safe-top:47px;--safe-bottom:34px}' });
      if (!hash && width === 812) await tab.addStyleTag({ content: ':root{--safe-left:44px;--safe-right:44px;--safe-bottom:21px}' });
      await tab.locator(selector).first().waitFor();
      if (hash === 'favorites') await tab.locator('.favorite-card-check').nth(8).check();
      if (hash.startsWith('read/')) {
        await tab.locator('.r-fab').click();
        await tab.locator('.r-topbar [aria-label="打开章节目录"]').click();
        await tab.locator('.r-drawer .cur').waitFor();
        // 不依赖 click() 自动滚入视口：先验证 header、当前章和关闭后的退出按钮。
        assert(await tab.evaluate(() => {
          const row = document.querySelector('.r-drawer .cur').getBoundingClientRect();
          const list = document.querySelector('.r-drawer .list').getBoundingClientRect();
          return document.querySelector('#reader').scrollTop === 0
            && document.querySelector('.r-drawer-head').getBoundingClientRect().top >= 0
            && Math.abs(row.top + row.bottom - list.top - list.bottom) <= 2;
        }), width + ' 目录居中不得滚动外层');
        await tab.keyboard.press('Escape');
        assert(await tab.evaluate(() => {
          const exit = document.querySelector('.r-topbar [aria-label="退出阅读器"]');
          const box = exit.getBoundingClientRect();
          return box.top >= 0 && exit.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
        }), width + ' 目录收起后顶栏可点击');
      }
      const defects = await tab.evaluate(() => {
        const bad = [];
        for (const node of document.querySelectorAll('html,body,#main,#topbar,#tabbar,.page,.action-bar,.album-read,'
          + '.chapter-range,.chapter-download-tools,.grid,.setting-item,.week-toolbar,.search-form,.r-topbar,'
          + '.favorite-selection-actions,.favorite-selection-bar')) {
          if (node.clientWidth && node.scrollWidth > node.clientWidth + 1) bad.push(node.id || node.className || node.tagName);
        }
        const poster = document.querySelector('.slide.on .slide-poster');
        if (poster?.offsetWidth && document.querySelector('.swiper-controls').getBoundingClientRect().right
            > poster.getBoundingClientRect().left) bad.push('轮播控件遮挡海报');
        if (document.querySelector('.album-read')?.offsetHeight > 48) bad.push('阅读按钮换行');
        if (innerHeight <= 380 && document.querySelector('.favorite-selection-bar')?.offsetHeight > 62) bad.push('横屏多选栏过高');
        if (location.hash === '#/search' && matchMedia('(pointer:coarse)').matches
            && document.activeElement.matches('input, textarea')) bad.push('手机自动拉起键盘');
        return bad;
      });
      assert.deepEqual(defects, [], width + ' ' + hash);
    }
    await tab.context().close();
  }
  assert.deepEqual(errors, []);
  console.log('路由布局/横向溢出/控制台通过：', sizes.length, '组视口 ×', pages.length, '个页面状态');
}

async function checkWebKitStorage({ origin, createTab, disconnect }) {
  const tab = await createTab(390, 844, { serviceWorkers: 'allow' });
  const ctx = tab.context();
  await tab.goto(origin + '/#/search');
  await tab.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 15000 });
  const storage = await tab.evaluate(async () => {
    const off = await import('/js/offline.js');
    const blob = new Blob(['fixture'], { type: 'image/png' });
    try {
      await off.putOfflineImage({ aid: '7', photoId: '701', index: 0, blob });
    } catch (error) {
      if (error.name !== 'OfflineBlobStorageError' || !error.message.includes('保存离线图片')) throw error;
      return '窗口限制 Blob，已明确提示';
    }
    if ((await off.getOfflineImage('7', '701', 0))?.blob?.size !== blob.size) throw new Error('离线图片回读失败');
    return 'Blob 可回读';
  });
  await tab.close();
  // Windows WebKit 的 setOffline 可能在进入 SW 前直接拦下导航，改为真正断开测试源站。
  disconnect();
  const cold = await ctx.newPage();
  const response = await cold.goto(origin + '/');
  assert(response.fromServiceWorker(), '断开后入口应来自 Service Worker');
  await cold.locator('.home-content .error-box').waitFor();
  await ctx.close();
  console.log('WebKit 断源冷启动通过；', storage);
}

async function run(engine) {
  await withSite(engine, async site => {
    await checkBrowse(site);
    await checkPaging(site);
    await checkNavigation(site);
    await checkLazyRoute(site);
    await checkInterruptedPrefetch(site);
    await checkScrollReader(site);
    await checkHistory(site);
    await checkAccess(site);
    await checkControls(site);
    await checkLayouts(site);
    if (engine.name() === 'webkit') await checkWebKitStorage(site);
  });
}

module.exports = { withSite, checkBrowse, run };
if (require.main === module) {
  const playwright = require('playwright');
  run(process.argv.includes('--webkit') ? playwright.webkit : playwright.chromium)
    .catch(error => { console.error(error); process.exitCode = 1; });
}
