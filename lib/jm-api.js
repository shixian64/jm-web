'use strict';
/**
 * JM API 客户端（参照 jm-mobile / jmcomic-next 的 Retrofit 协议实现）
 *
 * 协议要点（均来自上述客户端源码）：
 *  - 每个请求带 header:  tokenparam = "{ts},{API_VERSION}", token = md5("{ts}" + SECRET)
 *  - 响应为 { code, data, errorMsg }，code===200 时 data 是
 *    AES-256-ECB/PKCS5Padding 加密后 Base64，密钥即 token（32 位 hex 字符串）
 *  - chapter_view_template 返回 HTML（未加密），内嵌 images/imghost/jmid/cache 与
 *    aid / scramble_id / speed
 *
 * 域名故障切换策略：
 *  - GET：网络错误 / 超时 / 5xx / 403 → 尝试下一个域名（受总时间预算约束）
 *  - POST：仅确定请求未被送达的错误（DNS 解析失败、连接被拒）才换域名重发，
 *    避免超时后重发导致重复登录/重复评论/重复签到
 *  - 401（凭证问题）默认立即抛出；需要认证的幂等 GET 可显式开启
 *    retryUnauthorized，在已有 AVS 的受信 origin 之间重试
 */

const crypto = require('crypto');
const dns = require('dns');
const net = require('net');
const { setTimeout: delay } = require('node:timers/promises');
const { parsePhotoHtml } = require('./photo');

const API_SECRET = '185Hcomic3PAPP7R';
const API_VERSION = '1.8.2';

// 内置 API 域名。2026-08-31 从当前加密分流清单核验，并以实际
// /setting + /promote 可解密结果排序；可被 JM_API_BASE/设置页覆盖。
// 顺序即默认尝试顺序。2026-11 生产实测：cdnhjk.net 与 cdngwc.club 频繁超时/返回
// 非 JSON（每次耗满单线路超时），排到最后作为兜底而不移除，恢复后仍可被使用。
const BUILTIN_API_HOSTS = [
  'https://www.cdngwc.net',
  'https://www.cdngwc.cc',
  'https://www.cdngwc.club',
  'https://www.cdnutc.me',
  'https://www.cdnhjk.net',
];

// 内置图片（封面等）域名，与 jmcomic-next ComicCoverUrlResolver 一致
const BUILTIN_IMAGE_HOSTS = [
  'https://cdn-msp.jmapiproxy1.cc',
  'https://cdn-msp.jmapiproxy2.cc',
  'https://cdn-msp2.jmapiproxy2.cc',
  'https://cdn-msp3.jmapinodeudzn.net',
  'https://cdn-msp.jmapinodeudzn.net',
  'https://cdn-msp3.jmapiproxy2.cc',
];

function positiveTimeout(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  // Node 计时器与 AbortSignal.timeout 都要求有界的整数毫秒。
  return Math.min(0x7fffffff, Math.max(1, Math.floor(parsed)));
}

const UA = process.env.JM_UA || 'okhttp/4.9.3';
// 单线路超时。正常成功的上游请求实测首字节最慢约 6.5 秒；20 秒会让一条失效线路
// 吞掉大半总预算，10 秒可在 35 秒总预算内至少尝试 3 条线路。
const TIMEOUT = positiveTimeout(process.env.JM_TIMEOUT, 10000);
// 所有域名轮询的总时间预算（防止 5 域名 × 20s 远超前端超时）
const TOTAL_TIMEOUT = positiveTimeout(process.env.JM_TOTAL_TIMEOUT, 35000);
const MAX_API_RESPONSE_BYTES = Math.min(
  32 * 1024 * 1024,
  Math.max(1024 * 1024, Number(process.env.JMW_MAX_API_RESPONSE_BYTES) || 16 * 1024 * 1024)
);

function unsafeIPv4(ip) {
  const [a, b, c] = ip.split('.').map(Number);
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    // RFC 2544 基准测试网段在 VPN/容器网络中也常被内部使用，不能当公网。
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
}

function ipv6Bytes(ip) {
  ip = ip.toLowerCase().split('%')[0];
  if (ip.includes('.')) {
    const idx = ip.lastIndexOf(':');
    const v4 = ip.slice(idx + 1);
    if (net.isIP(v4) !== 4) return null;
    const b = v4.split('.').map(Number);
    ip = `${ip.slice(0, idx)}:${((b[0] << 8) | b[1]).toString(16)}:${((b[2] << 8) | b[3]).toString(16)}`;
  }
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const words = [...left, ...Array(missing).fill('0'), ...right];
  if (words.length !== 8 || words.some((x) => !/^[0-9a-f]{1,4}$/.test(x))) return null;
  return words.flatMap((x) => {
    const n = parseInt(x, 16);
    return [n >>> 8, n & 255];
  });
}

function unsafeIp(ip) {
  const kind = net.isIP(ip);
  if (kind === 4) return unsafeIPv4(ip);
  if (kind !== 6) return true;
  const b = ipv6Bytes(ip);
  if (!b) return true;
  return (
    // 未指定 ::/128、环回 ::1/128、已废弃 IPv4-compatible ::/96
    b.slice(0, 12).every((x) => x === 0) ||
    // IPv4-mapped ::ffff:0:0/96 与 SIIT ::ffff:0:0:0/96
    (b.slice(0, 10).every((x) => x === 0) && b[10] === 255 && b[11] === 255) ||
    (b.slice(0, 8).every((x) => x === 0) && b[8] === 255 && b[9] === 255 && b[10] === 0 && b[11] === 0) ||
    // NAT64 64:ff9b::/96 与本地转换段 64:ff9b:1::/48
    (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && (
      b.slice(4, 12).every((x) => x === 0) || (b[4] === 0x00 && b[5] === 0x01)
    )) ||
    // RFC 6666 丢弃前缀 100::/64
    (b[0] === 0x01 && b[1] === 0x00 && b.slice(2, 8).every((x) => x === 0)) ||
    // IETF 协议保留/Teredo/基准测试 2001::/23、文档段 2001:db8::/32、6to4 2002::/16
    (b[0] === 0x20 && b[1] === 0x01 && (b[2] & 0xfe) === 0x00) ||
    (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) ||
    (b[0] === 0x20 && b[1] === 0x02) ||
    (b[0] & 0xfe) === 0xfc ||
    (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) ||
    // 已废弃的 site-local fec0::/10 仍可能由旧网络内部路由，不能当公网。
    (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) ||
    b[0] === 0xff
  );
}

/**
 * 在每次出站请求前解析当前 DNS 结果，任一 A/AAAA 记录为非公网即拒绝。
 * 这不能让 fetch 与校验共用同一 socket 解析结果，但结合上层精确 origin
 * 白名单，可阻断用户提交临时 rebinding 域名和已解析到内网的记录。
 */
function abortReason(signal) {
  if (signal && signal.reason instanceof Error) return signal.reason;
  const error = new Error('请求已取消');
  error.name = 'AbortError';
  return error;
}

function withTimeout(promise, timeoutMs, message, signal) {
  if (signal && signal.aborted) return Promise.reject(abortReason(signal));
  const racers = [Promise.resolve(promise)];
  let timer;
  let onAbort;
  if (timeoutMs > 0) {
    const ms = Math.max(1, Math.floor(Number(timeoutMs) || 0));
    racers.push(new Promise((_, reject) => {
      timer = setTimeout(() => reject(new ApiError(message, 504)), ms);
    }));
  }
  if (signal) {
    racers.push(new Promise((_, reject) => {
      onAbort = () => reject(abortReason(signal));
      signal.addEventListener('abort', onAbort, { once: true });
    }));
  }
  return Promise.race(racers).finally(() => {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  });
}

async function assertPublicUrl(input, lookup = dns.promises.lookup, timeoutMs = 0, signal) {
  if (signal && signal.aborted) throw abortReason(signal);
  let u;
  try { u = input instanceof URL ? input : new URL(input); } catch (_) {
    throw new ApiError('远程地址不合法', 400);
  }
  if (u.protocol !== 'https:' || u.username || u.password) {
    throw new ApiError('远程地址必须使用无用户信息的 HTTPS', 400);
  }
  let host = u.hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
      host.endsWith('.internal') || host.endsWith('.lan') || host.endsWith('.home') || host.endsWith('.home.arpa')) {
    throw new ApiError('远程主机不得为本地/内网名称', 403);
  }
  if (net.isIP(host)) {
    if (unsafeIp(host)) throw new ApiError('远程主机不得为环回、私网或链路本地地址', 403);
    return [host];
  }
  let answers;
  try {
    const pending = lookup(host, { all: true, verbatim: true, signal });
    answers = timeoutMs > 0 || signal
      ? await withTimeout(pending, timeoutMs, `DNS 解析超时（${host}）`, signal)
      : await pending;
  } catch (e) {
    if (signal && signal.aborted) throw abortReason(signal);
    if (e instanceof ApiError) throw e;
    throw new ApiError(`DNS 解析失败（${host}）：${e.message}`, 502);
  }
  if (!Array.isArray(answers)) answers = answers && answers.address ? [answers] : [];
  if (!answers.length) throw new ApiError(`DNS 未返回地址（${host}）`, 502);
  if (answers.some((x) => !x || unsafeIp(String(x.address || '')))) {
    throw new ApiError(`DNS 解析到非公网地址（${host}）`, 403);
  }
  return answers.map((x) => x.address);
}

function md5(str) {
  return crypto.createHash('md5').update(str, 'utf8').digest('hex');
}

function sign() {
  const ts = Math.floor(Date.now() / 1000);
  const token = md5(`${ts}${API_SECRET}`);
  return { ts, token, tokenparam: `${ts},${API_VERSION}` };
}

/** AES-256-ECB/PKCS5Padding 解密（密钥即 token 的 32 位 hex 字符串） */
function decryptData(b64, token) {
  const raw = Buffer.from(b64, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-ecb', Buffer.from(token, 'utf8'), null);
  decipher.setAutoPadding(true);
  return Buffer.concat([decipher.update(raw), decipher.final()]).toString('utf8');
}

/** 构建 multipart/form-data（对齐 Retrofit @Multipart 的 Part 语义） */
function multipartBody(parts) {
  const boundary = '----JMW' + crypto.randomBytes(12).toString('hex');
  const chunks = [];
  for (const p of parts) {
    if (p.value === undefined || p.value === null) continue;
    if (typeof p.value === 'string' && p.value.includes(boundary)) {
      throw new ApiError('表单内容包含非法字符', 400);
    }
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"\r\n\r\n${p.value}\r\n`,
        'utf8'
      )
    );
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return { contentType: `multipart/form-data; boundary=${boundary}`, body: Buffer.concat(chunks) };
}

/** 解析 Set-Cookie，保留 name=value（JM 只依赖 AVS 等少数 cookie）。
 * 过期/删除 Cookie 用 null 标记，避免把已撤销的 AVS 永久留在会话中。 */
function parseSetCookies(setCookies) {
  const out = {};
  const lines = Array.isArray(setCookies) ? setCookies : [setCookies];
  for (const line of lines) {
    if (typeof line !== 'string') continue;
    const idx = line.indexOf(';');
    const pair = (idx === -1 ? line : line.slice(0, idx)).trim();
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/.test(name) ||
        value.length > 4096 || /[\r\n]/.test(value)) continue;
    const attrs = (idx === -1 ? '' : line.slice(idx + 1)).split(';').map((x) => x.trim());
    const maxAge = attrs.find((x) => /^max-age\s*=/i.test(x));
    const expires = attrs.find((x) => /^expires\s*=/i.test(x));
    // 同时出现两个属性时，有效 Max-Age 优先于 Expires。把二者用 OR
    // 合并会把上游正常续期的 AVS 误判为撤销，导致下一次请求突然掉登录。
    const validMaxAge = maxAge && /^max-age\s*=\s*-?\d+$/i.test(maxAge);
    const expired = validMaxAge
      ? Number(maxAge.replace(/^max-age\s*=\s*/i, '')) <= 0
      : (expires && !Number.isNaN(Date.parse(expires.replace(/^expires\s*=\s*/i, ''))) &&
        Date.parse(expires.replace(/^expires\s*=\s*/i, '')) <= Date.now());
    out[name] = expired || value === '' ? null : value;
  }
  return out;
}

function cookieHeader(cookies) {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function normalizedOrigin(origin) {
  try {
    const url = new URL(String(origin || ''));
    if (url.protocol !== 'https:' || url.username || url.password ||
        (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash ||
        url.origin !== String(origin)) return '';
    return url.origin;
  } catch (_) {
    return '';
  }
}

/** 在指定且已经由调用方确认信任的 origin 上写入一个 Cookie。 */
function setOriginCookie(jar, origin, name, value) {
  const safeOrigin = normalizedOrigin(origin);
  if (!safeOrigin || !jar || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/.test(String(name || ''))) return false;
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (!text || text.length > 4096 || /[\r\n]/.test(text)) return false;
  const store = originCookieStore(jar, safeOrigin, true);
  store[String(name)] = text;
  return true;
}

function originHasCookie(jar, origin, name = 'AVS') {
  const safeOrigin = normalizedOrigin(origin);
  const store = safeOrigin ? originCookieStore(jar, safeOrigin, false) : null;
  return !!(store && typeof store[name] === 'string' && store[name]);
}

function applySetCookies(jar, origin, setCookies) {
  if (!jar || !normalizedOrigin(origin)) return;
  const received = parseSetCookies(setCookies);
  if (!Object.keys(received).length) return;
  const store = originCookieStore(jar, normalizedOrigin(origin), true);
  for (const [name, value] of Object.entries(received)) {
    if (value === null) delete store[name];
    else store[name] = value;
  }
  if (!Object.keys(store).length) delete jar.cookiesByOrigin[normalizedOrigin(origin)];
}

class ApiError extends Error {
  constructor(message, code, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    // 4xx 默认是可纠正的客户端输入/权限错误；5xx 默认包含内部或上游细节，
    // 必须由创建处显式声明后才能返回给浏览器。
    const numericCode = Number(code);
    this.expose = options.expose === undefined
      ? (Number.isInteger(numericCode) && numericCode >= 400 && numericCode < 500)
      : options.expose === true;
    if (typeof options.publicMessage === 'string' && options.publicMessage) {
      this.publicMessage = options.publicMessage;
    }
  }
}

const NEVER_SENT_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ENODATA',
  'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL',
]);
const CONNECT_ATTEMPT_CODES = new Set([
  'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL', 'ETIMEDOUT',
]);

/** 请求是否确定未被送达（仅这类错误允许 POST 换域名重发） */
function requestNeverSent(e) {
  // global fetch/undici 通常把网络码放在 cause.code，Node 核心 https 则直接
  // 放在 error.code。两种出站实现都可能被注入，不能因此让可安全重试的
  // POST 在第一条未建立连接的线路上直接失败。
  const chain = [];
  const seen = new Set();
  let current = e;
  while (current && typeof current === 'object') {
    // 异常 cause 理论上可被外部 fetch 实现构造成循环；未知结构一律禁止重放。
    if (seen.has(current)) return false;
    seen.add(current);
    chain.push(current);
    current = current.cause;
  }
  if (current != null) return false;

  // internalConnectMultiple 会把每个地址的 connect 失败放进 AggregateError.errors。
  // 链上只要出现聚合错误，就必须优先验证所有子项，不能让外层伪装的安全 code
  // 绕过混合状态；普通读取/响应超时仍不得重放 POST。
  const aggregates = chain.filter((current) => current instanceof AggregateError);
  if (aggregates.length) {
    return aggregates.every((aggregate) => {
      const attempts = Array.isArray(aggregate.errors) ? aggregate.errors : [];
      return attempts.length > 0 && attempts.every((attempt) =>
        !!attempt && typeof attempt === 'object' && attempt.syscall === 'connect' &&
        CONNECT_ATTEMPT_CODES.has(attempt.code));
    });
  }
  return chain.some((current) => NEVER_SENT_CODES.has(current.code));
}

async function cancelBody(response) {
  try {
    if (response && response.body) await response.body.cancel();
  } catch (_) {}
}

function linkedAbortSignal(timeoutMs, parentSignal, message = '上游请求超时') {
  const controller = new AbortController();
  const onAbort = () => {
    if (!controller.signal.aborted) controller.abort(abortReason(parentSignal));
  };
  if (parentSignal) {
    if (parentSignal.aborted) onAbort();
    else parentSignal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    if (!controller.signal.aborted) controller.abort(new ApiError(message, 504));
  }, positiveTimeout(timeoutMs, TIMEOUT));
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onAbort);
    },
  };
}

/** 按解压后的实际字节读取响应；Content-Length 只作为提前拒绝，不作为信任边界。 */
async function readResponseBuffer(response, maxBytes = MAX_API_RESPONSE_BYTES, label = '上游响应', signal) {
  const limit = Math.max(1, Math.floor(Number(maxBytes) || MAX_API_RESPONSE_BYTES));
  const rawLength = response && response.headers && response.headers.get('content-length');
  if (rawLength && /^\d+$/.test(rawLength) && Number(rawLength) > limit) {
    await cancelBody(response);
    throw new ApiError(`${label}过大`, 502);
  }
  if (!response || !response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await withTimeout(reader.read(), 0, '', signal);
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.length;
      if (total > limit) throw new ApiError(`${label}过大`, 502);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
  } catch (error) {
    try { await reader.cancel(error); } catch (_) {}
    throw error;
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }
}

async function readResponseText(response, maxBytes = MAX_API_RESPONSE_BYTES, label = '上游响应', signal) {
  return (await readResponseBuffer(response, maxBytes, label, signal)).toString('utf8');
}

function originCookieStore(jar, origin, create) {
  if (!jar || !origin) return null;
  if (!jar.cookiesByOrigin || typeof jar.cookiesByOrigin !== 'object' || Array.isArray(jar.cookiesByOrigin)) {
    if (!create) return null;
    jar.cookiesByOrigin = {};
  }
  let store = jar.cookiesByOrigin[origin];
  if (!store || typeof store !== 'object' || Array.isArray(store)) {
    if (!create) return null;
    store = {};
    jar.cookiesByOrigin[origin] = store;
  }
  return store;
}

/**
 * 向上游发起一次 API 请求。
 * hosts: 候选域名列表；jar: { cookiesByOrigin: { [origin]: {...} } } 可选
 * expectJson: 为 false 时直接返回原始文本（chapter_view_template）
 * 返回解密后的 JSON 对象（或原始 HTML 字符串）
 */
// API 线路健康度：上游线路时常间歇性返回 5xx、非 JSON 风控页或超时（生产实测
// 约半数请求先在首选线路失败再换线，平均多花 4 秒以上）。失败线路进入指数退避
// 冷却期，期间排到候选列表末尾；成功即清除。只调整顺序，从不移除候选，因此
// 所有线路都失败时仍会按原顺序尝试，不改变最终的可用性语义。
const API_HOST_COOLDOWN_BASE_MS = 30_000;
const API_HOST_COOLDOWN_MAX_MS = 5 * 60_000;
const apiHostHealth = new Map();

function noteApiHostFailure(origin, now = Date.now()) {
  if (!origin) return;
  const prev = apiHostHealth.get(origin);
  const failures = Math.min(20, (prev?.failures || 0) + 1);
  const delay = Math.min(API_HOST_COOLDOWN_MAX_MS, API_HOST_COOLDOWN_BASE_MS * 2 ** (failures - 1));
  apiHostHealth.set(origin, { failures, until: now + delay });
  if (apiHostHealth.size > 64) apiHostHealth.delete(apiHostHealth.keys().next().value);
}

function noteApiHostSuccess(origin) {
  if (origin) apiHostHealth.delete(origin);
}

function apiHostCoolingDown(origin, now = Date.now()) {
  const row = apiHostHealth.get(origin);
  return !!row && row.until > now;
}

function resetApiHostHealth() {
  apiHostHealth.clear();
}

function hostOriginOf(host) {
  try { return new URL(host).origin; } catch (_) { return ''; }
}

/**
 * 健康线路保持原顺序在前，冷却中的线路按原顺序排后。首选线路在以下情况保持首位：
 *  - 持有该会话的 AVS 登录 Cookie：登录态绑定精确 origin，换线只会触发 401 重试；
 *  - 是该会话选定/记住的线路（jar.apiHost）：健康度只调整备用线路的顺序，不得借
 *    onSuccess 的 rememberHost 悄悄改写用户选择。
 */
function orderHostsByHealth(list, jar, cookieOrigins, now = Date.now()) {
  if (!Array.isArray(list) || list.length < 2 || !apiHostHealth.size) return list;
  const first = hostOriginOf(list[0]);
  const sessionHost = jar && jar.apiHost ? hostOriginOf(jar.apiHost) : '';
  const pinned = !!first && ((sessionHost && sessionHost === first)
    || !!(jar && cookieOrigins.has(first) && originHasCookie(jar, first, 'AVS')));
  const head = pinned ? [list[0]] : [];
  const healthy = [];
  const cooling = [];
  for (const host of pinned ? list.slice(1) : list) {
    (apiHostCoolingDown(hostOriginOf(host), now) ? cooling : healthy).push(host);
  }
  return cooling.length ? [...head, ...healthy, ...cooling] : list;
}

async function upstreamRequest({
  method = 'GET', path, query = {}, form = null, formEncoding = 'multipart', hosts, jar, cookieHosts,
  dnsLookup, fetchImpl = fetch, signal, onSuccess, retryUnauthorized = false, trace = null,
}) {
  method = String(method || 'GET').toUpperCase();
  const expectJson = !/chapter_view_template/.test(path);

  const qs = Object.entries(query)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');

  let body = null;
  let contentType = null;
  if (form) {
    if (formEncoding === 'urlencoded') {
      const params = new URLSearchParams();
      for (const part of form) {
        if (part.value !== undefined && part.value !== null) params.append(part.name, String(part.value));
      }
      body = Buffer.from(params.toString(), 'utf8');
      contentType = 'application/x-www-form-urlencoded';
    } else {
      const mp = multipartBody(form);
      body = mp.body;
      contentType = mp.contentType;
    }
  }

  let lastErr = null;
  const baseList = hosts && hosts.length ? hosts : BUILTIN_API_HOSTS;
  // Cookie 只能发往服务器明确信任的 origin。即使调用方误把其他 Host
  // 放入候选列表，也不会带出 AVS 等登录 Cookie。
  const cookieOrigins = new Set((cookieHosts || BUILTIN_API_HOSTS).map(hostOriginOf).filter(Boolean));
  // 冷却中的线路排后；不移除任何候选。
  const list = orderHostsByHealth(baseList, jar, cookieOrigins);
  let authFailureErr = null;
  const hasSessionAvs = Boolean(
    retryUnauthorized && jar && [...cookieOrigins].some((origin) => originHasCookie(jar, origin, 'AVS')),
  );
  // 按请求开始时可用的登录线路判断。一次 401 加上另一路超时/网关错误，
  // 不等于所有凭证都已失效；不能因此清除整份本地登录态。
  const unconfirmed = new Set(hasSessionAvs && method === 'GET'
    ? list.map(hostOriginOf).filter((origin) => cookieOrigins.has(origin) && originHasCookie(jar, origin, 'AVS'))
    : []);
  const noteUnauthorized = (error) => {
    unconfirmed.delete(error.authOrigin);
    authFailureErr ||= error;
  };
  // 仅两个只读的个人接口允许在唯一登录线路收到损坏的 200 响应后补读。
  // 不复制凭证，也不能用切换账号后的 Cookie 重发旧用户的查询。
  const accountRead = hasSessionAvs && method === 'GET' && (path === '/daily' || path === '/favorite');
  const account = accountRead && jar.user;
  let repeatRead = null;
  const sameLogin = () => account && jar.user === account
    && originCookieStore(jar, repeatRead.origin, false)?.AVS === repeatRead.avs;
  const hasLaterAuthHost = (index) => {
    if (!jar) return false;
    for (let j = index + 1; j < list.length; j++) {
      let origin = '';
      try { origin = new URL(list[j]).origin; } catch (_) {}
      if (cookieOrigins.has(origin) && originHasCookie(jar, origin, 'AVS')) return true;
    }
    return false;
  };
  const deadline = Date.now() + TOTAL_TIMEOUT;
  let actualAttempts = 0;
  for (let i = 0; i < list.length; i++) {
    if (signal && signal.aborted) throw abortReason(signal);
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const host = list[i].replace(/\/+$/, '');
    const hostOrigin = hostOriginOf(host);
    const cookieTrusted = cookieOrigins.has(hostOrigin);
    if (repeatRead && (hostOrigin !== repeatRead.origin || !sameLogin())) break;
    // 已持有有效 AVS 的认证请求（或收到 401 后的认证恢复）只在持有 AVS 的精确 origin 间尝试：
    // 避免首选认证线路瞬时超时/5xx 后向无凭证备用线路裸发请求，触发假 401 并误清本地登录态。
    if ((authFailureErr || hasSessionAvs) && !(cookieTrusted && originHasCookie(jar, hostOrigin, 'AVS'))) continue;
    const attemptStarted = Date.now();
    const attemptIndex = actualAttempts++;
    if (trace && typeof trace === 'object') {
      trace.attempts = attemptIndex + 1;
      trace.retry_count = attemptIndex;
      try { trace.upstream_host = new URL(host).hostname.toLowerCase().slice(0, 253); } catch (_) { trace.upstream_host = ''; }
      trace.error_type = '';
    }
    const url = `${host}${path}${qs ? `?${qs}` : ''}`;
    let validatedAddresses;
    try {
      // 每次 fetch 前检查当前全部 A/AAAA，避免受信域名被错误 DNS/重绑定到内网。
      validatedAddresses = await assertPublicUrl(
        host,
        dnsLookup || dns.promises.lookup,
        Math.min(TIMEOUT, remaining),
        signal
      );
    } catch (e) {
      if (signal && signal.aborted) throw abortReason(signal);
      if (trace && typeof trace === 'object') {
        trace.upstream_ms = Math.max(0, Date.now() - attemptStarted);
        trace.error_type = 'dns';
      }
      noteApiHostFailure(hostOrigin);
      lastErr = e instanceof ApiError ? e : new ApiError(e.message || 'DNS 安全校验失败', 502);
      continue; // 尚未发送请求，GET/POST 均可安全尝试下一个候选
    }
    const fetchRemaining = deadline - Date.now();
    if (fetchRemaining <= 0) break;
    const cookieStore = cookieTrusted ? originCookieStore(jar, hostOrigin, false) : null;
    if (repeatRead && !sameLogin()) break; // DNS 等待期间也可能退出登录
    const sentAvs = account && cookieStore?.AVS;
    const { token, tokenparam } = sign();
    const headers = {
      'User-Agent': UA,
      token,
      tokenparam,
    };
    if (cookieStore && Object.keys(cookieStore).length) headers.Cookie = cookieHeader(cookieStore);
    if (contentType) headers['Content-Type'] = contentType;

    let res;
    const attemptBudget = Math.min(TIMEOUT, fetchRemaining);
    const attempt = linkedAbortSignal(attemptBudget, signal);
    // 总预算极度不足导致的截短超时不代表线路故障；但生产单次超时 >=8s 时，
    // 若该候选已获得 >=4s 充足窗口仍无首包响应（例如 35s 总预算下的第 4 跳 ~5s），
    // 同样记入冷却，防止劣质兜底域名逃逸冷却后在下一请求反超主线路。
    const minFaultBudget = TIMEOUT >= 8000 ? 4000 : TIMEOUT;
    const noteAttemptFailure = (timedOut) => {
      if (!(timedOut && attemptBudget < minFaultBudget)) noteApiHostFailure(hostOrigin);
    };
    try {
      res = await fetchImpl(url, {
        method,
        headers,
        body,
        // API 域名不允许透过 30x 把带 Cookie 的请求导向未信任主机。
        redirect: 'manual',
        signal: attempt.signal,
        // features.outboundFetch 复用本次校验通过的地址集固定给真实 TLS 连接，
        // 避免同一请求做两次 DNS 解析；标准 fetch 实现会忽略未知私有字段。
        jmwLookup: dnsLookup,
        jmwValidatedAddresses: validatedAddresses,
        jmwValidatedHost: new URL(host).hostname.replace(/^\[|\]$/g, '').toLowerCase(),
        jmwTrace: trace,
      });
    } catch (e) {
      if (trace && typeof trace === 'object') {
        trace.upstream_ms = Math.max(0, Date.now() - attemptStarted);
        const code = String(e?.code || e?.cause?.code || '').toUpperCase();
        trace.error_type = /^(?:EAI_|ENOTFOUND|ENODATA)/.test(code) ? 'dns'
          : /TIMEOUT/.test(code) ? 'timeout'
          : /^(?:ECONN|ENET|EHOST|EPIPE|ERR_SOCKET)/.test(code) ? 'connect' : 'network';
      }
      attempt.cleanup();
      if (signal && signal.aborted) throw abortReason(signal);
      const timedOut = attempt.signal.aborted && attempt.signal.reason instanceof Error
        ? attempt.signal.reason : null;
      if (method !== 'GET' && !requestNeverSent(e)) {
        if (timedOut instanceof ApiError) throw timedOut;
        throw new ApiError(`网络错误：${e.message || e.code || '连接失败'}`, 504, { cause: e });
      }
      noteAttemptFailure(!!timedOut);
      lastErr = timedOut || e;
      continue; // 网络层错误（超时/DNS/连接失败）→ 尝试下一个域名
    }

    try {
    // 收到响应头后立即记录本次上游耗时；成功响应在读取/解密完成后会
    // 再覆盖为完整耗时。这样 4xx/5xx/重定向等无正文分支不会留下旧值。
    if (trace && typeof trace === 'object') {
      trace.upstream_ms = Math.max(0, Date.now() - attemptStarted);
    }
    // Set-Cookie 可能同时出现在成功和错误响应（例如上游主动撤销 AVS）中，
    // 先于状态判断应用删除/更新语义。Node fetch 有 getSetCookie，测试桩和
    // 部分实现则只能通过普通 header 暴露单值。
    if (jar && cookieTrusted) {
      let set = [];
      try {
        set = typeof res.headers?.getSetCookie === 'function'
          ? res.headers.getSetCookie()
          : (res.headers?.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
      } catch (_) {}
      applySetCookies(jar, hostOrigin, set);
    }
    if (res.status >= 300 && res.status < 400) {
      if (trace && typeof trace === 'object') trace.error_type = 'redirect';
      noteApiHostFailure(hostOrigin);
      lastErr = new ApiError(`上游返回了不允许的重定向（HTTP ${res.status}）`, 502);
      await cancelBody(res);
      if (method === 'GET') continue;
      throw lastErr;
    }
    if (res.status >= 500) {
      if (trace && typeof trace === 'object') trace.error_type = 'http_5xx';
      noteApiHostFailure(hostOrigin);
      lastErr = new ApiError(`上游服务器错误（HTTP ${res.status}）`, 502);
      await cancelBody(res);
      if (method === 'GET') continue;
      throw lastErr; // 非幂等 POST 可能已执行，不得换域名重放
    }
    if (res.status === 403 && !accountRead && method === 'GET' && i < list.length - 1
        && (!hasSessionAvs || hasLaterAuthHost(i))) {
      if (trace && typeof trace === 'object') trace.error_type = 'http_403';
      noteApiHostFailure(hostOrigin);
      lastErr = new ApiError('请求被上游拒绝（HTTP 403）', 403);
      await cancelBody(res);
      continue; // 域名常被逐一封锁 → 尝试下一个
    }
    if (res.status === 401) {
      if (trace && typeof trace === 'object') trace.error_type = 'auth';
      const authError = new ApiError('请求被上游拒绝（HTTP 401），请重新登录', 401, {
        publicMessage: '上游账号或会话无效',
      });
      authError.authFailure = true;
      authError.authOrigin = hostOrigin;
      await cancelBody(res);
      if (retryUnauthorized && method === 'GET') {
        noteUnauthorized(authError);
        continue;
      }
      throw authError;
    }
    if (res.status === 403) {
      if (trace && typeof trace === 'object') trace.error_type = 'http_403';
      await cancelBody(res);
      if (accountRead) {
        throw new ApiError('上游拒绝读取账号数据', 403, { publicMessage: '上游暂未允许读取，请稍后再试' });
      }
      throw new ApiError('请求被上游拒绝（HTTP 403），请尝试更换 API 域名', 403);
    }
    // 首页/远端设置是线路能力端点，分流域名退役时常直接返回 HTML
    // 404/410；这两条幂等路由可安全换线。不能把规则扩到 /album、
    // /chapter 等资源路由，否则会把真实“不存在”语义误报成线路故障。
    if ((res.status === 404 || res.status === 410) && method === 'GET' &&
        (path === '/promote' || path === '/setting')) {
      if (trace && typeof trace === 'object') trace.error_type = 'http_404';
      noteApiHostFailure(hostOrigin);
      lastErr = new ApiError(`上游线路不支持当前接口（HTTP ${res.status}）`, 502);
      await cancelBody(res);
      continue;
    }
    if (res.status >= 400) {
      if (trace && typeof trace === 'object') trace.error_type = 'http_4xx';
      await cancelBody(res);
      throw new ApiError(`请求失败（HTTP ${res.status}）`, res.status);
    }

    let text;
    try {
      text = await readResponseText(res, MAX_API_RESPONSE_BYTES, '上游 API 响应', attempt.signal);
    } catch (e) {
      if (trace && typeof trace === 'object') {
        trace.upstream_ms = Math.max(0, Date.now() - attemptStarted);
        trace.error_type = 'response';
      }
      if (signal && signal.aborted) throw abortReason(signal);
      const timedOut = attempt.signal.aborted && attempt.signal.reason instanceof Error
        ? attempt.signal.reason : null;
      noteAttemptFailure(timedOut instanceof ApiError);
      lastErr = timedOut instanceof ApiError
        ? timedOut
        : (e instanceof ApiError ? e : new ApiError('读取上游响应失败：' + e.message, 502));
      if (method === 'GET') continue;
      throw lastErr;
    }

    if (!expectJson) {
      // HTTP 200 也可能是风控/维护页。必须在标记线路成功之前验证
      // 章节内容，让幂等 GET 仍能在同一总预算内尝试备用线路。
      try {
        parsePhotoHtml(text);
      } catch (error) {
        if (trace && typeof trace === 'object') {
          trace.upstream_ms = Math.max(0, Date.now() - attemptStarted);
          trace.error_type = 'response';
        }
        if (signal && signal.aborted) throw abortReason(signal);
        noteApiHostFailure(hostOrigin);
        lastErr = new ApiError(error.message || '解析章节 HTML 失败', 502);
        if (method === 'GET') continue;
        throw lastErr; // 即使返回异常页面，非幂等请求也可能已执行。
      }
      if (typeof onSuccess === 'function') {
        await onSuccess({ origin: hostOrigin, host, index: attemptIndex, response: res, result: text,
          durationMs: Math.max(0, Date.now() - attemptStarted) });
      }
      if (trace && typeof trace === 'object') {
        trace.upstream_ms = Math.max(0, Date.now() - attemptStarted);
        trace.error_type = '';
      }
      noteApiHostSuccess(hostOrigin);
      return text;
    }

    let json;
    try {
      json = JSON.parse(text);
    } catch (_) {
      // JSON 接口的 HTML/纯文本风控页都不是成功响应。
      if (trace && typeof trace === 'object') {
        trace.upstream_ms = Math.max(0, Date.now() - attemptStarted);
        trace.error_type = 'invalid_json';
      }
      noteApiHostFailure(hostOrigin);
      lastErr = new ApiError('上游返回了非 JSON 异常响应，请尝试更换 API 域名', 502);
      if (sentAvs && actualAttempts === 1 && res.status === 200 && !res.headers?.get?.('retry-after')
          && !hasLaterAuthHost(i) && deadline - Date.now() >= 1250) {
        repeatRead = { origin: hostOrigin, avs: sentAvs };
        if (!sameLogin()) break;
        await delay(250, undefined, { signal: signal || undefined });
        // 仍受原始总 deadline、取消信号和逐次 DNS 校验约束。
        i--;
        continue;
      }
      if (method === 'GET') continue;
      throw lastErr;
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      if (trace && typeof trace === 'object') {
        trace.upstream_ms = Math.max(0, Date.now() - attemptStarted);
        trace.error_type = 'response';
      }
      noteApiHostFailure(hostOrigin);
      lastErr = new ApiError('上游返回了非对象 JSON 异常响应', 502);
      if (method === 'GET') continue;
      throw lastErr;
    }
    if (json.code === 200) {
      if (typeof json.data === 'string' && json.data.length > 0) {
        try {
          json.data = JSON.parse(decryptData(json.data, token));
        } catch (e) {
          if (trace && typeof trace === 'object') {
            trace.upstream_ms = Math.max(0, Date.now() - attemptStarted);
            trace.error_type = 'decode';
          }
          noteApiHostFailure(hostOrigin);
          lastErr = new ApiError('响应解密失败：' + e.message, 502);
          if (method === 'GET') continue;
          throw lastErr;
        }
      }
      if (typeof onSuccess === 'function') {
        await onSuccess({ origin: hostOrigin, host, index: attemptIndex, response: res, result: json,
          durationMs: Math.max(0, Date.now() - attemptStarted) });
      }
      if (trace && typeof trace === 'object') {
        trace.upstream_ms = Math.max(0, Date.now() - attemptStarted);
        trace.error_type = '';
      }
      noteApiHostSuccess(hostOrigin);
      return json;
    }
    const upstreamCode = Number(json.code);
    if (trace && typeof trace === 'object') {
      trace.upstream_ms = Math.max(0, Date.now() - attemptStarted);
      trace.error_type = upstreamCode === 401 ? 'auth'
        : upstreamCode === 403 ? 'api_403' : upstreamCode >= 500 ? 'http_5xx' : 'upstream_error';
    }
    const effectiveCode = Number.isInteger(upstreamCode) && upstreamCode >= 500 ? 502 : json.code;
    const authError = new ApiError(json.errorMsg || `接口错误（code=${json.code}）`, effectiveCode, {
      expose: Number.isInteger(upstreamCode) && upstreamCode >= 400 && upstreamCode < 500,
      publicMessage: upstreamCode === 401
        ? '上游账号或会话无效'
        : '上游接口拒绝了请求',
    });
    if (upstreamCode === 401) {
      authError.authFailure = true;
      authError.authOrigin = hostOrigin;
      if (retryUnauthorized && method === 'GET') {
        noteUnauthorized(authError);
        continue;
      }
    }
    throw authError;
    } finally {
      attempt.cleanup();
    }
  }
  if (authFailureErr && !unconfirmed.size) throw authFailureErr;
  if (authFailureErr && trace && typeof trace === 'object') trace.error_type = 'partial_auth';
  if (lastErr instanceof ApiError) throw lastErr;
  throw new ApiError('无法连接上游 API（已尝试所有域名）：' + (lastErr ? lastErr.message : ''), 504, {
    cause: lastErr instanceof Error ? lastErr : undefined,
  });
}

module.exports = {
  ApiError,
  resetApiHostHealth,
  orderHostsByHealth,
  noteApiHostFailure,
  noteApiHostSuccess,
  BUILTIN_API_HOSTS,
  BUILTIN_IMAGE_HOSTS,
  API_VERSION,
  TIMEOUT,
  TOTAL_TIMEOUT,
  MAX_API_RESPONSE_BYTES,
  positiveTimeout,
  md5,
  sign,
  decryptData,
  assertPublicUrl,
  unsafeIp,
  linkedAbortSignal,
  readResponseBuffer,
  readResponseText,
  parseSetCookies,
  setOriginCookie,
  originHasCookie,
  upstreamRequest,
};
