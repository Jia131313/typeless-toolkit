'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { localizedContext } = require('./helpers/i18n');

const html = fs.readFileSync(path.join(__dirname, '..', 'manager.html'), 'utf8');
const functions = ['renderDict', 'refreshDict', 'exportDict'].map(name => {
  const match = html.match(new RegExp(`(?:async )?function ${name}\\(\\)\\s*\\{[\\s\\S]*?\\n\\}`));
  assert.ok(match, `missing ${name}`);
  return match[0];
});

function harness(overrides = {}) {
  const elements = { wordList: {}, dictSearch: { value: '' } };
  const context = vm.createContext(localizedContext({
    document: { getElementById: id => elements[id] },
    esc: String,
    ...overrides,
  }));
  vm.runInContext(`let curDetail = { user_id: 'account-a' }, curWords = null, dictionaryRequestId = 0;
    ${functions.join('\n')}`, context);
  return { context, elements };
}

test('dictionary refresh keeps the error visible until a successful load', async () => {
  const responses = [
    { status: 'OK', data: { words: [{ term: 'old word' }] } },
    { status: 'FAIL', msg: '客户端校验不可用' },
    { status: 'OK', data: { words: [] } },
  ];
  const { context, elements } = harness({ api: async () => responses.shift() });
  await context.refreshDict();
  assert.match(elements.wordList.innerHTML, /old word/);

  await context.refreshDict();
  assert.equal(elements.dictSearch.disabled, true);
  elements.dictSearch.value = 'old';
  context.renderDict();
  assert.match(elements.wordList.innerHTML, /客户端校验不可用/);
  assert.doesNotMatch(elements.wordList.innerHTML, /old word|词库为空/);

  elements.dictSearch.value = '';
  await context.refreshDict();
  assert.equal(elements.dictSearch.disabled, false);
  assert.match(elements.wordList.innerHTML, /词库为空/);
});

test('a late response for another account cannot replace a dictionary error', async () => {
  const requests = [];
  const { context, elements } = harness({
    api: url => new Promise(resolve => requests.push({ url, resolve })),
  });
  const first = context.refreshDict();
  vm.runInContext("curDetail = { user_id: 'account-b' };", context);
  const second = context.refreshDict();
  assert.deepEqual(requests.map(request => request.url), [
    '/api/accounts/account-a/dictionary', '/api/accounts/account-b/dictionary',
  ]);

  requests[1].resolve({ status: 'FAIL', msg: 'B 读取失败' });
  await second;
  requests[0].resolve({ status: 'OK', data: { words: [{ term: 'account-a word' }] } });
  await first;
  assert.match(elements.wordList.innerHTML, /B 读取失败/);
  assert.doesNotMatch(elements.wordList.innerHTML, /account-a word/);
  assert.equal(elements.dictSearch.disabled, true);
});

test('dictionary export reports failure and preserves the TXT name and BOM on both download paths', async () => {
  const name = 'Typeless词库_测试.txt';
  const content = '\uFEFF一条词';
  const notices = [], saves = [], downloads = [];
  const responses = [
    Response.json({ status: 'FAIL', msg: '客户端校验不可用' }, { status: 503 }),
    ...[1, 2].map(() => new Response(content, {
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="${encodeURIComponent(name)}"` },
    })),
  ];
  let downloadedBlob;
  const { context } = harness({
    ENV_INFO: { desktop_host: 'tauri' },
    fetch: async url => {
      assert.equal(url, '/api/accounts/account-a/dictionary/export');
      return responses.shift();
    },
    desktopHost: async (method, params) => saves.push({ method, ...params }),
    toast: message => notices.push(message),
    URL: { createObjectURL: blob => { downloadedBlob = blob; return 'blob:test'; } },
    document: {
      body: { append() {} },
      createElement: () => ({ click() { downloads.push(this.download); }, remove() {} }),
    },
    setTimeout() {},
  });
  await context.exportDict();
  assert.match(notices[0], /客户端校验不可用/);
  assert.deepEqual(saves, []);
  assert.deepEqual(downloads, []);

  await context.exportDict();
  assert.deepEqual(saves, [{ method: 'save_dictionary', filename: name, content }]);
  vm.runInContext("ENV_INFO = { desktop_host: 'windows' };", context);
  await context.exportDict();
  assert.deepEqual(downloads, [name]);
  assert.deepEqual(Buffer.from(await downloadedBlob.arrayBuffer()), Buffer.from(content));
  assert.equal(notices.length, 1);
});
