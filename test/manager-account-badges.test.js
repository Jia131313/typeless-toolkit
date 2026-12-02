'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const I18N = require('../lib/i18n');

const html = fs.readFileSync(path.join(__dirname, '..', 'manager.html'), 'utf8');
const names = ['accountIsBroken', 'liveErrorText', 'apiFailureText', 'accountRoleBadge'];
const functions = names.map(name => {
  const match = html.match(new RegExp(`function ${name}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n\\}`));
  assert.ok(match, `missing ${name}`);
  return match[0];
});

function harness(language) {
  const context = vm.createContext({
    i18nText: (key, source, args) => I18N.text(language, key, source, args),
    ToolkitI18n: { language },
  });
  vm.runInContext(functions.join('\n'), context);
  return context;
}

test('身份匹配的本地快照套餐先于「套餐读取失败」显示', () => {
  const zh = harness('zh-CN');
  assert.equal(zh.accountRoleBadge({ credential_state: 'api_error' }, 'free').label, '已保存：免费版');
  assert.equal(zh.accountRoleBadge({ credential_state: 'client_unavailable' }, 'pro').label, '已保存：Pro');
  // 没有可核对的身份时仍然如实报失败,不编造套餐
  assert.equal(zh.accountRoleBadge({ credential_state: 'api_error' }, '').label, '套餐读取失败');
});

test('只有确认过期才进入批量清理候选', () => {
  const zh = harness('zh-CN');
  assert.equal(zh.accountIsBroken({ live: { credential_state: 'expired' } }), true);
  for (const state of ['client_unavailable', 'network_error', 'refresh_error', 'api_error', 'ready']) {
    assert.equal(zh.accountIsBroken({ live: { credential_state: state } }), false, state);
  }
});

test('客户端不可用的原因在英文界面输出英文', () => {
  const en = harness('en');
  const cardText = en.liveErrorText({ client_unavailable: true });
  assert.ok(cardText && !/[\u4e00-\u9fff]/.test(cardText), cardText);
  // 服务端拒绝客户端时后端只给 credential_state,也必须走本地化
  const rejected = en.liveErrorText({ credential_state: 'client_unavailable', _err: '刷新 access token 失败：This client is not supported.' });
  assert.ok(rejected && !/[\u4e00-\u9fff]/.test(rejected), rejected);
  const toastText = en.apiFailureText({ error_code: 'TYPELESS_CLIENT_UNAVAILABLE' });
  assert.ok(toastText && !/[\u4e00-\u9fff]/.test(toastText), toastText);
});

test('徽章不回落到旧账号记录的角色', () => {
  // 串号或歧义时后端不给 saved_role,前端不得再用 a.role 顶替,否则会显示「已保存：Pro」
  assert.doesNotMatch(html, /accountRoleBadge\(live,live\.saved_role\|\|a\.role/);
  const zh = harness('zh-CN');
  assert.equal(zh.accountRoleBadge({ credential_state: 'api_error' }, '').label, '套餐读取失败');
});

test('加词删词失败时展示后端原因而不是只有「失败」', () => {
  const zh = harness('zh-CN');
  assert.equal(zh.apiFailureText({ status: 'FAIL', msg: '词条已存在' }), '词条已存在');
  assert.match(zh.apiFailureText({ error_code: 'TYPELESS_CLIENT_UNAVAILABLE' }), /客户端校验/);
});
