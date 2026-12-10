'use strict';
// Runs only against loopback, generated credentials and a private temporary data directory.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'jmw-feedback-test-'));
  const gate = crypto.randomBytes(24).toString('hex');
  const owner = crypto.randomBytes(24).toString('hex');
  process.env.JMW_DATA_DIR = root;
  process.env.ACCESS_PASSWORD = gate;
  process.env.FEEDBACK_ADMIN_PASSWORD = owner;
  const { FeedbackBoard, adminAllowed } = require('../lib/feedback-board');
  const { server, analytics } = require('../server');
  try {
    assert(!adminAllowed('', '', ''));
    assert(!adminAllowed(gate, gate, gate));
    assert(!adminAllowed('short', gate, 'short'));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port + '/api';
    const raw = (route, opts) => fetch(base + route, opts);
    const post = (route, data, headers = {}) => raw(route, { method: 'POST',
      body: JSON.stringify(data), headers: { 'Content-Type': 'application/json', ...headers } });
    assert.equal((await raw('/feedback')).status, 401);
    const login = await post('/auth', { password: gate });
    assert.equal(login.status, 200);
    const visitor = { Cookie: login.headers.getSetCookie().map(c => c.split(';')[0]).join('; ') };
    const manager = { ...visitor, 'X-Feedback-Admin': owner };
    const get = (route, headers = visitor) => raw(route, { headers });
    assert.equal((await raw('/feedback', { method: 'DELETE', headers: visitor })).status, 405);
    assert.equal((await post('/feedback', { text: 'ignored' }, { ...visitor, Origin: 'https://outside.invalid' })).status, 403);
    const input = { text: '显示有重叠的笔画', category: '问题反馈', context: { chapterId: '123', page: 4 } };
    const first = await post('/feedback', input, visitor);
    assert.equal(first.status, 201);
    assert(!first.headers.getSetCookie().some(v => v.startsWith('jmw_sid=')));
    const item = await first.json();
    assert.equal(item.nickname, '访客'); assert.deepEqual(item.context, input.context);
    const { id } = item;
    assert.equal((await post('/feedback', input, visitor)).status, 409);
    assert.equal((await post('/feedback', { text: '修改权限', reply: '否' }, visitor)).status, 400);
    assert.equal((await get('/feedback?filter=pending')).status, 403);
    assert.equal((await get('/feedback?filter=pending', { ...visitor, 'X-Feedback-Admin': gate })).status, 403);
    assert.equal((await post('/feedback/manage', { id, action: 'hide' }, visitor)).status, 403);
    const list = (filter = 'all', headers = visitor) => get('/feedback?filter=' + filter, headers).then(async r => {
      assert.equal(r.status, 200); assert.equal(r.headers.get('Cache-Control'), 'no-store'); return r.json();
    });
    assert.deepEqual(await list('pending', manager), { page: 1, items: [item], hasMore: false });
    const moderate = (action, args) => post('/feedback/manage', { id, action, ...args }, manager);
    assert.equal((await moderate('reply', { text: '收到，谢谢。' })).status, 200);
    assert.equal((await moderate('reply', { text: '已确认位置。' })).status, 200);
    assert.deepEqual((await list('pending', manager)).items, []);
    const seen = (await list()).items[0];
    assert.equal(seen.reply, '已确认位置。'); assert.equal(seen.resolved, false);
    assert.equal((await moderate('resolve')).status, 200);
    assert.equal((await list()).items[0].resolved, true);
    assert.equal((await moderate('hide')).status, 200);
    assert.equal((await list()).items.length, 0);
    const reopened = new FeedbackBoard(root);
    assert.equal((await reopened.list('1')).items.length, 0);
    const disk = await fs.readFile(reopened.file, 'utf8');
    for (const token of [gate, owner, '127.0.0.1', 'jmw_sid', 'jmw_auth']) assert(!disk.includes(token));
    assert.equal((await post('/feedback', { text: 'a'.repeat(17 * 1024) }, visitor)).status, 413);
    assert.equal((await post('/feedback', { text: '含不允许字段', context: { chapterId: '123', page: 1, title: 'private' } }, visitor)).status, 400);
    assert.equal((await post('/feedback', { text: '最后一条允许' }, visitor)).status, 201);
    assert.equal((await post('/feedback', { text: '已限流' }, visitor)).status, 429);

    const limits = new FeedbackBoard(path.join(root, 'unicode-limits'));
    const pair = '𠮷🙂', full = pair.repeat(500), nick = pair.repeat(12);
    const accepted = await limits.create({ text: full, nickname: nick });
    assert.equal(accepted.text, full); assert.equal(accepted.nickname, nick);
    await limits.manage({ id: accepted.id, action: 'reply', text: full + full });
    assert.equal((await limits.list('1')).items[0].reply, full + full);
    for (const body of [{text: full + '字'}, {text:'test', nickname: nick + '字'}]) {
      assert.throws(() => limits.create(body), /过长/);
    }
    assert.throws(() => limits.manage({ id: accepted.id, action: 'reply', text: full + full + '字' }), /过长/);

    const isolated = path.join(root, 'unit');
    const board = new FeedbackBoard(isolated);
    for (let i = 0; i < 13; i++) await board.create({ text: 'one ' + i });
    await Promise.all(Array.from({ length: 10 }, (_, i) => board.create({ text: 'concurrent ' + i })));
    const page1 = await board.list('1'), page2 = await board.list('2');
    assert.equal(page1.hasMore, true); assert.equal(page1.items.length, 20);
    assert.equal(page2.hasMore, false); assert.equal(page2.items.length, 3);
    assert.equal(new Set([...page1.items, ...page2.items].map(x => x.id)).size, 23);
    await assert.rejects(() => board.list('0'));
    await fs.writeFile(board.file, 'BROKEN FILE');
    const broken = new FeedbackBoard(isolated);
    await assert.rejects(() => broken.create({ text: '不能覆盖损坏的存储' }));
    assert.equal(await fs.readFile(board.file, 'utf8'), 'BROKEN FILE');
    console.log('feedback board: visitor + site gate, owner-only moderation, durable state, bounds, concurrency and rate limits pass');
  } finally {
    await analytics.close();
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
