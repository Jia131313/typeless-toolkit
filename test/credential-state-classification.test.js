'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLiveStatus } = require('../lib/common');

const ACCOUNT = { user_id: 'account-a', token: 'plain-token', refresh_token: 'plain-refresh' };

function statusOf(error) {
  const liveStatus = createLiveStatus({
    ensureAccessTokenFn: async () => { throw error; },
    curlApiFn: async () => ({}),
    nowFn: () => Date.now(),
  });
  return liveStatus(ACCOUNT);
}

test('服务端以 20006 拒绝客户端时不算账号失效', async () => {
  const error = new Error('刷新 access token 失败：This client is not supported. Please use the official Typeless app.');
  error.code = 'CLIENT_UNSUPPORTED';
  const out = await statusOf(error);
  assert.equal(out.credential_state, 'client_unavailable');
  assert.equal(out.token_valid, null, '客户端兼容问题不能把账号标成失效');
});

test('即使错误没有带 code,也能从拒绝文案认出客户端被拒', async () => {
  const out = await statusOf(new Error('刷新 access token 失败：{"code":20006,"detail":"This client is not supported. Please use the official Typeless app."}'));
  assert.equal(out.credential_state, 'client_unavailable');
  assert.equal(out.token_valid, null);
});

test('可重试的网络失败单独归类,不进失效候选', async () => {
  const out = await statusOf(new Error('刷新 access token 失败：curl: (28) Operation timed out after 20000 milliseconds'));
  assert.equal(out.credential_state, 'network_error');
  assert.equal(out.token_valid, null);
});

test('确认过期或撤销的凭据才标记失效', async () => {
  const expired = await statusOf(new Error('refresh token 已过期，请重新登录并收录账号'));
  assert.equal(expired.credential_state, 'expired');
  assert.equal(expired.token_valid, false);

  const revoked = await statusOf(new Error('刷新 access token 失败：{"detail":"invalid_grant"}'));
  assert.equal(revoked.credential_state, 'expired');
  assert.equal(revoked.token_valid, false);
});

test('无法归类的刷新失败保持未知,不把账号标成失效', async () => {
  const out = await statusOf(new Error('刷新 access token 失败：服务端暂时不可用'));
  assert.equal(out.credential_state, 'refresh_error');
  assert.equal(out.token_valid, null);
});
