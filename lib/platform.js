/**
 * 平台适配层 —— 隔离 Windows / macOS 的进程、路径、凭据、原始文件复制、重签名差异。
 *
 * 设计:common.js 只调用本模块暴露的 PLAT.xxx(),不再直接写 taskkill/cmdkey/cmd copy 等
 *   平台专有命令。Windows 分支与历史行为字节级等价;macOS 分支基于真实 Mac(Typeless 2.0)实测。
 *
 * macOS 实测要点(Typeless 2.0.0 / Electron 33, Bundle ID now.typeless.desktop):
 *   - 用户数据目录:~/Library/Application Support/Typeless(按平台固定,不探测 Windows 的 Typeless.exe)
 *   - 设备缓存:~/Library/Application Support/now.typeless.desktop/device.cache
 *   - Keychain 服务名:now.typeless.desktop.deviceIdentifier
 *   - 从 Dock/Finder 启动不会带 --remote-debugging-port,管理器需主动以调试端口重启
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const net = require('net');
const { execFileSync, execSync, spawn, spawnSync } = require('child_process');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const IS_LINUX = process.platform === 'linux';

const HOME = os.homedir();
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const APPSUPPORT = path.join(HOME, 'Library', 'Application Support'); // macOS 用户数据根
const XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME || path.join(HOME, '.config'); // Linux XDG 配置根

// 在若干候选(相对 base)里选第一个已存在的;都不存在则返回首个(作为默认/待创建路径)
function firstExisting(base, rels) {
  for (const r of rels) { const p = path.join(base, r); try { if (fs.existsSync(p)) return p; } catch (e) {} }
  return path.join(base, rels[0]);
}

function firstExistingAbs(paths) {
  for (const p of paths) { try { if (fs.existsSync(p)) return p; } catch (e) {} }
  return paths[0];
}

// ---------- 跨平台工具函数 ----------

// 检测 exe 对应的进程是否在运行
function isProcessRunning(exe) {
  const exeName = path.basename(exe);
  try {
    if (IS_WIN) {
      const out = execSync(`tasklist /FI "IMAGENAME eq ${exeName}" /NH`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      return out.toLowerCase().includes(exeName.toLowerCase());
    } else {
      execFileSync('/usr/bin/pgrep', ['-x', exeName], { stdio: 'ignore' });
      return true;
    }
  } catch (e) { return false; }
}

// detached 子进程的启动错误通过异步 error 事件报告，单靠 try/catch 接不住。
// 始终挂载监听器，避免 EACCES 等启动失败直接带崩管理器后端。
function macLaunchSpec(exe, args, options) {
  const appBundle = appBundleForExecutable(exe);
  // -g: 不抢前台焦点（等价 NSWorkspace.activates = false）。静默切号时用它，
  //     否则 Typeless 重启会把主窗口抢到用户眼前（issue #54）。
  const openArgs = options && options.noActivate ? ['-n', '-g', appBundle] : ['-n', appBundle];
  if (args && args.length) openArgs.push('--args', ...args);
  return {
    file: '/usr/bin/open',
    args: openArgs,
    options: { stdio: 'ignore' },
    waitForExit: true,
  };
}

function appSpawnSpec(exe, args, options) {
  if (IS_MAC) return macLaunchSpec(exe, args || [], options);
  if (!IS_WIN) {
    const env = options && options.launchEnv && typeof options.launchEnv === 'object'
      ? { ...process.env, ...options.launchEnv }
      : process.env;
    return { file: exe, args: args || [], options: { detached: true, stdio: 'ignore', env } };
  }
  // 本机 Electron 安装在用户目录时，Node 直接 spawn/cmd start 可能收到 EACCES。
  // 交给 Windows PowerShell 的 Start-Process（ShellExecute）启动，并用 base64 传值避免转义问题。
  const encode = value => Buffer.from(String(value), 'utf8').toString('base64');
  const exe64 = encode(exe);
  const workDir64 = encode(path.dirname(exe));
  const args64 = encode((args || []).join(' '));
  // 静默启动时补 -WindowStyle Hidden：只影响控制台窗口的显示，
  // Typeless 自身的窗口是否出现仍由 --system-startup-silent-launch 决定。
  const style = options && options.noActivate ? ' -WindowStyle Hidden' : '';
  const script = [
    '$ErrorActionPreference="Stop"',
    '$exe=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("' + exe64 + '"))',
    '$wd=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("' + workDir64 + '"))',
    '$argLine=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("' + args64 + '"))',
    'if($argLine){Start-Process -FilePath $exe -WorkingDirectory $wd' + style + ' -ArgumentList $argLine}else{Start-Process -FilePath $exe -WorkingDirectory $wd' + style + '}',
  ].join(';');
  return {
    file: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    options: { stdio: 'ignore', windowsHide: true },
  };
}

function spawnDetachedSafe(exe, args, options) {
  const spec = appSpawnSpec(exe, args, options);
  const child = spawn(spec.file, spec.args, spec.options);
  child.on('error', () => {});
  child.unref();
  return child;
}

function spawnDetachedChecked(exe, args, options) {
  return new Promise((resolve, reject) => {
    const spec = appSpawnSpec(exe, args, options);
    const child = spawn(spec.file, spec.args, spec.options);
    let settled = false;
    child.once('spawn', () => {
      if (!IS_WIN && !spec.waitForExit) {
        settled = true;
        child.unref();
        resolve();
      }
    });
    child.once('exit', code => {
      if (settled || (!IS_WIN && !spec.waitForExit)) return;
      settled = true;
      if (code === 0) resolve();
      else reject(new Error((IS_MAC ? 'macOS LaunchServices' : 'Windows Start-Process') + ' 启动失败，退出码 ' + code));
    });
    child.on('error', error => {
      if (!settled) { settled = true; reject(error); }
    });
  });
}

async function launchCheckedWithRetry(exe, args, options) {
  let lastError;
  for (let i = 0; i < 5; i++) {
    try { await spawnDetachedChecked(exe, args, options); return; }
    catch (e) { lastError = e; await sleep(800); }
  }
  throw new Error('无法启动 Typeless: ' + (lastError?.message || '未知错误'));
}

// 杀进程 + 用调试端口重新启动(用于抓 token)。成功后返回实际使用的端口
// (配置端口被占用时会自动避让到空闲端口,调用方需用返回值继续 CDP 流程)。
async function taskRestartWithDebug(exe, cdpPort, userDataDir, launchOptions = {}) {
  platform.killApp(exe, userDataDir);
  const stillRunning = () => platform.isAppRunning(exe);
  // 必须真正等待旧进程退出。旧实现漏了 await，会让新旧实例争抢锁并卡住主窗口。
  for (let i = 0; i < 50; i++) {
    if (!stillRunning()) break;
    await sleep(100);
  }
  if (stillRunning()) throw new Error('无法关闭 Typeless，请手动退出后重试');

  await sleep(400);
  // 调试端口避让:配置端口被占时 Chromium 会静默换随机端口,这里主动跳开避免死等。
  const preferredPort = Number(cdpPort) || 9222;
  const usePort = await findFreePort(preferredPort);
  const debugArgs = [`--remote-debugging-port=${usePort}`];
  if (IS_MAC) debugArgs.push(`--user-data-dir=${userDataDir || mac.userDataDir()}`);
  else if (IS_LINUX) {
    const customArgs = Array.isArray(launchOptions.launchArgs) ? launchOptions.launchArgs : [];
    debugArgs.unshift(...customArgs);
    if (userDataDir && path.resolve(userDataDir) !== path.resolve(linux.userDataDir())) {
      debugArgs.push(`--user-data-dir=${userDataDir}`);
    }
  }
  await launchCheckedWithRetry(exe, debugArgs, launchOptions);

  // 等调试端口就绪，超时必须报错，交给上层 finally 恢复普通模式。
  for (let i = 0; i < 30; i++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 800);
    try {
      const response = await fetch(`http://127.0.0.1:${usePort}/json/version`, { signal: controller.signal });
      if (response.ok) return usePort;
    } catch (e) {
    } finally {
      clearTimeout(timer);
    }
    await sleep(400);
  }
  // 超时诊断:区分「端口被占」与「Typeless 没起来」,方便用户定位。
  const still = stillRunning();
  const occupied = await portOccupied(usePort);
  throw new Error(
    'Typeless 调试端口启动超时' +
    (usePort !== preferredPort ? `(配置端口 ${preferredPort} 被占用,已避让到 ${usePort})` : '') +
    (still ? ';Typeless 进程仍在运行,可能未监听调试端口' : ';Typeless 进程未在运行') +
    (occupied ? `;端口 ${usePort} 当前被其他程序占用` : '') +
    '。请确认 Typeless 能正常启动,或换一个 cdp_port 后重试'
  );
}

// 恢复干净模式:杀掉带调试端口的 Typeless;如果之前它在跑,重新干净启动
async function taskRestartClean(exe, wasRunning, userDataDir, launchOptions = {}) {
  platform.killApp(exe, userDataDir);
  const stillRunning = () => platform.isAppRunning(exe);
  for (let i = 0; i < 50; i++) {
    if (!stillRunning()) break;
    await sleep(100);
  }
  if (!wasRunning) return; // 之前没在跑，不需要重启
  await sleep(400);
  const cleanArgs = IS_MAC
    ? [`--user-data-dir=${userDataDir || mac.userDataDir()}`]
    : (IS_LINUX ? linuxLaunchArgs(null, userDataDir, null, launchOptions.launchArgs) : []);
  await launchCheckedWithRetry(exe, cleanArgs, launchOptions);
  for (let i = 0; i < 20; i++) {
    if (stillRunning()) return;
    await sleep(250);
  }
  throw new Error('Typeless 普通模式重启超时');
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// TCP 端口占用探测(不含超时的裸 connect 会在 Windows 上挂很久,必须用短超时)
function portOccupied(port, timeoutMs = 500) {
  return new Promise(resolve => {
    const socket = new net.Socket();
    let done = false;
    const finish = value => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch (e) {}
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    try { socket.connect(port, '127.0.0.1'); } catch (e) { finish(false); }
  });
}

// 在[preferred, preferred+step, ...]里挑一个未被占用的端口,用于 CDP 调试端口避让。
// 配置的 cdp_port 可能被浏览器/其他工具占用;Chromium 占位时静默换随机端口,
// 工具却仍死等配置端口,导致「调试端口启动超时」。这里主动探测并跳开。
async function findFreePort(preferred, step = 1, attempts = 20) {
  for (let i = 0; i < attempts; i++) {
    const candidate = preferred + i * step;
    if (candidate < 0 || candidate > 65535) break;
    if (!(await portOccupied(candidate))) return candidate;
  }
  return preferred; // 全部被占,返回原值,交给上层超时报错
}

function commandFailureMessage(error) {
  const output = [error && error.stderr, error && error.stdout]
    .map(value => Buffer.isBuffer(value) ? value.toString('utf8') : String(value || ''))
    .map(value => value.trim())
    .filter(Boolean)
    .join(' | ');
  return (error && error.message ? error.message : String(error)) + (output ? ';' + output : '');
}

function appBundleForExecutable(exe) {
  const marker = `${path.sep}Contents${path.sep}`;
  const index = String(exe || '').indexOf(marker);
  if (index < 0) throw new Error('无法从 Typeless 可执行文件路径定位 .app Bundle:' + exe);
  return String(exe).slice(0, index);
}

function appBundleProcessPattern(exe) {
  return appBundleForExecutable(exe) + path.sep;
}

function macCodeRequirement(codePath) {
  const target = String(codePath || '').includes(`${path.sep}Contents${path.sep}`)
    ? appBundleForExecutable(codePath)
    : codePath;
  const result = spawnSync('/usr/bin/codesign', ['-d', '-r-', target], { encoding: 'utf8' });
  const output = `${result.stdout || ''}\n${result.stderr || ''}`;
  const requirement = output.split(/\r?\n/).find(line => /designated\s*=>/.test(line));
  if (result.status !== 0 || !requirement) {
    throw new Error('无法读取 macOS 代码身份:' + (output.trim() || `codesign exit ${result.status}`));
  }
  return requirement.trim();
}

function permissionIdentityChanged(previous, current) {
  const before = String(previous || '').trim();
  const after = String(current || '').trim();
  return !!before && !!after && before !== after;
}

function isMacAppBundleRunning(exe) {
  try {
    execFileSync('/usr/bin/pgrep', ['-f', appBundleProcessPattern(exe)], { stdio: 'ignore' });
    return true;
  } catch (error) { return false; }
}

function macLaunchArgs(cdpPort, userDataDir, extraArgs) {
  const args = [`--user-data-dir=${userDataDir || mac.userDataDir()}`];
  if (cdpPort) args.unshift(`--remote-debugging-port=${cdpPort}`);
  if (Array.isArray(extraArgs)) args.push(...extraArgs);
  return args;
}

function copyMacAppBundle(src, dst) {
  try {
    // APFS clone 优先：完整保留签名/xattr，且初始几乎不额外占用磁盘。
    execFileSync('/bin/cp', ['-cR', src, dst], { stdio: 'ignore' });
  } catch (cloneError) {
    // 非 APFS 或 clone 不可用时退回 ditto，仍保留资源叉与扩展属性。
    execFileSync('/usr/bin/ditto', [src, dst], { stdio: 'ignore' });
  }
}

function verifyMacAppBundle(appBundle) {
  execFileSync('/usr/bin/codesign', [
    '--verify', '--deep', '--strict', '--verbose=2', appBundle,
  ], { stdio: 'ignore' });
  return { verified: true, app: appBundle };
}

function macRootEntitlements(appBundle) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'typeless-entitlements-'));
  const entitlementsFile = path.join(tempDir, 'root-entitlements.plist');
  try {
    const xml = execFileSync('/usr/bin/codesign', [
      '-d', '--entitlements', ':-', appBundle,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    fs.writeFileSync(entitlementsFile, xml, { encoding: 'utf8', mode: 0o600 });
    try {
      execFileSync('/usr/libexec/PlistBuddy', [
        '-c', 'Set :com.apple.security.cs.disable-library-validation true', entitlementsFile,
      ], { stdio: 'ignore' });
    } catch (error) {
      execFileSync('/usr/libexec/PlistBuddy', [
        '-c', 'Add :com.apple.security.cs.disable-library-validation bool true', entitlementsFile,
      ], { stdio: 'ignore' });
    }
    return { tempDir, entitlementsFile };
  } catch (error) {
    try { fs.unlinkSync(entitlementsFile); } catch (e) {}
    try { fs.rmdirSync(tempDir); } catch (e) {}
    throw new Error('读取或扩展 Typeless 权限失败:' + commandFailureMessage(error));
  }
}

function cleanupMacEntitlements(temp) {
  if (!temp) return;
  try { fs.unlinkSync(temp.entitlementsFile); } catch (e) {}
  try { fs.rmdirSync(temp.tempDir); } catch (e) {}
}

/**
 * 读取 PE 文件的 ProductVersion(如 2.10.0.137)并归一化成 2.10.0。
 * 路径用 base64 传给 PowerShell,避免中文路径/引号带来的转义问题。
 */
function windowsExeVersion(exe) {
  const encoded = Buffer.from(String(exe), 'utf8').toString('base64');
  const script = [
    '$ErrorActionPreference="Stop"',
    '$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("' + encoded + '"))',
    '$i=(Get-Item -LiteralPath $p).VersionInfo',
    'if($i.ProductVersion){$i.ProductVersion}else{$i.FileVersion}',
  ].join(';');
  const out = execFileSync(
    path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { encoding: 'utf8', windowsHide: true, timeout: 8000 },
  ).trim();
  const match = out.match(/\d+\.\d+\.\d+/);
  if (!match) throw new Error('无法从可执行文件读取版本号:' + out.slice(0, 120));
  return match[0];
}

// 版本号按 exe 路径 + 修改时间缓存:签名密钥的指纹校验也会用到,避免重复起进程
let winVersionCache = { key: '', version: '' };
let linuxVersionCache = { key: '', version: '' };

/** 从 app.asar 的 header 中只读提取 package.json 的 version 字段 */
function readAsarPackageVersion(asarPath) {
  if (!asarPath || !fs.existsSync(asarPath)) throw new Error('Typeless app.asar 不存在:' + asarPath);
  const fd = fs.openSync(asarPath, 'r');
  try {
    const prefix = Buffer.alloc(16);
    if (fs.readSync(fd, prefix, 0, 16, 0) < 16) throw new Error('app.asar 头部不完整');
    const headerLen = prefix.readUInt32LE(12);
    if (!headerLen || headerLen > 64 * 1024 * 1024) throw new Error('app.asar header 长度异常');
    const headerBuf = Buffer.alloc(headerLen);
    if (fs.readSync(fd, headerBuf, 0, headerLen, 16) < headerLen) throw new Error('app.asar header 读取不完整');
    const header = JSON.parse(headerBuf.toString('utf8'));
    const pkgNode = header && header.files && header.files['package.json'];
    if (!pkgNode || pkgNode.offset === undefined || !pkgNode.size) {
      throw new Error('app.asar 缺少 package.json');
    }
    const dataStart = 16 + headerLen + ((16 + headerLen) % 4 ? (4 - ((16 + headerLen) % 4)) : 0);
    const pkgBuf = Buffer.alloc(pkgNode.size);
    fs.readSync(fd, pkgBuf, 0, pkgNode.size, dataStart + Number(pkgNode.offset));
    const pkg = JSON.parse(pkgBuf.toString('utf8'));
    const match = String(pkg && pkg.version || '').match(/\d+\.\d+\.\d+/);
    if (!match) throw new Error('app.asar package.json 缺少有效版本号');
    return match[0];
  } finally {
    try { fs.closeSync(fd); } catch (e) {}
  }
}

function linuxExeCandidates(homeDir = HOME) {
  return [
    '/opt/Typeless/typeless',
    '/usr/lib/typeless/typeless',
    '/usr/share/typeless/typeless',
    path.join(homeDir, '.local', 'opt', 'Typeless', 'typeless'),
    '/usr/bin/typeless',
  ];
}

/**
 * 解析 Linux 上 Typeless 的真实二进制路径：
 *   1) 自动解开 /usr/bin/typeless 等符号链接；
 *   2) 若配置指向 shell 包装脚本（如 `exec /opt/Typeless/typeless ...`），尝试提取目标二进制路径；
 *   3) 否则保持原路径返回。
 */
function resolveLinuxBinaryPath(exe) {
  if (!exe) return '';
  let resolved = String(exe);
  try { resolved = fs.realpathSync(resolved); } catch (e) {}
  try {
    const stat = fs.statSync(resolved);
    if (stat.isFile() && stat.size > 0 && stat.size < 32768) {
      const text = fs.readFileSync(resolved, 'utf8');
      if (text.startsWith('#!')) {
        const match = text.match(/\bexec\s+(?:"([^"]+)"|'([^']+)'|(\S+))/);
        const target = match && (match[1] || match[2] || match[3]);
        if (target && path.isAbsolute(target) && fs.existsSync(target)) {
          try { return fs.realpathSync(target); } catch (e) { return target; }
        }
      }
    }
  } catch (e) {}
  return resolved;
}

function resolveLinuxAsarPath(exe, homeDir = HOME) {
  const candidates = [];
  const push = p => { if (p && !candidates.includes(p)) candidates.push(p); };
  if (exe) {
    const realBin = resolveLinuxBinaryPath(exe);
    if (realBin) push(path.join(path.dirname(realBin), 'resources', 'app.asar'));
    push(path.join(path.dirname(exe), 'resources', 'app.asar'));
    // 仅当调用方传入系统 PATH 包装入口（如 /usr/bin/typeless）且静态提取未能定位真实安装目录时，
    // 才回退探测标准系统安装位置；对显式指定的自定义或测试路径绝不跨目录回退，避免误读本机其他安装。
    const isSystemBinWrapper = exe === '/usr/bin/typeless' || exe === '/usr/local/bin/typeless';
    if (!isSystemBinWrapper) return firstExistingAbs(candidates);
  }
  for (const candExe of linuxExeCandidates(homeDir)) {
    if (candExe === '/usr/bin/typeless') continue;
    push(path.join(path.dirname(candExe), 'resources', 'app.asar'));
  }
  return firstExistingAbs(candidates);
}

/** 构造 Linux 启动参数：保留自定义 launchArgs，可选调试端口、自定义 userdata_dir 与静默参数 */
function linuxLaunchArgs(cdpPort, userDataDir, extraArgs, launchArgs) {
  const args = [];
  if (Array.isArray(launchArgs)) {
    for (const item of launchArgs) {
      if (typeof item === 'string' && item) args.push(item);
    }
  }
  if (cdpPort) args.push(`--remote-debugging-port=${cdpPort}`);
  if (userDataDir && path.resolve(userDataDir) !== path.resolve(path.join(XDG_CONFIG_HOME, 'Typeless'))) {
    args.push(`--user-data-dir=${userDataDir}`);
  }
  if (Array.isArray(extraArgs)) {
    for (const item of extraArgs) {
      if (typeof item === 'string' && item) args.push(item);
    }
  }
  return args;
}

function isDedicatedTypelessDir(dir) {
  if (!dir) return false;
  return path.basename(path.resolve(dir)).toLowerCase().includes('typeless');
}

/**
 * 在给定的进程列表中筛选属于目标 Typeless 安装的 PID。
 * 拆为纯函数便于在测试中传入隔离进程表，防止共享目录（如 /usr/bin）中的无关应用被误选。
 */
function matchLinuxTypelessPids(exe, processes, options = {}) {
  const realBin = options.realBin !== undefined ? options.realBin : resolveLinuxBinaryPath(exe);
  const homeDir = options.homeDir || HOME;
  const selfPid = options.selfPid !== undefined ? options.selfPid : process.pid;
  const myUid = options.myUid !== undefined
    ? options.myUid
    : (typeof process.getuid === 'function' ? process.getuid() : null);

  const exactTargets = new Set([realBin, exe].filter(Boolean));
  const realBinDir = realBin ? path.dirname(realBin) : '';
  let dedicatedAppDir = isDedicatedTypelessDir(realBinDir) ? realBinDir : '';
  if (!dedicatedAppDir && exe) {
    const asarPath = options.asarPath !== undefined ? options.asarPath : resolveLinuxAsarPath(exe, homeDir);
    if (asarPath && (options.asarExists !== undefined ? options.asarExists : fs.existsSync(asarPath))) {
      const candidateDir = path.dirname(path.dirname(asarPath));
      if (isDedicatedTypelessDir(candidateDir)) dedicatedAppDir = candidateDir;
    }
  }
  const dedicatedPrefix = dedicatedAppDir ? dedicatedAppDir + path.sep : '';
  const asarHint = dedicatedAppDir
    ? path.join(dedicatedAppDir, 'resources', 'app.asar')
    : (realBinDir ? path.join(realBinDir, 'resources', 'app.asar') : '');

  const exeNames = new Set([
    realBin && path.basename(realBin).toLowerCase(),
    exe && path.basename(exe).toLowerCase(),
  ].filter(Boolean));
  const allowBasenameTypeless = exeNames.has('typeless');

  const pids = [];
  for (const proc of processes || []) {
    if (!proc || typeof proc.pid !== 'number' || proc.pid === selfPid) continue;
    if (myUid !== null && proc.uid !== undefined && proc.uid !== myUid) continue;
    const argv = Array.isArray(proc.argv) ? proc.argv.filter(Boolean) : [];
    if (!argv.length) continue;
    const argv0 = String(argv[0]);
    const procExe = proc.exe ? String(proc.exe) : '';
    const joined = argv.join(' ');
    if (joined.includes('typeless-toolkit') || joined.includes('manager.js')) continue;

    const matchesExe = exactTargets.has(argv0)
      || (procExe && exactTargets.has(procExe))
      || (dedicatedPrefix && (argv0.startsWith(dedicatedPrefix) || (procExe && procExe.startsWith(dedicatedPrefix))))
      || (asarHint && joined.includes(asarHint))
      || (allowBasenameTypeless && (
        path.basename(argv0).toLowerCase() === 'typeless'
        || (procExe && path.basename(procExe).toLowerCase() === 'typeless')
      ));
    if (matchesExe) pids.push(proc.pid);
  }
  return pids;
}

/**
 * 通过 Linux /proc 精准定位本用户的 Typeless 进程（主进程与原生/键盘子进程）。
 * 不依赖 pgrep/pkill，也绝不会误伤 typeless-toolkit 自身或与启动脚本同目录的无关应用。
 */
function findLinuxTypelessPids(exe, options = {}) {
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  let entries;
  try { entries = fs.readdirSync('/proc'); } catch (e) { return []; }
  const processes = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    const procDir = `/proc/${name}`;
    try {
      const uid = fs.statSync(procDir).uid;
      if (myUid !== null && uid !== myUid) continue;
      const raw = fs.readFileSync(`${procDir}/cmdline`);
      if (!raw.length) continue;
      const argv = raw.toString('utf8').split('\0').filter(Boolean);
      if (!argv.length) continue;
      let procExe = '';
      try { procExe = fs.readlinkSync(`${procDir}/exe`).replace(/ \(deleted\)$/, ''); } catch (_) {}
      processes.push({ pid, uid, argv, exe: procExe });
    } catch (e) {}
  }
  return matchLinuxTypelessPids(exe, processes, { ...options, myUid });
}

function removeSingletonLocks(userDataDir) {
  try {
    if (!userDataDir) return;
    for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
      const p = path.join(userDataDir, name);
      try {
        const st = fs.lstatSync(p);
        if (st.isSymbolicLink() || st.isFile() || st.isSocket()) fs.unlinkSync(p);
      } catch (e) {}
    }
  } catch (e) {}
}

// ---------- Linux(基于 Typeless 2.5.0 Linux 实机实测: /opt/Typeless + ~/.config/Typeless + libsecret) ----------
const linux = {
  os: 'linux',
  processName: 'typeless',
  authAppName() { return 'typeless_webapp'; },
  appVersion(exe) {
    const asarPath = this.asarPathFor(exe);
    if (!asarPath) throw new Error('未指定 Typeless app.asar');
    let stamp = 0;
    try { stamp = fs.statSync(asarPath).mtimeMs; } catch (e) { throw new Error('Typeless app.asar 不存在:' + asarPath); }
    const key = asarPath + '|' + stamp;
    if (linuxVersionCache.key === key && linuxVersionCache.version) return linuxVersionCache.version;
    const version = readAsarPackageVersion(asarPath);
    linuxVersionCache = { key, version };
    return version;
  },
  exeCandidates() { return linuxExeCandidates(HOME); },
  userDataDir() { return path.join(XDG_CONFIG_HOME, 'Typeless'); },
  deviceCacheDir() {
    return firstExistingAbs([
      path.join(XDG_CONFIG_HOME, 'Typeless', 'Cache'),
      path.join(XDG_CONFIG_HOME, 'now.typeless.desktop'),
    ]);
  },
  // libUtilHelper.so 通过 libsecret (org.freedesktop.secrets) 写入:
  //   xdg:schema=com.typeless.device.identifier, service=Typeless.deviceIdentifier, account=Typeless.security.auth_key
  credentialTarget() { return 'Typeless.deviceIdentifier'; },
  asarPathFor(exe) { return resolveLinuxAsarPath(exe, HOME); },
  binaryPathFor(exe) { return resolveLinuxBinaryPath(exe); },
  isAppRunning(exe) { return findLinuxTypelessPids(exe).length > 0; },
  killApp(exe, userDataDir) {
    const initial = findLinuxTypelessPids(exe);
    for (const pid of initial) {
      try { process.kill(pid, 'SIGTERM'); } catch (e) {}
    }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (!findLinuxTypelessPids(exe).length) break;
      try { execFileSync('/bin/sleep', ['0.1'], { stdio: 'ignore' }); } catch (_) { break; }
    }
    for (const pid of findLinuxTypelessPids(exe)) {
      try { process.kill(pid, 'SIGKILL'); } catch (e) {}
    }
    removeSingletonLocks(userDataDir || this.userDataDir());
  },
  async launchApp(exe, cdpPort, extraArgs, options) {
    const userDataDir = (options && options.userDataDir) || linux.userDataDir();
    const args = linuxLaunchArgs(cdpPort, userDataDir, extraArgs, options && options.launchArgs);
    return spawnDetachedChecked(exe, args, options);
  },
  deleteDeviceCredential(target) {
    const services = [...new Set([
      target,
      'Typeless.deviceIdentifier',
      'now.typeless.desktop.deviceIdentifier',
    ].filter(Boolean))];
    for (const service of services) {
      try {
        execFileSync('secret-tool', ['clear', 'service', service, 'account', 'Typeless.security.auth_key'], {
          stdio: 'ignore', timeout: 5000,
        });
      } catch (e) {}
      try {
        execFileSync('secret-tool', ['clear', 'service', service], {
          stdio: 'ignore', timeout: 5000,
        });
      } catch (e) {}
    }
  },
  copyRaw(src, dst) { fs.copyFileSync(src, dst); },
  resignApp() { return { skipped: true, reason: 'linux-no-resign-needed' }; },
  resetPrivacyPermissions() { return { skipped: true, reason: 'linux-no-tcc' }; },
  restartWithDebug: (e, p, u, o) => taskRestartWithDebug(e, p, u, o),
  restartClean: (e, w, u, o) => taskRestartClean(e, w, u, o),
};

// ---------- Windows(保持与历史行为等价) ----------
const win = {
  os: 'windows',
  processName: 'Typeless.exe',
  authAppName() { return 'typeless_webapp'; },
  /**
   * 客户端版本号。签名头里的 X-App-Version 必须与真实客户端一致,
   * 否则服务端返回 101010100(client-side error)。
   * 旧实现只有 macOS 分支实现了本方法,Windows 上恒返回空串,
   * 版本号于是回落到字符串池里的旧值(2.8.0),Typeless 升级后就失效了。
   */
  appVersion(exe) {
    if (!exe) throw new Error('未指定 Typeless 可执行文件');
    let stamp = 0;
    try { stamp = fs.statSync(exe).mtimeMs; } catch (e) { throw new Error('Typeless 可执行文件不存在:' + exe); }
    const key = exe + '|' + stamp;
    if (winVersionCache.key === key && winVersionCache.version) return winVersionCache.version;
    const version = windowsExeVersion(exe);
    winVersionCache = { key, version };
    return version;
  },
  // 默认安装路径候选(config.typeless_exe / 环境变量优先,在 common.js 里处理)
  exeCandidates() { return [path.join(LOCALAPPDATA, 'Programs', 'Typeless', 'Typeless.exe')]; },
  userDataDir() { return path.join(APPDATA, 'Typeless.exe'); },
  deviceCacheDir() { return path.join(APPDATA, 'Typeless', 'Cache'); },
  credentialTarget() { return 'Typeless.deviceIdentifier'; },
  // app.asar 在 exe 同级 resources/ 下
  asarPathFor(exe) { return path.join(path.dirname(exe), 'resources', 'app.asar'); },
  // 内嵌整头 SHA256 的可执行文件:PE exe 自身
  binaryPathFor(exe) { return exe; },
  killApp(exe, userDataDir) {
    try { execSync('taskkill /F /IM Typeless.exe', { stdio: 'ignore' }); } catch (e) {}
    // 清掉可能残留的单实例锁(与 mac 分支一致)。Chromium 进程死后 SingletonLock
    // 仍占着会让新实例立即退出,表现为「调试端口启动超时」。
    try {
      const ud = userDataDir || this.userDataDir();
      for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
        const p = path.join(ud, name);
        try {
          const st = fs.lstatSync(p);
          if (st.isSymbolicLink() || st.isFile()) fs.unlinkSync(p);
        } catch (e) {}
      }
    } catch (e) {}
  },
  // 返回 Promise:spawn 失败(EACCES/ENOENT)会 reject,避免 Uncaught Exception
  // 启动 Typeless。extraArgs 是传给 Typeless 的附加参数（如静默启动标记），
  // 与 cdpPort 分开——旧实现把两者混在一个形参里，导致静默标记被拼进调试端口。
  launchApp(exe, cdpPort, extraArgs, options) {
    const args = cdpPort ? [`--remote-debugging-port=${cdpPort}`] : [];
    if (Array.isArray(extraArgs)) args.push(...extraArgs);
    return spawnDetachedSafe(exe, args, options);
  },
  // 删 Windows 凭据管理器里的设备 ID
  deleteDeviceCredential(target) { try { execFileSync('cmdkey', [`/delete:${target}`], { stdio: 'ignore' }); } catch (e) {} },
  // 原样复制:Windows 打包版 fs 被 asar hook 拦,用 cmd copy 绕过(见 packaging 备忘)
  copyRaw(src, dst) { execSync(`cmd /c chcp 65001 >nul & copy /b /y "${src}" "${dst}"`, { stdio: 'ignore' }); },
  // Windows 改 exe 让 Authenticode 签名失效,但本机仍可运行,无需重签名
  resignApp() { return { skipped: true, reason: 'windows-no-resign-needed' }; },
  resetPrivacyPermissions() { return { skipped: true, reason: 'windows-no-tcc' }; },
  // 跨平台工具:进程检测 / 调试端口重启 / 干净重启
  isAppRunning: e => isProcessRunning(e),
  restartWithDebug: (e, p, u) => taskRestartWithDebug(e, p, u),
  restartClean: (e, w, u) => taskRestartClean(e, w, u),
};

// ---------- macOS(基于 Typeless 2.0 真实 Mac 实测;路径按平台固定,不混用 Windows 的 .exe 命名) ----------
const mac = {
  os: 'macos',
  processName: 'Typeless',
  authAppName() { return 'typeless_webapp'; },
  appVersion(exe) {
    const plistPath = path.join(appBundleForExecutable(exe), 'Contents', 'Info.plist');
    return execFileSync('/usr/bin/plutil', [
      '-extract', 'CFBundleShortVersionString', 'raw', plistPath,
    ], { encoding: 'utf8' }).trim();
  },
  readAsarIntegrity(exe) {
    const plistPath = path.join(appBundleForExecutable(exe), 'Contents', 'Info.plist');
    let plist;
    try {
      plist = JSON.parse(execFileSync('/usr/bin/plutil', [
        '-convert', 'json', '-o', '-', plistPath,
      ], { encoding: 'utf8' }));
    } catch (error) {
      throw new Error('读取 Typeless ElectronAsarIntegrity 失败:' + commandFailureMessage(error));
    }
    const entry = plist && plist.ElectronAsarIntegrity && plist.ElectronAsarIntegrity['Resources/app.asar'];
    if (!entry) return null;
    const algorithm = String(entry.algorithm || '').toUpperCase();
    const hash = String(entry.hash || '').toLowerCase();
    if (algorithm !== 'SHA256' || !/^[0-9a-f]{64}$/.test(hash)) {
      throw new Error('Typeless ElectronAsarIntegrity 的 app.asar 条目格式不受支持');
    }
    return { provider: 'macos-info-plist', algorithm, hash, plist_path: plistPath };
  },
  writeAsarIntegrity(exe, expectedHash, nextHash) {
    const current = this.readAsarIntegrity(exe);
    if (!current) throw new Error('Typeless Info.plist 中缺少 ElectronAsarIntegrity app.asar 条目');
    if (current.hash !== String(expectedHash || '').toLowerCase()) {
      throw new Error('Typeless Info.plist 的 app.asar hash 与当前 ASAR header 不一致');
    }
    execFileSync('/usr/libexec/PlistBuddy', [
      '-c', `Set :ElectronAsarIntegrity:Resources/app.asar:hash ${nextHash}`,
      current.plist_path,
    ], { stdio: 'ignore' });
    const updated = this.readAsarIntegrity(exe);
    if (updated.hash !== String(nextHash || '').toLowerCase()) {
      throw new Error('Typeless ElectronAsarIntegrity 更新后校验失败');
    }
    return updated;
  },
  exeCandidates() {
    return [
      '/Applications/Typeless.app/Contents/MacOS/Typeless',
      path.join(HOME, 'Applications', 'Typeless.app', 'Contents', 'MacOS', 'Typeless'),
    ];
  },
  // Electron userData 实测为 Application Support/Typeless
  userDataDir() { return path.join(APPSUPPORT, 'Typeless'); },
  // 设备缓存实测在 now.typeless.desktop/;若无则回退 Typeless/Cache
  deviceCacheDir() {
    return firstExistingAbs([
      path.join(APPSUPPORT, 'now.typeless.desktop'),
      path.join(APPSUPPORT, 'Typeless', 'Cache'),
    ]);
  },
  // Keychain 服务名实测为 now.typeless.desktop.deviceIdentifier
  credentialTarget() { return 'now.typeless.desktop.deviceIdentifier'; },
  // app.asar 在 .app/Contents/Resources/ 下(二进制在 .app/Contents/MacOS/)
  asarPathFor(exe) { return path.join(path.dirname(exe), '..', 'Resources', 'app.asar'); },
  // 内嵌整头 SHA256 的可执行文件:Mach-O 可执行自身
  binaryPathFor(exe) { return exe; },
  isAppRunning(exe) { return isMacAppBundleRunning(exe); },
  killApp(exe, userDataDir) {
    // 先温和再强制;一并清掉 Helper,避免 SingletonLock 残留导致重启失败
    const appPattern = exe ? appBundleProcessPattern(exe) : '/Applications/Typeless.app/';
    try { execFileSync('/usr/bin/pkill', ['-f', appPattern], { stdio: 'ignore' }); } catch (e) {}
    for (let i = 0; i < 20; i++) {
      if (!exe || !isMacAppBundleRunning(exe)) break;
      try { execFileSync('/bin/sleep', ['0.25'], { stdio: 'ignore' }); } catch (_) {}
    }
    try { execFileSync('/usr/bin/pkill', ['-9', '-f', appPattern], { stdio: 'ignore' }); } catch (e) {}
    // 清掉可能残留的单实例锁(进程已死后仍占着会阻止 relaunch)
    try {
      const ud = userDataDir || this.userDataDir();
      for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
        const p = path.join(ud, name);
        try {
          const st = fs.lstatSync(p);
          if (st.isSymbolicLink() || st.isFile()) fs.unlinkSync(p);
        } catch (e) {}
      }
    } catch (e) {}
  },
  launchApp(exe, cdpPort, extraArgs, options) {
    // 必须通过 LaunchServices 启动。直接 spawn Typeless 二进制会让 TCC 把工具集认作
    // responsible process，导致辅助功能/麦克风请求错误归到工具集名下。
    // userDataDir 只能从 options 取(2.0.0 起形参位已被 extraArgs 占用),缺省回落到平台默认;
    // 早期实现在这里直接引用了形参外的 userDataDir,任何一次启动都会抛
    // ReferenceError: userDataDir is not defined。
    const userDataDir = (options && options.userDataDir) || mac.userDataDir();
    return spawnDetachedChecked(exe, macLaunchArgs(cdpPort, userDataDir, extraArgs), options);
  },
  resetPrivacyPermissions(bundleId, services) {
    const failures = [];
    const reset = [];
    for (const service of [...new Set((services || []).filter(Boolean))]) {
      try {
        execFileSync('/usr/bin/tccutil', ['reset', service, bundleId], { stdio: 'ignore' });
        reset.push(service);
      } catch (error) {
        failures.push(service);
      }
    }
    return {
      ok: failures.length === 0,
      bundle_id: bundleId,
      reset,
      failures,
    };
  },
  // 删 Keychain:实测服务名 + 旧文档名各试一次
  deleteDeviceCredential(target) {
    const targets = [...new Set([
      target,
      'now.typeless.desktop.deviceIdentifier',
      'Typeless.deviceIdentifier',
    ].filter(Boolean))];
    for (const t of targets) {
      for (const flag of ['-s', '-l']) {
        try {
          execFileSync('/usr/bin/security', ['delete-generic-password', flag, t], { stdio: 'ignore' });
        } catch (e) {}
      }
    }
  },
  // 打包后的 Electron 会把 .asar 路径当归档处理;用系统 cp 读取归档文件本体
  copyRaw(src, dst) { execFileSync('/bin/cp', [src, dst], { stdio: 'ignore' }); },
  backupApp(exe, backupDir) {
    const appBundle = appBundleForExecutable(exe);
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(backupDir, 0o700); } catch (e) {}
    const backupApp = path.join(backupDir, `${path.basename(appBundle)}.backup`);
    if (fs.existsSync(backupApp)) throw new Error('Typeless App 备份目标已存在:' + backupApp);
    copyMacAppBundle(appBundle, backupApp);
    verifyMacAppBundle(backupApp);
    return { app: backupApp, source: appBundle, backup_dir: backupDir };
  },
  restoreApp(exe, backupApp) {
    const appBundle = appBundleForExecutable(exe);
    if (!backupApp || !fs.existsSync(backupApp)) throw new Error('Typeless App 完整备份不存在:' + backupApp);
    const backupDir = path.dirname(backupApp);
    const suffix = new Date().toISOString().replace(/[:.]/g, '-');
    const failedApp = path.join(backupDir, `failed-patch-${suffix}.app.backup`);
    const failedRestore = path.join(backupDir, `failed-restore-${suffix}.app.backup`);
    let movedCurrent = false;
    try {
      if (fs.existsSync(appBundle)) {
        fs.renameSync(appBundle, failedApp);
        movedCurrent = true;
      }
      copyMacAppBundle(backupApp, appBundle);
      verifyMacAppBundle(appBundle);
      return { restored: true, app: appBundle, backup: backupApp, failed_app: movedCurrent ? failedApp : null };
    } catch (error) {
      try {
        if (fs.existsSync(appBundle)) fs.renameSync(appBundle, failedRestore);
      } catch (e) {}
      try {
        if (movedCurrent && fs.existsSync(failedApp) && !fs.existsSync(appBundle)) {
          fs.renameSync(failedApp, appBundle);
        }
      } catch (e) {}
      throw new Error('恢复 Typeless 完整 App 失败:' + error.message + ';原始备份:' + backupApp);
    }
  },
  verifyApp(exe) { return verifyMacAppBundle(appBundleForExecutable(exe)); },
  // 定向重签被 fuses 修改的 Electron Framework 与根 App；其他 Helper/Framework 保留官方签名。
  resignApp(exe) {
    const appBundle = appBundleForExecutable(exe);
    const electronFramework = path.join(
      appBundle, 'Contents', 'Frameworks', 'Electron Framework.framework'
    );
    let entitlements = null;
    let previousRequirement = null;
    try {
      try { previousRequirement = macCodeRequirement(appBundle); } catch (error) {}
      entitlements = macRootEntitlements(appBundle);

      // @electron/fuses 在 macOS 上会修改 Electron Framework 本体。只在该 Framework
      // 已失效时定向改签，其他 Helper/Framework 继续保留官方 Developer ID 签名。
      let frameworkResigned = false;
      if (fs.existsSync(electronFramework)) {
        try {
          execFileSync('/usr/bin/codesign', [
            '--verify', '--strict', electronFramework,
          ], { stdio: 'ignore' });
        } catch (error) {
          execFileSync('/usr/bin/codesign', [
            '--force', '--sign', '-',
            '--preserve-metadata=identifier,entitlements,flags,runtime',
            electronFramework,
          ], { stdio: 'ignore' });
          frameworkResigned = true;
        }
      }

      execFileSync('/usr/bin/codesign', [
        '--force', '--sign', '-',
        '--preserve-metadata=identifier,flags,runtime',
        '--entitlements', entitlements.entitlementsFile,
        appBundle,
      ], { stdio: 'ignore' });
      verifyMacAppBundle(appBundle);
      // 官方下载的 App 通常仍带 quarantine；签名已改为 ad-hoc 后必须清除该 Bundle 的隔离标记，
      // 否则 Gatekeeper 会阻止补丁事务中的自动重启。完整备份仍保留原始 xattr，回滚不受影响。
      execFileSync('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', appBundle], { stdio: 'ignore' });
      const currentRequirement = macCodeRequirement(appBundle);
      const identityChanged = previousRequirement
        ? permissionIdentityChanged(previousRequirement, currentRequirement)
        : true;
      return {
        done: true, verified: true, quarantine_removed: true,
        framework_resigned: frameworkResigned,
        previous_requirement: previousRequirement,
        current_requirement: currentRequirement,
        identity_changed: identityChanged,
        accessibility_regrant_required: identityChanged,
        mode: 'adhoc-targeted-preserve-metadata', app: appBundle,
      };
    } catch (e) {
      throw new Error('Typeless ad-hoc 重签名或验证失败:' + commandFailureMessage(e));
    } finally {
      cleanupMacEntitlements(entitlements);
    }
  },
  restartWithDebug: (e, p, u) => taskRestartWithDebug(e, p, u),
  restartClean: (e, w, u) => taskRestartClean(e, w, u),
};

const platform = IS_MAC ? mac : (IS_LINUX ? linux : win);

module.exports = {
  IS_WIN, IS_MAC, IS_LINUX, platform, HOME, APPDATA, LOCALAPPDATA, APPSUPPORT, XDG_CONFIG_HOME, firstExisting,
  appBundleForExecutable, appBundleProcessPattern, macLaunchArgs, macLaunchSpec,
  linuxExeCandidates, linuxLaunchArgs, resolveLinuxBinaryPath, resolveLinuxAsarPath, readAsarPackageVersion,
  matchLinuxTypelessPids, findLinuxTypelessPids,
  macCodeRequirement, permissionIdentityChanged,
  portOccupied, findFreePort,
};
