const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

test('onboarding repair completes both live files and the current account snapshot', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'typeless-onboarding-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'toolkit-data');
  const userData = path.join(root, 'typeless-user-data');
  fs.mkdirSync(dataRoot, { recursive: true });
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({
    typeless_exe: '/usr/bin/true',
    userdata_dir: userData,
  }));
  fs.writeFileSync(path.join(userData, 'app-onboarding.json'), JSON.stringify({ isCompleted: true }));
  fs.writeFileSync(path.join(userData, 'app-storage.json'), JSON.stringify({
    userData: { user_id: 'fixture-user', onboarding: {} },
  }));
  // 远端 #10 起 restoreSnapshot 要求 user-data.json 存在作为快照完整性前提
  fs.writeFileSync(path.join(userData, 'user-data.json'), JSON.stringify({ token: 'fixture-token' }));

  const script = `
    const fs = require('fs');
    const path = require('path');
    const C = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'common.js'))});
    const before = C.checkOnboardingStatus();
    C.applyOnboardingCompleteToLiveFiles();
    C.saveSnapshot('fixture-user');
    const complete = C.checkOnboardingStatus();
    const profile = path.join(C.PROFILES_DIR, 'fixture-user');
    // 全局标记均正确，仅当前账号的标记为 false 或缺失，另一账号不应受影响。
    const file = path.join(profile, 'app-onboarding.json');
    const live = path.join(${JSON.stringify(userData)}, 'app-onboarding.json');
    const flags = JSON.parse(fs.readFileSync(file));
    flags.onboardingIsCompletedByUser = { other: true, 'fixture-user': false };
    fs.writeFileSync(file, JSON.stringify(flags));
    const snapshotOnly = C.checkOnboardingStatus();
    C.restoreSnapshot('fixture-user');
    const both = C.checkOnboardingStatus();
    const fixed = C.healOnboardingAfterRestore('fixture-user');
    const saved = JSON.parse(fs.readFileSync(file)).onboardingIsCompletedByUser;
    delete flags.onboardingIsCompletedByUser['fixture-user'];
    fs.writeFileSync(live, JSON.stringify(flags));
    const localOnly = C.checkOnboardingStatus();
    C.healOnboardingAfterRestore('fixture-user');
    const restored = C.checkOnboardingStatus();
    fs.writeFileSync(file, JSON.stringify({ isCompleted: false }));
    fs.writeFileSync(path.join(profile, 'app-storage.json'), JSON.stringify({ userData: { user_id: 'fixture-user', onboarding: {} } }));
    C.restoreSnapshot('fixture-user');
    const repaired = C.healOnboardingAfterRestore('fixture-user');
    const after = C.checkOnboardingStatus();
    process.stdout.write(JSON.stringify({ before, complete, repaired, after, snapshotOnly, both, fixed, saved, localOnly, restored }));
  `;
  const output = execFileSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    env: { ...process.env, TYPELESS_DATA_DIR: dataRoot },
  });
  const result = JSON.parse(output);

  assert.equal(result.before.completed, false);
  assert.equal(result.before.local_completed, false);
  assert.equal(result.complete.completed, true);
  assert.equal(result.complete.snapshot_completed, true);
  const perUser = process.platform === 'linux';
  if (perUser) {
    // Linux 客户端按账号记录教程状态：只缺当前账号的标记也要修复，且保留其他账号的标记
    assert.equal(result.snapshotOnly.live_completed, true);
    assert.equal(result.snapshotOnly.snapshot_completed, false);
    assert.equal(result.both.live_completed, false);
    assert.equal(result.fixed.healed, true);
    assert.deepEqual(result.saved, { other: true, 'fixture-user': true });
    assert.equal(result.localOnly.local_completed, false);
    assert.equal(result.localOnly.snapshot_completed, true);
  } else {
    // Windows / macOS 客户端不读按账号的标记，有无都不影响判断，避免误报需要修复
    assert.equal(result.snapshotOnly.snapshot_completed, true);
    assert.equal(result.both.completed, true);
    assert.equal(result.fixed.healed, false);
    assert.equal(result.localOnly.local_completed, true);
  }
  assert.equal(result.restored.completed, true);
  assert.equal(result.repaired.healed, true);
  assert.equal(result.after.completed, true);
  assert.equal(result.after.local_completed, true);
  assert.equal(result.after.storage_completed, true);
  assert.equal(result.after.snapshot_completed, true);

  const onboardingFile = JSON.parse(fs.readFileSync(path.join(userData, 'app-onboarding.json'), 'utf8'));
  if (perUser) {
    assert.equal(onboardingFile.onboardingIsCompleted, true);
    assert.equal(onboardingFile.onboardingIsCompletedByUser['fixture-user'], true);
  } else {
    // 不往客户端文件里写它用不到的字段
    assert.equal(onboardingFile.onboardingIsCompleted, undefined);
    assert.equal(onboardingFile.onboardingIsCompletedByUser, undefined);
  }
});
