/* [已脱敏演示版] 路径/标识/平台参数已替换为占位符，本文件不可直接运行 —— 完整上下文见 README 与 docs/ */
// 打招呼弹性配额决策器（纯逻辑，不发请求，可离线测试）
// 输入：ego_greet_log.jsonl 的历史逐条记录
// 输出：当天允许的上限 cap + 决策理由
//
// 核心思想：让数据自己决定上限，而不是拍脑袋写死 20/30/40。
//   - 每个「安全日」（当天有招呼、且零风控零异常）把已验证水位抬高 STEP_UP
//   - 出现任何风控码 → 按当天成功数回撤 STEP_DOWN，并进入 COOLDOWN_DAYS 天冷静期
//   - 无论怎么涨都有 HARD_CAP 硬顶；无论怎么跌都不会低于 FLOOR 保底
//   - 「空日」（没发招呼）不涨不跌，避免周末/假期被误判成安全日
//   - 日期一律按北京时间(UTC+8)归属，避免 UTC 跨日把 00:xx 的招呼算到昨天

export const POLICY = {
  FLOOR: 20,          // 保底条数（硬下限，永不低于）
  STEP_UP: 5,         // 每个安全日上调步长
  STEP_DOWN: 10,      // 风控日回撤幅度
  HARD_CAP: 50,       // 绝对硬顶，任何情况下不超过
  COOLDOWN_DAYS: 2,   // 风控后冷静期天数（期间锁定不再上调）
};

const RISK_CODES = new Set([9, 31, 32, 36, 37]);
// 2026-11-23：登录态失效(1010/1011)是环境事件，不是投递行为。
// 历史日志里今早 29 条 1011 曾以 phase:"greet" 落盘并被计入 anomaly；
// 这里做第二道防御，让新旧日志都不会污染每日统计（新日志已改写成 phase:"login_expired"）。
const LOGIN_EXPIRED_CODES = new Set([1010, 1011]);
const CN_TZ_OFFSET_MS = 8 * 60 * 60 * 1000;

// 把 UTC 时间戳归到北京时间日期 "YYYY-MM-DD"
export function cnDate(ts) {
  if (!ts) return null;
  const t = typeof ts === "number" ? ts : Date.parse(ts);
  if (isNaN(t)) return null;
  return new Date(t + CN_TZ_OFFSET_MS).toISOString().slice(0, 10);
}

function addDays(dateStr, n) {
  const t = Date.parse(dateStr + "T00:00:00Z") + n * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}

// 从逐条日志重建「每日统计」
// 只认 phase=greet / greet_resend；
//   code:0      → 成功（安全证据）
//   风控码      → risk，触发回退+冷静期
//   FETCH_ERR/-998/-999 → anomaly，否决当天「安全日」资格但不触发回退
//   code:1 开聊提醒     → neutral，BOSS 正常业务码，中性不影响安全日判定
//   1010/1011 登录失效  → 直接跳过，连 activity 都不计。它是环境事件不是投递行为；
//                          若计入 activity 会让「0 成功」的故障日被误判成安全日。
//                          新日志已改写 phase:"login_expired"，此处兼容历史日志。
export function buildDailyStats(logLines) {
  const stats = {};
  for (const raw of logLines) {
    let o;
    try { o = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { continue; }
    if (!o || (o.phase !== "greet" && o.phase !== "greet_resend")) continue;
    // 登录态失效是环境事件，不是投递尝试：整条跳过，避免 0 成功的故障日被算成安全日。
    if (LOGIN_EXPIRED_CODES.has(Number(o.code))) continue;
    const d = cnDate(o.t);
    if (!d) continue;
    const s = (stats[d] ||= { ok: 0, risk: 0, anomaly: 0, neutral: 0, activity: 0, codes: {} });
    s.activity++;
    const k = String(o.code);
    s.codes[k] = (s.codes[k] || 0) + 1;
    if (o.code === 0) s.ok++;
    else if (RISK_CODES.has(Number(o.code))) s.risk++;
    else if (o.code === 1) s.neutral++;
    else s.anomaly++;
  }
  return stats;
}

// 核心决策：根据历史每日统计，算出 today 的配额
export function decideQuota(dailyStats, today, policy = POLICY) {
  const days = Object.keys(dailyStats).filter(d => d <= today).sort();
  const todayStats = dailyStats[today] || { ok: 0, risk: 0, anomaly: 0, neutral: 0, activity: 0 };

  // 最近一次风控日
  let lastRisk = null;
  for (const d of days) if ((dailyStats[d].risk || 0) > 0) lastRisk = d;

  // 安全日判定：有招呼活动 + 零风控 + 零硬异常（FETCH_ERR/解析失败）
  // code:1 是中性业务码，不影响安全日资格
  const safeDays = days.filter(d =>
    (!lastRisk || d > lastRisk) &&
    (dailyStats[d].activity || 0) > 0 &&
    (dailyStats[d].risk || 0) === 0 &&
    (dailyStats[d].anomaly || 0) === 0
  );
  const safeHigh = safeDays.length
    ? Math.max(...safeDays.map(d => dailyStats[d].ok))
    : policy.FLOOR;

  // 冷静期判定
  const cooldownUntil = lastRisk ? addDays(lastRisk, policy.COOLDOWN_DAYS) : null;
  const inCooldown = !!(cooldownUntil && today <= cooldownUntil);

  // 基准水位 = 历史最高安全水位；若刚风控则按当天成功数回撤
  let base = safeHigh;
  let reason;
  if (lastRisk) {
    const riskDayOk = dailyStats[lastRisk].ok || 0;
    base = Math.max(policy.FLOOR, Math.min(safeHigh, riskDayOk - policy.STEP_DOWN));
    reason = inCooldown
      ? `风控回退+冷静期（最近风控 ${lastRisk}，当天成功 ${riskDayOk}，回撤 ${policy.STEP_DOWN}）`
      : `风控后恢复上调（冷静期已于 ${cooldownUntil} 结束）`;
  } else if (!safeDays.length) {
    reason = "无历史安全记录，从保底起算";
  } else {
    reason = `基于已验证安全水位 ${safeHigh} 条`;
  }

  // 冷静期只发基准水位，不再上调；正常日上调一档；最后统一钳制到 [FLOOR, HARD_CAP]
  const cap = Math.max(policy.FLOOR, Math.min(policy.HARD_CAP,
    inCooldown ? base : base + policy.STEP_UP));

  return {
    date: today,
    cap,                                  // 今日允许的总上限（含上午已发）
    floor: policy.FLOOR,
    remaining: Math.max(0, cap - todayStats.ok),  // 本轮还能发几条
    safeHigh,
    lastRisk,
    cooldownUntil: inCooldown ? cooldownUntil : null,
    safeDays: safeDays.length,
    todayOk: todayStats.ok,
    reason,
    policy: { ...policy },
  };
}

// 便捷入口：直接从日志行数组算当天配额
export function quotaFromLogs(logLines, today) {
  return decideQuota(buildDailyStats(logLines), today);
}
