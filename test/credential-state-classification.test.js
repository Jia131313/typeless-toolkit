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

function liveStatusWithApiResponses(...responses) {
  const status = C.createLiveStatus({
    ensureAccessTokenFn: async () => 'access-token',
    curlApiFn: async () => responses.shift() || {},
    nowFn: () => NOW,
  });
  return status({ user_id: 'account-a', token: 'access-token' });
}

test('业务接口的超时文案提到 access token 不算凭据失效', async () => {
  const timeout = await liveStatusWithApiResponses({ _error: 'timeout while refreshing access token' });
  assert.equal(timeout.credential_state, 'api_error', '网络抖动不能把账号送进失效清理候选');
  assert.equal(timeout.token_valid, null);

  const dropped = await liveStatusWithApiResponses({ detail: 'connect ETIMEDOUT: access token endpoint unreachable' });
  assert.equal(dropped.credential_state, 'api_error');
  assert.equal(dropped.token_valid, null);
});

test('业务接口明确返回未授权时才算凭据失效', async () => {
  for (const detail of ['Unauthorized', 'HTTP 401 Unauthorized', 'invalid token']) {
    const out = await liveStatusWithApiResponses({ code: 401, detail });
    assert.equal(out.credential_state, 'expired');
    assert.equal(out.token_valid, false);
  }
});

test('客户端授权失败与账号凭据失效分开', async () => {
  const response = { code: 403, detail: 'Unauthorized client for this resource' };
  for (const out of [await liveStatusWith(response), await liveStatusWithApiResponses(response)]) {
    assert.equal(out.credential_state, 'client_unavailable');
    assert.equal(out.token_valid, null);
  }
  const codeOnly = await liveStatusWithApiResponses({ code: 20006 });
  assert.equal(codeOnly.credential_state, 'client_unavailable');
  assert.equal(codeOnly.token_valid, null);
});

test('账号的多路业务响应冲突或全部不可用时凭据仍未知', async () => {
  const unauthorized = { code: 401, detail: 'Unauthorized' };
  const timeout = { _error: 'ETIMEDOUT' };
  const usage = { data: { voice_transcription: { week_word_usage_value: 0, week_word_usage_limit: 2000 } } };
  for (const replies of [[unauthorized, timeout], [timeout, unauthorized], [unauthorized, usage], []]) {
    const out = await liveStatusWithApiResponses(...replies);
    assert.equal(out.credential_state, 'api_error');
    assert.equal(out.token_valid, null);
  }
  const partial = await liveStatusWithApiResponses(timeout, usage, {});
  assert.equal(partial.token_valid, true, '取得业务数据时可确认凭据可用');
  assert.equal(partial.usage.week_word_usage_value, 0);
  const failedWithData = await liveStatusWithApiResponses({
    code: 401, detail: 'Unauthorized', data: {},
  }, timeout);
  assert.equal(failedWithData.token_valid, null, '失败响应附带的数据不能证明凭据可用');
  const emptyDictionary = await liveStatusWithApiResponses({}, {}, {}, { data: { total_count: 0 } });
  assert.equal(emptyDictionary.token_valid, true);
  assert.equal(emptyDictionary.dict_count, 0);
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

test('裸 401 或带超时的 401 不能把账号列为凭据失效', async () => {
  for (const code of [401, '401']) {
    for (const response of [{ code }, { code, _error: 'ETIMEDOUT while checking access token' }]) {
      const out = await liveStatusWithApiResponses(response, response, response, response);
      assert.equal(out.credential_state, 'api_error', JSON.stringify(response));
      assert.equal(out.token_valid, null);
    }
  }
});
