# [已脱敏演示版] 提取自第1代 boss-agent rag.py 的双路 RRF 融合核心 —— 完整实现与上下文见原项目
# 双路检索融合：字面路(2-gram Jaccard) + 语义路(BGE句向量) -> RRF(k=60) 按排名合并
# 向量路失效时自动退化为纯字面路(strategy 字段标注)。
def hybrid_retrieve(query: str, top_k: int = 3) -> list[dict]:
    """双路混合检索：RRF 融合 lexical 与 vector 排名。

    返回 [{source, text, score, routes, lexical_score, vector_score}]。
    score 是 RRF 分（仅用于排序，不是相似度）；routes 标注命中来源路。
    """
    pool: dict[str, dict] = {}
    widths = max(6, top_k * 2)

    routes: dict[str, list[dict]] = {
        "lexical": retrieve(query, top_k=widths),
        "vector": [],
    }
    try:
        # 延迟导入：vector_rag 内部会反向 import rag 取切段，避免循环导入
        import vector_rag
        routes["vector"] = vector_rag.retrieve(query, top_k=widths)
    except Exception:
        routes["vector"] = []

    for name, hits in routes.items():
        for rank, h in enumerate(hits, 1):
            src = h["source"]
            entry = pool.setdefault(src, {
                "source": src, "text": h["text"], "score": 0.0,
                "routes": [], "lexical_score": None, "vector_score": None,
            })
            entry["score"] += 1.0 / (RRF_K + rank)
            entry["routes"].append(name)
            entry[f"{name}_score"] = h.get("score")

    merged = sorted(pool.values(), key=lambda x: -x["score"])[:top_k]
    for e in merged:
        e["score"] = round(e["score"], 6)
        e["route"] = "+".join(e["routes"])
    return merged


def engine_info() -> dict:
    """当前检索引擎状态（给报告/日志做可观测性，面试可展示）。"""
    try:
        import vector_rag
        vb = vector_rag.backend_info()
        vec_ok = vb.get("backend") != "none"
    except Exception:
        vb, vec_ok = {"backend": "unavailable"}, False
    return {
        "strategy": "hybrid-rrf" if vec_ok else "lexical-only",
        "rrf_k": RRF_K,
        "lexical": "char-2gram Jaccard + coverage",
        "vector": vb,
        "chunk_count": len(_chunks()),
    }


if __name__ == "__main__":
    from collections import Counter
    import json
    chunks = _chunks()
    print("索引文件:", dict(Counter(c["source"].split("#")[0] for c in chunks)))
    print("引擎:", json.dumps(engine_info(), ensure_ascii=False))
    for r in hybrid_retrieve("跟对方搭话的分寸怎么把握"):
        print(round(r["score"], 6), r["route"], r["source"], "|",
              r["text"][:50].replace("\n", " "))