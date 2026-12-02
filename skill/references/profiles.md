# 班次详细流程（profiles）

执行前先读本文件对应班次的小节。所有路径见 SKILL.md 固定路径表（`<W>` `<R>` 为本地配置占位符）。

---

## 早班 08:30（周一至周五；周末见 §周末）

顺序原则：**先打招呼、再找岗**。早上 HR 在线率高，本轮打上半场：每轮上限 ceil(75/2)=38 条（示例口径）；
A 档库存不足 38 时有多少打多少，剩余配额留给午班。新岗打分入库供下一轮优先触达。

### 第 0 步 · preflight 自检（只读，必做）
```
cd <W> && python preflight_check.py
```
纯本地秒级。校验 9 大类（脚本指向/数据新鲜度/JD 缺口/A 档库存/v2+5d+5e 守护/AI 评分官链路/
登录告警/岗位池新鲜度/登录哨兵覆盖）。退出码 1=FAIL 必须中止本轮（数据问题需报告，不要硬跑）；
2=WARN 可继续但汇报要提示。

### 第 1 步 · 打招呼优先
```
ego-browser nodejs < <W>/ego_greet_safe.mjs
```
- 读严格 JD 分文件 `<W>/ego_fde_jd_scored.json`，只打 A 档（≥70），过 SKILL.md 列出的七道闸 + 发送前实时比对。
- 弹性配额：脚本读 `<W>/ego_greet_log.jsonl` 自动算今日上限并写 `phase:"quota"` 日志。
  硬顶 75、每轮最多 38（ceil 之半）；保底 20 不能少（均为示例配置）。
- 名单落盘：脚本先写 `<W>/EGO_GREET_ROUND.md`（本轮名单：谁/多少分）再发送——该文件生成失败不阻断发送，
  汇报注明即可。
- `NEED_REPLENISH` + 退出码 4（A 档不足保底 20）→ 补货流程见 failure-playbook.md，保底优先于弹性上限。

### 第 2 步 · 送达验证 + 对账补发
```
ego-browser nodejs < <W>/verify_delivered.mjs
```
读消息页 `[送达]`/`[已读]`（都算送达），与 `<W>/ego_greet_log.jsonl` 对账输出 `<W>/ego_greet_pending.json`。
`pending` 只含近 2 天可补发记录；**不要拿 history 里的 JID 补发**。确需补发用 `<W>/resend_one.mjs`
（改其中的 JID），节奏 ≥5s，遇风控码立即停，只有 code:0 算成功。今日未送达缺口在汇报列出。

### 第 3 步 · 爬岗 + 顺手爬 JD
```
ego-browser nodejs < <W>/ego_search_with_jd.mjs
```
关键词写死在脚本顶部 KWS（示例 5 词：FDE/AI应用工程师/智能体部署/大模型实施/AI交付，按个人求职方向调整），别加命令行参数。
城市按意向名单排序（示例：广州优先→深圳→佛山）；推荐流 5 页（标题黑名单在拉 JD 前拦截）。
搜索间隔 3s、拉 JD 歇 3-6s、每条立即落盘；按 encryptJobId 跨轮去重。
输出 `<W>/ego_boss_fde_with_sid.json`、`<W>/ego_fde_jd.json`、`<W>/ego_jd_log.jsonl`。
风控处理见 failure-playbook.md。

### 第 4 步 · 严格按 JD 打分（v3 评分官流程）
```
cd <W> && python ego_score_build_queue.py        # 建队（年限墙岗不入队 + 软预筛标记）
cd <W> && python ego_score_selfcheck.py ego_score_results.jsonl --redo ego_score_redo.json
cd <W> && python ego_score_v3_merge.py --dry-run
cd <W> && python ego_score_v3_merge.py --apply
```
- 队列 pending=0 → 本步完成，无新岗不打分。
- pending>0：按 `<W>/AGENT_SCORER_SPEC.md` 逐条读完整 JD 打分——先答三选一（【直接投】/【存疑】/【别投】）
  再给分；评分行追加写 `<W>/ego_score_results.jsonl`。
- **状态硬绑定（SPEC §12.6）**：v3_merge 自动把【存疑】行落 review.state=needs_user + 闸 1c 拦截词；
  不要手动标 review 状态，不要自造 user_rejected/user_pick 等枚举外的值。
- merge 要求主文件预建占位行；若 ABORT 提示缺行，按 failure-playbook.md 的 seed 流程补后重跑。
- 输出 `<W>/ego_fde_jd_scored.json`——下一轮打招呼读的文件。

### 第 5 步 · 入库 + 同步岗位池
```
cd <R> && python <W>/ego_import_fde.py && python <W>/ego_import_jd.py && python <W>/sync_job_pool.py
```

### 第 6 步 · 视图池刷新 + 汇报
```
cd <W> && python ego_greeted_pool.py && python ego_pools_sync.py
```
有发送才需刷新 greeted 池；pools_sync 刷新打招呼池/存疑池/不投池视图。

### 早班汇报模板
1. preflight 结果（PASS/WARN 数，WARN 内容）
2. 本轮打招呼数 / 今日累计 / 弹性 cap 及依据 / 送达验证命中 X/Y / **未送达缺口数** / 熔断情况
3. 本轮抓取岗位数 / 带 sid 数 / JD 数 / 年限墙拦截数
4. 打分分布 A/B/C/硬拒，TOP 5（标题、薪资、分数、JD 证据）；存疑(needs_user)清单逐条列出等拍板
5. 岗位池总量与带 sid 数
6. 异常和处理

---

## 午班 13:30（每天；周末见 §周末）

顺序原则：**下半场收尾**——承接上午剩余的配额（全天封顶 75，本轮上限 = 剩余量，≤37 条，示例口径），
把当天的量打完，再找新岗为明早备货。

- 上午已发 38 → 本轮打剩余 37；上午因库存不足只发了 20 → 本轮补足到 75（受每轮 38 上限约束则分两轮）。
- **试探模式已取消（「纯75」定稿）**：不存在 PROBE；午班永远走常规配额。
- 第 0~6 步与早班完全相同；汇报第 2 项写明「上半场已发 X / 本轮实发 Y / 今日累计 Z / 剩余 W」。

---

## 保活 21:00（每天三条：工作日/周六/周日；**不打招呼、不投递、不补发、不写 jobs.db**）

背景：登录态存于 ego cookie（__zp_stoken__），没有「需要登录」的认证活动会静默过期→次日打招呼全 1011。
搜岗接口未登录也返回结果，**不算认证活动**；只有访问消息页/简历页或真实打招呼才算。
白天两轮打招呼会自然续期；0 成功日或周末必须靠 21:00 保活补认证活动。
裁决「保活也要爬岗」——保活后顺手爬岗+打分+同步池，让新岗次日 8:30 就能用。

### 第 1 步 · 保活（先做，必须 PASS 才继续）
```
ego-browser nodejs < <W>/ego_keepalive.mjs
```
访问消息页 + reload + 简历页 → 2 次真实认证活动；复合判据（无登录按钮+有头像+有 stoken）判定；
结果写 `<W>/ego_keepalive_log.jsonl`。
- `保活结果: PASS` → 继续第 2 步。
- `FAIL` 或 exit 6 → 已写 `<W>/ego_login_alert.json`，**立即停止本轮，第 2~4 步不执行**。
  汇报醒目提示扫码重登（周日晚必须最高优先级写「今晚立即重登，否则周一 8:30 被拦、当日配额作废」）。

### 第 2 步 · 爬岗 + 爬 JD
同早班第 3 步。若 exit 6 / 风控熔断 / 超时中断：数据已落盘不丢，汇报注明，不要强行重跑。

### 第 3 步 · 打分（v3 流程）
同早班第 4 步（build_queue → selfcheck → v3_merge dry-run → apply）。输出次日照常使用。

### 第 4 步 · 同步岗位池
```
cd <R> && python <W>/sync_job_pool.py
```
纯本地。按 jid 精确匹配同步分数，保证次日 preflight 第 8 项 100% 覆盖。
（年限墙岗未建行属预期，覆盖 <99% 不是错误；post-preflight 复核口径以 JD/分数覆盖 100% 为准。）

### 第 5 步 · 汇报模板
1. 保活结果（PASS/FAIL，认证活动次数）——周日晚必须明确写「周一 8:30 打招呼可正常进行」
2. 新增岗位数 / 新增 JD 数 / 主池总量 / 缺 JD 数 / 年限墙拦截数
3. 打分分布 A/B/C/硬拒、A 档真实可打数；存疑清单逐条列出
4. 岗位池分数覆盖率
5. 异常和处理

纪律：先保活后爬岗，保活没 PASS 不发任何搜岗请求；不改 `ego_greet_log.jsonl` 与配额 state；
任务空间控制权在用户手上导致硬停时不要强行 takeOver，汇报提示归还后手动跑。

---

## 周末（周六日 08:30 / 13:30）

**只找岗备货、不打招呼**（定稿：HR 周末在线率低，招呼易被周一消息流淹没）。
`ego_greet_safe.mjs` 在周六日自动打印「按约定不打招呼」并 exit 0、不写日志
（配额「空日不涨不跌」，下周一接着周五水位继续）。

周末执行顺序：**跳过打招呼与送达对账两步 → preflight → 爬岗 → 打分 → 入库 → 池刷新 → 汇报**。
汇报注明「周末：按约定未打招呼，仅找岗备货 X 条」。
周六/周日 21:00 保活班次照常执行（见 §保活）。
