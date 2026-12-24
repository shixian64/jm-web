'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

global.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

(async () => {
  const readerPath = path.resolve(__dirname, '..', 'public', 'js', 'reader.js');
  const readerUrl = pathToFileURL(readerPath).href;
  const {
    nearestReaderSlot,
    readerPrefetchOrder,
    filterReaderPrefetchWindow,
    scheduleReaderPrefetch,
    createReaderDecodeQueue,
    backfillReaderImageDimensions,
    readerDecodedRecord,
    readerRawCacheBytes,
    blobByteSize,
    recommendedDecodeConcurrency,
    blobSha256Hex,
    parseSeamRectsHeader,
    seamBandHasInkContrast,
  } = await import(readerUrl);
  const descrambleUrl = pathToFileURL(path.resolve(__dirname, '..', 'public', 'js', 'descramble.js')).href;
  const { validateDecodeDimensions } = await import(descrambleUrl);

  // 不等高页、图片载入后的重排、恰好处于两页中间，都应与旧的全量扫描一致。
  const slots = [{ offsetTop: 0, offsetHeight: 200 }, { offsetTop: 200, offsetHeight: 100 },
    { offsetTop: 300, offsetHeight: 910 }, { offsetTop: 1210, offsetHeight: 20 }];
  assert.strictEqual(nearestReaderSlot([], 0), undefined);
  assert.strictEqual(nearestReaderSlot(slots, 175), slots[0]);
  for (const height of [200, 401]) {
    slots[0].offsetHeight = height;
    for (let i = 1; i < slots.length; i++) slots[i].offsetTop = slots[i - 1].offsetTop + slots[i - 1].offsetHeight;
    for (let center = -25; center < 1600; center += 5) {
      const dist = (s) => Math.abs(s.offsetTop + s.offsetHeight / 2 - center);
      const expected = slots.reduce((a, b) => dist(b) < dist(a) ? b : a);
      assert.strictEqual(nearestReaderSlot(slots, center), expected);
    }
  }
  let layoutReads = 0;
  const longChapter = Array.from({ length: 2000 }, (_, i) => ({
    get offsetTop() { layoutReads++; return i * 800; },
    get offsetHeight() { layoutReads++; return 800; },
  }));
  assert.strictEqual(nearestReaderSlot(longChapter, 1800 * 800 + 400), longChapter[1800]);
  assert.ok(layoutReads <= 30, '长章节定位不能逐页读取布局');

  assert.strictEqual(blobByteSize({ size: 1024 }), 1024);
  assert.strictEqual(blobByteSize({ size: 0 }), 0);
  assert.strictEqual(readerRawCacheBytes({ memoryOptimized: true }), 32 * 1024 * 1024);
  assert.strictEqual(readerRawCacheBytes({ deviceMemory: 1 }), 48 * 1024 * 1024);
  assert.strictEqual(readerRawCacheBytes({ deviceMemory: 8 }), 128 * 1024 * 1024);
  assert.strictEqual(recommendedDecodeConcurrency({ deviceMemory: 0.5 }), 1);
  assert.strictEqual(recommendedDecodeConcurrency({ deviceMemory: 2 }), 2);
  assert.strictEqual(recommendedDecodeConcurrency({ deviceMemory: 8 }), 3);
  assert.strictEqual(recommendedDecodeConcurrency({ memoryOptimized: true, configured: 4 }), 4);
  assert.throws(
    () => validateDecodeDimensions(4000, 10000),
    /图片过大/,
    '超大长条图必须在创建 Canvas 前被拒绝',
  );
  assert.throws(
    () => validateDecodeDimensions(500, 40000),
    /图片过大/,
    '单轴超过浏览器 Canvas 上限的长条图必须被拒绝',
  );
  assert.throws(
    () => validateDecodeDimensions(5000, 5000, { memoryOptimized: true }),
    /图片过大/,
    '内存优化模式应使用更低的解码预算',
  );
  assert.deepStrictEqual(validateDecodeDimensions(1200, 2000), {
    width: 1200,
    height: 2000,
    pixels: 2400000,
    estimatedBytes: 19200000,
  });

  // 半径 2 的窗口只能覆盖 current ± 2，不能再隐式扩大为 n + 2。
  // 顺序对齐客户端：当前页完成后先后续页，再前序页，而不是交替调度。
  assert.deepStrictEqual(readerPrefetchOrder(5, 12, 2), [5, 6, 7, 4, 3]);
  assert.deepStrictEqual(readerPrefetchOrder(0, 12, 2), [0, 1, 2]);
  assert.deepStrictEqual(readerPrefetchOrder(11, 12, 2), [11, 10, 9]);
  assert.deepStrictEqual(readerPrefetchOrder(-1, 12, 2), []);
  // 恢复到中间页时，即使 IntersectionObserver 报告了视口顶部槽位，n=1
  // 也只能调度 [current-1, current, current+1]。
  assert.deepStrictEqual(filterReaderPrefetchWindow([0, 1, 4, 5, 6, 9], 5, 12, 1), [4, 5, 6]);

  // 当前页 Promise 未完成时，任何邻页都不得进入下载/解码队列。
  const current = deferred();
  const calls = [];
  const delivered = [];
  const order = readerPrefetchOrder(5, 12, 2);
  const scheduled = scheduleReaderPrefetch(order, (index) => {
    calls.push(index);
    return index === 5 ? current.promise : Promise.resolve({ index });
  }, (index) => delivered.push(index));
  assert.deepStrictEqual(calls, [5]);
  await Promise.resolve();
  assert.deepStrictEqual(calls, [5]);
  current.resolve({ index: 5 });
  await scheduled;
  assert.deepStrictEqual(calls, [5, 6, 7, 4, 3]);
  await Promise.resolve();
  assert.deepStrictEqual(delivered, [5, 6, 7, 4, 3]);

  // 当前调度失效后，即使迟到的当前页完成，也不能再启动旧窗口的邻页。
  const staleCurrent = deferred();
  const staleCalls = [];
  const discarded = [];
  let active = true;
  const staleTask = scheduleReaderPrefetch([4, 5, 3], (index) => {
    staleCalls.push(index);
    return staleCurrent.promise;
  }, null, () => active, (index) => discarded.push(index));
  active = false;
  staleCurrent.resolve({ index: 4 });
  await staleTask;
  assert.deepStrictEqual(staleCalls, [4]);
  assert.deepStrictEqual(discarded, [4]);

  // 连续跳页：排队中的旧窗口不给 CDN 发请求，已开始的离窗取图马上取消；
  // 旧请求退出前仍占用原来的槽，不靠轮询、突破并发或清空整章解决。
  {
    let visible = 0;
    const queue = createReaderDecodeQueue(() => 1, () => visible);
    const starts = [];
    const old = deferred();
    let oldSignal;
    const first = queue.run(0, async (signal) => {
      starts.push(0);
      oldSignal = signal;
      return old.promise;
    });
    const read = (idx) => queue.run(idx, async () => { starts.push(idx); return idx; });
    const outdated = read(1);
    const ahead = read(4);
    const urgent = read(5);
    visible = 5;
    queue.retain(3, 7);
    assert.strictEqual(oldSignal.aborted, true);
    assert.strictEqual(await outdated, null);
    assert.strictEqual(read(5), urgent, '当前页复用已排队的相同任务');
    assert.deepStrictEqual(starts, [0]);
    old.resolve('late');
    assert.strictEqual(await first, null);
    assert.strictEqual(await urgent, 5);
    assert.strictEqual(await ahead, 4);
    assert.deepStrictEqual(starts, [0, 5, 4]);
  }
  {
    const queue = createReaderDecodeQueue(() => 2, () => 3);
    const old = deferred(), latest = deferred();
    let firstSignal, latestSignal;
    const first = queue.run(3, (s) => { firstSignal = s; return old.promise; });
    queue.retain(1, 5);
    assert.strictEqual(firstSignal.aborted, false, '相邻滚动不能取消仍在窗口内的请求');
    queue.clear();
    assert.strictEqual(firstSignal.aborted, true);
    const second = queue.run(3, (s) => { latestSignal = s; return latest.promise; });
    old.resolve('stale');
    assert.strictEqual(await first, null);
    assert.strictEqual(queue.run(3, () => assert.fail('old completion removed new job')), second);
    assert.strictEqual(latestSignal.aborted, false);
    latest.resolve('latest');
    assert.strictEqual(await second, 'latest');
    await assert.rejects(queue.run(0, () => { throw new Error('decode failed'); }), /decode failed/);
    assert.strictEqual(await queue.run(0, () => 'retried'), 'retried');
  }

  // 原图路径不得为了读取尺寸调用 createImageBitmap 做一次完整预解码。
  const source = fs.readFileSync(readerPath, 'utf8');
  // 跑实际滚动处理器，页内仍需记录偏移和阅读历史，但不应反复作废当前预取任务。
  const scrollStart = source.indexOf('  const pagesScrollHandler = ');
  const scrollEnd = source.indexOf("  pages.addEventListener('scroll', pagesScrollHandler", scrollStart);
  assert.ok(scrollStart >= 0 && scrollEnd > scrollStart);
  const pages = { scrollTop: 0, scrollHeight: 1600000, clientHeight: 400 };
  const stateForScroll = { mode: 'scroll', cur: 0 };
  const prefetches = [];
  let frame, saves = 0;
  const onScroll = require('node:vm').runInNewContext(source.slice(scrollStart, scrollEnd) + 'pagesScrollHandler', {
    state: stateForScroll, pages, scrollSlots: longChapter.map((s, idx) => ({
      dataset: { idx: String(idx) }, offsetTop: s.offsetTop, offsetHeight: s.offsetHeight,
    })),
    nearestReaderSlot, scrollRaf: 0, requestAnimationFrame(fn) { frame = fn; return 1; },
    setProgress() {}, updateIndicator() {}, saveHistory() { saves++; },
    prefetchAround(idx) { prefetches.push(idx); },
  });
  for (const top of [10, 20, 30, 800, 900, 1200000, 1200040, 0]) {
    pages.scrollTop = top;
    onScroll();
    frame();
  }
  assert.deepStrictEqual(prefetches, [1, 1500, 0]);
  assert.strictEqual(saves, 8);
  assert.strictEqual(stateForScroll.pageOffset, 0.25);
  const decodeStart = source.indexOf('async function doDecode');
  const decodeEnd = source.indexOf('\n  function decodeConcurrency', decodeStart);
  assert.ok(decodeStart >= 0 && decodeEnd > decodeStart);
  assert.ok(!source.slice(decodeStart, decodeEnd).includes('createImageBitmap'));
  const rawStart = source.indexOf('const url = URL.createObjectURL(blob);', decodeStart);
  const rawEnd = source.indexOf('return rec;', rawStart);
  assert.ok(rawStart >= 0 && rawEnd > rawStart);
  // 原图路径只允许“读取”已验证尺寸用于保留（行为由下方 readerDecodedRecord
  // 用例锁定）；出现写入、删除或清空 dims 即回归。
  const rawSource = source.slice(rawStart, rawEnd);
  assert.ok(
    rawSource.includes('state.dims.get(idx)'),
    '原图路径必须读取已验证尺寸并传给 readerDecodedRecord（丢失该读取即回归）',
  );
  assert.ok(
    !/state\.dims\.(?:set|delete|clear)\s*\(/.test(rawSource),
    '原图路径不得写入或清除已验证尺寸',
  );

  // 行为验证：重建解码记录必须保留缓存的已验证尺寸（LRU 重用不丢宽高）。
  assert.deepStrictEqual(
    readerDecodedRecord({ url: 'blob:raw-1', generation: 7, sourceVersion: 2, dims: { width: 1440, height: 2160 } }),
    { url: 'blob:raw-1', generation: 7, sourceVersion: 2, width: 1440, height: 2160 },
    'raws LRU 重用时必须保留早先回填的尺寸',
  );
  // 没有已验证尺寸时不伪造——undefined 等待挂载后的 onload 回填。
  assert.deepStrictEqual(
    readerDecodedRecord({ url: 'blob:raw-2', generation: 7, sourceVersion: 2, dims: undefined }),
    { url: 'blob:raw-2', generation: 7, sourceVersion: 2, width: undefined, height: undefined },
    '缺少已验证尺寸时不得伪造宽高',
  );
  assert.deepStrictEqual(
    readerDecodedRecord({ url: 'blob:raw-3', generation: 1, sourceVersion: 1, dims: null }),
    { url: 'blob:raw-3', generation: 1, sourceVersion: 1, width: undefined, height: undefined },
    'dims 缺失（null）与 undefined 同样不得伪造宽高',
  );
  // 端到端口径：onload 回填写入 state.dims 后，重建记录能读到同一尺寸。
  {
    const dims = new Map();
    const record = { url: 'blob:page-9', generation: 3, sourceVersion: 1 };
    const state = { destroyed: false, decoded: new Map([[9, record]]), dims };
    const slot = { isConnected: true, dataset: { idx: '9', objectUrl: record.url } };
    const image = { naturalWidth: 800, naturalHeight: 600 };
    assert.strictEqual(backfillReaderImageDimensions({
      image, slot, index: 9, record, state, generation: 3, sourceVersion: 1,
    }), true);
    const rebuilt = readerDecodedRecord({
      url: 'blob:page-9', generation: 3, sourceVersion: 1, dims: dims.get(9),
    });
    assert.deepStrictEqual(rebuilt, { url: 'blob:page-9', generation: 3, sourceVersion: 1, width: 800, height: 600 });
  }

  const prefetchStart = source.indexOf('function prefetchAround(idx)');
  const prefetchEnd = source.indexOf('\n  function placeholderFor', prefetchStart);
  const prefetchSource = source.slice(prefetchStart, prefetchEnd);
  assert.ok(prefetchStart >= 0 && prefetchEnd > prefetchStart);
  assert.match(prefetchSource, /if \(k < start \|\| k > end\) evictDecoded\(k, v\)/);
  assert.ok(!prefetchSource.includes('start - 4'));
  assert.ok(!prefetchSource.includes('end + 4'));

  // 尺寸只由仍属于当前槽位、当前代次的最终 <img> onload 安全回填。
  const record = { url: 'blob:page-3', generation: 7, sourceVersion: 2 };
  const state = {
    destroyed: false,
    decoded: new Map([[3, record]]),
    dims: new Map(),
  };
  const slot = {
    isConnected: true,
    dataset: { idx: '3', objectUrl: record.url },
  };
  const image = { naturalWidth: 1440, naturalHeight: 2160 };
  assert.strictEqual(backfillReaderImageDimensions({
    image, slot, index: 3, record, state, generation: 7, sourceVersion: 2,
  }), true);
  assert.deepStrictEqual(state.dims.get(3), { width: 1440, height: 2160 });
  assert.strictEqual(record.width, 1440);
  assert.strictEqual(record.height, 2160);

  const staleRecord = { url: 'blob:stale', generation: 6, sourceVersion: 2 };
  assert.strictEqual(backfillReaderImageDimensions({
    image,
    slot: { isConnected: true, dataset: { idx: '3', objectUrl: staleRecord.url } },
    index: 3,
    record: staleRecord,
    state,
    generation: 7,
    sourceVersion: 2,
  }), false);
  assert.strictEqual(staleRecord.width, undefined);

  const replacedSlot = { isConnected: true, dataset: { idx: '4', objectUrl: record.url } };
  assert.strictEqual(backfillReaderImageDimensions({
    image, slot: replacedSlot, index: 3, record, state, generation: 7, sourceVersion: 2,
  }), false);

  const invalidImage = { naturalWidth: 0, naturalHeight: 0 };
  assert.strictEqual(backfillReaderImageDimensions({
    image: invalidImage, slot, index: 3, record, state, generation: 7, sourceVersion: 2,
  }), false);

  // doDecode 不得在返回首屏 rec 前同步 await 翻译请求，确保解扰后 0ms 上屏并立即归还解码槽位。
  const decodeBody = source.slice(decodeStart, decodeEnd);
  assert.ok(!/await\s+translatePageBlob/.test(decodeBody) && !/await\s+requestTranslationWithCacheProbe/.test(decodeBody),
    'doDecode 不得同步阻塞等待翻译网络请求');

  // SHA-256 零上传缓存摘要、跨切片接缝框解析与空白接缝快速跳过判定。
  const sampleBlob = new Blob([Buffer.from('jm-web-v6-cache-probe')], { type: 'image/webp' });
  const digest = await blobSha256Hex(sampleBlob);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.deepStrictEqual(
    parseSeamRectsHeader('76,66,328,116;-5,10,900,220;bad', 720, 192),
    [{ x0: 76, y0: 66, x1: 328, y1: 116 }, { x0: 0, y0: 10, x1: 720, y1: 192 }],
  );
  const blankSeam = new Uint8ClampedArray(64 * 8 * 4).fill(255);
  assert.strictEqual(seamBandHasInkContrast(blankSeam, 64, 8), false);
  const inkedSeam = new Uint8ClampedArray(64 * 8 * 4).fill(255);
  for (let x = 12; x < 36; x++) {
    const off = (4 * 64 + x) * 4;
    inkedSeam[off] = 18;
    inkedSeam[off + 1] = 18;
    inkedSeam[off + 2] = 18;
  }
  assert.strictEqual(seamBandHasInkContrast(inkedSeam, 64, 8), true);

  console.log('reader performance all pass');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
