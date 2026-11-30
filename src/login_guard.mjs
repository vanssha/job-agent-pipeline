/* [已脱敏演示版] 路径/标识/平台参数已替换为占位符，本文件不可直接运行 —— 完整上下文见 README 与 docs/ */
// ============================================================================
// 统一登录态哨兵 —— 供所有「会读 BOSS 页面 / 发 BOSS 请求」的 ego 脚本 import
//
// 2026-11-23 全系统体检产物。此前只有 ego_greet_safe.mjs / ego_search_with_jd.mjs
// 有前置探针，补 JD / 补货 / 补发 / 送达验证等脚本零防护：登录态失效(code:1011)
// 时会闷头把整批请求跑完（补货最多 78 组搜索 + 60 条 JD ×3 重试 ≈ 250 次空转），
// 且不写告警文件，周末保活和下一轮 preflight 都发现不了。
//
// 用法（每个脚本两处）：
//   import { probeLogin, checkResponse } from "file:///<WORKDIR>/WorkBuddy/2026-11-19-00-11-46/egolite-setup/login_guard.mjs";
//   const page = task.page("p1");                       // 导航到 zhipin.com 之后
//   if (await probeLogin(page, W, "stage-name")) process.exit(6);
//   ...
//   // 每次拿到响应 code/msg 之后立刻判（要在 continue / 重试 / 落盘之前）
//   if (await checkResponse(o.code, o.message, W, "stage-name-api")) process.exit(6);
//
// 设计要点：
//  1) 复合判据 hasLoginBtn && !hasAvatar && !hasSToken —— 扫码后未 reload 的旧页面
//     头部仍残留「登录/注册」，单看按钮会误杀正常轮次（2026-11-23 实测）。
//  2) 命中即写「机器可读告警」ego_login_alert.json + ego_greet_log.jsonl 的
//     phase:"login_expired" 事件，并打印醒目扫码提示；preflight [7] 会拦下一轮。
//  3) 命中一律停止，绝不 continue / 重试 / 覆写业务输出文件。
//     尤其 verify_delivered.mjs：登录失效时消息页跳登录页会提取 0 会话，
//     若继续写盘会把全部历史招呼误判成「未送达」塞进 pending，制造假缺口。
//  4) 本模块只导出纯函数 + fs 副作用，不引用任何 ego 全局，可用 node 直接单测。
//  5) 与 ego_greet_safe.mjs 的关系：golden 脚本保留自己的 markLoginExpired()
//     （它写更详细的 stage/attempted 字段），判据口径与本模块完全一致，由
//     preflight [9] 做一致性守护，避免两处实现漂移。
//
// ---- code37 分层说明（不是 bug，禁止「顺手统一」）----
//  BOSS 的 37 在不同接口语义不同，全系统有意分两套处理：
//   - GET 类（joblist.json / job/detail.json，读岗位与 JD）：37 常是反爬「伪装
//     响应」（zpData 只有 seed/name/ts），冷却 15-25s 重试 3 次能拿到真数据 →
//     软处理，`RISK_CODES[code] && code !== 37` 才硬停。这些脚本不写 greet 日志，
//     不会污染弹性配额统计。
//   - POST 类（friend/add.json，打招呼 / 补发）：37 = 登录/环境异常，继续重试会
//     加重风控 →  ego_greet_safe.mjs / resend_one.mjs 立即熔断；配额侧
//     greet_quota_policy.mjs 把 37 计入 risk，触发回退 + 2 天冷静期。
//  把 GET 侧改成硬停会白丢大量 JD；把 POST 侧改成软重试会放大风控。两者都对。
// ============================================================================

import fs from "node:fs/promises";

// 登录态失效码：不是风控码，但必须立即停（整轮请求都会白发）
export const LOGIN_EXPIRED = { 1011: "当前登录状态已失效", 1010: "登录态校验失败" };

const CN_TZ_OFFSET_MS = 8 * 60 * 60 * 1000;

/** 纯函数：判定某个 API 响应是否代表登录态失效。可离线单测。 */
export function isLoginExpired(code, msg) {
  const n = Number(code);
  return !!(LOGIN_EXPIRED[n] ||
    /登录状态已失效|登录已过期|请先登录|登录失效|未登录/.test(String(msg || "")));
}

/** 纯函数：页面探针结果是否代表未登录（复合判据，防旧页面缓存误杀）。 */
export function isLoggedOut(pro) {
  return !!(pro && pro.hasLoginBtn && !pro.hasAvatar && !pro.hasSToken);
}

/**
 * 写机器可读告警 + 日志 + 醒目提示。不 exit，由调用方决定退出码。
 * 返回 alert 对象，便于单测断言。
 */
export async function writeLoginAlert(W, code, msg, extra = {}) {
  const cnToday = new Date(Date.now() + CN_TZ_OFFSET_MS).toISOString().slice(0, 10);
  const alert = {
    date: cnToday,
    ts: new Date().toISOString(),
    code,
    msg,
    reason: "BOSS 登录态失效，需人工在 ego 任务空间扫码重新登录",
    ...extra,
  };
  try {
    await fs.writeFile(W + "/ego_login_alert.json", JSON.stringify(alert, null, 2), "utf8");
  } catch {}
  try {
    await fs.appendFile(
      W + "/ego_greet_log.jsonl",
      JSON.stringify({ t: new Date().toISOString(), phase: "login_expired", ...alert }) + "\n",
      "utf8"
    );
  } catch {}
  console.log("\n!!!!! 登录态失效（code " + code + "：" + msg + "）!!!!!");
  console.log("本轮立即停止，未完成的请求不重试、不滚动到明日。");
  console.log(">>> 请人工打开 ego 的「FDE 找岗」任务空间，用 BOSS APP 扫码重新登录；");
  console.log(">>> 登录后删除告警文件 " + W + "/ego_login_alert.json，下一轮即可恢复。");
  console.log("!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!\n");
  return alert;
}

/**
 * 前置页面探针。返回 true = 已确认未登录（调用方应立刻 process.exit(6)）。
 * 探针本身不可用（页面结构变化 / evaluate 抛错）时返回 false，不阻断主流程，
 * 由运行时 checkResponse() 的 1011 熔断兜底 —— 与 golden 脚本行为一致。
 */
export async function probeLogin(page, W, stage) {
  let pro;
  try {
    pro = await page.evaluate(() => {
      const t = document.body ? document.body.innerText.slice(0, 600) : "";
      return {
        hasLoginBtn: /登录\/注册|立即登录|验证码登录/.test(t),
        hasAvatar: !!document.querySelector('img[class*="avatar"], .user-nav img'),
        hasSToken: document.cookie.includes("__zp_stoken__"),
        head: t.slice(0, 100),
      };
    });
  } catch (e) {
    console.log("登录态前置探针不可用（" + String(e).slice(0, 90) + "），依赖运行时 1011 熔断");
    return false;
  }
  if (isLoggedOut(pro)) {
    await writeLoginAlert(W, 1011, "页面显示登录/注册按钮且无头像/stoken（未登录）",
      { stage, head: pro.head });
    return true;
  }
  console.log("登录态前置探针: PASS（" + (pro && pro.hasAvatar ? "头像在" : "头像未见")
    + "，" + (pro && pro.hasSToken ? "stoken在" : "stoken未见") + "）");
  return false;
}

/**
 * 运行时响应检查。返回 true = 登录态失效（调用方应立刻 process.exit(6)）。
 * 必须在 continue / 重试 / 写业务输出文件之前调用。
 */
export async function checkResponse(code, msg, W, stage, extra = {}) {
  if (!isLoginExpired(code, msg)) return false;
  await writeLoginAlert(W, Number(code), String(msg || LOGIN_EXPIRED[Number(code)] || ""),
    { stage, ...extra });
  return true;
}
