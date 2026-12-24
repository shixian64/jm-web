// 阅读器：滚动 / 左右翻页 / 纯点击，Canvas 解扰，预加载，章节抽屉与阅读中设置
// 协议与还原算法对齐 jm-mobile 的 ComicReadViewModel + ComicPicImageState
import { api, apiRequest, chapterImgSrc, chapterImgDirectSrc, imgSrc, selectedDataSource } from './api.js';
import { trackComic } from './analytics-client.js';
import { setting, updateSetting, getLocalHistory, recordAlbumHistory } from './store.js';
import { needsScramble, decodeFromBlob } from './descramble.js';
import { h } from './ui.js';
import { icon } from './icons.js';
import { createReaderSettings } from './reader-settings.js';
import { backWithinApp, favoritesReturnTarget, returnToFavorites, replaceRouteHash, takeReaderStart } from './navigation.js';
import {
  getOfflineAlbum, getOfflineChapter, getOfflineImage, deleteOfflineImage,
  listOfflineChapters, listOfflineImages,
} from './offline.js';

const MIB = 1024 * 1024;
const RAW_CACHE_DEFAULT_BYTES = 64 * MIB;
const RAW_CACHE_MEMORY_OPT_BYTES = 32 * MIB;
const READER_TUTORIAL_KEY = 'jmw_reader_tutorial_dismissed_v1';
const SAFE_IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);

/**
 * 只重试代理明确要求稍后再试的准入拒绝，不重复整轮上游换线。
 * 最多额外两次，遵守 Retry-After 并加退避/抖动；路由取消立即停止。
 */
export async function fetchReaderImageResponse(url, options = {}) {
  const signal = options.signal;
  const throwIfCancelled = () => {
    if (signal?.aborted) throw signal.reason || new DOMException('阅读器已关闭', 'AbortError');
  };
  for (let attempt = 0; ; attempt++) {
    throwIfCancelled();
    const response = await fetch(url, { ...options, method: 'GET' });
    if (attempt >= 2 || (response.status !== 503 && response.status !== 429)) return response;
    const value = String(response.headers.get('Retry-After') || '').trim();
    const delay = /^\d+$/.test(value) ? Number(value) * 1000
      : /^[A-Za-z]{3}, .* GMT$/.test(value) ? Math.max(0, Date.parse(value) - Date.now()) : NaN;
    // 过长的等待交给显式重试，不能截短服务端要求后提前回源。
    if (!Number.isFinite(delay) || delay > 10000) return response;
    try { await response.body?.cancel(); } catch (_) {}
    throwIfCancelled();
    await new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(signal.reason || new DOMException('阅读器已关闭', 'AbortError'));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, Math.max(delay, 1000 * (2 ** attempt)) + Math.floor(Math.random() * 250));
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }
}

// 直连无响应头时尽早交给代理；已经开始传输的大图仍享有完整总预算。
const DIRECT_HEADERS_TIMEOUT_MS = 4500;
const DIRECT_IMAGE_TIMEOUT_MS = 15000;
// 连续直连失败达到阈值后，本页面会话在冷却期内全部改走代理，避免每张图都先等一次失败。
const DIRECT_IMAGE_FAILURE_LIMIT = 2;
const DIRECT_IMAGE_COOLDOWN_MS = 10 * 60 * 1000;
const directImageHealth = { failures: 0, disabledUntil: 0 };

export function resetDirectImageHealth() {
  directImageHealth.failures = 0;
  directImageHealth.disabledUntil = 0;
}

export function directImageAvailable(now = Date.now()) {
  return now >= directImageHealth.disabledUntil;
}

function noteDirectImageFailure(now = Date.now()) {
  directImageHealth.failures++;
  if (directImageHealth.failures >= DIRECT_IMAGE_FAILURE_LIMIT) {
    directImageHealth.failures = 0;
    directImageHealth.disabledUntil = now + DIRECT_IMAGE_COOLDOWN_MS;
  }
}

function imageMimeOf(value) {
  return String(value || '').split(';', 1)[0].trim().toLowerCase();
}

async function directImageBlob(url, signal, priority) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const headersTimer = setTimeout(() => controller.abort(new DOMException('图片直连无响应', 'TimeoutError')), DIRECT_HEADERS_TIMEOUT_MS);
  const timer = setTimeout(() => controller.abort(new DOMException('图片直连超时', 'TimeoutError')), DIRECT_IMAGE_TIMEOUT_MS);
  try {
    // 不带 Cookie 与 Referer：CDN 允许任意来源（ACAO: *），也不需要知道本站地址。
    const response = await fetch(url, {
      method: 'GET', mode: 'cors', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
      priority, signal: controller.signal,
    });
    clearTimeout(headersTimer);
    if (!response.ok || !SAFE_IMAGE_MIME.has(imageMimeOf(response.headers?.get('content-type')))) {
      try { await response.body?.cancel(); } catch (_) {}
      return null;
    }
    const blob = await response.blob();
    if (!(blob instanceof Blob) || !blob.size || !SAFE_IMAGE_MIME.has(imageMimeOf(blob.type))) return null;
    return blob;
  } finally {
    clearTimeout(headersTimer);
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * 章节原图：有直连地址且直连未处于冷却时先直连 CDN，任何失败（网络、CSP、超时、
 * 非图片响应）都回退同源代理；路由取消则直接抛出，不再回退。
 */
export async function fetchChapterImageBlob({ directUrl = '', proxyUrl, signal, priority, headers, label = '图片' } = {}) {
  const throwIfCancelled = () => {
    if (signal?.aborted) throw signal.reason || new DOMException('阅读器已关闭', 'AbortError');
  };
  throwIfCancelled();
  if (directUrl && directImageAvailable()) {
    let blob = null;
    try {
      blob = await directImageBlob(directUrl, signal, priority);
    } catch (_) {
      throwIfCancelled();
    }
    throwIfCancelled();
    if (blob) {
      directImageHealth.failures = 0;
      return blob;
    }
    noteDirectImageFailure();
  }
  // 上游故障仍由代理换线；仅带 Retry-After 的临时准入拒绝有限重试。
  const res = await fetchReaderImageResponse(proxyUrl, {
    headers, credentials: 'same-origin', priority, signal,
  });
  if (!res.ok) throw new Error(`${label}获取失败（${res.status}）`);
  if (!SAFE_IMAGE_MIME.has(imageMimeOf(res.headers?.get('content-type')))) {
    throw new Error(`${label}返回了不支持的内容类型`);
  }
  const blob = await res.blob();
  if (!(blob instanceof Blob) || !blob.size) throw new Error(`${label}返回了空内容`);
  if (!SAFE_IMAGE_MIME.has(imageMimeOf(blob.type))) throw new Error(`${label}返回了无效图片内容`);
  return blob;
}

/**
 * 计算原图 Blob 缓存预算。按设备内存自适应，且在“内存优化”开启时
 * 使用更保守的固定预算；未知 deviceMemory 的浏览器取 64 MiB。
 * 该预算只约束浏览器缓存，不会改变服务端的图片代理上限。
 */
export function readerRawCacheBytes({ deviceMemory, memoryOptimized = false } = {}) {
  if (memoryOptimized === true) return RAW_CACHE_MEMORY_OPT_BYTES;
  const dm = Number(deviceMemory);
  if (Number.isFinite(dm) && dm > 0) {
    if (dm <= 1) return 48 * MIB;
    if (dm <= 2) return 64 * MIB;
    if (dm >= 8) return 128 * MIB;
    return 96 * MIB;
  }
  return RAW_CACHE_DEFAULT_BYTES;
}

export function blobByteSize(value) {
  const size = Number(value?.size);
  return Number.isFinite(size) && size > 0 ? size : 0;
}

export function recommendedDecodeConcurrency({ deviceMemory, memoryOptimized = false, configured = 2 } = {}) {
  if (memoryOptimized === true) return Math.max(1, Math.min(4, Math.trunc(Number(configured) || 2)));
  const dm = Number(deviceMemory);
  if (Number.isFinite(dm) && dm > 0) {
    if (dm <= 1) return 1;
    if (dm <= 2) return 2;
  }
  return 3;
}

// 槽位覆盖从取图到解码的完整周期。翻页时提升已排队的当前页，移除窗口外
// 的请求；已取消但还没退出的解码仍计入上限，避免快速滑动时堆积 Canvas。
export function createReaderDecodeQueue(limit, current) {
  const jobs = new Map();
  let running = 0;

  async function launch(job) {
    const { index, controller } = job;
    running++;
    try {
      const value = await job.work(controller.signal);
      job.resolve(controller.signal.aborted ? null : value);
    } catch (error) {
      if (controller.signal.aborted) job.resolve(null);
      else job.reject(error);
    } finally {
      if (jobs.get(index) === job) jobs.delete(index);
      running--;
      pump();
    }
  }

  function pump() {
    while (running < limit()) {
      let next = jobs.get(current());
      if (!next || next.controller) {
        next = null;
        for (const job of jobs.values()) {
          if (!job.controller) { next = job; break; }
        }
      }
      if (!next) return;
      next.controller = new AbortController();
      void launch(next);
    }
  }

  function retain(start, end) {
    for (const [index, job] of jobs) {
      if (index >= start && index <= end) continue;
      jobs.delete(index);
      if (job.controller) job.controller.abort();
      else job.resolve(null);
    }
  }

  return {
    run(index, work) {
      const existing = jobs.get(index);
      if (existing) return existing.promise;
      const job = { index, work, controller: null };
      job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
      jobs.set(index, job);
      pump();
      return job.promise;
    },
    retain,
    clear() { retain(1, 0); },
  };
}

const TRANSLATION_CACHE_TAG = 'fast-t2s-ppocrv5-v8';

// Warmup and visible translation may share a raw page. Key only by immutable Blob identity.
const pageDigests = new WeakMap();

export async function blobSha256Hex(blob) {
  if (!(blob instanceof Blob) || !blob.size || typeof blob.arrayBuffer !== 'function') return '';
  const existing = pageDigests.get(blob);
  if (existing) return existing;
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== 'function') return '';
  const pending = Promise.resolve().then(async () => {
    const buffer = await blob.arrayBuffer();
    const digest = await subtle.digest('SHA-256', buffer);
    const bytes = new Uint8Array(digest);
    if (bytes.length !== 32) throw new Error('Invalid SHA-256 digest length');
    let hex = '';
    for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
    return hex;
  }).catch(() => {
    pageDigests.delete(blob); // A temporary read failure must not poison future requests.
    return '';
  });
  pageDigests.set(blob, pending);
  return pending;
}

// Reading the latest page, rendering the patch and publishing it form one transaction.
export function createSeamPatchQueue() {
  const tails = new Map();
  return function patchPage(idx, read, render, publish) {
    const previous = tails.get(idx) || Promise.resolve();
    const task = previous.catch(() => {}).then(async () => {
      const base = read();
      if (!base) return;
      const patched = await render(base);
      if (patched && read() === base) publish(patched);
    });
    tails.set(idx, task);
    return task.finally(() => { if (tails.get(idx) === task) tails.delete(idx); });
  };
}

export function parseSeamRectsHeader(headerValue, maxWidth, maxHeight) {
  const raw = String(headerValue || '').trim();
  const w = Math.max(0, Math.trunc(Number(maxWidth) || 0));
  const h = Math.max(0, Math.trunc(Number(maxHeight) || 0));
  if (!raw || !w || !h) return [];
  const rects = [];
  for (const part of raw.split(';')) {
    const fields = part.split(',').map((s) => s.trim());
    if (fields.length !== 4 || fields.some((s) => !/^-?\d+$/.test(s))) continue;
    const nums = fields.map(Number);
    if (!nums.every(Number.isSafeInteger)) continue;
    const x0 = Math.max(0, Math.min(w, nums[0]));
    const y0 = Math.max(0, Math.min(h, nums[1]));
    const x1 = Math.max(0, Math.min(w, nums[2]));
    const y1 = Math.max(0, Math.min(h, nums[3]));
    if (x1 > x0 && y1 > y0) rects.push({ x0, y0, x1, y1 });
  }
  return rects;
}

export function seamBandHasInkContrast(rgba, width, rows) {
  const w = Math.trunc(Number(width) || 0);
  const r = Math.trunc(Number(rows) || 0);
  if (!rgba || w < 16 || r < 2 || rgba.length < w * r * 4) return false;
  let globalMin = 255;
  let globalMax = 0;
  let activeCols = 0;
  for (let x = 2; x < w - 2; x += 2) {
    let colMin = 255;
    let colMax = 0;
    for (let y = 0; y < r; y++) {
      const off = (y * w + x) * 4;
      const lum = (rgba[off] * 77 + rgba[off + 1] * 150 + rgba[off + 2] * 29) >> 8;
      if (lum < colMin) colMin = lum;
      if (lum > colMax) colMax = lum;
    }
    if (colMin < globalMin) globalMin = colMin;
    if (colMax > globalMax) globalMax = colMax;
    if (colMax - colMin >= 24) activeCols++;
  }
  return (globalMax - globalMin) >= 28 && activeCols >= 4;
}

export function normalizeChapterImages(value) {
  if (!Array.isArray(value)) return [];
  const images = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    let parsed;
    try { parsed = new URL(String(item.url || '').trim()); } catch (_) { continue; }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) continue;
    parsed.hash = '';
    const fallbackName = parsed.pathname.split('/').pop() || `page-${images.length + 1}`;
    images.push({
      ...item,
      url: parsed.href,
      name: String(item.name || fallbackName),
      page: String(item.page || '').trim(),
    });
  }
  return images;
}

export function normalizeReaderSeries(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => item && typeof item === 'object' && /^\d+$/.test(String(item.id || '')))
    .map((item, index) => ({
      id: String(item.id),
      name: String(item.name || '').trim(),
      sort: Number(item.sort) || index,
    }));
}

/**
 * 生成阅读器预取顺序。prefetchCount 表示当前页两侧各自的最大半径，
 * 不再额外扩大窗口；顺序对齐客户端：当前页、后续页、前序页。
 */
export function readerPrefetchOrder(current, total, prefetchCount) {
  const length = Math.max(0, Math.trunc(Number(total) || 0));
  const center = Math.trunc(Number(current));
  if (!Number.isInteger(center) || center < 0 || center >= length) return [];
  const radius = Math.max(1, Math.min(12, Math.trunc(Number(prefetchCount) || 3)));
  const order = [center];
  for (let distance = 1; distance <= radius; distance++) {
    if (center + distance < length) order.push(center + distance);
  }
  for (let distance = 1; distance <= radius; distance++) {
    if (center - distance >= 0) order.push(center - distance);
  }
  return order;
}

/** 仅保留严格预取窗口内的合法页码，同时维持调用方原有顺序。 */
export function filterReaderPrefetchWindow(indices, current, total, prefetchCount) {
  if (!Array.isArray(indices)) return [];
  const allowed = new Set(readerPrefetchOrder(current, total, prefetchCount));
  return indices.filter((index) => Number.isInteger(index) && allowed.has(index));
}

/**
 * 当前页完成前不启动任何邻页任务。返回的 Promise 在当前页完成且邻页任务均已
 * 按既定顺序启动后解决；邻页自身仍并行执行，不阻塞阅读器交互。
 */
export function scheduleReaderPrefetch(order, ensureDecoded, onDecoded, isActive = () => true, onDiscarded) {
  if (!Array.isArray(order) || !order.length || typeof ensureDecoded !== 'function' || !isActive()) {
    return Promise.resolve();
  }
  const start = (index) => {
    try {
      return Promise.resolve(ensureDecoded(index));
    } catch (_) {
      return Promise.resolve(null);
    }
  };
  const deliver = (index, rec) => {
    if (!rec) return;
    if (isActive()) {
      if (typeof onDecoded === 'function') onDecoded(index, rec);
    } else if (typeof onDiscarded === 'function') {
      onDiscarded(index, rec);
    }
  };
  const afterCurrent = (rec) => {
    if (!isActive()) {
      if (rec && typeof onDiscarded === 'function') onDiscarded(order[0], rec);
      return;
    }
    deliver(order[0], rec);
    if (!isActive()) return;
    for (const index of order.slice(1)) {
      if (!isActive()) break;
      start(index).then(
        (nextRec) => deliver(index, nextRec),
        () => {},
      );
    }
  };
  return start(order[0]).then(afterCurrent, () => afterCurrent(null));
}

/** 最终 <img> 已验证可解码后，才把天然尺寸写回缓存。 */
export function backfillReaderImageDimensions({ image, slot, index, record, state, generation, sourceVersion }) {
  if (!image || !slot || !record || !state || state.destroyed || !slot.isConnected
      || slot.dataset.idx !== String(index)
      || (slot.dataset.objectUrl !== record.url && (!record.origUrl || slot.dataset.objectUrl !== record.origUrl))
      || state.decoded?.get(index) !== record || record.generation !== generation
      || record.sourceVersion !== sourceVersion) return false;
  const width = Number(image.naturalWidth);
  const height = Number(image.naturalHeight);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return false;
  record.width = width;
  record.height = height;
  state.dims.set(index, { width, height });
  return true;
}

/**
 * 重建解码记录时保留缓存的已验证尺寸：raws LRU 重用/重看不解扰原图时，
 * 沿用早先由 <img> onload 或解扰结果回填的宽高，避免占位比例跳动；
 * 没有已验证尺寸时不伪造（undefined），由挂载后的 onload 回填。
 */
export function readerDecodedRecord({ url, generation, sourceVersion, dims }) {
  return {
    url,
    generation,
    sourceVersion,
    width: dims?.width,
    height: dims?.height,
  };
}

// 滚动模式的槽位按页码纵向排列。位置实时读取，不缓存会因图片解码/旋转变化的高度。
function lowerBoundSlot(slots, before) {
  let lo = 0, hi = slots.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (before(slots[mid])) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function nearestReaderSlot(slots, center) {
  const middle = (slot) => slot.offsetTop + slot.offsetHeight / 2;
  const i = lowerBoundSlot(slots, (slot) => middle(slot) < center);
  if (!i) return slots[0];
  if (i === slots.length) return slots[i - 1];
  // 与逐页扫描一致：两页中心等距时选前一页。
  return center - middle(slots[i - 1]) <= middle(slots[i]) - center ? slots[i - 1] : slots[i];
}

export function mountReader(root, photoId, query, options = {}) {
  const aid = /^\d+$/.test(query.get('aid')) ? query.get('aid') : '';
  const requestedPage = query.get('page') ?? takeReaderStart();
  const offline = options.offline === true;
  const body = document.body;
  body.classList.add('reading', 'no-tab');
  const abortController = new AbortController();
  const { signal } = abortController;

  const savedMode = ['scroll', 'page', 'pageReverse', 'tap'].includes(setting.readMode)
    ? setting.readMode : 'scroll';
  const state = {
    photoId: String(photoId),
    aid,
    albumName: '',
    cover: null,
    chapters: [], // [{id, name}]
    curChapterIdx: -1,
    images: [],
    scrambleId: 0,
    speed: '',
    mode: savedMode,
    cur: 0,
    pageOffset: .5,
    zoom: 1,
    panX: 0,
    panY: 0,
    decoded: new Map(),  // idx -> { url, width, height }
    raws: new Map(),     // idx -> blob（原始图缓存，按字节预算的 LRU）
    rawBytes: 0,
    dims: new Map(),     // idx -> {width, height}
    destroyed: false,
    // null 表示能力尚未从章节响应或旧版 /api/config 确认；确认失败时按关闭处理。
    translationAvailable: offline ? false : null,
    showingOriginal: false,
    peekingOriginal: false,
  };

  const decodeQueue = createReaderDecodeQueue(decodeConcurrency, () => state.cur);
  const retiredObjectUrls = new Set();
  const warmedTranslationPages = new Set();
  const warmingTranslationPages = new Map(); // page index -> owner for this speculative attempt
  const decodedBaseBlobs = new Map();
  const activeTranslatedBlobs = new Map();
  const translatedReadyPages = new Set();
  const completedSeams = new Set();
  const queueSeamPatch = createSeamPatchQueue();
  const pageTranslationOwners = new Map(); // idx -> one task from enqueue through final job result
  const pendingTranslationTasks = new Map();
  const MAX_TRANSLATION_CONCURRENCY = 2;
  let activeTranslations = 0;
  let compareHoldTimer = null;
  let compareHeldTriggered = false;
  let imageController = new AbortController();
  let imageGeneration = 0;
  let imageSourceVersion = 0;
  let prefetchSequence = 0;
  let sourceRefreshSeq = 0;
  let sourceRefreshPending = false;
  let activeImageShunt = ['1', '2', '3', '4'].includes(String(setting.shunt)) ? String(setting.shunt) : '1';
  let scrollObserver = null;
  let scrollSlots = [];
  let scrollRaf = 0;
  let historyTimer = null;
  let historyPending = false;
  let hintTimer = null;
  let restoreTimer = null;
  let toolbarTimer = null;
  let progressTimer = null;
  let tutorialTimer = null;
  let tutorialEl = null;
  let wakeLock = null;
  let explicitStartPending = requestedPage != null;
  const deviceMemory = typeof navigator !== 'undefined' ? navigator.deviceMemory : undefined;

  function rawCacheLimitBytes() {
    return readerRawCacheBytes({
      deviceMemory,
      memoryOptimized: setting.readMemoryOptEnabled === true,
    });
  }

  function dropRaw(index) {
    const old = state.raws.get(index);
    if (!old) return false;
    state.raws.delete(index);
    state.rawBytes = Math.max(0, state.rawBytes - blobByteSize(old));
    return true;
  }

  function clearRawCache() {
    state.raws.clear();
    state.rawBytes = 0;
  }

  function cacheRaw(index, blob) {
    const size = blobByteSize(blob);
    dropRaw(index);
    // 单张图超过预算时仍返回给当前页，但不留在 LRU，避免下一次请求
    // 又立刻触发一次大对象驻留/淘汰循环。
    if (!size || size > rawCacheLimitBytes()) return;
    state.raws.set(index, blob);
    state.rawBytes += size;
    trimRawCache();
  }

  function trimRawCache() {
    const budget = rawCacheLimitBytes();
    while (state.rawBytes > budget && state.raws.size) {
      const firstKey = state.raws.keys().next().value;
      dropRaw(firstKey);
    }
  }
  const colorSchemeMedia = typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  const onColorSchemeChange = () => {
    if (!state.destroyed && setting.theme === 'auto') applyReaderSettings();
  };

  function abortError() {
    try {
      return new DOMException('阅读器已关闭', 'AbortError');
    } catch (_) {
      const err = new Error('阅读器已关闭');
      err.name = 'AbortError';
      return err;
    }
  }

  function assertActive() {
    if (state.destroyed || signal.aborted) throw abortError();
  }

  function assertImageActive(generation, imageSignal) {
    assertActive();
    if (generation !== imageGeneration || imageSignal.aborted) throw abortError();
  }

  async function readerRequest(path) {
    const json = await apiRequest(path, { signal });
    if (json === null) throw new Error('服务器返回了无法识别的响应');
    return json;
  }

  /* ---------- DOM 骨架 ---------- */
  const pages = h('div', { class: 'pages' });
  const progress = h('div', {
    class: 'r-progress', role: 'progressbar', 'aria-label': '阅读进度',
    'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0',
  });
  const hint = h('div', { class: 'r-hint', role: 'status', 'aria-live': 'polite' });
  const indicator = h('span', null, '…');
  const drawerMask = h('div', { class: 'r-drawer-mask', onclick: () => toggleDrawer(false) });
  const drawerList = h('div', { class: 'list', onkeydown: (e) => {
    if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.target.tagName !== 'BUTTON') return;
    const target = {
      ArrowDown: e.target.nextElementSibling, ArrowUp: e.target.previousElementSibling,
      Home: drawerList.firstElementChild, End: drawerList.lastElementChild,
    }[e.key];
    if (target?.tagName !== 'BUTTON') return;
    e.preventDefault();
    target.focus();
  } });
  let directoryFailed = false;
  const drawerSearch = h('input', {
    class: 'input', type: 'search', placeholder: '章节名或序号', 'aria-label': '筛选章节',
    oninput: () => renderDrawer(),
    onkeydown: (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        if (!drawerSearch.value) toggleDrawer(false);
        else { drawerSearch.value = ''; renderDrawer(); }
      } else if (event.key === 'ArrowDown' || event.key === 'Enter') {
        event.preventDefault();
        drawerList.querySelector('button')?.focus();
      }
    },
  });
  const drawerTools = h('div', { class: 'r-drawer-tools', hidden: true },
    drawerSearch, h('button', { class: 'btn', type: 'button', onclick: () => {
      drawerSearch.value = '';
      renderDrawer();
      focusCurrentChapter();
    } }, '当前'));
  const idSuffix = String(photoId).replace(/\W/g, '') || 'current';
  const drawerTitleId = `reader-drawer-title-${idSuffix}`;
  const drawerId = `reader-drawer-${idSuffix}`;
  const toolbarId = `reader-toolbar-${idSuffix}`;
  const drawerCloseBtn = h('button', {
    class: 'icon-btn', type: 'button', title: '关闭章节目录', 'aria-label': '关闭章节目录',
    onclick: () => toggleDrawer(false),
  }, icon('arrow-left', 20));
  const drawer = h('aside', {
    id: drawerId, class: 'r-drawer', role: 'dialog', 'aria-modal': 'true',
    'aria-labelledby': drawerTitleId, 'aria-hidden': 'true',
  },
    h('div', { class: 'r-drawer-head' },
      h('h3', { id: drawerTitleId }, '章节目录'),
      drawerCloseBtn,
    ),
    drawerTools, drawerList,
  );
  drawer.inert = true;

  const modeBtn = h('button', {
    class: 'icon-btn', type: 'button', title: '切换阅读模式', 'aria-label': '切换阅读模式',
    onclick: switchMode,
  });
  const fitBtn = h('button', {
    class: 'icon-btn', type: 'button', title: '切换翻页适配', 'aria-label': '切换翻页适配',
    onclick: switchFit,
  });
  const settingsBtn = h('button', {
    class: 'icon-btn', type: 'button', title: '阅读设置', 'aria-label': '打开阅读设置',
    onclick: () => toggleSettings(true),
  }, icon('settings', 20));

  function refreshModeBtns() {
    modeBtn.replaceChildren(icon(state.mode === 'scroll' ? 'book-open' : 'book', 20));
    const labels = { scroll: '连续滚动', page: '向右翻页', pageReverse: '向左翻页', tap: '纯点击翻页' };
    modeBtn.title = `当前：${labels[state.mode] || labels.scroll}，点击切换模式`;
    modeBtn.setAttribute('aria-label', modeBtn.title);
    fitBtn.style.display = isPagedMode() ? '' : 'none';
    fitBtn.replaceChildren(icon(setting.pageFit === 'contain' ? 'scan' : 'move-horizontal', 20));
    fitBtn.title = setting.pageFit === 'contain' ? '切换到适应宽度' : '切换到完整显示';
    fitBtn.setAttribute('aria-label', fitBtn.title);
    container?.classList.toggle('rtl', isRtlMode());
    container?.classList.toggle('tap-only', state.mode === 'tap');
  }

  const fromFavorites = !offline && !!favoritesReturnTarget();
  const backBtn = h('button', {
    class: 'icon-btn' + (fromFavorites ? ' r-favorites-back' : ''), type: 'button',
    title: fromFavorites ? '返回收藏' : '返回',
    'aria-label': fromFavorites ? '返回收藏' : '退出阅读器',
    onclick: fromFavorites ? closeToFavorites : close,
  }, icon('arrow-left', 20), fromFavorites ? h('span', null, '返回收藏') : null);
  const titleEl = h('div', { class: 'title' }, '加载中…');
  const drawerBtn = h('button', {
    class: 'icon-btn', type: 'button', disabled: true, title: '章节目录', 'aria-label': '打开章节目录',
    'aria-controls': drawerId, 'aria-expanded': 'false', onclick: () => toggleDrawer(true),
  }, icon('list', 20));
  const readerTopbar = h('div', { id: toolbarId, class: 'r-topbar', 'aria-hidden': 'true' },
    backBtn, titleEl, drawerBtn, modeBtn, fitBtn, settingsBtn,
  );
  readerTopbar.inert = true;

  const centerBtn = h('button', {
    class: 'r-center', type: 'button', title: '隐藏工具栏', 'aria-label': '隐藏阅读工具栏',
    'aria-controls': toolbarId,
    onclick: () => setToolbar(false, true),
  }, indicator);
  const fabBtn = h('button', {
    class: 'r-fab', type: 'button', title: '显示工具栏', 'aria-label': '显示阅读工具栏',
    'aria-controls': toolbarId, 'aria-expanded': 'false',
    onclick: () => setToolbar(true, true),
  }, icon('menu', 19));
  const compareBtnLabel = h('span', { class: 'r-compare-label' }, '原图');
  const compareBtn = h('button', {
    class: 'r-compare-btn', type: 'button', hidden: true,
    'aria-pressed': 'false',
    title: '点击切换原图/译图，按住可临时透视原图',
    'aria-label': '切换原图与译图对比',
  }, icon('eye', 15), compareBtnLabel);
  const endComparePeek = () => {
    if (compareHoldTimer) {
      clearTimeout(compareHoldTimer);
      compareHoldTimer = null;
    }
    if (state.peekingOriginal) {
      state.peekingOriginal = false;
      refreshCompareButton();
      syncMountedCompareUrls();
    }
  };
  compareBtn.addEventListener('pointerdown', (e) => {
    if (state.destroyed || (e.pointerType === 'mouse' && e.button !== 0)) return;
    compareHeldTriggered = false;
    if (compareHoldTimer) clearTimeout(compareHoldTimer);
    compareHoldTimer = setTimeout(() => {
      compareHoldTimer = null;
      if (state.destroyed) return;
      compareHeldTriggered = true;
      state.peekingOriginal = true;
      refreshCompareButton();
      syncMountedCompareUrls();
    }, 220);
  });
  for (const evName of ['pointerup', 'pointercancel', 'lostpointercapture', 'mouseleave', 'blur']) {
    compareBtn.addEventListener(evName, endComparePeek);
  }
  compareBtn.addEventListener('contextmenu', (e) => e.preventDefault());
  compareBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (state.destroyed) return;
    if (compareHeldTriggered) {
      compareHeldTriggered = false;
      return;
    }
    state.showingOriginal = !state.showingOriginal;
    refreshCompareButton();
    syncMountedCompareUrls();
    showHint(state.showingOriginal ? '正在显示原图（再次点击恢复译图）' : '已恢复显示译图');
  });
  const prevBtn = h('button', {
    class: 'r-page-nav r-page-prev', type: 'button', title: '左侧翻页', 'aria-label': '左侧翻页',
    onclick: () => goFromSide('left'),
  }, icon('arrow-left', 22));
  const nextBtn = h('button', {
    class: 'r-page-nav r-page-next', type: 'button', title: '右侧翻页', 'aria-label': '右侧翻页',
    onclick: () => goFromSide('right'),
  }, icon('arrow-left', 22));

  const settingsUI = createReaderSettings({
    idSuffix,
    getSnapshot: settingsSnapshot,
    onClose: () => toggleSettings(false),
    onMode: setMode,
    onSetting: changeReaderSetting,
    onZoom: (value) => setZoom(value),
    onPage: (idx) => jumpToPage(idx),
    onChapter: (delta) => navigateChapter(delta),
    onFeedback: async (text, context, requestSignal) => {
      if (state.destroyed || offline || navigator.onLine === false) throw new Error('offline');
      await apiRequest('/feedback', {
        method: 'POST', signal: requestSignal,
        body: JSON.stringify({ text, category: '问题反馈', ...(context ? { context } : {}) }),
      });
    },
    onFeedbackSent: () => showHint('留言已发布，可在「我的 → 反馈留言板」查看回复'),
  });
  const brightnessLayer = h('div', { class: 'r-brightness-layer', 'aria-hidden': 'true' });

  let slowTimer = null;
  let nextChapterTimer = null;
  let nextChapterWarmed = false;
  const container = h('div', { id: 'reader' },
    progress,
    readerTopbar,
    compareBtn,
    pages,
    prevBtn, nextBtn,
    centerBtn,
    fabBtn,
    hint,
    drawerMask, drawer,
    settingsUI.mask, settingsUI.panel,
    brightnessLayer,
  );
  refreshModeBtns();
  applyReaderSettings();
  root.appendChild(container);
  if (typeof colorSchemeMedia?.addEventListener === 'function') {
    colorSchemeMedia.addEventListener('change', onColorSchemeChange);
  } else if (typeof colorSchemeMedia?.addListener === 'function') {
    colorSchemeMedia.addListener(onColorSchemeChange);
  }

  function dismissTutorial() {
    if (tutorialTimer) clearTimeout(tutorialTimer);
    tutorialTimer = null;
    if (!tutorialEl) return;
    const restoreFocus = tutorialEl.contains(document.activeElement);
    tutorialEl.remove();
    tutorialEl = null;
    if (restoreFocus && !state.destroyed) fabBtn.focus({ preventScroll: true });
  }

  function maybeShowReaderTutorial() {
    if (state.destroyed || tutorialEl || !state.images.length) return;
    try {
      if (localStorage.getItem(READER_TUTORIAL_KEY) === '1') return;
      // 记录“已经展示”而非等到完成，确保任何设备上都只自动出现一次。
      localStorage.setItem(READER_TUTORIAL_KEY, '1');
    } catch (_) {}

    const modeTip = state.mode === 'scroll'
      ? '上下滑动连续阅读；工具栏隐藏时，轻点上/下区域可快速滚动一屏。'
      : state.mode === 'pageReverse'
        ? '向左阅读：左右轻扫或轻点两侧翻页，桌面也可使用方向键。'
        : state.mode === 'tap'
          ? '轻点画面两侧翻页，中间区域用于显示或隐藏工具栏。'
          : '左右轻扫或轻点两侧翻页，桌面也可使用方向键。';
    const steps = [
      ['找到控制', '点右下角圆形按钮显示工具栏；再次点底部页码即可专注阅读。'],
      ['阅读与翻页', modeTip],
      ['缩放与设置', setting.supportZoom === false
        ? '点工具栏齿轮可切换模式、主题、线路与预加载，也能重新开启图片缩放。'
        : '翻页模式支持双指缩放、双击放大；点工具栏齿轮可随时调整主题、线路与预加载。'],
    ];
    let step = 0;
    const title = h('strong', { class: 'r-tutorial-title' });
    const copy = h('p', { class: 'r-tutorial-copy' });
    const next = h('button', { class: 'r-tutorial-next', type: 'button' });
    const skip = h('button', {
      class: 'r-tutorial-skip', type: 'button', onclick: dismissTutorial,
    }, '跳过');
    const paint = () => {
      title.textContent = `${steps[step][0]} · ${step + 1}/${steps.length}`;
      copy.textContent = steps[step][1];
      next.textContent = step === steps.length - 1 ? '知道了' : '下一步';
    };
    next.addEventListener('click', () => {
      if (step >= steps.length - 1) dismissTutorial();
      else { step++; paint(); }
    });
    tutorialEl = h('aside', {
      class: 'r-tutorial', role: 'dialog', 'aria-modal': 'false', 'aria-label': '首次阅读操作引导',
    },
      h('div', { class: 'r-tutorial-head' }, h('span', { 'aria-hidden': 'true' }, icon('book-open', 18)), title),
      copy,
      h('div', { class: 'r-tutorial-actions' }, skip, next),
    );
    paint();
    container.append(tutorialEl);
    tutorialTimer = setTimeout(() => {
      tutorialTimer = null;
      if (!state.destroyed && tutorialEl) next.focus({ preventScroll: true });
    }, 80);
  }

  function isPagedMode(mode = state.mode) {
    return mode === 'page' || mode === 'pageReverse' || mode === 'tap';
  }

  function isRtlMode() {
    return state.mode === 'pageReverse';
  }

  function settingsSnapshot() {
    return {
      mode: state.mode,
      theme: setting.theme,
      shunt: setting.shunt,
      prefetchCount: setting.prefetchCount,
      offline,
      chapterId: state.photoId,
      sourceReady: state.images.length > 0,
      sourceRefreshPending,
      pageFit: setting.pageFit,
      scrollWidth: ['narrow', 'standard', 'wide', 'full'].includes(setting.scrollWidth) ? setting.scrollWidth : 'standard',
      tapMode: setting.tapMode,
      brightnessFollowSystem: setting.brightnessFollowSystem,
      brightness: setting.brightness,
      showPageNumber: setting.showPageNumber,
      keepAwake: setting.keepAwake,
      supportZoom: setting.supportZoom,
      readerToolbarAutoHide: setting.readerToolbarAutoHide,
      readMemoryOptEnabled: setting.readMemoryOptEnabled,
      readDecodeConcurrency: setting.readDecodeConcurrency,
      translationAvailable: state.translationAvailable === true,
      readTranslationEnabled: setting.readTranslationEnabled === true,
      readTranslationCompareBtn: setting.readTranslationCompareBtn !== false,
      zoom: state.zoom,
      current: state.cur,
      total: state.images.length,
      hasPreviousChapter: state.curChapterIdx > 0,
      hasNextChapter: state.curChapterIdx >= 0 && state.curChapterIdx < state.chapters.length - 1,
    };
  }

  function applyReaderSettings() {
    if (state.destroyed) return;
    const brightness = Math.max(.2, Math.min(1, Number(setting.brightness) || 1));
    const follow = setting.brightnessFollowSystem !== false;
    const systemDark = typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-color-scheme: dark)').matches;
    const lightTheme = setting.theme === 'light' || (setting.theme === 'auto' && !systemDark);
    brightnessLayer.style.opacity = follow ? '0' : String(1 - brightness);
    container.classList.toggle('theme-light', lightTheme);
    container.classList.toggle('hide-page-numbers', setting.showPageNumber === false);
    container.classList.toggle('zoom-enabled', setting.supportZoom !== false && isPagedMode());
    container.classList.toggle('progress-pinned', setting.readerToolbarAutoHide === false);
    container.classList.toggle('rtl', isRtlMode());
    container.classList.toggle('tap-only', state.mode === 'tap');
    container.dataset.scrollWidth = ['narrow', 'standard', 'wide', 'full'].includes(setting.scrollWidth)
      ? setting.scrollWidth : 'standard';
    refreshCompareButton();
    settingsUI.refresh();
  }

  function isViewingOriginal() {
    return !offline && state.translationAvailable === true && setting.readTranslationEnabled === true
      && (state.showingOriginal || state.peekingOriginal);
  }

  function activeUrlForRecord(rec) {
    if (!rec) return '';
    return (isViewingOriginal() && rec.origUrl) ? rec.origUrl : rec.url;
  }

  function matchesRecordUrl(objectUrl, rec) {
    return Boolean(objectUrl && rec && (objectUrl === rec.url || (rec.origUrl && objectUrl === rec.origUrl)));
  }

  function refreshCompareButton() {
    if (state.destroyed) return;
    const visible = !offline && state.translationAvailable === true
      && setting.readTranslationEnabled === true && setting.readTranslationCompareBtn !== false;
    compareBtn.hidden = !visible;
    const orig = isViewingOriginal();
    compareBtn.classList.toggle('is-original', orig);
    compareBtn.setAttribute('aria-pressed', String(orig));
    compareBtnLabel.textContent = orig ? '看译图' : '原图';
  }

  function syncMountedCompareUrls() {
    if (state.destroyed) return;
    const scrollAnchor = captureScrollAnchor();
    let changed = false;
    pages.querySelectorAll('.slot[data-idx]').forEach((slot) => {
      if (slot.dataset.mounted !== '1') return;
      const idx = Number(slot.dataset.idx);
      const rec = state.decoded.get(idx);
      if (!rec || !rec.origUrl) return;
      const targetUrl = activeUrlForRecord(rec);
      const img = slot.querySelector('img');
      if (!img || !targetUrl || slot.dataset.objectUrl === targetUrl) return;
      slot.dataset.objectUrl = targetUrl;
      img.src = targetUrl;
      changed = true;
    });
    if (changed) restoreScrollAnchor(scrollAnchor);
  }

  function changeReaderSetting(key, value) {
    if (state.destroyed) return;
    if (key === 'theme' && !['auto', 'light', 'dark'].includes(value)) return;
    if (key === 'scrollWidth' && !['narrow', 'standard', 'wide', 'full'].includes(value)) return;
    if (key === 'shunt') {
      value = String(value);
      if (!['1', '2', '3', '4'].includes(value)) return;
    }
    if (key === 'prefetchCount') value = Math.max(1, Math.min(12, Number(value) || 3));
    const previous = setting[key];
    const patch = { [key]: value };
    if (key === 'brightness') patch.brightness = Math.max(.2, Math.min(1, Number(value) || 1));
    if (key === 'readTranslationEnabled' && Boolean(value) === true && !previous) {
      patch.readTranslationCompareBtn = true;
    }
    updateSetting(patch);
    if (key === 'pageFit') {
      container.classList.toggle('fit-width', setting.pageFit === 'width');
      if (isPagedMode()) showPage(state.cur);
      refreshModeBtns();
    }
    if (key === 'supportZoom' && value === false) resetZoom();
    if (key === 'readMemoryOptEnabled') trimRawCache();
    if (key === 'keepAwake') syncWakeLock(true);
    if (key === 'prefetchCount' && Number(previous) !== Number(value)) refreshPrefetchWindow();
    if (key === 'shunt' && String(previous) !== value && !offline && state.images.length) {
      refreshImageShunt(value);
    }
    if (key === 'readTranslationEnabled' && Boolean(previous) !== Boolean(value) && !offline && state.translationAvailable && state.images.length) {
      state.showingOriginal = false;
      state.peekingOriginal = false;
      warmedTranslationPages.clear();
      restartImagePipeline({ reuseDecoded: false });
      const generation = imageGeneration;
      const current = state.cur;
      ensureDecoded(current).then((rec) => {
        if (rec && !state.destroyed && generation === imageGeneration && state.cur === current) mountSlot(current);
      });
      prefetchAround(current);
    }
    if (key === 'readTranslationCompareBtn' && value === false && (state.showingOriginal || state.peekingOriginal)) {
      state.showingOriginal = false;
      state.peekingOriginal = false;
      syncMountedCompareUrls();
    }
    applyReaderSettings();
    if (key === 'readerToolbarAutoHide') scheduleToolbarHide();
  }

  function setMode(mode) {
    if (state.destroyed || !['scroll', 'page', 'pageReverse', 'tap'].includes(mode)) return;
    if (mode === state.mode) {
      settingsUI.refresh();
      return;
    }
    flushHistory();
    state.mode = mode;
    updateSetting({ readMode: mode });
    resetZoom(false);
    render();
    refreshModeBtns();
    applyReaderSettings();
    markReaderActivity();
  }

  function jumpToPage(idx) {
    if (state.destroyed || !state.images.length) return;
    idx = Math.max(0, Math.min(state.images.length - 1, Number(idx) || 0));
    if (isPagedMode()) {
      showPage(idx);
    } else {
      const changed = state.cur !== idx;
      state.cur = idx;
      if (scrollSlots[idx]) pages.scrollTop = scrollSlots[idx].offsetTop;
      if (changed) prefetchAround(idx);
      updateIndicator();
      saveHistory();
    }
    settingsUI.refresh();
  }

  function chapterHref(chapter) {
    if (!chapter) return '';
    const params = new URLSearchParams();
    if (state.aid && !offline) params.set('aid', state.aid);
    const suffix = params.toString();
    const base = offline
      ? `#/offline/${encodeURIComponent(state.aid)}/${encodeURIComponent(chapter.id)}`
      : `#/read/${chapter.id}`;
    return `${base}${suffix ? `?${suffix}` : ''}`;
  }

  function navigateChapter(delta, start) {
    const chapter = state.chapters[state.curChapterIdx + delta];
    if (!chapter) {
      showHint(delta < 0 ? '已经是第一章' : '已经是最后一章');
      return;
    }
    flushHistory();
    // 替换当前阅读路由，退出时不会逐章退回。
    replaceRouteHash(chapterHref(chapter), { readerStart: start ?? (delta < 0 ? 'last' : 0) });
  }

  function toggleSettings(on) {
    if (state.destroyed) return;
    const shouldRestoreFocus = !on && document.activeElement && settingsUI.panel.contains(document.activeElement);
    if (on) {
      if (tutorialEl) dismissTutorial();
      if (drawer.classList.contains('on')) toggleDrawer(false);
      setToolbar(true);
      clearToolbarTimer();
      setReaderSurfaceInert(true);
      settingsUI.open();
    } else {
      settingsUI.close();
      setReaderSurfaceInert(false);
      scheduleToolbarHide();
      if (shouldRestoreFocus) settingsBtn.focus({ preventScroll: true });
    }
  }

  function clearToolbarTimer() {
    if (toolbarTimer) clearTimeout(toolbarTimer);
    toolbarTimer = null;
  }

  function scheduleToolbarHide() {
    clearToolbarTimer();
    if (setting.readerToolbarAutoHide === false || !container.classList.contains('toolbar-on')) return;
    if (drawer.classList.contains('on') || settingsUI.isOpen()) return;
    toolbarTimer = setTimeout(() => {
      toolbarTimer = null;
      if (!state.destroyed && !drawer.classList.contains('on') && !settingsUI.isOpen()) setToolbar(false);
    }, 4200);
  }

  function markReaderActivity(showProgress = true) {
    if (state.destroyed) return;
    if (showProgress) pulseProgress();
    if (container.classList.contains('toolbar-on')) scheduleToolbarHide();
  }

  function pulseProgress() {
    if (state.destroyed) return;
    container.classList.add('progress-active');
    if (progressTimer) clearTimeout(progressTimer);
    progressTimer = null;
    if (setting.readerToolbarAutoHide !== false) {
      progressTimer = setTimeout(() => {
        progressTimer = null;
        if (!state.destroyed) container.classList.remove('progress-active');
      }, 1600);
    }
  }

  async function syncWakeLock(userInitiated = false) {
    const enabled = setting.keepAwake !== false;
    if (!enabled || document.visibilityState !== 'visible') {
      if (wakeLock) {
        try { await wakeLock.release(); } catch (_) {}
        wakeLock = null;
      }
      return;
    }
    if (wakeLock || !navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') {
      if (userInitiated && !navigator.wakeLock) showHint('当前浏览器不支持屏幕常亮');
      return;
    }
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (state.destroyed || setting.keepAwake === false) {
        await lock.release().catch(() => {});
        return;
      }
      wakeLock = lock;
      lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; }, { once: true });
      if (userInitiated) showHint('已保持屏幕常亮');
    } catch (e) {
      if (userInitiated) showHint('无法启用屏幕常亮，请保持页面在前台');
    }
  }

  function visibilityHandler() {
    if (document.visibilityState === 'hidden') flushHistory();
    else syncWakeLock(false);
  }

  function pageHideHandler() {
    flushHistory();
  }

  document.addEventListener('visibilitychange', visibilityHandler);
  window.addEventListener('pagehide', pageHideHandler);
  syncWakeLock(false);

  function setToolbar(on, moveFocus = false) {
    if (state.destroyed) return;
    if (on && tutorialEl) dismissTutorial();
    container.classList.toggle('toolbar-on', on);
    readerTopbar.inert = !on || drawer.classList.contains('on');
    readerTopbar.setAttribute('aria-hidden', String(!on));
    fabBtn.setAttribute('aria-expanded', String(on));
    if (on) {
      pulseProgress();
      scheduleToolbarHide();
    } else {
      clearToolbarTimer();
    }
    if (moveFocus) {
      queueMicrotask(() => {
        if (state.destroyed) return;
        (on ? backBtn : fabBtn).focus({ preventScroll: true });
      });
    }
  }

  function toggleDrawer(on) {
    if (state.destroyed) return;
    const shouldRestoreFocus = !on && document.activeElement && drawer.contains(document.activeElement);
    drawer.classList.toggle('on', on);
    drawerMask.classList.toggle('on', on);
    drawer.inert = !on;
    drawer.setAttribute('aria-hidden', String(!on));
    drawerBtn.setAttribute('aria-expanded', String(on));
    if (on) {
      if (tutorialEl) dismissTutorial();
      if (settingsUI.isOpen()) toggleSettings(false);
      drawerSearch.value = '';
      renderDrawer();
      setToolbar(true);
      clearToolbarTimer();
      setReaderSurfaceInert(true);
      queueMicrotask(() => {
        if (state.destroyed || !drawer.classList.contains('on')) return;
        focusCurrentChapter();
      });
    } else {
      setReaderSurfaceInert(false);
      scheduleToolbarHide();
      if (shouldRestoreFocus) {
        drawerBtn.focus({ preventScroll: true });
      }
      drawerList.replaceChildren();
    }
  }

  function setReaderSurfaceInert(on) {
    pages.inert = on;
    const loading = container.querySelector('.r-loading');
    if (loading) loading.inert = on;
    centerBtn.inert = on;
    fabBtn.inert = on;
    compareBtn.inert = on;
    prevBtn.inert = on;
    nextBtn.inert = on;
    if (tutorialEl) tutorialEl.inert = on;
    readerTopbar.inert = on || !container.classList.contains('toolbar-on');
  }

  function closeToFavorites() {
    if (state.destroyed) return;
    destroy();
    if (!returnToFavorites()) replaceRouteHash('#/favorites');
  }

  function close() {
    if (state.destroyed) return;
    destroy();
    backWithinApp(offline ? '#/downloads' : (state.aid ? `#/album/${state.aid}` : '#/'));
  }

  function destroy() {
    if (state.destroyed) return; // 路由清理与手动 close 可能双重触发
    flushHistory();
    state.destroyed = true;
    clearTimeout(slowTimer);
    clearTimeout(nextChapterTimer);
    settingsUI.destroy();
    sourceRefreshSeq++;
    imageController.abort();
    warmingTranslationPages.clear();
    abortController.abort();
    body.classList.remove('reading', 'no-tab');
    disconnectScrollObserver();
    clearPageInteractions();
    pages.removeEventListener('click', pagesClickHandler);
    pages.removeEventListener('scroll', pagesScrollHandler);
    window.removeEventListener('keydown', keyHandler);
    window.removeEventListener('pagehide', pageHideHandler);
    document.removeEventListener('visibilitychange', visibilityHandler);
    if (typeof colorSchemeMedia?.removeEventListener === 'function') {
      colorSchemeMedia.removeEventListener('change', onColorSchemeChange);
    } else if (typeof colorSchemeMedia?.removeListener === 'function') {
      colorSchemeMedia.removeListener(onColorSchemeChange);
    }
    clearToolbarTimer();
    if (progressTimer) clearTimeout(progressTimer);
    progressTimer = null;
    if (wakeLock) {
      wakeLock.release().catch(() => {});
      wakeLock = null;
    }
    if (scrollRaf) cancelAnimationFrame(scrollRaf);
    scrollRaf = 0;
    if (historyTimer) clearTimeout(historyTimer);
    historyTimer = null;
    if (hintTimer) clearTimeout(hintTimer);
    hintTimer = null;
    if (compareHoldTimer) clearTimeout(compareHoldTimer);
    compareHoldTimer = null;
    dismissTutorial();
    if (restoreTimer) clearTimeout(restoreTimer);
    restoreTimer = null;
    hint.classList.remove('show');
    decodeQueue.clear();
    warmedTranslationPages.clear();
    pageTranslationOwners.clear();
    pendingTranslationTasks.clear();
    decodedBaseBlobs.clear();
    activeTranslatedBlobs.clear();
    translatedReadyPages.clear();
    completedSeams.clear();
    for (const d of state.decoded.values()) {
      URL.revokeObjectURL(d.url);
      if (d.origUrl && d.origUrl !== d.url) URL.revokeObjectURL(d.origUrl);
    }
    for (const url of retiredObjectUrls) URL.revokeObjectURL(url);
    retiredObjectUrls.clear();
    state.decoded.clear();
    clearRawCache();
    state.dims.clear();
    container.remove();
  }

  function switchMode() {
    if (state.destroyed) return;
    const modes = ['scroll', 'page', 'pageReverse', 'tap'];
    setMode(modes[(modes.indexOf(state.mode) + 1) % modes.length]);
  }

  function switchFit() {
    if (state.destroyed) return;
    changeReaderSetting('pageFit', setting.pageFit === 'contain' ? 'width' : 'contain');
  }

  /* ---------- 数据加载 ---------- */
  const albumInfo = () => api.cachedAlbum(state.aid, signal).catch(() => null);

  async function init() {
    const wait = h('div', { class: 'r-loading' },
      h('div', { class: 'spinner-sm' }), h('p', { role: 'status' }, offline ? '正在打开离线章节…' : '正在获取章节图片…'));
    container.append(wait);
    slowTimer = setTimeout(() => {
      if (state.destroyed || !wait.isConnected) return;
      wait.append(h('button', { class: 'btn', type: 'button', onclick: close }, icon('arrow-left', 16), '取消并返回'));
      offerOffline(wait);
    }, 2000);
    if (offline) {
      try {
        const [album, chapter, chapters, images] = await Promise.all([
          getOfflineAlbum(state.aid),
          getOfflineChapter(state.aid, state.photoId),
          listOfflineChapters(state.aid),
          listOfflineImages(state.aid, state.photoId, { includeBlob: false }),
        ]);
        if (state.destroyed) return;
        if (!chapter || chapter.complete !== true) throw new Error('离线章节不存在或尚未下载完整');
        const expectedCount = Number(chapter.imageCount);
        if (!Number.isInteger(expectedCount) || expectedCount <= 0) throw new Error('离线章节页数无效，请重新下载');
        const imageSlots = Array(expectedCount).fill(null);
        let invalidImages = 0;
        for (const image of images) {
          const index = Number(image?.index);
          if (!Number.isInteger(index) || index < 0 || index >= expectedCount || imageSlots[index] || Number(image?.size || 0) <= 0) {
            invalidImages++;
            continue;
          }
          imageSlots[index] = image;
        }
        const missingImages = imageSlots.reduce((total, image) => total + (image ? 0 : 1), 0);
        if (missingImages || invalidImages || images.length !== expectedCount) {
          throw new Error(`离线缓存不完整（缺少 ${missingImages} 页，异常 ${invalidImages} 页），请在下载中心重试或执行完整性检查`);
        }
        state.albumName = album?.name || '';
        state.scrambleId = Number(chapter.scrambleId || 0);
        state.speed = String(chapter.speed || '');
        // 按持久化 index 放入定长数组，绝不让缺失的中间页导致后续页码前移。
        state.images = imageSlots;
        imageSlots.forEach((img, i) => {
          const w = Number(img?.width); const hVal = Number(img?.height);
          if (Number.isFinite(w) && w > 0 && Number.isFinite(hVal) && hVal > 0) {
            state.dims.set(i, { width: w, height: hVal });
          }
        });
        state.chapters = chapters.filter((item) => item.complete === true).map((item, index) => ({
          id: String(item.photoId), name: String(item.name || ''), sort: Number(item.sort) || index,
        })).sort((a, b) => a.sort - b.sort);
        state.curChapterIdx = state.chapters.findIndex((item) => item.id === state.photoId);
        if (state.curChapterIdx < 0) {
          state.chapters.unshift({ id: state.photoId, name: chapter.name || '当前章节', sort: -1 });
          state.curChapterIdx = 0;
        }
        drawerBtn.disabled = false;
        renderDrawer();
        clearTimeout(slowTimer);
        wait.remove();
        syncReaderTitle();
        render();
      } catch (e) {
        if (!state.destroyed) showFatal(e.message || '无法打开离线章节');
      }
      return;
    }
    // 复用详情页同一身份/数据源下的有界快照，连续切章不重复拉取完整目录。
    let albumPromise = state.aid ? albumInfo() : null;
    let data;
    const requestedShunt = ['1', '2', '3', '4'].includes(String(setting.shunt)) ? String(setting.shunt) : '1';
    try {
      data = await readerRequest(`/chapter?id=${encodeURIComponent(state.photoId)}&shunt=${encodeURIComponent(requestedShunt)}&usage=reader`);
    } catch (e) {
      if (state.destroyed || signal.aborted || e.name === 'AbortError') return;
      showFatal(e.message, e.status !== 401 && e.status !== 403);
      return;
    }
    if (state.destroyed) return;
    const d = data && data.data && typeof data.data === 'object' && !Array.isArray(data.data)
      ? data.data : {};
    state.images = normalizeChapterImages(d.images);
    if (!state.images.length) {
      showFatal('章节没有返回可读取的安全图片，请稍后重试或切换线路');
      return;
    }
    state.scrambleId = d.scrambleId || 0;
    state.speed = d.speed || '';
    if (!state.aid && /^\d+$/.test(String(d.aid || ''))) {
      state.aid = String(d.aid);
      if (!albumPromise) {
        albumPromise = albumInfo();
      }
    }
    activeImageShunt = requestedShunt;

    // 旧服务缺少能力位时才回退 /config。首图不等待该请求。
    const translationConfigPromise = typeof data.translation?.available === 'boolean'
      ? Promise.resolve(data) : api.config(signal).catch(() => null);
    translationConfigPromise.then((config) => {
      if (state.destroyed || signal.aborted || !config) return;
      const available = config.translation?.available === true;
      if (state.translationAvailable === available) return;
      state.translationAvailable = available;
      refreshCompareButton();
      settingsUI.refresh();
      if (available && setting.readTranslationEnabled === true) {
        for (const [k, baseBlob] of decodedBaseBlobs) {
          enqueuePageTranslation(k, baseBlob, imageGeneration, imageSourceVersion, imageController.signal, true);
        }
        // 先登记整批已解码页，再按当前视口选取；Map 的插入顺序可能还是上一屏。
        pumpTranslationQueue();
      }
    });

    // 章节图片已就绪时立即挂载首屏；详情只负责标题、封面和章节抽屉，后台无损补齐，不再二次全量重建 DOM。
    clearTimeout(slowTimer);
    wait.remove();
    drawerBtn.disabled = false;
    titleEl.textContent = `章节 ${state.photoId}`;
    render();
    trackComic(data.analyticsProof, signal);

    applyAlbum(albumPromise ? await albumPromise : null);
  }

  function applyAlbum(album) {
    if (state.destroyed) return;
    directoryFailed = false;
    if (album && album.data && typeof album.data === 'object' && !Array.isArray(album.data)) {
      state.albumName = String(album.data.name || '');
      state.cover = imgSrc({
        id: state.aid,
        image: album.data.image,
        cover: album.data.cover,
        cover_url: album.data.cover_url,
        coverUrl: album.data.coverUrl,
      });
      const series = normalizeReaderSeries(album.data.series);
      if (series.length > 1 || (series.length === 1 && album.data.series_id && album.data.series_id !== '0')) {
        series.sort((a, b) => a.sort - b.sort);
        state.chapters = series;
        state.curChapterIdx = series.findIndex((c) => c.id === state.photoId);
        if (state.curChapterIdx < 0) {
          state.chapters = [{ id: state.photoId, name: '当前章节', sort: -1 }, ...series];
          state.curChapterIdx = 0;
        }
      } else {
        state.chapters = [{ id: state.photoId, name: album.data.name || '全一话' }];
        state.curChapterIdx = 0;
      }
    } else {
      directoryFailed = !!state.aid;
      state.chapters = [{ id: state.photoId, name: '当前章节' }];
      state.curChapterIdx = 0;
    }
    renderDrawer();
    syncReaderTitle();
    updateIndicator();
    refreshScrollFooter();
    if (state.aid) saveHistory();
  }

  function syncReaderTitle() {
    const albumTitle = String(state.albumName || '').trim();
    const chapTitle = currentChapterName();
    let full = albumTitle || chapTitle || `章节 ${state.photoId}`;
    if (albumTitle && chapTitle && chapTitle !== albumTitle && chapTitle !== '全一话') {
      full = `${albumTitle} · ${chapTitle}`;
    }
    titleEl.textContent = full;
    titleEl.title = full;
  }

  function flushRetiredObjectUrls() {
    for (const url of retiredObjectUrls) URL.revokeObjectURL(url);
    retiredObjectUrls.clear();
  }

  function retryInit() {
    if (state.destroyed) return;
    flushRetiredObjectUrls();
    pages.replaceChildren();
    init();
  }

  async function offerOffline(host) {
    if (offline || !state.aid) return;
    const chapter = await getOfflineChapter(state.aid, state.photoId).catch(() => null);
    if (!chapter?.complete || state.destroyed || !host.isConnected
        || document.documentElement.dataset.appLocked === '1' || document.getElementById('app')?.inert) return;
    host.append(h('button', { class: 'btn', type: 'button',
      onclick: () => replaceRouteHash(`#/offline/${state.aid}/${state.photoId}`),
    }, '离线阅读'));
  }

  function showFatal(msg, allowOffline = true) {
    if (state.destroyed) return;
    clearTimeout(slowTimer);
    flushRetiredObjectUrls();
    const actions = h('div', { class: 'r-recovery' },
      h('button', { class: 'btn', type: 'button', onclick: close }, '返回'),
      h('button', { class: 'btn primary', type: 'button', onclick: retryInit }, '重试'));
    pages.replaceChildren(h('div', { class: 'r-failure' }, h('div', { class: 'error-box' },
      h('div', { role: 'alert' }, msg), actions)));
    container.querySelector('.r-loading')?.remove();
    if (allowOffline) offerOffline(actions);
  }

  function focusCurrentChapter() {
    const current = drawerList.querySelector('.cur');
    (current || drawerCloseBtn).focus({ preventScroll: true });
  }

  function renderDrawer() {
    if (!drawer.classList.contains('on')) return;
    drawerTools.hidden = state.chapters.length <= 12;
    const query = drawerSearch.value.trim().toLowerCase();
    const rows = [];
    if (directoryFailed) {
      // 目录拉取失败不重启阅读器、不重取已显示的正文，也不改当前进度。
      rows.push(h('button', { type: 'button', class: 'retry-directory', onclick: async (event) => {
        const button = event.currentTarget;
        button.disabled = true;
        button.textContent = '正在获取目录…';
        applyAlbum(await albumInfo());
        if (!state.destroyed && drawer.classList.contains('on')) focusCurrentChapter();
      } }, '目录加载失败，点击重试'));
    }
    state.chapters.forEach((c, i) => {
      const label = chapterLabel(c, i);
      if (query && !label.toLowerCase().includes(query)) return;
      rows.push(h('button', {
          type: 'button',
          class: i === state.curChapterIdx ? 'cur' : '',
          'aria-current': i === state.curChapterIdx ? 'true' : null,
          onclick: () => {
            toggleDrawer(false);
            if (i !== state.curChapterIdx) {
              flushHistory();
              replaceRouteHash(chapterHref(c), { readerStart: 0 });
            }
          },
        }, label));
    });
    if (!rows.length) rows.push(h('div', { class: 'empty', role: 'status' },
      query ? '没有匹配的章节' : '正在加载目录…'));
    drawerList.replaceChildren(...rows);
    // scrollIntoView 会继续滚动有隐藏面板的阅读器根节点，关掉目录后顶栏仍在屏幕外。
    // 只移动目录列表；用相对位置消除刘海、横竖屏和抽屉动画造成的偏移。
    const current = !query && drawerList.querySelector('.cur');
    if (current) {
      const item = current.getBoundingClientRect();
      const list = drawerList.getBoundingClientRect();
      drawerList.scrollTop += item.top - list.top + (item.height - list.height) / 2;
    } else drawerList.scrollTop = 0;
  }

  function chapterName(chapter, idx) {
    const name = String((chapter && chapter.name) || '').trim();
    return name || (idx >= 0 ? `第${idx + 1}章` : '');
  }

  function chapterLabel(chapter, idx) {
    const name = String((chapter && chapter.name) || '').trim();
    return name ? `${idx + 1}. ${name}` : `第${idx + 1}章`;
  }

  function currentChapterName() {
    return chapterName(state.chapters[state.curChapterIdx], state.curChapterIdx);
  }

  /* ---------- 解码调度 ---------- */

  function restartImagePipeline({ reuseDecoded = false } = {}) {
    imageController.abort();
    warmingTranslationPages.clear();
    imageController = new AbortController();
    imageGeneration++;
    decodeQueue.clear();
    pendingTranslationTasks.clear();
    pageTranslationOwners.clear();
    pages.querySelectorAll('.slot[data-translating]').forEach((s) => { delete s.dataset.translating; });
    if (reuseDecoded) {
      // 仅调整预加载窗口时，已验证的图片仍然有效；给它们换代，避免当前页闪烁。
      for (const rec of state.decoded.values()) {
        if (rec.sourceVersion === imageSourceVersion) rec.generation = imageGeneration;
      }
      pages.querySelectorAll('.slot[data-idx]').forEach((slot) => {
        const rec = state.decoded.get(Number(slot.dataset.idx));
        if (rec?.sourceVersion === imageSourceVersion && matchesRecordUrl(slot.dataset.objectUrl, rec)) {
          slot.dataset.generation = String(imageGeneration);
        }
      });
    } else {
      // 分流变更或翻译开关切换后，重置后台翻译与接缝状态。
      imageSourceVersion++;
      warmedTranslationPages.clear();
      decodedBaseBlobs.clear();
      activeTranslatedBlobs.clear();
      translatedReadyPages.clear();
      completedSeams.clear();
      clearRawCache();
    }
  }

  function refreshPrefetchWindow() {
    if (state.destroyed || !state.images.length) return;
    const interrupted = [...pageTranslationOwners.values()];
    restartImagePipeline({ reuseDecoded: true });
    const generation = imageGeneration;
    if (isPagedMode()) {
      ensureDecoded(state.cur).then((rec) => {
        if (rec && !state.destroyed && generation === imageGeneration && isPagedMode()) mountSlot(state.cur);
      });
    }
    prefetchAround(state.cur);
    for (const { idx, blob } of interrupted) {
      if (decodedBaseBlobs.get(idx) === blob) {
        enqueuePageTranslation(idx, blob, generation, imageSourceVersion, imageController.signal);
      }
    }
  }

  async function refreshImageShunt(shunt) {
    if (state.destroyed || offline || !state.images.length) return;
    const seq = ++sourceRefreshSeq;
    sourceRefreshPending = true;
    settingsUI.refresh();
    showHint(`正在切换到图片线路 ${shunt}…`);
    try {
      const data = await readerRequest(`/chapter?id=${encodeURIComponent(state.photoId)}&shunt=${encodeURIComponent(shunt)}&usage=switch`);
      if (state.destroyed || seq !== sourceRefreshSeq) return;
      const next = data && data.data && typeof data.data === 'object' && !Array.isArray(data.data)
        ? data.data : {};
      const nextImages = normalizeChapterImages(next.images);
      if (!nextImages.length) throw new Error('新线路没有返回有效图片');

      const previousTotal = state.images.length;
      restartImagePipeline({ reuseDecoded: false });
      state.images = nextImages;
      state.scrambleId = next.scrambleId || 0;
      state.speed = next.speed || '';
      state.cur = Math.max(0, Math.min(state.images.length - 1, state.cur));
      activeImageShunt = shunt;
      sourceRefreshPending = false;
      settingsUI.refresh();

      const generation = imageGeneration;
      if (state.images.length !== previousTotal) {
        // 页数异常变化时先在后台准备当前页，再重建槽位，避免把正在看的图先清空。
        const rec = await ensureDecoded(state.cur);
        if (state.destroyed || seq !== sourceRefreshSeq || generation !== imageGeneration) return;
        if (rec) render();
        else {
          showHint(`已切换到线路 ${shunt}，当前页加载失败，请重试`);
          return;
        }
      } else {
        if (isPagedMode()) {
          const current = state.cur;
          ensureDecoded(current).then((rec) => {
            if (rec && !state.destroyed && seq === sourceRefreshSeq
                && generation === imageGeneration && state.cur === current && isPagedMode()) mountSlot(current);
          });
        }
        prefetchAround(state.cur);
      }
      showHint(`图片线路已切换为 ${shunt}`);
    } catch (e) {
      if (state.destroyed || seq !== sourceRefreshSeq || e.name === 'AbortError') return;
      sourceRefreshPending = false;
      // 设置值必须与仍在显示的实际线路一致，失败时安全回退。
      updateSetting({ shunt: activeImageShunt });
      applyReaderSettings();
      showHint(`线路切换失败：${e.message || '无法连接'}`);
    }
  }

  function isRaw(idx) {
    const img = state.images[idx];
    if (offline) {
      if (!img || img.decoded !== false) return true;
      return !needsScramble({
        photoId: Number(state.photoId),
        scrambleId: state.scrambleId,
        speed: state.speed,
        name: img.name || '',
      });
    }
    if (!img) return true;
    return !needsScramble({
      photoId: Number(state.photoId),
      scrambleId: state.scrambleId,
      speed: state.speed,
      name: img.name,
    });
  }

  function srcOf(idx) {
    return chapterImgSrc(state.images[idx].url);
  }

  async function getRawBlob(idx, generation, imageSignal) {
    assertImageActive(generation, imageSignal);
    if (state.raws.has(idx)) {
      const b = state.raws.get(idx);
      state.raws.delete(idx);
      state.raws.set(idx, b); // LRU touch
      return b;
    }
    let blob;
    if (offline) {
      const stored = await getOfflineImage(state.aid, state.photoId, state.images[idx]?.index ?? idx);
      blob = stored?.blob;
      if (!(blob instanceof Blob) || !blob.size) throw new Error(`离线图片 ${idx + 1} 缺失或损坏`);
    } else {
      assertImageActive(generation, imageSignal);
      blob = await fetchChapterImageBlob({
        directUrl: setting.imageDirect === 'off' ? '' : chapterImgDirectSrc(state.images[idx].url),
        proxyUrl: srcOf(idx),
        headers: { 'X-JMW-Data-Source': selectedDataSource() },
        priority: idx === state.cur ? 'high' : 'low',
        signal: imageSignal,
        label: `图片 ${idx + 1} `,
      });
    }
    assertImageActive(generation, imageSignal);
    cacheRaw(idx, blob);
    return blob;
  }

  function slotForPage(idx) {
    if (state.mode === 'scroll') return scrollSlots[idx];
    return pageSlot?.dataset.idx === String(idx) ? pageSlot : null;
  }

  function setSlotTranslating(idx, active) {
    const slot = slotForPage(idx);
    if (!slot) return;
    if (active) slot.dataset.translating = '1';
    else delete slot.dataset.translating;
  }

  function applyTranslatedBlob(idx, webpBlob, generation, sourceVersion) {
    if (!(webpBlob instanceof Blob) || !webpBlob.size || state.destroyed || signal.aborted
        || generation !== imageGeneration || sourceVersion !== imageSourceVersion
        || setting.readTranslationEnabled !== true) return false;
    const radius = Math.max(1, Math.min(12, Math.trunc(Number(setting.prefetchCount) || 3)));
    if (idx < state.cur - radius - 1 || idx > state.cur + radius + 1) return false;
    const prevRec = state.decoded.get(idx);
    if (!prevRec || prevRec.generation !== generation || prevRec.sourceVersion !== sourceVersion) return false;
    const preservedOrigUrl = prevRec.origUrl || prevRec.url;
    const url = URL.createObjectURL(webpBlob);
    const rec = readerDecodedRecord({ url, generation, sourceVersion, dims: state.dims.get(idx) });
    if (preservedOrigUrl) rec.origUrl = preservedOrigUrl;
    if (prevRec.url && prevRec.url !== preservedOrigUrl) {
      retireSingleUrl(prevRec.url);
    }
    activeTranslatedBlobs.set(idx, webpBlob);
    state.decoded.set(idx, rec);
    if (state.mode === 'scroll' || state.cur === idx) mountSlot(idx);
    return true;
  }

  function finishPageTranslation(task, outcome) {
    const { idx, generation, sourceVersion, imageSignal } = task;
    if (pageTranslationOwners.get(idx) !== task) return;
    pageTranslationOwners.delete(idx);
    if (state.destroyed || signal.aborted || imageSignal.aborted || decodedBaseBlobs.get(idx) !== task.blob
        || generation !== imageGeneration || sourceVersion !== imageSourceVersion) return;
    setSlotTranslating(idx, false);
    if (outcome.kind !== 'unchanged' && !(outcome.kind === 'ready'
        && applyTranslatedBlob(idx, outcome.blob, generation, sourceVersion))) return;
    translatedReadyPages.add(idx);
    maybeScheduleNeighborSeams(idx, generation, sourceVersion, imageSignal);
  }

  function waitForTranslationDelay(ms, imageSignal) {
    return new Promise((resolve) => {
      if (imageSignal.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        imageSignal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      imageSignal.addEventListener('abort', done, { once: true });
    });
  }

  function pollTranslationJob(jobId, generation, sourceVersion, imageSignal, initialDelayMs, isWanted, isForeground) {
    const skip = { kind: 'skip' };
    if (!/^[0-9a-f]{16,64}$/i.test(String(jobId))) return Promise.resolve(skip);
    const started = Date.now();
    // Accepted foreground pages can outlive the normal prefetch window on a busy worker.
    const withinBudget = () => {
      const age = Date.now() - started;
      return age < 15000 || (age < 60000 && isForeground());
    };
    const active = () => !state.destroyed && !signal.aborted && !imageSignal.aborted && isWanted()
      && generation === imageGeneration && sourceVersion === imageSourceVersion && setting.readTranslationEnabled === true;
    return (async () => {
      let delay = initialDelayMs;
      while (active() && withinBudget()) {
        const interval = Date.now() - started >= 15000 ? 2000 : Math.max(250, Math.min(2000, Number(delay) || 800));
        await waitForTranslationDelay(interval, imageSignal);
        if (!active() || !withinBudget()) break;
        const res = await fetch(`/api/translation/job?jobId=${encodeURIComponent(jobId)}&skipUnchanged=1`, {
          credentials: 'same-origin',
          headers: { 'X-JMW-Data-Source': selectedDataSource() },
          signal: imageSignal,
        });
        if (!active() || !withinBudget()) {
          try { await res.body?.cancel(); } catch (_) {}
          break;
        }
        if (res.status === 204) return { kind: 'unchanged' };
        if (res.status === 202) {
          const info = await res.json().catch(() => null);
          delay = info?.pollAfterMs || 900;
          continue;
        }
        const ct = String(res.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
        if (!res.ok || ct !== 'image/webp') {
          try { await res.body?.cancel(); } catch (_) {}
          break;
        }
        const blob = await res.blob();
        if (blob.size && active()) return { kind: 'ready', blob, seamRects: res.headers.get('x-translation-seam-rects') || '' };
        break;
      }
      return skip;
    })().catch(() => skip);
  }

  async function requestTranslationWithCacheProbe({
    blob, idx, generation, sourceVersion, imageSignal, seamSplitY = 0, isWanted = () => true, retrySha = undefined,
  }) {
    if (!(blob instanceof Blob) || !blob.size) return { kind: 'skip' };
    if (state.translationAvailable !== true || setting.readTranslationEnabled !== true) return { kind: 'skip' };
    const afterBusy = retrySha !== undefined;
    const stillCurrent = () => isWanted() && !seamSplitY && state.cur === idx && !state.destroyed
      && !signal.aborted && !imageSignal.aborted && setting.readTranslationEnabled === true
      && generation === imageGeneration && sourceVersion === imageSourceVersion
      && decodedBaseBlobs.get(idx) === blob && !translatedReadyPages.has(idx);
    const sha = afterBusy ? retrySha : await blobSha256Hex(blob);
    assertImageActive(generation, imageSignal);
    if (!isWanted()) return { kind: 'skip' };

    if (sha) {
      const cacheQuery = new URLSearchParams({
        sourceSha256: sha,
        targetLang: 'zh-CN',
        pipeline: 'fast',
        skipUnchanged: '1',
        v: TRANSLATION_CACHE_TAG,
      });
      if (seamSplitY > 0) cacheQuery.set('seamSplitY', String(seamSplitY));
      try {
        const probe = await fetch(`/api/translation/cache?${cacheQuery.toString()}`, {
          method: 'GET',
          credentials: 'same-origin',
          headers: { 'X-JMW-Data-Source': selectedDataSource() },
          signal: imageSignal,
        });
        assertImageActive(generation, imageSignal);
        if (!isWanted() || (afterBusy && !stillCurrent())) {
          try { await probe.body?.cancel(); } catch (_) {}
          return { kind: 'skip' };
        }
        if (probe.status === 204) return { kind: 'unchanged' };
        if (probe.status === 401) {
          // The upload uses the same access cookie as this probe.
          try { await probe.body?.cancel(); } catch (_) {}
          return { kind: 'skip' };
        }
        if (probe.status === 202) {
          const queued = await probe.json().catch(() => null);
          if (queued?.jobId) {
            return { kind: 'queued', result: pollTranslationJob(queued.jobId, generation, sourceVersion, imageSignal, queued.pollAfterMs || 700, isWanted, stillCurrent) };
          }
        } else if (probe.ok) {
          const ct = String(probe.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
          if (ct === 'image/webp') {
            const seamRects = probe.headers.get('x-translation-seam-rects') || '';
            const hitBlob = await probe.blob();
            assertImageActive(generation, imageSignal);
            if (hitBlob.size) return { kind: 'ready', blob: hitBlob, seamRects };
          } else {
            await probe.arrayBuffer().catch(() => {});
          }
        } else if (probe.status !== 404) {
          await probe.arrayBuffer().catch(() => {});
        }
        if (afterBusy && probe.status !== 404) return { kind: 'skip' };
      } catch (err) {
        if (err?.name === 'AbortError' || imageSignal.aborted) throw err;
        if (afterBusy) return { kind: 'skip' };
      }
    }

    if (!isWanted() || (afterBusy && !stillCurrent())) return { kind: 'skip' };
    const query = new URLSearchParams({
      aid: String(state.aid || ''),
      photoId: String(state.photoId || ''),
      pageIndex: String(idx),
      targetLang: 'zh-CN',
      pipeline: 'fast',
      skipUnchanged: '1',
      waitMs: idx === state.cur ? '1400' : '1800',
    });
    if (sha) query.set('sourceSha256', sha);
    if (seamSplitY > 0) query.set('seamSplitY', String(seamSplitY));
    try {
      const response = await fetch(`/api/translation/page?${query.toString()}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': String(blob.type || 'image/webp').split(';', 1)[0] || 'image/webp',
          'X-JMW-Data-Source': selectedDataSource(),
        },
        body: blob,
        signal: imageSignal,
      });
      assertImageActive(generation, imageSignal);
      if (response.status === 204) return { kind: 'unchanged' };
      if (response.status === 202) {
        const queued = await response.json().catch(() => null);
        if (queued?.jobId) {
          return { kind: 'queued', result: pollTranslationJob(queued.jobId, generation, sourceVersion, imageSignal, queued.pollAfterMs || 800, isWanted, stillCurrent) };
        }
        return { kind: 'skip' };
      }
      // Only repeat an explicitly refused foreground job, never an ambiguous timeout.
      if (response.status === 429 && !afterBusy && stillCurrent()) {
        const sec = String(response.headers.get('Retry-After') || '').trim();
        const info = await response.json().catch(() => null);
        const delay = Math.max(500, Number(sec) * 1000, Number(info?.retryAfterMs ?? 0));
        if (/^\d+$/.test(sec) && info?.error === 'translation_queue_full'
            && Number.isFinite(delay) && delay <= 5000 && stillCurrent()) {
          await waitForTranslationDelay(delay + Math.floor(Math.random() * 250), imageSignal);
          if (stillCurrent()) {
            // Another reader or a warmup may already have completed our page.
            return requestTranslationWithCacheProbe({
              blob, idx, generation, sourceVersion, imageSignal, isWanted, retrySha: sha || '',
            });
          }
        }
        return { kind: 'skip' };
      }
      if (!response.ok) {
        await response.arrayBuffer().catch(() => {});
        return { kind: 'skip' };
      }
      const contentType = String(response.headers.get('content-type') || '')
        .split(';', 1)[0].trim().toLowerCase();
      if (contentType !== 'image/webp') {
        await response.arrayBuffer().catch(() => {});
        return { kind: 'skip' };
      }
      const seamRects = response.headers.get('x-translation-seam-rects') || '';
      const translated = await response.blob();
      assertImageActive(generation, imageSignal);
      return translated.size ? { kind: 'ready', blob: translated, seamRects } : { kind: 'skip' };
    } catch (error) {
      if (error?.name === 'AbortError' || imageSignal.aborted) throw error;
      return { kind: 'skip' };
    }
  }

  function makeScratchCanvas(w, hgt) {
    if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, hgt);
    const c = document.createElement('canvas');
    c.width = w;
    c.height = hgt;
    return c;
  }

  async function scratchCanvasToWebp(canvas) {
    if (typeof canvas.convertToBlob === 'function') {
      return canvas.convertToBlob({ type: 'image/webp', quality: 0.92 });
    }
    return new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('WebP 编码失败'))), 'image/webp', 0.92);
    });
  }

  function maybeScheduleNeighborSeams(idx, generation, sourceVersion, imageSignal) {
    if (offline || typeof createImageBitmap !== 'function'
        || state.translationAvailable !== true || setting.readTranslationEnabled !== true) return;
    for (const topIdx of [idx - 1, idx]) {
      const botIdx = topIdx + 1;
      if (topIdx < 0 || botIdx >= state.images.length) continue;
      if (completedSeams.has(topIdx)) continue;
      if (!translatedReadyPages.has(topIdx) || !translatedReadyPages.has(botIdx)) continue;
      const topDims = state.dims.get(topIdx);
      const botDims = state.dims.get(botIdx);
      if (!topDims || !botDims || topDims.width !== botDims.width) continue;
      if (topDims.width < 320 || topDims.width > 1800 || topDims.height < 160 || botDims.height < 160 || topDims.height > 2800) continue;
      if (!decodedBaseBlobs.has(topIdx) || !decodedBaseBlobs.has(botIdx)) continue;
      completedSeams.add(topIdx);
      void healWebtoonSeam(topIdx, generation, sourceVersion, imageSignal);
    }
  }

  async function patchPageWithSeamRects(activeBlob, seamBmp, rects, splitY, isTopPage, pageHeight) {
    if (!(activeBlob instanceof Blob)) return null;
    const relevant = rects.filter((r) => (isTopPage ? r.y0 < splitY : r.y1 > splitY));
    if (!relevant.length) return null;
    const pageBmp = await createImageBitmap(activeBlob);
    try {
      const canvas = makeScratchCanvas(pageBmp.width, pageBmp.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(pageBmp, 0, 0);
      for (const r of relevant) {
        if (isTopPage) {
          const sy0 = r.y0;
          const sy1 = Math.min(splitY, r.y1);
          const sh = sy1 - sy0;
          if (sh <= 0) continue;
          const dy0 = (pageHeight - splitY) + sy0;
          ctx.drawImage(seamBmp, r.x0, sy0, r.x1 - r.x0, sh, r.x0, dy0, r.x1 - r.x0, sh);
        } else {
          const sy0 = Math.max(splitY, r.y0);
          const sy1 = r.y1;
          const sh = sy1 - sy0;
          if (sh <= 0) continue;
          const dy0 = sy0 - splitY;
          ctx.drawImage(seamBmp, r.x0, sy0, r.x1 - r.x0, sh, r.x0, dy0, r.x1 - r.x0, sh);
        }
      }
      try {
        return await scratchCanvasToWebp(canvas);
      } finally {
        try { canvas.width = 1; canvas.height = 1; } catch (_) {}
      }
    } finally {
      if (typeof pageBmp.close === 'function') pageBmp.close();
    }
  }

  async function healWebtoonSeam(topIdx, generation, sourceVersion, imageSignal) {
    const botIdx = topIdx + 1;
    const topBase = decodedBaseBlobs.get(topIdx);
    const botBase = decodedBaseBlobs.get(botIdx);
    const topDims = state.dims.get(topIdx);
    const botDims = state.dims.get(botIdx);
    if (!topBase || !botBase || !topDims || !botDims || topDims.width !== botDims.width) return;
    const w = topDims.width;
    const topHalf = Math.min(96, Math.floor(topDims.height / 2));
    const botHalf = Math.min(96, Math.floor(botDims.height / 2));
    const totalH = topHalf + botHalf;
    let seamBlob = null;
    let canvas;
    try {
      canvas = makeScratchCanvas(w, totalH);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;
      // Decode one page at a time. Crop after orientation is applied: the blob crop
      // overload can use pre-rotation coordinates on EXIF-rotated images.
      const drawEdge = async (blob, sy, height, dy) => {
        assertImageActive(generation, imageSignal);
        const page = await createImageBitmap(blob);
        try {
          assertImageActive(generation, imageSignal);
          ctx.drawImage(page, 0, sy, w, height, 0, dy, w, height);
        } finally {
          page.close();
        }
      };
      await drawEdge(topBase, topDims.height - topHalf, topHalf, 0);
      await drawEdge(botBase, 0, botHalf, topHalf);
      const bandTop = Math.max(0, topHalf - 8);
      const bandRows = Math.min(16, totalH - bandTop);
      const bandData = ctx.getImageData(0, bandTop, w, bandRows);
      if (!seamBandHasInkContrast(bandData.data, w, bandRows)) return;
      seamBlob = await scratchCanvasToWebp(canvas);
    } catch (_) {
      return;
    } finally {
      if (canvas) { canvas.width = 1; canvas.height = 1; }
    }
    if (!seamBlob || !seamBlob.size) return;

    const applySeamResult = async (resultBlob, seamRectsHeader) => {
      if (!(resultBlob instanceof Blob) || !resultBlob.size || state.destroyed || imageSignal.aborted
          || generation !== imageGeneration || sourceVersion !== imageSourceVersion) return;
      const rects = parseSeamRectsHeader(seamRectsHeader, w, totalH);
      if (!rects.length) return; // Never restore a whole untranslated strip over page edits.
      let seamBmp = null;
      try {
        seamBmp = await createImageBitmap(resultBlob);
        if (seamBmp.width !== w || seamBmp.height !== totalH) return;
        assertImageActive(generation, imageSignal);
        const patch = (idx, original, isTop, height) => queueSeamPatch(idx,
          () => !state.destroyed && !imageSignal.aborted && setting.readTranslationEnabled === true
            && generation === imageGeneration && sourceVersion === imageSourceVersion
            && decodedBaseBlobs.get(idx) === original ? activeTranslatedBlobs.get(idx) || original : null,
          (base) => patchPageWithSeamRects(base, seamBmp, rects, topHalf, isTop, height),
          (patched) => applyTranslatedBlob(idx, patched, generation, sourceVersion));
        // Both renders borrow seamBmp; a failed sibling must not close it early.
        await Promise.allSettled([
          patch(topIdx, topBase, true, topDims.height),
          patch(botIdx, botBase, false, botDims.height),
        ]);
      } catch (_) {
      } finally {
        try { seamBmp?.close?.(); } catch (_) {}
      }
    };

    try {
      let outcome = await requestTranslationWithCacheProbe({
        blob: seamBlob,
        idx: topIdx,
        generation,
        sourceVersion,
        imageSignal,
        seamSplitY: topHalf,
        isWanted: () => decodedBaseBlobs.get(topIdx) === topBase && decodedBaseBlobs.get(botIdx) === botBase,
      });
      if (outcome.kind === 'queued') outcome = await outcome.result;
      if (outcome.kind === 'ready' && outcome.blob) {
        await applySeamResult(outcome.blob, outcome.seamRects || '');
      }
    } catch (_) {}
  }

  function enqueuePageTranslation(idx, baseBlob, generation, sourceVersion, imageSignal, deferPump = false) {
    if (offline || state.translationAvailable !== true || setting.readTranslationEnabled !== true) return;
    if (!(baseBlob instanceof Blob) || !baseBlob.size) return;
    if (translatedReadyPages.has(idx)) return;
    const owner = pageTranslationOwners.get(idx);
    if (owner?.blob === baseBlob && owner.generation === generation && owner.sourceVersion === sourceVersion) return;
    const task = { idx, blob: baseBlob, generation, sourceVersion, imageSignal };
    pageTranslationOwners.set(idx, task);
    setSlotTranslating(idx, true);
    pendingTranslationTasks.set(idx, task);
    if (!deferPump) pumpTranslationQueue();
  }

  function pickNextTranslationTask() {
    const radius = Math.max(1, Math.min(12, Math.trunc(Number(setting.prefetchCount) || 3)));
    let bestIdx = null;
    let bestScore = Infinity;
    for (const [idx, task] of pendingTranslationTasks) {
      if (task.generation !== imageGeneration || task.sourceVersion !== imageSourceVersion
          || task.imageSignal.aborted || !state.decoded.has(idx)
          || idx < state.cur - radius - 1 || idx > state.cur + radius + 1) {
        pendingTranslationTasks.delete(idx);
        finishPageTranslation(task, { kind: 'skip' });
        continue;
      }
      const dist = Math.abs(idx - state.cur) * 2 + (idx < state.cur ? 1 : 0);
      if (dist < bestScore) {
        bestScore = dist;
        bestIdx = idx;
      }
    }
    if (bestIdx === null) return null;
    const chosen = pendingTranslationTasks.get(bestIdx);
    pendingTranslationTasks.delete(bestIdx);
    return chosen;
  }

  function pumpTranslationQueue() {
    if (state.destroyed || signal.aborted) return;
    while (activeTranslations < MAX_TRANSLATION_CONCURRENCY && pendingTranslationTasks.size > 0) {
      const task = pickNextTranslationTask();
      if (!task) break;
      activeTranslations++;
      (async () => {
        try {
          const outcome = await requestTranslationWithCacheProbe({
            blob: task.blob,
            idx: task.idx,
            generation: task.generation,
            sourceVersion: task.sourceVersion,
            imageSignal: task.imageSignal,
            isWanted: () => pageTranslationOwners.get(task.idx) === task,
          });
          if (outcome.kind === 'queued') {
            // Polling an accepted job does not occupy an upload slot.
            void outcome.result.then(result => finishPageTranslation(task, result)).catch(() => {});
          } else {
            finishPageTranslation(task, outcome);
          }
        } catch (_) {
          finishPageTranslation(task, { kind: 'skip' });
        } finally {
          activeTranslations = Math.max(0, activeTranslations - 1);
          pumpTranslationQueue();
        }
      })();
    }
  }

  /** 同一页的并发请求共享同一个解码 Promise；完成后从队列移除 */
  function ensureDecoded(idx) {
    if (state.destroyed || signal.aborted) return Promise.resolve(null);
    // 翻页模式先等当前页，再进入 prefetchAround；不能等当前页解码完才取消旧请求。
    if (idx === state.cur) {
      const n = prefetchRadius();
      decodeQueue.retain(idx - n, idx + n);
    }
    const cached = state.decoded.get(idx);
    if (cached && cached.generation === imageGeneration && cached.sourceVersion === imageSourceVersion) {
      return Promise.resolve(cached);
    }
    const generation = imageGeneration;
    const sourceVersion = imageSourceVersion;
    const pipelineSignal = imageController.signal;
    return decodeQueue.run(idx, (taskSignal) => doDecode(idx, generation, sourceVersion, taskSignal, pipelineSignal));
  }

  function retireSingleUrl(objectUrl) {
    if (!objectUrl) return;
    let mounted = false;
    pages.querySelectorAll('.slot[data-object-url]').forEach((slot) => {
      if (slot.dataset.objectUrl === objectUrl) mounted = true;
    });
    if (mounted) retiredObjectUrls.add(objectUrl);
    else URL.revokeObjectURL(objectUrl);
  }

  function retireDecoded(rec) {
    if (!rec) return;
    if (rec.url) retireSingleUrl(rec.url);
    if (rec.origUrl && rec.origUrl !== rec.url) retireSingleUrl(rec.origUrl);
  }

  async function doDecode(idx, generation, sourceVersion, imageSignal, pipelineSignal) {
    try {
      assertImageActive(generation, imageSignal);
      const img = state.images[idx];
      // 原图统一走 raws LRU：解扰页重看时也能复用已下载的 blob
      const blob = await getRawBlob(idx, generation, imageSignal);
      assertImageActive(generation, imageSignal);
      let displayBlob = blob;
      if (!isRaw(idx)) {
        const decoded = await decodeFromBlob(
          blob,
          Number(state.photoId),
          img.page,
          {
            memoryOptimized: setting.readMemoryOptEnabled === true,
            signal: imageSignal,
          },
        );
        assertImageActive(generation, imageSignal);
        displayBlob = decoded.blob;
        state.dims.set(idx, { width: decoded.width, height: decoded.height });
      }
      assertImageActive(generation, imageSignal);
      // 原图/解扰结果 0ms 立即创建 ObjectURL 上屏并释放解码槽位；翻译在后台异步完成后无感热替换。
      let displayUrl;
      if (displayBlob === blob) {
        const url = URL.createObjectURL(blob);
        displayUrl = url;
      } else {
        displayUrl = URL.createObjectURL(displayBlob);
      }
      const url = displayUrl;
      const rec = readerDecodedRecord({
        url, generation, sourceVersion, dims: state.dims.get(idx),
      });
      retireDecoded(state.decoded.get(idx));
      state.decoded.set(idx, rec);
      decodedBaseBlobs.set(idx, displayBlob);
      // 翻译可能晚于槽位释放，仍由整条图片流水线的生命周期控制。
      enqueuePageTranslation(idx, displayBlob, generation, sourceVersion, pipelineSignal);
      // 原图不为获取尺寸而预先完整解码；由最终挂载的 <img> 在 onload 后回填。
      // raws LRU 重用时保留先前已验证的尺寸，避免占位比例再次跳动。
      return rec;
    } catch (e) {
      if (!state.destroyed && !signal.aborted && !imageSignal.aborted
          && generation === imageGeneration && e.name !== 'AbortError') markError(idx, e.message);
      return null;
    }
  }

  function decodeConcurrency() {
    return recommendedDecodeConcurrency({
      deviceMemory,
      memoryOptimized: setting.readMemoryOptEnabled === true,
      configured: setting.readDecodeConcurrency,
    });
  }

  function markError(idx, msg) {
    if (state.destroyed) return;
    const slot = slotForPage(idx);
    if (!slot) return;
    const ph = slot.querySelector('.ph');
    const retry = offline ? h('button', {
      class: 'btn', style: 'font-size:12px;padding:5px 14px',
      onclick: async (event) => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
          // 仅清除已经由 <img> 证明损坏的这一页；随后章节任务会按缺页断点修复。
          await deleteOfflineImage(state.aid, state.photoId, state.images[idx]?.index ?? idx);
          const { queueChapterDownload } = await import('./downloads.js');
          await queueChapterDownload(state.aid, state.photoId, { shunt: setting.shunt, concurrency: 3 });
          location.hash = '#/downloads';
        } catch (error) {
          button.disabled = false;
          showHint(error.message || '无法创建修复任务');
        }
      },
    }, '重新下载本章') : h('button', {
      class: 'btn', style: 'font-size:12px;padding:5px 14px',
      onclick: () => {
        const currentSlot = slotForPage(idx);
        if (!currentSlot || state.destroyed) return;
        dropRaw(idx); // 解码失败时不要反复复用同一份损坏缓存。
        currentSlot.dataset.mounted = '0';
        currentSlot.replaceChildren(placeholderFor(idx));
        ensureDecoded(idx).then((rec) => { if (rec) mountSlot(idx); });
      },
    }, '重试');
    if (ph) ph.replaceChildren(
      h('div', { style: 'text-align:center;padding:30px 10px;color:#889' },
        h('div', null, `第 ${idx + 1} 页加载失败`),
        h('div', { style: 'font-size:11px;margin:4px 0 8px' }, msg || ''),
        retry,
      ));
  }

  function captureScrollAnchor() {
    if (state.mode !== 'scroll' || !pages.isConnected) return null;
    const pageRect = pages.getBoundingClientRect();
    // 以实际进入视口的第一张图作为锚点，而不是依赖 scroll handler
    // 异步更新的 state.cur；这样邻页加载时也能稳定保持用户当前视线。
    const i = lowerBoundSlot(scrollSlots, (slot) => slot.getBoundingClientRect().bottom <= pageRect.top + 1);
    const anchor = scrollSlots[i];
    if (!anchor) return null;
    const top = anchor.getBoundingClientRect().top;
    return top < pageRect.bottom ? { anchor, top } : null;
  }

  function restoreScrollAnchor(snapshot) {
    if (!snapshot || state.mode !== 'scroll' || !snapshot.anchor.isConnected) return;
    const nextTop = snapshot.anchor.getBoundingClientRect().top;
    const delta = nextTop - snapshot.top;
    if (Math.abs(delta) > 0.5) pages.scrollTop += delta;
  }

  function clearReservedHeight(slot) {
    if (!slot) return;
    delete slot.dataset.reservedHeight;
    slot.style.removeProperty('min-height');
  }

  function mountSlot(idx) {
    const slot = slotForPage(idx);
    if (!slot || state.destroyed) return;
    const rec = state.decoded.get(idx);
    if (!rec || rec.generation !== imageGeneration || rec.sourceVersion !== imageSourceVersion) return;
    const targetObjectUrl = activeUrlForRecord(rec);
    if (slot.dataset.mounted === '1' && slot.dataset.generation === String(rec.generation)
        && slot.dataset.objectUrl === targetObjectUrl) return;
    const previousObjectUrl = slot.dataset.objectUrl || '';
    if (pageTranslationOwners.has(idx)) slot.dataset.translating = '1';
    // 已挂载同代次图片收到后台译图或接缝修补更新时，直接原地切换 img.src，零白屏闪烁且不丢失翻页缩放态。
    if (slot.dataset.mounted === '1' && slot.dataset.generation === String(rec.generation)) {
      const existingImg = slot.querySelector('img');
      if (existingImg) {
        const swapAnchor = captureScrollAnchor();
        slot.dataset.objectUrl = targetObjectUrl;
        existingImg.onload = () => {
          backfillReaderImageDimensions({
            image: existingImg, slot, index: idx, record: rec, state,
            generation: imageGeneration, sourceVersion: imageSourceVersion,
          });
          if (translatedReadyPages.has(idx)) {
            maybeScheduleNeighborSeams(idx, rec.generation, rec.sourceVersion, imageController.signal);
          }
          if (previousObjectUrl && !matchesRecordUrl(previousObjectUrl, rec) && retiredObjectUrls.delete(previousObjectUrl)) {
            URL.revokeObjectURL(previousObjectUrl);
          }
          restoreScrollAnchor(swapAnchor);
        };
        existingImg.onerror = () => {
          if (state.destroyed || !slot.isConnected || slot.dataset.idx !== String(idx)
              || state.decoded.get(idx) !== rec) return;
          if (rec.origUrl && rec.url !== rec.origUrl) {
            retireSingleUrl(rec.url);
            rec.url = rec.origUrl;
            slot.dataset.objectUrl = rec.origUrl;
            existingImg.src = rec.origUrl;
            return;
          }
          URL.revokeObjectURL(rec.url);
          state.decoded.delete(idx);
          dropRaw(idx);
          state.dims.delete(idx);
          slot.dataset.mounted = '0';
          delete slot.dataset.generation;
          delete slot.dataset.objectUrl;
          clearReservedHeight(slot);
          slot.replaceChildren(placeholderFor(idx));
          markError(idx, '图片数据损坏或浏览器无法解码');
        };
        existingImg.src = targetObjectUrl;
        return;
      }
    }
    const scrollAnchor = captureScrollAnchor();
    // 保留占位高度直到最终 <img> onload，避免图片请求期间槽位塌陷导致滚动位置跳动。
    if (state.mode === 'scroll' && slot.offsetHeight > 0) {
      slot.style.minHeight = `${slot.offsetHeight}px`;
      slot.dataset.reservedHeight = '1';
    }
    slot.dataset.mounted = '1';
    slot.dataset.generation = String(rec.generation);
    slot.dataset.objectUrl = targetObjectUrl;
    const knownWidth = Number(rec.width || state.dims.get(idx)?.width);
    const knownHeight = Number(rec.height || state.dims.get(idx)?.height);
    const image = h('img', {
      src: targetObjectUrl, alt: `第${idx + 1}页`, draggable: 'false',
      ...(Number.isFinite(knownWidth) && knownWidth > 0 && Number.isFinite(knownHeight) && knownHeight > 0
        ? { width: String(knownWidth), height: String(knownHeight) }
        : {}),
      onload: () => {
        if (idx === state.cur) scheduleNextChapter();
        const beforeResize = captureScrollAnchor();
        backfillReaderImageDimensions({
          image, slot, index: idx, record: rec, state,
          generation: imageGeneration, sourceVersion: imageSourceVersion,
        });
        if (slot.dataset.reservedHeight === '1') {
          clearReservedHeight(slot);
          restoreScrollAnchor(beforeResize || scrollAnchor);
        }
        if (translatedReadyPages.has(idx)) {
          maybeScheduleNeighborSeams(idx, rec.generation, rec.sourceVersion, imageController.signal);
        }
      },
      onerror: () => {
        // Blob 的 MIME 可能看似图片但内容已损坏；此时 <img> 才是最终校验点。
        // 只处理仍属于当前槽位的记录，避免快速翻页后的迟到 error 污染新页。
        if (state.destroyed || !slot.isConnected || slot.dataset.idx !== String(idx)
            || state.decoded.get(idx) !== rec) return;
        URL.revokeObjectURL(rec.url);
        state.decoded.delete(idx);
        dropRaw(idx);
        state.dims.delete(idx);
        slot.dataset.mounted = '0';
        delete slot.dataset.generation;
        delete slot.dataset.objectUrl;
        clearReservedHeight(slot);
        slot.replaceChildren(placeholderFor(idx));
        markError(idx, '图片数据损坏或浏览器无法解码');
      },
    });
    if (isPagedMode()) {
      const media = h('div', { class: 'r-page-media' }, image);
      slot.replaceChildren(h('div', { class: 'page-num' }, `${idx + 1}`), media);
      applyZoomTransform();
    } else {
      slot.replaceChildren(h('div', { class: 'page-num' }, `${idx + 1}`), image);
    }
    restoreScrollAnchor(scrollAnchor);
    if (previousObjectUrl && !matchesRecordUrl(previousObjectUrl, rec) && retiredObjectUrls.delete(previousObjectUrl)) {
      URL.revokeObjectURL(previousObjectUrl);
    }
  }

  function updateIndicator() {
    scheduleNextChapter();
    indicator.textContent = state.images.length ? `${state.cur + 1} / ${state.images.length}` : '…';
    const leftDelta = isRtlMode() ? 1 : -1;
    const rightDelta = -leftDelta;
    const canMove = (delta) => {
      const target = state.cur + delta;
      if (target >= 0 && target < state.images.length) return true;
      return delta < 0 ? state.curChapterIdx > 0 : state.curChapterIdx < state.chapters.length - 1;
    };
    prevBtn.disabled = !canMove(leftDelta);
    nextBtn.disabled = !canMove(rightDelta);
    prevBtn.title = leftDelta < 0 ? '上一页' : '下一页';
    nextBtn.title = rightDelta < 0 ? '上一页' : '下一页';
    prevBtn.setAttribute('aria-label', prevBtn.title);
    nextBtn.setAttribute('aria-label', nextBtn.title);
    settingsUI.refresh();
  }

  // 只在最后两页、进度已过八成且当前图已就绪时预热一次下一章清单。
  // 短暂停留、快速拖动及退出不抢占请求；不请求下一章图片，也不写入阅读记录。
  function scheduleNextChapter() {
    if (offline || state.destroyed || nextChapterWarmed) return;
    const next = state.chapters[state.curChapterIdx + 1];
    const total = state.images.length;
    if (total < 3 || state.cur + 2 < total || state.cur + 1 < total * .8
        || !state.decoded.has(state.cur) || state.curChapterIdx < 0 || !/^\d+$/.test(next?.id)) {
      clearTimeout(nextChapterTimer);
      nextChapterTimer = null;
      return;
    }
    if (nextChapterTimer) return;
    nextChapterTimer = setTimeout(() => {
      nextChapterTimer = null;
      if (state.destroyed || signal.aborted || !state.decoded.has(state.cur)
          || state.chapters[state.curChapterIdx + 1] !== next) return;
      nextChapterWarmed = true;
      api.prefetchChapter(next.id, activeImageShunt, signal, { next: true }).catch(() => {});
    }, 900);
  }

  function setProgress(value) {
    const percent = Math.max(0, Math.min(100, Number(value) || 0));
    progress.style.width = `${percent.toFixed(2)}%`;
    progress.setAttribute('aria-valuenow', String(Math.round(percent)));
    pulseProgress();
  }

  function showHint(msg) {
    if (state.destroyed) return;
    if (hintTimer) clearTimeout(hintTimer);
    hint.textContent = msg;
    hint.classList.add('show');
    hintTimer = setTimeout(() => {
      hintTimer = null;
      if (!state.destroyed) hint.classList.remove('show');
    }, 2200);
  }

  function prefetchRadius() {
    return Math.max(1, Math.min(12, Math.trunc(Number(setting.prefetchCount) || 3)));
  }

  function prefetchAround(idx) {
    if (state.destroyed || signal.aborted) return;
    const n = prefetchRadius();
    const start = Math.max(0, idx - n);
    const end = Math.min(state.images.length - 1, idx + n);
    const order = readerPrefetchOrder(idx, state.images.length, n);
    const generation = imageGeneration;
    const sourceVersion = imageSourceVersion;
    const sequence = ++prefetchSequence;
    const isActive = () => !state.destroyed && !signal.aborted && sequence === prefetchSequence
      && generation === imageGeneration && sourceVersion === imageSourceVersion && state.cur === idx;
    scheduleReaderPrefetch(order, ensureDecoded, (i) => {
      if (state.mode === 'scroll') mountSlot(i);
    }, isActive, evictLatePrefetchResult).then(() => {
      if (isActive()) warmTranslationAhead(idx, n, generation, imageController.signal);
    });
    // decoded/展示缓存严格限制在窗口内；raws 仍是独立的已下载 Blob LRU，
    // 用于回看时避免重复网络请求，不会占用图片解码与 DOM 展示缓存。
    for (const [k, v] of state.decoded) {
      if (k < start || k > end) evictDecoded(k, v);
    }
  }

  function warmTranslationAhead(idx, radius, generation, imageSignal) {
    if (offline || state.translationAvailable !== true || setting.readTranslationEnabled !== true) return;
    const targets = [idx + radius + 1, idx + radius + 2].filter(
      (i) => i >= 0 && i < state.images.length && !warmedTranslationPages.has(i) && !warmingTranslationPages.has(i),
    );
    targets.forEach((targetIdx) => {
      const owner = {};
      warmingTranslationPages.set(targetIdx, owner);
      const stillAhead = () => !state.destroyed && !imageSignal.aborted && generation === imageGeneration
        && warmingTranslationPages.get(targetIdx) === owner && setting.readTranslationEnabled === true
        && targetIdx > state.cur + radius && targetIdx <= state.cur + radius + 2;
      (async () => {
        try {
          const raw = await getRawBlob(targetIdx, generation, imageSignal);
          if (!stillAhead()) return;
          let payloadBlob = raw;
          if (!isRaw(targetIdx)) {
            const dec = await decodeFromBlob(raw, Number(state.photoId), state.images[targetIdx].page, {
              memoryOptimized: setting.readMemoryOptEnabled === true,
              signal: imageSignal,
            });
            payloadBlob = dec.blob;
          }
          if (!stillAhead()) return;
          const sha = await blobSha256Hex(payloadBlob);
          if (!stillAhead()) return;
          if (!sha) {
            // No cache proof (e.g. HTTP without WebCrypto): leave uploading to the foreground path.
            warmedTranslationPages.add(targetIdx);
            return;
          }
          const cq = new URLSearchParams({
            sourceSha256: sha, targetLang: 'zh-CN', pipeline: 'fast', statusOnly: '1', v: TRANSLATION_CACHE_TAG,
          });
          const probe = await fetch(`/api/translation/cache?${cq.toString()}`, {
            method: 'GET',
            credentials: 'same-origin',
            headers: { 'X-JMW-Data-Source': selectedDataSource() },
            signal: imageSignal,
          });
          await probe.body?.cancel().catch(() => {});
          // Only a confirmed miss warrants uploading a page speculatively.
          if (!stillAhead()) return;
          if (probe.status !== 404) {
            // Best effort: do not keep probing busy/unavailable services while scrolling.
            warmedTranslationPages.add(targetIdx);
            return;
          }
          const q = new URLSearchParams({
            aid: String(state.aid || ''),
            photoId: String(state.photoId || ''),
            pageIndex: String(targetIdx),
            targetLang: 'zh-CN',
            pipeline: 'fast',
            waitMs: '0',
            statusOnly: '1',
          });
          q.set('sourceSha256', sha);
          const r = await fetch(`/api/translation/page?${q.toString()}`, {
            method: 'POST',
            headers: {
              'Content-Type': String(payloadBlob.type || 'image/webp').split(';', 1)[0] || 'image/webp',
              'X-JMW-Data-Source': selectedDataSource(),
            },
            body: payloadBlob,
            signal: imageSignal,
          });
          await r.body?.cancel().catch(() => {});
          if (stillAhead()) warmedTranslationPages.add(targetIdx);
        } catch (_) {
          // A later visit can retry. Never release a newer generation's attempt.
        } finally {
          if (warmingTranslationPages.get(targetIdx) === owner) warmingTranslationPages.delete(targetIdx);
        }
      })();
    });
  }

  function evictDecoded(idx, rec) {
    if (!rec || state.decoded.get(idx) !== rec) return;
    retiredObjectUrls.delete(rec.url);
    URL.revokeObjectURL(rec.url);
    if (rec.origUrl && rec.origUrl !== rec.url) {
      retiredObjectUrls.delete(rec.origUrl);
      URL.revokeObjectURL(rec.origUrl);
    }
    state.decoded.delete(idx);
    pageTranslationOwners.delete(idx);
    pendingTranslationTasks.delete(idx);
    decodedBaseBlobs.delete(idx);
    activeTranslatedBlobs.delete(idx);
    translatedReadyPages.delete(idx);
    completedSeams.delete(idx);
    completedSeams.delete(idx - 1);
    const slot = slotForPage(idx);
    if (slot) delete slot.dataset.translating;
    if (matchesRecordUrl(slot?.dataset.objectUrl, rec)) {
      slot.dataset.mounted = '0';
      delete slot.dataset.generation;
      delete slot.dataset.objectUrl;
      clearReservedHeight(slot);
      slot.replaceChildren(placeholderFor(idx));
    }
  }

  function evictLatePrefetchResult(idx, rec) {
    // 取消和完成可能同时发生；仅回收窗口外的旧结果，仍在窗口内的可继续复用。
    const radius = prefetchRadius();
    if (idx < state.cur - radius || idx > state.cur + radius) evictDecoded(idx, rec);
  }

  function placeholderFor(idx) {
    const dims = state.dims.get(idx);
    const ratio = dims && dims.width ? `${dims.width} / ${dims.height}` : '3 / 4.3';
    return h('div', { class: 'ph', style: `aspect-ratio:${ratio}` },
      h('div', { style: 'display:flex;flex-direction:column;gap:8px;align-items:center' },
        h('div', { class: 'spinner-sm' }), `${idx + 1}`));
  }

  /* ---------- 滚动模式 ---------- */

  function disconnectScrollObserver() {
    if (scrollObserver) scrollObserver.disconnect();
    scrollObserver = null;
    scrollSlots = [];
  }

  function renderScroll() {
    if (state.destroyed) return;
    clearPageInteractions();
    pageSlot = null;
    setProgress(0);
    container.classList.remove('paged', 'fit-width');
    flushRetiredObjectUrls();
    disconnectScrollObserver();
    scrollSlots = state.images.map((_, i) => {
      const slot = h('div', { class: 'slot', dataset: { idx: String(i), mounted: '0' } });
      slot.append(placeholderFor(i));
      return slot;
    });
    pages.replaceChildren(...scrollSlots);
    // 统一通过 mountSlot 创建图片，确保从翻页模式切回滚动时，缓存 Blob
    // 仍带有损坏检测和可重试错误态，而不是留下永久破图。
    for (const index of state.decoded.keys()) mountSlot(index);

    scrollObserver = typeof IntersectionObserver === 'function' ? new IntersectionObserver((entries) => {
      if (state.destroyed || state.mode !== 'scroll') return;
      const current = state.cur;
      const observed = filterReaderPrefetchWindow(entries.filter((entry) => entry.isIntersecting)
        .map((entry) => Number(entry.target.dataset.idx))
        .filter((index) => Number.isInteger(index)), current, state.images.length, setting.prefetchCount);
      if (!observed.length) return;
      const generation = imageGeneration;
      const sourceVersion = imageSourceVersion;
      // IntersectionObserver 也可能一次命中多页。复用同一条当前页任务做门闩，
      // 避免它绕开 prefetchAround 而让邻页抢占当前页的网络/解码槽位。
      ensureDecoded(current).then((rec) => {
        if (state.destroyed || state.mode !== 'scroll' || state.cur !== current
            || generation !== imageGeneration || sourceVersion !== imageSourceVersion) {
          if (rec) evictLatePrefetchResult(current, rec);
          return;
        }
        if (rec && observed.includes(current)) mountSlot(current);
        observed.filter((index) => index !== current).sort((a, b) => {
          const aNext = a > current;
          const bNext = b > current;
          if (aNext !== bNext) return aNext ? -1 : 1;
          return Math.abs(a - current) - Math.abs(b - current);
        }).forEach((index) => {
          ensureDecoded(index).then((nextRec) => {
            if (!nextRec) return;
            if (!state.destroyed && state.mode === 'scroll' && state.cur === current
                && generation === imageGeneration && sourceVersion === imageSourceVersion) mountSlot(index);
            else evictLatePrefetchResult(index, nextRec);
          });
        });
      });
    }, { root: pages, rootMargin: '1000px 0px' }) : null;
    if (scrollObserver) scrollSlots.forEach((s) => scrollObserver.observe(s));

    // 章节尾
    if (state.images.length) {
      pages.append(h('div', { class: 'r-scroll-footer' },
        h('div', null, '本章完'),
        nextChapterLink(),
      ));
    }

    prefetchAround(state.cur);
    updateIndicator();
    // 第一页内退出滚动阅读器时也应留下“继续阅读”记录。
    saveHistory();
  }

  function refreshScrollFooter() {
    if (state.destroyed || state.mode !== 'scroll') return;
    const footer = pages.querySelector('.r-scroll-footer');
    if (!footer) return;
    footer.replaceChildren(h('div', null, '本章完'), nextChapterLink());
  }

  function nextChapterLink() {
    const next = state.chapters[state.curChapterIdx + 1];
    if (next) {
      return h('button', {
        class: 'btn primary', type: 'button',
        onclick: () => navigateChapter(1, 0),
      }, `下一章：${chapterName(next, state.curChapterIdx + 1)}`);
    }
    if (offline) {
      return h('button', {
        class: 'btn r-footer-btn', type: 'button',
        onclick: () => backWithinApp('#/downloads', { matchPath: true }),
      }, '返回下载中心');
    }
    if (fromFavorites) {
      return h('button', { class: 'btn primary', type: 'button', onclick: closeToFavorites }, '返回收藏');
    }
    return state.aid
      ? h('button', { class: 'btn r-footer-btn', type: 'button',
        onclick: () => backWithinApp(`#/album/${state.aid}`, { matchPath: true }) }, '返回详情')
      : null;
  }

  /* ---------- 翻页模式 ---------- */
  let pageSlot = null;
  let suppressClickUntil = 0;
  const activePointers = new Map();
  let pointerStart = null;
  let pinchStart = null;
  let gestureMoved = false;

  function clearPageInteractions() {
    pages.onpointerdown = null;
    pages.onpointermove = null;
    pages.onpointerup = null;
    pages.onpointercancel = null;
    pages.onwheel = null;
    pages.ondblclick = null;
    activePointers.clear();
    pointerStart = null;
    pinchStart = null;
    gestureMoved = false;
    suppressClickUntil = 0;
  }

  function renderPage() {
    if (state.destroyed) return;
    disconnectScrollObserver();
    if (restoreTimer) clearTimeout(restoreTimer);
    restoreTimer = null;
    if (scrollRaf) cancelAnimationFrame(scrollRaf);
    scrollRaf = 0;
    clearPageInteractions();
    container.classList.add('paged');
    container.classList.toggle('fit-width', setting.pageFit === 'width');
    container.classList.toggle('rtl', isRtlMode());
    container.classList.toggle('tap-only', state.mode === 'tap');
    container.classList.toggle('zoom-enabled', setting.supportZoom !== false);
    pageSlot = h('div', { class: 'slot', dataset: { mounted: '0' } });
    flushRetiredObjectUrls();
    pages.replaceChildren(pageSlot);
    pages.scrollTop = 0;

    pages.onpointerdown = (e) => {
      if (state.destroyed || !isPagedMode()) return;
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
      if (activePointers.size === 1) {
        pointerStart = {
          x: e.clientX, y: e.clientY, t: performance.now(), type: e.pointerType,
          panX: state.panX, panY: state.panY,
        };
        gestureMoved = false;
      } else if (activePointers.size === 2 && setting.supportZoom !== false) {
        const [a, b] = [...activePointers.values()];
        pinchStart = {
          distance: Math.hypot(a.x - b.x, a.y - b.y) || 1,
          zoom: state.zoom,
          centerX: (a.x + b.x) / 2,
          centerY: (a.y + b.y) / 2,
          panX: state.panX,
          panY: state.panY,
        };
        gestureMoved = true;
      }
      try { pages.setPointerCapture(e.pointerId); } catch (_) {}
    };
    pages.onpointermove = (e) => {
      if (!activePointers.has(e.pointerId) || state.destroyed || !isPagedMode()) return;
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
      if (activePointers.size >= 2 && pinchStart && setting.supportZoom !== false) {
        const [a, b] = [...activePointers.values()];
        const distance = Math.hypot(a.x - b.x, a.y - b.y) || 1;
        const centerX = (a.x + b.x) / 2;
        const centerY = (a.y + b.y) / 2;
        state.panX = pinchStart.panX + centerX - pinchStart.centerX;
        state.panY = pinchStart.panY + centerY - pinchStart.centerY;
        setZoom(pinchStart.zoom * distance / pinchStart.distance, false);
        gestureMoved = true;
        e.preventDefault();
      } else if (activePointers.size === 1 && pointerStart && state.zoom > 1.01) {
        const dx = e.clientX - pointerStart.x;
        const dy = e.clientY - pointerStart.y;
        if (Math.abs(dx) + Math.abs(dy) > 3) gestureMoved = true;
        state.panX = pointerStart.panX + dx;
        state.panY = pointerStart.panY + dy;
        clampPan();
        applyZoomTransform();
        e.preventDefault();
      }
    };
    const finishPointer = (e, cancelled = false) => {
      const hadPointer = activePointers.has(e.pointerId);
      const start = pointerStart;
      activePointers.delete(e.pointerId);
      if (!hadPointer) return;
      try { pages.releasePointerCapture(e.pointerId); } catch (_) {}
      if (activePointers.size) {
        if (activePointers.size < 2) pinchStart = null;
        return;
      }
      pinchStart = null;
      pointerStart = null;
      if (cancelled || !start || state.destroyed || !isPagedMode()) return;
      const dx = e.clientX - start.x;
      const dy = e.clientY - start.y;
      const dt = performance.now() - start.t;
      if (gestureMoved || state.zoom > 1.01) {
        suppressClickUntil = performance.now() + 500;
        return;
      }
      if (state.mode !== 'tap' && dt < 650 && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.35) {
        suppressClickUntil = performance.now() + 650;
        goFromSide(dx < 0 ? 'right' : 'left');
        return;
      }
      if (Math.abs(dx) >= 12 || Math.abs(dy) >= 12) {
        // 纯点击模式明确忽略拖动；其余模式的非翻页拖动也不能合成为点击。
        suppressClickUntil = performance.now() + 500;
        return;
      }
      // 鼠标由 click 统一处理；这里只接管触摸/触控笔以抑制合成 click。
      if (start.type !== 'mouse' && dt < 450 && Math.abs(dx) < 12 && Math.abs(dy) < 12) {
        suppressClickUntil = performance.now() + 650;
        handleTap(e.clientX);
      }
    };
    pages.onpointerup = (e) => finishPointer(e, false);
    pages.onpointercancel = (e) => finishPointer(e, true);
    pages.onwheel = (e) => {
      if (!e.ctrlKey || setting.supportZoom === false) return;
      e.preventDefault();
      setZoom(state.zoom * Math.exp(-e.deltaY * .0025));
      markReaderActivity(false);
    };
    pages.ondblclick = (e) => {
      if (setting.supportZoom === false) return;
      const rect = pages.getBoundingClientRect();
      if (e.clientX < rect.left + rect.width / 3 || e.clientX > rect.left + rect.width * 2 / 3) return;
      e.preventDefault();
      suppressClickUntil = performance.now() + 500;
      setZoom(state.zoom > 1.05 ? 1 : 2.5);
    };

    showPage(state.cur);
    updateIndicator();
  }

  function clampPan() {
    if (state.zoom <= 1.01) {
      state.panX = 0;
      state.panY = 0;
      return;
    }
    const maxX = pages.clientWidth * (state.zoom - 1) / 2;
    const maxY = pages.clientHeight * (state.zoom - 1) / 2;
    state.panX = Math.max(-maxX, Math.min(maxX, state.panX));
    state.panY = Math.max(-maxY, Math.min(maxY, state.panY));
  }

  function applyZoomTransform() {
    if (!pageSlot) return;
    clampPan();
    const media = pageSlot.querySelector('.r-page-media');
    if (!media) return;
    media.style.transform = `translate3d(${state.panX}px,${state.panY}px,0) scale(${state.zoom})`;
    media.style.cursor = state.zoom > 1.01 ? 'grab' : '';
    container.classList.toggle('is-zoomed', state.zoom > 1.01);
  }

  function setZoom(value, refresh = true) {
    const enabled = setting.supportZoom !== false && isPagedMode();
    state.zoom = enabled ? Math.max(1, Math.min(4, Number(value) || 1)) : 1;
    if (state.zoom <= 1.01) {
      state.zoom = 1;
      state.panX = 0;
      state.panY = 0;
    }
    applyZoomTransform();
    if (refresh) settingsUI.refresh();
  }

  function resetZoom(refresh = true) {
    state.zoom = 1;
    state.panX = 0;
    state.panY = 0;
    applyZoomTransform();
    if (refresh) settingsUI.refresh();
  }

  function handleTap(clientX) {
    if (state.destroyed) return;
    const rect = pages.getBoundingClientRect();
    const zone = clientX < rect.left + rect.width / 3 ? 'left'
      : clientX > rect.left + rect.width * 2 / 3 ? 'right' : 'center';
    if (zone === 'center') {
      setToolbar(!container.classList.contains('toolbar-on'));
    } else if (!container.classList.contains('toolbar-on')) {
      goFromSide(zone);
    }
  }

  async function showPage(idx) {
    if (state.destroyed || !isPagedMode() || idx < 0 || idx >= state.images.length || !pageSlot) return;
    const targetSlot = pageSlot;
    if (idx !== state.cur) resetZoom(false);
    state.cur = idx;
    targetSlot.dataset.idx = String(idx);
    targetSlot.dataset.mounted = '0';
    // 先清除上一页；慢请求和失败请求都不能让旧图冒充新页。
    targetSlot.replaceChildren(placeholderFor(idx));
    updateIndicator();
    setProgress(((idx + 1) / state.images.length) * 100);
    saveHistory();

    // 等待解码（若该页已在预加载队列中，这里会复用同一个 Promise 而不是卡住）
    const rec = await ensureDecoded(idx);
    if (!rec || state.destroyed || !isPagedMode() || state.cur !== idx || pageSlot !== targetSlot) return;
    mountSlot(idx);
    prefetchAround(idx);
  }

  function goFromSide(side) {
    const delta = side === 'left' ? (isRtlMode() ? 1 : -1) : (isRtlMode() ? -1 : 1);
    goPage(state.cur + delta);
  }

  function goPage(idx) {
    if (state.destroyed) return;
    if (idx < 0) {
      if (state.curChapterIdx > 0) navigateChapter(-1, 'last');
      else showHint('已经是第一页了');
      return;
    }
    if (idx >= state.images.length) {
      if (state.curChapterIdx < state.chapters.length - 1) navigateChapter(1, 0);
      else showHint('已经是最后一页');
      return;
    }
    showPage(idx);
  }

  /* ---------- 通用 ---------- */

  function handleScrollTap(clientX, clientY) {
    const rect = pages.getBoundingClientRect();
    const sideMode = setting.tapMode === 'side';
    let direction = 0;
    if (sideMode) {
      if (clientX < rect.left + rect.width / 3) direction = -1;
      else if (clientX > rect.left + rect.width * 2 / 3) direction = 1;
    } else {
      if (clientY < rect.top + rect.height / 3) direction = -1;
      else if (clientY > rect.top + rect.height * 2 / 3) direction = 1;
    }
    if (!direction) {
      setToolbar(!container.classList.contains('toolbar-on'));
      return;
    }
    if (container.classList.contains('toolbar-on')) return;
    scrollScreen(direction);
  }

  function scrollScreen(direction) {
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    pages.scrollBy({ top: direction * pages.clientHeight * .86, behavior: reduce ? 'auto' : 'smooth' });
    markReaderActivity();
  }

  // 全局事件只绑定一次（模式切换仅重建 pages 子节点，不会重复绑定）
  const pagesClickHandler = (e) => {
    if (state.destroyed || performance.now() < suppressClickUntil) return;
    if (e.target.closest('button, a, input, select, textarea')) return;
    if (isPagedMode()) handleTap(e.clientX);
    else handleScrollTap(e.clientX, e.clientY);
  };
  pages.addEventListener('click', pagesClickHandler);

  // 滚动进度：绑定一次，仅滚动模式下生效（翻页模式由 showPage 更新进度）
  const pagesScrollHandler = () => {
    if (state.destroyed || state.mode !== 'scroll' || scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      if (state.destroyed || state.mode !== 'scroll') return;
      const { scrollTop, scrollHeight, clientHeight } = pages;
      const max = scrollHeight - clientHeight;
      const center = scrollTop + clientHeight / 2;
      const bestSlot = nearestReaderSlot(scrollSlots, center);
      if (!bestSlot) return;
      const best = Number(bestSlot.dataset.idx);
      const height = bestSlot.offsetHeight;
      if (height) {
        state.pageOffset = Math.max(0, Math.min(1, (center - bestSlot.offsetTop) / height));
      }
      setProgress(max > 0 ? scrollTop / max * 100 : 0);
      if (best !== state.cur) {
        state.cur = best;
        updateIndicator();
        prefetchAround(best);
      }
      saveHistory();
    });
  };
  pages.addEventListener('scroll', pagesScrollHandler, { passive: true });

  const keyHandler = (e) => {
    if (typeof document !== 'undefined' && document.documentElement?.dataset?.appLocked === '1') return;
    if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName)) return;
    // 空格用于激活焦点按钮；不能既触发翻页又吃掉控件的原生点击。
    if (e.key === ' ' && (e.shiftKey || e.target?.closest?.('button, a[href], summary, [role="button"]'))) return;
    if (tutorialEl) {
      if (e.key === 'Escape') {
        e.preventDefault();
        dismissTutorial();
      }
      return;
    }
    if (settingsUI.isOpen()) {
      if (e.key === 'Escape') {
        e.preventDefault();
        toggleSettings(false);
      }
      return;
    }
    if (drawer.classList.contains('on')) {
      if (e.key === 'Escape') {
        e.preventDefault();
        toggleDrawer(false);
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
      return;
    }
    if (e.key === 's') {
      e.preventDefault();
      toggleSettings(true);
      return;
    }
    if (isPagedMode()) {
      if (e.key === 'ArrowRight' || e.key === 'd') {
        e.preventDefault(); goFromSide('right');
      } else if (e.key === 'ArrowLeft' || e.key === 'a') {
        e.preventDefault(); goFromSide('left');
      } else if (e.key === 'PageDown' || e.key === ' ') {
        e.preventDefault(); goPage(state.cur + 1);
      } else if (e.key === 'PageUp') {
        e.preventDefault(); goPage(state.cur - 1);
      } else if ((e.key === '+' || e.key === '=') && setting.supportZoom !== false) {
        e.preventDefault(); setZoom(state.zoom + .25);
      } else if (e.key === '-' && setting.supportZoom !== false) {
        e.preventDefault(); setZoom(state.zoom - .25);
      } else if (e.key === '0' && setting.supportZoom !== false) {
        e.preventDefault(); resetZoom();
      }
    } else if (state.mode === 'scroll') {
      if (e.key === 'PageDown' || e.key === 'PageUp' || e.key === ' ') {
        e.preventDefault(); scrollScreen(e.key === 'PageUp' ? -1 : 1);
      } else if (e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        pages.scrollTop = e.key === 'Home' ? 0 : pages.scrollHeight;
        markReaderActivity();
      }
    }
  };
  window.addEventListener('keydown', keyHandler);

  function saveHistory() {
    if (state.destroyed || !state.images.length) return;
    historyPending = true;
    if (historyTimer) return;
    historyTimer = setTimeout(() => {
      historyTimer = null;
      flushHistory();
    }, 800);
  }

  function flushHistory() {
    if (historyTimer) clearTimeout(historyTimer);
    historyTimer = null;
    if (!historyPending) return;
    historyPending = false;
    try {
      writeReaderProgress();
      if (state.aid) {
        recordAlbumHistory({
          aid: state.aid,
          // 详情超时或尚未完成时，保留本地已有名称和封面，不能以“当前章节”覆盖。
          ...(state.albumName ? { name: state.albumName } : {}),
          ...(state.cover ? { cover: state.cover } : {}),
          photoId: state.photoId,
          page: state.cur,
          total: state.images.length,
          offline,
        });
      }
    } catch (e) {
      console.warn('[reader] 阅读进度保存失败:', e.message);
    }
  }

  function progressKey() {
    return `${state.aid || 'chapter'}:${state.photoId}`;
  }

  function writeReaderProgress() {
    let all = {};
    try { all = JSON.parse(localStorage.getItem('jmw_reader_progress') || '{}') || {}; } catch (_) {}
    all[progressKey()] = {
      aid: state.aid,
      photoId: state.photoId,
      page: state.cur,
      pageOffset: state.pageOffset,
      total: state.images.length,
      mode: state.mode,
      ts: Date.now(),
    };
    const entries = Object.entries(all);
    if (entries.length > 200) {
      entries.sort((a, b) => Number(b[1]?.ts || 0) - Number(a[1]?.ts || 0));
      all = Object.fromEntries(entries.slice(0, 200));
    }
    localStorage.setItem('jmw_reader_progress', JSON.stringify(all));
  }

  function findSavedRec() {
    if (explicitStartPending) {
      explicitStartPending = false;
      const page = requestedPage === 'last'
        ? state.images.length - 1
        : Math.max(0, Math.min(state.images.length - 1, Number.parseInt(requestedPage, 10) || 0));
      return { page, pageOffset: 0, explicit: true };
    }
    const valid = (rec) => {
      const page = Number(rec?.page);
      if (!Number.isSafeInteger(page) || page < 0 || page >= state.images.length) return null;
      return { page, pageOffset: Math.max(0, Math.min(1, Number(rec.pageOffset) || 0)) };
    };
    try {
      const all = JSON.parse(localStorage.getItem('jmw_reader_progress') || '{}') || {};
      const rec = valid(all[progressKey()] || (state.aid ? all[`chapter:${state.photoId}`] : null));
      if (rec) return rec;
    } catch (_) {}
    if (!state.aid) return null;
    return valid(getLocalHistory().find(it => String(it.aid) === state.aid && String(it.photoId) === state.photoId));
  }

  let firstRender = true;
  function render() {
    if (state.destroyed) return;
    // 仅首次渲染恢复上次阅读位置；显式 page 参数优先于本地记录。
    const saved = firstRender ? findSavedRec() : null;
    firstRender = false;
    if (isPagedMode()) {
      if (saved) state.cur = saved.page;
      renderPage();
      if (saved) showHint(`${saved.explicit ? '已跳转' : '已恢复'}到第 ${saved.page + 1} 页`);
    } else {
      if (saved) state.cur = saved.page;
      renderScroll();
      const restoreIdx = saved ? saved.page : state.cur;
      if (restoreIdx > 0 || (saved && saved.pageOffset)) scheduleScrollRestore(restoreIdx, saved?.pageOffset);
      if (saved) showHint(saved.explicit ? `已跳转到第 ${saved.page + 1} 页` : '已恢复上次阅读位置');
    }
    applyReaderSettings();
    maybeShowReaderTutorial();
  }

  function scheduleScrollRestore(idx, offset = .5) {
    if (restoreTimer) clearTimeout(restoreTimer);
    restoreTimer = setTimeout(() => {
      restoreTimer = null;
      if (state.destroyed || state.mode !== 'scroll') return;
      const slot = scrollSlots[idx];
      if (!slot) return;
      const parsedOffset = Number(offset);
      const safeOffset = Math.max(0, Math.min(1, Number.isFinite(parsedOffset) ? parsedOffset : .5));
      pages.scrollTop = Math.max(0, slot.offsetTop + slot.offsetHeight * safeOffset - pages.clientHeight / 2);
    }, 80);
  }

  init();

  return { destroy };
}
