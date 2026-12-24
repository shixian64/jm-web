'use strict';

const assert = require('assert');
const { spawn } = require('child_process');
const crypto = require('crypto');
const { EventEmitter, once } = require('events');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jmw-backend-test-'));
fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
  apiHost: 123,
  customApiHosts: {},
  extraImageHosts: {},
  imgHost: [],
}));
process.env.JMW_DATA_DIR = dataDir;
delete process.env.ACCESS_PASSWORD;
delete process.env.JM_API_BASE;
delete process.env.AI_API_KEY;
delete process.env.TAVILY_API_KEY;
process.env.JMW_TRUST_PROXY = '10.0.0.0/8';
process.env.JM_TIMEOUT = '80';
process.env.JM_TOTAL_TIMEOUT = '160';
process.env.JMW_MAX_IMAGE_BYTES = String(1 << 20);
process.env.JMW_MAX_API_RESPONSE_BYTES = String(1 << 20);

const settings = require('../lib/settings');
const sessions = require('../lib/sessions');
const features = require('../lib/features');
const {
  ApiError, upstreamRequest, assertPublicUrl, positiveTimeout,
  MAX_API_RESPONSE_BYTES, BUILTIN_API_HOSTS, parseSetCookies,
} = require('../lib/jm-api');
const {
  server,
  bindClientAbort,
  clientIp,
  requestIsSecure,
  rateLimit,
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
  imageCacheKeyForPath,
  imageCacheKeyForUrl,
  cacheKeyForFetchedImage,
  getImageCache,
  setImageCache,
  clearImageCache,
  imageCacheStats,
  waitForImageRequestSlot,
  acquireImageRequestSlot,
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
  clearImageFailureCache,
  flushImageStats,
  shouldLogImageRequest,
  MAX_IMAGE_HOST_ATTEMPTS,
  IMAGE_DEFINITIVE_FAILURE_LIMIT,
} = require('../server');

const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];

function encryptedResponse(token, value) {
  const cipher = crypto.createCipheriv('aes-256-ecb', Buffer.from(token, 'utf8'), null);
  cipher.setAutoPadding(true);
  const data = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(value))),
    cipher.final(),
  ]).toString('base64');
  return new Response(JSON.stringify({ code: 200, data }), { status: 200 });
}

function sessionFileCount() {
  return fs.readdirSync(path.join(dataDir, 'sessions')).filter((x) => x.endsWith('.json')).length;
}

async function rawRequest(port, request) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const chunks = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('raw request timeout'));
    }, 3000);
    socket.on('connect', () => socket.write(request));
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('close', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('latin1'));
    });
  });
}

async function closeServer() {
  if (!server.listening) return;
  await new Promise((resolve) => server.close(resolve));
}

async function withProtectedServer(run, ownerPassword = 'unit-feedback-password') {
  const protectedDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jmw-protected-test-'));
  const entry = path.join(__dirname, '..', 'server.js');
  const script = `
    const { server } = require(${JSON.stringify(entry)});
    server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
    process.on('message', (message) => {
      if (message === 'close') server.close(() => process.exit(0));
    });
  `;
  const child = spawn(process.execPath, ['-e', script], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      ACCESS_PASSWORD: 'protected-test-password',
      FEEDBACK_ADMIN_PASSWORD: ownerPassword,
      JMW_DATA_DIR: protectedDataDir,
    },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  try {
    const protectedPort = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`protected server start timeout: ${stderr}`)), 5000);
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`protected server exited early (${code ?? signal}): ${stderr}`));
      });
      child.once('message', (message) => {
        if (!message || !Number.isInteger(message.port)) return;
        clearTimeout(timer);
        resolve(message.port);
      });
    });
    await run(protectedPort);
  } finally {
    if (child.exitCode === null && child.connected) child.send('close');
    if (child.exitCode === null) {
      await new Promise((resolve) => {
        let timer;
        const finish = () => { clearTimeout(timer); resolve(); };
        child.once('exit', finish);
        timer = setTimeout(() => { child.kill(); finish(); }, 3000);
        if (child.exitCode !== null) finish();
      });
    }
    fs.rmSync(protectedDataDir, { recursive: true, force: true });
  }
}

class MockServerResponse extends EventEmitter {
  constructor(backpressureOnce = false, autoDrain = true) {
    super();
    this.backpressureOnce = backpressureOnce;
    this.autoDrain = autoDrain;
    this.destroyed = false;
    this.headersSent = false;
    this.writableEnded = false;
    this.chunks = [];
  }

  writeHead(status, headers) {
    this.statusCode = status;
    this.headers = headers;
    this.headersSent = true;
  }

  write(chunk) {
    const copy = Buffer.from(chunk);
    this.chunks.push(copy);
    this.emit('write', copy);
    if (this.backpressureOnce) {
      this.backpressureOnce = false;
      if (this.autoDrain) setImmediate(() => this.emit('drain'));
      return false;
    }
    return true;
  }

  end(chunk) {
    if (chunk) this.chunks.push(Buffer.from(chunk));
    this.writableEnded = true;
    this.emit('finish');
  }

  destroy() {
    this.destroyed = true;
    this.emit('close');
  }
}

(async () => {
  const originalFetch = global.fetch;
  const originalOutboundFetch = features.outboundFetch;
  // 业务路由测试使用可控 fetch 桩；真实 TLS/lookup 行为由 https-fetch.test.js 覆盖。
  features.outboundFetch = (input, init) => global.fetch(input, init);
  try {
    assert.strictEqual(server.keepAliveTimeout, 20_000, '服务端空闲超时必须长于入口的 15s 复用窗口');
    // settings.json 类型损坏时应回退到安全值。
    assert.deepStrictEqual(settings.get().customApiHosts, []);
    assert.deepStrictEqual(settings.get().extraImageHosts, []);
    for (const host of [
      'http://example.com', 'https://localhost', 'https://127.0.0.1',
      'https://10.0.0.1', 'https://169.254.169.254', 'https://[::1]',
      'https://user:pass@example.com', 'https://example.com/path',
    ]) assert.strictEqual(settings.normalizeHost(host), '', host);
    assert.strictEqual(settings.normalizeHost('example.com'), 'https://example.com');
    assert.strictEqual(settings.isKnownImageHost('https://cdn-msp9.jmapiproxy3.cc'), true);
    assert.strictEqual(settings.isKnownImageHost('https://cdn-msp.example.com'), false);
    assert.strictEqual(settings.addImageHost('https://attacker.example'), false,
      '章节 imghost 不得永久扩张为任意公网白名单');
    assert.strictEqual(settings.isTrustedApiHost('https://example.com'), false);
    assert.strictEqual(settings.isTrustedApiHost(settings.apiHosts()[0]), true);
    assert.strictEqual(features.hasUsableIpv6({ lo: [
      { address: '::1', family: 'IPv6', internal: true },
    ] }), false);
    assert.strictEqual(features.hasUsableIpv6({ eth0: [
      { address: 'fe80::1', family: 'IPv6', internal: false },
      { address: '2001:db8::1', family: 'IPv6', internal: false },
    ] }), false);
    assert.strictEqual(features.hasUsableIpv6({ eth0: [
      { address: '240e:1234::1', family: 'IPv6', internal: false },
    ] }), true);
    assert.strictEqual(
      features.normalizeGithubReleaseUrl('owner/repo', 'https://github.com/owner/repo/releases/tag/v1.2.3'),
      'https://github.com/owner/repo/releases/tag/v1.2.3'
    );
    for (const unsafeReleaseUrl of [
      'http://github.com/owner/repo/releases',
      'https://evil.example/owner/repo/releases',
      'https://github.com/other/repo/releases',
      'https://user:pass@github.com/owner/repo/releases',
    ]) assert.strictEqual(features.normalizeGithubReleaseUrl('owner/repo', unsafeReleaseUrl), '');

    // 更新检查以 200 降级时也不能把 DNS/TLS/代理底层错误塞进 message；
    // 详细信息只进入服务端 stderr，浏览器获得稳定通用文案。
    const originalLookup = require('dns').promises.lookup;
    const originalRepo = process.env.JMW_UPDATE_REPO;
    const originalConsoleErrorForUpdate = console.error;
    const updateSecret = 'PRIVATE_UPDATE_DNS_DETAIL_6c19';
    let updateDiagnostic = '';
    require('dns').promises.lookup = async () => { throw new Error(updateSecret); };
    process.env.JMW_UPDATE_REPO = 'owner/repo';
    console.error = (...args) => { updateDiagnostic += args.map(String).join(' '); };
    let degradedUpdate;
    try {
      degradedUpdate = await features.checkUpdate();
    } finally {
      require('dns').promises.lookup = originalLookup;
      if (originalRepo === undefined) delete process.env.JMW_UPDATE_REPO;
      else process.env.JMW_UPDATE_REPO = originalRepo;
      console.error = originalConsoleErrorForUpdate;
    }
    assert.strictEqual(degradedUpdate.message, '更新检查暂时不可用，请稍后重试。');
    assert.ok(!JSON.stringify(degradedUpdate).includes(updateSecret));
    assert.ok(updateDiagnostic.includes(updateSecret));
    await assert.rejects(
      () => assertPublicUrl('https://198.18.0.1/'),
      (error) => error.code === 403,
      'RFC 2544 内部/基准测试网段不得作为公网出站目标'
    );
    for (const address of ['fec0::1', 'fedc:ba98::1', 'feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff']) {
      assert.strictEqual(settings.normalizeHost(`https://[${address}]`), '', '站点本地 IPv6 字面量不得进入服务端白名单');
      await assert.rejects(() => assertPublicUrl(`https://[${address}]/`), (error) => error.code === 403);
      await assert.rejects(
        () => assertPublicUrl('https://upstream.example/', async () => [{ address, family: 6 }]),
        (error) => error.code === 403,
        'DNS 返回废弃但仍可能路由到内网的 fec0::/10 地址时必须拒绝',
      );
    }

    // JM_API_BASE 锁定是强制出站边界，任何 dataSource 都不得回退内置域名。
    settings.setEnvApiHosts(['https://locked.example']);
    for (const source of ['builtin', 'network', 'mixed']) {
      assert.deepStrictEqual(settings.apiHostsForSource(source, ''), ['https://locked.example']);
    }
    assert.deepStrictEqual(settings.allDataSourceHosts(), ['https://locked.example']);
    settings.setEnvApiHosts([]);

    // 非法、非正数或超大的超时配置不得变成无界 DNS 等待或触发 RangeError。
    for (const value of [undefined, '', 'nope', '-1', '0', 'Infinity']) {
      assert.strictEqual(positiveTimeout(value, 20000), 20000, String(value));
    }
    assert.strictEqual(positiveTimeout('80.9', 20000), 80);
    assert.strictEqual(positiveTimeout(String(Number.MAX_SAFE_INTEGER), 20000), 0x7fffffff);
    assert.deepStrictEqual(BUILTIN_API_HOSTS.slice(0, 2), [
      'https://www.cdngwc.net',
      'https://www.cdngwc.cc',
    ]);

    // 直连对端不采信 XFF；只有环回或 JMW_TRUST_PROXY 显式配置的对端可剥离代理链。
    assert.strictEqual(clientIp({
      socket: { remoteAddress: '198.51.100.20' },
      headers: { 'x-forwarded-for': '203.0.113.20' },
    }), '198.51.100.20');
    assert.strictEqual(clientIp({
      socket: { remoteAddress: '10.1.2.3' },
      headers: { 'x-forwarded-for': '203.0.113.20, 10.9.8.7' },
    }), '203.0.113.20');
    assert.strictEqual(clientIp({
      socket: { remoteAddress: '10.1.2.3' },
      headers: { 'x-forwarded-for': 'not-an-ip' },
    }), '10.1.2.3');
    assert.strictEqual(requestIsSecure({ socket: { encrypted: true }, headers: {} }), true);
  assert.strictEqual(requestIsSecure({
      socket: { remoteAddress: '198.51.100.20' }, headers: { 'x-forwarded-proto': 'https' },
    }), false, '不可信直连不得伪造 X-Forwarded-Proto');
    assert.strictEqual(requestIsSecure({
      socket: { remoteAddress: '10.1.2.3' }, headers: { 'x-forwarded-proto': 'https' },
    }), true, '可信反代明确声明 HTTPS 时使用 Secure Cookie');
    assert.strictEqual(requestIsSecure({
      socket: { remoteAddress: '10.1.2.3' }, headers: { 'x-forwarded-proto': 'https, http' },
    }), false, '拒绝含歧义链的 X-Forwarded-Proto');
    assert.strictEqual(Buffer.byteLength('短口令', 'utf8') < 16, true);

    // 图片代理同时受全局与单客户端并发上限约束，释放后槽位必须可复用。
    assert.ok(MAX_IMAGE_CONCURRENCY_PER_IP <= MAX_IMAGE_CONCURRENCY);
    const imageSlotReleases = [];
    for (let i = 0; i < MAX_IMAGE_CONCURRENCY_PER_IP; i++) {
      const release = acquireImageRequestSlot('image-client-test');
      assert.strictEqual(typeof release, 'function');
      imageSlotReleases.push(release);
    }
    assert.strictEqual(acquireImageRequestSlot('image-client-test'), null);
    imageSlotReleases.forEach((release) => release());
    const reusableImageSlot = acquireImageRequestSlot('image-client-test');
    assert.strictEqual(typeof reusableImageSlot, 'function');
    reusableImageSlot();

    // 封面缓存只接收安全的 albums/library/album/novels 路径；章节 photos
    // 不进入缓存，且缓存响应应带长度和命中标记。
    clearImageCache();
    assert.match(imageCacheKeyForPath('/media/albums/123_3x4.jpg'), /^path:/);
    assert.match(imageCacheKeyForPath('/media/library/album/x/thumb/album.jpg'), /^path:/);
    assert.strictEqual(imageCacheKeyForPath('/media/photos/123/00001.jpg'), '');
    assert.strictEqual(imageCacheKeyForPath('/media/albums/../photos/00001.jpg'), '');
    assert.strictEqual(imageCacheKeyForPath('/media/albums/%2e%2e/photos/00001.jpg'), '');
    assert.strictEqual(imageCacheKeyForUrl('https://cdn.example/media/photos/1.jpg'), '');
    const cacheKey = imageCacheKeyForPath('/media/albums/cache-test.jpg');
    const trustedImageHost = settings.imageHosts()[0];
    assert.strictEqual(cacheKeyForFetchedImage(cacheKey, `${trustedImageHost}/media/albums/cache-test.jpg`), cacheKey);
    assert.strictEqual(cacheKeyForFetchedImage(cacheKey, `${trustedImageHost}/media/photos/1.jpg`), '');
    assert.ok(MAX_IMAGE_CACHE_BYTES >= MAX_IMAGE_CACHE_ENTRY_BYTES);
    assert.strictEqual(setImageCache(cacheKey, { mime: 'image/jpeg', body: Buffer.from('cover-cache') }), true);
    const cachedCover = getImageCache(cacheKey);
    assert.ok(cachedCover && cachedCover.body.toString() === 'cover-cache');
    const cachedRes = new MockServerResponse();
    assert.strictEqual(sendCachedImage(cachedRes, cachedCover, 1), true);
    assert.strictEqual(cachedRes.statusCode, 200);
    assert.strictEqual(cachedRes.headers['X-JMW-Image-Cache'], 'HIT');
    assert.strictEqual(Buffer.concat(cachedRes.chunks).toString(), 'cover-cache');

    // 图片线路只对网络/超时/429/5xx 熔断；到期后仅放行一个半开探测，
    // 成功即恢复。绝对 URL 的备用候选必须原样保留 path/query。
    clearImageHostHealth();
    const healthHost = settings.imageHosts()[0];
    const healthStarted = Date.now();
    assert.strictEqual(classifyImageFailure(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), 'timeout');
    assert.strictEqual(isTransientImageFailure(429), true);
    assert.strictEqual(isTransientImageFailure(new ApiError('bad mime', 415)), false);
    assert.strictEqual(markImageHostFailed(healthHost, 503, 1000), true);
    assert.strictEqual(reserveImageHost(healthHost, healthStarted), false);
    assert.strictEqual(reserveImageHost(healthHost, healthStarted + 1500), true);
    assert.strictEqual(reserveImageHost(healthHost, healthStarted + 1500), false);
    releaseImageHostProbe(healthHost);
    assert.strictEqual(reserveImageHost(healthHost, healthStarted + 1500), true);
    markImageHostHealthy(healthHost);
    assert.strictEqual(reserveImageHost(healthHost, healthStarted + 1500), true);
    const signedCandidates = imageUrlCandidates(`${healthHost}/media/photos/7/0001.webp?token=test-signature&v=2`);
    assert.ok(signedCandidates.length >= 2);
    assert.ok(signedCandidates.every((url) => url.pathname === '/media/photos/7/0001.webp'));
    assert.ok(signedCandidates.every((url) => url.search === '?token=test-signature&v=2'));
    assert.strictEqual(new Set(signedCandidates.map((url) => url.origin)).size, signedCandidates.length);
    clearImageHostHealth();

    // 首次取图只在已有近期可用的备用线路时缩短首块等待，不改变最后线路/总预算。
    {
      const [first, second] = settings.imageHosts();
      const hosts = [first, second];
      const now = Date.now();
      assert.strictEqual(imageAttemptBudget(hosts, first, 1, 30000, now), 8000);
      noteImageHostResult(second, 400, false, now);
      noteImageHostResult(second, 380, true, now);
      assert.strictEqual(imageAttemptBudget(hosts, first, 1, 30000, now), 8000, '仅有一次成功不足以缩短首块等待');
      noteImageHostResult(second, 440, true, now);
      assert.strictEqual(imageAttemptBudget(hosts, first, 1, 30000, now), 4500);
      assert.strictEqual(imageAttemptBudget(hosts.map((h) => new URL('/media/test', h)), first, 1, 30000, now), 4500);
      assert.strictEqual(imageAttemptBudget(hosts, first, 2, 30000, now), 8000);
      assert.strictEqual(imageAttemptBudget(hosts, first, 1, 275, now), 275);
      assert.strictEqual(imageAttemptBudget(hosts, first, 1, 30000, now + 301000), 8000);
      noteImageHostResult(second, 400, true, now + 301000);
      assert.strictEqual(imageAttemptBudget(hosts, first, 1, 30000, now + 301000), 8000, '旧样本不可作为近期备线依据');
      noteImageHostResult(second, 400, true, now + 301000);
      markImageHostFailed(second, 503);
      assert.strictEqual(imageAttemptBudget(hosts, first, 1, 30000, now + 301000), 8000);
      assert.strictEqual(imageRouteDuration(8700, 7800), 900, '代理到客户端的写阻塞不应计入 CDN 评分');
      assert.strictEqual(imageRouteDuration(900, 950), 1);
      clearImageHostHealth();
    }
    const streamedCoverKey = imageCacheKeyForPath('/media/albums/streamed-cover.jpg');
    const streamedCover = new Response('streamed-cover', { headers: { 'Content-Type': 'image/jpeg' } });
    const streamedCoverRes = new MockServerResponse();
    await sendUpstreamImage(streamedCoverRes, streamedCover, 1, undefined, 1000, streamedCoverKey);
    assert.strictEqual(getImageCache(streamedCoverKey).body.toString(), 'streamed-cover');
    assert.ok(imageCacheStats().entries >= 2);
    clearImageCache();

    // 排队请求应在释放槽位后得到可复用的释放函数，而不是立即 503。
    const heldImageSlots = [];
    for (let i = 0; i < MAX_IMAGE_CONCURRENCY_PER_IP; i++) {
      heldImageSlots.push(acquireImageRequestSlot('image-queue-test'));
    }
    const queuedSlotPromise = waitForImageRequestSlot('image-queue-test');
    heldImageSlots[0]();
    const queuedRelease = await queuedSlotPromise;
    assert.strictEqual(typeof queuedRelease, 'function');
    queuedRelease();
    heldImageSlots.slice(1).forEach((release) => release());

    const abortQueuedSlots = [];
    for (let i = 0; i < MAX_IMAGE_CONCURRENCY_PER_IP; i++) {
      abortQueuedSlots.push(acquireImageRequestSlot('image-abort-queue-test'));
    }
    const abortQueuedController = new AbortController();
    const abortedQueuedPromise = waitForImageRequestSlot('image-abort-queue-test', abortQueuedController.signal);
    abortQueuedController.abort();
    assert.strictEqual(await abortedQueuedPromise, null);
    abortQueuedSlots.forEach((release) => release());

    // 端到端：healthz、method allowlist 与畸形请求目标。
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    let response = await originalFetch(`http://127.0.0.1:${port}/healthz`);
    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.headers.get('set-cookie'), null);
    assert.deepStrictEqual(await response.json(), { ok: true });
    assert.strictEqual(sessionFileCount(), 0);

    response = await originalFetch(`http://127.0.0.1:${port}/`);
    assert.strictEqual(response.status, 200);
    const csp = response.headers.get('content-security-policy') || '';
    for (const directive of [
      "frame-ancestors 'none'", "base-uri 'self'", "object-src 'none'", "form-action 'self'",
      "worker-src 'self' blob:",
    ]) {
      assert.ok(csp.includes(directive), directive);
    }

    // 静态资源和 SPA 回退的 HEAD 元数据应与 GET 一致，且绝不返回实体。
    // 固定 identity 编码以便比较实体字节；压缩协商另有断言。
    const identity = { 'accept-encoding': 'identity' };
    for (const pathname of ['/js/app.js', '/js/descramble-worker.js', '/a-client-route']) {
      const get = await originalFetch(`http://127.0.0.1:${port}${pathname}`, { headers: identity });
      if (pathname.endsWith('.js')) {
        assert.match(get.headers.get('content-type') || '', /^text\/javascript\b/i, pathname);
      }
      const getBytes = (await get.arrayBuffer()).byteLength;
      const head = await originalFetch(`http://127.0.0.1:${port}${pathname}`, { method: 'HEAD', headers: identity });
      assert.strictEqual(head.status, get.status, pathname);
      assert.strictEqual(Number(head.headers.get('content-length')), getBytes, pathname);
      assert.strictEqual(head.headers.get('etag'), get.headers.get('etag'), pathname);
      assert.strictEqual((await head.arrayBuffer()).byteLength, 0, pathname);
    }

    // ETag 必须来自内容哈希：发布制品 mtime 统一为 0，旧的 size-mtime ETag
    // 会让同字节数的新模块被 304 命中旧版本。
    const appJsBytes = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'));
    const appJsHash = crypto.createHash('sha256').update(appJsBytes).digest('base64url').slice(0, 16);
    response = await originalFetch(`http://127.0.0.1:${port}/js/app.js`, { headers: identity });
    assert.strictEqual(response.headers.get('etag'), `W/"${appJsHash}"`);
    assert.strictEqual(response.headers.get('cache-control'), 'no-cache', '无版本 URL 必须协商缓存');
    await response.arrayBuffer();
    response = await originalFetch(`http://127.0.0.1:${port}/js/app.js`, {
      headers: { 'if-none-match': `"x", W/"${appJsHash}"` },
    });
    assert.strictEqual(response.status, 304, 'If-None-Match 列表中的弱 ETag 应命中');
    response = await originalFetch(`http://127.0.0.1:${port}/js/app.js`, {
      headers: { ...identity, 'if-none-match': `W/"${appJsBytes.length}-0"` },
    });
    assert.strictEqual(response.status, 200, '旧的 size-mtime ETag 不得再命中');
    await response.arrayBuffer();

    // 入口注入 import map：模块映射到内容哈希版本，CSP 只按哈希放行该内联脚本。
    response = await originalFetch(`http://127.0.0.1:${port}/`, { headers: identity });
    const indexHtml = await response.text();
    const importMapText = (indexHtml.match(/<script type="importmap">([\s\S]*?)<\/script>/) || [])[1];
    assert.ok(importMapText, '入口 HTML 必须注入 import map');
    assert.ok(indexHtml.indexOf('type="importmap"') < indexHtml.indexOf('type="module"'),
      'import map 必须先于模块脚本');
    // 入口改写为内联 import：说明符经 import map 解析为版本化 URL，命中 immutable 缓存，
    // 不再每次启动对无版本 /js/app.js 发起一次协商/全量请求。
    assert.match(indexHtml, /<script type="module">import "\/js\/app\.js";<\/script>/,
      '入口脚本必须改写为经 import map 解析的内联 import');
    assert.doesNotMatch(indexHtml, /<script[^>]*src="\/js\/app\.js"/, '不得残留无版本入口 URL');
    assert.match(indexHtml, /<script src="\/js\/booterr\.js\?v=[A-Za-z0-9_-]{16}"><\/script>/, '经典脚本也必须版本化');
    const importMap = JSON.parse(importMapText).imports;
    assert.strictEqual(importMap['/js/app.js'], `/js/app.js?v=${appJsHash}`);
    assert.ok(importMap['/js/reader.js'] && importMap['/js/user.js'], '懒加载模块也必须版本化');
    assert.match(indexHtml, /href="\/css\/app\.css\?v=[A-Za-z0-9_-]{16}"/, 'CSS 链接必须版本化');
    // 启动依赖闭包以 modulepreload 并行下载，且必须位于 import map 之后、只含版本化 URL；
    // 懒加载模块（阅读器）不得预加载。
    const preloads = [...indexHtml.matchAll(/<link rel="modulepreload" href="([^"]+)" \/>/g)].map((m) => m[1]);
    assert.ok(preloads.includes(importMap['/js/app.js']) && preloads.includes(importMap['/js/api.js'])
      && preloads.includes(importMap['/js/navigation-cache.js']), '必须预加载入口及其传递依赖');
    assert.ok(preloads.every((href) => Object.values(importMap).includes(href)), 'modulepreload 只能指向版本化 URL');
    assert.ok(!preloads.includes(importMap['/js/reader.js']), '懒加载模块不得预加载');
    assert.ok(indexHtml.indexOf('type="importmap"') < indexHtml.indexOf('rel="modulepreload"'),
      'import map 必须先于 modulepreload');
    const importMapHash = crypto.createHash('sha256').update(importMapText).digest('base64');
    const entryHash = crypto.createHash('sha256').update('import "/js/app.js";').digest('base64');
    const indexCsp = response.headers.get('content-security-policy') || '';
    assert.ok(indexCsp.includes(`script-src 'self' 'sha256-${importMapHash}'`), 'CSP 必须以内容哈希放行 import map');
    assert.ok(indexCsp.includes(`'sha256-${entryHash}'`), 'CSP 必须以内容哈希放行内联入口');

    // 与当前内容一致的版本化 URL 才是 immutable；过期版本按协商缓存返回当前内容。
    response = await originalFetch(`http://127.0.0.1:${port}${importMap['/js/app.js']}`, { headers: identity });
    assert.strictEqual(response.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.strictEqual((await response.arrayBuffer()).byteLength, appJsBytes.length);
    // 版本不匹配必须 no-store：no-cache 会被 Cloudflare 浏览器缓存 TTL 改写为 max-age，
    // 回滚后旧版本键下会残留新内容。304 协商响应也必须携带同样的缓存指令。
    response = await originalFetch(`http://127.0.0.1:${port}/js/app.js?v=stale-version-0000`, { headers: identity });
    assert.strictEqual(response.headers.get('cache-control'), 'no-store', '版本不匹配不得被任何一层缓存');
    assert.strictEqual((await response.arrayBuffer()).byteLength, appJsBytes.length, '版本不匹配仍返回当前内容');
    response = await originalFetch(`http://127.0.0.1:${port}/js/app.js?v=stale-version-0000`, {
      headers: { 'if-none-match': `W/"${appJsHash}"` },
    });
    assert.strictEqual(response.status, 304);
    assert.strictEqual(response.headers.get('cache-control'), 'no-store', '304 也必须保持 no-store');
    response = await originalFetch(`http://127.0.0.1:${port}/css/app.css?v=stale-version-0000`, { headers: identity });
    assert.strictEqual(response.headers.get('cache-control'), 'no-store', 'CSS 版本不匹配同样 no-store');
    await response.arrayBuffer();
    response = await originalFetch(`http://127.0.0.1:${port}/icons/icon-192.png?v=${appJsHash}`);
    assert.strictEqual(response.headers.get('cache-control'), 'no-cache', '非版本化目录不得 immutable');
    await response.arrayBuffer();

    // 根路径标准图标（favicon.svg / favicon.ico / apple-touch-icon）与分离的 PWA any/maskable 图标必须全部可达。
    for (const [iconPath, expectedType] of [
      ['/favicon.svg', 'image/svg+xml'],
      ['/favicon.ico', 'image/x-icon'],
      ['/apple-touch-icon.png', 'image/png'],
      ['/apple-touch-icon-precomposed.png', 'image/png'],
      ['/icons/icon-maskable-192.png', 'image/png'],
      ['/icons/icon-maskable-512.png', 'image/png'],
    ]) {
      const iconResp = await originalFetch(`http://127.0.0.1:${port}${iconPath}`);
      assert.strictEqual(iconResp.status, 200, `图标应返回 200: ${iconPath}`);
      assert.strictEqual((iconResp.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase(), expectedType, iconPath);
      assert.ok((await iconResp.arrayBuffer()).byteLength > 100, `图标内容不得为空: ${iconPath}`);
    }
    const manifestResp = await originalFetch(`http://127.0.0.1:${port}/manifest.webmanifest`);
    assert.strictEqual(manifestResp.status, 200);
    const manifestJson = await manifestResp.json();
    assert.ok(manifestJson.icons.some((item) => item.purpose === 'any'), 'manifest 须提供独立 any 图标');
    assert.ok(manifestJson.icons.some((item) => item.purpose === 'maskable'), 'manifest 须提供独立 maskable 图标');
    assert.ok(manifestJson.icons.every((item) => item.purpose !== 'any maskable'), 'manifest 不得混用 any maskable');

    // 文本资源按 Accept-Encoding 压缩，Vary 声明协商维度；图片不压缩。
    for (const encoding of ['br', 'gzip']) {
      const raw = await new Promise((resolve, reject) => {
        const req = require('http').get({
          host: '127.0.0.1', port, path: '/js/app.js', headers: { 'accept-encoding': encoding },
        }, (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
        });
        req.on('error', reject);
      });
      assert.strictEqual(raw.headers['content-encoding'], encoding);
      assert.strictEqual(raw.headers.vary, 'Accept-Encoding');
      assert.strictEqual(Number(raw.headers['content-length']), raw.body.length);
      const zlib = require('zlib');
      const decoded = encoding === 'br' ? zlib.brotliDecompressSync(raw.body) : zlib.gunzipSync(raw.body);
      assert.ok(decoded.equals(appJsBytes), `${encoding} 解压后必须与原文一致`);
    }
    response = await originalFetch(`http://127.0.0.1:${port}/icons/icon-192.png`, { headers: { 'accept-encoding': 'br' } });
    assert.strictEqual(response.headers.get('content-encoding'), null, '已压缩的图片不得再次编码');
    await response.arrayBuffer();

    // 根级与资源目录的静态 404 都必须禁止负缓存；否则 CDN 可能在
    // 新版本资源已经上线后继续命中旧的 404。
    for (const pathname of ['/__missing_release_asset__.js', '/js/__missing_release_asset__.js']) {
      response = await originalFetch(`http://127.0.0.1:${port}${pathname}`);
      assert.strictEqual(response.status, 404, pathname);
      assert.strictEqual(response.headers.get('cache-control'), 'no-store', pathname);
      assert.match(response.headers.get('content-type') || '', /^text\/plain\b/i, pathname);
    }

    response = await originalFetch(`http://127.0.0.1:${port}/api/logout`);
    assert.strictEqual(response.status, 405);
    assert.strictEqual(response.headers.get('allow'), 'POST');
    assert.strictEqual(response.headers.get('set-cookie'), null);
    response = await originalFetch(`http://127.0.0.1:${port}/api/config`, { method: 'POST' });
    assert.strictEqual(response.status, 405);
    assert.strictEqual(response.headers.get('allow'), 'GET');
    assert.strictEqual(sessionFileCount(), 0);

    // 图片代理不使用 JM 登录态，首次图片请求不得创建空 Session 或下发 jmw_sid。
    const statelessImageLookup = features.dohLookup;
    global.fetch = async () => new Response('stateless-cover', {
      headers: { 'Content-Type': 'image/jpeg' },
    });
    features.dohLookup = publicDns;
    try {
      response = await originalFetch(
        `http://127.0.0.1:${port}/api/img?path=${encodeURIComponent('/media/albums/stateless.jpg')}`,
      );
      assert.strictEqual(response.status, 200);
      assert.strictEqual(await response.text(), 'stateless-cover');
      assert.strictEqual(response.headers.get('set-cookie'), null);
      sessions.flushAll();
      assert.strictEqual(sessionFileCount(), 0);
    } finally {
      global.fetch = originalFetch;
      features.dohLookup = statelessImageLookup;
      clearImageCache();
    }

    response = await originalFetch(`http://127.0.0.1:${port}/api/config/api-host`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiHost: 'https://example.com' }),
    });
    assert.strictEqual(response.status, 400);
    const plainSetCookie = response.headers.get('set-cookie');
    assert.ok(!/;\s*Secure/i.test(plainSetCookie));
    const sidCookie = plainSetCookie.split(';', 1)[0];

    response = await originalFetch(`http://127.0.0.1:${port}/api/config`, {
      headers: { 'X-Forwarded-Proto': 'https' },
    });
    assert.match(response.headers.get('set-cookie') || '', /;\s*Secure/i);
    const publicConfig = await response.json();
    assert.deepStrictEqual(publicConfig.advanced.doh, { available: true });
    assert.ok(!JSON.stringify(publicConfig).includes('customUrl'), '公共配置不得泄露自定义 DoH 地址');
    response = await originalFetch(`http://127.0.0.1:${port}/api/config/api-host`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sidCookie },
      body: JSON.stringify({ apiHost: settings.apiHosts()[0] }),
    });
    assert.strictEqual(response.status, 200);

    // 所有读取具名字段的 JSON POST 路由都必须把顶层 null 统一拒绝为 400，
    // 不能因 body.foo 触发 TypeError 并变成 500。
    const nullBodyRoutes = [
      'config/api-host', 'auth', 'login', 'daily_chk', 'comment',
      'comment_vote', 'favorite_folder', 'history/delete', 'ai/search',
    ];
    for (const route of nullBodyRoutes) {
      response = await originalFetch(`http://127.0.0.1:${port}/api/${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sidCookie },
        body: 'null',
      });
      assert.strictEqual(response.status, 400, `${route} null body`);
      assert.match((await response.json()).error, /JSON 对象/, route);
    }
    // 数组及 JSON 原始值同样不是接口契约中的对象。
    for (const rawBody of ['[]', '"text"', '123', 'true']) {
      response = await originalFetch(`http://127.0.0.1:${port}/api/daily_chk`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sidCookie },
        body: rawBody,
      });
      assert.strictEqual(response.status, 400, rawBody);
      assert.match((await response.json()).error, /JSON 对象/, rawBody);
    }
    response = await originalFetch(`http://127.0.0.1:${port}/api/daily_chk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sidCookie },
      body: '{',
    });
    assert.strictEqual(response.status, 400);
    assert.match((await response.json()).error, /合法 JSON/);
    response = await originalFetch(`http://127.0.0.1:${port}/api/daily_chk`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Cookie: sidCookie },
      body: '{}',
    });
    assert.strictEqual(response.status, 415);
    assert.match((await response.json()).error, /application\/json/);

    // 评论、评论点赞和漫画点赞只能由显式 POST 触发，GET 不得误执行上游写操作。
    for (const route of ['comment', 'comment_vote', 'like']) {
      response = await originalFetch(`http://127.0.0.1:${port}/api/${route}`, {
        headers: { Cookie: sidCookie },
      });
      assert.strictEqual(response.status, 405, route);
      assert.strictEqual(response.headers.get('allow'), 'POST', route);
    }

    // 未配置密钥时 AI/联网搜索应明确返回 503，不能伪装成 500 或空流。
    response = await originalFetch(`http://127.0.0.1:${port}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sidCookie },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'test' }] }),
    });
    assert.strictEqual(response.status, 503);
    assert.match((await response.json()).error, /AI_API_KEY/);
    response = await originalFetch(`http://127.0.0.1:${port}/api/ai/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sidCookie },
      body: JSON.stringify({ query: 'test', provider: 'tavily' }),
    });
    assert.strictEqual(response.status, 503);
    assert.match((await response.json()).error, /TAVILY_API_KEY/);

    // DoH 选择应同时反映到 GET 接口与磁盘状态，随后关闭以免影响其余上游桩测试。
    response = await originalFetch(`http://127.0.0.1:${port}/api/doh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sidCookie },
      body: JSON.stringify({ enabled: true, provider: 'aliyun' }),
    });
    assert.strictEqual(response.status, 200);
    let dohState = await response.json();
    assert.strictEqual(dohState.enabled, true);
    assert.strictEqual(dohState.current, 'aliyun');
    assert.deepStrictEqual(
      JSON.parse(fs.readFileSync(path.join(dataDir, 'features.json'), 'utf8')),
      {
        dohEnabled: true, dohAutoStart: false, dohProvider: 'aliyun',
        dohCustomName: '', dohCustomUrl: '', dohPreferIpv6: false,
      }
    );
    response = await originalFetch(`http://127.0.0.1:${port}/api/doh`, {
      headers: { 'Content-Type': 'application/json', Cookie: sidCookie },
    });
    dohState = await response.json();
    assert.strictEqual(dohState.enabled, true);
    assert.strictEqual(dohState.current, 'aliyun');

    // 配置契约必须使用真正的 JSON boolean；字符串 "false" 不能被
    // JavaScript truthy coercion 误当成启用，且失败请求不得改变现有状态。
    for (const invalid of [
      { enabled: 'false' }, { autoStart: 0 }, { preferIpv6: 'true' },
      { provider: false }, { customName: {} }, { customUrl: [] },
    ]) {
      response = await originalFetch(`http://127.0.0.1:${port}/api/doh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sidCookie },
        body: JSON.stringify(invalid),
      });
      assert.strictEqual(response.status, 400, JSON.stringify(invalid));
      assert.strictEqual(features.getDohState().enabled, true, JSON.stringify(invalid));
      assert.strictEqual(features.getDohState().current, 'aliyun', JSON.stringify(invalid));
    }
    response = await originalFetch(`http://127.0.0.1:${port}/api/doh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sidCookie },
      body: JSON.stringify({
        enabled: false,
        provider: 'aliyun',
        customName: 'PRIVATE_DOH_NAME_91ad',
        customUrl: 'https://dns.example/dns-query',
      }),
    });
    assert.strictEqual(response.status, 200);

    // 未配置 ACCESS_PASSWORD 时，本机仍可管理全局 DoH；任何代理链都必须
    // fail closed，容器/NAT/反向代理部署需显式配置访问口令。
    for (const forwardedFor of ['198.51.100.77', 'not-an-ip', '']) {
      response = await originalFetch(`http://127.0.0.1:${port}/api/doh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': forwardedFor },
        body: JSON.stringify({ enabled: true, provider: 'google' }),
      });
      assert.strictEqual(response.status, 403, forwardedFor);
      assert.strictEqual(response.headers.get('set-cookie'), null, forwardedFor);
    }
    assert.strictEqual(features.getDohState().enabled, false, '远端请求不得改变全局 DoH 状态');

    const evilHostRaw = await rawRequest(port,
      'GET /api/logs HTTP/1.1\r\nHost: evil.example\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n');
    assert.match(evilHostRaw, /^HTTP\/1\.1 403 /, '非回环 Host 必须拒绝，防止 DNS rebinding');
    for (const host of [`localhost:${port}`, `[::1]:${port}`]) {
      const loopbackHostRaw = await rawRequest(port,
        `GET /api/logs HTTP/1.1\r\nHost: ${host}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n`);
      assert.match(loopbackHostRaw, /^HTTP\/1\.1 200 /, `规范回环 Host 应允许：${host}`);
    }
    const blockedOperationHeaders = [
      { Origin: 'http://evil.example', 'Content-Type': 'application/json' },
      { 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' },
      { Forwarded: 'for=198.51.100.4', 'Content-Type': 'application/json' },
      { 'X-Real-IP': '198.51.100.5', 'Content-Type': 'application/json' },
      { 'CF-Connecting-IP': '198.51.100.6', 'Content-Type': 'application/json' },
      { 'X-Forwarded-Host': '127.0.0.1', 'Content-Type': 'application/json' },
      { 'X-Forwarded-Proto': 'http', 'Content-Type': 'application/json' },
      { 'X-Forwarded-Port': '3210', 'Content-Type': 'application/json' },
      { Via: '1.1 proxy.example', 'Content-Type': 'application/json' },
    ];
    for (const headers of blockedOperationHeaders) {
      response = await originalFetch(`http://127.0.0.1:${port}/api/logs`, { headers });
      assert.strictEqual(response.status, 403, JSON.stringify(headers));
      assert.strictEqual(response.headers.get('set-cookie'), null, JSON.stringify(headers));
    }
    response = await originalFetch(`http://127.0.0.1:${port}/api/doh`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '{}',
    });
    assert.strictEqual(response.status, 415, '本机 JSON 运维写操作必须拒绝 simple text/plain');
    response = await originalFetch(`http://127.0.0.1:${port}/api/doh`, {
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.8' },
    });
    assert.strictEqual(response.status, 200, '普通网络页仍应能读取脱敏 DoH 摘要');
    const restrictedDoh = await response.json();
    assert.strictEqual(restrictedDoh.restricted, true);
    assert.strictEqual(restrictedDoh.customName, '');
    assert.strictEqual(restrictedDoh.customUrl, '');
    assert.ok(!JSON.stringify(restrictedDoh).includes('PRIVATE_DOH_NAME_91ad'));
    assert.ok(!JSON.stringify(restrictedDoh).includes('dns.example'));
    response = await originalFetch(`http://127.0.0.1:${port}/api/doh/test`, {
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.8' },
    });
    assert.strictEqual(response.status, 403, 'DoH 测试同样属于运维边界');

    // 未知服务端异常需要保留本机诊断信息，但 500 响应不得回显内部错误详情。
    const originalGetDohState = features.getDohState;
    const originalConsoleError = console.error;
    const sensitiveMarker = 'INTERNAL_ONLY_ERROR_DETAIL_7f3e';
    let diagnosticOutput = '';
    features.getDohState = () => { throw new Error(sensitiveMarker); };
    console.error = (...args) => { diagnosticOutput += args.map(String).join(' '); };
    try {
      response = await originalFetch(`http://127.0.0.1:${port}/api/doh`, {
        headers: { 'Content-Type': 'application/json', Cookie: sidCookie },
      });
    } finally {
      features.getDohState = originalGetDohState;
      console.error = originalConsoleError;
    }
    assert.strictEqual(response.status, 500);
    const internalErrorBody = await response.text();
    assert.deepStrictEqual(JSON.parse(internalErrorBody), { error: '服务器内部错误' });
    assert.ok(!internalErrorBody.includes(sensitiveMarker));
    assert.ok(diagnosticOutput.includes(sensitiveMarker), '服务端日志应保留内部异常诊断');

    // ApiError 也可能包装上游/内部原文；5xx 默认不可公开，只有显式 expose 才允许回显。
    const apiErrorMarker = 'UPSTREAM_API_ERROR_DETAIL_4b9c';
    diagnosticOutput = '';
    features.getDohState = () => { throw new ApiError(apiErrorMarker, 502); };
    console.error = (...args) => { diagnosticOutput += args.map(String).join(' '); };
    try {
      response = await originalFetch(`http://127.0.0.1:${port}/api/doh`, {
        headers: { 'Content-Type': 'application/json', Cookie: sidCookie },
      });
    } finally {
      features.getDohState = originalGetDohState;
      console.error = originalConsoleError;
    }
    assert.strictEqual(response.status, 502);
    const apiErrorBody = await response.text();
    assert.deepStrictEqual(JSON.parse(apiErrorBody), { error: '服务器内部错误' });
    assert.ok(!apiErrorBody.includes(apiErrorMarker));
    assert.ok(diagnosticOutput.includes(apiErrorMarker), '未公开 ApiError 仍应写入服务端诊断');

    const invalidStatusMarker = 'INVALID_UPSTREAM_STATUS_2d11';
    features.getDohState = () => { throw new ApiError(invalidStatusMarker, '400.5'); };
    console.error = () => {};
    try {
      response = await originalFetch(`http://127.0.0.1:${port}/api/doh`, {
        headers: { 'Content-Type': 'application/json', Cookie: sidCookie },
      });
    } finally {
      features.getDohState = originalGetDohState;
      console.error = originalConsoleError;
    }
    assert.strictEqual(response.status, 502, '畸形上游 code 必须规范化，不能传给 writeHead');
    assert.deepStrictEqual(await response.json(), { error: '服务器内部错误' });
    response = await originalFetch(`http://127.0.0.1:${port}/healthz`);
    assert.strictEqual(response.status, 200, '畸形错误码后服务必须仍存活');

    const raw = await rawRequest(port, 'GET http://[::1 HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    assert.match(raw, /^HTTP\/1\.1 400 /);
    response = await originalFetch(`http://127.0.0.1:${port}/healthz`);
    assert.strictEqual(response.status, 200, '畸形 URL 后服务应存活');

    const nulPath = await rawRequest(port, 'GET /foo%00 HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    assert.match(nulPath, /^HTTP\/1\.1 400 /);
    response = await originalFetch(`http://127.0.0.1:${port}/healthz`);
    assert.strictEqual(response.status, 200, '编码 NUL 路径后服务应存活');

    // 本机反代的 XFF 链从右向左剥离：客户伪造左侧 token 不能绕过限流，
    // 而另一个客户 IP 不应被全局误伤。
    const authAttempt = (xff, password) => originalFetch(`http://127.0.0.1:${port}/api/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': xff },
      body: JSON.stringify({ password }),
    });
    for (let i = 0; i < 10; i++) {
      response = await authAttempt(`198.51.100.${i + 1}, 203.0.113.10`, 'wrong');
      assert.strictEqual(response.status, 401);
    }
    response = await authAttempt('192.0.2.200, 203.0.113.10', 'wrong');
    assert.strictEqual(response.status, 429, '伪造 XFF 左侧链不得绕过同一客户限流');
    response = await authAttempt('203.0.113.11', 'wrong');
    assert.strictEqual(response.status, 401, '反代后的不同客户不应共享限流桶');
    assert.strictEqual(response.headers.get('set-cookie'), null, '未配置口令时不得签发空口令令牌');

    // 超限请求体应返回可读 413，而不是在写响应前 reset socket。
    response = await originalFetch(`http://127.0.0.1:${port}/api/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.12' },
      body: JSON.stringify({ password: 'x'.repeat((1 << 20) + 1) }),
    });
    assert.strictEqual(response.status, 413);
    assert.match((await response.json()).error, /请求体过大/);
    const incompleteOverLimit = await rawRequest(port, [
      'POST /api/auth HTTP/1.1', 'Host: localhost', 'Content-Type: application/json',
      'X-Forwarded-For: 203.0.113.13', 'Content-Length: 1048577', '', '',
    ].join('\r\n'));
    assert.match(incompleteOverLimit, /^HTTP\/1\.1 413 /, '已超限的慢发送不得等待整个读超时');
    assert.match(incompleteOverLimit, /Connection: close/i);

    // 本地收藏夹支持增、改、移动、筛选和删除，并能跨进程重载保留映射。
    const postJson = (route, body) => originalFetch(`http://127.0.0.1:${port}/api/${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sidCookie },
      body: JSON.stringify(body),
    });
    response = await postJson('favorite_folder', { type: 'add', folder_name: '待读' });
    assert.strictEqual(response.status, 200);
    let folderResult = await response.json();
    const folder = folderResult.data.folder_list.find((x) => x.name === '待读');
    assert.ok(folder && /^\d{13,20}$/.test(folder.id), `folder id: ${folder && folder.id}`);

    response = await postJson('favorite_folder', {
      type: 'edit', folder_id: folder.id, folder_name: '本周待读',
    });
    assert.strictEqual(response.status, 200);
    folderResult = await response.json();
    assert.strictEqual(folderResult.data.folder_list.find((x) => x.id === folder.id).name, '本周待读');
    response = await postJson('favorite_folder', { type: 'move', aid: '123', folder_id: folder.id });
    assert.strictEqual(response.status, 200);

    sessions.flushAll();
    const sid = sidCookie.slice(sidCookie.indexOf('=') + 1);
    const storedSession = JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions', `${sid}.json`), 'utf8'));
    assert.strictEqual(storedSession.favoriteFolderMap['123'], folder.id);
    delete require.cache[require.resolve('../lib/sessions')];
    const reloadedSessions = require('../lib/sessions');
    const reloadedJar = reloadedSessions.loadJar(sid);
    assert.strictEqual(reloadedJar.favoriteFolders.find((x) => x.id === folder.id).name, '本周待读');
    assert.strictEqual(reloadedJar.favoriteFolderMap['123'], folder.id);

    // 短时读盘错误不是空会话：索引修剪不能删文件，API 也不能覆盖浏览器原 SID。
    {
      const ioSid = crypto.randomBytes(16).toString('hex');
      const file = path.join(dataDir, 'sessions', ioSid + '.json');
      const fixture = JSON.stringify({ favoriteFolders: [{ id: '42', name: '待读' }], hiddenHistory: ['22'] });
      fs.writeFileSync(file, fixture, { mode: 0o600 });
      const oldDate = new Date(Date.now() - 8 * 86400000);
      fs.utimesSync(file, oldDate, oldDate);
      const read = fs.readFileSync;
      try {
        fs.readFileSync = function readWithTemporaryFailure(target, ...args) {
          if (target === file) throw Object.assign(new Error('synthetic read failure'), { code: 'EIO' });
          return read.call(this, target, ...args);
        };
        sessions.pruneSessionFiles({ rescan: true });
        assert.strictEqual(fs.existsSync(file), true, '读取失败不得按 7 天空会话删除');
        response = await originalFetch('http://127.0.0.1:' + port + '/api/me', {
          headers: { Cookie: 'jmw_sid=' + ioSid },
        });
        assert.strictEqual(response.status, 503);
        assert.strictEqual(response.headers.get('set-cookie'), null);
        assert.doesNotMatch(await response.text(), /synthetic read failure/);
      } finally { fs.readFileSync = read; }
      assert.strictEqual(read(file, 'utf8'), fixture);
      response = await originalFetch('http://127.0.0.1:' + port + '/api/me', {
        headers: { Cookie: 'jmw_sid=' + ioSid },
      });
      assert.strictEqual(response.status, 200);
      assert.ok(response.headers.get('set-cookie').includes('jmw_sid=' + ioSid + ';'));
      assert.strictEqual((await response.json()).user, null);
      assert.strictEqual(sessions.loadJar(ioSid).favoriteFolders[0].name, '待读');
      assert.deepStrictEqual(sessions.loadJar(ioSid).hiddenHistory, ['22']);
    }

    // 只隔离确认为损坏的 JSON，保留原始内容，不将隔离文件当成活动会话重扫。
    {
      const brokenSid = crypto.randomBytes(16).toString('hex');
      const directory = path.join(dataDir, 'sessions');
      const brokenFile = path.join(directory, brokenSid + '.json');
      fs.writeFileSync(brokenFile, '{incomplete', { mode: 0o600 });
      assert.strictEqual(sessions.loadJar(brokenSid), null);
      assert.strictEqual(fs.existsSync(brokenFile), false);
      sessions.pruneSessionFiles({ rescan: true });
      const names = fs.readdirSync(directory).filter((name) => name.startsWith('.' + brokenSid + '.corrupt-'));
      assert.strictEqual(names.length, 1);
      assert.strictEqual(fs.readFileSync(path.join(directory, names[0]), 'utf8'), '{incomplete');
      assert.strictEqual(sessions.loadJar(brokenSid), null);
    }

    // 登录回归：JM 把认证态放在 data.s，且登录可能由备用 API origin 成功。
    // 服务端必须把 s 写入该 origin 的 AVS、固定后续线路，并从响应/会话资料中
    // 删除 s 与 jwttoken，随后收藏夹请求才能真正携带认证 Cookie。
    const authHosts = ['https://auth-one.example', 'https://auth-two.example'];
    const originalAuthHosts = settings.allDataSourceHosts();
    const originalDohForAuth = features.dohLookup;
    const authCalls = [];
    try {
      settings.setEnvApiHosts(authHosts);
      features.dohLookup = publicDns;
      response = await originalFetch(`http://127.0.0.1:${port}/api/config`);
      assert.strictEqual(response.status, 200);
      const loginSidCookie = (response.headers.get('set-cookie') || '').split(';', 1)[0];
      assert.match(loginSidCookie, /^jmw_sid=[a-f0-9]{32}$/);
      global.fetch = async (url, opts = {}) => {
        const target = new URL(String(url));
        authCalls.push({ target, opts });
        if (target.pathname === '/login' && target.hostname === 'auth-one.example') {
          throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
        }
        if (target.pathname === '/login') {
          return encryptedResponse(opts.headers.token, {
            uid: '9001', username: 'fallback-user', s: 'avs-from-login', jwttoken: 'jwt-must-not-persist',
            album_favorites: 3,
          });
        }
        if (target.pathname === '/favorite') {
          if (target.hostname === 'auth-two.example' && (opts.headers.Cookie || '').includes('AVS=avs-from-login')) {
            return encryptedResponse(opts.headers.token, { list: [{ id: '9001', name: '登录后收藏' }], total: 1 });
          }
          return new Response('', { status: 401 });
        }
        throw new Error(`unexpected auth upstream request: ${target.href}`);
      };

      response = await originalFetch(`http://127.0.0.1:${port}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: loginSidCookie },
        body: JSON.stringify({ username: 'fallback-user', password: 'not-recorded' }),
      });
      assert.strictEqual(response.status, 200);
      const loginResult = await response.json();
      assert.strictEqual(loginResult.data.username, 'fallback-user');
      assert.ok(!JSON.stringify(loginResult).includes('avs-from-login'));
      assert.ok(!JSON.stringify(loginResult).includes('jwt-must-not-persist'));
      const loginSid = loginSidCookie.slice(loginSidCookie.indexOf('=') + 1);
      const loginJar = sessions.loadJar(loginSid);
      assert.strictEqual(loginJar.apiHost, authHosts[1]);
      assert.strictEqual(loginJar.cookiesByOrigin[authHosts[1]].AVS, 'avs-from-login');
      assert.ok(!loginJar.cookiesByOrigin[authHosts[0]] || !loginJar.cookiesByOrigin[authHosts[0]].AVS);
      assert.ok(!Object.prototype.hasOwnProperty.call(loginJar.user, 's'));
      assert.ok(!Object.prototype.hasOwnProperty.call(loginJar.user, 'jwttoken'));
      sessions.flushAll();
      const storedLogin = JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions', `${loginSid}.json`), 'utf8'));
      assert.ok(!JSON.stringify(storedLogin).includes('jwt-must-not-persist'));

      response = await originalFetch(`http://127.0.0.1:${port}/api/me`, {
        headers: { Cookie: loginSidCookie },
      });
      assert.strictEqual(response.status, 200);
      assert.strictEqual((await response.json()).user.username, 'fallback-user');

      const loginCallCount = authCalls.length;
      response = await originalFetch(`http://127.0.0.1:${port}/api/favorites?page=1&folder_id=0`, {
        headers: { Cookie: loginSidCookie },
      });
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual((await response.json()).data.list.map((x) => String(x.id)), ['9001']);
      const favoriteCalls = authCalls.slice(loginCallCount).filter((x) => x.target.pathname === '/favorite');
      assert.strictEqual(favoriteCalls.length, 1, '登录成功的 origin 应被固定为后续首选线路');
      assert.strictEqual(favoriteCalls[0].target.origin, authHosts[1]);
      assert.match(favoriteCalls[0].opts.headers.Cookie || '', /(?:^|; )AVS=avs-from-login(?:;|$)/);

      // 公共章节换线只能恢复阅读，不能把登录首选线路改成没有 AVS 的域名。
      const chapterAuthCalls = [];
      global.fetch = async (url, opts = {}) => {
        const target = new URL(String(url));
        chapterAuthCalls.push({ target, opts });
        if (target.pathname === '/chapter_view_template') {
          return new Response(target.origin === authHosts[1] ? '<html>busy</html>'
            : `const result = { images: ['00001.webp'] }; const config = { jmid: '${target.searchParams.get('id')}', imghost: 'https://images.example', cache: '' }; var aid = 7191;`);
        }
        if (target.pathname === '/comment_vote' && target.origin === authHosts[1]
            && opts.headers.Cookie === 'AVS=avs-from-login') {
          return encryptedResponse(opts.headers.token, { ok: true });
        }
        return new Response('', { status: 401 });
      };
      const voteWithLogin = async () => {
        const result = await originalFetch(`http://127.0.0.1:${port}/api/comment_vote`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: loginSidCookie },
          body: JSON.stringify({ comment_id: '7191', vote_type: 'up' }),
        });
        await result.arrayBuffer();
        return result.status;
      };
      assert.strictEqual(await voteWithLogin(), 200);
      response = await originalFetch(`http://127.0.0.1:${port}/api/chapter?id=7191`, {
        headers: { Cookie: loginSidCookie },
      });
      assert.strictEqual(response.status, 200);
      assert.strictEqual((await response.json()).data.jmid, '7191');
      assert.strictEqual(await voteWithLogin(), 200, '章节换线后投票仍应命中携带 AVS 的原登录线路');
      assert.strictEqual(loginJar.apiHost, authHosts[1], '公共章节不得提升认证首选域名');

      // 公共搜索与漫画详情换线同样不得覆盖已登录用户的认证首选域名，也不得自动写入匿名会话 apiHost。
      global.fetch = async (url, opts = {}) => {
        const target = new URL(String(url));
        if (target.pathname === '/search' || target.pathname === '/album') {
          if (target.origin === authHosts[1]) return new Response('fail', { status: 500 });
          return encryptedResponse(opts.headers.token, target.pathname === '/album'
            ? { id: '7191', name: '测试漫画', series: [] }
            : { total: 1, content: [] });
        }
        if (target.pathname === '/comment_vote' && target.origin === authHosts[1]
            && opts.headers.Cookie === 'AVS=avs-from-login') {
          return encryptedResponse(opts.headers.token, { ok: true });
        }
        return new Response('', { status: 401 });
      };
      response = await originalFetch(`http://127.0.0.1:${port}/api/search?q=test_failover_guard&page=1`, {
        headers: { Cookie: loginSidCookie },
      });
      assert.strictEqual(response.status, 200);
      await response.arrayBuffer();
      response = await originalFetch(`http://127.0.0.1:${port}/api/album?id=7191`, {
        headers: { Cookie: loginSidCookie },
      });
      assert.strictEqual(response.status, 200);
      await response.arrayBuffer();
      assert.strictEqual(loginJar.apiHost, authHosts[1], '公共搜索/详情换线不得改写登录首选域名');
      assert.strictEqual(await voteWithLogin(), 200, '搜索/详情换线后 POST 仍命中携带 AVS 的原登录线路');
      const freshAnon = sessions.createJar();
      response = await originalFetch(`http://127.0.0.1:${port}/api/album?id=7193`, {
        headers: { Cookie: `jmw_sid=${freshAnon.sid}` },
      });
      assert.strictEqual(response.status, 200);
      await response.arrayBuffer();
      assert.strictEqual(freshAnon.apiHost, '', '匿名普通请求不得自动持久化首选域名而绕过健康冷却');

      // 所有上游均返回 HTTP 500 时，对外应归类为 502 Bad Gateway 而非 500 本机内部异常。
      global.fetch = async () => new Response('upstream boom', { status: 500 });
      response = await originalFetch(`http://127.0.0.1:${port}/api/search?q=all_500_gateway_case&page=1`, {
        headers: { Cookie: loginSidCookie },
      });
      assert.strictEqual(response.status, 502, '上游全部 500 应映射为 502 网关错误');
      assert.deepStrictEqual(await response.json(), { error: '服务器内部错误' });
      // 恢复 chapterAuthCalls 桩函数供后续用例继续使用
      global.fetch = async (url, opts = {}) => {
        const target = new URL(String(url));
        chapterAuthCalls.push({ target, opts });
        if (target.pathname === '/chapter_view_template') {
          return new Response(target.origin === authHosts[1] ? '<html>busy</html>'
            : `const result = { images: ['00001.webp'] }; const config = { jmid: '${target.searchParams.get('id')}', imghost: 'https://images.example', cache: '' }; var aid = 7191;`);
        }
        return new Response('', { status: 401 });
      };
      const chapterOnlyCalls = chapterAuthCalls.filter((x) => x.target.pathname === '/chapter_view_template');
      assert.deepStrictEqual(chapterOnlyCalls.map((x) => x.target.origin), [authHosts[1], authHosts[0]]);
      assert.strictEqual(chapterOnlyCalls[0].opts.headers.Cookie, 'AVS=avs-from-login');
      assert.ok(!chapterOnlyCalls[1].opts.headers.Cookie, '不得跨域复制 AVS');
      const votesAfterChapter = chapterAuthCalls.filter((x) => x.target.pathname === '/comment_vote');
      assert.strictEqual(votesAfterChapter.length, 2, '两次投票各只发送一次，不能靠重放 POST 掩盖选线错误');
      assert.ok(votesAfterChapter.every((x) => x.target.origin === authHosts[1] && x.opts.headers.Cookie === 'AVS=avs-from-login'));
      sessions.flushAll();
      assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'sessions', `${loginSid}.json`), 'utf8')).apiHost, authHosts[1]);

      // 匿名请求同样可换线；共享缓存命中不能改变任何消费者的认证首选域名。
      const anonymousJar = sessions.createJar();
      anonymousJar.apiHost = authHosts[1];
      const callsBeforeAnonymous = chapterAuthCalls.length;
      response = await originalFetch(`http://127.0.0.1:${port}/api/chapter?id=7192`, {
        headers: { Cookie: `jmw_sid=${anonymousJar.sid}` },
      });
      assert.strictEqual(response.status, 200);
      assert.strictEqual((await response.json()).data.jmid, '7192');
      const anonymousCalls = chapterAuthCalls.slice(callsBeforeAnonymous);
      assert.deepStrictEqual(anonymousCalls.map((x) => x.target.origin), [authHosts[1], authHosts[0]]);
      assert.ok(anonymousCalls.every((x) => !x.opts.headers.Cookie));
      assert.strictEqual(anonymousJar.apiHost, authHosts[1]);
      const callsBeforeCacheHit = chapterAuthCalls.length;
      response = await originalFetch(`http://127.0.0.1:${port}/api/chapter?id=7192`, {
        headers: { Cookie: loginSidCookie },
      });
      assert.strictEqual(response.status, 200);
      await response.arrayBuffer();
      assert.strictEqual(chapterAuthCalls.length, callsBeforeCacheHit);
      assert.strictEqual(loginJar.apiHost, authHosts[1]);

      // 若持有 AVS 的唯一登录线路发生 502/超时，认证 GET 绝不能向无 AVS 的备用线路裸发请求，
      // 更不能被备用线路的匿名 401 误触发 clearUpstreamAuth 抹掉原本有效的登录态。
      authCalls.length = 0;
      global.fetch = async (url, opts = {}) => {
        const target = new URL(String(url));
        authCalls.push({ target, opts });
        if (target.pathname === '/favorite' && target.origin === authHosts[1]) {
          return new Response('bad gateway', { status: 502 });
        }
        return new Response('', { status: 401 });
      };
      response = await originalFetch(`http://127.0.0.1:${port}/api/favorites`, {
        headers: { Cookie: loginSidCookie },
      });
      assert.strictEqual(response.status, 502, '唯一认证线路 502 应返回网关错误而非假 401');
      await response.arrayBuffer();
      assert.deepStrictEqual(
        authCalls.filter((x) => x.target.pathname === '/favorite').map((x) => x.target.origin),
        [authHosts[1]],
        '不得向无 AVS 的备用域名裸发认证请求',
      );
      assert.strictEqual(loginJar.user.username, 'fallback-user', '网关瞬时故障不得抹除本地登录用户');
      assert.strictEqual(loginJar.cookiesByOrigin[authHosts[1]].AVS, 'avs-from-login', '有效 AVS 必须保留');

      // 匿名访客请求即使收到上游 Set-Cookie: AVS=guest... 也不得持久化污染会话层级与健康度选线。
      const guestPollutedAnon = sessions.createJar();
      global.fetch = async (_url, opts) => {
        const resp = encryptedResponse(opts.headers.token, { id: '7199', name: '匿名测试', series: [] });
        Object.defineProperty(resp.headers, 'getSetCookie', {
          configurable: true,
          value: () => ['AVS=guest-php-session; Path=/', 'ipcountry=US; Path=/'],
        });
        return resp;
      };
      response = await originalFetch(`http://127.0.0.1:${port}/api/album?id=7199`, {
        headers: { Cookie: `jmw_sid=${guestPollutedAnon.sid}` },
      });
      assert.strictEqual(response.status, 200);
      await response.arrayBuffer();
      assert.deepStrictEqual(guestPollutedAnon.cookiesByOrigin, {}, '未登录会话不得保存上游匿名 Set-Cookie');
      assert.strictEqual(sessions.hasUpstreamAuth(guestPollutedAnon), false);
      assert.strictEqual(sessions.isEmptyJarData(guestPollutedAnon), true);
      assert.strictEqual(sessions.sessionTier(guestPollutedAnon), 2);

      // 若首选 origin 的 AVS 已失效，GET 收藏允许在另一个已有 AVS 的
      // 受信 origin 重试；两条都失效时清除本地登录态并返回可操作提示。
      loginJar.cookiesByOrigin[authHosts[0]] = { AVS: 'avs-other-origin' };
      loginJar.apiHost = authHosts[0];
      loginJar.user = { uid: '9001', username: 'fallback-user' };
      sessions.saveJar(loginJar);
      authCalls.length = 0;
      global.fetch = async (url, opts = {}) => {
        const target = new URL(String(url));
        authCalls.push({ target, opts });
        if (target.pathname === '/favorite' && target.hostname === 'auth-two.example' &&
            (opts.headers.Cookie || '').includes('AVS=avs-from-login')) {
          return encryptedResponse(opts.headers.token, { list: [] });
        }
        return new Response('', { status: 401 });
      };
      response = await originalFetch(`http://127.0.0.1:${port}/api/favorites`, {
        headers: { Cookie: loginSidCookie },
      });
      assert.strictEqual(response.status, 200);
      assert.strictEqual(authCalls.filter((x) => x.target.pathname === '/favorite').length, 2);
      assert.strictEqual(authCalls[0].target.origin, authHosts[0]);
      assert.strictEqual(authCalls[1].target.origin, authHosts[1]);
      assert.strictEqual(loginJar.apiHost, authHosts[1], '认证 GET 的有效 AVS 换线仍应更新首选域名');

      for (const status of [403, 502]) {
        let count = 0;
        global.fetch = async () => {
          count++;
          if (status === 403) return new Response('', { status: 403 });
          if (count === 1) return new Response('', { status: 401 });
          return new Response('bad gateway', { status: 502 });
        };
        response = await originalFetch(`http://127.0.0.1:${port}/api/favorites`, {
          headers: { Cookie: loginSidCookie },
        });
        await response.arrayBuffer();
        assert.strictEqual(response.status, status);
        assert.strictEqual(count, status === 403 ? 1 : 2);
        assert.strictEqual(loginJar.user.username, 'fallback-user');
        assert.strictEqual(loginJar.cookiesByOrigin[authHosts[1]].AVS, 'avs-from-login');
      }
      const secretMarker = 'UPSTREAM_RESPONSE_PRIVATE_MARKER';
      let log = '';
      global.fetch = async () => Response.json({ code: 500, errorMsg: secretMarker });
      console.error = (...args) => { log += args.map(String).join(' '); };
      try {
        response = await originalFetch(`http://127.0.0.1:${port}/api/daily`, { headers: { Cookie: loginSidCookie } });
        assert.strictEqual(response.status, 502);
        assert.ok(!(await response.text()).includes(secretMarker));
      } finally {
        console.error = originalConsoleError;
      }
      assert.match(log, /error_type=http_5xx/);
      assert.ok(!log.includes(secretMarker), '上游原始错误不可直接写日志');

      global.fetch = async (_url) => new Response('', { status: 401 });
      response = await originalFetch(`http://127.0.0.1:${port}/api/favorites`, {
        headers: { Cookie: loginSidCookie },
      });
      assert.strictEqual(response.status, 401);
      assert.match((await response.json()).error, /登录会话已失效/);
      assert.strictEqual(loginJar.user, null);
      assert.deepStrictEqual(loginJar.cookiesByOrigin, {});
      response = await originalFetch(`http://127.0.0.1:${port}/api/me`, {
        headers: { Cookie: loginSidCookie },
      });
      assert.strictEqual(response.status, 200);
      assert.strictEqual((await response.json()).user, null);
    } finally {
      global.fetch = originalFetch;
      features.dohLookup = originalDohForAuth;
      settings.setEnvApiHosts([]);
      assert.deepStrictEqual(settings.allDataSourceHosts(), originalAuthHosts);
    }

    // 未锁定环境变量时，成功的会话 origin 也必须优先于内置首线路；否则
    // 浏览器的 builtin 数据源会先发一个没有 AVS 的请求，再浪费一次 401 重试。
    const builtinHosts = settings.allDataSourceHosts();
    assert.ok(builtinHosts.length > 1);
    for (const source of ['builtin', 'network', 'mixed']) {
      assert.strictEqual(settings.apiHostsForSource(source, builtinHosts[1])[0], builtinHosts[1], source);
    }

    // 所有真实上游请求统一使用加密响应桩；同时记录 method/path/body 验证写操作。
    const originalDohLookup = features.dohLookup;
    features.dohLookup = publicDns;
    const endpointCalls = [];
    global.fetch = async (url, opts = {}) => {
      const target = new URL(String(url));
      endpointCalls.push({ target, opts });
      if (target.pathname === '/favorite') {
        return encryptedResponse(opts.headers.token, { list: [
          { id: '123', name: 'mapped' },
          { aid: '456', name: 'unmapped' },
        ] });
      }
      if (target.pathname === '/watch_list') {
        return encryptedResponse(opts.headers.token, { list: [
          { id: '123', name: 'visible' },
          { aid: '456', name: 'hidden' },
        ] });
      }
      if (target.pathname === '/comment_vote' || target.pathname === '/like') {
        return encryptedResponse(opts.headers.token, { ok: true });
      }
      throw new Error(`unexpected upstream request: ${target.href}`);
    };

    response = await originalFetch(
      `http://127.0.0.1:${port}/api/favorites?folder_id=${encodeURIComponent(folder.id)}`,
      { headers: { Cookie: sidCookie } }
    );
    assert.strictEqual(response.status, 200);
    let favorites = await response.json();
    assert.deepStrictEqual(favorites.data.list.map((x) => String(x.id || x.aid)), ['123']);
    assert.strictEqual(favorites.data.local_folder_map['123'], folder.id);
    assert.match(favorites.data.source_page_key, /^[0-9a-f]{32}$/);
    assert.strictEqual(
      endpointCalls.find((x) => x.target.pathname === '/favorite').target.searchParams.get('folder_id'),
      '0'
    );

    response = await postJson('comment_vote', { comment_id: '77', vote_type: 'down' });
    assert.strictEqual(response.status, 200);
    const voteCall = endpointCalls.find((x) => x.target.pathname === '/comment_vote');
    assert.strictEqual(voteCall.opts.method, 'POST');
    // jmcomic-next ComicService.likeComment 使用 @FormUrlEncoded / @Field。
    assert.strictEqual(voteCall.opts.headers['Content-Type'], 'application/x-www-form-urlencoded');
    assert.strictEqual(voteCall.opts.body.toString(), 'comment_id=77&vote_type=down');
    response = await postJson('comment_vote', { comment_id: 'oops', vote_type: 'up' });
    assert.strictEqual(response.status, 400);

    const voteCallCount = endpointCalls.filter((x) => x.target.pathname === '/comment_vote').length;
    response = await postJson('comment_vote', { comment_id: '77', vote_type: 'invalid' });
    assert.strictEqual(response.status, 400, '无效投票类型不能静默变成点赞');
    assert.strictEqual(endpointCalls.filter((x) => x.target.pathname === '/comment_vote').length, voteCallCount);
    response = await postJson('comment_vote', { comment_id: '78' });
    assert.strictEqual(response.status, 200);
    assert.strictEqual(endpointCalls.filter((x) => x.target.pathname === '/comment_vote').at(-1).opts.body.toString(), 'comment_id=78&vote_type=up');

    response = await originalFetch(`http://127.0.0.1:${port}/api/like?id=88`, {
      method: 'POST', headers: { Cookie: sidCookie },
    });
    assert.strictEqual(response.status, 200);
    const likeCall = endpointCalls.find((x) => x.target.pathname === '/like');
    assert.strictEqual(likeCall.opts.method, 'POST');
    assert.match(likeCall.opts.body.toString(), /name="id"\r\n\r\n88\r\n/);

    response = await postJson('history/delete', { id: '456' });
    assert.strictEqual(response.status, 200);
    response = await originalFetch(`http://127.0.0.1:${port}/api/history?page=1`, {
      headers: { Cookie: sidCookie },
    });
    assert.strictEqual(response.status, 200);
    const history = await response.json();
    assert.deepStrictEqual(history.data.list.map((x) => String(x.id || x.aid)), ['123']);
    assert.match(history.data.source_page_key, /^[0-9a-f]{32}$/);
    response = await postJson('history/delete', { id: '../456' });
    assert.strictEqual(response.status, 400);

    response = await postJson('favorite_folder', { type: 'del', folder_id: folder.id });
    assert.strictEqual(response.status, 200);
    folderResult = await response.json();
    assert.deepStrictEqual(folderResult.data.folder_list.map((x) => x.id), ['0']);
    response = await postJson('favorite_folder', { type: 'move', aid: '123', folder_id: folder.id });
    assert.strictEqual(response.status, 404, '已删除收藏夹不得继续接收漫画');

    // 章节清单与用户无关：同一章节/分流在 TTL 内共享缓存与 single-flight，
    // 上游失败不缓存，不同章节互不串用。
    const chapterImageHost = settings.imageHosts()[0];
    let chapterCalls = 0;
    let chapterFail = false;
    global.fetch = async (url) => {
      const target = new URL(String(url));
      if (target.pathname !== '/chapter_view_template') throw new Error(`unexpected upstream request: ${target.href}`);
      chapterCalls++;
      if (chapterFail) return new Response('<html>busy</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
      const id = target.searchParams.get('id');
      return new Response(`<script>const result = { images: ['00001.webp', '00002.webp'] };
const config = { jmid: '${id}', imghost: '${chapterImageHost}', cache: '' };
var aid = 5005; var scramble_id = 220980; var speed = '';</script>`, { status: 200, headers: { 'Content-Type': 'text/html' } });
    };
    const chapterUrl = (id, extra = '') => `http://127.0.0.1:${port}/api/chapter?id=${id}${extra}`;
    const chapterResponses = await Promise.all([1, 2, 3].map(() => originalFetch(chapterUrl('7101'))));
    for (const item of chapterResponses) {
      assert.strictEqual(item.status, 200);
      const body = await item.json();
      assert.strictEqual(body.data.images.length, 2);
      assert.strictEqual(body.data.jmid, '7101');
    }
    assert.strictEqual(chapterCalls, 1, '并发请求同一章节只能回源一次');
    response = await originalFetch(chapterUrl('7101', '&_=1'));
    assert.strictEqual(response.status, 200);
    await response.arrayBuffer();
    assert.strictEqual(chapterCalls, 1, 'TTL 内再次打开同一章节应命中缓存');
    response = await originalFetch(chapterUrl('7101', '&shunt=2'));
    assert.strictEqual((await response.json()).data.jmid, '7101');
    assert.strictEqual(chapterCalls, 2, '不同分流线路必须独立缓存');
    chapterFail = true;
    response = await originalFetch(chapterUrl('7102'));
    assert.strictEqual(response.status, 502);
    await response.arrayBuffer();
    chapterFail = false;
    response = await originalFetch(chapterUrl('7102'));
    assert.strictEqual(response.status, 200, '解析失败不得被缓存');
    assert.strictEqual((await response.json()).data.jmid, '7102');

    // 详情页预取（prefetch=1）只预热缓存：不签发阅读凭证，随后正式打开同一章节命中缓存。
    const callsBeforePrefetch = chapterCalls;
    response = await originalFetch(chapterUrl('7104', '&prefetch=1'));
    assert.strictEqual(response.status, 200);
    const prefetchedChapter = await response.json();
    assert.strictEqual(prefetchedChapter.data.jmid, '7104');
    assert.ok(!('analyticsProof' in prefetchedChapter), '预取响应不得签发阅读凭证');
    assert.strictEqual(chapterCalls, callsBeforePrefetch + 1);
    response = await originalFetch(chapterUrl('7104'));
    assert.strictEqual((await response.json()).data.jmid, '7104');
    assert.strictEqual(chapterCalls, callsBeforePrefetch + 1, '预取后正式打开必须命中同一缓存');
    const beforeMinimal = chapterCalls;
    features.clearLogs();
    response = await originalFetch(chapterUrl('7105', '&prefetch=1&minimal=1'));
    assert.deepStrictEqual(await response.json(), { code: 200 }, '轻量预热不回传正文、图片列表或阅读凭证');
    response = await originalFetch(chapterUrl('7105', '&minimal=1&usage=reader'));
    const fullChapter = await response.json();
    assert.strictEqual(fullChapter.data.jmid, '7105', '正式打开不能被 minimal 参数截断');
    assert.deepStrictEqual(Object.keys(fullChapter.translation), ['available']);
    assert.strictEqual(typeof fullChapter.translation.available, 'boolean');
    assert.strictEqual(chapterCalls, beforeMinimal + 1);
    response = await originalFetch(chapterUrl('7105', '&usage=NOT_FOR_LOGS'));
    await response.arrayBuffer();
    const chapterLog = () => features.getLogs(20).map(item => item.message)
      .filter(message => message.startsWith('GET /api/chapter -> '));
    assert.strictEqual(chapterLog().length, 3);
    assert.ok(chapterLog().some(message => message.endsWith('cache=miss usage=prefetch')));
    assert.ok(chapterLog().some(message => message.endsWith('cache=hit usage=reader')));
    assert.ok(chapterLog().some(message => message.endsWith('cache=hit usage=other')));
    assert.ok(!chapterLog().some(message => /7105|NOT_FOR_LOGS|\?/.test(message)), '不可记录任意 query、章节号或缓存键');

    // 离开详情页撤销的是预热消费者，不能误取消稍后正式打开所需的同一回源。
    const chapterFetch = global.fetch;
    const leaveDetail = new AbortController();
    let releaseChapter;
    const holdChapter = new Promise(resolve => { releaseChapter = resolve; });
    global.fetch = async (...args) => {
      leaveDetail.abort();
      await holdChapter;
      return chapterFetch(...args);
    };
    try {
      await assert.rejects(originalFetch(chapterUrl('7106', '&prefetch=1'), { signal: leaveDetail.signal }),
        error => error.name === 'AbortError');
      for (let i = 0; i < 100 && chapterLog().length === 3; i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.strictEqual(chapterLog().filter(message => /-> 499 .*cache=miss usage=prefetch/.test(message)).length, 1);
    } finally {
      global.fetch = chapterFetch;
      releaseChapter();
    }
    response = await originalFetch(chapterUrl('7106', '&usage=reader'));
    assert.strictEqual((await response.json()).data.jmid, '7106');
    assert.strictEqual(chapterCalls, beforeMinimal + 2);

    // 端到端：异常 HTTP-200 章节页面不能在解析前固定为成功线路。
    const validChapterFetch = global.fetch;
    const chapterOrigins = [];
    global.fetch = async (url, opts) => {
      chapterOrigins.push(new URL(String(url)).origin);
      return chapterOrigins.length === 1
        ? new Response('<html>maintenance</html>', { status: 200 })
        : validChapterFetch(url, opts);
    };
    response = await originalFetch(chapterUrl('7103'), { headers: { Cookie: sidCookie } });
    assert.strictEqual(response.status, 200, '异常主线路应自动切换到能解析章节的备用线路');
    assert.strictEqual((await response.json()).data.jmid, '7103');
    assert.strictEqual(chapterOrigins.length, 2);
    assert.notStrictEqual(chapterOrigins[0], chapterOrigins[1]);

    global.fetch = originalFetch;
    features.dohLookup = originalDohLookup;

    // 成功的封面响应应在服务端短期复用；第二次请求不再触发上游，
    // 但章节 photos 路径仍保持原有流式行为（缓存键为空）。
    clearImageCache();
    let coverUpstreamCalls = 0;
    global.fetch = async () => {
      coverUpstreamCalls++;
      return new Response('endpoint-cover', { headers: { 'Content-Type': 'image/jpeg' } });
    };
    features.dohLookup = publicDns;
    const coverPath = '/media/albums/endpoint-cache.jpg';
    const coverQuery = `?path=${encodeURIComponent(coverPath)}`;
    response = await originalFetch(`http://127.0.0.1:${port}/api/img${coverQuery}`);
    assert.strictEqual(response.status, 200);
    assert.strictEqual(await response.text(), 'endpoint-cover');
    response = await originalFetch(`http://127.0.0.1:${port}/api/img${coverQuery}`);
    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.headers.get('x-jmw-image-cache'), 'HIT');
    assert.strictEqual(await response.text(), 'endpoint-cover');
    assert.strictEqual(coverUpstreamCalls, 1);

    // 首次回源尚未结束时，相同封面请求应加入 single-flight，而不是再开一个上游连接。
    clearImageCache();
    coverUpstreamCalls = 0;
    let releaseCoverUpstream;
    const coverUpstreamReady = new Promise((resolve) => { releaseCoverUpstream = resolve; });
    global.fetch = async () => {
      coverUpstreamCalls++;
      await coverUpstreamReady;
      return new Response('single-flight-cover', { headers: { 'Content-Type': 'image/jpeg' } });
    };
    const firstCoverRequest = originalFetch(`http://127.0.0.1:${port}/api/img${coverQuery}`);
    for (let i = 0; i < 20 && coverUpstreamCalls < 1; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const secondCoverRequest = originalFetch(`http://127.0.0.1:${port}/api/img${coverQuery}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(coverUpstreamCalls, 1);
    releaseCoverUpstream();
    const [firstCoverResponse, secondCoverResponse] = await Promise.all([firstCoverRequest, secondCoverRequest]);
    assert.strictEqual(firstCoverResponse.status, 200);
    assert.strictEqual(secondCoverResponse.status, 200);
    assert.strictEqual(await firstCoverResponse.text(), 'single-flight-cover');
    assert.strictEqual(await secondCoverResponse.text(), 'single-flight-cover');
    assert.strictEqual(coverUpstreamCalls, 1);
    clearImageCache();
    global.fetch = originalFetch;
    features.dohLookup = originalDohLookup;

    // 章节返回的绝对图片 URL 在原 origin 网络超时后，应只替换到其它受信
    // 图片 origin，完整保留 path/query；熔断期间后续请求直接绕过坏线路。
    clearImageHostHealth();
    const absoluteHosts = settings.imageHosts().slice(0, 2);
    assert.strictEqual(absoluteHosts.length, 2);
    const imageQueryMarker = 'SIGNED_QUERY_MUST_NOT_BE_LOGGED_41c8';
    const absoluteUrl = `${absoluteHosts[0]}/media/photos/7788/00001.webp?token=${imageQueryMarker}&v=2`;
    let absoluteCalls = [];
    global.fetch = async (input) => {
      const target = new URL(String(input));
      absoluteCalls.push(target);
      if (target.origin === absoluteHosts[0]) {
        throw Object.assign(new Error('connect timeout'), { code: 'ETIMEDOUT' });
      }
      return new Response('absolute-fallback-image', { headers: { 'Content-Type': 'image/webp' } });
    };
    features.dohLookup = publicDns;
    features.clearLogs();
    response = await originalFetch(`http://127.0.0.1:${port}/api/img?u=${encodeURIComponent(absoluteUrl)}`);
    assert.strictEqual(response.status, 200);
    assert.strictEqual(await response.text(), 'absolute-fallback-image');
    assert.strictEqual(absoluteCalls.length, 2);
    assert.strictEqual(absoluteCalls[0].origin, absoluteHosts[0]);
    assert.strictEqual(absoluteCalls[1].origin, absoluteHosts[1]);
    assert.strictEqual(absoluteCalls[1].pathname, absoluteCalls[0].pathname);
    assert.strictEqual(absoluteCalls[1].search, absoluteCalls[0].search);
    await new Promise((resolve) => setImmediate(resolve));
    const imageLog = features.getLogs(20).find((item) => /GET \/api\/img -> 200/.test(item.message));
    assert.ok(imageLog && imageLog.meta, '图片完成日志必须进入有界运维日志');
    assert.strictEqual(imageLog.meta.upstream_host, new URL(absoluteHosts[1]).hostname);
    assert.strictEqual(imageLog.meta.retry_count, 1);
    assert.strictEqual(imageLog.meta.cache_hit, false);
    assert.strictEqual(imageLog.meta.bytes, Buffer.byteLength('absolute-fallback-image'));
    assert.strictEqual(typeof imageLog.meta.reused_socket, 'boolean');
    for (const field of ['dns_ms', 'connect_ms', 'tls_ms', 'ttfb_ms', 'queue_ms', 'read_ms', 'drain_ms', 'duration_ms']) {
      assert.ok(Number.isFinite(imageLog.meta[field]) && imageLog.meta[field] >= 0, field);
    }
    assert.ok(!JSON.stringify(imageLog).includes(imageQueryMarker), '图片日志不得记录签名查询参数');

    absoluteCalls = [];
    response = await originalFetch(`http://127.0.0.1:${port}/api/img?u=${encodeURIComponent(absoluteUrl)}`);
    assert.strictEqual(response.status, 200);
    await response.arrayBuffer();
    assert.ok(absoluteCalls.length >= 1);
    assert.ok(absoluteCalls.every((target) => target.origin !== absoluteHosts[0]), '熔断期不得重复等待坏线路');

    // 404 是资源语义，不得开启整个域名的熔断，也不得对可能绑定 origin 的
    // 签名 URL 盲目换线。
    clearImageHostHealth();
    let notFoundCalls = 0;
    global.fetch = async () => {
      notFoundCalls++;
      return new Response('', { status: 404, headers: { 'Content-Type': 'image/webp' } });
    };
    for (let i = 0; i < 2; i++) {
      // 清掉资源级负缓存，单独验证“404 不开启域名熔断”。
      clearImageFailureCache();
      response = await originalFetch(`http://127.0.0.1:${port}/api/img?u=${encodeURIComponent(absoluteUrl)}`);
      assert.strictEqual(response.status, 502);
      await response.arrayBuffer();
    }
    assert.strictEqual(notFoundCalls, 2);

    // 同一资源被明确拒绝后短期负缓存：前端带 _jmw_retry 的重试直接得到
    // 同一失败，不再占用图片槽位回源。
    response = await originalFetch(`http://127.0.0.1:${port}/api/img?u=${encodeURIComponent(absoluteUrl)}&_jmw_retry=1`);
    assert.strictEqual(response.status, 502);
    await response.arrayBuffer();
    assert.strictEqual(notFoundCalls, 2, '负缓存命中不得再次回源');
    assert.ok(getImageFailure(imageFailureKey(absoluteUrl, '')), '明确拒绝的资源应进入负缓存');
    await new Promise((resolve) => setImmediate(resolve));
    const negativeLog = features.getLogs(5).find((item) => item.meta && item.meta.negative_cache === true);
    assert.ok(negativeLog, '负缓存命中必须在图片日志中可区分');
    assert.strictEqual(negativeLog.meta.upstream_host, new URL(absoluteHosts[0]).hostname, '负缓存命中日志必须保留触发拒绝的上游域名');

    // path 形式：资源被两条线路明确拒绝即停止，不遍历全部线路；
    // 瞬时故障换线也有上限，避免单张图长时间占用槽位。
    clearImageFailureCache();
    clearImageHostHealth();
    assert.ok(settings.imageHosts().length > MAX_IMAGE_HOST_ATTEMPTS, '测试需要多于尝试上限的线路');
    notFoundCalls = 0;
    response = await originalFetch(`http://127.0.0.1:${port}/api/img?path=${encodeURIComponent('/media/photos/1/missing.webp')}`);
    assert.strictEqual(response.status, 502);
    await response.arrayBuffer();
    assert.strictEqual(notFoundCalls, IMAGE_DEFINITIVE_FAILURE_LIMIT, '资源 404 达到一致拒绝阈值后必须停止换线');
    assert.ok(getImageFailure(imageFailureKey('', '/media/photos/1/missing.webp')));
    clearImageHostHealth();
    let serverErrorCalls = 0;
    global.fetch = async () => {
      serverErrorCalls++;
      return new Response('', { status: 503, headers: { 'Content-Type': 'text/plain' } });
    };
    response = await originalFetch(`http://127.0.0.1:${port}/api/img?path=${encodeURIComponent('/media/photos/1/flaky.webp')}`);
    assert.strictEqual(response.status, 502);
    await response.arrayBuffer();
    assert.strictEqual(serverErrorCalls, MAX_IMAGE_HOST_ATTEMPTS, '瞬时故障换线不得超过尝试上限');
    assert.strictEqual(getImageFailure(imageFailureKey('', '/media/photos/1/flaky.webp')), null,
      '瞬时故障不得进入资源负缓存，留给前端重试');
    clearImageFailureCache();
    clearImageHostHealth();

    // 快速成功的图片请求只进周期汇总；失败、慢请求、换线成功仍逐条记录。
    assert.strictEqual(shouldLogImageRequest({ status: 200, retry_count: 0, duration_ms: 20 }), false);
    assert.strictEqual(shouldLogImageRequest({ status: 200, retry_count: 1, duration_ms: 20 }), true);
    assert.strictEqual(shouldLogImageRequest({ status: 200, retry_count: 0, duration_ms: 5000 }), true);
    assert.strictEqual(shouldLogImageRequest({ status: 502, retry_count: 0, duration_ms: 5 }), true);
    await new Promise((resolve) => setImmediate(resolve));
    const imageSummary = flushImageStats();
    assert.ok(imageSummary && imageSummary.requests >= 3, '汇总必须包含窗口内全部图片请求');
    assert.ok(imageSummary.ok >= 1 && imageSummary.requests > imageSummary.ok);
    assert.ok(imageSummary.errors.upstream_http >= 1, '汇总必须按错误类型计数');
    assert.ok(imageSummary.negative_cache_hits >= 1);
    for (const field of ['cache_hit_ratio', 'upstream_p50_ms', 'upstream_p90_ms', 'upstream_p99_ms', 'open_circuits',
      'ttfb_p90_ms', 'read_p90_ms', 'drain_p90_ms', 'reused_requests']) {
      assert.ok(Number.isFinite(imageSummary[field]), field);
    }
    assert.ok(features.getLogs(3).some((item) => item.meta && item.meta.requests === imageSummary.requests),
      '汇总必须进入运维日志');
    assert.strictEqual(flushImageStats(), null, '空窗口不得输出汇总');
    settings.setPreferredImageHost(absoluteHosts[0]);
    global.fetch = originalFetch;
    features.dohLookup = originalDohLookup;

    // 图片代理有自己的局部 catch；内部/上游 ApiError 5xx 同样不得绕过中央脱敏策略。
    const imagePrivateMarker = 'PRIVATE_IMAGE_FAILURE_82ce';
    let imageDiagnostics = '';
    const imageConsoleError = console.error;
    global.fetch = async () => { throw new ApiError(imagePrivateMarker, 502); };
    features.dohLookup = publicDns;
    clearImageHostHealth();
    console.error = (...args) => { imageDiagnostics += args.map(String).join(' '); };
    try {
      response = await originalFetch(`http://127.0.0.1:${port}/api/img?u=${encodeURIComponent(`${settings.imageHosts()[0]}/private.png`)}`);
      assert.strictEqual(response.status, 502);
      const directImageError = await response.text();
      assert.deepStrictEqual(JSON.parse(directImageError), { error: '图片获取失败' });
      assert.ok(!directImageError.includes(imagePrivateMarker));

      response = await originalFetch(`http://127.0.0.1:${port}/api/img?path=${encodeURIComponent('/media/private.png')}`);
      assert.strictEqual(response.status, 502);
      const pathImageError = await response.text();
      assert.deepStrictEqual(JSON.parse(pathImageError), { error: '图片获取失败' });
      assert.ok(!pathImageError.includes(imagePrivateMarker));
    } finally {
      console.error = imageConsoleError;
      global.fetch = originalFetch;
      features.dohLookup = originalDohLookup;
      clearImageHostHealth();
    }
    assert.ok(!imageDiagnostics.includes(imagePrivateMarker), '图片诊断不得记录可能含签名 URL 的原始错误');
    assert.match(imageDiagnostics, /error_type=http_5xx/, '图片内部错误应保留脱敏分类诊断');

    // 日志接口属于实例级运维能力：远端客户不可读、不可清空；本机默认可用。
    features.addLog('info', 'OPERATIONAL_BOUNDARY_MARKER');
    for (const method of ['GET', 'DELETE']) {
      response = await originalFetch(`http://127.0.0.1:${port}/api/logs`, {
        method,
        headers: { 'X-Forwarded-For': '198.51.100.88' },
      });
      assert.strictEqual(response.status, 403, `remote logs ${method}`);
      assert.strictEqual(response.headers.get('set-cookie'), null, `remote logs ${method}`);
    }
    response = await originalFetch(`http://127.0.0.1:${port}/api/logs`, {
      headers: { Cookie: sidCookie },
    });
    assert.strictEqual(response.status, 200);
    assert.ok((await response.json()).logs.some((x) => x.message === 'OPERATIONAL_BOUNDARY_MARKER'));

    // API 请求会进入有界内存日志；DELETE 清空旧日志，但自身审计记录仍应保留。
    response = await originalFetch(`http://127.0.0.1:${port}/api/logs`, {
      method: 'DELETE', headers: { Cookie: sidCookie },
    });
    assert.strictEqual(response.status, 200);
    const querySecret = 'QUERY_SECRET_43fd9b';
    response = await originalFetch(`http://127.0.0.1:${port}/api/config?token=${querySecret}&q=private`, {
      headers: { Cookie: sidCookie },
    });
    assert.strictEqual(response.status, 200);
    await new Promise((resolve) => setImmediate(resolve));
    response = await originalFetch(`http://127.0.0.1:${port}/api/logs?limit=2`, {
      headers: { Cookie: sidCookie },
    });
    assert.strictEqual(response.status, 200);
    let logResult = await response.json();
    assert.ok(logResult.logs.length <= 2);
    assert.ok(logResult.logs.some((x) => /GET \/api\/config -> 200/.test(x.message)));
    assert.ok(!JSON.stringify(logResult.logs).includes(querySecret), '访问日志不得记录原始查询串');

    response = await originalFetch(`http://127.0.0.1:${port}/api/logs`, {
      method: 'DELETE', headers: { Cookie: sidCookie },
    });
    assert.strictEqual(response.status, 200);
    await new Promise((resolve) => setImmediate(resolve));
    response = await originalFetch(`http://127.0.0.1:${port}/api/logs`, {
      headers: { Cookie: sidCookie },
    });
    logResult = await response.json();
    assert.ok(logResult.logs.some((x) => /DELETE \/api\/logs -> 200/.test(x.message)));
    assert.ok(!logResult.logs.some((x) => /GET \/api\/config -> 200/.test(x.message)));

    // 无 Cookie 的统计上报属于无状态接口：不得签发新 jmw_sid，也不得落盘空会话文件。
    sessions.flushAll();
    const countBeforeStateless = sessionFileCount();
    const statelessAnalytics = await originalFetch(`http://127.0.0.1:${port}/api/analytics/event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'album_view', aid: '123' }),
    });
    await statelessAnalytics.arrayBuffer();
    assert.strictEqual(statelessAnalytics.headers.get('set-cookie'), null, '无状态统计接口不得签发新会话 Cookie');
    sessions.flushAll();
    assert.strictEqual(sessionFileCount(), countBeforeStateless, '无状态统计请求不得新增会话文件');

    await closeServer();

    // 站长用同一口令管理留言、日志和全站 DNS；只通过门禁的访客不能远程运维。
    await withProtectedServer(async (protectedPort) => {
      const protectedBase = `http://127.0.0.1:${protectedPort}`;
      const remoteHeaders = { 'X-Forwarded-For': '198.51.100.99' };
      let protectedResponse = await originalFetch(`${protectedBase}/api/logs`, {
        headers: remoteHeaders,
      });
      assert.strictEqual(protectedResponse.status, 401);
      // 未通过访问门禁前，不存在的路由与非法方法也统一返回 401，防止公网扫描枚举 API 路由表。
      const probeEnvResp = await originalFetch(`${protectedBase}/api/.env`, { headers: remoteHeaders });
      assert.strictEqual(probeEnvResp.status, 401);
      assert.strictEqual((await probeEnvResp.json()).needAuth, true);
      const probeMethodResp = await originalFetch(`${protectedBase}/api/config`, { method: 'DELETE', headers: remoteHeaders });
      assert.strictEqual(probeMethodResp.status, 401);
      protectedResponse = await originalFetch(`${protectedBase}/api/doh`, {
        method: 'POST',
        headers: { ...remoteHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true, provider: 'google' }),
      });
      assert.strictEqual(protectedResponse.status, 401);

      protectedResponse = await originalFetch(`${protectedBase}/api/auth`, {
        method: 'POST',
        headers: { ...remoteHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'protected-test-password' }),
      });
      assert.strictEqual(protectedResponse.status, 200);
      const authCookie = (protectedResponse.headers.get('set-cookie') || '').split(';', 1)[0];
      assert.match(authCookie, /^jmw_auth=[a-f0-9]{64}$/);
      for (const candidate of ['', 'protected-test-password', 'wrong-owner-password']) {
        const headers = { ...remoteHeaders, Cookie: authCookie, ...(candidate ? { 'X-JMW-Ops': candidate } : {}) };
        for (const [method, route] of (candidate ? [['GET', 'logs']] : [['GET', 'logs'], ['DELETE', 'logs'], ['POST', 'doh'], ['GET', 'doh/test']])) {
          const denied = await originalFetch(protectedBase + '/api/' + route, { method, headers });
          assert.strictEqual(denied.status, 403);
        }
      }
      const guestDoh = await originalFetch(protectedBase + '/api/doh', { headers: { Cookie: authCookie } });
      assert.strictEqual((await guestDoh.json()).restricted, true);
      const owner = 'unit-feedback-password';
      const feedback = await originalFetch(protectedBase + '/api/feedback?filter=pending', {
        headers: { Cookie: authCookie, 'X-Feedback-Admin': owner },
      });
      assert.strictEqual(feedback.status, 200);
      assert.ok(Array.isArray((await feedback.json()).items));
      remoteHeaders['X-JMW-Ops'] = owner;

      protectedResponse = await originalFetch(`${protectedBase}/api/logs`, {
        headers: { ...remoteHeaders, Cookie: authCookie },
      });
      assert.strictEqual(protectedResponse.status, 200);
      protectedResponse = await originalFetch(`${protectedBase}/api/doh`, {
        method: 'POST',
        headers: { ...remoteHeaders, Cookie: authCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true, provider: 'google' }),
      });
      assert.strictEqual(protectedResponse.status, 200);
      assert.strictEqual((await protectedResponse.json()).enabled, true);
    });

    // A disabled, weak or reused ops credential never falls back to visitor authority.
    for (const bad of ['', 'short', 'protected-test-password']) {
      await withProtectedServer(async port => {
        const base = 'http://127.0.0.1:' + port;
        const login = await originalFetch(base + '/api/auth', { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'protected-test-password' }) });
        const Cookie = login.headers.getSetCookie()[0].split(';')[0];
        const r = await originalFetch(base + '/api/logs', { headers: { Cookie, 'X-JMW-Ops': bad } });
        assert.strictEqual(r.status, 403);
        assert.strictEqual((await r.json()).opsLogin, false);
      }, bad);
    }

    // GET 可 failover；非幂等 POST 收到 5xx 不重放；GET 解密失败可 failover。
    let calls = [];
    global.fetch = async (url, opts) => {
      calls.push(url);
      return calls.length === 1
        ? new Response('fail', { status: 500 })
        : encryptedResponse(opts.headers.token, { marker: 'get-ok' });
    };
    let result = await upstreamRequest({
      path: '/x', hosts: ['https://one.example', 'https://two.example'],
      jar: { cookies: {} }, cookieHosts: [], dnsLookup: publicDns,
    });
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(result.data.marker, 'get-ok');

    // 退役分流常只剩 Web/停放路由并对 API 返回 404/410；幂等 GET
    // 必须换线，非幂等 POST 不得因此重放。
    for (const retiredStatus of [404, 410]) {
      calls = [];
      global.fetch = async (url, opts) => {
        calls.push(url);
        return calls.length === 1
          ? new Response('retired', { status: retiredStatus })
          : encryptedResponse(opts.headers.token, { marker: `retired-${retiredStatus}-ok` });
      };
      result = await upstreamRequest({
        path: '/promote', hosts: ['https://retired.example', 'https://live.example'],
        jar: { cookies: {} }, cookieHosts: [], dnsLookup: publicDns,
      });
      assert.strictEqual(calls.length, 2);
      assert.strictEqual(result.data.marker, `retired-${retiredStatus}-ok`);
    }

    calls = [];
    global.fetch = async (url) => { calls.push(url); return new Response('retired', { status: 404 }); };
    await assert.rejects(
      () => upstreamRequest({
        path: '/promote', hosts: ['https://one.example', 'https://two.example'],
        jar: { cookies: {} }, cookieHosts: [], dnsLookup: publicDns,
      }),
      (error) => error.code === 502 && /线路不支持/.test(error.message)
    );
    assert.strictEqual(calls.length, 2);

    // 资源型 GET 的真实 404 必须保留，不得因全局 failover 被误报成 502。
    calls = [];
    global.fetch = async (url) => { calls.push(url); return new Response('missing', { status: 404 }); };
    await assert.rejects(
      () => upstreamRequest({
        path: '/album', query: { id: 'missing' },
        hosts: ['https://one.example', 'https://two.example'],
        jar: { cookies: {} }, cookieHosts: [], dnsLookup: publicDns,
      }),
      (error) => error.code === 404
    );
    assert.strictEqual(calls.length, 1);

    calls = [];
    global.fetch = async (url) => { calls.push(url); return new Response('retired', { status: 404 }); };
    await assert.rejects(
      () => upstreamRequest({
        method: 'POST', path: '/login', form: [],
        hosts: ['https://one.example', 'https://two.example'],
        jar: { cookies: {} }, cookieHosts: [], dnsLookup: publicDns,
      }),
      (error) => error.code === 404
    );
    assert.strictEqual(calls.length, 1);

    calls = [];
    global.fetch = async (url) => { calls.push(url); return new Response('fail', { status: 500 }); };
    await assert.rejects(() => upstreamRequest({
      method: 'POST', path: '/comment', form: [],
      hosts: ['https://one.example', 'https://two.example'],
      jar: { cookies: {} }, cookieHosts: [], dnsLookup: publicDns,
    }));
    assert.strictEqual(calls.length, 1);

    // Node 核心 https 的“尚未建立连接”错误把 code 放在顶层；POST 可安全换线。
    calls = [];
    global.fetch = async (url, opts) => {
      calls.push(url);
      if (calls.length === 1) throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
      return encryptedResponse(opts.headers.token, { marker: 'post-connect-failover-ok' });
    };
    result = await upstreamRequest({
      method: 'POST', path: '/login', form: [],
      hosts: ['https://one.example', 'https://two.example'],
      jar: { cookiesByOrigin: {} }, cookieHosts: [], dnsLookup: publicDns,
    });
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(result.data.marker, 'post-connect-failover-ok');

    // Node 的 internalConnectMultiple 把多地址连接失败包装成 AggregateError；
    // 全部子错误均发生在 connect 阶段时，请求正文尚未送达，POST 可安全换线。
    calls = [];
    const connectAggregate = new AggregateError([
      Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT', syscall: 'connect' }),
      Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH', syscall: 'connect' }),
    ], '');
    connectAggregate.code = 'ETIMEDOUT';
    global.fetch = async (url, opts) => {
      calls.push(url);
      if (calls.length === 1) throw connectAggregate;
      return encryptedResponse(opts.headers.token, { marker: 'post-aggregate-connect-failover-ok' });
    };
    result = await upstreamRequest({
      method: 'POST', path: '/login', form: [],
      hosts: ['https://one.example', 'https://two.example'],
      jar: { cookiesByOrigin: {} }, cookieHosts: [], dnsLookup: publicDns,
    });
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(result.data.marker, 'post-aggregate-connect-failover-ok');

    calls = [];
    const wrappedConnectAggregate = new TypeError('fetch failed', { cause: connectAggregate });
    global.fetch = async (url, opts) => {
      calls.push(url);
      if (calls.length === 1) throw wrappedConnectAggregate;
      return encryptedResponse(opts.headers.token, { marker: 'post-wrapped-aggregate-failover-ok' });
    };
    result = await upstreamRequest({
      method: 'POST', path: '/login', form: [],
      hosts: ['https://one.example', 'https://two.example'],
      jar: { cookiesByOrigin: {} }, cookieHosts: [], dnsLookup: publicDns,
    });
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(result.data.marker, 'post-wrapped-aggregate-failover-ok');

    // 聚合错误中只要有一个尝试已越过 connect 阶段，就不能证明 POST 未送达。
    calls = [];
    const ambiguousAggregate = new AggregateError([
      Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT', syscall: 'connect' }),
      Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT', syscall: 'read' }),
    ], 'mixed connection state');
    // 顶层即使伪装成旧逻辑认可的安全 code，也必须以完整子错误集合为准。
    ambiguousAggregate.code = 'ENETUNREACH';
    global.fetch = async (url) => { calls.push(url); throw ambiguousAggregate; };
    await assert.rejects(
      () => upstreamRequest({
        method: 'POST', path: '/login', form: [],
        hosts: ['https://one.example', 'https://two.example'],
        jar: { cookiesByOrigin: {} }, cookieHosts: [], dnsLookup: publicDns,
      }),
      (error) => error.code === 504 && error.cause === ambiguousAggregate
    );
    assert.strictEqual(calls.length, 1);

    let deepAmbiguous = ambiguousAggregate;
    for (let depth = 0; depth < 5; depth++) deepAmbiguous = new Error(`wrapper ${depth}`, { cause: deepAmbiguous });
    deepAmbiguous.code = 'ENETUNREACH';
    for (const wrappedAmbiguous of [
      Object.assign(new TypeError('outer safe code', { cause: ambiguousAggregate }), { code: 'ENETUNREACH' }),
      new Error('second wrapper', {
        cause: Object.assign(new TypeError('outer safe code', { cause: ambiguousAggregate }), { code: 'ENETUNREACH' }),
      }),
      deepAmbiguous,
    ]) {
      calls = [];
      global.fetch = async (url) => { calls.push(url); throw wrappedAmbiguous; };
      await assert.rejects(
        () => upstreamRequest({
          method: 'POST', path: '/login', form: [],
          hosts: ['https://one.example', 'https://two.example'],
          jar: { cookiesByOrigin: {} }, cookieHosts: [], dnsLookup: publicDns,
        }),
        (error) => error.code === 504 && error.cause === wrappedAmbiguous
      );
      assert.strictEqual(calls.length, 1);
    }

    for (const invalidErrors of [[], [null]]) {
      calls = [];
      const invalidAggregate = new AggregateError(invalidErrors, 'invalid aggregate');
      invalidAggregate.code = 'ENETUNREACH';
      global.fetch = async (url) => { calls.push(url); throw invalidAggregate; };
      await assert.rejects(
        () => upstreamRequest({
          method: 'POST', path: '/login', form: [],
          hosts: ['https://one.example', 'https://two.example'],
          jar: { cookiesByOrigin: {} }, cookieHosts: [], dnsLookup: publicDns,
        }),
        (error) => error.code === 504 && error.cause === invalidAggregate &&
          !Object.keys(error).includes('cause')
      );
      assert.strictEqual(calls.length, 1);
    }

    calls = [];
    global.fetch = async (url, opts) => {
      calls.push(url);
      return calls.length === 1
        ? new Response(JSON.stringify({ code: 200, data: 'bad-ciphertext' }))
        : encryptedResponse(opts.headers.token, { marker: 'decrypt-ok' });
    };
    result = await upstreamRequest({
      path: '/x', hosts: ['https://one.example', 'https://two.example'],
      jar: { cookies: {} }, cookieHosts: [], dnsLookup: publicDns,
    });
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(result.data.marker, 'decrypt-ok');

    // JSON 接口返回 HTTP 200 纯文本也应视为线路故障。
    calls = [];
    global.fetch = async (url, opts) => {
      calls.push(url);
      return calls.length === 1
        ? new Response('Access denied', { status: 200, headers: { 'Content-Type': 'text/plain' } })
        : encryptedResponse(opts.headers.token, { marker: 'plain-text-failover-ok' });
    };
    result = await upstreamRequest({
      path: '/x', hosts: ['https://one.example', 'https://two.example'],
      jar: { cookies: {} }, cookieHosts: [], dnsLookup: publicDns,
    });
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(result.data.marker, 'plain-text-failover-ok');

    // failover 前必须 cancel 未消费的错误响应体，避免连接/下载残留。
    calls = [];
    let cancelledBodies = 0;
    global.fetch = async (url, opts) => {
      calls.push(url);
      if (calls.length === 1) {
        return new Response(new ReadableStream({
          pull() {},
          cancel() { cancelledBodies++; },
        }), { status: 500 });
      }
      return encryptedResponse(opts.headers.token, { marker: 'cancel-ok' });
    };
    result = await upstreamRequest({
      path: '/x', hosts: ['https://one.example', 'https://two.example'],
      jar: { cookies: {} }, cookieHosts: [], dnsLookup: publicDns,
    });
    assert.strictEqual(result.data.marker, 'cancel-ok');
    assert.strictEqual(cancelledBodies, 1);

    // DNS 查询本身也必须受单线路/总时间预算约束。
    const neverDns = () => new Promise(() => {});
    const apiDnsStarted = Date.now();
    await assert.rejects(
      () => upstreamRequest({
        path: '/x', hosts: ['https://one.example'],
        jar: { cookies: {} }, cookieHosts: [], dnsLookup: neverDns,
      }),
      (error) => error.code === 504 && /DNS 解析超时/.test(error.message)
    );
    assert.ok(Date.now() - apiDnsStarted < 1000, 'API DNS 不得超过时间预算悬挂');

    let leakedCookie = '';
    global.fetch = async (_url, opts) => {
      leakedCookie = opts.headers.Cookie || '';
      return new Response('', { status: 401 });
    };
    await assert.rejects(() => upstreamRequest({
      path: '/x', hosts: ['https://untrusted.example'],
      jar: { cookies: { AVS: 'secret' } }, cookieHosts: ['https://trusted.example'], dnsLookup: publicDns,
    }));
    assert.strictEqual(leakedCookie, '');

    // Max-Age 是 Cookie 有效期的权威值：不能因同时附带过期 Expires
    // 而撤销一个仍有效的 AVS；非法 Max-Age 才回退 Expires。
    const expiredCookieDate = 'Thu, 01 Jan 1970 00:00:00 GMT';
    const futureCookieDate = 'Fri, 01 Jan 2100 00:00:00 GMT';
    assert.deepStrictEqual(parseSetCookies(`AVS=renewed; Max-Age=3600; Expires=${expiredCookieDate}`), { AVS: 'renewed' });
    assert.deepStrictEqual(parseSetCookies(`AVS=revoked; Max-Age=0; Expires=${futureCookieDate}`), { AVS: null });
    assert.deepStrictEqual(parseSetCookies(`AVS=revoked; Max-Age=invalid; Expires=${expiredCookieDate}`), { AVS: null });
    assert.deepStrictEqual(parseSetCookies(`AVS=valid; Max-Age=invalid; Expires=${futureCookieDate}`), { AVS: 'valid' });

    // 接收与发送 Cookie 都必须按精确 origin 隔离，受信候选之间也不得串线。
    const isolatedJar = { cookiesByOrigin: {} };
    global.fetch = async (_url, opts) => {
      leakedCookie = opts.headers.Cookie || '';
      const responseWithCookie = encryptedResponse(opts.headers.token, { marker: 'cookie-stored' });
      Object.defineProperty(responseWithCookie.headers, 'getSetCookie', {
        configurable: true,
        value: () => ['AVS=origin-secret; Path=/; HttpOnly'],
      });
      return responseWithCookie;
    };
    result = await upstreamRequest({
      path: '/x', hosts: ['https://trusted.example'], jar: isolatedJar,
      cookieHosts: ['https://trusted.example', 'https://other.example'], dnsLookup: publicDns,
    });
    assert.strictEqual(result.data.marker, 'cookie-stored');
    assert.strictEqual(leakedCookie, '');
    assert.strictEqual(isolatedJar.cookiesByOrigin['https://trusted.example'].AVS, 'origin-secret');

    global.fetch = async (_url, opts) => {
      leakedCookie = opts.headers.Cookie || '';
      return new Response('', { status: 401 });
    };
    await assert.rejects(() => upstreamRequest({
      path: '/x', hosts: ['https://other.example'], jar: isolatedJar,
      cookieHosts: ['https://trusted.example', 'https://other.example'], dnsLookup: publicDns,
    }));
    assert.strictEqual(leakedCookie, '', '一个受信 origin 的 Cookie 不得发送给另一个受信 origin');
    await assert.rejects(() => upstreamRequest({
      path: '/x', hosts: ['https://trusted.example'], jar: isolatedJar,
      cookieHosts: ['https://trusted.example', 'https://other.example'], dnsLookup: publicDns,
    }));
    assert.strictEqual(leakedCookie, 'AVS=origin-secret');

    calls = [];
    global.fetch = async (url) => { calls.push(url); return new Response('x'); };
    await assert.rejects(
      () => upstreamRequest({
        path: '/x', hosts: ['https://trusted.example'], jar: { cookies: {} },
        cookieHosts: ['https://trusted.example'],
        dnsLookup: async () => [{ address: '10.0.0.8', family: 4 }],
      }),
      (error) => error.code === 403
    );
    assert.strictEqual(calls.length, 0, 'API DNS 解析到私网时不得执行 fetch');

    // 图片重定向每跳白名单验证；拒绝 HTML/SVG/超大体。
    calls = [];
    global.fetch = async (url) => {
      calls.push(url);
      return new Response('', { status: 302, headers: { Location: 'https://evil.example/final' } });
    };
    await assert.rejects(
      () => fetchImageResponse(`${settings.imageHosts()[0]}/a`, 1000, publicDns),
      (error) => error.code === 403
    );
    assert.strictEqual(calls.length, 1);
    calls = [];
    global.fetch = async (url) => { calls.push(url); return new Response('x'); };
    await assert.rejects(
      () => fetchImageResponse(`${settings.imageHosts()[0]}/a`, 1000, async () => [{ address: '127.0.0.1', family: 4 }]),
      (error) => error.code === 403
    );
    assert.strictEqual(calls.length, 0, '解析到私网时不得执行 fetch');
    const imageDnsStarted = Date.now();
    await assert.rejects(
      () => fetchImageResponse(`${settings.imageHosts()[0]}/a`, 50, neverDns),
      (error) => error.code === 504 && /DNS 解析超时/.test(error.message)
    );
    assert.ok(Date.now() - imageDnsStarted < 500, '图片 DNS 不得超过该请求 deadline 悬挂');

    // 客户端在 fetch 返回 headers 前断开时，必须立即中止上游而非占用图片并发槽到 deadline。
    let fetchStarted;
    const fetchStartedPromise = new Promise((resolve) => { fetchStarted = resolve; });
    let observedFetchSignal;
    global.fetch = async (_url, opts) => {
      observedFetchSignal = opts.signal;
      fetchStarted();
      return new Promise((_, reject) => {
        const rejectAbort = () => reject(opts.signal.reason || new Error('aborted'));
        if (opts.signal.aborted) rejectAbort();
        else opts.signal.addEventListener('abort', rejectAbort, { once: true });
      });
    };
    const preHeaderRes = new MockServerResponse();
    const preHeaderAbort = bindClientAbort(preHeaderRes);
    const preHeaderRequest = fetchImageResponse(
      `${settings.imageHosts()[0]}/a`, 1000, publicDns, preHeaderAbort.signal
    );
    await fetchStartedPromise;
    preHeaderRes.destroy();
    await assert.rejects(
      () => preHeaderRequest,
      (error) => error.code === 'JMW_CLIENT_DISCONNECTED'
    );
    assert.strictEqual(observedFetchSignal.aborted, true);
    preHeaderAbort.cleanup();

    // DNS 尚未返回时断开也应立即结束等待（底层系统 lookup 可能继续，但请求不再被它占用）。
    let dnsStarted;
    const dnsStartedPromise = new Promise((resolve) => { dnsStarted = resolve; });
    const pendingDns = () => {
      dnsStarted();
      return new Promise(() => {});
    };
    const preDnsRes = new MockServerResponse();
    const preDnsAbort = bindClientAbort(preDnsRes);
    const preDnsRequest = fetchImageResponse(
      `${settings.imageHosts()[0]}/a`, 1000, pendingDns, preDnsAbort.signal
    );
    await dnsStartedPromise;
    const dnsAbortStarted = Date.now();
    preDnsRes.destroy();
    await assert.rejects(
      () => preDnsRequest,
      (error) => error.code === 'JMW_CLIENT_DISCONNECTED'
    );
    assert.ok(Date.now() - dnsAbortStarted < 200, '客户端断开后不得继续等待 DNS');
    preDnsAbort.cleanup();

    for (const mime of ['text/html', 'image/svg+xml']) {
      await assert.rejects(
        () => readRasterImage(new Response('x', { headers: { 'Content-Type': mime } })),
        (error) => error.code === 415
      );
    }
    await assert.rejects(
      () => readRasterImage(new Response('x', { headers: {
        'Content-Type': 'image/png',
        'Content-Length': String(MAX_IMAGE_BYTES + 1),
      } })),
      (error) => error.code === 413
    );

    assert.strictEqual(imageCacheControl(7, false), 'public, max-age=604800, immutable');
    assert.strictEqual(imageCacheControl(7, true), 'private, max-age=604800, immutable');

    // 图片转发应在上游完整结束前就写出首块，并遵循 drain 背压。
    let releaseImage;
    const streamed = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('first-'));
        releaseImage = () => {
          controller.enqueue(new TextEncoder().encode('second'));
          controller.close();
        };
      },
    }), { headers: { 'Content-Type': 'image/png' } });
    const streamedRes = new MockServerResponse(true, false);
    streamedRes.jmwImageTrace = {};
    const firstWrite = once(streamedRes, 'write');
    const streamingPromise = sendUpstreamImage(streamedRes, streamed, 1);
    const [firstChunk] = await firstWrite;
    assert.strictEqual(firstChunk.toString(), 'first-');
    assert.strictEqual(streamedRes.writableEnded, false, '首块应在上游结束前写出');
    assert.strictEqual(streamedRes.headers['Content-Length'], undefined);
    await new Promise((resolve) => setTimeout(resolve, 25));
    streamedRes.emit('drain');
    await new Promise((resolve) => setTimeout(resolve, 25));
    releaseImage();
    await streamingPromise;
    assert.ok(streamedRes.jmwImageTrace.drain_ms >= 15, '下游背压单独计时');
    assert.ok(streamedRes.jmwImageTrace.read_ms >= 15, '上游分块等待单独计时');
    assert.strictEqual(Buffer.concat(streamedRes.chunks).toString(), 'first-second');
    assert.strictEqual(streamedRes.writableEnded, true);

    // 200 + 空流不能当成成功并锁死线路，发头前还可换线。
    const emptyRes = new MockServerResponse();
    await assert.rejects(sendUpstreamImage(emptyRes,
      new Response('', { headers: { 'Content-Type': 'image/webp' } }), 1),
    (error) => error.code === 502 && isTransientImageFailure(error));
    assert.strictEqual(emptyRes.headersSent, false);

    // 下游停止读取且不断开时，drain 等待必须有界并取消上游。
    let stalledCancelled = 0;
    const stalled = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('blocked'));
      },
      cancel() { stalledCancelled++; },
    }), { headers: { 'Content-Type': 'image/png' } });
    const stalledRes = new MockServerResponse(true, false);
    await assert.rejects(
      () => sendUpstreamImage(stalledRes, stalled, 1, undefined, 25),
      /\u5ba2户端读取图片超时/
    );
    assert.strictEqual(stalledCancelled, 1, '背压超时后应取消上游响应体');

    // 无 Content-Length 的流也必须按实际字节中止，且不写出越界块。
    const overLimit = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(600 * 1024));
        controller.enqueue(new Uint8Array(600 * 1024));
        controller.close();
      },
    }), { headers: { 'Content-Type': 'image/png' } });
    const limitedRes = new MockServerResponse();
    await assert.rejects(
      () => sendUpstreamImage(limitedRes, overLimit, 1),
      (error) => error.code === 413
    );
    assert.strictEqual(limitedRes.chunks.reduce((n, chunk) => n + chunk.length, 0), 600 * 1024);

    // AI 响应即使在取得 reader 前失败，也必须释放其总超时/父 signal 监听器。
    const originalCleanupResponse = features.cleanupResponse;
    let aiCleanups = 0;
    features.cleanupResponse = () => { aiCleanups++; };
    const readerError = new Error('reader unavailable');
    await assert.rejects(
      () => proxyEventStream(new MockServerResponse(), {
        body: { getReader() { throw readerError; } },
      }),
      (error) => error === readerError
    );
    assert.strictEqual(aiCleanups, 1);
    features.cleanupResponse = originalCleanupResponse;

    // 持久用户状态有独立上限，避免异常上游对象长期占据整个会话 LRU。
    assert.deepStrictEqual(sessions.sanitizeUser({ id: 1, name: 'tester' }), { id: 1, name: 'tester' });
    assert.strictEqual(sessions.sanitizeUser({ oversized: 'x'.repeat(300 * 1024) }), null);

    // 启动迁移必须一次性清除所有旧 Session 中递归嵌套的认证资料，同时
    // 保留 AVS Cookie、原 mtime 和损坏文件，且活跃迁移锁会阻止并发扫描。
    const migrationDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jmw-session-migration-test-'));
    try {
      const migrationSid = 'a'.repeat(32);
      const migrationFile = path.join(migrationDir, `${migrationSid}.json`);
      const corruptFile = path.join(migrationDir, `${'b'.repeat(32)}.json`);
      const oldTime = new Date(Date.now() - 3 * 24 * 3600 * 1000);
      fs.writeFileSync(migrationFile, JSON.stringify({
        cookiesByOrigin: { 'https://auth.example': { AVS: 'test-avs-value' } },
        user: {
          uid: '7', s: 'test-user-session', jwttoken: 'test-jwt',
          nested: { access_token: 'test-access-token', display: 'kept' },
        },
        apiHost: 'https://auth.example',
        favoriteFolders: [], favoriteFolderMap: {}, hiddenHistory: [],
      }), { mode: 0o644 });
      fs.utimesSync(migrationFile, oldTime, oldTime);
      fs.writeFileSync(corruptFile, '{not-json', { mode: 0o600 });

      const migration = sessions.migrateSessionFiles(migrationDir);
      assert.deepStrictEqual(
        { scanned: migration.scanned, migrated: migration.migrated, invalid: migration.invalid },
        { scanned: 2, migrated: 1, invalid: 1 },
      );
      const migrated = JSON.parse(fs.readFileSync(migrationFile, 'utf8'));
      assert.strictEqual(migrated.cookiesByOrigin['https://auth.example'].AVS, 'test-avs-value');
      assert.deepStrictEqual(migrated.user, { uid: '7', nested: { display: 'kept' } });
      assert.strictEqual(fs.readFileSync(corruptFile, 'utf8'), '{not-json');
      assert.ok(Math.abs(fs.statSync(migrationFile).mtimeMs - oldTime.getTime()) < 5);
      if (process.platform !== 'win32') {
        assert.strictEqual(fs.statSync(migrationFile).mode & 0o777, 0o600);
      }

      fs.writeFileSync(path.join(migrationDir, '.sanitize.lock'), 'active\n');
      const lockedMigration = sessions.migrateSessionFiles(migrationDir);
      assert.strictEqual(lockedMigration.locked, true);
      assert.strictEqual(lockedMigration.migrated, 0);
    } finally {
      fs.rmSync(migrationDir, { recursive: true, force: true });
    }

    // logout/延迟保存不得复活文件，磁盘会话数有硬上限。
    const jar = sessions.createJar();
    sessions.flushAll();
    const jarFile = path.join(dataDir, 'sessions', `${jar.sid}.json`);
    assert.strictEqual(fs.existsSync(jarFile), true);
    sessions.destroyJar(jar.sid);
    jar.user = { uid: 'late-write' };
    sessions.scheduleSave(jar);
    sessions.flushAll();
    assert.strictEqual(fs.existsSync(jarFile), false);

    // 正在处理请求的 jar 在超过 LRU 上限时仍必须保持同一对象。
    const activeJar = sessions.createJar();
    sessions.retainJar(activeJar);
    const staleJar = sessions.createJar();
    for (let i = 0; i < 2005; i++) sessions.createJar();
    sessions.flushAll();
    assert.strictEqual(sessions.loadJar(activeJar.sid), activeJar, '在用 jar 不得被 LRU 驱逐');
    assert.strictEqual(staleJar.retired, true, '竞态样本必须先经过 LRU 驱逐');

    // 已被驱逐的旧异步引用也不得在 logout 后延迟复活文件。
    sessions.destroyJar(staleJar.sid);
    staleJar.user = { uid: 'evicted-late-write' };
    sessions.scheduleSave(staleJar);
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.strictEqual(
      fs.existsSync(path.join(dataDir, 'sessions', `${staleJar.sid}.json`)),
      false
    );
    sessions.releaseJar(activeJar);
    sessions.destroyJar(activeJar.sid);
    assert.ok(sessionFileCount() <= 2000, `session files: ${sessionFileCount()}`);

    // proxyImage (?u=) 单节点返回 HTML 挑战页（415 mime）或 302 HTTP 降级重定向（400 security）时，
    // 应继续尝试备用图片镜像且不提前锁死负缓存；连续达到阈值才进入负缓存。
    clearImageFailureCache();
    clearImageHostHealth();
    clearImageCache();
    const failoverImgHosts = settings.imageHosts().slice(0, 3);
    assert.ok(failoverImgHosts.length >= 2);
    const originalLookupForImgReg = features.dohLookup;
    features.dohLookup = publicDns;
    try {
      const mimeTargetUrl = `${failoverImgHosts[0]}/media/photos/8801/00001.webp`;
      let mimeAttempts = 0;
      global.fetch = async (input) => {
        mimeAttempts++;
        const u = new URL(String(input));
        if (u.origin === failoverImgHosts[0]) {
          return new Response('<html>waf challenge</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
        }
        return new Response('webp-from-mirror', { status: 200, headers: { 'Content-Type': 'image/webp' } });
      };
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const regPort = server.address().port;
      let regResp = await originalFetch(`http://127.0.0.1:${regPort}/api/img?u=${encodeURIComponent(mimeTargetUrl)}`);
      assert.strictEqual(regResp.status, 200, '单节点 HTML 错误页应换线成功');
      assert.strictEqual(await regResp.text(), 'webp-from-mirror');
      assert.strictEqual(mimeAttempts, 2);
      assert.strictEqual(getImageFailure(imageFailureKey(mimeTargetUrl, '')), null);

      const downgradeUrl = `${failoverImgHosts[0]}/media/photos/8801/00002.webp`;
      global.fetch = async (input) => {
        const u = new URL(String(input));
        if (u.origin === failoverImgHosts[0]) {
          return new Response('', { status: 302, headers: { Location: 'http://insecure.example/00002.webp' } });
        }
        return new Response('webp-after-downgrade-redirect', { status: 200, headers: { 'Content-Type': 'image/webp' } });
      };
      regResp = await originalFetch(`http://127.0.0.1:${regPort}/api/img?u=${encodeURIComponent(downgradeUrl)}`);
      assert.strictEqual(regResp.status, 200, '单节点 302 HTTP 降级重定向应换线成功');
      assert.strictEqual(await regResp.text(), 'webp-after-downgrade-redirect');
      assert.strictEqual(getImageFailure(imageFailureKey(downgradeUrl, '')), null);

      // 首字节之前可以换线（包括 null body/空流/读失败），发过正文后绝不拼接另一路内容。
      const imageHeaders = { 'Content-Type': 'image/webp' };
      for (const [key, body] of [
        ['null', null], ['empty', ''], ['reset', new ReadableStream({ pull(c) { c.error(new Error('broken')); } })],
      ]) {
        clearImageHostHealth();
        const seen = [];
        global.fetch = async (url) => {
          seen.push(new URL(url).origin);
          return new Response(seen.length === 1 ? body : 'complete', { headers: imageHeaders });
        };
        const imageUrl = failoverImgHosts[0] + '/media/photos/8801/' + key + '.webp';
        const result = await originalFetch('http://127.0.0.1:' + regPort + '/api/img?u=' + encodeURIComponent(imageUrl));
        assert.strictEqual(await result.text(), 'complete', key);
        assert.strictEqual(result.status, 200);
        assert.strictEqual(seen.length, 2);
        assert.notStrictEqual(seen[0], seen[1]);
        assert.strictEqual(getImageFailure(imageFailureKey(imageUrl, '')), null);
      }
      clearImageHostHealth();
      let midStreamAttempts = 0;
      global.fetch = async () => {
        midStreamAttempts++;
        return new Response(new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array([1, 2]));
            setTimeout(() => c.error(new Error('stream interrupted')), 30);
          },
        }), { headers: imageHeaders });
      };
      const partialPath = '/media/albums/no-partial-cache.webp';
      await assert.rejects(async () => {
        const partial = await originalFetch('http://127.0.0.1:' + regPort + '/api/img?path=' + encodeURIComponent(partialPath));
        await partial.arrayBuffer();
      });
      assert.strictEqual(midStreamAttempts, 1);
      assert.strictEqual(getImageCache(imageCacheKeyForPath(partialPath)), null);
      clearImageHostHealth();

      // 封面在途 single-flight 应在申请图片并发槽位之前合并：即便该 IP 并发槽位已满，相同封面仍直接复用在途回源。
      clearImageCache();
      let releaseFlightCover;
      const flightCoverGate = new Promise((resolve) => { releaseFlightCover = resolve; });
      let flightUpstreamCount = 0;
      global.fetch = async () => {
        flightUpstreamCount++;
        await flightCoverGate;
        return new Response('coalesced-before-slot', { status: 200, headers: { 'Content-Type': 'image/jpeg' } });
      };
      const flightCoverUrl = `http://127.0.0.1:${regPort}/api/img?path=${encodeURIComponent('/media/albums/pre-slot-flight.jpg')}`;
      const flightFirst = originalFetch(flightCoverUrl);
      for (let i = 0; i < 20 && flightUpstreamCount < 1; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      // 占满 127.0.0.1 剩余的全部单客户端槽位
      const extraSlots = [];
      while (true) {
        const slot = acquireImageRequestSlot('127.0.0.1');
        if (!slot) break;
        extraSlots.push(slot);
      }
      const flightSecond = originalFetch(flightCoverUrl);
      releaseFlightCover();
      const [flightRes1, flightRes2] = await Promise.all([flightFirst, flightSecond]);
      extraSlots.forEach((release) => release());
      assert.strictEqual(flightRes1.status, 200);
      assert.strictEqual(flightRes2.status, 200);
      assert.strictEqual(flightRes2.headers.get('x-jmw-image-cache'), 'HIT');
      assert.strictEqual(await flightRes1.text(), 'coalesced-before-slot');
      assert.strictEqual(await flightRes2.text(), 'coalesced-before-slot');
      assert.strictEqual(flightUpstreamCount, 1);

      // 流中途异常（status=200 但带 error_type）必须被 shouldLogImageRequest 记录且不得计入 ok。
      assert.strictEqual(shouldLogImageRequest({ status: 200, error_type: 'timeout', retry_count: 0, duration_ms: 20 }), true);
    } finally {
      await closeServer();
      global.fetch = originalFetch;
      features.dohLookup = originalLookupForImgReg;
      clearImageFailureCache();
      clearImageHostHealth();
      clearImageCache();
    }

    // 历史遗留的无 user 匿名会话文件在启动脱敏扫描时应剥离上游匿名 AVS/ipm5 Cookie 并保留原 mtime。
    const anonCleanDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jmw-anon-cookie-clean-'));
    try {
      const anonSid = 'c'.repeat(32);
      const anonFile = path.join(anonCleanDir, `${anonSid}.json`);
      const tenDaysAgo = new Date(Date.now() - 10 * 24 * 3600 * 1000);
      fs.writeFileSync(anonFile, JSON.stringify({
        cookiesByOrigin: { 'https://www.cdngwc.net': { AVS: 'anon-sess', ipm5: '1' } },
        user: null, apiHost: '', favoriteFolders: [], favoriteFolderMap: {}, hiddenHistory: [],
      }), { mode: 0o600 });
      fs.utimesSync(anonFile, tenDaysAgo, tenDaysAgo);
      const anonMig = sessions.migrateSessionFiles(anonCleanDir);
      assert.strictEqual(anonMig.migrated, 1);
      const cleanedAnon = JSON.parse(fs.readFileSync(anonFile, 'utf8'));
      assert.deepStrictEqual(cleanedAnon.cookiesByOrigin, {});
      assert.strictEqual(sessions.isEmptyJarData(cleanedAnon), true);
      assert.ok(Math.abs(fs.statSync(anonFile).mtimeMs - tenDaysAgo.getTime()) < 5);
    } finally {
      fs.rmSync(anonCleanDir, { recursive: true, force: true });
    }

    // 空会话分层判定：本地收藏夹、隐藏历史或首选线路必须视作非空用户数据，不得被当作空壳会话优先淘汰。
    assert.strictEqual(sessions.isEmptyJarData({}), true);
    assert.strictEqual(sessions.isEmptyJarData({ favoriteFolders: [{ id: '1', name: '收藏' }] }), false);
    assert.strictEqual(sessions.isEmptyJarData({ hiddenHistory: ['123'] }), false);
    assert.strictEqual(sessions.isEmptyJarData({ apiHost: 'https://auth.example' }), false);

    console.log('backend security/regression all pass');
  } finally {
    global.fetch = originalFetch;
    features.outboundFetch = originalOutboundFetch;
    await closeServer();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
