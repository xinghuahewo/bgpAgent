#!/usr/bin/env python3
"""BGP 研究报告的事实绑定、结构校验和离线装配；不调用模型。"""
from __future__ import annotations

import argparse
import base64
import hashlib
import html
import json
import math
import os
import re
import statistics
import sys
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote

MAX_BYTES = 16 * 1024 * 1024
TOKEN = re.compile(r"\{\{([A-Za-z0-9_.:-]+)#(/[^{}|]*)(?:\|(raw|number|integer|fixed2|percent2|change|unit|observation|observation_prose|window|quantity|utc|asn|prefix_basis|category_comparison))?\}\}")
FORMATS = {"raw", "number", "integer", "fixed2", "percent2", "change", "unit", "observation", "observation_prose", "window", "quantity", "utc", "asn", "prefix_basis", "category_comparison"}
# 仅识别已出现的零表承诺句式；真实表的类型对应由显式 table_refs 校验，不推断任意中文含义。
TABLE_PROMISE = re.compile(r"(?<!可)(?:详见|参见|见)(?:表格|[^，。；！？\n]{0,12}表)|由[^，。；！？\n]{1,12}表[^，。；！？\n]{0,8}(?:给出|列出|展示)")
UNITS = {"ipv4_24_covered_block": "个 IPv4 /24 地址块", "accepted_route_element": "条 BGP 通告/撤回记录", "observed_row": "条实际记录", "ratio": "倍", "exact_prefix": "个精确前缀", "exact_prefix_x_endpoint": "组前缀 × 端点配对", "selected_AS": "个所选起源 AS", "endpoint": "个端点", "peer_asn": "个 peer ASN", "asn": "个 AS"}
QUESTION_TITLES = {"q_scope": "观察范围", "q_activity": "通告与撤回", "q_resource": "全国路由变化", "q_network": "网络差异", "q_objects": "固定前缀的前后状态", "q_paths": "同端点路径变化", "q_mechanism": "解释范围"}
DISPLAY_TERMS = {'two_discrete_snapshots': '两个离散观察时点',
                 'resources (start,end]': '资源时点按左开右闭窗口选取',
                 'activity [start,end)': '活动区间按左闭右开窗口选取',
                 'activity [start,end); resources (start,end]': '活动按左闭右开区间、资源时点按左开右闭窗口选取',
                 'endpoint_state_transitions_not_raw_announce_or_withdraw': '逐端点状态变化，不代表原始通告或撤回记录'}


class Invalid(ValueError):
    pass


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def load(path):
    path = Path(path)
    if path.stat().st_size > MAX_BYTES:
        raise Invalid(f"输入超过本工具大小上限：{path}")
    raw = path.read_bytes()
    return json.loads(raw), digest(raw)


def load_analysis(path):
    data, sha = load(path)
    sidecars = {}
    for rid, ref in data.get("source_refs", {}).items():
        location = ref.get("row_ids_location")
        if not location:
            continue
        target = Path(location["file"])
        if not target.is_absolute():
            target = Path(path).resolve().parent / target
        target = target.resolve()
        if target not in sidecars:
            sidecars[target] = load(target)
        content, actual_sha = sidecars[target]
        if actual_sha != location.get("sha256"):
            raise Invalid("来源行索引附件哈希已变化")
        entry = content.get(location.get("ref_id"))
        if not entry or location.get("ref_id") != rid:
            raise Invalid("来源行索引附件中缺少对应引用")
        for key in ("table_id", "row_count", "selection_sha256"):
            if entry.get(key) != ref.get(key):
                raise Invalid("来源行索引附件与摘要不一致")
        rows = entry.get("row_ids", [])
        row_sha = digest(json.dumps(rows, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode())
        if len(rows) != ref["row_count"] or row_sha != ref["selection_sha256"]:
            raise Invalid("来源行索引内容与选择摘要不一致")
        location["file"] = str(target)
    for attachment in data.get("attachments", {}).values():
        target = Path(attachment["file"])
        if not target.is_absolute():
            target = Path(path).resolve().parent / target
        target = target.resolve()
        _, actual_sha = load(target)
        if actual_sha != attachment.get("sha256"):
            raise Invalid("分析明细附件哈希已变化")
        attachment["file"] = str(target)
    audit_bound_sources(data)
    return data, sha


def dump(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        raise Invalid(f"输出已经存在，请使用新的路径：{path}")
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n")


def pointer(obj, path):
    if not path.startswith("/"):
        raise Invalid(f"字段引用必须使用 JSON Pointer：{path}")
    for key in path[1:].split("/"):
        key = key.replace("~1", "/").replace("~0", "~")
        try:
            obj = obj[int(key)] if isinstance(obj, list) and key.isdigit() else obj[key]
        except (KeyError, IndexError, TypeError, ValueError) as exc:
            raise Invalid(f"字段不存在：{path}") from exc
    return obj


def formatted(value, fmt="raw"):
    if value is None:
        return "Unknown"
    if fmt == "raw":
        return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, allow_nan=False)
    if fmt == "unit":
        if not isinstance(value, str) or value not in UNITS:
            raise Invalid("unit 只接受已定义的单位枚举")
        return UNITS[value]
    if fmt == "utc":
        return as_utc(value).strftime('%Y-%m-%d %H:%M:%S UTC')
    if fmt == 'prefix_basis':
        if not isinstance(value, dict) or value.get('type') != 'prefix_comparison_basis':
            raise Invalid('prefix_basis 只接受固定集合基线与实际配对时点对象')
        return (f"固定对象集合基线为 {prose_utc(value['baseline_at'])}；实际状态配对为 "
                f"{prose_utc(value['before_at'])} 与 {prose_utc(value['after_at'])}")
    if fmt == 'category_comparison':
        if not isinstance(value, dict) or value.get('type') != 'category_comparison':
            raise Invalid('category_comparison 只接受含具名分母、分类分项和最大项的比较对象')
        # 最大类别不自动称为多数；并列和空集合按事实给出的关系展示。
        prefix = value['population_label'] + '（分母 ' + formatted(value['denominator'], 'number') + ' 个精确前缀）'
        if value['largest_relation'] == 'empty_population':
            return prefix + '为空，最大类别和份额为 Unknown'
        labels = '、'.join(value['category_labels'][key] for key in value['largest_categories'])
        relation = '并列最大类别为' if value['largest_relation'] == 'tied_largest' else '最大类别为'
        each = '各 ' if value['largest_relation'] == 'tied_largest' else ''
        return (prefix + '中，' + relation + labels + '，' + each + formatted(value['largest_count'], 'number')
                + ' 个精确前缀（' + each + formatted(value['largest_fraction'], 'percent2') + '）')
    if fmt == "window":
        if not isinstance(value, dict) or not all(k in value for k in ('start', 'end', 'boundary')):
            raise Invalid('window 需要包含起止和开闭边界的窗口对象')
        return f"{formatted(value['start'], 'utc')} 至 {formatted(value['end'], 'utc')}（{DISPLAY_TERMS.get(value['boundary'], value['boundary'])}）"
    if fmt in ("observation", "observation_prose"):
        if not isinstance(value, dict) or value.get('type') != 'observation':
            raise Invalid('observation 只接受含源行、时刻、值和单位的观察对象')
        # 整条记录仍一起绑定；只为作者提供值在前的短语，时刻与完整区间不允许拆抄。
        unit = {'announce': '条通告记录', 'withdraw': '条撤回记录'}.get(value['metric'], formatted(value['unit'], 'unit'))
        if fmt == 'observation_prose':
            when = prose_utc(value['at'])
            if value['metric'] in ('announce', 'withdraw'):
                when = f"{prose_utc(value['activity_start'])} 至 {prose_utc(value['activity_end'])}，左闭右开"
            return f"{formatted(value['value'], 'number')} {unit}（{when}）"
        at = formatted(value['at'], 'utc')
        if value['metric'] in ('announce', 'withdraw'):
            at = f"[{formatted(value['activity_start'], 'utc')}, {formatted(value['activity_end'], 'utc')})"
        return f"{at}：{formatted(value['value'], 'number')} {unit}"
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise Invalid(f"{fmt} 只接受有限数值")
    if fmt == "integer":
        if value != int(value):
            raise Invalid("integer 不允许把小数舍入成整数")
        return f"{int(value):,}"
    if fmt == 'asn':
        if value != int(value):
            raise Invalid('asn 必须为整数')
        return f'AS{int(value)}'
    if fmt == "fixed2":
        return f"{value:,.2f}"
    if fmt == "percent2":
        return f"{value * 100:,.2f}%"
    if fmt == "change":
        # 有符号相对变化一次生成方向和正幅度；零、微小变化和未知各自保留。
        if value == 0:
            return '不变'
        direction = '上升' if value > 0 else '下降'
        magnitude = f'{abs(value) * 100:,.2f}'
        return direction + ('不足 0.01%' if magnitude == '0.00' else ' ' + magnitude + '%')
    return f"{value:,}"


def plain_text(value, label):
    if not isinstance(value, str) or not value.strip():
        raise Invalid(f"{label} 必须为非空文字")
    residual = TOKEN.sub("", value)
    if "{{" in residual or "}}" in residual:
        raise Invalid(f"{label} 包含不合法的字段插值")
    # IPv4、IPv6 与地址块单位是固定技术术语，不是作者手填的统计数。
    residual = re.sub(r'IPv[46]|/(?:24|48)(?![0-9])', '', residual)
    match = re.search(r"[0-9０-９]", residual)
    if match:
        # 只补定位与已有绑定提示，不放宽数值护栏；作者可在原段落中逐处修正。
        fragment = residual[max(0, match.start() - 20):match.end() + 36].replace('\n', ' ')
        hint = ('；采集器标识可用 {{scope#/values/collector}}，独立两窗卡用对应短名的 #/population/collector'
                if re.search(r'RRC\s*[0-9]+', residual, re.IGNORECASE) else '')
        raise Invalid(f"{label} 含未绑定的数字，片段：{fragment!r}；请用事实字段插值{hint}")
    if "待填写" in residual:
        raise Invalid(f"{label} 仍有待填写占位")


def as_utc(value):
    result = datetime.fromisoformat(str(value).replace('Z', '+00:00'))
    if result.tzinfo is None:
        raise Invalid('证据时刻必须有时区')
    return result.astimezone(timezone.utc)


def prose_utc(value):
    # 整分不重复无意义的秒；非整分和小数秒保持原时刻精度，始终保留日期与 UTC。
    at = as_utc(value)
    text = at.strftime('%Y-%m-%d %H:%M')
    if at.second or at.microsecond:
        text += f':{at.second:02d}'
        if at.microsecond:
            text += '.' + f'{at.microsecond:06d}'.rstrip('0')
    return text + ' UTC'


def check_partition(values):
    # 已知四分项与 Unknown 分别闭合，防止把遗漏的一项吞进配对总数。
    keys = ('R_to_R', 'L_to_R', 'R_to_L', 'L_to_L')
    if not all(type(values.get(k)) is int and values[k] >= 0 for k in (*keys, 'paired_known_prefixes', 'unknown_any_prefixes', 'baseline_prefixes')):
        raise Invalid('前缀分项必须是非负整数')
    if sum(values[k] for k in keys) != values['paired_known_prefixes']:
        raise Invalid('前缀四类已知分项没有闭合到可配对数')
    if values['paired_known_prefixes'] + values['unknown_any_prefixes'] != values['baseline_prefixes']:
        raise Invalid('已知配对与 Unknown 没有闭合到基线数')
    if sum(values.get('unknown_transition_counts', {}).values()) != values['unknown_any_prefixes']:
        raise Invalid('Unknown 转移分项没有闭合')


def check_fact_math(f):
    values = f['values']
    if f['kind'] in ('prefix_transitions', 'prefix_transitions_by_as') and 'baseline_prefixes' in values:
        if f['unit'] != 'exact_prefix':
            raise Invalid('固定对象分项的单位必须是精确前缀')
        check_partition(values)
        if 'category_comparisons' in values:
            from bgp_report_workflow import prefix_category_comparisons
            if values['category_comparisons'] != prefix_category_comparisons(values):
                raise Invalid('前缀分类比较的具名分母、分项、份额或最大项与计数不一致')
    if f['kind'] == 'network_comparison' and 'event_status' in values:
        if f['unit'] != 'ipv4_24_covered_block' or f['time_window'] != values['event_window']:
            raise Invalid('网络统计的单位或事件窗口不一致')
        ref, low = values['reference_median'], values['event_distribution']['minimum']
        expected = ('unknown' if ref is None or low is None else 'no_observed_decline' if low >= ref
                    else 'decline_then_reobserved' if values['event_reobserved'] else 'decline_not_reobserved')
        if values['event_status'] != expected:
            raise Invalid('网络下降和再观测状态与参照、最低值不相符')
    if f['kind'] == 'activity_comparison' and 'relative_increase' in values:
        ratio, increase = values['event_max_to_reference_max'], values['relative_increase']
        if (ratio is None) != (increase is None) or (ratio is not None and not math.isclose(increase, ratio - 1)):
            raise Invalid('峰值比值与相对增量不相符')
    if f['kind'] == 'path_comparison' and 'endpoint_pair_count' in f['population']:
        pop = f['population']
        if f['unit'] != 'exact_prefix_x_endpoint' or pop['endpoint_pair_count'] != pop['prefix_count'] * pop['endpoint_count']:
            raise Invalid('路径配对的对象单位或分母不一致')
        groups = values['counts_by_membership'].values()
        if sum(g['endpoint_pairs'] for g in groups) != pop['endpoint_pair_count']:
            raise Invalid('路径分组没有闭合到前缀乘端点的配对数')
        for group in values['counts_by_membership'].values():
            if sum(group['counts'].values()) != group['endpoint_pairs']:
                raise Invalid('路径分类分项没有闭合')


def audit_bound_sources(analysis):
    # 只读冻结 bundle，先核哈希和行集合，再核观察绑定与受支持的统计窗口。
    # 这些是数值与来源校核，不是对自然语言、代表性或因果的证明。
    binding = analysis.get('input_bundle')
    if not binding or not binding.get('directory'):
        return {'status': 'legacy_source_ids_only'}
    root = Path(binding['directory']).resolve()
    manifest, manifest_sha = load(root / 'manifest.json')
    hashes = analysis['input']['hashes']
    if manifest_sha != hashes.get('manifest') or manifest['tables'] != binding['tables']:
        raise Invalid('分析绑定的输入清单或表目录已变化')
    if manifest['scope'] != analysis['input']['scope'] or manifest['parameters'] != analysis['input']['parameters']:
        raise Invalid('分析范围或统计参数与冻结输入清单不同')
    tables, indexes = {}, {}
    for name, spec in binding['tables'].items():
        path = (root / spec['file']).resolve()
        if path.parent != root:
            raise Invalid('输入表路径逃出已绑定 bundle')
        table, actual = load(path)
        if actual != spec['sha256'] or actual != hashes['tables'][name]:
            raise Invalid('分析绑定的输入表哈希已变化')
        tables[name] = table
        rows = table['before'] + table['after'] if name == 'path_states' else table
        indexes[name] = {r['row_id']: r for r in rows}
        if len(indexes[name]) != len(rows):
            raise Invalid('来源表存在重复 row_id')
    selections, sidecars = {}, {}
    for rid, source in analysis['source_refs'].items():
        table = source['table_id']
        if table not in indexes:
            raise Invalid('来源引用指向未绑定表')
        ids = source.get('row_ids')
        if ids is None:
            location = source['row_ids_location']
            path = Path(location['file'])
            if path not in sidecars:
                sidecars[path] = load(path)
            values, sha = sidecars[path]
            if sha != location['sha256']:
                raise Invalid('来源行索引哈希已变化')
            ids = values[rid]['row_ids']
        if any(row_id not in indexes[table] for row_id in ids):
            raise Invalid('来源行引用在已绑定表中不存在')
        selection_sha = digest(json.dumps(ids, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode())
        if source.get('row_count') != len(ids) or source.get('selection_sha256') != selection_sha:
            raise Invalid('来源行集合与行数或选择摘要不符')
        selections[rid] = [indexes[table][row_id] for row_id in ids]

    def compare_distribution(values, rows):
        known = sorted(r['resource'] for r in rows if r['resource'] is not None)
        expected = dict(observed_rows=len(rows), known_values=len(known), missing_values=len(rows)-len(known),
                        minimum=known[0] if known else None, maximum=known[-1] if known else None,
                        median=statistics.median(known) if known else None,
                        p95=known[math.ceil(.95*len(known))-1] if known else None)
        if any(values.get(k) != value for k, value in expected.items()):
            raise Invalid('资源分布与声明窗口内来源行不一致')

    for f in analysis['facts']:
        check_fact_math(f)
        sources = {analysis['source_refs'][rid]['table_id'] for rid in f['source_refs']}
        rows = {r['row_id']: r for rid in f['source_refs'] for r in selections[rid]}
        def walk(value):
            if isinstance(value, list):
                for item in value: walk(item)
            elif isinstance(value, dict):
                if value.get('type') == 'observation':
                    row = rows.get(value.get('row_id'))
                    metric = value.get('metric')
                    unit = 'ipv4_24_covered_block' if metric == 'resource' else 'accepted_route_element'
                    if (row is None or metric not in ('resource', 'announce', 'withdraw') or value.get('unit') != unit
                            or any(value.get(k) != row.get(k) for k in ('at', 'activity_start', 'activity_end'))
                            or value.get('value') != row.get(metric)):
                        raise Invalid('观察的时刻、值、单位与来源行不一致')
                for item in value.values(): walk(item)
        walk(f['values'])
        kind, values = f['kind'], f['values']
        resource_rows = sorted((r for r in rows.values() if 'resource' in r), key=lambda r: r['at'])
        if kind == 'network_comparison':
            if 'asn' not in sources or any(r['entity'] != str(f['population']['asn']) for r in resource_rows):
                raise Invalid('网络事实混入其他对象或来源表')
            start, end = map(as_utc, (f['time_window']['start'], f['time_window']['end']))
            configured_start = as_utc(manifest['scope']['event_date'] + 'T00:00:00Z')
            configured_end = min(configured_start + timedelta(days=manifest['parameters']['event_window_days']), as_utc(manifest['scope']['end']))
            if (start, end) != (configured_start, configured_end):
                raise Invalid('网络事件窗口与冻结配置不一致')
            ev = [r for r in resource_rows if start < as_utc(r['at']) <= end]
            compare_distribution(values['event_distribution'], ev)
            if 'reference_window' in values:
                a, b = map(as_utc, (values['reference_window']['start'], values['reference_window']['end']))
                if (a, b) != (configured_start - timedelta(days=1), configured_start):
                    raise Invalid('网络参照窗口与配置的前一日不一致')
                rr = [r for r in resource_rows if a < as_utc(r['at']) <= b]
                if values['event_samples'] != len(ev) or values['actual_samples'] != len(resource_rows):
                    raise Invalid('网络样本数混用了事件窗与全观察窗')
                known = [r['resource'] for r in rr if r['resource'] is not None]
                if values['reference_median'] is not None and (not known or values['reference_median'] != statistics.median(known)):
                    raise Invalid('网络参照值与参照窗口来源不一致')
                low = next((r for r in ev if r['resource'] is not None and r['resource'] == values['event_distribution']['minimum']), None)
                if (values['low_observation']['row_id'] if values['low_observation'] else None) != (low['row_id'] if low else None):
                    raise Invalid('事件最低值没有绑定到正确的首次实际观察')
                ref = values['reference_median']
                back = next((r for r in ev if low and ref is not None and low['resource'] < ref and r['at'] > low['at'] and r['resource'] is not None and r['resource'] >= ref), None)
                if (values['event_reobserved']['row_id'] if values['event_reobserved'] else None) != (back['row_id'] if back else None):
                    raise Invalid('事件窗再见参照的时点或状态与来源不符')
                state_text = {'unknown': 'Unknown', 'no_observed_decline': '事件窗内已记录值未低于参照',
                              'decline_then_reobserved': '事件最低点后已再次观测到达到参照值',
                              'decline_not_reobserved': '事件最低点后未再次观测到达到参照值'}
                if values['event_status_text'] != state_text[values['event_status']]:
                    raise Invalid('网络状态用语与已计算的下降状态不同')
        elif kind == 'resource_calendar_day':
            # 先核资源日期合同，再将实际成员与整张原表同日集合对账；等量替换午夜行也必须拒绝。
            a = as_utc(values['day'] + 'T00:00:00Z'); b = a + timedelta(days=1)
            tw = f['time_window']
            if (sources != {'country'} or f['population'] != {'series': 'country'}
                    or f['metric'] != 'resource' or f['unit'] != 'ipv4_24_covered_block'
                    or values['basis'] != 'resource_at_utc_date' or tw['boundary'] != '[start,end)'
                    or tw['timezone'] != 'UTC' or (as_utc(tw['start']), as_utc(tw['end'])) != (a, b)):
                raise Invalid('资源日卡的对象、单位或 UTC 归日窗口不一致')
            expected = [r for r in tables['country'] if a <= as_utc(r['at']) < b]
            if set(rows) != {r['row_id'] for r in expected}:
                raise Invalid('资源日卡来源成员与 at 日期的完整原行集合不一致')
            compare_distribution(values, expected)
        elif kind in ('resource_daily', 'resource_extrema', 'window_summary', 'low_window_summary'):
            compare_distribution(values, resource_rows)
            a, b = map(as_utc, (f['time_window']['start'], f['time_window']['end']))
            boundary = f['time_window']['boundary']
            left_open = 'resources (start,end]' in boundary
            if any(not ((a < as_utc(r['at']) if left_open else a <= as_utc(r['at'])) and as_utc(r['at']) <= b) for r in resource_rows):
                raise Invalid('资源来源行落在声明窗口之外')
        elif kind == 'resource_followup':
            a, b = map(as_utc, (f['time_window']['start'], f['time_window']['end']))
            compare_distribution(values, [r for r in resource_rows if a < as_utc(r['at']) <= b])
            for day in values['daily_by_resource_at']:
                compare_distribution(day, [r for r in resource_rows if as_utc(r['at']).date().isoformat() == day['day']])
        elif kind == 'two_window_comparison':
            # 校验两边仍来自声明的同一对象，不能靠修改参照中位数或来源标签混入全国量。
            from bgp_report_workflow import comparison_values
            pop=f['population'];series=pop['series'];entity=pop['entity'];metric=f['metric']
            expected_entity='country' if series=='country' else str(pop.get('asn'))
            expected_unit='ipv4_24_covered_block' if metric=='resource' else 'accepted_route_element'
            if (series not in ('country','asn') or entity!=expected_entity or pop['collector']!=manifest['scope']['collector']
                    or sources!={series} or f['unit']!=expected_unit or metric not in ('resource','announce','withdraw')):
                raise Invalid('两窗比较的对象、采集器、指标单位或来源表不一致')
            windows=f['time_window'];refwin=windows['reference'];cmpwin=windows['comparison']
            for window in (refwin,cmpwin):
                if not as_utc(manifest['scope']['start'])<=as_utc(window['start'])<as_utc(window['end'])<=as_utc(manifest['scope']['end']):
                    raise Invalid('两窗比较超出冻结输入的声明范围')
            expected,rr,cr=comparison_values([r for r in tables[series] if r['entity']==entity],refwin['start'],refwin['end'],
                                            cmpwin['start'],cmpwin['end'],metric,manifest['parameters']['cadence_seconds'])
            for role,selected in (('reference',rr),('comparison',cr)):
                source_ref=values[role].get('source_ref')
                if source_ref not in f['source_refs'] or {r['row_id'] for r in selections[source_ref]}!={r['row_id'] for r in selected}:
                    raise Invalid('两窗比较的分窗来源行与声明对象、窗口不同')
                expected[role]['source_ref']=source_ref
            if expected!=values or windows!={role:expected[role]['time_window'] for role in ('reference','comparison')}:
                raise Invalid('两窗比较的统计、同对象参照或完整窗口资格与来源不一致')
        if kind in ('prefix_transitions', 'prefix_transitions_by_as'):
            snapshots = manifest['prefix_snapshots']
            if (f['population']['baseline_at'] != snapshots['baseline'] or f['time_window']['start'] != snapshots['before']
                    or f['time_window']['end'] != snapshots['after']):
                raise Invalid('固定前缀基线或两后态时点与冻结输入不符')
            # 新解释字段由既有状态和清单核对；历史分析缺少这些字段时仍保留原读取路径。
            from bgp_report_workflow import prefix_comparison_basis, prefix_category_comparisons
            if 'comparison_basis' in values and values['comparison_basis'] != prefix_comparison_basis(snapshots):
                raise Invalid('固定集合基线与实际配对时点说明不一致')
            if 'category_comparisons' in values and values['category_comparisons'] != prefix_category_comparisons(values):
                raise Invalid('前缀分类比较的具名分母、分项、份额或最大项不一致')
            selected = [r for r in rows.values() if 'prefix' in r and 'captured' in r]
            if len(selected) != values['baseline_prefixes']:
                raise Invalid('固定前缀分母与来源行数不一致')
            for before in 'RL':
                for after in 'RL':
                    if values[f'{before}_to_{after}'] != sum(r['before'] == before and r['after'] == after for r in selected):
                        raise Invalid('前缀配对分项与原始状态不一致')
    return {'status': 'bound_bundle_values_checked', 'table_count': len(tables)}


def analyze_contract(analysis):
    if analysis.get("schema_version") != 1:
        raise Invalid("只支持 analysis schema_version=1")
    if not isinstance(analysis.get("input", {}).get("hashes"), dict):
        raise Invalid("analysis 缺少 input.hashes")
    questions = {}
    for q in analysis.get("questions", []):
        if not q.get("id") or q["id"] in questions:
            raise Invalid("问题 ID 为空或重复")
        questions[q["id"]] = q
    if not questions:
        raise Invalid("analysis 必须提供 questions")
    facts = {}
    sources = analysis.get("source_refs", {})
    for f in analysis.get("facts", []):
        fid = f.get("id")
        if not isinstance(fid, str) or not re.fullmatch(r"[A-Za-z0-9_.:-]+", fid) or fid in facts:
            raise Invalid("事实 ID 不合法或重复")
        for key in ("kind", "question", "metric", "unit", "time_window", "population", "values", "source_refs", "limitations"):
            if key not in f:
                raise Invalid(f"事实 {fid} 缺少 {key}")
        if f["question"] not in questions:
            raise Invalid(f"事实 {fid} 引用未知问题")
        if not f["source_refs"] or any(ref not in sources for ref in f["source_refs"]):
            raise Invalid(f"事实 {fid} 来源不能解析")
        check_fact_math(f)
        facts[fid] = f
    unsupported = {}
    for u in analysis.get("unsupported_questions", []):
        qid = u.get("question")
        if qid not in questions or qid in unsupported:
            raise Invalid("unsupported 问题不合法或重复")
        if u.get("status") not in ("unsupported", "not_run") or not u.get("reason"):
            raise Invalid("unsupported 必须保留状态及原因")
        unsupported[qid] = u
    return questions, facts, unsupported


def merge_analysis(base_path, supplement_paths):
    """只合并同一基础包的显式补充；不编辑已冻结的分析文件。"""
    base, sha = load_analysis(base_path)
    analyze_contract(base)
    provenance = [{"path": str(Path(base_path).resolve()), "sha256": sha, "role": "analysis"}]
    for path in supplement_paths:
        extra, extra_sha = load_analysis(path)
        analyze_contract(extra)
        base_questions={q['id']:q for q in base['questions']}
        compatible_questions=all(q['id'] in base_questions and q==base_questions[q['id']] for q in extra['questions'])
        if extra["input"] != base["input"] or not compatible_questions:
            raise Invalid("补充分析的来源、范围、参数或问题合同与基础分析不同")
        known = {f["id"]: f for f in base["facts"]}
        for f in extra["facts"]:
            if f["id"] in known and known[f["id"]] != f:
                raise Invalid("相同事实 ID 出现不同内容")
            if f["id"] not in known:
                base["facts"].append(f)
        for rid, ref in extra["source_refs"].items():
            if rid in base["source_refs"]:
                prior = base["source_refs"][rid]
                without_location = lambda r: {k: v for k, v in r.items() if k != "row_ids_location"}
                if without_location(prior) != without_location(ref):
                    raise Invalid("相同来源 ID 出现不同选择内容")
            else:
                base["source_refs"][rid] = ref
        completed = {f["question"] for f in extra["facts"]}
        completed.update(u["question"] for u in extra["unsupported_questions"] if u["status"] == "unsupported")
        base["unsupported_questions"] = [u for u in base["unsupported_questions"] if not (u["status"] == "not_run" and u["question"] in completed)]
        for u in extra["unsupported_questions"]:
            if u not in base["unsupported_questions"]:
                base["unsupported_questions"].append(u)
        for key in ("selection_log", "candidate_windows"):
            for item in extra.get(key, []):
                if item not in base[key]:
                    base[key].append(item)
        for key, attachment in extra.get("attachments", {}).items():
            previous = base.setdefault("attachments", {}).get(key)
            if previous and previous["sha256"] != attachment["sha256"]:
                raise Invalid("同名明细附件内容冲突")
            base["attachments"][key] = attachment
        provenance.append({"path": str(Path(path).resolve()), "sha256": extra_sha, "role": "supplement"})
    base["assembly_merge_sources"] = provenance
    analyze_contract(base)
    return base


def leaves(value, path="", limit=100):
    result = []
    def walk(obj, p):
        if len(result) >= limit:
            return
        if isinstance(obj, dict):
            for k, v in obj.items():
                walk(v, p + "/" + str(k).replace("~", "~0").replace("/", "~1"))
        elif isinstance(obj, list):
            for i, v in enumerate(obj):
                walk(v, p + f"/{i}")
        else:
            result.append({"pointer": p, "value": obj})
    walk(value, path)
    return result


def mandatory_fact_ids(analysis):
    """报告比较必需的子类；候选仅取主规则首项，其余留给作者定向检查。"""
    required = {f["id"] for f in analysis["facts"] if f["kind"] in {
        "scope_audit", "activity_comparison", "resource_extrema", "resource_adjacent_changes",
        "network_comparison", "prefix_transitions", "prefix_transitions_by_as", "object_examples", "path_comparison"}}
    for candidate in analysis.get("candidate_windows", []):
        if candidate.get("primary_rule") and candidate.get("rank_within_rule") == 1 and candidate.get("summary_fact_id"):
            required.add(candidate["summary_fact_id"])
    return required


def catalog(analysis):
    qs, fs, us = analyze_contract(analysis)
    # 首条只用作导航；选例规则仍由 selection_log 和作者方案显式交代。
    first = {}
    for f in fs.values():
        first.setdefault(f["kind"], f)
    required = mandatory_fact_ids(analysis)
    return {
        "aliases": fact_aliases(analysis),
        "questions": [{**q, "fact_count": sum(f["question"] == qid for f in fs.values()),
                       "first_fact_per_kind": {k: f["id"] for k, f in first.items() if f["question"] == qid},
                       "required_kinds": sorted({f["kind"] for f in fs.values() if f["question"] == qid}),
                       "required_fact_ids": [f["id"] for f in fs.values() if f["question"] == qid and f["id"] in required],
                       "unavailable": us.get(qid)} for qid, q in qs.items()],
        "all_fact_index": [dict(question=f['question'], **fact_metadata(f)) for f in fs.values()],
        "facts": [{"id": f["id"], "question": f["question"], "kind": f["kind"],
                   "metric": f["metric"], "unit": f["unit"],
                   "fields": leaves(f["values"], "/values", limit=12), "limitations": f["limitations"],
                   **day_reading_note(f)} for f in first.values()],
        "candidate_windows": analysis.get("candidate_windows", []),
        "selection_log": analysis.get("selection_log", []),
        "field_listing_limit_per_fact": 12,
        "note": "全部事实提供紧凑索引；预览只展开每种 kind 首条少量字段。required_fact_ids 保留宣告/撤回比较、各已提供网络摘要、各规则选例及主规则首候选；并非全国代表性选择。用 fact --fact-id 定向阅读完整卡。结构覆盖不代表解释正确。",
    }


def day_reading_note(fact):
    # 目录给两套历史并存的日事实加明确标签；不改旧别名或任何旧值。
    notes = {'resource_daily': '活动来源日，资源边界 (start,end]；保留历史与参照用途。',
             'resource_calendar_day': '资源 at 的 UTC 日期，边界 [start,end)；新资源日表与正文共用。'}
    return {'reading_note': notes[fact['kind']]} if fact['kind'] in notes else {}


def fact_metadata(fact):
    return dict({k: fact[k] for k in ('id', 'kind', 'metric', 'unit', 'population', 'time_window')},
                **day_reading_note(fact))


def fact_aliases(analysis):
    # 给作者可读的短名，实际绑定仍保留事实 ID；短名不携带事件答案。
    aliases = {}
    counters = {}
    simple = {'scope_audit': 'scope', 'resource_extrema': 'resources',
              'resource_adjacent_changes': 'changes', 'resource_followup': 'followup',
              'prefix_transitions': 'objects', 'object_examples': 'object_selection',
              'path_comparison': 'paths'}
    for f in analysis['facts']:
        kind = f['kind']
        counters[kind] = counters.get(kind, 0) + 1
        alias = simple.get(kind, f'{kind}.{counters[kind]}')
        if kind == 'network_comparison': alias = f"network.AS{f['population']['asn']}"
        if kind == 'prefix_transitions_by_as': alias = f"objects.AS{f['population']['asn']}"
        if kind == 'activity_comparison': alias = 'activity.' + f['metric']
        if kind == 'resource_daily': alias = 'day.' + f['time_window']['start'][:10]
        if kind == 'resource_calendar_day': alias = 'resource_day.' + f['values']['day']
        if kind == 'two_window_comparison':
            entity='country' if f['population']['series']=='country' else 'AS'+str(f['population']['asn'])
            prefix=f"compare.{entity}.{f['metric']}"
            index=1
            while prefix+'.'+str(index) in aliases:index+=1
            alias=prefix+'.'+str(index)
        if alias in aliases:
            raise Invalid('事实短名冲突')
        aliases[alias] = f['id']
    return aliases


def field_unit(fact, path):
    leaf = path.rsplit('/', 1)[-1]
    if leaf in ('endpoint_count', 'fixed_endpoint_count', 'majority_threshold'): return 'endpoint'
    if leaf == 'peer_asn_count': return 'peer_asn'
    if leaf in ('endpoint_pairs', 'endpoint_pair_count') or '/counts/' in path: return 'exact_prefix_x_endpoint'
    if leaf in ('prefix_count', 'baseline_prefixes', 'paired_known_prefixes', 'unknown_any_prefixes'): return 'exact_prefix'
    if leaf in ('baseline_AS_count', 'AS_with_known_pairs', 'AS_with_L_to_R', 'AS_with_R_to_L'): return 'asn'
    return fact['unit']


def legacy_observation_replacement(fact,path):
    # 只列可明确替代的旧点字段；分布最小值、中位数、计数与窗口边界仍可正常引用。
    parts=path.strip('/').split('/');leaf=parts[-1]
    direct={'low_at':'low_observation','first_reobserved_at':'first_reobserved','first_reobserved_value':'first_reobserved',
            'previous_observation_at':'previous_observation','previous_observation_value':'previous_observation',
            'last_at':'last_observation','last_value':'last_observation','first_at':'first_observation',
            'actual_first_at':'first_observation','actual_last_at':'last_observation'}
    if leaf in direct:
        parent_path='/'+'/'.join(parts[:-1]);parent=pointer(fact,parent_path)
        if isinstance(parent,dict) and direct[leaf] in parent:return parent_path+'/'+direct[leaf]
    if 'extrema_observations' in parts and leaf in ('at','value','row_id'):
        index=parts.index('extrema_observations')
        return '/'+'/'.join(parts[:index]+[parts[index+1]+'_observation'])
    if 'maximum_observations' in parts and leaf in ('start','end','value','row_id') and 'maximum_observation' in fact['values']:
        return '/values/maximum_observation'
    if fact['kind']=='resource_adjacent_changes' and 'selected' in parts and 'observed_changes' in fact['values'] and leaf in ('before_at','after_at','before','after','before_row_id','after_row_id'):
        return '/values/observed_changes/'+parts[-2]+('/before' if leaf.startswith('before') else '/after')
    return None


def expand_template(template, fs, aliases, refs=None, strict_observations=False, label='正文'):
    plain_text(template, label)
    used = set()
    def replace(match):
        name, path, fmt = match.groups()
        fid = aliases.get(name, name)
        if fid not in fs or (refs is not None and fid not in refs):
            raise Invalid(f'插值事实 {name} 不存在或未列入当前引用')
        if not path.startswith(('/values/', '/population/', '/time_window/')) and path not in ('/unit', '/metric', '/time_window'):
            raise Invalid('只允许插值 values/population/time_window/unit/metric')
        fact = fs[fid]
        value = pointer(fact, path)
        # 新绑定稿的正文只接受标量或明确的展示格式；完整结构仍原样保留在事实附录。
        if strict_observations and (fmt is None or fmt == 'raw') and isinstance(value, (dict, list)):
            raise Invalid('已绑定新稿正文不能用 raw 展开 dict/list；观察用 observation_prose，路径等明细请选择真实表格块，完整结构见证据附录')
        if fmt == 'change' and path.rsplit('/', 1)[-1] not in ('relative_change', 'relative_increase'):
            raise Invalid('change 用于已定义的有符号相对变化 relative_change/relative_increase；不是降幅、倍数或份额')
        if strict_observations:
            replacement=legacy_observation_replacement(fact,path)
            if replacement:
                raise Invalid(f'已绑定新稿禁止拆抄旧观察字段 {path}；请用 {{{{{name}#{replacement}|observation}}}}')
        # 观察对象一旦存在，就必须整体渲染，避免把上一行时刻和下一行数值拼起来。
        parent_path = path.rsplit('/', 1)[0]
        parent = pointer(fact, parent_path) if parent_path else fact
        if isinstance(parent, dict) and parent.get('type') == 'observation':
            raise Invalid('请引用完整 observation 对象，不能拆开绑定时刻和值')
        if fact['kind'] == 'path_comparison' and isinstance(value, (int, float)) and (
                '/counts/' in path or path.rsplit('/', 1)[-1] in ('endpoint_pairs', 'endpoint_pair_count', 'endpoint_count', 'prefix_count', 'peer_asn_count')) and fmt != 'quantity':
            raise Invalid('路径对象数量须使用 quantity，区分前缀、端点、peer ASN 与配对记录')
        used.add(fid)
        if fmt == 'quantity':
            return f"{formatted(value, 'number')} {formatted(field_unit(fact, path), 'unit')}"
        return formatted(value, fmt or 'raw')
    try:
        expanded = TOKEN.sub(replace, template)
    except Invalid as exc:
        raise Invalid(f'{label}：{exc}') from exc
    # 仅封住已知的方向词加负百分比矛盾；普通有符号百分比和其他解释仍交给语义审阅。
    if strict_observations and re.search(r'(?:下降|上升)\s*(?:了\s*)?[-−]\s*\d[\d,]*(?:\.\d+)?\s*[%％]', expanded):
        raise Invalid('方向词后不能接负百分比；有符号相对变化请整体使用 |change，或用“相对变化”配 |percent2')
    return expanded, used


def prefix_source_conditions(analysis):
    # 只复用已绑定清单的具名来源原文，不按 limitations 位置猜测，也不补推保存谓词。
    binding = analysis.get('input_bundle', {})
    if not binding.get('directory'):
        return []
    manifest, sha = load(Path(binding['directory']) / 'manifest.json')
    if sha != analysis['input']['hashes']['manifest']:
        raise Invalid('来源说明的清单哈希已变化')
    notes = []
    for group, key, label in [('adapter_metadata', 'prefix_basis', '前缀纳入依据'),
                              ('prefix_snapshots', 'capture_scope', '后态保存范围')]:
        value = manifest.get(group, {}).get(key)
        if value is None or value == '':
            continue
        if not isinstance(value, str):
            raise Invalid(f'来源说明 manifest.{group}.{key} 必须为文字')
        notes.append(dict(field=f'manifest.{group}.{key}', label=label, text=value, manifest_sha256=sha))
    return notes


def comparison_table(name,analysis):
    # 两窗表从同一事实中的两边生成；完整总量为 Unknown 时，不替换成部分合计。
    selected=[f for f in analysis['facts'] if f['kind']=='two_window_comparison'
              and (f['metric']=='resource')==(name=='window_resources')]
    if not selected:raise Invalid('没有生成该两窗事实表所需的证据：'+name)
    resource=name=='window_resources';rows=[];captions=[]
    headers=(['对象','窗口','预期 / 实际 / 已知样本','最小 / 中位 / 最大','首条实际观察','末条实际观察'] if resource else
             ['对象','指标','窗口','预期 / 实际 / 已知样本','已知样本合计','完整窗口总量','首条实际区间','末条实际区间'])
    for f in selected:
        values=f['values'];pop=f['population'];label='全国静态关联观测' if pop['series']=='country' else 'AS'+str(pop['asn'])
        for role,word in (('reference','参照'),('comparison','比较')):
            v=values[role];window=word+'：'+formatted(v['time_window'],'window')
            coverage=' / '.join(formatted(v[k],'number') for k in ('expected_slots','observed_rows','known_values'))
            endpoints=[formatted(v[k],'observation') for k in ('first_observation','last_observation')]
            if resource:
                rows.append([label,window,coverage,' / '.join(formatted(v[k],'number') for k in ('minimum','median','maximum')),*endpoints])
            else:
                rows.append([label,'通告' if f['metric']=='announce' else '撤回',window,coverage,
                             formatted(v['known_sample_sum'],'number'),formatted(v['complete_window_total'],'number'),*endpoints])
        if resource:
            captions.append(label+' 的参照中位数取自该对象参照窗已知样本，为 '+formatted(values['sample_reference_median'],'number')+' 个 IPv4 /24 地址块；'+values['sample_status_text']+'。'+values['sample_status_scope']+'。')
    captions.append('资源数值单位为可见 IPv4 /24 地址块数。' if resource else '活动数值单位为通告或撤回记录。已知样本合计只描述保存且数值已知的记录；完整窗口总量要求对齐窗口、预期时隙齐全且数值全已知。完整总量的增减比较另要求两窗时长相同。')
    return dict(type='table',table=name,headers=headers,rows=rows,captions=captions,
                fact_ids=[f['id'] for f in selected],answers=sorted({f['question'] for f in selected}))


def evidence_table(name, analysis):
    # 表格从事实字段统一生成，窗口、单位、分母、Unknown 和静态身份限制随表一起显示。
    if name in ('window_resources','window_activity'):
        return comparison_table(name,analysis)
    fs = analysis['facts']
    kinds = {'networks': 'network_comparison', 'network_coverage': 'network_comparison',
             'network_followup': 'network_comparison', 'prefix_pairs': 'prefix_transitions_by_as',
             'resource_days': 'resource_daily', 'path_groups': 'path_comparison', 'path_examples': 'path_comparison'}
    if name not in kinds:
        raise Invalid('未知事实表：' + str(name))
    selected = [f for f in fs if f['kind'] == kinds[name]]
    # 新日表只引用实际供数的新卡；没有新卡的历史分析继续走原来的 followup 回退。
    if name == 'resource_days':
        selected = [f for f in fs if f['kind'] == 'resource_calendar_day'] or selected
    if not selected:
        raise Invalid('没有生成该事实表所需的证据：' + name)
    number = lambda x: formatted(x, 'number')
    point = lambda x: formatted(x, 'observation')
    rows, captions, source_conditions = [], [], []
    if name.startswith('network') or name == 'networks':
        for f in selected:
            v = f['values']; network = f"AS{f['population']['asn']} · {v['as_name'] or 'Unknown'}"
            if name == 'networks':
                rows.append([network, v['org_name'] or 'Unknown', number(v['reference_median']),
                             point(v['low_observation']), formatted(v['low_drop_fraction'], 'percent2'),
                             v['event_status_text'], point(v['event_reobserved']) if v['event_reobserved'] else v['event_status_text']])
            elif name == 'network_coverage':
                rows.append([network, number(v['event_samples']), number(v['event_missing_slots']),
                             number(v['actual_samples']), number(v['observed_slot_audit']['missing_slots']), point(v['last_observation'])])
            else:
                later = v['followup']
                rows.append([network, point(later['first_observation']), point(later['minimum_observation']),
                             point(later['last_observation']), number(later['observed_rows']), number(later['missing_values'])])
        headers = {'networks': ['网络', '机构（静态资料）', '参照中位数（可见 IPv4 /24 地址块数）', '事件最低观察', '低点相对参照降幅', '事件窗已记录状态', '事件最低点后首次再见参照'],
                   'network_coverage': ['网络', '事件窗实际样本', '事件窗缺失时隙', '全窗实际样本', '全窗缺失时隙', '全窗末次观察'],
                   'network_followup': ['网络', '后续首条观察', '后续最低观察', '后续末次观察', '后续实际样本', '后续未知资源值']}[name]
        first = selected[0]['values']
        for key, label in [('reference_window', '参照样本窗'), ('event_window', '事件资源窗'), ('report_window', '全观察窗')]:
            if any(f['values'][key] != first[key] for f in selected):
                raise Invalid('同一网络表的统计窗口不一致')
            captions.append(label + '：' + formatted(first[key], 'window') + '。')
        if name == 'network_followup': captions.append('后续资源窗：' + formatted(first['followup']['time_window'], 'window') + '。')
        captions.append('涵盖全部已提供网络序列。参照为各网实际已知样本中位数；状态按事件窗内已记录值定义。机构采用静态资料，历史适用性为 ' + '、'.join(sorted({v['values']['historical_identity_applicability'] for v in selected})) + '。')
    elif name == 'prefix_pairs':
        total = next(f for f in fs if f['kind'] == 'prefix_transitions')
        selected = [total] + selected
        headers = ['对象', '基线精确前缀', '已知配对', 'R→R', 'L→R', 'R→L', 'L→L', 'Unknown']
        for f in selected:
            v = f['values']
            label = '固定集合总体' if f is total else f"AS{v['asn']} · {v['as_name']}"
            rows.append([label] + [number(v[k]) for k in ('baseline_prefixes', 'paired_known_prefixes', 'R_to_R', 'L_to_R', 'R_to_L', 'L_to_L', 'unknown_any_prefixes')])
        v = total['values']
        captions = [f"基线 {formatted(total['population']['baseline_at'], 'utc')}；两后态 {formatted(total['time_window'], 'window')}。R 为原起源在至少 {number(v['majority_threshold'])}/{number(v['fixed_endpoint_count'])} 个固定端点上可见；L 为未达到门槛，含部分可见及完全不可见；Unknown 保留未保存或不可判定。AS 行来自既有规则选例，非全国排名；四类已知之和等于配对数，配对数加 Unknown 等于基线。"]
        source_conditions = prefix_source_conditions(analysis)
        captions.extend(note['label'] + '（来源原文）：' + note['text'] for note in source_conditions)
    elif name == 'resource_days':
        if selected[0]['kind'] == 'resource_calendar_day':
            selected.sort(key=lambda f: f['values']['day'])
            days = [f['values'] for f in selected]
        else:
            followup = next((f for f in fs if f['kind'] == 'resource_followup'), None)
            if followup is None: raise Invalid('资源归日表需要 resource_calendar_day 或历史 resource_followup 事实')
            days = followup['values']['daily_by_resource_at']
            selected.append(followup)
        headers = ['UTC 日期', '最小值', '中位数', '最大值', '实际样本', '当日末次观察']
        for day in days:
            rows.append([day['day'], number(day['minimum']), number(day['median']), number(day['maximum']), number(day['observed_rows']), point(day['last_observation'])])
        captions = ['最小值、中位数、最大值的单位为可见 IPv4 /24 地址块数。按实际资源时点 at 的 UTC 日期归日，窗口为 [当日零时,次日零时)；首末日可能不完整，末值附实际观察时刻。']
    else:
        f = selected[0]; v = f['values']; pop = f['population']
        groups = {'static_IR_origins': '静态名单内起源', 'nonIR_observed_origins': '静态名单外对照起源',
                  'mixed_observed_origins': '混合起源归属', 'unknown_origin_membership': '起源归属 Unknown'}
        classes = {'unknown': '状态 Unknown', 'absent_to_present': '不存在→存在', 'present_to_absent': '存在→不存在',
                   'stayed_absent': '两时点均不存在', 'origin_changed': '起源改变', 'path_changed': '同起源路径改变',
                   'path_unchanged': '路径不变', 'path_unknown': '路径 Unknown'}
        if name == 'path_groups':
            headers = ['来源分组', '精确前缀', '前缀 × 端点配对', '分类分项（配对）']
            for group, values in v['counts_by_membership'].items():
                rows.append([groups.get(group, group), number(values['prefix_count']), number(values['endpoint_pairs']), '；'.join(classes.get(k, k) + '：' + number(n) for k, n in values['counts'].items())])
        else:
            headers = ['来源分组', '精确前缀', '同一端点', '分类', '前态', '后态']
            for example in v['examples']:
                states = []
                for stage in ('before', 'after'):
                    path = example.get(stage + '_path')
                    path_text = ' '.join(map(str, path)) if isinstance(path, list) else str(path) if path is not None else 'Unknown'
                    status = {'present': '存在', 'absent': '不存在', 'unknown': 'Unknown'}.get(example.get(stage + '_status'), example.get(stage + '_status', 'Unknown'))
                    states.append(status + '；AS_PATH：' + path_text + '；起源：' + formatted(example.get(stage + '_origin'), 'asn'))
                rows.append([groups.get(example['membership'], example['membership']), example['prefix'], example['peer_id'], classes.get(example['classification'], example['classification']), *states])
        window = f['time_window']
        qualification=window.get('qualification', {})
        # 正文只保留读表所需的对象、时点、选择与条件边界；完整规则和前提仍由原事实进入证据附录。
        captions = [f"{number(pop['prefix_count'])} 个前缀 × {number(pop['endpoint_count'])} 个端点 = {number(pop['endpoint_pair_count'])} 组配对；端点对应 {number(pop['peer_asn_count'])} 个不同远端 ASN。前态 {formatted(window['before'], 'utc')}；后态 {formatted(window['after'], 'utc')}。",
                    '样本范围：' + pop.get('selection', 'Unknown') + '。分类以同一精确前缀 × 同一端点的前后状态配对为单位，不等同于通告或撤回记录条数。']
        if name == 'path_examples':
            captions.append('示例在各来源分组与状态类别内按前缀、端点固定排序选取一例。')
        condition_note = '采集与会话连续性等解释条件尚未验证；' if qualification.get('source_capture_and_session_continuity_proven') is not True else ''
        captions.append(condition_note + '完整截取规则、解释前提与限制详见该表事实证据。')
    return dict(type='table', table=name, headers=headers, rows=rows, captions=captions,
                fact_ids=[f['id'] for f in selected], answers=sorted({f['question'] for f in selected}),
                **({'source_conditions': source_conditions} if source_conditions else {}))


def make_plan(analysis, sha, demo=False):
    qs, fs, us = analyze_contract(analysis)
    sections = []
    required = mandatory_fact_ids(analysis)
    narrative_order = ["q_resource", "q_activity", "q_network", "q_paths", "q_objects", "q_scope", "q_mechanism"]
    for qid in sorted(qs, key=lambda key: narrative_order.index(key) if key in narrative_order else len(narrative_order)):
        q = qs[qid]
        group = [f for f in fs.values() if f["question"] == qid]
        if not group:
            continue
        chosen = [f for f in group if f["id"] in required]
        for kind in dict.fromkeys(f["kind"] for f in group):
            if not any(f["kind"] == kind for f in chosen):
                chosen.append(next(f for f in group if f["kind"] == kind))
        claims = []
        for n, f in enumerate(chosen):
            fields = leaves(f["values"], "/values", limit=3)
            tokens = ["{{" + f["id"] + "#" + field["pointer"] +
                      ("|quantity}}" if f['kind'] == 'path_comparison' and '/counts/' in field['pointer'] else "|raw}}") for field in fields]
            template = ("机械字段展示：" + "；".join(tokens) + "。") if demo and tokens else "待填写：根据事实写发现、证据与意义。"
            claims.append({"id": f"{qid}_claim_{n}", "template": template, "fact_ids": [f["id"]], "answers": [qid]})
        sections.append({"id": qid, "title": QUESTION_TITLES.get(qid, "证据观察"), "claims": claims})
    return {"schema_version": 1, "mode": "toolchain_demo" if demo else "model_draft", "analysis_sha256": sha,
            "title": "无模型工具链演示" if demo else "BGP事件路由观察报告",
            "sections": sections,
            "unsupported_answers": [{"question_id": qid, "reason": "现有证据范围内无法完成该问题；具体原因与所需输入见来源记录。"} for qid in us]}


def authoring_options(analysis):
    # 过程问题与可选表只供作者取证和组织内容，不作为默认正文，更不自动生成事件结论。
    questions = {
        'q_resource': ['变化按时间先后如何展开，哪些短时极值应与阶段代表值区分？',
                       '哪些主要转折有相邻观察或自选窗口支持，期末与参照还有什么差异？',
                       '已有 selection 与 coverage 如何形成选窗依据和一句范围说明？'],
        'q_activity': ['通告、撤回的主要脉冲与资源转折在时间上有什么关系？',
                       '所比较的是峰值、样本分布还是完整窗口总量，覆盖与时长是否允许比较？'],
        'q_network': ['哪些网络的过程相似，哪些构成差异或反例，关键案例的先后变化是什么？',
                      '哪些只是已记录状态，哪些有完整覆盖支持整个窗口的判断？如何用一句话说明选择依据及缺测？'],
        'q_objects': ['固定对象的四种已知前后状态和 Unknown 分别支持什么结论？',
                      '规则选择的案例如何补充总体变化，它们的分母和代表范围是什么？'],
        'q_paths': ['同一前缀、同一端点的完整前后路径有什么改变，起源和可见性是否同时改变？',
                    '哪些路径或对象保持不变，哪些解释依赖未验证的条件？'],
    }
    prompts = []
    aliases = fact_aliases(analysis)
    # 短名只标识事实，序号不暗示时间顺序；直接并列实际元数据，避免将同窗多规则事实误作不同阶段。
    by_id = {f['id']: f for f in analysis['facts']}
    fact_index = [dict(alias=alias, **fact_metadata(by_id[fid]))
                  for alias, fid in aliases.items()]
    for qid, items in questions.items():
        facts = [f for f in analysis['facts'] if f['question'] == qid]
        if not facts: continue
        if qid == 'q_resource' and all(f['kind'] == 'two_window_comparison' for f in facts):
            items = ['同一对象两窗的已知样本分布、极值与首末观察有什么差异？',
                     '两窗是否完整可比，样本状态与窗口外或缺测时段的判断如何区分？']
        # 新写作入口优先列资源时点日，旧来源日仍在全量索引和 aliases 中可读。
        has_resource_days = any(f['kind'] == 'resource_calendar_day' for f in facts)
        ids = {f['id'] for f in facts if not (has_resource_days and f['kind'] == 'resource_daily')}
        prompts.append(dict(question_id=qid, questions=items,
                            fact_aliases=[name for name, fid in aliases.items() if fid in ids]))
    day_kind = 'resource_calendar_day' if any(f['kind'] == 'resource_calendar_day' for f in analysis['facts']) else 'resource_daily'
    definitions = [('resource_days', day_kind, '资源 at 日期的逐日分布与实际末值'),
                   ('networks', 'network_comparison', '全部已提供网络的事件比较'),
                   ('network_coverage', 'network_comparison', '网络事件窗与全窗覆盖明细'),
                   ('network_followup', 'network_comparison', '网络后续首末与低点明细'),
                   ('prefix_pairs', 'prefix_transitions_by_as', '固定前缀总体与规则 AS 分项'),
                   ('path_groups', 'path_comparison', '路径来源分组与配对分类'),
                   ('path_examples', 'path_comparison', '同端点完整前后路径'),
                   ('window_resources', 'two_window_comparison', '同对象两窗资源与覆盖'),
                   ('window_activity', 'two_window_comparison', '同对象两窗活动与完整总量')]
    tables = []
    for name, kind, description in definitions:
        facts = [f for f in analysis['facts'] if f['kind'] == kind
                 and (kind != 'two_window_comparison' or (f['metric'] == 'resource') == (name == 'window_resources'))]
        if facts:
            tables.append(dict(table=name, description=description, question_id=facts[0]['question'],
                               block={'type': 'table', 'table': name}))
    return dict(questions=prompts, fact_index=fact_index,
                alias_order_note='短名序号不表示时间先后或独立阶段；不同规则的事实可能对应同一实际窗口。请按 time_window 与 population 核对窗口和对象。',
                optional_tables=tables,
                placement='作者主动选择能支撑主要发现的核心表；完整明细可另设文末章节。表格与问题提示均不自动写入正文。')


def author_reading_guide(analysis):
    # 导读只投影已算事实：变化按时序读，绑定仍用原数组索引；不重选点、不推断阶段。
    aliases = {fid: alias for alias, fid in fact_aliases(analysis).items()}
    lines = ['# 事实导读', '', '这是取证用的阅读视图；选择与解释由作者完成，不自动成为报告正文。完整导航见[事实目录](question_catalog.json)与[写作辅助](写作辅助.json)。']
    conditions = prefix_source_conditions(analysis)
    if conditions:
        # 资料范围逐字引自绑定清单，不把来源说明补写成更强的保存机制或结论。
        lines.extend(['', '## 资料范围（来源原文）'])
        for note in conditions:
            lines.extend(['', '`' + note['field'] + '`：', '', '> ' + note['text'].replace('\n', '\n> ')])
    for fact in analysis['facts']:
        if fact['kind'] not in ('prefix_transitions', 'prefix_transitions_by_as'): continue
        alias = aliases[fact['id']]; values = fact['values']
        if 'comparison_basis' not in values or 'category_comparisons' not in values: continue
        lines.extend(['', '## 固定前缀比较：' + alias, '', formatted(values['comparison_basis'], 'prefix_basis') + '。', '',
                      '`{{' + alias + '#/values/comparison_basis|prefix_basis}}`', '',
                      '| 比较集合 | 分类分项 | 最大项关系 |', '| --- | --- | --- |'])
        for group in values['category_comparisons'].values():
            parts = '；'.join(group['category_labels'][category] + ' ' + formatted(count, 'number')
                             + '（' + formatted(group['fractions'][category], 'percent2') + '）'
                             for category, count in group['categories'].items())
            lines.append('| ' + group['population_label'] + ' | ' + parts + ' | ' + formatted(group, 'category_comparison') + ' |')
        for key in values['category_comparisons']:
            lines.extend(['', '`{{' + alias + '#/values/category_comparisons/' + key + '|category_comparison}}`', ''])
    for fact in analysis['facts']:
        if fact['kind'] != 'resource_adjacent_changes': continue
        alias = aliases[fact['id']]; values = fact['values']
        selected = values.get('observed_changes', [])
        lines.extend(['', '## 相邻资源变化（按实际时间读取）', '',
            f"原事实 `{alias}`：先按绝对差值取前 {formatted(analysis['input'].get('parameters', {}).get('max_candidates'), 'number')} 条；下列仅按后点时刻重排显示。可比较 {formatted(values['comparable_pairs'], 'number')} 对，排除 {formatted(values['excluded_pairs'], 'number')} 对。只比较同来源段、按采样间隔连续且两值已知的记录；不是完整阶段划分，不要求全部写入正文。"])
        if not selected:
            lines.extend(['', '当前事实没有完整观察对；旧散字段仍可通过完整事实卡读取，本视图不重新拼接。'])
        for index, change in sorted(enumerate(selected), key=lambda item: as_utc(item[1]['after']['at'])):
            prefix = alias + '#/values/observed_changes/' + str(index)
            before, after = change['before'], change['after']
            delta = formatted(change['delta'], 'number')
            if change['delta'] > 0: delta = '+' + delta
            lines.extend(['', f"原索引 `{index}`：{formatted(before, 'observation_prose')} → {formatted(after, 'observation_prose')}；差值 {delta} 个 IPv4 /24 地址块。", '',
                '`{{' + prefix + '/before|observation_prose}}` → `{{' + prefix + '/after|observation_prose}}`；差值 `{{' + prefix + '/delta|number}}`。', '',
                f"来源行：`{before['row_id']}` → `{after['row_id']}`。"])
    days = sorted((f for f in analysis['facts'] if f['kind'] == 'resource_calendar_day'), key=lambda f: f['values']['day'])
    lines.extend(['', '## 资源日统计的读取口径', ''])
    if days:
        lines.extend(['新资源日表与正文使用 `resource_day.YYYY-MM-DD`：按资源 at 的 UTC 日期 [当日零时,次日零时) 分组。首末日可能不完整；下列中位数单位为可见 IPv4 /24 地址块数。', '',
                      '| 日期 | 完整事实短名 | 已知 / 实际样本 | 中位数 |', '| --- | --- | ---: | ---: |'])
        for fact in days:
            v = fact['values']
            lines.append(f"| {v['day']} | `{aliases[fact['id']]}` | {v['known_values']} / {v['observed_rows']} | {formatted(v['median'], 'number')} |")
        first = aliases[days[0]['id']]
        lines.extend(['', '直接绑定同一日卡：`{{' + first + '#/values/median|number}}`；实际末次观察 `{{' + first + '#/values/last_observation|observation_prose}}`。'])
    elif any(f['kind'] == 'resource_daily' for f in analysis['facts']):
        lines.append('该历史分析没有 resource_calendar_day；resource_days 继续读取 followup.daily_by_resource_at，按资源 at 日期 [start,end) 展示。')
    else:
        lines.append('当前分析未提供逐日资源事实；使用其已声明窗口，不由本导读补算日统计。')
    if any(f['kind'] == 'resource_daily' for f in analysis['facts']):
        lines.extend(['', '历史 `day.YYYY-MM-DD` 仍可读取：活动来源日，资源边界 (start,end]。它与资源 at 日期的午夜成员不同。原参照资格、参照分母和活动统计保持原定义，不能以新资源日期中位数替换已绑定参照。'])
    return '\n'.join(lines) + '\n'


def make_author_plan(analysis, sha):
    # 作者只改发现与解释；章节可自由合并、移动，表格及方法附录无需手抄数字。
    # 初稿以待作者完成的发现为起点；所有表格移至写作辅助，旧计划仍按原 blocks 渲染。
    sections = []
    for qid in ('q_resource', 'q_activity', 'q_network', 'q_objects', 'q_paths'):
        facts = [f for f in analysis['facts'] if f['question'] == qid]
        if not facts: continue
        blocks = [{'type': 'paragraph', 'template': '待填写：本节的主要发现、支持它的观察过程及解释。'}]
        title=QUESTION_TITLES[qid]
        if qid=='q_resource' and all(f['kind']=='two_window_comparison' for f in facts):title='两窗可见资源比较'
        sections.append({'id': qid, 'title': title, 'blocks': blocks})
    return dict(schema_version=1, mode='model_draft', analysis_sha256=sha, title='BGP 事件路由观察报告',
                sections=sections, evidence_appendix=[f['id'] for f in analysis['facts']],
                unsupported_answers=[dict(question_id=u['question'], reason='相关结论仍受所列资料范围限制。')
                                     for u in analysis['unsupported_questions']])


def read_natural_draft(path):
    # 只识别约定的主标题、章标题和普通段落；原行生成稳定 ID，保留段内文字与顺序，不推断主题。
    # 列表、表格、引用、代码及行内 Markdown 要求作者先显式映射；遇到不支持结构就整次拒绝。
    path = Path(path).resolve()
    if path.stat().st_size > MAX_BYTES:
        raise Invalid('自然草稿超过本工具大小上限')
    raw = path.read_bytes()
    try:
        lines = raw.decode('utf-8').splitlines()
    except UnicodeDecodeError as exc:
        raise Invalid('自然草稿必须为 UTF-8 文字') from exc
    title, title_line, sections, paragraph = None, None, [], []

    def flush():
        if not paragraph:
            return
        if not sections:
            sections.append(dict(id='draft_intro', title='', headingless=True, blocks=[]))
        start, end = paragraph[0][0], paragraph[-1][0]
        sections[-1]['blocks'].append(dict(id=f'draft_p_{start:05d}', type='paragraph',
            template='\n'.join(text for _, text in paragraph), source_lines=[start, end]))
        paragraph.clear()

    for line_no, line in enumerate(lines, 1):
        if not line.strip():
            flush()
            continue
        heading = re.fullmatch(r'(#{1,2}) (\S.*)', line)
        unsupported = (re.match(r'\s*(?:#{1,6}(?:\s|$)|>|[-+*]\s|\d+[.)]\s|\||```|~~~|(?:[-=]+|_{3,}|\*{3,})\s*$)', line)
                       or re.fullmatch(r'\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*', line)
                       or line.startswith(('    ', '\t')))
        inline_markup = (re.search(r'`|\*|~~|!?\[[^\]]*\](?:\(|\[)|^\s*\[[^\]]+\]:|<!--|</?[A-Za-z][^>]*>|(?<!\w)_{1,2}\S.*?_{1,2}(?!\w)', line)
                         or line.endswith('  ') or line.endswith('\\'))
        if inline_markup or (unsupported and not heading) or (heading and re.search(r'\s#+$', line)):
            raise Invalid(f'自然草稿第 {line_no} 行有未支持的 Markdown 结构；请显式映射为 # 主标题、## 章节或普通段落后重试，不会自动丢弃或猜测')
        if title is None:
            if not heading or heading[1] != '#':
                raise Invalid(f'自然草稿第 {line_no} 行：请先用 # 显式标明报告主标题，再用 ## 标明章节；不自动猜测标题')
            title, title_line = heading[2], line_no
        elif heading:
            flush()
            if heading[1] == '#':
                raise Invalid(f'自然草稿第 {line_no} 行出现第二个主标题；请先明确标题层级映射')
            sections.append(dict(id=f'draft_s_{line_no:05d}', title=heading[2],
                                 source_lines=[line_no, line_no], blocks=[]))
        else:
            paragraph.append((line_no, line))
    flush()
    if title is None or not sections:
        raise Invalid('自然草稿需要一个 # 主标题与至少一个普通段落')
    for section in sections:
        if not section['blocks']:
            raise Invalid(f"自然草稿第 {section['source_lines'][0]} 行标题没有段落；请显式补充正文或合并章节，不自动猜测结构")
    return dict(title=title, sections=sections,
                draft_source=dict(format='plain_markdown_v1', file=str(path), sha256=digest(raw),
                                  title_lines=[title_line, title_line],
                                  paragraph_count=sum(len(s['blocks']) for s in sections)))


def import_author_draft(analysis, sha, path):
    # 待绑定计划保留自然草稿全部段落；只生成方案，不把未绑定数字视为校验通过。
    plan = make_author_plan(analysis, sha)
    plan.update(read_natural_draft(path))
    return plan


def checked_draft_source(plan):
    source = plan.get('draft_source')
    if source is None:
        return None
    if not isinstance(source, dict) or not isinstance(source.get('file'), str):
        raise Invalid('draft_source 必须保留导入时的原稿路径与摘要')
    draft = read_natural_draft(source['file'])
    if draft['draft_source'] != source:
        raise Invalid('自然草稿摘要或来源定位已变化；请保留原稿，重新导入并审阅差异')
    return draft


def compare_draft_paragraphs(draft, content):
    # 按源段落 ID 对照实际渲染文本；展开后文字不同才算改写，表格替段算缺失，不判断结论是否保留。
    actual = {b['id']: (s['id'], b) for s in content['sections'] for b in s['blocks']}
    originals = [b for s in draft['sections'] for b in s['blocks']]
    original_ids = {b['id'] for b in originals}
    rows = []
    for original in originals:
        sid, block = actual.get(original['id'], (None, {}))
        text = block.get('text') if block.get('type') == 'paragraph' else None
        rows.append(dict(id=original['id'], source_lines=original['source_lines'], original_text=original['template'],
            final_text=text, final_section_id=sid, final_block_type=block.get('type'),
            status='missing' if text is None else 'same_text' if text == original['template'] else 'rewritten'))
    added = [dict(id=b['id'], section_id=sid, text=b['text']) for bid, (sid, b) in actual.items()
             if bid not in original_ids and b['type'] == 'paragraph']
    return dict(status='text_comparison_only_semantics_unreviewed', source=draft['draft_source'],
                original_title=draft['title'], final_title=content['title'], paragraphs=rows, added_paragraphs=added,
                counts={status: sum(r['status'] == status for r in rows) for status in ('same_text', 'rewritten', 'missing')},
                meaning='仅按 ID 比较原段落与实际渲染的 paragraph 文本；插值展开后文字不同也算改写，完全相同则记文本相同；表格不算原段落，文本相同不代表事实或解释通过。')


def draft_comparison_markdown(comparison):
    # 阅读版逐项并列真实文本；长摘要和产物身份只放机器对照与回执。
    lines = ['# 草稿逐段对照', '', comparison['meaning'], '',
             '来源与实际产物身份见[机器对照](draft_comparison.json)，成稿段落见[渲染内容](document_content.json)。']
    labels = {'same_text': '文本相同', 'rewritten': '改写', 'missing': '缺失'}
    quote_text = lambda text: '> ' + text.replace('\n', '\n> ')
    for row in comparison['paragraphs']:
        lines.extend(['', f"## {row['id']} · {labels[row['status']]}", '',
                      f"原稿行 {row['source_lines'][0]}–{row['source_lines'][1]}：", '', quote_text(row['original_text']), '', '成稿：', '',
                      quote_text(row['final_text']) if row['final_text'] is not None else '无同 ID 的正文段落' + ('；该 ID 已变为表格。' if row['final_block_type'] == 'table' else '。')])
    if comparison['added_paragraphs']:
        lines.extend(['', '## 新增段落'])
        for row in comparison['added_paragraphs']:
            lines.extend(['', '`' + row['id'] + '`：', '', quote_text(row['text'])])
    return '\n'.join(lines) + '\n'


def validate(analysis, analysis_sha, plan):
    qs, fs, us = analyze_contract(analysis)
    if plan.get("schema_version") != 1 or plan.get("mode") not in ("model_draft", "toolchain_demo"):
        raise Invalid("plan 版本或模式无效")
    if plan.get("analysis_sha256") != analysis_sha:
        raise Invalid("分析文件已变化，必须重新绑定并审阅主张")
    draft = checked_draft_source(plan)
    aliases = fact_aliases(analysis)
    strict_observations=plan['mode']=='model_draft' and bool(analysis.get('input_bundle',{}).get('directory'))
    title, title_refs = expand_template(plan.get("title"), fs, aliases,strict_observations=strict_observations, label='报告标题')
    source_check = audit_bound_sources(analysis)
    sections = plan.get("sections")
    if not isinstance(sections, list) or not sections:
        raise Invalid("至少需要一个证据章节")
    appendix = plan.get('evidence_appendix', [])
    appendix = [aliases.get(fid, fid) for fid in appendix]
    if len(appendix) != len(set(appendix)) or any(fid not in fs for fid in appendix):
        raise Invalid('证据附录引用不存在或重复')
    ids, used, answered, rendered = set(), set(appendix) | title_refs, set(), []
    # 正文引用和自动证据附录分别计数；附录保留资料不等于正文已经解释该事实。
    body_used = set(title_refs)
    if any(fs[fid]['question'] == 'q_scope' for fid in appendix):
        answered.add('q_scope')
    for section in sections:
        sid = section.get("id")
        if not isinstance(sid, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", sid) or sid in ids:
            raise Invalid("章节 ID 为空、不合法或重复")
        ids.add(sid)
        # 仅支持首节省略章标题，保留草稿主标题后的开篇段；其余章节仍需作者明确命名。
        headingless = section.get('headingless', False)
        if not isinstance(headingless, bool) or (headingless and (rendered or section.get('title') != '')):
            raise Invalid('headingless 只用于首节且 title 必须为空字符串')
        section_title, heading_refs = ('', set()) if headingless else expand_template(section.get('title'), fs, aliases,strict_observations=strict_observations, label=f'章节 {sid} 标题')
        used.update(heading_refs); body_used.update(heading_refs)
        legacy = 'blocks' not in section
        blocks = section.get('claims', []) if legacy else section['blocks']
        if not blocks:
            raise Invalid('章节不能只有标题')
        if not legacy and section.get('claims'):
            raise Invalid('同一章节不能同时使用 claims 与 blocks')
        blocks_out = []
        for index, block in enumerate(blocks):
            cid = block.get('id', f'{sid}_block_{index}')
            if not isinstance(cid, str) or not re.fullmatch(r'[A-Za-z0-9_-]+', cid) or cid in ids:
                raise Invalid('正文块 ID 不合法或重复')
            ids.add(cid)
            kind = block.get('type', 'paragraph')
            if kind == 'table':
                item = evidence_table(block.get('table'), analysis)
            elif kind == 'paragraph':
                refs = block.get('fact_ids')
                if refs is not None:
                    refs = [aliases.get(fid, fid) for fid in refs]
                    if not refs or len(refs) != len(set(refs)) or any(fid not in fs for fid in refs):
                        raise Invalid(f'主张 {cid} 的事实引用无效')
                if legacy and not refs:
                    raise Invalid('旧 claims 需要 fact_ids；新 blocks 可从插值自动绑定')
                value, inferred = expand_template(block.get('template'), fs, aliases, refs,strict_observations, label=f'正文块 {cid}')
                refs = sorted(set(refs or []) | inferred)
                answers = block.get('answers', sorted({fs[fid]['question'] for fid in refs}))
                if any(q not in qs or not any(fs[f]['question'] == q for f in refs) for q in answers):
                    raise Invalid(f'正文 {cid} 的问题没有对应证据')
                item = dict(type='paragraph', text=value, fact_ids=refs, answers=answers)
                table_refs = block.get('table_refs', [])
                if (not isinstance(table_refs, list) or any(not isinstance(name, str) for name in table_refs)
                        or len(table_refs) != len(set(table_refs))):
                    raise Invalid('段落 table_refs 必须是无重复的表格类型字符串列表')
                if 'table_refs' in block:
                    item['table_refs'] = table_refs
            else:
                raise Invalid('正文块只支持 paragraph 与 table')
            item['id'] = cid
            used.update(item['fact_ids']); body_used.update(item['fact_ids']); answered.update(item['answers'])
            blocks_out.append(item)
        item = dict(id=sid, title=section_title, blocks=blocks_out,
                    claims=[b for b in blocks_out if b['type'] == 'paragraph'])
        if headingless:
            item['headingless'] = True
        if 'chart_ids' in section:
            if not isinstance(section['chart_ids'], list) or any(not isinstance(cid, str) for cid in section['chart_ids']):
                raise Invalid('chart_ids 必须是图表 ID 列表，空列表表示该节不放图')
            item['chart_ids'] = section['chart_ids']
        rendered.append(item)
    # 表可在后续章节出现，先完成正文结构，再核显式引用和有限的零表承诺。
    table_names = {block['table'] for section in rendered for block in section['blocks'] if block['type'] == 'table'}
    for section in rendered:
        for block in section['blocks']:
            if block['type'] != 'paragraph': continue
            missing_tables = set(block.get('table_refs', [])) - table_names
            if missing_tables:
                raise Invalid('段落引用的真实表格块不存在：' + '、'.join(sorted(missing_tables)))
            if strict_observations and not table_names and TABLE_PROMISE.search(block['text']):
                raise Invalid('正文承诺见表但报告没有任何表格块；请插入真实 table 块并声明 table_refs，或删除不存在的表格承诺')
    unsupported_seen = set()
    for row in plan.get("unsupported_answers", []):
        qid = row.get("question_id")
        if qid not in us or qid in unsupported_seen:
            raise Invalid("不可回答清单引用错误或重复")
        plain_text(row.get("reason"), "不可回答说明")
        if TOKEN.search(row["reason"]):
            raise Invalid("不可回答说明使用纯文本；具体原因由来源记录补入")
        if us[qid]["status"] == "not_run" and plan["mode"] != "toolchain_demo":
            raise Invalid(f"{qid} 尚未执行；应运行该分支，不能写成资料不足")
        unsupported_seen.add(qid)
    for qid in qs:
        kinds = {f["kind"] for f in fs.values() if f["question"] == qid}
        selected = {fs[f]["kind"] for f in used if fs[f]["question"] == qid}
        if kinds and (qid not in answered or not kinds <= selected):
            raise Invalid(f"{qid} 缺必答或证据类别：{sorted(kinds - selected)}")
        if not kinds and qid not in unsupported_seen:
            raise Invalid(f"{qid} 既未作答也未引用不可回答原因")
        if qid in us and qid not in unsupported_seen:
            raise Invalid(f"{qid} 尚有来源标记的未完成部分，必须披露")
    missing_required = mandatory_fact_ids(analysis) - used
    if missing_required:
        raise Invalid(f"缺少必需比较子类或规则选例：{sorted(missing_required)}")
    coverage = dict(meaning='仅报告引用覆盖，不代表过程解释、自然语言或语义已经完成。',
                    body_includes='主标题、章节标题、段落与显式表格块',
                    appendix_includes='render 自动把全部已用事实放入证据附录，含正文引用及计划指定附录。',
                    by_question=[dict(question_id=qid, available_fact_count=sum(f['question'] == qid for f in fs.values()),
                        body_fact_count=sum(fs[fid]['question'] == qid for fid in body_used),
                        appendix_fact_count=sum(fs[fid]['question'] == qid for fid in used),
                        appendix_only_fact_count=sum(fs[fid]['question'] == qid for fid in used - body_used)) for qid in qs])
    return {"status": "structural_pass_semantics_unreviewed", "mode": plan["mode"],
            **({'draft_source': draft['draft_source']} if draft else {}),
            "analysis_sha256": analysis_sha, "questions_covered": sorted(answered | unsupported_seen),
            "used_fact_ids": sorted(used), "rendered_sections": rendered, "rendered_title": title, "source_check": source_check,
            "body_fact_ids": sorted(body_used), "appendix_fact_ids": sorted(used),
            "appendix_only_fact_ids": sorted(used - body_used), "coverage": coverage,
            "point_binding_policy": 'bound_model_draft_whole_observations' if strict_observations else 'legacy_or_demo_compatibility',
            "structured_value_policy": 'bound_model_draft_scalars_or_typed_formats' if strict_observations else 'legacy_or_demo_raw_structures_allowed',
            "table_reference_policy": 'explicit_table_refs_and_bounded_zero_table_guard' if strict_observations else 'explicit_table_refs_only',
            "semantic_review": "required", "model_run": "not_claimed",
            "checks": ["analysis_hash", "fact_and_pointer_binding", "source_resolution", "question_and_kind_coverage", "numeric_literal_guard", "unavailable_status", "document_structure", "pair_partition", "observation_binding", "declared_windows", "controlled_object_units", "explicit_table_references", "separate_body_appendix_reference_coverage"] + (["known_direction_sign_conflicts", "no_structured_raw_in_body", "known_zero_table_promises"] if strict_observations else []),
            "limitations": ["数字护栏只拦截自由文字中的阿拉伯数字，不能证明汉字数字或语言关系正确。", "方向检查仅识别上升或下降直接搭配负百分比的已知矛盾，不证明其他语言关系。", "引用存在与种类覆盖不能证明因果、单位解释、样本代表性或案例选择正确。", "表引用只核显式 table_refs 是否存在对应表格块；零表检查仅覆盖有限的见表或由表给出句式，不理解任意表述或证明图表解释正确。", "正文与附录覆盖只是引用位置统计，不证明分析过程或正文完整；旧未绑定分析和工具演示保留 raw 结构展示兼容。", "未实现模型访问隔离；此工具不运行模型。", "未做浏览器整页视觉检查。"]}


def clean_json(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


def load_charts(path, analysis, analysis_sha):
    if path is None:
        return []
    manifest, _ = load(path)
    if manifest.get("analysis_sha256") != analysis_sha or manifest.get("bundle_manifest_sha256") != analysis["input"]["hashes"].get("manifest"):
        raise Invalid("图表与分析/输入包不是同一版本")
    result, ids = [], set()
    for chart in manifest.get("charts", []):
        if chart["id"] in ids:
            raise Invalid("图表 ID 重复")
        ids.add(chart["id"])
        target = (Path(path).resolve().parent / chart["file"]).resolve()
        if target.parent != Path(path).resolve().parent or target.suffix.lower() != ".svg":
            raise Invalid("图表必须是清单同目录的 SVG")
        raw = target.read_bytes()
        if len(raw) > MAX_BYTES or digest(raw) != chart["sha256"]:
            raise Invalid("图表 SVG 内容或大小校验失败")
        # 现有清单若声明 PNG，也一并核验交付副本；无 PNG 字段的历史清单仍按原 SVG 路径读取。
        if 'png' in chart or 'png_sha256' in chart:
            png = (Path(path).resolve().parent / chart.get('png', '')).resolve()
            if png.parent != Path(path).resolve().parent or png.suffix.lower() != '.png' or not png.is_file():
                raise Invalid('图件 PNG 路径无效或缺失，生成未完成')
            if png.stat().st_size > MAX_BYTES or digest(png.read_bytes()) != chart.get('png_sha256'):
                raise Invalid('图件 PNG 摘要与清单不同')
        try:
            root = ET.fromstring(raw)
        except ET.ParseError as exc:
            raise Invalid("SVG 格式不合法") from exc
        for node in root.iter():
            if node.tag.rsplit("}", 1)[-1] in ("script", "foreignObject"):
                raise Invalid("图表包含执行内容")
            for key, value in node.attrib.items():
                if key.rsplit("}", 1)[-1].lower().startswith("on") or (key.endswith("href") and not value.startswith("#")):
                    raise Invalid("SVG 包含外部引用或事件处理")
        result.append({**chart, "path": str(target), "data_uri": "data:image/svg+xml;base64," + base64.b64encode(raw).decode()})
    return result


def render(analysis, sha, plan, out, charts_path=None):
    result = validate(analysis, sha, plan)
    charts = load_charts(charts_path, analysis, sha)
    out = Path(out).resolve()
    if out.exists() and any(out.iterdir()):
        raise Invalid("渲染目录必须为空；保留旧输出后使用新目录")
    out.mkdir(parents=True, exist_ok=True)
    _, fs, us = analyze_contract(analysis)
    esc = html.escape
    demo = plan["mode"] == "toolchain_demo"
    banner = "无模型工具链演示：机械展示必需比较子类与各证据类别字段，未完成独立分析复刻，也不是已审阅的事件报告。" if demo else None
    title = result['rendered_title']
    scope = analysis["input"]["scope"]
    scope_text = f"{scope.get('collector', 'Unknown')} 采集器；国家标识 {scope.get('country', 'Unknown')}；UTC {scope.get('start', 'Unknown')} 至 {scope.get('end', 'Unknown')}。这是 BGP 控制面观测。"
    md = [f"# {title}"]
    body = [f"<header><p class='eyebrow'>BGP 路由观察</p><h1>{esc(title)}</h1></header>"]
    if banner:
        md.append(banner); body.append(f"<p class='status'>{esc(banner)}</p>")
    evidence_numbers = {fid: str(i + 1) for i, fid in enumerate(result['used_fact_ids'])}
    def links_for(refs):
        md_links = '、'.join(f"[证据 {evidence_numbers[fid]}](#fact-{fid})" for fid in refs)
        html_links = ' · '.join(f"<a href='#fact-{esc(fid,quote=True)}'>证据 {evidence_numbers[fid]}</a>" for fid in refs)
        return md_links, html_links
    def cell(value):
        return str(value).replace('|', '\\|').replace('\n', '<br>')
    placed_charts = set()
    # 只要方案显式分配了图，就按作者指定的章节放置；旧方案保留按问题自动匹配。
    explicit_charts = any('chart_ids' in section for section in result['rendered_sections'])
    assignments = [cid for section in result['rendered_sections'] for cid in section.get('chart_ids', [])]
    if explicit_charts and (len(assignments) != len(set(assignments)) or set(assignments) != {chart['id'] for chart in charts}):
        raise Invalid('显式图表分配必须覆盖每张图且不重复；没有清单时 chart_ids 应为空')
    for section in result["rendered_sections"]:
        if not section.get('headingless'):
            md.append("## " + section["title"])
        body.append(f"<section id='{esc(section['id'], quote=True)}'>" + ('' if section.get('headingless') else f"<h2>{esc(section['title'])}</h2>"))
        for block in section['blocks']:
            md_links, html_links = links_for(block['fact_ids'])
            if block['type'] == 'paragraph':
                md.append(block['text'] + (' ' + md_links if md_links else ''))
                body.append(f"<p id='{esc(block['id'],quote=True)}'>{esc(block['text'])}" + (f" <span class='sources'>{html_links}</span>" if html_links else '') + '</p>')
            else:
                md.append('| ' + ' | '.join(cell(v) for v in block['headers']) + ' |\n| ' + ' | '.join('---' for _ in block['headers']) + ' |\n' + '\n'.join('| ' + ' | '.join(cell(v) for v in row) + ' |' for row in block['rows']))
                body.append("<div class='table-scroll'><table><thead><tr>" + ''.join('<th>' + esc(v) + '</th>' for v in block['headers']) + '</tr></thead><tbody>' + ''.join('<tr>' + ''.join('<td>' + esc(str(v)) + '</td>' for v in row) + '</tr>' for row in block['rows']) + '</tbody></table></div>')
                for caption in block['captions']:
                    md.append(caption); body.append('<p class="table-note">' + esc(caption) + '</p>')
                md.append(md_links); body.append('<p class="sources">' + html_links + '</p>')
        answers = {q for block in section['blocks'] for q in block['answers']}
        for chart in charts:
            target = chart['id'] in section.get('chart_ids', []) if explicit_charts else chart['question'] in answers
            if chart["id"] not in placed_charts and target:
                md.extend([f"![{chart['title']}]({chart['path']})", chart["caption"]])
                body.append(f"<figure><img src='{chart['data_uri']}' width='{int(chart['width'])}' height='{int(chart['height'])}' alt='{esc(chart['title'],quote=True)}'><figcaption>{esc(chart['caption'])}</figcaption></figure>")
                placed_charts.add(chart["id"])
        body.append("</section>")
    if len(placed_charts) != len(charts):
        raise Invalid("图表没有对应的已作答章节")
    if us and demo:
        md.append("## 尚不能回答的问题")
        body.append("<section><h2>尚不能回答的问题</h2>")
        for row in plan.get("unsupported_answers", []):
            u = us[row["question_id"]]
            status = "尚未执行" if u["status"] == "not_run" else "当前资料不足"
            text = f"{QUESTION_TITLES.get(row['question_id'], row['question_id'])}：{status}。{row['reason']} {u['reason']} 所需输入：{clean_json(u.get('needed_input', []))}"
            md.append(text)
            body.append(f"<p>{esc(text)}</p>")
        body.append("</section>")
    md.extend(["## 方法与证据附录", scope_text])
    body.append("<section><h2>方法与证据附录</h2><p>" + esc(scope_text) + "</p><p>以下证据卡保留来源、统计窗口、单位与未知条件。</p>")
    if us and not demo:
        # 来源的机器状态保留在附录，不替作者撰写正文限制段，也不丢弃未执行事实。
        unavailable = json.dumps(list(us.values()), ensure_ascii=False, indent=2)
        md.append('<details><summary>来源可回答范围</summary>\n\n```json\n' + unavailable + '\n```\n\n</details>')
        body.append('<details><summary>来源可回答范围</summary><pre>' + esc(unavailable) + '</pre></details>')
    for fid in result["used_fact_ids"]:
        f = fs[fid]
        refs = {ref: analysis["source_refs"][ref] for ref in f["source_refs"]}
        card = {k: f[k] for k in ("question", "kind", "metric", "unit", "time_window", "population", "values", "limitations")}
        card["sources"] = refs
        # 附录给出真实可打开的来源位置；JSON 字符串中的文件名不能替代链接。
        source_links = []
        for rid, source in refs.items():
            location = source.get('row_ids_location', {}).get('file')
            if location:
                target = Path(location).resolve()
                if not target.is_file(): raise Invalid('证据行索引链接目标不存在')
                source_links.append(('来源行索引', quote(os.path.relpath(target, out), safe='/')))
            binding = analysis.get('input_bundle', {})
            if binding.get('directory'):
                target = Path(binding['directory']) / binding['tables'][source['table_id']]['file']
                if not target.is_file(): raise Invalid('证据原表链接目标不存在')
                source_links.append(('原表 ' + source['table_id'], quote(os.path.relpath(target, out), safe='/')))
        source_links = list(dict.fromkeys(source_links))
        md.extend([f"<a id=\"fact-{fid}\"></a>", f"### 证据 {evidence_numbers[fid]}", "```json\n" + json.dumps(card, ensure_ascii=False, indent=2) + "\n```"])
        md.append(' · '.join(f'[{label}]({href})' for label, href in source_links))
        body.append(f"<details id='fact-{esc(fid,quote=True)}'><summary>证据 {evidence_numbers[fid]} · {esc(str(f['metric']))} · {esc(str(f['unit']))}</summary><pre>{esc(json.dumps(card,ensure_ascii=False,indent=2))}</pre></details>")
        body.append('<p class="sources">' + ' · '.join(f'<a href="{esc(href,quote=True)}">{esc(label)}</a>' for label, href in source_links) + '</p>')
    body.append("</section>")
    css = "body{margin:0;background:#fafaf8;color:#20303c;font:18px/1.8 system-ui,sans-serif}main{max-width:1000px;margin:auto;padding:60px 24px}h1{font-size:2.4rem;line-height:1.25}h2{margin-top:3rem;line-height:1.4}p{max-width:78ch}a{color:#285c80}figure{margin:28px 0}img{width:100%;height:auto}figcaption{font-size:.85rem;color:#576570}pre{font:13px/1.6 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere}.status,.sources{font-size:.86rem;color:#576570}.status{border-left:3px solid #ad793d;padding-left:16px}.eyebrow{letter-spacing:.12em;color:#687883}details{border-top:1px solid #d8dfe3;padding:12px 0}summary{cursor:pointer;font-size:.9rem}.table-scroll{overflow:auto}table{border-collapse:collapse;width:100%;font-size:.8rem}td,th{padding:9px;border:1px solid #d8dfe3;text-align:left;vertical-align:top}th{background:#edf2f5}.table-note{font-size:.85rem}@media(max-width:600px){main{padding:28px 18px}h1{font-size:1.8rem}}@media print{body{background:white;font-size:11pt}main{padding:0;max-width:none}a{color:inherit}details,figure{break-inside:avoid}}"
    document = "<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><title>" + esc(title) + "</title><style>" + css + "</style></head><body><main>" + "\n".join(body) + "</main></body></html>"
    (out / "report.md").write_text("\n\n".join(md) + "\n")
    (out / "report.html").write_text(document)
    dump(out / "plan.json", plan)
    dump(out / 'document_content.json', dict(title=title, sections=result['rendered_sections'], scope=scope_text))
    dump(out / 'evidence_index.json', dict(analysis_sha256=sha, input_bundle=analysis.get('input_bundle'),
         facts=[dict(number=evidence_numbers[fid], fact=fs[fid], report_anchor='fact-' + fid) for fid in result['used_fact_ids']],
         source_refs=analysis['source_refs']))
    plan_sha = digest(json.dumps(plan, ensure_ascii=False, sort_keys=True).encode())
    if 'draft_source' in plan:
        # 对照读取本次落盘内容，不比较未展开模板；机器记录将原稿、计划和实际渲染制品连在一起。
        content, content_sha = load(out / 'document_content.json')
        comparison = compare_draft_paragraphs(checked_draft_source(plan), content)
        comparison.update(analysis_sha256=sha, plan_content_sha256=plan_sha,
                          rendered_document=dict(file='document_content.json', sha256=content_sha))
        dump(out / 'draft_comparison.json', comparison)
        (out / '草稿逐段对照.md').write_text(draft_comparison_markdown(comparison))
    receipt = {k: v for k, v in result.items() if k != "rendered_sections"}
    receipt.update({"created_at": datetime.now(timezone.utc).isoformat(), "plan_content_sha256": plan_sha,
                    "charts": [{k:v for k,v in chart.items() if k != "data_uri"} for chart in charts],
                    "files": {p.name: {"sha256": digest(p.read_bytes()), "bytes": p.stat().st_size} for p in out.iterdir() if p.is_file()}})
    dump(out / "assembly_receipt.json", receipt)
    return receipt


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("merge", "init", "author-init", "fact", "validate", "render", "smoke"))
    parser.add_argument("--analysis", required=True, type=Path)
    parser.add_argument("--plan", type=Path)
    parser.add_argument("--draft", type=Path, help='author-init 可选：导入含 # 主标题、## 章节和普通段落的 UTF-8 自然草稿')
    parser.add_argument("--fact-id")
    parser.add_argument("--supplement", action="append", type=Path, default=[])
    parser.add_argument("--charts", type=Path)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args(argv)
    try:
        if args.draft is not None and args.command != 'author-init':
            raise Invalid('--draft 只用于 author-init')
        analysis, sha = load_analysis(args.analysis)
        if args.command == "merge":
            if not args.supplement:
                raise Invalid("merge 至少需要一个 --supplement")
            combined = merge_analysis(args.analysis, args.supplement)
            dump(args.out, combined)
            result = {"status": "supplements_merged", "out": str(args.out)}
        elif args.command in ("init", "author-init"):
            cat = catalog(analysis)
            plan = make_author_plan(analysis, sha) if args.command == 'author-init' else make_plan(analysis, sha)
            if args.draft is not None:
                plan = import_author_draft(analysis, sha, args.draft)
            if args.out.exists() and any(args.out.iterdir()):
                raise Invalid("init 目录必须为空")
            dump(args.out / "question_catalog.json", cat)
            dump(args.out / "plan.json", plan)
            if args.command == 'author-init':
                dump(args.out / '写作辅助.json', authoring_options(analysis))
                (args.out / '事实导读.md').write_text(author_reading_guide(analysis))
                (args.out / '写作说明.md').write_text('''# 事实绑定写作入口

先读事实导读.md：固定前缀先区分对象集合基线与两次实际状态配对时点，再按具名分母核分类分项和最大项。可整体引用 comparison_basis 的 prefix_basis 格式与 category_comparisons 下各组的 category_comparison 格式；最大类别不自动代表过半，并列项保留。相邻资源变化按实际时间呈现，附原索引、完整观察绑定和来源行。新日统计用 resource_day.YYYY-MM-DD，与 resource_days 同源；历史 day.* 的活动来源日口径另有标注。导读不自动生成阶段或正文。

先阅读已有事实，确定最重要的发现，再编辑 plan.json 的 sections。初稿只放待完成的正文块；作者可合并、移动或增加章节与段落，不必保持每个主题一段。删除待填写占位。正文写观察过程、证据与解释；取数、校核和装配操作留在工作记录。无需另写 HTML。

写作辅助.json 将过程问题与可用事实短名并列，供作者选择来源完成：区分短时极值与阶段代表值，说明主要转折及期末与参照的差异，再解释网络、固定对象或路径的差异。它不规定阶段个数、日期、值或结论。两窗任务只讨论该对象两窗的分布、首末及可比性，不要求从短窗口推演完整事件过程。

写作辅助.json 的 fact_index 将每个 alias 与实际 id、kind、metric、unit、population、time_window 并列。短名序号不代表时间先后或独立阶段；同一窗口可以有不同规则生成的事实。先核对实际窗口与对象，再选择要解释的观察。

把已有 selection 和 coverage 的形成依据转为读者需要的一句说明，例如为何选这些对象、窗口或案例，以及哪些判断仅适用于已记录样本。缺测时“已记录值未下降”不能改写为整个窗口始终稳定。让证据边界贴近相关解释，不把自检状态或操作过程堆到报告开头。

表目录和可复制 block 在写作辅助.json 的 optional_tables。只主动选择支撑主要发现的核心表；完整覆盖、后续明细或路径清单可另设文末章节。表格从事实生成，已有单位、实际窗口和来源限定，数值无需手抄；也不能让表格替代过程叙述。段落用 `{"type":"paragraph","template":"……"}`，可选表用 `{"type":"table","table":"networks"}`。

短名见 question_catalog.json 的 aliases；`fact --fact-id resources` 等命令也接受短名。插值 `{{resources#/values/minimum_observation|observation}}` 一次输出真实时刻、值和单位；`{{paths#/population/endpoint_count|quantity}}` 自动输出对象单位；`{{resources#/time_window|window}}` 输出开闭边界。峰值比值与相对增量分别使用 event_max_to_reference_max 与 relative_increase，不能互换。

表格名称：networks（全部已提供网络的事件比较）、network_coverage（事件与全窗采样和期末）、network_followup（后续首末与低点）、resource_days（按资源时点归日）、prefix_pairs（总体及规则 AS 分项）、path_groups（路径分层）、path_examples（同端点完整前后路径）、window_resources（同对象两窗资源分布与覆盖）、window_activity（同对象两窗已知样本合计与完整总量）。optional_tables 只列当前有证据的表；没有相应输入时不能强行添加。

国家加指定 AS 的两窗任务优先使用 bgp_report_series.py deliver-windows：显式给同一 bundle、参照窗、比较窗和 --asns，一次生成 comparison.json、charts.json 及按事实绑定的 CSV、PNG/SVG 与日志。以 comparison.json 重新 author-init，render 使用同次 charts.json；无需另写筛选和绘图计算。单对象仅取事实时仍可用 workflow 的 compare-windows，显式声明参照窗、比较窗及同一个 series/ASN；不要跨事实借用全国参照作为 AS 基线。两窗短名形如 compare.AS65321.resource.1，最终短名以 catalog 为准。资源 sample_reference_median/sample_status_text 仅描述该对象两窗已知样本；活动 known_sample_sum 不是完整窗口总量。comparable_summary.qualified 为真时才给完整两窗的 difference（比较减参照）、ratio（比较除参照）和 relative_change（ratio 减一）；参照为零时 ratio/relative_change 仍为 Unknown。这些量不是份额。

有符号相对变化可整体使用 `{{compare.AS65321.resource.1#/values/comparable_summary/relative_change|change}}`，自动输出“上升…%”“下降…%”“不变”或 Unknown，不要在前面另写方向词。change 仅用于 relative_change/relative_increase；降幅、份额和倍数不能套用。percent2 仍可直接显示带正负号的百分比，适合“相对变化为…”；不能写成“下降 -…%”。该定向检查不能证明其他自然语言判断正确。

正文中的数值、日期、ASN 使用插值。IPv4、IPv6、/24、/48 是允许直接写的固定术语；标题可写 `{{scope#/values/collector}}`，独立两窗分析则用对应短名的 `#/population/collector`。段落的 fact_ids 和 answers 可省略，由插值自动推导；纯解释段可不带数字，但解释正确性仍需独立审阅。

绑定输入的 model_draft 必须整体引用 observation，不能用旧 low_at、last_value 等可替代散字段重新拼接点时刻和值；错误提示会给出对应的 observation 插值。分布中位数、最小值及样本计数仍可单独引用。旧未绑定分析和工具演示保留读取兼容，并不代表这种拆抄适合新稿。

完成后执行同一装配器的 validate 和 render，传相同 --analysis 与 --plan；图表清单可用 --charts 追加。sections[].chart_ids 可指定每节放哪些图；任一章节使用后，须将清单全部图 ID 各分配一次，空列表表示该节不放图。render 一次生成 report.md、report.html、document_content.json、evidence_index.json 和 assembly_receipt.json。正文使用短证据编号，长 ID 与校核状态留在附录和回执。

evidence_appendix 保留完整证据覆盖，不能代替作者阐释。模型首稿使用 model_draft；smoke 仍是明确标记的无模型工具演示，不是成品报告。工具检查数值绑定和已支持的口径，不能证明自然语言方向、选题、因果或代表性正确。
''')
                if args.draft is not None:
                    # 导入说明只进入写作侧；正文与原稿均不自动增加流程文字。
                    with (args.out / '写作说明.md').open('a') as handle:
                        handle.write('''
## 本次已导入自然草稿

plan.json 已逐段保留原稿文字、标题、稳定 block.id 和 source_lines。请在原段落中替换数值、时刻和对象引用，保留所要解释的过程；初始待绑定方案不代表 validate 已通过。标题后的开篇段使用 headingless 首节，不添加推断出的章标题。后续仍可纠错、移动、合并或删除段落，差异会照实列出。

导入只支持一个起始 # 主标题、## 章节和空行分隔的普通段落；段内换行保留为换行符，空白分隔行数量不进入正文。列表、表格、代码、引用、行内 Markdown 或其他标题层级须先显式映射，不会静默删除。原稿路径及 SHA 保存在 draft_source；请保留原稿，编辑计划，原稿变化后须重新导入和审阅。

render 会额外生成 draft_comparison.json 与草稿逐段对照.md，按原段落 ID 对照实际 document_content.json：文本相同、改写、缺失，新增段落另列；插值展开后文字不同也算改写，展开后完全相同则记文本相同；同 ID 改成表格不算原段落保留。这是文本差异记录，不是内容完整性或语义通过，需对实际改写、合并与缺失逐项核对。机器对照及 assembly_receipt.json 保留来源和实际制品摘要。
''')
            result = {"status": "draft_template_created", "out": str(args.out)}
        elif args.command == "fact":
            _, fs, _ = analyze_contract(analysis)
            fid = fact_aliases(analysis).get(args.fact_id, args.fact_id)
            if fid not in fs:
                raise Invalid("请传入存在的 --fact-id")
            f = fs[fid]
            dump(args.out, {"fact": f, "fields": leaves(f["values"], "/values", limit=500),
                            "sources": {ref: analysis["source_refs"][ref] for ref in f["source_refs"]},
                            "analysis_sha256": sha})
            result = {"status": "fact_exported", "out": str(args.out)}
        elif args.command == "smoke":
            result = render(analysis, sha, make_plan(analysis, sha, demo=True), args.out, args.charts)
        else:
            if args.plan is None:
                raise Invalid("validate/render 必须传入 --plan")
            plan, _ = load(args.plan)
            result = validate(analysis, sha, plan)
            if args.command == "validate":
                result.pop("rendered_sections")
                dump(args.out, result)
            else:
                result = render(analysis, sha, plan, args.out, args.charts)
        print(json.dumps({k: result[k] for k in ("status", "mode", "out") if k in result}, ensure_ascii=False))
        return 0
    except (Invalid, OSError, json.JSONDecodeError, TypeError, KeyError) as exc:
        print(json.dumps({"status": "rejected", "reason": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
