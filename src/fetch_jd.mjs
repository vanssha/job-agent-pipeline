/* [已脱敏演示版] 路径/标识/平台参数已替换为占位符，本文件不可直接运行 —— 完整上下文见 README 与 docs/ */
// 批量抓 BOSS JD 正文（ego 已登录页面上下文 + 风控识别 + 冷却重试 + 熔断）
import fs from "node:fs/promises";
import { probeLogin, checkResponse } from "file:///<WORKDIR>/WorkBuddy/2026-11-19-00-11-46/egolite-setup/login_guard.mjs";

const W = "<WORKDIR>/WorkBuddy/2026-11-19-00-11-46/egolite-setup";
const SID_FILE = W + "/ego_boss_fde_with_sid.json";
const STATE_FILE = W + "/ego_greet_state.json";
const OUT = W + "/ego_fde_jd.json";
const LOG = W + "/ego_jd_log.jsonl";

const DELAY_MIN = 10000, DELAY_MAX = 18000;  // JD端点最敏感：10-18s（原8-15s，实测每4条触发1次风控）
const COOLDOWN_MIN = 15000, COOLDOWN_MAX = 25000;  // 风控冷却
const MAX_RETRY = 3;
const BATCH_SIZE = 12;          // 单批上限：12条（实测34条连跑触发9次风控）
const BATCH_BREAK_MS = 300000;  // 批间长休息：5分钟
const DAILY_CAP = Number(process.env.EGO_JD_CAP || 30);  // 单日 JD 上限；补货场景设 EGO_JD_CAP=60 放宽
const RISK_CODES = { 9: "限流", 31: "IP受限", 32: "账号受限", 36: "账号风险", 37: "环境异常" };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const jitter = (a, b) => Math.floor(a + Math.random() * (b - a));
async function log(o) { await fs.appendFile(LOG, JSON.stringify({ t: new Date().toISOString(), ...o }) + "\n", "utf8"); }

// 已抓过的 job_id 断点续传
let done = {};
try { done = JSON.parse(await fs.readFile(OUT, "utf8")); } catch {}
const all = JSON.parse(await fs.readFile(SID_FILE, "utf8"));
// 新规则：找岗位阶段就爬 JD，抓所有新抓岗位（不再依赖是否已打招呼）
const targets = all.filter(x => x.encryptJobId && x.securityId);
console.log("目标:", targets.length, "已抓:", Object.keys(done).length);

const task = await (async () => {
  const spaces = await listTaskSpaces();
  // 2026-11-23 修复：用户接管过任务空间时 ownership 会变成 agentDelegatedToUser，
  // 硬匹配 "agent" 会漏找并 fallback 到按名字猜。优先 agent，否则接受任意 FDE 空间的明确 id。
  const mine = spaces.find(s => s.ownership === "agent" && (s.name || "").includes("FDE"))
            || spaces.find(s => (s.name || "").includes("FDE"));
  if (mine) return taskSpace(mine.id);
  return taskSpace("FDE 找岗");
})();
const page = task.page("p1");
if (!(await page.url()).includes("zhipin.com")) { console.log("ABORT page"); process.exit(1); }
// 统一登录态哨兵
if (await probeLogin(page, W, "fetch-jd")) process.exit(6);

let ok = 0, fail = 0, blocked = null;
// 今日已抓数（按 fetched_at 日期统计，跨批次累计）
const today = new Date().toISOString().slice(0,10);
const todayDone = Object.values(done).filter(x => (x.fetched_at||"").slice(0,10) === today).length;
console.log("今日已抓 JD:", todayDone, "/ 上限", DAILY_CAP, "| 单批", BATCH_SIZE, "| 批间休息", BATCH_BREAK_MS/1000 + "s");
let batchCount = 0;
for (let i = 0; i < targets.length; i++) {
  if (ok + todayDone >= DAILY_CAP) { console.log("达到单日上限", DAILY_CAP, "停止（剩余留明天）"); break; }
  const t = targets[i];
  const jid = t.encryptJobId;
  if (done[jid] && done[jid].postDescription) { console.log("SKIP 已抓:", t.title.slice(0,24)); continue; }

  let got = null, lastCode = null, lastMsg = "";
  for (let attempt = 0; attempt <= MAX_RETRY; attempt++) {
    if (attempt) {
      const cd = jitter(COOLDOWN_MIN, COOLDOWN_MAX);
      console.log("  风控冷却", (cd/1000).toFixed(0) + "s 后重试 (" + attempt + "/" + MAX_RETRY + ")");
      await sleep(cd);
      // 刷新页面让 stoken 更新
      await page.reload({ timeout: 20000 }).catch(()=>{});
      await page.waitForTimeout(1200);
    }
    const url = "/wapi/zpgeek/job/detail.json?securityId=" + encodeURIComponent(t.securityId)
              + "&lid=" + encodeURIComponent(t.lid || "");
    let r;
    try { r = await page.fetch(url, { timeout: 15000 }); }
    catch (e) { lastCode = "FETCH_ERR"; lastMsg = String(e).slice(0,80); continue; }
    const txt = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    let j; try { j = JSON.parse(txt); } catch { lastCode = "PARSE_ERR"; lastMsg = txt.slice(0,60); continue; }
    lastCode = j.code; lastMsg = j.message || "";
    // 运行时 1011 即停（在冷却重试之前）
    if (await checkResponse(j.code, j.message, W, "fetch-jd-api")) process.exit(6);

    // 硬风控码 → 全停
    if (RISK_CODES[j.code] && j.code !== 37) { blocked = "RISK_" + j.code + "(" + RISK_CODES[j.code] + ")"; break; }
    // code37 或 zpData 只有 seed/name/ts（伪装成 code0 的风控）→ 冷却重试
    const zk = j.zpData ? Object.keys(j.zpData) : [];
    const masked = zk.length > 0 && zk.every(k => ["seed","name","ts"].includes(k));
    if (j.code === 37 || masked) { lastMsg = "风控响应(code" + j.code + (masked ? ",masked" : "") + ")"; continue; }

    const info = j.zpData && j.zpData.jobInfo;
    if (info && info.postDescription) { got = info; break; }
    lastMsg = "no postDescription";
  }
  if (blocked) break;

  if (got) {
    done[jid] = {
      title: got.jobName || t.title, company: t.company,
      salary: got.salaryDesc || t.salary, experience: got.experienceName || t.experience,
      degree: got.degreeName || t.degree, address: got.address || "",
      postDescription: got.postDescription, source_url: t.url,
      keyword: t.keyword, fetched_at: new Date().toISOString(),
    };
    await fs.writeFile(OUT, JSON.stringify(done, null, 2), "utf8");
    ok++;
    console.log("OK  [" + (i+1) + "/" + targets.length + "] " + got.postDescription.length + "字 | " + t.title.slice(0,26));
    await log({ phase: "jd", jid, title: t.title, code: 0, len: got.postDescription.length });
  } else {
    fail++;
    console.log("FAIL[" + (i+1) + "/" + targets.length + "] code=" + lastCode + " " + lastMsg + " | " + t.title.slice(0,24));
    await log({ phase: "jd", jid, title: t.title, code: lastCode, msg: lastMsg });
  }
  if (i < targets.length - 1 && !blocked && ok + todayDone < DAILY_CAP) {
    batchCount++;
    if (batchCount >= BATCH_SIZE) {
      console.log("  === 一批(" + BATCH_SIZE + "条)完成，长休息 " + (BATCH_BREAK_MS/60000) + " 分钟 ===");
      await sleep(BATCH_BREAK_MS);
      batchCount = 0;
      await page.reload({ timeout: 20000 }).catch(()=>{});  // 长休息后刷新页面
      await page.waitForTimeout(1500);
    } else {
      const w = jitter(DELAY_MIN, DELAY_MAX);
      console.log("  ...等待 " + (w/1000).toFixed(1) + "s");
      await sleep(w);
    }
  }
}
await log({ phase: "summary", ok, fail, blocked, total: targets.length });
console.log("\n==== 汇总 ====");
console.log(JSON.stringify({ ok, fail, blocked, total: targets.length, saved: Object.keys(done).length }, null, 2));
