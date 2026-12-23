'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const tasks = new Map();
const albums = new Map();
const chapters = new Map();
const images = new Map();
const clone = (value) => value == null ? value : structuredClone(value);
let lockHook = null;
let imageHook = null;
let hasLocks = true;
let requests = 0;
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const turn = () => new Promise((resolve) => setImmediate(resolve));
async function until(predicate, label) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await turn();
  }
  assert.fail(label);
}

// 只替换存储与网络边界；实际 DownloadManager 的恢复、调度、锁内执行、
// 并行 worker 和失败收口逻辑仍完整运行。存储返回克隆以模拟 IndexedDB。
globalThis.__downloadTest = {
  apiRequest: async (route, options) => (await fetch('/api' + route, options)).json(),
  imgSrc: () => '/cover', selectedDataSource: () => 'builtin',
  needsScramble: () => false, decodeFromBlob: async (blob) => ({ blob }),
  supportsOfflineWebLocks: () => hasLocks,
  withOfflineLibraryLock: async (_mode, fn) => fn({}),
  withOfflineTaskAidLock: async (_aid, fn) => fn({}),
  withOfflineTaskAidLockOnly: async (_aid, fn) => fn({}),
  withOfflineAidLockOnly: async (_aid, fn) => fn({}),
  withOfflineAidLock: async (aid, fn) => {
    if (lockHook) await lockHook(aid);
    return fn({});
  },
  listDownloadTasks: async () => [...tasks.values()].map(clone),
  getDownloadTask: async (id) => clone(tasks.get(id)),
  putDownloadTask: async (task) => tasks.set(task.id, clone(task)),
  deleteDownloadTask: async (id) => tasks.delete(id),
  getOfflineAlbum: async (aid) => clone(albums.get(aid)),
  putOfflineAlbum: async (album) => albums.set(album.aid, clone(album)),
  getOfflineChapter: async (aid, id) => clone(chapters.get(`${aid}:${id}`)),
  putOfflineChapter: async (chapter) => chapters.set(`${chapter.aid}:${chapter.photoId}`, clone(chapter)),
  listOfflineChapters: async (aid) => [...chapters.values()].filter((row) => row.aid === aid).map(clone),
  getOfflineImage: async (aid, id, index) => clone(images.get(`${aid}:${id}:${index}`)),
  putOfflineImage: async (image) => {
    if (imageHook) await imageHook(image);
    images.set(`${image.aid}:${image.photoId}:${image.index}`, clone(image));
  },
  listOfflineImages: async (aid, id) => [...images.values()]
    .filter((row) => row.aid === aid && row.photoId === id).map(clone),
  deleteOfflineImage: async (aid, id, index) => images.delete(`${aid}:${id}:${index}`),
  deleteOfflineChapter: async () => {}, deleteOfflineAlbum: async () => {},
  clearOfflineLibrary: async () => {},
};
global.fetch = async (url) => {
  requests++;
  if (url.startsWith('/api/chapter')) return Response.json({ data: {
    images: [0, 1].map((index) => ({ page: index + 1, name: `${index + 1}.jpg`, url: `https://images.test/${index}.jpg` })),
  } });
  if (url.startsWith('/api/img')) return new Response(new Blob(['image'], { type: 'image/jpeg' }));
  throw new Error(`Unexpected request: ${url}`);
};

function queuedTask(id = 'restored') {
  return {
    id, aid: '42', status: 'queued', ownerId: 'closed-tab',
    request: { chapterIds: null, concurrency: 2, cacheCover: false, decode: false,
      album: { id: '42', name: 'Test', series: [{ id: '421', name: 'Chapter' }] } },
    progress: {}, chapters: [], errors: [],
  };
}

(async () => {
  const storage = fs.readFileSync(path.join(__dirname, '../public/js/offline.js'), 'utf8');
  const { putOwnedDownloadTask } = await import('data:text/javascript;base64,' + Buffer.from(storage).toString('base64'));
  globalThis.__downloadTest.putOwnedDownloadTask = putOwnedDownloadTask;
  const file = path.join(__dirname, '../public/js/downloads.js');
  const source = fs.readFileSync(file, 'utf8').replace(
    /import\s*\{([^}]+)\}\s*from\s*'[^']+';/g,
    (_match, bindings) => `const { ${bindings} } = globalThis.__downloadTest;`,
  );
  const { DownloadManager, downloads } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  await downloads.ready;
  const only = process.argv[2];

  if (!only || only === 'restore') {
    tasks.set('restored', queuedTask());
    const manager = new DownloadManager();
    await manager.ready;
    await until(() => tasks.get('restored')?.status === 'completed', '重开页面后 queued 任务应恢复调度，而非永久等待');
    await until(() => manager.runs.size === 0, '恢复下载应释放运行锁');
    assert.equal(images.size, 2);
    tasks.clear(); albums.clear(); chapters.clear(); images.clear();
  }

  if (!only || only === 'stale') {
    const manager = new DownloadManager();
    await manager.ready;
    const before = requests;
    lockHook = async () => {
      const task = [...tasks.values()][0];
      tasks.set(task.id, { ...task, status: 'completed', message: '另一标签已完成' });
    };
    const task = await manager.enqueueAlbum('42', { album: queuedTask().request.album, cacheCover: false });
    await until(() => manager.runs.size === 0, '旧任务应完成锁内状态核对');
    assert.equal(requests, before, '等待 aid 锁时别页已完成的任务不得再请求章节/图片');
    assert.equal((await manager.get(task.id)).status, 'completed');
    lockHook = null;
    tasks.clear(); albums.clear(); chapters.clear(); images.clear();
  }

  if (!only || only === 'removed') {
    const manager = new DownloadManager();
    await manager.ready;
    const before = requests;
    lockHook = async () => tasks.clear();
    const task = await manager.enqueueAlbum('42', { album: queuedTask().request.album, cacheCover: false });
    await until(() => manager.runs.size === 0, '已删除的旧任务应退出');
    assert.equal(requests, before, '等待锁时被删除的任务不得重新开始下载');
    assert.equal(tasks.has(task.id), false, '不得用旧镜像复活被删除的任务');
    assert.equal(await manager.get(task.id), null);
    lockHook = null;
    tasks.clear(); albums.clear(); chapters.clear(); images.clear();
  }

  if (!only || only === 'workers') {
    const manager = new DownloadManager();
    await manager.ready;
    const slowWrite = deferred();
    let secondWorkerStarted = false;
    imageHook = async (image) => {
      if (image.index === 0) {
        await until(() => secondWorkerStarted, '第二个 worker 应已经进入写入');
        const error = new Error('quota exhausted'); error.name = 'QuotaExceededError'; throw error;
      }
      secondWorkerStarted = true;
      await slowWrite.promise;
    };
    const task = await manager.enqueueAlbum('42', { album: queuedTask().request.album, cacheCover: false, concurrency: 2 });
    await until(() => secondWorkerStarted, '并行下载应开始');
    await turn(); await turn();
    const stillRunning = manager.runs.has(task.id);
    // 失败时也先释放测试桩，防止断言失败后留下永久运行的心跳。
    slowWrite.resolve();
    await until(() => manager.runs.size === 0, '全部 worker 停止后才应释放运行锁');
    assert.equal(stillRunning, true, '首个 worker 配额失败时必须等其他写入结束，不能提前释放清理锁');
    assert.equal(tasks.get(task.id).status, 'failed');
    assert.match(tasks.get(task.id).error, /存储空间不足/);
    imageHook = null;
  }
  if (!only || only === 'blob') {
    tasks.clear(); albums.clear(); chapters.clear(); images.clear();
    const manager = new DownloadManager();
    await manager.ready;
    let writes = 0;
    imageHook = async () => {
      writes++;
      throw Object.assign(new Error('此窗口无法保存离线图片'), { name: 'OfflineBlobStorageError' });
    };
    const task = await manager.enqueueAlbum('42', { album: queuedTask().request.album, cacheCover: false, concurrency: 1 });
    await until(() => tasks.get(task.id)?.status === 'failed', '当前环境无法保存图片应终止整个任务');
    await until(() => manager.runs.size === 0, '存储失败也要等 worker 退出');
    assert.equal(writes, 1, '存储不支持 Blob 时不能逐页重复失败');
    assert.match(tasks.get(task.id).message, /无法保存离线图片/);
    imageHook = null;
  }
  if (!only || only === 'fallback') {
    tasks.clear(); albums.clear(); chapters.clear(); images.clear();
    hasLocks = false;
    const originalChannel = globalThis.BroadcastChannel;
    globalThis.window = {};
    try {
      const before = requests;
      for (const outcome of ['downloading', 'completed', 'removed']) {
        const task = queuedTask('waiting-' + outcome);
        const remote = { ...task, ownerId: 'other', status: outcome, progress: { completed: 2 } };
        tasks.clear();
        tasks.set(task.id, task);
        globalThis.BroadcastChannel = class {
          addEventListener(_name, onMessage) { this.deliver = onMessage; }
          postMessage(message) {
            if (message.type !== 'CLAIM_AID') return;
            // 模拟另一页先拿到任务，进度通知在本页仍处于 runs 中时到达。
            if (outcome === 'removed') tasks.delete(task.id);
            else tasks.set(task.id, clone(remote));
            this.deliver({ data: { type: 'CLAIM_BUSY', source: 'other', opId: message.opId, aid: task.aid } });
            this.deliver({ data: { type: 'TASK_UPDATE', source: 'other', task: remote } });
          }
        };
        const waiting = new DownloadManager();
        await waiting.ready;
        try {
          await until(() => waiting.runs.has(task.id), '等待方应尝试认领任务');
          await waiting.runs.get(task.id);
        } finally { waiting.clearing = true; }
        assert.deepStrictEqual(tasks.get(task.id), outcome === 'removed' ? undefined : remote,
          '未认领的一方不应覆盖进度、终态或复活已删除的任务');
        assert.strictEqual((await waiting.get(task.id))?.status, outcome === 'removed' ? undefined : outcome);
      }
      assert.strictEqual(requests, before);
    } finally {
      delete globalThis.window;
      globalThis.BroadcastChannel = originalChannel;
    }

    // 用最小 IDB 事务边界运行真实的比较并写入逻辑，模拟另一页在读取与认领之间先提交。
    let writes = 0;
    globalThis.indexedDB = { open() {
      const request = { result: { transaction(name, mode) {
        assert.strictEqual(name, 'tasks');
        assert.strictEqual(mode, 'readwrite');
        const tx = { objectStore: () => ({
          get(id) {
            const get = {};
            queueMicrotask(() => { get.result = clone(tasks.get(id)); get.onsuccess(); tx.oncomplete(); });
            return get;
          },
          put(value) { writes++; tasks.set(value.id, clone(value)); },
        }) };
        return tx;
      } } };
      queueMicrotask(() => request.onsuccess());
      return request;
    } };
    const persisted = queuedTask('race');
    tasks.set(persisted.id, persisted);
    const first = { ...persisted, status: 'fetching', ownerId: 'tab-a' };
    const second = { ...first, ownerId: 'tab-b' };
    tasks.set(persisted.id, { ...persisted, updatedAt: 25 });
    assert.ok(!(await putOwnedDownloadTask(first, 'tab-a', { claim: true, queuedAt: 24 })).saved,
      '旧版本的排队镜像不能接管新排队记录');
    tasks.set(persisted.id, persisted); // 旧记录可能没有 updatedAt
    assert.ok((await putOwnedDownloadTask(first, 'tab-a', { claim: true })).saved);
    assert.ok(!(await putOwnedDownloadTask(second, 'tab-b', { claim: true })).saved);
    assert.ok(!(await putOwnedDownloadTask(second, 'tab-b')).saved);
    assert.strictEqual(tasks.get(first.id).ownerId, 'tab-a');
    assert.ok((await putOwnedDownloadTask({ ...first, status: 'completed' }, 'tab-a')).saved);
    assert.ok(!(await putOwnedDownloadTask(first, 'tab-a')).saved);
    tasks.delete(first.id);
    assert.ok(!(await putOwnedDownloadTask(first, 'tab-a')).saved);
    assert.strictEqual(writes, 2, '只有首次认领和持有者完成可以写入');
    tasks.set('offline-run', queuedTask('offline-run'));
    const fallback = new DownloadManager();
    await fallback.ready;
    await until(() => tasks.get('offline-run')?.status === 'completed', '无锁浏览器应能完成普通任务');
    await until(() => fallback.runs.size === 0, '无锁任务应释放执行权');
    delete globalThis.indexedDB;
  }
  console.log('download restoration/stale-lock/worker settlement/fallback all pass');
})().catch((error) => { console.error(error); process.exitCode = 1; });
