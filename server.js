'use strict';
/**
 * JM Web —— 零依赖 Node 服务器
 *  - /api/*   业务接口（签名转发上游、AES 解密、会话 Cookie、图片代理）
 *  - 其余 GET 从 public/ 提供静态文件（SPA，回退 index.html）
 *
 * 环境变量：
 *  PORT            监听端口（默认 3210）
 *  HOST            监听地址（默认 127.0.0.1）
 *  ACCESS_PASSWORD 设置后所有 /api 需要访问口令（简单访问保护）
 *  JM_API_BASE     固定 API 域名（逗号分隔；设置后锁定，接口不可更改）
 *  JM_UA           上游 UA（默认 okhttp/4.9.3）
 *  JM_TIMEOUT      上游单域名超时 ms（默认 10000）
 *  JM_TOTAL_TIMEOUT 上游全部域名总时间预算 ms（默认 35000）
 *  JMW_MAX_CHAPTER_IMAGES 单章节图片数量上限（默认 2000）
 *  JMW_MAX_IMAGE_CONCURRENCY 图片代理全局并发（默认 12）
 *  JMW_MAX_IMAGE_CONCURRENCY_PER_IP 单客户端图片代理并发（默认 6）
 *  JMW_IMAGE_CACHE_BYTES 图片成功响应内存缓存总上限（默认 64 MiB）
 *  JMW_IMAGE_CACHE_ENTRY_BYTES 单张图片内存缓存上限（默认 2 MiB）
 *  JMW_IMAGE_CACHE_TTL 图片内存缓存有效期秒数（默认 86400）
 *  JMW_IMAGE_QUEUE_LIMIT 图片代理等待队列上限（默认 96）
 *  JMW_IMAGE_QUEUE_TIMEOUT 图片代理排队最长等待毫秒（默认 3000）
 *  TRANSLATION_SERVICE_URL 翻译服务地址；留空则阅读器自动回退原图
 *  TRANSLATION_SERVICE_TOKEN 翻译服务内部访问令牌
 *  TRANSLATION_MAX_PAGE_BYTES 翻译单页请求/响应上限（默认 25 MiB）
 *  JMW_TRUST_PROXY 可信反代 IP/CIDR（逗号分隔；环回默认可信）
 *  JMW_DATA_DIR    数据目录（默认 ./data）
 */

const http = require('http');
const { once } = require('node:events');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const { URL } = require('url');

const {
  ApiError, upstreamRequest, assertPublicUrl, readResponseBuffer, API_VERSION,
  setOriginCookie, originHasCookie,
} = require('./lib/jm-api');
const { parsePhotoHtml } = require('./lib/photo');
const sessions = require('./lib/sessions');
const settings = require('./lib/settings');
const features = require('./lib/features');
const { Analytics } = require('./lib/analytics');
const { FeedbackBoard, adminAllowed: ownerAllowed, ownerPasswordValid } = require('./lib/feedback-board');
const {
  ChapterAiScheduler, chapterSourceTitle, effectiveChapterTitle, CHAPTER_AI_PROMPT_VERSION,
} = require('./lib/chapter-ai');
const { createTranslationProxy } = require('./lib/translation-proxy');
const {
  createStaticAssets, etagMatches, preferredEncoding, isVersionedAssetPath,
  COMPRESSIBLE_EXTS, IMMUTABLE_CACHE_CONTROL,
} = require('./lib/static-assets');

const configuredPort = Number(process.env.PORT || 3210);
const portIsValid = Number.isInteger(configuredPort) && configuredPort >= 1 && configuredPort <= 65535;
const PORT = portIsValid ? configuredPort : 3210;
if (process.env.PORT && !portIsValid) {
  console.warn(`[警告] PORT=${JSON.stringify(process.env.PORT)} 非法，已回退到 3210（允许 1-65535 的整数）`);
}
// 直接运行默认只监听回环；容器内需要端口发布时由镜像显式设置 0.0.0.0。
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const staticAssets = createStaticAssets({ publicDir: PUBLIC_DIR, getCsp: () => CSP });
const ACCESS_PASSWORD = process.env.ACCESS_PASSWORD || '';
const SESSION_COOKIE_MAX_AGE = (() => {
  const fallback = 365 * 24 * 3600;
  const raw = Number(process.env.JMW_SESSION_TTL_SECONDS);
  return Number.isFinite(raw)
    ? Math.max(7 * 24 * 3600, Math.min(2 * 365 * 24 * 3600, Math.floor(raw)))
    : fallback;
})();
const MIN_ACCESS_PASSWORD_BYTES = 16;

// 逗号分隔的可信反代 IP/CIDR。环回对端默认作为本机反代信任；
// 其他直连客户即使伪造 X-Forwarded-For 也不会被采信。
const TRUST_PROXY = process.env.JMW_TRUST_PROXY || '';

const SAFE_RASTER_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);
const MAX_IMAGE_BYTES = Math.min(100 * 1024 * 1024, Math.max(1024 * 1024, Number(process.env.JMW_MAX_IMAGE_BYTES) || 25 * 1024 * 1024));
const MAX_IMAGE_REDIRECTS = 4;
// 图片代理是最容易被预加载/多标签页放大的资源。全局上限保护实例，
// 每客户端上限避免单个浏览器占满全部连接；两者都可由部署者按容量测试调整。
const MAX_IMAGE_CONCURRENCY = Math.min(100, Math.max(1, Number(process.env.JMW_MAX_IMAGE_CONCURRENCY) || 12));
const MAX_IMAGE_CONCURRENCY_PER_IP = Math.min(
  MAX_IMAGE_CONCURRENCY,
  Math.max(1, Number(process.env.JMW_MAX_IMAGE_CONCURRENCY_PER_IP) || 6),
);
const MAX_IMAGE_CACHE_BYTES = Math.min(
  256 * 1024 * 1024,
  Math.max(0, Number.isFinite(Number(process.env.JMW_IMAGE_CACHE_BYTES))
    ? Number(process.env.JMW_IMAGE_CACHE_BYTES) : 64 * 1024 * 1024),
);
const MAX_IMAGE_CACHE_ENTRY_BYTES = Math.min(
  4 * 1024 * 1024,
  MAX_IMAGE_CACHE_BYTES || 0,
  Math.max(0, Number.isFinite(Number(process.env.JMW_IMAGE_CACHE_ENTRY_BYTES))
    ? Number(process.env.JMW_IMAGE_CACHE_ENTRY_BYTES) : 2 * 1024 * 1024),
);
const IMAGE_CACHE_TTL_MS = Math.min(
  7 * 24 * 60 * 60 * 1000,
  Math.max(60 * 1000, (Number.isFinite(Number(process.env.JMW_IMAGE_CACHE_TTL))
    ? Number(process.env.JMW_IMAGE_CACHE_TTL) : 24 * 60 * 60) * 1000),
);
const IMAGE_QUEUE_LIMIT = Math.min(
  512,
  Math.max(0, Number.isFinite(Number(process.env.JMW_IMAGE_QUEUE_LIMIT))
    ? Math.floor(Number(process.env.JMW_IMAGE_QUEUE_LIMIT)) : 96),
);
const IMAGE_QUEUE_TIMEOUT = Math.min(
  30 * 1000,
  Math.max(100, Number.isFinite(Number(process.env.JMW_IMAGE_QUEUE_TIMEOUT))
    ? Math.floor(Number(process.env.JMW_IMAGE_QUEUE_TIMEOUT)) : 3000),
);
const IMAGE_DRAIN_TIMEOUT = 15000;
const IMAGE_STREAM_IDLE_TIMEOUT = 10000;
const IMAGE_PATH_TOTAL_TIMEOUT = 30000;
const IMAGE_FIRST_CHUNK_TIMEOUT = 8000;
const IMAGE_FIRST_CHUNK_WITH_BACKUP = 4500;
const IMAGE_BACKUP_FRESH_MS = 5 * 60_000;
// 单张图片最多尝试的线路数与“资源本身被拒绝”的停止阈值。生产 7 天日志里
// 成功请求最多换线 3 次（第 4 条线路），换线 6 次以上的请求全部失败，
// 却各自占用图片槽位 11-14 秒。
const MAX_IMAGE_HOST_ATTEMPTS = 4;
const IMAGE_DEFINITIVE_FAILURE_LIMIT = 2;
// 被线路明确拒绝（4xx、非图片 MIME、超限、安全拒绝）的资源短期负缓存；
// 前端重试和多标签页在 TTL 内直接得到同一失败，不再逐线回源。
// 超时/5xx 等瞬时故障不进入该缓存，由线路熔断处理，避免让前端重试失效。
const IMAGE_FAILURE_CACHE_TTL_MS = 5 * 60 * 1000;
const IMAGE_FAILURE_CACHE_LIMIT = 2000;
const CACHEABLE_IMAGE_FAILURES = new Set(['upstream_http', 'mime', 'too_large', 'security']);
const TRANSLATION_SERVICE_URL = String(process.env.TRANSLATION_SERVICE_URL || '').trim().replace(/\/+$/, '');
const TRANSLATION_SERVICE_TOKEN = String(process.env.TRANSLATION_SERVICE_TOKEN || '').trim();
const TRANSLATION_MAX_PAGE_BYTES = Math.min(
  100 * 1024 * 1024,
  Math.max(1024 * 1024, Number(process.env.TRANSLATION_MAX_PAGE_BYTES) || 25 * 1024 * 1024),
);
const TRANSLATION_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);
// 翻译代理准入与期限（依据：翻译单页含 25MiB 上传 + OCR 处理，全局 4 并发 ×
// 约 200MB 上传内存即可覆盖低端单机；客户端 2 并发防单用户占满；等待队列
// 16 × 5 秒给正常排队留余量；120 秒整体截止覆盖上传→结果回传全程）。
const TRANSLATION_PROXY = {
  globalLimit: Math.max(1, Number(process.env.TRANSLATION_MAX_CONCURRENT) || 4),
  perClientLimit: Math.max(1, Number(process.env.TRANSLATION_MAX_CONCURRENT_PER_CLIENT) || 2),
  waitingLimit: Math.max(0, Number(process.env.TRANSLATION_WAIT_QUEUE_LIMIT) || 16),
  waitTimeoutMs: Math.max(1000, Number(process.env.TRANSLATION_WAIT_TIMEOUT_MS) || 5000),
  uploadTimeoutMs: Math.max(5000, Number(process.env.TRANSLATION_UPLOAD_TIMEOUT_MS) || 30000),
  deadlineMs: Math.max(30000, Number(process.env.TRANSLATION_DEADLINE_MS) || 120000),
};
let activeImageRequests = 0;
const imageRequestsByClient = new Map();
// 只缓存成功的封面/缩略图，按字节和 TTL 双重限制；章节原图通常走流式转发，
// 不会因为开启缓存而把大图长期留在 Node 堆中。
const imageCache = new Map();
let imageCacheBytes = 0;
// 同一封面在首屏突发请求期间只允许一个请求回源，其余请求等待该响应
// 完成后复用缓存；非缓存正文不会进入此表。
const imageCacheFlights = new Map();
const imageWaitQueue = [];
const imageWaitersByClient = new Map();
const MAX_AI_CONCURRENCY = Math.min(20, Math.max(1, Number(process.env.JMW_MAX_AI_CONCURRENCY) || 4));
const MAX_SEARCH_CONCURRENCY = Math.min(40, Math.max(1, Number(process.env.JMW_MAX_SEARCH_CONCURRENCY) || 8));
const MAX_AI_STREAM_BYTES = Math.min(
  64 * 1024 * 1024,
  Math.max(1024 * 1024, Number(process.env.JMW_MAX_AI_STREAM_BYTES) || 16 * 1024 * 1024)
);
let activeAiRequests = 0;
let activeSearchRequests = 0;

function sanitizeParsedChapterHost(parsed) {
  if (!parsed || typeof parsed !== 'object') return parsed;
  if (parsed.imghost && settings.isKnownImageHost(parsed.imghost)) {
    settings.addImageHost(parsed.imghost);
    return parsed;
  }
  const fallbackHost = settings.imageHosts()[0] || '';
  if (!fallbackHost) return parsed;
  parsed.imghost = fallbackHost;
  if (Array.isArray(parsed.images)) {
    parsed.images = parsed.images.map((it) => ({
      ...it,
      url: `${fallbackHost}/media/photos/${parsed.jmid}/${it.name}${parsed.cache || ''}`,
    }));
  }
  return parsed;
}

function createDisabledChapterAi(reason) {
  return {
    state: { queue: [], records: {}, stats: {}, scheduler: { currentAid: '' } },
    start() {},
    stop() {},
    flushSync() { return true; },
    config() {
      return {
        enabled: false,
        model: process.env.AI_MODEL || 'grok-4.6',
        promptVersion: CHAPTER_AI_PROMPT_VERSION,
        intervalMs: Number(process.env.CHAPTER_AI_INTERVAL_MS) || 30000,
        maxConcurrency: Number(process.env.CHAPTER_AI_CONCURRENCY) || 1,
        maxRetries: Number(process.env.CHAPTER_AI_MAX_RETRIES) || 3,
        modelTimeoutMs: Number(process.env.AI_TIMEOUT) || 120000,
        active: 0,
        queued: 0,
        maxQueueEntries: 0,
        capacityBlocked: true,
        recoveryRequired: true,
        error: String(reason || ''),
        currentAid: '',
        currentPhotoId: '',
      };
    },
    touchPopularity() { return 0; },
    enqueue(_aid, _photoId, _priority = 0, _order = null, { manual = false } = {}) {
      if (manual) {
        throw Object.assign(new Error('章节分析历史状态待归档恢复，暂不可排队'), { code: 'queue_full' });
      }
      return null;
    },
    get() { return null; },
  };
}

let chapterAi;
try {
  chapterAi = new ChapterAiScheduler({
    dataDir: process.env.JMW_DATA_DIR || path.join(__dirname, 'data'),
    model: process.env.AI_MODEL || 'grok-4.6',
    apiKey: process.env.AI_API_KEY || '',
    baseUrl: process.env.AI_BASE_URL || 'https://newapi.shixian.me/v1',
    intervalMs: process.env.CHAPTER_AI_INTERVAL_MS || 30000,
    maxRetries: process.env.CHAPTER_AI_MAX_RETRIES || 3,
    maxConcurrency: process.env.CHAPTER_AI_CONCURRENCY || 1,
    modelTimeoutMs: process.env.AI_TIMEOUT || 120000,
    // 状态与任务预算上限（依据见 lib/chapter-ai.js；调整须同步 .env.example、
    // docker-compose.yml 与 test/chapter-ai.test.js）。
    maxQueueEntries: process.env.CHAPTER_AI_MAX_QUEUE_ENTRIES || 1000,
    maxRecordEntries: process.env.CHAPTER_AI_MAX_RECORDS || 5000,
    maxStatEntries: process.env.CHAPTER_AI_MAX_STATS || 2000,
    maxStateBytes: process.env.CHAPTER_AI_MAX_STATE_BYTES || 8 * 1024 * 1024,
    maxTaskPages: process.env.CHAPTER_AI_MAX_TASK_PAGES || 60,
    maxTaskImageBytes: process.env.CHAPTER_AI_MAX_TASK_IMAGE_BYTES || 24 * 1024 * 1024,
    maxTaskImagePixels: process.env.CHAPTER_AI_MAX_TASK_IMAGE_PIXELS || 40_000_000,
    maxTaskDurationMs: process.env.CHAPTER_AI_MAX_TASK_DURATION_MS || 10 * 60 * 1000,
    maxModelResponseBytes: process.env.CHAPTER_AI_MAX_MODEL_RESPONSE_BYTES || 4 * 1024 * 1024,
    modelFetch: features.outboundFetch,
    discover: async (scheduler) => {
      const jar = anonymousJar();
      const callPublic = (pathName, query = {}) => callPublicUpstream(pathName, query, { jar });
      const feeds = await Promise.all([callPublic('/promote'), callPublic('/week')]);
      const aids = new Set();
      const rankWeights = new Map();
      for (const feed of feeds) {
        const value = feed?.data || feed;
        const rows = Array.isArray(value) ? value : (value?.list || value?.albums || value?.items || []);
        rows.slice(0, 20).forEach((row, index) => { const aid = String(row?.aid || row?.id || row?.AID || ''); if (/^\d{1,16}$/.test(aid)) { aids.add(aid); rankWeights.set(aid, Math.max(rankWeights.get(aid) || 0, Math.max(5, 100 - index * 4))); } });
      }
      scheduler.applyRankWeights(rankWeights);
      for (const aid of [...aids].slice(0, 10)) {
        try {
          const out = await callPublic('/album', { id: aid });
          const value = out?.data || out; const rows = Array.isArray(value?.series) ? value.series : [];
          rows.forEach((row, index) => { const photoId = String(row?.id || ''); if (/^\d+$/.test(photoId)) { const order = Number(row?.sort); scheduler.enqueue(aid, photoId, scheduler.priorityFor(aid), Number.isFinite(order) ? order : index); } });
        } catch (_) {}
      }
    },
    fetchChapter: async (aid, photoId, signal) => {
      const jar = anonymousJar();
      const html = await callPublicUpstream('/chapter_view_template',
        { id: photoId, app_img_shunt: '1', mode: 'vertical', page: '0', express: 'off', v: String(Math.floor(Date.now() / 1000)) },
        { jar, signal });
      const parsed = sanitizeParsedChapterHost(parsePhotoHtml(String(html)));
      let name = '';
      try {
        const album = await callPublicUpstream('/album', { id: aid }, { jar, signal });
        const value = album?.data || album;
        const rows = Array.isArray(value?.series) ? value.series : (Array.isArray(value?.chapters) ? value.chapters : []);
        const row = rows.find((item) => String(item?.id || item?.photoId || '') === String(photoId));
        name = chapterSourceTitle(row);
      } catch (_) {}
      return { ...parsed, aid, name };
    },
    fetchImage: async (url, signal) => {
      const fetched = await fetchImageResponse(url, 30000, features.dohLookup, signal);
      try {
        if (!fetched.response.ok || !fetched.response.body) throw new Error(`图片请求失败（HTTP ${fetched.response.status}）`);
        const buffer = await readResponseBuffer(fetched.response, MAX_IMAGE_BYTES, '章节图片', fetched.signal);
        if (!buffer.length) throw new Error('图片响应为空');
        return buffer;
      } finally { fetched.cleanup(); }
    },
    logger: (level, message) => features.addLog(level, message),
  });
  chapterAi.start();
} catch (error) {
  console.error(`[警告] chapter-ai 初始化已降级为只读禁用态: ${error && error.message}`);
  features.addLog('error', `chapter-ai 初始化降级: ${error && error.message}`);
  chapterAi = createDisabledChapterAi(error && error.message);
}

const API_METHODS = Object.freeze({
  '/config': ['GET'],
  '/config/api-host': ['POST'],
  '/auth': ['POST'],
  '/me': ['GET'],
  '/feedback': ['GET', 'POST'],
  '/feedback/manage': ['POST'],
  '/analytics': ['GET'],
  '/analytics/event': ['POST'],
  '/login': ['POST'],
  '/logout': ['POST'],
  '/daily': ['GET'],
  '/daily_chk': ['POST'],
  '/home': ['GET'],
  '/promote_list': ['GET'],
  '/album': ['GET'],
  '/search': ['GET'],
  '/categories': ['GET'],
  '/categories_filter': ['GET'],
  '/week': ['GET'],
  '/week_filter': ['GET'],
  '/comments': ['GET'],
  '/user_comments': ['GET'],
  '/comment': ['POST'],
  '/comment_vote': ['POST'],
  '/like': ['POST'],
  '/favorite': ['POST'],
  '/favorite_folder': ['POST'],
  '/favorites': ['GET'],
  '/history': ['GET'],
  '/history/delete': ['POST'],
  '/chapter': ['GET'],
  '/img': ['GET'],
  '/translation/page': ['POST'],
  '/translation/job': ['GET'],
  '/translation/cache': ['GET'],
  '/setting': ['GET'],
  '/ai/config': ['GET'],
  '/ai/chat': ['POST'],
  '/chapter-ai': ['GET'],
  '/chapter-ai/enqueue': ['POST'],
  '/ai/search': ['POST'],
  '/doh': ['GET', 'POST'],
  '/doh/test': ['GET'],
  '/logs': ['GET', 'DELETE'],
  '/update': ['GET'],
});

/* ----------------------------- 启动检查 ----------------------------- */

const nodeMajor = Number(process.versions.node.split('.')[0]);
if (nodeMajor < 20 || typeof fetch !== 'function') {
  console.error('[启动失败] 需要 Node.js 20 或更高版本');
  process.exit(1);
}
if (!ACCESS_PASSWORD) {
  console.warn('[警告] 未设置 ACCESS_PASSWORD：普通功能不受口令保护；运维日志和全局 DoH 仅允许无反代的直接回环访问，容器/反代部署需配置口令');
} else if (Buffer.byteLength(ACCESS_PASSWORD, 'utf8') < MIN_ACCESS_PASSWORD_BYTES) {
  // 不在日志中输出口令或实际长度；保留启动以便管理员通过健康检查进入并
  // 轮换配置，但明确标记为不可接受的生产安全基线。
  console.error(`[严重警告] ACCESS_PASSWORD 必须至少 ${MIN_ACCESS_PASSWORD_BYTES} 字节，请在发布前轮换为高熵随机口令`);
}

// 环境变量指定的 API 域名优先级最高且锁定（仅内存，不写入设置文件）
if (process.env.JM_API_BASE) {
  const hosts = process.env.JM_API_BASE.split(',').map((s) => settings.normalizeHost(s.trim())).filter(Boolean);
  if (hosts.length) settings.setEnvApiHosts(hosts);
  else console.warn('[警告] JM_API_BASE 未包含合法域名，已忽略');
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

// 阅读器直连图片 CDN（失败回退 /api/img 代理）。只放行 fetch 读取原图 Blob，
// 须与 public/js/api.js 的 DIRECT_IMAGE_HOST_RE 保持一致。
const IMAGE_DIRECT_CSP_SOURCES = [
  ...[1, 2, 3, 4, 5].map((n) => `https://*.jmapiproxy${n}.cc`),
  'https://*.jmapinodeudzn.net',
  'https://*.jmdanjonproxy.vip',
  'https://*.jmdanjonproxy.xyz',
];

const CSP = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  `connect-src 'self' ${IMAGE_DIRECT_CSP_SOURCES.join(' ')}`,
  "font-src 'self'",
  "worker-src 'self' blob:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "object-src 'none'",
  "form-action 'self'",
].join('; ');

// 入口 HTML 内联的 import map 也受 script-src 约束，只按内容哈希放行。
function cspWithScriptHashes(hashes) {
  if (!Array.isArray(hashes) || !hashes.length) return CSP;
  return CSP.replace("script-src 'self'", `script-src 'self' ${hashes.join(' ')}`);
}

/* ----------------------------- 工具函数 ----------------------------- */

function baseHeaders(extra) {
  return Object.assign({ 'X-Content-Type-Options': 'nosniff' }, extra);
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, baseHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  }));
  res.end(body);
}

// 公共漫画数据在短时间内对所有访客一致。进程内 TTL + single-flight 可避免
// 首页刷新、多个标签页同时打开时重复打满上游线路；用户态接口不使用此缓存。
//
// 上游单次请求常需 1.5–9 秒，而 TTL 只有 30 秒：过期后的第一个访客总要等满一次
// 上游。因此支持 stale-while-revalidate：过了新鲜期但仍在 staleMs 窗口内时立即
// 返回旧值，并在后台单飞刷新；刷新失败保留旧值，不缓存错误。
const CHAPTER_CACHE_TTL_MS = 10 * 60 * 1000;
const CHAPTER_CACHE_STALE_MS = 20 * 60 * 1000;
// 首页/列表/每周/分类：内容变化慢，旧数据最多保留 6 小时（期间后台刷新）。
const FEED_CACHE_STALE_MS = 6 * 60 * 60 * 1000;
const SEARCH_CACHE_STALE_MS = 30 * 60 * 1000;
// 漫画详情含 liked/is_favorite 等用户态字段，只按“会话 + 用户”缓存。
const ALBUM_CACHE_TTL_MS = 3 * 60 * 1000;
const ALBUM_CACHE_STALE_MS = 15 * 60 * 1000;
// 用户明确刷新目录时允许提前重验，但同一会话同一作品短期内的连点仍共用结果。
const ALBUM_MANUAL_MAX_AGE_MS = 30_000;

/** 无会话匿名 jar：后台任务（预热、章节 AI）只读取公共数据，不携带任何用户 Cookie。 */
function anonymousJar() {
  return { cookiesByOrigin: {}, user: null, apiHost: '' };
}

/** 后台公共上游调用（默认 mixed 线路）；预热、章节 AI 发现/取章共用同一套出站参数。 */
function callPublicUpstream(pathName, query = {}, { jar = anonymousJar(), signal } = {}) {
  return upstreamRequest({
    path: pathName,
    query,
    hosts: settings.apiHostsForSource('mixed', ''),
    cookieHosts: settings.allDataSourceHosts(),
    jar,
    dnsLookup: features.dohLookup,
    fetchImpl: features.outboundFetch,
    signal,
  });
}

function createApiCache(limit) {
  const entries = new Map();
  const flights = new Map();

  function load(cacheKey, ttlMs, staleMs, loader) {
    const running = flights.get(cacheKey);
    if (running) return running;
    const flight = Promise.resolve().then(loader).then((value) => {
      // 进行中被 deleteWhere 作废的请求仍把结果交给等待者，但不再写回缓存。
      if (flights.get(cacheKey) !== flight) return value;
      const storedAt = Date.now();
      const expiresAt = storedAt + Math.max(1000, ttlMs);
      entries.delete(cacheKey);
      entries.set(cacheKey, { value, storedAt, expiresAt, staleUntil: expiresAt + Math.max(0, staleMs) });
      while (entries.size > limit) entries.delete(entries.keys().next().value);
      return value;
    }).finally(() => {
      if (flights.get(cacheKey) === flight) flights.delete(cacheKey);
    });
    flights.set(cacheKey, flight);
    return flight;
  }

  async function get(key, ttlMs, loader, { staleMs = 0, trace, maxAgeMs = Infinity } = {}) {
    const cacheKey = String(key || '');
    const now = Date.now();
    const existing = entries.get(cacheKey);
    // 手动重验不先删除旧值：同行的普通读取不受阻，失败后仍可回看。
    const hit = existing && now - existing.storedAt < maxAgeMs ? existing : null;
    if (hit && hit.expiresAt > now) {
      if (trace) trace.cache = 'hit';
      entries.delete(cacheKey);
      entries.set(cacheKey, hit);
      return hit.value;
    }
    if (hit && hit.staleUntil > now) {
      if (trace) trace.cache = 'stale';
      entries.delete(cacheKey);
      entries.set(cacheKey, hit);
      load(cacheKey, ttlMs, staleMs, loader).catch(() => {});
      return hit.value;
    }
    if (existing && existing.staleUntil <= now) entries.delete(cacheKey);
    if (trace) trace.cache = flights.has(cacheKey) ? 'shared' : 'miss';
    return load(cacheKey, ttlMs, staleMs, loader);
  }

  /** 新鲜期内返回 true；供后台预热判断是否需要刷新。 */
  function isFresh(key, now = Date.now()) {
    const hit = entries.get(String(key || ''));
    return !!hit && hit.expiresAt > now;
  }

  function deleteWhere(predicate) {
    for (const key of [...entries.keys()]) if (predicate(key)) entries.delete(key);
    for (const key of [...flights.keys()]) if (predicate(key)) flights.delete(key);
  }

  return { get, load, isFresh, deleteWhere, entries };
}

const publicApiStore = createApiCache(256);
const albumApiStore = createApiCache(512);

function cachedPublicApi(key, ttlMs, loader, options) {
  return publicApiStore.get(key, ttlMs, loader, options);
}

function albumCacheKey(jar, dataSource, id) {
  const user = jar && jar.user
    ? String(jar.user.uid || jar.user.id || jar.user.username || 'user') : '';
  return `album:${jar && jar.sid || ''}:${JSON.stringify([user, dataSource, String(id || '')])}`;
}

// 后台预热：有人使用时（最近 2 小时内有 API 请求）每 5 分钟刷新首页/每周/分类，
// 让首屏常驻热缓存，同时保持上游 keep-alive 连接。闲置时不产生上游流量。
const FEED_WARM_INTERVAL_MS = 5 * 60 * 1000;
const FEED_WARM_ACTIVE_WINDOW_MS = 2 * 60 * 60 * 1000;
const WARM_FEEDS = [
  { route: '/home', path: '/promote', ttlMs: 30_000 },
  { route: '/week', path: '/week', ttlMs: 60_000 },
  { route: '/categories', path: '/categories', ttlMs: 300_000 },
];
const CONTENT_ACTIVITY_ROUTES = new Set([
  '/home', '/promote_list', '/album', '/chapter', '/search', '/categories', '/categories_filter', '/week', '/week_filter',
]);
let lastApiActivityAt = 0;
let feedWarmTimer = null;
let feedWarmRunning = null;

function warmPublicFeeds(now = Date.now()) {
  if (!lastApiActivityAt || now - lastApiActivityAt > FEED_WARM_ACTIVE_WINDOW_MS) return [];
  const pendingFeeds = WARM_FEEDS.filter((feed) => !publicApiStore.isFresh(publicApiKey(feed.route, 'mixed'), now));
  if (!pendingFeeds.length) return [];
  if (feedWarmRunning) return [feedWarmRunning];
  const jar = anonymousJar();
  // 顺序错峰预热：首项先完成 DoH 解析与保活建连供后续项复用；若整轮候选均失败则本轮提前中止，
  // 避免同一时刻三并发请求撞上网络抖动把主线路退避时长连翻 3 倍。
  const task = (async () => {
    for (const feed of pendingFeeds) {
      const key = publicApiKey(feed.route, 'mixed');
      if (publicApiStore.isFresh(key)) continue;
      try {
        await publicApiStore.load(key, feed.ttlMs, FEED_CACHE_STALE_MS,
          () => callPublicUpstream(feed.path, {}, { jar }));
      } catch (error) {
        console.warn(`[warm] ${feed.route} 预热失败: ${error && error.message}`);
        break;
      }
    }
  })().finally(() => {
    if (feedWarmRunning === task) feedWarmRunning = null;
  });
  feedWarmRunning = task;
  return [task];
}

/** 点赞/收藏/登录态变化后清除该会话的详情缓存；aid 为空时清除该会话全部详情。 */
function invalidateAlbumCache(jar, aid = '') {
  const prefix = `album:${jar && jar.sid || ''}:`;
  const suffix = aid ? `,${JSON.stringify(String(aid))}]` : '';
  albumApiStore.deleteWhere((key) => key.startsWith(prefix) && (!suffix || key.endsWith(suffix)));
}

function publicApiKey(route, dataSource, query = {}) {
  return `${route}:${dataSource}:${JSON.stringify(query)}`;
}

// 收藏夹/历史可能在本地分组或隐藏记录过滤后变成空页，前端仍需要知道
// 上游是否重复返回了同一页。只发送稳定指纹，不把未展示的条目内容额外
// 暴露给浏览器；优先使用 JM 号，异常条目才退化到少量展示字段。
function sourceKeyText(value) {
  if (Array.isArray(value)) return value.map(sourceKeyText).filter(Boolean).join(',');
  if (value && typeof value === 'object') return sourceKeyText(value.name ?? value.title ?? value.slug);
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return '';
  return String(value).trim();
}

function sourceItemId(item) {
  if (!item || typeof item !== 'object') return '';
  return sourceKeyText(item.id) || sourceKeyText(item.aid) || sourceKeyText(item.AID);
}

function sourceItemKey(item) {
  if (!item || typeof item !== 'object') return sourceKeyText(item);
  const id = sourceItemId(item);
  if (id) return `id:${id}`;
  const parts = [
    item.name, item.title, item.image, item.cover, item.cover_url, item.coverUrl, item.author,
  ].map(sourceKeyText);
  if (parts.some(Boolean)) return `meta:${parts.join('\u001f').toLocaleLowerCase()}`;
  try {
    const raw = JSON.stringify(item);
    return raw && raw !== '{}' ? `raw:${raw.slice(0, 1024)}` : '';
  } catch (_) {
    return '';
  }
}

function sourcePageKey(items) {
  const keys = (Array.isArray(items) ? items : []).map(sourceItemKey).filter(Boolean).sort();
  if (!keys.length) return '';
  return crypto.createHash('sha256').update(JSON.stringify(keys)).digest('hex').slice(0, 32);
}

const BODY_READ_TIMEOUT_MS = 30_000;

async function readBody(req, limit = 1 << 20, signal = null, timeoutMs = BODY_READ_TIMEOUT_MS) {
  const declared = Number(req.headers?.['content-length']);
  if (Number.isFinite(declared) && declared > limit) {
    // 对刚超限的普通上传，在发送 Connection: close 前短暂排空在途字节。
    // Windows 下仅延迟 req.destroy 仍会在 response.finish 后偶发 RST。
    // 不缓存或解析超限正文；大包立即拒绝，慢发送也不能无限拖住响应。
    if (declared <= limit + 65536 && !req.readableEnded && !req.destroyed && !signal?.aborted) {
      const drained = once(req, 'end', { signal: AbortSignal.timeout(100) });
      req.resume();
      await drained.catch(() => {});
    }
    const overErr = new ApiError('请求体过大', 413);
    overErr.closeConnection = true;
    throw overErr;
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    let timer = null;
    const finish = (error, buf) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      chunks.length = 0;
      if (error) reject(error);
      else resolve(buf);
    };
    const onData = (c) => {
      if (settled) return;
      size += c.length;
      if (size > limit) {
        const overErr = new ApiError('请求体过大', 413);
        overErr.closeConnection = true;
        finish(overErr);
        return;
      }
      chunks.push(c);
    };
    const onEnd = () => finish(null, Buffer.concat(chunks));
    const onError = (error) => finish(error);
    const onAbort = () => finish(signal && signal.reason instanceof Error ? signal.reason : clientDisconnectError());
    if (signal && signal.aborted) {
      onAbort();
      return;
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        const timeoutErr = new ApiError('读取请求体超时', 408);
        timeoutErr.closeConnection = true;
        finish(timeoutErr);
      }, timeoutMs);
      timer.unref?.();
    }
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

async function readJsonBody(req, signal = null, limit = 1 << 20) {
  const contentType = String((req.headers && req.headers['content-type']) || '')
    .split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json' && !/^application\/[a-z0-9!#$&^_.+-]+\+json$/.test(contentType)) {
    // 已能在读取正文前判定 415，但仍让 IncomingMessage 进入 flowing 模式并
    // 丢弃剩余字节，避免未消费请求体占住 keep-alive 连接或阻塞后续请求。
    if (typeof req.resume === 'function') req.resume();
    throw new ApiError('Content-Type 必须为 application/json', 415);
  }
  const buf = await readBody(req, limit, signal);
  if (!buf.length) return {};
  let value;
  try {
    value = JSON.parse(buf.toString('utf8'));
  } catch (_) {
    throw new ApiError('请求体不是合法 JSON', 400);
  }
  // 所有当前 POST 接口都使用具名字段；拒绝 null、数组和 JSON 原始值，
  // 避免下游读取 body.foo 时抛出 TypeError，也让各接口保持一致的 400 语义。
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype) {
    throw new ApiError('请求体必须是 JSON 对象', 400);
  }
  return value;
}

function getCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const pair of header.split(';')) {
    const eq = pair.indexOf('=');
    if (eq > 0 && pair.slice(0, eq).trim() === name) return pair.slice(eq + 1).trim();
  }
  return '';
}

/** 长度相同前提下的时间安全比较 */
function safeEqual(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/** 简单固定窗口限流（内存实现，重启清零；门禁口令验证使用独立桶池，防止公网扫描挤占业务限流桶） */
const rateBuckets = new Map();
const authRateBuckets = new Map();
function rateLimitIn(buckets, key, limit, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || now > b.resetAt) {
    if (!b && buckets.size >= 5000) {
      for (const [k, value] of buckets) if (now > value.resetAt) buckets.delete(k);
      // 全是活跃桶时拒绝新的唯一 key，避免攻击者用伪造/大量来源撑爆内存。
      if (buckets.size >= 5000) return false;
    }
    b = { count: 0, resetAt: now + windowMs };
    buckets.set(key, b);
  }
  b.count++;
  return b.count <= limit;
}
function rateLimit(key, limit, windowMs) {
  return rateLimitIn(rateBuckets, key, limit, windowMs);
}

// 可信代理解析与同源校验独立在 lib/origin-guard.js，便于用假请求矩阵
// 直接测试“不可信转发头不得伪造 clientIp / Secure 判定”与 CSRF 拒绝分支。
const {
  normalizeIp,
  isLoopbackIp,
  createProxyTrust,
  checkSameOrigin,
} = require('./lib/origin-guard');
const proxyTrust = createProxyTrust({
  trustProxy: TRUST_PROXY,
  onInvalidRule: (rule) => console.warn(`[警告] 已忽略非法 JMW_TRUST_PROXY 规则: ${rule}`),
});
const isTrustedProxyIp = proxyTrust.isTrustedProxyIp;
const clientIp = proxyTrust.clientIp;
const requestIsSecure = proxyTrust.requestIsSecure;

function cookieSecurity(req) {
  return requestIsSecure(req) ? '; Secure' : '';
}

/* ----------------------------- 会话/鉴权 ----------------------------- */

function ensureJar(req, res) {
  const sid = getCookie(req, 'jmw_sid');
  let jar = sid ? sessions.loadJar(sid) : null;
  if (!jar) {
    jar = sessions.createJar();
  }
  // 滚动续期：旧版本签发的 90 天 Cookie 在用户正常访问时升级到当前
  // 配置的有效期，避免必须清理浏览器 Cookie 才能获得新的期限。
  res.setHeader(
    'Set-Cookie',
    `jmw_sid=${jar.sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_COOKIE_MAX_AGE}${cookieSecurity(req)}`
  );
  // 旧版可能在会话文件中留下任意 Host；升级后一律清除非受信值。
  if (jar.apiHost && !settings.isTrustedApiHost(jar.apiHost)) {
    jar.apiHost = '';
    sessions.scheduleSave(jar);
  }
  sessions.retainJar(jar);
  req.jmwJar = jar;
  return jar;
}

// 访问口令令牌 = sha256(服务器随机密钥 + 口令)：泄露 Cookie 也无法离线爆破出明文口令
let ACCESS_SECRET = '';
try {
  ACCESS_SECRET = fs.readFileSync(path.join(settings.DATA_DIR, '.secret'), 'utf8').trim();
} catch (_) {}
if (!ACCESS_SECRET) {
  ACCESS_SECRET = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(settings.DATA_DIR, { recursive: true });
    fs.writeFileSync(path.join(settings.DATA_DIR, '.secret'), ACCESS_SECRET, { mode: 0o600 });
  } catch (e) {
    console.warn('[警告] 无法持久化访问密钥，重启后口令 Cookie 将失效:', e.message);
  }
}

const feedbackBoard = new FeedbackBoard(settings.DATA_DIR);
const ownerPassword = process.env.FEEDBACK_ADMIN_PASSWORD || '';
const remoteOpsEnabled = !!ACCESS_PASSWORD && ownerPasswordValid(ownerPassword, ACCESS_PASSWORD);
const analytics = new Analytics({ dataDir: settings.DATA_DIR, secret: ACCESS_SECRET, warn: console.warn });
function ensureVisitor(req, res) {
  if (req.jmwVisitor) return req.jmwVisitor;
  const visitor = analytics.visitor(getCookie(req, 'jmw_visitor'));
  req.jmwVisitor = visitor;
  if (visitor.fresh) {
    const existing = res.getHeader('Set-Cookie');
    const cookie = `jmw_visitor=${visitor.cookie}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${cookieSecurity(req)}`;
    res.setHeader('Set-Cookie', [...(Array.isArray(existing) ? existing : existing ? [existing] : []), cookie]);
  }
  return visitor;
}
function analyticsProof(req, res, aid, title) {
  return analytics.proof(ensureVisitor(req, res).id, aid, title);
}

function authToken() {
  return crypto.createHash('sha256').update(`${ACCESS_SECRET}:${ACCESS_PASSWORD}`).digest('hex');
}

function checkAccess(req) {
  if (!ACCESS_PASSWORD) return true;
  return safeEqual(getCookie(req, 'jmw_auth'), authToken());
}

function checkPassword(password) {
  if (!ACCESS_PASSWORD) return false;
  // 比较双方口令的 sha256（长度恒定），可用 timingSafeEqual 防时序侧信道
  const given = crypto.createHash('sha256').update(String(password)).digest();
  const expected = crypto.createHash('sha256').update(ACCESS_PASSWORD).digest();
  return crypto.timingSafeEqual(given, expected);
}

function requestTargetsLoopbackHost(req) {
  const raw = req.headers && req.headers.host;
  if (typeof raw !== 'string' || !raw || raw.includes(',')) return false;
  try {
    const parsed = new URL(`http://${raw}`);
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return false;
    const hostname = parsed.hostname.toLowerCase();
    return hostname === 'localhost' || isLoopbackIp(normalizeIp(hostname));
  } catch (_) {
    return false;
  }
}

function requestHasSafeBrowserContext(req) {
  const fetchSite = req.headers && req.headers['sec-fetch-site'];
  if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') return false;

  const origin = req.headers && req.headers.origin;
  if (origin === undefined) return true; // curl/脚本没有浏览器来源元数据。
  if (typeof origin !== 'string' || !origin || origin === 'null') return false;
  try {
    const scheme = requestIsSecure(req) ? 'https' : 'http';
    return new URL(origin).origin === new URL(`${scheme}://${req.headers.host}`).origin;
  } catch (_) {
    return false;
  }
}

/**
 * 日志和全局 DoH 设置属于实例级运维能力，而不是普通访客设置。
 * - 配置访问口令后，门禁以外还须验证与留言板管理相同的站长口令；
 * - 未配置口令时只允许直接 TCP 回环、回环 Host、同源 JSON 请求。
 *   该模式刻意不信任反代/NAT；容器或反向代理部署必须配置口令。
 */
function checkOperationalAccess(req) {
  if (ACCESS_PASSWORD) {
    const supplied = req.headers['x-jmw-ops'];
    return remoteOpsEnabled && checkAccess(req) && ownerAllowed(ownerPassword, ACCESS_PASSWORD, supplied);
  }
  const peer = normalizeIp(req.socket && req.socket.remoteAddress);
  if (!isLoopbackIp(peer)) return false;
  // 无口令模式不支持任何反代链，避免本机反代错误保留 Host 时把远端当本机。
  const forwardingHeaders = new Set(['forwarded', 'x-real-ip', 'cf-connecting-ip', 'true-client-ip', 'via']);
  if (req.headers && Object.keys(req.headers).some((name) =>
    forwardingHeaders.has(name) || name.startsWith('x-forwarded-'))) return false;
  return requestTargetsLoopbackHost(req) && requestHasSafeBrowserContext(req);
}

/* ----------------------------- 图片代理 ----------------------------- */

function imageTrace(res) {
  return res && res.jmwImageTrace && typeof res.jmwImageTrace === 'object'
    ? res.jmwImageTrace : null;
}

function addImageTraceDuration(trace, key, started) {
  if (!trace) return;
  trace[key] = Math.max(0, Number(trace[key]) || 0) + Math.max(0, Date.now() - started);
}

function hostnameOnly(value) {
  try { return new URL(String(value || '')).hostname.toLowerCase().slice(0, 253); } catch (_) { return ''; }
}

function setImageTraceHost(trace, value) {
  if (trace) trace.upstream_host = hostnameOnly(value);
}

function taggedImageError(message, code, type, options) {
  const error = new ApiError(message, code, options);
  error.imageFailureType = type;
  return error;
}

function clientDisconnectError() {
  const error = new Error('客户端已断开');
  error.code = 'JMW_CLIENT_DISCONNECTED';
  return error;
}

function isClientDisconnectError(error) {
  return !!error && error.code === 'JMW_CLIENT_DISCONNECTED';
}

function throwIfAborted(signal) {
  if (!signal || !signal.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : clientDisconnectError();
}

/**
 * 申请图片代理槽位。返回释放函数，失败时返回 null。
 * 计数按请求生命周期维护，客户端断开也会在路由 finally 中释放，
 * 因而不会把短暂的 IP 列表留在内存里。
 */
function acquireImageRequestSlot(clientKey) {
  if (activeImageRequests >= MAX_IMAGE_CONCURRENCY) return null;
  const key = String(clientKey || 'unknown');
  const current = imageRequestsByClient.get(key) || 0;
  if (current >= MAX_IMAGE_CONCURRENCY_PER_IP) return null;
  activeImageRequests++;
  imageRequestsByClient.set(key, current + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeImageRequests = Math.max(0, activeImageRequests - 1);
    const remaining = (imageRequestsByClient.get(key) || 1) - 1;
    if (remaining > 0) imageRequestsByClient.set(key, remaining);
    else imageRequestsByClient.delete(key);
    pumpImageWaitQueue();
  };
}

/**
 * 图片请求短队列：上游线路偶发慢时，先让少量请求排队，避免浏览器收到
 * 一次性 503 后把 <img> 永久判定为损坏。队列仍有硬上限和超时，不会把
 * 全部章节图片堆在内存或连接表里。
 */
function removeImageWaiter(waiter) {
  const index = imageWaitQueue.indexOf(waiter);
  if (index >= 0) imageWaitQueue.splice(index, 1);
}

function finishImageWaiter(waiter, release) {
  if (!waiter || waiter.done) return;
  waiter.done = true;
  if (waiter.timer) clearTimeout(waiter.timer);
  if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
  const count = (imageWaitersByClient.get(waiter.key) || 1) - 1;
  if (count > 0) imageWaitersByClient.set(waiter.key, count);
  else imageWaitersByClient.delete(waiter.key);
  waiter.resolve(release || null);
}

function pumpImageWaitQueue() {
  if (!imageWaitQueue.length || activeImageRequests >= MAX_IMAGE_CONCURRENCY) return;
  // 每轮最多扫描当前队列长度，避免单个达到单客户端上限的请求阻塞其他客户。
  let scans = imageWaitQueue.length;
  while (scans > 0 && imageWaitQueue.length && activeImageRequests < MAX_IMAGE_CONCURRENCY) {
    scans--;
    const waiter = imageWaitQueue.shift();
    if (!waiter || waiter.done) continue;
    if (waiter.signal && waiter.signal.aborted) {
      finishImageWaiter(waiter, null);
      continue;
    }
    const release = acquireImageRequestSlot(waiter.key);
    if (release) finishImageWaiter(waiter, release);
    else imageWaitQueue.push(waiter);
  }
}

/** 等待图片槽位，超时/队列已满时返回 null。 */
function waitForImageRequestSlot(clientKey, signal) {
  const key = String(clientKey || 'unknown');
  if (signal && signal.aborted) return Promise.resolve(null);
  const immediate = acquireImageRequestSlot(key);
  if (immediate || IMAGE_QUEUE_LIMIT <= 0) {
    return Promise.resolve(immediate);
  }
  const clientQueued = imageWaitersByClient.get(key) || 0;
  // 单个客户端最多占用总等待队列的四分之一，避免一个标签页饿死其他请求。
  const perClientLimit = Math.max(1, Math.ceil(IMAGE_QUEUE_LIMIT / 4));
  if (imageWaitQueue.length >= IMAGE_QUEUE_LIMIT || clientQueued >= perClientLimit) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const waiter = { key, signal, resolve, timer: null, onAbort: null, done: false };
    waiter.onAbort = () => {
      removeImageWaiter(waiter);
      finishImageWaiter(waiter, null);
    };
    imageWaitersByClient.set(key, clientQueued + 1);
    imageWaitQueue.push(waiter);
    if (signal) signal.addEventListener('abort', waiter.onAbort, { once: true });
    waiter.timer = setTimeout(() => {
      removeImageWaiter(waiter);
      finishImageWaiter(waiter, null);
    }, IMAGE_QUEUE_TIMEOUT);
    // 队列计时器不应阻止进程优雅退出。
    waiter.timer.unref?.();
    pumpImageWaitQueue();
  });
}

function pruneImageCache(now = Date.now()) {
  for (const [key, entry] of imageCache) {
    if (!entry || entry.expiresAt <= now || !entry.body?.length) {
      imageCache.delete(key);
      imageCacheBytes = Math.max(0, imageCacheBytes - Number(entry?.size || entry?.body?.length || 0));
    }
  }
  while (imageCacheBytes > MAX_IMAGE_CACHE_BYTES && imageCache.size) {
    const oldestKey = imageCache.keys().next().value;
    const oldest = imageCache.get(oldestKey);
    imageCache.delete(oldestKey);
    imageCacheBytes = Math.max(0, imageCacheBytes - Number(oldest?.size || oldest?.body?.length || 0));
  }
}

/** 获取成功图片缓存；Map 顺序同时充当轻量 LRU。 */
function getImageCache(key) {
  if (!key || MAX_IMAGE_CACHE_BYTES <= 0) return null;
  const entry = imageCache.get(String(key));
  if (!entry) return null;
  if (entry.expiresAt <= Date.now() || !entry.body?.length) {
    imageCache.delete(String(key));
    imageCacheBytes = Math.max(0, imageCacheBytes - Number(entry.size || entry.body?.length || 0));
    return null;
  }
  imageCache.delete(String(key));
  imageCache.set(String(key), entry);
  return entry;
}

/** 写入成功图片缓存；只接受有界 Buffer，避免缓存异常对象或超大正文。 */
function setImageCache(key, value) {
  if (!key || MAX_IMAGE_CACHE_BYTES <= 0 || MAX_IMAGE_CACHE_ENTRY_BYTES <= 0) return false;
  const body = Buffer.isBuffer(value?.body) ? value.body : null;
  const mime = typeof value?.mime === 'string' ? value.mime : '';
  if (!body || !body.length || body.length > MAX_IMAGE_CACHE_ENTRY_BYTES || !SAFE_RASTER_MIME.has(mime)) return false;
  const normalizedKey = String(key);
  const previous = imageCache.get(normalizedKey);
  if (previous) {
    imageCacheBytes = Math.max(0, imageCacheBytes - Number(previous.size || previous.body?.length || 0));
    imageCache.delete(normalizedKey);
  }
  const entry = {
    body,
    mime,
    size: body.length,
    expiresAt: Date.now() + IMAGE_CACHE_TTL_MS,
  };
  imageCache.set(normalizedKey, entry);
  imageCacheBytes += entry.size;
  pruneImageCache();
  return imageCache.has(normalizedKey);
}

function clearImageCache() {
  imageCache.clear();
  imageCacheBytes = 0;
}

function claimImageCacheFlight(key) {
  if (!key || MAX_IMAGE_CACHE_BYTES <= 0 || MAX_IMAGE_CACHE_ENTRY_BYTES <= 0) {
    return { owner: false, flight: null };
  }
  const normalizedKey = String(key);
  const existing = imageCacheFlights.get(normalizedKey);
  if (existing) return { owner: false, flight: existing };
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  const flight = { promise, resolve };
  imageCacheFlights.set(normalizedKey, flight);
  return { owner: true, flight };
}

function finishImageCacheFlight(key, flight, entry = null) {
  if (!flight) return;
  const normalizedKey = String(key || '');
  if (normalizedKey && imageCacheFlights.get(normalizedKey) === flight) {
    imageCacheFlights.delete(normalizedKey);
  }
  flight.resolve(entry || null);
}

function imageCacheStats() {
  pruneImageCache();
  return {
    entries: imageCache.size,
    bytes: imageCacheBytes,
    maxBytes: MAX_IMAGE_CACHE_BYTES,
    maxEntryBytes: MAX_IMAGE_CACHE_ENTRY_BYTES,
  };
}

const imageFailureCache = new Map();

// 键只取图片来源（path 或 u），忽略前端的 _jmw_retry 等重试参数。
function imageFailureKey(abs, upath) {
  if (abs) return `u:${abs}`;
  if (!upath) return '';
  return `p:${upath.startsWith('/') ? upath : '/' + upath}`;
}

function getImageFailure(key, now = Date.now()) {
  if (!key) return null;
  const hit = imageFailureCache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= now) {
    imageFailureCache.delete(key);
    return null;
  }
  return hit;
}

function rememberImageFailure(key, status, message, type, now = Date.now(), upstreamHost = '') {
  if (!key || !CACHEABLE_IMAGE_FAILURES.has(type)) return false;
  imageFailureCache.delete(key);
  imageFailureCache.set(key, {
    status, message, type, upstreamHost: String(upstreamHost || ''),
    expiresAt: now + IMAGE_FAILURE_CACHE_TTL_MS,
  });
  while (imageFailureCache.size > IMAGE_FAILURE_CACHE_LIMIT) {
    imageFailureCache.delete(imageFailureCache.keys().next().value);
  }
  return true;
}

function clearImageFailureCache() {
  imageFailureCache.clear();
}

/** 从请求入口开始监听客户端断开，便于取消 DNS、fetch 和响应体读取。 */
function bindClientAbort(res) {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded && !controller.signal.aborted) {
      controller.abort(clientDisconnectError());
    }
  };
  res.once('close', onClose);
  if (res.destroyed) onClose();
  return {
    signal: controller.signal,
    cleanup: () => res.off('close', onClose),
  };
}

/** 将客户端取消与单次上游 deadline 合并，信号保持到响应体消费完成。 */
function linkedTimeoutSignal(timeoutMs, parentSignal) {
  const controller = new AbortController();
  const ms = Math.max(1, Math.floor(Number(timeoutMs) || 0));
  const onParentAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort(parentSignal.reason instanceof Error ? parentSignal.reason : clientDisconnectError());
    }
  };
  if (parentSignal) {
    if (parentSignal.aborted) onParentAbort();
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    if (!controller.signal.aborted) {
      controller.abort(taggedImageError('图片获取超时', 504, 'timeout'));
    }
  }, ms);
  return {
    signal: controller.signal,
    disarmTimeout() {
      clearTimeout(timer);
    },
    cleanup() {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    },
  };
}

async function cancelBody(response) {
  try { if (response && response.body) await response.body.cancel(); } catch (_) {}
}

function validateImageUrl(url) {
  let u;
  try {
    u = url instanceof URL ? url : new URL(url);
  } catch (_) {
    throw new ApiError('非法图片地址', 400);
  }
  if (u.protocol !== 'https:' || u.username || u.password) {
    throw new ApiError('图片地址必须使用无用户信息的 HTTPS', 400);
  }
  const origin = settings.normalizeHost(u.origin);
  if (!origin || !settings.imageHosts().includes(origin)) {
    throw new ApiError('图片域名不在白名单内：' + u.host, 403);
  }
  u.hash = '';
  return u;
}

/**
 * 封面请求通常来自 albums/library/album/novels 路径；章节正文位于 photos，
 * 不纳入进程缓存，避免一章数百张原图把内存预算吃满。
 */
function isCoverImagePath(pathname) {
  const value = String(pathname || '');
  if (!value.startsWith('/') || value.includes('\\')) return false;
  // URL 规范化会折叠点段；缓存分类前先拒绝原始/编码后的点段，避免把
  // /media/albums/../photos 下的正文误放进封面缓存。
  for (const segment of value.split('?', 1)[0].split('/')) {
    let decoded;
    try { decoded = decodeURIComponent(segment); } catch (_) { return false; }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) return false;
  }
  return /^\/media\/(?:albums|library\/album|novels)\//i.test(value);
}

function imageCacheKeyForPath(value) {
  const raw = String(value || '');
  const p = raw.startsWith('/') ? raw : `/${raw}`;
  const pathname = p.split('?', 1)[0];
  return isCoverImagePath(pathname) ? `path:${p}` : '';
}

function imageCacheKeyForUrl(value) {
  try {
    const url = validateImageUrl(value);
    return isCoverImagePath(url.pathname) ? `url:${url.href}` : '';
  } catch (_) {
    return '';
  }
}

function cacheKeyForFetchedImage(requestedKey, finalUrl) {
  if (!requestedKey || !finalUrl) return '';
  try {
    const url = validateImageUrl(finalUrl);
    return isCoverImagePath(url.pathname) ? requestedKey : '';
  } catch (_) {
    return '';
  }
}

function sendCachedImage(res, entry, cacheDays) {
  if (!entry || res.destroyed) return false;
  const trace = imageTrace(res);
  if (trace) {
    trace.cache_hit = true;
    trace.bytes = entry.body.length;
  }
  res.writeHead(200, baseHeaders({
    'Cache-Control': imageCacheControl(cacheDays),
    'Content-Type': entry.mime,
    'Content-Length': entry.body.length,
    'X-JMW-Image-Cache': 'HIT',
  }));
  res.end(entry.body);
  return true;
}

async function waitForImageCacheFlight(flight, signal) {
  if (!flight) return null;
  if (!signal) return flight.promise;
  if (signal.aborted) return null;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(value || null);
    };
    const onAbort = () => finish(null);
    signal.addEventListener('abort', onAbort, { once: true });
    flight.promise.then(finish, () => finish(null));
  });
}

async function serveImageCacheFlight(res, key, cacheDays, signal) {
  if (!key) return false;
  const flight = imageCacheFlights.get(String(key));
  if (!flight) return false;
  const entry = await waitForImageCacheFlight(flight, signal);
  if (!entry || (signal && signal.aborted) || res.destroyed) return false;
  return sendCachedImage(res, entry, cacheDays);
}

/** 手动跟随重定向，每一跳都重新验证 HTTPS 与精确 origin 白名单。 */
async function fetchImageResponse(urlStr, timeoutMs, dnsLookup, clientSignal, trace) {
  let current = validateImageUrl(urlStr);
  // 预检和实际 socket 使用同一个 resolver。outboundFetch 还会再次校验并把
  // 第二次得到的安全地址集固定给 TLS 连接，以消除校验后的 DNS TOCTOU。
  const effectiveLookup = dnsLookup || features.dohLookup;
  const deadline = Date.now() + timeoutMs;
  for (let hop = 0; hop <= MAX_IMAGE_REDIRECTS; hop++) {
    setImageTraceHost(trace, current);
    throwIfAborted(clientSignal);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ApiError('图片获取超时', 504);
    // 紧邻 fetch 对每一跳的当前 DNS A/AAAA 做非公网拒绝。
    const dnsStarted = Date.now();
    let validatedAddresses;
    try {
      validatedAddresses = await assertPublicUrl(current, effectiveLookup, remaining, clientSignal);
    } catch (error) {
      if (error && !error.imageFailureType && /DNS|解析|地址族/.test(String(error.message || ''))) {
        error.imageFailureType = 'dns';
      }
      throw error;
    } finally {
      addImageTraceDuration(trace, 'dns_ms', dnsStarted);
    }
    throwIfAborted(clientSignal);
    const fetchRemaining = deadline - Date.now();
    if (fetchRemaining <= 0) throw new ApiError('图片获取超时', 504);
    const linked = linkedTimeoutSignal(fetchRemaining, clientSignal);
    let response;
    try {
      response = await features.outboundFetch(current.href, {
        headers: { 'User-Agent': 'okhttp/4.9.3', Referer: current.origin + '/' },
        signal: linked.signal,
        redirect: 'manual',
        jmwLookup: effectiveLookup,
        jmwValidatedAddresses: validatedAddresses,
        jmwValidatedHost: current.hostname.replace(/^\[|\]$/g, '').toLowerCase(),
        jmwTrace: trace,
      });
    } catch (e) {
      linked.cleanup();
      if (linked.signal.aborted && linked.signal.reason instanceof Error) throw linked.signal.reason;
      throw e;
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await cancelBody(response);
      linked.cleanup();
      if (!location) throw taggedImageError('图片重定向缺少 Location', 502, 'redirect');
      if (hop >= MAX_IMAGE_REDIRECTS) throw taggedImageError('图片重定向次数过多', 502, 'redirect');
      current = validateImageUrl(new URL(location, current));
      continue;
    }
    return {
      response,
      finalUrl: current,
      signal: linked.signal,
      disarmTimeout: linked.disarmTimeout,
      cleanup: linked.cleanup,
    };
  }
  throw taggedImageError('图片重定向次数过多', 502, 'redirect');
}

async function rasterResponseInfo(response) {
  if (!response.body) throw taggedImageError('上游图片响应为空', 502, 'upstream_body');
  const mime = (response.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
  if (!SAFE_RASTER_MIME.has(mime)) {
    await cancelBody(response);
    throw taggedImageError(`上游返回了非安全栅格图片类型：${mime || '未知'}`, 415, 'mime');
  }
  const lengthHeader = response.headers.get('content-length');
  const declared = lengthHeader === null ? NaN : Number(lengthHeader);
  if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
    await cancelBody(response);
    throw taggedImageError(`图片超过 ${Math.floor(MAX_IMAGE_BYTES / 1024 / 1024)} MiB 上限`, 413, 'too_large');
  }
  return { mime };
}

/** 只接收安全栅格图片 MIME，并对解压后实际读取字节数设硬上限。 */
async function readRasterImage(response) {
  const { mime } = await rasterResponseInfo(response);

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_IMAGE_BYTES) {
        await reader.cancel();
        throw taggedImageError(`图片超过 ${Math.floor(MAX_IMAGE_BYTES / 1024 / 1024)} MiB 上限`, 413, 'too_large');
      }
      chunks.push(Buffer.from(value));
    }
  } catch (e) {
    try { await reader.cancel(); } catch (_) {}
    if (e instanceof ApiError) throw e;
    throw taggedImageError('读取上游图片失败', 502, 'body', { cause: e });
  }
  return { mime, body: Buffer.concat(chunks, total) };
}

function waitForDrain(res, signal, timeoutMs = IMAGE_DRAIN_TIMEOUT) {
  if (res.destroyed) return Promise.reject(new Error('客户端已断开'));
  if (signal && signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('请求已取消'));
  }
  return new Promise((resolve, reject) => {
    let timer;
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onClose);
      res.off('error', onError);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (timer) clearTimeout(timer);
    };
    const onDrain = () => { cleanup(); resolve(); };
    const onClose = () => { cleanup(); reject(new Error('客户端已断开')); };
    const onError = (error) => { cleanup(); reject(error); };
    const onAbort = () => {
      cleanup();
      reject(signal.reason instanceof Error ? signal.reason : new Error('请求已取消'));
    };
    res.once('drain', onDrain);
    res.once('close', onClose);
    res.once('error', onError);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      cleanup();
      reject(new Error('客户端读取图片超时'));
    }, Math.max(1, Math.floor(Number(timeoutMs) || IMAGE_DRAIN_TIMEOUT)));
  });
}

/** 带实际字节上限和 Node 写入背压的流式图片转发。 */
function imageCacheControl(cacheDays, accessProtected = !!ACCESS_PASSWORD) {
  // /api/img 在开启访问口令时依赖 Cookie 鉴权。标成 public 会允许 Nginx/CDN
  // 等共享缓存把认证用户的响应直接返回给未认证访客，绕过回源鉴权。
  return `${accessProtected ? 'private' : 'public'}, max-age=${cacheDays * 86400}, immutable`;
}

async function sendUpstreamImage(
  res,
  response,
  cacheDays,
  requestSignal,
  drainTimeoutMs = IMAGE_DRAIN_TIMEOUT,
  cacheKey = '',
  streamOptions = {},
) {
  const { mime } = await rasterResponseInfo(response);
  const reader = response.body.getReader();
  const trace = imageTrace(res);
  let total = 0;
  let cacheable = !!(cacheKey && MAX_IMAGE_CACHE_BYTES > 0 && MAX_IMAGE_CACHE_ENTRY_BYTES > 0);
  const cacheChunks = [];
  let cacheTotal = 0;
  const chunkTimeoutMs = Math.max(0, Number(streamOptions && streamOptions.chunkTimeoutMs) || 0);
  const deadlineAt = Math.max(0, Number(streamOptions && streamOptions.deadlineAt) || 0);
  let clientClosed = res.destroyed || isClientDisconnectError(requestSignal && requestSignal.reason);
  const onClose = () => {
    if (res.writableEnded) return;
    if (trace && trace.server_aborted) return;
    clientClosed = true;
    if (trace) trace.client_aborted = true;
    reader.cancel().catch(() => {});
  };
  const onAbort = () => {
    if (isClientDisconnectError(requestSignal.reason)) {
      clientClosed = true;
      if (trace && !trace.server_aborted) trace.client_aborted = true;
    }
    reader.cancel().catch(() => {});
  };
  const readChunkWithBudget = async () => {
    const now = Date.now();
    if (deadlineAt > 0 && now >= deadlineAt) {
      throw taggedImageError('图片流传输超过总时间预算', 504, 'timeout');
    }
    const budgetMs = deadlineAt > 0 && chunkTimeoutMs > 0
      ? Math.max(1, Math.min(chunkTimeoutMs, deadlineAt - now))
      : (chunkTimeoutMs > 0 ? chunkTimeoutMs : (deadlineAt > 0 ? Math.max(1, deadlineAt - now) : 0));
    let timer;
    try {
      if (!budgetMs) return await reader.read();
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(taggedImageError('读取上游图片超时', 504, 'timeout')), budgetMs);
        timer.unref?.();
      });
      return await Promise.race([reader.read(), timeoutPromise]);
    } finally {
      clearTimeout(timer);
      addImageTraceDuration(trace, 'read_ms', now);
    }
  };
  res.once('close', onClose);
  if (requestSignal) requestSignal.addEventListener('abort', onAbort, { once: true });

  try {
    if (clientClosed) {
      await reader.cancel();
      return;
    }
    throwIfAborted(requestSignal);
    // 先读一块：如果上游在任何字节前就失败，仍能返回结构化 502/换线。
    let part;
    do {
      part = await readChunkWithBudget();
      throwIfAborted(requestSignal);
      if (clientClosed) return;
      if (part.done) throw taggedImageError('上游图片响应为空', 502, 'upstream_body');
    } while (!part.value.byteLength);
    total = part.value.byteLength;
    if (total > MAX_IMAGE_BYTES) {
      throw taggedImageError(`图片超过 ${Math.floor(MAX_IMAGE_BYTES / 1024 / 1024)} MiB 上限`, 413, 'too_large');
    }
    // 收到非空首块即解除首包定时器；不要让快速换线预算截断正常的大图。
    if (streamOptions && typeof streamOptions.onFirstChunk === 'function') {
      streamOptions.onFirstChunk();
    }

    res.writeHead(200, baseHeaders({
      'Cache-Control': imageCacheControl(cacheDays),
      'Content-Type': mime,
      'X-JMW-Image-Cache': cacheKey ? 'MISS' : 'BYPASS',
      // fetch 可能已解压响应体，不能直接转发上游 Content-Length。
    }));

    while (!part.done) {
      const chunk = Buffer.from(part.value);
      if (trace) trace.bytes = total;
      if (cacheable) {
        cacheTotal += chunk.length;
        if (cacheTotal <= MAX_IMAGE_CACHE_ENTRY_BYTES) cacheChunks.push(chunk);
        else {
          // 超过单项缓存预算后立即释放已收集的块；正文仍按流式方式转发。
          cacheable = false;
          cacheChunks.length = 0;
          cacheTotal = 0;
        }
      }
      if (!res.write(chunk)) {
        const draining = Date.now();
        try {
          const budget = deadlineAt ? Math.min(drainTimeoutMs, Math.max(1, deadlineAt - draining)) : drainTimeoutMs;
          await waitForDrain(res, requestSignal, budget);
        } catch (error) {
          if (clientClosed || requestSignal?.aborted) throw error;
          throw taggedImageError('客户端读取图片超时或写入失败', 504, 'downstream', { cause: error });
        } finally {
          addImageTraceDuration(trace, 'drain_ms', draining);
        }
      }
      part = await readChunkWithBudget();
      throwIfAborted(requestSignal);
      if (clientClosed) return;
      if (!part.done) {
        total += part.value.byteLength;
        if (total > MAX_IMAGE_BYTES) {
          await reader.cancel();
          throw taggedImageError(`图片超过 ${Math.floor(MAX_IMAGE_BYTES / 1024 / 1024)} MiB 上限`, 413, 'too_large');
        }
      }
    }
    if (!res.destroyed) {
      res.end();
      if (cacheable && cacheChunks.length && cacheTotal > 0) {
        setImageCache(cacheKey, { mime, body: Buffer.concat(cacheChunks, cacheTotal) });
      }
    }
  } catch (e) {
    try { await reader.cancel(); } catch (_) {}
    if (clientClosed) return;
    if (e instanceof ApiError) throw e;
    // 保留底层错误类型供调用方区分（HTTP 层会统一脱敏）；不直接把该
    // message 写入图片完成日志或返回浏览器。
    throw taggedImageError(`读取上游图片失败：${e.message || '响应流异常'}`, 502,
      res.headersSent ? 'body' : 'upstream_body', { cause: e });
  } finally {
    res.off('close', onClose);
    if (requestSignal) requestSignal.removeEventListener('abort', onAbort);
  }
}

function imageErrorStatus(e) {
  const candidate = e instanceof ApiError ? Number(e.code) : NaN;
  return Number.isInteger(candidate) && candidate >= 400 && candidate < 600 ? candidate : 502;
}

function publicErrorMessage(error, fallback) {
  return error instanceof ApiError && error.expose === true
    ? (error.publicMessage || error.message || fallback)
    : fallback;
}

const IMAGE_HOST_FAILURE_BASE_MS = 5000;
const IMAGE_HOST_FAILURE_MAX_MS = 2 * 60 * 1000;
const IMAGE_HOST_HEALTH_LIMIT = 200;
const imageHostHealth = new Map();
// 跨请求记录线路质量，优先选择近期低延迟且成功率高的图片域名。
const imageHostStats = new Map();
const TRANSIENT_IMAGE_FAILURES = new Set([
  'dns', 'connect', 'tls', 'timeout', 'network', 'upstream_body', 'http_retryable', 'http_429', 'http_5xx',
]);

function underlyingErrorCode(error) {
  let current = error;
  for (let depth = 0; current && depth < 4; depth++, current = current.cause) {
    const code = String(current.code || '').toUpperCase();
    if (/^[A-Z0-9_]{1,64}$/.test(code)) return code;
  }
  return '';
}

function classifyImageFailure(errorOrStatus) {
  if (typeof errorOrStatus === 'number') {
    if (errorOrStatus === 408 || errorOrStatus === 425) return 'http_retryable';
    if (errorOrStatus === 429) return 'http_429';
    if (errorOrStatus >= 500) return 'http_5xx';
    return errorOrStatus >= 400 ? 'upstream_http' : '';
  }
  const error = errorOrStatus || {};
  if (error.imageFailureType && error.imageFailureType !== 'body') return error.imageFailureType;
  const code = underlyingErrorCode(error);
  if (['EAI_AGAIN', 'ENOTFOUND', 'ENODATA', 'EAI_FAIL'].includes(code)) return 'dns';
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return 'timeout';
  if (/^(?:ERR_TLS_|CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE)/.test(code)) return 'tls';
  if ([
    'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE',
    'ERR_SOCKET_CLOSED', 'UND_ERR_SOCKET',
  ].includes(code)) return 'connect';
  if (error.imageFailureType) return error.imageFailureType;
  const status = imageErrorStatus(error);
  if (status === 408 || status === 425 || status === 504) return 'timeout';
  if (status === 429) return 'http_429';
  if (status >= 500) return 'http_5xx';
  if (status === 413) return 'too_large';
  if (status === 415) return 'mime';
  if (status === 400 || status === 403) return 'security';
  return 'internal';
}

function isTransientImageFailure(errorOrStatus) {
  return TRANSIENT_IMAGE_FAILURES.has(classifyImageFailure(errorOrStatus));
}

function normalizedImageHost(host) {
  return settings.normalizeHost(String(host || ''));
}

function pruneImageHostHealth() {
  while (imageHostHealth.size > IMAGE_HOST_HEALTH_LIMIT) {
    imageHostHealth.delete(imageHostHealth.keys().next().value);
  }
}

/** 指数退避开启熔断；到期后只允许一个半开探测请求。 */
function markImageHostFailed(host, errorOrStatus, ttlMs) {
  const normalized = normalizedImageHost(host);
  if (!normalized || !isTransientImageFailure(errorOrStatus)) return false;
  const previous = imageHostHealth.get(normalized);
  const failures = Math.min(8, Math.max(0, Number(previous?.failures) || 0) + 1);
  const exponential = Math.min(IMAGE_HOST_FAILURE_MAX_MS, IMAGE_HOST_FAILURE_BASE_MS * (2 ** (failures - 1)));
  const delay = ttlMs === undefined ? exponential : Math.max(1000, Math.min(IMAGE_HOST_FAILURE_MAX_MS, Number(ttlMs) || 0));
  imageHostHealth.delete(normalized);
  imageHostHealth.set(normalized, {
    failures,
    openUntil: Date.now() + delay,
    probeInFlight: false,
  });
  pruneImageHostHealth();
  return true;
}

function markImageHostHealthy(host) {
  const normalized = normalizedImageHost(host);
  if (normalized) imageHostHealth.delete(normalized);
}

function releaseImageHostProbe(host) {
  const normalized = normalizedImageHost(host);
  const health = normalized && imageHostHealth.get(normalized);
  if (health && health.probeInFlight) health.probeInFlight = false;
}

function clearImageHostHealth() {
  imageHostHealth.clear();
  imageHostStats.clear();
}

function noteImageHostResult(host, durationMs, success, now = Date.now()) {
  const normalized = normalizedImageHost(host);
  if (!normalized) return;
  const previous = imageHostStats.get(normalized) || { latency: 1000, failures: 0, samples: 0 };
  const duration = Math.max(1, Math.min(30_000, Number(durationMs) || 1));
  const samples = Math.min(100, previous.samples + 1);
  const latency = previous.samples ? previous.latency * 0.7 + duration * 0.3 : duration;
  const failures = Math.max(0, Math.min(1, previous.failures * 0.7 + (success ? 0 : 1) * 0.3));
  imageHostStats.delete(normalized);
  imageHostStats.set(normalized, {
    latency, failures, samples,
    lastSuccess: success ? now : 0,
    previousSuccess: success ? previous.lastSuccess || 0 : 0,
  });
  while (imageHostStats.size > IMAGE_HOST_HEALTH_LIMIT) {
    imageHostStats.delete(imageHostStats.keys().next().value);
  }
}

function imageHostScore(host) {
  const stat = imageHostStats.get(normalizedImageHost(host));
  if (!stat || stat.samples < 2) return null;
  // 失败率比少量延迟差异更重要，避免继续把请求送往不稳定线路。
  return stat.latency * (1 + stat.failures * 8);
}

function imageRouteDuration(elapsedMs, drainMs) {
  return Math.max(1, elapsedMs - (drainMs || 0));
}

// 不并发抢跑，也不提前截断唯一线路。只在还有近期实测快速的健康备线时
// 缩短首次等待，后续各跳仍受总预算、白名单、熔断与最大次数约束。
function imageAttemptBudget(candidates, host, attempts, remaining, now = Date.now()) {
  const backup = attempts === 1 && candidates.some((target) => {
    const other = target.origin || target;
    if (other === host || imageHostHealth.has(other)) return false;
    const stats = imageHostStats.get(other);
    return stats?.previousSuccess > 0 && stats.previousSuccess > now - IMAGE_BACKUP_FRESH_MS
      && imageHostScore(other) < 2500;
  });
  return Math.min(remaining, backup ? IMAGE_FIRST_CHUNK_WITH_BACKUP : IMAGE_FIRST_CHUNK_TIMEOUT);
}

function orderImageCandidates(candidates) {
  const list = Array.isArray(candidates) ? candidates.slice() : [];
  return list.map((target, index) => ({
    target, index, score: imageHostScore(target?.origin || target),
  })).sort((a, b) => {
    if (a.score === null && b.score === null) return a.index - b.index;
    if (a.score === null) return 1;
    if (b.score === null) return -1;
    return a.score - b.score || a.index - b.index;
  }).map((row) => row.target);
}

function reserveImageHost(host, now = Date.now()) {
  const normalized = normalizedImageHost(host);
  if (!normalized) return false;
  const health = imageHostHealth.get(normalized);
  if (!health) return true;
  if (now < health.openUntil || health.probeInFlight) return false;
  health.probeInFlight = true;
  return true;
}

function noteImageAttempt(trace, attempts) {
  if (trace) trace.retry_count = Math.max(0, attempts - 1);
}

function noteImageFailure(res, errorOrStatus) {
  const trace = imageTrace(res);
  const type = classifyImageFailure(errorOrStatus);
  if (trace) trace.error_type = type;
  if (typeof errorOrStatus === 'number') return type;
  if (errorOrStatus instanceof ApiError && errorOrStatus.expose === true) return type;
  const code = underlyingErrorCode(errorOrStatus);
  const fields = [
    `request_id=${trace?.request_id || 'unknown'}`,
    `error_type=${type}`,
    `upstream_host=${trace?.upstream_host || ''}`,
  ];
  if (code) fields.push(`error_code=${code}`);
  // 不输出 Error 对象或 message；其中可能包含签名 URL、查询参数或内部地址。
  console.error(`[image] ${fields.join(' ')}`);
  return type;
}

function imageUrlCandidates(value) {
  const original = validateImageUrl(value);
  const candidates = [original];
  for (const host of settings.imageHosts()) {
    if (host === original.origin) continue;
    const candidate = new URL(`${original.pathname}${original.search}`, host);
    candidates.push(validateImageUrl(candidate));
  }
  return orderImageCandidates(candidates);
}

async function proxyImage(res, urlStr, cacheDays = 7, clientSignal) {
  const cacheKey = imageCacheKeyForUrl(urlStr);
  const cached = getImageCache(cacheKey);
  if (cached) {
    sendCachedImage(res, cached, cacheDays);
    return;
  }
  if (await serveImageCacheFlight(res, cacheKey, cacheDays, clientSignal)) return;
  let cacheFlight = null;
  if (cacheKey) {
    const claim = claimImageCacheFlight(cacheKey);
    if (!claim.owner) {
      if (await serveImageCacheFlight(res, cacheKey, cacheDays, clientSignal)) return;
      // 前一个请求未能缓存（例如图片超过单项预算），当前请求接管回源。
      const retryClaim = claimImageCacheFlight(cacheKey);
      if (retryClaim.owner) cacheFlight = retryClaim.flight;
    } else {
      cacheFlight = claim.flight;
    }
  }
  const trace = imageTrace(res);
  const failureKey = imageFailureKey(urlStr, '');
  const deadline = Date.now() + IMAGE_PATH_TOTAL_TIMEOUT;
  let attempts = 0;
  let definitiveFailures = 0;
  let lastError = null;
  let lastStatus = 502;
  try {
    const candidates = imageUrlCandidates(urlStr);
    for (const target of candidates) {
      if ((clientSignal && clientSignal.aborted) || res.destroyed) return;
      if (attempts >= MAX_IMAGE_HOST_ATTEMPTS || definitiveFailures >= IMAGE_DEFINITIVE_FAILURE_LIMIT) break;
      const host = target.origin;
      if (!reserveImageHost(host)) continue;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        releaseImageHostProbe(host);
        lastError = taggedImageError('图片获取总时间已超限', 504, 'timeout');
        lastStatus = 504;
        break;
      }
      attempts++;
      noteImageAttempt(trace, attempts);
      setImageTraceHost(trace, target);
      const attemptStarted = Date.now();
      let fetched;
      let hostHealthy = false;
      try {
        fetched = await fetchImageResponse(
          target, imageAttemptBudget(candidates, host, attempts, remaining), undefined, clientSignal, trace,
        );
        const { response } = fetched;
        if (!response.ok) {
          await cancelBody(response);
          lastError = response.status;
          noteImageFailure(res, response.status);
          if (isTransientImageFailure(response.status)) {
            markImageHostFailed(host, response.status);
            continue;
          }
          markImageHostHealthy(host);
          const message = `图片获取失败（HTTP ${response.status}）`;
          rememberImageFailure(failureKey, 502, message, trace?.error_type, Date.now(), trace?.upstream_host);
          return sendJson(res, 502, { error: message });
        }
        if (trace) trace.error_type = '';
        await sendUpstreamImage(
          res, response, cacheDays, fetched.signal, IMAGE_DRAIN_TIMEOUT,
          cacheKeyForFetchedImage(cacheKey, fetched.finalUrl),
          {
            onFirstChunk: () => fetched.disarmTimeout?.(),
            chunkTimeoutMs: IMAGE_STREAM_IDLE_TIMEOUT,
            deadlineAt: deadline,
          },
        );
        if (clientSignal?.aborted || trace?.client_aborted || !res.writableEnded) return;
        markImageHostHealthy(host);
        hostHealthy = true;
        settings.setPreferredImageHost(host);
        return;
      } catch (error) {
        if ((clientSignal && clientSignal.aborted) || isClientDisconnectError(error) || res.destroyed) return;
        lastError = error;
        lastStatus = imageErrorStatus(error);
        const failureType = noteImageFailure(res, error);
        if (res.headersSent) {
          if (trace) trace.server_aborted = true;
          if (isTransientImageFailure(error)) markImageHostFailed(host, error);
          if (!res.destroyed) res.destroy();
          return;
        }
        if (isTransientImageFailure(error)) {
          markImageHostFailed(host, error);
          continue;
        }
        // 单一 CDN 边缘节点偶发返回 HTTP 200 HTML 挑战页（415 mime）或异常 30x 降级重定向
        // （初始 URL 已在入参处通过白名单校验，此处 security/redirect 均来自上游重定向跳）：
        // 不将该节点标为健康，继续尝试备用图片域名；达到一致拒绝阈值后才写入短期负缓存。
        if (failureType === 'mime' || failureType === 'redirect' || failureType === 'security') {
          definitiveFailures++;
          continue;
        }
        markImageHostHealthy(host);
        const message = publicErrorMessage(error, '图片获取失败');
        rememberImageFailure(failureKey, lastStatus, message, trace?.error_type, Date.now(), trace?.upstream_host);
        return sendJson(res, lastStatus, { error: message });
      } finally {
        if (!clientSignal?.aborted && !trace?.client_aborted && trace?.error_type !== 'downstream') {
          noteImageHostResult(host, imageRouteDuration(Date.now() - attemptStarted, trace?.drain_ms), hostHealthy);
        }
        if (fetched) fetched.cleanup();
        if (!hostHealthy) releaseImageHostProbe(host);
      }
    }
    if ((clientSignal && clientSignal.aborted) || res.destroyed) return;
    if (!attempts && trace) trace.error_type = 'circuit_open';
    const finalMessage = publicErrorMessage(lastError, '图片获取失败');
    if (attempts > 0 && definitiveFailures >= Math.min(IMAGE_DEFINITIVE_FAILURE_LIMIT, attempts)) {
      rememberImageFailure(failureKey, lastStatus, finalMessage, trace?.error_type, Date.now(), trace?.upstream_host);
    }
    if (!res.headersSent) sendJson(res, lastStatus, {
      error: finalMessage,
    });
  } catch (error) {
    if ((clientSignal && clientSignal.aborted) || isClientDisconnectError(error) || res.destroyed) return;
    noteImageFailure(res, error);
    if (!res.headersSent) sendJson(res, imageErrorStatus(error), {
      error: publicErrorMessage(error, '图片获取失败'),
    });
    else {
      if (trace) trace.server_aborted = true;
      res.destroy();
    }
  } finally {
    if (cacheFlight) finishImageCacheFlight(cacheKey, cacheFlight, getImageCache(cacheKey));
  }
}

/** path 形式：在图片域名列表中依次尝试（记住成功的域名） */
async function proxyImagePath(res, p, clientSignal) {
  if (!/^\/media\//.test(p)) return sendJson(res, 400, { error: '非法路径' });
  const cacheKey = imageCacheKeyForPath(p);
  const cached = getImageCache(cacheKey);
  if (cached) {
    sendCachedImage(res, cached, 1);
    return;
  }
  if (await serveImageCacheFlight(res, cacheKey, 1, clientSignal)) return;
  let cacheFlight = null;
  if (cacheKey) {
    const claim = claimImageCacheFlight(cacheKey);
    if (!claim.owner) {
      if (await serveImageCacheFlight(res, cacheKey, 1, clientSignal)) return;
      const retryClaim = claimImageCacheFlight(cacheKey);
      if (retryClaim.owner) cacheFlight = retryClaim.flight;
    } else {
      cacheFlight = claim.flight;
    }
  }
  try {
    const hosts = orderImageCandidates(settings.imageHosts());
    const trace = imageTrace(res);
    const now = Date.now();
    const deadline = now + IMAGE_PATH_TOTAL_TIMEOUT;
    let lastError = '所有图片域名均无法获取该资源';
    let lastStatus = 502;
    let attempts = 0;
    // 网络/5xx 是线路问题，换线有意义；4xx、非图片 MIME 等说明资源本身
    // 被拒绝，多条线路一致时继续遍历全部线路只会延长失败并占用槽位。
    let definitiveFailures = 0;
    const failureKey = imageFailureKey('', p);
    for (const host of hosts) {
      if (clientSignal && clientSignal.aborted) return;
      if (attempts >= MAX_IMAGE_HOST_ATTEMPTS || definitiveFailures >= IMAGE_DEFINITIVE_FAILURE_LIMIT) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        lastError = '图片获取总时间已超限';
        lastStatus = 504;
        break;
      }
      if (!reserveImageHost(host)) continue;
      attempts++;
      noteImageAttempt(trace, attempts);
      setImageTraceHost(trace, host);
      const attemptStarted = Date.now();
      let fetched;
      let hostHealthy = false;
      try {
        const target = host.replace(/\/+$/, '') + p;
        fetched = await fetchImageResponse(
          target, imageAttemptBudget(hosts, host, attempts, remaining), undefined, clientSignal, trace,
        );
        const { response } = fetched;
        if (!response.ok) {
          lastError = `HTTP ${response.status}`;
          await cancelBody(response);
          noteImageFailure(res, response.status);
          if (isTransientImageFailure(response.status)) markImageHostFailed(host, response.status);
          else {
            markImageHostHealthy(host);
            definitiveFailures++;
          }
          continue;
        }
        if (trace) trace.error_type = '';
        await sendUpstreamImage(
          res, response, 1, fetched.signal, IMAGE_DRAIN_TIMEOUT,
          cacheKeyForFetchedImage(cacheKey, fetched.finalUrl),
          {
            onFirstChunk: () => fetched.disarmTimeout?.(),
            chunkTimeoutMs: IMAGE_STREAM_IDLE_TIMEOUT,
            deadlineAt: deadline,
          },
        );
        if (clientSignal?.aborted || trace?.client_aborted || !res.writableEnded) return;
        markImageHostHealthy(host);
        hostHealthy = true;
        settings.setPreferredImageHost(host);
        return;
      } catch (e) {
        if ((clientSignal && clientSignal.aborted) || isClientDisconnectError(e) || res.destroyed) return;
        // 流式转发已发出 200 后无法再切换域名或改写 JSON 错误。
        if (res.headersSent) {
          if (trace) trace.server_aborted = true;
          noteImageFailure(res, e);
          if (isTransientImageFailure(e)) markImageHostFailed(host, e);
          if (!res.destroyed) res.destroy();
          return;
        }
        if (!(e instanceof ApiError) || e.expose !== true) {
          noteImageFailure(res, e);
          lastError = '图片获取失败';
        } else {
          noteImageFailure(res, e);
          lastError = publicErrorMessage(e, lastError);
        }
        lastStatus = imageErrorStatus(e);
        // 网络、超时、上游 5xx/429 才进入短负缓存；MIME/重定向安全拒绝
        // 不污染域名健康状态，避免误伤其他正常资源。
        if (isTransientImageFailure(e)) markImageHostFailed(host, e);
        else {
          const failureType = trace?.error_type;
          if (failureType !== 'mime' && failureType !== 'redirect' && failureType !== 'security') {
            markImageHostHealthy(host);
          }
          definitiveFailures++;
        }
        /* 尝试下一个域名 */
      } finally {
        if (!clientSignal?.aborted && !trace?.client_aborted && trace?.error_type !== 'downstream') {
          noteImageHostResult(host, imageRouteDuration(Date.now() - attemptStarted, trace?.drain_ms), hostHealthy);
        }
        if (fetched) fetched.cleanup();
        if (!hostHealthy) releaseImageHostProbe(host);
      }
    }
    if ((clientSignal && clientSignal.aborted) || res.destroyed) return;
    if (!attempts && trace) trace.error_type = 'circuit_open';
    // 网络线路耗尽或熔断时只返回稳定文案；不把上游状态、内部错误或 URL
    // 细节暴露给浏览器。资源明确存在但被上游拒绝的 4xx 仍保留简短状态。
    const publicLastError = lastStatus >= 500
      ? '图片获取失败'
      : (typeof lastError === 'string' ? lastError : '图片获取失败');
    // 只有每次实际尝试都被明确拒绝（或达到一致拒绝阈值）才短期负缓存；
    // 混有瞬时故障时留给前端重试与线路熔断。
    if (attempts > 0 && definitiveFailures >= Math.min(IMAGE_DEFINITIVE_FAILURE_LIMIT, attempts)) {
      rememberImageFailure(failureKey, lastStatus, publicLastError, trace?.error_type, Date.now(), trace?.upstream_host);
    }
    sendJson(res, lastStatus, { error: publicLastError });
  } finally {
    if (cacheFlight) finishImageCacheFlight(cacheKey, cacheFlight, getImageCache(cacheKey));
  }
}

/* ----------------------------- API 路由 ----------------------------- */

async function proxyEventStream(res, response, signal) {
  let reader = null;
  let onClose = null;
  let closed = false;
  let total = 0;
  try {
    reader = response.body.getReader();
    onClose = () => {
      if (!res.writableEnded) {
        closed = true;
        reader.cancel().catch(() => {});
      }
    };
    res.once('close', onClose);
    res.writeHead(200, baseHeaders({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    }));
    while (!closed) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_AI_STREAM_BYTES) throw new ApiError('AI 流式响应过大', 502);
      if (!res.write(Buffer.from(value))) await waitForDrain(res, signal, 30000);
    }
    if (!closed && !res.destroyed) res.end();
  } finally {
    if (onClose) res.off('close', onClose);
    try { if (reader) await reader.cancel(); } catch (_) {}
    // requestAiStream 把 timeout/父 signal 清理器绑定在 response 上；无论
    // getReader、writeHead、转发还是背压在哪一步失败，都必须在这里释放。
    features.cleanupResponse(response);
  }
}

// 翻译代理独立在 lib/translation-proxy.js：有界准入先于上传、整体截止时间
// 覆盖上传→服务 POST→响应体→结果 GET→结果响应体、空 token 禁用能力。
const translationProxy = createTranslationProxy({
  serviceUrl: TRANSLATION_SERVICE_URL,
  token: TRANSLATION_SERVICE_TOKEN,
  imageMimes: TRANSLATION_IMAGE_MIMES,
  maxPageBytes: TRANSLATION_MAX_PAGE_BYTES,
  fetchImpl: fetch,
  ApiError,
  baseHeaders,
  sendJson,
  ...TRANSLATION_PROXY,
});

async function api(req, res, u, requestSignal) {
  const route = u.pathname.replace(/^\/api/, '');
  const q = u.searchParams;
  // /api/auth 在口令验证前调用；/api/img 只依赖站点门禁和服务端图片白名单。
  // 翻译缓存探测也不依赖 JM 登录态；并发探测不应生成空 jmw_sid 文件。
  const stateless = route === '/auth' || route === '/img'
    || route === '/translation/page' || route === '/translation/job' || route === '/translation/cache'
    || route === '/feedback' || route === '/feedback/manage'
    || route === '/analytics' || route === '/analytics/event';
  const jar = stateless ? { cookiesByOrigin: {}, user: null, apiHost: '' } : ensureJar(req, res);
  if (route === '/me') ensureVisitor(req, res);

  // 数据源由浏览器设置选择，但只能是固定枚举；实际 origin 始终来自服务端白名单。
  const dataSource = settings.normalizeDataSource(String(req.headers['x-jmw-data-source'] || 'mixed'));
  // 只有真实的内容浏览请求才算“有人在用”；/me 轮询、analytics 上报等后台流量不触发预热。
  if (CONTENT_ACTIVITY_ROUTES.has(route)) lastApiActivityAt = Date.now();
  if (route !== '/img' && route !== '/auth') {
    req.jmwApiTrace = {
      request_id: crypto.randomBytes(8).toString('hex'),
      upstream_host: '', retry_count: 0, attempts: 0, upstream_ms: 0, error_type: '',
    };
  }
  // 透传到上游的快捷封装（会话内 API 域名覆盖优先）。
  // 默认不自动改写 jar.apiHost：只有显式认证请求在持有有效 AVS 的精确
  // origin 上成功换线时才提升首选线路，避免公共/匿名请求污染认证选线、
  // 架空跨请求健康冷却或把大量匿名会话变成持久化非空文件。
  const updateRequestTrace = (meta) => {
    if (res.writableEnded || res.destroyed || !req.jmwApiTrace) return;
    const origin = settings.normalizeHost(meta && meta.origin);
    Object.assign(req.jmwApiTrace, {
      upstream_host: hostnameOnly(origin),
      retry_count: Math.max(0, Number(meta && meta.index) || 0),
      upstream_ms: Math.max(0, Number(meta && meta.durationMs) || Number(req.jmwApiTrace.upstream_ms) || 0),
      error_type: '',
    });
  };

  const call = async (opts = {}) => {
    const { onSuccess, rememberHost = false, ...rest } = opts;
    const retained = !stateless && sessions.retainJar(jar);
    // 未登录访客不把持久 jar 暴露给上游 Set-Cookie，避免匿名 AVS/ipm5 污染会话状态与健康度选线。
    const requestJar = jar.user ? jar : { cookiesByOrigin: {}, user: null, apiHost: jar.apiHost };
    try {
      return await upstreamRequest({
        hosts: settings.apiHostsForSource(dataSource, jar.apiHost),
        cookieHosts: settings.allDataSourceHosts(),
        jar: requestJar,
        dnsLookup: features.dohLookup,
        fetchImpl: features.outboundFetch,
        signal: requestSignal,
        ...rest,
        trace: (!res.writableEnded && !res.destroyed) ? req.jmwApiTrace : null,
        onSuccess: async (meta) => {
          let changed = false;
          const origin = settings.normalizeHost(meta && meta.origin);
          updateRequestTrace(meta);
          if (rememberHost && origin && settings.isTrustedApiHost(origin)
              && originHasCookie(jar, origin, 'AVS') && jar.apiHost !== origin) {
            jar.apiHost = origin;
            changed = true;
          }
          if (typeof onSuccess === 'function') await onSuccess(meta);
          if (changed) sessions.scheduleSave(jar);
        },
      });
    } finally {
      if (retained) sessions.releaseJar(jar);
    }
  };

  // 全站访客共享缓存的公共目录/搜索路由：使用无状态匿名 jar 回源，不携带
  // 当前访客 Cookie，也不在 stale-while-revalidate 后台刷新中持有会话对象。
  const callSharedPublic = (pathName, query = {}) => upstreamRequest({
    path: pathName,
    query,
    hosts: settings.apiHostsForSource(dataSource, ''),
    cookieHosts: settings.allDataSourceHosts(),
    jar: anonymousJar(),
    dnsLookup: features.dohLookup,
    fetchImpl: features.outboundFetch,
    signal: null,
    trace: (!res.writableEnded && !res.destroyed) ? req.jmwApiTrace : null,
    onSuccess: async (meta) => { updateRequestTrace(meta); },
  });

  // 401 说明当前 JM 会话已失效，而不是站点访问口令错误。认证 GET 可以
  // 先在其它已有 AVS 的受信 origin 重试；全部失败后清除本地用户状态，
  // 防止 /api/me 继续把已不能使用收藏的旧用户显示成“已登录”。
  const callWithAuthRecovery = async (opts = {}) => {
    const expectedUser = jar.user;
    try {
      return await call({
        rememberHost: opts.rememberHost === undefined ? true : opts.rememberHost,
        retryUnauthorized: opts.retryUnauthorized === undefined ? !!expectedUser : opts.retryUnauthorized,
        ...opts,
      });
    } catch (error) {
      if (error && error.authFailure && expectedUser && jar.user === expectedUser
          && (!error.authOrigin || originHasCookie(jar, error.authOrigin, 'AVS'))) {
        sessions.clearUpstreamAuth(jar);
        error.code = 401;
        error.expose = true;
        error.publicMessage = '登录会话已失效，请重新登录';
      }
      throw error;
    }
  };

  switch (route) {
    /* ---- 基础 ---- */
    case '/config':
      return sendJson(res, 200, {
        apiVersion: API_VERSION,
        apiHosts: settings.apiHosts(jar.apiHost),
        currentApiHost: settings.isTrustedApiHost(jar.apiHost)
          ? settings.normalizeHost(jar.apiHost)
          : (settings.isTrustedApiHost(settings.get().apiHost) ? settings.normalizeHost(settings.get().apiHost) : ''),
        apiHostLocked: settings.isApiHostLocked(),
        dataSource,
        dataSources: {
          builtin: { available: settings.apiHostsForSource('builtin', jar.apiHost).length > 0, hosts: settings.apiHostsForSource('builtin', jar.apiHost).length },
          network: { available: settings.apiHostsForSource('network', jar.apiHost).length > 0, configured: settings.isApiHostLocked() },
          mixed: { available: settings.apiHostsForSource('mixed', jar.apiHost).length > 0, hosts: settings.apiHostsForSource('mixed', jar.apiHost).length },
        },
        imageHosts: settings.imageHosts(),
        // 阅读器在翻译关闭时应完全跳过逐页翻译请求，避免用 503 探测能力。
        // 空 token 与 Python 侧契约一致：缺少令牌即视为能力禁用。
        translation: { available: !!TRANSLATION_SERVICE_URL && !!TRANSLATION_SERVICE_TOKEN },
        hasAccessPassword: !!ACCESS_PASSWORD,
        advanced: {
          ai: features.aiConfig(),
          // DoH 自定义地址和运行策略只经受保护的 /api/doh 返回。
          doh: { available: true },
          localFolders: true,
          offline: true,
        },
      });

    case '/config/api-host': {
      if (settings.isApiHostLocked()) {
        return sendJson(res, 403, { error: 'API 域名已由环境变量 JM_API_BASE 固定，无法修改' });
      }
      if (ACCESS_PASSWORD && !checkAccess(req)) {
        return sendJson(res, 403, { error: '仅限站点管理员修改' });
      }
      const body = await readJsonBody(req);
      const host = settings.normalizeHost(String(body.apiHost || ''));
      if (body.apiHost && !host) {
        return sendJson(res, 400, { error: '仅允许安全的 HTTPS API 域名' });
      }
      if (host && !settings.isTrustedApiHost(host)) {
        return sendJson(res, 400, { error: '只能选择服务器内置或 JM_API_BASE 预先配置的 API 域名' });
      }
      // 保存到当前浏览器会话，不影响其他访客
      jar.apiHost = host;
      sessions.scheduleSave(jar);
      return sendJson(res, 200, { ok: true, apiHosts: settings.apiHosts(jar.apiHost) });
    }

    /* ---- 访问口令 ---- */
    case '/auth': {
      if (!rateLimitIn(authRateBuckets, `auth:${clientIp(req)}`, 10, 5 * 60 * 1000)) {
        return sendJson(res, 429, { error: '尝试次数过多，请 5 分钟后再试' });
      }
      const body = await readJsonBody(req);
      if (checkPassword(String(body.password || ''))) {
        res.setHeader(
          'Set-Cookie',
          `jmw_auth=${authToken()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${cookieSecurity(req)}`
        );
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 401, { error: '口令错误' });
    }

    /* ---- 用户 ---- */
    case '/feedback':
    case '/feedback/manage': {
      const ip = clientIp(req);
      const managing = route === '/feedback/manage';
      const filter = q.get('filter') ?? 'all';
      const adminRead = req.method === 'GET' && filter === 'pending';
      if (managing || adminRead) {
        const denyKey = `feedback-admin-deny:${ip}`;
        const denied = rateBuckets.get(denyKey);
        if (denied && denied.resetAt >= Date.now() && denied.count >= 8) {
          return sendJson(res, 429, { error: '尝试过于频繁，请稍后再试' });
        }
        if (!ownerAllowed(ownerPassword, ACCESS_PASSWORD, req.headers['x-feedback-admin'])) {
          if (!rateLimit(denyKey, 8, 15 * 60_000)) return sendJson(res, 429, { error: '尝试过于频繁' });
          return sendJson(res, 403, { error: '需要独立的留言板站长口令' });
        }
      }
      if (req.method === 'GET') {
        if (!rateLimit(`feedback-read:${ip}`, 120, 60_000)) return sendJson(res, 429, { error: '请求过于频繁' });
        return sendJson(res, 200, await feedbackBoard.list(q.get('page') ?? '1', filter));
      }
      const bucket = managing ? 'admin-write' : 'post';
      if (!rateLimit(`feedback-${bucket}:${ip}`, managing ? 80 : 6, 60_000) ||
          !rateLimit(`feedback-${bucket}:global`, managing ? 160 : 60, 60_000)) {
        return sendJson(res, 429, { error: '操作过于频繁，请稍后重试' });
      }
      const body = await readJsonBody(req, requestSignal, 16 * 1024);
      if (managing) return sendJson(res, 200, await feedbackBoard.manage(body));
      return sendJson(res, 201, await feedbackBoard.create(body));
    }
    case '/analytics': {
      if (!rateLimit(`analytics-read:${clientIp(req)}`, 90, 60000) || !rateLimit('analytics-read:global', 600, 60000)) return sendJson(res, 429, { error: '统计查询过于频繁' });
      const days = Number(q.get('days') || 7);
      const page = Number(q.get('page') || 1);
      if (![1, 7, 30].includes(days) || !Number.isInteger(page) || page < 1 || page > 100000) return sendJson(res, 400, { error: '统计参数无效' });
      const summary = analytics.summary(days);
      const { ranking, ...rest } = summary;
      const actualPage = Math.min(page, Math.max(1, Math.ceil(ranking.length / 20)));
      return sendJson(res, 200, { ...rest, ranking: ranking.slice((actualPage - 1) * 20, actualPage * 20), page: actualPage, pageSize: 20, total: ranking.length });
    }
    case '/analytics/event': {
      if (!rateLimit(`analytics-write:${clientIp(req)}`, 300, 60000) || !rateLimit('analytics-write:global', 3000, 60000)) return sendJson(res, 429, { error: '统计上报过于频繁' });
      const body = await readJsonBody(req, requestSignal);
      if (!['page', 'active', 'comic'].includes(body.kind)) return sendJson(res, 400, { error: '统计事件无效' });
      const visitor = ensureVisitor(req, res);
      if (!rateLimit(`analytics-visitor:${visitor.id}`, 120, 60000)) return sendJson(res, 429, { error: '统计上报过于频繁' });
      const comic = body.kind === 'comic' ? analytics.verifyProof(body.proof, visitor.id) : null;
      if (body.kind === 'comic' && !comic) return sendJson(res, 400, { error: '浏览凭据无效或已过期' });
      // 只读取已有会话以归并账号统计，不为无 Cookie 上报请求创建空会话文件。
      const existingSid = getCookie(req, 'jmw_sid');
      const existingJar = existingSid ? sessions.loadJar(existingSid) : null;
      const uid = sessions.hasUpstreamAuth(existingJar)
        ? String(existingJar.user?.uid || existingJar.user?.id || existingJar.user?.user_id || '') : '';
      const accepted = analytics.record({ visitorId: visitor.id, uid, kind: body.kind, comic });
      return sendJson(res, 200, { ok: true, accepted });
    }

    case '/me':
      // 旧版本可能只保存了用户资料却没有按 origin 保存 AVS；这类状态
      // 不能继续显示为“已登录”，否则收藏页会稳定收到上游 401。
      return sendJson(res, 200, { user: sessions.hasUpstreamAuth(jar) ? jar.user : null });

    case '/login': {
      if (!rateLimit(`login:${clientIp(req)}`, 10, 5 * 60 * 1000)) {
        return sendJson(res, 429, { error: '尝试次数过多，请 5 分钟后再试' });
      }
      const body = await readJsonBody(req);
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      if (!username || !password) return sendJson(res, 400, { error: '请输入用户名和密码' });
      let loginOrigin = '';
      const out = await call({ method: 'POST', path: '/login', form: [
        { name: 'username', value: username },
        { name: 'password', value: password },
      ], onSuccess: ({ origin }) => { loginOrigin = origin; } });
      const rawUser = out && out.data;
      if (!rawUser || typeof rawUser !== 'object' || Array.isArray(rawUser)) {
        sessions.clearUpstreamAuth(jar);
        throw new ApiError('上游返回的用户资料格式异常', 502);
      }
      // JM API 将登录态放在响应 data.s；它不一定通过 Set-Cookie 返回，
      // 因此必须在“实际成功 origin”上显式写入 AVS，而不能复制到其它域名。
      const avs = typeof rawUser.s === 'string' ? rawUser.s.trim() : '';
      if (!loginOrigin || !avs || !setOriginCookie(jar, loginOrigin, 'AVS', avs)) {
        sessions.clearUpstreamAuth(jar);
        throw new ApiError('上游登录成功但未返回有效会话凭证', 502);
      }
      const safeUser = sessions.sanitizeUser(rawUser);
      if (!safeUser) {
        sessions.clearUpstreamAuth(jar);
        throw new ApiError('上游返回的用户资料格式异常或过大', 502);
      }
      jar.user = safeUser;
      invalidateAlbumCache(jar);
      jar.apiHost = settings.normalizeHost(loginOrigin) || jar.apiHost;
      sessions.scheduleSave(jar);
      // 不把 s/jwttoken 等认证字段回传给浏览器；前端只需要展示资料。
      return sendJson(res, 200, { ...out, data: safeUser });
    }

    case '/logout':
      invalidateAlbumCache(jar);
      sessions.destroyJar(jar.sid);
      res.setHeader('Set-Cookie', `jmw_sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${cookieSecurity(req)}`);
      return sendJson(res, 200, { ok: true });

    case '/daily':
      return sendJson(res, 200, await callWithAuthRecovery({ path: '/daily', query: { user_id: q.get('user_id') } }));

    case '/daily_chk': {
      const body = await readJsonBody(req);
      return sendJson(res, 200, await callWithAuthRecovery({ method: 'POST', path: '/daily_chk', form: [
        { name: 'user_id', value: String(body.user_id || '') },
        { name: 'daily_id', value: String(body.daily_id || '') },
      ] }));
    }

    /* ---- 漫画 ---- */
    case '/home':
      return sendJson(res, 200, await cachedPublicApi(
        publicApiKey('/home', dataSource), 30_000,
        () => callSharedPublic('/promote'),
        { staleMs: FEED_CACHE_STALE_MS },
      ));

    case '/promote_list':
      {
        const query = { id: q.get('id') || '', page: q.get('page') || '1' };
        return sendJson(res, 200, await cachedPublicApi(
          publicApiKey('/promote_list', dataSource, query), 30_000,
          () => callSharedPublic('/promote_list', query),
          { staleMs: FEED_CACHE_STALE_MS },
        ));
      }

    case '/album': {
      const albumId = q.get('id');
      // 详情页与阅读器会先后请求同一部漫画；按“会话 + 用户”短期缓存，克隆后再加工，
      // 不能把章节标题替换写回缓存对象。
      const out = structuredClone(await albumApiStore.get(
        albumCacheKey(jar, dataSource, albumId), ALBUM_CACHE_TTL_MS,
        () => call({ path: '/album', query: { id: albumId }, signal: null }),
        { staleMs: ALBUM_CACHE_STALE_MS, trace: req.jmwApiTrace,
          maxAgeMs: q.get('refresh') === '1' ? ALBUM_MANUAL_MAX_AGE_MS : Infinity },
      ));
      const value = out?.data || out; const aid = String(q.get('id') || '');
      const hotPriority = chapterAi.touchPopularity(aid, { weight: 1 });
      const rows = Array.isArray(value?.series) ? value.series : [];
      rows.forEach((row, index) => { const photoId = String(row?.id || ''); if (/^\d+$/.test(photoId)) { try { const order = Number(row?.sort); chapterAi.enqueue(aid, photoId, hotPriority, Number.isFinite(order) ? order : index); } catch (_) {} } });
      if (Array.isArray(value?.series)) {
        value.series = value.series.map((row) => {
          const rec = chapterAi.get(aid, String(row?.id || ''));
          // 有效的上游章节名优先；数字、休刊公告等占位标题视为缺失。
          // 旧记录重新排队时也先沿用已有 AI 标题，避免重新分析期间标题闪回序号。
          // 描述和总结只留在 chapter-ai 记录中，暂不注入漫画详情响应。
          const sourceTitle = chapterSourceTitle(row);
          if (rec?.generatedTitle && !sourceTitle) {
            // 这里 sourceTitle 已确认为空，因此只取本次分析生成的标题；
            // 不能用记录里旧的 sourceName 覆盖当前章节的无标题状态。
            const title = effectiveChapterTitle(sourceTitle, rec.generatedTitle);
            if (title) return { ...row, name: title };
          }
          // 某些上游线路把章节标题放在 title 而不是 name；统一补到前端使用
          // 的 name 字段，但不改变原标题内容或把 AI 结果覆盖上去。
          if (sourceTitle && !String(row?.name || '').trim()) return { ...row, name: sourceTitle };
          return row;
        });
      }
      return sendJson(res, 200, { ...out, analyticsProof: analyticsProof(req, res, aid, value?.name) });
    }

    case '/search':
      {
        const query = {
          page: q.get('page') || '1',
          o: q.get('o') || 'mr',
          search_query: q.get('q') || '',
        };
        return sendJson(res, 200, await cachedPublicApi(
          publicApiKey('/search', dataSource, query), 30_000,
          () => callSharedPublic('/search', query),
          { staleMs: SEARCH_CACHE_STALE_MS },
        ));
      }

    case '/categories':
      return sendJson(res, 200, await cachedPublicApi(
        publicApiKey('/categories', dataSource), 300_000,
        () => callSharedPublic('/categories'),
        { staleMs: FEED_CACHE_STALE_MS },
      ));

    case '/categories_filter':
      {
        const query = {
          page: q.get('page') || '1',
          c: q.get('c') || '',
          o: q.get('o') || 'mr',
        };
        return sendJson(res, 200, await cachedPublicApi(
          publicApiKey('/categories_filter', dataSource, query), 30_000,
          () => callSharedPublic('/categories/filter', query),
          { staleMs: FEED_CACHE_STALE_MS },
        ));
      }

    case '/week':
      return sendJson(res, 200, await cachedPublicApi(
        publicApiKey('/week', dataSource), 60_000,
        () => callSharedPublic('/week'),
        { staleMs: FEED_CACHE_STALE_MS },
      ));

    case '/week_filter':
      {
        const query = {
          page: q.get('page') || '1',
          id: q.get('id') || '',
          type: q.get('type') || '',
        };
        return sendJson(res, 200, await cachedPublicApi(
          publicApiKey('/week_filter', dataSource, query), 60_000,
          () => callSharedPublic('/week/filter', query),
          { staleMs: FEED_CACHE_STALE_MS },
        ));
      }

    case '/comments':
      return sendJson(res, 200, await call({ path: '/forum', query: {
        page: q.get('page') || '1',
        aid: q.get('aid') || '',
        mode: 'manhua',
      } }));

    case '/user_comments':
      return sendJson(res, 200, await call({ path: '/forum', query: {
        page: q.get('page') || '1',
        uid: q.get('uid') || '',
      } }));

    case '/comment': {
      const body = await readJsonBody(req);
      const content = String(body.content || '');
      if (!content.trim()) return sendJson(res, 400, { error: '评论内容不能为空' });
      const form = [
        { name: 'comment', value: content },
        { name: 'aid', value: String(body.aid || '') },
        { name: 'status', value: String(body.status ?? '0') },
      ];
      if (body.comment_id) form.push({ name: 'comment_id', value: String(body.comment_id) });
      return sendJson(res, 200, await call({ method: 'POST', path: '/comment', form }));
    }

    case '/comment_vote': {
      const body = await readJsonBody(req);
      const commentId = String(body.comment_id || '');
      if (!/^\d+$/.test(commentId)) return sendJson(res, 400, { error: '评论 ID 不合法' });
      const voteType = body.vote_type === undefined ? 'up' : body.vote_type;
      if (!['up', 'down'].includes(voteType)) return sendJson(res, 400, { error: '投票类型不合法' });
      // 对齐 jmcomic-next 的 @FormUrlEncoded；其它 @Multipart 端点不变。
      return sendJson(res, 200, await call({ method: 'POST', path: '/comment_vote', formEncoding: 'urlencoded', form: [
        { name: 'comment_id', value: commentId },
        { name: 'vote_type', value: voteType },
      ] }));
    }

    case '/like': {
      // 变更前后都清除：避免变更期间仍在进行的详情请求把旧的 liked 写回缓存。
      invalidateAlbumCache(jar, q.get('id'));
      try {
        return sendJson(res, 200, await call({ method: 'POST', path: '/like', form: [
          { name: 'id', value: String(q.get('id') || '') },
        ] }));
      } finally {
        invalidateAlbumCache(jar, q.get('id'));
      }
    }

    case '/favorite': {
      invalidateAlbumCache(jar, q.get('aid'));
      try {
        return sendJson(res, 200, await callWithAuthRecovery({ method: 'POST', path: '/favorite', form: [
          { name: 'aid', value: String(q.get('aid') || '') },
        ] }));
      } finally {
        invalidateAlbumCache(jar, q.get('aid'));
      }
    }

    case '/favorite_folder': {
      const body = await readJsonBody(req);
      const type = String(body.type || '');
      const folderId = String(body.folder_id ?? (type === 'add' ? '0' : ''));
      const folderName = String(body.folder_name || '').trim().slice(0, 60);
      const aid = String(body.aid || '');
      if (!['add', 'edit', 'del', 'move'].includes(type)) {
        return sendJson(res, 400, { error: '未知收藏夹操作' });
      }
      if ((type === 'add' || type === 'edit') && !folderName) {
        return sendJson(res, 400, { error: '收藏夹名称不能为空' });
      }
      if (type !== 'add' && !/^\d{1,20}$/.test(folderId)) {
        return sendJson(res, 400, { error: '收藏夹 ID 不合法' });
      }
      if (type === 'move' && !/^\d{1,12}$/.test(aid)) {
        return sendJson(res, 400, { error: '漫画 ID 不合法' });
      }
      jar.favoriteFolders = Array.isArray(jar.favoriteFolders) ? jar.favoriteFolders : [];
      jar.favoriteFolderMap = jar.favoriteFolderMap && typeof jar.favoriteFolderMap === 'object' ? jar.favoriteFolderMap : {};
      const localFolder = jar.favoriteFolders.find((folder) => folder.id === folderId);
      const localMove = type === 'move' && (
        !!localFolder || Object.prototype.hasOwnProperty.call(jar.favoriteFolderMap, aid)
      );
      const isSessionOperation = (type === 'edit' || type === 'del') ? !!localFolder : localMove;
      let cloudError = null;

      // 已登录且操作对象不是先前降级创建的本会话收藏夹时，优先写入 JM 账号。
      // call() 继续使用同一个按 origin 隔离的 cookiesByOrigin jar，绝不跨域复制凭证。
      if (jar.user && !isSessionOperation) {
        try {
          const out = await callWithAuthRecovery({ method: 'POST', path: '/favorite_folder', form: [
            { name: 'type', value: type },
            { name: 'folder_id', value: type === 'add' ? '0' : folderId },
            { name: 'folder_name', value: folderName },
            { name: 'aid', value: aid },
          ] });
          const status = String(out?.data?.status || '').trim().toLowerCase();
          if (status && !['ok', 'success', 'true', '1'].includes(status)) {
            throw new ApiError(String(out?.data?.msg || '上游未完成收藏夹操作'), 502);
          }
          return sendJson(res, 200, { ...out, ok: true, scope: 'cloud' });
        } catch (error) {
          if (requestSignal?.aborted || error?.name === 'AbortError') throw error;
          cloudError = error;
        }
      }

      // 未登录、上游不支持或请求失败时，保留原有会话级实现作为明确降级。
      if (type === 'add') {
        if (jar.favoriteFolders.length >= 100) return sendJson(res, 409, { error: '收藏夹数量已达上限（100）' });
        let id;
        do {
          id = `${Date.now()}${String(crypto.randomInt(1_000_000)).padStart(6, '0')}`;
        } while (jar.favoriteFolders.some((folder) => folder.id === id));
        jar.favoriteFolders.push({ id, name: folderName });
      } else if (type === 'edit') {
        if (!localFolder && !cloudError) return sendJson(res, 404, { error: '收藏夹不存在' });
        if (!localFolder) {
          if (jar.favoriteFolders.length >= 100) return sendJson(res, 409, { error: '收藏夹数量已达上限（100）' });
          jar.favoriteFolders.push({ id: folderId, name: folderName });
        } else localFolder.name = folderName;
      } else if (type === 'del') {
        jar.favoriteFolders = jar.favoriteFolders.filter((x) => x.id !== folderId);
        for (const [aid, value] of Object.entries(jar.favoriteFolderMap)) if (value === folderId) delete jar.favoriteFolderMap[aid];
      } else if (type === 'move') {
        if (folderId !== '0' && !localFolder && !cloudError) return sendJson(res, 404, { error: '收藏夹不存在' });
        if (folderId !== '0' && !localFolder) {
          if (jar.favoriteFolders.length >= 100) return sendJson(res, 409, { error: '收藏夹数量已达上限（100）' });
          jar.favoriteFolders.push({ id: folderId, name: `收藏夹 ${folderId}` });
        }
        if (folderId !== '0' && !Object.prototype.hasOwnProperty.call(jar.favoriteFolderMap, aid) &&
            Object.keys(jar.favoriteFolderMap).length >= 10000) {
          return sendJson(res, 409, { error: '收藏夹映射数量已达上限' });
        }
        if (folderId === '0') delete jar.favoriteFolderMap[aid];
        else jar.favoriteFolderMap[aid] = folderId;
      }
      sessions.scheduleSave(jar);
      return sendJson(res, 200, {
        ok: true,
        scope: 'session',
        warning: cloudError
          ? '云端收藏夹操作失败，已仅在本会话应用'
          : '当前未使用账号云端收藏夹，操作仅在本会话应用',
        data: { folder_list: [{ id: '0', name: '全部收藏' }, ...jar.favoriteFolders] },
      });
    }

    case '/favorites': {
      const folderId = q.get('folder_id') || '0';
      const sessionFolders = Array.isArray(jar.favoriteFolders) ? jar.favoriteFolders : [];
      const isSessionFolder = folderId !== '0' && sessionFolders.some((folder) => folder.id === folderId);
      const out = await callWithAuthRecovery({ path: '/favorite', retryUnauthorized: true, query: {
        page: q.get('page') || '1',
        o: q.get('o') || 'mr',
        // 云端收藏夹直接由上游筛选；仅本会话收藏夹仍取总收藏后在本地分组。
        folder_id: isSessionFolder ? '0' : folderId,
      } });
      if (out && out.data) {
        const list = Array.isArray(out.data.list) ? out.data.list : [];
        out.data.source_count = list.length;
        out.data.source_page_key = sourcePageKey(list);
        if (isSessionFolder) out.data.list = list.filter((item) => jar.favoriteFolderMap[String(item.id || item.aid || item.AID || '')] === folderId);
        // 保留上游真实 folder_list，并附加曾经降级创建的会话收藏夹。
        const upstreamFolders = out.data.folder_list;
        if (Array.isArray(upstreamFolders)) {
          out.data.folder_list = [...upstreamFolders, ...sessionFolders];
        } else if (upstreamFolders && typeof upstreamFolders === 'object') {
          out.data.folder_list = { ...upstreamFolders };
          for (const folder of sessionFolders) out.data.folder_list[folder.id] ??= folder.name;
        } else {
          out.data.folder_list = [{ id: '0', name: '全部收藏' }, ...sessionFolders];
        }
        out.data.local_folder_map = jar.favoriteFolderMap || {};
        out.data.session_folder_ids = sessionFolders.map((folder) => folder.id);
      }
      out.scope = jar.user ? 'cloud' : 'session';
      return sendJson(res, 200, out);
    }

    case '/history': {
      const out = await callWithAuthRecovery({ path: '/watch_list', query: { page: q.get('page') || '1' } });
      if (out && out.data && Array.isArray(out.data.list)) {
        out.data.source_count = out.data.list.length;
        out.data.source_page_key = sourcePageKey(out.data.list);
        const hidden = new Set(jar.hiddenHistory || []);
        out.data.list = out.data.list.filter((item) => !hidden.has(String(item.id || item.aid || item.AID || '')));
      }
      out.scope = jar.user ? 'cloud' : 'session';
      return sendJson(res, 200, out);
    }

    case '/history/delete': {
      const body = await readJsonBody(req);
      const id = String(body.id || '');
      if (!/^\d{1,12}$/.test(id)) return sendJson(res, 400, { error: '历史记录 ID 不合法' });
      let cloudError = null;
      if (jar.user) {
        try {
          const out = await callWithAuthRecovery({ method: 'POST', path: '/watch_list', form: [
            { name: 'id', value: id },
          ] });
          if (Array.isArray(jar.hiddenHistory) && jar.hiddenHistory.includes(id)) {
            jar.hiddenHistory = jar.hiddenHistory.filter((value) => value !== id);
            sessions.scheduleSave(jar);
          }
          return sendJson(res, 200, { ...out, ok: true, scope: 'cloud' });
        } catch (error) {
          if (requestSignal?.aborted || error?.name === 'AbortError') throw error;
          cloudError = error;
        }
      }
      jar.hiddenHistory = [...new Set([...(jar.hiddenHistory || []), id])].slice(-5000);
      sessions.scheduleSave(jar);
      return sendJson(res, 200, {
        ok: true,
        scope: 'session',
        warning: cloudError
          ? '云端历史删除失败，已仅在本会话隐藏'
          : '当前未登录 JM 账号，已仅在本会话隐藏',
      });
    }

    case '/chapter': {
      const id = q.get('id');
      const shunt = q.get('shunt') || '1';
      if (!id || !/^\d+$/.test(id)) return sendJson(res, 400, { error: '缺少 id' });
      // 仅用于排查耗时，限定枚举。不能据此认定发生阅读或改变授权、缓存键。
      const usage = q.get('usage');
      req.jmwApiTrace.usage = q.get('prefetch') === '1' ? (usage === 'next' ? 'next' : 'prefetch')
        : ['reader', 'switch', 'download'].includes(usage) ? usage : 'other';
      // 章节图片清单与用户无关；返回详情再进、切章回看、多标签同时打开会
      // 反复请求同一章节（生产均值约 1.1 秒）。短期共享缓存 + single-flight，
      // 失败不缓存。
      const parsed = await cachedPublicApi(
        publicApiKey('/chapter', dataSource, { id, shunt }), CHAPTER_CACHE_TTL_MS,
        async () => {
          const html = await call({ path: '/chapter_view_template', rememberHost: false, signal: null, query: {
            id,
            app_img_shunt: shunt,
            mode: 'vertical',
            page: '0',
            express: 'off',
            v: String(Math.floor(Date.now() / 1000)),
          } });
          let result;
          try {
            result = parsePhotoHtml(String(html));
          } catch (e) {
            // 上游返回异常页面属上游问题，按 502 返回而非 500 内部错误
            throw new ApiError(e.message || '解析章节 HTML 失败', 502);
          }
          if (result.imghost) sanitizeParsedChapterHost(result);
          return result;
        },
        { staleMs: CHAPTER_CACHE_STALE_MS, trace: req.jmwApiTrace },
      );
      // 详情页的后台预取（prefetch=1）只预热缓存：不计入热度/AI 队列，也不签发阅读凭证，
      // 否则浏览详情页就会被当作阅读，抬高未读章节的 AI 优先级。
      if (q.get('prefetch') === '1') {
        // 新版详情页只需要预热成功信号，避免把整份图片列表再传一遍。旧客户端仍获原响应。
        return sendJson(res, 200, q.get('minimal') === '1' ? { code: 200 } : { code: 200, data: parsed });
      }
      // 用户访问章节即记录为后台候选；不绑定用户身份，按访问自然提升优先级。
      try { const aid = parsed.aid || id; const hotPriority = chapterAi.touchPopularity(aid, { photoId: id, weight: 2 }); chapterAi.enqueue(aid, id, hotPriority + 100); } catch (_) {}
      return sendJson(res, 200, {
        code: 200, data: parsed, analyticsProof: analyticsProof(req, res, parsed.aid, ''),
        // 仅附加公开的能力位，不进入共享的章节对象；阅读器无须逐章再请求 /config。
        translation: { available: !!TRANSLATION_SERVICE_URL && !!TRANSLATION_SERVICE_TOKEN },
      });
    }

    /* ---- 图片代理 ---- */
    case '/img': {
      const upath = q.get('path');
      const abs = q.get('u');
      if (!abs && !upath) return sendJson(res, 400, { error: '缺少 path 或 u 参数' });
      // 缓存命中不占用上游槽位；这对首页刷新、返回列表和多标签页尤其重要。
      const cacheKey = abs ? imageCacheKeyForUrl(abs) : imageCacheKeyForPath(upath);
      const cached = getImageCache(cacheKey);
      if (cached) {
        sendCachedImage(res, cached, abs ? 30 : 1);
        return;
      }
      if (await serveImageCacheFlight(res, cacheKey, abs ? 30 : 1, requestSignal)) return;
      const trace = imageTrace(res);
      const knownFailure = getImageFailure(imageFailureKey(abs, upath));
      if (knownFailure) {
        if (trace) {
          trace.upstream_host = knownFailure.upstreamHost || (abs ? hostnameOnly(abs) : '');
          trace.error_type = knownFailure.type;
          trace.negative_cache = true;
        }
        return sendJson(res, knownFailure.status, { error: knownFailure.message });
      }
      const queueStarted = Date.now();
      const releaseImageSlot = await waitForImageRequestSlot(clientIp(req), requestSignal);
      addImageTraceDuration(trace, 'queue_ms', queueStarted);
      if (!releaseImageSlot) {
        if (requestSignal.aborted || res.destroyed) return;
        if (trace) trace.error_type = 'queue';
        return sendJson(res, 503, { error: '图片代理并发请求过多，请稍后重试' }, { 'Retry-After': '1' });
      }
      try {
        if (abs) return await proxyImage(res, abs, 30, requestSignal);
        return await proxyImagePath(res, upath.startsWith('/') ? upath : '/' + upath, requestSignal);
      } finally {
        releaseImageSlot();
      }
    }

    case '/translation/page':
      if (!rateLimit(`translation:${clientIp(req)}`, 180, 60_000) ||
          !rateLimit('translation:global', 1200, 60_000)) {
        if (typeof req.resume === 'function') req.resume();
        return sendJson(res, 429, {
          status: 'busy',
          error: 'translation_rate_limited',
          retryAfterMs: 2000,
        }, { 'Retry-After': '2' });
      }
      return await translationProxy.handle({ req, res, u, requestSignal, clientKey: clientIp(req) });

    case '/translation/job':
      if (!rateLimit(`translation-job:${clientIp(req)}`, 600, 60_000) ||
          !rateLimit('translation-job:global', 4000, 60_000)) {
        return sendJson(res, 429, {
          status: 'busy',
          error: 'translation_rate_limited',
          retryAfterMs: 1000,
        }, { 'Retry-After': '1' });
      }
      return await translationProxy.handleJob({ req, res, u, requestSignal, clientKey: clientIp(req) });

    case '/translation/cache':
      if (!rateLimit(`translation-job:${clientIp(req)}`, 600, 60_000) ||
          !rateLimit('translation-job:global', 4000, 60_000)) {
        return sendJson(res, 429, {
          status: 'busy',
          error: 'translation_rate_limited',
          retryAfterMs: 1000,
        }, { 'Retry-After': '1' });
      }
      return await translationProxy.handleCache({ req, res, u, requestSignal, clientKey: clientIp(req) });

    /* ---- 高级功能 ---- */
    case '/ai/config':
      return sendJson(res, 200, { ...features.aiConfig(), chapterAnalysis: chapterAi.config() });

    case '/chapter-ai': {
      const aid = q.get('aid'); const photoId = q.get('photoId');
      if (!/^\d{1,16}$/.test(String(aid || ''))) return sendJson(res, 400, { error: '缺少合法的 aid' });
      if (photoId == null || photoId === '') {
        return sendJson(res, 200, { data: Object.values(chapterAi.state.records).filter((x) => String(x.aid) === String(aid)) });
      }
      if (!/^\d{1,16}$/.test(String(photoId))) return sendJson(res, 400, { error: '章节 ID 不合法' });
      return sendJson(res, 200, { data: chapterAi.get(aid, photoId) });
    }

    case '/chapter-ai/enqueue': {
      // 手工入队同时受客户端与全局准入限制，与 AI/chat 同族限流策略。
      if (!rateLimit(`chapter-ai:${clientIp(req)}`, 20, 5 * 60 * 1000) ||
          !rateLimit('chapter-ai:global', 120, 5 * 60 * 1000)) return sendJson(res, 429, { error: '章节分析请求过于频繁，请稍后重试' });
      const body = await readJsonBody(req);
      const aid = String(body.aid || ''); const photoId = String(body.photoId || '');
      if (!/^\d{1,16}$/.test(aid) || !/^\d{1,16}$/.test(photoId)) return sendJson(res, 400, { error: '漫画或章节 ID 不合法' });
      try {
        return sendJson(res, 202, { data: chapterAi.enqueue(aid, photoId, Number(body.priority) || 0, null, { manual: true }) });
      } catch (error) {
        const code = error?.code;
        if (code === 'queue_full') return sendJson(res, 429, { error: String(error.message || '分析队列已满') });
        if (code === 'ai_disabled') return sendJson(res, 503, { error: String(error.message || 'AI 服务未配置') });
        throw error;
      }
    }

    case '/ai/chat': {
      if (!rateLimit(`ai:${clientIp(req)}`, 30, 5 * 60 * 1000) ||
          !rateLimit('ai:global', 60, 5 * 60 * 1000)) return sendJson(res, 429, { error: 'AI 请求过于频繁，请稍后重试' });
      if (activeAiRequests >= MAX_AI_CONCURRENCY) return sendJson(res, 503, { error: 'AI 服务繁忙，请稍后重试' }, { 'Retry-After': '2' });
      const body = await readJsonBody(req);
      activeAiRequests++;
      try {
        const upstream = await features.requestAiStream(body, requestSignal);
        features.addLog('info', `AI chat model=${features.aiConfig().model}`);
        return await proxyEventStream(res, upstream, requestSignal);
      } finally {
        activeAiRequests--;
      }
    }

    case '/ai/search': {
      if (!rateLimit(`ai-search:${clientIp(req)}`, 20, 5 * 60 * 1000) ||
          !rateLimit('ai-search:global', 120, 5 * 60 * 1000)) return sendJson(res, 429, { error: '搜索请求过于频繁，请稍后重试' });
      if (activeSearchRequests >= MAX_SEARCH_CONCURRENCY) return sendJson(res, 503, { error: '搜索服务繁忙，请稍后重试' }, { 'Retry-After': '2' });
      const body = await readJsonBody(req);
      activeSearchRequests++;
      try {
        return sendJson(res, 200, await features.searchWeb(body.query, body, requestSignal));
      } finally {
        activeSearchRequests--;
      }
    }

    case '/doh': {
      if (req.method === 'GET') {
        const doh = features.getDohState();
        if (checkOperationalAccess(req)) return sendJson(res, 200, doh);
        // 普通访客仍需加载“数据源”页面，但不得读取自定义解析地址/名称。
        return sendJson(res, 200, {
          enabled: !!doh.enabled,
          configuredEnabled: !!doh.configuredEnabled,
          autoStart: !!doh.autoStart,
          preferIpv6: !!doh.preferIpv6,
          current: String(doh.current || ''),
          customName: '',
          customUrl: '',
          certificatePolicy: String(doh.certificatePolicy || ''),
          providers: (doh.providers || []).map((provider) => provider.id === 'custom'
            ? { id: 'custom', name: '自定义 DoH', url: '' }
            : { id: String(provider.id || ''), name: String(provider.name || ''), url: String(provider.url || '') }),
          restricted: true, opsLogin: remoteOpsEnabled,
        });
      }
      const body = await readJsonBody(req);
      return sendJson(res, 200, features.setDohState(body));
    }

    case '/doh/test':
      if (!rateLimit(`doh-test:${clientIp(req)}`, 10, 5 * 60 * 1000)) return sendJson(res, 429, { error: 'DoH 测试过于频繁，请稍后重试' });
      return sendJson(res, 200, await features.testDoh(
        q.get('provider') || features.getDohState().current,
        q.get('host') || 'github.com',
        requestSignal
      ));

    case '/logs':
      if (req.method === 'DELETE') {
        features.clearLogs();
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 200, { logs: features.getLogs(q.get('limit')) });

    case '/update':
      return sendJson(res, 200, await features.checkUpdate(requestSignal));

    case '/setting': {
      // 远端设置（img_host 等），同时并入图片域名白名单
      const out = await call({ path: '/setting' });
      try {
        if (out && out.data && out.data.img_host) {
          const host = settings.normalizeHost(String(out.data.img_host));
          if (host && settings.isKnownImageHost(host)) settings.set({ imgHost: host });
        }
      } catch (_) {}
      return sendJson(res, 200, out);
    }

    default:
      return sendJson(res, 404, { error: '接口不存在：' + route });
  }
}

/* ----------------------------- 静态文件 ----------------------------- */

async function serveStatic(req, res, u) {
  // 静态错误不能被浏览器或 CDN 负缓存。否则一次发布时序或拼写错误
  // 可能让随后已经存在的同名资源继续返回缓存的 404。
  const staticErrorHeaders = () => baseHeaders({
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  let p;
  try {
    p = decodeURIComponent(u.pathname);
  } catch (_) {
    res.writeHead(400, staticErrorHeaders());
    return res.end('Bad Request');
  }
  // Node 的 fs API 会对含 NUL 的路径同步抛错；在进入异步文件操作前拒绝，
  // 避免 async request listener 产生未处理 rejection 并终止进程。
  if (p.includes('\0')) {
    res.writeHead(400, staticErrorHeaders());
    return res.end('Bad Request');
  }
  if (p === '/') p = '/index.html';
  else if (p === '/apple-touch-icon-precomposed.png') p = '/apple-touch-icon.png';
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  // 防目录穿越：必须在 public 内（附加分隔符，避免 public* 兄弟目录被前缀匹配放行）
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, staticErrorHeaders());
    return res.end('Forbidden');
  }

  const indexFile = path.join(PUBLIC_DIR, 'index.html');
  const sendMissingIndex = () => {
    res.writeHead(500, staticErrorHeaders());
    return res.end('index.html missing');
  };

  const sendKnownFile = async (target, st, isSpaFallback = false) => {
    if (!st || !st.isFile()) {
      if (isSpaFallback) return sendMissingIndex();
      return fallbackOrNotFound();
    }
    let entry;
    try {
      entry = target === indexFile
        ? await staticAssets.loadIndex(target, st)
        : await staticAssets.load(target, st);
    } catch (_) {
      if (isSpaFallback) return sendMissingIndex();
      return fallbackOrNotFound();
    }
    if (res.destroyed) return;
    // 只有 `?v=` 与当前内容哈希一致时才是不可变资源。版本不匹配（例如发布
    // 后旧页面懒加载模块）返回当前内容但禁止任何缓存：`no-cache` 会被
    // Cloudflare 的浏览器缓存 TTL 改写为 max-age，回滚时旧版本键下会留着新内容。
    const requestedVersion = isSpaFallback ? null : u.searchParams.get('v');
    const versionedPath = isVersionedAssetPath(p);
    const immutable = !!requestedVersion && requestedVersion === entry.hash && versionedPath;
    const staleVersion = !!requestedVersion && !immutable && versionedPath;
    const common = {
      'Cache-Control': immutable ? IMMUTABLE_CACHE_CONTROL : staleVersion ? 'no-store' : 'no-cache',
      ETag: entry.etag,
    };
    if (COMPRESSIBLE_EXTS.has(entry.ext)) common.Vary = 'Accept-Encoding';
    if (entry.ext === '.html') common['Content-Security-Policy'] = cspWithScriptHashes(entry.inlineScriptHashes);
    if (etagMatches(req.headers['if-none-match'], entry.etag)) {
      res.writeHead(304, baseHeaders(common));
      return res.end();
    }
    const encoding = preferredEncoding(req.headers['accept-encoding']);
    const encoded = await staticAssets.encodedBody(entry, encoding);
    if (res.destroyed) return;
    const body = encoded || entry.body;
    const headers = baseHeaders({
      'Content-Type': MIME[entry.ext] || 'application/octet-stream',
      ...common,
      'Content-Length': body.length,
    });
    if (encoded) headers['Content-Encoding'] = encoding;
    // HEAD 返回与 GET 相同的元数据（含编码后的长度），但不发送实体。
    res.writeHead(200, headers);
    return res.end(req.method === 'HEAD' ? undefined : body);
  };

  const fallbackOrNotFound = async () => {
    // SPA 回退：非资源请求一律回 index.html；回退页也具备完整 HEAD/ETag 语义。
    if (!path.extname(p)) {
      let st;
      try {
        st = await fs.promises.stat(indexFile);
      } catch (_) {
        return sendMissingIndex();
      }
      return sendKnownFile(indexFile, st, true);
    }
    res.writeHead(404, staticErrorHeaders());
    return res.end('Not Found');
  };

  let st;
  try {
    st = await fs.promises.stat(file);
  } catch (_) {
    return fallbackOrNotFound();
  }
  return sendKnownFile(file, st);
}

/* ----------------------------- 服务器 ----------------------------- */

function imageCompletionMeta(trace, res, started, clientClosed = false) {
  if (clientClosed && !trace.server_aborted) {
    trace.client_aborted = true;
    if (!trace.error_type) trace.error_type = 'client_aborted';
  }
  const effectiveClientClosed = clientClosed && !trace.server_aborted;
  const status = effectiveClientClosed && !res.headersSent ? 499 : Number(res.statusCode || 0);
  if (!trace.error_type && status >= 400) {
    trace.error_type = status === 401 ? 'access_auth' : status >= 500 ? 'upstream_error' : 'client_error';
  }
  const metric = (key) => Math.max(0, Math.round(Number(trace[key]) || 0));
  return {
    request_id: trace.request_id,
    status,
    duration_ms: Math.max(0, Date.now() - started),
    upstream_host: trace.upstream_host || '',
    error_type: trace.error_type || '',
    dns_ms: metric('dns_ms'),
    connect_ms: metric('connect_ms'),
    tls_ms: metric('tls_ms'),
    ttfb_ms: metric('ttfb_ms'),
    read_ms: metric('read_ms'),
    drain_ms: metric('drain_ms'),
    reused_socket: trace.reused_socket === true,
    retry_count: metric('retry_count'),
    queue_ms: metric('queue_ms'),
    cache_hit: trace.cache_hit === true,
    negative_cache: trace.negative_cache === true,
    bytes: metric('bytes'),
    client_aborted: trace.client_aborted === true,
  };
}

// 图片日志：快速成功的请求占绝大多数（生产约 1.8 万行/天），逐条输出会让
// json-file 只保留数天、运维日志环约 1 小时即被冲掉。它们只计入周期汇总；
// 失败、慢请求和换线后成功仍逐条记录。
const IMAGE_SLOW_LOG_MS = 3000;
const IMAGE_STATS_INTERVAL_MS = 5 * 60 * 1000;
const IMAGE_STATS_SAMPLE_LIMIT = 5000;

function newImageStats(now = Date.now()) {
  return {
    since: now, requests: 0, ok: 0, cacheHits: 0, negativeHits: 0,
    retried: 0, slow: 0, bytes: 0, errors: {}, reused: 0,
    durations: { upstream: [], ttfb: [], read: [], drain: [] },
  };
}
let imageStats = newImageStats();

function shouldLogImageRequest(meta) {
  return meta.status >= 400 || Boolean(meta.error_type) || meta.retry_count > 0 || meta.duration_ms >= IMAGE_SLOW_LOG_MS;
}

function recordImageStats(meta) {
  const stats = imageStats;
  stats.requests++;
  if (meta.status >= 200 && meta.status < 400 && !meta.error_type) stats.ok++;
  if (meta.cache_hit) stats.cacheHits++;
  if (meta.negative_cache) stats.negativeHits++;
  if (meta.retry_count > 0) stats.retried++;
  if (meta.reused_socket) stats.reused++;
  if (meta.duration_ms >= IMAGE_SLOW_LOG_MS) stats.slow++;
  stats.bytes += meta.bytes;
  if (meta.error_type) stats.errors[meta.error_type] = (stats.errors[meta.error_type] || 0) + 1;
  if (meta.status === 200 && !meta.error_type && !meta.cache_hit && stats.durations.upstream.length < IMAGE_STATS_SAMPLE_LIMIT) {
    // 保留原有端到端指标，新增同一批非缓存成功请求的分段耗时；不收集 URL 或读者标识。
    stats.durations.upstream.push(meta.duration_ms);
    stats.durations.ttfb.push(meta.ttfb_ms);
    stats.durations.read.push(meta.read_ms);
    stats.durations.drain.push(meta.drain_ms);
  }
}

function percentile(sorted, ratio) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))];
}

/** 输出并重置当前窗口的图片代理汇总；窗口内无请求时不输出。 */
function flushImageStats(now = Date.now()) {
  const stats = imageStats;
  imageStats = newImageStats(now);
  if (!stats.requests) return null;
  for (const values of Object.values(stats.durations)) values.sort((a, b) => a - b);
  const { upstream, ttfb, read, drain } = stats.durations;
  let openCircuits = 0;
  for (const health of imageHostHealth.values()) if (now < health.openUntil) openCircuits++;
  const summary = {
    window_s: Math.max(0, Math.round((now - stats.since) / 1000)),
    requests: stats.requests,
    ok: stats.ok,
    cache_hit_ratio: Number((stats.cacheHits / stats.requests).toFixed(3)),
    negative_cache_hits: stats.negativeHits,
    retried: stats.retried,
    slow: stats.slow,
    bytes: stats.bytes,
    upstream_p50_ms: percentile(upstream, 0.5),
    upstream_p90_ms: percentile(upstream, 0.9),
    upstream_p99_ms: percentile(upstream, 0.99),
    ttfb_p90_ms: percentile(ttfb, 0.9),
    read_p90_ms: percentile(read, 0.9),
    drain_p90_ms: percentile(drain, 0.9),
    reused_requests: stats.reused,
    open_circuits: openCircuits,
    errors: stats.errors,
  };
  console.log(`[image-stats] ${JSON.stringify(summary)}`);
  features.addLog(stats.ok < stats.requests ? 'warn' : 'info',
    `图片代理 ${summary.window_s}s 汇总：${stats.requests} 次，成功 ${stats.ok}`, summary);
  return summary;
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  let u;
  try {
    u = new URL(req.url, 'http://localhost');
  } catch (_) {
    res.writeHead(400, baseHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }));
    return res.end('Bad Request');
  }
  if (u.pathname === '/api/img') {
    res.jmwImageTrace = {
      request_id: crypto.randomBytes(8).toString('hex'),
      upstream_host: '', error_type: '', dns_ms: 0, connect_ms: 0, tls_ms: 0,
      ttfb_ms: 0, retry_count: 0, queue_ms: 0, cache_hit: false, bytes: 0,
      client_aborted: false,
    };
    let imageLogged = false;
    const writeImageLog = (clientClosed) => {
      if (imageLogged) return;
      imageLogged = true;
      const meta = imageCompletionMeta(res.jmwImageTrace, res, started, clientClosed);
      recordImageStats(meta);
      if (!shouldLogImageRequest(meta)) return;
      const message = `${req.method} /api/img -> ${meta.status} (${meta.duration_ms}ms)`;
      const level = meta.status >= 500 || meta.status === 499 || (meta.status < 400 && meta.error_type)
        ? 'error' : meta.status >= 400 ? 'warn' : 'info';
      console.log(`[image] ${JSON.stringify(meta)}`);
      features.addLog(level, message, meta);
    };
    res.once('finish', () => writeImageLog(false));
    res.once('close', () => writeImageLog(!res.writableEnded && !res.jmwImageTrace.server_aborted));
  } else if (u.pathname.startsWith('/api/')) {
    // 不回显 query 或缓存键。客户端提前断开时区分本地 499 与真正的网关超时。
    const writeApiLog = (status) => {
      const trace = req.jmwApiTrace;
      let suffix = trace && trace.upstream_host
        ? ` upstream_host=${trace.upstream_host} retry_count=${trace.retry_count}` : '';
      if (trace?.cache) suffix += ` cache=${trace.cache}`;
      if (trace?.usage) suffix += ` usage=${trace.usage}`;
      if (status >= 400 && /^[a-z0-9_]{1,32}$/.test(trace?.error_type || '')) {
        suffix += ` error_type=${trace.error_type}`;
      }
      const message = `${req.method} ${u.pathname} -> ${status} (${Date.now() - started}ms)${suffix}`;
      console.log(`[api] ${message}`);
      features.addLog(
        status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info',
        message,
        trace && trace.upstream_host ? {
          request_id: trace.request_id,
          upstream_host: trace.upstream_host,
          retry_count: trace.retry_count,
          attempts: trace.attempts,
          upstream_ms: trace.upstream_ms,
          error_type: trace.error_type || '',
        } : undefined,
      );
    };
    res.once('finish', () => writeApiLog(res.statusCode));
    if (u.pathname === '/api/chapter' || u.pathname === '/api/album') {
      res.once('close', () => { if (!res.writableEnded) writeApiLog(499); });
    }
  }

  // 容器/反代健康检查：不验证访问口令，不创建会话，不访问上游。
  if (u.pathname === '/healthz') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: '不支持的请求方法' }, { Allow: 'GET, HEAD' });
    }
    const body = JSON.stringify({ ok: true });
    res.writeHead(200, baseHeaders({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body),
    }));
    return res.end(req.method === 'HEAD' ? undefined : body);
  }

  if (u.pathname === '/api' || u.pathname.startsWith('/api/')) {
    const clientAbort = bindClientAbort(res);
    try {
      const route = u.pathname.replace(/^\/api/, '');
      if (ACCESS_PASSWORD && u.pathname !== '/api/auth' && !checkAccess(req)) {
        if (req.method !== 'GET' && req.method !== 'HEAD' && typeof req.resume === 'function') req.resume();
        return sendJson(res, 401, { error: '需要访问口令', needAuth: true });
      }
      const allowed = Object.prototype.hasOwnProperty.call(API_METHODS, route) ? API_METHODS[route] : null;
      if (!allowed) return sendJson(res, 404, { error: '接口不存在：' + route });
      if (!allowed.includes(req.method)) {
        return sendJson(res, 405, { error: '不支持的请求方法' }, { Allow: allowed.join(', ') });
      }
      // 集中同源校验（CSRF）：所有非安全方法的 /api 路由共用。跨源表单、
      // same-site 不同 origin、Origin: null、Sec-Fetch-Site: cross-site 一律 403；
      // 无来源证据的脚本/curl 请求放行但认证要求不变（SameSite=Lax 为主防线）。
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const sameOrigin = checkSameOrigin({
          headers: req.headers,
          scheme: requestIsSecure(req) ? 'https' : 'http',
          host: req.headers.host,
        });
        if (!sameOrigin.ok) {
          return sendJson(res, 403, { error: '跨站请求已被拒绝' });
        }
      }
      const operationalRoute = route === '/logs' || (route === '/doh' && req.method !== 'GET') || route === '/doh/test';
      const suppliedOps = req.headers['x-jmw-ops'] !== undefined;
      const opsAttempt = (operationalRoute || route === '/doh') && suppliedOps && remoteOpsEnabled;
      const denyKey = opsAttempt ? 'ops-deny:' + clientIp(req) : null;
      const denied = denyKey && rateBuckets.get(denyKey);
      if (denied && denied.resetAt >= Date.now() && denied.count >= 8) {
        return sendJson(res, 429, { error: '运维验证过于频繁，请稍后再试' });
      }
      if ((operationalRoute || (route === '/doh' && suppliedOps)) && !checkOperationalAccess(req)) {
        if (denyKey && !rateLimit(denyKey, 8, 15 * 60_000)) {
          return sendJson(res, 429, { error: '运维验证过于频繁，请稍后再试' });
        }
        return sendJson(res, 403, { error: '该运维操作仅限站点管理员', opsLogin: remoteOpsEnabled });
      }
      await api(req, res, u, clientAbort.signal);
    } catch (e) {
      if (clientAbort.signal.aborted || res.destroyed || isClientDisconnectError(e)) return;
      if (e instanceof sessions.SessionUnavailableError && !res.headersSent) {
        // 暂时不可读时不能改发新 SID，也不能把该请求降级为匿名访问。
        req.resume();
        return sendJson(res, 503, { error: '会话暂时不可用，请稍后重试' }, { 'Retry-After': '1' });
      }
      const status = e instanceof ApiError ? imageErrorStatus(e) : 500;
      const exposed = e instanceof ApiError && e.expose === true;
      if (!exposed) {
        if (e instanceof ApiError && (status === 502 || status === 504)) {
          // 上游原文可能夹带查询参数或账户信息。真实回源只关联请求号与受控分类。
          const trace = req.jmwApiTrace;
          const detail = trace?.upstream_host
            ? `request_id=${trace.request_id} error_type=${trace.error_type || 'upstream_error'}` : e.message;
          console.error(`[api] 上游网关错误 ${req.method} ${u.pathname}: ${detail}`);
        } else {
          console.error(`[api] 内部错误 ${req.method} ${u.pathname}:`, e);
        }
      }
      // 只有显式标为可公开的 ApiError 才能回显；5xx 默认只保留在服务端诊断日志。
      const publicMessage = exposed ? (e.publicMessage || e.message || '请求处理失败') : '服务器内部错误';
      if (!res.headersSent) {
        const closeConn = status === 413 || status === 408 || e?.closeConnection === true;
        if (closeConn) {
          // RFC 9112 §9.6：客户端仍在发送超限请求体时，若在 finish 瞬间直接 destroy
          // 尚有未读字节的 socket，内核会发出 TCP RST 冲掉在途的 413 响应导致客户端
          // 收到 ECONNRESET。先排空在途窗口并通过 Connection: close 半关闭写端，短延迟后再硬销毁。
          try { req.resume?.(); } catch (_) {}
          res.once('finish', () => {
            const timer = setTimeout(() => { try { req.destroy(); } catch (_) {} }, 200);
            timer.unref?.();
          });
        }
        sendJson(res, status, { error: publicMessage }, closeConn ? { Connection: 'close' } : {});
      } else {
        // 已发出流式响应头（如 SSE 或大流）后中途异常：避免以正常 EOF 静默截断，
        // 若为 SSE 则补充显式错误事件帧后关闭连接，让前端能识别未完成流。
        const sentType = typeof res.getHeader === 'function' ? String(res.getHeader('Content-Type') || '') : '';
        if (/^text\/event-stream\b/i.test(sentType) && !res.writableEnded && !res.destroyed) {
          try {
            res.write(`event: error\ndata: ${JSON.stringify({ error: publicMessage })}\n\n`);
          } catch (_) {}
        }
        if (!res.destroyed) res.destroy();
      }
    } finally {
      clientAbort.cleanup();
      if (req.jmwJar) {
        sessions.releaseJar(req.jmwJar);
        req.jmwJar = null;
      }
    }
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, baseHeaders());
    return res.end();
  }
  serveStatic(req, res, u).catch((error) => {
    console.error('[static] 发送失败:', error && error.message);
    if (!res.headersSent) {
      res.writeHead(500, baseHeaders({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }));
      res.end('Internal Server Error');
    } else if (!res.destroyed) {
      res.destroy();
    }
  });
});

// 入口的上游空闲池保留 15s；先由代理淘汰连接，避免它将 POST 发往正在关闭的 socket。
// 只调整空闲时间，不改变请求/读取预算，退出仍主动关闭空闲连接。
server.keepAliveTimeout = 20_000;

let imageStatsTimer = null;
function startServer() {
  if (!imageStatsTimer) {
    imageStatsTimer = setInterval(() => flushImageStats(), IMAGE_STATS_INTERVAL_MS);
    imageStatsTimer.unref();
  }
  if (!feedWarmTimer) {
    feedWarmTimer = setInterval(() => warmPublicFeeds(), FEED_WARM_INTERVAL_MS);
    feedWarmTimer.unref();
  }
  return server.listen(PORT, HOST, () => {
    console.log(`JM Web 已启动: http://localhost:${PORT}  (Node ${process.version})`);
    if (ACCESS_PASSWORD) console.log('访问口令保护已开启');
    console.log(`API 域名候选: ${settings.apiHosts().join(', ')}`);
    if (settings.isApiHostLocked()) console.log('（已由 JM_API_BASE 锁定，设置页不可切换）');
  });
}

/* ----------------------------- 优雅退出 ----------------------------- */

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n收到 ${signal}，正在排空连接并保存状态…`);
  setTimeout(() => process.exit(0), 5000).unref();
  if (imageStatsTimer) { clearInterval(imageStatsTimer); imageStatsTimer = null; }
  if (feedWarmTimer) { clearInterval(feedWarmTimer); feedWarmTimer = null; }
  try { chapterAi.stop(); } catch (_) {}
  try { server.closeIdleConnections?.(); } catch (_) {}
  if (server.listening) {
    await Promise.race([
      new Promise((resolve) => server.close(() => resolve())),
      new Promise((resolve) => setTimeout(resolve, 2500).unref()),
    ]);
  }
  try { flushImageStats(); } catch (_) {}
  try { chapterAi.flushSync(); } catch (_) {}
  try { sessions.flushAll(); } catch (_) {}
  try { settings.flushNow(); } catch (_) {}
  try { await analytics.close(); } catch (_) {}
  process.exit(0);
}
if (require.main === module) {
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  startServer();
}

module.exports = {
  server,
  IMAGE_DIRECT_CSP_SOURCES,
  createApiCache,
  albumCacheKey,
  warmPublicFeeds,
  startServer,
  staticAssets,
  analytics,
  API_METHODS,
  clientIp,
  requestIsSecure,
  rateLimit,
  bindClientAbort,
  validateImageUrl,
  fetchImageResponse,
  readRasterImage,
  imageCacheControl,
  sendCachedImage,
  sendUpstreamImage,
  proxyEventStream,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_CONCURRENCY,
  MAX_IMAGE_CONCURRENCY_PER_IP,
  MAX_IMAGE_CACHE_BYTES,
  MAX_IMAGE_CACHE_ENTRY_BYTES,
  IMAGE_CACHE_TTL_MS,
  IMAGE_QUEUE_LIMIT,
  IMAGE_QUEUE_TIMEOUT,
  acquireImageRequestSlot,
  waitForImageRequestSlot,
  imageCacheKeyForPath,
  imageCacheKeyForUrl,
  cacheKeyForFetchedImage,
  getImageCache,
  setImageCache,
  clearImageCache,
  imageCacheStats,
  isTransientImageFailure,
  markImageHostFailed,
  markImageHostHealthy,
  releaseImageHostProbe,
  reserveImageHost,
  noteImageHostResult,
  imageAttemptBudget,
  imageRouteDuration,
  clearImageHostHealth,
  classifyImageFailure,
  imageUrlCandidates,
  imageFailureKey,
  getImageFailure,
  flushImageStats,
  shouldLogImageRequest,
  clearImageFailureCache,
  MAX_IMAGE_HOST_ATTEMPTS,
  IMAGE_DEFINITIVE_FAILURE_LIMIT,
  SAFE_RASTER_MIME,
};
