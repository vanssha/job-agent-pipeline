# [已脱敏演示版] 路径/标识/平台参数已替换为占位符，本文件不可直接运行 —— 完整上下文见 README 与 docs/
# -*- coding: utf-8 -*-
"""严格按 JD 正文打分的评分器（取代旧的只按标题打分）。

核心差异：
  1. 方向匹配必须在 JD 正文里找到职责证据，标题命中只作辅助；只有标题命中而 JD 无证据 → 降一档（反标题党）。
  2. 经验门槛从 JD 的"任职要求"段解析，不再依赖列表标签。
  3. AI 技术栈加成从 JD 正文抽真实技术词。
  4. 每条输出证据片段，可逐条审计"为什么是这个分"。

规则仍读 boss-agent/profiles/presets/fde.json，经 profile.validate_rules 校验，
维度上限与档位线与旧评分卡一致（方向40+经验25+薪资20+城市15+加分5，A≥70/B≥45）。

2026-11-20 v3（在 v2 之上叠加，不回退 v2）：
  A. 经验门槛：1年以上/2年以上（含空格与"及以上"变体）→硬拒；同子句有
     应届/在校/实习/可放宽，或门槛后紧跟"优先"（加分项）→豁免。
  B. C端门店岗：命中面向顾客/到店/驻店/门店等信号且无 B端业务信号、
     无 AI 强证据→硬拒。ai_exempt 故意不含裸"FDE"，防止"FDE认证体系"式
     门店导购岗自我豁免。
v3 新配置键 validate_rules 不认识会被丢弃，因此 main() 另外读原始 cfg 传入 score_one。
"""
import json, os, re, sys

AGENT = r"<WORKDIR>/WorkBuddy/2026-10-09-11-58-07/boss-agent"
W = r"<WORKDIR>/WorkBuddy/2026-11-19-00-11-46/egolite-setup"

# ★ v3 护栏（2026-11-25）：本脚本属 v2 时代产物，v3 时期运行会破坏 v3 打分与保护区
import ego_v3_guard  # noqa: E402
ego_v3_guard.enforce("score_by_jd.py")  # score_by_jd.py（旧关键词打分器·全量重写打分文件）

sys.path.insert(0, AGENT)
import profile as profile_mod

JD_FILE = W + "/ego_fde_jd.json"
OUT_MD = W + "/ego_fde_jd_scored.md"
OUT_JSON = W + "/ego_fde_jd_scored.json"

# 方向证据：JD 正文里必须出现的职责动词/名词（强/中/弱），比标题宽但要求正文命中
DIRECTION_EVIDENCE = {
    "strong": ["前沿部署", "前线部署", "FDE", "业务落地", "交付实施", "驻场", "客户现场", "解决方案落地", "AI应用落地", "部署工程师"],
    "medium": ["售前", "解决方案", "技术顾问", "交付工程师", "客户成功", "技术支持", "需求对接"],
    "weak": ["实施工程师", "项目实施", "技术实施", "系统集成"],
}
# 标题命中但正文无证据时的降档映射
DEMOTE = {"strong": "medium", "medium": "weak", "weak": "none"}
TIER_SCORE_KEY = {"strong": 40, "medium": 28, "weak": 16}

# 经验：从 JD 抽，正则覆盖各种破折号/空格变体（– — - ~ 至）+ "年以上"
# 2026-11-20 v2修正：去掉"经验优先/不要求"这类加分/模糊词——它们不是"应届/经验不限"，
#   原逻辑把 "有相关项目落地经验优先" 当成 fresh 给满分25，是本次机械岗误判的主因之一。
EXP_FRESH = ["应届", "在校生", "在校", "经验不限", "不限经验", "1年以内", "1年以下", "实习", "无经验", "0-1年"]
EXP_PRIORITY = ["经验优先", "优先录取", "条件优秀可放宽"]  # 只是加分项，不能当应届
EXP_REJECT = ["5年以上", "5年及以上", "5 年以上", "3年以上", "3年及以上", "3 年以上", "4年以上"]
# 数字区间：匹配 "2–4 年" / "1-3年" / "3 年以上" / "2年以上"
YEAR_PAT = re.compile(r"(\d+)\s*(?:[-–—~至]\s*(\d+)\s*)?年\s*(?:以上|及以上)?")

# 2026-11-20 v2: AI/软件强证据词——命中则视为真·FDE/AI岗，可豁免行业硬排除
AI_STRONG = ["大模型", "LLM", "Agent", "智能体", "RAG", "AIGC", "人工智能", "AI应用",
             "FDE", "前沿部署", "前线部署", "前沿交付", "解决方案落地", "AI解决方案",
             "大模型应用", "算法", "机器学习", "深度学习", "数字化转型", "SaaS", "POC"]
# 软件/IT 交付语境词（辅助豁免，避免误杀软件售前）
SOFT_CONTEXT = ["软件", "SaaS", "云平台", "数据中台", "系统实施", "ERP", "MES", "CRM", "代码", "开发", "API", "算法模型"]


def salary_max_k(text):
    text = str(text or "")
    ranges = re.findall(r"(\d+(?:\.\d+)?)\s*[-~至]\s*(\d+(?:\.\d+)?)\s*[Kk千]", text)
    if ranges:
        return max(float(b) for _, b in ranges)
    singles = re.findall(r"(\d+(?:\.\d+)?)\s*[Kk千]", text)
    if singles:
        return max(float(x) for x in singles)
    m = re.search(r"(\d+)\s*[-~至]\s*(\d+)\s*元[/／]天", text)
    if m:
        return round(float(m.group(2)) * 21.75 / 1000)
    return None


def jd_sections(jd):
    """把 JD 切成 职责段 / 要求段，便于分区域取证。"""
    jd = jd or ""
    m = re.search(r"(岗位职责|职位描述|工作内容|工作职责)", jd)
    duties = jd[m.start():] if m else jd
    m2 = re.search(r"(任职要求|岗位要求|职位要求|任职资格|应聘要求)", jd)
    reqs = jd[m2.start():] if m2 else ""
    return duties, reqs


def evidence_hits(text, keywords, limit=3):
    """返回 (命中数, 证据片段列表)。"""
    hits = []
    for k in keywords:
        i = text.find(k)
        if i >= 0:
            hits.append((k, text[max(0, i-20):i+40].replace("\n", " ")))
            if len(hits) >= limit:
                break
    return len(hits), hits


# ---------------- 2026-11-20 v3 新增规则 ----------------
CLAUSE_SEPS = "。；;\n"


def build_floor_pattern(cfg):
    """从配置里的 1/2 年以上写法生成正则；空格变体统一按 \\s* 处理。"""
    pats = (cfg.get("experience_floor") or {}).get("patterns") or []
    alts = [re.escape(str(p)).replace(r"\ ", r"\s*") for p in pats if p]
    return re.compile("(?:" + "|".join(alts) + ")") if alts else None


def clause_at(text, idx):
    """取 idx 所在的子句（按句号/分号/换行切），用于判断豁免词是否属于同一条要求。"""
    start = max([text.rfind(sep, 0, idx) for sep in CLAUSE_SEPS]) + 1
    ends = [e for e in (text.find(sep, idx) for sep in CLAUSE_SEPS) if e >= 0]
    return text[start:min(ends) if ends else len(text)]


def v3_exp_floor_hit(reqs, cfg, floor_pat):
    """返回命中的 1/2 年以上门槛片段；被应届/优先豁免则返回 None。"""
    ef = cfg.get("experience_floor") or {}
    if ef.get("enabled") is False or floor_pat is None:
        return None
    fresh = ef.get("fresh_exempt") or []
    bonus = ef.get("bonus_suffix") or ["优先"]
    for m in floor_pat.finditer(reqs):
        clause = clause_at(reqs, m.start())
        if any(k in clause for k in fresh):
            continue  # "优秀应届生可放宽" / "在校可" / "实习经验亦可"
        tail = reqs[m.end():m.end() + 12]
        if any(re.match(r"^[\s，,、）)]{0,4}" + re.escape(b), tail) for b in bonus):
            continue  # "1年以上优先" 是加分项，不是门槛
        return m.group(0)
    return None


def v3_consumer_hit(full_text, cfg):
    """C端门店岗检测：有C端信号且无B端业务信号、无AI强证据 → 返回证据。"""
    ce = cfg.get("consumer_exclude") or {}
    if ce.get("enabled") is False:
        return None
    kws = ce.get("keywords") or []
    n, ev = evidence_hits(full_text, kws, limit=len(kws) if kws else 3)
    if n < int(ce.get("min_hits", 1) or 1):
        return None
    bn, _ = evidence_hits(full_text, ce.get("business_exempt") or [], 2)
    an, _ = evidence_hits(full_text, ce.get("ai_exempt") or AI_STRONG, 2)
    if bn or an:
        return None  # 真·FDE / 企业业务岗豁免
    return n, ev


def score_one(rules, row, cfg=None):
    jd = row.get("postDescription") or ""
    title = row.get("title") or ""
    salary = row.get("salary") or ""
    city = row.get("city") or row.get("address") or ""
    duties, reqs = jd_sections(jd)

    # ---- 方向：JD 正文取证；标题命中但正文无证据 → 降档 ----
    tier_hit = None
    tier_ev = []
    for tier in ("strong", "medium", "weak"):
        n, ev = evidence_hits(duties + " " + reqs, DIRECTION_EVIDENCE[tier])
        if n:
            tier_hit, tier_ev = tier, ev
            break
    title_tier = None
    for tier in ("strong", "medium", "weak"):
        if any(k.lower() in title.lower() for k in DIRECTION_EVIDENCE[tier]):
            title_tier = tier
            break
    if tier_hit is None and title_tier is None:
        return {"rejected": True, "reason": "JD正文与标题均无方向证据"}
    if tier_hit is None and title_tier:
        tier_hit = DEMOTE[title_tier]  # 标题党降档
        tier_ev = [("标题命中但JD无证据", title)]

    # ---- 2026-11-20 v2: 行业硬排除（机械/机电/硬件/建筑等非 FDE 方向）----
    # 逻辑：JD 正文命中 >= min_hits 个强行业词，且无 AI/软件强证据 → 硬拒。
    # 真·AI/FDE 岗（如"制造业FDE方向"）因含 AI_STRONG 词被豁免，不误杀。
    ie = rules.get("industry_exclude") or {}
    ie_kws = ie.get("keywords") or []
    ie_min = int(ie.get("min_hits", 1) or 1)
    ie_override = bool(ie.get("override_strong", False))
    soft_kws = ie.get("soft_exclude") or []
    soft_min = int(ie.get("soft_min_hits", 2) or 2)
    full_text = jd + " " + title
    ind_n, ind_ev = evidence_hits(full_text, ie_kws, limit=len(ie_kws) if ie_kws else 3)
    soft_ind_n, soft_ind_ev = evidence_hits(full_text, soft_kws, limit=len(soft_kws) if soft_kws else 3)
    ai_n, ai_ev = evidence_hits(full_text, AI_STRONG, 2)
    soft_n, soft_ev = evidence_hits(full_text, SOFT_CONTEXT, 2)
    # 豁免分层：硬排除词（机械/SolidWorks/风机…）只有 AI 强证据能豁免；
    #          软排除词（PLC/电气/施工图…）有 AI 强证据或 >=2 个软件/系统语境词即可豁免，
    #          避免误杀智慧园区/系统集成/软件交付类 FDE 岗。
    hard_exclude = ind_n >= ie_min and not (ai_n and not ie_override)
    soft_exclude = soft_ind_n >= soft_min and not (ai_n or soft_n >= 2)
    if hard_exclude or soft_exclude:
        all_ev = (ind_ev if hard_exclude else soft_ind_ev)[:3]
        tag = "非AI行业词" if hard_exclude else "弱行业词多命中"
        cnt = ind_n if hard_exclude else soft_ind_n
        return {"rejected": True, "reason": f"行业不符:命中{cnt}个{tag}[{','.join(k for k,_ in all_ev)}]",
                "evidence": {"行业": all_ev}}

    # ---- 2026-11-20 v3: C端门店/导购岗硬拒（伪 FDE）----
    # 只看"现场部署"字样会把"面向到店顾客做机器人演示"误判成 FDE。
    # 有企业客户/业务流程等 B 端信号，或有 AI 强证据 → 视为真 FDE 豁免。
    consumer = v3_consumer_hit(full_text, cfg or {})
    if consumer:
        cn, cev = consumer
        return {"rejected": True,
                "reason": f"面向C端门店岗:命中{cn}个C端信号[{','.join(k for k,_ in cev[:4])}]且无B端/AI证据",
                "evidence": {"C端": cev[:4]}}

    effective = tier_hit
    s_dir = next((t["score"] for t in rules["direction_rules"] if t.get("tier") == effective), rules["direction_default"])

    # ---- 经验：从 JD 要求段抽，硬拒优先（正则覆盖破折号变体）----
    exp_text = reqs or jd
    floor_pat = build_floor_pattern(cfg or {})
    reject_hit, reject_ev = evidence_hits(exp_text, EXP_REJECT, 1)
    fresh_hit, fresh_ev = evidence_hits(exp_text, EXP_FRESH, 1)
    year_matches = [(m.group(0), int(m.group(1)), int(m.group(2)) if m.group(2) else None)
                    for m in YEAR_PAT.finditer(exp_text)]
    # 取所有出现年限里的最小值作为"最低门槛"（最宽松的那条也不能超过应届能接受的线）
    min_years = min((y[1] for y in year_matches), default=None)

    if reject_hit:
        return {"rejected": True, "reason": "JD经验门槛: " + reject_ev[0][0],
                "evidence": {"经验": reject_ev[0][1]}}
    if min_years is not None and min_years >= 3:
        snippet = next((y[0] for y in year_matches if y[1] >= 3), "")
        return {"rejected": True, "reason": f"JD要求最低{min_years}年经验",
                "evidence": {"经验": snippet}}

    # ---- 2026-11-20 v3: 1/2 年以上经验门槛硬拒 ----
    # 在读 2027 届够不着；子句级豁免保证"应届可放宽"/"1年以上优先"不被误杀。
    v3_exp = v3_exp_floor_hit(exp_text, cfg or {}, floor_pat)
    if v3_exp:
        return {"rejected": True, "reason": "JD经验门槛1-2年: " + v3_exp,
                "evidence": {"经验": clause_at(exp_text, exp_text.find(v3_exp))}}

    if fresh_hit:
        s_exp = next((e["score"] for e in rules["experience_rules"]
                      if any(k in e["keywords"] for k in [fresh_ev[0][0]])), 25)
        exp_ev = fresh_ev[0]
    elif min_years is not None and min_years <= 2:
        s_exp = next((e["score"] for e in rules["experience_rules"]
                      if any(k in e["keywords"] for k in ["1-3年"])), 10)
        exp_ev = (next((y[0] for y in year_matches if y[1] <= 2), "2年"), "")
    else:
        s_exp = rules["exp_default"] / 2
        exp_ev = ("JD未明确经验", "")

    # ---- 薪资 ----
    smax = salary_max_k(salary)
    s_sal = rules["salary_null_score"]
    if smax is not None:
        s_sal = rules["salary_floor"]
        for pair in rules["salary_tiers"]:
            if smax >= pair[0]:
                s_sal = pair[1]
                break

    # ---- 城市 ----
    s_city = rules["city_default"]
    city_ev = ""
    for k, v in rules["city_rules"].items():
        if k in city:
            s_city, city_ev = v, k
            break

    # ---- AI 加成：JD 正文抽技术词 ----
    bonus, bonus_ev = 0, []
    for br in rules["bonus_rules"]:
        n, ev = evidence_hits(jd, br["keywords"], 1)
        if n:
            bonus += br["bonus"]
            bonus_ev.append((ev[0][0], ev[0][1]))

    total = min(100, s_dir + s_exp + s_sal + s_city + bonus)  # 钳制到 100
    a, b = rules["grade_lines"]["A"], rules["grade_lines"]["B"]
    grade = "A" if total >= a else ("B" if total >= b else "C")
    return {
        "total": total, "grade": grade,
        "breakdown": {"方向": s_dir, "经验": s_exp, "薪资": s_sal, "城市": s_city, "加分": bonus},
        "evidence": {
            "方向": {"tier": effective, "title_tier": title_tier, "hits": tier_ev},
            "经验": {"hit": exp_ev[0], "snippet": exp_ev[1]},
            "城市": city_ev,
            "加分": bonus_ev,
        },
    }


def _load_old_row_count(path):
    """读已有打分文件的行数作为防呆基线；文件不存在/损坏时返回 0。"""
    try:
        with open(path, encoding="utf-8") as f:
            d = json.load(f)
        return len(d.get("rows", []) or [])
    except Exception:
        return 0


def main():
    cfg_path = AGENT + "/profiles/presets/fde.json"
    cfg_raw = json.load(open(cfg_path, encoding="utf-8"))
    raw, warns = profile_mod.validate_rules(cfg_raw)

    # ---- 2026-11-24 防呆：空/异常 JD 绝不覆写已有打分数据 ----
    # 上游搜岗脚本读文件失败时会把 JD_FILE 全量覆写成 {}，旧版 main() 照常
    # 算出 0 行并直接覆写 scored.json/.md，1586 条 JD 与打分表一次性丢失且不可逆。
    try:
        jds = json.load(open(JD_FILE, encoding="utf-8"))
    except Exception as e:
        print(f"ABORT: 读取 {JD_FILE} 失败: {e}", file=sys.stderr)
        print("拒绝写盘，已有打分数据保持不变。", file=sys.stderr)
        sys.exit(3)
    if not isinstance(jds, dict) or len(jds) == 0:
        print(f"ABORT: {JD_FILE} 为空或格式异常，拒绝覆写打分文件（已有数据保留）。", file=sys.stderr)
        sys.exit(3)
    old_n = _load_old_row_count(OUT_JSON)
    if old_n and len(jds) < old_n * 0.5 and os.environ.get("FORCE_SCORE") != "1":
        print(f"ABORT: JD 条数 {len(jds)} 相对已有打分 {old_n} 骤降过半，疑似上游数据被截断；"
              f"拒绝覆写。确需强制写盘请设 FORCE_SCORE=1。", file=sys.stderr)
        sys.exit(3)
    # ---- 防呆结束 ----
    rows = []
    for jid, v in jds.items():
        sc = score_one(raw, v, cfg_raw)
        rows.append({**v, "jid": jid, "score": sc})

    live = [r for r in rows if not r["score"].get("rejected")]
    rejected = [r for r in rows if r["score"].get("rejected")]
    live.sort(key=lambda x: (-x["score"]["total"], -len(x["postDescription"])))
    from collections import Counter
    gc = Counter(r["score"]["grade"] for r in live)
    print(f"JD 严格打分: {len(rows)} 条 = A {gc['A']} / B {gc['B']} / C {gc['C']} / 硬拒 {len(rejected)}")
    # 2026-11-23 修复：A 档原始数是虚数（同公司多岗 + 已打公司仍计入），
    # 汇报「去重后可打数」才反映真实可触达库存（与 ego_greet_safe.mjs 的选号口径一致）。
    try:
        state_path = W + "/ego_greet_state.json"
        state = json.load(open(state_path, encoding="utf-8")) if os.path.exists(state_path) else {}
        sent_companies = set(state.get("sentCompanies", []) or [])
        sid_path = W + "/ego_boss_fde_with_sid.json"
        sid_rows = json.load(open(sid_path, encoding="utf-8")) if os.path.exists(sid_path) else []
        sid_by_title = {}
        for x in sid_rows:
            k = ((x.get("title") or "").strip(), (x.get("company") or "").strip())
            if x.get("securityId"):
                sid_by_title.setdefault(k, x)
        # 打招呼脚本口径：A档按分数降序，同公司只取一个，且公司未在已打列表
        seen_c, avail = set(), []
        n_nosid = n_sent = n_dup = 0
        for r in sorted([x for x in live if x["score"].get("grade") == "A"],
                        key=lambda x: -x["score"]["total"]):
            k = ((r.get("title") or "").strip(), (r.get("company") or "").strip())
            comp = (r.get("company") or "").strip()
            if k not in sid_by_title:      # 抓取表里无对应 sid，打招呼会跳过
                n_nosid += 1
                continue
            if comp in sent_companies:
                n_sent += 1
                continue
            if comp in seen_c:            # 同公司只取一个
                n_dup += 1
                continue
            seen_c.add(comp)
            avail.append(r)
        # 2026-11-23 更正：旧标签把「属于已打公司的 55 条」误写成「同公司重复」，四个数分开列。
        print(f"★ A 档真实可打: {len(avail)} 条（原始 A {gc['A']} → 无sid {n_nosid} "
              f"/ 已打公司 {n_sent} / 同公司重复 {n_dup}；已打公司共 {len(sent_companies)} 家）")
    except Exception as e:
        print("  (可打数统计跳过:", str(e)[:80], ")")
    print("规则: 方向必须有JD正文证据(否则标题党降档) + 经验3年以上硬拒")
    print("      v3新增: 1/2年以上经验硬拒(应届/可放宽/优先豁免) + C端门店岗硬拒(企业客户/业务流程/AI强证据豁免)")
    v3_exp_n = sum(1 for r in rejected if str(r["score"].get("reason", "")).startswith("JD经验门槛1-2年"))
    v3_con_n = sum(1 for r in rejected if str(r["score"].get("reason", "")).startswith("面向C端门店岗"))
    print(f"      v3 本轮拒例: 经验门槛 {v3_exp_n} 条 / C端门店岗 {v3_con_n} 条")
    print("\n=== TOP 15 (JD 严格打分) ===")
    for r in live[:15]:
        s = r["score"]
        bd = s["breakdown"]
        ev = s["evidence"]["方向"]
        print(f"  {s['total']:>5.1f} {s['grade']} | 方{bd['方向']:>4}({ev['tier']}) 经{bd['经验']:>4} 薪{bd['薪资']:>4} 城{bd['城市']:>4} +{bd['加分']:>3} | {r['title'][:28]}")
    if rejected:
        print("\n=== 硬拒 ===")
        for r in rejected[:10]:
            print(f"  {r['title'][:34]:<36} {r['score']['reason']}")

    # 2026-11-24：先写 .tmp，两处内容都生成成功后再原子替换，避免写一半崩溃留下半截文件
    payload = {"profile": "fde-strict-by-jd-v3", "rules": raw,
               "v3_rules": {"experience_floor": cfg_raw.get("experience_floor") or {},
                            "consumer_exclude": cfg_raw.get("consumer_exclude") or {}},
               "rows": rows}
    json_tmp = OUT_JSON + ".tmp"
    with open(json_tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=1)
    lines = ["| 分数 | 档 | 岗位 | 公司 | 薪资 | 方向依据 | 经验依据 | 加分依据 |",
             "|---|---|---|---|---|---|---|---|"]
    for r in live:
        s = r["score"]; e = s["evidence"]
        de = "; ".join(f"{k}:{v[:24]}" for k, v in e["方向"]["hits"][:2])
        ee = f"{e['经验']['hit']}: {e['经验']['snippet'][:40]}"
        be = "; ".join(k for k, _ in e["加分"])
        lines.append(f"| {s['total']:.0f} | {s['grade']} | {r['title']} | {r['company']} | {r['salary']} | {de} | {ee} | {be} |")
    for r in rejected:
        lines.append(f"| - | R | {r['title']} | {r['company']} | {r['salary']} | {r['score']['reason']} | - | - |")
    md_tmp = OUT_MD + ".tmp"
    with open(md_tmp, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    # 两处 .tmp 均已完整落盘，才替换正式文件（os.replace 原子）
    os.replace(json_tmp, OUT_JSON)
    os.replace(md_tmp, OUT_MD)
    print("\n明细:", OUT_MD, "/", OUT_JSON)


if __name__ == "__main__":
    main()
