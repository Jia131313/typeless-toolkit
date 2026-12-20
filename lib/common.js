/**
 * Typeless 工具集共享模块
 *
 * 抽出 manager.js / typeless-dict-sync.js 的重复逻辑:
 *   - 路径常量、配置加载、Typeless.exe 探测
 *   - curl 调 API(走系统代理,数组传参避免 shell 转义)
 *   - CDP 抓 token(注入 fetch/XHR 捕获 + 重载 + 读 window.__captured)
 *   - 账号存储、登录态快照、主 CSV、kill/launch、实时状态、单账号同步
 *
 * 全部路径来自 config.json + 环境变量,禁止任何硬编码用户目录。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { exec, execSync, spawn, execFile } = require('child_process');
const { promisify } = require('util');
const { runtimeOptions } = require('./tauri-host');

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
// 平台适配层(Windows / Linux / macOS 差异集中在此)
const { platform: PLAT, IS_WIN, IS_MAC, IS_LINUX } = require('./platform');
// Typeless 2.7.0+ 客户端签名(密钥运行时从本机 app.asar 还原,仓库内不留密钥字面量)
const apiSecurity = require('./typeless-api-security');
// 隔离浏览器登录:用独立 profile 打开登录页,避开主浏览器里残留的旧账号登录态
const browserLogin = require('./browser-login');
// 优先 ws 包(打包版 Electron 主进程可能无可用全局 WebSocket);开发版无 ws 包则用全局
const WebSocket = (() => {
  try { const W = require('ws'); if (typeof W === 'function') return W; } catch (e) {}
  return typeof globalThis.WebSocket === 'function' ? globalThis.WebSocket : undefined;
})();
// 旧版在找不到标准完整性元数据时仍可尝试 Electron fuse；macOS 新版优先保留
// Info.plist 中的 ElectronAsarIntegrity，并同步更新 hash。
let flipFuses, FuseVersion, FuseV1Options;
try { ({ flipFuses, FuseVersion, FuseV1Options } = require('@electron/fuses')); } catch (e) {}

// 数据目录:桌面宿主通过显式启动参数指定；旧 Windows 宿主继续兼容既有环境参数。
const ROOT = runtimeOptions.dataDir || process.env.TYPELESS_DATA_DIR || path.join(__dirname, '..');
// 代码目录:文件所在目录(asar 内只读),用于读静态资源如 manager.html
const CODE_DIR = path.join(__dirname, '..');

// ---------- 默认配置 ----------
const DEFAULT_CONFIG = {
  typeless_exe: '',
  // 以下路径/凭据留空=用平台默认(见 lib/platform.js);macOS 上若默认不对可在此覆盖
  userdata_dir: '',        // 登录态快照来源目录(Win: %APPDATA%\Typeless.exe;Mac: ~/Library/Application Support/Typeless)
  device_cache_dir: '',    // device.cache 所在目录
  credential_target: '',   // 设备 ID 凭据名(Win 凭据管理器 / Linux libsecret / Mac Keychain)
  launch_args: [],         // 附加传给 Typeless 的启动参数(如 Linux XWayland/HiDPI 参数)
  launch_env: {},          // 附加传给 Typeless 的环境变量(如 ELECTRON_OZONE_PLATFORM_HINT)
  node_path: '',           // macOS Lite 的 Node 可执行文件路径；由 Tauri 宿主发现/选择并保存
  cdp_port: 9222,
  manager_port: 7788,
  api_base: 'https://api.typeless.com',
  master_csv: 'Typeless词库主清单.csv',
  paywall: {
    // v2.0 的目标文件路径(asar 内相对路径数组)
    file_path: ['dist', 'renderer', 'static', 'js', 'BYriTiPi.mjs'],
    // 等长 12 字节替换:_n(x) -> (0,x),让付费墙渲染函数直接返回入参即跳过显示
    // 不同版本的 minified 变量名会自动检测，无需用户手动维护。
    replacements: [
      ['_n(_0x4a75c6)', '(0,_0x4a75c6)'],
      ['_n(_0x55e021)', '(0,_0x55e021)'],
    ],
    // config 的 file_path 在 asar 里找不到时,自动遍历 .mjs 找含 'paywall' 的文件
    auto_detect_file: true,
  },
};

// ---------- 配置加载 ----------
function loadConfig() {
  // 先读 config.json(基准),再用 config.local.json(用户本地覆盖,不进 git)覆盖之
  const candidates = ['config.json', 'config.local.json'];
  let cfg = {};
  for (const name of candidates) {
    const p = path.join(ROOT, name);
    if (fs.existsSync(p)) {
      try { cfg = { ...cfg, ...JSON.parse(fs.readFileSync(p, 'utf8') || '{}') }; }
      catch (e) { /* 配置损坏时忽略,用默认 */ }
    }
  }
  // 深合并 paywall
  cfg.paywall = { ...DEFAULT_CONFIG.paywall, ...(cfg.paywall || {}) };
  cfg.paywall.replacements = cfg.paywall.replacements && cfg.paywall.replacements.length
    ? cfg.paywall.replacements : DEFAULT_CONFIG.paywall.replacements;
  const merged = { ...DEFAULT_CONFIG, ...cfg };
  merged.launch_args = Array.isArray(merged.launch_args)
    ? merged.launch_args.filter(item => typeof item === 'string' && item.trim())
    : [];
  merged.launch_env = merged.launch_env && typeof merged.launch_env === 'object' && !Array.isArray(merged.launch_env)
    ? Object.fromEntries(Object.entries(merged.launch_env).filter(([k, v]) => typeof k === 'string' && k && v !== undefined && v !== null).map(([k, v]) => [k, String(v)]))
    : {};
  merged.manager_port = resolveManagerPort(
    merged.manager_port,
    runtimeOptions.managerPort || process.env.TYPELESS_MANAGER_PORT,
  );
  return merged;
}

function resolveManagerPort(configuredPort, environmentPort) {
  const configured = Number(configuredPort);
  const fallback = Number.isInteger(configured) && configured > 0 && configured <= 65535
    ? configured : DEFAULT_CONFIG.manager_port;
  if (environmentPort === undefined || environmentPort === null || environmentPort === '') return fallback;
  const overridden = Number(environmentPort);
  return Number.isInteger(overridden) && overridden > 0 && overridden <= 65535 ? overridden : fallback;
}
const config = loadConfig();

// ---------- Typeless 可执行文件探测 ----------
// 优先级: config.typeless_exe → 环境变量 TYPELESS_EXE → 平台默认安装路径(见 platform.js) → 抛错
function detectTypelessExe() {
  const tryPath = (p) => {
    if (!p) return null;
    try { if (fs.existsSync(p)) return p; } catch (e) {}
    return null;
  };
  // 1. config 显式配置
  if (config.typeless_exe) {
    const p = tryPath(config.typeless_exe);
    if (p) return p;
  }
  // 2. 环境变量
  if (process.env.TYPELESS_EXE) {
    const p = tryPath(process.env.TYPELESS_EXE);
    if (p) return p;
  }
  // 3. 平台默认安装路径(逐个候选探测)
  const candidates = PLAT.exeCandidates();
  for (const def of candidates) { const p = tryPath(def); if (p) return def; }
  throw new Error(
    '未找到 Typeless 可执行文件。请在 config.json 里配置 typeless_exe(' +
    (IS_MAC
      ? 'macOS 指向 Typeless.app/Contents/MacOS/Typeless'
      : (IS_LINUX ? 'Linux 指向 /opt/Typeless/typeless' : '指向 Typeless 安装目录下的 Typeless.exe')) +
    ')。默认探测路径:' + candidates.join(' , ')
  );
}

// ---------- 常量(供 manager / sync 脚本共用;路径经 config 覆盖,否则用平台默认) ----------
const TYPELESS_EXE = (() => { try { return detectTypelessExe(); } catch (e) { return ''; } })();
const USERDATA_DIR = config.userdata_dir || PLAT.userDataDir();
const DEVICE_CACHE_DIR = config.device_cache_dir || PLAT.deviceCacheDir();
const CRED_TARGET = config.credential_target || PLAT.credentialTarget();
const ASAR_PATH = TYPELESS_EXE ? PLAT.asarPathFor(TYPELESS_EXE) : '';
const API_BASE = config.api_base;
const CDP_PORT = config.cdp_port;
const MASTER_CSV = path.join(ROOT, config.master_csv);
const DICTIONARY_SYNC_META_FILE = path.join(ROOT, 'dictionary-sync-meta.json');
const PROFILES_DIR = path.join(ROOT, 'profiles');
const ACCOUNTS_FILE = path.join(ROOT, 'accounts.json');
const SNAPSHOT_FILES = ['app-storage.json', 'user-data.json', 'app-onboarding.json'];
// Typeless 快捷键存在 userdata 的 app-settings.json,不进账号快照(机台级配置)
const APP_SETTINGS_FILE = path.join(USERDATA_DIR, 'app-settings.json');
/** 官方 featureShortcutBindings 四个功能位 */
const FEATURE_SHORTCUT_DEFS = [
  { id: 'dictationMode', label: '听写模式', desc: '按住或切换听写(常用主快捷键)' },
  { id: 'askAnythingMode', label: 'Ask Anything', desc: '随问 / 对话模式' },
  { id: 'translationMode', label: '翻译模式', desc: '翻译听写' },
  { id: 'pasteLastTranscript', label: '粘贴上次结果', desc: '粘贴最近一次听写文本' },
];
/** 本工具允许的组合长度:单键或双键(绕过设置页冲突黑名单) */
const SHORTCUT_MAX_PARTS = 2;

// ---------- 工具 ----------
const log = (...a) => console.log(...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const timestampForPath = () => new Date().toISOString().replace(/[:.]/g, '-');

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch (e) {}
}

function chmodPrivateFile(file) {
  try { fs.chmodSync(file, 0o600); } catch (e) {}
}

function markDirectoryUnindexed(dir) {
  ensurePrivateDir(dir);
  const marker = path.join(dir, '.metadata_never_index');
  if (!fs.existsSync(marker)) fs.writeFileSync(marker, '', { mode: 0o600 });
  chmodPrivateFile(marker);
}

// ---------- 账号存储 ----------
function readAccounts() {
  try { return JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8') || '[]'); }
  catch (e) { return []; }
}
function writeAccounts(a) {
  fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(a, null, 2), { encoding: 'utf8', mode: 0o600 });
  chmodPrivateFile(ACCOUNTS_FILE);
}

// ---------- 登录态快照(切换账号用) ----------
function profileDir(uid) { return path.join(PROFILES_DIR, uid); }

/** 从 app-storage.json 读取 user_id / email(文件不存在或损坏时返回空)。 */
function userIdentityFromStorageFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { user_id: null, email: null };
    const storage = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '') || '{}');
    const userData = storage && typeof storage.userData === 'object' ? storage.userData : null;
    const roles = userData?.roles;
    const role = Array.isArray(roles) && roles.length === 1 ? roles[0]?.name : null;
    return {
      saved_role: ['free', 'pro', 'pro_trial'].includes(role) ? role : null,
      user_id: userData && userData.user_id ? String(userData.user_id) : null,
      email: userData && userData.email ? String(userData.email) : null,
    };
  } catch (e) {
    return { user_id: null, email: null };
  }
}

function readLiveUserIdentity() {
  const { user_id, email } = userIdentityFromStorageFile(path.join(USERDATA_DIR, 'app-storage.json'));
  return { user_id, email };
}

/**
 * 检查 profiles/<uid> 快照是否存在、内容是否与目录 uid 一致。
 * 历史串号(目录是 A、app-storage 却是 B)会导致「点 A 切到 B」。
 */
function inspectSnapshot(uid) {
  const dir = profileDir(uid);
  const hasUserData = fs.existsSync(path.join(dir, 'user-data.json'));
  const identity = userIdentityFromStorageFile(path.join(dir, 'app-storage.json'));
  // 有 user-data 才算有快照;有明确 user_id 时必须与目录一致;缺失 user_id 的旧快照仍允许还原但标记未校验
  const snapshot_ok = hasUserData && (!identity.user_id || identity.user_id === uid);
  const snapshot_mismatch = !!(hasUserData && identity.user_id && identity.user_id !== uid);
  return {
    has_snapshot: hasUserData,
    snapshot_ok,
    snapshot_mismatch,
    snapshot_user_id: identity.user_id,
    snapshot_email: identity.email,
    saved_role: hasUserData && identity.user_id === uid ? identity.saved_role : null,
  };
}

function assertSnapshotIdentity(uid) {
  const meta = inspectSnapshot(uid);
  if (!meta.has_snapshot) {
    throw new Error('该账号无快照,请先在 Typeless 登录该号后点「更新快照」');
  }
  if (meta.snapshot_mismatch) {
    const who = meta.snapshot_email || meta.snapshot_user_id;
    throw new Error(
      `该账号快照已串号(目录=${uid.slice(0, 8)}…, 内容实际是 ${who})。` +
      '请先在 Typeless 登录正确账号,再点「更新快照」覆盖。'
    );
  }
  return meta;
}

function saveSnapshot(uid) {
  if (!uid) throw new Error('saveSnapshot: 缺少 user_id');
  const live = readLiveUserIdentity();
  if (!live.user_id) {
    throw new Error('当前无法从 app-storage.json 读取 user_id,请确认 Typeless 已登录后再保存快照');
  }
  if (live.user_id !== uid) {
    throw new Error(
      `拒绝写入快照: 当前 Typeless 登录的是 ${live.email || live.user_id},` +
      `不能保存到账号 ${uid}。请先切换/登录到目标账号再更新快照。`
    );
  }
  ensurePrivateDir(PROFILES_DIR);
  const dir = profileDir(uid); ensurePrivateDir(dir);
  for (const f of SNAPSHOT_FILES) {
    const src = path.join(USERDATA_DIR, f);
    if (fs.existsSync(src)) {
      const dst = path.join(dir, f);
      fs.copyFileSync(src, dst);
      chmodPrivateFile(dst);
    }
  }
}

function restoreSnapshot(uid) {
  // 先校验再拷贝,避免把串号内容写进 live 后才发现
  assertSnapshotIdentity(uid);
  const dir = profileDir(uid);
  ensurePrivateDir(USERDATA_DIR);
  for (const f of SNAPSHOT_FILES) {
    const p = path.join(dir, f);
    if (fs.existsSync(p)) {
      const dst = path.join(USERDATA_DIR, f);
      fs.copyFileSync(p, dst);
      chmodPrivateFile(dst);
    }
  }
  const live = readLiveUserIdentity();
  if (live.user_id && live.user_id !== uid) {
    throw new Error(
      `还原后身份仍不匹配(期望 ${uid}, 实际 ${live.email || live.user_id}),已中止。请重新登录目标账号并更新快照。`
    );
  }
}

function hasSnapshot(uid) { return inspectSnapshot(uid).has_snapshot; }
function hasValidSnapshot(uid) { return inspectSnapshot(uid).snapshot_ok; }

function currentUserFromStorage(storage) {
  const userInfo = storage && typeof storage.userData === 'object' ? storage.userData : null;
  if (!userInfo || !userInfo.user_id) return null;
  return {
    user_id: userInfo.user_id,
    email: userInfo.email || '',
    roles: (userInfo.roles || []).map(role => role.name).filter(Boolean).join(','),
    source: 'local-storage',
  };
}

function readCurrentUser() {
  try {
    const storage = JSON.parse(fs.readFileSync(path.join(USERDATA_DIR, 'app-storage.json'), 'utf8'));
    return currentUserFromStorage(storage);
  } catch (e) { return null; }
}

/**
 * 官方的静默启动只认「开机自启」这一条路径:主进程用
 *   launchAtSystemStartup && (wasOpenedAtLogin || argv 含 --system-startup-silent-launch)
 * 决定是否静默。单传参数不够,还需要设置里这一项为 true。
 *
 * 因此切号时在此临时借用该开关:切完立即恢复原值。
 * 只改这一项,其余设置保持原样。
 */
function linuxAutostartDesktopPath() {
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdgConfig, 'autostart', 'typeless.desktop');
}

async function withSilentLaunch(fn) {
  let original;
  try { original = readAppSettings(); }
  catch (e) { return fn(); }  // 读不到就别改,退回普通启动

  const hadKey = Object.prototype.hasOwnProperty.call(original, 'launchAtSystemStartup');
  const previous = original.launchAtSystemStartup;
  const autostartFile = IS_LINUX ? linuxAutostartDesktopPath() : '';
  const hadAutostartFile = !!(autostartFile && fs.existsSync(autostartFile));
  let swapped = false;
  if (previous !== true) {
    try {
      writeAppSettings({ ...original, launchAtSystemStartup: true });
      swapped = true;
    } catch (e) { /* 写不进去就按普通启动,不阻断切号 */ }
  }

  try {
    return await fn();
  } finally {
    if (swapped) {
      try {
        const restored = readAppSettings();
        if (hadKey) restored.launchAtSystemStartup = previous;
        else delete restored.launchAtSystemStartup;
        writeAppSettings(restored);
      } catch (e) { /* 恢复失败:下次切号会再写一次,影响仅限自启偏好 */ }
      // Linux 客户端启动时若读到借用的 launchAtSystemStartup=true，可能自动重建 autostart/typeless.desktop；
      // 当用户原本未启用该自启项时，立即及短延迟各清理一次，避免留下多余的 XDG 自启文件。
      if (IS_LINUX && !hadAutostartFile && autostartFile) {
        const cleanupAutostart = () => {
          try { if (fs.existsSync(autostartFile)) fs.unlinkSync(autostartFile); } catch (e) {}
        };
        cleanupAutostart();
        for (const delay of [1500, 3500, 6000]) {
          const t = setTimeout(cleanupAutostart, delay);
          if (t && typeof t.unref === 'function') t.unref();
        }
      }
    }
  }
}

// ---------- kill / launch ----------
function killTypeless() { PLAT.killApp(TYPELESS_EXE, USERDATA_DIR); }

/**
 * 官方支持的静默启动参数。主进程会据此只创建后台窗口、不显示主窗口
 * (见 TypelessRequestSecurityMiddleware 同级的 gs():shouldLaunchSilentlyAtSystemStartup 分支)。
 * 该参数原本用于开机自启,仅在用户显式勾选「完全静默模式」时启用。
 */
const SILENT_LAUNCH_ARG = '--system-startup-silent-launch';

/**
 * @param {object} [options]
 * @param {boolean} [options.silent] 后台无窗口启动(自动切号在静默模式下的行为)。
 *   Typeless 判定静默需要同时满足:设置里 launchAtSystemStartup 为 true,
 *   且启动参数含 SILENT_LAUNCH_ARG(见 withSilentLaunch)。
 *   参数经 launchApp 的 extraArgs 传入;noActivate 让 macOS 走 open -g 不抢前台。
 */
function launchRuntimeOptions(extra = {}) {
  const opts = { ...extra };
  if (Array.isArray(config.launch_args) && config.launch_args.length) opts.launchArgs = config.launch_args;
  if (config.launch_env && Object.keys(config.launch_env).length) opts.launchEnv = config.launch_env;
  return opts;
}

async function launchTypeless(options = {}) {
  if (!TYPELESS_EXE) throw new Error('Typeless 可执行文件路径未配置,无法启动');
  const extraArgs = options.silent ? [SILENT_LAUNCH_ARG] : null;
  // 生效的 userDataDir 随 options 下传,让 config.userdata_dir 覆盖在启动路径上同样有效
  // (restartWithDebug / restartClean 一直是这么传的)。
  const launchOptions = launchRuntimeOptions({ userDataDir: USERDATA_DIR });
  if (options.silent) launchOptions.noActivate = true;
  await PLAT.launchApp(TYPELESS_EXE, null, extraArgs, launchOptions);
}
function isTypelessRunning() { return TYPELESS_EXE ? !!PLAT.isAppRunning(TYPELESS_EXE) : false; }

// Typeless 任一进程还在运行时 Typeless.exe 被系统锁定，写入会报 EBUSY。只打开再关闭，不写内容。
function typelessExeWritable() {
  const target = TYPELESS_EXE ? PLAT.binaryPathFor(TYPELESS_EXE) : '';
  if (!target) return false;
  try { fs.closeSync(fs.openSync(target, 'r+')); return true; }
  catch (e) { return false; }
}

/** 检测当前安装目录是否具备弹窗补丁所需的写入权限（Linux 系统目录 /opt/Typeless 通常只读） */
function isPaywallWritable(executable = TYPELESS_EXE) {
  if (!executable) return false;
  const binPath = PLAT.binaryPathFor(executable);
  const asarPath = PLAT.asarPathFor(executable);
  if (!binPath || !asarPath || !fs.existsSync(binPath) || !fs.existsSync(asarPath)) return false;
  try {
    fs.accessSync(binPath, fs.constants.W_OK);
    fs.accessSync(asarPath, fs.constants.W_OK);
    fs.accessSync(path.dirname(binPath), fs.constants.W_OK);
    fs.accessSync(path.dirname(asarPath), fs.constants.W_OK);
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * 关闭 Typeless 并等到程序文件真正可写，供需要改写 Typeless.exe 的流程使用。
 * Windows 的 launchTypeless 只把启动交给 PowerShell 就返回，刚切完号时 Typeless
 * 可能一两秒后才真正起来；关一次后盲等会撞上它，写 exe 时报 EBUSY。
 * 因此持续观察 quietMs：期间再出现就再关，直到连续 quietMs 都已退出且可写。
 */
async function stopTypelessForFileWrite({
  quietMs = 3000,
  timeoutMs = 15000,
  intervalMs = 200,
  isRunning = isTypelessRunning,
  kill = killTypeless,
  writable = typelessExeWritable,
  now = Date.now,
  wait = sleep,
} = {}) {
  const deadline = now() + timeoutMs;
  let quietSince = 0;
  while (now() < deadline) {
    if (isRunning()) {
      kill();
      quietSince = 0;
    } else if (!writable()) {
      quietSince = 0;
    } else {
      if (!quietSince) quietSince = now();
      if (now() - quietSince >= quietMs) return;
    }
    await wait(intervalMs);
  }
  throw new Error('Typeless 仍在运行或程序文件被占用，未能安全关闭。请完全退出 Typeless 后重试');
}

function createTypelessAppBackup(reason = 'patch') {
  if (!IS_MAC) return null;
  if (!TYPELESS_EXE) throw new Error('未找到 Typeless 可执行文件,无法创建完整 App 备份');
  const safeReason = String(reason || 'patch').replace(/[^a-z0-9_-]/gi, '-');
  const backupRoot = path.join(ROOT, 'backups', 'typeless-app');
  markDirectoryUnindexed(path.join(ROOT, 'backups'));
  markDirectoryUnindexed(backupRoot);
  const backupDir = path.join(backupRoot, `${safeReason}-${timestampForPath()}.noindex`);
  return PLAT.backupApp(TYPELESS_EXE, backupDir);
}

function createTypelessAppStaging(reason = 'operation') {
  if (!IS_MAC) return null;
  if (!TYPELESS_EXE) throw new Error('未找到 Typeless 可执行文件,无法创建 App staging');
  const safeReason = String(reason || 'operation').replace(/[^a-z0-9_-]/gi, '-');
  const stagingRoot = path.join(ROOT, 'staging');
  fs.mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(stagingRoot, 0o700); } catch (error) {}
  const stagingDir = fs.mkdtempSync(path.join(stagingRoot, `${safeReason}-`));
  const copied = PLAT.backupApp(TYPELESS_EXE, stagingDir);
  return {
    ...copied,
    staging_dir: stagingDir,
    executable: path.join(copied.app, 'Contents', 'MacOS', path.basename(TYPELESS_EXE)),
  };
}

function restoreTypelessAppBackup(backup) {
  if (!IS_MAC) return null;
  const backupApp = typeof backup === 'string' ? backup : backup && backup.app;
  return PLAT.restoreApp(TYPELESS_EXE, backupApp);
}

function discardTypelessAppBackup(backup) {
  if (!IS_MAC) return null;
  const backupApp = typeof backup === 'string' ? backup : backup && backup.app;
  if (!backupApp) return null;
  const backupRoot = path.resolve(ROOT, 'backups', 'typeless-app');
  const resolvedApp = path.resolve(backupApp);
  const backupDir = path.dirname(resolvedApp);
  const contentsMarker = `${path.sep}Contents${path.sep}`;
  const contentsIndex = String(TYPELESS_EXE || '').indexOf(contentsMarker);
  const appName = contentsIndex >= 0
    ? path.basename(String(TYPELESS_EXE).slice(0, contentsIndex))
    : 'Typeless.app';
  if (path.dirname(backupDir) !== backupRoot || path.basename(resolvedApp) !== `${appName}.backup`) {
    throw new Error('拒绝清理非工具集事务备份:' + resolvedApp);
  }
  fs.rmSync(backupDir, { recursive: true, force: true });
  return { discarded: true, backup_dir: backupDir };
}

function verifyTypelessAppSignature() {
  if (!IS_MAC) return { skipped: true, reason: 'not-macos' };
  return PLAT.verifyApp(TYPELESS_EXE);
}

const TOOLKIT_PERMISSION_STATE_FILE = path.join(ROOT, 'mac-permission-identity.json');

function toolkitAppManagementState() {
  if (!IS_MAC) return { regrant_required: false, supported: false };
  try {
    const state = JSON.parse(fs.readFileSync(TOOLKIT_PERMISSION_STATE_FILE, 'utf8'));
    return {
      supported: true,
      regrant_required: !!state.app_management_regrant_required,
      requirement: state.requirement || null,
      updated_at: state.updated_at || null,
      authorized_at: state.app_management_authorized_at || null,
    };
  } catch (error) {
    return { supported: true, regrant_required: false, requirement: null };
  }
}

function markToolkitAppManagementAuthorized() {
  if (!IS_MAC) return { skipped: true, reason: 'not-macos' };
  let state = {};
  try { state = JSON.parse(fs.readFileSync(TOOLKIT_PERMISSION_STATE_FILE, 'utf8')); } catch (error) {}
  state.app_management_regrant_required = false;
  state.app_management_authorized_at = new Date().toISOString();
  fs.writeFileSync(TOOLKIT_PERMISSION_STATE_FILE, JSON.stringify(state, null, 2) + '\n', {
    encoding: 'utf8', mode: 0o600,
  });
  try { fs.chmodSync(TOOLKIT_PERMISSION_STATE_FILE, 0o600); } catch (error) {}
  return toolkitAppManagementState();
}

function hasTypelessAppBackup() {
  if (!IS_MAC) return false;
  const root = path.join(ROOT, 'backups', 'typeless-app');
  const marker = `${path.sep}Contents${path.sep}`;
  const markerIndex = String(TYPELESS_EXE || '').indexOf(marker);
  const appName = markerIndex >= 0
    ? path.basename(String(TYPELESS_EXE).slice(0, markerIndex))
    : 'Typeless.app';
  const backupNames = [`${appName}.backup`, appName];
  try {
    return fs.readdirSync(root, { withFileTypes: true }).some(entry => (
      entry.isDirectory() && backupNames.some(name => fs.existsSync(path.join(root, entry.name, name)))
    ));
  } catch (e) { return false; }
}

// ---------- 解除设备限制 ----------
/**
 * 清除设备标识(deviceId)。
 * Typeless 按 deviceId 统计「这台设备登录过多少个账号」,超过上限(实测约 3 个)
 * 就会返回 "The number of users logged into this device has exceeded the limit."。
 * 而切换账号只替换登录态、不换 deviceId,因此连续切几个号就会撞上限。
 * 切号前清掉设备标识,让 Typeless 重新生成一个新 ID,计数即归零。
 *
 * 注意:user-data.json 用设备标识派生的密钥加密,清了 device.cache 后旧文件解不开,
 * 必须一并删除,由调用方随后从账号快照恢复。
 */
function clearDeviceIdentity() {
  // 1) 设备 ID 凭据(Win 凭据管理器 / Mac Keychain)
  PLAT.deleteDeviceCredential(CRED_TARGET);
  // 2) device.cache:deviceId 的本地缓存
  try { fs.unlinkSync(path.join(DEVICE_CACHE_DIR, 'device.cache')); } catch (e) {}
  // 3) user-data.json:用设备标识派生密钥加密,必须随设备标识一起清
  try { fs.unlinkSync(path.join(USERDATA_DIR, 'user-data.json')); } catch (e) {}
}

/**
 * 清除登录残留(app-storage 的 userData/quotaUsage + Local Storage/Cookies)。
 * 与 clearDeviceIdentity 分开:设备标识可单独清,登录残留只在真正重置时清。
 */
function clearLoginResidue() {
  try {
    const ap = path.join(USERDATA_DIR, 'app-storage.json');
    const a = JSON.parse(fs.readFileSync(ap, 'utf8'));
    a.userData = {}; if ('quotaUsage' in a) delete a.quotaUsage;
    writeJsonFilePretty(ap, a);
  } catch (e) {}
  for (const sub of ['Local Storage', 'Network']) {
    try { fs.rmSync(path.join(USERDATA_DIR, sub), { recursive: true, force: true }); } catch (e) {}
  }
}

/**
 * 重置设备标识。
 * @param {object} [options]
 * @param {boolean} [options.restart] 默认 true:重置后拉起 Typeless(停在登录页)。
 *   传 false 时只清理不启动,由调用方接着写入账号快照并自行启动,
 *   这样就不会先出现一次「登录页」再被切换账号——那会让用户看到两次界面跳变。
 */
async function resetDevice(options = {}) {
  const restart = options.restart !== false;
  killTypeless(); await sleep(1500);
  clearDeviceIdentity();
  clearLoginResidue();
  if (restart) await launchTypeless();
}

// ---------- 新手引导(本地双写 + 账号快照固化) ----------
// Linux 客户端(2.5.0 实测)另外按 onboardingIsCompleted 和按账号记录的 onboardingIsCompletedByUser 判断教程。
// Windows 2.16.0 客户端代码里没有这两个字段，其他平台不写也不检查，避免把正常状态误报为需要修复。
const PER_USER_ONBOARDING = IS_LINUX;
const ONBOARDING_LOCAL_FLAGS = {
  isCompleted: true,
  ...(PER_USER_ONBOARDING ? { onboardingIsCompleted: true } : {}),
  step: 999,
  setUpStep: 999,
  tryItStep: 999,
  tryItPlaygroundStep: 999,
  onboardingTryItPlaygroundIsCompleted: true,
  __ONBOARDING_UPGRADE_NOTICE: true,
  onboardingCompletedFloatingBarStart: true,
  onboardingCompletedFloatingBarRelease: true,
};

function readJsonFileSafe(filePath, fallback = {}) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '') || '{}');
  } catch (e) { return fallback; }
}

function writeJsonFilePretty(filePath, data) {
  ensurePrivateDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(data, null, '\t'), { encoding: 'utf8', mode: 0o600 });
  chmodPrivateFile(filePath);
}

/** 仅改磁盘文件,不杀进程。返回写入摘要。 */
function applyOnboardingCompleteToLiveFiles() {
  const onboardingPath = path.join(USERDATA_DIR, 'app-onboarding.json');
  const storagePath = path.join(USERDATA_DIR, 'app-storage.json');

  let storage = readJsonFileSafe(storagePath, {});
  if (!storage.userData || typeof storage.userData !== 'object') storage.userData = {};
  const userId = storage.userData && storage.userData.user_id;

  let onboarding = readJsonFileSafe(onboardingPath, {});
  onboarding = { ...onboarding, ...ONBOARDING_LOCAL_FLAGS };
  if (PER_USER_ONBOARDING && userId) {
    const prevByUser = onboarding.onboardingIsCompletedByUser && typeof onboarding.onboardingIsCompletedByUser === 'object'
      ? onboarding.onboardingIsCompletedByUser
      : {};
    onboarding.onboardingIsCompletedByUser = { ...prevByUser, [userId]: true };
  }
  // 文件可能尚不存在(全新安装未启动过),仍然创建
  writeJsonFilePretty(onboardingPath, onboarding);

  const platformKey = IS_MAC ? 'macos' : (IS_LINUX ? 'linux' : 'windows');
  if (!storage.userData.onboarding || typeof storage.userData.onboarding !== 'object') {
    storage.userData.onboarding = {};
  }
  const prevPlat = storage.userData.onboarding[platformKey] || {};
  let appVersion = prevPlat.app_version || '';
  try {
    if (typeof PLAT.appVersion === 'function') appVersion = PLAT.appVersion(TYPELESS_EXE) || appVersion;
    else appVersion = getApiSignatureKeys()?.appVersion || appVersion;
  } catch (e) {}
  storage.userData.onboarding[platformKey] = {
    ...prevPlat,
    completed: true,
    ...(appVersion ? { app_version: appVersion } : {}),
    completed_at: prevPlat.completed_at || new Date().toISOString(),
  };
  // 本地侧尽量消掉「新用户」提示;云端若回写无法保证永久
  if ('is_new_user' in storage.userData) storage.userData.is_new_user = false;
  writeJsonFilePretty(storagePath, storage);

  return {
    onboarding_path: onboardingPath,
    storage_path: storagePath,
    user_id: userId || null,
    platform: platformKey,
    flags: ONBOARDING_LOCAL_FLAGS,
  };
}

/**
 * 跳过新手引导。
 * @param {{ restart?: boolean, saveSnap?: boolean }} opts
 *   restart 默认 true:杀进程→写文件→重启
 *   saveSnap 默认 true:有 user_id 时写入 profiles 快照,防止切换账号后教程回潮
 */
async function skipOnboarding(opts = {}) {
  const restart = opts.restart !== false;
  const saveSnap = opts.saveSnap !== false;

  if (restart) {
    killTypeless();
    await sleep(1500);
  }

  const written = applyOnboardingCompleteToLiveFiles();
  let snapshot_saved = false;
  if (saveSnap && written.user_id) {
    saveSnapshot(written.user_id);
    snapshot_saved = true;
  }

  if (restart) {
    if (!TYPELESS_EXE) throw new Error('未找到 Typeless 可执行文件,无法重启');
    await launchTypeless();
  }

  return {
    done: true,
    results: written.flags,
    user_id: written.user_id,
    snapshot_saved,
    platform: written.platform,
    note: restart
      ? (snapshot_saved ? '已跳过教程,已写入账号快照,并重启 Typeless' : '已跳过教程并重启 Typeless(当前无 user_id,未写快照)')
      : (snapshot_saved ? '已跳过教程并写入账号快照' : '已跳过教程'),
  };
}

function onboardingFileCompleted(onboarding, userId) {
  if (PER_USER_ONBOARDING && userId && onboarding?.onboardingIsCompletedByUser?.[userId] !== true) return false;
  return !!onboarding && Object.entries(ONBOARDING_LOCAL_FLAGS)
    .every(([key, value]) => onboarding[key] === value);
}

function onboardingStorageCompleted(storage, platformKey) {
  return !!(
    storage &&
    storage.userData &&
    storage.userData.onboarding &&
    storage.userData.onboarding[platformKey] &&
    storage.userData.onboarding[platformKey].completed
  );
}

/** 综合 live 文件与当前账号快照判断是否完整完成；任一处缺标记都允许一键修复。 */
function checkOnboardingStatus() {
  const onboardingPath = path.join(USERDATA_DIR, 'app-onboarding.json');
  const storagePath = path.join(USERDATA_DIR, 'app-storage.json');
  const onboarding = readJsonFileSafe(onboardingPath, null);
  const storage = readJsonFileSafe(storagePath, null);
  const platformKey = IS_MAC ? 'macos' : (IS_LINUX ? 'linux' : 'windows');

  if (!onboarding && !storage) return { completed: false, reason: 'file_not_found' };

  const storageDone = onboardingStorageCompleted(storage, platformKey);
  const userId = storage && storage.userData && storage.userData.user_id || null;
  const localDone = onboardingFileCompleted(onboarding, userId);
  let snapshotDone = null;
  if (userId) {
    const dir = profileDir(userId);
    const snapshotOnboarding = readJsonFileSafe(path.join(dir, 'app-onboarding.json'), null);
    const snapshotStorage = readJsonFileSafe(path.join(dir, 'app-storage.json'), null);
    snapshotDone = onboardingFileCompleted(snapshotOnboarding, userId) &&
      onboardingStorageCompleted(snapshotStorage, platformKey);
  }
  const liveDone = localDone && storageDone;
  const completed = liveDone && (snapshotDone !== false);

  return {
    completed,
    live_completed: liveDone,
    local_completed: localDone,
    storage_completed: storageDone,
    snapshot_completed: snapshotDone,
    needs_repair: !completed,
    step: (onboarding && onboarding.step) ?? 0,
    user_id: userId,
    platform: platformKey,
  };
}

/**
 * 切换账号还原快照后调用:若快照仍是未完成,当场补写完成标记并回写快照。
 * 在 Typeless 未启动时调用最安全。
 */
function healOnboardingAfterRestore(uid) {
  const st = checkOnboardingStatus();
  if (st.completed) {
    // 即使本地显示完成,也确保快照与 live 一致
    if (uid) saveSnapshot(uid);
    return { healed: false, completed: true, user_id: uid || st.user_id };
  }
  const written = applyOnboardingCompleteToLiveFiles();
  const id = uid || written.user_id;
  if (id) saveSnapshot(id);
  return { healed: true, completed: true, user_id: id };
}

// ---------- 主 CSV ----------
function readMaster() {
  if (!fs.existsSync(MASTER_CSV)) return [];
  return fs.readFileSync(MASTER_CSV, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
}
function writeMaster(terms) {
  // 精确去重;大小写不同的词保留各自原文(服务端可能区分),但同步时用折叠集对账
  const uniq = [...new Set(terms.map(t => String(t).trim()).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'zh'));
  const next = uniq.length ? uniq.join('\n') + '\n' : '';
  let current = null;
  try { current = fs.readFileSync(MASTER_CSV, 'utf8'); } catch (e) {}
  if (current === null && !next) return uniq;
  if (current !== next) {
    fs.writeFileSync(MASTER_CSV, next, { encoding: 'utf8', mode: 0o600 });
    chmodPrivateFile(MASTER_CSV);
  }
  return uniq;
}

function dictionaryTermKey(term) {
  return String(term || '').trim().toLowerCase();
}

function normalizeMasterTerms(terms) {
  const seen = new Set();
  const unique = [], merged = [];
  for (const value of terms || []) {
    const term = String(value || '').trim();
    const key = dictionaryTermKey(term);
    if (!key) continue;
    if (seen.has(key)) merged.push(term);
    else { seen.add(key); unique.push(term); }
  }
  return { terms: unique, merged };
}

function readDictionarySyncMeta() {
  try {
    const parsed = JSON.parse(fs.readFileSync(DICTIONARY_SYNC_META_FILE, 'utf8') || '{}');
    const active = parsed && typeof parsed.active === 'object' && parsed.active ? parsed.active : {};
    return {
      version: 2,
      active,
      tombstones: parsed && typeof parsed.tombstones === 'object' && parsed.tombstones
        ? parsed.tombstones : {},
    };
  } catch (e) {
    let initial = new Date().toISOString();
    try { initial = fs.statSync(MASTER_CSV).mtime.toISOString(); } catch (_) {}
    const active = Object.fromEntries(readMaster().map(term => [dictionaryTermKey(term), { term, updated_at: initial }]));
    return { version: 2, active, tombstones: {} };
  }
}

function writeDictionarySyncMeta(meta) {
  const normalized = {
    version: 2,
    active: meta && typeof meta.active === 'object' && meta.active ? meta.active : {},
    tombstones: meta && typeof meta.tombstones === 'object' && meta.tombstones
      ? meta.tombstones : {},
  };
  const tmp = `${DICTIONARY_SYNC_META_FILE}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, DICTIONARY_SYNC_META_FILE);
  chmodPrivateFile(DICTIONARY_SYNC_META_FILE);
  return normalized;
}

function dictionaryTombstones() {
  return readDictionarySyncMeta().tombstones;
}

function recordDictionaryDeletions(terms, source = 'explicit') {
  const meta = readDictionarySyncMeta();
  const at = new Date().toISOString();
  let changed = false;
  for (const term of terms || []) {
    const value = String(term || '').trim();
    const key = dictionaryTermKey(value);
    if (!key) continue;
    delete meta.active[key];
    meta.tombstones[key] = { term: value, deleted_at: at, source };
    changed = true;
  }
  if (changed) writeDictionarySyncMeta(meta);
  const blocked = new Set(Object.keys(meta.tombstones));
  return writeMaster(readMaster().filter(term => !blocked.has(dictionaryTermKey(term))));
}

function clearDictionaryDeletions(terms) {
  const meta = readDictionarySyncMeta();
  let changed = false;
  for (const term of terms || []) {
    const key = dictionaryTermKey(term);
    if (key && !meta.active[key]) {
      meta.active[key] = { term: String(term).trim(), updated_at: new Date().toISOString() };
      changed = true;
    }
    if (key && Object.prototype.hasOwnProperty.call(meta.tombstones, key)) {
      delete meta.tombstones[key];
      changed = true;
    }
  }
  if (changed) writeDictionarySyncMeta(meta);
  return changed;
}

function replaceMasterTerms(terms, options = {}) {
  const before = readMaster();
  const normalized = options.mergeDuplicates
    ? normalizeMasterTerms(terms)
    : { terms: [...new Set((terms || []).map(t => String(t).trim()).filter(Boolean))], merged: [] };
  const { terms: next, merged } = normalized;
  const nextKeys = new Set(next.map(dictionaryTermKey));
  const beforeKeys = new Set(before.map(dictionaryTermKey));
  const removed = before.filter(term => !nextKeys.has(dictionaryTermKey(term)));
  const added = next.filter(term => !beforeKeys.has(dictionaryTermKey(term)));
  if (removed.length) recordDictionaryDeletions(removed, 'master-edit');
  if (added.length) clearDictionaryDeletions(added);
  const meta = readDictionarySyncMeta();
  const at = new Date().toISOString();
  for (const term of added) meta.active[dictionaryTermKey(term)] = { term, updated_at: at };
  for (const term of next) if (!meta.active[dictionaryTermKey(term)]) meta.active[dictionaryTermKey(term)] = { term, updated_at: at };
  writeDictionarySyncMeta(meta);
  return { terms: writeMaster(next), added, removed, merged };
}

/** 词集合:精确匹配 + 小写折叠(用于对账时判断「是否算已有」) */
function buildTermSets(terms) {
  const exact = new Set();
  const folded = new Set();
  for (const t of terms) {
    const s = String(t || '').trim();
    if (!s) continue;
    exact.add(s);
    folded.add(s.toLowerCase());
  }
  return { exact, folded };
}

function termsMissingFrom(masterTerms, accountTerms) {
  const have = buildTermSets(accountTerms);
  return masterTerms.filter(t => {
    const s = String(t || '').trim();
    if (!s) return false;
    return !have.exact.has(s) && !have.folded.has(s.toLowerCase());
  });
}

// ---------- Typeless 2.7.0+ 客户端签名 ----------
// 官方从 2.7.0 起给每个 API 请求附加动态签名头,缺失会在进入业务逻辑前被拒为
// 403 "This client is not supported"。密钥按需从本机 app.asar 还原并缓存,
// 提取失败时拒绝发送业务请求，并把明确原因暴露给状态与界面。
let apiSignatureCache = { fingerprint: null, keys: null, error: '' };
function apiSignatureFingerprint() {
  if (!ASAR_PATH || !fs.existsSync(ASAR_PATH)) return 'missing';
  const stat = fs.statSync(ASAR_PATH);
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
}
function getApiSignatureKeys() {
  const fingerprint = apiSignatureFingerprint();
  if (apiSignatureCache.fingerprint === fingerprint) return apiSignatureCache.keys;
  let keys = null;
  let error = '';
  try {
    if (!ASAR_PATH || !fs.existsSync(ASAR_PATH)) throw new Error('未找到 Typeless app.asar');
    // 版本号必须来自真实客户端。不给版本时 extractSignatureKeys 会回落到字符串池里的
    // 旧值(Typeless 2.10.0 的池里还留着 2.8.0),签名头带错版本服务端会返回 101010100。
    // 所以这里读不到就直接报错,宁可提示用户也不要发出注定失败的请求。
    let appVersion = '';
    if (typeof PLAT.appVersion === 'function') {
      try { appVersion = PLAT.appVersion(TYPELESS_EXE) || ''; }
      catch (versionError) { throw new Error('无法读取 Typeless 客户端版本号：' + versionError.message); }
    }
    if (!appVersion) throw new Error('无法读取 Typeless 客户端版本号，签名请求将不被服务端接受');
    // 纯 Node 进程直接按 offset 切片读取 app.asar（零临时拷贝、零整包内存峰值）；
    // 仅在 Electron 宿主内运行才先复制到临时文件绕过 asar fs hook。
    keys = withReadableAsarPath(ASAR_PATH, readableAsar =>
      apiSecurity.extractSignatureKeys(readableAsar, {
        appVersion,
        platformPrefix: IS_MAC ? 'mac_' : (IS_LINUX ? 'linux_' : (IS_WIN ? 'win_' : '')),
      })
    );
  } catch (e) {
    error = e.message;
  }
  apiSignatureCache = { fingerprint, keys, error };
  return keys;
}
/** 供 UI/诊断使用:当前是否具备客户端签名能力 */
function apiSignatureStatus() {
  const keys = getApiSignatureKeys();
  return keys
    ? {
        ok: true,
        app_version: keys.platformPrefix + keys.appVersion,
        format: keys.format || 'legacy-sequence',
      }
    : { ok: false, error: apiSignatureCache.error || '未提取' };
}

function typelessClientIssue() {
  return apiSignatureStatus().ok ? null : 'Toolkit 无法通过 Typeless 客户端校验，实时数据暂不可用。';
}

function requireTypelessClient() {
  const issue = typelessClientIssue();
  if (!issue) return;
  const error = new Error(issue);
  error.code = 'TYPELESS_CLIENT_UNAVAILABLE';
  throw error;
}

// ---------- curl 调 Typeless API(走系统代理,数组传参避免 shell 转义) ----------
async function curlApi(method, p, token, body) {
  const tmp = path.join(os.tmpdir(), `typeless_${process.pid}_${crypto.randomUUID()}.json`);
  const args = [
    '-s', '-m', '20', '-X', method,
    `${API_BASE}${p}`,
    '-H', `Authorization: Bearer ${token}`,
    '-H', 'Content-Type: application/json',
  ];
  // 官方域名下的业务接口需要客户端签名;2.8.3 起刷新接口也要求签名,
  // 不带签名会得到 20006「This client is not supported」。
  // 刷新时传入的是 refresh token,其 JWT 里同样带 subject.user_id,可用于签名。
  if (token && String(API_BASE).includes('api.typeless.com') && apiSecurity.shouldSignApiPath(p)) {
    const keys = getApiSignatureKeys();
    if (!keys) throw new Error('Typeless 客户端校验不可用：' + (apiSignatureCache.error || '未提取'));
    const userId = tokenUserId(token);
    if (!userId) throw new Error('凭证缺少账号标识，无法构造 Typeless 客户端校验');
    const extra = apiSecurity.buildSignatureHeaders({ url: `${API_BASE}${p}`, userId, keys });
    for (const [k, v] of Object.entries(extra)) args.push('-H', `${k}: ${v}`);
  }
  if (body !== undefined) {
    fs.writeFileSync(tmp, JSON.stringify(body));
    // Windows 下 --data-binary 用 Windows 路径分隔符也可,curl 都接受
    args.push('--data-binary', `@${tmp}`);
  }
  let out, errOut = '';
  try {
    const r = await execFileAsync('curl', args, { maxBuffer: 1 << 26, windowsHide: true });
    out = r.stdout || ''; errOut = r.stderr || '';
  } catch (e) { out = (e.stdout || '') + ''; errOut = (e.stderr || '') + ''; }
  try { if (body !== undefined) fs.unlinkSync(tmp); } catch (e) {}
  try { return JSON.parse(out); }
  catch (e) { return { _error: 'non-json', _raw: out.slice(0, 200), _stderr: errOut.slice(0, 200) }; }
}

/**
 * 把接口返回的错误字段转成可读文本。
 * 服务端有时把 detail 返回成对象(如 {ja3_tls_code, msg}),直接 String() 会得到
 * "[object Object]",用户看不到任何有用信息。这里优先取对象里的 msg/message/detail,
 * 再退到 JSON 文本。
 */
function describeApiError(value, limit = 200) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value === 'string') return value.slice(0, limit);
  if (typeof value === 'object') {
    const inner = value.msg || value.message || value.detail || value.error;
    if (typeof inner === 'string' && inner) return inner.slice(0, limit);
    try { return JSON.stringify(value).slice(0, limit); } catch (e) { return '[无法序列化的错误对象]'; }
  }
  return String(value).slice(0, limit);
}

// ---------- CDP ----------
async function fetchLocal(url, timeoutMs = 1200) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetch(url, { signal: controller.signal }); }
  finally { clearTimeout(timer); }
}
async function portUp(port = CDP_PORT) {
  try { const r = await fetchLocal(`http://127.0.0.1:${port}/json/version`); return r.ok; }
  catch (e) { return false; }
}
async function withCDP(fn, port = CDP_PORT) {
  let targets;
  for (let i = 0; i < 24; i++) {
    for (const ep of ['/json', '/json/list']) {
      try {
        const ts = await (await fetchLocal(`http://127.0.0.1:${port}${ep}`)).json();
        if (Array.isArray(ts) && ts.length) { targets = ts; break; }
      } catch (e) {}
    }
    if (targets && targets.length) break;
    await sleep(500);
  }
  if (!targets || !targets.length) throw new Error('CDP 无响应，请确认 Typeless 能正常启动');
  const t = targets.find(x => x.title === 'Typeless') || targets.find(x => x.type === 'page') || targets[0];
  if (!t) throw new Error('找不到 Typeless 渲染窗口');
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('连接 Typeless 调试窗口超时')), 5000);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('无法连接 Typeless 调试窗口')); };
  });
  let id = 0; const pending = new Map();
  const eventListeners = [];
  ws.onmessage = e => {
    let m;
    try { m = JSON.parse(e.data); } catch (err) { return; }
    if (pending.has(m.id)) {
      const item = pending.get(m.id);
      clearTimeout(item.timer);
      pending.delete(m.id);
      item.resolve(m);
      return;
    }
    if (m.method) eventListeners.forEach(listener => { try { listener(m); } catch (err) {} });
  };
  const send = (method, params) => new Promise((resolve, reject) => {
    id++;
    const requestId = id;
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error('Typeless 调试命令超时: ' + method));
    }, 6000);
    pending.set(requestId, { resolve, reject, timer });
    try { ws.send(JSON.stringify({ id: requestId, method, params })); }
    catch (e) { clearTimeout(timer); pending.delete(requestId); reject(e); }
  });
  const onEvent = listener => eventListeners.push(listener);
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result.exceptionDetails) throw new Error('JS 错误: ' + (r.result.exceptionDetails.exception?.description?.slice(0, 300)));
    return r.result.result.value;
  };
  try { return await fn(send, ev, onEvent); }
  finally {
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('Typeless 调试连接已关闭')); }
    pending.clear();
    try { ws.close(); } catch (e) {}
  }
}

// 注入 fetch/XHR 捕获脚本(已验证逻辑)
const CAPTURE_SCRIPT = `(function(){
  window.__captured=[];
  const of=window.fetch;
  window.fetch=function(u,o){
    try{
      const a=o&&(o.headers&&(o.headers.Authorization||o.headers.authorization))
        ||((o&&o.headers&&o.headers.get)?o.headers.get('Authorization'):null);
      if(a)window.__captured.push({url:String(u),auth:String(a)});
    }catch(e){}
    return of.apply(this,arguments);
  };
  const oo=XMLHttpRequest.prototype.open,os=XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.open=function(m,u){this.__u=u;return oo.apply(this,arguments);};
  XMLHttpRequest.prototype.setRequestHeader=function(k,v){
    if(/authorization/i.test(k))window.__captured.push({url:String(this.__u),auth:String(v)});
    return os.apply(this,arguments);
  };
})();`;

// 抓 token:注入捕获 → 重载 → 读 window.__captured 里的 Bearer
// 流程:若 Typeless 未带调试端口运行,会先 kill → 启动(带调试端口) → 抓 → 最后恢复干净模式
async function captureTokenCDP(port, autoRestart = true) {
  const preferredPort = port || CDP_PORT;
  // 实际端口:若 Typeless 已在跑(portReady=true)则用探测端口;否则用重启后返回的实际端口
  let usePort = preferredPort;
  const captureStartedAt = Date.now();
  const captureLog = message => log('[capture +' + ((Date.now() - captureStartedAt) / 1000).toFixed(1) + 's] ' + message);

  // 探测当前状态
  let portReady = await portUp(usePort);
  let typelessWasRunning = await PLAT.isAppRunning(TYPELESS_EXE);
  let restartedByUs = false;

  try {
    if (!portReady) {
      // autoRestart=false(仅做状态探测)时不杀 Typeless，避免打断用户正在使用。
      if (!autoRestart) throw new Error('Typeless 未以调试端口运行');
      if (!TYPELESS_EXE) throw new Error('未找到 Typeless 可执行文件');
      restartedByUs = true;
      captureLog('正在临时重启 Typeless 调试模式');
      usePort = await PLAT.restartWithDebug(TYPELESS_EXE, usePort, USERDATA_DIR, launchRuntimeOptions());
      captureLog('调试端口已就绪');
    }

    return await withCDP(async (send, ev, onEvent) => {
      captureLog('已连接 Typeless 窗口');
      const captured = [];
      const addCapture = (url, auth) => {
        if (auth && /Bearer\s+\S+/i.test(String(auth))) captured.push({ url: String(url || API_BASE), auth: String(auth) });
      };
      onEvent(message => {
        if (message.method !== 'Network.requestWillBeSent') return;
        const request = message.params && message.params.request;
        const headers = request && request.headers || {};
        addCapture(request && request.url, headers.Authorization || headers.authorization);
      });

      await send('Page.enable');
      await send('Network.enable');
      const currentInfo = detectCurrentAccountFromFile();

      // Typeless 2.3+ 的 access token 只有 24 小时；官方 IPC 同时提供长期 refresh token。
      let ipcAuth = null;
      try {
        const authJson = await ev(`(async()=>{
          try{return JSON.stringify(await window.ipcRenderer.invoke('auth:get-current'));}
          catch(e){return '';}
        })()`);
        if (authJson) ipcAuth = JSON.parse(authJson);
      } catch (e) {}
      if (ipcAuth && typeof ipcAuth === 'object') {
        const selected = selectCapturedAuth(ipcAuth, captured, currentInfo);
        captureLog('已读取长期登录凭证');
        return { ...selected, captured_at: new Date().toISOString() };
      }

      let scriptId = null;
      try {
        const added = await send('Page.addScriptToEvaluateOnNewDocument', { source: CAPTURE_SCRIPT });
        scriptId = added.result && added.result.identifier;
        await send('Page.reload');
        captureLog('页面已重载，等待登录请求');

        // 网络事件为主通道，固定最长等待 12 秒；不要在循环里反复等待 CDP 命令超时。
        for (let i = 0; i < 48 && !captured.length; i++) await sleep(250);

        // 页面注入作为一次性兜底，最多再等 1.2 秒。
        if (!captured.length) {
          try {
            const pageJson = await Promise.race([
              ev('JSON.stringify(window.__captured||[])'),
              sleep(1200).then(() => { throw new Error('读取页面凭证超时'); }),
            ]);
            const pageCaptured = JSON.parse(pageJson || '[]');
            pageCaptured.forEach(item => addCapture(item.url, item.auth));
          } catch (e) {}
        }
      } finally {
        if (scriptId) { try { await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptId }); } catch (e) {} }
      }

      captureLog('已抓到登录凭证');
      const selected = selectCapturedAuth(null, captured, currentInfo);
      return { ...selected, captured_at: new Date().toISOString() };
    }, usePort);
  } finally {
    // 无论成功、失败或超时，只要是本工具开启的调试模式，就必须恢复普通启动。
    if (restartedByUs) {
      try {
        captureLog('正在恢复 Typeless 普通模式');
        await PLAT.restartClean(TYPELESS_EXE, typelessWasRunning, USERDATA_DIR, launchRuntimeOptions());
        captureLog('Typeless 已恢复普通模式');
      }
      catch (e) { log('[capture] 恢复 Typeless 普通模式失败:', e.message); }
    }
  }
}

// 探测当前文件:读 app-storage.json(userData),无需 CDP
function detectCurrentAccountFromFile() {
  if (!TYPELESS_EXE || !fs.existsSync(TYPELESS_EXE)) return { found: false, error: 'Typeless 未配置' };
  const sp = path.join(USERDATA_DIR, 'app-storage.json');
  try {
    const raw = fs.readFileSync(sp, 'utf8').replace(/^﻿/, '');
    const s = JSON.parse(raw);
    if (!s.userData) return { found: false, error: 'app-storage.json 无 userData' };
    const u = s.userData;
    return {
      found: true, user_id: u.user_id, email: u.email,
      roles: (u.roles || []).map(r => r.name).join(','),
      raw: u,
    };
  } catch (e) { return { found: false, error: e.message }; }
}

// ---------- JWT 解析 ----------
// 解 JWT payload;失败返回 null(不抛)
function parseJwt(token) {
  try { return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8')); }
  catch (e) { return null; }
}
// 取 token 过期时间(毫秒时间戳);无 exp 返回 null
function tokenExpiryMs(token) {
  const p = parseJwt(token);
  return p && p.exp ? p.exp * 1000 : null;
}

// 读取 Typeless JWT 的凭证类型(access / refresh)。
function tokenType(token) {
  const p = parseJwt(token);
  return p && typeof p.type === 'string' ? p.type : null;
}

// 读取 Typeless JWT 绑定的账号 ID。
function tokenUserId(token) {
  const p = parseJwt(token);
  const userId = p && p.subject && p.subject.user_id;
  return typeof userId === 'string' && userId ? userId : null;
}

// 登录可持续时间由 refresh token 决定；老版本只有 access token 时保持兼容。
function effectiveCredentialExpiryMs(account) {
  return tokenExpiryMs(account && account.refresh_token)
    || tokenExpiryMs(account && account.token);
}

// 校验从 Typeless 捕获到的凭证，避免把短期/长期 token 写反或串号。
function validateCapturedAuth(auth, nowMs = Date.now()) {
  const accessToken = auth && (auth.access_token || auth.token);
  const refreshToken = auth && auth.refresh_token;

  if (!accessToken || tokenType(accessToken) !== 'access') {
    throw new Error('未捕获到有效的 access token');
  }

  const accessUserId = tokenUserId(accessToken);
  if (!accessUserId) throw new Error('access token 缺少账号标识');

  const declaredUserId = auth && auth.user_id;
  if (declaredUserId && declaredUserId !== accessUserId) {
    throw new Error('捕获的凭证与当前账号不一致');
  }

  if (refreshToken) {
    if (tokenType(refreshToken) !== 'refresh') {
      throw new Error('未捕获到有效的 refresh token');
    }
    if (tokenUserId(refreshToken) !== accessUserId) {
      throw new Error('access token 与 refresh token 的账号不一致');
    }
    const refreshExpiry = tokenExpiryMs(refreshToken);
    if (refreshExpiry && refreshExpiry <= nowMs) {
      throw new Error('refresh token 已过期');
    }
  }

  return {
    user_id: accessUserId,
    client_user_id: (auth && auth.client_user_id) || null,
    token: accessToken,
    refresh_token: refreshToken || null,
  };
}

function capturedBearerToken(candidate) {
  const match = String(candidate && candidate.auth || '').match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

// IPC 是唯一能稳定同时拿到 access/refresh token 的来源；网络 bearer 仅兼容旧客户端。
function selectCapturedAuth(ipcAuth, bearerCandidates = [], currentInfo = null, nowMs = Date.now()) {
  let selected;
  let origin = API_BASE;

  if (ipcAuth && typeof ipcAuth === 'object') {
    selected = validateCapturedAuth(ipcAuth, nowMs);
  } else {
    let sawDifferentAccount = false;
    for (const candidate of bearerCandidates) {
      const token = capturedBearerToken(candidate);
      if (!token || tokenType(token) !== 'access') continue;
      const userId = tokenUserId(token);
      if (currentInfo && currentInfo.found && currentInfo.user_id && userId !== currentInfo.user_id) {
        sawDifferentAccount = true;
        continue;
      }
      selected = validateCapturedAuth({
        user_id: (currentInfo && currentInfo.user_id) || userId,
        access_token: token,
      }, nowMs);
      try { origin = new URL(candidate.url).origin; } catch (e) {}
      break;
    }
    if (!selected && sawDifferentAccount) throw new Error('捕获的凭证与当前账号不一致');
    if (!selected) throw new Error('未抓到登录凭证。请确认 Typeless 已完成登录并能正常使用，然后重试');
  }

  if (currentInfo && currentInfo.found && currentInfo.user_id && selected.user_id !== currentInfo.user_id) {
    throw new Error('捕获的凭证与当前账号不一致');
  }

  const roles = currentInfo && currentInfo.found
    ? String(currentInfo.roles || '').split(',').filter(Boolean).map(name => ({ name }))
    : (ipcAuth && Array.isArray(ipcAuth.roles) ? ipcAuth.roles : []);
  const email = (currentInfo && currentInfo.found && currentInfo.email)
    || (ipcAuth && ipcAuth.email)
    || '';

  return { ...selected, origin, user_info: { email, roles } };
}

function createAccountCredentialManager({
  readAccountsFn,
  writeAccountsFn,
  refreshRequestFn,
  nowFn = Date.now,
  appName,
  refreshAheadMs = 10 * 60 * 1000,
}) {
  const inFlight = new Map();

  async function refreshAccount(account) {
    const nowMs = nowFn();
    const refreshToken = account && account.refresh_token;
    if (!refreshToken) throw new Error('登录凭证已过期，且没有 refresh token，请重新收录当前账号');
    if (tokenType(refreshToken) !== 'refresh') throw new Error('refresh token 无效，请重新收录当前账号');
    if (tokenUserId(refreshToken) !== account.user_id) throw new Error('refresh token 与账号不一致');
    const refreshExpiry = tokenExpiryMs(refreshToken);
    if (refreshExpiry && refreshExpiry <= nowMs) throw new Error('refresh token 已过期，请重新登录并收录账号');

    const response = await refreshRequestFn(refreshToken, appName);
    const payload = response && response.data && typeof response.data === 'object' ? response.data : response;
    if (!payload || !payload.access_token) {
      const detail = describeApiError(response && (response.detail || response._error || response._raw), 160);
      const error = new Error('刷新 access token 失败' + (detail ? `：${detail}` : ''));
      // 服务端以 20006「This client is not supported」拒绝的是客户端,不是账号凭据,
      // 必须与真实凭据失效分开:它不能成为「清除失效账号」的候选。
      // 结构化错误码优先:官方可能只给 code 不给 detail。
      const code = clientRejectionCode(response?.code ?? payload?.code, detail);
      if (code) error.code = code;
      throw error;
    }

    const checked = validateCapturedAuth({
      user_id: account.user_id,
      client_user_id: account.client_user_id,
      access_token: payload.access_token,
      refresh_token: payload.refresh_token || refreshToken,
    }, nowMs);
    const accessExpiry = tokenExpiryMs(checked.token);
    if (accessExpiry && accessExpiry <= nowMs) throw new Error('服务端返回了已过期的 access token');

    const accounts = readAccountsFn();
    const index = accounts.findIndex(item => item.user_id === account.user_id);
    if (index < 0) throw new Error('账号已在凭证刷新期间被删除');
    const latest = accounts[index];
    const updated = {
      ...latest,
      token: checked.token,
      refresh_token: checked.refresh_token,
      client_user_id: checked.client_user_id || latest.client_user_id || null,
      captured_at: new Date(nowMs).toISOString(),
      // 续签不是重新收录：保留账号事件时间，避免旧设备续签后覆盖远端删除。
      updated_at: latest.updated_at || latest.captured_at || latest.added_at || new Date(0).toISOString(),
    };
    const next = accounts.map((item, i) => i === index ? updated : item);
    writeAccountsFn(next);
    Object.assign(account, updated);
    return checked.token;
  }

  async function ensureAccessToken(account) {
    if (!account || !account.user_id) throw new Error('账号记录缺少 user_id');
    const nowMs = nowFn();
    const accessExpiry = tokenExpiryMs(account.token);
    if (account.token && accessExpiry && accessExpiry > nowMs + refreshAheadMs) return account.token;
    if (!account.refresh_token) {
      if (account.token && accessExpiry && accessExpiry > nowMs) return account.token;
      throw new Error('登录凭证已过期，且没有 refresh token，请重新收录当前账号');
    }

    const key = account.user_id;
    if (!inFlight.has(key)) {
      const promise = refreshAccount(account).finally(() => inFlight.delete(key));
      inFlight.set(key, promise);
    }
    return inFlight.get(key);
  }

  return { ensureAccessToken };
}

function createTypelessRefreshRequest(curlApiFn) {
  return async function requestTypelessAccessToken(refreshToken, appName) {
    const response = await curlApiFn(
      'POST',
      '/oauth/refresh_access_token',
      refreshToken,
      { app: appName },
    );
    if (response && response.data && response.data.access_token) return response.data;
    return response;
  };
}

const accountCredentialManager = createAccountCredentialManager({
  readAccountsFn: readAccounts,
  writeAccountsFn: writeAccounts,
  refreshRequestFn: createTypelessRefreshRequest(curlApi),
  appName: PLAT.authAppName(),
});

async function ensureAccountAccessToken(account) {
  return accountCredentialManager.ensureAccessToken(account);
}

async function ensureAccountCredentials(account) {
  await ensureAccountAccessToken(account);
  return account;
}

function buildTypelessLoginAuth(account, accessToken, nowMs = Date.now()) {
  if (!account || !account.refresh_token) {
    throw new Error('该云端账号没有 refresh token，无法在此设备启用');
  }
  const checked = validateCapturedAuth({
    user_id: account.user_id,
    client_user_id: account.client_user_id,
    access_token: accessToken,
    refresh_token: account.refresh_token,
  }, nowMs);
  return {
    user_id: checked.user_id,
    email: account.email || '',
    client_user_id: checked.client_user_id,
    access_token: checked.token,
    refresh_token: checked.refresh_token,
    login_time: nowMs,
  };
}

function createAccountActivator({
  ensureAccessTokenFn,
  portUpFn,
  isAppRunningFn,
  restartWithDebugFn,
  restartCleanFn,
  withCDPFn,
  preserveCurrentFn,
  applyOnboardingFn,
  saveSnapshotFn,
  readAccountsFn,
  writeAccountsFn,
  nowFn = Date.now,
  settleFn = sleep,
  readLiveIdentityFn = null,
  identityTimeoutMs = 60000,
  identityIntervalMs = 500,
  typelessExe,
  userDataDir,
  defaultPort = CDP_PORT,
}) {
  return async function activateAccount(account, port = defaultPort) {
    if (!account || !account.user_id) throw new Error('账号不存在');
    await preserveCurrentFn(account.user_id);
    const accessToken = await ensureAccessTokenFn(account);
    const nowMs = nowFn();
    const loginAuth = buildTypelessLoginAuth(account, accessToken, nowMs);
    let usePort = port;
    let restartedByUs = false;

    try {
      if (!(await portUpFn(usePort))) {
        if (!typelessExe) throw new Error('未找到 Typeless 可执行文件');
        await isAppRunningFn(typelessExe);
        usePort = await restartWithDebugFn(typelessExe, usePort, userDataDir);
        restartedByUs = true;
      }

      const raw = await withCDPFn(async (_send, ev) => ev(`(async()=>{
        const payload=${JSON.stringify(loginAuth)};
        const login=await window.ipcRenderer.invoke('auth:login',payload);
        const current=await window.ipcRenderer.invoke('auth:get-current');
        return JSON.stringify({login,current});
      })()`), usePort);
      let response;
      try { response = typeof raw === 'string' ? JSON.parse(raw) : raw; }
      catch (e) { throw new Error('Typeless 登录响应无法解析'); }
      const current = response && response.current;
      const currentUserId = current && (current.user_id || current.data?.user_id);
      // auth:get-current 读的是内存，可能先于 app-storage.json 变成新号，也可能还停在旧号。
      // 快照只认磁盘。没有注入读文件函数时保持原有的立即校验，供不碰本机 Typeless 的测试使用。
      if (!readLiveIdentityFn && currentUserId !== account.user_id) {
        throw new Error('Typeless 未切换到目标账号，请重新登录后再试');
      }

      if (readLiveIdentityFn) {
        const maxAttempts = Math.max(1, Math.ceil(identityTimeoutMs / identityIntervalMs));
        let live = { user_id: null, email: null };
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
          live = readLiveIdentityFn() || live;
          if (live.user_id === account.user_id) break;
          if (attempt === maxAttempts - 1) {
            const who = live.email || live.user_id;
            throw new Error(who
              ? `Typeless 已开始切换，但本机登录文件仍是 ${who}。请稍等后重新启用。`
              : 'Typeless 已开始切换，但本机登录文件尚未写好。请稍等后重新启用。');
          }
          await settleFn(identityIntervalMs);
        }
        // 身份文件刚对上时，user-data.json 可能还没写完。再等一个间隔再复制快照。
        await settleFn(identityIntervalMs);
      } else {
        await settleFn(600);
      }
      applyOnboardingFn();
      saveSnapshotFn(account.user_id);
      const accounts = readAccountsFn();
      const index = accounts.findIndex(item => item.user_id === account.user_id);
      if (index < 0) throw new Error('账号记录在启用过程中被删除');
      const updated = {
        ...accounts[index],
        token: accessToken,
        cloud_only: false,
      };
      writeAccountsFn(accounts.map((item, i) => i === index ? updated : item));
      return { account: updated, current };
    } finally {
      if (restartedByUs) await restartCleanFn(typelessExe, true, userDataDir);
    }
  };
}

const activateAccountOnDevice = createAccountActivator({
  ensureAccessTokenFn: ensureAccountAccessToken,
  portUpFn: portUp,
  isAppRunningFn: PLAT.isAppRunning,
  restartWithDebugFn: (exe, port, userDataDir) => PLAT.restartWithDebug(exe, port, userDataDir, launchRuntimeOptions()),
  restartCleanFn: (exe, wasRunning, userDataDir) => PLAT.restartClean(exe, wasRunning, userDataDir, launchRuntimeOptions()),
  withCDPFn: withCDP,
  preserveCurrentFn: async targetUserId => {
    const current = detectCurrentAccountFromFile();
    if (!current.found || !current.user_id || current.user_id === targetUserId) return;
    try { applyOnboardingCompleteToLiveFiles(); } catch (e) {}
    try { saveSnapshot(current.user_id); }
    catch (e) { log('[activate] 保存当前账号快照跳过:', e.message); }
  },
  applyOnboardingFn: applyOnboardingCompleteToLiveFiles,
  saveSnapshotFn: saveSnapshot,
  readLiveIdentityFn: readLiveUserIdentity,
  readAccountsFn: readAccounts,
  writeAccountsFn: writeAccounts,
  typelessExe: TYPELESS_EXE,
  userDataDir: USERDATA_DIR,
});

// ---------- 词库全量拉取(自动翻页,突破单页 size 上限) ----------
async function fetchAllWords(token, pageSize = 500) {
  const readPage = async (query, failure) => {
    const response = await curlApi('GET', `/user/dictionary/list?${query}`, token);
    const detail = describeApiError(response.detail || response._error || response._raw);
    const code = clientRejectionCode(response.code, detail);
    if (!code && Array.isArray(response.data?.words)) return response.data;
    const error = new Error(detail || failure);
    if (code) error.code = code;
    throw error;
  };
  const first = await readPage(`size=${pageSize}`, '词库接口未返回完整列表');
  const total = first.total_count ?? first.words.length;
  let words = first.words;
  // 词库超过单页上限时继续翻页(offset/page 二选一,优先 offset)
  while (words.length < total) {
    const { words: batch } = await readPage(`size=${pageSize}&offset=${words.length}`, '词库分页接口未返回完整列表');
    if (!batch.length) throw new Error(`词库分页不完整:已读取 ${words.length}/${total}`);
    words = words.concat(batch);
  }
  if (words.length < total) throw new Error(`词库读取不完整:已读取 ${words.length}/${total}`);
  return { words, total_count: total };
}

// 词库导出为文本(一行一词,按中文排序)
function dictToText(words) {
  return [...new Set((words || []).map(w => (typeof w === 'string' ? w : w.term)).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'zh')).join('\n');
}

// ---------- 凭据失败分类 ----------
// 只有「确认为凭据过期或被撤销」才允许进入失效账号清理。
// 服务端拒绝客户端、可重试网络失败和未知错误都不能据此删除账号记录。
const CLIENT_REJECTION_RE = /["']?code["']?\s*[:=]\s*20006\b|This client is not supported|not supported\.?\s*Please use the official/i;
const CLIENT_AUTHORIZATION_RE = /\bunauthorized[ _-]+client\b|\bclient (?:is )?unauthorized\b/i;
const UNAUTHORIZED_TOKEN_RE = /^(?:刷新 access token 失败：)?(?:(?:HTTP\s+)?401[\s:-]+)?Unauthorized[.!]?$/i;
const CREDENTIAL_DEAD_RE = /refresh token.*过期|登录凭证已过期|没有 refresh token|refresh token 无效|refresh token 与账号不一致|(?:access|refresh) token.*账号不一致|invalid_grant|invalid\s+token|402\s*invalid refresh token|invalid refresh token|token\s+(?:is\s+)?(?:invalid|expired|revoked)|(?:invalid|expired|revoked)\s+(?:access\s+)?token|已(?:被)?撤销|undone/i;
const TRANSIENT_RE = /超时|timed? ?out|ETIMEDOUT|ECONN|ENOTFOUND|EAI_AGAIN|EPIPE|socket|网络|non-json|fetch failed|连接(?:被)?重置|稍后重试/i;

function clientRejectionCode(code, message) {
  if (code === 'TYPELESS_CLIENT_UNAVAILABLE') return code;
  if (code === 'CLIENT_UNSUPPORTED' || code === 20006 || code === '20006'
    || CLIENT_REJECTION_RE.test(message) || CLIENT_AUTHORIZATION_RE.test(message)) return 'CLIENT_UNSUPPORTED';
}

function credentialStateForError(error, message) {
  const text = String(message || '').trim();
  if (clientRejectionCode(error?.code, text)) return 'client_unavailable';
  // 传输层可重试失败先于凭据失效判定:超时文案里可能捎带 token 字样,
  // 这种组合只能当网络问题,不能把账号送进失效清理候选。
  if (TRANSIENT_RE.test(text)) return 'network_error';
  // 业务接口的裸 401 只表示本次请求未获授权，不能证明账号凭据已失效。
  if (CREDENTIAL_DEAD_RE.test(text) || UNAUTHORIZED_TOKEN_RE.test(text)) return 'expired';
  return 'refresh_error';
}

// ---------- 实时状态 ----------
function createLiveStatus({ ensureAccessTokenFn, curlApiFn, nowFn = Date.now }) {
  /**
   * @param {object} acc 账号记录
   * @param {object} [options]
   * @param {boolean} [options.staticOnly] 只算本地可得的字段(凭证有效期等),
   *   不发任何网络请求。首屏先用它把卡片画出来,详情等接口回来再补。
   */
  return async function accountLiveStatus(acc, options = {}) {
    const out = {
      token_valid: true, usage: null, personal: null, dict_count: null, user_info: null,
      token_exp: tokenExpiryMs(acc.token), token_days_left: null,
      access_exp: tokenExpiryMs(acc.token), refresh_exp: tokenExpiryMs(acc.refresh_token),
      credential_exp: effectiveCredentialExpiryMs(acc), credential_days_left: null,
      credential_state: acc.refresh_token ? 'ready' : 'legacy',
    };

    const nowMs = nowFn();
    const fillLocal = () => {
      if (out.token_exp) out.token_days_left = Math.floor((out.token_exp - nowMs) / 86400000);
      if (out.credential_exp) out.credential_days_left = Math.floor((out.credential_exp - nowMs) / 86400000);
    };
    fillLocal();
    // 首屏只求「能立刻画出来」:有效期、状态徽章都来自本地 JWT
    // 标记「尚未取到远端数据」,界面据此显示读取中而不是「额度未知」
    if (options.remoteUnavailable || options.clientError) {
      out.token_valid = null;
      out.client_unavailable = true;
      if (options.clientError) {
        out.credential_state = 'api_error';
        out._err = options.clientError;
      }
      return out;
    }
    if (options.staticOnly) { out.loading = true; return out; }

    let token;
    try {
      token = await ensureAccessTokenFn(acc);
    } catch (e) {
      out._err = e.message || String(e);
      out.credential_state = credentialStateForError(e, out._err);
      // 只有确认过期/撤销才算凭据失效;其余是客户端兼容或网络问题,账号本身仍可能是好的
      out.token_valid = out.credential_state === 'expired' ? false : null;
      return out;
    }

    out.token_exp = out.access_exp = tokenExpiryMs(token);
    out.refresh_exp = tokenExpiryMs(acc.refresh_token);
    out.credential_exp = effectiveCredentialExpiryMs(acc);
    fillLocal();

    try {
      const [ui, us, ps, dl] = await Promise.all([
        curlApiFn('GET', '/user/get_user_info', token),
        curlApiFn('POST', '/user/usage_stats', token, {}),
        curlApiFn('POST', '/user/personal_stats', token, {}),
        curlApiFn('GET', '/user/dictionary/list?size=1', token),
      ]);
      out.user_info = ui.data || null;
      out.usage = us.data?.voice_transcription || null;
      out.personal = ps.data || null;
      out.dict_count = dl.data?.total_count ?? null;
      const responses = [[ui, out.user_info], [us, out.usage], [ps, out.personal], [dl, out.dict_count]];
      const apiErrors = [];
      let hasLiveData = false;
      for (const [item, data] of responses) {
        const detail = describeApiError(item.detail || item._error || item._raw);
        const state = credentialStateForError(item, detail);
        if (detail || state === 'client_unavailable' || item.status === 'FAIL' || item.success === false
          || item.code === 401 || item.code === '401') {
          apiErrors.push({ detail, state });
        } else if (data !== null) {
          hasLiveData = true;
        }
      }
      if (apiErrors.length) {
        const clientUnavailable = apiErrors.some(error => error.state === 'client_unavailable');
        const hasExpired = apiErrors.some(error => error.state === 'expired');
        const expired = !hasLiveData && apiErrors.every(error => error.state === 'expired');
        out.credential_state = clientUnavailable ? 'client_unavailable' : expired ? 'expired' : 'api_error';
        out.token_valid = expired ? false : hasLiveData && !clientUnavailable && !hasExpired ? true : null;
        out._err = [...new Set(apiErrors.map(error => error.detail).filter(Boolean))].join('；')
          || 'Typeless API 未返回可用账号数据';
      } else if (!hasLiveData) {
        out.credential_state = 'api_error';
        out.token_valid = null;
        out._err = 'Typeless API 未返回可用账号数据';
      }
    } catch (e) {
      out._err = e.message || String(e);
      const state = credentialStateForError(e, out._err);
      out.credential_state = state === 'expired' ? 'expired' : state === 'client_unavailable' ? 'client_unavailable' : 'api_error';
      out.token_valid = out.credential_state === 'expired' ? false : null;
    }
    return out;
  };
}

const liveStatus = createLiveStatus({
  ensureAccessTokenFn: ensureAccountAccessToken,
  curlApiFn: curlApi,
});

// ---------- 本机内部数据副本(导入前也用于保留现状) ----------
function backupData() {
  const root = path.join(ROOT, 'backups');
  markDirectoryUnindexed(root);
  const dir = fs.mkdtempSync(path.join(root, timestampForPath() + '-'));
  ensurePrivateDir(dir);
  const stamp = path.basename(dir);
  const copied = [];
  for (const f of [
    'accounts.json', config.master_csv, 'dictionary-sync-meta.json',
    'account-sync-tombstones.json',
  ]) {
    const src = path.join(ROOT, f);
    if (fs.existsSync(src)) {
      const dst = path.join(dir, path.basename(f));
      fs.copyFileSync(src, dst);
      chmodPrivateFile(dst);
      copied.push(path.basename(f));
    }
  }
  return { dir, stamp, files: copied };
}

// ---------- 同步(单账号:导出→合并主 CSV→分批回灌→回拉校验) ----------
const IMPORT_BATCH_SIZE = 40;
const SYNC_MAX_ROUNDS = 4;

function dictionaryWriteFailure(response, fallback) {
  const detail = describeApiError(response.detail || response._error || response._raw);
  const code = clientRejectionCode(response.code, detail);
  if (code || response._error || response.detail) return { message: detail || fallback, code };
}

async function deleteTermsFromAccount(acc, accountWordObjects, terms) {
  const token = await ensureAccountAccessToken(acc);
  const targets = new Set((terms || []).map(dictionaryTermKey).filter(Boolean));
  const words = (accountWordObjects || []).filter(word => targets.has(dictionaryTermKey(word.term)));
  let deleted = 0;
  let errorCode;
  const errors = [];
  for (const word of words) {
    if (!word.user_dictionary_id) {
      errors.push(`词条 ${word.term} 缺少删除标识`);
      continue;
    }
    try {
      const r = await curlApi('POST', '/user/dictionary/delete', token, {
        user_dictionary_id: word.user_dictionary_id,
      });
      const failure = dictionaryWriteFailure(r, 'delete_failed');
      if (failure) {
        errors.push(failure.message);
        errorCode = failure.code;
      } else deleted++;
    } catch (e) {
      errors.push(e.message || String(e));
      errorCode = clientRejectionCode(e.code, e.message);
    }
    if (errorCode) break;
    if (words.length > 1) await sleep(80);
  }
  return { requested: words.length, deleted, errors, error_code: errorCode };
}

async function bulkImportTerms(token, terms) {
  const list = [...new Set((terms || []).map(t => String(t).trim()).filter(Boolean))];
  if (!list.length) return { requested: 0, imported: 0, batches: 0, errors: [] };
  let imported = 0;
  let errorCode;
  const errors = [];
  let batches = 0;
  for (let i = 0; i < list.length; i += IMPORT_BATCH_SIZE) {
    const batch = list.slice(i, i + IMPORT_BATCH_SIZE);
    batches++;
    try {
      const r = await curlApi('POST', '/user/dictionary/bulk-import', token, { content: batch.join('\n') });
      const n = r.data?.success_count;
      const failure = dictionaryWriteFailure(r, 'import_failed');
      if (failure?.code) {
        errorCode = failure.code;
        errors.push(failure.message);
      } else if (typeof n === 'number') imported += n;
      else if (failure) errors.push(failure.message);
      else imported += batch.length; // 无 success_count 时按整批计,后续回拉校验兜底
    } catch (e) {
      errors.push(e.message || String(e));
      errorCode = clientRejectionCode(e.code, e.message);
    }
    if (errorCode) break;
    if (i + IMPORT_BATCH_SIZE < list.length) await sleep(200);
  }
  return { requested: list.length, imported, batches, errors, error_code: errorCode };
}

/**
 * 把指定主库回灌到单个账号(分批导入 + 回拉校验)。
 * masterTerms 必须是已定稿的最终并集;不要在回灌中途再扩库。
 */
async function pushMasterToAccount(acc, masterTerms, accountWords, before_count) {
  const token = await ensureAccountAccessToken(acc);
  const rounds = [];
  let words = accountWords.slice();
  let totalImported = 0;
  let errorCode;
  let remaining = termsMissingFrom(masterTerms, words);

  for (let round = 1; round <= SYNC_MAX_ROUNDS && remaining.length; round++) {
    const imp = await bulkImportTerms(token, remaining);
    totalImported += imp.imported;
    errorCode = imp.error_code;
    if (!errorCode) {
      await sleep(300);
      const dl = await fetchAllWords(token);
      words = dl.words.map(w => w.term).filter(Boolean);
    }
    const still = termsMissingFrom(masterTerms, words);
    rounds.push({
      round,
      tried: remaining.length,
      api_imported: imp.imported,
      still_missing: still.length,
      errors: imp.errors,
    });
    // 无进展则停止
    if (errorCode || (still.length >= remaining.length && imp.imported === 0)) {
      remaining = still;
      break;
    }
    remaining = still;
  }

  const after_count = words.length;
  const aligned = remaining.length === 0;
  const master_count = masterTerms.length;
  return {
    user_id: acc.user_id,
    nickname: acc.nickname,
    email: acc.email,
    exported: before_count,
    imported: totalImported,
    before_count,
    after_count,
    master_count,
    missing_after: remaining.length,
    missing_terms: remaining.slice(0, 30),
    aligned,
    error_code: errorCode,
    rounds,
    msg: aligned
      ? `已对齐主库 ${master_count} 词(本号 ${after_count})`
      : `未完全对齐:仍缺 ${remaining.length} 词(主库 ${master_count},本号 ${after_count})`,
  };
}

async function alignAccountDictionary(acc, masterTerms, accountWords, cleanup) {
  const result = cleanup.error_code
    ? {
        user_id: acc.user_id, nickname: acc.nickname, email: acc.email,
        error_code: cleanup.error_code, aligned: false,
      }
    : await pushMasterToAccount(acc, masterTerms, accountWords, accountWords.length);
  result.deleted = cleanup.deleted;
  result.delete_errors = cleanup.errors;
  if (cleanup.errors.length) {
    result.aligned = false;
    result.msg = cleanup.error_code
      ? cleanup.errors.at(-1)
      : `词库新增已检查，但有 ${cleanup.errors.length} 个删除操作失败，将自动重试`;
  }
  return result;
}

async function syncAccount(acc) {
  const token = await ensureAccountAccessToken(acc);
  // 1) 导出本号 → 合并主库
  const dl0 = await fetchAllWords(token);
  const tombstones = dictionaryTombstones();
  const blocked = new Set(Object.keys(tombstones));
  const cleanup = await deleteTermsFromAccount(acc, dl0.words, Object.values(tombstones).map(x => x.term));
  const accountWords = (dl0.words || []).map(w => w.term).filter(Boolean)
    .filter(term => !blocked.has(dictionaryTermKey(term)));
  const masterMerged = writeMaster([...readMaster(), ...accountWords]
    .filter(term => !blocked.has(dictionaryTermKey(term))));
  // 2) 回灌缺词
  return alignAccountDictionary(acc, masterMerged, accountWords, cleanup);
}

/**
 * 全部同步必须两阶段:
 *   1) 先把所有账号词库并集写进主库(只导出、不回灌)
 *   2) 再用最终主库统一回灌每个账号
 * 旧实现按账号顺序 syncAccount,前面的号会在主库尚未收齐时被标成 aligned,
 * 第二遍又跳过 aligned,导致后处理账号贡献的新词无法回灌到前面的号。
 */
async function syncAllAccounts() {
  const accs = readAccounts();
  /** @type {Array<{acc: object, accountWords?: string[], cleanup?: object, error?: string, error_code?: string}>} */
  const prepared = [];

  const tombstones = dictionaryTombstones();
  const tombstoneTerms = Object.values(tombstones).map(x => x.term);
  const blocked = new Set(Object.keys(tombstones));
  let masterCandidate = readMaster().filter(term => !blocked.has(dictionaryTermKey(term)));

  // 阶段 1:全量导出 → 主库并集(此时绝不回灌)
  for (const acc of accs) {
    try {
      const token = await ensureAccountAccessToken(acc);
      const dl0 = await fetchAllWords(token);
      const cleanup = await deleteTermsFromAccount(acc, dl0.words, tombstoneTerms);
      const accountWords = (dl0.words || []).map(w => w.term).filter(Boolean)
        .filter(term => !blocked.has(dictionaryTermKey(term)));
      masterCandidate = [...masterCandidate, ...accountWords];
      prepared.push({ acc, accountWords, cleanup });
    } catch (e) {
      prepared.push({ acc, error: e.message || String(e), error_code: clientRejectionCode(e.code, e.message) });
    }
  }

  const masterFinal = writeMaster(masterCandidate);
  const results = [];

  // 阶段 2:用最终主库回灌每一个成功导出的账号
  for (const item of prepared) {
    const acc = item.acc;
    if (item.error) {
      results.push({
        user_id: acc.user_id,
        nickname: acc.nickname,
        email: acc.email,
        error: item.error,
        error_code: item.error_code,
        aligned: false,
      });
      continue;
    }
    try {
      results.push(await alignAccountDictionary(acc, masterFinal, item.accountWords, item.cleanup));
    } catch (e) {
      results.push({
        user_id: acc.user_id,
        nickname: acc.nickname,
        email: acc.email,
        error: e.message || String(e),
        error_code: clientRejectionCode(e.code, e.message),
        aligned: false,
      });
    }
  }

  const aligned = results.filter(x => x.aligned).length;
  const failed = results.filter(x => x.error || !x.aligned).length;
  const allAligned = failed === 0;
  return {
    results,
    master_count: normalizeMasterTerms(masterFinal).terms.length,
    account_count: accs.length,
    aligned_count: aligned,
    failed_count: failed,
    all_aligned: allAligned,
    msg: accs.length === 0
      ? '尚无账号，添加后会自动对齐词库'
      : failed === 0
      ? `全部 ${accs.length} 个账号已与主库(${normalizeMasterTerms(masterFinal).terms.length} 词)对齐`
      : `${aligned}/${accs.length} 个账号已对齐,${failed} 个仍有差异`,
  };
}

/**
 * 注册并添加新账号·收尾：在用户已登录目标账号后
 * 跳过教程 → 抓 token → 写入 accounts；词库由管理器后台自动对齐
 *
 * opts.captured 存在时走隔离浏览器路径：凭证来自临时 profile 的 local storage，
 * 不再用 CDP 抓（CDP 读的是 Typeless 内存，切号完成前可能还是旧号）。
 */
async function finishNewAccountWizard(opts = {}) {
  const importMaster = opts.import_master === true;
  const nickname = opts.nickname || '';
  const provided = opts.captured || null;
  let skip = null;
  let activationError = null;

  if (provided) {
    // 隔离浏览器路径：先落库 → 注入本机 Typeless → 再跳教程。
    // 顺序不能反：教程完成标记会写进当前登录账号的文件，登录态没切过去就会写到旧号上。
    const user_id = provided.user_id;
    if (!user_id) throw new Error('浏览器凭证里没有账号标识');
    const accs = readAccounts();
    const idx = accs.findIndex(x => x.user_id === user_id);
    const rec = {
      user_id,
      nickname: nickname || provided.email || user_id.slice(0, 8),
      email: provided.email || '',
      role: provided.role || '',
      token: provided.token,
      refresh_token: provided.refresh_token || (idx >= 0 ? accs[idx].refresh_token : null) || null,
      client_user_id: provided.client_user_id || (idx >= 0 ? accs[idx].client_user_id : null) || null,
      captured_at: provided.captured_at || new Date().toISOString(),
      added_at: idx >= 0 ? accs[idx].added_at : new Date().toISOString(),
      updated_at: new Date().toISOString(),
      cloud_only: false,
    };
    writeAccounts(idx >= 0 ? accs.map((x, i) => i === idx ? rec : x) : accs.concat(rec));

    // 注入登录态。激活器只认 accounts 里的记录，所以必须在上一步之后调用。
    try {
      await activateAccountOnDevice(rec);
      skip = await skipOnboarding({ restart: false, saveSnap: true });
      applyOnboardingCompleteToLiveFiles();
      saveSnapshot(user_id);
    } catch (e) {
      // 账号已入库，注入失败不该让用户重做一遍浏览器注册。记下来交给界面提示。
      log('[finish] 新号已入库，但注入本机 Typeless 失败:', e.message);
      activationError = e.message;
    }

    let sync = null;
    if (importMaster) {
      try { sync = await syncAccount(rec); }
      catch (e) { sync = { error: e.message, aligned: false }; }
    }
    return {
      account: rec,
      skip,
      sync,
      activation_error: activationError,
      msg: activationError
        ? `新号 ${rec.nickname || rec.email} 已记录，但没能切到本机 Typeless：${activationError}。可在账号卡片上点「启用」重试。`
        : (sync && sync.aligned
          ? `新号 ${rec.nickname || rec.email} 已添加，教程已跳过，词库已对齐`
          : `新号 ${rec.nickname || rec.email} 已添加，教程已跳过` +
            (sync && !sync.aligned ? '，词库未完全对齐，后台会自动重试' : '，词库将在后台自动对齐')),
    };
  }

  // 1) 跳过教程并固化快照(会重启)
  skip = await skipOnboarding({ restart: true, saveSnap: true });
  await sleep(2500);

  // 2) 抓取凭证
  const captured = await captureTokenCDP();
  const user_id = captured.user_id;
  if (!user_id) throw new Error('已抓到凭证但无法识别 user_id');

  const email = captured.user_info?.email || '';
  const role = (captured.user_info?.roles || []).map(r => r.name).filter(Boolean).join(',') || '';

  // 3) 写入账号表 + 快照(跳过后的文件状态)
  const accs = readAccounts();
  const idx = accs.findIndex(x => x.user_id === user_id);
  const rec = {
    user_id,
    nickname: nickname || email || user_id.slice(0, 8),
    email,
    role,
    token: captured.token,
    refresh_token: captured.refresh_token || (idx >= 0 ? accs[idx].refresh_token : null) || null,
    client_user_id: captured.client_user_id || (idx >= 0 ? accs[idx].client_user_id : null) || null,
    captured_at: captured.captured_at,
    added_at: idx >= 0 ? accs[idx].added_at : new Date().toISOString(),
    updated_at: new Date().toISOString(),
    cloud_only: false,
  };
  if (idx >= 0) accs[idx] = rec; else accs.push(rec);
  writeAccounts(accs);

  // 再写一次完成标记并快照,防止抓 token 过程中被客户端改回
  applyOnboardingCompleteToLiveFiles();
  saveSnapshot(user_id);

  // 4) 可选:从主词库灌入
  let sync = null;
  if (importMaster) {
    try { sync = await syncAccount(rec); }
    catch (e) { sync = { error: e.message, aligned: false }; }
  }

  return {
    account: rec,
    skip,
    sync,
    msg: sync && sync.aligned
      ? `新号 ${rec.nickname || email} 已添加,教程已跳过,词库已对齐`
      : `新号 ${rec.nickname || email} 已添加,教程已跳过` +
        (sync && !sync.aligned ? ',词库未完全对齐,后台会自动重试' : ',词库将在后台自动对齐'),
  };
}

// ---------- 弹窗补丁(自动定位 + asar 完整性处理) ----------
// 枚举渲染层脚本。不能再只找第一个含 paywall 的文件：2.0.1 新增了
// onboarding 埋点 "22_paywall"，会让宽泛搜索命中错误文件。
function detectPaywallFile(header) {
  const found = [];
  const walk = (node, prefix) => {
    if (!node || !node.files) return;
    for (const [name, child] of Object.entries(node.files)) {
      const p = prefix ? prefix + '/' + name : name;
      if (child.files) { walk(child, p); }
      else if (child.offset !== undefined &&
               /^dist\/renderer\/static\/js\//i.test(p) &&
               /\.(?:mjs|js)$/i.test(name)) found.push(p);
    }
  };
  walk(header, '');
  // 优先检查现代 mjs chunk，再检查兼容/历史 js chunk。
  return found.sort((a, b) => Number(/\.js$/i.test(a)) - Number(/\.js$/i.test(b)));
}

function getAsarNode(header, filePath) {
  let node = header;
  for (const part of filePath) {
    if (!node || !node.files) return null;
    node = node.files[part];
  }
  return node || null;
}

// 复制 app.asar 到非 .asar 临时文件,绕过 Electron 打包版 asar hook
// (Windows 用 cmd copy 绕过;macOS 无此困扰,platform.copyRaw 直接 fs 复制)
function asarToTmp(asarPath = ASAR_PATH) {
  const tmp = path.join(os.tmpdir(), `tt_asar_${process.pid}_${Date.now()}.bin`);
  PLAT.copyRaw(asarPath, tmp);
  return tmp;
}
/**
 * 只读读取 app.asar 时，纯 Node 进程不会拦截 .asar 路径，可直接按偏移切片读取，
 * 避免将数百 MB 的 app.asar 整包复制到临时目录再整包载入内存；仅在 Electron 进程内才走临时副本。
 */
function withReadableAsarPath(asarPath, fn) {
  if (process.versions && process.versions.electron) {
    const tmp = asarToTmp(asarPath);
    try { return fn(tmp); }
    finally { try { fs.unlinkSync(tmp); } catch (e) {} }
  }
  return fn(asarPath);
}
function readExactFd(fd, size, position, fileSize) {
  const limit = Number.isSafeInteger(fileSize) ? fileSize : fs.fstatSync(fd).size;
  if (!Number.isSafeInteger(position) || position < 0 || !Number.isSafeInteger(size) || size < 0) {
    throw new Error('app.asar 切片范围不合法');
  }
  if (position > limit || size > limit - position) {
    throw new Error('app.asar 内容不完整，声明条目超出实际文件范围');
  }
  const out = Buffer.alloc(size);
  let total = 0;
  while (total < size) {
    const n = fs.readSync(fd, out, total, size - total, position + total);
    if (n <= 0) throw new Error('读取 app.asar 切片时遇到意外 EOF');
    total += n;
  }
  return out;
}
// 把临时文件覆盖回 app.asar
function tmpToAsar(tmp, asarPath = ASAR_PATH) { PLAT.copyRaw(tmp, asarPath); }

function paywallIntegrityProvider(executable, headerHash) {
  if (IS_MAC && typeof PLAT.readAsarIntegrity === 'function') {
    const declared = PLAT.readAsarIntegrity(executable);
    if (declared) {
      if (declared.hash !== String(headerHash || '').toLowerCase()) {
        const error = new Error('Typeless ElectronAsarIntegrity 与当前 app.asar header 不一致');
        error.code = 'PAYWALL_UNSUPPORTED';
        throw error;
      }
      return declared;
    }
  }
  return { provider: 'legacy-or-fuse' };
}

// 从 .mjs 内容中自动检测付费墙弹窗函数调用,生成等长替换对
// 匹配模式: if(type==='paywall')funcName(argName) 及反向变体
// 返回 [[from, to], ...] 或 null(未找到或数量不足)
function autoDetectReplacementsFromContent(content) {
  const results = [];
  const seen = new Set();

  // 模式1: type==='paywall')func(arg)  —— 最常见的 if 条件分支
  const re1 = /['"]paywall['"]\s*\)\s*(\w+)\s*\(\s*(\w+)\s*\)/g;
  let m;
  while ((m = re1.exec(content)) !== null) {
    const key = m[1] + '(' + m[2] + ')';
    if (!seen.has(key)) { seen.add(key); results.push([key, '(0,' + m[2] + ')']); }
  }

  // 模式2: 'paywall'===type&&func(arg)  —— 短路求值变体
  const re2 = /['"]paywall['"]\s*===\s*\w+(?:\[['"]type['"]\])?\s*&&\s*(\w+)\s*\(\s*(\w+)\s*\)/g;
  while ((m = re2.exec(content)) !== null) {
    const key = m[1] + '(' + m[2] + ')';
    if (!seen.has(key)) { seen.add(key); results.push([key, '(0,' + m[2] + ')']); }
  }

  // 正常应有 2 处( onImportantNotification + onSessionInterrupt )
  return results.length >= 2 ? results : null;
}

// 已补丁代码会从 func(arg) 变成 (0,arg)，函数名已经丢失；仍需能识别幂等状态。
function hasAutoPatchedPaywallCalls(content) {
  const matches = content.match(/['"]paywall['"]\s*\)\s*\(0,\s*\w+\s*\)/g) || [];
  return matches.length >= 2;
}

// 从源码推导等长替换对（供单测与版本探测；运行时补丁仍走 autoDetect + locatePaywallTarget）
function resolvePaywallReplacements(content) {
  const configured = (config.paywall && config.paywall.replacements) || [];
  if (configured.length) {
    const hasConfiguredOld = configured.every(([from]) => content.includes(from));
    const hasConfiguredNew = configured.every(([, to]) => content.includes(to));
    if (hasConfiguredOld || hasConfiguredNew) {
      return { replacements: configured, alreadyPatched: !hasConfiguredOld && hasConfiguredNew, detected: false };
    }
  }

  const patchedPattern = /if\(([_$\w]+)\[(?:'type'|"type")\]===(?:'paywall'|"paywall")\)\(0,\1\)/g;
  if ([...content.matchAll(patchedPattern)].length >= 2) {
    return { replacements: [], alreadyPatched: true, detected: true };
  }

  const callPattern = /if\(([_$\w]+)\[(?:'type'|"type")\]===(?:'paywall'|"paywall")\)([_$\w]+)\(\1\)/g;
  const unique = [];
  for (const match of content.matchAll(callPattern)) {
    const from = `${match[2]}(${match[1]})`;
    const to = `(0,${match[1]})`;
    if (Buffer.byteLength(from) !== Buffer.byteLength(to)) continue;
    if (!unique.some(([existing]) => existing === from)) unique.push([from, to]);
  }
  if (unique.length < 2) {
    throw new Error('无法推导两个等长替换标记；当前 Typeless 版本结构可能已变化');
  }
  return { replacements: unique.slice(0, 2), alreadyPatched: false, detected: true };
}

// 枚举 asar 内全部 js/mjs（作为 dist 路径探测的兜底，避免结构变化或测试夹具漏检）
function listAsarScripts(header) {
  const found = [];
  const walk = (node, prefix) => {
    if (!node || !node.files) return;
    for (const [name, child] of Object.entries(node.files)) {
      const p = prefix ? prefix + '/' + name : name;
      if (child.files) walk(child, p);
      else if (child.offset !== undefined && /\.(?:mjs|js)$/i.test(name)) found.push(p);
    }
  };
  walk(header, '');
  return found;
}

// 找到真正处理 onImportantNotification / onSessionInterrupt 的文件，并验证其中
// 存在两处可等长替换的 paywall 调用。返回第一个含 paywall 的文件会误中埋点。
function locatePaywallTarget(header, buf, dataStart) {
  const configured = (config.paywall.file_path || []).join('/');
  const candidates = [];
  const seen = new Set();
  const push = (rel) => {
    if (!rel || seen.has(rel)) return;
    seen.add(rel);
    candidates.push(rel);
  };
  if (configured) push(configured);
  if (config.paywall.auto_detect_file) {
    for (const rel of detectPaywallFile(header)) push(rel);
    // 严格路径未命中时，再扫全部脚本（真实 asar 与单测夹具都适用）
    for (const rel of listAsarScripts(header)) push(rel);
  }

  for (const rel of candidates) {
    const filePath = rel.split('/');
    const node = getAsarNode(header, filePath);
    if (!node || node.offset === undefined || !node.size) continue;
    const offset = dataStart + (+node.offset);
    const content = Buffer.isBuffer(buf)
      ? buf.subarray(offset, offset + node.size)
      : buf.readRange(offset, node.size);
    const text = content.toString('utf8');
    const configuredOld = config.paywall.replacements.every(([from]) => content.includes(Buffer.from(from, 'utf8')));
    const configuredNew = config.paywall.replacements.every(([, to]) => content.includes(Buffer.from(to, 'utf8')));
    const replacements = autoDetectReplacementsFromContent(text);
    const autoPatched = hasAutoPatchedPaywallCalls(text);
    const semanticMatch = /onImportantNotification/.test(text) && /onSessionInterrupt/.test(text);

    if (configuredOld || configuredNew || (semanticMatch && (replacements || autoPatched))) {
      return {
        filePath, node, content, replacements, autoPatched,
        detected: rel !== configured,
      };
    }
  }
  return null;
}

// 只读检测:app.asar 内目标文件是否已打过补丁
function paywallStatus(executable = TYPELESS_EXE) {
  const asarPath = executable ? PLAT.asarPathFor(executable) : '';
  if (!asarPath || !fs.existsSync(asarPath)) return { exists: false, error: 'app.asar 未找到(Typeless.exe 路径未配置?)' };
  try {
    return withReadableAsarPath(asarPath, readableAsar => {
      const fd = fs.openSync(readableAsar, 'r');
      try {
        const fileSize = fs.fstatSync(fd).size;
        const prefix = readExactFd(fd, 16, 0, fileSize);
        const jl = prefix.readUInt32LE(12);
        if (!jl || jl > 64 * 1024 * 1024) throw new Error('app.asar header 长度异常');
        const dataStart = 16 + jl + ((16 + jl) % 4 ? (4 - ((16 + jl) % 4)) : 0);
        const headerBuf = readExactFd(fd, jl, 16, fileSize);
        const header = JSON.parse(headerBuf.toString('utf8'));
        const headerHash = crypto.createHash('sha256').update(headerBuf).digest('hex');
        const integrity = paywallIntegrityProvider(executable, headerHash);

        const sliceReader = { readRange: (offset, size) => readExactFd(fd, Number(size), Number(offset), fileSize) };
        const target = locatePaywallTarget(header, sliceReader, dataStart);
        if (!target) {
          return {
            exists: true, patched: false,
            error: 'asar 内未找到经过语义验证的付费墙处理文件。' +
                   '当前 Typeless 版本的渲染结构暂不受支持,请更新工具或提交 issue 并附上错误文本。',
          };
        }
        const { filePath, content } = target;
        // 检查所有替换标记
        const repls = config.paywall.replacements;
        const hasOld = repls.every(([from]) => content.includes(Buffer.from(from, 'utf8')));
        const hasNew = repls.every(([, to]) => content.includes(Buffer.from(to, 'utf8')));
        // 若配置标记不匹配,尝试自动检测(方便前端显示是否可自动修复)
        let autoDetected = null;
        if (!hasOld && !hasNew && target.replacements) autoDetected = target.replacements;
        return {
          exists: true,
          patched: (!hasOld && hasNew) || target.autoPatched,
          autoDetected,
          detected_file: target.detected ? filePath.join('/') : null,
          file_path: filePath.join('/'),
          integrity_provider: integrity.provider,
          writable: IS_MAC ? true : isPaywallWritable(executable),
          has_backup: IS_MAC
            ? hasTypelessAppBackup()
            : fs.existsSync(asarPath + '.bak') && fs.existsSync(PLAT.binaryPathFor(executable) + '.bak'),
        };
      } finally {
        try { fs.closeSync(fd); } catch (e) {}
      }
    });
  } catch (e) { return { exists: false, error: e.message }; }
}

// 执行补丁:内容替换 + 同步 per-file SHA256 + (可选)同步 exe 内嵌整头 SHA256
async function patchPaywall(options = {}) {
  const executable = options.executable || TYPELESS_EXE;
  const asarPath = executable ? PLAT.asarPathFor(executable) : '';
  if (!asarPath || !fs.existsSync(asarPath)) throw new Error('app.asar 未找到(Typeless.exe 路径未配置?)');
  if (!executable || !fs.existsSync(executable)) throw new Error('Typeless.exe 未找到');
  const asarBak = asarPath + '.bak', BIN = PLAT.binaryPathFor(executable), exeBak = BIN + '.bak';
  if (IS_LINUX && !isPaywallWritable(executable)) {
    const error = new Error(
      `Linux 安装目录不可写（${path.dirname(BIN)}），系统包安装的 Typeless 无法由普通用户直接打弹窗补丁；不影响多账号切换与词库同步`
    );
    error.code = 'PAYWALL_UNSUPPORTED';
    throw error;
  }
  // Windows 保留历史同目录备份；macOS 必须由上层在 .app 外做完整 Bundle 备份。
  if (!IS_MAC) {
    if (!fs.existsSync(asarBak)) { try { PLAT.copyRaw(asarPath, asarBak); } catch (e) {} }
    if (!fs.existsSync(exeBak)) fs.copyFileSync(BIN, exeBak);
  }

  // macOS 写 exe 前预检:进程未完全退出或无写权限时,fs.openSync(r+) 会抛 EPERM。
  // 提前区分两类原因,给出可操作提示(issue #13)。
  if (IS_MAC) {
    if (!options.staging && PLAT.isAppRunning(executable)) {
      throw new Error(
        'Typeless 进程仍在运行,无法修改应用文件。请先在 Dock 中完全退出 Typeless(⌘Q),再重试。'
      );
    }
    try { fs.accessSync(BIN, fs.constants.W_OK); }
    catch (cause) {
      const error = new Error('需要开启“Typeless 工具集”的 App 管理权限，允许后会自动继续解除弹窗');
      error.code = 'APP_MANAGEMENT_REQUIRED';
      error.permission = { regrant_required: true, cause: cause.code || 'EPERM' };
      throw error;
    }
  }

  // 复制到临时非 .asar 文件操作,绕过 asar hook;最后覆盖回原 asar
  const tmpAsar = asarToTmp(asarPath);
  try {
    const fd = fs.openSync(tmpAsar, 'r+');
    const fsize = fs.statSync(tmpAsar).size;
    const buf = Buffer.alloc(fsize);
    fs.readSync(fd, buf, 0, fsize, 0);
    const jl = buf.readUInt32LE(12);
    const dataStart = 16 + jl + ((16 + jl) % 4 ? (4 - ((16 + jl) % 4)) : 0);
    const headerStart = 16, headerEnd = 16 + jl;
    const header = JSON.parse(buf.subarray(headerStart, headerEnd).toString('utf8'));

    // 定位并语义验证目标文件(同 paywallStatus 逻辑)
    const target = locatePaywallTarget(header, buf, dataStart);
    if (!target) throw new Error('asar 内未找到经过语义验证的付费墙处理文件。当前 Typeless 版本暂不受支持,请更新工具或提交 issue 并附上错误文本');
    const { filePath, node } = target;

    const foff = dataStart + (+node.offset), size = node.size;
    const oldHash = node.integrity.hash;
    const content = Buffer.from(buf.subarray(foff, foff + size));

    let repls = config.paywall.replacements.map(([f, t]) => [Buffer.from(f, 'utf8'), Buffer.from(t, 'utf8')]);
    // 幂等:已打过则跳过
    const alreadyPatched = target.autoPatched || repls.every(([from], i) => !content.includes(from) && content.includes(repls[i][1]));
    if (alreadyPatched) {
      fs.closeSync(fd);
      return { already: true, msg: '已是无弹窗补丁版,无需重复操作' };
    }

    // 检查所有标记是否都存在;若缺失则尝试自动检测(不同版本混淆名不同)
    const allFound = repls.every(([from]) => content.includes(from));
    if (!allFound) {
      const contentStr = content.toString('utf8');
      const detected = target.replacements || autoDetectReplacementsFromContent(contentStr);
      if (detected && detected.length >= 2) {
        const cfgPath = path.join(ROOT, 'config.local.json');
        let localCfg = {};
        try { if (fs.existsSync(cfgPath)) localCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (e) {}
        localCfg.paywall = { ...(localCfg.paywall || {}), file_path: filePath, replacements: detected };
        fs.writeFileSync(cfgPath, JSON.stringify(localCfg, null, 2) + '\n', 'utf8');
        // 重载 config & repls
        config.paywall.file_path = filePath;
        config.paywall.replacements = detected;
        repls = detected.map(([f, t]) => [Buffer.from(f, 'utf8'), Buffer.from(t, 'utf8')]);
      } else {
        throw new Error(
          '未找到标记,且自动检测失败。' +
          '当前 Typeless 版本的代码结构暂不受支持,请更新工具或提交 issue 并附上错误文本'
        );
      }
    }

    // 1) 内容补丁(等长替换)
    for (const [from, to] of repls) {
      const i = content.indexOf(from);
      if (i < 0) throw new Error('内部错误:标记应在 content 中但未找到:' + from.toString());
      if (i !== content.lastIndexOf(from)) throw new Error('标记不唯一(异常):' + from.toString());
      to.copy(content, i);
    }
    const newHash = crypto.createHash('sha256').update(content).digest('hex');

    // 2) 旧整头 SHA256(改 per-file 前) —— 这就是 exe 里现存的 hex
    const oldHeaderHash = crypto.createHash('sha256').update(buf.subarray(headerStart, headerEnd)).digest('hex');
    const integrity = paywallIntegrityProvider(executable, oldHeaderHash);

    // 3) 头里替换 per-file hash(integrity.hash 与 blocks[0],共 2 处,等长 64 hex)
    const headerBuf = buf.subarray(headerStart, headerEnd);
    const oldHB = Buffer.from(oldHash, 'utf8'), newHB = Buffer.from(newHash, 'utf8');
    if (oldHB.length !== newHB.length) throw new Error('hash 长度不一致(异常)');
    let cnt = 0, idxs = [], p = headerBuf.indexOf(oldHB);
    while (p >= 0) { cnt++; idxs.push(p); p = headerBuf.indexOf(oldHB, p + 1); }
    if (cnt !== 2) throw new Error('头里旧 per-file hash 出现 ' + cnt + ' 次,预期 2 次(asar 结构异常)');
    for (const pp of idxs) newHB.copy(headerBuf, pp);

    // 4) 新整头 SHA256(头里 per-file 已改)
    const newHeaderHash = crypto.createHash('sha256').update(buf.subarray(headerStart, headerEnd)).digest('hex');

    // 5) 写回临时 asar 的内容区 + 头区
    fs.writeSync(fd, content, 0, size, foff);
    fs.writeSync(fd, headerBuf, 0, headerBuf.length, headerStart);
    fs.closeSync(fd);

    // 6) 同步外部完整性元数据。macOS 标准 ElectronAsarIntegrity 优先保留；
    //    没有标准元数据的历史版本才尝试关闭 fuse，再回退到二进制内嵌 hash。
    let fuseSkipped = false;
    let exe_hits = 0;
    if (integrity.provider === 'macos-info-plist') {
      tmpToAsar(tmpAsar, asarPath);
      PLAT.writeAsarIntegrity(executable, oldHeaderHash, newHeaderHash);
    } else {
      if (flipFuses && FuseVersion && FuseV1Options) {
        try {
          await flipFuses(BIN, {
            version: FuseVersion.V1,
            [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: false,
          });
          fuseSkipped = true;
        } catch (e) { /* 当前包没有可修改 fuse 时继续检查旧二进制 hash */ }
      }
    }
    if (integrity.provider !== 'macos-info-plist' && !fuseSkipped) {
      const exfd = fs.openSync(BIN, 'r+');
      const estat = fs.statSync(BIN);
      const exb = Buffer.alloc(estat.size);
      fs.readSync(exfd, exb, 0, estat.size, 0);
      const oldEB = Buffer.from(oldHeaderHash, 'utf8'), newEB = Buffer.from(newHeaderHash, 'utf8');
      let ei = exb.indexOf(oldEB), ecnt = 0, eidxs = [];
      while (ei >= 0) { ecnt++; eidxs.push(ei); ei = exb.indexOf(oldEB, ei + 1); }
      if (ecnt < 1) {
        fs.closeSync(exfd);
        const error = new Error('未识别当前 Electron 的 app.asar 完整性存储方式，未修改正式应用');
        error.code = 'PAYWALL_UNSUPPORTED';
        throw error;
      }
      for (const pp of eidxs) newEB.copy(exb, pp);
      fs.writeSync(exfd, exb, 0, estat.size, 0);
      fs.closeSync(exfd);
      exe_hits = ecnt;
    }

    // 7) 非 Info.plist 路径尚未覆盖 app.asar，在完成外部完整性处理后写回。
    if (integrity.provider !== 'macos-info-plist') tmpToAsar(tmpAsar, asarPath);

    // 8) macOS:改过 Mach-O 二进制后必须 ad-hoc 重签名,否则 AMFI/Gatekeeper 拒绝运行(实验性)
    let resign = null;
    if (IS_MAC) {
      resign = PLAT.resignApp(BIN);
      // ad-hoc 签名的指定要求包含 CDHash。内容变化后旧 TCC 行即使仍显示“已开启”也
      // 不再匹配新进程；主动删除旧行，避免用户只能手工点减号才能重新授权。
      if (resign.identity_changed && !options.deferPrivacyReset) {
        try {
          resign.privacy_reset = PLAT.resetPrivacyPermissions(
            'now.typeless.desktop',
            ['Accessibility', 'Microphone']
          );
        } catch (error) {
          resign.privacy_reset = {
            ok: false,
            reset: [],
            failures: ['Accessibility', 'Microphone'],
            error: error.message,
          };
        }
      }
    }

    return {
      already: false, done: true, integrity_provider: integrity.provider,
      fuse_disabled: fuseSkipped, exe_hits, resign,
      file_hash: { old: oldHash, new: newHash },
      header_hash: { old: oldHeaderHash, new: newHeaderHash },
      msg: '补丁已打好,升级/会员弹窗将不再弹出(重启 Typeless 生效)' +
        (IS_MAC
          ? (resign?.identity_changed
            ? (resign?.privacy_reset?.ok
              ? ';已完成 ad-hoc 重签名，并清理签名变化前的旧权限记录。Typeless 重新启动后只需按系统提示为本体重新授权一次'
              : ';已完成 ad-hoc 重签名，但自动清理旧权限记录失败。请在工具集的“macOS 权限说明”中执行一次清理后重新授权')
            : ';已保留当前代码身份并完成严格签名验证')
          : ''),
    };
  } catch (e) {
    // Windows 延续局部回滚；macOS 由上层使用完整 Typeless.app 备份恢复官方 Bundle。
    if (!IS_MAC) {
      try { if (fs.existsSync(exeBak)) fs.copyFileSync(exeBak, BIN); } catch (_) {}
    }
    throw e;
  } finally { try { fs.unlinkSync(tmpAsar); } catch (e) {} }
}

// ---------- Typeless 功能快捷键(直接写 app-settings,绕过设置页冲突校验) ----------
function readAppSettings() {
  if (!fs.existsSync(APP_SETTINGS_FILE)) {
    return { featureShortcutBindings: {} };
  }
  try {
    return JSON.parse(fs.readFileSync(APP_SETTINGS_FILE, 'utf8').replace(/^\uFEFF/, '') || '{}');
  } catch (e) {
    throw new Error('读取 app-settings.json 失败: ' + e.message);
  }
}

function writeAppSettings(settings) {
  fs.mkdirSync(path.dirname(APP_SETTINGS_FILE), { recursive: true });
  // 与 Typeless electron-store 一致:Tab 缩进
  fs.writeFileSync(APP_SETTINGS_FILE, JSON.stringify(settings, null, '\t') + '\n', 'utf8');
}

/** 拆分 "LeftCtrl+Space" → ["LeftCtrl","Space"] */
function parseShortcutBinding(binding) {
  return String(binding || '')
    .split('+')
    .map(s => s.trim())
    .filter(Boolean);
}

/**
 * 规范化并校验一条绑定。
 * @returns {string} 如 "RightCtrl" / "RightCtrl+RightShift"
 */
function normalizeShortcutBinding(bindingOrParts, opts = {}) {
  const maxParts = opts.maxParts != null ? opts.maxParts : SHORTCUT_MAX_PARTS;
  const parts = Array.isArray(bindingOrParts)
    ? bindingOrParts.map(p => String(p || '').trim()).filter(Boolean)
    : parseShortcutBinding(bindingOrParts);
  if (!parts.length) throw new Error('快捷键不能为空');
  if (parts.length > maxParts) {
    throw new Error(`快捷键最多 ${maxParts} 个键(当前 ${parts.length} 个: ${parts.join('+')})`);
  }
  // Typeless 键名:字母数字,可含 Left/Right 前缀;禁止空格与奇怪符号
  for (const p of parts) {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(p)) {
      throw new Error(`无法识别的键名「${p}」。请用 RightCtrl、LeftShift、Space、Insert、A 等格式`);
    }
  }
  // 去重但保序
  const seen = new Set();
  const uniq = [];
  for (const p of parts) {
    if (seen.has(p)) continue;
    seen.add(p);
    uniq.push(p);
  }
  return uniq.join('+');
}

function getFeatureShortcuts() {
  const settings = readAppSettings();
  const raw = (settings && settings.featureShortcutBindings) || {};
  const bindings = {};
  for (const def of FEATURE_SHORTCUT_DEFS) {
    const list = Array.isArray(raw[def.id]) ? raw[def.id].map(String) : [];
    bindings[def.id] = list;
  }
  // 保留未知键,避免写回时丢掉未来版本新功能
  for (const [k, v] of Object.entries(raw)) {
    if (!(k in bindings)) bindings[k] = Array.isArray(v) ? v.map(String) : [];
  }
  return {
    path: APP_SETTINGS_FILE,
    exists: fs.existsSync(APP_SETTINGS_FILE),
    features: FEATURE_SHORTCUT_DEFS,
    bindings,
    max_parts: SHORTCUT_MAX_PARTS,
    note: '直接写入 app-settings.json,可设置 RightCtrl 等设置页会判定冲突的键;保存后需重启 Typeless 生效。',
  };
}

/**
 * 更新功能快捷键。
 * @param {Record<string, string[]|string>} inputBindings 每个功能一条绑定(字符串或单元素数组);
 *   传空字符串或空数组表示解绑该功能,允许只更新/设置其中一部分功能
 * @param {{ restart?: boolean }} opts restart 默认 true:若 Typeless 在跑则杀进程写盘再启动
 */
async function setFeatureShortcuts(inputBindings, opts = {}) {
  if (!inputBindings || typeof inputBindings !== 'object') {
    throw new Error('缺少 bindings');
  }
  const restart = opts.restart !== false;
  const settingsBefore = readAppSettings();
  const prevAll = (settingsBefore.featureShortcutBindings && typeof settingsBefore.featureShortcutBindings === 'object')
    ? { ...settingsBefore.featureShortcutBindings }
    : {};
  const next = {};
  for (const def of FEATURE_SHORTCUT_DEFS) {
    if (!(def.id in inputBindings)) continue;
    const val = inputBindings[def.id];
    // 允许传 "RightCtrl" 或 ["RightCtrl"] 或 ["RightCtrl","RightShift"] 或 [] / ""(解绑)
    let raw;
    if (Array.isArray(val)) {
      if (val.length === 1 && String(val[0]).includes('+')) raw = String(val[0]).trim();
      else raw = val.map(p => String(p || '').trim()).filter(Boolean).join('+');
    } else {
      raw = String(val || '').trim();
    }
    // 空绑定=解绑:该功能不再设快捷键,支持只给部分功能设键
    if (!raw) { next[def.id] = []; continue; }
    const prevBind = Array.isArray(prevAll[def.id]) && prevAll[def.id][0]
      ? String(prevAll[def.id][0])
      : '';
    // 未改动的历史绑定(如官方默认三键)原样保留;新录制仍限制为 1～2 键
    let normalized;
    if (raw === prevBind) {
      normalized = prevBind;
    } else {
      normalized = normalizeShortcutBinding(raw);
    }
    next[def.id] = [normalized];
  }
  if (!Object.keys(next).length) throw new Error('没有可更新的快捷键');

  // 互斥:同一物理组合不要绑到两个功能(易误触)
  const used = new Map();
  const mergedPreview = { ...prevAll, ...next };
  for (const [fid, list] of Object.entries(mergedPreview)) {
    const b = Array.isArray(list) && list[0] ? String(list[0]) : '';
    if (!b) continue;
    if (used.has(b) && used.get(b) !== fid) {
      throw new Error(`快捷键 ${b} 同时绑定了 ${used.get(b)} 与 ${fid},请改成不同组合`);
    }
    used.set(b, fid);
  }

  const wasRunning = isTypelessRunning();
  if (wasRunning) {
    killTypeless();
    await sleep(1200);
  }

  const settings = settingsBefore;
  settings.featureShortcutBindings = { ...prevAll, ...next };
  // 与官方迁移标记保持兼容,避免下次启动被重置
  settings.__COMPATIBLE_FEATURE_SHORTCUT_BINDINGS_MIGRATED_FLAG = true;
  settings.__COMPATIBLE_KEYBOARD_FORMAT_CHECKED_FLAG = true;
  writeAppSettings(settings);

  let relaunched = false;
  if (restart && wasRunning) {
    await launchTypeless();
    relaunched = true;
  }

  return {
    bindings: getFeatureShortcuts().bindings,
    changed: next,
    previous: prevAll,
    restarted: relaunched,
    was_running: wasRunning,
    path: APP_SETTINGS_FILE,
    msg: relaunched
      ? '快捷键已写入并重启 Typeless'
      : (wasRunning ? '快捷键已写入(未重启)' : '快捷键已写入,启动 Typeless 后生效'),
  };
}

// 运行环境信息(供前端 /api/env 排错,尤其 macOS 定位路径问题)
function envInfo() {
  const deviceCacheFile = path.join(DEVICE_CACHE_DIR, 'device.cache');
  const minimumVersion = require('../windows-build.json').node_minimum;
  const actual = process.versions.node.split('.').map(Number);
  const minimum = minimumVersion.split('.').map(Number);
  const nodeSupported = actual[0] > minimum[0] || (actual[0] === minimum[0]
    && (actual[1] > minimum[1] || (actual[1] === minimum[1] && actual[2] >= minimum[2])));
  const info = {
    service: 'typeless-toolkit',
    manager_port: config.manager_port,
    platform: PLAT.os,
    node: process.version,
    typeless_exe: TYPELESS_EXE || null,
    exe_found: !!TYPELESS_EXE,
    userdata_dir: USERDATA_DIR,
    device_cache_dir: DEVICE_CACHE_DIR,
    credential_target: CRED_TARGET,
    asar_path: ASAR_PATH || null,
    data_root: ROOT,
    desktop_host: runtimeOptions.desktopHost || null,
    toolkit_edition: runtimeOptions.edition || null,
    toolkit_distribution: runtimeOptions.distribution || null,
    toolkit_arch: runtimeOptions.arch || process.arch,
    node_path: runtimeOptions.nodePath || process.execPath,
    node_source: runtimeOptions.nodeSource || (runtimeOptions.desktopHost ? null : 'source'),
    node_version: runtimeOptions.nodeVersion || process.version,
    node_sqlite: require('./dictation-state').sqliteAvailable(),
    node_supported: nodeSupported,
    node_minimum_version: minimumVersion,
    api_signature: apiSignatureStatus(),
  };
  // macOS / Linux 额外返回路径/进程探测结果,方便对照实测目录
  if (IS_MAC || IS_LINUX) {
    info.exe_found = !!TYPELESS_EXE && fs.existsSync(TYPELESS_EXE);
    info.typeless_running = isTypelessRunning();
    info.userdata_exists = fs.existsSync(USERDATA_DIR);
    info.device_cache_exists = fs.existsSync(deviceCacheFile);
    info.asar_exists = !!(ASAR_PATH && fs.existsSync(ASAR_PATH));
    info.cdp_port = CDP_PORT;
  }
  if (IS_MAC) {
    const permissionState = toolkitAppManagementState();
    info.app_management_regrant_required = permissionState.regrant_required;
    info.app_management_authorized_at = permissionState.authorized_at || null;
  }
  if (IS_LINUX) {
    info.paywall_writable = isPaywallWritable();
  }
  return info;
}

module.exports = {
  // 常量
  ROOT, CODE_DIR, config, DEFAULT_CONFIG, IS_WIN, IS_MAC, IS_LINUX,
  TYPELESS_EXE, USERDATA_DIR, DEVICE_CACHE_DIR, CRED_TARGET, ASAR_PATH,
  API_BASE, CDP_PORT, MASTER_CSV, DICTIONARY_SYNC_META_FILE, PROFILES_DIR, ACCOUNTS_FILE, SNAPSHOT_FILES,
  APP_SETTINGS_FILE, FEATURE_SHORTCUT_DEFS, SHORTCUT_MAX_PARTS,
  // 工具
  log, sleep, execAsync, execFileAsync, describeApiError,
  detectTypelessExe, loadConfig, resolveManagerPort, envInfo,
  // 账号 / 快照
  readAccounts, writeAccounts, readCurrentUser, currentUserFromStorage,
  saveSnapshot, restoreSnapshot, hasSnapshot, hasValidSnapshot, inspectSnapshot,
  readLiveUserIdentity,
  // 功能快捷键
  getFeatureShortcuts, setFeatureShortcuts, normalizeShortcutBinding, parseShortcutBinding,
  readAppSettings, writeAppSettings,
  // kill / launch / 设备
  isTypelessRunning, killTypeless, stopTypelessForFileWrite, launchTypeless, withSilentLaunch, resetDevice, clearDeviceIdentity, clearLoginResidue, portUp,
  createTypelessAppBackup, createTypelessAppStaging, restoreTypelessAppBackup,
  discardTypelessAppBackup, verifyTypelessAppSignature,
  toolkitAppManagementState, markToolkitAppManagementAuthorized,
  // 主 CSV
  readMaster, writeMaster, replaceMasterTerms, normalizeMasterTerms,
  readDictionarySyncMeta, writeDictionarySyncMeta, dictionaryTombstones,
  recordDictionaryDeletions, clearDictionaryDeletions, dictionaryTermKey,
  // API + CDP
  curlApi, captureTokenCDP, apiSignatureStatus, typelessClientIssue, requireTypelessClient,
  clientRejectionCode,
  fetchAllWords, dictToText, parseJwt, tokenExpiryMs,
  tokenType, tokenUserId, effectiveCredentialExpiryMs, validateCapturedAuth, selectCapturedAuth,
  createAccountCredentialManager, createTypelessRefreshRequest,
  ensureAccountAccessToken, ensureAccountCredentials,
  buildTypelessLoginAuth, createAccountActivator, activateAccountOnDevice,
  // 状态 + 同步 + 备份
  createLiveStatus, liveStatus, syncAccount, syncAllAccounts, pushMasterToAccount, bulkImportTerms,
  deleteTermsFromAccount, backupData,
  // 弹窗补丁
  paywallStatus, patchPaywall, isPaywallWritable,
  resolvePaywallReplacements,
  locatePaywallTarget,
  // 跳新手引导与当前账号探测（日常路径均无需 CDP）
  skipOnboarding, checkOnboardingStatus, detectCurrentAccountFromFile,
  applyOnboardingCompleteToLiveFiles, healOnboardingAfterRestore,
  finishNewAccountWizard, termsMissingFrom,
};
