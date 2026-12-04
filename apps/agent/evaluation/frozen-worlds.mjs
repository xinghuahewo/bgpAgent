// 中文伪代码：按题号构造可重复的人工世界；业务响应只由这些原始事实投影，答案不进入服务。
// 不读取数据库、运行配置或旧回放。不同数据族分别保留身份、时间及适用范围。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
export const hash = (value) =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');
export const iso = (value) => {
  const text = String(value).trim().replace(' ', 'T');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})?$/.test(text))
    throw new RangeError('需要秒级时间');
  const [year, month, day] = text.slice(0, 10).split('-').map(Number),
    calendar = new Date(Date.UTC(year, month - 1, day));
  if (
    calendar.getUTCFullYear() !== year ||
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== day ||
    Number(text.slice(11, 13)) > 23 ||
    Number(text.slice(14, 16)) > 59 ||
    Number(text.slice(17, 19)) > 59
  )
    throw new RangeError('日期或时间无效');
  const date = new Date(/(?:Z|[+-]\d{2}:\d{2})$/.test(text) ? text : text + '+08:00');
  if (!Number.isFinite(date.getTime())) throw new RangeError('时间无效');
  return date.toISOString().replace('.000Z', 'Z');
};
export const at = (minute, day = '2026-03-01') =>
  new Date(Date.parse(day + 'T00:00:00Z') + minute * 60000).toISOString().replace('.000Z', 'Z');
export const loadComparison = (id) => {
  if (!['S1', 'S2'].includes(id)) throw new Error('未知冻结比较制品');
  return JSON.parse(readFileSync(new URL(`../fixtures/comparison-${id}.json`, import.meta.url)));
};
export const loadOutages = (id) => {
  if (id !== 'A1') throw new Error('未知冻结中断制品');
  return JSON.parse(readFileSync(new URL('../fixtures/as-outage-A1.json', import.meta.url)));
};
export const KINDS = [
  'prefix_outage',
  'as_outage',
  'leak',
  'hijack',
  'sub_hijack',
  'country_outage',
];
const prefixes = ['192.0.2.0/24', '198.51.100.0/24', '203.0.113.0/24'];
export function row(asn = '64500', minute = 3, overrides = {}) {
  return {
    asn: String(asn),
    s_time: at(minute),
    e_time: at(minute + 5),
    outage_id: `synthetic-${asn}-${minute}`,
    outage_level: 'high',
    event_info: `AS${asn} EXAMPLE-NET-${asn}`,
    outage_prefixes: [prefixes[0]],
    max_outage_prefix_num: 1,
    total_prefix_num: 12,
    max_outage_prefix_ratio: 1 / 12,
    duration: '00:05:00',
    country: '测试甲区',
    kind: 'as_outage',
    ...overrides,
  };
}
export function makeWorld({
  caseId = 'C1',
  fixture = 'S1',
  outages,
  failure = false,
  ...options
} = {}) {
  const comparison =
    typeof fixture === 'object' ? structuredClone(fixture) : loadComparison(fixture);
  const saved =
    typeof outages === 'object' ? structuredClone(outages) : outages ? loadOutages(outages) : null;
  const world = {
    id: caseId,
    family: 'delivered',
    legacyEventSource: { state: 'not_configured' },
    version: comparison.metadata.version,
    collector: comparison.metadata.collector_id,
    start: at(0),
    end: at(30),
    countries: ['测试甲区', '测试乙区'],
    comparison,
    failure,
    records: (saved?.records ?? []).map((item) => ({
      country: saved.country,
      kind: 'as_outage',
      ...item,
    })),
    retainedDates: ['2026-03-01'],
    diagnosticDates: [],
    activity: [],
    resources: [],
    profiles: [],
    samples: [],
    members: {},
    options,
  };
  if (saved) {
    world.end = saved.data_end_exclusive;
    world.asNames = Object.fromEntries(saved.records.map(record => [
      record.asn,
      typeof record.event_info === 'string'
        ? record.event_info.match(/^AS\d+\s+(.+)$/)?.[1] ?? null
        : null,
    ]));
  }
  for (let i = 0; i < 6; i++) {
    world.activity.push({
      source: { id: `synthetic-file-${i}`, label: `20260301.00${String(i * 5).padStart(2, '0')}` },
      start: at(i * 5),
      end_exclusive: at((i + 1) * 5),
      announce: i < 3 ? 20 : 50,
      withdraw: i < 3 ? 0 : 2,
    });
    world.resources.push({
      source: { id: `synthetic-file-${i}`, label: `20260301.00${String(i * 5).padStart(2, '0')}` },
      at: at((i + 1) * 5),
      ipv4_prefixes: 101 + i,
      ipv6_prefixes: 11 + i,
      ipv4_addresses: (101 + i) * 256,
    });
  }
  if (fixture === 'S2') {
    world.activity = [world.activity[1], world.activity[4]];
    world.resources = [world.resources[1], world.resources[4]];
  }
  const n = Number(caseId.replace('C', ''));
  if ([9, 10, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28, 30, 32, 35, 36].includes(n) && !saved)
    world.records = [row(), row('64501', 10), row('64502', 24)];
  if (n === 10) {
    world.intervals = [
      { start: at(0), end_exclusive: at(30) },
      { start: at(0, '2026-03-31'), end_exclusive: at(30, '2026-03-31') },
    ];
    world.end = at(30, '2026-03-31');
    world.retainedDates.push('2026-03-31');
    world.records.push(
      row('64599', 5, { s_time: at(5, '2026-03-31'), e_time: at(10, '2026-03-31') }),
    );
  }
  if (n === 11) {
    world.start = at(-5);
    world.activity = [-5, 0, 5].map((m, i) => ({
      source: { id: `utc-${i}`, label: `人工源-${i}` },
      start: at(m),
      end_exclusive: at(m + 5),
      announce: 2 * (i + 1),
      withdraw: 0,
    }));
  }
  if (n === 13) world.end = at(40);
  if (n === 13) world.records = [row('64500', 0), row('64501', 15), row('64502', 30)];
  if (n === 14) {
    world.family = 'retained';
    world.records = [];
    world.diagnosticDates = ['2026-03-03'];
  }
  if (n === 15) {
    world.end = at(215);
    world.records = KINDS.flatMap((kind, k) =>
      Array.from({ length: [4, 3, 1, 2, 1, 1][k] }, (_, i) =>
        row(String(64500 + k), k * 5 + i, {
          kind,
          outage_level: k < 4 && i === 0 ? 'high' : 'middle',
        }),
      ),
    );
    world.records.push(row('64599', 5, { country: '测试乙区' }));
  }
  if (n === 16)
    world.records = [0, 1, 2, 3].map((i) =>
      row('64500', i + 1, {
        kind: 'prefix_outage',
        object: prefixes[i % 3],
        outage_prefixes: [prefixes[i % 3]],
      }),
    );
  if (n === 17) {
    world.activity = [
      { ...world.activity[0], start: at(0), end_exclusive: at(30), announce: 980, withdraw: 120 },
    ];
  }
  if (n === 18) {
    world.start = at(-15);
    world.activity.unshift(
      ...[-15, -10, -5].map((m, i) => ({
        source: { id: `reference-extra-${i}`, label: '人工额外参照段' },
        start: at(m),
        end_exclusive: at(m + 5),
        announce: 20,
        withdraw: 0,
      })),
    );
    world.comparison.query.reference = {
      ...comparison.query.reference,
      start: at(-15),
      end_exclusive: at(15),
      seconds: 1800,
      coverage: { state: 'complete', intervals: [{ start: at(-15), end_exclusive: at(15) }] },
    };
    world.comparison.metrics.announce.reference.value = 120;
    world.comparison.metrics.announce.reference.known_window_sum = 120;
    world.comparison.metrics.announce.reference.source_intervals = [
      { start: at(-15), end_exclusive: at(15) },
    ];
    world.comparison.metrics.announce.comparison = {
      state: 'not_comparable',
      reasons: ['window_duration_mismatch'],
      delta: null,
      percent_of_reference: null,
    };
  }
  if (n === 19)
    world.resources = [100, 120, 110].map((count, i) => ({
      ...world.resources[i],
      ipv4_prefixes: count,
      ipv4_addresses: count * 256,
    }));
  if ([20, 40].includes(n))
    world.profiles = [-8, 30, -15, null].map((change, i) => ({
      asn: String(64500 + i),
      ipv4_prefix_change: change,
      resource_change: change === null ? null : Math.abs(change),
    }));
  if (n === 23)
    world.records = [3, 8, 12, 18]
      .map((m, i) => row(String(64500 + i), m, { kind: 'hijack' }))
      .concat([
        row('64590', 26),
        row('64591', 27, { kind: 'hijack', country: '测试乙区' }),
        row('64592', 29, { kind: 'hijack', outage_level: 'low' }),
      ]);
  if ([24, 28, 36].includes(n)) {
    world.records = [
      row('AA', 3, {
        kind: 'country_outage',
        object: '测试甲区',
        asns: ['64500', '64502'],
        e_time: null,
        observed_at: at(20),
      }),
    ];
    world.incident = {
      schema_version: 'country-outage-incident/v2',
      algorithm_version: 'country_outage_live_event_model_v2',
      incident_id: 'synthetic-incident',
      cohort_id: 'synthetic-cohort',
      country_code: 'AA',
      onset_at: at(3),
      detected_at: at(6),
      peak_at: at(15),
      peak_snapshot_id: 'synthetic-peak',
      observation_end_at: at(20),
      duration_state: 'lower_bound',
      recovery_state: 'unknown',
      full_recovery_at: null,
      milestones: {
        peak: {
          at: at(15),
          snapshot_id: 'synthetic-peak',
          metric: 'affected_asn_ratio',
          metric_value: 0.5,
        },
      },
      asn_membership: { basis: 'peak_snapshot', count: 2, total: 4, ratio: 0.5 },
    };
  }
  if (n === 25)
    world.records = [
      row(),
      row('64501', 10, { e_time: null }),
      row('64502', 20, { e_time: '', lifecycle: 'unknown' }),
    ];
  if (n === 26)
    world.records = [
      row('64500', 3, { e_time: at(5), duration: '00:02:00' }),
      row('64500', 20, { e_time: at(22), duration: '00:02:00' }),
    ];
  if (n === 27)
    world.records = Array.from({ length: 53 }, (_, i) =>
      row(String(64500 + (i % 25)), i / 2, {
        outage_id: `synthetic-list-${i}`,
        e_time: at(i / 2 + 1),
        duration: '00:01:00',
      }),
    );
  if (n === 30)
    world.records = [
      row('64500', 3, {
        max_outage_prefix_num: 5,
        outage_prefixes: Array.from({ length: 5 }, (_, i) => `198.18.${i}.0/24`),
        total_prefix_num: 20,
        max_outage_prefix_ratio: 0.4,
        event_info: 'AS64500 AS 中断记录',
      }),
    ];
  if (n === 31) {
    world.records = [row(), row('64501', 10), row('64502', 24)];
    world.activity = [
      { ...world.activity[0], start: at(0), end_exclusive: at(30), announce: 210, withdraw: 6 },
    ];
    world.resources = [
      {
        ...world.resources[0],
        at: at(30),
        ipv4_prefixes: 106,
        ipv6_prefixes: 8,
        ipv4_addresses: 27136,
      },
    ];
  }
  if (n === 32)
    world.records = [
      row('64500', 3),
      row('64500', 10),
      row('6450', 5),
      row('645000', 6),
      row('64500', -5, { e_time: at(5) }),
    ];
  if (n === 35) {
    world.family = 'retained';
    world.pathComparison = true;
  }
  if (n === 36) {
    world.family = 'historical';
    world.publication = 'synthetic-publication-v1';
  }
  if (n === 37) world.otherComparison = { country: '测试乙区', reference: 30, current: 90 };
  if (n === 38) {
    world.activity = [
      { ...world.activity[0], start: at(0), end_exclusive: at(30), announce: 60, withdraw: 40 },
    ];
  }
  if (n === 39)
    world.resources = [
      { ...world.resources[0], at: at(15), ipv4_prefixes: 1, ipv4_addresses: 256 },
    ];
  if (n === 41) {
    world.activity.slice(3).forEach((p, i) => (p.announce = [80, 80, 90][i]));
    world.comparison.metrics.announce.current.value = 250;
    world.comparison.metrics.announce.current.known_window_sum = 250;
    world.comparison.metrics.announce.comparison.delta = 190;
    world.comparison.metrics.announce.comparison.percent_of_reference = (190 / 60) * 100;
  }
  if (n === 45)
    world.profiles = [
      { asn: '64500', announce: null, unavailable: true },
      { asn: '64501', announce: 40 },
    ];
  if (n === 47) {
    world.longPayload = true;
    world.records = [
      row('64500', 3, {
        event_info: '人工长正文。'.repeat(6000),
        max_outage_prefix_num: 73,
        outage_prefixes: Array.from({ length: 73 }, (_, i) => `198.18.${i}.0/24`),
        total_prefix_num: 100,
        max_outage_prefix_ratio: 0.73,
      }),
    ];
  }
  if ([21, 22, 28, 29, 39, 42].includes(n)) {
    const counts = { normal: 8, partial: 2, complete: 1, unknown: 1 };
    const incomplete = n === 21 || n === 22;
    const sample = {
      rule: 'country-detector-samples/v2',
      state: incomplete ? 'partial' : 'available',
      quality: n === 22 ? 'partial' : 'complete',
      counts: {
        prefixes: { ...counts, unknown: incomplete ? 1 : 0 },
        asns: { ...counts, unknown: incomplete ? 1 : 0 },
      },
      resources: {
        ipv4_addresses: n === 22 ? null : n === 39 ? '128' : '3072',
        ipv6_addresses: n === 22 ? null : '0',
      },
      reason: n === 22 ? 'input_gap' : null,
      binding_id: 'synthetic-binding',
      reference_version: 'synthetic-reference',
      input_gap_count: n === 22 ? 1 : 0,
      gap_refs: n === 22 ? ['synthetic-gap'] : [],
    };
    sample.resources_lower_bound = {
      ipv4_addresses: sample.resources.ipv4_addresses ?? '0',
      ipv6_addresses: sample.resources.ipv6_addresses ?? '0',
    };
    sample.qualification = {
      rule: 'country-direction-qualification/v1',
      scope: 'detector_retained_members',
      known_directions: 10,
      unknown_directions: incomplete ? 1 : 0,
      affected_vps: incomplete ? 1 : 0,
      historical_gaps: n === 22 ? 1 : 0,
      unseen_members_possible: incomplete,
      direction_identity: 'existing_detection_vp',
      recovery: 'subsequent_accepted_element_current_only',
    };
    if (n === 22)
      sample.resources_lower_bound = {
        ipv4_addresses: '256',
        ipv6_addresses: '18446744073709551617',
      };
    const endpoint = n === 39 ? 15 : 30;
    world.samples = [
      {
        ordinal: 0,
        source_id: 'synthetic-sample',
        receipt_sha: hash(sample),
        window: { start: at(0), end: at(endpoint) },
        at: at(endpoint),
        state: sample.state,
        sample,
      },
    ];
    const membersOf = (counts, kind) => {
      let index = 0;
      return Object.entries(counts).flatMap(([classification, count]) =>
        Array.from({ length: count }, () => ({
          value: kind === 'asns' ? String(64500 + index++) : `198.18.${index++}.0/24`,
          classification,
        })),
      );
    };
    world.members = {
      asns: membersOf(sample.counts.asns, 'asns'),
      prefixes: membersOf(sample.counts.prefixes, 'prefixes'),
    };
    if (n === 28) {
      // 时点成员存在不代表 Feature 也有样本；单独冻结这一合法的空档案。
      world.emptyFeatureAsns = ['64503'];
      sample.counts.asns = { normal: 0, partial: 0, complete: 2, unknown: 0 };
      sample.counts.prefixes = { normal: 0, partial: 101, complete: 0, unknown: 0 };
    }
    if (n === 29) {
      sample.counts.prefixes = { normal: 0, partial: 101, complete: 0, unknown: 0 };
      sample.resources.ipv4_addresses = sample.resources_lower_bound.ipv4_addresses = '25856';
    }
    if ([28, 29].includes(n))
      world.members.prefixes = membersOf(sample.counts.prefixes, 'prefixes');
    if (n === 28)
      world.members.asns = [
        { value: '64502', classification: 'complete' },
        { value: '64503', classification: 'complete' },
      ];
    if (n === 39) {
      sample.counts = {
        prefixes: { normal: 1, partial: 0, complete: 0, unknown: 0 },
        asns: { normal: 1, partial: 0, complete: 0, unknown: 0 },
      };
      world.members = {
        asns: [{ value: '64500', classification: 'normal' }],
        prefixes: [{ value: '192.0.2.0/25', classification: 'normal' }],
      };
    }
  }
  const resourceMetrics = ['ipv4_prefixes', 'ipv6_prefixes', 'ipv4_addresses'];
  const missing = new Set(options.unavailableMetrics ?? []);
  // Feature 的折算地址量来自 /24 块数。块数未知时，不能从另一入口读出折算结果。
  if (missing.has('ipv4_prefixes')) missing.add('ipv4_addresses');
  for (const key of missing) {
    if (!resourceMetrics.includes(key)) throw new Error('未登记的缺失资源指标：' + key);
    for (const resource of world.resources) resource[key] = null;
    const metric = world.comparison.metrics[key];
    metric.reference = { value: null, at: null };
    metric.current = { value: null, at: null };
    metric.comparison = {
      state: 'not_comparable',
      reasons: ['reference_value_unknown', 'current_value_unknown'],
      delta: null,
      percent_of_reference: null,
    };
  }
  // 两个入口共用这份原始记录。概览保留已知活动；旧列表只返回资源字段齐全的行。
  world.legacyCountryRows = world.countries.flatMap((country) =>
    world.resources.flatMap((resource) => {
      const activity = world.activity.find((point) => point.source?.id === resource.source?.id);
      if (
        !activity ||
        !Number.isInteger(activity.announce) ||
        !Number.isInteger(activity.withdraw) ||
        resourceMetrics.some((key) => !Number.isInteger(resource[key]) && !missing.has(key))
      )
        return [];
      return [
        {
          country,
          t: activity.start,
          announce: activity.announce,
          withdraw: activity.withdraw,
          v4Prefix_num: resource.ipv4_prefixes,
          v6Prefix_num: resource.ipv6_prefixes,
          v4IP_num: resource.ipv4_addresses,
        },
      ];
    }),
  );
  world.prefixOutageRows = world.records
    .filter((record) => record.kind === 'prefix_outage')
    .flatMap((record) =>
      record.outage_prefixes.map((prefix) => ({
        country: record.country,
        asn: record.asn,
        prefix,
        s_time: record.s_time,
        e_time: record.e_time,
      })),
    );
  world.coarseRoutingPrefixes = [...new Set(world.prefixOutageRows.map((record) => record.prefix))];
  // 即使当前没有中断，目录也明确存在，不能把缺失目录解释为零。
  if (!world.coarseRoutingPrefixes.length) world.coarseRoutingPrefixes = [...prefixes];
  // 旧 ASN 时序独立保存原始标签；读取失败与有效零计数分开冻结。
  const legacyAsns = world.profiles.length
    ? world.profiles
    : ['64500', '64501', '64502'].map((asn) => ({ asn }));
  world.legacyAsDirectory = legacyAsns.map((e) => ({
    asn: e.asn,
    as_name: Object.hasOwn(world.asNames ?? {}, e.asn) ? world.asNames[e.asn] ?? '' : `EXAMPLE-NET-${e.asn}`,
    country: '测试甲区',
    org_name: world.asNames ? '' : 'Synthetic Org',
  }));
  const failedLegacyAs = (e) =>
    e.unavailable ||
    ['announce', 'withdraw'].some((key) => Object.hasOwn(e, key) && e[key] === null);
  world.legacyAsReadFailures = legacyAsns.filter(failedLegacyAs).map((e) => e.asn);
  world.legacyAsRows = legacyAsns
    .filter((e) => !failedLegacyAs(e))
    .map((e) => ({
      asn: e.asn,
      t: world.start,
      announce: e.announce ?? 60,
      withdraw: e.withdraw ?? 0,
      v4Prefix_num: 106,
      v6Prefix_num: 16,
      v4IP_num: 27136,
    }));
  if (world.family === 'historical') {
    // 历史窗口分类是独立输入，不从完成文件事件峰值或路径下游名单反推。
    world.historicalAsns = [64500, 64502].map((asn, i) => ({
      rank: i + 1,
      asn,
      as_name: null,
      organization: null,
      nature: null,
      name_state: 'unknown',
      organization_state: 'unknown',
      nature_state: 'unknown',
      event_classification: i ? 'route_interrupted' : 'affected',
      fixed_prefix_count: 1,
      peak_partial_prefix_count: i ? 0 : 1,
      peak_complete_prefix_count: i ? 1 : 0,
      peak_invisible_direction_count: 1,
      path_downstream_asn_count: i ? 0 : 1,
      concurrent_downstream_asn_count: i ? 0 : 1,
    }));
    world.historicalOverview = {
      interval_seconds: 300,
      state_point_count: 6,
      cohort: {
        cohort_id: 'synthetic-cohort',
        fixed_prefix_count: 2,
        fixed_asn_count: 2,
        independent_direction_relation_count: 2,
        new_prefix_count: 0,
      },
      current: { interrupted_prefix_count: 0, completely_interrupted_prefix_count: 0 },
      peaks: {
        interrupted_prefix_count: { value: 2, state_point_utc: at(10) },
        completely_interrupted_prefix_count: { value: 1, state_point_utc: at(10) },
      },
      affected_as_count: 1,
      route_interrupted_as_count: 1,
      path_downstream_relation_count: 1,
      concurrent_path_downstream_relation_count: 1,
      semantic_boundary: 'rrc25_control_plane_observation_not_user_impact_or_cause',
    };
  }
  // 这些人工场景没有独立 RIB 统计行，也没有已生成的小时／日汇总。
  // 空目录只支持“尚未计算”，不能用于填补 Feature 数值。
  world.independentResourceRows = [];
  world.rollupPeriods = [];
  return world;
}
