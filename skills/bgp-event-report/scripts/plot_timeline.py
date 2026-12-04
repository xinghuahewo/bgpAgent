#!/usr/bin/env python3
"""把本地单指标 CSV 导出为 PNG/SVG 时间线，采用已有 ReportLab 静态图布局。

需要已配置的文档 Python（ReportLab、PDFium）；不安装依赖、不联网。
仅连接同来源段、相邻时间差等于采样间隔的已知值。
"""
from __future__ import annotations

import argparse
import json
import math
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from summarize_timeseries import (
    add_input_arguments, adjacent, read_series, stamp, timestamp,
    validate_arguments, window_rows,
)
from bgp_report_charts import sha


def observed_runs(rows, interval):
    valid, excluded = adjacent(rows, interval)
    edges = {(edge["before"]["row_id"], edge["after"]["row_id"]) for edge in valid}
    runs, current, previous = [], [], None
    for row in rows:
        joined = previous is not None and (previous["row_id"], row["row_id"]) in edges
        if not joined and current:
            runs.append(current)
            current = []
        if row["resource"] is not None:
            current.append((timestamp(row["at"]).timestamp(), row["resource"]))
        previous = row
    if current:
        runs.append(current)
    return runs, excluded


def display_domain(rows, args):
    # 显示域与选行分开：扩展坐标轴不能再次筛选，也不能隐藏任何已选时点。
    display_start, display_end = getattr(args, 'display_start', None), getattr(args, 'display_end', None)
    if bool(display_start) != bool(display_end):
        raise ValueError('display-start 和 display-end 必须同时给出')
    first, last = timestamp(rows[0]['at']), timestamp(rows[-1]['at'])
    lo = timestamp(display_start) if display_start else timestamp(args.start) if args.start else first
    hi = timestamp(display_end) if display_end else timestamp(args.end) if args.end else last
    if display_start and (lo >= hi or lo > first or hi < last):
        raise ValueError('显示域必须起点早于终点，并包含全部已选实际坐标；不得裁掉点')
    if lo == hi:
        lo -= timedelta(seconds=args.interval_seconds / 2)
        hi += timedelta(seconds=args.interval_seconds / 2)
    return lo, hi


def render(rows, args, source):
    from reportlab.graphics import renderPDF, renderSVG
    from reportlab.graphics.charts.lineplots import LinePlot
    from reportlab.graphics.shapes import Drawing, String
    from reportlab.graphics.widgets.markers import makeMarker
    from reportlab.lib.colors import HexColor
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    import pypdfium2

    runs, excluded = observed_runs(rows, args.interval_seconds)
    if not runs:
        raise ValueError("所选窗口没有可绘制的已知值")
    paths = {ext: Path(str(args.output_prefix) + ext) for ext in (".png", ".svg", ".json")}
    if any(path.exists() for path in paths.values()):
        raise ValueError("输出文件已存在；请使用新的 output-prefix")
    args.output_prefix.parent.mkdir(parents=True, exist_ok=True)
    font = "BGPReportTimeline"
    pdfmetrics.registerFont(TTFont(font, str(args.font)))
    blue, ink, gray, grid = [HexColor(color) for color in ("#214F72", "#233440", "#7C8992", "#DDE3E7")]
    drawing = Drawing(1200, 720)

    def label(y, text, size=15, color=ink):
        if pdfmetrics.stringWidth(text, font, size) > 1050:
            raise ValueError("图中文字超出布局宽度，请精简标题、单位、来源或分母说明")
        drawing.add(String(90, y, text, fontName=font, fontSize=size, fillColor=color))

    zone = ZoneInfo(args.timezone)
    first, last = timestamp(rows[0]["at"]), timestamp(rows[-1]["at"])
    lo, hi = display_domain(rows, args)
    time_label = lambda at: at.astimezone(zone).strftime("%Y-%m-%d %H:%M")
    label(668, args.title, 27)
    label(638, f"{time_label(first)} — {time_label(last)}  {args.timezone} · {sum(map(len, runs)):,} 个已知观测", 14, gray)
    label(608, "统计对象 / 分母：" + args.denominator, 14, gray)
    label(568, args.unit, 16)

    chart = LinePlot()
    chart.x, chart.y, chart.width, chart.height = 100, 172, 1035, 365
    chart.data = runs
    chart.xValueAxis.valueMin, chart.xValueAxis.valueMax = lo.timestamp(), hi.timestamp()
    duration = (hi - lo).total_seconds()
    steps = max(1, math.ceil(duration / args.interval_seconds / 5)) * args.interval_seconds
    ticks = [lo.timestamp() + steps * i for i in range(int(duration // steps) + 1)]
    chart.xValueAxis.valueSteps = ticks
    date_format = "%m-%d %H:%M" if duration < 3 * 86400 else "%m-%d"
    chart.xValueAxis.labelTextFormat = lambda value: datetime.fromtimestamp(value, zone).strftime(date_format)
    chart.yValueAxis.labelTextFormat = lambda value: f"{value:,.0f}" if value == int(value) else f"{value:,.6g}"
    for axis in (chart.xValueAxis, chart.yValueAxis):
        axis.labels.fontName, axis.labels.fontSize = font, 12
        axis.strokeColor, axis.strokeWidth = gray, .7
    chart.yValueAxis.visibleGrid = True
    chart.yValueAxis.gridStrokeColor, chart.yValueAxis.gridStrokeWidth = grid, .5
    values = [value for run in runs for _, value in run]
    padding = max((max(values) - min(values)) * .10, max(map(abs, values)) * .005) or 1.0
    chart.yValueAxis.valueMin = min(values) - padding
    chart.yValueAxis.valueMax = max(values) + padding
    chart.lines.strokeWidth = 1.5
    for index in range(len(runs)):
        chart.lines[index].strokeColor = blue
        chart.lines[index].symbol = makeMarker("FilledCircle", size=3.2, fillColor=blue, strokeColor=blue)
    drawing.add(chart)
    label(100, f"时间（{args.timezone}）；纵轴局部放大。圆点为实际观测，缺测处留白。", 13, gray)
    label(66, "来源：" + args.source, 13, gray)
    svg = renderSVG.drawToString(drawing).replace(font, "Arial Unicode MS, Noto Sans CJK SC, sans-serif")
    paths[".svg"].write_text(svg, encoding="utf-8")
    pdf = pypdfium2.PdfDocument(renderPDF.drawToString(drawing))
    try:
        page = pdf[0]
        bitmap = page.render(scale=1.25)
        try:
            bitmap.to_pil().save(paths[".png"])
        finally:
            bitmap.close()
            page.close()
    finally:
        pdf.close()
    receipt = dict(
        title=args.title, unit=args.unit, source=args.source, denominator=args.denominator,
        input=source, timezone=args.timezone, interval_seconds=args.interval_seconds,
        actual_first_at=stamp(first), actual_last_at=stamp(last), selected_rows=len(rows),
        selected_row_ids=[row['row_id'] for row in rows],
        known_row_ids=[row['row_id'] for row in rows if row['resource'] is not None],
        unknown_row_ids=[row['row_id'] for row in rows if row['resource'] is None],
        display_range=dict(start=stamp(lo), end=stamp(hi)),
        known_points=len(values), connected_edges=sum(len(run) - 1 for run in runs),
        runs=len(runs), adjacent_exclusions=excluded,
        chart=dict(family="时间线", renderer="ReportLab + PDFium", size=[1500, 900],
                   palette={"line": "#214F72", "ink": "#233440", "gray": "#7C8992", "grid": "#DDE3E7"},
                   y_scale="局部放大，刻度保持原单位", visual_review="待查看导出的 PNG"),
        files=[dict(path=str(paths[ext]), sha256=sha(paths[ext].read_bytes())) for ext in (".svg", ".png")],
    )
    paths[".json"].write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return receipt


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    add_input_arguments(parser)
    parser.add_argument("--title", required=True, help="说明测量对象的图题")
    parser.add_argument("--output-prefix", required=True, type=Path, help="新文件前缀，将生成 PNG、SVG 和 JSON 回执")
    parser.add_argument("--start", help="可选包含的起点；与 end 同时给出")
    parser.add_argument("--end", help="可选不包含的终点；与 start 同时给出")
    parser.add_argument("--display-start", help="只设坐标轴起点，不筛选 CSV 行；与 display-end 同时给出")
    parser.add_argument("--display-end", help="只设坐标轴终点，可包含右端点；必须覆盖全部已选实际坐标")
    parser.add_argument("--font", type=Path, default=Path("/System/Library/Fonts/Supplemental/Arial Unicode.ttf"), help="本地中文 TrueType 字体")
    args = parser.parse_args(argv)
    try:
        validate_arguments(args)
        if bool(args.start) != bool(args.end):
            raise ValueError("start 和 end 必须同时给出")
        rows, source = read_series(args.csv, args.time_column, args.value_column, args.segment_column, args.row_id_column)
        if args.start:
            rows = window_rows(rows, args.start, args.end)
        if not rows:
            raise ValueError("所选窗口没有数据行")
        display_domain(rows, args)
        result = render(rows, args, source)
        print(json.dumps({"输出": result["files"], "已知观测": result["known_points"]}, ensure_ascii=False))
    except (ValueError, OSError, ImportError, ZoneInfoNotFoundError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
