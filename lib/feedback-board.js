'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { ApiError } = require('./jm-api');

const PAGE = 20, MAX_ITEMS = 1500, MAX_BYTES = 12 * 1024 * 1024;
const categories = new Set(['问题反馈', '功能建议', '其他']);
const busy = () => new ApiError('留言板暂时繁忙，请稍后重试', 503, { expose: true });
function fields(value, keys) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).some(k => !keys.includes(k))) {
    throw new ApiError('留言参数不正确', 400);
  }
}
function clean(value, max, empty = false) {
  if (typeof value !== 'string') throw new ApiError('请填写文本', 400);
  const s = value.replace(/\r\n?/g, '\n').trim();
  // Plain text only. Disallow invisible direction overrides and most controls.
  if ((!s && !empty) || [...s].length > max || /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(s)) {
    throw new ApiError('文本为空、过长或含无效字符', 400);
  }
  return s;
}
function validContext(ctx) {
  return !Array.isArray(ctx) && ctx !== null && typeof ctx === 'object' &&
    Object.keys(ctx).length === 2 && typeof ctx.chapterId === 'string' && /^[1-9]\d{0,11}$/.test(ctx.chapterId) &&
    Number.isSafeInteger(ctx.page) && ctx.page >= 1 && ctx.page <= 10000;
}
function isStoredItem(x) {
  return x && typeof x.id === 'string' && /^[0-9a-f-]{36}$/.test(x.id) &&
    typeof x.createdAt === 'string' && Number.isFinite(Date.parse(x.createdAt)) &&
    typeof x.nickname === 'string' && typeof x.text === 'string' && typeof x.reply === 'string' &&
    typeof x.resolved === 'boolean' && typeof x.hidden === 'boolean' && categories.has(x.category) &&
    (x.context === null || validContext(x.context));
}
function publicItem({ id, createdAt, category, nickname, text, context, reply, resolved }) {
  return { id, createdAt, category, nickname, text,
    context: context && { chapterId: context.chapterId, page: context.page }, reply, resolved };
}
function ownerPasswordValid(configured, accessPassword) {
  return typeof configured === 'string' && /^[\x21-\x7e]{16,256}$/.test(configured) && configured !== accessPassword;
}
function adminAllowed(configured, accessPassword, supplied) {
  if (!ownerPasswordValid(configured, accessPassword) || typeof supplied !== 'string' || supplied.length > 256) return false;
  const digest = v => crypto.createHash('sha256').update(v).digest();
  return crypto.timingSafeEqual(digest(configured), digest(supplied));
}

class FeedbackBoard {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'feedback-board.json');
    this.rows = null;
    this.loading = null;
    this.queue = Promise.resolve();
    this.writers = 0;
  }
  async load() {
    if (this.rows) return this.rows;
    if (!this.loading) this.loading = this.readFile().then(rows => (this.rows = rows)).finally(() => { this.loading = null; });
    return this.loading;
  }
  async readFile() {
    let handle;
    try {
      handle = await fs.open(this.file, 'r');
      if ((await handle.stat()).size > MAX_BYTES) throw new Error('Invalid feedback store size');
      const db = JSON.parse(await handle.readFile('utf8'));
      if (db.version !== 1 || !Array.isArray(db.items) || db.items.length > MAX_ITEMS ||
          !db.items.every(isStoredItem)) {
        throw new Error('Invalid feedback store format');
      }
      return db.items;
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      // Do not overwrite an unreadable store or return parse excerpts to visitors.
      throw busy();
    } finally { if (handle) await handle.close(); }
  }
  write(transform) {
    if (this.writers >= 16) throw busy();
    this.writers++;
    const task = this.queue.then(async () => {
      const current = await this.load();
      const { rows, result } = transform(current);
      const payload = JSON.stringify({ version: 1, items: rows });
      if (Buffer.byteLength(payload) > MAX_BYTES) throw busy();
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.' + crypto.randomUUID() + '.tmp';
      try {
        await fs.writeFile(tmp, payload, { flag: 'wx', mode: 0o600, flush: true });
        await fs.rename(tmp, this.file);
      } finally { await fs.unlink(tmp).catch(() => {}); }
      this.rows = rows; // Publish only after the replacement is on disk.
      return result;
    }).finally(() => { this.writers--; });
    this.queue = task.catch(() => {});
    return task;
  }
  async list(rawPage, filter = 'all') {
    if (!['all', 'pending'].includes(filter) || !/^[1-9]\d{0,5}$/.test(rawPage)) throw new ApiError('筛选或页码不正确', 400);
    const rows = (await this.load()).filter(x => !x.hidden && (filter !== 'pending' || (!x.reply && !x.resolved)));
    const page = Math.min(Number(rawPage), Math.max(1, Math.ceil(rows.length / PAGE)));
    return { items: rows.slice((page - 1) * PAGE, page * PAGE).map(publicItem), page, hasMore: rows.length > page * PAGE };
  }
  create(body) {
    fields(body, ['category', 'nickname', 'text', 'context']);
    const category = body.category === undefined ? '其他' : body.category;
    if (!categories.has(category)) throw new ApiError('请选择有效分类', 400);
    const nickname = clean(body.nickname ?? '', 24, true) || '访客';
    const text = clean(body.text, 1000);
    let context = null;
    if (body.context != null) {
      fields(body.context, ['chapterId', 'page']);
      const { chapterId, page } = body.context;
      if (!validContext(body.context)) throw new ApiError('章节或页码无效', 400);
      context = { chapterId, page };
    }
    return this.write(current => {
      const now = Date.now();
      if (current.some(x => now - Date.parse(x.createdAt) < 120000 && x.text === text &&
          x.context?.chapterId === context?.chapterId && x.context?.page === context?.page)) {
        throw new ApiError('相同留言已收到，请勿重复提交', 409);
      }
      // Capacity never silently evicts a visible message. Hidden messages can be reclaimed.
      let keep = current;
      if (keep.length >= MAX_ITEMS) {
        const idx = keep.findLastIndex(x => x.hidden);
        if (idx < 0) throw busy();
        keep = keep.filter((_, i) => i !== idx);
      }
      const item = { id: crypto.randomUUID(), createdAt: new Date(now).toISOString(), category, nickname, text, context,
        reply: '', resolved: false, hidden: false };
      return { rows: [item, ...keep], result: publicItem(item) };
    });
  }
  manage(body) {
    fields(body, ['id', 'action', 'text']);
    if (typeof body.id !== 'string' || !/^[0-9a-f-]{36}$/.test(body.id) ||
        !['reply', 'resolve', 'hide'].includes(body.action)) throw new ApiError('管理参数不正确', 400);
    const patch = body.action === 'reply' ? { reply: clean(body.text, 2000) }
      : body.action === 'resolve' ? { resolved: true } : { hidden: true };
    return this.write(current => {
      const index = current.findIndex(x => x.id === body.id && !x.hidden);
      if (index < 0) throw new ApiError('留言不存在', 404);
      const rows = current.slice();
      rows[index] = { ...current[index], ...patch };
      return { rows, result: { ok: true } };
    });
  }
}

module.exports = { FeedbackBoard, adminAllowed, ownerPasswordValid };
