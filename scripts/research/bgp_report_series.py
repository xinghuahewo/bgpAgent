#!/usr/bin/env python3
"""同对象两窗比较、绑定序列导出及图件交付；复用已有确定性计算和绘图。"""
from __future__ import annotations

import argparse
import csv
import io
import json
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import time

from bgp_report_assembly import Invalid, analyze_contract, digest, dump, fact_aliases, load, load_analysis, merge_analysis
from bgp_report_workflow import MAX_ROWS, compare_windows, load_bundle, persist_result, stamp, timestamp

COLUMNS = ['plot_at', 'value', 'row_id', 'at', 'activity_start', 'activity_end',
           'metric', 'unit', 'entity', 'window_membership', 'segment']
UNIT_LABELS = {'resource': '可见 IPv4 /24 地址块数', 'announce': 'BGP 通告记录数（条）',
               'withdraw': 'BGP 撤回记录数（条）'}


def selected_series(analysis_path, fact_name):
    # 先核整个输入绑定，再严格取两窗来源 ID 的并集；不按 at 二次构造时间掩码。
    analysis, analysis_sha = load_analysis(analysis_path)
    _, facts, _ = analyze_contract(analysis)
    if not analysis.get('input_bundle', {}).get('directory'):
        raise Invalid('绘图序列必须绑定可核验的 bundle，旧无输入绑定分析不能导出')
    fid = fact_aliases(analysis).get(fact_name, fact_name)
    if fid not in facts or facts[fid]['kind'] != 'two_window_comparison':
        raise Invalid('请选择 two_window_comparison 的事实 ID 或短名')
    fact = facts[fid]; series = fact['population']['series']; metric = fact['metric']
    root = Path(analysis['input_bundle']['directory']).resolve()
    spec = analysis['input_bundle']['tables'][series]
    table, table_sha = load(root / spec['file'])
    if table_sha != spec['sha256']:
        raise Invalid('导出前来源表哈希已变化')
    index = {row['row_id']: row for row in table}
    membership, windows = {}, {}
    for role in ('reference', 'comparison'):
        rid = fact['values'][role]['source_ref']; source = analysis['source_refs'][rid]
        if source['table_id'] != series:
            raise Invalid('分窗来源与事实对象表不同')
        ids = source.get('row_ids')
        if ids is None:
            location = source['row_ids_location']; content, sha = load(location['file'])
            if sha != location['sha256']:
                raise Invalid('来源行索引在导出前发生变化')
            ids = content[rid]['row_ids']
        if len(ids) != len(set(ids)) or any(row_id not in index for row_id in ids):
            raise Invalid('分窗原始行 ID 重复或不存在')
        windows[role] = dict(source_ref=rid, time_window=fact['time_window'][role], row_ids=ids)
        for row_id in ids:
            membership.setdefault(row_id, []).append(role)
    if len(membership) > MAX_ROWS:
        raise Invalid('所选事实超过小表行数上限')
    records = []
    for row_id, roles in membership.items():
        row = index[row_id]
        records.append(dict(plot_at=row['at'] if metric == 'resource' else row['activity_start'],
                            value=row[metric], row_id=row_id, at=row['at'],
                            activity_start=row['activity_start'], activity_end=row['activity_end'],
                            metric=metric, unit=fact['unit'], entity=row['entity'],
                            window_membership='|'.join(roles), segment=row['segment']))
    records.sort(key=lambda row: (timestamp(row['plot_at']), row['row_id']))
    if len({row['plot_at'] for row in records}) != len(records):
        raise Invalid('同一对象的实际绘图坐标重复，不能隐式合并')
    return analysis, analysis_sha, fact, records, windows


def csv_bytes(records):
    stream = io.StringIO(newline='')
    writer = csv.DictWriter(stream, fieldnames=COLUMNS, lineterminator='\n')
    writer.writeheader(); writer.writerows(records)
    return stream.getvalue().encode('utf-8')


def declared_display_range(fact):
    # 统一为 UTC 显示包络；两个窗口之间仍留空，不把包络当作新的选样窗口。
    return dict(start=stamp(min(timestamp(w['start']) for w in fact['time_window'].values())),
                end=stamp(max(timestamp(w['end']) for w in fact['time_window'].values())))


def export_series(analysis_path, fact_name, out, plot_python=None, font=None):
    analysis_path, out = Path(analysis_path).resolve(), Path(out).resolve()
    if out.exists() and any(out.iterdir()):
        raise Invalid('导出目录必须为空，避免覆盖已有证据')
    analysis, analysis_sha, fact, records, windows = selected_series(analysis_path, fact_name)
    metric = fact['metric']; pop = fact['population']; cadence = analysis['input']['parameters']['cadence_seconds']
    label = '全国静态关联观测' if pop['series'] == 'country' else 'AS' + str(pop['asn'])
    coordinate = ('实际资源观察时点' if metric == 'resource' else
                  '活动区间起点；每点数值对应原始 [activity_start, activity_end) 完整区间')
    display = declared_display_range(fact)
    code = Path(__file__).resolve(); helper = code.parents[2] / 'skills/bgp-event-report/scripts/plot_timeline.py'
    python = str(plot_python or sys.executable)
    prefix, csv_path = out / 'timeline', out / 'series.csv'
    source = pop['collector'] + ('；事实所选资源时点' if metric == 'resource' else '；每点表示以横轴时刻开始的完整活动区间')
    # 全部已选行交给旧绘图器；显示域只设轴界，绝不传筛选用的 start/end。
    argv = [python, '-B', str(helper), str(csv_path), '--time-column', 'plot_at', '--value-column', 'value',
            '--segment-column', 'segment', '--row-id-column', 'row_id', '--interval-seconds', str(cadence),
            '--timezone', 'UTC', '--unit', UNIT_LABELS[metric], '--denominator', label + '；计数，无比例分母',
            '--source', source, '--title', label + '的' + UNIT_LABELS[metric],
            '--display-start', display['start'], '--display-end', display['end'], '--output-prefix', str(prefix)]
    if font is not None:
        argv.extend(['--font', str(Path(font).resolve())])
    raw = csv_bytes(records)
    contract = dict(schema_version=1, kind='bound_fact_plot_series', fact_id=fact['id'], fact_name=fact_name,
                    analysis=dict(path=str(analysis_path), sha256=analysis_sha),
                    input_hashes=analysis['input']['hashes'], population=pop, metric=metric, unit=fact['unit'],
                    unit_label=UNIT_LABELS[metric], coordinate=coordinate, cadence_seconds=cadence,
                    windows=windows, display_range=display,
                    actual_coordinate_range=dict(first=records[0]['plot_at'] if records else None,
                                                 last=records[-1]['plot_at'] if records else None),
                    selected_row_ids=[r['row_id'] for r in records],
                    known_row_ids=[r['row_id'] for r in records if r['value'] is not None],
                    unknown_row_ids=[r['row_id'] for r in records if r['value'] is None],
                    overlap_row_ids=[r['row_id'] for r in records if r['window_membership']=='reference|comparison'],
                    deduplication='重叠两窗按原始 row_id 去重，每行 window_membership 保留两窗归属',
                    csv=dict(path=str(csv_path), sha256=digest(raw), columns=COLUMNS),
                    plot=dict(argv=argv, receipt=str(prefix)+'.json'),
                    limitations=['只表示已绑定事实选中的原始记录；窗口空隙不补值，Unknown 不补零。',
                                 '行集合一致不证明自然语言解释、因果或窗口代表性。'])
    out.mkdir(parents=True, exist_ok=True)
    csv_path.write_bytes(raw); dump(out / 'source_contract.json', contract)
    verify = [python, '-B', str(code), 'verify', '--contract', str(out / 'source_contract.json'),
              '--receipt', str(prefix)+'.json', '--out', str(out / 'plot_binding_check.json')]
    (out / 'plot.sh').write_text('#!/bin/sh\nset -eu\n' + shlex.join(argv) + '\n' + shlex.join(verify) + '\n')
    (out / '绘图说明.md').write_text('# 已绑定事实的绘图序列\n\n'
        + '运行 `sh plot.sh` 即可调用已有时间线脚本并核对图形回执的原始行集合。也可用绝对路径调用该脚本。导出时使用已有文档 Python，或通过 `--plot-python` 指定可用的文档 Python；不安装依赖。\n\n'
        + '坐标含义：' + coordinate + '。单位：' + UNIT_LABELS[metric] + '。来源段直接保留原表 segment。\n\n'
        + 'CSV 只含事实来源引用选中的行，绘图命令不再传筛选 start/end。显示域包含两窗边界和中间空隙，资源右闭末点保留；空值不绘为零，已知零仍是实际点。重叠行只绘一次，两窗归属仍保留。\n\n'
        + '机器证据见 [来源合同](source_contract.json)；成功绘图后可引用 [行集合核对](plot_binding_check.json)。长哈希留在机器证据中，无需写入报告正文。\n')
    return contract


def verify_plot(contract_path, receipt_path):
    # 回读绑定源和 CSV，再核绘图器实际读入的 ID、已知点、坐标列与哈希，避免只核点数。
    contract, _ = load(contract_path); receipt, _ = load(receipt_path)
    if contract.get('kind') != 'bound_fact_plot_series' or contract.get('schema_version') != 1:
        raise Invalid('不是本工具的绘图来源合同')
    analysis, analysis_sha, fact, records, _ = selected_series(contract['analysis']['path'], contract['fact_id'])
    if analysis_sha != contract['analysis']['sha256']:
        raise Invalid('绘图来源分析文件已变化')
    raw = Path(contract['csv']['path']).read_bytes()
    if raw != csv_bytes(records) or digest(raw) != contract['csv']['sha256']:
        raise Invalid('绘图 CSV 与事实原始行或导出哈希不同')
    source = receipt['input']
    expected_columns = dict(time_column='plot_at', value_column='value', segment_column='segment', row_id_column='row_id')
    if source.get('sha256') != digest(raw) or any(source.get(k) != v for k,v in expected_columns.items()):
        raise Invalid('绘图实际使用的 CSV 哈希或坐标、值、行 ID 列不同')
    # 行集合相同仍可能因错误间隔跨缺测连线；间隔须与绑定分析、合同和实际回执三方一致。
    cadence = analysis['input']['parameters']['cadence_seconds']
    if contract.get('cadence_seconds') != cadence or receipt.get('interval_seconds') != cadence:
        raise Invalid('绘图采样间隔与绑定事实或来源合同不同')
    if receipt.get('timezone') != 'UTC':
        raise Invalid('绘图时区与导出合同的 UTC 坐标不同')
    for name, predicate in [('selected_row_ids', lambda row: True), ('known_row_ids', lambda row: row['value'] is not None),
                            ('unknown_row_ids', lambda row: row['value'] is None)]:
        expected = {r['row_id'] for r in records if predicate(r)}
        actual = receipt.get(name, [])
        if len(actual) != len(set(actual)) or set(actual) != expected or set(contract[name]) != expected:
            raise Invalid('绘图与事实的原始行集合不同：' + name)
    if (receipt.get('display_range') != contract['display_range'] or contract['display_range'] != declared_display_range(fact)
            or receipt.get('unit') != UNIT_LABELS[fact['metric']]):
        raise Invalid('绘图显示域或单位与事实导出合同不同')
    if receipt.get('selected_rows') != len(records) or receipt.get('known_points') != sum(r['value'] is not None for r in records):
        raise Invalid('绘图点数与原始行集合计数不同')
    # 路径标识按实际文件规范化；同字节的其他位置也不是本次预定输入和回执。
    if Path(receipt_path).resolve() != Path(contract['plot']['receipt']).resolve():
        raise Invalid('绘图回执路径与导出合同的预定位置不同')
    if not source.get('path') or Path(source['path']).resolve() != Path(contract['csv']['path']).resolve():
        raise Invalid('绘图实际输入路径与导出合同不同')
    # 核对最终 PNG/SVG 的身份；缺图表示生成未完成，不能只凭点数回执报图件通过。
    files = receipt.get('files', [])
    expected = {Path(receipt_path).resolve().with_suffix(ext) for ext in ('.png', '.svg')}
    actual = {Path(item['path']).resolve() for item in files}
    if len(files) != 2 or actual != expected:
        raise Invalid('图件路径或格式与预定 PNG/SVG 不同，生成未完成')
    for item in files:
        path = Path(item['path']).resolve()
        if not path.is_file():
            raise Invalid('图件缺失，生成未完成：' + str(path))
        if digest(path.read_bytes()) != item['sha256']:
            raise Invalid('图件摘要与绘图回执不同：' + str(path))
    return dict(status='fact_plot_rows_match', fact_id=fact['id'], selected_rows=len(records),
                known_points=sum(r['value'] is not None for r in records), csv_sha256=digest(raw),
                contract=str(Path(contract_path).resolve()), plot_receipt=str(Path(receipt_path).resolve()),
                artifacts=files,
                semantic_review='required')


def deliver_windows(bundle, asns, reference_start, reference_end, start, end, reason, out, plot_python=None, font=None):
    # 一次调用复用已有比较器、合并器、绑定导出器和绘图器；不另造筛选或统计实现。
    out = Path(out).resolve(); bundle = Path(bundle).resolve(); asns = list(asns or [])
    if out.exists() and any(out.iterdir()):
        raise Invalid('交付目录必须为空，避免覆盖已有证据')
    if len(asns) != len(set(asns)) or len(asns) > 8 or any(type(asn) is not int or asn < 1 for asn in asns):
        raise Invalid('--asns 只接受至多八个不重复的正整数 ASN')
    _, tables = load_bundle(bundle)
    available = {int(row['entity']) for row in tables['asn']}
    if any(asn not in available for asn in asns):
        raise Invalid('输入未保存所选 ASN 的时序；请按本次 bundle 的实际对象选择')
    objects = [('country', None)] + [('asn', asn) for asn in asns]
    # 所有对象先完成参数与事实核验，再落盘；来源缺值仍由原比较器给出 Unknown 和资格。
    parts = [compare_windows(bundle, kind, reference_start, reference_end, start, end, asn, 'all', reason)
             for kind, asn in objects]
    paths = []
    for (kind, asn), result in zip(objects, parts):
        directory = out / 'comparisons' / ('country' if asn is None else 'AS' + str(asn))
        persist_result(directory, 'compare_windows.json', result)
        paths.append(directory / 'compare_windows.json')
    combined = merge_analysis(paths[0], paths[1:])
    analysis_path = out / 'comparison.json'; dump(analysis_path, combined)
    analysis, analysis_sha = load_analysis(analysis_path)
    aliases = fact_aliases(analysis); by_id = {f['id']: f for f in analysis['facts']}
    charts, plots, commands = [], [], []
    started = time.monotonic()
    receipt = dict(schema_version=1, entrypoint=str(Path(__file__).resolve()),
                   entrypoint_sha256=digest(Path(__file__).read_bytes()), bundle=str(bundle),
                   analysis=dict(path=str(analysis_path), sha256=analysis_sha),
                   status='generation_incomplete', plots=plots, commands=commands,
                   visual_review='pending', limitations=['图件与事实绑定通过仍需查看 PNG/SVG 并独立核查正文解释。'])
    try:
        for alias, fid in aliases.items():
            fact = by_id[fid]; directory = out / 'series' / alias
            contract = export_series(analysis_path, alias, directory, plot_python, font)
            contract_path = directory / 'source_contract.json'
            plot = dict(fact_id=fid, alias=alias, source_contract=str(contract_path.relative_to(out)), status='generation_incomplete')
            plots.append(plot)
            if not contract['known_row_ids']:
                plot.update(status='not_plotted', reason='所选行没有已知数值；不把 Unknown 绘为零')
                continue
            # 保留每次实际调用的完整 stdout/stderr 和退出码；失败后已有证据不删除也不冒充成功。
            argv = contract['plot']['argv']
            log = dict(argv=argv, cwd=str(Path.cwd()), stdout=str(directory / 'plot.stdout.txt'),
                       stderr=str(directory / 'plot.stderr.txt'))
            commands.append(log)
            try:
                completed = subprocess.run(argv, capture_output=True, text=True, timeout=45)
            except subprocess.TimeoutExpired as exc:
                log['returncode'] = None; log['failure'] = 'timeout'
                for name in ('stdout', 'stderr'):
                    raw = getattr(exc, name) or b''
                    Path(log[name]).write_bytes(raw.encode() if isinstance(raw, str) else raw)
                raise Invalid('绘图超过单图四十五秒上限，生成未完成') from exc
            except OSError as exc:
                log['returncode'] = None; log['failure'] = type(exc).__name__
                Path(log['stdout']).write_text(''); Path(log['stderr']).write_text(str(exc) + '\n')
                raise
            log['returncode'] = completed.returncode
            Path(log['stdout']).write_text(completed.stdout); Path(log['stderr']).write_text(completed.stderr)
            if completed.returncode:
                raise Invalid('绘图命令失败，生成未完成；原始输出见 ' + log['stderr'])
            check = verify_plot(contract_path, contract['plot']['receipt'])
            dump(directory / 'plot_binding_check.json', check)
            plot.update(status=check['status'], binding_check=str((directory / 'plot_binding_check.json').relative_to(out)))
            chart_id = alias.replace('.', '_')
            for ext in ('.svg', '.png'):
                shutil.copyfile(Path(contract['plot']['receipt']).with_suffix(ext), out / (chart_id + ext))
            label = '全国静态关联观测' if fact['population']['series'] == 'country' else 'AS' + str(fact['population']['asn'])
            charts.append(dict(id=chart_id, question=fact['question'], fact_id=fid, file=chart_id + '.svg',
                               sha256=digest((out / (chart_id + '.svg')).read_bytes()), png=chart_id + '.png',
                               png_sha256=digest((out / (chart_id + '.png')).read_bytes()),
                               title=label + '的' + UNIT_LABELS[fact['metric']],
                               caption=contract['coordinate'] + '；只绘该事实两窗选中的原始行，窗口间空隙与缺测保留。',
                               source_contract=plot['source_contract'], binding_check=plot['binding_check']))
        dump(out / 'charts.json', dict(schema_version=1, analysis_sha256=analysis_sha,
                                       bundle_manifest_sha256=analysis['input']['hashes']['manifest'], charts=charts,
                                       visual_review='pending'))
        receipt['status'] = 'delivered_visual_review_pending'
        receipt['chart_manifest'] = str(out / 'charts.json')
        receipt['omissions'] = [plot for plot in plots if plot['status'] == 'not_plotted']
    except (Invalid, ValueError, OSError, KeyError, TypeError) as exc:
        receipt['error'] = str(exc)
        raise
    finally:
        receipt['elapsed_seconds'] = time.monotonic() - started
        dump(out / 'delivery_receipt.json', receipt)
    return receipt


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['export', 'verify', 'deliver-windows'], nargs='?', default='export')
    parser.add_argument('--analysis', type=Path); parser.add_argument('--fact-id')
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--plot-python', help='已有文档 Python；默认使用运行导出器的 Python，不安装依赖')
    parser.add_argument('--font', type=Path, help='已有中文 TrueType 字体；省略时沿用绘图器默认字体')
    parser.add_argument('--contract', type=Path); parser.add_argument('--receipt', type=Path)
    parser.add_argument('--bundle', type=Path); parser.add_argument('--asns', nargs='*', type=int, default=[])
    for name in ('reference-start', 'reference-end', 'start', 'end', 'reason'):
        parser.add_argument('--' + name)
    args = parser.parse_args(argv)
    try:
        if args.command == 'export':
            if args.analysis is None or args.fact_id is None:
                raise Invalid('export 需要 --analysis 和 --fact-id')
            result = export_series(args.analysis, args.fact_id, args.out, args.plot_python, args.font)
            summary = dict(status='bound_series_exported', out=str(args.out.resolve()), rows=len(result['selected_row_ids']))
        elif args.command == 'verify':
            if args.contract is None or args.receipt is None:
                raise Invalid('verify 需要 --contract 和 --receipt')
            summary = verify_plot(args.contract, args.receipt); dump(args.out, summary)
        else:
            if any(getattr(args, key) is None for key in ('bundle', 'reference_start', 'reference_end', 'start', 'end', 'reason')):
                raise Invalid('deliver-windows 需要 --bundle、两窗起止及 --reason')
            result = deliver_windows(args.bundle, args.asns, args.reference_start, args.reference_end, args.start, args.end,
                                     args.reason, args.out, args.plot_python, args.font)
            summary = dict(status=result['status'], out=str(args.out.resolve()), analysis=result['analysis']['path'],
                           charts=result['chart_manifest'], omissions=len(result['omissions']))
        print(json.dumps(summary, ensure_ascii=False)); return 0
    except (Invalid, ValueError, OSError, KeyError, TypeError) as exc:
        parser.error(str(exc))


if __name__ == '__main__':
    raise SystemExit(main())
