#!/usr/bin/env python3
"""小输入 BGP 研究原型；不读取 MRT、数据库或网络，不推断物理故障。

接口版本 1。状态及捕获资格由调用者提供；缺状态行只视为 unknown。
命令行从 stdin 读取 {"operation":函数名,"arguments":{...}}，输出 JSON。
标准库限定。默认计算预算 2 秒，超过预算保留最后可行 UVM 结果。
"""

from __future__ import annotations

import json
import math
import sys
import time
from collections import Counter, defaultdict
from datetime import datetime
from fractions import Fraction
from statistics import median

MAX_CELLS = 20000
MAX_PATTERNS = 200
STATUSES = {"present", "absent", "unknown"}


def _number(value, name):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} 必须是有限数字")
    if not math.isfinite(value):
        raise ValueError(f"{name} 必须是有限数字")
    return value


def _ratio(value, name, upper_inclusive=True):
    value = _number(value, name)
    if value < 0 or value > 1 or (not upper_inclusive and value == 1):
        raise ValueError(f"{name} 不在允许范围")
    return Fraction(str(value))


def _names(values, name):
    result = list(values)
    if any(not isinstance(x, str) or not x for x in result):
        raise ValueError(f"{name} 必须为非空字符串列表")
    if len(set(result)) != len(result):
        raise ValueError(f"{name} 不允许重复")
    return result


def _asn(value):
    if type(value) is not int or not 0 < value <= 4294967295:
        raise ValueError("ASN 必须为 1..4294967295 的整数")
    return value


def _cohort(prefixes, peers):
    prefixes = _names(prefixes, "prefixes")
    peers = list(peers)
    ids = _names([p["peer_id"] for p in peers], "peer_id")
    peer_as = {p["peer_id"]: _asn(p["peer_asn"]) for p in peers}
    if len(ids) > 128 or len(prefixes) > 1000:
        raise ValueError("研究输入最多 1000 个前缀和 128 个端点")
    if len(prefixes) * len(ids) > MAX_CELLS:
        raise ValueError(f"研究输入最多 {MAX_CELLS} 个 prefix×peer 格")
    return prefixes, ids, peer_as


def _states(prefixes, ids, rows):
    allowed_p, allowed_e = set(prefixes), set(ids)
    result = {}
    path_atoms = 0
    for row in rows:
        key = (row["prefix"], row["peer_id"])
        if key[0] not in allowed_p or key[1] not in allowed_e:
            raise ValueError("状态行不属于声明的固定集合")
        if key in result:
            raise ValueError("重复状态键；不允许后写覆盖")
        if row.get("status") not in STATUSES:
            raise ValueError("状态必须为 present/absent/unknown")
        path = row.get("as_path")
        if path is not None:
            if not isinstance(path, list) or not path or len(path) > 256:
                raise ValueError("仅支持长度 1..256 的整数 AS_SEQUENCE 列表")
            for value in path:
                _asn(value)  # 字符串、AS_SET、confederation 不降格解释。
            path_atoms += len(path)
            if path_atoms > 200000:
                raise ValueError("状态路径总长度超过小输入上限")
        origin = row.get("origin_asn")
        if origin is not None:
            _asn(origin)
            if path is not None and path[-1] != origin:
                raise ValueError("简单 AS_SEQUENCE 末项与 origin_asn 不一致")
        if row["status"] != "present" and (path is not None or origin is not None):
            raise ValueError("非 present 状态不能携带当前路径；最后已知路径须另存")
        result[key] = dict(row)
    return result


def visibility_bounds(prefixes, peers, states, threshold=0.5):
    """固定端点等权；空端点集不可定义；缺行保留为 unknown。"""
    prefixes, ids, _ = _cohort(prefixes, peers)
    threshold_q = _ratio(threshold, "threshold")
    index = _states(prefixes, ids, states)
    rows, missing = [], []
    n = len(ids)
    for prefix in prefixes:
        counts = Counter()
        for peer_id in ids:
            key = (prefix, peer_id)
            if key not in index:
                missing.append([prefix, peer_id])
            counts[index.get(key, {}).get("status", "unknown")] += 1
        low = Fraction(counts["present"], n) if n else None
        high = Fraction(counts["present"] + counts["unknown"], n) if n else None
        classification = "unknown"
        if low is not None:
            if low >= threshold_q:
                classification = "visible"
            elif high < threshold_q:
                classification = "not_visible"
        rows.append({
            "prefix": prefix, "present": counts["present"],
            "absent": counts["absent"], "unknown": counts["unknown"],
            "lower": float(low) if low is not None else None,
            "upper": float(high) if high is not None else None,
            "classification": classification,
        })
    return {
        "status": "ok" if n else "undefined", "weighting": "endpoint_equal",
        "peer_count": n, "threshold": float(threshold_q), "prefix_results": rows,
        "visible_prefix_count": {
            "lower": sum(r["classification"] == "visible" for r in rows) if n else None,
            "upper": sum(r["classification"] != "not_visible" for r in rows) if n else None,
        },
        "missing_rows": missing, "unit": "exact_prefix_not_address_or_user",
    }


def _interval(row):
    if row is None or row.get("lower") is None or row.get("upper") is None:
        return None
    low = Fraction(str(_number(row["lower"], "lower")))
    high = Fraction(str(_number(row["upper"], "upper")))
    if low < 0 or high < low:
        raise ValueError("区间必须满足 0 <= lower <= upper")
    return low, high


def baseline_decision(current, history, threshold=0.99, min_samples=1):
    """历史上下界各取中位数；不丢弃未知历史，不自行证明时窗/口径可比。"""
    tq = _ratio(threshold, "threshold")
    if type(min_samples) is not int or min_samples < 1:
        raise ValueError("min_samples 必须是正整数")
    history = list(history)
    if len(history) > MAX_CELLS:
        raise ValueError("历史样本超出小输入上限")
    result = {"decision": "unknown", "reason": None, "baseline": None,
              "threshold": float(tq), "history_count": len(history)}
    intervals = [_interval(row) for row in history]
    current_interval = _interval(current)
    if len(history) < min_samples:
        result["reason"] = "insufficient_history"
    elif any(x is None for x in intervals):
        result["reason"] = "unknown_history"
    elif any(row.get("qualified") is not True for row in history):
        result["reason"] = "unqualified_history"
    else:
        low = median([x[0] for x in intervals])
        high = median([x[1] for x in intervals])
        result["baseline"] = {"lower": float(low), "upper": float(high)}
        if low <= 0:
            result["reason"] = "baseline_not_strictly_positive"
        elif current_interval is None:
            result["reason"] = "unknown_current"
        elif current.get("qualified") is not True:
            result["reason"] = "unqualified_current"
        elif current_interval[1] < tq * low:
            result.update(decision="drop", reason="current_upper_below_baseline_lower_threshold")
        elif current_interval[0] >= tq * high:
            result.update(decision="not_drop", reason="current_lower_at_or_above_baseline_upper_threshold")
        else:
            result["reason"] = "overlapping_identification_bounds"
    return result


class _LimitReached(Exception):
    pass


def uvm_gda(prefixes, peers, matrix, min_height=1, min_width=1,
            min_size=1, min_density=0.8, max_steps=1000, timeout_seconds=2.0):
    """小矩阵 GDA 改编；严格增密度删除，保留最后可行成员，无最优保证。"""
    prefixes, ids, _ = _cohort(prefixes, peers)
    nr, nc = len(prefixes), len(ids)
    matrix = list(matrix)
    if len(matrix) != nr or any(not isinstance(row, list) or len(row) != nc for row in matrix):
        raise ValueError("UVM 必须与前缀行、端点列构成完整矩形")
    if any(type(x) is not int or x not in (0, 1) for row in matrix for x in row):
        raise ValueError("UVM 仅接受显式整数 0/1；缺格不可补零")
    for name, value in (("min_height", min_height), ("min_width", min_width),
                        ("min_size", min_size), ("max_steps", max_steps)):
        if type(value) is not int or value < 1:
            raise ValueError(f"{name} 必须为正整数")
    target = _ratio(min_density, "min_density")
    timeout_seconds = _number(timeout_seconds, "timeout_seconds")
    if not 0 < timeout_seconds <= 5:
        raise ValueError("timeout_seconds 必须在 (0,5] 内")
    deadline = time.monotonic() + timeout_seconds
    iterations, best = 0, None
    termination = "no_improving_move"
    rows, cols = frozenset(range(nr)), frozenset(range(nc))
    seen = {(rows, cols)}

    def stats(r, c):
        if time.monotonic() >= deadline:
            raise _LimitReached()
        size = len(r) * len(c)
        ones = sum(matrix[i][j] for i in r for j in c)
        return size, ones, Fraction(ones, size) if size else Fraction(0)

    def feasible(r, c, values):
        return (len(r) >= min_height and len(c) >= min_width
                and values[0] >= min_size and values[2] >= target)

    def moves(r, c, add):
        for i in range(nr):
            if (i not in r) == add:
                new = (r | {i} if add else r - {i}, c)
                if len(new[0]) >= min_height and len(c) >= min_width and new not in seen:
                    yield new, ("row", prefixes[i])
        for j in range(nc):
            if (j not in c) == add:
                new = (r, c | {j} if add else c - {j})
                if len(r) >= min_height and len(new[1]) >= min_width and new not in seen:
                    yield new, ("column", ids[j])

    try:
        values = stats(rows, cols)
        if nr < min_height or nc < min_width or values[0] < min_size:
            termination = "dimensions_below_threshold"
        else:
            while True:
                if feasible(rows, cols, values):
                    best = (rows, cols, values)
                if iterations >= max_steps:
                    termination = "step_limit"
                    break
                additions = []
                for (r, c), tie in moves(rows, cols, True):
                    new_values = stats(r, c)
                    if new_values[2] >= values[2]:
                        additions.append((new_values[1] - values[1], tie, r, c, new_values))
                if additions:
                    # 先最大新增 1 数；平局按 row/column、成员字符串稳定排序。
                    chosen = min(additions, key=lambda x: (-x[0], x[1]))
                elif values[2] < target:
                    deletions = []
                    for (r, c), tie in moves(rows, cols, False):
                        new_values = stats(r, c)
                        if new_values[2] > values[2]:
                            score = (new_values[2] - values[2]) / (values[0] - new_values[0])
                            deletions.append((score, tie, r, c, new_values))
                    if not deletions:
                        termination = "no_strict_density_improvement"
                        break
                    chosen = min(deletions, key=lambda x: (-x[0], x[1]))
                else:
                    expansions = []
                    for (r, c), tie in moves(rows, cols, True):
                        new_values = stats(r, c)
                        if new_values[2] >= target and new_values[2] < values[2]:
                            score = (new_values[0] - values[0]) / (values[2] - new_values[2])
                            expansions.append((score, tie, r, c, new_values))
                    if not expansions:
                        termination = "no_feasible_expansion"
                        break
                    chosen = min(expansions, key=lambda x: (-x[0], x[1]))
                _, _, rows, cols, values = chosen
                seen.add((rows, cols))
                iterations += 1
    except _LimitReached:
        termination = "time_limit"
    limited = termination in {"step_limit", "time_limit"}
    result = {
        "status": "limit_reached" if limited else ("feasible" if best else "no_feasible_found"),
        "prefixes": [], "peer_ids": [], "height": 0, "width": 0, "size": 0,
        "ones": 0, "density": None, "iterations": iterations,
        "termination": termination, "optimality_guaranteed": False,
        "has_feasible_solution": best is not None,
        "method": "small_input_gda_adaptation_not_exact_2015_implementation",
    }
    if best is not None:
        r, c, values = best
        result.update(prefixes=[prefixes[i] for i in sorted(r)],
                      peer_ids=[ids[j] for j in sorted(c)], height=len(r), width=len(c),
                      size=values[0], ones=values[1], density=float(values[2]))
    return result


def jaccard_distance(left, right):
    """空并集不定义距离，不默认视为同一事件。"""
    left, right = set(left), set(right)
    union = left | right
    return 1 - len(left & right) / len(union) if union else None


def _timestamp(value):
    if isinstance(value, str):
        value = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if value.utcoffset() is None:
            raise ValueError("时间字符串必须包含时区")
        return value.timestamp()
    return _number(value, "timestamp")


def associate_patterns(patterns, max_jaccard=0.65, max_gap_seconds=None):
    """两两关系，不实现 DBSCAN；时间条件与原前缀相似关系分别输出。"""
    tq = _ratio(max_jaccard, "max_jaccard")
    patterns = list(patterns)
    if len(patterns) > MAX_PATTERNS:
        raise ValueError(f"最多 {MAX_PATTERNS} 个窗口模式")
    _names([p["pattern_id"] for p in patterns], "pattern_id")
    if max_gap_seconds is not None and _number(max_gap_seconds, "max_gap_seconds") < 0:
        raise ValueError("max_gap_seconds 不能为负")
    prepared = []
    total_prefixes = 0
    for p in patterns:
        prefixes = _names(p["prefixes"], "pattern prefixes")
        total_prefixes += len(prefixes)
        if total_prefixes > MAX_CELLS:
            raise ValueError("窗口模式的总前缀成员数超过小输入上限")
        start, end = _timestamp(p["start"]), _timestamp(p["end"])
        if end < start:
            raise ValueError("窗口 end 早于 start")
        prepared.append((p["pattern_id"], set(prefixes), start, end))
    pairs = []
    for i, (aid, ap, ast, aend) in enumerate(prepared):
        for bid, bp, bst, bend in prepared[i + 1:]:
            distance = jaccard_distance(ap, bp)
            union = ap | bp
            related = bool(union) and Fraction(len(union) - len(ap & bp), len(union)) <= tq
            gap = max(0, ast - bend, bst - aend)
            time_related = None if max_gap_seconds is None else gap <= max_gap_seconds
            pairs.append({"pattern_a": aid, "pattern_b": bid, "distance": distance,
                          "time_gap_seconds": gap, "prefix_related": related,
                          "time_related": time_related,
                          "linked": related and time_related is not False})
    return {"method": "pairwise_jaccard_not_dbscan", "pairs": pairs,
            "max_jaccard": float(tq), "max_gap_seconds": max_gap_seconds}


def _normalized_path(row):
    path = row.get("as_path")
    if row.get("status") != "present" or path is None or row.get("origin_asn") is None:
        return None
    return [a for i, a in enumerate(path) if i == 0 or a != path[i - 1]]


def _share_summary(values, peer_as, trim_fraction):
    groups = defaultdict(list)
    for peer, value in values.items():
        if value is not None:
            groups[peer_as[peer]].append(value)
    grouped = {asn: sum(items) / len(items) for asn, items in groups.items()}

    def trimmed(items):
        items = sorted(items)
        if not items:
            return None, 0
        k = int(trim_fraction * len(items))
        remaining = items[k:len(items) - k]
        return sum(remaining) / len(remaining), k

    score, k = trimmed(list(grouped.values()))
    leave_one = [trimmed([v for a, v in grouped.items() if a != dropped])[0]
                 for dropped in grouped] if len(grouped) >= 2 else []
    return {
        "endpoint_values": [{"peer_id": p, "value": v} for p, v in values.items()],
        "peer_as_values": [{"peer_asn": a, "value": v} for a, v in sorted(grouped.items())],
        "endpoint_mean": (sum(v for v in values.values() if v is not None)
                          / sum(v is not None for v in values.values()))
        if any(v is not None for v in values.values()) else None,
        "group_mean": sum(grouped.values()) / len(grouped) if grouped else None,
        "untrimmed": sum(grouped.values()) / len(grouped) if grouped else None,
        "trimmed": score, "trim_count": k,
        "leave_one_range": {"lower": min(leave_one), "upper": max(leave_one)} if leave_one else None,
    }


def compare_paths(prefixes, peers, before, after, trim_fraction=0.1):
    """同起源双时点存在的固定集合；前缀等权，不实现地址权重/物理依赖。"""
    prefixes, ids, peer_as = _cohort(prefixes, peers)
    alpha = _ratio(trim_fraction, "trim_fraction")
    if alpha >= Fraction(1, 2):
        raise ValueError("trim_fraction 必须小于 0.5")
    before_index, after_index = _states(prefixes, ids, before), _states(prefixes, ids, after)
    transitions, survivor = [], defaultdict(list)
    normalized = {"before": {}, "after": {}}
    targets = set()
    for prefix in prefixes:
        for peer in ids:
            old = before_index.get((prefix, peer), {"status": "unknown"})
            new = after_index.get((prefix, peer), {"status": "unknown"})
            op, np = _normalized_path(old), _normalized_path(new)
            normalized["before"][(prefix, peer)] = set(op) if op is not None else None
            normalized["after"][(prefix, peer)] = set(np) if np is not None else None
            for path in (op, np):
                if path is not None:
                    targets.update(path)
            os, ns = old["status"], new["status"]
            if "unknown" in (os, ns):
                cls = "unknown"
            elif os == "present" and ns == "absent":
                cls = "present_to_absent"
            elif os == "absent" and ns == "present":
                cls = "absent_to_present"
            elif os == ns == "absent":
                cls = "stayed_absent"
            elif old.get("origin_asn") is not None and new.get("origin_asn") is not None and old["origin_asn"] != new["origin_asn"]:
                cls = "origin_changed"
            elif op is None or np is None:
                cls = "path_unknown"
            else:
                cls = "path_unchanged" if op == np else "path_changed"
                survivor[peer].append(prefix)
            transitions.append({
                "prefix": prefix, "peer_id": peer, "classification": cls,
                "before_path": old.get("as_path"), "after_path": new.get("as_path"),
                "before_normalized_path": op, "after_normalized_path": np,
                "before_origin": old.get("origin_asn"), "after_origin": new.get("origin_asn"),
                "before_status": os, "after_status": ns,
            })
    shares = []
    if len(targets) > 512:
        raise ValueError("路径份额最多计算 512 个不同 ASN")
    deadline = time.monotonic() + 2.0
    for asn in sorted(targets):
        if time.monotonic() >= deadline:
            raise ValueError("路径份额计算超过小输入 2 秒预算；请缩小明确的研究集合")
        stages = {}
        for name in ("before", "after"):
            values = {}
            for peer in ids:
                cohort = survivor[peer]
                values[peer] = (sum(asn in normalized[name][(p, peer)] for p in cohort)
                                / len(cohort)) if cohort else None
            stages[name] = _share_summary(values, peer_as, alpha)
        shares.append({"asn": asn, **stages})
    counts = {name: 0 for name in ("unknown", "absent_to_present", "present_to_absent", "stayed_absent",
                                  "origin_changed", "path_changed", "path_unchanged", "path_unknown")}
    counts.update(Counter(row["classification"] for row in transitions))
    return {
        "transitions": transitions, "counts": counts,
        "survivor_cohorts": [{"peer_id": e, "prefixes": survivor[e],
                             "excluded_count": len(prefixes) - len(survivor[e])} for e in ids],
        "path_shares": shares,
        "present_to_absent": [r for r in transitions if r["classification"] == "present_to_absent"],
        "origin_changed": [r for r in transitions if r["classification"] == "origin_changed"],
        "normalization": "consecutive_as_prepend_collapse_only",
        "weighting": "equal_exact_prefix_within_endpoint_then_equal_peer_as",
        "scope": "paired_present_same_origin_survivors_not_country_dependency",
        "classification_semantics": "endpoint_state_transitions_not_raw_announce_or_withdraw",
        "survivor_bias_warning": "撤回、起源变化和未知对象未进入份额；请与其前态路径和可见性并列解释",
    }


OPERATIONS = {f.__name__: f for f in (
    visibility_bounds, baseline_decision, uvm_gda, associate_patterns, compare_paths,
)}


def main():
    started = time.perf_counter()
    try:
        request = json.load(sys.stdin)
        if request.get("operation") not in OPERATIONS:
            raise ValueError("未知 operation")
        result = OPERATIONS[request["operation"]](**request["arguments"])
        print(json.dumps({"interface_version": 1, "result": result,
                          "elapsed_seconds": time.perf_counter() - started},
                         ensure_ascii=False, allow_nan=False))
        return 0
    except (ValueError, KeyError, TypeError) as exc:
        print(json.dumps({"error": str(exc), "interface_version": 1},
                         ensure_ascii=False), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
