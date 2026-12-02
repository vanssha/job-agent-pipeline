# 异常处理剧本（failure-playbook）

所有班次通用。原则：安全 > 配额 > 进度。任何不确定的异常，宁可停止并如实汇报，不要即兴发挥。

## 1. 登录态失效（退出码 6 / code:1010 / code:1011）

- 立即停止本轮，后续步骤一律不执行、不重试绕过。
- 脚本已写 `<W>/ego_login_alert.json`。汇报最高优先级醒目提示：
  「请打开 ego 的『FDE 找岗』任务空间用 BOSS APP 扫码重登，登录后删除 `<W>/ego_login_alert.json`」，
  否则下一班次会被 preflight 第 7 项 FAIL 拦住。
- 保活班次 FAIL 的额外后果：周末 FAIL → 周一早班空转、当日招呼配额作废（周日晚汇报必须写明）。

## 2. 风控码

| 场景 | 处理 |
|---|---|
| POST 打招呼命中 37 | 真风控：立即熔断，当日弹性配额回退 10 条 + 2 天冷静期（脚本自动处理） |
| GET 搜岗/爬 JD 命中 37 或 zpData 只有 seed/name/ts | 反爬伪装：冷却 15-25s 重试最多 3 次，不熔断 |
| code 9/31/32/36（任何接口） | 立即全停本轮，不重试绕过 |
| code:1 | 中性业务码，不算异常，不计风控 |
| code:0 | 唯一算成功的码 |

## 3. 打招呼环节

- `NEED_REPLENISH` + 退出码 4（A 档不足保底 20）→ 补货：
  ```
  ego-browser nodejs < <W>/ego_replenish.mjs
  ```
  扩大关键词 × 意向城市（按个人名单排序）× 翻 2 页；补完建队列走 AI 评分官打分（见 profiles.md 第 4 步），
  再重跑 `ego_greet_safe.mjs`。保底优先于弹性上限。
- `EGO_GREET_ROUND.md` 名单文件生成失败（如 roundCap 初始化顺序问题）：**不阻断发送**，照常执行，
  汇报注明该 bug 待修（脚本改动需本人批准，不要现场热修）。
- attempted 中出现「该职位已不存在」（code:1）：该岗已拉黑死岗，不计风险。

## 4. 送达对账

- 页面会话未覆盖的历史记录 ≠ 未送达，按约定不补发，留档即可。
- `ego_greet_pending.json` 的 `history` 字段仅留档，**禁止拿 history 的 JID 补发**。
- 补发用 `<W>/resend_one.mjs`（把其中 JID 改成 pending 里的 encryptJobId），量小、节奏 ≥5s，
  遇风控码立即停，只有 code:0 算成功。

## 5. 打分写回（merge）

- merge ABORT「主文件缺 jid」→ 新 JD 行还没种入主文件。按历史流程补跑 `_seed_new_rows.py`
  种入占位行（四件套校验照走），再重跑 `ego_score_v3_merge.py --dry-run && --apply`。
- 写回前后保护区指纹（`<W>/V3_PROTECTED_BASELINE.json`）必须 MATCH，
  不符立即 ABORT——这是硬校验，脚本自带，不要绕过。
- 严禁运行 score_by_jd.py / ego_score_merge.py / score_fde_jobs.py（v2 旧脚本，
  ego_v3_guard.py 锁死 exit 3；运行会全量重写打分文件、抹掉人工裁决）。
- sync_job_pool 提示覆盖 <99%：年限墙岗有意不入队的预期结果，post-preflight 复核
  JD/分数覆盖 100% 即可，不是错误。

## 6. 打分纪律（agent 执行打分时）

- 必须先读 `<W>/AGENT_SCORER_SPEC.md` 与简历主档 `<RESUME>`
  （SPEC 铁律：未读简历不得输出任何评分行）。
- 三选一与状态硬绑定：【直接投】→ reviewed；【存疑】→ needs_user（v3_merge 自动落拦截词）；
  【别投】→ pass 行。不要手动标 review 状态、不要自造枚举外的值（如 user_rejected / user_pick）。
- 汇报里说「存疑清单等拍板」的前提：这些行确实是 needs_user 且被闸拦住。

## 7. 超时 / 中断

爬岗或保活中途超时、断网、被接管：已抓岗位与 JD 都已立即落盘不丢数据；汇报注明中断点，
不要强行重跑整轮。任务空间控制权在用户手上导致脚本硬停时，不要强行 takeOver；
汇报提示用户归还控制权后手动跑一次。

## 8. preflight 语义

- 退出码 1（FAIL）：数据问题，中止本轮并报告，**不要硬跑**。
- 退出码 2（WARN）：可继续，汇报必须提示 WARN 内容。
- preflight 必须跑前跑后各一次（有发送的班次），两次都记录进汇报。
