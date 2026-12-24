'use strict';

const assert = require('node:assert/strict');
const { upstreamRequest, resetApiHostHealth } = require('../lib/jm-api');

const origin = 'https://account.example';
const alternate = 'https://other.example';
const hosts = [origin, alternate];
const ok = () => Response.json({ code: 200, data: { ok: true } });

function fixture(path = '/daily') {
  resetApiHostHealth();
  const jar = { user: { uid: 1 }, apiHost: origin, cookiesByOrigin: { [origin]: { AVS: 'fixture' } } };
  const calls = [];
  let dns = 0;
  const trace = {};
  const request = (respond, opts = {}) => upstreamRequest({
    path, hosts, cookieHosts: hosts, jar, trace, retryUnauthorized: true,
    dnsLookup: async () => { dns++; return [{ address: '93.184.216.34', family: 4 }]; },
    fetchImpl: async (url, init) => {
      calls.push([new URL(url).origin, init.headers.Cookie]);
      return respond(calls.length);
    },
    ...opts,
  });
  return { request, jar, calls, trace, lookups: () => dns };
}

(async () => {
  for (const path of ['/daily', '/favorite']) {
    const f = fixture(path);
    const response = await f.request((n) => n === 1 ? new Response('incomplete') : ok());
    assert.equal(response.data.ok, true);
    assert.deepEqual(f.calls, [[origin, 'AVS=fixture'], [origin, 'AVS=fixture']]);
    assert.equal(f.lookups(), 2, '重试仍须重新验证 DNS');
    assert.equal(f.trace.retry_count, 1);
    assert.equal(f.trace.error_type, '');
  }
  {
    const f = fixture();
    await assert.rejects(f.request(() => new Response('broken')), { code: 502 });
    assert.equal(f.calls.length, 2, '坏响应只补一次');
  }
  for (const [path, method, response, expected] of [
    ['/daily', 'GET', () => new Response('', { status: 403 }), 403],
    ['/favorite', 'GET', () => Response.json({ code: 403, errorMsg: 'no' }), 403],
    ['/favorite', 'GET', () => new Response('', { status: 401 }), 401],
    ['/daily', 'GET', () => new Response('', { status: 502 }), 502],
    ['/daily', 'GET', () => new Response('', { headers: { 'Retry-After': '15' } }), 502],
    ['/favorite', 'POST', () => new Response('broken'), 502],
    ['/daily_chk', 'POST', () => new Response('broken'), 502],
    ['/watch_list', 'GET', () => new Response('broken'), 502],
  ]) {
    const f = fixture(path);
    await assert.rejects(f.request(response, { method }), { code: expected });
    assert.deepEqual(f.calls, [[origin, 'AVS=fixture']], '拒绝、写请求及其他路由不触发补读');
  }
  {
    const f = fixture();
    f.jar.cookiesByOrigin[alternate] = { AVS: 'alternative' };
    assert.equal((await f.request((n) => n === 1 ? new Response('broken') : ok())).data.ok, true);
    assert.deepEqual(f.calls, [[origin, 'AVS=fixture'], [alternate, 'AVS=alternative']]);
  }
  for (const first401 of [true, false]) {
    for (const denied of [() => new Response('', { status: 401 }), () => Response.json({ code: 401 })]) {
      const f = fixture('/favorite');
      f.jar.cookiesByOrigin[alternate] = { AVS: 'alternative' };
      await assert.rejects(f.request((n) => (n === 1) === first401 ? denied() : new Response('', { status: 503 })),
        (error) => error.code === 502 && !error.authFailure, '部分认证线路不可用时不能把 401 当作全部会话失效');
      assert.equal(f.calls.length, 2);
    }
  }
  {
    const f = fixture();
    f.jar.cookiesByOrigin[alternate] = { AVS: 'alternative' };
    await assert.rejects(f.request(() => new Response('', { status: 403 })), { code: 403 });
    assert.equal(f.trace.error_type, 'http_403');
    assert.equal(f.calls.length, 1, '账号数据明确拒绝时不自动重发');
  }
  {
    const f = fixture();
    f.jar.cookiesByOrigin[alternate] = { AVS: 'alternative' };
    await assert.rejects(f.request((n) => n === 1 ? new Response('', { status: 401 }) : Response.json({ code: 401 })),
      { code: 401, authFailure: true });
    assert.equal(f.calls.length, 2);
  }
  {
    const f = fixture();
    const controller = new AbortController();
    await assert.rejects(f.request(() => {
      setTimeout(() => controller.abort(), 20);
      return new Response('broken');
    }, { signal: controller.signal }), { name: 'AbortError' });
    assert.equal(f.calls.length, 1);
  }
  for (const change of [
    (jar) => { jar.user = { uid: 2 }; },
    (jar) => { jar.cookiesByOrigin[origin].AVS = 'replaced'; },
    (jar) => { delete jar.cookiesByOrigin[origin]; },
  ]) {
    const f = fixture();
    await assert.rejects(f.request(() => {
      setTimeout(() => change(f.jar), 25);
      return new Response('broken');
    }), { code: 502 });
    assert.equal(f.calls.length, 1, '账户或凭证发生变化后不得继续原请求');
  }
  console.log('authenticated read recovery checks pass');
})().catch((error) => { console.error(error); process.exitCode = 1; });
