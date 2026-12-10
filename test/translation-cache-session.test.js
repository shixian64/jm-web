'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const listen = (server) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port));
});
async function close(server) {
  if (!server?.listening) return;
  const done = new Promise((resolve) => server.close(resolve));
  server.closeAllConnections();
  await done;
}

async function run() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jmw-translation-session-'));
  const sha = 'a'.repeat(64);
  const upstreamPaths = [];
  const sidecar = http.createServer((req, res) => {
    upstreamPaths.push(req.url);
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"status":"miss"}');
  });
  let app;
  try {
    process.env.JMW_DATA_DIR = dataDir;
    process.env.ACCESS_PASSWORD = 'local-regression-test-only';
    process.env.TRANSLATION_SERVICE_URL = await listen(sidecar);
    process.env.TRANSLATION_SERVICE_TOKEN = 'local-test';
    const { server, rateLimit } = require('../server');
    app = server;
    const sessions = require('../lib/sessions');
    const count = () => {
      sessions.flushAll();
      return fs.readdirSync(path.join(dataDir, 'sessions')).filter(n => n.endsWith('.json')).length;
    };
    const base = await listen(app);
    const url = base + '/api/translation/cache?sourceSha256=' + sha;
    const denied = await fetch(url);
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get('set-cookie'), null);
    assert.equal(upstreamPaths.length, 0);
    const auth = await fetch(base + '/api/auth', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: process.env.ACCESS_PASSWORD }),
    });
    assert.equal(auth.status, 200);
    const Cookie = auth.headers.get('set-cookie').split(';')[0];
    assert.match(Cookie, /^jmw_auth=/);
    const headers = { Cookie };
    assert.equal(count(), 0);
    const probes = await Promise.all(Array.from({ length: 4 }, () => fetch(url, { headers })));
    for (const r of probes) {
      assert.equal(r.status, 404);
      assert.deepEqual(await r.json(), { status: 'miss' });
    }
    assert.deepEqual(upstreamPaths, Array(4).fill('/v1/cache/' + sha));
    assert.deepEqual({
      sessionCookies: probes.filter(r => r.headers.has('set-cookie')).length, sessionFiles: count(),
    }, { sessionCookies: 0, sessionFiles: 0 });

    // Fill the shared job/cache bucket without issuing hundreds of HTTP requests.
    for (let i = 4; i < 600; i++) assert.ok(rateLimit('translation-job:127.0.0.1', 600, 60000));
    const limited = await fetch(url, { headers });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '1');
    assert.equal(limited.headers.get('set-cookie'), null);
    assert.equal(upstreamPaths.length, 4);
    assert.equal(count(), 0);

    const me = await fetch(base + '/api/me', { headers });
    assert.equal(me.status, 200);
    assert.match(me.headers.get('set-cookie'), /jmw_sid=/);
    assert.equal(count(), 1);
  } finally {
    await close(app);
    await close(sidecar);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

run().then(() => console.log('translation cache session: OK')).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
