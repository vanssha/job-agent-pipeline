/* [已脱敏演示版] 路径/标识/平台参数已替换为占位符，本文件不可直接运行 —— 完整上下文见 README 与 docs/ */
// ego-browser 打招呼脚本（又快又安全）— 通过 ego 已登录页面 page.fetch 发 POST
// 用法：ego-browser nodejs < 本文件（bash heredoc 或重定向）
// 环境变量式参数写死在文件顶部；每次运行是独立进程，STATE 文件跨轮记录已发列表。
import fs from "node:fs/promises";
import { quotaFromLogs } from "file:///<WORKDIR>/WorkBuddy/2026-11-19-00-11-46/egolite-setup/greet_quota_policy.mjs";

const W = "<WORKDIR>/WorkBuddy/2026-11-19-00-11-46/egolite-setup";
const SID_FILE = W + "/ego_boss_fde_with_sid.json";
const SCORE_FILE = W + "/ego_fde_jd_scored.json";  // ★ 严格 JD 打分（不是旧标题打分 ego_fde_jobs_scored.json）
const STATE_FILE = W + "/ego_greet_state.json";
const LOG_FILE = W + "/ego_greet_log.jsonl";

// ★ 保底模式：每天高分岗位至少打 MIN_DAILY 条出去。
// 策略：只打 A 档(>=70)，绝不用 B 档凑数；A 档不足时输出 NEED_REPLENISH 信号，
//       由主控流程去爬取更多岗位补货后重跑（见 run_find_jobs.sh / ego_replenish.mjs）。
// 统计按"当天累计"（跨轮次）；熔断优先级高于保底（真触发就停，剩余留明天）。
const MIN_DAILY = 20;            // 每日高分保底条数
// ★ 2026-11-21 用户决定：受控试探(probe)。当日常规配额已打满(roundRoom=0)时，
//   后续轮次不再跳过，而是打 PROBE_DAILY_CAP 条作为安全水位试探，带 probe:true 写日志。
//   probe 的 code:0 照常计入当日安全水位(safeHigh)，为将来「测试数量足够多后手动拉高硬顶」积累证据；
//   cap 仍被 HARD_CAP=50 钳住，不会自动冲破——必须人工确认后再改 HARD_CAP 才生效。
//   冷静期(cooldown)内不试探，保持保守。当日 probe 总量硬锁 PROBE_DAILY_CAP，跑几轮都不超。
const PROBE_DAILY_CAP = 5;       // probe 每日硬上限（试探条数）
const TODAY = new Date(Date.now() + 8*60*60*1000).toISOString().slice(0,10);  // ★ 北京时间归属（日志时间戳是 UTC，用 UTC 日期会把昨天/今天算错）

// ★ 2026-11-21 用户决定：周六只找岗、不打招呼（HR 在线率低）。
//   用北京时间判断星期：TODAY 是北京日期，按 UTC 解析该日 00:00 拿星期几（6=周六，0=周日）。
//   周六直接退出、不写任何日志（空日不涨不跌，配额策略自动跳过），主控只做找岗/打分/入库。
//   周日本就没有任务调度；此处一并拦截，防止误触发。
const CN_WEEKDAY = new Date(TODAY + "T00:00:00Z").getUTCDay();
if (CN_WEEKDAY === 6 || CN_WEEKDAY === 0) {
  console.log(`今天是${CN_WEEKDAY === 6 ? "周六" : "周日"}（北京时间 ${TODAY}）：按约定不打招呼，本轮只找岗备货。exit 0。`);
  process.exit(0);
}

const TIER = "tier1-5to9s";
const DELAY_MIN = 5000, DELAY_MAX = 9000;   // 档1：5-9s（原保守档8-18s，备份在.bak-tier0）
const BREAK_EVERY = 5, BREAK_MS = 30000;    // 每5条多歇30s（原45s，档1略收紧）
const GREET_PATH = "/wapi/zpgeek/friend/add.json";
const RISK_CODES = { 9: "限流", 31: "IP受限", 32: "账号受限", 36: "账号风险", 37: "登录/环境异常" };
// ★ 2026-11-23 防线：1011「当前登录状态已失效」不是风控码，但必须立即停——
//   它代表整轮请求都会白发（今天空转24次、0成功）。单独成组，命中即熔断并提示扫码，
//   不重试、不写 sent 状态、不计入安全水位（它是失败，不是成功）。
const LOGIN_EXPIRED = { 1011: "当前登录状态已失效", 1010: "登录态校验失败" };
const LOGIN_ALERT_FILE = W + "/ego_login_alert.json";
const OK_CODES = new Set([0]);  // 只认 code:0；code:1「开聊提醒」不是成功，不计入、需补发

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (a, b) => Math.floor(a + Math.random() * (b - a));
function log(obj) { return fs.appendFile(LOG_FILE, JSON.stringify({ t: new Date().toISOString(), ...obj }) + "\n", "utf8"); }

// 登录失效标记：写机器可读告警文件，让 preflight / 主控在下一轮开始前就能发现，
// 并打印醒目提示——无人值守时这是唯一能叫醒人的信号。
async function markLoginExpired(code, msg, extra = {}) {
  const alert = { date: TODAY, ts: new Date().toISOString(), code, msg,
                  reason: "BOSS 登录态失效，需人工在 ego 任务空间扫码重新登录", ...extra };
  try { await fs.writeFile(LOGIN_ALERT_FILE, JSON.stringify(alert, null, 2), "utf8"); } catch {}
  try { await log({ phase: "login_expired", ...alert }); } catch {}
  console.log("\n!!!!! 登录态失效（code " + code + "：" + msg + "）!!!!!");
  console.log("本轮立即停止，未发出的招呼不重试、不滚动到明日。");
  console.log(">>> 请人工打开 ego 的「FDE 找岗 / BOSS 重新登录」任务空间，用 BOSS APP 扫码重新登录；");
  console.log(">>> 登录后删除告警文件 " + LOGIN_ALERT_FILE + "，下一轮即可恢复。");
  console.log("!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!\n");
}

// ---- 准备目标：只取 A 档(>=70)，按分数降序，带 securityId ----
const score = JSON.parse(await fs.readFile(SCORE_FILE, "utf8"));
const withSid = JSON.parse(await fs.readFile(SID_FILE, "utf8"));
// 2026-11-20 v2修复：标题+公司复合键，杜绝"同名岗位跨公司串号"
// 旧版仅用 title 作 key，打分表里 A 公司的"ai应用工程师"高分会被抓取表里
// 同名但 rejected 的 B 公司（某电池制造企业）错误命中，导致不该打招呼的公司被打。
const keyOf = (title, company) => (title || "").trim() + "|" + (company || "").trim();
const byTitle = new Map(withSid.filter(x => x.securityId).map(x => [keyOf(x.title, x.company), x]));
// 2026-11-24 修复：打分表 title 来自 JD 详情接口（会带后缀，如「（出差西班牙等）」），
// SID 列表 title 来自搜索接口（无后缀），复合键失配会让这些岗位被静默跳过。
// 实测 3 条 A 档（科士达83/孚典智能75/瑞诺技术70）永远打不到且无日志。
// 打分表每行自带 jid(=encryptJobId)，实测 1586/1586 都能精确命中 SID → 优先用 jid，
// 复合键仅作兜底（老打分文件没 jid 时仍可用）。
const byJid = new Map(withSid.filter(x => x.securityId && x.encryptJobId).map(x => [x.encryptJobId, x]));
const rows = score.rows.filter(r => !r.score.rejected).sort((a, b) => b.score.total - a.score.total);
let state = { sent: [] };
try { state = JSON.parse(await fs.readFile(STATE_FILE, "utf8")); } catch {}
const sentSet = new Set(state.sent || []);
const sentCompanies = new Set(state.sentCompanies || []);
// ★ 2026-11-26 死岗黑名单：code:1「该职位已不存在」的岗位永久跳过（向日葵每轮白烧一次尝试的根治）
const deadSet = new Set(state.dead || []);

// 当天已发（跨轮次累计，从日志按日期统计，只认 code:0）
let todaySent = 0;
let todayProbe = 0;   // 当日已成功发出的 probe 条数（只认 probe:true 且 code:0）
try {
  for (const line of (await fs.readFile(LOG_FILE, "utf8")).split("\n")) {
    if (!line.trim()) continue;
    const o = JSON.parse(line);
    // 北京时间归属：日志 t 是 UTC，直接 slice(0,10) 会把 16:37Z(本地00:37) 算到昨天
    const cnDay = o.t ? new Date(Date.parse(o.t) + 8*60*60*1000).toISOString().slice(0,10) : "";
    if ((o.phase === "greet" || o.phase === "greet_resend") && cnDay === TODAY && o.code === 0) {
      todaySent++;
      if (o.probe === true) todayProbe++;
    }
  }
} catch {}
// 弹性配额：读历史日志自动推算今天的上限（连续安全上调 / 风控回退+冷静期 / 硬顶50）
// 与 MIN_DAILY=20 保底的关系：cap 是「今天最多能发几条」，MIN_DAILY 是「今天至少要发几条」
let quota;
try {
  const rawLog = await fs.readFile(LOG_FILE, "utf8");
  quota = quotaFromLogs(rawLog.split("\n"), TODAY);
} catch { quota = { cap: MIN_DAILY, remaining: MIN_DAILY, reason: "日志读取失败，保守用保底", safeHigh: 0, lastRisk: null, cooldownUntil: null }; }
const CAP = Math.max(MIN_DAILY, quota.cap);
const need = Math.max(0, MIN_DAILY - todaySent);
const roundRoom = Math.max(0, CAP - todaySent);   // 本轮还剩多少常规配额可用

// ★ probe 模式判定：当日常规配额已打满(roundRoom=0)且不在冷静期 → 进入受控试探
//   仅本轮 max 5 条，且受当日累计上限 PROBE_DAILY_CAP 硬锁。
const inCooldown = !!quota.cooldownUntil;
const PROBE_MODE = roundRoom === 0 && !inCooldown;
const probeRoom = PROBE_MODE ? Math.max(0, PROBE_DAILY_CAP - todayProbe) : 0;

console.log("弹性配额: 今日上限 " + CAP + " 条 | 已发 " + todaySent + " | 常规剩余 " + roundRoom
            + " | 依据: " + quota.reason
            + (quota.cooldownUntil ? " | 冷静期至 " + quota.cooldownUntil : ""));
if (PROBE_MODE) console.log("PROBE 试探模式: 常规配额已打满，本轮最多试探 " + probeRoom
                            + " 条 | 今日已试探 " + todayProbe + "/" + PROBE_DAILY_CAP + " 条");
await log({ phase: "quota", date: TODAY, cap: CAP, todaySent, roundRoom,
            probeMode: PROBE_MODE, probeRoom, todayProbe, probeDailyCap: PROBE_DAILY_CAP,
            safeHigh: quota.safeHigh, lastRisk: quota.lastRisk, cooldownUntil: quota.cooldownUntil, reason: quota.reason });

// ★ 2026-11-26 用户授权四闸（防 08:30 乱打事故复发 + 三池分离）：
//   闸1a 标题黑名单 / 闸1b 非v3分 / 闸1c 未复核机械行 / 闸1d 全职社招(social_recruit)不打
const BAD_TITLE_RE = /兼职|日结|小时工|主播|秀场|销售|售前|客户经理|商务代表|商务专员|渠道销售|招商|大客户|电销|地推|保险|微商|推广专员|促销/;
const UNREVIEWED_RE = /待复核|v3.1 方向重标/;
const targets = [];
const seenCompanies = new Map();  // 2026-11-26: Set→Map（支持 ≥90 分顶岗同公司第二岗例外）
// 第一遍：A档(>=70)全清；2026-11-26 用户裁决：user_pick 岗（用户明确拍板要投）即使 <70 也纳入
for (const r of rows.filter(r => r.score.total >= 70 || r.score.user_pick === true)) {
  // ★ 闸1f 用户拒绝（2026-11-26）：用户明确拍板「不投」的岗位一律跳过，优先级高于一切分数
  if (r.score.user_rejected === true) { console.log("SKIP 闸1f用户拒绝:", (r.title || "").slice(0, 30)); continue; }
  // 2026-11-24：jid 精确匹配优先，title|company 复合键兜底
  const m = (r.jid && byJid.get(r.jid)) || byTitle.get(keyOf(r.title, r.company));
  if (!m) continue;  // 抓不到 sid 就跳过（不再串号）
  if (sentSet.has(m.encryptJobId)) continue;
  // ★ 闸1e 死岗黑名单：已确认「职位已不存在」的不再尝试
  if (deadSet.has(m.encryptJobId)) continue;
  // ★ 闸1a 快照标题黑名单
  if (BAD_TITLE_RE.test(r.title || "")) { console.log("SKIP 闸1a黑名单标题:", (r.title || "").slice(0, 30)); continue; }
  // ★ 闸1b 尺度身份：必须是 v3 分
  if ((r.score.spec_version || "") !== "v3") { console.log("SKIP 闸1b非v3分:", (r.title || "").slice(0, 30)); continue; }
  // ★ 闸1c 未复核机械行（回扫/换算未逐条读过的）不进候选；flag 带「复核✅」或 user_reviewed 放行
  const _ev = r.score.evidence || {};
  const _flag = String(_ev.flag || "");
  const _reviewed = _flag.includes("复核✅") || r.score.user_reviewed === true;
  if (!_reviewed && (UNREVIEWED_RE.test(_flag) || /尺度重标/.test(JSON.stringify(_ev)))) {
    console.log("SKIP 闸1c未复核:", (r.title || "").slice(0, 30)); continue;
  }
  // ★ 闸1d 三池分离（2026-11-26 用户裁决）：全职社招岗对在读生无意义，不消耗配额
  if (r.social_recruit) { console.log("SKIP 闸1d全职社招:", (r.title || "").slice(0, 30)); continue; }
  // ★ 闸1g 城市硬闸（2026-11-27 用户裁决）：目标城市=广州/深圳/佛山/珠海；
  //   非目标城市（含省内东莞等、所有省外）不进候选。省外大企业+包吃住例外由用户点名
  //   ego_user_ruling.py 手动放行。城市分（§2.4）仍保留用于排序。
  {
    const _city = String(r.city || "") + String(r.address || "");
    if (!/广州|深圳|佛山|珠海/.test(_city)) {
      console.log("SKIP 闸1g城市:", (r.title || "").slice(0, 30), "|", (r.city || r.address || "?").slice(0, 12));
      await log({ phase: "citygate_skip", jid: m.encryptJobId, title: r.title, company: r.company, city: r.city || null });
      continue;
    }
  }
  // ★ 2026-11-26 修正：同公司一律只打一条（≥90 例外撤销——重复招聘会借例外重复打扰 HR，
  //   谷雨/向日葵实例；火山引擎类社招岗已由闸1d 拦截，例外不再有正向价值）
  //   模糊公司去重：公司名 6 字前缀互相包含即视为同公司（防「XX科技」vs「XX科技有限公司」重复招聘串过）
  const _nc = String(m.company || "").replace(/\s+/g, "").slice(0, 6);
  let _coDup = seenCompanies.has(_nc);
  if (!_coDup) {
    for (const _b of sentCompanies) {
      const _bb = String(_b || "").replace(/\s+/g, "").slice(0, 6);
      if (_bb && (_bb.includes(_nc) || _nc.includes(_bb))) { _coDup = true; break; }
    }
  }
  if (_coDup) continue;
  seenCompanies.set(_nc, 1);
  targets.push({ ...m, score: r.score.total, grade: r.score.grade, pool: r.pool || "?" });
}
// 本轮实发上限（前移到名单落盘块之前，避免第195行引用时暂时性死区）
const roundCap = PROBE_MODE ? Math.min(targets.length, probeRoom) : Math.min(targets.length, roundRoom);
// ★ 2026-11-26 用户裁决「不搬只复制」：打招呼池可见化——本轮名单先落盘再开打，
//   用户打开 EGO_GREET_ROUND.md 即知「这轮会打谁」；打完由 ego_greeted_pool.py 并入已打招呼池。
const ROUND_POOL = W + "/EGO_GREET_ROUND.md";
try {
  const nowCn = new Date(Date.now() + 8*60*60*1000).toISOString().slice(0, 16).replace("T", " ");
  const lines = [
    "# 本轮打招呼名单（" + nowCn + "）",
    "",
    "> 每轮打招呼前自动生成：本轮会打谁、多少分。发现不对劲随时叫停。",
    "> 打完后由 `python ego_greeted_pool.py` 并入已打招呼池（EGO_GREETED_POOL.md）。",
    "",
    "**配额**：今日上限 " + CAP + " ｜ 今日已发 " + todaySent + " ｜ 本轮实发上限 " + roundCap
      + (PROBE_MODE ? " ｜ 模式: PROBE 试探" : " ｜ 模式: 常规") + " ｜ **本轮候选 " + targets.length + " 条**",
    "",
    "| # | 分 | 公司 | 岗位 | 池 |",
    "|---|---|---|---|---|",
  ];
  targets.forEach((t, i) => lines.push(
    "| " + (i+1) + " | " + t.score + " | " + (t.company || "") + " | " + (t.title || "") + " | " + (t.pool || "?") + " |"));
  lines.push("", "_发送顺序即上表顺序（分数降序）。熔断/配额用尽会提前停，剩余留下轮。_");
  await fs.writeFile(ROUND_POOL, lines.join("\n") + "\n", "utf8");
  console.log("本轮名单已写 " + ROUND_POOL + "（" + targets.length + " 条）");
} catch (e) { console.log("名单落盘失败（不阻断发送）:", String(e).slice(0, 60)); }
// 保底检查：A档不够 → 输出信号让主控去爬取补货（不降标准用B档凑）
if (targets.length < need) {
  const short = need - targets.length;
  console.log("NEED_REPLENISH: A档可打 " + targets.length + " 条，今日已发 " + todaySent
              + "，保底 " + MIN_DAILY + "，还差 " + short + " 条 —— 请先爬取补货再打招呼");
  await log({ phase: "need_replenish", todaySent, aAvailable: targets.length, need: MIN_DAILY, short });
  process.exit(4);  // 主控捕获此码 → 触发爬取补货流程
}

const task = await (async () => {
  // ★ 2026-11-26 根治：不再按「名字含 FDE」匹配任意空间——会误中「智联校招FDE投递」（user 持有
  //   且已结束，浏览器命令被暂停）。BOSS 打招呼固定走按名空间：存在即复用，不存在即新建
  //   （2026-11-26 08:30 自动化即此路径：新建空间共享 Profile 1 登录态，跑完回收）。
  const sid = "FDE 找岗";
  try {
    return await taskSpace(sid);
  } catch (e) {
    // 空间存在但已结束（少见）→ claim 恢复；新建空间不会走到这里
    console.log("taskSpace 不可用（" + String(e).slice(0, 70) + "）→ claimTaskSpace 恢复空间...");
    return await claimTaskSpace(sid);
  }
})();
// ★ 2026-11-26 页面自愈：用户接管空间后 agent 页面标签被清理（p1 不存在）→ 新建页面
//   task.page(label) 永远不创建页面；标签缺失时直接抛错（今日实测），用 newPage 兜底
let page;
try {
  page = task.page("p1");
  await page.url();  // 探活：label 存在但句柄失效也会在这里暴露
} catch (e) {
  console.log("p1 不可用（" + String(e).slice(0, 90) + "）→ task.newPage() 新建页面");
  page = await task.newPage();
}
let pageUrl = await page.url();
if (!pageUrl.includes("zhipin.com")) {
  console.log("页面不在 zhipin.com（当前 " + pageUrl + "），自动导航...");
  await page.goto("https://www.zhipin.com/web/geek/jobs", { timeout: 25000 });
  pageUrl = await page.url();
}
if (!pageUrl.includes("zhipin.com")) { console.log("ABORT: 导航后仍不在 zhipin.com，当前", pageUrl); process.exit(1); }

// ★ 2026-11-23 前置登录探针：发第一条招呼之前先看页面是否处于未登录态。
//   今天的事故是：API 全返 1011，但脚本仍逐条试了 24 次、耗时 14 分钟。
//   这里在页面层先判一次「登录/注册」按钮，命中就直接停，连一条请求都不发。
try {
  const pro = await page.evaluate(() => {
    const t = document.body ? document.body.innerText.slice(0, 600) : "";
    return {
      hasLoginBtn: /登录\/注册|立即登录|验证码登录/.test(t),
      hasAvatar: !!document.querySelector('img[class*="avatar"], .user-nav img'),
      hasSToken: document.cookie.includes("__zp_stoken__"),
      head: t.slice(0, 100)
    };
  });
  // ★ 复合判据：必须「有登录按钮 + 无头像 + 无 __zp_stoken__」三者同时成立才算未登录。
  //   2026-11-23 实测：扫码后未 reload 的旧页面头部仍残留「登录/注册」，但已登录（头像/stoken 都在），
  //   单看 hasLoginBtn 会误杀正常轮次。
  if (pro && pro.hasLoginBtn && !pro.hasAvatar && !pro.hasSToken) {
    await markLoginExpired(1011, "页面显示登录/注册按钮且无头像/stoken（未登录）", { stage: "preflight-page", head: pro.head });
    process.exit(6);
  }
  console.log("登录态前置探针: PASS（" + (pro && pro.hasAvatar ? "头像在" : "头像未见")
              + "，" + (pro && pro.hasSToken ? "stoken在" : "stoken未见") + "）");
} catch (e) {
  // 探针本身不可用不阻断主流程（页面结构可能变化），运行时仍有 1011 熔断兜底
  console.log("登录态前置探针不可用（" + String(e).slice(0, 90) + "），依赖运行时 1011 熔断");
}

const LIMIT = sentSet.size + targets.length;  // 本轮 A 档全部打完的上限（实际还会被 CAP 提前截断）
// 本轮实际最多发几条：probe 模式受当日 probe 上限约束；常规模式取「剩余 A 档」与「今日剩余配额」较小值
// （roundCap 已前移到名单落盘块之前定义，此处不再重复声明）
console.log("模式: " + (PROBE_MODE ? "PROBE试探" : ("保底" + MIN_DAILY + "/弹性上限" + CAP))
            + " | 本轮目标:", targets.length,
            "| 本轮实发上限:", roundCap, "| 今日已发:", todaySent, "| 累计已发:", sentSet.size, "| 档位:", TIER);
console.log("已发记录:", sentSet.size);

let sent = 0, blocked = null;
const results = [];

for (const t of targets) {
  if (sentSet.size >= LIMIT) break;
  if (sent >= roundCap) { console.log((PROBE_MODE ? "PROBE 试探完成" : "配额用尽")
    + ": 本轮已达上限 " + roundCap + " 条" + (PROBE_MODE ? "（probe 今日累计 " + (todayProbe + sent) + "/" + PROBE_DAILY_CAP + "）" : "（今日上限 " + CAP + "）")
    + "，剩余 A 档留下轮"); break; }
  if (sentSet.has(t.encryptJobId)) { console.log("SKIP 已发:", t.title); continue; }

  // 熔断前置检查：每轮先看页面是否正常
  try {
    const info = await page.info();
    if (!info || !info.url) { blocked = "PAGE_UNRESPONSIVE"; break; }
  } catch { blocked = "PAGE_CHECK_FAILED"; break; }

  // ★ 闸2 实时比对（2026-11-26 用户授权，防 HR 改岗/快照过期——华硕主播事故根治）：
  //   发招呼前拉当前岗位详情；实时标题命中黑名单 / 与快照不符 / 正文含兼职主播销售 → 跳过
  try {
    const durl = "/wapi/zpgeek/job/detail.json?securityId=" + encodeURIComponent(t.securityId)
               + (t.lid ? "&lid=" + encodeURIComponent(t.lid) : "");
    const dr = await page.fetch(durl, { timeout: 12000 });
    const dtxt = typeof dr.body === "string" ? dr.body : JSON.stringify(dr.body);
    let dj = null; try { dj = JSON.parse(dtxt); } catch {}
    const liveJob = dj && dj.zpData && dj.zpData.jobInfo;
    if (dj && dj.code === 0 && liveJob && liveJob.jobName) {
      const liveTitle = String(liveJob.jobName || "").trim();
      const norm = s => String(s || "").replace(/\s+/g, "");
      const same = norm(liveTitle) === norm(t.title)
        || norm(liveTitle).includes(norm(t.title).slice(0, 8))
        || norm(t.title).includes(norm(liveTitle).slice(0, 8));
      const liveDesc = String(liveJob.postDescription || "");
      if (BAD_TITLE_RE.test(liveTitle)) {
        console.log("LIVE-SKIP 实时标题黑名单: [" + liveTitle.slice(0, 30) + "]");
        await log({ phase: "livecheck", result: "skip_badtitle", title: t.title, company: t.company, liveTitle });
        continue;
      }
      if (!same) {
        console.log("LIVE-SKIP 快照过期: 快照[" + String(t.title).slice(0, 18) + "] ≠ 实时[" + liveTitle.slice(0, 18) + "]");
        await log({ phase: "livecheck", result: "skip_stale", title: t.title, company: t.company, liveTitle });
        continue;
      }
      if (/兼职|日结|主播|无责底薪|底薪加提成|销售提成/.test(liveDesc.slice(0, 600))) {
        console.log("LIVE-SKIP 实时正文黑名单:", liveTitle.slice(0, 30));
        await log({ phase: "livecheck", result: "skip_desc", title: t.title, company: t.company, liveTitle });
        continue;
      }
    } else {
      console.log("LIVE-CHECK 详情不可用(code=" + (dj && dj.code) + ")，按快照继续（检查本身不阻断发送）");
    }
  } catch (e) {
    console.log("LIVE-CHECK 异常不阻断:", String(e).slice(0, 60));
  }

  // 构造打招呼 POST —— 表单体，和页面"立即沟通"一致
  const data = { securityId: t.securityId, jobId: t.encryptJobId };
  if (t.lid) data.lid = t.lid;
  let resp;
  try {
    resp = await page.fetch(GREET_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Requested-With": "XMLHttpRequest" },
      body: Object.keys(data).map(k => encodeURIComponent(k) + "=" + encodeURIComponent(data[k])).join("&"),
      timeout: 15000,
    });
  } catch (e) { blocked = "FETCH_EXCEPTION: " + String(e).slice(0, 100); break; }

  const body = typeof resp.body === "string" ? resp.body : JSON.stringify(resp.body);
  let code = -999, msg = "";
  try { const j = JSON.parse(body); code = j.code; msg = j.message || ""; }
  catch { code = -998; msg = body.slice(0, 120); }

  // ★ probe:true 标记让这批试探条可被单独统计；phase 仍是 greet，故照常计入安全水位(safeHigh)
  // ★ 2026-11-23：登录态失效不是「打招呼尝试」，不写 phase:"greet" 日志，
  //   避免 code:1011 被 greet_quota_policy 计入 activity/anomaly 污染每日统计。
  //   markLoginExpired() 会写一条更完整的 phase:"login_expired" 事件（含 reason/stage/attempted）。
  const loginExpired = !!(LOGIN_EXPIRED[code] || /登录状态已失效|登录已过期|请先登录/.test(msg));
  const rec = { title: t.title, company: t.company, score: t.score, code, msg, httpStatus: resp.status, probe: PROBE_MODE };
  results.push(rec);
  if (!loginExpired) await log({ phase: "greet", ...rec });

  if (RISK_CODES[code]) { blocked = `RISK_CODE_${code}(${RISK_CODES[code]})`; console.log("!! 熔断:", blocked, msg); break; }
  // ★ 登录态失效即停：不重试、不继续遍历、不等待下一条（今天空转 24 次的根因）
  if (loginExpired) {
    blocked = `LOGIN_EXPIRED_${code}(${LOGIN_EXPIRED[code] || msg})`;
    await markLoginExpired(code, msg, { stage: "api", title: t.title, company: t.company, attempted: results.length });
    break;
  }
  const ok = OK_CODES.has(code);  // 严格只认 code:0；msg 文本里出现「成功/ok」一律不作为依据
  console.log((ok ? "OK  " : "FAIL") + ` [${code}] ${t.score}分 ${t.title.slice(0,26)} | ${msg}`);

  // ★ 死岗检测：职位已不存在/已下线 → 永久拉黑，后续轮次不再浪费尝试
  if (code === 1 && /已不存在|已下线|已结束|已过期|职位失效/.test(msg)) {
    deadSet.add(t.encryptJobId);
    state.dead = [...deadSet];
    await fs.writeFile(STATE_FILE, JSON.stringify(state, null, 2), "utf8");
    console.log("DEAD 拉黑死岗:", String(t.title).slice(0, 26));
  }

  if (ok) {
    sent++; sentSet.add(t.encryptJobId); sentCompanies.add(t.company);
    state.sent = [...sentSet]; state.sentCompanies = [...sentCompanies];
    await fs.writeFile(STATE_FILE, JSON.stringify(state, null, 2), "utf8");
  }

  if (sentSet.size < LIMIT) {
    let wait = jitter(DELAY_MIN, DELAY_MAX);
    if (sent % BREAK_EVERY === 0) wait += BREAK_MS;
    console.log(`  ...等待 ${(wait/1000).toFixed(1)}s`);
    await sleep(wait);
  }
}

const summary = { mode: PROBE_MODE ? "probe" : "adaptive-quota", tier: TIER, cap: CAP, round_cap: roundCap,
                  probe_mode: PROBE_MODE, probe_sent: PROBE_MODE ? sent : 0,
                  today_probe: todayProbe + (PROBE_MODE ? sent : 0), probe_daily_cap: PROBE_DAILY_CAP,
                  quota_reason: quota.reason, attempted: results.length, sent_this_round: sent,
                  today_sent: todaySent + sent, total_sent: sentSet.size, blocked,
                  remaining: targets.length - sentSet.size, ts: new Date().toISOString() };
await log({ phase: "summary", ...summary });
console.log("\n==== 汇总 ====");
console.log(JSON.stringify(summary, null, 2));
