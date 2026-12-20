'use strict';
/**
 * Linux 平台适配单元测试：
 *   - 路径探测、软链接/包装脚本解析、app.asar package.json 版本读取
 *   - 启动参数构造（launchArgs / cdpPort / userDataDir / 静默参数）
 *   - linux_ 平台前缀请求签名提取与头构造
 *   - 隔离浏览器 Linux 候选列表
 *   - toolkit-update 在 Linux 下明确提示手动更新
 *   - 只读安装目录弹窗补丁保护、Linux onboarding 平台键写入与 autostart 清理
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const P = require('../lib/platform');
const sec = require('../lib/typeless-api-security');
const browserLogin = require('../lib/browser-login');
const { assetNames, createToolkitUpdateController, releaseSummary } = require('../lib/toolkit-update');

const ROOT = path.join(__dirname, '..');

/** 构造最小可用的 ASAR 归档 Buffer */
function buildAsar(files) {
  const header = { files: {} };
  const chunks = [];
  let offset = 0;
  for (const [rel, raw] of Object.entries(files)) {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');
    const parts = rel.replace(/^\/+/, '').split('/').filter(Boolean);
    let node = header;
    for (let i = 0; i < parts.length - 1; i += 1) {
      node.files[parts[i]] = node.files[parts[i]] || { files: {} };
      node = node.files[parts[i]];
    }
    node.files[parts[parts.length - 1]] = { offset: String(offset), size: buf.length };
    chunks.push(buf);
    offset += buf.length;
  }
  const headerBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const pad = (16 + headerBuf.length) % 4 ? 4 - ((16 + headerBuf.length) % 4) : 0;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerBuf.length + 8 + pad, 4);
  prefix.writeUInt32LE(headerBuf.length + 4 + pad, 8);
  prefix.writeUInt32LE(headerBuf.length, 12);
  return Buffer.concat([prefix, headerBuf, Buffer.alloc(pad), ...chunks]);
}

test('Linux: readAsarPackageVersion 从 app.asar 读取客户端版本号', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-linux-asar-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const asarPath = path.join(dir, 'app.asar');
  fs.writeFileSync(asarPath, buildAsar({
    '/package.json': JSON.stringify({ name: 'Typeless', version: '2.5.0-linux.1' }),
  }));
  assert.equal(P.readAsarPackageVersion(asarPath), '2.5.0');
  fs.truncateSync(asarPath, fs.statSync(asarPath).size - 1);
  assert.throws(() => P.readAsarPackageVersion(asarPath), /超出实际文件范围/);
  fs.writeFileSync(asarPath, buildAsar({ '/other': '{}' }));
  assert.throws(() => P.readAsarPackageVersion(asarPath), /缺少 package.json/);
});

test('Linux: resolveLinuxBinaryPath 与 resolveLinuxAsarPath 支持软链与包装脚本', {
  // Windows 未开启开发者模式时普通用户无权创建符号链接
  skip: process.platform === 'win32' && 'Windows 默认不允许创建符号链接',
}, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-linux-wrap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const optDir = path.join(dir, 'opt', 'Typeless');
  const resDir = path.join(optDir, 'resources');
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(resDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const realExe = path.join(optDir, 'typeless');
  const asarFile = path.join(resDir, 'app.asar');
  fs.writeFileSync(realExe, 'ELF-fixture');
  fs.writeFileSync(asarFile, buildAsar({ '/package.json': JSON.stringify({ version: '2.5.0' }) }));

  const linkExe = path.join(binDir, 'typeless');
  fs.symlinkSync(realExe, linkExe);
  assert.equal(P.resolveLinuxBinaryPath(linkExe), fs.realpathSync(realExe));
  assert.equal(P.resolveLinuxAsarPath(linkExe, dir), fs.realpathSync(asarFile));

  const wrapperExe = path.join(binDir, 'typeless-launch');
  fs.writeFileSync(wrapperExe, `#!/usr/bin/env bash\nexport ELECTRON_OZONE_PLATFORM_HINT=x11\nexec "${realExe}" --ozone-platform=x11 "$@"\n`);
  assert.equal(P.resolveLinuxBinaryPath(wrapperExe), fs.realpathSync(realExe));
  assert.equal(P.resolveLinuxAsarPath(wrapperExe, dir), fs.realpathSync(asarFile));

  // 显式指定没有 resources/app.asar 的自定义/测试路径时，不能悄悄回退到本机系统目录
  const syntheticExe = path.join(dir, 'synthetic', 'fixture-executable');
  fs.mkdirSync(path.dirname(syntheticExe), { recursive: true });
  fs.writeFileSync(syntheticExe, 'fixture');
  assert.equal(
    P.resolveLinuxAsarPath(syntheticExe, dir),
    path.join(fs.realpathSync(path.dirname(syntheticExe)), 'resources', 'app.asar')
  );
});

test('Linux: linuxLaunchArgs 保持自定义参数、调试端口、数据目录与静默参数隔离', () => {
  const defaultUd = path.join(P.XDG_CONFIG_HOME, 'Typeless');
  assert.deepEqual(
    P.linuxLaunchArgs(null, defaultUd, ['--system-startup-silent-launch'], ['--ozone-platform=x11']),
    ['--ozone-platform=x11', '--system-startup-silent-launch'],
  );
  assert.deepEqual(
    P.linuxLaunchArgs(9222, '/tmp/custom-typeless-ud', ['--system-startup-silent-launch'], ['--ozone-platform=x11', '--force-device-scale-factor=2']),
    ['--ozone-platform=x11', '--force-device-scale-factor=2', '--remote-debugging-port=9222', '--user-data-dir=/tmp/custom-typeless-ud', '--system-startup-silent-launch'],
  );
});

test('Linux: typeless-api-security 支持还原 linux_ 平台前缀并构造签名头', () => {
  const aesKey = 'a'.repeat(64);
  const hmacKey = 'b'.repeat(64);
  const pool = `['https://api.typeless.com','${aesKey}','${hmacKey}','prod','linux_','2.5.0']`;
  const mainJs = [
    `const t=${pool};`,
    'function D(i){return t[i];}',
    'const host=D(0x0),a=D(0x1),b=D(0x2),e=D(0x3),dev=e!==\'prod\',p=D(0x4),v=D(0x5);',
  ].join('\n');
  const asar = buildAsar({ '/dist/main/index.js': mainJs });
  const keys = sec.extractSignatureKeys(asar);
  assert.equal(keys.platformPrefix, 'linux_');
  assert.equal(keys.appVersion, '2.5.0');
  const headers = sec.buildSignatureHeaders({
    url: 'https://api.typeless.com/user/usage_stats',
    userId: 'user-linux-1',
    keys,
    now: 1758000000000,
    randomInt: 654321,
  });
  assert.equal(headers['X-App-Version'], 'linux_2.5.0');
  assert.match(headers['X-Authorization'], /^U2FsdGVkX1/);

  // 共享 chunk 拆分形态（与 Linux 2.5.0 一致）
  const splitMain = [
    "import{A as prefix}from'./index-shared.js';",
    `const t=['https://api.typeless.com','${aesKey}','${hmacKey}','prod','2.5.0'];`,
    'function D(i){return t[i];}',
    'const host=D(0x0),a=D(0x1),b=D(0x2),e=D(0x3),dev=e!==\'prod\',v=D(0x4);',
    'void prefix;',
  ].join('\n');
  const splitAsar = buildAsar({
    '/dist/main/index.js': splitMain,
    '/dist/main/index-shared.js': "const i='linux_';export{i as A};",
  });
  const splitKeys = sec.extractSignatureKeys(splitAsar);
  assert.equal(splitKeys.platformPrefix, 'linux_');
  assert.equal(splitKeys.appVersion, '2.5.0');
});

test('Linux: browser-login 提供 Linux Chromium 浏览器候选路径', {
  skip: process.platform !== 'linux',
}, () => {
  const candidates = browserLogin.chromiumCandidates();
  assert.ok(candidates.some(c => c.exe === '/usr/bin/google-chrome-stable'));
  assert.ok(candidates.some(c => c.exe === '/usr/bin/chromium'));
});

test('Linux: toolkit-update 明确识别为源码手动更新模式而非 Windows 缺失包', async () => {
  assert.equal(assetNames('2.3.0', 'linux', null, 'x64', 'source'), null);
  const summary = releaseSummary({ html_url: 'https://example.invalid/r', body: 'notes', assets: [] }, '2.3.0', '2.2.1', 'linux', null, 'x64', 'source');
  assert.equal(summary.platform, 'linux');
  assert.equal(summary.available, true);
  assert.match(summary.error, /Linux/);

  const controller = createToolkitUpdateController({
    platform: 'linux',
    currentVersion: '2.2.1',
    fetchFn: async () => ({
      ok: true,
      json: async () => ({ tag_name: 'v2.3.0', html_url: 'https://example.invalid/r', body: 'notes', assets: [] }),
    }),
  });
  const checked = await controller.check();
  assert.equal(checked.platform, 'linux');
  assert.equal(checked.distribution, 'source');
  assert.equal(checked.state, 'manual-only');
  assert.equal(checked.update.manual_only, true);
  assert.match(checked.update.error, /Linux/);

  const upToDateController = createToolkitUpdateController({
    platform: 'linux',
    currentVersion: '2.2.1',
    fetchFn: async () => ({
      ok: true,
      json: async () => ({ tag_name: 'v2.2.1', html_url: 'https://example.invalid/r', body: 'notes', assets: [] }),
    }),
  });
  const upToDate = await upToDateController.check();
  assert.equal(upToDate.state, 'up-to-date');
  assert.equal(upToDate.error, null);
  assert.equal(upToDate.update.error, null);
});

test('Linux: onboarding 写入 userData.onboarding.linux 且只读目录拒绝弹窗补丁写入', {
  skip: process.platform !== 'linux',
}, t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-linux-common-'));
  const dataDir = path.join(tmp, 'data');
  const userDir = path.join(tmp, 'userdata');
  const appDir = path.join(tmp, 'readonly-app');
  const resDir = path.join(appDir, 'resources');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(userDir, { recursive: true });
  fs.mkdirSync(resDir, { recursive: true });

  const fakeExe = path.join(appDir, 'typeless');
  const fakeAsar = path.join(resDir, 'app.asar');
  fs.writeFileSync(fakeExe, 'fake-elf');
  fs.writeFileSync(fakeAsar, buildAsar({ '/package.json': JSON.stringify({ version: '2.5.0' }) }));
  fs.writeFileSync(path.join(userDir, 'app-storage.json'), JSON.stringify({ userData: { user_id: 'u-linux', onboarding: {} } }));
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    typeless_exe: fakeExe,
    userdata_dir: userDir,
    launch_args: ['--ozone-platform=x11'],
    launch_env: { ELECTRON_OZONE_PLATFORM_HINT: 'x11' },
  }));

  fs.chmodSync(fakeExe, 0o444);
  fs.chmodSync(fakeAsar, 0o444);
  fs.chmodSync(resDir, 0o555);
  fs.chmodSync(appDir, 0o555);
  t.after(() => {
    try { fs.chmodSync(appDir, 0o755); } catch (e) {}
    try { fs.chmodSync(resDir, 0o755); } catch (e) {}
    try { fs.chmodSync(fakeExe, 0o644); } catch (e) {}
    try { fs.chmodSync(fakeAsar, 0o644); } catch (e) {}
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const script = `
    process.env.TYPELESS_DATA_DIR = ${JSON.stringify(dataDir)};
    const C = require(${JSON.stringify(path.join(ROOT, 'lib', 'common.js'))});
    (async () => {
      const ob = C.applyOnboardingCompleteToLiveFiles();
      const writable = C.isPaywallWritable();
      let patchCode = null;
      try { await C.patchPaywall(); } catch (e) { patchCode = e.code || e.message; }
      const env = C.envInfo();
      process.stdout.write(JSON.stringify({ ob, writable, patchCode, platform: env.platform, launchArgs: C.config.launch_args, launchEnv: C.config.launch_env }));
    })();
  `;
  const out = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', cwd: ROOT });
  const result = JSON.parse(out.trim().split('\n').pop());

  assert.equal(result.platform, 'linux');
  assert.equal(result.ob.platform, 'linux');
  assert.equal(result.writable, false);
  assert.equal(result.patchCode, 'PAYWALL_UNSUPPORTED');
  assert.deepEqual(result.launchArgs, ['--ozone-platform=x11']);
  assert.deepEqual(result.launchEnv, { ELECTRON_OZONE_PLATFORM_HINT: 'x11' });

  const updatedStorage = JSON.parse(fs.readFileSync(path.join(userDir, 'app-storage.json'), 'utf8'));
  assert.equal(updatedStorage.userData.onboarding.linux.completed, true);
  assert.equal(updatedStorage.userData.onboarding.linux.app_version, '2.5.0');
});

test('Linux: withSilentLaunch 借用自启开关时清理临时生成的 autostart/typeless.desktop', {
  skip: process.platform !== 'linux',
}, t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-linux-autostart-'));
  const dataDir = path.join(tmp, 'data');
  const userDir = path.join(tmp, 'userdata');
  const xdgConfig = path.join(tmp, 'xdg');
  const autostartDir = path.join(xdgConfig, 'autostart');
  const autostartFile = path.join(autostartDir, 'typeless.desktop');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(userDir, { recursive: true });
  fs.mkdirSync(autostartDir, { recursive: true });
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ userdata_dir: userDir }));
  fs.writeFileSync(path.join(userDir, 'app-settings.json'), JSON.stringify({ launchAtSystemStartup: false }));

  const script = `
    process.env.TYPELESS_DATA_DIR = ${JSON.stringify(dataDir)};
    process.env.XDG_CONFIG_HOME = ${JSON.stringify(xdgConfig)};
    const fs = require('fs');
    const C = require(${JSON.stringify(path.join(ROOT, 'lib', 'common.js'))});
    (async () => {
      await C.withSilentLaunch(async () => {
        // 模拟 Typeless 借用期间误写出 autostart 文件
        fs.writeFileSync(${JSON.stringify(autostartFile)}, '[Desktop Entry]\\nName=Typeless\\n');
      });
      console.log(JSON.stringify({
        existsAfter: fs.existsSync(${JSON.stringify(autostartFile)}),
        setting: C.readAppSettings().launchAtSystemStartup,
      }));
    })();
  `;
  const out = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', cwd: ROOT });
  const res = JSON.parse(out.trim().split('\n').pop());
  assert.equal(res.existsAfter, false, '原本未开启自启时不应残留 autostart/typeless.desktop');
  assert.equal(res.setting, false, '结束后应恢复 launchAtSystemStartup=false');
});

test('Linux: 仅清理所选服务的设备账号，不触及其他服务或同服务的其他条目', {
  skip: process.platform !== 'linux',
}, () => {
  const script = `
    const calls = [];
    require('node:child_process').execFileSync = (cmd, args) => calls.push([cmd, ...args]);
    const { platform } = require('./lib/platform');
    platform.deleteDeviceCredential('custom.service');
    platform.deleteDeviceCredential();
    process.stdout.write(JSON.stringify(calls));
  `;
  const calls = JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: ROOT, encoding: 'utf8' }));
  assert.deepEqual(calls, ['custom.service', 'Typeless.deviceIdentifier'].map(service =>
    ['secret-tool', 'clear', 'service', service, 'account', 'Typeless.security.auth_key']));
});

test('Linux: matchLinuxTypelessPids 在包装脚本与无关应用共用 /usr/bin 时绝不误选其他进程', () => {
  const sharedProcesses = [
    { pid: 101, uid: 1000, argv: ['/usr/bin/typeless', '--system-startup-silent-launch'], exe: '/usr/bin/typeless' },
    { pid: 102, uid: 1000, argv: ['/usr/bin/vim', 'README.md'], exe: '/usr/bin/vim' },
    { pid: 103, uid: 1000, argv: ['/usr/bin/alacritty', '-e', 'zsh'], exe: '/usr/bin/alacritty' },
    { pid: 104, uid: 1000, argv: ['/usr/bin/bash', '/usr/bin/alacritty'], exe: '/usr/bin/bash' },
    { pid: 105, uid: 1000, argv: ['/usr/bin/node', '/home/demo/typeless-toolkit/manager.js'], exe: '/usr/bin/node' },
    { pid: 106, uid: 1000, argv: ['/opt/Typeless/typeless', '--type=renderer'], exe: '/opt/Typeless/typeless' },
    { pid: 107, uid: 1000, argv: ['/opt/Typeless/typeless', '/opt/Typeless/resources/app.asar.unpacked/dist/main/keyboard-helper-child-process.js'], exe: '/opt/Typeless/typeless' },
    { pid: 108, uid: 1000, argv: ['/opt/Typeless/chrome_crashpad_handler', '--monitor-self'], exe: '/opt/Typeless/chrome_crashpad_handler' },
    { pid: 110, uid: 1000, argv: ['/usr/bin/ark', '/opt/Typeless/resources/app.asar'], exe: '/usr/bin/ark' },
    { pid: 111, uid: 1000, argv: ['/opt/Other/typeless'], exe: '/opt/Other/typeless' },
    { pid: 112, uid: 1000, argv: ['/opt/Typeless/uninstaller'], exe: '/opt/Typeless/uninstaller' },
    { pid: 113, uid: 1000, argv: ['/opt/Typeless/typeless'], exe: '/opt/Other/typeless' },
    { pid: 114, uid: 1000, argv: ['/opt/Typeless/typeless'], exe: '/opt/Typeless/typeless' },
    { pid: 109, uid: 1001, argv: ['/usr/bin/typeless'], exe: '/usr/bin/typeless' },
  ];

  // 场景 1: /usr/bin/typeless 是无法静态解析到真实二进制的包装脚本，且系统未探测到专属 app.asar
  const unresolvedPids = P.matchLinuxTypelessPids('/usr/bin/typeless', sharedProcesses, {
    realBin: '/usr/bin/typeless',
    asarPath: '',
    asarExists: false,
    myUid: 1000,
    selfPid: 9999,
  });
  assert.deepEqual(unresolvedPids, [101]);

  // 场景 2: 非 typeless 命名的自定义包装脚本与无关应用同处共享目录
  const customShared = [
    { pid: 201, uid: 1000, argv: ['/tmp/shared-bin/my-launcher'], exe: '/tmp/shared-bin/my-launcher' },
    { pid: 202, uid: 1000, argv: ['/tmp/shared-bin/editor'], exe: '/tmp/shared-bin/editor' },
    { pid: 203, uid: 1000, argv: ['/tmp/shared-bin/terminal'], exe: '/tmp/shared-bin/terminal' },
  ];
  const customPids = P.matchLinuxTypelessPids('/tmp/shared-bin/my-launcher', customShared, {
    realBin: '/tmp/shared-bin/my-launcher',
    asarPath: '',
    asarExists: false,
    myUid: 1000,
    selfPid: 9999,
  });
  assert.deepEqual(customPids, [201]);

  // 场景 3: 指向专属安装目录 /opt/Typeless/typeless 时，应包含 crashpad 与子进程，但仍排除无关进程
  const dedicatedPids = P.matchLinuxTypelessPids('/opt/Typeless/typeless', sharedProcesses, {
    realBin: '/opt/Typeless/typeless',
    asarPath: '/opt/Typeless/resources/app.asar',
    asarExists: true,
    myUid: 1000,
    selfPid: 9999,
  });
  assert.deepEqual(dedicatedPids, [106, 107, 108, 114]);
});

test('Linux: 包装脚本场景下弹窗补丁重启验证失败时，事务完整回滚实际二进制与 app.asar', {
  skip: process.platform !== 'linux',
}, t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-linux-paywall-rollback-'));
  const dataDir = path.join(tmp, 'data');
  const userDir = path.join(tmp, 'userdata');
  const cacheDir = path.join(tmp, 'cache');
  const binDir = path.join(tmp, 'wrapper-bin');
  const appDir = path.join(tmp, 'opt', 'Typeless');
  const resDir = path.join(appDir, 'resources');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(userDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(resDir, { recursive: true });

  t.after(() => {
    try { fs.chmodSync(binDir, 0o755); } catch (e) {}
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 构造带完整 per-file SHA256 integrity 的可丢弃 app.asar
  const handlerSource = [
    "'onImportantNotification':notice=>{if(notice['type']==='paywall')mn(notice);}",
    "'onSessionInterrupt':(event,retry)=>{if(event['type']==='paywall')mn(event);}",
  ].join(',');
  const pkgBuf = Buffer.from(JSON.stringify({ name: 'Typeless', version: '2.5.0' }), 'utf8');
  const handlerBuf = Buffer.from(handlerSource, 'utf8');
  const handlerHash = crypto.createHash('sha256').update(handlerBuf).digest('hex');
  const pkgHash = crypto.createHash('sha256').update(pkgBuf).digest('hex');
  const headerObj = {
    files: {
      'package.json': {
        offset: '0',
        size: pkgBuf.length,
        integrity: { algorithm: 'SHA256', hash: pkgHash, blockSize: 4194304, blocks: [pkgHash] },
      },
      dist: {
        files: {
          renderer: {
            files: {
              'main.mjs': {
                offset: String(pkgBuf.length),
                size: handlerBuf.length,
                integrity: { algorithm: 'SHA256', hash: handlerHash, blockSize: 4194304, blocks: [handlerHash] },
              },
            },
          },
        },
      },
    },
  };
  const headerBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
  const oldHeaderHash = crypto.createHash('sha256').update(headerBuf).digest('hex');
  const pad = (16 + headerBuf.length) % 4 ? 4 - ((16 + headerBuf.length) % 4) : 0;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerBuf.length + 8 + pad, 4);
  prefix.writeUInt32LE(headerBuf.length + 4 + pad, 8);
  prefix.writeUInt32LE(headerBuf.length, 12);
  const origAsarBytes = Buffer.concat([prefix, headerBuf, Buffer.alloc(pad), pkgBuf, handlerBuf]);

  const asarFile = path.join(resDir, 'app.asar');
  const realBin = path.join(appDir, 'typeless');
  const wrapperExe = path.join(binDir, 'typeless-launch');
  const origBinBytes = Buffer.from(`FAKE-ELF-HEADER-${oldHeaderHash}-FAKE-ELF-TAIL`, 'utf8');
  const origWrapperBytes = Buffer.from(`#!/usr/bin/env bash\nexec "${realBin}" "$@"\n`, 'utf8');

  fs.writeFileSync(asarFile, origAsarBytes);
  fs.writeFileSync(realBin, origBinBytes, { mode: 0o755 });
  fs.writeFileSync(wrapperExe, origWrapperBytes, { mode: 0o755 });
  // 将包装脚本目录设为只读，进一步验证外层事务不会把回滚备份写到包装脚本目录
  fs.chmodSync(binDir, 0o555);

  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    typeless_exe: wrapperExe,
    userdata_dir: userDir,
    device_cache_dir: cacheDir,
    credential_target: 'typeless-toolkit-test-only',
    manager_port: 17941,
  }));

  const script = `
    const fs = require('node:fs');
    process.env.TYPELESS_DATA_DIR = ${JSON.stringify(dataDir)};
    const C = require(${JSON.stringify(path.join(ROOT, 'lib', 'common.js'))});
    const origPatch = C.patchPaywall;
    let patchedBinHex = null;
    let patchedAsarHex = null;
    Object.assign(C, {
      isTypelessRunning: () => false,
      killTypeless: () => {},
      stopTypelessForFileWrite: async () => {},
      launchTypeless: async () => {},
      sleep: async () => {},
      patchPaywall: async (...args) => {
        const res = await origPatch(...args);
        patchedBinHex = fs.readFileSync(${JSON.stringify(realBin)}).toString('hex');
        patchedAsarHex = fs.readFileSync(${JSON.stringify(asarFile)}).toString('hex');
        return res;
      },
    });
    const { runPaywallPatchTransaction } = require(${JSON.stringify(path.join(ROOT, 'manager.js'))});
    (async () => {
      let errMsg = '';
      try {
        await runPaywallPatchTransaction({ reason: 'test-rollback' });
      } catch (e) {
        errMsg = e.message || String(e);
      }
      process.stdout.write(JSON.stringify({
        errMsg,
        patchedBinHex,
        patchedAsarHex,
        rollbackBinLeft: fs.existsSync(${JSON.stringify(realBin + '.toolkit-rollback')}),
        rollbackAsarLeft: fs.existsSync(${JSON.stringify(asarFile + '.toolkit-rollback')}),
        rollbackWrapperLeft: fs.existsSync(${JSON.stringify(wrapperExe + '.toolkit-rollback')}),
      }));
    })();
  `;
  const out = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', cwd: ROOT });
  const res = JSON.parse(out.trim().split('\n').pop());

  assert.match(res.errMsg, /Typeless 补丁后未能正常启动/);
  assert.ok(res.patchedBinHex && res.patchedBinHex !== origBinBytes.toString('hex'), '补丁阶段应真实改写了目标二进制文件');
  assert.ok(res.patchedAsarHex && res.patchedAsarHex !== origAsarBytes.toString('hex'), '补丁阶段应真实改写了 app.asar');
  assert.equal(Buffer.compare(fs.readFileSync(realBin), origBinBytes), 0, '重启验证失败后，实际二进制文件必须逐字节回滚到补丁前');
  assert.equal(Buffer.compare(fs.readFileSync(asarFile), origAsarBytes), 0, '重启验证失败后，app.asar 必须逐字节回滚到补丁前');
  assert.equal(Buffer.compare(fs.readFileSync(wrapperExe), origWrapperBytes), 0, '包装脚本应保持原样');
  assert.equal(res.rollbackBinLeft, false);
  assert.equal(res.rollbackAsarLeft, false);
  assert.equal(res.rollbackWrapperLeft, false);
});
