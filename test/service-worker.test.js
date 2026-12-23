'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { webcrypto } = require('crypto');
const { contentHash, createStaticAssets } = require('../lib/static-assets');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const ORIGIN = 'https://jm-web.test';
const workerSource = fs.readFileSync(path.join(PUBLIC, 'sw.js'), 'utf8');

function cacheKey(input) {
  const value = typeof input === 'string' ? input : input.url;
  return new URL(value, ORIGIN).href;
}

class MemoryCache {
  constructor() {
    this.entries = new Map();
    this.matchError = null;
    this.putError = null;
  }

  async put(request, response) {
    if (this.putError) throw this.putError;
    if (this.omit === request) return;
    this.entries.set(cacheKey(request), response.clone());
  }

  async keys() {
    return [...this.entries.keys()].map(url => new Request(url));
  }

  async match(request) {
    if (this.matchError) throw this.matchError;
    const response = this.entries.get(cacheKey(request));
    return response ? response.clone() : undefined;
  }

  async delete(request) {
    return this.entries.delete(cacheKey(request));
  }
}

function createWorkerHarness(initialFetch) {
  const listeners = new Map();
  const stores = new Map();
  let fetchImpl = initialFetch;
  let openError = null;
  const cacheStorage = {
    async open(name) {
      if (openError) throw openError;
      if (!stores.has(name)) stores.set(name, new MemoryCache());
      return stores.get(name);
    },
    async keys() {
      return [...stores.keys()];
    },
    async delete(name) {
      return stores.delete(name);
    },
    // 保留全局 match，以便回归测试证明导航 fallback 不会误用它。
    async match(request) {
      for (const cache of stores.values()) {
        const response = await cache.match(request);
        if (response) return response;
      }
      return undefined;
    },
  };
  const self = {
    location: new URL(`${ORIGIN}/sw.js`),
    clients: { claim: async () => {} },
    skipWaiting() {},
    addEventListener(type, listener) {
      listeners.set(type, listener);
    },
  };
  const context = vm.createContext({
    URL,
    Response,
    crypto: webcrypto,
    btoa, TextEncoder,
    caches: cacheStorage,
    fetch: (...args) => fetchImpl(...args),
    self,
  });
  vm.runInContext(`${workerSource}\n;globalThis.__swTest = { CACHE_VERSION, SHELL, precache, navigationResponse, staticResponse, openShellCache };`, context,
    { filename: path.join(PUBLIC, 'sw.js') });

  return {
    cacheStorage,
    cacheVersion: context.__swTest.CACHE_VERSION,
    activeCache: () => context.__swTest.openShellCache(),
    shell: Array.from(context.__swTest.SHELL),
    setFetch(next) {
      fetchImpl = next;
    },
    setOpenError(error) {
      openError = error;
    },
    async precache() {
      return context.__swTest.precache();
    },
    async lifecycle(type, data) {
      const jobs = [];
      listeners.get(type)({ data, waitUntil(promise) { jobs.push(promise); } });
      await Promise.all(jobs);
    },
    intercepted(pathname) {
      let intercepted = false;
      listeners.get('fetch')({
        request: { method: 'GET', mode: 'cors', url: new URL(pathname, ORIGIN).href },
        respondWith() { intercepted = true; },
      });
      return intercepted;
    },
    async navigate(pathname) {
      const listener = listeners.get('fetch');
      assert(listener, 'Service Worker 必须注册 fetch 处理器');
      let responsePromise;
      const background = [];
      listener({
        request: { method: 'GET', mode: 'navigate', url: new URL(pathname, ORIGIN).href },
        waitUntil(promise) { background.push(promise); },
        respondWith(value) {
          responsePromise = Promise.resolve(value);
        },
      });
      assert(responsePromise, `导航 ${pathname} 必须由 Service Worker 响应`);
      const response = await responsePromise;
      await Promise.all(background);
      return response;
    },
    async staticRequest(pathname) {
      return context.__swTest.staticResponse({
        method: 'GET', mode: 'cors', url: new URL(pathname, ORIGIN).href,
      });
    },
  };
}

function networkResponse(body, contentType, responseUrl = '') {
  const response = new Response(body, { status: 200, headers: { 'Content-Type': contentType } });
  Object.defineProperty(response, 'type', { value: 'basic' });
  if (responseUrl) Object.defineProperty(response, 'url', { value: new URL(responseUrl, ORIGIN).href });
  return response;
}

const codePaths = ['js', 'css'].flatMap((dir) => fs.readdirSync(path.join(PUBLIC, dir))
  .filter((file) => /\.(?:js|css)$/.test(file)).map((file) => '/' + dir + '/' + file));
function shellResponse(request, prefix = 'shell') {
  const url = typeof request === 'string' ? request : request.url;
  const pathname = new URL(url, ORIGIN).pathname;
  if (pathname === '/' || pathname === '/index.html') {
    const digest = contentHash(JSON.stringify(codePaths.map((name) => name + '=' + contentHash(prefix + ':' + name)).sort()));
    const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8')
      .replace('</head>', '<meta name="jmw-shell" content="' + digest + '"></head>');
    return networkResponse(html, 'text/html', url);
  }
  const mime = pathname.endsWith('.js') ? 'text/javascript'
    : pathname.endsWith('.css') ? 'text/css'
      : pathname.endsWith('.png') ? 'image/png'
        : pathname.endsWith('.svg') ? 'image/svg+xml'
          : pathname.endsWith('.ico') ? 'image/x-icon' : 'application/manifest+json';
  return networkResponse(`${prefix}:${url}`, mime, url);
}

function collectModuleDependencies(entry) {
  const pending = [entry];
  const visited = new Set();
  while (pending.length) {
    const current = pending.pop();
    if (visited.has(current)) continue;
    visited.add(current);
    const filename = path.join(PUBLIC, ...current.split('/').filter(Boolean));
    assert(fs.existsSync(filename), `入口依赖不存在：${current}`);
    const source = fs.readFileSync(filename, 'utf8');
    const specifiers = [
      ...source.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g),
      ...source.matchAll(/\bimport\s*['"]([^'"]+)['"]/g),
      ...source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g),
    ].map((match) => match[1]);
    for (const specifier of specifiers) {
      if (!specifier.startsWith('.')) continue;
      const dependency = new URL(specifier, `${ORIGIN}${current}`).pathname;
      if (!visited.has(dependency)) pending.push(dependency);
    }
  }
  return visited;
}

function verifyShellInventory(shell) {
  assert.match(workerSource, /const CACHE_VERSION = 'jmw-shell-v41'/, '外壳/版本化模块策略变更必须升级缓存版本');
  const shellSet = new Set(shell);
  assert.strictEqual(shellSet.size, shell.length, 'SHELL 不得包含重复缓存键');
  assert(shellSet.has('/js/navigation.js'), 'SHELL 必须包含 app.js 的 navigation.js 依赖');
  assert(shellSet.has('/js/navigation-cache.js'), 'SHELL 必须包含返回导航缓存模块');
  for (const url of ['/js/feedback.js', '/css/feedback.css']) assert(shellSet.has(url), '留言板资源必须预缓存：' + url);
  for (const url of ['/js/analytics-client.js', '/js/analytics-view.js', '/css/analytics.css']) assert(shellSet.has(url), `统计资源必须预缓存：${url}`);

  for (const url of shell) {
    const pathname = url === '/' ? '/index.html' : new URL(url, ORIGIN).pathname;
    const filename = path.join(PUBLIC, ...pathname.split('/').filter(Boolean));
    assert(fs.existsSync(filename), `SHELL 文件不存在：${url}`);
    assert(fs.statSync(filename).isFile(), `SHELL 项不是文件：${url}`);
  }

  const required = new Set(['/', '/index.html']);
  const index = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  for (const match of index.matchAll(/\b(?:src|href)="(\/[^"?#]*)/g)) required.add(match[1]);

  const manifest = JSON.parse(fs.readFileSync(path.join(PUBLIC, 'manifest.webmanifest'), 'utf8'));
  const visitManifest = (value) => {
    if (Array.isArray(value)) return value.forEach(visitManifest);
    if (!value || typeof value !== 'object') return;
    if (typeof value.src === 'string' && value.src.startsWith('/')) {
      required.add(new URL(value.src, ORIGIN).pathname);
    }
    Object.values(value).forEach(visitManifest);
  };
  visitManifest(manifest);
  for (const dependency of collectModuleDependencies('/js/app.js')) required.add(dependency);

  const missing = [...required].filter((url) => !shellSet.has(url)).sort();
  assert.deepStrictEqual(missing, [], `SHELL 缺少入口依赖：${missing.join(', ')}`);
}

(async () => {
  const harness = createWorkerHarness(async () => {
    throw new Error('测试尚未配置网络响应');
  });
  verifyShellInventory(harness.shell);
  for (const path of ['/api/session.js', '/api/images/test.png', '/healthz', 'https://other.test/js/app.js']) {
    assert.strictEqual(harness.intercepted(path), false, '外壳不得接管 API、健康检查或跨域请求');
  }

  const cache = await harness.cacheStorage.open(harness.cacheVersion);
  const knownGood = '<!doctype html><title>known-good-shell</title>';
  await cache.put('/index.html', networkResponse(knownGood, 'text/html; charset=utf-8'));
  const stale = networkResponse('current-release', 'text/javascript');
  stale.headers.set('Cache-Control', 'private, No-Store');
  await cache.put('/js/app.js', networkResponse('original', 'text/javascript'));
  harness.setFetch(async () => stale);
  const staleFallback = await harness.staticRequest('/js/app.js?v=' + contentHash('original'));
  assert.strictEqual(await staleFallback.text(), 'original', '不能用其他版本的响应替换当前模块');
  assert.strictEqual(await (await cache.match('/js/app.js')).text(), 'original', 'no-store 不得写入离线外壳');

  // 复现原缺陷：地址栏导航到 JS 时 mode=navigate，但不得覆盖离线首页。
  harness.setFetch(async () => networkResponse('console.log("asset")', 'text/javascript'));
  const assetNavigation = await harness.navigate('/js/app.js');
  assert.strictEqual(await assetNavigation.text(), 'console.log("asset")');
  assert.strictEqual(await (await cache.match('/index.html')).text(), knownGood,
    'JS 导航响应不得污染 /index.html');

  // 即使请求的是根入口，错误 MIME 的成功响应也不得进入 HTML fallback 缓存。
  harness.setFetch(async () => networkResponse('not html', 'application/javascript'));
  await harness.navigate('/');
  assert.strictEqual(await (await cache.match('/index.html')).text(), knownGood,
    '错误 MIME 的根导航响应不得污染 /index.html');

  harness.setFetch(async () => networkResponse('<!doctype html><title>proxy error</title>', 'text/html'));
  await harness.navigate('/');
  assert.strictEqual(await (await cache.match('/index.html')).text(), knownGood,
    '缺少应用入口标记的 HTML 不得污染 /index.html');

  const realIndex = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  harness.setFetch(async () => networkResponse(realIndex, 'text/html', '/signin'));
  await harness.navigate('/');
  assert.strictEqual(await (await cache.match('/index.html')).text(), knownGood,
    '重定向到非入口 URL 的 HTML 不得污染 /index.html');

  // SPA 兜底路径和重定向页不承担更新离线入口的职责，只接受明确的 / 或 /index.html。
  harness.setFetch(async () => networkResponse('<!doctype html><title>other-page</title>', 'text/html'));
  await harness.navigate('/some-page');
  assert.strictEqual(await (await cache.match('/index.html')).text(), knownGood,
    '非入口路径的 HTML 不得覆盖 /index.html');

  const refreshed = realIndex;
  harness.setFetch(async () => networkResponse(refreshed, 'text/html; charset=UTF-8'));
  assert.strictEqual(await (await harness.navigate('/index.html?deploy=next')).text(), refreshed);
  assert.strictEqual(await (await cache.match('/index.html')).text(), knownGood,
    '合法入口 HTML 也不能单独替换整套离线快照中的首页');

  // 服务端把入口改写为内联 `import "/js/app.js"`（经 import map 走版本化 URL）后，
  // 该 HTML 同样是合法入口；内联脚本若导入其他模块则不算。
  const rewritten = realIndex.replace(
    /<script\s+type="module"\s+src="\/js\/app\.js"\s*><\/script>/,
    '<script type="module">import "/js/app.js";</script>',
  );
  assert.notStrictEqual(rewritten, realIndex, '测试前提：源 index.html 含模块入口脚本');
  harness.setFetch(async () => networkResponse(rewritten, 'text/html'));
  assert.strictEqual(await (await harness.navigate('/')).text(), rewritten);
  assert.strictEqual(await (await cache.match('/index.html')).text(), knownGood,
    '没有对应整套资源的改写入口也不应覆盖离线首页');
  const foreignImport = rewritten.replace('import "/js/app.js";', 'import "/js/evil.js";');
  harness.setFetch(async () => networkResponse(foreignImport, 'text/html'));
  await harness.navigate('/');
  assert.strictEqual(await (await cache.match('/index.html')).text(), knownGood,
    '内联脚本导入的不是 /js/app.js 时不得视为应用入口');

  // 旧版本缓存先插入一个污染项；断网时必须只读取当前 CACHE_VERSION。
  const offlineHarness = createWorkerHarness(async () => {
    throw new TypeError('Failed to fetch');
  });
  const oldCache = await offlineHarness.cacheStorage.open('jmw-shell-v5');
  await oldCache.put('/index.html', networkResponse('console.log("old poison")', 'text/javascript'));
  const currentCache = await offlineHarness.cacheStorage.open(offlineHarness.cacheVersion);
  await currentCache.put('/index.html', networkResponse(knownGood, 'text/html'));
  const offlineResponse = await offlineHarness.navigate('/');
  assert.strictEqual(await offlineResponse.text(), knownGood,
    '断网导航必须返回当前版本的 /index.html');
  assert.match(offlineResponse.headers.get('content-type') || '', /^text\/html\b/i);

  // Cache Storage 被浏览器策略、配额或损坏阻断时，在线请求必须退化为网络直连。
  const noCacheHarness = createWorkerHarness(async () =>
    networkResponse(realIndex, 'text/html; charset=utf-8'));
  noCacheHarness.setOpenError(new Error('Cache Storage unavailable'));
  const onlineWithoutCache = await noCacheHarness.navigate('/');
  assert.strictEqual(await onlineWithoutCache.text(), realIndex,
    '缓存打开失败不得阻断在线导航');
  noCacheHarness.setFetch(async () => networkResponse('asset-online', 'text/javascript'));
  const staticWithoutCache = await noCacheHarness.staticRequest('/js/app.js');
  assert.strictEqual(await staticWithoutCache.text(), 'asset-online',
    '缓存打开失败不得阻断在线静态资源');

  const matchFailureHarness = createWorkerHarness(async () =>
    networkResponse('asset-after-match-error', 'text/javascript'));
  const brokenMatchCache = await matchFailureHarness.cacheStorage.open(matchFailureHarness.cacheVersion);
  brokenMatchCache.matchError = new Error('cache.match failed');
  const staticAfterMatchFailure = await matchFailureHarness.staticRequest('/js/app.js');
  assert.strictEqual(await staticAfterMatchFailure.text(), 'asset-after-match-error',
    '缓存读取失败不得发生在网络请求之前并中断响应');

  noCacheHarness.setFetch(async () => { throw new TypeError('network also unavailable'); });
  const noNetworkOrCache = await noCacheHarness.navigate('/');
  assert.strictEqual(noNetworkOrCache.status, 0,
    '网络和缓存同时不可用时应返回 Response.error');

  let precacheFetches = 0;
  const failedInstallHarness = createWorkerHarness(async (request) => {
    precacheFetches++;
    const url = typeof request === 'string' ? request : request.url;
    if (url === '/js/navigation.js') return new Response('missing', { status: 404 });
    return shellResponse(request);
  });
  await assert.rejects(() => failedInstallHarness.precache(), /无法预缓存/);
  const failedInstallNames = await failedInstallHarness.cacheStorage.keys();
  assert.ok(precacheFetches >= failedInstallHarness.shell.length,
    '预缓存应先验证整套网络响应');
  assert.ok(!failedInstallNames.includes(failedInstallHarness.cacheVersion),
    '预缓存失败不得留下同版本的半套目标缓存');
  assert.ok(!failedInstallNames.includes(`${failedInstallHarness.cacheVersion}-staging`),
    '预缓存失败必须清理临时缓存');

  // HTTP 200 并不代表外壳有效：反代错误页/登录重定向不能替换整套可用缓存。
  for (const badPath of ['/', '/js/app.js', '/css/app.css', '/icons/icon-192.png']) {
    const poisonHarness = createWorkerHarness(async (request) => request === badPath
      ? networkResponse('<html>proxy error</html>', 'text/html') : shellResponse(request));
    await assert.rejects(() => poisonHarness.precache(), /无法预缓存/,
      `必须拒绝错误的预缓存响应：${badPath}`);
    assert.deepStrictEqual(await poisonHarness.cacheStorage.keys(), [], '无效外壳不得留下缓存');
  }
  const redirectHarness = createWorkerHarness(async (request) => request === '/js/app.js'
    ? networkResponse('export {}', 'text/javascript', '/signin') : shellResponse(request));
  await assert.rejects(() => redirectHarness.precache(), /无法预缓存/, '重定向资源不得预缓存');

  // 多标签同时准备离线外壳必须合并，不能竞争同一个 staging 缓存。
  let concurrentFetches = 0;
  let releaseFetches;
  const fetchBarrier = new Promise((resolve) => { releaseFetches = resolve; });
  const concurrentHarness = createWorkerHarness(async (request) => {
    concurrentFetches++;
    await fetchBarrier;
    return shellResponse(request);
  });
  const preloads = [concurrentHarness.precache(), concurrentHarness.precache()];
  releaseFetches();
  await Promise.all(preloads);
  assert.strictEqual(concurrentFetches, concurrentHarness.shell.length, '并发预缓存只能下载一套外壳');
  await concurrentHarness.precache();
  assert.strictEqual(concurrentFetches, concurrentHarness.shell.length * 2, '完成后应允许重新刷新');
  failedInstallHarness.setFetch((request) => shellResponse(request));
  await failedInstallHarness.precache(); // 失败的 single-flight 也必须释放。

  const staticCacheHarness = createWorkerHarness((request) => shellResponse(request));
  await staticCacheHarness.precache();
  const boundedCache = await staticCacheHarness.activeCache();
  await staticCacheHarness.staticRequest('/js/app.js');
  assert.ok(await boundedCache.match('/js/app.js'), '合法模块必须可离线缓存');
  staticCacheHarness.setFetch(async () => networkResponse('<html>proxy error</html>', 'text/html'));
  const validFallback = await staticCacheHarness.staticRequest('/js/app.js');
  assert.strictEqual(await validFallback.text(), 'shell:/js/app.js',
    '错误 MIME 的 HTTP 200 必须使用现有模块，而不是破坏启动');
  assert.strictEqual(await (await boundedCache.match('/js/app.js')).text(), 'shell:/js/app.js');
  staticCacheHarness.setFetch((request) => shellResponse(request));
  for (let index = 0; index < 12; index++) {
    await staticCacheHarness.staticRequest(`/js/app.js?nonce=${index}`);
    await staticCacheHarness.staticRequest(`/not-shell-${index}.js`);
  }
  assert.strictEqual(boundedCache.entries.size, staticCacheHarness.shell.length, '随机路径和 query 不得无限扩张离线外壳缓存');

  const versioned = createWorkerHarness((request) => shellResponse(request, 'old'));
  await versioned.precache();
  const oldSlot = await versioned.activeCache();
  const oldHtml = await (await oldSlot.match('/index.html')).text();
  const oldUrl = '/js/api.js?v=' + contentHash('old:/js/api.js');
  const newUrl = '/js/api.js?v=' + contentHash('new:/js/api.js');
  const inits = [];
  versioned.setFetch(async (request, init) => {
    inits.push(init);
    return networkResponse('new:/js/api.js', 'text/javascript', request.url);
  });
  assert.strictEqual(await (await versioned.staticRequest(newUrl)).text(), 'new:/js/api.js');
  assert.strictEqual(inits[0], undefined, '版本化模块应使用 immutable HTTP 缓存');
  await versioned.staticRequest('/js/api.js');
  assert.strictEqual(inits[1].cache, 'no-cache', '无版本 URL 仍需 ETag 协商');
  assert.strictEqual(await (await oldSlot.match('/js/api.js')).text(), 'old:/js/api.js', '单个模块不能改动离线快照');
  assert.strictEqual(await (await versioned.staticRequest(oldUrl)).text(), 'old:/js/api.js', '代理丢失 no-store 也不能混用版本');

  const offline = async () => { throw new TypeError('offline'); };
  versioned.setFetch(offline);
  assert.strictEqual(await (await versioned.staticRequest(oldUrl)).text(), 'old:/js/api.js');
  assert.strictEqual((await versioned.staticRequest(newUrl)).status, 0, '离线时不能按路径返回错误哈希的副本');
  for (const search of ['?v=short', '?v=AbCdEf123456_-xy&x=1', '?x=AbCdEf123456_-xy']) {
    assert.strictEqual((await versioned.staticRequest('/js/store.js' + search)).status, 0);
  }

  // 滚动发布：入口互相不一致，或带有正确 MIME 的旧 JS、未直接写进入口的旧 CSS。
  for (const stalePath of ['/', '/js/api.js', '/css/offline.css']) {
    versioned.setFetch((request) => shellResponse(request, request === stalePath ? 'old' : 'new'));
    await assert.rejects(() => versioned.precache(), /版本不一致/);
    assert.strictEqual(await versioned.activeCache(), oldSlot);
  }
  versioned.setFetch((request) => {
    const response = shellResponse(request, 'new');
    if (request === '/js/api.js') response.headers.set('Cache-Control', 'no-cache, NO-STORE');
    return response;
  });
  await assert.rejects(() => versioned.precache(), /无法预缓存/);
  await versioned.navigate('/');
  assert.strictEqual(await versioned.activeCache(), oldSlot, '导航触发的后台更新失败不能破坏旧快照');

  // 模拟非活动槽写入中断，以及整套写完后提交指针时失败。活动槽都不应有任何改变。
  versioned.setFetch((request) => shellResponse(request, 'new'));
  const open = versioned.cacheStorage.open.bind(versioned.cacheStorage);
  versioned.cacheStorage.open = async (name) => {
    const slot = await open(name);
    if (name === versioned.cacheVersion) {
      const put = slot.put.bind(slot);
      slot.put = async (key, response) => {
        if (key === '/js/api.js') throw new Error('interrupted write');
        return put(key, response);
      };
    }
    return slot;
  };
  await assert.rejects(() => versioned.precache(), /interrupted write/);
  versioned.cacheStorage.open = open;
  assert.strictEqual(await versioned.activeCache(), oldSlot);
  versioned.cacheStorage.open = async (name) => {
    const slot = await open(name);
    if (name === versioned.cacheVersion) slot.omit = '/js/api.js';
    return slot;
  };
  await assert.rejects(() => versioned.precache(), /写入不完整/);
  versioned.cacheStorage.open = open;
  assert.strictEqual(await versioned.activeCache(), oldSlot, '写入静默失败时不能发布残缺槽');
  const control = await open(versioned.cacheVersion + '-control');
  control.putError = new Error('commit failed');
  await assert.rejects(() => versioned.precache(), /commit failed/);
  control.putError = null;
  assert.strictEqual(await versioned.activeCache(), oldSlot);
  control.omit = '/.jmw-shell-active';
  await assert.rejects(() => versioned.precache(), /版本切换未确认/);
  control.omit = null;
  assert.strictEqual(await versioned.activeCache(), oldSlot);
  versioned.setFetch(offline);
  assert.strictEqual(await (await versioned.navigate('/')).text(), oldHtml);
  assert.strictEqual(await (await versioned.staticRequest(oldUrl)).text(), 'old:/js/api.js');

  // 发布完成后由正常导航触发整套切换，上一版本的标签页仍可按精确哈希回退。
  versioned.setFetch((request) => shellResponse(request, 'new'));
  const newHtml = await (await versioned.navigate('/')).text();
  assert.notStrictEqual(newHtml, oldHtml);
  assert.notStrictEqual(await versioned.activeCache(), oldSlot);
  versioned.setFetch(offline);
  await open('jmw-shell-v39');
  await open('unrelated');
  await versioned.lifecycle('activate');
  assert.strictEqual(await (await versioned.navigate('/')).text(), newHtml);
  assert.strictEqual(await (await versioned.staticRequest(newUrl)).text(), 'new:/js/api.js');
  assert.strictEqual(await (await versioned.staticRequest(oldUrl)).text(), 'old:/js/api.js');
  assert.strictEqual(await (await versioned.staticRequest('/js/api.js')).text(), 'new:/js/api.js');
  await versioned.lifecycle('message', { type: 'CLEAR_SHELL_CACHE' });
  assert.deepStrictEqual(await versioned.cacheStorage.keys(), ['unrelated']);

  // 实际服务端改写入口 + 仓库内静态文件：不启动服务，验证哈希编码和清单范围严格对齐。
  const indexPath = path.join(PUBLIC, 'index.html');
  const assets = createStaticAssets({ publicDir: PUBLIC });
  const indexEntry = await assets.loadIndex(indexPath, fs.statSync(indexPath));
  const generated = indexEntry.body.toString('utf8');
  const versions = JSON.parse(/<script type="importmap">(.+?)<\/script>/.exec(generated)[1]).imports;
  const requested = [];
  const viaEdge = (url, init) => {
    requested.push(url);
    if (url === '/' || url === '/index.html') return networkResponse(generated, 'text/html', url);
    const pathname = new URL(url, ORIGIN).pathname;
    const mime = shellResponse(url).headers.get('content-type');
    const response = networkResponse(fs.readFileSync(path.join(PUBLIC, pathname)), mime, url);
    if (codePaths.includes(pathname)) {
      assert.strictEqual(init.cache, 'default', '版本化预缓存可复用 HTTP 缓存');
      response.headers.set('Cache-Control', versions[pathname] === url ? 'public, immutable' : 'no-store');
    }
    return response;
  };
  const real = createWorkerHarness(viaEdge);
  await real.lifecycle('install');
  for (const name of codePaths) {
    assert(requested.includes(versions[name]) && !requested.includes(name), '必须使用入口版本：' + name);
  }
  const beforeBad = await real.activeCache();
  for (const bad of ['https://example.invalid/api/me', '/api/me', '/js/ui.js?v=0000000000000000',
    '/js/api.js?v=0123456789abcdef&extra=1', '/js/api.js?v=0123456789abcdef']) {
    const changed = generated.replaceAll(versions['/js/api.js'], bad);
    real.setFetch((url, init) => {
      if (url === '/' || url === '/index.html') return networkResponse(changed, 'text/html', url);
      if (url === '/js/api.js?v=0123456789abcdef') {
        return networkResponse(fs.readFileSync(path.join(PUBLIC, 'js/api.js')), 'text/javascript', url);
      }
      return viaEdge(url, init);
    });
    await assert.rejects(() => real.precache(), /无法预缓存/);
    assert(!requested.includes(bad), '不能从入口引入其他资源');
    assert.strictEqual(await real.activeCache(), beforeBad);
  }
  real.setFetch(offline);
  const cachedIndex = await (await real.navigate('/')).text();
  assert.strictEqual(cachedIndex, indexEntry.body.toString('utf8'));
  const appUrl = JSON.parse(/<script type="importmap">(.+?)<\/script>/.exec(cachedIndex)[1]).imports['/js/app.js'];
  assert.strictEqual(await (await real.staticRequest(appUrl)).text(), fs.readFileSync(path.join(PUBLIC, 'js/app.js'), 'utf8'));

  console.log(`service worker shell/navigation all pass (${harness.shell.length} cached assets)`);
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
