/* JM Web 离线外壳 Service Worker。
 * 漫画图片由 IndexedDB 显式管理，这里只缓存应用静态资源，绝不缓存登录/API 响应。
 */

'use strict';

const CACHE_VERSION = 'jmw-shell-v41';
const ALTERNATE = CACHE_VERSION + '-alternate';
const CONTROL = CACHE_VERSION + '-control';
const CACHE_NAMES = [CACHE_VERSION, ALTERNATE, CONTROL];
const ACTIVE_KEY = '/.jmw-shell-active';
const SHELL = [
  '/',
  '/index.html',
  '/favicon.svg',
  '/favicon.ico',
  '/apple-touch-icon.png',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-192.png',
  '/icons/icon-maskable-512.png',
  '/css/app.css',
  '/css/feedback.css',
  '/js/feedback.js',
  '/css/favorites.css',
  '/css/analytics.css',
  '/css/offline.css',
  '/js/booterr.js',
  '/js/api.js',
  '/js/analytics-client.js',
  '/js/analytics-view.js',
  '/js/advanced.js',
  '/js/app.js',
  '/js/content-actions.js',
  '/js/content-filter.js',
  '/js/descramble-core.js',
  '/js/descramble.js',
  '/js/descramble-worker.js',
  '/js/download-view.js',
  '/js/downloads.js',
  '/js/export.js',
  '/js/gate.js',
  '/js/icons.js',
  '/js/md5.js',
  '/js/navigation.js',
  '/js/navigation-cache.js',
  '/js/offline.js',
  '/js/reader.js',
  '/js/reader-settings.js',
  '/js/recommend.js',
  '/js/store.js',
  '/js/ui.js',
  '/js/user.js',
  '/js/views.js',
];

// 多标签消息共用一轮预缓存，避免相互删除/覆盖共享 staging 缓存。
let precacheInFlight = null;
function precache() {
  if (!precacheInFlight) {
    precacheInFlight = populateShellCache().finally(() => { precacheInFlight = null; });
  }
  return precacheInFlight;
}

function noStore(response) {
  return /(?:^|,)\s*no-store\s*(?:,|$)/i.test(response.headers.get('cache-control') || '');
}

// 对齐 lib/static-assets.js：SHA-256 的前 12 个字节即 16 个 base64url 字符。
async function contentHash(data) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return btoa(String.fromCharCode(...bytes.subarray(0, 12))).replace(/\+/g, '-').replace(/\//g, '_');
}

function shellFingerprint(html) {
  return /<meta name="jmw-shell" content="([A-Za-z0-9_-]{16})">/.exec(html)?.[1];
}

async function verifySnapshot(responses, imports) {
  const entries = new Map(responses);
  const index = await entries.get('/index.html').clone().text();
  const expected = shellFingerprint(index);
  if (!expected || index !== await entries.get('/').clone().text()) throw new Error('无法预缓存：入口版本不一致');
  const assets = responses.filter(([url]) => /\.(?:js|css)$/.test(url));
  const hashes = await Promise.all(assets.map(async ([url, response]) => {
    const hash = await contentHash(await response.clone().arrayBuffer());
    if (imports && imports[url] !== url + '?v=' + hash) throw new Error('无法预缓存：资源版本不一致');
    return url + '=' + hash;
  }));
  const actual = await contentHash(new TextEncoder().encode(JSON.stringify(hashes.sort())));
  if (actual !== expected) throw new Error('无法预缓存：静态资源与入口版本不一致');
}

async function activeName() {
  const control = await caches.open(CONTROL);
  const pointer = await control.match(ACTIVE_KEY);
  return pointer && await pointer.text() === ALTERNATE ? ALTERNATE : CACHE_VERSION;
}

function otherName(name) {
  return name === CACHE_VERSION ? ALTERNATE : CACHE_VERSION;
}

async function populateShellCache() {
  const load = async (url, versioned = false) => {
    const response = await fetch(url, {
      cache: versioned ? 'default' : 'reload', credentials: 'same-origin', priority: 'low',
    });
    if (noStore(response) || !await isShellResponse(url, response)) throw new Error('无法预缓存 ' + url);
    return response;
  };
  // 公网入口对无版本 JS/CSS 强制 no-store。只接受 SHELL 中同一路径的精确哈希 URL，
  // 不直接跟随 HTML 提供的路径；已有 immutable HTTP 缓存可复用，写入前仍校验实际字节。
  const index = await load('/index.html');
  const html = await index.clone().text();
  const map = /<script type="importmap">([\s\S]*?)<\/script>/.exec(html);
  const imports = map ? JSON.parse(map[1]).imports : null;
  const responses = await Promise.all(SHELL.map(async (path) => {
    if (path === '/index.html') return [path, index];
    if (map && /\.(?:js|css)$/.test(path)) {
      const url = imports?.[path];
      if (typeof url !== 'string' || !url.startsWith(path + '?v=')
          || !/^[A-Za-z0-9_-]{16}$/.test(url.slice(path.length + 3))) {
        throw new Error('无法预缓存：版本表无效 ' + path);
      }
      return [path, await load(url, true)];
    }
    return [path, await load(path)];
  }));
  await verifySnapshot(responses, imports);

  // Cache Storage 没有原子 rename。只写非活动槽，所有资源落盘后再原子替换一个指针；
  // 即使写入中断或配额不足，读取方也只会看到上一套完整外壳。
  const target = otherName(await activeName());
  await caches.delete(target);
  try {
    const staging = await caches.open(target);
    const writes = await Promise.allSettled(responses.map(([url, response]) => staging.put(url, response)));
    const failure = writes.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
    // 有的存储环境 put() 会正常返回，但随后的 keys()/match() 仍为空。
    // 发布前回读键和入口，不能把无法持久化的空槽设为当前外壳。
    const saved = new Set((await staging.keys()).map(request => request.url));
    if (SHELL.some(path => !saved.has(new URL(path, self.location.origin).href))
        || !await staging.match('/index.html')) throw new Error('离线外壳写入不完整');
    const control = await caches.open(CONTROL);
    await control.put(ACTIVE_KEY, new Response(target));
  } catch (err) {
    await caches.delete(target).catch(() => {});
    throw err;
  }
  // 提交后的回读也可能失败。此时指针是否已经切换未知，不能再删除任一完整槽。
  const committed = await (await caches.open(CONTROL)).match(ACTIVE_KEY);
  if (!committed || await committed.text() !== target) throw new Error('离线外壳版本切换未确认');
}

self.addEventListener('install', (event) => {
  event.waitUntil(precache());
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.startsWith('jmw-shell-') && !CACHE_NAMES.includes(name)).map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  const type = event.data && event.data.type;
  if (type === 'PRECACHE_SHELL') event.waitUntil(precache());
  if (type === 'SKIP_WAITING') self.skipWaiting();
  if (type === 'CLEAR_SHELL_CACHE') event.waitUntil((async () => {
    if (precacheInFlight) await precacheInFlight.catch(() => {});
    await Promise.all(CACHE_NAMES.map((name) => caches.delete(name)));
  })());
});

function isAppEntryUrl(value) {
  try {
    const url = new URL(value, self.location.origin);
    return url.origin === self.location.origin
      && (url.pathname === '/' || url.pathname === '/index.html');
  } catch (_) {
    return false;
  }
}

async function isAppEntryHtml(request, response) {
  if (!isAppEntryUrl(request.url) || !response || !response.ok) return false;
  const finalUrl = response.url || request.url;
  if (!isAppEntryUrl(finalUrl)) return false;
  const contentType = response.headers && response.headers.get('content-type');
  if (String(contentType || '').split(';', 1)[0].trim().toLowerCase() !== 'text/html') return false;
  try {
    const html = await response.clone().text();
    // 入口既可能是旧版 `<script type="module" src="/js/app.js">`，也可能是服务端改写后的
    // 内联 `import "/js/app.js"`（经 import map 解析为版本化 URL）。
    return /<div\b[^>]*\bid=['"]app['"][^>]*>/i.test(html)
      && (/<script\b[^>]*\bsrc=['"]\/js\/app\.js['"][^>]*>/i.test(html)
        || /<script\b[^>]*\btype=['"]module['"][^>]*>\s*import\s+['"]\/js\/app\.js['"];?\s*<\/script>/i.test(html));
  } catch (_) {
    return false;
  }
}

// 只缓存清单内的完整静态资源；HTTP 200 的代理错误页也必须拒绝。
async function isShellResponse(value, response) {
  const url = new URL(value, self.location.origin);
  if (url.origin !== self.location.origin || !SHELL.includes(url.pathname)
    || !response || response.status !== 200) return false;
  const finalUrl = new URL(response.url || url.href, self.location.origin);
  if (finalUrl.origin !== url.origin || finalUrl.pathname !== url.pathname || finalUrl.search !== url.search) return false;
  if (isAppEntryUrl(url.href)) return isAppEntryHtml({ url: url.href }, response);
  const mime = String(response.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
  if (url.pathname.endsWith('.js')) return /^(?:text|application)\/(?:javascript|ecmascript)$/.test(mime);
  if (url.pathname.endsWith('.css')) return mime === 'text/css';
  if (url.pathname.endsWith('.png')) return mime === 'image/png';
  if (url.pathname.endsWith('.svg')) return mime === 'image/svg+xml';
  if (url.pathname.endsWith('.ico')) return mime === 'image/x-icon' || mime === 'image/vnd.microsoft.icon';
  if (url.pathname.endsWith('.webmanifest')) return mime === 'application/manifest+json' || mime === 'application/json';
  return false;
}

async function openShellCache() {
  try {
    return await caches.open(await activeName());
  } catch (_) {
    return null;
  }
}

async function refreshSnapshot(request, response) {
  if (!await isAppEntryHtml(request, response)) return;
  const html = await response.text();
  if (!shellFingerprint(html)) return;
  const cache = await openShellCache();
  const current = cache && await cache.match('/index.html');
  if (cache && (!current || html !== await current.text())) await precache();
}

async function navigationResponse(request, event) {
  let response;
  try {
    response = await fetch(request);
  } catch (_) {
    const cache = await openShellCache();
    if (cache) {
      try {
        return (await cache.match('/index.html')) || (await cache.match('/')) || Response.error();
      } catch (_) {}
    }
    return Response.error();
  }
  // 在线先直返，不能用单次导航的 HTML 单独覆盖离线入口。
  if (isAppEntryUrl(request.url) && !noStore(response)) {
    event.waitUntil(refreshSnapshot(request, response.clone()).catch(() => {}));
  }
  return response;
}

// 入口 HTML 的 import map 把模块映射为内容哈希；不认其他 query。
function isVersionedRequest(url) {
  return /\.(?:js|css)$/.test(url.pathname) && /^\?v=[A-Za-z0-9_-]{16}$/.test(url.search);
}

async function matchesVersion(url, response) {
  return await contentHash(await response.clone().arrayBuffer()) === url.searchParams.get('v');
}

async function cachedStatic(url, versioned) {
  try {
    const active = await activeName();
    // 旧标签页可能还在请求切换前的模块；只允许哈希完全匹配的副本跨槽回退。
    for (const name of versioned ? [active, otherName(active)] : [active]) {
      const entry = await (await caches.open(name)).match(url.pathname);
      if (entry && !noStore(entry) && (!versioned || await matchesVersion(url, entry))) return entry;
    }
  } catch (_) {}
  return null;
}

async function staticResponse(request) {
  const url = new URL(request.url);
  const shellPath = url.origin === self.location.origin && SHELL.includes(url.pathname);
  const versioned = shellPath && isVersionedRequest(url);
  const cacheable = shellPath && (!url.search || versioned);
  let response;
  try {
    // 版本化 URL 交给 immutable HTTP 缓存；单次响应（尤其是 no-store）绝不写回外壳。
    response = versioned ? await fetch(request) : await fetch(request, { cache: 'no-cache' });
    if (!cacheable) return response;
    if (await isShellResponse(request.url, response)) {
      if (!versioned || await matchesVersion(url, response)) return response;
      // 回滚时旧 ?v= 可能收到 200 + 当前字节。不能把它当成请求的那一版。
      response = null;
    }
  } catch (_) {
    response = null;
  }
  return (cacheable && await cachedStatic(url, versioned)) || response || Response.error();
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // 会话、设置、图片代理一律网络直连；离线正文只从 IndexedDB 读取。
  if (url.pathname === '/api' || url.pathname.startsWith('/api/') || url.pathname === '/healthz') return;
  if (request.mode === 'navigate') {
    event.respondWith(navigationResponse(request, event));
    return;
  }
  if (/\.(?:js|mjs|css|html|webmanifest|svg|png|jpe?g|webp|gif|ico|woff2?)$/i.test(url.pathname)) {
    event.respondWith(staticResponse(request));
  }
});
