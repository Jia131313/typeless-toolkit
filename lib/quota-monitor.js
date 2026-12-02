'use strict';

const NORMAL_INTERVAL = 120_000;
const NEAR_INTERVAL = 30_000;
// 等待 Typeless 启动时的重试间隔:切号后进程刚拉起,用默认的两分钟会长时间卡在
// “未运行”状态,而实际上它几秒内就绪。
const PAUSED_INTERVAL = 10_000;
const CACHE_TTL = 5 * 60_000;
const MAX_RETRY_INTERVAL = 15 * 60_000;

/** 备用账号的挑选策略 */
const STRATEGIES = ['quota', 'personalized', 'custom'];
// 查询备用账号的并发上限。串行在账号较多时会让「检查备用账号」等十几秒,
// 但并发过高可能触发上游限流,因此限制在 3 个。
const ACCOUNT_QUERY_CONCURRENCY = 3;

function normalizeQuotaConfig(value = {}) {
  const enabled = value.enabled ?? false;
  const remaining = value.remaining ?? 200;
  const auto_switch = value.auto_switch ?? false;
  const strategy = value.strategy ?? 'quota';
  const order = Array.isArray(value.order) ? value.order : [];
  const silent = value.silent ?? false;
  if (typeof enabled !== 'boolean' || !Number.isSafeInteger(remaining) || remaining < 1) {
    throw new Error('提醒开关必须为布尔值，剩余额度阈值必须为正整数');
  }
  if (typeof auto_switch !== 'boolean') throw new Error('自动切号开关必须为布尔值');
  if (typeof silent !== 'boolean') throw new Error('静默模式开关必须为布尔值');
  if (!STRATEGIES.includes(strategy)) throw new Error('切号策略必须是 quota / personalized / custom 之一');
  // 自定义顺序去重并丢弃空值,避免配置里残留已删除的账号
  const cleanOrder = [...new Set(order.filter(id => typeof id === 'string' && id))];
  return { enabled, remaining, auto_switch, strategy, order: cleanOrder, silent };
}

function parseQuota(usage) {
  const used = usage?.week_word_usage_value;
  const limit = usage?.week_word_usage_limit;
  if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error('额度未知：接口未返回有效的已用字数和上限');
  }
  return { used, limit, remaining: Math.max(0, limit - used) };
}

function createQuotaFetcher({ ensureAccessToken, request }) {
  return async account => {
    let token;
    try { token = await ensureAccessToken(account); }
    catch (error) {
      // 服务端拒绝客户端时不要把分类丢掉:它既不是账号失效,也不该提示用户重新收录
      if (error.code === 'CLIENT_UNSUPPORTED' || /["']?code["']?\s*[:=]\s*20006\b|This client is not supported|not supported\.?\s*Please use the official/i.test(error.message || '')) {
        const clientError = new Error('官方接口不支持当前客户端，无法查询额度。自动重试已暂停，请在 Typeless 官方应用中查看额度；可点击“立即检查”重新尝试。');
        clientError.code = 'CLIENT_UNSUPPORTED';
        throw clientError;
      }
      throw new Error('无法续签登录凭证，请检查网络或重新收录该账号');
    }
    const response = await request('POST', '/user/usage_stats', token, {});
    if (Number(response?.code) === 20006) {
      const error = new Error('官方接口不支持当前客户端，无法查询额度。自动重试已暂停，请在 Typeless 官方应用中查看额度；可点击“立即检查”重新尝试。');
      error.code = 'CLIENT_UNSUPPORTED';
      throw error;
    }
    // 不透传上游原始响应，避免错误信息携带凭证或其他账号数据。
    if (response?._error || response?.detail || response?.success === false) {
      throw new Error('额度查询失败，请检查网络和登录凭证；稍后自动重试');
    }
    return parseQuota(response?.data?.voice_transcription);
  };
}

// 仅观察、推荐,以及(在用户显式开启自动切号后)发起切换。
// 模块自身不直接操作 Typeless 进程:真正的切换由注入的 switchAccount 完成,
// 听写状态由注入的 dictation 提供。任一依赖缺失时自动切号保持不可用。
function createQuotaMonitor({ readAccounts, readCurrent, isRunning, inspectSnapshot, fetchQuota,
  config = {}, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
  dictation = null, switchAccount = null, fetchPersonalStats = null, countdownSeconds = 15,
  getClientIssue = () => null }) {
  let settings = normalizeQuotaConfig(config);
  let timer = null, inFlight = null, started = false, generation = 0, failures = 0;
  let episode = null, sequence = 0, countdownTimer = null, autoPrompted = false, autoSwitchInFlight = false;
  const cache = new Map();
  let state = { state: settings.enabled ? 'waiting' : 'disabled', message: settings.enabled ? '等待检查' : '额度提醒已关闭',
    current: null, candidate: null, alert_id: null, checked_at: null, next_check_at: null, candidate_errors: 0,
    auto: null, countdown_end: null };
  const unavailableState = message => ({
    ...state, state: 'unavailable', message, current: null, candidate: null, candidate_errors: 0,
    alert_id: null, auto: null, countdown_end: null, error_code: 'TYPELESS_CLIENT_UNAVAILABLE',
  });
  const status = () => {
    const issue = settings.enabled && state.current && getClientIssue();
    return { ...(issue ? unavailableState(issue) : state), config: { ...settings } };
  };
  const startDictation = () => dictation?.start?.();
  const stopDictation = () => dictation?.stop?.();
  /**
   * 听写状态的三态判断。关键区别:
   *   busy      —— 确认用户正在听写,必须等
   *   idle      —— 确认空闲,可以切
   *   unknown   —— 读不到状态(数据库缺失/查询失败/存在歧义记录),不能当作「正在听写」
   * 旧实现把 unknown 与 busy 混为一谈,读不到状态时会误报「检测到正在听写」。
   */
  function dictationPhase() {
    if (!dictation) return 'unknown';
    if (dictation.isKnown?.() === false) return 'unknown';
    if (dictation.isRecording?.()) return 'busy';
    return dictation.isIdle() ? 'idle' : 'busy';
  }
  const snapshotOK = id => {
    const snap = inspectSnapshot(id);
    return !!snap.snapshot_ok && !snap.snapshot_mismatch;
  };
  const accountSummary = (account, quota) => ({ user_id: account.user_id,
    name: account.nickname || account.email || account.user_id, ...quota });
  const currentId = () => readCurrent()?.user_id || null;
  const valid = (revision, id) => revision === generation && settings.enabled && isRunning() && currentId() === id;

  /**
   * 按当前策略挑一个「额度充足且快照有效」的账号,只查询不切换。
   * 供「重置设备后自动登录」使用:此时设备已清空,没有"当前账号"可排除。
   * 额度充足(remaining > 阈值)是所有策略的硬门槛;策略只决定在合格候选之间怎么挑。
   * @param {string|null} excludeId 需要排除的账号(通常是当前账号)
   * @returns {Promise<object|null>} 选中的账号摘要(含 remaining);没有合格候选时返回 { __none: true }
   */
  async function selectBestAccount(excludeId = null) {
    requireClient();
    const revision = generation;
    const accounts = readAccounts();
    const eligible = accounts.filter(item => item.user_id !== excludeId && snapshotOK(item.user_id));
    const pool = [];
    let errors = 0;
    let clientRejected = 0;
    let cursor = 0;
    const worker = async () => {
      while (cursor < eligible.length) {
        const other = eligible[cursor++];
        if (revision !== generation) return;
        try {
          const quota = await query(other);
          if (quota.remaining > settings.remaining) pool.push(accountSummary(other, quota));
        } catch (error) {
          errors++;
          // 服务端拒绝客户端不是「这个账号没额度」:全部候选都被拒时要能和「查过、确实没有」区分
          if (error.code === 'CLIENT_UNSUPPORTED' || error.code === 'TYPELESS_CLIENT_UNAVAILABLE') clientRejected++;
        }
      }
    };
    await Promise.all(Array.from(
      { length: Math.min(ACCOUNT_QUERY_CONCURRENCY, eligible.length) },
      () => worker()
    ));
    if (revision !== generation) return null;
    const candidate = await pickCandidate(pool);
    requireClient();
    // 期间账号可能被删除或快照失效
    if (!candidate || !readAccounts().some(a => a.user_id === candidate.user_id) || !snapshotOK(candidate.user_id)) {
      return {
        __none: true, errors, eligible_count: eligible.length, pool_count: pool.length,
        client_unavailable: eligible.length > 0 && clientRejected === eligible.length,
      };
    }
    return candidate;
  }

  function schedule(delay) {
    if (timer) clearTimer(timer);
    timer = null;
    state.next_check_at = null;
    if (!started || !settings.enabled || delay === null) return;
    state.next_check_at = new Date(now() + delay).toISOString();
    timer = setTimer(() => { timer = null; run(); }, delay);
    timer?.unref?.();
  }

  async function query(account, fresh = false) {
    const item = cache.get(account.user_id);
    if (!fresh && item && now() - item.at < CACHE_TTL) {
      if (item.error) {
        // 错误码必须一起缓存:否则下一轮重抛时就退化成普通失败,
        // 同一份不完整的扫描数据会重新产出候选并触发自动切号。
        const cached = new Error(item.error);
        if (item.error_code) cached.code = item.error_code;
        throw cached;
      }
      return item.quota;
    }
    try {
      const quota = await fetchQuota(account);
      cache.set(account.user_id, { quota, at: now() });
      return quota;
    } catch (error) {
      cache.set(account.user_id, { error: error.message, error_code: error.code, at: now() });
      throw error;
    }
  }

  function run() {
    if (inFlight) return inFlight;
    if (!settings.enabled) return Promise.resolve(status());
    if (timer) clearTimer(timer);
    timer = null;
    clearCountdown();
    stopDictation();
    const revision = generation;
    let delay = NORMAL_INTERVAL;
    state = { ...state, state: 'checking', message: '正在检查额度', current: null, candidate: null,
      alert_id: null, next_check_at: null, candidate_errors: 0, error_code: null,
      auto: null, countdown_end: null };
    inFlight = Promise.resolve().then(async () => {
      if (revision !== generation) return;
      if (!isRunning()) {
        state.state = 'paused'; state.message = 'Typeless 未运行，等待启动';
        delay = PAUSED_INTERVAL; // 缩短重试间隔,避免切号后长时间停留在误判的暂停态
        return;
      }
      const id = currentId();
      const accounts = readAccounts();
      const account = accounts.find(item => item.user_id === id);
      if (!account) {
        state.state = 'waiting'; state.message = '请登录并收录当前账号'; return;
      }
      requireClient();
      const quota = await query(account, true);
      if (!valid(revision, id)) return;
      requireClient();
      state.current = accountSummary(account, quota);
      state.checked_at = new Date(now()).toISOString();
      failures = 0;
      delay = quota.remaining <= settings.remaining * 2 ? NEAR_INTERVAL : NORMAL_INTERVAL;
      if (quota.remaining > settings.remaining) {
        episode = null;
        stopDictation();
        state.state = 'healthy'; state.message = `当前账号剩余 ${quota.remaining} 字`; return;
      }
      if (!episode || episode.id !== id) {
        episode = { id, key: `${now()}-${++sequence}`, autoCancelled: false };
        // 换账号或重新进入低额度,允许再次弹出倒计时
        autoPrompted = false;
      }
      // 先算这一轮要不要走自动切号,再决定 alert_id。
      // 自动切号已开启时不再单独发「额度不足」提醒,否则同一个额度事件会弹两个窗;
      // 静默模式下连这一个也省掉(只有失败才提示)。
      const autoExpected = settings.auto_switch && dictation && switchAccount && !episode.autoCancelled;
      // 先发布额度不足提醒，备用账号较多或网络慢时不延迟通知。
      // 静默模式全程不提醒,因此从第一步就不发 alert_id。
      state = { ...state, state: 'low', alert_id: autoExpected || settings.silent ? null : episode.key,
        message: `当前账号剩余 ${quota.remaining} 字，正在检查备用账号` };
      let errors = 0;
      let clientRejected = 0;
      const eligible = accounts.filter(item => item.user_id !== id && snapshotOK(item.user_id));
      // 当前账号接近耗尽时才检查备用号；五分钟内复用成功或失败结果。
      // 额度充足是所有策略的硬门槛,策略只决定在合格候选之间怎么挑。
      // 并发查询(上限 ACCOUNT_QUERY_CONCURRENCY):串行在账号多时这一步要等十几秒,
      // 实测 7 个账号从 7.0s 降到 2.9s。上限避免触发上游限流。
      const pool = [];
      {
        let cursor = 0;
        const worker = async () => {
          while (cursor < eligible.length) {
            const other = eligible[cursor++];
            if (!valid(revision, id)) return;
            try {
              const otherQuota = await query(other);
              if (otherQuota.remaining > settings.remaining) pool.push(accountSummary(other, otherQuota));
            } catch (error) {
              errors++;
              if (error.code === 'CLIENT_UNSUPPORTED' || error.code === 'TYPELESS_CLIENT_UNAVAILABLE') clientRejected++;
            }
          }
        };
        await Promise.all(Array.from(
          { length: Math.min(ACCOUNT_QUERY_CONCURRENCY, eligible.length) },
          () => worker()
        ));
      }
      if (!valid(revision, id)) return;
      let candidate = await pickCandidate(pool);
      if (!valid(revision, id)) return;
      requireClient();
      // 备用账号里有被服务端拒绝的:账号数据不完整,基于部分数据的推荐可能是错的,不发布
      if (clientRejected) candidate = null;
      // 扫描期间账号可能被删除或快照更新。
      if (candidate && (!readAccounts().some(a => a.user_id === candidate.user_id) || !snapshotOK(candidate.user_id))) candidate = null;
      const autoArmed = autoExpected && !!candidate;
      state = { ...state, state: 'low', candidate, candidate_errors: errors,
        alert_id: autoArmed || settings.silent ? null : episode.key,
        message: clientRejected
          ? `当前账号剩余 ${quota.remaining} 字；部分备用账号的额度被服务端拒绝读取，暂不推荐切换`
          : candidate ? `当前账号剩余 ${quota.remaining} 字，备用账号已就绪`
          : `当前账号剩余 ${quota.remaining} 字；${errors ? '部分备用账号查询失败，暂未找到可用账号' : '暂无额度充足且快照有效的备用账号'}` };
      if (autoArmed) {
        enterAutoPending(candidate);
      } else {
        stopDictation();
        state = { ...state, auto: null, countdown_end: null };
      }
    }).catch(error => {
      if (revision !== generation) return;
      const issue = error.code === 'TYPELESS_CLIENT_UNAVAILABLE' ? error.message : getClientIssue();
      if (issue) {
        pauseForClient(issue);
        return;
      }
      failures++;
      delay = Math.min(NORMAL_INTERVAL * (2 ** Math.min(failures - 1, 3)), MAX_RETRY_INTERVAL);
      const unsupported = error.code === 'CLIENT_UNSUPPORTED';
      if (unsupported) delay = null;
      state = { ...state, state: 'error', current: null, candidate: null, alert_id: null,
        error_code: unsupported ? 'CLIENT_UNSUPPORTED' : 'QUOTA_UNAVAILABLE',
        message: unsupported
          ? '官方接口不支持当前客户端，无法查询额度。自动重试已暂停，请在 Typeless 官方应用中查看额度；可点击“立即检查”重新尝试。'
          : '额度查询失败或数据未知，请检查网络与账号凭证；稍后自动重试' };
    }).finally(() => {
      inFlight = null;
      if (revision === generation) {
        // 当前身份改变、程序退出时，废弃本轮结果，而不是发布旧推荐。
        if (state.state === 'checking' || (state.current && (!isRunning() || currentId() !== state.current.user_id))) {
          state = { ...state, state: 'waiting', message: '当前账号已变化，等待重新检查', current: null, candidate: null, alert_id: null };
          delay = NEAR_INTERVAL;
        }
        schedule(delay);
      } else schedule(0);
    }).then(status);
    return inFlight;
  }

  // ---------- 自动切号 ----------
  // 用户显式开启后,额度低于阈值时按策略挑一个备用账号,并等到用户没在听写的
  // 空闲窗口再切。倒计时只弹一次:被打断就转入静默等待,下一个空闲窗口直接切,
  // 避免"检测到听写→取消→重新扫描→再弹"的打扰循环。

  /** 按配置的策略在合格候选之间挑选(额度充足是所有策略的硬门槛) */
  async function pickCandidate(pool) {
    if (!pool.length) return null;
    if (settings.strategy === 'custom') {
      for (const uid of settings.order) {
        const hit = pool.find(item => item.user_id === uid);
        if (hit) return hit;
      }
      return null; // 自定义顺序里没有当前可用的账号
    }
    if (settings.strategy === 'personalized' && fetchPersonalStats) {
      const scored = [];
      for (const item of pool) {
        try {
          const value = await fetchPersonalStats(item.user_id);
          if (typeof value === 'number' && Number.isFinite(value)) scored.push({ item, ratio: value });
        } catch { /* 取不到个性化数据时不纳入该策略候选 */ }
      }
      if (!scored.length) return null;
      scored.sort((a, b) => b.ratio - a.ratio);
      return scored[0].item;
    }
    return pool.slice().sort((a, b) => b.remaining - a.remaining)[0];
  }

  function clearCountdown() {
    if (countdownTimer) clearTimer(countdownTimer);
    countdownTimer = null;
  }

  function requireClient() {
    const issue = getClientIssue();
    if (!issue) return;
    const error = new Error(issue);
    error.code = 'TYPELESS_CLIENT_UNAVAILABLE';
    throw error;
  }

  function pauseForClient(issue) {
    cache.clear();
    clearCountdown();
    stopDictation();
    autoPrompted = false;
    state = unavailableState(issue);
  }

  function enterAutoPending(candidate) {
    state = { ...state, state: 'auto_pending', auto: { candidate }, countdown_end: null, alert_id: null,
      message: `当前账号剩余不足，将在你空闲时自动切换到「${candidate.name}」` };
    const hasWatcherStart = typeof dictation.start === 'function';
    startDictation();
    // 静默模式:不弹倒计时,直接进入等待,空闲即切
    if (settings.silent) { onIdle(); return; }
    // 此刻就没在听写时立即推进,不必等下一次轮询
    if (!hasWatcherStart && dictationPhase() === 'idle') onIdle();
  }

  function onIdle() {
    if (!started || !settings.auto_switch || !state.auto || !episode) return;
    if (episode.autoCancelled || state.state === 'auto_switching' || autoSwitchInFlight) return;
    const issue = getClientIssue();
    if (issue) { pauseForClient(issue); return; }
    // 静默模式没有倒计时可弹,空闲即切;失败仍按下面的 catch 提示一次
    if (!settings.silent && !autoPrompted) {
      autoPrompted = true;
      const endAt = now() + countdownSeconds * 1000;
      state = { ...state, state: 'auto_countdown', countdown_end: new Date(endAt).toISOString(),
        message: `剩余额度已达阈值，将在 ${countdownSeconds} 秒后自动切换到「${state.auto.candidate.name}」` };
      countdownTimer = setTimer(() => { countdownTimer = null; performAutoSwitch(); }, countdownSeconds * 1000);
      countdownTimer?.unref?.();
      return;
    }
    // 非静默模式下走到这里是「已被听写打断过一次」——不再打扰,直接切
    performAutoSwitch();
  }

  function onRecording() {
    if (state.state !== 'auto_countdown' || !state.auto) return;
    clearCountdown();
    // 保留 autoPrompted:下一个空闲窗口直接切换,不再弹倒计时
    state = { ...state, state: 'auto_pending', countdown_end: null,
      message: `检测到正在听写，将在你空闲后自动切换到「${state.auto.candidate.name}」` };
  }

  async function performAutoSwitch() {
    clearCountdown();
    const auto = state.auto;
    if (!auto || !episode || episode.autoCancelled || state.state === 'auto_switching' || autoSwitchInFlight) return;
    autoSwitchInFlight = true;
    const failureEpisode = episode;
    let switchStarted = false;
    // 把「确认在听写」与「读不到状态」分开处理:两者都不切,但只有前者才该说「正在听写」。
    const holdForDictation = () => {
      const phase = dictationPhase();
      if (phase === 'idle') return false;
      const who = state.auto?.candidate?.name || auto.candidate.name;
      state = { ...state, state: 'auto_pending', countdown_end: null,
        message: phase === 'busy'
          ? `检测到正在听写，将在你空闲后自动切换到「${who}」`
          : `暂时读不到听写状态，将在状态恢复且你空闲后自动切换到「${who}」` };
      autoSwitchInFlight = false;
      return true;
    };
    try {
      requireClient();
      // 倒计时结束时可能又开始了听写,退回等待
      if (holdForDictation()) return;
      const { candidate } = auto;
      dictation.refresh?.();
      if (holdForDictation()) return;
      // 自动路径与手动确认共用同一个切换前复查:等待空闲期间账号、额度和快照都可能变化。
      await validateSwitch(candidate.user_id, {
        current_user_id: failureEpisode.id,
        alert_id: failureEpisode.key,
      });
      // 复查网络请求期间可能重新开始听写,必须在真正重启前再次确认空闲。
      dictation.refresh?.();
      if (holdForDictation()) return;
      if (failureEpisode.autoCancelled || episode !== failureEpisode || state.auto !== auto) {
        autoSwitchInFlight = false;
        return;
      }
      requireClient();
      state = { ...state, state: 'auto_switching', auto: null, countdown_end: null, alert_id: null,
        message: `正在自动切换到「${candidate.name}」` };
      switchStarted = true;
      await switchAccount(candidate.user_id);
      state = { ...state, state: 'auto_done', candidate: null, alert_id: null,
        message: `已自动切换到「${candidate.name}」` };
    } catch (e) {
      if (!switchStarted && (failureEpisode.autoCancelled || episode !== failureEpisode || state.auto !== auto || !settings.enabled)) {
        autoSwitchInFlight = false;
        return;
      }
      const issue = !switchStarted && (e.code === 'TYPELESS_CLIENT_UNAVAILABLE' ? e.message : getClientIssue());
      if (issue) {
        pauseForClient(issue);
        autoSwitchInFlight = false;
        return;
      }
      // 失败不重试,避免在用户不知情时反复尝试切换。
      // 静默模式也照常提示:静默不等于失联,失败必须让人知道。
      state = { ...state, state: 'error', candidate: null, error_code: 'AUTO_SWITCH_FAILED',
        alert_id: failureEpisode ? failureEpisode.key : null,
        message: `自动切换失败：${e.message || e}。不会自动重试，可手动切换。` };
    }
    episode = null;
    autoPrompted = false;
    autoSwitchInFlight = false;
    stopDictation();
  }

  /** 用户在倒计时里点了取消:本次低额度周期内不再自动切换 */
  function cancelAutoSwitch() {
    if (!episode || !state.auto || !['auto_pending', 'auto_countdown'].includes(state.state)) {
      return { ...status(), cancelled: false, cancel_message: '自动切换已开始或当前没有可取消的切换' };
    }
    clearCountdown();
    if (episode) episode.autoCancelled = true;
    state = { ...state, state: 'low', auto: null, countdown_end: null,
      message: '已取消本次自动切换，额度恢复前不再自动切换' };
    stopDictation();
    return { ...status(), cancelled: true };
  }

  if (dictation) {
    dictation.on('idle', onIdle);
    dictation.on('recording', onRecording);
  }

  function invalidate() {
    generation++;
    episode = null;
    stopDictation();
    clearCountdown();
    autoPrompted = false;
    state = { ...state, state: settings.enabled ? 'waiting' : 'disabled', current: null, candidate: null,
      alert_id: null, checked_at: null, candidate_errors: 0, error_code: null, auto: null, countdown_end: null,
      message: settings.enabled ? '等待检查' : '额度提醒已关闭' };
    schedule(0);
    return status();
  }

  async function validateSwitch(targetId, guard) {
    const revision = generation;
    const id = guard?.current_user_id;
    if (!settings.enabled || !id || !guard.alert_id || guard.alert_id !== episode?.key || episode?.id !== id ||
      !valid(revision, id) || id === targetId) throw new Error('当前账号或提醒已变化，请刷新后重新选择');
    const accounts = readAccounts();
    const target = accounts.find(a => a.user_id === targetId);
    const current = accounts.find(a => a.user_id === id);
    if (!target || !current || !snapshotOK(targetId)) throw new Error('备用账号已移除或快照无效，请重新检查');
    requireClient();
    const currentQuota = await query(current, true);
    requireClient();
    const quota = await query(target, true);
    requireClient();
    if (!valid(revision, id) || !readAccounts().some(a => a.user_id === targetId) || !snapshotOK(targetId)) {
      throw new Error('检查期间账号状态已变化，请重新检查');
    }
    if (currentQuota.remaining > settings.remaining) throw new Error('当前账号额度已恢复，无需按此提醒切换');
    if (quota.remaining <= settings.remaining) throw new Error('备用账号额度不足，请重新检查其他账号');
    return target;
  }

  return { status, run, validateSwitch, invalidate, cancelAutoSwitch, selectBestAccount,
    configure(value) { settings = normalizeQuotaConfig(value); cache.clear(); return invalidate(); },
    // delayMs 让调用方把首轮检查推后,避免与页面首屏的账号状态请求争抢网络
    start({ delayMs = 0 } = {}) { if (!started) { started = true; schedule(delayMs); } },
    stop() { started = false; generation++; stopDictation(); if (timer) clearTimer(timer); timer = null; clearCountdown(); state.next_check_at = null; },
    check() { cache.clear(); schedule(0); return status(); },
  };
}

module.exports = { normalizeQuotaConfig, parseQuota, createQuotaFetcher, createQuotaMonitor };
