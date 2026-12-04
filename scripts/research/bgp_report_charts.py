#!/usr/bin/env python3
"""从绑定小表生成 BGP 报告图；统一以 ReportLab 图形导出 SVG 与 PDFium PNG。"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
from datetime import datetime, timezone
from pathlib import Path


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def ts(value):
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("图表时刻必须带时区")
    return parsed.timestamp()


def iso(value):
    return datetime.fromtimestamp(value, timezone.utc).isoformat().replace("+00:00", "Z")


def human_time(value):
    return datetime.fromtimestamp(ts(value), timezone.utc).strftime("%Y-%m-%d %H:%M")


def series_runs(rows, metric, cadence, start, end):
    """先绑定实际行，再按来源段、采样间隔和空值断开；零值仍是可绘点。"""
    runs, current, previous = [], [], None
    audit = {"omitted_gap_or_segment_edges": 0, "unknown_values": 0}
    seen = set()
    for row in sorted(rows, key=lambda r: (ts(r["at"]), r["row_id"])):
        at = ts(row["at"])
        when = at if metric == "resource" else (ts(row["activity_start"]) + ts(row["activity_end"])) / 2
        if not start <= when <= end:
            continue
        if at in seen:
            raise ValueError("同一序列有重复观测时刻，不能猜测连线次序")
        seen.add(at)
        value = row[metric]
        if value is None:
            audit["unknown_values"] += 1
            if current:
                runs.append(current)
            current, previous = [], None
            continue
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
            raise ValueError(f"{metric} 只能是非负有限计数或 null")
        connected = previous is not None and row.get("segment") is not None and row["segment"] == previous.get("segment") and at - ts(previous["at"]) == cadence
        if metric != "resource" and previous is not None:
            connected = connected and ts(previous["activity_end"]) == ts(row["activity_start"])
        if previous is not None and not connected:
            runs.append(current)
            current = []
            audit["omitted_gap_or_segment_edges"] += 1
        current.append({"row_id": row["row_id"], "at": row["at"], "segment": row.get("segment"),
                        "x_time": when, "value": value, "activity_start": row["activity_start"],
                        "activity_end": row["activity_end"]})
        previous = row
    if current:
        runs.append(current)
    audit.update(runs=len(runs), points=sum(map(len, runs)), singleton_points=sum(len(run) == 1 for run in runs))
    return runs, audit


def time_ticks(start, end, target=6):
    """刻度位置直接使用 UTC 时间戳，短窗显示小时，跨日窗同时显示日期。"""
    if end <= start:
        raise ValueError("图窗结束必须晚于开始")
    steps = (60, 300, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400, 172800, 604800)
    step = next((s for s in steps if (end - start) / s <= target), math.ceil((end - start) / (target * 86400)) * 86400)
    first = math.ceil(start / step) * step
    ticks = [first + i * step for i in range(int((end - first) // step) + 1)]
    if len(ticks) < 2:
        ticks = [start, end]
    fmt = "%m-%d" if step >= 86400 else "%m-%d %H:%M"
    return [{"time": t, "at": iso(t), "label": datetime.fromtimestamp(t, timezone.utc).strftime(fmt)} for t in ticks]


def numeric_axis(values, zero=False):
    """计数轴不出现负值；局部纵轴显式标明，恒定序列仍保留可读范围。"""
    if not values:
        return 0, 1, [0, 1]
    low, high = min(values), max(values)
    padding = max((high - low) * .1, 1)
    low, high = (0 if zero else max(0, low - padding)), high + padding
    rough = (high - low) / 4
    base = 10 ** math.floor(math.log10(rough))
    step = next(v * base for v in (1, 2, 5, 10) if v * base >= rough)
    step = max(step, 1)
    low, high = math.floor(low / step) * step, math.ceil(high / step) * step
    return low, high, list(range(int(low), int(high) + 1, int(step)))


def select_annotations(runs, selectors=None, mode="resource", limit=4):
    """配置只选行，不接收手填数值、时刻标签或改写文本；显示内容取同一个数据点。"""
    points = [point for run in runs for point in run]
    if selectors is not None:
        if not isinstance(selectors, list) or len(selectors) > limit:
            raise ValueError(f"每个面板最多选择 {limit} 条标注")
        chosen = []
        for selector in selectors:
            if not isinstance(selector, dict) or set(selector) not in ({"row_id"}, {"at"}):
                raise ValueError("标注仅接受 row_id 或 at，数值与标签必须来自数据行")
            matches = [p for p in points if (p["row_id"] == selector["row_id"] if "row_id" in selector else ts(p["at"]) == ts(selector["at"]))]
            if len(matches) != 1:
                raise ValueError("标注必须唯一命中当前图窗内的已知观测行")
            chosen.append(("观测", matches[0]))
    elif not points:
        chosen = []
    elif mode == "activity":
        chosen = [("峰值", max(points, key=lambda p: p["value"]))]
    elif mode == "network":
        chosen = [("首点", points[0]), ("最低", min(points, key=lambda p: p["value"])),
                  ("最高", max(points, key=lambda p: p["value"])), ("末点", points[-1])]
    else:
        chosen = [("最低", min(points, key=lambda p: p["value"])), ("末点", points[-1])]
        if mode == "zoom":
            rises = [(right["value"] - left["value"], right) for run in runs for left, right in zip(run, run[1:])]
            if rises and max(rises, key=lambda p: p[0])[0] > 0:
                chosen.append(("相邻回升", max(rises, key=lambda p: p[0])[1]))
    unique = {}
    for reason, point in chosen:
        if point["row_id"] not in unique:
            unique[point["row_id"]] = dict(point, reason=reason)
    return sorted(unique.values(), key=lambda p: p["x_time"])


def resolve_windows(manifest, rows, config):
    """先核对局部图和网络图的角色与时窗；声明的事件窗不表示真实中断持续时间。"""
    scope = manifest["scope"]
    start, end = ts(scope["start"]), ts(scope["end"])
    event_start = ts(scope.get("event_date", scope["start"][:10]) + "T00:00:00Z")
    event_end = event_start + manifest["parameters"].get("event_window_days", 1) * 86400
    declared = "event_date" in scope and "event_window_days" in manifest["parameters"]
    event_window = {"start": iso(event_start), "end": iso(event_end),
                    "basis": "manifest.scope.event_date + parameters.event_window_days",
                    "meaning": "声明的分析窗口，不表示真实中断持续时间"} if declared else None
    if "followup_window" in config and "network_window" in config:
        raise ValueError("followup_window 与 network_window 互斥；请按网络图的分析角色选择一个")
    candidates = [r for r in rows if event_start <= ts(r["at"]) <= min(end, event_end) and r["resource"] is not None]
    anchor = ts(min(candidates, key=lambda r: r["resource"])["at"]) if candidates else (start + end) / 2
    cadence = manifest["parameters"]["cadence_seconds"]
    radius = max(7200, cadence * 6)
    def window(name, default, default_reason, role):
        item = config.get(name)
        if item is None:
            left, right = default
            reason = default_reason
        else:
            if not isinstance(item, dict) or set(item) - {"start", "end", "reason"} or not item.get("reason"):
                raise ValueError("自选图窗须含 start、end、reason")
            left, right = ts(item["start"]), ts(item["end"])
            reason = item["reason"]
        if not start <= left < right <= end:
            raise ValueError("图窗须完整落在输入观察范围内")
        return {"start": iso(left), "end": iso(right), "boundary": "[start,end] 实际绘图坐标", "reason": reason, "role": role}

    main_window = window("main_window", (max(start, anchor - radius), min(end, anchor + radius)),
                         "事件窗内最低点前后局部放大", "local_zoom")
    # 显式局部窗须缩小实际时间范围；短输入的默认窗若覆盖全期，保留数据并改标总览。
    if ts(main_window["start"]) == start and ts(main_window["end"]) == end:
        if config.get("main_window") is not None:
            raise ValueError("main_window 的 local_zoom 须为全观察期的严格子窗；当前配置等于全观察期")
        main_window.update(role="overview", reason="默认图窗覆盖完整观察期，保留全期样本并显示为观察期总览")
    resolved = {"main_window": main_window, "declared_event_window": event_window}
    if "network_window" in config:
        network = window("network_window", (start, end), "完整观察期", "selected_period")
    elif "followup_window" in config or (declared and event_end < end):
        if not declared:
            raise ValueError("followup_window 需要 manifest 明确 event_date 与 event_window_days；任意网络图窗请使用 network_window")
        network = window("followup_window", (max(start, event_end), end), "声明事件窗结束后至观察期末", "followup")
        if ts(network["start"]) < event_end:
            raise ValueError(f"followup_window 起点 {network['start']} 早于声明事件窗结束 {iso(event_end)}；绘制该时段请改用 network_window，不能称为后续")
        resolved["followup_window"] = network
    else:
        # 没有可用的声明事件后区间时，默认展示完整观察期，并明确使用一般网络图角色。
        network = window("network_window", (start, end), "没有声明事件窗之后的可绘区间，显示完整观察期", "observation_period")
    resolved["network_window"] = network
    return resolved


class ReportCharts:
    """所有面板共用坐标和图元；同一 Drawing 是两种格式的唯一生成来源。"""

    def __init__(self, font_path):
        from reportlab.lib.colors import HexColor
        from reportlab.pdfbase import pdfmetrics
        from reportlab.pdfbase.ttfonts import TTFont
        self.font = "BGPReportCJK"
        pdfmetrics.registerFont(TTFont(self.font, str(font_path)))
        self.ink, self.gray, self.grid = map(HexColor, ("#233440", "#7C8992", "#DDE3E7"))
        self.blue, self.orange = map(HexColor, ("#214F72", "#B87937"))
        self.white = HexColor("#FFFFFF")

    def label(self, drawing, x, y, text, size=14, color=None, anchor="start"):
        from reportlab.graphics.shapes import String
        drawing.add(String(x, y, text, fontName=self.font, fontSize=size, fillColor=color or self.ink, textAnchor=anchor))

    def drawing(self, width, height, title, subtitle):
        from reportlab.graphics.shapes import Drawing, Rect
        drawing = Drawing(width, height)
        drawing.add(Rect(0, 0, width, height, fillColor=self.white, strokeColor=None))
        self.label(drawing, 70, height - 43, title, 26)
        self.label(drawing, 70, height - 73, subtitle, 13, self.gray)
        return drawing

    def panel(self, drawing, rows, metric, cadence, window, box, title, mode, selectors=None):
        from reportlab.graphics.shapes import Circle, Line, PolyLine
        x, y, width, height = box
        start, end = ts(window["start"]), ts(window["end"])
        runs, audit = series_runs(rows, metric, cadence, start, end)
        points = [point for run in runs for point in run]
        ymin, ymax, yticks = numeric_axis([p["value"] for p in points], zero=metric != "resource")
        ticks = time_ticks(start, end, target=5 if width < 600 else 8)
        px = lambda value: x + width * (value - start) / (end - start)
        py = lambda value: y + height * (value - ymin) / (ymax - ymin)
        color = self.orange if metric == "withdraw" else self.blue
        for value in yticks:
            drawing.add(Line(x, py(value), x + width, py(value), strokeColor=self.grid, strokeWidth=.6))
            self.label(drawing, x - 10, py(value) - 4, f"{value:,.0f}", 12, anchor="end")
        for tick in ticks:
            tick["x"] = px(tick["time"])
            drawing.add(Line(tick["x"], y, tick["x"], y - 5, strokeColor=self.gray, strokeWidth=.7))
            self.label(drawing, tick["x"], y - 23, tick["label"], 11 if width < 600 else 12, anchor="middle")
        drawing.add(Line(x, y, x + width, y, strokeColor=self.gray, strokeWidth=.7))
        drawing.add(Line(x, y, x, y + height, strokeColor=self.gray, strokeWidth=.7))
        for run in runs:
            coordinates = [coordinate for point in run for coordinate in (px(point["x_time"]), py(point["value"]))]
            if len(run) > 1:
                drawing.add(PolyLine(coordinates, strokeColor=color, strokeWidth=1.5, fillColor=None))
            else:
                drawing.add(Circle(*coordinates, 2.3, fillColor=color, strokeColor=None))
        self.label(drawing, x, y + height + 83, title, 16)
        if not points:
            self.label(drawing, x + width / 2, y + height / 2, "此图窗没有已知数值（Unknown）", 14, self.gray, "middle")
        annotations = select_annotations(runs, selectors, mode)
        for i, point in enumerate(annotations):
            ax = x + width * (i + .5) / len(annotations)
            point["plot_x"], point["plot_y"] = px(point["x_time"]), py(point["value"])
            drawing.add(Line(point["plot_x"], point["plot_y"], ax, y + height + 12, strokeColor=self.gray, strokeWidth=.7))
            drawing.add(Circle(point["plot_x"], point["plot_y"], 3.1, fillColor=color, strokeColor=self.white, strokeWidth=.6))
            self.label(drawing, ax, y + height + 51, f"{point['reason']} {point['value']:,.0f}", 12, anchor="middle")
            at_label = datetime.fromtimestamp(point["x_time"], timezone.utc).strftime("%m-%d %H:%M")
            if metric != "resource":
                left, right = human_time(point["activity_start"]), human_time(point["activity_end"])
                at_label = f"{left[5:]}–{right[11:] if left[:10] == right[:10] else right[5:]}"
            self.label(drawing, ax, y + height + 31, at_label, 10 if width < 600 else 12, anchor="middle")
        return {"metric": metric, "window": window, "box": list(box), "y_domain": [ymin, ymax], "y_ticks": yticks,
                "ticks": ticks, "annotations": annotations, "audit": audit,
                "runs": [[p["row_id"] for p in run] for run in runs]}

    def export(self, drawing, out, name):
        from reportlab.graphics import renderPDF, renderSVG
        import pypdfium2
        svg = renderSVG.drawToString(drawing)
        # SVG 保留文本及系统字体回退；PDF/PNG 内使用同一已注册中文字体。
        svg = svg.replace(self.font, "Arial Unicode MS, Noto Sans CJK SC, sans-serif")
        (out / (name + ".svg")).write_text(svg, encoding="utf-8")
        pdf = renderPDF.drawToString(drawing)
        with pypdfium2.PdfDocument(pdf) as doc:
            page = doc[0]
            bitmap = page.render(scale=1.25)
            bitmap.to_pil().save(out / (name + ".png"))
            bitmap.close()
            page.close()
        return {"file": name + ".svg", "sha256": sha(svg.encode()), "png": name + ".png",
                "png_sha256": sha((out / (name + ".png")).read_bytes()), "width": drawing.width, "height": drawing.height}


def generate(bundle, analysis_path, out, font_path, config=None):
    from bgp_report_assembly import load_analysis, analyze_contract
    config = {} if config is None else config
    if not isinstance(config, dict) or set(config) - {"main_window", "followup_window", "network_window", "network_asns", "annotations"}:
        raise ValueError("未知图表配置字段")
    analysis, analysis_sha = load_analysis(analysis_path)
    analyze_contract(analysis)
    manifest_raw = (bundle / "manifest.json").read_bytes()
    manifest = json.loads(manifest_raw)
    if sha(manifest_raw) != analysis["input"]["hashes"]["manifest"]:
        raise ValueError("图表 bundle 与分析来源不一致")
    units = manifest.get("adapter_metadata", {})
    if units.get("resource_unit") != "ipv4_24_covered_block" or units.get("activity_unit") != "accepted_route_element":
        raise ValueError("图表要求明确的 IPv4 /24 地址块与已接受路由元素单位，不能按字段名猜测")
    # 只读取清单内的绘图小表，每张表均核对冻结摘要，不扫描原始来源。
    tables, table_hashes = {}, {}
    for name in ("country", "asn", "metadata"):
        if name not in manifest["tables"]:
            tables[name] = []
            continue
        spec = manifest["tables"][name]
        path = (bundle / spec["file"]).resolve()
        if not path.is_relative_to(bundle.resolve()):
            raise ValueError("图表表路径越出 bundle")
        raw = path.read_bytes()
        if sha(raw) != spec["sha256"]:
            raise ValueError(f"图表 {name} 表哈希漂移")
        tables[name], table_hashes[name] = json.loads(raw), sha(raw)
    rows = tables["country"]
    if not rows:
        raise ValueError("国家表没有可绘制样本")
    if out.exists() and any(out.iterdir()):
        raise ValueError("图表输出目录必须为空")
    scope, cadence = manifest["scope"], manifest["parameters"]["cadence_seconds"]
    if cadence <= 0:
        raise ValueError("采样间隔必须为正数")
    if any(ts(row["activity_end"]) - ts(row["activity_start"]) != cadence for name in ("country", "asn") for row in tables[name]):
        raise ValueError("活动区间长度与标明的采样间隔不一致")
    windows = resolve_windows(manifest, rows, config)
    annotations = config.get("annotations", {})
    if not isinstance(annotations, dict) or any(not isinstance(metrics, dict) for metrics in annotations.values()):
        raise ValueError("annotations 必须按图 ID 和指标组织")
    consumed_annotations = set()
    def selectors(chart_id, metric):
        key = (chart_id, metric)
        consumed_annotations.add(key)
        return annotations.get(chart_id, {}).get(metric)
    transition = next(f for f in analysis["facts"] if f["kind"] == "prefix_transitions")
    values = transition["values"]
    counts = [values[k] for k in ("R_to_R", "L_to_R", "R_to_L", "L_to_L", "unknown_any_prefixes")]
    if sum(counts) != values["baseline_prefixes"] or any(n < 0 for n in counts):
        raise ValueError("状态转移与固定对象分母不闭合")
    renderer = ReportCharts(font_path)
    figures, prepared = [], []
    interval = f"{cadence // 60} 分钟" if cadence % 60 == 0 else f"{cadence} 秒"
    all_window = {"start": scope["start"], "end": scope["end"], "boundary": "[start,end] 实际绘图坐标", "role": "overview"}
    main_is_zoom = windows["main_window"]["role"] == "local_zoom"
    for chart_id, title, name, window in (
        ("timeline", "BGP 可见 IPv4 地址空间与路由更新", "01_BGP地址空间与路由更新", all_window),
        ("timeline_zoom", "局部放大：地址空间变化与路由更新" if main_is_zoom else "观察期总览：地址空间与路由更新",
         "03_主事件局部放大" if main_is_zoom else "03_观察期总览", windows["main_window"]),
    ):
        subtitle = f"{scope['collector'].upper()} · UTC {human_time(window['start'])} — {human_time(window['end'])}"
        drawing = renderer.drawing(1200, 1080, title, subtitle)
        panels = []
        for metric, panel_title, y in (("resource", "可见 IPv4 /24 地址块数 · 局部纵轴", 715),
                                        ("announce", f"路由通告（条 / {interval}）", 405),
                                        ("withdraw", f"路由撤回（条 / {interval}）", 95)):
            mode = "activity" if metric != "resource" else ("zoom" if window["role"] == "local_zoom" else "resource")
            panels.append(renderer.panel(drawing, rows, metric, cadence, window, (100, y, 1030, 185), panel_title, mode, selectors(chart_id, metric)))
        renderer.label(drawing, 70, 29, "UTC 时间轴；地址块数取实际末态，通告与撤回取区间中点。仅连接同来源段且连续采样的点。", 13, renderer.gray)
        figures.append({"id": chart_id, "question": "地址空间和路由更新在何时变化？", "family": "三面板时序线图", "panels": panels,
                        "role": window["role"], "window": window, "width": drawing.width, "height": drawing.height, "activity_placement": "实际区间中点"})
        period_label = "局部放大" if window["role"] == "local_zoom" else "观察期总览"
        caption = f"{period_label}：UTC {human_time(window['start'])} — {human_time(window['end'])}。"
        caption += "可见 IPv4 地址空间按 /24 地址块计数；路由通告、撤回按输入区间内的已接受路由元素计数。局部纵轴已标明，缺口留空。"
        prepared.append((drawing, name, {"id": chart_id, "question": "q_resource", "title": title, "caption": caption,
                                       "role": window["role"], "window": window}))

    # 五类标签独立放在条形左侧，小数值和零值同样有可见的完整类别与数量。
    from reportlab.graphics.shapes import Line, Rect
    title = "固定前缀在两次观测中的 BGP 可见性"
    before, after = transition["time_window"]["start"], transition["time_window"]["end"]
    drawing = renderer.drawing(1200, 680, title, f"UTC {human_time(before)} → {human_time(after)} · 固定前缀 {values['baseline_prefixes']:,} 个")
    labels = ["两次均在多数对等体上可见（R→R）", "第二次在多数对等体上可见（L→R）", "第二次未在多数对等体上可见（R→L）",
              "两次均未在多数对等体上可见（L→L）", "至少一次状态未知（Unknown）"]
    maximum = max(max(counts) * 1.12, 1)
    for i, (count, label) in enumerate(zip(counts, labels)):
        y = 492 - i * 64
        renderer.label(drawing, 70, y + 11, label, 17)
        color = renderer.gray if i == 4 else renderer.orange if i in (1, 2) else renderer.blue
        drawing.add(Rect(455, y, 640 * count / maximum, 37, fillColor=color, strokeColor=None))
        renderer.label(drawing, 465 + 640 * count / maximum, y + 10, f"{count:,}", 17)
    drawing.add(Line(455, 224, 455, 538, strokeColor=renderer.gray, strokeWidth=.7))
    renderer.label(drawing, 455, 204, "0", 12, renderer.gray, "middle")
    renderer.label(drawing, 1075, 204, "单位：精确前缀对象（个）", 13, renderer.gray, "end")
    renderer.label(drawing, 70, 151, f"R：原起源路由在至少 {values['majority_threshold']}/{values['fixed_endpoint_count']} 个固定对等体上可见；L：不足该数，包含部分可见与完全不可见。", 14)
    renderer.label(drawing, 70, 118, f"基线时刻：UTC {human_time(transition['population']['baseline_at'])}。未知状态保留在固定分母内。", 14)
    renderer.label(drawing, 70, 77, "固定前缀及后态保存范围按输入定义；精确前缀对象数与 /24 地址块数分别计量。", 13, renderer.gray)
    figures.append({"id": "transitions", "question": "固定前缀的四种已知配对及未知各有多少？", "family": "水平条形图，零基线", "counts": counts,
                    "labels": labels, "denominator": values["baseline_prefixes"], "before": before, "after": after, "fact_id": transition["id"], "width": 1200, "height": 680})
    prepared.insert(1, (drawing, "02_固定前缀可见性变化", {"id": "transitions", "question": "q_objects", "title": title, "caption": "同一固定前缀集合和原起源可见性阈值，比较图中列出的两个实际时刻；四种已知配对与至少一次未知的总数等于基线分母。"}))

    groups = {}
    for row in tables["asn"]:
        groups.setdefault(str(row["entity"]), []).append(row)
    selected = config.get("network_asns", sorted(groups, key=int))
    if not isinstance(selected, list) or len({str(a) for a in selected}) != len(selected) or any(str(a) not in groups for a in selected):
        raise ValueError("network_asns 必须是不重复、实际已提供的 ASN 列表")
    selected = [str(a) for a in selected]
    metadata = {str(row["asn"]): row for row in tables["metadata"]}
    for offset in range(0, len(selected), 8):
        page_asns = selected[offset:offset + 8]
        chart_id = "network_followup" + (f"_{offset // 8 + 1}" if offset else "")
        window = windows["network_window"]
        role = window["role"]
        period_label = {"followup": "后续时段", "selected_period": "选定时段", "observation_period": "观察期"}[role]
        title = f"各网络{period_label}的 BGP 可见 IPv4 地址空间"
        actual_range = f"UTC {human_time(window['start'])} — {human_time(window['end'])}"
        height = 165 + 335 * math.ceil(len(page_asns) / 2)
        drawing = renderer.drawing(1200, height, title, f"{actual_range} · 每个网络独立局部纵轴，单位为 /24 地址块")
        panels = []
        for i, asn in enumerate(page_asns):
            x, y = 90 + (i % 2) * 585, height - 385 - (i // 2) * 335
            as_name = metadata.get(asn, {}).get("as_name") or "名称 Unknown"
            panel_title = f"{as_name}（AS{asn}）"
            panel = renderer.panel(drawing, groups[asn], "resource", cadence, window, (x, y, 465, 175), panel_title,
                                   "network", selectors(f"network_followup:{asn}", "resource"))
            panel.update(asn=asn, as_name=as_name)
            panels.append(panel)
        renderer.label(drawing, 70, 25, "各面板纵轴独立，比较以标注的实际数值为准；缺测断线，孤立样本保留为点。名称来自输入静态元数据。", 12, renderer.gray)
        figures.append({"id": chart_id, "question": f"已有各网络在{period_label}内怎样变化？", "family": "逐网络分面时序图", "panels": panels,
                        "role": role, "window": window, "declared_event_window": windows["declared_event_window"], "width": 1200, "height": height})
        role_caption = f"{period_label}：{actual_range}。"
        if role == "followup":
            role_caption += f"“后续”以输入声明事件窗的结束（UTC {human_time(windows['declared_event_window']['end'])}）为界；该边界是分析设定。"
        filename = "04_逐网络" + ("后续变化" if role == "followup" else period_label)
        prepared.append((drawing, filename + (('_' + str(offset // 8 + 1)) if offset else ''), {"id": chart_id, "question": "q_network", "title": title,
                         "role": role, "window": window,
                         "caption": role_caption + "逐网络显示实际样本；各面板采用独立局部纵轴以辨认小变化，不能按视觉起伏比较规模。名称仅为输入静态参考，历史身份适用性沿用元数据。"}))
    if any((chart_id, metric) not in consumed_annotations for chart_id, metrics in annotations.items() for metric in metrics):
        raise ValueError("标注配置引用未生成的图或指标")

    # 所有图通过输入和标注核验后才落盘，生成回执保留唯一入口与来源摘要。
    out.mkdir(parents=True, exist_ok=True)
    charts = [dict(meta, **renderer.export(drawing, out, name)) for drawing, name, meta in prepared]
    contract = {"status": "图表已生成，独立视觉审阅待完成", "renderer": "reportlab.graphics + PDFium PNG", "analysis_sha256": analysis_sha,
                "bundle_manifest_sha256": sha(manifest_raw), "source_country_sha256": table_hashes["country"], "source_country_rows": len(rows),
                "source_table_hashes": table_hashes, "scope": scope, "windows": windows,
                "gap_rule": "仅连接同 segment 且相邻实际 at 等于 cadence 的点；空值断线；活动区间还须首尾相接；孤立样本保留为点",
                "palette": {"address_space_announce": "#214F72", "withdraw_change": "#B87937", "unknown": "#7C8992"},
                "figures": figures, "visual_review": "pending"}
    output = {"schema_version": 1, "analysis_sha256": analysis_sha, "bundle_manifest_sha256": sha(manifest_raw), "charts": charts,
              "gap_audit": {p["metric"]: p["audit"] for p in figures[0]["panels"]}, "contract_file": "chart_contract.json", "visual_review": "pending",
              "receipt_file": "generation_receipt.json"}
    receipt = {"status": "charts_generated_visual_review_pending", "entrypoint": str(Path(__file__).resolve()), "entrypoint_sha256": sha(Path(__file__).read_bytes()),
               "bundle": str(bundle.resolve()), "analysis": str(analysis_path.resolve()), "analysis_sha256": analysis_sha, "bundle_manifest_sha256": sha(manifest_raw),
               "config": config, "font": str(font_path), "font_sha256": sha(font_path.read_bytes()), "renderer": contract["renderer"], "same_drawing_for_svg_and_png": True,
               "outputs": charts, "visual_review": "pending"}
    for name, data in (("chart_contract.json", contract), ("charts.json", output), ("generation_receipt.json", receipt)):
        (out / name).write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return output


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle", type=Path, required=True)
    parser.add_argument("--analysis", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--font", type=Path, default=Path("/System/Library/Fonts/Supplemental/Arial Unicode.ttf"))
    parser.add_argument("--config", type=Path, help="可选 JSON：main_window、followup_window 或 network_window 含 start、end、reason；main_window 须为全观察期的严格子窗，默认窗覆盖全期时显示为总览；后两者互斥，followup_window 仅用于声明事件窗结束之后，network_window 可选任意时段；network_asns 选择网络；annotations[图ID][指标] 用 row_id 或 at 选行。图窗含两端实际坐标。")
    args = parser.parse_args()
    config = json.loads(args.config.read_text()) if args.config else {}
    result = generate(args.bundle, args.analysis, args.out, args.font, config)
    print(json.dumps({"status": "charts_generated_visual_review_pending", "out": str(args.out), "charts": len(result["charts"]), "receipt": "generation_receipt.json"}, ensure_ascii=False))


if __name__ == "__main__":
    main()
