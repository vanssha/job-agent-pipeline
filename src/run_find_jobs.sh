# [已脱敏演示版] 路径/标识/平台参数已替换为占位符，本文件不可直接运行 —— 完整上下文见 README 与 docs/
#!/usr/bin/env bash
# ego-boss 找岗标准流程（先打招呼再找岗：早上HR在线率高，先把昨天攒的A档库存打出去，新岗位慢慢找来补库存）
# 用法: bash run_find_jobs.sh   # 关键词写死在 ego_search_with_jd.mjs 顶部 KWS，可用 EGO_KWS 环境变量覆盖
set -e
W="<WORKDIR>/WorkBuddy/2026-11-19-00-11-46/egolite-setup"
EXE="/c/Users/user/.local/share/ego/active_version_dir/ego-browser.exe"
R="<WORKDIR>/WorkBuddy/2026-10-09-11-58-07/boss-agent"

echo "[0/5] preflight 自检（纯本地，校验打分文件口径/JD完整性）..."
cd "$W"
# ★ 2026-11-23 全系统体检修复（P0）：原版在 set -e 下直接跑 `python preflight_check.py`，
#   exit 1/2 会让脚本立刻静默退出，PF_RC=$? 和 WARN/FAIL 分支永远走不到 ——
#   与 automation prompt「1=FAIL 中止 / 2=WARN 继续但汇报」的约定直接矛盾。
#   这里临时关闭 errexit，显式捕获退出码后再恢复。
set +e
python preflight_check.py
PF_RC=$?
set -e
if [ "$PF_RC" -eq 1 ]; then
  echo "  !! preflight FAIL，中止本轮（防止读错文件/用旧货）"; exit 1
elif [ "$PF_RC" -eq 2 ]; then
  echo "  → preflight 有 WARN，继续但汇报需提示"
elif [ "$PF_RC" -ne 0 ]; then
  echo "  !! preflight 异常退出码 $PF_RC，按 FAIL 中止"; exit 1
fi

echo "[1/5] 打招呼优先（用现有严格JD打分的A档库存，弹性配额）..."
set +e
"$EXE" nodejs < "$W/ego_greet_safe.mjs"
GREET_RC=$?
set -e
# ★ 2026-11-23 全系统体检修复（P0）：exit 6 = 登录态失效，必须整轮立即中止。
#   旧版只处理 4 / 其他非0，6 会落进「打招呼异常退出码」后继续跑验证/搜岗/打分/入库，
#   正是今早「登录已挂还空转一整轮」的复刻路径。
if [ "$GREET_RC" -eq 6 ]; then
  echo "  !! 登录态失效（exit 6）：本轮立即中止，后续步骤一律不执行"
  echo "  !! 请打开 ego 的「FDE 找岗」任务空间扫码重登，登录后删除 $W/ego_login_alert.json"
  exit 6
elif [ "$GREET_RC" -eq 4 ]; then
  echo "  → A档不足保底20条，触发自动补货（扩大关键词/城市/翻页抓取 + 爬JD + 建待评队列）"
  # 补货脚本自身带统一登录哨兵（login_guard.mjs），exit 6 时 set -e 会让本脚本直接退出，
  # 与「登录失效即停」的期望一致；其他非零退出码同样不再继续，避免用空数据重跑打招呼。
  "$EXE" nodejs < "$W/ego_replenish.mjs"
  echo "  → 补货完成，重新打招呼"
  set +e
  "$EXE" nodejs < "$W/ego_greet_safe.mjs"
  GREET2_RC=$?
  set -e
  if [ "$GREET2_RC" -eq 6 ]; then
    echo "  !! 二次打招呼登录态失效，中止本轮"; exit 6
  elif [ "$GREET2_RC" -ne 0 ]; then
    echo "  仍未达保底或触发熔断，剩余留下一轮"
  fi
elif [ "$GREET_RC" -ne 0 ]; then
  echo "  打招呼异常退出码 $GREET_RC，请检查日志"
fi

echo "[2/5] 打招呼落地验证 ..."
# ★ 2026-11-23 全系统体检修复（P1）：原版 `... | head -5` 的管道退出码取 head(0)，
#   会吞掉 verify_delivered.mjs 的 exit 6（登录失效），主流程毫无察觉继续往后跑。
#   改成先落临时文件、显式捕获真实退出码。
VD_OUT="$W/.verify_delivered_out.tmp"
set +e
"$EXE" nodejs < "$W/verify_delivered.mjs" > "$VD_OUT" 2>&1
VD_RC=$?
set -e
# head 只用于展示；输出文件万一没生成（脚本启动即崩）也不能在 set -e 下掩盖真实 VD_RC
if [ -f "$VD_OUT" ]; then head -5 "$VD_OUT"; fi
if [ "$VD_RC" -eq 6 ]; then
  echo "  !! 落地验证阶段登录态失效，中止本轮（delivered/pending 未被覆写，无假缺口）"
  exit 6
elif [ "$VD_RC" -ne 0 ]; then
  echo "  !! 落地验证异常退出码 $VD_RC，请检查日志（不阻断后续本地步骤）"
fi

echo "[3/5] 搜岗位 + 顺手爬JD + 落盘入库（合并一步，补库存）..."
# 搜岗脚本自身带统一登录哨兵；exit 6 时 set -e 直接终止本轮并透传退出码 6。
"$EXE" nodejs < "$W/ego_search_with_jd.mjs"   # 关键词写死在脚本顶部 KWS 常量

echo "[4/5] 建待评分队列（打分判定归 WorkBuddy AI 评分官，本脚本不再出分）..."
cd "$R" && python "$W/ego_score_build_queue.py"
echo "  → 待评岗位已写入 ego_score_queue.json；请运行 WorkBuddy 的 AI 评分官定时任务完成读 JD 判定与安全写回。"

echo "[5/5] 入库 + 同步岗位池 ..."
cd "$R" && python "$W/ego_import_fde.py" && python "$W/ego_import_jd.py" && python "$W/sync_job_pool.py"

echo "完成（机械层）。新岗待评明细见 $W/ego_score_queue.json；分数由 AI 评分官写回 $W/ego_fde_jd_scored.json 后供下一轮优先触达。"
