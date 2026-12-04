#!/usr/bin/env python3
"""小型BGP报告事实工具。只读本地制品；不调用模型、网络、数据库或MRT。

legacy adapter 仅针对已保存的 Domeye IR 小表。窗口与候选规则显式配置；
prepare 剥离旧汇总/人工选例，analyze 不读取报告正文。默认10秒进程上限。
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import importlib.util
import io
import json
import math
import signal
import statistics
import sys
import time
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

SCHEMA_VERSION = 1
MAX_SOURCE_BYTES = 8 * 1024 * 1024
MAX_ROWS = 50000
PARAMETERS = dict(cadence_seconds=300, event_window_days=2, p95_method='nearest_rank',
                  candidate_jump_fraction=0.01, candidate_alternative_fractions=[0.005, 0.02],
                  candidate_min_samples=3, max_candidates=8)
QUESTIONS = dict(q_scope='数据覆盖、单位和未知能支持什么？', q_activity='事件日活动与参照日有什么差别？',
                 q_resource='资源何时变化，最低点和较长窗口是否不同？', q_network='所选网络在相同参照下如何变化？',
                 q_objects='相同固定前缀的两后态在各AS间如何分布？', q_paths='相同端点上的路由状态和路径如何变化？',
                 q_mechanism='能否确定物理根因、用户影响或通信恢复？')
STATUS = {'majority_visible': 'R', 'not_majority_visible': 'L', 'unknown_not_captured': 'U',
          'unknown_origin_parse': 'U'}
CONTROL_LIMIT = '单一collector控制面观测，不等于全国用户连通性、流量或物理根因。'
RESOURCE_LIMIT = '/24覆盖块不是精确CIDR数或精确地址并集；不乘256推算用户或实际地址损失。'


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def stable(prefix, value):
    return prefix + '_' + digest(canonical(value))[:20]


def timestamp(value):
    d = datetime.fromisoformat(str(value).replace('Z', '+00:00'))
    if d.tzinfo is None:
        raise ValueError('时点必须含时区')
    return d.astimezone(timezone.utc)


def utc(value):
    return timestamp(value).isoformat().replace('+00:00', 'Z')


def stamp(d):
    return d.astimezone(timezone.utc).isoformat().replace('+00:00', 'Z')


def numeric(value):
    if value in ('', None):
        return None
    if isinstance(value, bool):
        raise ValueError('布尔值不能当计数')
    n = int(value)
    if str(value).strip() != str(n) and not isinstance(value, int):
        raise ValueError('计数必须为整数')
    if n < 0:
        raise ValueError('计数不得为负')
    return n


def write_json(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2, allow_nan=False) + '\n')


def read_source(path, kind):
    if path.stat().st_size > MAX_SOURCE_BYTES:
        raise ValueError('输入超过单文件8MiB的小制品上限')
    b = path.read_bytes()
    if kind == 'json':
        rows = json.loads(b)
    else:
        rows = list(csv.DictReader(io.StringIO(b.decode('utf-8-sig'))))
        if len(rows) > MAX_ROWS:
            raise ValueError('输入超过50000行的小表上限')
    return rows, {'path': str(path.resolve()), 'sha256': digest(b), 'bytes': len(b)}


def validate_config(config):
    if config.get('schema_version') != 1 or config.get('adapter') != 'domeye_saved_tables_v1':
        raise ValueError('仅支持 schema_version=1 和 domeye_saved_tables_v1')
    scope = config['scope']
    if scope['country'] != 'IR':
        raise ValueError('本adapter只识别iran_static_reference；其他事件/国家须另验字段adapter')
    if timestamp(scope['start']) >= timestamp(scope['end']):
        raise ValueError('观察范围必须start<end')
    event = timestamp(scope['event_date'] + 'T00:00:00Z')
    if not timestamp(scope['start']) <= event < timestamp(scope['end']):
        raise ValueError('event_date必须在报告覆盖内')
    p = dict(PARAMETERS, **config.get('parameters', {}))
    unknown = set(p) - set(PARAMETERS)
    if unknown:
        raise ValueError('未知参数: ' + ','.join(sorted(unknown)))
    for k in ('cadence_seconds', 'event_window_days', 'candidate_min_samples', 'max_candidates'):
        if type(p[k]) is not int or p[k] <= 0:
            raise ValueError(k + '必须为正整数')
    if p['event_window_days'] > 31 or p['max_candidates'] > 100 or p['p95_method'] != 'nearest_rank':
        raise ValueError('参数超出小报告范围或P95方法不支持')
    for v in [p['candidate_jump_fraction']] + p['candidate_alternative_fractions']:
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or not 0 < v < 1:
            raise ValueError('正跳变阈值必须在(0,1)')
    snap = config['prefix_snapshots']
    if not timestamp(snap['baseline']) <= timestamp(snap['before']) < timestamp(snap['after']):
        raise ValueError('快照时点顺序无效')
    n,t=snap['fixed_endpoint_count'],snap['majority_threshold']
    if type(n) is not int or type(t) is not int or not n>0 or not n/2<t<=n:
        raise ValueError('固定端点数和门槛必须为整数，且门槛为严格多数')
    if not snap.get('capture_scope'):
        raise ValueError('必须声明既有后态保存范围')
    return p


def prepare(config_path: Path, out: Path):
    config_path, out = Path(config_path), Path(out)
    config = json.loads(config_path.read_text())
    params = validate_config(config)
    if (out / 'manifest.json').exists():
        raise ValueError('输入包已存在；请选择新目录，不能覆盖已冻结bundle')
    source_meta, raw = {}, {}
    for key in ('country_csv', 'asn_csv', 'prefix_states_csv', 'as_metadata_csv', 'path_input_json'):
        if key not in config['sources']:
            if key == 'path_input_json':
                continue
            raise ValueError('缺少输入: ' + key)
        p = Path(config['sources'][key])
        p = p if p.is_absolute() else config_path.parent / p
        raw[key], source_meta[key] = read_source(p, 'json' if key.endswith('_json') else 'csv')
    start, end = timestamp(config['scope']['start']), timestamp(config['scope']['end'])
    tables, exclusion = {}, {}
    for table, key in [('country', 'country_csv'), ('asn', 'asn_csv')]:
        rows, seen = [], set()
        for line, r in enumerate(raw[key], 2):
            a, b, at = map(timestamp, (r['activity_start_utc'], r['activity_end_exclusive_utc'], r['resource_at_utc']))
            if not a < b or at != b or b-a != timedelta(seconds=params['cadence_seconds']):
                raise ValueError('来源活动区间/资源末态或采样粒度不符合adapter合同')
            if r['utc_source_day'] != a.date().isoformat():
                raise ValueError('UTC来源日与活动起点不符')
            if not start <= a < b <= end:
                continue
            entity = 'country' if table == 'country' else str(int(r['asn']))
            k = (entity, stamp(a))
            if k in seen:
                raise ValueError('同对象活动时点重复')
            seen.add(k)
            source_key = r['source_id'] if table == 'country' else r.get('source_file_label_bj')
            if table == 'country' and not source_key:
                raise ValueError('国家行缺source_id')
            rows.append(dict(row_id=stable('row', [table, k]), entity=entity, segment=r['segment'],
                             source_day=a.date().isoformat(), activity_start=stamp(a), activity_end=stamp(b),
                             at=stamp(at), resource=numeric(r['ipv4_24_blocks']), announce=numeric(r['announce']),
                             withdraw=numeric(r['withdraw']), source_key=source_key, source_csv_line=line))
        rows.sort(key=lambda x: (x['entity'], x['activity_start']))
        tables[table] = rows
        exclusion[table] = len(raw[key])-len(rows)
    if not tables['country']:
        raise ValueError('观察范围内没有国家样本')
    country_keys = [r['source_key'] for r in tables['country']]
    if len(set(country_keys)) != len(country_keys):
        raise ValueError('国家source_id重复')
    metadata, selected_asns = [], set()
    for line, r in enumerate(raw['as_metadata_csv'], 2):
        if str(r['iran_static_reference']) != '1':
            continue
        asn = str(int(r['asn']))
        if asn in selected_asns:
            raise ValueError('静态AS名单重复')
        selected_asns.add(asn)
        metadata.append(dict(row_id=stable('row', ['metadata', asn]), asn=asn, as_name=r.get('as_name', ''),
                             org_name=r.get('org_name', ''), iran_static_reference=True, historical_identity_applicability=r.get('historical_identity_applicability', 'Unknown'),
                             source_csv_line=line))
    tables['metadata'] = sorted(metadata, key=lambda x: int(x['asn']))
    pref, seen = [], set()
    for line, r in enumerate(raw['prefix_states_csv'], 2):
        asn = str(int(r['asn']))
        if asn not in selected_asns:
            continue
        k = (asn, r['prefix'])
        if k in seen:
            raise ValueError('重复AS×精确前缀')
        seen.add(k)
        if r['followup_capture_includes_prefix'] not in ('0', '1'):
            raise ValueError('捕获标记无效')
        cap = r['followup_capture_includes_prefix'] == '1'
        before, after = STATUS[r['s1_status']], STATUS[r['s2_status']]
        if not cap and (before != 'U' or after != 'U'):
            raise ValueError('未捕获前缀不允许标R/L')
        for state in ('s1_status', 's2_status'):
            if r[state] == 'unknown_not_captured' and cap:
                raise ValueError('捕获标记与未捕获状态冲突')
        pref.append(dict(row_id=stable('row', ['prefix_states', k]), asn=asn, prefix=r['prefix'], captured=cap,
                         before=before, after=after, before_reason=r['s1_status'], after_reason=r['s2_status'], source_csv_line=line))
    tables['prefix_states'] = sorted(pref, key=lambda x: (int(x['asn']), x['prefix']))
    path_bundle = None
    if 'path_input_json' in raw:
        src = raw['path_input_json']
        peers = [{k: p[k] for k in ('peer_id', 'peer_asn', 'peer_ip') if k in p} for p in src['peers']]
        states = {}
        for stage in ('before', 'after'):
            states[stage] = []
            for n, r in enumerate(src[stage]):
                v = {k: r.get(k) for k in ('prefix', 'peer_id', 'status', 'as_path', 'origin_asn')}
                v.update(row_id=stable('row', ['path_states', stage, r['prefix'], r['peer_id']]), source_pointer='/' + stage + '/' + str(n))
                states[stage].append(v)
        freeze, qual = src.get('freeze', {}), src.get('qualification', {})
        path_bundle = dict(prefixes=src['prefixes'], peers=peers, **states,
                           scope=dict(before=freeze.get('window_start_utc'), after=freeze.get('window_end_exclusive_utc'),
                                      cut_rule=freeze.get('state_cut_rule'), qualification={k: qual[k] for k in
                                      ('conditional_on', 'source_capture_and_session_continuity_proven', 'same_second_order') if k in qual}))
    out.mkdir(parents=True, exist_ok=True)
    files = {}
    for table, rows in tables.items():
        p = out / (table + '.json')
        if p.exists():
            raise ValueError('拒绝覆盖已有输入表: ' + str(p))
        write_json(p, rows)
        files[table] = dict(file=p.name, sha256=digest(p.read_bytes()), rows=len(rows))
    if path_bundle is not None:
        p = out / 'path_states.json'
        if p.exists():
            raise ValueError('拒绝覆盖已有路径输入')
        write_json(p, path_bundle)
        files['path_states'] = dict(file=p.name, sha256=digest(p.read_bytes()), rows=sum(len(path_bundle[s]) for s in ('before', 'after')))
    manifest = dict(schema_version=1, adapter=config['adapter'], scope=config['scope'], parameters=params,
                    prefix_snapshots=config['prefix_snapshots'], source_hashes=source_meta, tables=files,
                    adapter_metadata=dict(country_binding='IR static reference; not IP geolocation',
                        raw_to_bundle_fields={'ipv4_24_blocks':'resource', 'resource_at_utc':'at', 'activity_start_utc':'activity_start',
                                              'activity_end_exclusive_utc':'activity_end', 's1_status':'before', 's2_status':'after'},
                        resource_unit='ipv4_24_covered_block', activity_unit='accepted_route_element',
                        activity_boundary='[start,end)', resource_boundary='actual_end_point',
                        removed_fields='旧汇总答案、人工target/control标签、cohort子集标记、算法结果及报告正文未进入bundle',
                        prefix_basis='原producer逐完整起源基线输出；使用名单过滤，不使用cohort筛选',
                        source_specific_limits='状态标签及旧保存范围继承源制品；此处不重新判定原始端点路由状态、会话或采集完整性',
                        excluded_rows_outside_scope=exclusion,
                        prefix_input_rows=len(raw['prefix_states_csv']),prefix_included_rows=len(pref),
                        prefix_excluded_not_in_static_IR=len(raw['prefix_states_csv'])-len(pref),
                        metadata_input_rows=len(raw['as_metadata_csv']),metadata_static_IR_rows=len(metadata)),
                    adapter_code_sha256=digest(Path(__file__).read_bytes()))
    write_json(out / 'manifest.json', manifest)
    return dict(status='prepared', bundle=str(out.resolve()), table_rows={k:v['rows'] for k,v in files.items()},
                manifest_sha256=digest((out/'manifest.json').read_bytes()))


def load_bundle(bundle: Path):
    bundle = Path(bundle)
    b = (bundle/'manifest.json').read_bytes()
    manifest = json.loads(b)
    if manifest.get('schema_version') != 1:
        raise ValueError('不支持的bundle版本')
    tables = {}
    for name, spec in manifest['tables'].items():
        p = bundle/spec['file']
        if p.resolve().parent != bundle.resolve():
            raise ValueError('bundle表路径不可逃出输入目录')
        raw = p.read_bytes()
        if digest(raw) != spec['sha256']:
            raise ValueError('bundle输入哈希漂移: ' + name)
        tables[name] = json.loads(raw)
    manifest['_manifest_sha256'] = digest(b)
    manifest['_bundle_path'] = str(bundle.resolve())
    return manifest, tables


def envelope(manifest):
    return dict(schema_version=1, input=dict(hashes=dict(manifest=manifest['_manifest_sha256'],
                tables={k:v['sha256'] for k,v in manifest['tables'].items()}, sources=manifest['source_hashes']),
                scope=manifest['scope'], parameters=manifest['parameters']),
                questions=[dict(id=k,text=v) for k,v in QUESTIONS.items()], facts=[], candidate_windows=[],
                selection_log=[], unsupported_questions=[], source_refs={},
                input_bundle=dict(directory=manifest.get('_bundle_path'), tables=manifest['tables']))


def ref(result, table, rows):
    ids = sorted(r['row_id'] for r in rows)
    rid = stable('ref', [table, ids])
    result['source_refs'][rid] = dict(table_id=table, row_ids=ids, row_count=len(ids), selection_sha256=digest(canonical(ids)))
    return rid


def fact(result, kind, question, metric, unit, time_window, population, values, refs, limitations=()):
    fid = stable('fact', [kind, question, metric, time_window, population])
    if any(f['id']==fid for f in result['facts']):
        raise ValueError('重复事实身份')
    obj = dict(id=fid, kind=kind, question=question, metric=metric, unit=unit, time_window=time_window,
               population=population, values=values, source_refs=refs, limitations=list(limitations))
    result['facts'].append(obj)
    return fid


def unsupported(result, question, code, reason, needed=(), status='unsupported'):
    result['unsupported_questions'].append(dict(id=stable('unsupported',[question,code]),question=question,
        reason_code=code,reason=reason,needed_input=list(needed),status=status))


def window_def(start, end, boundary='[start,end]'):
    return dict(start=utc(start),end=utc(end),boundary=boundary,timezone='UTC')


def select_resource(rows, start, end):
    a,b=timestamp(start),timestamp(end)
    return [r for r in rows if a<=timestamp(r['at'])<=b]


def distribution(rows, metric):
    values = sorted(r[metric] for r in rows if r[metric] is not None)
    if not values:
        return dict(observed_rows=len(rows),known_values=0,missing_values=len(rows),minimum=None,median=None,p95=None,maximum=None)
    return dict(observed_rows=len(rows),known_values=len(values),missing_values=len(rows)-len(values),minimum=values[0],
                median=statistics.median(values),p95=values[math.ceil(.95*len(values))-1],maximum=values[-1])


def observation(row, metric='resource'):
    # 将时刻、值、单位和源行封装成一个不可拆抄的观察；空值仍保留 Unknown。
    if row is None:
        return None
    return dict(type='observation', row_id=row['row_id'], at=row['at'], value=row[metric],
                metric=metric, unit='ipv4_24_covered_block' if metric == 'resource' else 'accepted_route_element',
                activity_start=row['activity_start'], activity_end=row['activity_end'])


def bound_distribution(rows, metric='resource'):
    # 分布描述只使用实际保存行，同时给出可定位的首末及极值观察。
    values = distribution(rows, metric)
    values.update(first_observation=observation(rows[0] if rows else None, metric),
                  last_observation=observation(rows[-1] if rows else None, metric))
    for name in ('minimum', 'maximum'):
        matches = [r for r in rows if r[metric] is not None and r[metric] == values[name]]
        values[name + '_observation'] = observation(matches[0] if matches else None, metric)
    return values


def change_observations(rows, cadence, limit):
    # 只从相邻、同来源段且数值已知的行选变化；端点一起输出，不能跨缺口制造连续性。
    changes, excluded = adjacent(rows, cadence)
    ranked = sorted((x for x in changes if x['delta']), key=lambda x: (-abs(x['delta']), x['after']['at']))[:limit]
    return dict(selected=[dict(before=observation(x['before']), after=observation(x['after']), delta=x['delta'])
                          for x in sorted(ranked, key=lambda x: x['after']['at'])],
                selection_rule='绝对变化量降序取前限额，再按时间顺序展示；仅连续同来源段的已知观察',
                selection_limit=limit, comparable_pairs=len(changes), excluded_pairs=len(excluded))


def resource_calendar_days(rows):
    # 资源归日按 at 的 UTC 日期，不借用活动区间起点的 source_day。
    grouped = defaultdict(list)
    for row in rows:
        grouped[timestamp(row['at']).date().isoformat()].append(row)
    result = []
    for day, selected in sorted(grouped.items()):
        start = timestamp(day + 'T00:00:00Z')
        result.append(dict(day=day, basis='resource_at_utc_date',
                           time_window=window_def(stamp(start), stamp(start + timedelta(days=1)), '[start,end)'),
                           **bound_distribution(selected)))
    return result


def adjacent(rows, cadence):
    valid, excluded = [], []
    for a,b in zip(rows,rows[1:]):
        gap=(timestamp(b['at'])-timestamp(a['at'])).total_seconds()
        reasons=[]
        if a['segment']!=b['segment']:reasons.append('segment_change')
        if gap!=cadence:reasons.append('nonconsecutive_time')
        if a['resource'] is None or b['resource'] is None:reasons.append('unknown_resource')
        if reasons:
            excluded.append(dict(before_row_id=a['row_id'],after_row_id=b['row_id'],gap_seconds=gap,reasons=reasons))
        else:
            valid.append(dict(before=a,after=b,delta=b['resource']-a['resource']))
    return valid,excluded


def missing_ranges(times,cadence):
    ranges=[]
    for t in times:
        d=timestamp(t)
        if ranges and timestamp(ranges[-1]['end_exclusive'])==d:
            ranges[-1]['end_exclusive']=stamp(d+timedelta(seconds=cadence));ranges[-1]['slots']+=1
        else:ranges.append(dict(start=t,end_exclusive=stamp(d+timedelta(seconds=cadence)),slots=1))
    return ranges


def compact_audit(result,audit,label):
    ranges=audit.pop('missing_intervals',[])
    aid=stable('coverage',[label])
    result.setdefault('_detail_tables',{}).setdefault('coverage_gaps',[]).extend(dict(audit_id=aid,**r) for r in ranges)
    audit.update(missing_interval_count=len(ranges),largest_missing_intervals=sorted(ranges,key=lambda x:(-x['slots'],x['start']))[:3],
                 all_missing_intervals_location={'attachment':'coverage_gaps','audit_id':aid})
    return audit


def grid_audit(rows,start,end,cadence):
    a,b=timestamp(start),timestamp(end)
    expected=[];cursor=a
    while cursor+timedelta(seconds=cadence)<=b:
        expected.append(stamp(cursor));cursor+=timedelta(seconds=cadence)
    seen={r['activity_start'] for r in rows}
    missing=[t for t in expected if t not in seen]
    extra=sorted(seen-set(expected))
    return dict(observed_rows=len(rows),expected_slots=len(expected),missing_slots=len(missing),
                missing_intervals=missing_ranges(missing,cadence),unexpected_starts=extra,
                complete_grid=(not missing and not extra and len(rows)==len(expected)),
                first_resource_at=rows[0]['at'] if rows else None,last_resource_at=rows[-1]['at'] if rows else None,
                segment_count=len({r['segment'] for r in rows}))


def summarize_window(result,table,rows,start,end,population,kind='window_summary',reason=None,reference=None):
    selected=select_resource(rows,start,end);vals=bound_distribution(selected)
    a,b=timestamp(start),timestamp(end);cadence=result['input']['parameters']['cadence_seconds']
    gaps=[(timestamp(y['at'])-timestamp(x['at'])).total_seconds() for x,y in zip(selected,selected[1:])]
    values=dict(**vals,span_seconds=(b-a).total_seconds(),actual_first_at=selected[0]['at'] if selected else None,
                actual_last_at=selected[-1]['at'] if selected else None,max_observed_gap_seconds=max(gaps) if gaps else None,
                segment_count=len({r['segment'] for r in selected}),reason=reason,
                leading_unobserved_seconds=(timestamp(selected[0]['at'])-a).total_seconds() if selected else None,
                trailing_unobserved_seconds=(b-timestamp(selected[-1]['at'])).total_seconds() if selected else None,
                expected_samples_if_aligned=int((b-a).total_seconds()//cadence)+1,
                adjacent_exclusions=adjacent(selected,cadence)[1],
                consecutive_observed_grid=bool(selected) and all(g==cadence for g in gaps),reference_value=reference)
    epoch=timestamp('1970-01-01T00:00:00Z')
    start_seconds=(a-epoch).total_seconds();end_seconds=(b-epoch).total_seconds()
    first_grid=math.ceil(start_seconds/cadence)*cadence
    expected=[stamp(epoch+timedelta(seconds=t)) for t in range(int(first_grid),int(end_seconds)+1,cadence)]
    observed={r['at'] for r in selected};missing=[t for t in expected if t not in observed]
    aligned=start_seconds%cadence==0 and end_seconds%cadence==0
    values['requested_coverage']=dict(aligned_boundaries=aligned,start_observed=stamp(a) in observed,end_observed=stamp(b) in observed,
        expected_grid_points=len(expected),observed_grid_points=sum(t in observed for t in expected),missing_grid_points=len(missing),
        missing_intervals=missing_ranges(missing,cadence),complete_requested_window=bool(aligned and not missing and stamp(a) in observed and stamp(b) in observed),
        resource_values_all_known=bool(selected) and vals['missing_values']==0)
    if reference is not None and reference>0:
        values['drop_vs_reference']={k:(reference-vals[k])/reference if vals[k] is not None else None for k in ('minimum','median','maximum')}
    # 短窗口可直接取逐点绑定；长窗口只给可复查的变化和分布，避免作者读入整条长序列。
    values['observations']=[observation(r) for r in selected] if len(selected)<=48 else []
    values['observations_complete']=len(selected)<=48
    values['changes']=change_observations(selected,cadence,result['input']['parameters']['max_candidates'])
    return fact(result,kind,'q_resource','resource','ipv4_24_covered_block',window_def(start,end),population,values,
                [ref(result,table,selected)],(RESOURCE_LIMIT,'跨度为所选观察窗，不是服务中断时长；缺值未补零。'))


def analyze(bundle: Path):
    manifest,tables=load_bundle(bundle);result=envelope(manifest)
    scope,params=manifest['scope'],manifest['parameters'];cadence=params['cadence_seconds']
    country=tables['country'];network=defaultdict(list)
    for r in tables['asn']:network[r['entity']].append(r)
    event=timestamp(scope['event_date']+'T00:00:00Z');reference_start=event-timedelta(days=1)
    event_end=min(event+timedelta(days=params['event_window_days']),timestamp(scope['end']))
    reference_rows=[r for r in country if reference_start<=timestamp(r['activity_start'])<event]
    ref_audit=compact_audit(result,grid_audit(reference_rows,stamp(reference_start),stamp(event),cadence),'country_reference')
    ref_qualified=(timestamp(scope['start'])<=reference_start and event<=timestamp(scope['end']) and ref_audit['complete_grid'] and ref_audit['segment_count']==1)
    resource_ref=distribution(reference_rows,'resource')['median'] if ref_qualified and all(r['resource'] is not None for r in reference_rows) else None
    audit=compact_audit(result,grid_audit(country,scope['start'],scope['end'],cadence),'country_report')
    valid_changes,excluded=adjacent(country,cadence)
    audit.update(reference_day=reference_start.date().isoformat(),reference_day_qualified=ref_qualified,
                 reference_audit=ref_audit,missing_resource_values=sum(r['resource'] is None for r in country),
                 excluded_adjacent_comparisons=excluded,as_series_count=len(network),collector=scope['collector'])
    fact(result,'scope_audit','q_scope','source_coverage','observed_row',window_def(scope['start'],scope['end'],'activity [start,end)'),
         {'series':'country'},audit,[ref(result,'country',country)],(CONTROL_LIMIT,'完整来源槽不证明原始采集或会话连续；未返回AS行不等于零。'))
    if not ref_qualified:
        unsupported(result,'q_activity','reference_day_incomplete','事件前完整UTC日不在已覆盖范围、缺槽或跨初始化；不计算受保护比值。',['完整同粒度参照日'])
    if resource_ref is None:
        unsupported(result,'q_resource','resource_reference_unavailable','国家资源参照日不合格或含未知值；不计算参照降幅与低位候选。',['完整资源参照日'])
    day_groups=defaultdict(list)
    for r in country:day_groups[r['source_day']].append(r)
    for day,rows in sorted(day_groups.items()):
        d=timestamp(day+'T00:00:00Z');end=d+timedelta(days=1)
        tw=window_def(stamp(d),stamp(end),'activity [start,end); resources (start,end]')
        vals=bound_distribution(rows);vals.update(first_at=rows[0]['at'],last_at=rows[-1]['at'],last_value=rows[-1]['resource'],
            complete_utc_day=grid_audit(rows,stamp(d),stamp(end),cadence)['complete_grid'],
            day_basis='activity_start_utc_date',resource_boundary='(start,end]')
        fact(result,'resource_daily','q_resource','resource','ipv4_24_covered_block',tw,{'series':'country'},vals,[ref(result,'country',rows)],(RESOURCE_LIMIT,))
    for metric in ('announce','withdraw'):
        for day in (reference_start.date().isoformat(),event.date().isoformat()):
            rows=day_groups.get(day,[]);d=timestamp(day+'T00:00:00Z');end=d+timedelta(days=1)
            vals=bound_distribution(rows,metric);vals['complete_utc_day']=grid_audit(rows,stamp(d),stamp(end),cadence)['complete_grid']
            vals['maximum_observations']=[dict(row_id=r['row_id'],start=r['activity_start'],end=r['activity_end'],value=r[metric]) for r in rows if r[metric] is not None and r[metric]==vals['maximum']]
            fact(result,'activity_summary','q_activity',metric,'accepted_route_element',window_def(stamp(d),stamp(end),'[start,end)'),
                 {'series':'country','role':'reference' if day==reference_start.date().isoformat() else 'event'},vals,
                 [ref(result,'country',rows)],('元素允许重复和多端点，不是去重前缀、消息或故障数。',))
        erows=day_groups.get(event.date().isoformat(),[]);es=distribution(erows,metric);rs=distribution(reference_rows,metric)
        event_complete=grid_audit(erows,stamp(event),stamp(event+timedelta(days=1)),cadence)['complete_grid']
        good=ref_qualified and event_complete and not rs['missing_values'] and not es['missing_values']
        denominator=rs['maximum'];ratio=es['maximum']/denominator if good and denominator and es['maximum'] is not None else None
        reason='available' if ratio is not None else 'zero_reference_maximum' if good and denominator==0 else 'incomplete_or_unknown_comparison'
        fact(result,'activity_comparison','q_activity',metric,'ratio',window_def(stamp(reference_start),stamp(event+timedelta(days=1)),'[start,end)'),
             {'series':'country','reference_day':reference_start.date().isoformat(),'event_day':event.date().isoformat()},
             dict(reference=rs,event=es,event_max_to_reference_max=ratio,
                  relative_increase=ratio-1 if ratio is not None else None,
                  ratio_status=reason,p95_method='nearest_rank',
                  reference_peak=observation(next((r for r in reference_rows if r[metric] is not None and r[metric]==rs['maximum']),None),metric),
                  event_peak=observation(next((r for r in erows if r[metric] is not None and r[metric]==es['maximum']),None),metric)),
             [ref(result,'country',reference_rows),ref(result,'country',erows)],('参照日不等于正常日；倍数不是统计显著性或长期异常率。',))
    all_stats=bound_distribution(country)
    all_stats['extrema_observations']={k:[dict(at=r['at'],value=r['resource'],row_id=r['row_id']) for r in country if r['resource'] is not None and r['resource']==all_stats[k]] for k in ('minimum','maximum')}
    all_stats['reference_median']=resource_ref
    all_stats['minimum_drop_fraction']=(resource_ref-all_stats['minimum'])/resource_ref if resource_ref and all_stats['minimum'] is not None else None
    fact(result,'resource_extrema','q_resource','resource','ipv4_24_covered_block',window_def(scope['start'],scope['end'],'resources (start,end]'),
         {'series':'country'},all_stats,[ref(result,'country',country)],(RESOURCE_LIMIT,'极值不是整段持续水平。'))
    changes=sorted(valid_changes,key=lambda x:(-abs(x['delta']),x['after']['at']))[:params['max_candidates']]
    fact(result,'resource_adjacent_changes','q_resource','resource_delta','ipv4_24_covered_block',window_def(scope['start'],scope['end']),
         {'series':'country'},dict(comparable_pairs=len(valid_changes),excluded_pairs=len(excluded),selected=[dict(before_at=x['before']['at'],after_at=x['after']['at'],before=x['before']['resource'],after=x['after']['resource'],delta=x['delta'],before_row_id=x['before']['row_id'],after_row_id=x['after']['row_id']) for x in changes],
                                  observed_changes=[dict(before=observation(x['before']),after=observation(x['after']),delta=x['delta']) for x in changes]),
         [ref(result,'country',[r for x in changes for r in (x['before'],x['after'])])],('只比较连续同segment的两个观测；不等于原始WITHDRAW或精确事件发生时间。',))
    # 复用同一次资源时点归日结果；新增逐日事实只增加读取入口，不改旧来源日及参照分母。
    calendar_days=resource_calendar_days(country)
    # 后续观察覆盖主事件窗之后的全部已保存记录；日统计另按资源时点归日。
    followup=[r for r in country if event_end<timestamp(r['at'])<=timestamp(scope['end'])]
    fact(result,'resource_followup','q_resource','resource','ipv4_24_covered_block',
         window_def(stamp(event_end),scope['end'],'resources (start,end]'),{'series':'country'},
         dict(**bound_distribution(followup),changes=change_observations(followup,cadence,params['max_candidates']),
              daily_by_resource_at=calendar_days,
              day_basis_note='此处日统计按资源时点 at 的 UTC 日期 [start,end)；resource_daily 仍按活动来源日，资源边界为 (start,end]。'),
         [ref(result,'country',country)],(RESOURCE_LIMIT,'后续观察覆盖至声明截止；空行或空值不代表资源为零。'))
    # 每张新日卡绑定该资源日期的完整原行集合，边缘日只描述已有样本，不补午夜或缺值。
    for day in calendar_days:
        rows=[r for r in country if timestamp(r['at']).date().isoformat()==day['day']]
        fact(result,'resource_calendar_day','q_resource','resource','ipv4_24_covered_block',
             day['time_window'],{'series':'country'},{k:v for k,v in day.items() if k!='time_window'},
             [ref(result,'country',rows)],(RESOURCE_LIMIT,'按资源 at 的 UTC 日期归日；首末日可能不完整，Unknown 未补零。'))
    meta={r['asn']:r for r in tables['metadata']}
    for asn,rows in sorted(network.items(),key=lambda x:int(x[0])):
        rr=[r for r in rows if reference_start<=timestamp(r['activity_start'])<event]
        ev=[r for r in rows if event<timestamp(r['at'])<=event_end]
        median=distribution(rr,'resource')['median'] if ref_qualified else None
        stats=bound_distribution(ev);low=next((r for r in ev if r['resource'] is not None and r['resource']==stats['minimum']),None)
        back=None;previous=None
        if low and median is not None and low['resource']<median:
            for i,r in enumerate(rows):
                if r['at']>low['at'] and r['resource'] is not None and r['resource']>=median:
                    back=r;previous=rows[i-1] if i else None;break
        gaps=[(timestamp(b['at'])-timestamp(a['at'])).total_seconds() for a,b in zip(rows,rows[1:])]
        info=meta.get(asn,{})
        # 未下降、下降后再见参照、下降后未再见是不同状态；不以空 back 代替未下降。
        event_back=back if back and timestamp(back['at'])<=event_end else None
        if median is None or low is None:
            event_status='unknown';event_status_text='Unknown'
        elif low['resource']>=median:
            event_status='no_observed_decline';event_status_text='事件窗内已记录值未低于参照'
        elif event_back:
            event_status='decline_then_reobserved';event_status_text='事件最低点后已再次观测到达到参照值'
        else:
            event_status='decline_not_reobserved';event_status_text='事件最低点后未再次观测到达到参照值'
        later=[r for r in rows if event_end<timestamp(r['at'])<=timestamp(scope['end'])]
        vals=dict(reference_median=median,reference_samples=len(rr),reference_known_values=sum(r['resource'] is not None for r in rr),
                  reference_missing_values=sum(r['resource'] is None for r in rr),event_distribution=stats,
                  low_at=low['at'] if low else None,low_drop_fraction=(median-low['resource'])/median if low and median and median>0 else None,
                  first_reobserved_at=back['at'] if back else None,first_reobserved_value=back['resource'] if back else None,
                  previous_observation_at=previous['at'] if previous else None,previous_observation_value=previous['resource'] if previous else None,
                  reobservation_gap_seconds=(timestamp(back['at'])-timestamp(previous['at'])).total_seconds() if back and previous else None,
                  last_at=rows[-1]['at'],last_value=rows[-1]['resource'],actual_samples=len(rows),max_observed_gap_seconds=max(gaps) if gaps else None,
                  observed_slot_audit=compact_audit(result,grid_audit(rows,scope['start'],scope['end'],cadence),'asn_'+asn),as_name=info.get('as_name'),org_name=info.get('org_name'),historical_identity_applicability=info.get('historical_identity_applicability','Unknown'))
        vals.update(reference_window=window_def(stamp(reference_start),stamp(event),'resources (start,end]'),
                    event_window=window_def(stamp(event),stamp(event_end),'resources (start,end]'),
                    report_window=window_def(scope['start'],scope['end'],'resources (start,end]'),
                    reobservation_search_window=window_def(low['at'] if low else stamp(event),scope['end'],'resources (start,end]'),
                    reference_first_observation=observation(rr[0] if rr else None),
                    reference_last_observation=observation(rr[-1] if rr else None),
                    event_status=event_status,event_status_text=event_status_text,
                    low_observation=observation(low),event_reobserved=observation(event_back),
                    first_reobserved=observation(back),previous_observation=observation(previous),
                    last_observation=observation(rows[-1]),
                    event_samples=len(ev),event_missing_values=stats['missing_values'],
                    event_missing_slots=grid_audit(ev,stamp(event),stamp(event_end),cadence)['missing_slots'],
                    followup=dict(time_window=window_def(stamp(event_end),scope['end'],'resources (start,end]'),
                                  **bound_distribution(later),changes=change_observations(later,cadence,params['max_candidates'])))
        fact(result,'network_comparison','q_network','resource','ipv4_24_covered_block',window_def(stamp(event),stamp(event_end),'resources (start,end]'),
             {'asn':int(asn),'selection':'全部已提供AS序列，不补查其他AS'},vals,[ref(result,'asn',rows),ref(result,'metadata',[info] if info else [])],
             ('参照是该AS已观测样本中位数，稀疏样本不认证正常基线。','再观测时点不等于首次真实恢复；间隔内可多次跨门槛。',RESOURCE_LIMIT))
    if not network:
        unsupported(result,'q_network','missing_asn_series','统一来源未提供可确认实际时间窗的 AS 序列，不以旧表替代。',['同版 AS 资源时点与活动区间'])
    prefix_facts(result,manifest,tables)
    if resource_ref is not None and resource_ref>0:
        candidate_windows(result,country,valid_changes,resource_ref,params)
    path_available='path_states' in tables and tables['path_states'].get('scope',{}).get('availability') != 'not_computed'
    unsupported(result,'q_paths','optional_branch_not_run' if path_available else 'missing_path_input',
                '已有可选路径输入；另调用path-compare，analyze不暗中选案例。' if path_available else '输入包没有逐端点前后路径。',
                ['逐端点before/after与资格说明'],status='not_run' if path_available else 'unsupported')
    unsupported(result,'q_mechanism','control_plane_only','本工具没有流量、主动探测或物理故障证据。',['独立数据面或故障证据'])
    return result


def prefix_comparison_basis(snapshots):
    # 固定集合的形成时点与两次状态观测分别保留，不能把分母基线替作配对前态。
    return dict(type='prefix_comparison_basis', baseline_at=snapshots['baseline'],
                baseline_role='固定对象集合的基线时点', before_at=snapshots['before'], after_at=snapshots['after'],
                comparison_role='同一固定精确前缀在 before_at 与 after_at 的实际状态配对', unit='exact_prefix')


def prefix_category_comparisons(values):
    # 每个比较集合单独给分母、分项、份额和全部最大项；空集合不造最大类别或百分比。
    groups = [('fixed_population', '全部固定精确前缀', 'baseline_prefixes',
               ('R_to_R', 'L_to_R', 'R_to_L', 'L_to_L', 'unknown_any_prefixes')),
              ('known_pairs', '全部已知 R/L 状态配对', 'paired_known_prefixes',
               ('R_to_R', 'L_to_R', 'R_to_L', 'L_to_L')),
              ('changed_known_pairs', '发生 R/L 状态改变的已知配对', 'R_to_L + L_to_R', ('L_to_R', 'R_to_L'))]
    labels = {'R_to_R': 'R→R', 'L_to_R': 'L→R', 'R_to_L': 'R→L', 'L_to_L': 'L→L',
              'unknown_any_prefixes': '至少一次状态未知'}
    result = {}
    for key, label, denominator_key, categories in groups:
        counts = {category: values[category] for category in categories}
        denominator = sum(counts.values())
        maximum = max(counts.values()) if denominator else None
        largest = [category for category, count in counts.items() if count == maximum] if denominator else []
        result[key] = dict(type='category_comparison', population_label=label, unit='exact_prefix',
                           denominator_key=denominator_key, denominator=denominator, categories=counts,
                           category_labels={category: labels[category] for category in categories},
                           fractions={category: count / denominator if denominator else None for category, count in counts.items()},
                           largest_categories=largest, largest_count=maximum,
                           largest_fraction=maximum / denominator if denominator else None,
                           largest_relation='empty_population' if not largest else 'unique_largest' if len(largest) == 1 else 'tied_largest')
    return result


def prefix_facts(result,manifest,tables):
    # 统一入口没有固定前缀配对时明确记为未计算，空输入不能产出零变化的事实。
    if manifest.get('prefix_snapshots') is None:
        unsupported(result,'q_objects','missing_prefix_pairs','统一来源未提供固定前缀前后状态，不能借用旧冻结包。',['同版固定前缀配对与端点资格'])
        return
    grouped=defaultdict(list)
    for r in tables['prefix_states']:grouped[r['asn']].append(r)
    snap=manifest['prefix_snapshots'];tw=window_def(snap['before'],snap['after'],'two_discrete_snapshots')
    meta={r['asn']:r for r in tables['metadata']};as_values=[];fact_by_as={}
    def summarize(rows):
        count=Counter((r['before'],r['after']) for r in rows)
        paired=sum(count[(a,b)] for a in 'RL' for b in 'RL')
        values=dict(baseline_prefixes=len(rows),captured_prefixes=sum(r['captured'] for r in rows),paired_known_prefixes=paired,
                    uncaptured_prefixes=sum(not r['captured'] for r in rows),unknown_any_prefixes=len(rows)-paired,
                    R_to_R=count[('R','R')],L_to_R=count[('L','R')],R_to_L=count[('R','L')],L_to_L=count[('L','L')])
        values['net_R_change_among_known_pairs']=values['L_to_R']-values['R_to_L']
        n=values['baseline_prefixes']
        values['paired_known_fraction']=paired/n if n else None
        values['uncaptured_fraction']=values['uncaptured_prefixes']/n if n else None
        values['unknown_any_fraction']=values['unknown_any_prefixes']/n if n else None
        values['coverage_fraction_denominator']='baseline_prefixes'
        values['unknown_transition_counts']={a+'_'+b:n for (a,b),n in sorted(count.items()) if 'U' in (a,b)}
        values['comparison_basis']=prefix_comparison_basis(snap)
        values['category_comparisons']=prefix_category_comparisons(values)
        return values
    limits=('固定精确前缀，R为原起源达到已声明门槛，L未达而非全端点消失，U未知。',snap['capture_scope'],
            '选择性后态不能推全国排序、同步恢复或用户通信恢复；精确前缀可能父子重叠。')
    for asn,rows in sorted(grouped.items(),key=lambda x:int(x[0])):
        v=summarize(rows);v.update(asn=int(asn),as_name=meta[asn]['as_name'],org_name=meta[asn]['org_name'],historical_identity_applicability=meta[asn]['historical_identity_applicability'],
                                  baseline_at=snap['baseline'],fixed_endpoint_count=snap['fixed_endpoint_count'],majority_threshold=snap['majority_threshold'])
        as_values.append(v)
    total=summarize(tables['prefix_states']);total.update(baseline_AS_count=len(grouped),AS_with_known_pairs=sum(v['paired_known_prefixes']>0 for v in as_values),AS_with_L_to_R=sum(v['L_to_R']>0 for v in as_values),AS_with_R_to_L=sum(v['R_to_L']>0 for v in as_values),fixed_endpoint_count=snap['fixed_endpoint_count'],majority_threshold=snap['majority_threshold'])
    total['state_definition']=dict(baseline_at=snap['baseline'],before_at=snap['before'],after_at=snap['after'],
                                  origin_matching='原起源',R='原起源在至少多数门槛个固定端点上可见',
                                  L='原起源未达到多数门槛，包含部分可见和完全不可见',U='后态未保存或起源不可判定')
    fact(result,'prefix_transitions','q_objects','paired_majority_state','exact_prefix',tw,{'country':manifest['scope']['country'],'baseline_at':snap['baseline']},total,[ref(result,'prefix_states',tables['prefix_states'])],limits)
    rules=[('fully_captured_improvement',lambda v:v['L_to_R']>0 and v['paired_known_prefixes']==v['baseline_prefixes'],lambda v:(-v['L_to_R'],v['asn'])),
           ('partially_captured_improvement',lambda v:v['L_to_R']>0 and 0<v['paired_known_prefixes']<v['baseline_prefixes'],lambda v:(-v['L_to_R'],v['asn'])),
           ('reverse_change',lambda v:v['R_to_L']>0,lambda v:(-v['R_to_L'],v['asn']))]
    selected=[]
    result.setdefault('_detail_tables',{})['as_transitions']=as_values
    for label,eligible,order in rules:
        candidates=sorted([v for v in as_values if eligible(v)],key=order)
        chosen=candidates[0] if candidates else None
        if chosen and str(chosen['asn']) not in fact_by_as:
            asn=str(chosen['asn'])
            fact_by_as[asn]=fact(result,'prefix_transitions_by_as','q_objects','paired_majority_state','exact_prefix',tw,
                {'asn':chosen['asn'],'baseline_at':snap['baseline']},chosen,[ref(result,'prefix_states',grouped[asn]),ref(result,'metadata',[meta[asn]])],limits)
        entry=dict(id=stable('selection',[label]),rule=label,parameters={'tie_break':'count descending, ASN ascending'},eligible_count=len(candidates),
                   selected_fact_ids=[fact_by_as[str(chosen['asn'])]] if chosen else [],reason='解释类型分层后取该类型变化数量最大项；非全国代表性排名')
        result['selection_log'].append(entry)
        if chosen:selected.append(dict(type=label,asn=chosen['asn'],fact_id=fact_by_as[str(chosen['asn'])]))
    fact(result,'object_examples','q_objects','case_selection','selected_AS',tw,{'selection':'规则按解释类型；允许同AS属于多类'},dict(examples=selected),
         [ref(result,'prefix_states',[r for r in tables['prefix_states'] if int(r['asn']) in {s['asn'] for s in selected}])],limits)


def candidate_windows(result,rows,changes,reference,params):
    index={r['row_id']:i for i,r in enumerate(rows)}
    fractions=[params['candidate_jump_fraction']]+params['candidate_alternative_fractions']
    fractions=list(dict.fromkeys(fractions));all_candidates=[]
    for fraction in fractions:
        anchors=[x for x in changes if x['delta']>=reference*fraction]
        eligible=[];rejected=Counter()
        for left,right in zip(anchors,anchors[1:]):
            i=index[left['after']['row_id']];j=index[right['before']['row_id']]
            window=rows[i:j+1]
            if len(window)<params['candidate_min_samples']:rejected['too_few_samples']+=1;continue
            comparable,excluded=adjacent(window,params['cadence_seconds'])
            if excluded:rejected['gap_unknown_or_segment_change']+=1;continue
            stats=distribution(window,'resource')
            if stats['median'] is None or stats['median']>=reference:rejected['not_below_reference_median']+=1;continue
            span=(timestamp(window[-1]['at'])-timestamp(window[0]['at'])).total_seconds()
            deficit=(reference-stats['median'])/reference
            eligible.append((deficit*span,window,left,right,stats))
        eligible.sort(key=lambda x:(-x[0],x[1][0]['at']))
        for rank,(score,window,left,right,stats) in enumerate(eligible,1):
            identity=[fraction,window[0]['at'],window[-1]['at']]
            fid=summarize_window(result,'country',rows,window[0]['at'],window[-1]['at'],{'series':'country','heuristic_jump_fraction':fraction},
                                 kind='low_window_summary',reason='相邻大正向跳变之间的观测窗',reference=reference)
            cid=stable('window',identity)
            all_candidates.append(dict(id=cid,rule='between_consecutive_positive_jumps',parameters={'jump_fraction_of_reference':fraction,'min_samples':params['candidate_min_samples']},
                start=window[0]['at'],end=window[-1]['at'],boundary='[start,end]',summary_fact_id=fid,score=score,score_definition='median_deficit_fraction * observation_span_seconds',
                rank_within_rule=rank,selected_for_review=rank<=params['max_candidates'],primary_rule=fraction==params['candidate_jump_fraction'],
                anchor_refs=[ref(result,'country',[left['before'],left['after'],right['before'],right['after']])],
                limitations=['透明候选启发式，不是最优分段或中断持续时长。','未由两个合格正跳变包围的首尾区间不会成为此类候选；人工window可另查。']))
        result['selection_log'].append(dict(id=stable('selection',['candidate_windows',fraction]),rule='between_consecutive_positive_jumps',
            parameters={'fraction':fraction,'absolute_jump_threshold':reference*fraction,'reference':reference,'max_candidates_for_review':params['max_candidates']},
            anchor_count=len(anchors),eligible_count=len(eligible),rejected_counts=dict(rejected),
            reason='全部合格候选保留；只用selected_for_review标记前K，备选阈值也保留，不能暗换成期望窗口。'))
    result['candidate_windows']=all_candidates


def window(bundle,series,start,end,asn=None,reason=None):
    if not reason or not reason.strip():raise ValueError('人工窗口必须给--reason，记录为何选择')
    if timestamp(start)>timestamp(end):raise ValueError('窗口start必须<=end')
    manifest,tables=load_bundle(bundle);result=envelope(manifest)
    if series not in ('country','asn'):raise ValueError('series只能为country或asn')
    if series=='asn' and asn is None:raise ValueError('asn序列必须指定--asn')
    rows=tables[series] if series=='country' else [r for r in tables['asn'] if r['entity']==str(asn)]
    if not rows:
        unsupported(result,'q_resource','series_unavailable','该序列没有保存样本',['对应对象实际样本'])
    else:
        fid=summarize_window(result,series,rows,start,end,{'series':series,'asn':int(asn) if asn is not None else None},reason=reason)
        result['selection_log'].append(dict(id=stable('selection',[series,asn,start,end,reason]),rule='manual_window',reason=reason,selected_fact_ids=[fid]))
    return result


def comparison_window(rows, start, end, metric, cadence):
    # 资源取左开右闭的末态；活动仅取完整落入窗口的区间，两者分别核预期槽。
    a,b=timestamp(start),timestamp(end)
    selected=[r for r in rows if a<timestamp(r['at'])<=b] if metric=='resource' else [
        r for r in rows if a<=timestamp(r['activity_start'])<timestamp(r['activity_end'])<=b]
    selected=sorted(selected,key=lambda r:r['at'])
    first=(math.floor(a.timestamp()/cadence)+1)*cadence if metric=='resource' else math.ceil(a.timestamp()/cadence)*cadence
    last=b.timestamp() if metric=='resource' else b.timestamp()-cadence
    if (last-first)/cadence>MAX_ROWS:raise ValueError('比较窗口超过小表时隙上限')
    expected=[stamp(datetime.fromtimestamp(t,timezone.utc)) for t in range(int(first),math.floor(last)+1,cadence)]
    time_key='at' if metric=='resource' else 'activity_start'
    seen={r[time_key] for r in selected};missing=sorted(set(expected)-seen);extra=sorted(seen-set(expected))
    values=bound_distribution(selected,metric)
    aligned=a.timestamp()%cadence==0 and b.timestamp()%cadence==0
    complete=bool(expected) and aligned and not missing and not extra and len(selected)==len(expected) and values['missing_values']==0
    reasons=[]
    if not aligned:reasons.append('unaligned_boundaries')
    if not expected:reasons.append('no_complete_expected_slot')
    if missing:reasons.append('missing_slots')
    if extra:reasons.append('unexpected_slots')
    if values['missing_values']:reasons.append('unknown_values')
    values.update(time_window=window_def(start,end,'resources (start,end]' if metric=='resource' else '[start,end)'),
                  duration_seconds=(b-a).total_seconds(),expected_slots=len(expected),missing_slots=len(missing),
                  missing_times=missing,unexpected_times=extra,aligned_boundaries=aligned,
                  complete_window=complete,completeness_reasons=reasons,
                  segment_count=len({r['segment'] for r in selected}))
    if metric!='resource':
        # 部分已知样本合计不冒充完整窗口总量；全为已知零与没有已知值分别保留。
        known=[r[metric] for r in selected if r[metric] is not None]
        values['known_sample_sum']=sum(known) if known else None
        values['complete_window_total']=sum(known) if complete else None
    return values,selected


def comparison_values(rows, reference_start, reference_end, start, end, metric, cadence):
    reference,rr=comparison_window(rows,reference_start,reference_end,metric,cadence)
    comparison,cr=comparison_window(rows,start,end,metric,cadence)
    same_duration=reference['duration_seconds']==comparison['duration_seconds']
    qualified=reference['complete_window'] and comparison['complete_window'] and (metric=='resource' or same_duration)
    value_key='median' if metric=='resource' else 'complete_window_total'
    before,after=reference[value_key],comparison[value_key]
    status='complete_two_windows' if qualified else 'unequal_window_duration' if metric!='resource' and not same_duration else 'incomplete_window'
    ratio=after/before if qualified and before is not None and before!=0 else None
    values=dict(reference=reference,comparison=comparison,same_duration=same_duration,
                comparable_summary=dict(qualified=qualified,status=status,metric_summary=value_key,
                                        reference=before if qualified else None,comparison=after if qualified else None,
                                        difference=after-before if qualified else None,ratio=ratio,
                                        relative_change=ratio-1 if ratio is not None else None,
                                        ratio_status='available' if ratio is not None else 'zero_reference' if qualified and before==0 else status))
    if metric=='resource':
        # 所有下降/再见参照只比较同一对象两窗的已知资源样本，不借用全国量作 AS 基线。
        baseline=reference['median'];low=comparison['minimum_observation'];back=None
        if baseline is not None and low and low['value']<baseline:
            back=next((r for r in cr if r['at']>low['at'] and r['resource'] is not None and r['resource']>=baseline),None)
        state=('unknown' if baseline is None or low is None else 'no_observed_decline' if low['value']>=baseline
               else 'decline_then_reobserved' if back else 'decline_not_reobserved')
        labels={'unknown':'Unknown','no_observed_decline':'比较窗内已知样本未低于同对象参照中位数',
                'decline_then_reobserved':'比较窗最低观察后已再次观测到达到同对象参照中位数',
                'decline_not_reobserved':'比较窗最低观察后未再次观测到达到同对象参照中位数'}
        values.update(sample_reference_median=baseline,sample_status=state,sample_status_text=labels[state],
                      sample_status_scope='同一对象、两个声明窗口的已知样本；缺槽与未知值不补成零，不推断未观测时段',
                      first_reobserved=observation(back),
                      sample_minimum_drop_fraction=(baseline-low['value'])/baseline if baseline and low else None)
    return values,rr,cr


def compare_windows(bundle,series,reference_start,reference_end,start,end,asn=None,metric='all',reason=None):
    if not reason or not reason.strip():raise ValueError('两窗比较必须给--reason')
    if series not in ('country','asn') or (series=='asn' and asn is None) or (series=='country' and asn is not None):
        raise ValueError('一次两窗比较必须指定同一 country 或同一 --asn 对象')
    if metric not in ('all','resource','announce','withdraw'):raise ValueError('不支持的比较指标')
    manifest,tables=load_bundle(bundle);result=envelope(manifest)
    for a,b in ((reference_start,reference_end),(start,end)):
        if not timestamp(manifest['scope']['start'])<=timestamp(a)<timestamp(b)<=timestamp(manifest['scope']['end']):
            raise ValueError('比较窗口必须 start<end 且位于冻结输入声明范围内')
    entity='country' if series=='country' else str(asn)
    rows=[r for r in tables[series] if r['entity']==entity]
    metrics=('resource','announce','withdraw') if metric=='all' else (metric,)
    questions={'q_resource' if m=='resource' else 'q_activity' for m in metrics}
    result['questions']=[q for q in result['questions'] if q['id'] in questions]
    for m in metrics:
        values,rr,cr=comparison_values(rows,reference_start,reference_end,start,end,m,manifest['parameters']['cadence_seconds'])
        refs=[ref(result,series,rr),ref(result,series,cr)]
        values['reference']['source_ref']=refs[0];values['comparison']['source_ref']=refs[1]
        fid=fact(result,'two_window_comparison','q_resource' if m=='resource' else 'q_activity',m,
                 'ipv4_24_covered_block' if m=='resource' else 'accepted_route_element',
                 dict(reference=values['reference']['time_window'],comparison=values['comparison']['time_window']),
                 dict(series=series,entity=entity,asn=int(asn) if asn is not None else None,collector=manifest['scope']['collector']),
                 values,refs,(CONTROL_LIMIT,'比较范围为同一对象两窗已保存样本；采样完整不证明会话连续或数据面连通。',
                              RESOURCE_LIMIT if m=='resource' else 'known_sample_sum 仅为已知样本合计；完整总量及其比较需满足各窗覆盖、已知值和相同时长。'))
        result['selection_log'].append(dict(id=stable('selection',['two_window_comparison',fid]),rule='explicit_same_entity_windows',reason=reason,selected_fact_ids=[fid]))
    return result


def path_compare(bundle):
    manifest,tables=load_bundle(bundle);result=envelope(manifest)
    if 'path_states' not in tables or tables['path_states'].get('scope',{}).get('availability') == 'not_computed':
        unsupported(result,'q_paths','missing_path_input','没有合法前后逐端点状态输入',['before/after states + peers + qualification'])
        return result
    p=tables['path_states'];module_path=Path(__file__).with_name('bgp_country_algorithms.py')
    sys.dont_write_bytecode=True
    spec=importlib.util.spec_from_file_location('report_bgp_algorithms',module_path)
    module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
    data=module.compare_paths(p['prefixes'],p['peers'],p['before'],p['after'])
    static_ir={int(r['asn']) for r in tables['metadata']}
    membership={}
    for prefix in p['prefixes']:
        origins={r['origin_asn'] for r in p['before']+p['after'] if r['prefix']==prefix and r.get('origin_asn') is not None}
        flags={o in static_ir for o in origins}
        group='unknown_origin_membership' if not flags else 'mixed_observed_origins' if len(flags)>1 else 'static_IR_origins' if True in flags else 'nonIR_observed_origins'
        membership[prefix]=dict(group=group,observed_origins=sorted(origins))
    grouped=defaultdict(list)
    for r in data['transitions']:grouped[membership[r['prefix']]['group']].append(r)
    group_counts={g:dict(prefix_count=len({r['prefix'] for r in rows}),endpoint_pairs=len(rows),counts=dict(Counter(r['classification'] for r in rows))) for g,rows in sorted(grouped.items())}
    examples=[]
    for group,rows in sorted(grouped.items()):
        for cls in sorted({r['classification'] for r in rows}):
            chosen=sorted([r for r in rows if r['classification']==cls],key=lambda x:(x['prefix'],x['peer_id']))[0]
            examples.append(dict(membership=group,**chosen))
    fact(result,'path_comparison','q_paths','endpoint_state_and_path','exact_prefix_x_endpoint',p['scope'],
         {'prefix_count':len(p['prefixes']),'endpoint_count':len(p['peers']),
          'peer_asn_count':len({peer['peer_asn'] for peer in p['peers'] if peer.get('peer_asn') is not None}),
          'endpoint_pair_count':len(p['prefixes'])*len(p['peers']),
          'selection':'全部已提供局部对象，含静态IR起源与非IR对照'},
         dict(counts=data['counts'],counts_by_membership=group_counts,prefix_membership=membership,examples=examples,normalization=data['normalization'],algorithm_code_sha256=digest(module_path.read_bytes())),
         [ref(result,'path_states',p['before']+p['after']),ref(result,'metadata',tables['metadata'])],(data['classification_semantics'],data['survivor_bias_warning'],'全对象合计含非IR对照，不是伊朗路径总体；按两后态已观测origin与静态名单派生分组。',CONTROL_LIMIT))
    result['selection_log'].append(dict(id=stable('selection',['path_examples']),rule='one_lexicographic_prefix_peer_per_membership_and_class',reason='固定排序挑示例，不按共同AS或期望原因挑选'))
    return result


def persist_result(out: Path, name: str, result):
    out=Path(out);out.mkdir(parents=True,exist_ok=True)
    attachment_specs={}
    details=result.get('_detail_tables',{})
    ref_filename=(name[:-5] if name.endswith('.json') else name)+'_source_refs.json'
    planned=[out/name,out/ref_filename]+[out/(table+'.json') for table in details]
    if any(p.exists() for p in planned):raise ValueError('拒绝覆盖已有结果或附件；请选新输出目录')
    result.pop('_detail_tables',None)
    for table,rows in details.items():
        p=out/(table+'.json');write_json(p,rows)
        attachment_specs[table]=dict(file=p.name,rows=len(rows),sha256=digest(p.read_bytes()))
    if attachment_specs:result['attachments']=attachment_specs
    refs=result['source_refs']
    ref_path=out/((name[:-5] if name.endswith('.json') else name)+'_source_refs.json')
    write_json(ref_path,refs)
    refs_sha=digest(ref_path.read_bytes())
    result['source_refs']={k:{**{x:y for x,y in v.items() if x!='row_ids'},
        'row_ids_location':dict(file=ref_path.name,ref_id=k,sha256=refs_sha)} for k,v in refs.items()}
    write_json(out/name,result)


def main(argv=None):
    parser=argparse.ArgumentParser(description=__doc__)
    sub=parser.add_subparsers(dest='command',required=True)
    p=sub.add_parser('prepare');p.add_argument('--config',type=Path,required=True);p.add_argument('--out',type=Path,required=True)
    for name in ('analyze','window','path-compare','compare-windows'):
        p=sub.add_parser(name);p.add_argument('--bundle',type=Path,required=True);p.add_argument('--out',type=Path)
        if name in ('window','compare-windows'):
            p.add_argument('--series',choices=['country','asn'],required=True);p.add_argument('--asn',type=int)
            p.add_argument('--start',required=True);p.add_argument('--end',required=True);p.add_argument('--reason',required=True)
        if name=='compare-windows':
            p.add_argument('--reference-start',required=True);p.add_argument('--reference-end',required=True)
            p.add_argument('--metric',choices=['all','resource','announce','withdraw'],default='all')
    args=parser.parse_args(argv);started=time.monotonic()
    if hasattr(signal,'SIGALRM'):
        signal.signal(signal.SIGALRM,lambda *_: (_ for _ in ()).throw(TimeoutError('小范围计算超过10秒')));signal.alarm(10)
    try:
        if args.command=='prepare':result=prepare(args.config,args.out)
        elif args.command=='analyze':result=analyze(args.bundle)
        elif args.command=='window':result=window(args.bundle,args.series,args.start,args.end,args.asn,args.reason)
        elif args.command=='compare-windows':result=compare_windows(args.bundle,args.series,args.reference_start,args.reference_end,args.start,args.end,args.asn,args.metric,args.reason)
        else:result=path_compare(args.bundle)
        if args.command!='prepare':
            result['run']=dict(operation=args.command,elapsed_seconds=time.monotonic()-started,code_sha256=digest(Path(__file__).read_bytes()))
            if args.out:
                name='analysis.json' if args.command=='analyze' else args.command.replace('-','_')+'.json'
                persist_result(args.out,name,result)
                print(json.dumps(dict(status='written',path=str(args.out/name),facts=len(result['facts']),candidate_windows=len(result['candidate_windows']),seconds=result['run']['elapsed_seconds']),ensure_ascii=False))
            else:print(json.dumps(result,ensure_ascii=False,allow_nan=False))
        else:print(json.dumps(result,ensure_ascii=False))
        return 0
    except (ValueError,KeyError,TypeError,OSError,TimeoutError) as exc:
        print(json.dumps(dict(status='error',error_type=type(exc).__name__,message=str(exc)),ensure_ascii=False),file=sys.stderr)
        return 2
    finally:
        if hasattr(signal,'SIGALRM'):signal.alarm(0)


if __name__=='__main__':
    raise SystemExit(main())
