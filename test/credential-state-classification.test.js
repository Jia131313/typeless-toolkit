'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../lib/common');

const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const NOW = Date.now();

/** 真实的刷新调用链:refresh token → refreshRequestFn 响应 → 错误 → 凭据状态 */
function liveStatusWith(refreshResponse) {
  const refreshToken = [b64({ alg: 'none' }), b64({
    type: 'refresh', subject: { user_id: 'account-a' }, exp: Math.floor(NOW / 1000) + 86400,
  }), 'signature'].join('.');
  const account = { user_id: 'account-a', token: '', refresh_token: refreshToken };
  const manager = C.createAccountCredentialManager({
    readAccountsFn: () => [account],
    writeAccountsFn: () => {},
    refreshRequestFn: async () => refreshResponse,
    appName: 'fixture',
    nowFn: () => NOW,
  });
  const status = C.createLiveStatus({
    ensureAccessTokenFn: item => manager.ensureAccessToken(item),
    curlApiFn: async () => ({}),
    nowFn: () => NOW,
  });
  return status(account);
}

test('仓库记录过的 402 Invalid refresh token 是真实撤销', async () => {
  const out = await liveStatusWith({ code: 402, detail: 'Invalid refresh token' });
  assert.equal(out.credential_state, 'expired');
  assert.equal(out.token_valid, false);
});

test('结构化 20006 即使没有文案也保留客户端拒绝分类', async () => {
  const bare = await liveStatusWith({ code: 20006 });
  assert.equal(bare.credential_state, 'client_unavailable');
  assert.equal(bare.token_valid, null);

  const withDetail = await liveStatusWith({ code: 20006, detail: 'This client is not supported. Please use the official Typeless app.' });
  assert.equal(withDetail.credential_state, 'client_unavailable');
});

test('超时文案里同时出现过期字样时按可重试网络失败处理', async () => {
  const out = await liveStatusWith({ detail: 'Operation timed out after 20000 ms; cached access token expired' });
  assert.equal(out.credential_state, 'network_error', '不能把超时误判成凭据失效');
  assert.equal(out.token_valid, null);
});

test('服务端明确返回 invalid_grant 时才算过期', async () => {
  const out = await liveStatusWith({ detail: '{"detail":"invalid_grant"}' });
  assert.equal(out.credential_state, 'expired');
  assert.equal(out.token_valid, false);
});

test('没有 refresh token 才直接判过期', async () => {
  const status = C.createLiveStatus({
    ensureAccessTokenFn: async () => { throw new Error('登录凭证已过期，且没有 refresh token，请重新收录当前账号'); },
    curlApiFn: async () => ({}),
    nowFn: () => NOW,
  });
  const out = await status({ user_id: 'account-a', token: '' });
  assert.equal(out.credential_state, 'expired');
  assert.equal(out.token_valid, false);
});

test('认不出的刷新失败保持未知,不把账号标成失效', async () => {
  const out = await liveStatusWith({ detail: '服务端暂时不可用' });
  assert.equal(out.credential_state, 'refresh_error');
  assert.equal(out.token_valid, null);
});

test('文案里裸出现 20006 数字不当成客户端拒绝', async () => {
  const out = await liveStatusWith({ detail: 'EACCES: permission denied, open /Users/x/20006/cache.json' });
  assert.notEqual(out.credential_state, 'client_unavailable');
});

test('文本形态的结构化错误码仍能识别为客户端拒绝', async () => {
  const out = await liveStatusWith({ detail: '{"code":20006,"detail":"rejected"}' });
  assert.equal(out.credential_state, 'client_unavailable');
});

function liveStatusWithApiErrors(apiError) {
  const status = C.createLiveStatus({
    ensureAccessTokenFn: async () => 'access-token',
    curlApiFn: async () => apiError,
    nowFn: () => NOW,
  });
  return status({ user_id: 'account-a', token: 'access-token' });
}

test('业务接口的超时文案提到 access token 不算凭据失效', async () => {
  const timeout = await liveStatusWithApiErrors({ _error: 'timeout while refreshing access token' });
  assert.equal(timeout.credential_state, 'api_error', '网络抖动不能把账号送进失效清理候选');
  assert.notEqual(timeout.token_valid, false);

  const dropped = await liveStatusWithApiErrors({ detail: 'connect ETIMEDOUT: access token endpoint unreachable' });
  assert.equal(dropped.credential_state, 'api_error');
  assert.notEqual(dropped.token_valid, false);
});

test('业务接口明确返回未授权时才算凭据失效', async () => {
  const out = await liveStatusWithApiErrors({ detail: 'Unauthorized' });
  assert.equal(out.credential_state, 'expired');
  assert.equal(out.token_valid, false);
});

test('本地判定出的无效或串号 refresh token 算凭据失效', async () => {
  for (const message of ['refresh token 无效，请重新收录当前账号', 'refresh token 与账号不一致']) {
    const status = C.createLiveStatus({
      ensureAccessTokenFn: async () => { throw new Error(message); },
      curlApiFn: async () => ({}),
      nowFn: () => NOW,
    });
    const out = await status({ user_id: 'account-a', token: '' });
    assert.equal(out.credential_state, 'expired', message);
    assert.equal(out.token_valid, false);
  }
});
