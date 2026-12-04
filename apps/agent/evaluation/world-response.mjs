// 中文伪代码：只读取人工世界。每个请求按真实参数边界过滤，未实现入口明确作为评测缺口。
import { readFileSync } from 'node:fs';
import { hash, iso, at, KINDS } from './frozen-worlds.mjs';
import { outageEvent } from './fixture-response.mjs';
import { countryOverview, independentStatistics, comparisonFromSeries, reverseFrozenComparison } from './workbench-fixture.mjs';
const contract = JSON.parse(
  readFileSync(new URL('../../../contracts/openapi.json', import.meta.url)),
);
const dataProfile = JSON.parse(
  readFileSync(new URL('../../../config/data-profile.json', import.meta.url)),
);
const ref = (o) =>
  o?.$ref
    ? o.$ref
        .slice(2)
        .split('/')
        .reduce((v, k) => v[k], contract)
    : o;
const paths = Object.entries(contract.paths).map(([p, m]) => ({
  path: p.startsWith('/api/') ? p : '/api/v1' + p,
  get: m.get,
}));
const fail = (status, state, message) => ({ status, body: { state, message } });
export const matchOperation = (path) =>
  paths.find((o) => new RegExp('^' + o.path.replace(/\{[^}]+\}/g, '[^/]+') + '$').test(path));
function legacyEventParameters(path) {
  const match=/^\/api\/v1\/(?:events\/(?:evidence-bundle|story|observations)\/)?([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(path);
  if (!match) return null;
  try {
    const parts=match.slice(1).map(decodeURIComponent);
    return {kind:parts[0],invalid:parts.some(value=>value.includes('/')) || !/^\d+$/.test(parts[3])};
  } catch { return {invalid:true}; }
}
function validate(url) {
  const op = matchOperation(url.pathname);
  if (!op?.get) return;
  const parameters = (op.get.parameters ?? []).map(ref).filter((p) => p.in === 'query');
  if (url.pathname.startsWith('/api/v1/features/') || url.pathname === '/api/v1/core-overview')
    for (const key of url.searchParams.keys())
      if (!parameters.some((p) => p.name === key) || url.searchParams.getAll(key).length !== 1)
        throw new RangeError('查询参数重复或不受支持：' + key);
  for (const p of parameters) {
    const value = url.searchParams.get(p.name),
      s = ref(p.schema);
    if (value === null) {
      if (p.required) throw new RangeError('缺少参数 ' + p.name);
      continue;
    }
    // 这两个兼容参数由后端截断到范围内，而不是因超过上限直接报错。
    if (
      (url.pathname.endsWith('/ases/overview') && p.name === 'limit') ||
      (url.pathname.endsWith('/ases/events') && p.name === 'page_size') ||
      (['/api/v1/features/countries', '/api/v1/features/ases'].includes(url.pathname) &&
        ['page_num', 'page_size'].includes(p.name)) ||
      (/\/api\/v2\/country-outages\//.test(url.pathname) && ['page', 'page_size'].includes(p.name))
    )
      continue;
    if (s?.enum && !s.enum.includes(value)) throw new RangeError('参数枚举无效：' + p.name);
    if (
      s?.type === 'integer' &&
      (!/^\d+$/.test(value) ||
        (s.minimum !== undefined && Number(value) < s.minimum) ||
        (s.maximum !== undefined && Number(value) > s.maximum))
    )
      throw new RangeError('整数参数范围无效：' + p.name);
    if (s?.pattern && !new RegExp(s.pattern).test(value))
      throw new RangeError('参数格式无效：' + p.name);
  }
}
const day = (t) => new Date(Date.parse(t) + 28800000).toISOString().slice(0, 10);
function windowOf(url, w) {
  const q = url.searchParams,
    isCore = url.pathname === '/api/v1/core-overview',
    ranged = q.has('start_time') || q.has('end_time'),
    d = q.get('date') ?? (isCore && !ranged ? day(dataProfile.snapshot_time) : null);
  if (isCore && ranged && q.has('hour')) throw new RangeError('时间区间不能同时提供 hour');
  if (d && (q.has('start_time') || q.has('end_time'))) throw new RangeError('日期与区间不能混用');
  if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new RangeError('日期格式无效');
  if (q.has('start_time') !== q.has('end_time')) throw new RangeError('起止时间须同时提供');
  const start = d ? iso(d + 'T00:00:00') : q.has('start_time') ? iso(q.get('start_time')) : w.start;
  const end = d
    ? new Date(Date.parse(start) + 86400000).toISOString().replace('.000Z', 'Z')
    : q.has('end_time')
      ? iso(q.get('end_time'))
      : w.end;
  if (end <= start || (d && day(start) !== d)) throw new RangeError('时间窗口无效');
  if (
    isCore &&
    (start < iso(dataProfile.window_start) || end > iso(dataProfile.window_end_exclusive))
  )
    throw new RangeError('查询超出项目数据窗口');
  return { start, end_exclusive: end };
}
const coveredIntervals = (w, win) =>
  (w.intervals ?? [{ start: w.start, end_exclusive: w.end }])
    .map((p) => ({
      start: p.start > win.start ? p.start : win.start,
      end_exclusive: p.end_exclusive < win.end_exclusive ? p.end_exclusive : win.end_exclusive,
    }))
    .filter((p) => p.start < p.end_exclusive);
const coverageOf = (w, win) => {
  const intervals = coveredIntervals(w, win);
  return {
    state:
      intervals.length === 1 &&
      intervals[0].start === win.start &&
      intervals[0].end_exclusive === win.end_exclusive
        ? 'complete'
        : intervals.length
          ? 'partial'
          : 'none',
    intervals,
  };
};
export const delivery = (w) => ({
  state: 'available',
  version: w.version,
  binding: {
    collector: w.collector,
    source_run: 'synthetic-quality-evaluation',
    schema_version: 'completed-file-delivery/v1',
  },
  start: w.start,
  end_exclusive: w.end,
  coverage: 'partial_window',
  intervals: w.intervals ?? [{ start: w.start, end_exclusive: w.end }],
  files: w.activity.length,
});
export function metadata(w) {
  return {
    source: {
      instance: 'synthetic',
      code: 'r',
      collector_id: w.collector,
      collector_basis: '人工冻结案例',
      confirmed_on: '2026-03-01',
      coverage: 'unknown',
      detector_version: null,
    },
    data_profile: Object.fromEntries(
      ['id', 'timezone', 'window_start', 'window_end_exclusive', 'snapshot_time'].map((k) => [
        k,
        dataProfile[k],
      ]),
    ),
    retained_window: { source: 'synthetic', start: w.start, end_exclusive: w.end },
    countries: w.countries,
    available_dates: w.retainedDates,
    diagnostic_dates: w.diagnosticDates,
    kinds: KINDS,
    interpretation_version:
      w.family === 'delivered' ? 'completed-file-results/v2' : 'synthetic-retained/v1',
    ...(w.family === 'delivered' ? { result_delivery: delivery(w) } : {}),
  };
}
export function eventRecord(row, w) {
  const event = outageEvent(row, { source: 'r', data_end_exclusive: w.end });
  const kind = row.kind ?? 'as_outage',
    object = row.object ?? row.asn;
  const reference = `${kind}/${row.s_time}/${object}/${row.outage_id}/r`;
  Object.assign(event.item, { reference, kind, object, asns: row.asns ?? [row.asn] });
  const record = event.record.record;
  record.common.kind = kind;
  record.common.object = {
    kind: kind === 'country_outage' ? 'country' : kind === 'prefix_outage' ? 'prefix' : 'asn',
    value: object,
  };
  record.identity.legacy_reference = reference;
  if (kind === 'leak')
    event.item.lifecycle = { ...event.item.lifecycle, state: 'unknown', basis: 'unknown' };
  if (w.incident && kind === 'country_outage' && w.family === 'delivered') {
    event.item.country_incident = w.incident;
    event.item.lifecycle = {
      ...event.item.lifecycle,
      basis: 'country_incident',
      observed_at: row.observed_at ?? null,
    };
  }
  if (w.family !== 'delivered') delete event.item.lifecycle;
  event.item.content_version = event.record.content_version = 'sha256:' + hash(record);
  return event;
}
function core(url, w) {
  const q = url.searchParams,
    win = windowOf(url, w),
    kind = q.get('kind') ?? 'all',
    level = q.get('level') ?? 'all',
    family = q.get('family') ?? 'all',
    sort = q.get('sort') ?? 'severity',
    page = Number(q.get('page') ?? 1),
    size = Number(q.get('page_size') ?? 10),
    search = (q.get('q') ?? '').trim().toUpperCase(),
    hour = q.has('hour') ? Number(q.get('hour')) : null;
  if (q.has('hour') && !/^(?:[0-9]|1[0-9]|2[0-3])$/.test(q.get('hour')))
    throw new RangeError('时段须为0至23');
  if (q.get('country') && !w.countries.includes(q.get('country')))
    throw new RangeError('国家不在当前交付目录');
  if (w.family === 'retained' && (q.has('country') || q.has('start_time')))
    return fail(400, 'invalid_query', '旧留存只支持日期选择');
  let rows = w.records.filter(
    (r) =>
      iso(r.s_time) >= win.start &&
      iso(r.s_time) < win.end_exclusive &&
      (!q.get('country') || r.country === q.get('country')),
  );
  const scopedItems = rows.map((r) => eventRecord(r, w).item),
    familyMatches = (r) =>
      family === 'all' ||
      r.address_family === family ||
      (['ipv4', 'ipv6'].includes(family) && r.address_family === 'mixed'),
    count = scopedItems.filter(familyMatches).length;
  rows = rows.filter(
    (r) =>
      (kind === 'all' || (r.kind ?? 'as_outage') === kind) &&
      (level === 'all' || r.outage_level === level) &&
      (hour === null || new Date(Date.parse(iso(r.s_time)) + 28800000).getUTCHours() === hour),
  );
  let items = rows
    .map((r) => eventRecord(r, w).item)
    .filter(
      (r) =>
        familyMatches(r) &&
        (!search ||
          ['AS' + r.object, r.object, r.record_number].some((v) =>
            v.toUpperCase().includes(search),
          )),
    );
  const levels = { high: 0, middle: 1, low: 2 };
  items.sort(
    (a, b) =>
      (sort === 'severity' ? (levels[a.level] ?? 3) - (levels[b.level] ?? 3) : 0) ||
      b.start_time.localeCompare(a.start_time) ||
      a.reference.localeCompare(b.reference),
  );
  const body = {
    state: 'available',
    version: w.version,
    metadata: metadata(w),
    query: {
      date: q.get('date') ?? day(win.start),
      window_mode: q.has('start_time') ? 'range' : 'day',
      ...(q.has('country') ? { country: q.get('country') } : {}),
      ...win,
      kind,
      level,
      family,
      sort,
      hour,
      excluded_unknown_family: ['ipv4', 'ipv6'].includes(family)
        ? scopedItems.filter((r) => r.address_family === 'unknown').length
        : 0,
      q: q.get('q') ?? '',
      page,
      page_size: size,
    },
    overview: {
      record_count: count,
      visible_prefixes: null,
      visible_origin_ases: null,
      visible_prefixes_state: 'not_configured',
      visible_origin_ases_state: 'not_configured',
    },
    trend: null,
    events: {
      total: items.length,
      items: items.slice((page - 1) * size, page * size),
      distinct_prefixes: new Set(
        items.filter((r) => r.kind === 'prefix_outage').map((r) => r.object),
      ).size,
      page,
      page_size: size,
      page_count: Math.ceil(items.length / size),
    },
  };
  if (w.family === 'delivered') {
    const intervals = coveredIntervals(w, win),
      hourStart = Date.parse(win.start) + (hour ?? 0) * 3600000;
    if (
      !intervals.length ||
      (hour !== null &&
        !intervals.some(
          (p) =>
            Date.parse(p.start) < hourStart + 3600000 && Date.parse(p.end_exclusive) > hourStart,
        ))
    ) {
      body.state = 'window_not_retained';
      body.events = body.overview = body.trend = null;
    }
    body.metadata.query_coverage = {
      ...coverageOf(w, win),
      country_basis: 'event_list.attacked_country',
    };
  }
  if (w.family === 'retained' && !w.retainedDates.includes(body.query.date)) {
    body.state = w.diagnosticDates.includes(body.query.date)
      ? 'unavailable'
      : 'window_not_retained';
    body.message = body.state === 'unavailable' ? '人工来源校验失败，指标未知' : '该日未留存';
    body.events = body.overview = body.trend = null;
  }
  if (w.pathComparison && body.state === 'available')
    body.metadata.path_comparison = {
      state: 'available',
      version: 'rib_path_consumption_v1_' + hash('path-consumption'),
      comparison_version: 'rib_path_comparison_v1_' + hash('path-comparison'),
      interpretation_version: 'rrc25-raw-peer-rib-endpoint/as-sequence-v1',
      collector_id: 'rrc25',
      coverage: 'unknown',
      session_continuity: 'unknown',
      interval_change_count: null,
      left: { observed_at: at(0), sha256: hash('left') },
      right: { observed_at: at(480), sha256: hash('right') },
      limits: ['仅两个实际时点'],
      available_dates: ['2026-03-01'],
      family,
      unit: 'raw_peer_afi_safi_prefix',
      metrics: {
        same: 3,
        different: 2,
        left_only: 0,
        right_only: 0,
        not_comparable: 0,
        comparable_pairs: 5,
        different_fraction: 0.4,
      },
      examples: [],
    };
  return { status: body.state === 'unavailable' ? 503 : 200, body };
}
function series(url, w) {
  const win = windowOf(url, w),
    country = url.searchParams.get('country');
  if (!w.countries.includes(country)) return fail(400, 'invalid_query', '国家不在当前交付目录');
  return {
    status: 200,
    body: {
      query: { country, ...win, timezone: 'Asia/Shanghai', window_boundary: '[start,end)' },
      metadata: {
        version: w.version,
        collector_id: w.collector,
        interpretation_version: 'country-feature-series/v4',
        sample_seconds: 300,
        data_start: w.start,
        data_end_exclusive: w.end,
        units: {
          announce: 'accepted_route_element',
          withdraw: 'accepted_route_element',
          ipv4_prefixes: 'ipv4_24_covered_block',
          ipv6_prefixes: 'ipv6_48_covered_block',
          ipv4_addresses: 'ipv4_address',
        },
        measurement: {
          announce: 'accepted_announce_elements',
          withdraw: 'accepted_withdraw_elements',
          ipv4_prefixes: 'ipv4_24_union_blocks',
          ipv6_prefixes: 'ipv6_48_union_blocks',
          ipv4_addresses: 'ipv4_24_union_blocks_x256',
        },
        coverage: coverageOf(w, win),
      },
      data: {
        activity: w.activity
          .filter((p) => p.start >= win.start && p.end_exclusive <= win.end_exclusive)
          .map((p) =>
            w.otherComparison && country === w.otherComparison.country
              ? {
                  ...p,
                  announce:
                    p.start < at(15)
                      ? w.otherComparison.reference / 3
                      : w.otherComparison.current / 3,
                }
              : p,
          ),
        resources: w.resources.filter((p) => p.at > win.start && p.at <= win.end_exclusive),
      },
    },
  };
}
const fixtureGap = (code, message) => ({
  ...fail(501, 'fixture_unimplemented', message),
  fixtureGap: code,
});
const clampedInteger = (raw, fallback, minimum, maximum) =>
  Math.min(maximum, Math.max(minimum, /^[+-]?\d+$/.test(raw || '') ? Number(raw) : fallback));
function normalizeAsn(raw) {
  if (raw === null || raw === '') return '';
  const value = String(raw).trim().replace(/^AS/i, '');
  if (!/^\d+$/.test(value) || Number(value) <= 0 || Number(value) > 4294967295)
    throw new RangeError('ASN 格式无效');
  return String(Number(value));
}
// 对照 series_statistics.summarize_series：活动仅纳入完整文件区间，存量只统计实际状态点。
const stamp = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
function mergeIntervals(values) {
  const merged = [];
  let overlaps = false;
  for (const p of [...values].sort((a, b) => a.start.localeCompare(b.start))) {
    const last = merged.at(-1);
    if (last && p.start <= last.end_exclusive) {
      overlaps ||= p.start < last.end_exclusive;
      if (p.end_exclusive > last.end_exclusive) last.end_exclusive = p.end_exclusive;
    } else merged.push({ ...p });
  }
  return { merged, overlaps };
}
export function summarizeFrozenSeries(payload, seconds) {
  const { query, metadata: meta } = payload,
    outage = meta.interpretation_version === 'outage-series/v2',
    metrics = outage ? { outage_count: meta.unit } : meta.units,
    field = outage ? 'time_slot' : 'at',
    points = [...(outage ? payload.data : payload.data.resources)].sort((a, b) =>
      a[field].localeCompare(b[field]),
    ),
    windows = outage ? [] : payload.data.activity,
    buckets = [];
  for (
    let left = Date.parse(query.start);
    left < Date.parse(query.end_exclusive);
    left += seconds * 1000
  ) {
    const right = Math.min(left + seconds * 1000, Date.parse(query.end_exclusive)),
      start = stamp(left),
      end = stamp(right),
      intervals = mergeIntervals(
        meta.coverage.intervals
          .filter((p) => p.start < end && p.end_exclusive > start)
          .map((p) => ({
            start: p.start > start ? p.start : start,
            end_exclusive: p.end_exclusive < end ? p.end_exclusive : end,
          })),
      ).merged,
      covered =
        intervals.length === 1 &&
        intervals[0].start === start &&
        intervals[0].end_exclusive === end,
      samples = points.filter((p) =>
        outage ? p[field] >= start && p[field] < end : p[field] > start && p[field] <= end,
      ),
      activity = windows.filter(
        (p) => start <= p.start && p.start < p.end_exclusive && p.end_exclusive <= end,
      ),
      stats = {};
    for (const [key, unit] of Object.entries(metrics)) {
      if (!outage && ['announce', 'withdraw'].includes(key)) {
        const spans = mergeIntervals(
            activity.map((p) => ({ start: p.start, end_exclusive: p.end_exclusive })),
          ),
          values = activity.map((p) => p[key]).filter((v) => v !== null),
          observed = values.length && !spans.overlaps ? values.reduce((a, b) => a + b, 0) : null,
          complete =
            covered &&
            spans.merged.length === 1 &&
            spans.merged[0].start === start &&
            spans.merged[0].end_exclusive === end &&
            values.length === activity.length &&
            !spans.overlaps;
        stats[key] = {
          kind: 'window_count',
          unit,
          sample_count: activity.length,
          known_sample_count: values.length,
          source_intervals: spans.merged,
          overlapping_windows: spans.overlaps,
          known_window_sum: observed,
          total: complete ? observed : null,
        };
      } else {
        const all = samples.map((p) => ({ value: p[key], at: p[field] })),
          known = all.filter((p) => p.value !== null),
          first = all[0] ?? null,
          last = all.at(-1) ?? null;
        stats[key] = {
          kind: 'point',
          unit,
          sample_count: all.length,
          known_sample_count: known.length,
          first,
          last,
          known_sample_minimum: known.reduce((a, b) => (!a || b.value < a.value ? b : a), null),
          known_sample_maximum: known.reduce((a, b) => (!a || b.value > a.value ? b : a), null),
          known_sample_mean: known.length
            ? known.reduce((v, p) => v + p.value, 0) / known.length
            : null,
          first_to_last:
            all.length > 1 && first.value !== null && last.value !== null && first.at < last.at
              ? {
                  from: first,
                  to: last,
                  delta: last.value - first.value,
                  percent_of_first: first.value
                    ? ((last.value - first.value) / first.value) * 100
                    : null,
                }
              : null,
        };
      }
    }
    buckets.push({
      start,
      end_exclusive: end,
      coverage: { state: covered ? 'complete' : intervals.length ? 'partial' : 'none', intervals },
      metrics: stats,
    });
  }
  return {
    schema_version: 'series-statistics/v2',
    interval_seconds: seconds,
    extrema_ties: 'earliest_sample',
    buckets,
  };
}
function asCandidates(url, w) {
  const q = url.searchParams,
    win = windowOf(url, w),
    country = (q.get('country') ?? '').trim(),
    search = (q.get('q') ?? '').trim().toUpperCase().replace(/^AS/, ''),
    sort = q.get('sort') ?? 'activity',
    order = q.get('order') ?? 'desc',
    page = Number(q.get('page') ?? 1),
    size = Number(q.get('page_size') ?? 20);
  if (country && !w.countries.includes(country)) throw new RangeError('国家不在当前交付目录');
  if (search && !/^\d{1,10}$/.test(search)) throw new RangeError('候选搜索只接受 ASN 数字前缀');
  if (
    Date.parse(win.end_exclusive) - Date.parse(win.start) > 45 * 86400000 ||
    win.start < iso(dataProfile.window_start) ||
    win.end_exclusive > iso(dataProfile.window_end_exclusive)
  )
    throw new RangeError('候选窗口超出数据档或45天');
  const coverage = coverageOf(w, win);
  if (coverage.intervals.length && (win.start > w.start || win.end_exclusive < w.end))
    return fixtureGap('unfrozen_asn_window', 'AS 候选尚无该部分窗口的冻结特征输入');
  const entries = w.profiles.length
    ? w.profiles
    : ['64500', '64501', '64502'].map((asn) => ({ asn }));
  const items = coverage.intervals.length
    ? entries
        .map((e) => {
          const p = asProfile(e, w, true);
          return {
            asn: e.asn,
            countries: ['测试甲区'],
            country: '测试甲区',
            as_name: p.as_name,
            org_name: p.org_name,
            sample_count: 1,
            latest_observation: w.end,
            announce: p.announce,
            withdraw: p.withdraw,
            update_total: p.update_total,
            withdraw_rate: p.withdraw_rate,
            anomaly_count: null,
          };
        })
        .filter((p) => (!country || p.country === country) && (!search || p.asn.startsWith(search)))
    : [];
  const key =
    sort === 'activity' ? 'update_total' : sort === 'latest' ? 'latest_observation' : 'asn';
  items.sort((a, b) => {
    if (a[key] === null || b[key] === null)
      return a[key] === b[key] ? Number(a.asn) - Number(b.asn) : a[key] === null ? 1 : -1;
    const compare =
      key === 'latest_observation' ? a[key].localeCompare(b[key]) : Number(a[key]) - Number(b[key]);
    return (order === 'asc' ? compare : -compare) || Number(a.asn) - Number(b.asn);
  });
  return {
    status: 200,
    body: {
      state: coverage.intervals.length ? 'available' : 'window_not_observed',
      query: {
        ...win,
        timezone: dataProfile.timezone,
        window_boundary: '[start,end)',
        country,
        q: search,
        sort,
        order,
        page,
        page_size: size,
      },
      metadata: {
        version: w.version,
        collector_id: w.collector,
        scope_kind: 'delivered_asn_feature_samples',
        country_basis: 'result_delivery.features.country',
        // 本批固定输入只有有效 ASN，没有被排除的编号或样本。
        excluded_asns: { subject_count: 0, sample_count: 0, examples: [] },
        coverage,
        limitations: ['人工已交付文件样本；缺失保持null，不代表全网'],
      },
      total: items.length,
      page_count: Math.ceil(items.length / size),
      items: items.slice((page - 1) * size, page * size),
    },
  };
}
function legacyCountries(url, w) {
  const q = url.searchParams;
  if (
    !['start_time', 'end_time'].every((key) =>
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(q.get(key) ?? ''),
    )
  )
    throw new RangeError('旧国家列表须使用 YYYY-MM-DD HH:MM:SS');
  const start = iso(q.get('start_time')),
    end = iso(q.get('end_time'));
  if (start > end) throw new RangeError('开始时间不能晚于结束时间');
  if (!Array.isArray(w.legacyCountryRows))
    return fixtureGap('missing_legacy_country_rows', '旧国家原始点未冻结');
  const rawPage = q.get('page_num'),
    rawSize = q.get('page_size'),
    page = /^\d+$/.test(rawPage ?? '') && !rawPage.startsWith('0') ? Number(rawPage) : 1,
    size = ['5', '10', '20', '50'].includes(rawSize) ? Number(rawSize) : 5,
    countries = w.countries.filter((name) => name.includes(q.get('country') ?? ''));
  const data = countries.slice((page - 1) * size, page * size).map((country) => ({
    country,
    time_series_data: w.legacyCountryRows
      .filter((row) => row.country === country && row.t >= start && row.t <= end &&
        [row.v4Prefix_num, row.v6Prefix_num, row.v4IP_num].every(Number.isInteger))
      .sort((a, b) => a.t.localeCompare(b.t))
      .map(({ country: _country, t, ...values }) => ({
        time: new Date(Date.parse(t) + 28800000).toISOString().slice(0, 19).replace('T', ' '),
        ...values,
      })),
  }));
  // 保留后端现有页数公式和闭区间读取口径，不在夹具中另行修正。
  return {
    status: 200,
    body: {
      total_page: countries.length ? Math.floor(countries.length / size) + 1 : 1,
      record_count: countries.length,
      current_page: page,
      page_size: size,
      data,
    },
  };
}

function legacyAsFeatures(url, w) {
  const q = url.searchParams;
  if (
    !['start_time', 'end_time'].every((key) =>
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(q.get(key) ?? ''),
    )
  )
    throw new RangeError('旧 ASN 时序须使用 YYYY-MM-DD HH:mm:ss');
  const start = iso(q.get('start_time')),
    end = iso(q.get('end_time'));
  if (start > end) throw new RangeError('开始时间不能晚于结束时间');
  if (![w.legacyAsDirectory, w.legacyAsRows, w.legacyAsReadFailures].every(Array.isArray))
    return fixtureGap('missing_legacy_as_inputs', '旧 ASN 目录、原始时序或读取状态未冻结');
  // 此旧后端不去掉 AS 前缀；指定 ASN 覆盖国家候选筛选。
  const selected = q.get('asn'),
    country = q.get('country'),
    rawPage = q.get('page_num'),
    rawSize = q.get('page_size'),
    page = /^\d+$/.test(rawPage ?? '') && !rawPage.startsWith('0') ? Number(rawPage) : 1,
    size = ['5', '10', '20', '50'].includes(rawSize) ? Number(rawSize) : 5,
    directory = selected
      ? [
          w.legacyAsDirectory.find((e) => e.asn === selected) ?? {
            asn: selected,
            as_name: '',
            country: '',
            org_name: '',
          },
        ]
      : w.legacyAsDirectory.filter((e) => !country || e.country === country),
    selectedPage = directory.slice((page - 1) * size, page * size),
    readFailed = selectedPage.some((e) => w.legacyAsReadFailures.includes(e.asn)),
    data = selectedPage.map((entry) => ({
      ...entry,
      time_series_data: readFailed
        ? []
        : w.legacyAsRows
            .filter((p) => p.asn === entry.asn && p.t >= start && p.t < end)
            .sort((a, b) => a.t.localeCompare(b.t))
            .map(({ asn: _asn, t, ...values }) => ({
              time: new Date(Date.parse(t) + 28800000).toISOString().slice(0, 19).replace('T', ' '),
              ...values,
            })),
    }));
  // 保留旧后端的已知缺陷：读取异常变为空时序；没有候选时省略分页字段。
  return {
    status: 200,
    body: directory.length
      ? {
          total_page: Math.ceil(directory.length / size),
          record_count: directory.length,
          current_page: page,
          page_size: size,
          data,
        }
      : { total_page: 1, record_count: 0, data: [] },
  };
}

function countryAsOutages(url, w) {
  const win = windowOf(url, w),
    asMode = url.pathname.endsWith('/as-prefix'),
    country = asMode ? null : url.searchParams.get('country'),
    asn = asMode ? normalizeAsn(url.searchParams.get('asn')) : null;
  if (!asMode && !w.countries.includes(country)) throw new RangeError('国家不在当前交付目录');
  if (Date.parse(win.end_exclusive) - Date.parse(win.start) > 86400000 * (asMode ? 45 : 1))
    throw new RangeError('中断曲线超过允许的查询天数');
  const prefixMode = asMode || url.pathname.endsWith('/country-prefix');
  if (prefixMode && (!Array.isArray(w.coarseRoutingPrefixes) || !Array.isArray(w.prefixOutageRows)))
    return fixtureGap('missing_prefix_outage_inputs', '前缀事件或粗路由目录未冻结');
  if (prefixMode && !w.coarseRoutingPrefixes.length)
    return fail(503, 'unavailable', '粗路由筛选数据不可用');
  let rows = prefixMode
    ? w.prefixOutageRows.filter(
        (r) => (asMode ? r.asn === asn : r.country === country) && w.coarseRoutingPrefixes.includes(r.prefix),
      )
    : w.records.filter((r) => (r.kind ?? 'as_outage') === 'as_outage');
  if (prefixMode) {
    rows = [...rows].sort((a, b) => (a.e_time || '9999').localeCompare(b.e_time || '9999'));
    const seen = new Set();
    rows = rows.filter((r) => {
      const key = r.prefix + '|' + iso(r.s_time);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  const coverage = coverageOf(w, win),
    intervals = w.intervals ?? [{ start: w.start, end_exclusive: w.end }],
    data = [];
  for (let t = Date.parse(win.start); t < Date.parse(win.end_exclusive); t += 180000) {
    const time = stamp(t),
      covered = intervals.find((p) => p.start <= time && time < p.end_exclusive),
      active = rows.filter(
        (r) =>
          (asMode ? r.asn === asn : r.country === country) && iso(r.s_time) <= time && (!r.e_time || iso(r.e_time) > time),
      ),
      state = !covered
        ? 'not_observed'
        : active.some((r) => iso(r.s_time) < covered.start)
          ? 'unknown'
          : 'observed';
    data.push({
      time_slot: time,
      outage_count:
        state === 'observed'
          ? new Set(active.map((r) => (prefixMode ? r.prefix : r.asn))).size
          : null,
      observation_state: state,
    });
  }
  return {
    status: 200,
    body: {
      query: {
        ...win,
        timezone: dataProfile.timezone,
        window_boundary: '[start,end)',
        country,
        asn,
      },
      metadata: {
        version: w.version,
        interpretation_version: 'outage-series/v2',
        collector_id: w.collector,
        data_start: w.start,
        data_end_exclusive: w.end,
        coverage,
        metric: 'concurrent_outage_objects',
        unit: prefixMode ? 'prefix' : 'asn',
        sample_seconds: 180,
        population: prefixMode ? 'coarse_routing_prefixes' : 'detected_asns',
      },
      data,
    },
  };
}
function asProfile(e, w, selected) {
  if (e.emptyFeatureSeries) {
    const current = [
      'announce',
      'withdraw',
      'update_total',
      'peak_updates',
      'withdraw_rate',
      'latest_observation',
      'peak_time',
      'ipv4_prefixes',
      'ipv6_prefixes',
      'ipv4_addresses',
    ];
    const changes = ['ipv4_prefix_change', 'ipv6_prefix_change', 'ipv4_address_change'];
    return {
      asn: e.asn,
      as_name: '',
      org_name: '',
      country: '',
      as_type: '',
      global_rank: null,
      country_rank: null,
      important: false,
      ...Object.fromEntries(
        [
          ...current,
          ...changes,
          'previous_update_total',
          'update_change_rate',
          'resource_change',
          'resource_change_rate',
          'volatility',
        ].map((key) => [key, null]),
      ),
      sample_count: 0,
      previous_sample_count: 0,
      anomaly_count: 0,
      high_risk_count: 0,
      sparkline: [],
      series: [],
      null_reasons: {
        ...Object.fromEntries([...current, 'update_change_rate'].map((key) => [key, 'no_samples'])),
        ...Object.fromEntries(changes.map((key) => [key, 'current_unknown'])),
        previous_update_total: selected ? 'previous_window_not_queried' : 'no_previous_samples',
        resource_change: 'components_unknown',
        resource_change_rate: 'components_unknown',
        volatility: 'fewer_than_two_samples',
      },
    };
  }
  const announce = Object.hasOwn(e, 'announce') ? e.announce : 60,
    withdraw = e.unavailable ? null : (e.withdraw ?? 0),
    total = announce === null || withdraw === null ? null : announce + withdraw,
    change = selected || e.unavailable ? null : (e.ipv4_prefix_change ?? null);
  return {
    asn: e.asn,
    as_name: Object.hasOwn(w.asNames ?? {}, e.asn) ? w.asNames[e.asn] ?? '' : `EXAMPLE-NET-${e.asn}`,
    org_name: w.asNames ? '' : 'Synthetic Org',
    country: '测试甲区',
    as_type: 'Unknown',
    global_rank: null,
    country_rank: null,
    important: false,
    announce,
    withdraw,
    update_total: total,
    withdraw_rate: total ? (withdraw / total) * 100 : null,
    previous_update_total: null,
    update_change_rate: null,
    sample_count: 1,
    latest_observation: w.end,
    ipv4_prefixes: e.unavailable ? null : 106,
    ipv6_prefixes: e.unavailable ? null : 16,
    ipv4_addresses: e.unavailable ? null : 27136,
    ipv4_prefix_change: change,
    ipv6_prefix_change: null,
    ipv4_address_change: null,
    resource_change: change === null ? null : Math.abs(change),
    resource_change_rate: change === null ? null : (Math.abs(change) / (106 - change)) * 100,
    peak_updates: total,
    peak_time: w.start,
    volatility: null,
    anomaly_count: 0,
    high_risk_count: 0,
    sparkline: [],
    series: [],
    previous_sample_count: selected ? 0 : 1,
    null_reasons: {
      previous_update_total: selected ? 'previous_window_not_queried' : 'value_missing',
      update_change_rate:
        total === null
          ? 'value_missing'
          : selected
            ? 'previous_window_not_queried'
            : 'value_missing',
      volatility: 'fewer_than_two_samples',
      ipv6_prefix_change: e.unavailable ? 'current_unknown' : 'baseline_unknown',
      ipv4_address_change: e.unavailable ? 'current_unknown' : 'baseline_unknown',
      ...(change === null
        ? {
            ipv4_prefix_change: e.unavailable ? 'current_unknown' : 'baseline_unknown',
            resource_change: 'components_unknown',
            resource_change_rate: 'components_unknown',
          }
        : {}),
      ...(total === null ? { update_total: 'value_missing', peak_updates: 'value_missing' } : {}),
      ...(!total ? { withdraw_rate: total === null ? 'value_missing' : 'zero_denominator' } : {}),
      ...(announce === null ? { announce: 'value_missing' } : {}),
      ...(withdraw === null ? { withdraw: 'value_missing' } : {}),
      ...(e.unavailable
        ? {
            ipv4_prefixes: 'value_missing',
            ipv6_prefixes: 'value_missing',
            ipv4_addresses: 'value_missing',
          }
        : {}),
    },
  };
}
function asOverview(url, w) {
  const win = windowOf(url, w),
    asn = normalizeAsn(url.searchParams.get('asn')),
    limit = clampedInteger(url.searchParams.get('limit'), 6, 3, 12),
    entries = w.profiles.length
      ? [...w.profiles]
      : ['64500', '64501', '64502'].map((asn) => ({ asn }));
  if (asn && w.emptyFeatureAsns?.includes(asn) && !entries.some((e) => e.asn === asn))
    entries.push({ asn, emptyFeatureSeries: true });
  if (entries.find((e) => e.asn === asn)?.unavailable)
    return fail(503, 'unavailable', '该 ASN 人工读取失败，数值未知');
  if (asn && !entries.some((e) => e.asn === asn))
    return fixtureGap('unfrozen_asn', '此 ASN 尚无冻结特征输入');
  const scope = asn ? entries.filter((e) => e.asn === asn) : entries,
    profiles = scope.map((e) => asProfile(e, w, Boolean(asn))),
    body = {
      start_time: win.start,
      end_time: win.end_exclusive,
      timezone: 'Asia/Shanghai',
      latest_observation: profiles.some((p) => p.sample_count > 0) ? w.end : null,
      scope_kind: asn ? 'selected_asn' : 'operational_asn_cohort',
      scope_note: '人工已交付候选集合，不是全网 ASN',
      candidate_pool_size: scope.length,
      scope_size: scope.length,
      feature_asn_count: profiles.filter((p) => p.sample_count > 0).length,
      important_asn_count: 0,
      asns_with_anomalies: 0,
      delivery_coverage: {
        version: w.version,
        state: 'complete',
        intervals: [{ start: w.start, end_exclusive: w.end }],
      },
      window_boundary: '[start,end)',
      selected_asn: asn ? (profiles.find((e) => e.asn === asn) ?? null) : null,
    };
  for (const metric of ['update', 'withdraw_rate', 'resource_change', 'volatility']) {
    const key =
      metric === 'update'
        ? 'update_total'
        : metric === 'resource_change'
          ? 'resource_change_rate'
          : metric;
    const ranked = profiles
      .filter(
        (p) =>
          p[key] !== null &&
          (metric !== 'volatility' || p.sample_count > 1) &&
          (metric !== 'withdraw_rate' || p.update_total > 0),
      )
      .sort(
        (a, b) => (b[key] ?? -Infinity) - (a[key] ?? -Infinity) || Number(a.asn) - Number(b.asn),
      )
      .slice(0, limit);
    body[metric + '_leader'] = ranked[0] ?? null;
    body[metric + '_rankings'] = ranked;
  }
  body.anomaly_rankings = profiles.filter((p) => p.anomaly_count > 0).slice(0, limit);
  return { status: 200, body };
}
function samples(url, w) {
  const q = url.searchParams,
    members = url.pathname.endsWith('/members');
  if (!/^[A-Z]{2}$/.test(q.get('country') ?? ''))
    return fail(400, 'invalid_query', '国家代码应为两个大写字母');
  if (q.get('country') !== 'AA') return fail(400, 'invalid_query', '当前冻结目录没有此代码');
  const base = {
    schema: 'country-samples/v1',
    country: q.get('country'),
    state: w.samples.some((p) => p.state === 'partial') ? 'partial' : 'available',
    version: w.version,
    source: {
      collector: w.collector,
      run: 'synthetic-quality-evaluation',
      files: w.samples.length,
      start: w.start,
      end_exclusive: w.end,
      country_component: null,
    },
    timezone: 'Asia/Shanghai',
    fixed_cohort: false,
    paths: 'not_computed',
    limitations: ['单采集器控制面；成员集合不是固定全国分母'],
  };
  if (!members) {
    const win = windowOf(url, w),
      points = w.samples.filter((p) => p.at > win.start && p.at <= win.end_exclusive);
    return {
      status: 200,
      body: {
        ...base,
        state: points.length ? base.state : 'unobserved',
        query: win,
        points,
        coverage: points.length ? 'complete' : 'unobserved',
        gaps: points.length ? [] : [win],
      },
    };
  }
  const point = w.samples.find((p) => p.at === iso(q.get('at'))),
    page = Number(q.get('page') ?? 1),
    size = Number(q.get('page_size') ?? 50),
    kind = q.get('kind') ?? 'asns',
    classification = q.get('classification') ?? 'all',
    search = q.get('q') ?? '';
  const items = point
    ? (w.members[kind] ?? [])
        .filter(
          (i) =>
            (classification === 'all' || i.classification === classification) &&
            i.value.includes(search),
        )
        .sort((a, b) => a.value.localeCompare(b.value, 'en'))
    : [];
  return {
    status: 200,
    body: {
      ...base,
      state: point ? base.state : 'unobserved',
      query: { at: iso(q.get('at')), kind, classification, q: search, page, page_size: size },
      items: items.slice((page - 1) * size, page * size),
      total: point ? items.length : null,
      source_id: point?.source_id ?? null,
      receipt_sha: point?.receipt_sha ?? null,
      sample: point?.sample ?? null,
    },
  };
}
function rib(url, w) {
  const versions = ['2026-03-01', '2026-03-02'].map((date, i) => ({
    date,
    observed_at: at(0, date),
    version: 'rib_snapshot_v1_' + hash('synthetic-rib-' + i),
  }));
  if (url.pathname === '/api/v1/rib-snapshots') {
    const selected =
      url.searchParams.get('latest') === 'true'
        ? versions.slice(-1)
        : url.searchParams.has('date')
          ? versions.filter((i) => i.date === url.searchParams.get('date'))
          : versions;
    return {
      status: 200,
      body: {
        state: 'available',
        snapshots: selected,
        days: versions.map((i) => ({ date: i.date, state: 'available', version: i.version })),
      },
    };
  }
  const snap = versions.find((i) => i.version === url.pathname.split('/')[4]);
  if (!snap) return fail(404, 'unknown_version', '快照版本不存在');
  const source = {
      collector_id: 'rrc25',
      sha256: hash('synthetic-rib-source-' + snap.date),
      coverage: 'unknown',
    },
    base = {
      state: 'available',
      ...snap,
      family: url.searchParams.get('family') ?? 'all',
      source,
      origin_rule: 'rib-attributed-origin/private-skip-v1',
      limitations: ['人工单快照，不证明连续路由状态'],
    };
  const asn = /\/asns\/(\d+)$/.exec(url.pathname)?.[1],
    count = snap.date === '2026-03-01' ? 2 : 3;
  const observation = (prefix, i, origin = 64500) => ({
    family: 'ipv4',
    prefix,
    safi: 1,
    peer: { index: i, bgp_id: '192.0.2.1', ip: '192.0.2.1', asn: 64496 },
    physical_record: i + 1,
    decoded_offset: i * 100,
    entry_index: 0,
    originated_time_epoch: 1772323200,
    as_path_hex: null,
    as4_path_hex: null,
    raw_origin_asn: origin,
    attributed_origin_asn: origin,
    reason: 'explicit_terminal_asn',
  });
  if (asn)
    return {
      status: 200,
      body: {
        ...base,
        asn: Number(asn),
        unit: 'distinct_origin_prefix',
        prefix_count: count,
        sample_limit: 20,
        sample_truncated: false,
        items: Array.from({ length: count }, (_, i) =>
          observation(`198.18.${i + (asn === '64501' ? 1 : 0)}.0/24`, i, Number(asn)),
        ),
      },
    };
  if (url.pathname.endsWith('/observations')) {
    const { family, date, origin_rule, limitations, ...common } = base;
    return {
      status: 200,
      body: {
        ...common,
        page: 1,
        page_size: 50,
        total: 5,
        items: Array.from({ length: 5 }, (_, i) =>
          observation(`198.18.${[0, 0, 1, 1, 2][i]}.0/24`, i, i < 3 ? 64500 : 64501),
        ),
      },
    };
  }
  return {
    status: 200,
    body: {
      ...base,
      unit: 'distinct_prefix_and_origin_asn',
      metrics: {
        visible_prefixes: 3,
        visible_origin_ases: 2,
        attributed_prefixes: 3,
        unattributed_prefixes: 0,
        rib_entries: 5,
        unattributed_entries: 0,
      },
    },
  };
}
function exactEvents(url, w) {
  const q = url.searchParams,
    win = windowOf(url, w),
    asn = normalizeAsn(q.get('asn')),
    size = clampedInteger(q.get('page_size'), 10, 1, 50);
  const rows = w.records
    .filter(
      (r) =>
        (r.asns ?? [r.asn]).includes(asn) &&
        iso(r.s_time) >= win.start &&
        iso(r.s_time) < win.end_exclusive,
    )
    .sort(
      (a, b) =>
        iso(b.s_time).localeCompare(iso(a.s_time)) ||
        eventRecord(b, w).item.reference.localeCompare(eventRecord(a, w).item.reference),
    );
  return {
    status: 200,
    body: {
      match_mode: 'asn_token_exact',
      asn,
      record_count: String(rows.length),
      total_page: rows.length ? 1 : 0,
      scope_note: '按开始时间和精确 ASN token 筛选',
      delivery_coverage: {
        version: w.version,
        state: 'complete',
        intervals: [{ start: w.start, end_exclusive: w.end }],
      },
      data: rows.slice(0, size).map((r) => ({
        event_type: r.kind,
        level: r.outage_level,
        start_time: iso(r.s_time),
        end_time: r.e_time ? iso(r.e_time) : '',
        attacker_as: '',
        attacked_as: r.asn,
        event_info: r.event_info ?? '',
        detail_url: eventRecord(r, w).item.reference,
        affected_prefix: r.outage_prefixes.join(','),
        attacker_org: '',
        attacked_org: '',
        attacker_country: '',
        attacked_country: r.country,
        semantic_guardrails: {
          contract_version: 'legacy_event_semantic_guardrails_v1',
          lifecycle_state: 'recorded',
          attribution_state: 'detector_fact_only',
          ratio_state: 'recompute_required',
          blocked_claims: ['actual_impact'],
          reason_codes: ['synthetic_record'],
        },
      })),
    },
  };
}
function historical(url, w) {
  if (w.family !== 'historical') return fail(404, 'not_found', '此冻结世界无历史发布');
  const base = {
    revision: 1,
    publication_id: w.publication,
    publication_state: 'published',
    observation_state: 'evidence_complete',
    data_mode: 'replay',
    data_through: w.end,
    is_final_in_data_range: true,
    lifecycle_state: 'unknown',
    quality_state: 'complete',
    missing_slot_count: 0,
    collector_id: 'rrc25',
    incident_id: 'synthetic-incident',
    cohort_id: 'synthetic-cohort',
    window_start_utc: w.start,
    window_end_utc: w.end,
  };
  if (url.pathname === '/api/v2/events/resolve') {
    const reference = eventRecord(w.records[0], w).item.reference;
    if (url.searchParams.get('ref') !== reference) return fail(404, 'not_found', '记录引用不存在');
    return {
      status: 200,
      body: {
        schema_version: 'country_outage_general_resolution_v1',
        ...base,
        legacy_reference: reference,
        event_type: 'country_outage',
        country_code: 'AA',
        latest_revision: 1,
        capabilities: {
          overview: 'available',
          event_series: 'available',
          affected_as: 'available',
          path_downstreams: 'available',
          full_path_evidence: 'audit_only',
        },
      },
    };
  }
  if (url.pathname.split('/')[4] !== 'synthetic-incident')
    return {
      status: 404,
      body: {
        status: false,
        msg: '未找到该国家中断事件事实',
        observation_state: 'event_not_found',
      },
    };
  if (
    url.searchParams.get('publication_id') &&
    url.searchParams.get('publication_id') !== w.publication
  )
    return {
      status: 404,
      body: {
        status: false,
        msg: '请求的发布快照不存在或不可读取',
        observation_state: 'publication_not_found',
      },
    };
  const historicalPage = (rows, fallback = 60) => {
    const positive = (key, defaultValue) =>
      /^[-+]?\d+$/.test(url.searchParams.get(key) ?? '')
        ? Math.max(1, Number(url.searchParams.get(key)))
        : defaultValue;
    const size = Math.min(60, positive('page_size', fallback)),
      pageCount = Math.max(1, Math.ceil(rows.length / size)),
      page = Math.min(positive('page', 1), pageCount);
    return {
      page,
      page_size: size,
      page_count: pageCount,
      total: rows.length,
      items: rows.slice((page - 1) * size, page * size),
    };
  };
  if (url.pathname.endsWith('/overview')) {
    if (!w.historicalOverview) return fixtureGap('missing_historical_overview', '历史概况未冻结');
    return {
      status: 200,
      body: {
        schema_version: 'country_outage_general_overview_v1',
        ...base,
        event: {
          legacy_reference: eventRecord(w.records[0], w).item.reference,
          country_code: 'AA',
          detected_at_utc: w.records[0].s_time,
          event_end_at_utc: null,
          event_duration_seconds: null,
        },
        ...structuredClone(w.historicalOverview),
        capabilities: {
          overview: 'available',
          event_series: 'available',
          affected_as: 'available',
          path_downstreams: 'available',
          full_path_evidence: 'audit_only',
        },
      },
    };
  }
  if (url.pathname.endsWith('/asns')) {
    if (!Array.isArray(w.historicalAsns))
      return fixtureGap('missing_historical_asns', '历史窗口 ASN 名单未冻结');
    const classification = url.searchParams.get('classification') ?? 'all',
      sort = url.searchParams.get('sort') ?? 'default',
      query = url.searchParams.get('query') ?? '',
      normalized = query.trim().toLowerCase().replace(/^as/, '');
    if (!['default', 'asn_asc'].includes(sort))
      return {
        status: 400,
        body: { status: false, msg: 'sort 参数无效', observation_state: 'invalid_query' },
      };
    const rows = w.historicalAsns.filter(
      (row) =>
        (classification === 'all' || row.event_classification === classification) &&
        (!normalized ||
          ['asn', 'as_name', 'organization', 'nature']
            .map((key) => String(row[key] ?? '').toLowerCase())
            .join(' ')
            .includes(normalized)),
    );
    if (sort === 'asn_asc') rows.sort((a, b) => a.asn - b.asn);
    return {
      status: 200,
      body: {
        schema_version: 'country_outage_general_affected_as_page_v1',
        ...base,
        ...historicalPage(rows),
        classification,
        query,
        sort,
      },
    };
  }
  const semantics = 'observed_ordered_rrc25_path_association_not_dependency_or_cause';
  const item = {
    affected_asn: 64500,
    downstream_asn: 64501,
    downstream_as_name: null,
    downstream_organization: null,
    downstream_nature: null,
    downstream_name_state: 'unknown',
    downstream_organization_state: 'unknown',
    downstream_nature_state: 'unknown',
    observed_path_count: 1,
    associated_fixed_prefix_count: 1,
    independent_direction_count: 1,
    route_observation_count: 1,
    concurrent_state_point_count: 1,
    first_concurrent_state_point_utc: at(10),
    last_concurrent_state_point_utc: at(10),
    peak_concurrent_interrupted_prefix_count: 1,
    peak_concurrent_ipv4_address_count: 256,
    peak_concurrent_ipv6_slash48_count: 0,
    path_samples: [
      {
        prefix: '192.0.2.0/24',
        address_family: 'ipv4',
        as_path_id: 'synthetic-path',
        as_path_canonical: '64500 64502 64501',
        independent_peer_asns: [64496],
        route_observation_count: 1,
      },
    ],
    relationship_semantics: semantics,
  };
  const affected = url.searchParams.has('affected_asn')
      ? Number(url.searchParams.get('affected_asn'))
      : null,
    scope = url.searchParams.get('scope') ?? 'all',
    query = url.searchParams.get('query') ?? '',
    normalized = query.trim().toLowerCase().replace(/^as/, ''),
    items = [item].filter(
      (row) =>
        (affected === null || row.affected_asn === affected) &&
        (scope !== 'concurrent' || row.concurrent_state_point_count > 0) &&
        (!normalized ||
          [
            'affected_asn',
            'downstream_asn',
            'downstream_as_name',
            'downstream_organization',
            'downstream_nature',
          ]
            .map((key) => String(row[key] ?? '').toLowerCase())
            .join(' ')
            .includes(normalized)),
    );
  return {
    status: 200,
    body: {
      schema_version: 'country_outage_general_path_downstream_page_v1',
      ...base,
      ...historicalPage(items),
      affected_asn: affected,
      scope,
      query,
      relationship_semantics: semantics,
    },
  };
}
function dispatch(url, w) {
  const p = url.pathname,
    q = url.searchParams;
  const legacy=legacyEventParameters(p);
  // 实际 Flask 路由的 event_id 使用 int 转换器，错误路径先返回404，不进入业务读取。
  if (legacy?.invalid) return fail(404,'not_found','路径参数不匹配历史事件路由');
  validate(url);
  if (q.has('version') && q.get('version') !== w.version && !p.includes('/rib-snapshots') && !legacy)
    return fail(
      409,
      p.startsWith('/api/v1/features/') ? 'version_conflict' : 'unavailable',
      '请求版本与当前交付不一致',
    );
  if (p === '/api/v1/healthz')
    return {
      status: 200,
      body: {
        status: 'ok',
        service: 'synthetic-query-fixture',
        time: w.end,
        result_delivery: delivery(w),
      },
    };
  if (p === '/api/v1/core-overview') return core(url, w);
  if (p === '/api/v1/core-overview/record') {
    const e = w.records
      .map((r) => eventRecord(r, w))
      .find((e) => e.item.reference === q.get('ref'));
    return e
      ? {
          status: 200,
          body: { state: 'available', version: w.version, metadata: metadata(w), ...e },
        }
      : fail(404, 'not_found', '当前交付没有该记录');
  }
  if (legacy && matchOperation(p)?.get?.operationId === 'getEventDetail') {
    if (!KINDS.includes(legacy.kind)) return {status:200,body:{}};
    if (w.legacyEventSource?.state === 'not_configured')
      return fail(503,'unavailable','当前模拟场景未配置历史事件数据源');
    return {...fail(501,'fixture_unimplemented','历史事件明细尚无冻结输入'),fixtureGap:'legacy_event_detail_not_frozen'};
  }
  // C4 的故障作用于国家活动及资源的同一统计源，不能通过别名接口读回业务值。
  if (w.failure && /^\/api\/v1\/features\/countries(?:\/(?:comparison|series|overview))?$/.test(p))
    return fail(503,'unavailable','人工故障：来源不可读，未返回业务数值');
  if (p === '/api/v1/features/countries/comparison') {
    const copy = structuredClone(w.comparison);
    copy.metadata.version = w.version;
    if (w.otherComparison && q.get('country') === w.otherComparison.country) {
      const c = w.otherComparison;
      copy.query.country = c.country;
      Object.assign(copy.metrics.announce.reference, {value:c.reference,known_window_sum:c.reference});
      Object.assign(copy.metrics.announce.current, {value:c.current,known_window_sum:c.current});
      copy.metrics.announce.comparison.delta = c.current-c.reference;
      copy.metrics.announce.comparison.percent_of_reference = c.reference ? 100*(c.current-c.reference)/c.reference : null;
    }
    const expected = {
        start_time: copy.query.current.start,
        end_time: copy.query.current.end_exclusive,
        reference_start_time: copy.query.reference.start,
        reference_end_time: copy.query.reference.end_exclusive,
      };
    const reversed = {
      start_time:copy.query.reference.start,end_time:copy.query.reference.end_exclusive,
      reference_start_time:copy.query.current.start,reference_end_time:copy.query.current.end_exclusive
    };
    if (w.countries.includes(q.get('country')) && q.get('country') === copy.query.country &&
        Object.entries(expected).some(([key,v])=>iso(q.get(key))!==iso(v)) &&
        Object.entries(reversed).every(([key,v])=>iso(q.get(key))===iso(v)))
      return reverseFrozenComparison(copy);
    if (
      !w.countries.includes(q.get('country')) ||
      Object.entries(expected).some(([key, v]) => iso(q.get(key)) !== iso(v))
    ) {
      if (q.get('country') === w.comparison.query.country && Array.isArray(w.activity) &&
          Array.isArray(w.resources)) {
        const payloads = {};
        for (const side of ['reference','current']) {
          payloads[side] = {};
          const start = q.get(side === 'reference' ? 'reference_start_time' : 'start_time');
          const end = q.get(side === 'reference' ? 'reference_end_time' : 'end_time');
          for (const [kind, path, reader] of [
            ['features','/api/v1/features/countries/series',series],
            ['as_outage','/api/v1/features/outages/country-as',countryAsOutages],
            ['prefix_outage','/api/v1/features/outages/country-prefix',countryAsOutages],
          ]) {
            const input = new URL(path,url);
            input.search = new URLSearchParams({country:q.get('country'),start_time:start,end_time:end});
            const response = reader(input,w);
            if (response.status !== 200 || response.fixtureGap) return response;
            payloads[side][kind] = response.body;
          }
        }
        return comparisonFromSeries(Object.fromEntries(
          ['country','start_time','end_time','reference_start_time','reference_end_time','version']
            .filter(key=>q.has(key)).map(key=>[key,q.get(key)])),payloads);
      }
      return {
        ...fail(501, 'fixture_unimplemented', '该合法窗口或国家尚无冻结输入，本次评测无效'),
        fixtureGap: 'unfrozen_comparison_scope',
      };
    }
    if (q.get('country') !== copy.query.country)
      return fail(400, 'invalid_query', '该国家没有已冻结比较输入');
    return { status: 200, body: copy };
  }
  if (p === '/api/v1/features/countries') return legacyCountries(url, w);
  if (p === '/api/v1/features/countries/overview') return countryOverview(url, w);
  if (p === '/api/v1/resources' || p === '/api/v1/result-rollups') return independentStatistics(url, w);
  if (p === '/api/v1/features/ases') return legacyAsFeatures(url, w);
  if (p === '/api/v1/features/outages/country-prefix') return countryAsOutages(url, w);
  if (p === '/api/v1/features/outages/as-prefix') return countryAsOutages(url, w);
  if (p === '/api/v1/features/countries/series') return series(url, w);
  if (p === '/api/v1/features/ases/overview') return asOverview(url, w);
  if (p === '/api/v1/features/ases/candidates') return asCandidates(url, w);
  if (p === '/api/v1/features/outages/country-as') return countryAsOutages(url, w);
  if (p.startsWith('/api/v1/country-samples')) return samples(url, w);
  if (p.startsWith('/api/v1/rib-snapshots')) return rib(url, w);
  if (p === '/api/v1/features/ases/events') return exactEvents(url, w);
  if (
    p === '/api/v2/events/resolve' ||
    /country-outages\/[^/]+\/(path-downstreams|overview|asns)$/.test(p)
  )
    return historical(url, w);
  return {
    ...fail(501, 'fixture_unimplemented', '冻结服务未实现该入口，本次评测无效'),
    fixtureGap: matchOperation(p) ? 'legal_endpoint_not_implemented' : 'unknown_endpoint',
  };
}
export function worldResponse(url, w, { method = 'GET' } = {}) {
  let result;
  try {
    result = method === 'GET' ? dispatch(url, w) : fail(405, 'method_not_allowed', '只允许读取');
    if (
      url.searchParams.has('summary_seconds') &&
      result.status === 200 &&
      [
        '/api/v1/features/countries/series',
        '/api/v1/features/outages/country-as',
        '/api/v1/features/outages/country-prefix',
        '/api/v1/features/outages/as-prefix',
      ].includes(url.pathname)
    )
      result.body.summary = summarizeFrozenSeries(
        result.body,
        Number(url.searchParams.get('summary_seconds')),
      );
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    result = fail(400, 'invalid_query', e.message);
  }
  if (
    url.pathname.startsWith('/api/v1/features/') &&
    [400, 409, 503].includes(result.status) &&
    !result.fixtureGap
  )
    result.body = { status: false, msg: result.body.message ?? '交付版本不一致' };
  if (
    url.pathname.startsWith('/api/v1/country-samples') &&
    [400, 409, 503].includes(result.status) &&
    !result.fixtureGap
  )
    result.body = { state: 'unavailable', message: result.body.message };
  return {
    ...result,
    headers: { 'content-type': 'application/json',
      ...(!legacyEventParameters(url.pathname) ? {'x-domeye-result-version':w.version} : {}) },
  };
}
