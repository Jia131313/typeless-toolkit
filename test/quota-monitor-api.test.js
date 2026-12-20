const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

test('quota HTTP settings and guarded switches respect client availability; local operations stay usable', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'toolkit-quota-api-'));
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  process.env.TYPELESS_DATA_DIR = root;
  process.env.TYPELESS_EXE = path.join(root, 'fixture-executable');
  fs.writeFileSync(process.env.TYPELESS_EXE, 'fixture');
  process.env.TYPELESS_MANAGER_PORT = String(port);
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    userdata_dir: path.join(root, 'userdata'),
    device_cache_dir: path.join(root, 'cache'),
    credential_target: 'typeless-toolkit-test-only',
  }));
  fs.writeFileSync(path.join(root, 'accounts.json'), JSON.stringify([
    { user_id: 'a', nickname: 'Current', token: 'private-a' }, { user_id: 'b', nickname: 'Backup', role: 'free', token: 'private-b' },
  ]));
  const C = require('../lib/common');
  let current = 'a', kills = 0, launches = 0, requests = 0, targetUsed = 0;
  let running = true, clientIssue = null, liveQueries = 0, dictionaryQueries = 0, resets = 0;
  let planInfo = { user_id: 'a', roles: [{ name: 'pro_trial' }] };
  const localLiveStatus = C.liveStatus;
  const loadClientIssue = C.typelessClientIssue;
  Object.assign(C, {
    typelessClientIssue: () => clientIssue,
    liveStatus: async (account, options) => {
      if (options?.staticOnly) return localLiveStatus(account, options);
      liveQueries++;
      // 第二条账号错误返回了第一条账号的身份和套餐。
      return { token_valid: true, user_info: planInfo, dict_count: 0, personal: { total_learning_ratio: 0 } };
    },
    syncAllAccounts: async () => { dictionaryQueries++; },
    detectCurrentAccountFromFile: () => ({ found: true, user_id: current }),
    isTypelessRunning: () => running,
    inspectSnapshot: () => ({ has_snapshot: true, snapshot_ok: true }),
    ensureAccountAccessToken: async a => a.token,
    curlApi: async (method, route, token) => {
      assert.equal(route, '/user/usage_stats'); requests++;
      return { data: { voice_transcription: { week_word_usage_value: token === 'private-a' ? 1900 : targetUsed, week_word_usage_limit: 2000 } } };
    },
    envInfo: () => ({ service: 'typeless-toolkit' }),
    clearDeviceIdentity: () => {}, clearLoginResidue: () => {}, resetDevice: async () => { resets++; },
    killTypeless: () => { kills++; running = false; },
    launchTypeless: async () => { launches++; running = true; },
    saveSnapshot: () => {}, restoreSnapshot: id => { current = id; },
    applyOnboardingCompleteToLiveFiles: () => {}, healOnboardingAfterRestore: () => ({ healed: false }), sleep: async () => {},
  });
  const { server, quotaMonitor } = require('../manager');
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve)); // 不启动自动维护。
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const call = async (url, body, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${url}`, body === undefined ? { headers } : {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    return { code: response.status, body: await response.json() };
  };
  assert.equal((await call('/api/env')).body.data.service, 'typeless-toolkit');
  assert.equal((await call('/api/current')).body.data.user_id, 'a');
  assert.equal((await call('/api/quota-monitor/status')).body.data.config.enabled, false);
  assert.equal(requests, 0);
  assert.equal((await call('/api/quota-monitor/config', { enabled: true, remaining: -1 })).code, 400);
  assert.equal((await call('/api/quota-monitor/config', { enabled: true, remaining: 200 }, { Origin: 'https://example.test' })).code, 403);
  assert.equal((await call('/api/quota-monitor/config', { enabled: true, remaining: 200 })).code, 200);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'quota-monitor.json'))),
    { enabled: true, remaining: 200, auto_switch: false, strategy: 'quota', order: [], silent: false });
  const state = await quotaMonitor.run();
  assert.equal(state.candidate.user_id, 'b'); assert.equal(kills, 0); assert.equal(launches, 0);
  const status = await call('/api/quota-monitor/status'); assert.ok(!JSON.stringify(status).includes('private-'));
  const notice = await fetch(`http://127.0.0.1:${port}/api/quota-monitor/notification`).then(r => r.text());
  assert.equal(notice, state.alert_id);
  targetUsed = 1950;
  const failed = await call('/api/accounts/b/switch', { quota_guard: { current_user_id: 'a', alert_id: state.alert_id } });
  assert.equal(failed.code, 409); assert.equal(kills, 0);
  targetUsed = 0; quotaMonitor.check(); const fresh = await quotaMonitor.run();
  const success = await call('/api/accounts/b/switch', { quota_guard: { current_user_id: 'a', alert_id: fresh.alert_id } });
  assert.equal(success.code, 200); assert.equal(kills, 1); assert.equal(launches, 1);
  assert.equal((await call('/api/current')).body.data.user_id, 'b');
  const stale = await call('/api/accounts/b/switch', { quota_guard: { current_user_id: 'a', alert_id: fresh.alert_id } });
  assert.equal(stale.code, 409); assert.equal(kills, 1);

  const healthyDashboard = (await call('/api/accounts')).body;
  assert.equal(healthyDashboard.remote_unavailable, false);
  assert.equal(healthyDashboard.data[0].live.dict_count, 0);
  assert.equal(liveQueries, 2);

  assert.equal(healthyDashboard.data[1].live.user_info, null);
  const reopened = (await call('/api/accounts?quick=1')).body.data;
  assert.equal(reopened[0].live.loading, true);
  assert.equal(reopened[0].live.saved_role, 'pro_trial');
  assert.equal(reopened[1].role, 'free');
  assert.equal(reopened[1].live.saved_role, null);
  assert.equal(liveQueries, 2);

  clientIssue = loadClientIssue();
  assert.ok(clientIssue, 'synthetic installation cannot be validated');
  const unavailableDashboard = (await call('/api/accounts')).body;
  assert.equal(unavailableDashboard.remote_unavailable, true);
  assert.equal(unavailableDashboard.data.length, 2);
  assert.ok(unavailableDashboard.data.every(account => account.has_snapshot && account.live.token_valid === null));
  assert.ok(unavailableDashboard.data.every(account => account.live.usage === null && account.live.dict_count === null));
  assert.ok(!JSON.stringify(unavailableDashboard).includes('private-'));
  assert.equal(liveQueries, 2);

  await call('/api/master', { terms: ['local word'] });
  assert.deepEqual((await call('/api/master')).body.data, ['local word']);
  assert.equal((await call('/api/accounts/a/dictionary')).code, 503);
  assert.equal((await call('/api/accounts/a/import-master', {})).code, 503);
  const sync = (await call('/api/dictionary-sync/run', {})).body;
  assert.equal(sync.status, 'FAIL');
  assert.equal(sync.sync_status.state, 'unavailable');
  assert.deepEqual(sync.summary, { master_count: 1 });
  assert.equal(dictionaryQueries, 0);
  // 客户端校验不可用时不再整条拦掉重置入口:额度选号跳过,照旧重置并停在登录页。
  // 结果必须与「查过、确实没有合格候选」区分,否则用户会以为额度已经查过了。
  const resetAndSignIn = await call('/api/reset-device-and-sign-in', {});
  assert.equal(resetAndSignIn.code, 200);
  assert.equal(resetAndSignIn.body.data.signed_in, false);
  assert.equal(resetAndSignIn.body.data.reason, 'quota-unavailable');
  assert.match(resetAndSignIn.body.msg, /暂不支持读取额度/);
  assert.equal(resets, 1);

  assert.equal((await call('/api/accounts/a/switch', {})).code, 200, 'manual switch uses local snapshots');
  assert.equal((await call('/api/current')).body.data.user_id, 'a');
  assert.equal(kills, 2);

  clientIssue = null;
  assert.equal((await call('/api/accounts')).body.remote_unavailable, false);
  assert.equal(liveQueries, 4);

  // 即使旧记录有 role，身份缺失或角色不唯一也不生成首屏缓存。
  for (planInfo of [{ roles: [{ name: 'pro' }] },
    { user_id: 'b', roles: [{ name: 'pro' }, { name: 'free' }] },
    { user_id: 'b', roles: [{ name: 'unknown' }] }]) {
    await call('/api/accounts');
    const backup = (await call('/api/accounts?quick=1')).body.data[1];
    assert.equal(backup.role, 'free');
    assert.equal(backup.live.saved_role, null);
  }
});
