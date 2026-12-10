import { apiRequest } from './api.js';
import { icon } from './icons.js';
import { h, toast, limitTextCodePoints } from './ui.js';

const categories = ['问题反馈', '功能建议', '其他'];
const stamp = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const button = (label, cls, handler, symbol) => h('button', {
  type: 'button', class: cls, onclick: handler,
}, symbol ? icon(symbol, 16) : null, label);
const note = () => h('p', { class: 'fb-error', role: 'alert' });
const safeError = (err) => {
  if (err?.needAuth) return '请先验证站点访问口令。';
  if (err?.status === 403) return '站长验证未通过，请检查管理口令。';
  if (err?.status === 429) return '操作太频繁了，稍等片刻再试。';
  if (err?.status === 409) return '这条留言已提交或状态已更新，请刷新列表确认。';
  if (err?.status === 503) return '服务暂不可用，请稍后再试。';
  if (err?.status === 400 || err?.status === 422) return String(err.message || '请检查填写的内容。').slice(0, 120);
  return '请求未完成，请检查网络后重试。';
};

export function feedbackView(root, params, ctx) {
  let secret = '', filter = 'all', generation = 0, busyWrite = false;
  let current = 1, hasMore = false, disposed = false;
  const active = () => !disposed && !ctx.signal.aborted && ctx.isActive();
  const req = (path, body, password) => apiRequest(path, {
    signal: ctx.signal, cache: 'no-store', redirect: 'error',
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(password ? { 'X-Feedback-Admin': password } : {}) },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  });
  const listPath = (n, f) => '/feedback?page=' + n + '&filter=' + f;
  const errorText = (el, err) => { if (active()) el.textContent = safeError(err); };

  // The send form is opt-in. It never takes focus on page load or exposes reading history.
  const nickname = h('input', { class: 'input', placeholder: '留空则显示为访客', autocomplete: 'off' });
  const category = h('select', { class: 'input', 'aria-label': '反馈类型' }, categories.map(c => h('option', { value: c }, c)));
  category.value = '其他';
  const optionsLabel = h('summary', {}, '昵称与分类（选填）');
  const options = h('details', { class: 'fb-options' }, optionsLabel,
    h('div', { class: 'fb-fields' },
      h('label', {}, '昵称', nickname),
      h('label', {}, '反馈类型', category)));
  function updateOptionsLabel() {
    if (!nickname.validity.valid) { optionsLabel.textContent = '昵称过长 · 最多 24 个字符'; return; }
    optionsLabel.textContent = nickname.value.trim() || category.value !== '其他'
      ? '昵称与分类 · ' + (nickname.value.trim() || '访客') + ' / ' + category.value
      : '昵称与分类（选填）';
  }
  limitTextCodePoints(nickname, 24);
  nickname.addEventListener('invalid', () => { options.open = true; });
  nickname.addEventListener('input', updateOptionsLabel);
  category.addEventListener('change', updateOptionsLabel);
  const text = h('textarea', { class: 'input', rows: 4, required: true,
    placeholder: '遇到了什么问题，或者希望我们改进什么？', id: 'fb-message' });
  const count = h('span', { class: 'fb-count' }, '0 / 1000');
  const syncCount = limitTextCodePoints(text, 1000, count);
  const postError = note();
  const send = h('button', { class: 'btn primary', type: 'submit' }, '公开发表');
  const compose = h('form', { class: 'fb-panel fb-compose', id: 'fb-compose', hidden: true },
    h('div', { class: 'fb-section-cap' }, h('h2', null, '写留言'),
      button('收起', 'fb-link', () => toggleCompose(false))),
    h('div', { class: 'fb-label-row' }, h('label', { for: 'fb-message' }, '留言内容'), count),
    text, options, postError,
    h('div', { class: 'fb-actions' }, h('p', { class: 'fb-help' }, '留言和回复均公开，请勿填写账号、口令或联系方式。'), send));
  const write = button('写留言', 'btn primary fb-write', () => toggleCompose(compose.hidden), 'edit-3');
  write.setAttribute('aria-controls', 'fb-compose');
  write.setAttribute('aria-expanded', 'false');
  function toggleCompose(open) {
    compose.hidden = !open;
    write.setAttribute('aria-expanded', String(open));
    if (open) { text.focus({ preventScroll: true }); compose.scrollIntoView({ block: 'nearest' }); }
    else write.focus({ preventScroll: true });
  }
  compose.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing && !send.disabled) {
      event.preventDefault();
      toggleCompose(false);
    }
  });
  compose.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (send.disabled || !text.value.trim()) { if (!text.value.trim()) postError.textContent = '请先写下留言内容。'; return; }
    postError.textContent = ''; send.disabled = nickname.disabled = category.disabled = text.disabled = true;
    try {
      await req('/feedback', { category: category.value, nickname: nickname.value.trim(), text: text.value.trim() });
      if (!active()) return;
      text.value = ''; syncCount(); toggleCompose(false); toast('留言已发表');
      await load(1, 'all');
    } catch (err) { errorText(postError, err); }
    finally { send.disabled = nickname.disabled = category.disabled = text.disabled = false; }
  });

  // One owner credential per mounted view. Never put it in a URL, storage, or a public GET.
  const pass = h('input', { class: 'input', type: 'password', autocomplete: 'off', maxlength: 256,
    required: true, 'aria-label': '站长管理口令', placeholder: '站长管理口令', dataset: { clipboardPrivate: 'true' } });
  const authError = note();
  const login = h('button', { type: 'submit', class: 'btn' }, '进入管理');
  const auth = h('form', { class: 'fb-auth', id: 'fb-auth', hidden: true },
    h('p', { class: 'fb-help' }, '仅站长需要验证，访客留言无需登录。'),
    h('div', { class: 'fb-auth-row' }, pass, login), authError);
  const manageToggle = button('站长管理', 'fb-link fb-admin', () => {
    if (secret) {
      secret = ''; pass.value = ''; auth.hidden = true; authError.textContent = '';
      manageToggle.textContent = '站长管理'; manageToggle.setAttribute('aria-expanded', 'false');
      load(1, 'all');
    } else {
      auth.hidden = !auth.hidden;
      manageToggle.setAttribute('aria-expanded', String(!auth.hidden));
      if (auth.hidden) { pass.value = ''; authError.textContent = ''; }
    }
  }, 'lock');
  manageToggle.setAttribute('aria-controls', 'fb-auth');
  manageToggle.setAttribute('aria-expanded', 'false');
  auth.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (login.disabled || !pass.value) return;
    const candidate = pass.value; pass.value = ''; authError.textContent = ''; login.disabled = true; manageToggle.disabled = true;
    try {
      const data = await req(listPath(1, 'pending'), null, candidate);
      if (!active()) return;
      validate(data); generation++;
      secret = candidate; filter = 'pending'; auth.hidden = true;
      manageToggle.textContent = '退出管理'; manageToggle.setAttribute('aria-expanded', 'false');
      show(data);
    } catch (err) { errorText(authError, err); }
    finally { login.disabled = false; manageToggle.disabled = false; }
  });

  const segment = h('div', { class: 'fb-segment', 'aria-label': '留言筛选' });
  const list = h('div', { class: 'fb-list', 'aria-label': '留言列表' });
  const pager = h('nav', { class: 'fb-pager', 'aria-label': '留言分页' });
  const caption = h('span', { class: 'fb-sort' }, '最新在前');
  const title = h('h2', { id: 'fb-list-title' }, '公开留言');
  const section = h('section', { class: 'fb-feed', 'aria-labelledby': 'fb-list-title' },
    h('div', { class: 'fb-feed-head' }, title, caption, segment), list, pager);
  const page = h('div', { class: 'page fb-page' },
    h('nav', { class: 'fb-crumb', 'aria-label': '返回导航' }, h('a', { class: 'subpage-back', href: '#/user' }, icon('chevron-left', 16), h('span', null, '个人中心'))),
    h('header', { class: 'fb-heading' },
      h('div', { class: 'fb-heading-copy' },
        h('h1', null, icon('message-square', 16), '反馈留言板'),
        h('p', {}, '不用登录 JM 账号，站长在这里回复。')),
      write),
    compose, section, h('footer', { class: 'fb-footer' },
      h('span', {}, '留言公开可见'), manageToggle), auth);
  root.append(page);

  function card(item) {
    const date = new Date(item.createdAt);
    const categoryName = categories.includes(item.category) ? item.category : '其他';
    const response = h('div', { class: 'fb-reply' },
      h('span', { class: 'fb-reply-label' }, icon('message-square', 14), '站长回复'),
      h('p', {}, item.reply || ''));
    const status = item.resolved ? h('span', { class: 'fb-status' }, icon('check', 13), '已解决') : null;
    const block = h('article', { class: 'fb-panel fb-entry' },
      h('header', { class: 'fb-entry-head' },
        h('span', { class: 'fb-avatar' }, icon('user', 16)), h('strong', {}, String(item.nickname || '访客')),
        Number.isFinite(date.getTime()) ? h('time', { datetime: date.toISOString() }, stamp.format(date)) : null),
      h('div', { class: 'fb-tags' }, h('span', { class: 'fb-tag', dataset: { kind: categoryName } }, categoryName),
        status, item.context ? h('span', { class: 'fb-context' }, '章节 ' + item.context.chapterId + ' · 第 ' + item.context.page + ' 页') : null),
      h('p', { class: 'fb-body' }, item.text), item.reply ? response : null);
    if (secret) {
      const tools = h('div', { class: 'fb-tools' }); const editor = h('div');
      const report = note();
      async function mutate(action, body, control) {
        if (busyWrite || !secret) return;
        busyWrite = true; control.disabled = true; report.textContent = '';
        try {
          await req('/feedback/manage', { id: item.id, action, ...body }, secret);
          if (active()) { toast(action === 'hide' ? '留言已隐藏' : '已保存'); await load(current, filter); }
        } catch (err) { errorText(report, err); }
        finally { busyWrite = false; control.disabled = false; }
      }
      const edit = button(item.reply ? '编辑回复' : '写回复', 'fb-link', () => {
        const input = h('textarea', { class: 'input', rows: 3, required: true, 'aria-label': '站长公开回复' });
        input.value = item.reply || '';
        limitTextCodePoints(input, 2000);
        const save = h('button', { class: 'btn sm primary', type: 'submit' }, '保存回复');
        editor.replaceChildren(h('form', { class: 'fb-editor', onsubmit: e => {
          e.preventDefault();
          if (input.value.trim()) mutate('reply', { text: input.value.trim() }, save);
          else report.textContent = '回复不能为空。';
        } }, input, h('div', { class: 'fb-tool-row' }, button('取消', 'btn sm', () => editor.replaceChildren()), save)));
      }, 'edit-3');
      const resolve = button('标记已解决', 'fb-link', e => mutate('resolve', {}, e.currentTarget), 'check');
      const hide = button('隐藏', 'fb-link', () => {
        const ok = button('确认隐藏', 'btn sm danger', e => mutate('hide', {}, e.currentTarget));
        editor.replaceChildren(h('div', { class: 'fb-editor' }, h('p', {}, '隐藏后，读者将看不到这条留言及其回复。'),
          h('div', { class: 'fb-tool-row' }, button('取消', 'btn sm', () => editor.replaceChildren()), ok)));
      }, 'eye');
      tools.append(edit); if (!item.resolved) tools.append(resolve); tools.append(hide);
      block.append(tools, editor, report);
    }
    return block;
  }

  function tabs() {
    segment.replaceChildren();
    caption.hidden = !!secret; segment.hidden = !secret;
    if (!secret) return;
    for (const [key, label] of [['all', '全部'], ['pending', '待回复']]) {
      const btn = button(label, 'fb-tab', () => load(1, key));
      btn.setAttribute('aria-pressed', String(key === filter)); segment.append(btn);
    }
  }
  function validate(data) {
    if (!data || !Array.isArray(data.items) || !Number.isInteger(data.page) || data.page < 1) throw new Error('invalid list');
  }
  function show(data) {
    current = data.page; hasMore = !!data.hasMore; tabs(); pager.replaceChildren();
    list.setAttribute('aria-busy', 'false');
    list.replaceChildren(...data.items.map(card));
    if (!data.items.length) {
      list.append(h('div', { class: 'fb-panel fb-empty' },
        h('span', { class: 'fb-empty-icon' }, icon(filter === 'pending' ? 'check' : 'inbox', 27)),
        h('h3', {}, filter === 'pending' ? '暂时没有待回复留言' : current === 1 ? '这里还没有留言' : '这一页暂无留言'),
        h('p', {}, filter === 'pending' ? '新留言会出现在这里。' : current === 1 ? '第一条读者来信，留给你来写。' : '返回上一页看看。')));
    }
    if (current > 1 || hasMore) {
      const prev = button('上一页', 'btn sm', () => load(current - 1, filter));
      const next = button('下一页', 'btn sm', () => load(current + 1, filter));
      prev.disabled = current < 2; next.disabled = !hasMore;
      pager.append(prev, h('span', {}, '第 ' + current + ' 页'), next);
    }
  }
  async function load(n, f) {
    const request = ++generation;
    filter = f; tabs(); pager.replaceChildren();
    list.setAttribute('aria-busy', 'true');
    list.replaceChildren(h('p', { class: 'fb-panel fb-loading', role: 'status' }, '正在读取留言…'));
    try {
      const data = await req(listPath(n, f), null, f === 'pending' ? secret : '');
      if (!active() || request !== generation) return;
      validate(data); show(data);
    } catch (err) {
      if (!active() || request !== generation) return;
      list.setAttribute('aria-busy', 'false');
      list.replaceChildren(h('div', { class: 'fb-panel fb-empty' }, h('h3', {}, '未能读取留言'), h('p', {}, safeError(err)),
        button('重新加载', 'btn sm', () => load(n, f), 'refresh-cw')));
    }
  }
  load(1, 'all');
  return () => { disposed = true; generation++; secret = ''; pass.value = ''; page.remove(); };
}
