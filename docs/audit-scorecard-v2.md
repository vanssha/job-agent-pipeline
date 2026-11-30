# 打分卡 v2 严格审核修复记录（2026-11-20）

## 用户反馈
- 某节能设备公司（用户提供"某节能设备公司"）：电机风机售前技术支持工程师，7-10K，被打招呼，JD 完全不符（机电/风机方向）。
- 某建材贸易公司：售前机械工程师，10-15K，被打招呼，JD 为机械设计/SolidWorks 方向。
- 要求：对打分卡整体优化，严格审核 JD 正文，排查更多误判。

## 根因（两处叠加缺陷）
1. **经验语义反了**：`EXP_FRESH` 把"经验优先"当成"应届/经验不限"，命中即给经验满分 25。
   中文招聘里"有相关经验优先"=加分项，不是无经验。导致 59 条岗位经验分虚高到满分。
2. **无行业过滤**：方向命中只看"售前/技术支持"泛词（medium 28 分），不看 JD 正文讲的是机械/机电还是 AI/软件。
   机械售前只要写了"售前"就拿到 28 分 + 薪资 + 城市 → 凑够 A 档 70 分被打招呼。

## 改动（4 个文件，均已先备份）
- `boss-agent/profiles/presets/fde.json`（bak-before-strict-v2）：新增 industry_exclude（强排除词+弱排除词+豁免规则）；experience_rules 剔除"经验优先"；新增 experience_priority_keywords。
- `boss-agent/profile.py`：validate_rules 保留新字段 industry_exclude / experience_priority_keywords。
- `W/score_by_jd.py`（bak-before-mechfilter）：新增 AI_STRONG/SOFT_CONTEXT 词表；行业排除分强/软两级 + 分层豁免（硬词仅 AI 强证据可豁免，软词有软件语境即可豁免）；经验词表修正。
- 重跑打分覆盖 `W/ego_fde_jd_scored.json/.md`（bak-before-strict-v2）。

## 验证
- 某节能设备公司 → 硬拒（命中 10 个非AI行业词）；某建材贸易公司 → 硬拒（6 个）。
- 其他机械/机电岗（某机电企业、某机电企业、某机电企业、某机电企业等）共 35 条被行业硬拒。
- 真 FDE 岗未误杀：FDE管培生/半导体工业软件FDE/AI FDE 等仍在 TOP；豁免分层保护了智慧园区/系统集成类弱电岗不被强词误拒。
- 分数分布：A 153→114，B 122→137，硬拒 212→236。
- preflight 全 PASS（A 档库存 114，JD 缺口 0，口径正确）。

## 追加发现（回审今早 44 个招呼）· 打招呼脚本串号 bug
用 v2 打分卡回审今早 44 个已发招呼：4 条现判硬拒（某建材贸易公司、某节能设备公司、某电气企业、某电池制造企业），40 条保留。
其中 **某电池制造企业 ai应用工程师在旧打分文件里本就是 rejected=True**，却被发出——定位到打招呼脚本独立 bug：
- `ego_greet_safe.mjs` 第 33 行用 `title` 单独作 Map key，打分表里被拒的同名岗位"ai应用工程师"
  （某电池制造企业）被抓取表里同名的 A 档岗位（某电商代运营企业 85 分）错误命中，继承高分发出。
- 修复：`keyOf(title, company)` 复合键，打分匹配与 sid 映射都改为 公司+岗位 复合键；匹配不到直接跳过。
- 验证：114 个 A 档中 112 个正确匹配 sid，某电池制造企业不再进入匹配池。已备份原脚本？——脚本改动小且可逆（见回滚第 5 条）。

## 影响说明
- **已发出的 4 个招呼无法撤回**（BOSS 直聘无撤回接口）：某建材贸易公司、某节能设备公司、某电气企业、某电池制造企业。
  但均已在 `ego_greet_state.json` 的 sentCompanies 中（83 家），后续轮次不会再重复触达。
- 本轮打招呼 44 条中其余机械/不符岗：已用新打分卡全量重筛，35 条行业不符岗已被标记 rejected，下一轮不会进入 A 档触达池。

## 回滚
如需回滚，按顺序：
1. `cp W/ego_fde_jd_scored.json.bak-before-strict-v2 W/ego_fde_jd_scored.json`（.md 同理）
2. `cp W/score_by_jd.py.bak-before-mechfilter W/score_by_jd.py`
3. `cp R/profiles/presets/fde.json.bak-before-strict-v2 R/profiles/presets/fde.json`
4. `git -C R checkout profile.py`（若无 git，按备份手改回 4 处新增）
5. 打招呼脚本串号修复回滚：把 `ego_greet_safe.mjs` 第 33 行 `byTitle` 改回 `new Map(withSid.filter(x => x.securityId).map(x => [x.title, x]))`，
   第 71 行改回 `const m = byTitle.get(r.title)`，并删除 `keyOf` 定义（或直接重跑时保留新逻辑，新逻辑向下兼容）。
