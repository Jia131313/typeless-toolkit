'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const I18N = require('../lib/i18n');

const html = fs.readFileSync(path.join(__dirname, '..', 'manager.html'), 'utf8');
const names = ['accountIsBroken', 'liveErrorText', 'apiFailureText', 'accountRoleBadge', 'proTrialBadge'];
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

test('首屏仅展示后端核验的已保存套餐，实时套餐随后接替', () => {
  const zh = harness('zh-CN');
  assert.equal(zh.accountRoleBadge({ loading: true }, '').label, '读取中');
  assert.equal(zh.accountRoleBadge({ loading: true }, 'pro_trial').label, '已保存：Pro 试用');
  assert.equal(zh.accountRoleBadge({ user_info: { roles: [{ name: 'free' }] } }, 'pro_trial').label, '免费版');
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

test('Pro 试用账号展示剩余天数与临期预警徽章，正式 Pro 与免费版不显示', () => {
  const zh = harness('zh-CN');
  const en = harness('en');
  const now = Date.parse('2026-12-02T14:00:00Z');
  const trialLive = exp => ({ user_info: { roles: [{ name: 'pro_trial', exp_time: exp }] } });

  const fiveDays = zh.proTrialBadge(trialLive('2026-12-07T20:00:00Z'), now);
  assert.equal(fiveDays.label, '剩余 5 天');
  assert.equal(fiveDays.className, 'mut');
  assert.match(fiveDays.title, /^Pro 试用到期：/);

  const twoDays = zh.proTrialBadge(trialLive('2026-12-04T20:00:00Z'), now);
  assert.equal(twoDays.label, '剩余 2 天');
  assert.equal(twoDays.className, 'warn');

  const fiveHours = zh.proTrialBadge(trialLive('2026-12-02T19:30:00Z'), now);
  assert.equal(fiveHours.label, '剩余 5 小时');
  assert.equal(fiveHours.className, 'warn');

  const underHour = zh.proTrialBadge(trialLive('2026-12-02T14:20:00Z'), now);
  assert.equal(underHour.label, '剩余 1 小时');
  assert.equal(underHour.className, 'warn');

  const expired = zh.proTrialBadge(trialLive('2026-12-02T13:59:00Z'), now);
  assert.equal(expired.label, '试用已到期');
  assert.equal(expired.className, 'warn');

  assert.equal(en.proTrialBadge(trialLive('2026-12-04T20:00:00Z'), now).label, '2d left');
  assert.equal(en.proTrialBadge(trialLive('2026-12-02T19:30:00Z'), now).label, '5h left');
  assert.equal(en.proTrialBadge(trialLive('2026-12-02T13:59:00Z'), now).label, 'Trial ended');

  assert.equal(zh.proTrialBadge({ user_info: { roles: [{ name: 'free', exp_time: '2028-11-01T00:00:00Z' }] } }, now), null);
  assert.equal(zh.proTrialBadge({ user_info: { roles: [{ name: 'pro_trial', exp_time: '2026-12-01T00:00:00Z' }, { name: 'pro' }] } }, now), null);
  assert.equal(zh.proTrialBadge({ loading: true, user_info: { roles: [{ name: 'pro_trial', exp_time: '2026-12-04T20:00:00Z' }] } }, now), null);
  assert.equal(zh.proTrialBadge({ token_valid: false, user_info: { roles: [{ name: 'pro_trial', exp_time: '2026-12-04T20:00:00Z' }] } }, now), null);
  const expiredCred = {
    credential_state: 'expired',
    token_valid: false,
    user_info: { roles: [{ name: 'pro_trial', exp_time: '2026-12-02T19:30:00Z' }] },
  };
  assert.equal(zh.proTrialBadge(expiredCred, now), null);
  assert.equal(en.proTrialBadge(expiredCred, now), null);
});
