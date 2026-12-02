'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

function token(type) {
  const payload = Buffer.from(JSON.stringify({
    type, exp: Math.floor(Date.now() / 1000) + 86400, subject: { user_id: 'fixture' },
  })).toString('base64url');
  return `eyJhbGciOiJub25lIn0.${payload}.fixture`;
}

test('词库同步通过实际 HTTP 入口保留逐账号的结构化客户端拒绝', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'toolkit-dictionary-client-rejection-'));
  let upstream;
  let server;
  t.after(async () => {
    const running = [server, upstream].filter(instance => instance?.listening);
    await Promise.all(running.map(instance => new Promise(resolve => instance.close(resolve))));
    fs.rmSync(root, { recursive: true, force: true });
  });
  let scenario;
  const calls = [];
  upstream = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    calls.push(url.pathname);
    req.resume();
    let response;
    if (url.pathname === '/oauth/refresh_access_token' && scenario === 'refresh') {
      response = { code: 20006 };
    } else if (url.pathname === '/user/dictionary/list') {
      if (scenario === 'list' || (scenario === 'page' && url.searchParams.has('offset'))) {
        response = { code: 20006 };
      } else {
        const words = [{ term: scenario === 'delete' ? 'removed' : 'remote', user_dictionary_id: 'fixture-word' }];
        if (scenario === 'success' && calls.includes('/user/dictionary/bulk-import')) {
          words.push({ term: 'local', user_dictionary_id: 'imported-word' });
        }
        response = { data: { words, total_count: scenario === 'page' ? 2 : words.length } };
      }
    } else if (url.pathname === '/user/dictionary/delete' && scenario === 'delete') {
      response = { code: 20006 };
    } else if (url.pathname === '/user/dictionary/bulk-import' && scenario === 'import') {
      response = { code: 20006 };
    } else if (url.pathname === '/user/dictionary/bulk-import' && scenario === 'ordinary') {
      response = { detail: 'Permission denied for this word' };
    } else if (url.pathname === '/user/dictionary/bulk-import' && scenario === 'success') {
      response = { data: { success_count: 1 } };
    } else {
      response = { detail: 'Unexpected request to loopback fixture' };
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(response));
  }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');

  process.env.TYPELESS_DATA_DIR = root;
  process.env.TYPELESS_EXE = path.join(root, 'fixture-executable');
  process.env.TYPELESS_MANAGER_PORT = '17915';
  fs.writeFileSync(process.env.TYPELESS_EXE, 'fixture');
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    api_base: `http://127.0.0.1:${upstream.address().port}`,
    userdata_dir: path.join(root, 'fixture-userdata'),
    device_cache_dir: path.join(root, 'fixture-cache'),
  }));
  const C = require('../lib/common');
  C.typelessClientIssue = () => null;
  const manager = require('../manager');
  const { PORT } = manager;
  server = manager.server;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const request = (method, route) => new Promise((resolve, reject) => {
    const req = http.request(`http://127.0.0.1:${server.address().port}${route}`, {
      method, headers: { Host: `127.0.0.1:${PORT}` },
    }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ code: res.statusCode, body: JSON.parse(body) }));
    });
    req.on('error', reject);
    req.end();
  });

  for (const [mode, upstreamCalls, expected] of [
    ['refresh', ['/oauth/refresh_access_token'], 'unavailable'],
    ['list', ['/user/dictionary/list'], 'unavailable'],
    ['page', ['/user/dictionary/list', '/user/dictionary/list'], 'unavailable'],
    ['delete', ['/user/dictionary/list', '/user/dictionary/delete'], 'unavailable'],
    ['import', ['/user/dictionary/list', '/user/dictionary/bulk-import'], 'unavailable'],
    ['ordinary', ['/user/dictionary/list', '/user/dictionary/bulk-import', '/user/dictionary/list'], 'partial'],
    ['success', ['/user/dictionary/list', '/user/dictionary/bulk-import', '/user/dictionary/list'], 'aligned'],
  ]) {
    scenario = mode;
    calls.length = 0;
    C.writeAccounts([{ user_id: 'fixture', token: mode === 'refresh' ? '' : token('access'), refresh_token: token('refresh') }]);
    C.writeDictionarySyncMeta({});
    C.writeMaster(['import', 'ordinary', 'delete', 'success'].includes(mode) ? ['local'] : []);
    if (mode === 'delete') C.recordDictionaryDeletions(['removed']);

    const run = await request('POST', '/api/dictionary-sync/run');
    assert.equal(run.code, 200, mode);
    assert.equal(run.body.status, mode === 'success' ? 'OK' : 'FAIL', mode);
    assert.equal(run.body.sync_status.state, expected, mode);
    const status = await request('GET', '/api/dictionary-sync/status');
    assert.equal(status.body.data.state, expected, mode);
    assert.deepEqual(calls, upstreamCalls, mode);
    if (mode === 'ordinary') {
      assert.equal(run.body.summary.failed_count, 1);
      assert.equal(run.body.data[0].rounds[0].errors[0], 'Permission denied for this word');
    }
    if (mode === 'success') {
      assert.equal(run.body.summary.aligned_count, 1);
      assert.equal(run.body.data[0].before_count, 1);
      assert.equal(run.body.data[0].after_count, 2);
      assert.equal(run.body.data[0].imported, 1);
    }
  }
});
