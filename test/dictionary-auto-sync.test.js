const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

process.env.TYPELESS_MANAGER_PORT = '17889';
const { createDictionarySyncController } = require('../manager');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('词库状态保留未对齐账号的原因，并在恢复后清空', async () => {
  let failed = true;
  const controller = createDictionarySyncController(async () => ({
    results: failed ? [
      { user_id: 'a', nickname: 'A', aligned: true },
      { user_id: 'b', nickname: 'B', email: 'b@example.invalid', aligned: false, error: 'x'.repeat(300) },
      { user_id: 'c', aligned: false, msg: 'not aligned' },
    ] : [{ user_id: 'a', aligned: true }],
    master_count: 1, account_count: failed ? 3 : 1, aligned_count: 1,
    failed_count: failed ? 2 : 0, all_aligned: !failed,
  }));
  await controller.run();
  assert.deepEqual(controller.status().failures.map(x => x.user_id), ['b', 'c']);
  assert.equal(controller.status().failures[0].reason.length, 200);
  assert.equal(controller.status().failures[1].reason, 'not aligned');
  failed = false;
  await controller.run();
  assert.deepEqual(controller.status().failures, []);
});

test('automatic dictionary sync debounces changes and exposes aligned status', async t => {
  let calls = 0;
  const controller = createDictionarySyncController(async () => {
    calls++;
    return {
      results: [], master_count: 12, account_count: 2,
      aligned_count: 2, failed_count: 0, all_aligned: true,
      msg: '全部账号已对齐',
    };
  }, { startupDelayMs: 1000, intervalMs: 60_000, debounceMs: 5 });
  t.after(() => controller.stop());

  controller.schedule('account-added');
  controller.schedule('master-edited');
  await delay(30);

  assert.equal(calls, 1);
  assert.equal(controller.status().state, 'aligned');
  assert.equal(controller.status().summary.master_count, 12);
  assert.deepEqual(controller.status().reasons.sort(), ['account-added', 'master-edited']);
});

test('automatic dictionary sync keeps one in-flight job and queues mutations once', async t => {
  let calls = 0;
  let release;
  const firstGate = new Promise(resolve => { release = resolve; });
  const controller = createDictionarySyncController(async () => {
    calls++;
    if (calls === 1) await firstGate;
    return {
      results: [], master_count: 1, account_count: 1,
      aligned_count: 1, failed_count: 0, all_aligned: true, msg: '已对齐',
    };
  }, { startupDelayMs: 1000, intervalMs: 60_000, debounceMs: 5 });
  t.after(() => controller.stop());

  const running = controller.run('manual');
  await delay(5);
  controller.schedule('word-added');
  controller.schedule('word-deleted');
  assert.equal(calls, 1);
  release();
  await running;
  await delay(30);

  assert.equal(calls, 2);
  assert.equal(controller.status().state, 'aligned');
});

test('explicit dictionary deletions persist as tombstones until explicitly re-added', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'typeless-dictionary-sync-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ typeless_exe: '/usr/bin/true' }));

  const script = `
    const C = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'common.js'))});
    C.writeMaster(['Alpha', 'Beta']);
    C.recordDictionaryDeletions(['Alpha'], 'test');
    const afterDelete = { master: C.readMaster(), meta: C.readDictionarySyncMeta() };
    const restored = C.replaceMasterTerms(['Alpha', 'Beta']);
    const afterRestore = { master: C.readMaster(), meta: C.readDictionarySyncMeta(), restored };
    const removedAgain = C.replaceMasterTerms(['Beta']);
    const final = { master: C.readMaster(), meta: C.readDictionarySyncMeta(), removedAgain };
    process.stdout.write(JSON.stringify({ afterDelete, afterRestore, final }));
  `;
  const output = execFileSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    env: { ...process.env, TYPELESS_DATA_DIR: root },
  });
  const result = JSON.parse(output);

  assert.deepEqual(result.afterDelete.master, ['Beta']);
  assert.equal(result.afterDelete.meta.tombstones.alpha.term, 'Alpha');
  assert.deepEqual(result.afterRestore.master, ['Alpha', 'Beta']);
  assert.equal(result.afterRestore.meta.tombstones.alpha, undefined);
  assert.deepEqual(result.final.master, ['Beta']);
  assert.equal(result.final.meta.tombstones.alpha.source, 'master-edit');
  assert.deepEqual(result.final.removedAgain.removed, ['Alpha']);
});

test('主词库保存按大小写和首尾空格合并，读取不改写原文件', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'typeless-master-merge-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = `
    const fs = require('node:fs');
    const C = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'common.js'))});
    C.writeMaster(['Alpha', 'ALPHA', 'Ｂ', 'B']);
    const before = fs.readFileSync(C.MASTER_CSV, 'utf8');
    C.readMaster();
    const afterRead = fs.readFileSync(C.MASTER_CSV, 'utf8');
    const imported = C.replaceMasterTerms(['Alpha', 'ALPHA', 'Ｂ', 'B']);
    const result = C.replaceMasterTerms([' Alpha ', 'ALPHA', 'Ｂ', 'B', ' beta ', 'Beta'], { mergeDuplicates: true });
    process.stdout.write(JSON.stringify({ before, afterRead, imported, result }));
  `;
  const output = execFileSync(process.execPath, ['-e', script], {
    encoding: 'utf8', env: { ...process.env, TYPELESS_DATA_DIR: root },
  });
  const { before, afterRead, imported, result } = JSON.parse(output);
  assert.equal(before, afterRead);
  assert.deepEqual(new Set(imported.terms), new Set(['Alpha', 'ALPHA', 'Ｂ', 'B']));
  assert.deepEqual(new Set(result.terms), new Set(['Alpha', 'Ｂ', 'B', 'beta']));
  assert.deepEqual(result.merged, ['ALPHA', 'Beta']);
  assert.deepEqual(result.removed, []);
});

test('client incompatibility hides old alignment, retains local counts and resumes on the next check', async t => {
  let issue = null;
  let masterCount = 1;
  let calls = 0;
  const controller = createDictionarySyncController(async () => {
    calls++;
    return { master_count: masterCount, account_count: 1, aligned_count: 1, failed_count: 0, all_aligned: true };
  }, { getClientIssue: () => issue, localMasterCount: () => masterCount });
  t.after(() => controller.stop());

  const first = await controller.run('manual');
  assert.equal(first.status.state, 'aligned');
  issue = 'Client unavailable';
  masterCount = 2;
  assert.equal(controller.status().state, 'unavailable');
  assert.deepEqual(controller.status().summary, { master_count: 2 });
  const blocked = await controller.run('periodic');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status.last_success_at, first.status.last_success_at);
  assert.equal(calls, 1);

  issue = null;
  const restored = await controller.run('manual');
  assert.equal(restored.status.state, 'aligned');
  assert.equal(restored.status.summary.aligned_count, 1);
  assert.equal(restored.status.summary.master_count, 2);
  assert.equal(calls, 2);
});

test('任务中途失去客户端校验时,手动结果与状态轮询口径一致', async () => {
  let issue = null;
  const controller = createDictionarySyncController(async () => {
    issue = '当前 Typeless 版本暂不支持客户端校验，词库同步已暂停';
    throw new Error('sync aborted');
  }, { getClientIssue: () => issue, localMasterCount: () => 0 });

  const result = await controller.run();
  assert.equal(result.ok, false);
  assert.equal(result.status.state, 'unavailable');
  assert.equal(controller.status().state, 'unavailable', '手动结果与轮询不能给出两种口径');
  assert.equal(controller.status().msg, issue);
});

test('任务被服务端拒绝客户端时同样报不可用,而不是普通失败', async () => {
  const rejected = new Error('官方接口不支持当前客户端');
  rejected.code = 'CLIENT_UNSUPPORTED';
  const controller = createDictionarySyncController(async () => { throw rejected; },
    { getClientIssue: () => null, localMasterCount: () => 0 });

  const result = await controller.run();
  assert.equal(result.ok, false);
  assert.equal(result.status.state, 'unavailable');
  assert.equal(controller.status().state, 'unavailable');
});

test('普通同步失败仍报 error,不会被误标成不可用', async () => {
  const controller = createDictionarySyncController(async () => { throw new Error('network down'); },
    { getClientIssue: () => null, localMasterCount: () => 0 });
  const result = await controller.run();
  assert.equal(result.status.state, 'error');
  assert.equal(controller.status().state, 'error');
});

test('同步结果行里的服务端拒绝同样进不可用状态', async () => {
  const controller = createDictionarySyncController(async () => ({
    results: [
      { user_id: 'a', aligned: true },
      { user_id: 'b', aligned: false, error: 'This client is not supported. Please use the official Typeless app.' },
    ],
    master_count: 1, account_count: 2, aligned_count: 1, failed_count: 1, all_aligned: false,
  }), { getClientIssue: () => null, localMasterCount: () => 1 });

  const result = await controller.run();
  assert.equal(result.ok, false);
  assert.equal(result.status.state, 'unavailable', '逐账号拒绝要能被控制器识别');
  assert.equal(controller.status().state, 'unavailable');
});

test('错误文案里出现 20006 数字不算客户端拒绝', async () => {
  const controller = createDictionarySyncController(async () => { throw new Error('EACCES: permission denied, open /Users/x/20006/master.txt'); },
    { getClientIssue: () => null, localMasterCount: () => 1 });
  const result = await controller.run();
  assert.equal(result.status.state, 'error');
  assert.equal(controller.status().state, 'error');
});
