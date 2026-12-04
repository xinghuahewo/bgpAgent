#!/usr/bin/env python3
"""汇总本地单指标 CSV：参照窗、分析窗、实际采样和缺测均显式保留。

复用 scripts/research/bgp_report_workflow.py 的通用函数；不调用其国家适配器。
窗口为 [start, end)，统计量只使用已知值；本工具不建立新的 BGP 路由状态。
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from datetime import timedelta
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO / "scripts" / "research"))
from bgp_report_workflow import (  # noqa: E402
    MAX_ROWS, adjacent, distribution, missing_ranges, read_source, stamp, timestamp,
)


def read_series(path, time_column="timestamp", value_column="value", segment_column=None, row_id_column=None):
    """保留空值；拒绝重复时点，避免隐式挑选或相加。"""
    raw, source = read_source(Path(path), "csv")
    if not raw:
        raise ValueError("CSV 没有数据行")
    required = [time_column, value_column] + ([segment_column] if segment_column else []) + ([row_id_column] if row_id_column else [])
    if any(name not in raw[0] for name in required):
        raise ValueError("CSV 缺少列：" + "、".join(required))
    rows, seen, row_ids = [], set(), set()
    for line, item in enumerate(raw, 2):
        at = stamp(timestamp(item[time_column]))
        if at in seen:
            raise ValueError(f"第 {line} 行时点重复：{at}；请先固定单一指标和对象")
        seen.add(at)
        text = (item[value_column] or "").strip()
        if text == "":
            value = None
        else:
            try:
                value = int(text)
            except ValueError:
                value = float(text)
            if not math.isfinite(value):
                raise ValueError(f"第 {line} 行数值必须有限；缺失请使用空单元格")
        segment = item[segment_column] if segment_column else "single"
        if segment_column and not segment:
            raise ValueError(f"第 {line} 行来源段为空")
        # 事实导出的 CSV 使用原始行 ID；旧调用未声明该列时仍使用 CSV 行号。
        row_id = item[row_id_column] if row_id_column else f"csv:{line}"
        if not isinstance(row_id, str) or not row_id.strip() or row_id in row_ids:
            raise ValueError(f"第 {line} 行原始 row_id 为空或重复")
        row_ids.add(row_id)
        rows.append(dict(at=at, resource=value, segment=segment, row_id=row_id))
    rows.sort(key=lambda row: timestamp(row["at"]))
    return rows, dict(source, input_rows=len(rows), time_column=time_column,
                     value_column=value_column, segment_column=segment_column, row_id_column=row_id_column)


def window_rows(rows, start, end):
    a, b = timestamp(start), timestamp(end)
    if a >= b:
        raise ValueError("窗口须满足 start < end")
    return [row for row in rows if a <= timestamp(row["at"]) < b]


def summarize(rows, start, end, interval):
    """预期采样格点从给定 start 起算；缺行与有行但空值分别计数。"""
    if interval <= 0:
        raise ValueError("interval-seconds 必须为正整数")
    selected = window_rows(rows, start, end)
    a, b = timestamp(start), timestamp(end)
    expected_count = math.ceil((b - a).total_seconds() / interval)
    if expected_count > MAX_ROWS:
        raise ValueError(f"单窗口预期采样超过 {MAX_ROWS} 点；请缩小小表分析范围")
    expected = [stamp(a + timedelta(seconds=interval * i)) for i in range(expected_count)]
    expected_set, observed = set(expected), {row["at"] for row in selected}
    absent = [at for at in expected if at not in observed]
    nulls = [row["at"] for row in selected if row["resource"] is None]
    known = [row for row in selected if row["resource"] is not None]
    stats = distribution(selected, "resource")
    _, exclusions = adjacent(selected, interval)
    gaps = [(timestamp(y["at"]) - timestamp(x["at"])).total_seconds()
            for x, y in zip(selected, selected[1:])]
    minimum_rows = [row for row in known if row["resource"] == stats["minimum"]]
    return dict(
        requested_window=dict(start=stamp(a), end=stamp(b), boundary="[start, end)"),
        **stats,
        actual_first_at=selected[0]["at"] if selected else None,
        actual_last_at=selected[-1]["at"] if selected else None,
        known_first_at=known[0]["at"] if known else None,
        known_last_at=known[-1]["at"] if known else None,
        minimum_first_at=minimum_rows[0]["at"] if minimum_rows else None,
        minimum_occurrences=len(minimum_rows),
        maximum_observed_gap_seconds=max(gaps) if gaps else None,
        expected_grid_anchor=stamp(a), expected_slots=expected_count,
        missing_row_slots=len(absent), missing_row_intervals=missing_ranges(absent, interval),
        null_value_intervals=missing_ranges(nulls, interval),
        off_grid_at=sorted(observed - expected_set),
        segment_count=len({row["segment"] for row in selected}),
        complete_known_grid=not absent and not nulls and observed == expected_set,
        adjacent_exclusions=exclusions,
    )


def comparison(baseline, window):
    reference = baseline["median"]
    reason = None
    if reference is None:
        reason = "参照窗没有已知值"
    elif reference <= 0:
        reason = "参照中位数不大于零，未定义相对降幅"
    elif window["known_values"] == 0:
        reason = "分析窗没有已知值"
    return dict(
        reference_basis="参照窗已知观测样本中位数", reference_value=reference,
        minimum_drop_percent=None if reason else 100 * (reference - window["minimum"]) / reference,
        median_drop_percent=None if reason else 100 * (reference - window["median"]) / reference,
        unavailable_reason=reason,
    )


def add_input_arguments(parser):
    parser.add_argument("csv", type=Path, help="本地 CSV，单一对象和指标；空单元格表示缺失")
    parser.add_argument("--time-column", default="timestamp", help="含 UTC 偏移的 ISO 8601 时间列")
    parser.add_argument("--value-column", default="value", help="数值列")
    parser.add_argument("--segment-column", help="可选来源段列；跨段不连线")
    parser.add_argument("--row-id-column", help="可选原始行 ID 列；必须非空且唯一")
    parser.add_argument("--interval-seconds", type=int, required=True, help="预期采样间隔（秒）")
    parser.add_argument("--unit", required=True, help="输入数值的统计单位，不自动换算")
    parser.add_argument("--denominator", required=True, help="固定统计对象/分母说明；计数可注明无比例分母")
    parser.add_argument("--source", required=True, help="数据来源及观察范围的说明")
    parser.add_argument("--timezone", default="UTC", help="图表显示时区；统计输出统一 UTC")


def validate_arguments(args):
    if args.interval_seconds <= 0:
        raise ValueError("interval-seconds 必须为正整数")
    ZoneInfo(args.timezone)
    for key in ("unit", "denominator", "source"):
        if not getattr(args, key).strip():
            raise ValueError(f"{key} 不得为空")


def write_result(path, value):
    text = json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n"
    if path is None:
        print(text, end="")
    else:
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("x", encoding="utf-8") as stream:
            stream.write(text)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    add_input_arguments(parser)
    for window in ("baseline", "window"):
        parser.add_argument(f"--{window}-start", required=True, help="包含的起点，ISO 8601 且含时区")
        parser.add_argument(f"--{window}-end", required=True, help="不包含的终点，ISO 8601 且含时区")
    parser.add_argument("--output", type=Path, help="写入新 JSON 文件；省略时输出到终端")
    args = parser.parse_args(argv)
    try:
        validate_arguments(args)
        rows, source = read_series(args.csv, args.time_column, args.value_column, args.segment_column, args.row_id_column)
        baseline = summarize(rows, args.baseline_start, args.baseline_end, args.interval_seconds)
        window = summarize(rows, args.window_start, args.window_end, args.interval_seconds)
        result = dict(input=source, unit=args.unit, denominator=args.denominator, source=args.source,
                      interval_seconds=args.interval_seconds, timezone="UTC", display_timezone=args.timezone,
                      baseline=baseline, window=window, comparison=comparison(baseline, window))
        write_result(args.output, result)
    except (ValueError, OSError, ZoneInfoNotFoundError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
