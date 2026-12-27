#!/usr/bin/env node
/**
 * Typeless 多账号管理器 —— 本地后端服务
 * 提供 HTTP API 供前端 (manager.html) 调用;复用 CDP 抓 token + curl 调 Typeless API。
 * 数据:accounts.json (账号+token,明文) + Typeless词库主清单.csv (主词库)
 *
 * 共享逻辑已抽到 ./lib/common.js,本文件只保留 HTTP 路由层。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const I18N = require('./lib/i18n');
const { spawn } = require('child_process');
const { parseBackup, mergeBundle, createBundle, createBackup } = require('./lib/account-bundle');
const { createQuotaFetcher, createQuotaMonitor, normalizeQuotaConfig } = require('./lib/quota-monitor');
// 听写状态:自动切号必须等到用户没在听写时才执行
const { createDictationWatcher, dictationDbPath, sqliteAvailable } = require('./lib/dictation-state');
const { runtimeOptions, tauriHost } = require('./lib/tauri-host');

const C = require('./lib/common');
const {
  createAccountSyncService,
  createWebDavProvider,
  normalizeSyncConfig,
  redactSyncConfig,
} = require('./lib/account-sync');
const { installOfficialUpdate, officialUpdateStatus } = require('./lib/official-update');
const { createToolkitUpdateController } = require('./lib/toolkit-update');
// 隔离浏览器登录：注册向导用独立 profile 打开登录页，避开主浏览器的旧账号登录态
const browserLogin = require('./lib/browser-login');
const { platform: PLAT } = require('./lib/platform');
const {
  config, ROOT, TYPELESS_EXE, USERDATA_DIR, ASAR_PATH, IS_MAC, IS_LINUX,
  readAccounts, writeAccounts, readCurrentUser,
  saveSnapshot, restoreSnapshot, hasSnapshot, hasValidSnapshot, inspectSnapshot,
  killTypeless, stopTypelessForFileWrite, launchTypeless, withSilentLaunch, isTypelessRunning, resetDevice, clearDeviceIdentity, clearLoginResidue,
  createTypelessAppBackup, createTypelessAppStaging, restoreTypelessAppBackup,
  discardTypelessAppBackup, verifyTypelessAppSignature,
  toolkitAppManagementState, markToolkitAppManagementAuthorized,
  readMaster, writeMaster, replaceMasterTerms,
  readDictionarySyncMeta, writeDictionarySyncMeta,
  recordDictionaryDeletions, clearDictionaryDeletions,
  curlApi, captureTokenCDP,
  ensureAccountAccessToken, activateAccountOnDevice,
  fetchAllWords, dictToText, backupData, envInfo,
  liveStatus, syncAccount, syncAllAccounts,
  paywallStatus, patchPaywall, isPaywallWritable,
  skipOnboarding, checkOnboardingStatus, detectCurrentAccountFromFile,
  applyOnboardingCompleteToLiveFiles, healOnboardingAfterRestore,
  finishNewAccountWizard,
  getFeatureShortcuts, setFeatureShortcuts,
  log, sleep, describeApiError,
} = C;

const PORT = config.manager_port;
const uiPreferences = I18N.createPreferences(ROOT);
function isMacArm64DockSupported(env = envInfo()) {
  return env.platform === 'macos' && env.toolkit_arch === 'arm64' && env.desktop_host === 'tauri';
}
const ACCOUNT_STATUS_CONCURRENCY = 3;
const TYPELESS_APP = TYPELESS_EXE ? String(TYPELESS_EXE).split('/Contents/')[0] : '';
const AUTO_SYNC_INTERVAL_MS = 15 * 60 * 1000;
const AUTO_SYNC_STARTUP_DELAY_MS = 6000;
const AUTO_SYNC_DEBOUNCE_MS = 1200;
const PAYWALL_MAINTENANCE_INTERVAL_MS = 15 * 60 * 1000;
const PAYWALL_MAINTENANCE_STARTUP_DELAY_MS = 2500;
const ACCOUNT_SYNC_CONFIG_FILE = path.join(ROOT, 'account-sync.json');
const ACCOUNT_SYNC_TOMBSTONES_FILE = path.join(ROOT, 'account-sync-tombstones.json');
// 注册向导的隔离浏览器会话（每个进程一份；重启后端即失效，临时 profile 会在下次启动时按时间清理）
let registerWizardSession = null;

function readPrivateJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { return fallback; }
}

function writePrivateJson(file, value) {
  // Windows 的 rename 不能稳定覆盖已存在的目标文件；这些配置很小，直接覆盖更可靠。
  fs.writeFileSync(file, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch (e) {}
}

function readAccountSyncConfig() {
  return readPrivateJson(ACCOUNT_SYNC_CONFIG_FILE, { enabled: false, provider: 'disabled' });
}

function writeAccountSyncConfig(config) { writePrivateJson(ACCOUNT_SYNC_CONFIG_FILE, config); }
function readAccountSyncTombstones() { return readPrivateJson(ACCOUNT_SYNC_TOMBSTONES_FILE, []); }
function writeAccountSyncTombstones(value) { writePrivateJson(ACCOUNT_SYNC_TOMBSTONES_FILE, value); }

function mergeAccountSyncConfig(existing, incoming) {
  const merged = { ...existing, ...incoming };
  if (!incoming.password) merged.password = existing.password || '';
  if (!incoming.sync_password) merged.sync_password = existing.sync_password || '';
  return normalizeSyncConfig(merged);
}

function clearAccountDeletion(userId) {
  const next = readAccountSyncTombstones().filter(item => item.user_id !== userId);
  writeAccountSyncTombstones(next);
}

function recordAccountDeletion(account) {
  if (!account?.user_id) return;
  const now = new Date().toISOString();
  const next = readAccountSyncTombstones().filter(item => item.user_id !== account.user_id);
  next.push({ user_id: account.user_id, deleted_at: now, updated_at: now });
  writeAccountSyncTombstones(next);
}

function removeManagedAccounts(ids) {
  const wanted = new Set((Array.isArray(ids) ? ids : []).map(id => String(id || '').trim()).filter(Boolean));
  if (!wanted.size) return [];
  const accounts = readAccounts();
  const removed = accounts.filter(account => wanted.has(account.user_id));
  if (!removed.length) return [];
  for (const account of removed) recordAccountDeletion(account);
  writeAccounts(accounts.filter(account => !wanted.has(account.user_id)));
  dictionarySync.schedule('account-removed');
  scheduleAccountSync('account-removed');
  return removed.map(account => account.user_id);
}

const accountSync = createAccountSyncService({
  readConfigFn: readAccountSyncConfig,
  readAccountsFn: readAccounts,
  writeAccountsFn: writeAccounts,
  readTombstonesFn: readAccountSyncTombstones,
  writeTombstonesFn: writeAccountSyncTombstones,
  providerFactory: createWebDavProvider,
  readDictionaryFn: readMaster,
  writeDictionaryFn: (terms, merged) => {
    const changed = JSON.stringify(readMaster()) !== JSON.stringify(terms);
    writeMaster(terms);
    const active = Object.fromEntries((merged?.terms || []).filter(item => !item.deleted_at)
      .map(item => [String(item.term).trim().toLowerCase(), { term: item.term, updated_at: item.updated_at }]));
    writeDictionarySyncMeta({ active, tombstones: readDictionarySyncMeta().tombstones });
    if (changed) dictionarySync.schedule('webdav-dictionary');
  },
  readDictionaryTombstonesFn: () => readDictionarySyncMeta(),
  writeDictionaryTombstonesFn: tombstones => {
    const meta = readDictionarySyncMeta(); writeDictionarySyncMeta({ active: meta.active, tombstones });
  },
});
let accountSyncTimer = null;
let accountSyncInterval = null;
function scheduleAccountSync(reason, delay = 800) {
  const config = readAccountSyncConfig();
  if (!config.enabled) return;
  if (accountSyncTimer) clearTimeout(accountSyncTimer);
  accountSyncTimer = setTimeout(() => {
    accountSyncTimer = null;
    accountSync.sync(reason).catch(error => log('[account-sync]', error.message));
  }, delay);
  accountSyncTimer.unref();
}

// 服务端拒绝客户端(20006)与本地校验不可用对用户是同一件事:词库同步暂停。
// 识别规则统一放在 lib/common.js,这里不再维护第二套正则,避免两边漂移。
const CLIENT_UNAVAILABLE_MSG = '当前 Typeless 版本暂不支持客户端校验，词库同步已暂停';
function isClientRejectionError(error) {
  return Boolean(error) && Boolean(C.clientRejectionCode(error.code, String(error.message || '')));
}
/** 同步函数把单账号的失败收进结果行,catch 收不到,需要在这里识别客户端拒绝 */
function clientRejectionInSyncResult(result) {
  const rows = Array.isArray(result && result.results) ? result.results : [];
  for (const row of rows) {
    if (!row || row.aligned) continue;
    if (C.clientRejectionCode(row.error_code, String(row.error || row.msg || ''))) return CLIENT_UNAVAILABLE_MSG;
  }
  return null;
}

function createDictionarySyncController(syncFn, opts = {}) {
  const intervalMs = opts.intervalMs || AUTO_SYNC_INTERVAL_MS;
  const startupDelayMs = opts.startupDelayMs ?? AUTO_SYNC_STARTUP_DELAY_MS;
  const debounceMs = opts.debounceMs ?? AUTO_SYNC_DEBOUNCE_MS;
  const now = opts.now || (() => Date.now());
  const setTimeoutFn = opts.setTimeoutFn || setTimeout;
  const clearTimeoutFn = opts.clearTimeoutFn || clearTimeout;
  const setIntervalFn = opts.setIntervalFn || setInterval;
  const clearIntervalFn = opts.clearIntervalFn || clearInterval;
  const getClientIssue = opts.getClientIssue || (() => null);
  const localMasterCount = opts.localMasterCount;
  const pendingReasons = new Set();
  let debounceTimer = null;
  let intervalTimer = null;
  let inFlight = null;
  let started = false;
  let state = {
    state: 'waiting',
    running: false,
    last_started_at: null,
    last_finished_at: null,
    last_success_at: null,
    next_check_at: null,
    reasons: [],
    summary: null,
    failures: [],
    error: null,
    msg: '等待首次自动检查',
  };

  const iso = value => new Date(value).toISOString();
  const unref = timer => { if (timer && typeof timer.unref === 'function') timer.unref(); return timer; };
  const snapshot = () => ({ ...state, reasons: [...state.reasons] });
  const unavailable = issue => ({
    ...snapshot(),
    state: 'unavailable',
    summary: { master_count: localMasterCount() },
    failures: [],
    error: null,
    msg: issue,
  });
  const status = () => {
    const issue = getClientIssue();
    return issue ? unavailable(issue) : snapshot();
  };

  const schedule = (reason = 'change', delayMs = debounceMs) => {
    pendingReasons.add(reason);
    if (inFlight) return snapshot();
    if (debounceTimer) clearTimeoutFn(debounceTimer);
    const runAt = now() + Math.max(0, delayMs);
    state = { ...state, next_check_at: iso(runAt), reasons: [...pendingReasons] };
    debounceTimer = unref(setTimeoutFn(() => {
      debounceTimer = null;
      run().catch(error => log('[dict-sync] 自动同步失败:', error.message));
    }, Math.max(0, delayMs)));
    return snapshot();
  };

  const run = async (reason) => {
    if (inFlight) return inFlight;
    if (reason) pendingReasons.add(reason);
    if (debounceTimer) {
      clearTimeoutFn(debounceTimer);
      debounceTimer = null;
    }
    const reasons = [...pendingReasons];
    pendingReasons.clear();
    const issue = getClientIssue();
    if (issue) {
      state = { ...unavailable(issue), running: false, next_check_at: null, reasons };
      return { ok: false, error: issue, status: snapshot() };
    }
    state = {
      ...state,
      state: 'checking',
      running: true,
      last_started_at: iso(now()),
      next_check_at: null,
      reasons,
      error: null,
      msg: '正在检查并对齐词库',
    };
    inFlight = (async () => {
      try {
        const result = await syncFn();
        const finishedAt = iso(now());
        const issue = getClientIssue() || clientRejectionInSyncResult(result);
        if (issue) {
          state = { ...unavailable(issue), running: false, last_finished_at: finishedAt };
          return { ok: false, error: issue, status: snapshot() };
        }
        const empty = result.account_count === 0;
        const ok = empty || result.all_aligned;
        state = {
          ...state,
          state: empty ? 'waiting' : (ok ? 'aligned' : 'partial'),
          running: false,
          last_finished_at: finishedAt,
          last_success_at: ok ? finishedAt : state.last_success_at,
          summary: {
            master_count: result.master_count,
            account_count: result.account_count,
            aligned_count: result.aligned_count,
            failed_count: result.failed_count,
            all_aligned: result.all_aligned,
          },
          failures: (result.results || []).filter(row => row.error || !row.aligned).map(row => ({
            user_id: row.user_id, nickname: row.nickname, email: row.email,
            reason: describeApiError(row.error || row.msg, 200),
          })),
          error: null,
          msg: empty ? '尚无账号，添加后会自动对齐' : result.msg,
        };
        return { ok, result, status: snapshot() };
      } catch (error) {
        const finishedAt = iso(now());
        // 本地校验刚失效、或任务中途被服务端拒绝:统一报「不可用」,
        // 否则手动请求会显示 error 而状态轮询显示 unavailable,同一次失败两种口径。
        const issue = getClientIssue() || (isClientRejectionError(error) ? CLIENT_UNAVAILABLE_MSG : null);
        if (issue) {
          state = { ...unavailable(issue), running: false, last_finished_at: finishedAt };
          return { ok: false, error: issue, status: snapshot() };
        }
        state = {
          ...state,
          state: 'error',
          running: false,
          last_finished_at: finishedAt,
          error: error.message || String(error),
          failures: [],
          msg: '自动对齐失败，将在下次检查时重试',
        };
        return { ok: false, error: state.error, status: snapshot() };
      } finally {
        inFlight = null;
        if (pendingReasons.size) schedule('queued-change', debounceMs);
      }
    })();
    return inFlight;
  };

  const start = () => {
    if (started) return snapshot();
    started = true;
    schedule('startup', startupDelayMs);
    state = { ...state, next_check_at: iso(now() + startupDelayMs) };
    intervalTimer = unref(setIntervalFn(() => {
      schedule('periodic', 0);
    }, intervalMs));
    return snapshot();
  };

  const stop = () => {
    started = false;
    if (debounceTimer) clearTimeoutFn(debounceTimer);
    if (intervalTimer) clearIntervalFn(intervalTimer);
    debounceTimer = null;
    intervalTimer = null;
  };

  return { schedule, run, start, stop, status };
}

const dictionarySync = createDictionarySyncController(async () => {
  try { return await syncAllAccounts(); }
  finally { scheduleAccountSync('dictionary-aligned'); }
}, {
  getClientIssue: () => readAccounts().length ? C.typelessClientIssue() : null,
  localMasterCount: () => readMaster().length,
});

function createPaywallMaintenanceController(statusFn, repairFn, runningFn, opts = {}) {
  const intervalMs = opts.intervalMs || PAYWALL_MAINTENANCE_INTERVAL_MS;
  const startupDelayMs = opts.startupDelayMs ?? PAYWALL_MAINTENANCE_STARTUP_DELAY_MS;
  const automaticEnabled = opts.automaticEnabled !== false;
  const now = opts.now || (() => Date.now());
  const setTimeoutFn = opts.setTimeoutFn || setTimeout;
  const clearTimeoutFn = opts.clearTimeoutFn || clearTimeout;
  const setIntervalFn = opts.setIntervalFn || setInterval;
  const clearIntervalFn = opts.clearIntervalFn || clearInterval;
  const fingerprintFn = opts.fingerprintFn || null;
  let startupTimer = null;
  let intervalTimer = null;
  let inFlight = null;
  let started = false;
  let lastFingerprint = null;
  let state = {
    state: automaticEnabled ? 'waiting' : 'manual',
    running: false,
    automatic_enabled: automaticEnabled,
    reason: null,
    last_started_at: null,
    last_finished_at: null,
    last_success_at: null,
    next_check_at: null,
    error: null,
    permission: null,
    result: null,
    msg: automaticEnabled ? '等待自动检查弹窗状态' : '当前运行方式仅支持手动解除弹窗',
  };

  const iso = value => new Date(value).toISOString();
  const unref = timer => { if (timer && typeof timer.unref === 'function') timer.unref(); return timer; };
  const snapshot = () => ({ ...state, permission: state.permission ? { ...state.permission } : null });

  const run = async (reason = 'manual') => {
    if (inFlight) return inFlight;
    let fingerprint = null;
    try { fingerprint = fingerprintFn ? fingerprintFn() : null; } catch (error) {}
    if (reason === 'periodic' && fingerprint && lastFingerprint === fingerprint && state.state === 'patched') {
      state = {
        ...state,
        running: false,
        reason,
        last_finished_at: iso(now()),
        next_check_at: null,
        msg: 'Typeless 程序文件未变化，弹窗补丁状态正常',
      };
      return { ok: true, skipped: true, code: 'ARTIFACT_UNCHANGED', status: snapshot() };
    }
    state = {
      ...state,
      state: 'checking',
      running: true,
      reason,
      last_started_at: iso(now()),
      next_check_at: null,
      error: null,
      permission: null,
      msg: '正在检查弹窗补丁状态',
    };
    const task = (async () => {
      try {
        const current = statusFn();
        if (fingerprint) lastFingerprint = fingerprint;
        if (current.patched) {
          const finishedAt = iso(now());
          state = {
            ...state,
            state: 'patched',
            running: false,
            last_finished_at: finishedAt,
            last_success_at: finishedAt,
            result: { already: true },
            msg: '弹窗补丁状态正常',
          };
          return { ok: true, skipped: true, result: { already: true }, status: snapshot() };
        }
        if (!current.exists || current.error) {
          state = {
            ...state,
            state: 'unsupported',
            running: false,
            last_finished_at: iso(now()),
            error: current.error || '未找到 Typeless app.asar',
            msg: '当前 Typeless 版本暂时无法自动解除弹窗',
          };
          return { ok: false, skipped: true, code: 'PAYWALL_UNSUPPORTED', error: state.error, status: snapshot() };
        }
        if (reason === 'periodic' && runningFn()) {
          state = {
            ...state,
            state: 'deferred',
            running: false,
            last_finished_at: iso(now()),
            msg: '检测到补丁失效，将在下次受控重启时自动修复',
          };
          return { ok: false, skipped: true, code: 'TYPELESS_BUSY', status: snapshot() };
        }

        state = { ...state, msg: '检测到弹窗补丁失效，正在自动修复' };
        const result = await repairFn({ reason });
        try { if (fingerprintFn) lastFingerprint = fingerprintFn(); } catch (error) {}
        const finishedAt = iso(now());
        state = {
          ...state,
          state: 'patched',
          running: false,
          last_finished_at: finishedAt,
          last_success_at: finishedAt,
          error: null,
          permission: null,
          result,
          msg: result.already ? '弹窗补丁状态正常' : '弹窗已自动解除',
        };
        return { ok: true, result, status: snapshot() };
      } catch (error) {
        const permissionRequired = error.code === 'APP_MANAGEMENT_REQUIRED';
        const unsupported = error.code === 'PAYWALL_UNSUPPORTED';
        state = {
          ...state,
          state: permissionRequired ? 'permission-required' : (unsupported ? 'unsupported' : 'error'),
          running: false,
          last_finished_at: iso(now()),
          error: error.message || String(error),
          permission: error.permission || null,
          msg: permissionRequired
            ? '需要开启 Typeless 工具集的“App 管理”权限，允许后会自动继续'
            : (unsupported
              ? '当前 Typeless 版本暂时无法自动解除弹窗'
              : '自动解除弹窗失败，可点击状态按钮重试'),
        };
        return {
          ok: false,
          code: error.code || 'PAYWALL_PATCH_FAILED',
          error: state.error,
          permission: state.permission,
          data: error.data || null,
          status: snapshot(),
        };
      }
    })();
    inFlight = task;
    try {
      return await task;
    } finally {
      if (inFlight === task) inFlight = null;
    }
  };

  const schedule = (reason = 'change', delayMs = 800) => {
    if (!automaticEnabled) return snapshot();
    if (startupTimer) clearTimeoutFn(startupTimer);
    const runAt = now() + Math.max(0, delayMs);
    state = { ...state, next_check_at: iso(runAt), reason };
    startupTimer = unref(setTimeoutFn(() => {
      startupTimer = null;
      run(reason).catch(error => log('[paywall] 自动维护失败:', error.message));
    }, Math.max(0, delayMs)));
    return snapshot();
  };

  const start = () => {
    if (started || !automaticEnabled) return snapshot();
    started = true;
    schedule('startup', startupDelayMs);
    intervalTimer = unref(setIntervalFn(() => {
      run('periodic').catch(error => log('[paywall] 定期检查失败:', error.message));
    }, intervalMs));
    return snapshot();
  };

  const stop = () => {
    started = false;
    if (startupTimer) clearTimeoutFn(startupTimer);
    if (intervalTimer) clearIntervalFn(intervalTimer);
    startupTimer = null;
    intervalTimer = null;
  };

  return { run, schedule, start, stop, status: snapshot };
}

function isTrustedLocalOrigin(req) {
  const origin = req.headers.origin;
  return !origin || origin === `http://127.0.0.1:${PORT}` || origin === `http://localhost:${PORT}`;
}

function isTrustedLocalHost(req) {
  const host = String(req.headers.host || '').toLowerCase();
  return host === `127.0.0.1:${PORT}` || host === `localhost:${PORT}`;
}

// 旧 role 没有归属信息。仅缓存身份明确、且只返回一个已知套餐的实时结果。
const PLAN_ROLES = new Set(['free', 'pro', 'pro_trial']);
function verifiedPlan(userId, info) {
  if (!userId || (info?.user_id ?? info?.id) !== userId) return null;
  const roles = info.roles;
  const role = Array.isArray(roles) && roles.length === 1 ? roles[0]?.name : null;
  return PLAN_ROLES.has(role) ? role : null;
}

function savedPlan(account, snap) {
  if (snap.snapshot_mismatch) return null;
  const plan = account.saved_plan;
  if (account.user_id && plan?.user_id === account.user_id && plan.role === account.role &&
      PLAN_ROLES.has(plan.role)) return plan.role;
  return snap.saved_role || null;
}

function accountForClient(account, live, hasSnapshotValue, snap) {
  const { token, refresh_token, saved_plan, ...safe } = account || {};
  const out = { ...safe, live, has_snapshot: hasSnapshotValue };
  if (snap) {
    out.snapshot_ok = snap.snapshot_ok;
    out.snapshot_mismatch = snap.snapshot_mismatch;
    out.snapshot_email = snap.snapshot_email;
  }
  return out;
}

function accountDeleteId(pathname) {
  const match = String(pathname || '').match(/^\/api\/accounts\/([^/]+)$/);
  return match ? decodeURIComponent(match[1]) : null;
}

function shouldReconnectCurrent(isMac, mode) {
  return !!isMac && mode === '1';
}

async function waitForTypelessRunning(timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isTypelessRunning()) return true;
    await sleep(250);
  }
  return false;
}

function writeDiagnosticLog(prefix, details) {
  const logDir = path.join(ROOT, 'logs');
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(logDir, 0o700); } catch (error) {}
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(logDir, `${prefix}-${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify(details, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch (error) {}
  return file;
}

let paywallPatchInFlight = null;

function isMacAppManagementError(error) {
  if (!IS_MAC || !error) return false;
  if (['EPERM', 'EACCES', 'APP_MANAGEMENT_REQUIRED'].includes(error.code)) return true;
  return /operation not permitted|permission denied|app management|App 管理|没有写入.+权限/i.test(error.message || '');
}

async function runPaywallPatchTransaction({ reason = 'manual' } = {}) {
  if (paywallPatchInFlight) return paywallPatchInFlight;
  paywallPatchInFlight = (async () => {
    const currentStatus = paywallStatus();
    if (currentStatus.patched) {
      return { already: true, msg: '已是无弹窗补丁版,无需重复操作' };
    }
    if (!currentStatus.exists || currentStatus.error) {
      const error = new Error(currentStatus.error || '未找到 Typeless app.asar');
      error.code = 'PAYWALL_UNSUPPORTED';
      throw error;
    }
    if (IS_LINUX && !isPaywallWritable()) {
      const error = new Error('Linux 系统目录只读，普通用户无法直接打弹窗补丁；不影响多账号切换与词库同步');
      error.code = 'PAYWALL_UNSUPPORTED';
      throw error;
    }

    // macOS 保持原有关闭方式；Windows 在 try 内等到 Typeless.exe 真正可写，失败时也能走恢复与重启。
    if (IS_MAC) { killTypeless(); await sleep(1500); }
    // Windows / Linux 延续文件级回滚（若 Linux 配置指向 shell 启动脚本，则备份与恢复实际二进制文件）；
    // macOS 在 .app 外创建完整 Bundle 备份，避免签名时把 rollback 文件纳入资源封印，也确保能恢复 _CodeSignature 与嵌套组件。
    const targetBin = !IS_MAC && TYPELESS_EXE ? PLAT.binaryPathFor(TYPELESS_EXE) : null;
    const rollbackAsar = IS_MAC ? null : ASAR_PATH + '.toolkit-rollback';
    const rollbackExe = targetBin ? targetBin + '.toolkit-rollback' : null;
    let appBackup = null;
    let appStaging = null;
    let hostSwapCompleted = false;
    let result = null;
    let operationError = null;
    let operationPhase = '关闭 Typeless';
    let rollbackError = null;
    let restartError = null;
    try {
      if (!IS_MAC) await stopTypelessForFileWrite();
      operationPhase = '创建补丁前备份';
      if (IS_MAC) {
        if (tauriHost.available) appStaging = createTypelessAppStaging('paywall-patch');
        else appBackup = createTypelessAppBackup('paywall-patch');
      } else {
        fs.copyFileSync(ASAR_PATH, rollbackAsar);
        if (targetBin && rollbackExe) fs.copyFileSync(targetBin, rollbackExe);
        // 复制备份要几秒，期间若有延迟启动的 Typeless 起来，写入前再确认一次
        operationPhase = '确认 Typeless 已退出';
        await stopTypelessForFileWrite({ quietMs: 0 });
      }
      operationPhase = '修改付费墙与 Electron 完整性配置';
      result = await patchPaywall(tauriHost.available ? {
        executable: appStaging.executable,
        staging: true,
        deferPrivacyReset: true,
      } : {});
      if (IS_MAC && tauriHost.available) {
        operationPhase = '由桌面宿主替换 Typeless.app';
        const swap = await tauriHost.request('swap_typeless_app', {
          staging_app: appStaging.app,
          target_app: TYPELESS_APP,
          operation: 'paywall-patch',
        });
        appBackup = swap.backup ? { app: swap.backup } : null;
        hostSwapCompleted = true;
        result.host_swap = swap;
        if (result.resign && typeof swap.identity_changed === 'boolean') {
          result.resign.identity_changed = swap.identity_changed;
          result.resign.privacy_reset = swap.privacy_reset || null;
        }
        result.msg = '补丁已打好,升级/会员弹窗将不再弹出(重启 Typeless 生效)' +
          (swap.identity_changed
            ? (swap.privacy_reset?.ok
              ? ';已完成 ad-hoc 重签名，并清理签名变化前的旧权限记录。Typeless 重新启动后只需按系统提示为本体重新授权一次'
              : ';已完成 ad-hoc 重签名，但自动清理旧权限记录失败。请在工具集的“macOS 权限说明”中执行一次清理后重新授权')
            : ';已保留当前代码身份并完成严格签名验证');
      }
      operationPhase = '验证 macOS 代码签名';
      if (IS_MAC) verifyTypelessAppSignature();
      operationPhase = '启动补丁版 Typeless';
      await launchTypeless();
      operationPhase = '确认补丁版 Typeless 存活';
      if (!(await waitForTypelessRunning())) throw new Error('Typeless 补丁后未能正常启动');
    } catch (error) {
      operationError = error;
      try {
        if (IS_MAC) { killTypeless(); await sleep(500); }
        else {
          // 恢复前同样等 exe 可写；等不到也继续，真正的复制结果会如实记入 rollback_error
          try { await stopTypelessForFileWrite({ quietMs: 0 }); } catch (e) {}
        }
        if (IS_MAC && tauriHost.available && hostSwapCompleted && appBackup?.app) {
          const restored = await tauriHost.request('restore_typeless_backup', {
            backup: appBackup.app,
            target_app: TYPELESS_APP,
          });
          if (restored.backup_discarded) appBackup = null;
        } else if (IS_MAC && !tauriHost.available) {
          if (appBackup) restoreTypelessAppBackup(appBackup);
        } else if (!IS_MAC) {
          if (rollbackAsar && fs.existsSync(rollbackAsar)) fs.copyFileSync(rollbackAsar, ASAR_PATH);
          if (rollbackExe && targetBin && fs.existsSync(rollbackExe)) fs.copyFileSync(rollbackExe, targetBin);
        }
      } catch (restoreError) {
        rollbackError = restoreError;
      }

      if (!rollbackError) {
        try {
          await launchTypeless();
          if (!(await waitForTypelessRunning())) throw new Error('恢复后 Typeless 未能正常启动');
        } catch (launchError) { restartError = launchError; }
      }
    } finally {
      if (!IS_MAC) {
        try { if (rollbackAsar) fs.unlinkSync(rollbackAsar); } catch (error) {}
        try { if (rollbackExe) fs.unlinkSync(rollbackExe); } catch (error) {}
      }
      if (appStaging?.staging_dir) {
        try { fs.rmSync(appStaging.staging_dir, { recursive: true, force: true }); } catch (error) {}
      }
    }

    if (appBackup?.app && (!operationError || (!rollbackError && !restartError))) {
      try {
        discardTypelessAppBackup(appBackup);
        appBackup = null;
        if (result) {
          result.rollback_backup_discarded = true;
          if (result.host_swap) {
            delete result.host_swap.backup;
            result.host_swap.backup_discarded = true;
          }
        }
      } catch (cleanupError) {
        if (result) result.rollback_backup_cleanup_error = cleanupError.message;
        log('[paywall-patch] 无法清理事务备份:', cleanupError.message);
      }
    }

    if (operationError) {
      const diagnosticLog = writeDiagnosticLog('paywall-patch-failure', {
        timestamp: new Date().toISOString(),
        platform: IS_MAC ? 'macos' : (IS_LINUX ? 'linux' : 'windows'),
        phase: operationPhase,
        error: operationError.message,
        rollback_error: rollbackError ? rollbackError.message : null,
        restart_error: restartError ? restartError.message : null,
        backup: appBackup && appBackup.app ? appBackup.app : null,
      });
      const details = [
        `打补丁失败（${operationPhase}）:` + operationError.message,
        rollbackError
          ? '完整回滚失败:' + rollbackError.message
          : (tauriHost.available ? '未替换或已由桌面宿主恢复补丁前版本' : '已恢复补丁前版本'),
        restartError ? '恢复后自动启动失败:' + restartError.message : null,
        appBackup && appBackup.app ? '完整备份:' + appBackup.app : null,
        '诊断日志:' + diagnosticLog,
      ].filter(Boolean).join(';');
      const error = new Error(details);
      error.code = isMacAppManagementError(operationError)
        ? 'APP_MANAGEMENT_REQUIRED'
        : (operationError.code || 'PAYWALL_PATCH_FAILED');
      error.permission = error.code === 'APP_MANAGEMENT_REQUIRED'
        ? { ...toolkitAppManagementState(), regrant_required: true }
        : (operationError.permission || null);
      error.data = { phase: operationPhase, diagnostic_log: diagnosticLog };
      throw error;
    }
    if (IS_MAC && !tauriHost.available) markToolkitAppManagementAuthorized();
    return result;
  })();

  try {
    return await paywallPatchInFlight;
  } finally {
    paywallPatchInFlight = null;
  }
}

const paywallMaintenance = createPaywallMaintenanceController(
  paywallStatus,
  runPaywallPatchTransaction,
  isTypelessRunning,
  // macOS 源码模式由 Terminal/Node 承担 TCC 身份，不能替打包后的工具集申请 App 管理；
  // Linux 系统目录（如 /opt/Typeless）通常只读，仅在可写安装目录时启用自动弹窗维护。
  {
    automaticEnabled: (!IS_MAC || tauriHost.available) && (!IS_LINUX || isPaywallWritable()),
    // 定期检查先比较元数据；Typeless 程序未变化时不复制和解析整个 app.asar。
    fingerprintFn: () => {
      const stat = fs.statSync(ASAR_PATH);
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    },
  }
);

const TOOLKIT_VERSION = require('./package.json').version;
const quotaConfigFile = path.join(ROOT, 'quota-monitor.json');
let quotaConfig;
try { quotaConfig = normalizeQuotaConfig(readPrivateJson(quotaConfigFile, {})); }
catch { quotaConfig = normalizeQuotaConfig(); }
// 听写状态只能通过只读轮询本地历史库获得;运行时不可用时自动切号保持关闭。
const dictationWatcher = createDictationWatcher({ dbPath: dictationDbPath(C.USERDATA_DIR) });
let dictationAvailabilityCache = null;
function probeDictationAvailability() {
  if (!sqliteAvailable()) return { available: false, error: 'no-sqlite' };
  const probe = dictationWatcher.probe();
  const error = dictationWatcher.isActive() ? dictationWatcher.lastError() : null;
  dictationAvailabilityCache = { available: probe.ok && !error, error: error || probe.error || null };
  return dictationAvailabilityCache;
}
function dictationAvailability() {
  return dictationAvailabilityCache?.available ? dictationAvailabilityCache : probeDictationAvailability();
}
const dictationStateAvailable = () => probeDictationAvailability().available;
dictationWatcher.on('error', error => {
  dictationAvailabilityCache = { available: false, error };
});
dictationWatcher.on('ready', () => {
  dictationAvailabilityCache = { available: true, error: null };
});

/**
 * 执行账号切换:校验目标快照 → 保存当前号 → 重启到目标快照。
 * 手动切号路由与自动切号共用同一条路径,避免两套行为分叉。
 */
/**
 * @param {object} [options]
 * @param {boolean} [options.silent] 静默模式:后台无窗口启动 Typeless
 */
async function performAccountSwitch(id, options = {}) {
  // 手动路由与自动切号共用此入口;同一把锁避免两条路径同时重启 Typeless
  if (accountSwitchInFlight) {
    const busy = new Error('正在切换账号，请等待完成');
    busy.status = 409;
    throw busy;
  }
  accountSwitchInFlight = true;
  try {
    return await switchToAccountSnapshot(id, options);
  } finally {
    accountSwitchInFlight = false;
  }
}

/**
 * 真正的切换流程(调用方需已持有 accountSwitchInFlight)
 * @param {object} [options]
 * @param {boolean} [options.silent] 静默模式:Typeless 后台无窗口启动,用户基本无感
 */
async function switchToAccountSnapshot(id, options = {}) {
  const snap = inspectSnapshot(id);
  if (!snap.has_snapshot) {
    const error = new Error('该账号无快照,请先在 Typeless 登录该号后点「更新快照」');
    error.status = 400;
    throw error;
  }
  if (snap.snapshot_mismatch) {
    const who = snap.snapshot_email || snap.snapshot_user_id;
    const error = new Error(`该账号快照已串号(内容实际是 ${who})。请先在 Typeless 登录正确账号,再点「更新快照」覆盖。`);
    error.status = 400;
    throw error;
  }
  if (!snap.snapshot_ok) {
    const error = new Error('该账号快照无效,请重新登录该号后更新快照');
    error.status = 400;
    throw error;
  }
  // 切换前:若当前号在跑,先把当前状态存回(尽量不丢);身份不匹配时跳过,绝不串写
  try {
    const cur = detectCurrentAccountFromFile();
    if (cur.found && cur.user_id && cur.user_id !== id) {
      try { applyOnboardingCompleteToLiveFiles(); } catch (e) {}
      try { saveSnapshot(cur.user_id); }
      catch (e) { log('[switch] 保存当前号快照跳过:', e.message); }
    }
  } catch (e) {}
  killTypeless();
  // 轮询等进程真正退出,而不是无条件死等 1.5 秒:多数机器 300~600ms 内就退干净了。
  {
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && isTypelessRunning()) await sleep(100);
  }
  // 换设备标识:Typeless 按 deviceId 统计本机登录过的账号数,约 3 个就报
  // "The number of users logged into this device has exceeded the limit."。
  // 而切号只换登录态、不动 deviceId,所以连续切号必然撞上限。
  // 每次切号都清掉设备标识,让 Typeless 生成新 ID,计数即归零。
  // 必须在 restoreSnapshot 之前清:user-data.json 依赖设备标识派生的密钥。
  clearDeviceIdentity();
  restoreSnapshot(id);
  const heal = healOnboardingAfterRestore(id);
  // 静默模式:Typeless 判定静默需要「设置里允许自启 + 带静默参数」同时成立,
  // 因此借用期间临时把自启开关打开,启动完立刻恢复原值。
  if (options.silent) await withSilentLaunch(() => launchTypeless({ silent: true }));
  else await launchTypeless();
  paywallMaintenance.schedule('account-switch', 1200);
  return heal;
}

/** 官方 personal_stats 的学习率,用作「个性化程度最高」策略的排序依据 */
async function fetchAccountLearningRatio(userId) {
  const account = readAccounts().find(item => item.user_id === userId);
  if (!account) throw new Error('账号不存在');
  const token = await ensureAccountAccessToken(account);
  const response = await curlApi('POST', '/user/personal_stats', token, {});
  const ratio = response?.data?.total_learning_ratio;
  return typeof ratio === 'number' && Number.isFinite(ratio) ? ratio : 0;
}

const quotaMonitor = createQuotaMonitor({
  readAccounts, readCurrent: detectCurrentAccountFromFile, isRunning: isTypelessRunning,
  inspectSnapshot, config: quotaConfig, getClientIssue: C.typelessClientIssue,
  fetchQuota: createQuotaFetcher({ ensureAccessToken: ensureAccountAccessToken, request: curlApi }),
  // 读不到听写状态时传 null,自动切号会被安全地保持关闭
  dictation: sqliteAvailable() ? dictationWatcher : null,
  // 自动切号按「当前生效的配置」决定是否让 Typeless 后台无窗口启动。
  // 箭头函数延迟执行,因此可以引用稍后才赋值的 quotaMonitor,保证保存后立即生效。
  switchAccount: targetId => performAccountSwitch(targetId, { silent: quotaMonitor.status().config.silent }),
  fetchPersonalStats: fetchAccountLearningRatio,
});
let accountSwitchInFlight = false;

/**
 * 重置设备标识后,按额度规则自动登录一个合格账号。
 * 规则与自动切号一致:剩余额度 > 配置阈值,再按策略(个性化最高 / 剩余最多 / 自定义顺序)挑选。
 * 没有合格账号时停在登录页,不强行挑一个。
 *
 * 流程要点:先选号,再一次性完成「清设备 → 写快照 → 启动」,
 * 避免先启动到登录页、几秒后才切号(用户会看到两次界面跳变)。
 */
async function resetDeviceAndSignIn() {
  // 先选号:此时 Typeless 还在运行,额度查询与快照都可用
  let picked = null;
  let quotaUnavailable = false;
  try { picked = await quotaMonitor.selectBestAccount(null); }
  catch (e) {
    // 客户端校验不可用时额度不可查:照旧重置并停在登录页,但结果要和「查过、确实没有」区分
    quotaUnavailable = e.code === 'TYPELESS_CLIENT_UNAVAILABLE';
    log('[reset] 选号失败:', e.message);
  }

  if (quotaUnavailable) {
    await resetDevice();
    return { signed_in: false, reason: 'quota-unavailable' };
  }

  if (!picked || picked.__none) {
    // 没有合格账号:按老行为重置并停在登录页。
    // 本地校验通过、但所有候选都被服务端拒绝时,同样属于「额度不可查」而不是「查过没有」。
    if (picked && picked.client_unavailable) {
      await resetDevice();
      return { signed_in: false, reason: 'quota-unavailable' };
    }
    await resetDevice();
    return { signed_in: false, reason: 'no-eligible-account' };
  }
  const account = readAccounts().find(a => a.user_id === picked.user_id);
  if (!account) {
    await resetDevice();
    return { signed_in: false, reason: 'account-vanished' };
  }

  // 清设备(不重启)→ 写入目标账号快照 → 交给 activateAccountOnDevice 启动。
  // 不在这里 launchTypeless:activateAccountOnDevice 会用带调试端口的实例启动,
  // 先普通启动一次只会被它立刻杀掉重启,既慢又多一次界面闪现。
  await resetDevice({ restart: false });
  restoreSnapshot(picked.user_id);
  healOnboardingAfterRestore(picked.user_id);
  await activateAccountOnDevice(account);
  return { signed_in: true, user_id: picked.user_id, name: picked.name, remaining: picked.remaining };
}

/** 只有额度提醒与自动切号都开启、且运行时支持时才轮询听写状态,避免无谓的后台查库 */
function syncDictationWatcher() {
  const { enabled, auto_switch } = quotaMonitor.status().config;
  // 监控健康时不需要每三秒读库；进入低额度并确定候选后由 quotaMonitor 启动 watcher。
  if (!(enabled && auto_switch && dictationStateAvailable())) dictationWatcher.stop();
}
const toolkitBackendOwned = tauriHost.available || (
  (runtimeOptions.backendOwner || process.env.TYPELESS_TOOLKIT_BACKEND_OWNER) === 'desktop-host' &&
  path.resolve(runtimeOptions.installDir || process.env.TYPELESS_TOOLKIT_INSTALL_DIR || '') === path.resolve(C.CODE_DIR, '..')
);
const toolkitUpdate = createToolkitUpdateController({
  platform: IS_MAC ? 'darwin' : (IS_LINUX ? 'linux' : 'win32'),
  codeRoot: C.CODE_DIR,
  dataRoot: ROOT,
  currentVersion: TOOLKIT_VERSION,
  parentPid: process.pid,
  hostPid: runtimeOptions.hostPid || Number(process.env.TYPELESS_TOOLKIT_HOST_PID || 0) || process.pid,
  backendOwned: toolkitBackendOwned,
  flavor: IS_MAC ? runtimeOptions.edition : undefined,
  arch: IS_MAC ? runtimeOptions.arch : undefined,
});

// ---------- HTTP ----------
function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(I18N.localizeResponse(obj, uiPreferences.read())));
}
// 文本文件下载(词库导出用)
function sendDownload(res, filename, text) {
  res.writeHead(200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"`,
  });
  res.end('﻿' + text); // 带 BOM,Excel/记事本不乱码
}
function readBody(req) {
  return new Promise(r => {
    let b = '';
    req.on('data', d => b += d);
    req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch (e) { r({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://localhost:${PORT}`);
  const p = u.pathname; const m = req.method;
  try {
    if (!isTrustedLocalHost(req)) {
      return send(res, 403, { status: 'FAIL', msg: '拒绝无效的本地 Host' });
    }
    if (req.headers.origin && !isTrustedLocalOrigin(req)) {
      return send(res, 403, { status: 'FAIL', msg: '拒绝来自外部网页的请求' });
    }
    // 图标资源
    if (m === 'GET' && (p === '/icon.png' || p === '/favicon.ico')) {
      try {
        var iconPath = path.join(C.CODE_DIR, 'assets', 'icon-rounded.png');
        if (!fs.existsSync(iconPath)) iconPath = path.join(C.CODE_DIR, 'icon', 'icon-rounded.png');
        if (!fs.existsSync(iconPath)) iconPath = path.join(C.CODE_DIR, 'icon.png');
        if (!fs.existsSync(iconPath)) iconPath = path.join(path.dirname(C.CODE_DIR), 'icon.png');
        if (!fs.existsSync(iconPath)) iconPath = path.join(C.CODE_DIR, 'icon', 'icon.png');
        if (fs.existsSync(iconPath)) {
          res.writeHead(200, {
            'Content-Type': 'image/png',
            'Cache-Control': 'no-cache, no-store, must-revalidate',
          });
          return res.end(fs.readFileSync(iconPath));
        }
      } catch (e) {}
      res.writeHead(404); return res.end('not found');
    }

    if (m === 'GET' && p === '/assets/i18n.js') {
      res.writeHead(200, {'Content-Type':'text/javascript; charset=utf-8', 'Cache-Control':'no-cache'});
      return res.end(fs.readFileSync(path.join(C.CODE_DIR, 'assets', 'i18n.js'), 'utf8'));
    }
    if (m === 'GET' && p === '/api/preferences/language') {
      return send(res, 200, {status:'OK', data:{language:uiPreferences.read(), supported:I18N.SUPPORTED}});
    }
    if (m === 'POST' && p === '/api/preferences/language') {
      const body = await readBody(req);
      if (!I18N.SUPPORTED.includes(body.language)) return send(res, 400, {status:'FAIL', msg:'Unsupported interface language.'});
      const language = uiPreferences.write(body.language);
      return send(res, 200, {status:'OK', data:{language}});
    }
    if (m === 'GET' && p === '/api/preferences/dock-icon') {
      return send(res, 200, {
        status: 'OK',
        data: { supported: isMacArm64DockSupported(), visible: uiPreferences.readDockIcon() },
      });
    }
    if (m === 'POST' && p === '/api/preferences/dock-icon') {
      const body = await readBody(req);
      if (!isMacArm64DockSupported() || !tauriHost.available) {
        return send(res, 409, { status: 'FAIL', msg: '仅 macOS Apple Silicon (arm64) 桌面端支持 Dock 栏图标常驻设置' });
      }
      if (typeof body.visible !== 'boolean') {
        return send(res, 400, { status: 'FAIL', msg: 'Dock 栏图标设置参数无效' });
      }
      try {
        await tauriHost.request('set_dock_icon_visible', { visible: body.visible });
      } catch (error) {
        return send(res, 409, { status: 'FAIL', msg: error.message });
      }
      const visible = uiPreferences.writeDockIcon(body.visible);
      return send(res, 200, {
        status: 'OK',
        data: { visible },
        msg: visible ? '已开启 Dock 栏图标常驻' : '已关闭 Dock 栏图标常驻',
      });
    }

    // 前端首页
    if (m === 'GET' && (p === '/' || p === '/index.html' || p === '/manager.html')) {
      const html = fs.readFileSync(path.join(C.CODE_DIR, 'manager.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(I18N.renderPage(html, uiPreferences.read()));
    }
    if (m === 'GET' && p === '/api/quota-monitor/status') {
      // auto_switch_available 供界面判断能否开启自动切号(取决于运行时能否读取听写状态)
      const dictation = dictationAvailability();
      return send(res, 200, { status: 'OK',
        data: { ...quotaMonitor.status(), auto_switch_available: dictation.available,
          auto_switch_error: dictation.error } });
    }
    // 原生托盘只读提醒标识；不传账号名或凭证，不执行切换。
    if (m === 'GET' && p === '/api/quota-monitor/notification') {
      const state = quotaMonitor.status();
      const active = isTypelessRunning() &&
        detectCurrentAccountFromFile().user_id === state.current?.user_id;
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      if (!active || !state.alert_id) return res.end('');
      // auto: 前缀表示自动切号倒计时已开始，托盘据此提示“即将自动切换”而不是“额度不足”。
      // 静默模式不弹倒计时,因此永远不会走到这个前缀。
      if (state.state === 'auto_countdown') return res.end('auto:' + state.alert_id);
      // 自动切号失败:静默模式下也要让用户知道没切成
      if (state.state === 'error' && state.error_code === 'AUTO_SWITCH_FAILED') {
        return res.end('failed:' + state.alert_id);
      }
      return res.end(state.state === 'low' ? state.alert_id : '');
    }
    if (m === 'POST' && p === '/api/quota-monitor/config') {
      try {
        const settings = normalizeQuotaConfig(await readBody(req));
        if (settings.auto_switch && !quotaMonitor.status().config.auto_switch && !dictationStateAvailable()) {
          throw new Error('当前运行环境无法读取 Typeless 听写状态，不能开启自动切号');
        }
        writePrivateJson(quotaConfigFile, settings);
        const data = quotaMonitor.configure(settings);
        syncDictationWatcher();
        return send(res, 200, { status: 'OK', data });
      } catch (error) { return send(res, 400, { status: 'FAIL', msg: error.message }); }
    }
    if (m === 'POST' && p === '/api/quota-monitor/check') {
      return send(res, 200, { status: 'OK', data: quotaMonitor.check() });
    }
    // 用户在倒计时里点了取消:本次低额度周期内不再自动切换
    if (m === 'POST' && p === '/api/quota-monitor/cancel-auto') {
      return send(res, 200, { status: 'OK', data: quotaMonitor.cancelAutoSwitch() });
    }
    // 跨设备账号同步：配置读取始终脱敏，远端仅保存加密后的 refresh 凭证。
    if (m === 'GET' && p === '/api/account-sync/config') {
      return send(res, 200, { status: 'OK', data: redactSyncConfig(readAccountSyncConfig()) });
    }
    if (m === 'POST' && p === '/api/account-sync/config') {
      const body = await readBody(req);
      const config = mergeAccountSyncConfig(readAccountSyncConfig(), body);
      if (config.enabled && (!config.username || !config.password || !config.sync_password)) {
        return send(res, 400, { status: 'FAIL', msg: '请完整填写用户名、应用密码和同步密码' });
      }
      writeAccountSyncConfig(config);
      if (config.enabled) scheduleAccountSync('config-saved', 200);
      return send(res, 200, { status: 'OK', data: redactSyncConfig(config), msg: config.enabled ? '账号同步配置已保存' : '账号同步已关闭' });
    }
    if (m === 'POST' && p === '/api/account-sync/test') {
      try {
        const provider = createWebDavProvider(readAccountSyncConfig());
        const result = await provider.testConnection();
        return send(res, 200, { status: 'OK', data: result, msg: 'WebDAV 连接成功' });
      } catch (e) { return send(res, 400, { status: 'FAIL', msg: e.message }); }
    }
    if (m === 'GET' && p === '/api/account-sync/status') {
      return send(res, 200, { status: 'OK', data: accountSync.status() });
    }
    if (m === 'POST' && p === '/api/account-sync/run') {
      try {
        const result = await accountSync.sync('manual');
        const scope = normalizeSyncConfig(readAccountSyncConfig()).sync_scope;
        const parts = [];
        if (['accounts', 'all'].includes(scope)) parts.push(`账号同步完成：${result.account_count ?? 0} 个账号，${result.deleted_count ?? 0} 条删除记录`);
        if (['dictionary', 'all'].includes(scope)) parts.push(`词库同步完成：${result.dictionary_count ?? 0} 个词条，${result.dictionary_deleted_count ?? 0} 条删除记录`);
        return send(res, 200, { status: 'OK', data: result, sync_scope: scope, sync_status: accountSync.status(), msg: parts.join('\n') });
      } catch (e) {
        return send(res, 502, { status: 'FAIL', data: accountSync.status(), msg: e.message });
      }
    }
    // 账号列表(含实时状态)
    if (m === 'GET' && p === '/api/accounts') {
      const accs = readAccounts();
      // 首屏优先:?quick=1 只返回本地可得的字段(有效期、快照状态),
      // 不发任何官方接口,页面先据此把卡片画出来,再补一次完整状态。
      const quick = u.searchParams.get('quick') === '1';
      const clientIssue = !quick && accs.length > 0 ? C.typelessClientIssue() : null;
      const remoteUnavailable = !!clientIssue;
      let live;
      if (quick || remoteUnavailable) {
        live = await Promise.all(accs.map(acc => liveStatus(acc, { staticOnly: true, remoteUnavailable, clientError: clientIssue })));
      } else {
        // 上游 c5f784f:限制状态查询并发，避免账号多时瞬间启动大量 curl。
        live = new Array(accs.length);
        let cursor = 0;
        const worker = async () => {
          while (cursor < accs.length) {
            const i = cursor++;
            live[i] = await liveStatus(accs[i]).catch(e => ({ token_valid: null, _err: e.message }));
          }
        };
        await Promise.all(Array.from(
          { length: Math.min(ACCOUNT_STATUS_CONCURRENCY, accs.length) },
          () => worker()
        ));
        const roleUpdates = new Map();
        for (const [i, account] of accs.entries()) {
          const info = live[i].user_info;
          const owner = info?.user_id ?? info?.id;
          if (owner != null && owner !== account.user_id) {
            live[i] = { token_valid: null, credential_state: 'api_error', user_info: null };
            continue;
          }
          const role = verifiedPlan(account.user_id, info);
          if (!role || live[i].token_valid !== true || live[i].credential_state === 'api_error') continue;
          if (account.role === role && account.saved_plan?.user_id === account.user_id &&
              account.saved_plan.role === role) continue;
          account.role = role;
          roleUpdates.set(account.user_id, role);
        }
        if (roleUpdates.size) {
          try {
            const fresh = readAccounts();
            let dirty = false;
            for (const item of fresh) {
              const next = roleUpdates.get(item.user_id);
              if (next) {
                item.role = next;
                item.saved_plan = { user_id: item.user_id, role: next };
                dirty = true;
              }
            }
            if (dirty) writeAccounts(fresh);
          } catch (e) {}
        }
      }
      const data = accs.map((a, i) => {
        const snap = inspectSnapshot(a.user_id);
        if (quick || remoteUnavailable) live[i].saved_role = savedPlan(a, snap);
        return accountForClient(a, live[i], snap.has_snapshot, snap);
      });
      return send(res, 200, { status: 'OK', data, quick, remote_unavailable: remoteUnavailable });
    }
    // 当前账号只读 app-storage.json；页面每 20 秒轮询也绝不能因此重启 Typeless。
    // 仅显式 ?reconnect=1 才允许 macOS 进入 CDP 自愈，日常 UI 不使用该模式。
    if (m === 'GET' && p === '/api/current') {
      const info = detectCurrentAccountFromFile();
      if (info.found) {
        return send(res, 200, {
          status: 'OK',
          data: { user_id: info.user_id, email: info.email, roles: info.roles, source: 'local-storage' },
        });
      }
      const local = readCurrentUser();
      if (local) return send(res, 200, { status: 'OK', data: local });
      const reconnectMode = u.searchParams.get('reconnect');
      if (shouldReconnectCurrent(IS_MAC, reconnectMode)) {
        try { const c = await captureTokenCDP(null, true); return send(res, 200, { status: 'OK', data: c }); }
        catch (e) { return send(res, 200, { status: 'FAIL', msg: e.message }); }
      }
      return send(res, 200, { status: 'FAIL', msg: info.error || '无法探测当前账号' });
    }
    // 抓取当前账号(准备添加)
    if (m === 'POST' && p === '/api/capture') {
      try { const c = await captureTokenCDP(); return send(res, 200, { status: 'OK', data: c }); }
      catch (e) { return send(res, 500, { status: 'FAIL', msg: e.message }); }
    }
    // 保存账号(写入前尽量固化新手引导完成状态,再存快照)
    if (m === 'POST' && p === '/api/accounts') {
      const b = await readBody(req);
      const accs = readAccounts();
      const idx = accs.findIndex(x => x.user_id === b.user_id);
      const rec = {
        user_id: b.user_id,
        nickname: b.nickname || b.email || (b.user_id || '').slice(0, 8),
        email: b.email, role: b.role, token: b.token, captured_at: b.captured_at,
        refresh_token: b.refresh_token || (idx >= 0 ? accs[idx].refresh_token : null) || null,
        client_user_id: b.client_user_id || (idx >= 0 ? accs[idx].client_user_id : null) || null,
        added_at: idx >= 0 ? accs[idx].added_at : new Date().toISOString(),
        updated_at: new Date().toISOString(),
        cloud_only: false,
      };
      if (idx >= 0) accs[idx] = rec; else accs.push(rec);
      writeAccounts(accs);
      clearAccountDeletion(rec.user_id);
      // 不杀进程地补写引导完成,再快照,避免「添加时教程未完成」写进 profiles
      try { applyOnboardingCompleteToLiveFiles(); } catch (e) { log('[accounts] onboarding patch:', e.message); }
      try {
        saveSnapshot(b.user_id);
      } catch (e) {
        return send(res, 400, {
          status: 'FAIL',
          msg: `账号已记录,但快照未写入: ${e.message}`,
          data: rec,
        });
      }
      const snap = inspectSnapshot(rec.user_id);
      dictionarySync.schedule(idx >= 0 ? 'account-updated' : 'account-added');
      paywallMaintenance.schedule(idx >= 0 ? 'account-updated' : 'account-added', 1200);
      scheduleAccountSync(idx >= 0 ? 'account-updated' : 'account-added');
      return send(res, 200, { status: 'OK', data: accountForClient(rec, null, snap.has_snapshot, snap) });
    }
    // 手动更新当前账号快照(当前 Typeless 登录态 -> 该账号)
    if (m === 'POST' && p.startsWith('/api/accounts/') && p.endsWith('/snapshot')) {
      const id = decodeURIComponent(p.split('/')[3]);
      try {
        try { applyOnboardingCompleteToLiveFiles(); } catch (e) {}
        saveSnapshot(id);
        const snap = inspectSnapshot(id);
        return send(res, 200, {
          status: 'OK',
          msg: '快照已保存',
          has_snapshot: snap.has_snapshot,
          snapshot_ok: snap.snapshot_ok,
        });
      } catch (e) {
        return send(res, 400, { status: 'FAIL', msg: e.message });
      }
    }
    // 从 WebDAV 拉到的新账号只有长期凭证；用官方 auth:login IPC 在本机建立登录态和快照。
    if (m === 'POST' && p.startsWith('/api/accounts/') && p.endsWith('/activate')) {
      const id = decodeURIComponent(p.split('/')[3]);
      const account = readAccounts().find(item => item.user_id === id);
      if (!account) return send(res, 404, { status: 'FAIL', msg: '账号不存在' });
      try {
        const result = await activateAccountOnDevice(account);
        const snap = inspectSnapshot(id);
        dictionarySync.schedule('cloud-account-activated');
        paywallMaintenance.schedule('cloud-account-activated', 1200);
        scheduleAccountSync('cloud-account-activated');
        return send(res, 200, {
          status: 'OK',
          msg: '账号已在此设备启用并切换，Typeless 已启动',
          data: accountForClient(result.account, null, snap.has_snapshot, snap),
        });
      } catch (e) {
        return send(res, 500, { status: 'FAIL', msg: '启用云端账号失败：' + e.message });
      }
    }
    // 切换到此账号(还原快照 + 若教程未完成则现场治愈 + 重启)
    if (m === 'POST' && p.startsWith('/api/accounts/') && p.endsWith('/switch')) {
      const id = decodeURIComponent(p.split('/')[3]);
      try {
        const body = await readBody(req);
        if (body.quota_guard) {
          try { await quotaMonitor.validateSwitch(id, body.quota_guard); }
          catch (error) {
            quotaMonitor.invalidate();
            return send(res, 409, { status: 'FAIL', msg: error.message });
          }
        }
        const heal = await performAccountSwitch(id);
        return send(res, 200, {
          status: 'OK',
          msg: heal.healed
            ? '已切换并补写新手引导完成标记,Typeless 已重启'
            : '已切换并重启 Typeless',
          data: heal,
        });
      } catch (e) {
        return send(res, e.status || 500, { status: 'FAIL', msg: e.message || '切换失败' });
      } finally {
        quotaMonitor.invalidate();
      }
    }
    // 解除设备限制(重置设备 ID,准备注册新账号)
    if (m === 'POST' && p === '/api/reset-device') {
      // 重置前尽量保存当前号快照
      try {
        const cur = detectCurrentAccountFromFile();
        if (cur.found && cur.user_id) {
          try { applyOnboardingCompleteToLiveFiles(); } catch (e) {}
          saveSnapshot(cur.user_id);
        }
      } catch (e) {}
      await resetDevice();
      return send(res, 200, { status: 'OK', msg: '设备已重置,Typeless 已以新设备 ID 启动(登录页),可注册新账号' });
    }
    // 重置设备标识并按额度规则自动登录一个合格账号(权限与维护页)
    if (m === 'POST' && p === '/api/reset-device-and-sign-in') {
      // 重置前尽量保存当前号快照
      try {
        const cur = detectCurrentAccountFromFile();
        if (cur.found && cur.user_id) {
          try { applyOnboardingCompleteToLiveFiles(); } catch (e) {}
          saveSnapshot(cur.user_id);
        }
      } catch (e) {}
      try {
        const outcome = await resetDeviceAndSignIn();
        return send(res, 200, {
          status: 'OK',
          data: outcome,
          msg: outcome.signed_in
            ? `设备标识已重置，并已自动登录「${outcome.name}」（剩余 ${outcome.remaining} 字）`
            : outcome.reason === 'quota-unavailable'
              ? '设备标识已重置；当前 Typeless 版本暂不支持读取额度，未执行额度选号，已停在登录页'
              : '设备标识已重置；按当前额度规则没有符合条件的账号，已停在登录页',
        });
      } catch (error) {
        return send(res, 500, { status: 'FAIL', msg: '重置设备后自动登录失败：' + (error.message || error) });
      }
    }
    // 注册并添加新账号·开始:保存当前快照 → 解除设备 → 打开隔离浏览器
    if (m === 'POST' && p === '/api/register-wizard/start') {
      const prev = detectCurrentAccountFromFile();
      let snapshot_saved = false;
      if (prev.found && prev.user_id) {
        try { applyOnboardingCompleteToLiveFiles(); } catch (e) {}
        saveSnapshot(prev.user_id);
        snapshot_saved = true;
      }
      await resetDevice();

      // 主浏览器里如果还留着上一个账号的网页登录态，登录页会直接把旧号登回来
      // （网页端把凭证存在 localStorage，点「打开桌面应用」走 typeless:// 深链）。
      // 所以改成用独立 profile 的浏览器打开登录页，注册完直接读该 profile 的
      // localStorage 取新号凭证，再注入本机 Typeless。
      let browser = null;
      try {
        browserLogin.cleanupOldProfiles(ROOT);
        const detected = browserLogin.detectChromiumBrowser();
        if (detected) {
          const profileDir = browserLogin.createIsolatedProfile(ROOT);
          await browserLogin.launchIsolatedBrowser(detected, profileDir, browserLogin.LOGIN_URL);
          browser = { name: detected.name, profile_dir: profileDir, isolated: true };
          registerWizardSession = { prev_user_id: prev.found ? prev.user_id : null, profile_dir: profileDir, captured: null };
        }
      } catch (e) {
        log('[register-wizard] 隔离浏览器启动失败，退回手动流程:', e.message);
        registerWizardSession = null;
      }

      return send(res, 200, {
        status: 'OK',
        data: {
          previous_user_id: prev.found ? prev.user_id : null,
          previous_email: prev.found ? prev.email : null,
          snapshot_saved,
          browser,
        },
        msg: browser
          ? `已解除设备限制，并打开了一个独立的 ${browser.name} 窗口用于注册。请在该窗口里注册或登录新账号，完成后回到这里点「完成」。`
          : '已解除设备限制。请在 Typeless 中注册或登录新账号，完成后回到管理器点「完成」。',
      });
    }
    // 注册并添加新账号·探测是否已登录目标账号
    if (m === 'GET' && p === '/api/register-wizard/status') {
      const prevId = u.searchParams.get('previous_user_id') || '';
      // 隔离浏览器路径：状态看的是临时 profile 的 local storage，不是本机 Typeless
      if (registerWizardSession && registerWizardSession.profile_dir) {
        const found = browserLogin.readTokenFromProfile(registerWizardSession.profile_dir);
        const browserUserId = found ? (browserLogin.tokenUserId(found.accessToken) || found.userId) : null;
        const isNew = !!browserUserId && browserUserId !== (registerWizardSession.prev_user_id || '');
        return send(res, 200, {
          status: 'OK',
          data: {
            logged_in: !!browserUserId,
            is_new_account: isNew,
            user_id: browserUserId || null,
            email: found ? found.email : null,
            roles: null,
            source: 'isolated-browser',
            msg: !browserUserId
              ? '尚未在注册窗口完成登录，请继续'
              : (isNew
                ? `已检测到新账号 ${found.email || browserUserId}，可点完成`
                : '注册窗口里仍是原账号，请换一个账号登录'),
          },
        });
      }
      const cur = detectCurrentAccountFromFile();
      if (!cur.found) {
        return send(res, 200, {
          status: 'OK',
          data: { logged_in: false, waiting: true, msg: '尚未检测到登录,请在 Typeless 完成注册/登录' },
        });
      }
      const isNew = !prevId || cur.user_id !== prevId;
      return send(res, 200, {
        status: 'OK',
        data: {
          logged_in: true,
          is_new_account: isNew,
          user_id: cur.user_id,
          email: cur.email,
          roles: cur.roles,
          msg: isNew
            ? `已检测到账号 ${cur.email || cur.user_id},可点完成`
            : '当前仍是原账号,请注册/登录另一个号,或继续用完成流程刷新凭证',
        },
      });
    }
    // 注册新账号·收尾:跳过教程 + 抓 token + 入库；词库随后后台自动对齐
    if (m === 'POST' && p === '/api/register-wizard/finish') {
      try {
        const b = await readBody(req);
        let captured = null;
        // 隔离浏览器路径：等临时 profile 里出现「非原账号」的凭证，最多等 20 秒
        if (registerWizardSession && registerWizardSession.profile_dir) {
          const hit = await browserLogin.waitForNewToken(
            registerWizardSession.profile_dir,
            registerWizardSession.prev_user_id,
            20000,
          );
          if (!hit) throw new Error('注册窗口里还没有检测到新账号凭证，请确认浏览器里已经完成注册或登录');
          captured = {
            user_id: hit.userId,
            email: hit.token.email || '',
            token: hit.token.accessToken,
            refresh_token: hit.token.refreshToken,
            client_user_id: null,
            captured_at: new Date().toISOString(),
          };
        }
        const result = await finishNewAccountWizard({
          import_master: false,
          nickname: b.nickname || '',
          captured,
        });
        if (registerWizardSession && registerWizardSession.profile_dir) {
          browserLogin.removeIsolatedProfile(registerWizardSession.profile_dir);
        }
        registerWizardSession = null;
        dictionarySync.schedule('registered-account');
        clearAccountDeletion(result.account.user_id);
        scheduleAccountSync('registered-account');
        paywallMaintenance.schedule('registered-account', 1200);
        const safeResult = {
          ...result,
          account: accountForClient(result.account, null, hasSnapshot(result.account.user_id)),
        };
        return send(res, 200, { status: 'OK', data: safeResult, msg: result.msg });
      } catch (e) {
        return send(res, 500, { status: 'FAIL', msg: '完成新号流程失败:' + e.message });
      }
    }
    if (m === 'POST' && p === '/api/desktop-host') {
      const body = await readBody(req);
      if (!tauriHost.available) {
        return send(res, 409, { status: 'FAIL', msg: '当前不是 Tauri 桌面宿主模式' });
      }
      const methods = new Set([
        'set_theme',
        'save_account_bundle',
        'save_dictionary',
        'open_privacy_settings',
        'reset_privacy_permissions',
        'open_toolkit_update_file',
        'open_toolkit_update_and_quit',
      ]);
      if (!methods.has(body.method)) {
        return send(res, 400, { status: 'FAIL', msg: '不支持的桌面宿主操作' });
      }
      try {
        const result = await tauriHost.request(body.method, body.params || {});
        return send(res, 200, { status: 'OK', data: result });
      } catch (error) {
        return send(res, 409, { status: 'FAIL', msg: error.message });
      }
    }
    // 查询去弹窗补丁状态(只读)
    if (m === 'GET' && p === '/api/paywall-status') {
      return send(res, 200, { status: 'OK', data: paywallStatus() });
    }
    if (m === 'GET' && p === '/api/paywall-maintenance') {
      return send(res, 200, { status: 'OK', data: paywallMaintenance.status() });
    }
    if (m === 'POST' && p === '/api/paywall-maintenance/retry') {
      const outcome = await paywallMaintenance.run('permission-retry');
      return send(res, outcome.ok ? 200 : 409, {
        status: outcome.ok ? 'OK' : 'FAIL',
        data: outcome,
        msg: outcome.ok ? (outcome.result?.msg || outcome.status?.msg) : (outcome.error || outcome.status?.msg),
      });
    }
    // Typeless Toolkit 自身更新：所有平台可检查并下载经过 SHA-256 校验的发布包。
    // Windows 在界面退出后由独立 helper 替换代码文件；macOS 只下载并打开 DMG，
    // 不把 ad-hoc 签名版本伪装成可无感安装的自动更新。
    if (m === 'GET' && p === '/api/toolkit-update') {
      try {
        const status = await toolkitUpdate.check({ force: u.searchParams.get('force') === '1' });
        return send(res, 200, { status: 'OK', data: status });
      } catch (error) {
        return send(res, 502, { status: 'FAIL', data: toolkitUpdate.status(), msg: error.message });
      }
    }
    if (m === 'GET' && p === '/api/toolkit-update/status') {
      return send(res, 200, { status: 'OK', data: toolkitUpdate.status() });
    }
    if (m === 'POST' && p === '/api/toolkit-update/download') {
      await readBody(req);
      if (toolkitUpdate.status().running) {
        return send(res, 202, { status: 'OK', data: toolkitUpdate.status(), msg: '工具集更新包正在下载' });
      }
      toolkitUpdate.download().catch(error => log('[toolkit-update] 下载失败:', error.message));
      return send(res, 202, { status: 'OK', data: toolkitUpdate.status(), msg: '已开始下载并校验工具集更新包' });
    }
    if (m === 'POST' && p === '/api/toolkit-update/install') {
      await readBody(req);
      try {
        const result = await toolkitUpdate.prepareWindowsInstall();
        return send(res, 202, {
          status: 'OK', data: result,
          msg: runtimeOptions.distribution === 'installer'
            ? `工具集 ${result.version} 安装程序已启动，退出后继续安装，用户数据保留`
            : `工具集 ${result.version} 已准备完成，退出当前窗口后将保留 data 目录并自动替换程序文件`,
        });
      } catch (error) {
        return send(res, 409, { status: 'FAIL', data: toolkitUpdate.status(), msg: error.message });
      }
    }
    // 查询 Typeless 官方 updater 已下载的更新包（macOS）
    if (m === 'GET' && p === '/api/official-update') {
      return send(res, 200, { status: 'OK', data: officialUpdateStatus({ typelessAppPath: TYPELESS_APP }) });
    }
    // 校验并安装官方更新包,恢复官方签名;当前应用先移到工具集数据目录备份
    if (m === 'POST' && p === '/api/official-update/install') {
      await readBody(req);
      let result;
      try {
        result = await installOfficialUpdate({
          typelessAppPath: TYPELESS_APP,
          dataRoot: ROOT,
          userDataDir: USERDATA_DIR,
          launchInstalledApp: false,
          swapStagedApp: tauriHost.available
            ? ({ stagingApp, targetApp, operation }) => tauriHost.request('swap_typeless_app', {
              staging_app: stagingApp,
              target_app: targetApp,
              operation,
            })
            : null,
          restoreStagedApp: tauriHost.available
            ? ({ backupApp, targetApp }) => tauriHost.request('restore_typeless_backup', {
              backup: backupApp,
              target_app: targetApp,
            })
            : null,
        });
        if (IS_MAC && !tauriHost.available) markToolkitAppManagementAuthorized();
      } catch (error) {
        if (isMacAppManagementError(error)) {
          return send(res, 409, {
            status: 'FAIL',
            data: { code: 'APP_MANAGEMENT_REQUIRED', permission: toolkitAppManagementState() },
            msg: 'macOS 尚未允许“Typeless 工具集”管理其他 App，请开启后重试',
          });
        }
        throw error;
      }
      const maintenance = await paywallMaintenance.run('official-update');
      result.paywall_maintenance = maintenance;
      if (!maintenance.ok && !isTypelessRunning()) {
        try { await launchTypeless(); } catch (error) {
          result.paywall_launch_error = error.message;
        }
      }
      if (maintenance.ok && !maintenance.result?.already) {
        result.msg += '；弹窗补丁已自动重新应用';
      } else if (!maintenance.ok && maintenance.code === 'APP_MANAGEMENT_REQUIRED') {
        result.msg += '；请开启工具集的 App 管理权限，允许后会自动继续解除弹窗';
      } else if (!maintenance.ok && maintenance.code === 'PAYWALL_UNSUPPORTED') {
        result.msg += '；当前 Typeless 版本暂不支持自动解除弹窗，请更新工具集';
      } else if (!maintenance.ok) {
        result.msg += '；自动解除弹窗失败，可在工具栏状态入口重试';
      }
      if (!isTypelessRunning()) {
        await launchTypeless();
        if (!(await waitForTypelessRunning())) throw new Error('Typeless 更新后未能正常启动');
      }
      if (result.backup) {
        try {
          discardTypelessAppBackup(result.backup);
          delete result.backup;
          result.rollback_backup_discarded = true;
        } catch (cleanupError) {
          result.rollback_backup_cleanup_error = cleanupError.message;
          log('[official-update] 无法清理事务备份:', cleanupError.message);
        }
      }
      return send(res, 200, { status: 'OK', data: result, msg: result.msg });
    }
    // 手动入口保留为状态查看与失败重试；正常情况下由后台维护自动完成。
    if (m === 'POST' && p === '/api/patch-paywall') {
      const outcome = await paywallMaintenance.run('manual');
      return send(res, outcome.ok ? 200 : (outcome.code === 'APP_MANAGEMENT_REQUIRED' ? 409 : 500), {
        status: outcome.ok ? 'OK' : 'FAIL',
        data: outcome.ok ? outcome.result : outcome,
        msg: outcome.ok ? (outcome.result?.msg || outcome.status?.msg) : (outcome.error || outcome.status?.msg),
      });
    }
    // 跳过新手引导(双写本地文件 + 写入当前账号快照)
    if (m === 'POST' && p === '/api/skip-onboarding') {
      try {
        const r = await skipOnboarding({ restart: true, saveSnap: true });
        return send(res, 200, { status: 'OK', data: r, msg: r.note });
      } catch (e) {
        return send(res, 500, { status: 'FAIL', msg: '跳过新手引导失败:' + e.message });
      }
    }
    // 查询新手引导状态
    if (m === 'GET' && p === '/api/onboarding-status') {
      try {
        const r = await checkOnboardingStatus();
        return send(res, 200, { status: 'OK', data: r });
      } catch (e) {
        return send(res, 200, { status: 'OK', data: { completed: false, reason: e.message } });
      }
    }
    // 把主词库导入此账号(走完整 sync 回灌校验)
    if (m === 'POST' && p.startsWith('/api/accounts/') && p.endsWith('/import-master')) {
      const id = decodeURIComponent(p.split('/')[3]);
      const acc = readAccounts().find(x => x.user_id === id);
      if (!acc) return send(res, 404, { status: 'FAIL', msg: '账号不存在' });
      C.requireTypelessClient();
      const r = await syncAccount(acc);
      dictionarySync.schedule('single-account-sync');
      return send(res, 200, { status: r.aligned ? 'OK' : 'FAIL', data: r, msg: r.msg });
    }
    // 从源账号复制词库到此账号
    if (m === 'POST' && p.startsWith('/api/accounts/') && p.includes('/copy-from/')) {
      const parts = p.split('/');
      const dstId = decodeURIComponent(parts[3]);
      const srcId = decodeURIComponent(parts[5]);
      const accs = readAccounts();
      const src = accs.find(x => x.user_id === srcId);
      const dst = accs.find(x => x.user_id === dstId);
      if (!src || !dst) return send(res, 404, { status: 'FAIL', msg: '账号不存在' });
      C.requireTypelessClient();
      const srcToken = await ensureAccountAccessToken(src);
      const dstToken = await ensureAccountAccessToken(dst);
      const sl = await fetchAllWords(srcToken);
      const srcWords = (sl.words || []).map(w => w.term).filter(Boolean);
      const dl = await fetchAllWords(dstToken);
      const have = new Set((dl.words || []).map(w => w.term));
      const missing = srcWords.filter(w => !have.has(w));
      let imported = 0;
      if (missing.length) {
        const r = await curlApi('POST', '/user/dictionary/bulk-import', dstToken, { content: missing.join('\n') });
        imported = r.data?.success_count ?? 0;
      }
      dictionarySync.schedule('dictionary-copy');
      return send(res, 200, { status: 'OK', data: { src_count: srcWords.length, imported, already: srcWords.length - missing.length } });
    }
    // 批量移除账号。只删本机管理记录，并记一条同步墓碑。
    if (m === 'POST' && p === '/api/accounts/batch-delete') {
      const body = await readBody(req);
      const ids = Array.isArray(body.user_ids) ? body.user_ids : null;
      if (!ids || !ids.length || ids.length > 200 || ids.some(id => typeof id !== 'string' || !id.trim() || id.length > 200)) {
        return send(res, 400, { status: 'FAIL', msg: '请提供要移除的账号' });
      }
      const removed = removeManagedAccounts(ids);
      return send(res, 200, { status: 'OK', data: { removed: removed.length } });
    }
    // 删除账号
    const deleteAccountId = m === 'DELETE' ? accountDeleteId(p) : null;
    if (deleteAccountId) {
      removeManagedAccounts([deleteAccountId]);
      return send(res, 200, { status: 'OK' });
    }
    // 单账号词库(全量分页)
    if (m === 'GET' && p.startsWith('/api/accounts/') && p.endsWith('/dictionary')) {
      const id = decodeURIComponent(p.split('/')[3]);
      const acc = readAccounts().find(x => x.user_id === id);
      if (!acc) return send(res, 404, { status: 'FAIL', msg: '账号不存在' });
      C.requireTypelessClient();
      const token = await ensureAccountAccessToken(acc);
      const dl = await fetchAllWords(token);
      return send(res, 200, { status: 'OK', data: dl });
    }
    // 导出单账号词库为 txt 文件下载
    if (m === 'GET' && p.startsWith('/api/accounts/') && p.endsWith('/dictionary/export')) {
      const id = decodeURIComponent(p.split('/')[3]);
      const acc = readAccounts().find(x => x.user_id === id);
      if (!acc) return send(res, 404, { status: 'FAIL', msg: '账号不存在' });
      C.requireTypelessClient();
      const token = await ensureAccountAccessToken(acc);
      const dl = await fetchAllWords(token);
      const name = (acc.nickname || id).replace(/[\\/:*?"<>|]/g, '_');
      return sendDownload(res, `Typeless词库_${name}.txt`, dictToText(dl.words));
    }
    // 单账号同步(分批导入 + 回拉校验)
    if (m === 'POST' && p.startsWith('/api/accounts/') && p.endsWith('/sync')) {
      const id = decodeURIComponent(p.split('/')[3]);
      const acc = readAccounts().find(x => x.user_id === id);
      if (!acc) return send(res, 404, { status: 'FAIL', msg: '账号不存在' });
      C.requireTypelessClient();
      const r = await syncAccount(acc);
      dictionarySync.schedule('single-account-sync');
      return send(res, 200, { status: r.aligned ? 'OK' : 'FAIL', data: r, msg: r.msg });
    }
    // 自动词库对齐状态
    if (m === 'GET' && p === '/api/dictionary-sync/status') {
      return send(res, 200, { status: 'OK', data: dictionarySync.status() });
    }
    // 手动立即检查:与后台任务共用 single-flight,不会重复并发同步
    if (m === 'POST' && p === '/api/dictionary-sync/run') {
      const outcome = await dictionarySync.run('manual');
      const result = outcome.result;
      return send(res, 200, {
        status: outcome.ok ? 'OK' : 'FAIL',
        data: result ? result.results : [],
        summary: result ? {
          master_count: result.master_count,
          account_count: result.account_count,
          aligned_count: result.aligned_count,
          failed_count: result.failed_count,
          all_aligned: result.all_aligned,
        } : outcome.status?.summary,
        sync_status: outcome.status,
        msg: result?.msg || outcome.error || outcome.status?.msg,
      });
    }
    // 兼容旧入口,同样进入自动对齐控制器
    if (m === 'POST' && p === '/api/sync-all') {
      const outcome = await dictionarySync.run('legacy-manual');
      const r = outcome.result;
      if (!r) return send(res, 200, { status: 'FAIL', data: [], summary: outcome.status?.summary, msg: outcome.error || '同步失败' });
      return send(res, 200, {
        status: r.all_aligned ? 'OK' : 'FAIL',
        data: r.results,
        summary: {
          master_count: r.master_count,
          account_count: r.account_count,
          aligned_count: r.aligned_count,
          failed_count: r.failed_count,
          all_aligned: r.all_aligned,
        },
        msg: r.msg,
      });
    }
    // 给账号加单个词
    if (m === 'POST' && p.startsWith('/api/accounts/') && p.endsWith('/word')) {
      const id = decodeURIComponent(p.split('/')[3]);
      const acc = readAccounts().find(x => x.user_id === id);
      const b = await readBody(req);
      if (!acc) return send(res, 404, { status: 'FAIL', msg: '账号不存在' });
      C.requireTypelessClient();
      const token = await ensureAccountAccessToken(acc);
      const r = await curlApi('POST', '/user/dictionary/bulk-import', token, { content: b.term });
      if (r._error || r.detail) return send(res, 502, { status: 'FAIL', msg: String(r.detail || r._error || r._raw || '添加失败') });
      clearDictionaryDeletions([b.term]);
      dictionarySync.schedule('word-added');
      return send(res, 200, { status: 'OK', data: r.data });
    }
    // 删账号单个词(按 term)
    if (m === 'DELETE' && p.startsWith('/api/accounts/') && p.endsWith('/word')) {
      const id = decodeURIComponent(p.split('/')[3]);
      const acc = readAccounts().find(x => x.user_id === id);
      if (!acc) return send(res, 404, { status: 'FAIL', msg: '账号不存在' });
      const term = u.searchParams.get('term');
      C.requireTypelessClient();
      const token = await ensureAccountAccessToken(acc);
      const dl = await fetchAllWords(token);
      const w = (dl.words || []).find(x => x.term === term);
      if (!w) return send(res, 404, { status: 'FAIL', msg: '词条不存在' });
      const r = await curlApi('POST', '/user/dictionary/delete', token, { user_dictionary_id: w.user_dictionary_id });
      if (r._error || r.detail) return send(res, 502, { status: 'FAIL', msg: String(r.detail || r._error || r._raw || '删除失败') });
      recordDictionaryDeletions([term], `account:${id}`);
      dictionarySync.schedule('word-deleted');
      scheduleAccountSync('word-deleted');
      return send(res, 200, { status: 'OK', data: r.data, msg: '已删除，并将在后台从其他账号同步移除' });
    }
    // 主 CSV
    if (m === 'GET' && p === '/api/master') return send(res, 200, { status: 'OK', data: readMaster() });
    if (m === 'POST' && p === '/api/master') {
      const b = await readBody(req);
      const incomingKeys = new Set((b.terms || []).map(term => String(term || '').trim().toLowerCase()).filter(Boolean));
      const removedCount = readMaster().filter(term => !incomingKeys.has(String(term).toLowerCase())).length;
      if (removedCount > 500) {
        return send(res, 400, {
          status: 'FAIL',
          msg: `本次将同步删除 ${removedCount} 个词，已超过单次 500 条安全上限。请分批删除，避免对每个账号产生大量远端写入。`,
        });
      }
      const changed = replaceMasterTerms(b.terms || [], { mergeDuplicates: true });
      dictionarySync.schedule('master-edited');
      scheduleAccountSync('master-edited');
      return send(res, 200, {
        status: 'OK',
        data: changed.terms,
        changes: { added: changed.added.length, removed: changed.removed.length },
        merged: changed.merged,
        msg: changed.removed.length
          ? `已保存，新增 ${changed.added.length} 条、移除 ${changed.removed.length} 条；后台将自动对齐所有账号`
          : `已保存，后台将自动对齐所有账号`,
      });
    }
    // 导出主词库为 txt 下载
    if (m === 'GET' && p === '/api/master/export') {
      return sendDownload(res, 'Typeless主词库.txt', readMaster().join('\n'));
    }
    // 桌面宿主和更新程序的轻量就绪探测。这里不调用 envInfo()，
    // 避免首次请求因解析 Typeless app.asar 而阻塞启动或更新握手。
    if (m === 'GET' && p === '/api/ready') {
      return send(res, 200, {
        status: 'OK',
        data: { service: 'typeless-toolkit', toolkit_version: TOOLKIT_VERSION },
      });
    }
    // 运行环境信息(排错用:平台、探测到的路径、凭据名)
    if (m === 'GET' && p === '/api/env') {
      const dictation = dictationAvailability();
      const env = envInfo();
      return send(res, 200, {
        status: 'OK',
        data: { ...env, toolkit_version: TOOLKIT_VERSION, code_root: C.CODE_DIR,
          auto_switch_available: dictation.available, auto_switch_error: dictation.error,
          mac_dock_icon_supported: isMacArm64DockSupported(env),
          mac_dock_icon_visible: uiPreferences.readDockIcon() },
      });
    }
    if (p.startsWith('/api/windows-migration/')) {
      if (runtimeOptions.desktopHost !== 'windows' || runtimeOptions.distribution !== 'installer' || !toolkitBackendOwned) {
        return send(res, 409, { status: 'FAIL', msg: '旧目录迁移仅用于 Windows 安装版；便携版请使用备份导入。' });
      }
      const { previewMigration, prepareMigration, targetEmpty } = require('./lib/windows-migration');
      if (m === 'GET' && p === '/api/windows-migration/status') {
        return send(res, 200, { status: 'OK', data: {
          eligible: targetEmpty(ROOT, config.master_csv), target_dir: ROOT,
          last_result: readPrivateJson(path.join(ROOT, 'windows-migration-result.json'), null),
        } });
      }
      if (m === 'POST' && (p === '/api/windows-migration/preview' || p === '/api/windows-migration/apply')) {
        const body = await readBody(req);
        const request = { sourceDir: String(body.source_dir || '').trim(), targetDir: ROOT,
          masterName: config.master_csv, installDir: runtimeOptions.installDir,
          hostPid: runtimeOptions.hostPid, backendPid: process.pid };
        try {
          const result = p.endsWith('/apply') ? await prepareMigration(request) : previewMigration(request);
          const { entries, ...summary } = result;
          return send(res, 200, { status: 'OK', data: summary });
        } catch (error) {
          return send(res, 409, { status: 'FAIL', msg: error.message });
        }
      }
    }
    // 一键备份(账号表 + 主词库,带时间戳)
    if (m === 'POST' && p === '/api/backup') {
      const r = backupData();
      return send(res, 200, { status: 'OK', data: r, msg: `已备份 ${r.files.length} 个文件到 backups/${r.stamp}` });
    }
    if (m === 'POST' && p === '/api/backup/open-directory') {
      const dir = path.join(ROOT, 'backups');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      await new Promise((resolve, reject) => {
        const opener = IS_MAC ? '/usr/bin/open' : (IS_LINUX ? 'xdg-open' : 'explorer.exe');
        const child = spawn(opener, [dir], {
          detached: true,
          stdio: 'ignore',
        });
        child.once('error', reject);
        child.once('spawn', () => { child.unref(); resolve(); });
      });
      return send(res, 200, { status: 'OK', msg: '已打开备份目录' });
    }
    if (m === 'GET' && p === '/api/account-bundle/status') {
      const accounts = readAccounts();
      const result = createBundle(accounts);
      const exportable = new Set(result.bundle.accounts.map(account => account.user_id));
      const skipped = new Map(result.skipped.map(item => [item.user_id, item.reason]));
      return send(res, 200, {
        status: 'OK',
        data: { total: result.total, exported: result.exported, skipped: result.skipped, dictionary_total: readMaster().length,
          accounts: accounts.map(account => ({ user_id: account.user_id,
            nickname: account.nickname || '', email: account.email || '',
            exportable: exportable.has(account.user_id), reason: skipped.get(account.user_id) || null })) },
      });
    }
    if (m === 'GET' && p === '/api/account-bundle/export') {
      const unified = u.searchParams.get('backup') === '1';
      const includeAccounts = !unified || u.searchParams.get('include_accounts') !== '0';
      const includeDictionary = unified && u.searchParams.get('include_dictionary') !== '0';
      if (!includeAccounts && !includeDictionary) return send(res, 400, { status: 'FAIL', msg: '请选择账号或主词库' });
      const ids = u.searchParams.getAll('user_id');
      const accounts = readAccounts();
      let selected = includeAccounts ? accounts : [];
      if (includeAccounts && u.searchParams.has('user_id')) {
        if (!ids.length || ids.some(id => !id) || new Set(ids).size !== ids.length) {
          return send(res, 400, { status: 'FAIL', msg: '请选择至少一个有效账号' });
        }
        selected = ids.map(id => accounts.find(account => account.user_id === id));
        if (selected.some(account => !account)) return send(res, 400, { status: 'FAIL', msg: '所选账号已变化，请重新选择' });
      }
      const result = unified ? createBackup(selected, includeDictionary ? readMaster() : []) : createBundle(selected);
      if (includeAccounts && u.searchParams.has('user_id') && result.skipped.length) {
        return send(res, 400, { status: 'FAIL', msg: '所选账号中有凭证不可导出的账号，请重新选择' });
      }
      const filename = `Typeless${unified ? '工具集' : '账号'}备份-${new Date().toISOString().slice(0, 10)}.json`;
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"`,
        'Cache-Control': 'no-store',
      });
      return res.end(JSON.stringify(unified ? result.backup : result.bundle, null, 2) + '\n');
    }
    if (m === 'POST' && (p === '/api/account-bundle/preview' || p === '/api/account-bundle/import')) {
      const body = await readBody(req);
      let parsed;
      try {
        parsed = parseBackup(body.content);
      } catch (error) {
        return send(res, 400, { status: 'FAIL', msg: error.message });
      }
      const merged = mergeBundle(readAccounts(), readAccountSyncTombstones(), parsed);
      const dictionaryTerms = [...parsed.dictionary, ...(body.dictionary_content === undefined ? []
        : String(body.dictionary_content).replace(/^\uFEFF/, '').split(/\r?\n/).map(term => term.trim()).filter(Boolean))];
      const currentTerms = readMaster();
      const currentKeys = new Set(currentTerms.map(term => term.toLowerCase()));
      const dictionaryAdded = [...new Set(dictionaryTerms.map(term => term.toLowerCase()))]
        .filter(term => !currentKeys.has(term)).length;
      merged.summary.dictionary_added = dictionaryAdded;
      merged.summary.dictionary_total = new Set(dictionaryTerms.map(term => term.toLowerCase())).size;
      if (p.endsWith('/import') && (merged.summary.added || merged.summary.updated
        || merged.summary.resurrected || dictionaryAdded)) {
        backupData();
        if (merged.summary.added || merged.summary.updated) writeAccounts(merged.accounts);
        if (merged.summary.resurrected) writeAccountSyncTombstones(merged.tombstones);
        if (dictionaryAdded) {
          replaceMasterTerms([...currentTerms, ...dictionaryTerms]);
          dictionarySync.schedule('account-bundle-import');
        }
        scheduleAccountSync('account-bundle-import');
      }
      return send(res, 200, { status: 'OK', data: merged.summary });
    }
    // 启动 Typeless：已运行则完全不打扰；未运行才以普通模式启动。
    if (m === 'POST' && p === '/api/launch') {
      if (await isTypelessRunning()) return send(res, 200, { status: 'OK', msg: 'Typeless 已在运行' });
      const maintenance = await paywallMaintenance.run('launch');
      if (!isTypelessRunning()) await launchTypeless();
      return send(res, 200, {
        status: 'OK',
        data: { paywall_maintenance: maintenance },
        msg: maintenance.ok && !maintenance.result?.already
          ? '弹窗已自动解除，Typeless 已启动'
          : 'Typeless 已启动',
      });
    }
    // 功能快捷键:直接读写 app-settings.json,可绕过设置页冲突黑名单(如单独 RightCtrl)
    if (m === 'GET' && p === '/api/shortcuts') {
      try {
        return send(res, 200, { status: 'OK', data: getFeatureShortcuts() });
      } catch (e) {
        return send(res, 500, { status: 'FAIL', msg: e.message });
      }
    }
    if (m === 'POST' && p === '/api/shortcuts') {
      try {
        const b = await readBody(req);
        const result = await setFeatureShortcuts(b.bindings || b, { restart: b.restart !== false });
        return send(res, 200, { status: 'OK', data: result, msg: result.msg });
      } catch (e) {
        return send(res, 400, { status: 'FAIL', msg: e.message });
      }
    }
    send(res, 404, { status: 'FAIL', msg: 'not found: ' + p });
  } catch (e) {
    if (e.code === 'TYPELESS_CLIENT_UNAVAILABLE') {
      return send(res, 503, { status: 'FAIL', error_code: e.code, msg: e.message });
    }
    return send(res, 500, { status: 'FAIL', msg: e.message });
  }
});

function startServer() {
  if (server.listening) return Promise.resolve(server);
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      log('[mgr] 管理器运行于 http://127.0.0.1:' + PORT);
      toolkitUpdate.confirmStartup();
      dictionarySync.start();
      // 首轮额度检查推后:它和页面首屏要打同一批官方接口,抢在一起会拖慢首屏
      quotaMonitor.start({ delayMs: 8000 });
      syncDictationWatcher();
      paywallMaintenance.start();
      scheduleAccountSync('startup', 1500);
      accountSyncInterval = setInterval(() => scheduleAccountSync('periodic'), AUTO_SYNC_INTERVAL_MS);
      accountSyncInterval.unref();
      // 注册向导的临时浏览器 profile 每个上百 MB。上次进程退出时没清掉的，
      // 在这里补一刀；只删超过一小时的，避免误删仍在进行中的注册。
      try {
        const cleaned = browserLogin.cleanupOldProfiles(ROOT);
        if (cleaned) log('[mgr] 已清理 ' + cleaned + ' 个过期的浏览器登录 profile');
      } catch (e) {}
      resolve(server);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(PORT, '127.0.0.1');
  });
}

server.on('close', () => {
  dictionarySync.stop();
  quotaMonitor.stop();
  dictationWatcher.stop();
  paywallMaintenance.stop();
  if (accountSyncTimer) clearTimeout(accountSyncTimer);
  accountSyncTimer = null;
  if (accountSyncInterval) clearInterval(accountSyncInterval);
  accountSyncInterval = null;
});

server.on('close', () => toolkitUpdate.cleanupStaging());

if (require.main === module) {
  startServer().catch(error => {
    console.error('[mgr] 启动失败:', error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  quotaMonitor,
  server, startServer, PORT,
  isTrustedLocalOrigin, isTrustedLocalHost, isMacArm64DockSupported,
  accountForClient, accountDeleteId, removeManagedAccounts, shouldReconnectCurrent,
  createDictionarySyncController, createPaywallMaintenanceController,
  mergeAccountSyncConfig, readAccountSyncConfig,
  waitForTypelessRunning, writeDiagnosticLog, runPaywallPatchTransaction,
};
