// 应用外壳与路由：顶栏（桌面导航）/ 底部 Tab（手机）/ 各页面挂载
import { applyTheme, setting } from './store.js';
import { api, prefetchBootHome, markBootSeen, primeBootMe, commentAvatarSrc } from './api.js';
import { startAnalytics, trackPage } from './analytics-client.js';
import { h, toast, errorBox, loadingBox, routeErrorMessage, disposeImageRetries, observeImageRetries } from './ui.js';
import { icon, brandLogo } from './icons.js';
import { homeView, searchView, categoryView, categoryListView, promoteListView, weekView, albumView } from './views.js';
import { registerOfflineWorker } from './offline.js';
import { NAV_STATE_KEY, hashRouteKey, rememberRouteEntry, backWithinApp } from './navigation.js';
// advanced.js 承载本地应用锁，必须在任何网络探测前就绪，因此保持静态导入。
import {
  advancedHubView, blockedTagsView, paletteView, securityView, backupView, personasView,
  aiView, networkView, logsView, extractCodeView, cacheView, aboutView,
  prepareAdvancedRuntime, installAdvancedRuntime, isLocalAppLocked,
} from './advanced.js';

applyTheme();

// 阅读器、下载管理与“我的”页面只在对应路由使用，按需加载以缩小首屏模块图。
// import map 把它们解析到与当前入口同一版本的 `?v=<内容哈希>` URL。
function lazyModule(loader) {
  let pending = null;
  return () => {
    if (!pending) pending = loader().catch((error) => { pending = null; throw error; });
    return pending;
  };
}
const loadReader = lazyModule(() => import('./reader.js'));
const loadDownloadView = lazyModule(() => import('./download-view.js'));
const loadUser = lazyModule(() => import('./user.js'));
const loadFeedback = lazyModule(() => import('./feedback.js'));
const loadAnalytics = lazyModule(() => import('./analytics-view.js'));

// 模块加载期间路由可能已经离开；此时不得再向共享的 main 渲染旧页面。
function lazyView(loader, mount) {
  return async (r, m, q, ctx) => {
    // 命中模块缓存时不闪骨架。弱网下动态 import 不能取消，允许直接离开，
    // 且迟到的模块和失败提示都不能覆盖新路由。
    let pending;
    const back = () => h('button', {
      class: 'btn', type: 'button', onclick: () => backWithinApp(),
    }, icon('arrow-left', 16), '返回');
    const timer = setTimeout(() => {
      if (!ctx.isActive()) return;
      pending = loadingBox();
      pending.append(back());
      r.append(pending);
    }, 180);
    const cancel = () => clearTimeout(timer);
    ctx.signal.addEventListener('abort', cancel, { once: true });
    let mod;
    try {
      mod = await loader();
    } catch (_) {
      if (ctx.isActive()) {
        // 浏览器可能记住本页的模块加载失败；整页刷新才会重新获取版本表。
        const error = errorBox('页面资源加载失败，请检查网络后刷新。');
        error.append(back(), h('button', {
          class: 'btn primary', type: 'button', onclick: () => location.reload(),
        }, '刷新页面'));
        r.replaceChildren(error);
      }
      return undefined;
    } finally {
      cancel();
      ctx.signal.removeEventListener('abort', cancel);
      pending?.remove();
    }
    if (!ctx.isActive()) return undefined;
    return mount(mod, r, m, q, ctx);
  };
}

function mountReaderView(mod, r, chapterId, params, options) {
  const inst = mod.mountReader(r, chapterId, params, options);
  return () => inst && inst.destroy();
}

// 首屏完成后在空闲时预取阅读器（只下载解析、不执行），从详情页进入阅读不再多等一跳。
function preloadReaderModules() {
  const resolve = typeof import.meta.resolve === 'function' ? import.meta.resolve.bind(import.meta) : null;
  if (!resolve) return;
  const run = () => {
    const connection = navigator.connection;
    if (navigator.onLine === false || document.hidden || isLocalAppLocked() || accessGateOpen
        || connection?.saveData || /2g/.test(connection?.effectiveType)
        || /^#\/(?:read|offline)\//.test(location.hash)) return;
    for (const specifier of ['./reader.js', './reader-settings.js']) {
      try {
        document.head.append(h('link', { rel: 'modulepreload', fetchpriority: 'low', href: resolve(specifier) }));
      } catch (_) {}
    }
  };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 5000 });
  else setTimeout(run, 2000);
}

const app = document.getElementById('app');
const main = h('main', { id: 'main', tabindex: '-1' });
const skipLink = h('a', {
  class: 'skip-link', href: '#main',
  onclick: (e) => { e.preventDefault(); main.focus({ preventScroll: false }); },
}, '跳到主要内容');

/* ---------- 顶栏 ---------- */
const avatarMini = h('a', {
  id: 'avatar-mini', href: '#/user', dataset: { nav: '#/user' }, title: '个人中心', 'aria-label': '打开我的页面',
}, icon('user', 16));
const searchClearBtn = h('button', {
  class: 'top-search-clear', type: 'button', hidden: true,
  title: '清空搜索词', 'aria-label': '清空搜索词',
  onclick: () => {
    searchInput.value = '';
    searchClearBtn.hidden = true;
    searchInput.focus();
  },
}, icon('x', 15));
const syncTopSearchClear = () => {
  searchClearBtn.hidden = !searchInput.value;
};
const searchInput = h('input', {
  class: 'input', placeholder: '搜索漫画…（按 / 快速聚焦）', 'aria-label': '搜索漫画',
  oninput: syncTopSearchClear,
  onkeydown: (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') {
      const v = searchInput.value.trim();
      if (v) location.hash = `#/search?q=${encodeURIComponent(v)}&o=mr`;
    } else if (e.key === 'Escape') {
      if (searchInput.value) {
        searchInput.value = '';
        syncTopSearchClear();
      } else {
        searchInput.blur();
      }
    }
  },
});

const backAction = h('button', {
  class: 'icon-btn route-back', type: 'button', hidden: true, 'aria-label': '返回上一页',
  onclick: () => backWithinApp(),
}, icon('arrow-left', 20));
const searchSlot = h('div', { class: 'top-search-slot' });
const topbar = h('div', { id: 'topbar' }, backAction,
  h('a', { class: 'logo', href: '#/', 'aria-label': 'JM Web 首页' },
    h('span', { class: 'logo-mark', 'aria-hidden': 'true' }, brandLogo(22)),
    h('span', { class: 'logo-word' }, 'Web'),
  ),
  h('nav', { class: 'nav-links', 'aria-label': '主导航' },
    navLink('#/', '首页'),
    navLink('#/category', '分类'),
    navLink('#/week', '每周必看'),
    navLink('#/favorites', '收藏'),
  ),
  searchSlot,
  h('div', { class: 'top-search' },
    h('span', { class: 'search-leading', 'aria-hidden': 'true' }, icon('search', 17)),
    searchInput,
    searchClearBtn,
  ),
  h('div', { class: 'spacer' }),
  h('button', {
    class: 'icon-btn mobile-search', dataset: { topAction: 'search' }, title: '搜索', 'aria-label': '打开搜索',
    onclick: () => {
      const field = main.querySelector('.search-input-wrap input');
      if (!field) { location.hash = '#/search'; return; }
      // 再点搜索是编辑当前条件，不清掉已有关键词、草稿和结果列表。
      field.focus();
      field.select();
    },
  }, icon('search', 19)),
  h('a', { class: 'icon-btn', href: '#/analytics', dataset: { topAction: 'analytics' }, title: '数据统计', 'aria-label': '打开数据统计' }, icon('chart', 20)),
  h('button', { class: 'icon-btn', dataset: { topAction: 'settings' }, title: '设置', 'aria-label': '打开设置', onclick: () => { location.hash = '#/settings'; } }, icon('settings', 20)),
  avatarMini,
);

/* ---------- 底部 Tab（手机） ---------- */
const tabbar = h('nav', { id: 'tabbar', 'aria-label': '移动导航' },
  tab('#/', 'house', '首页'),
  tab('#/category', 'layout-grid', '分类'),
  tab('#/week', 'calendar-days', '每周'),
  tab('#/favorites?o=mp&folder=0', 'star', '收藏更新', '#/favorites'),
  tab('#/user', 'user', '我的'),
);

/* ---------- 路由 ---------- */
const routes = [
  { re: /^\/feedback\/?$/, view: lazyView(loadFeedback, (mod, r, _m, q, ctx) => mod.feedbackView(r, q, ctx)) },
  { re: /^\/analytics\/?$/, view: lazyView(loadAnalytics, (mod, r, _m, q, ctx) => mod.analyticsView(r, q, ctx)) },
  { re: /^\/popular\/?$/, view: lazyView(loadAnalytics, (mod, r, _m, q, ctx) => mod.analyticsView(r, q, ctx, true)) },
  { re: /^\/$/, view: (r, _m, _q, ctx) => homeView(r, ctx) },
  { re: /^\/search\/?$/, view: (r, _m, q, ctx) => searchView(r, q, ctx, searchSlot) },
  { re: /^\/category\/list\/?$/, view: (r, _m, q, ctx) => categoryListView(r, q, ctx) },
  { re: /^\/promote\/list\/?$/, view: (r, _m, q, ctx) => promoteListView(r, q, ctx) },
  { re: /^\/category\/?$/, view: (r, _m, _q, ctx) => categoryView(r, ctx) },
  { re: /^\/week\/?$/, view: (r, _m, q, ctx) => weekView(r, q, ctx) },
  { re: /^\/album\/(\d+)\/?$/, view: (r, m, _q, ctx) => albumView(r, m[1], ctx) },
  { re: /^\/downloads\/?$/, view: lazyView(loadDownloadView, (mod, r) => mod.downloadsView(r)) },
  { re: /^\/offline\/(\d+)\/(\d+)\/?$/, view: lazyView(loadReader, (mod, r, m, q) => {
    const params = new URLSearchParams(q);
    params.set('aid', m[1]);
    return mountReaderView(mod, r, m[2], params, { offline: true });
  }) },
  {
    re: /^\/read\/(\d+)\/?$/,
    view: lazyView(loadReader, (mod, r, m, q) => mountReaderView(mod, r, m[1], q)),
  },
  { re: /^\/user\/?$/, view: lazyView(loadUser, (mod, r, _m, _q, ctx) => mod.userView(r, ctx)) },
  { re: /^\/signin\/?$/, view: lazyView(loadUser, (mod, r, _m, _q, ctx) => mod.signinView(r, ctx)) },
  { re: /^\/favorites\/?$/, view: lazyView(loadUser, (mod, r, _m, q, ctx) => mod.favoritesView(r, q, ctx)) },
  { re: /^\/watch-history\/?$/, view: lazyView(loadUser, (mod, r, _m, _q, ctx) => mod.watchHistoryView(r, ctx)) },
  { re: /^\/local-history\/?$/, view: lazyView(loadUser, (mod, r, _m, _q, ctx) => mod.localHistoryView(r, ctx)) },
  { re: /^\/my-comments\/?$/, view: lazyView(loadUser, (mod, r, _m, q, ctx) => mod.myCommentsView(r, q, ctx)) },
  { re: /^\/advanced\/?$/, view: (r) => advancedHubView(r) },
  { re: /^\/blocked-tags\/?$/, view: (r) => blockedTagsView(r) },
  { re: /^\/palette\/?$/, view: (r) => paletteView(r) },
  { re: /^\/security\/?$/, view: (r) => securityView(r) },
  { re: /^\/backup\/?$/, view: (r) => backupView(r) },
  { re: /^\/personas\/?$/, view: (r) => personasView(r) },
  { re: /^\/ai\/?$/, view: (r, m, q, ctx) => aiView(r, m, q, ctx) },
  { re: /^\/network\/?$/, view: (r, m, q, ctx) => networkView(r, m, q, ctx) },
  { re: /^\/logs\/?$/, view: (r, m, q, ctx) => logsView(r, m, q, ctx) },
  { re: /^\/extract\/?$/, view: (r) => extractCodeView(r) },
  { re: /^\/cache\/?$/, view: (r) => cacheView(r) },
  { re: /^\/about\/?$/, view: (r, m, q, ctx) => aboutView(r, m, q, ctx) },
  { re: /^\/settings\/?$/, view: lazyView(loadUser, (mod, r, _m, _q, ctx) => mod.settingsView(r, ctx)) },
];

let currentCleanup = null;
let renderGeneration = 0;
const routeScrollPositions = new Map();
let routeEntrySequence = 0;
let currentRouteEntryId = null;
let currentRouteKey = null;
let currentRouteIsFullScreen = false;
let cancelScheduledScroll = null;

// 站点访问门禁在运行期失效（任意 API 返回 401 + needAuth）时单实例拉起
// 重新验证：并发 401 只建一个 gate；验证成功后只刷新头像并恢复当前路由，
// 不重复添加监听器、不重启应用。
let accessGateOpen = false;
async function requireAccess(onSuccess) {
  accessGateOpen = true;
  // 401 是明确拒绝，不等同于离线。等待门禁模块期间停掉当前视图，避免在
  // 模块加载失败、切换 hash 或多个请求同时过期时继续展示历史/下载或发请求。
  rememberCurrentScroll();
  currentRouteEntryId = null;
  currentCleanup?.();
  currentCleanup = null;
  app.classList.add('checking-access');
  main.replaceChildren(loadingBox('正在打开访问验证…'));
  try {
    const { passwordGate } = await import('./gate.js');
    if (isLocalAppLocked()) {
      await new Promise(resolve => window.addEventListener('jmw-local-unlocked', resolve, { once: true }));
    }
    main.replaceChildren();
    passwordGate(() => {
      app.classList.remove('checking-access');
      onSuccess();
    });
  } catch (_) {
    main.replaceChildren(errorBox('无法加载访问验证，请检查网络后重试。', () => location.reload()));
  }
}

async function revalidateAccess() {
  if (accessGateOpen) return;
  await requireAccess(() => {
    accessGateOpen = false;
    refreshAvatar();
    render(prepareHashNavigation());
  });
}
window.addEventListener('jmw-access-required', revalidateAccess);

// Hash SPA 自己管理滚动位置，避免浏览器原生恢复与异步 View 渲染互相抢写。
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

function readRouteEntry() {
  const marker = history.state && typeof history.state === 'object'
    ? history.state[NAV_STATE_KEY] : null;
  if (!marker || !Number.isSafeInteger(marker.id) || typeof marker.key !== 'string') return null;
  routeEntrySequence = Math.max(routeEntrySequence, marker.id);
  return marker;
}

function stampRouteEntry(key) {
  const marker = { id: ++routeEntrySequence, key };
  const base = history.state && typeof history.state === 'object' ? history.state : {};
  try { history.replaceState({ ...base, [NAV_STATE_KEY]: marker }, ''); } catch (_) {}
  return marker;
}

function ensureInitialRouteEntry() {
  const key = hashRouteKey();
  const existing = readRouteEntry();
  const marker = existing && existing.key === key ? existing : stampRouteEntry(key);
  currentRouteEntryId = marker.id;
}

/**
 * 新的 hash 导航没有本应用写入的同路由 marker；返回/前进会回到已有 marker。
 * 这样无需猜测 hashchange/popstate 的浏览器事件顺序，也能区分正常导航和遍历。
 */
function prepareHashNavigation() {
  const key = hashRouteKey();
  let marker = readRouteEntry();
  const historyTraversal = !!(marker && marker.key === key && marker.id !== currentRouteEntryId);
  if (!marker || marker.key !== key) marker = stampRouteEntry(key);
  return { entryId: marker.id, historyTraversal };
}

function rememberCurrentScroll() {
  if (currentRouteEntryId == null || !currentRouteKey || currentRouteIsFullScreen) return;
  const y = Math.max(0, Number(window.scrollY) || 0);
  routeScrollPositions.delete(currentRouteEntryId);
  routeScrollPositions.set(currentRouteEntryId, y);
  while (routeScrollPositions.size > 120) {
    routeScrollPositions.delete(routeScrollPositions.keys().next().value);
  }
}

function scheduleRouteScroll(ctx, targetY, { restore = false } = {}) {
  if (cancelScheduledScroll) cancelScheduledScroll();
  const desired = Math.max(0, Number(targetY) || 0);
  let stopped = false;
  let raf = 0;
  let timeout = 0;
  let fallbackTimer = 0;
  let resizeObserver = null;
  let focusDone = false;
  let stableFrames = 0;

  const interactionEvents = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (raf) cancelAnimationFrame(raf);
    if (timeout) clearTimeout(timeout);
    if (fallbackTimer) clearInterval(fallbackTimer);
    resizeObserver?.disconnect();
    interactionEvents.forEach((name) => window.removeEventListener(name, stop, true));
    if (cancelScheduledScroll === stop) cancelScheduledScroll = null;
  };
  const apply = () => {
    raf = 0;
    if (stopped || !ctx.isActive()) return stop();
    window.scrollTo({ top: desired, behavior: 'auto' });
    if (!focusDone) {
      focusDone = true;
      // View 若已主动聚焦输入框（如新搜索页），路由层不再把焦点抢回 main。
      if (!main.contains(document.activeElement) && !searchSlot.contains(document.activeElement)) {
        main.focus({ preventScroll: true });
      }
    }
    if (!restore || desired <= 1) return stop();

    // 异步列表可能尚未长到目标位置；ResizeObserver 会在内容扩展后再次尝试。
    const maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    const reached = maxY + 2 >= desired && Math.abs(window.scrollY - desired) <= 2;
    stableFrames = reached ? stableFrames + 1 : 0;
    if (stableFrames >= 2) return stop();
    if (reached) raf = requestAnimationFrame(apply);
  };
  const queueApply = () => {
    if (!stopped && !raf) raf = requestAnimationFrame(apply);
  };

  interactionEvents.forEach((name) => window.addEventListener(name, stop, true));
  if (restore && typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(queueApply);
    resizeObserver.observe(main);
  } else if (restore) {
    fallbackTimer = setInterval(queueApply, 150);
  }
  // 网络异常时不无限占用监听器；用户主动滚动也会立即取消恢复。
  timeout = setTimeout(stop, restore ? 10000 : 1000);
  cancelScheduledScroll = stop;
  queueApply();
}

ensureInitialRouteEntry();

function mountShell() {
  if (main.parentNode !== app) app.replaceChildren(skipLink, topbar, main, tabbar);
}

function navLink(href, label) {
  return h('a', { href, dataset: { nav: href } }, label);
}

function tab(href, ic, label, nav = href) {
  return h('a', { href, dataset: { nav } },
    h('span', { class: 'ti' }, icon(ic, 22)), label);
}

function render(navigation = {}) {
  if (accessGateOpen) return;
  const previousEntryId = currentRouteEntryId;
  rememberCurrentScroll();
  if (cancelScheduledScroll) cancelScheduledScroll();
  const targetEntryId = Number.isSafeInteger(navigation.entryId)
    ? navigation.entryId : (readRouteEntry()?.id ?? currentRouteEntryId);
  currentRouteEntryId = targetEntryId;
  const generation = ++renderGeneration;
  if (typeof currentCleanup === 'function') currentCleanup();
  currentCleanup = null;
  document.body.classList.remove('no-tab');

  const hash = location.hash || '#/';
  const routeKey = hashRouteKey(hash);
  rememberRouteEntry({ id: targetEntryId, key: routeKey });
  const sameEntryRefresh = currentRouteKey === routeKey
    && previousEntryId != null && previousEntryId === targetEntryId;
  const path = hash.replace(/^#/, '').split('?')[0] || '/';
  const queryStr = hash.includes('?') ? hash.slice(hash.indexOf('?')) : '';
  const search = new URLSearchParams(queryStr);

  for (const route of routes) {
    const m = path.match(route.re);
    if (m) {
      main.replaceChildren();
      mountShell();
      // 阅读器为全屏固定层，隐藏底部 Tab
      const fullScreenView = route.re.source.includes('read') || path.startsWith('/offline/');
      currentRouteKey = routeKey;
      currentRouteIsFullScreen = fullScreenView;
      document.body.classList.toggle('no-tab', fullScreenView);
      const controller = new AbortController();
      observeImageRetries(main);
      let viewCleanup = null;
      let disposed = false;
      const dispose = () => {
        if (disposed) return;
        disposed = true;
        controller.abort();
        disposeImageRetries(main);
        if (typeof viewCleanup === 'function') {
          try { viewCleanup(); } catch (e) { console.warn('[route] cleanup 失败:', e); }
          viewCleanup = null;
        }
      };
      const ctx = {
        entryId: targetEntryId,
        signal: controller.signal,
        isActive: () => !disposed && generation === renderGeneration,
        navigationType: navigation.historyTraversal === true ? 'history' : 'new',
        restoreScroll: navigation.historyTraversal === true || sameEntryRefresh,
        refresh: () => {
          if (!disposed && generation === renderGeneration) render({ entryId: targetEntryId, historyTraversal: true });
        },
      };
      currentCleanup = dispose;

      try {
        const result = route.view(main, m, search, ctx);
        if (result && typeof result.then === 'function') {
          result.then((cleanup) => {
            if (typeof cleanup !== 'function') return;
            // async View 可能在路由离开后才返回 cleanup，此时立即执行。
            if (disposed || generation !== renderGeneration) cleanup();
            else viewCleanup = cleanup;
          }).catch((e) => {
            if (!ctx.isActive() || (e && e.name === 'AbortError')) return;
            console.error('[route] view 失败:', e);
            // 与同步 View 保持一致：活动路由必须离开骨架/旧内容，给出
            // 可见且安全的错误态；同时终止该 View 后续可能仍在运行的请求。
            dispose();
            if (currentCleanup === dispose) currentCleanup = null;
            main.replaceChildren(errorBox(routeErrorMessage(e)));
          });
        } else if (typeof result === 'function') {
          viewCleanup = result;
        }
      } catch (e) {
        dispose();
        if (currentCleanup === dispose) currentCleanup = null;
        // 同步 View 也可能把第三方响应/内部错误抛到这里；与异步 View
        // 使用同一套状态分级文案，避免把堆栈、路径或上游原文渲染给用户。
        main.replaceChildren(errorBox(routeErrorMessage(e)));
      }
      if (!path.startsWith('/offline/')) trackPage();
      highlightNav(path, search);
      if (!fullScreenView) {
        const shouldRestore = navigation.historyTraversal === true || sameEntryRefresh;
        const savedY = routeScrollPositions.get(currentRouteEntryId);
        scheduleRouteScroll(ctx, shouldRestore ? (savedY ?? 0) : 0, { restore: shouldRestore });
      }
      return;
    }
  }
  // 404
  main.replaceChildren(
    h('div', { class: 'empty', style: 'padding-top:30vh' },
      h('div', { class: 'big' }, icon('search', 42)), '页面不存在',
      h('p', null, h('a', { href: '#/', style: 'color:var(--primary)' }, '返回首页'))));
  mountShell();
  highlightNav(path, search);
  currentRouteKey = routeKey;
  currentRouteIsFullScreen = false;
  const controller = new AbortController();
  const ctx = { isActive: () => !controller.signal.aborted && generation === renderGeneration };
  currentCleanup = () => controller.abort();
  const shouldRestore = navigation.historyTraversal === true || sameEntryRefresh;
  scheduleRouteScroll(ctx, shouldRestore ? (routeScrollPositions.get(currentRouteEntryId) ?? 0) : 0,
    { restore: shouldRestore });
}

function highlightNav(path, searchParams = null) {
  backAction.hidden = !/^\/(album\/|search\/?$|category\/list|promote\/list)/.test(path);
  if (path.startsWith('/search') && searchParams && document.activeElement !== searchInput) {
    searchInput.value = searchParams.get('q') || '';
    syncTopSearchClear();
  }
  const desktopActive = path === '/' ? '#/'
    : path.startsWith('/category') ? '#/category'
    : path.startsWith('/week') ? '#/week'
    : path.startsWith('/favorites') ? '#/favorites'
    : (path.startsWith('/user') || path.startsWith('/settings')
      || path.startsWith('/signin') || path.startsWith('/watch-history')
      || path.startsWith('/my-comments') || path.startsWith('/local-history') || path.startsWith('/downloads')
      || path.startsWith('/advanced') || path.startsWith('/blocked-tags') || path.startsWith('/palette')
      || path.startsWith('/security') || path.startsWith('/backup') || path.startsWith('/personas')
      || path.startsWith('/ai') || path.startsWith('/network') || path.startsWith('/logs')
      || path.startsWith('/extract') || path.startsWith('/cache') || path.startsWith('/feedback') || path.startsWith('/about')) ? '#/user'
    : null;
  document.querySelectorAll('#topbar .nav-links a, #topbar #avatar-mini, #tabbar a').forEach((a) => {
    const isActive = a.dataset.nav === desktopActive;
    a.classList.toggle('active', isActive);
    if (isActive) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  const topActionActive = (path.startsWith('/analytics') || path.startsWith('/popular')) ? 'analytics'
    : path.startsWith('/settings') ? 'settings'
    : path.startsWith('/search') ? 'search'
    : '';
  document.querySelectorAll('#topbar .icon-btn[data-top-action]').forEach((btn) => {
    const isActive = btn.dataset.topAction === topActionActive;
    btn.classList.toggle('active', isActive);
    if (isActive) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
}

function installShellEnhancements() {
  // 重复点击当前导航项回到顶部，保留已加载内容和周榜期数，不新增历史项。
  const reselect = (event) => {
    if (event.defaultPrevented || event.button || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const link = event.target.closest('a[data-nav], a.logo');
    if (!link) return;
    const current = new URLSearchParams(location.hash.split('?')[1]);
    const url = link.getAttribute('href');
    const [target, query] = url.split('?');
    if ((location.hash || '#/').split('?')[0] !== target) return;
    for (const [key, value] of new URLSearchParams(query)) if (current.get(key) !== value) return;
    event.preventDefault();
    cancelScheduledScroll?.();
    window.scrollTo({ top: 0, behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  };
  topbar.addEventListener('click', reselect);
  tabbar.addEventListener('click', reselect);
  if (typeof window.matchMedia === 'function') {
    const schemeMedia = window.matchMedia('(prefers-color-scheme: dark)');
    const onScheme = () => { if (setting.theme === 'auto') applyTheme(); };
    if (typeof schemeMedia.addEventListener === 'function') schemeMedia.addEventListener('change', onScheme);
    else if (typeof schemeMedia.addListener === 'function') schemeMedia.addListener(onScheme);
  }
  window.addEventListener('keydown', (e) => {
    if (e.key !== '/' || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
    const tag = String(e.target?.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return;
    if (isLocalAppLocked() || accessGateOpen || currentRouteIsFullScreen
        || document.body.classList.contains('modal-open')
        || document.querySelector('.onboarding-overlay')) return;
    const field = searchSlot.querySelector('input') || main.querySelector('.search-input-wrap input') || searchInput;
    if (field.offsetParent !== null) {
      e.preventDefault();
      field.focus();
      field.select();
    }
  });
}

/* ---------- 启动 ---------- */
let applicationStarted = false;

function startApplication() {
  accessGateOpen = false;
  if (applicationStarted) return;
  applicationStarted = true;
  app.classList.remove('checking-access');
  ensureInitialRouteEntry();
  markBootSeen();
  startAnalytics({ canTrack: () => !isLocalAppLocked() && !accessGateOpen && !location.hash.startsWith('#/offline/') });
  window.addEventListener('hashchange', () => render(prepareHashNavigation()));
  render();
  refreshAvatar();
  installAdvancedRuntime();
  installShellEnhancements();
  registerOfflineWorker().catch((error) => console.warn('[offline] Service Worker 注册失败:', error.message));
  preloadReaderModules();
}

async function boot() {
  mountShell();
  // 本地锁必须先于任何网络检查显示；自动签到等 API 任务则延迟到站点门禁通过。
  prepareAdvancedRuntime();
  if (isLocalAppLocked()) {
    await new Promise((resolve) => window.addEventListener('jmw-local-unlocked', resolve, { once: true }));
  }
  app.classList.add('checking-access');
  main.replaceChildren(loadingBox('正在连接…'));

  // 首页与门禁检查并行请求，省去一次串行往返；门禁拦截时预取结果被丢弃。
  const bootPath = location.hash.replace(/^#/, '').split('?')[0] || '/';
  if (bootPath === '/') prefetchBootHome();

  // 访问口令保护：/api/me 返回 401 说明服务器开启了口令且本机未验证
  const accessProbe = new AbortController();
  const accessProbeTimer = setTimeout(() => accessProbe.abort(), 8000);
  try {
    const res = await fetch('/api/me', { signal: accessProbe.signal });
    if (res.status === 401) return requireAccess(startApplication);
    if (res.ok) {
      try { primeBootMe(await res.json()); } catch (_) {}
    }
  } catch (e) {
    console.warn('[boot] 访问保护检查失败:', e && e.message);
  } finally {
    clearTimeout(accessProbeTimer);
  }

  // 门禁检查网络故障时仍进入应用，由各 View 呈现其正常错误态，不永久卡在空壳。
  startApplication();
}

let avatarRefreshSeq = 0;
async function refreshAvatar() {
  const seq = ++avatarRefreshSeq;
  try {
    const me = (await api.me()).user;
    if (seq !== avatarRefreshSeq) return;
    if (me) {
      // 上游 photo 多为裸文件名（如 nopic-Male.gif?v=0），须补齐到 /media/users/。
      const src = commentAvatarSrc(me.photo);
      const fallback = (me.username || '友').slice(0, 1);
      if (src) {
        const avatar = h('img', { src, alt: '', onerror: () => avatarMini.replaceChildren(fallback) });
        avatarMini.replaceChildren(avatar);
      } else avatarMini.replaceChildren(fallback);
    } else avatarMini.replaceChildren(icon('user', 16));
  } catch (_) {}
}

window.addEventListener('jmw-auth-changed', refreshAvatar);

boot();
