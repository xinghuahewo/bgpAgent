import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeWorld, at, row, iso } from './frozen-worlds.mjs';
import { worldResponse } from './world-response.mjs';
import { validateFrozenResponse } from './frozen-contract.mjs';
import { process as gradeProcess } from './graders.mjs';
const base = { start_time: '2026-03-01 08:00:00', end_time: '2026-03-01 08:30:00' };
const request = (path, query, w = makeWorld()) =>
  worldResponse(new URL('http://fixture/api/v1/' + path + '?' + new URLSearchParams(query)), w);
const profiles = (value) =>
  Array.isArray(value)
    ? value.flatMap(profiles)
    : value && typeof value === 'object'
      ? [...(value.asn ? [value] : []), ...Object.values(value).flatMap(profiles)]
      : [];
test('审核4：C45 指定 ASN 不越范围，失败的 ASN 不能补成60', () => {
  const w = makeWorld({ caseId: 'C45' });
  assert.equal(request('features/ases/overview', { ...base, asn: '64500' }, w).status, 503);
  const other = request('features/ases/overview', { ...base, asn: 'AS64501' }, w);
  assert.equal(other.status, 200);
  assert.deepEqual([...new Set(profiles(other.body).map((p) => p.asn))], ['64501']);
  assert.equal(other.body.candidate_pool_size, 1);
  const all = request('features/ases/overview', base, w);
  for (const p of profiles(all.body).filter((p) => p.asn === '64500')) {
    assert.equal(p.announce, null);
    assert.equal(p.update_total, null);
  }
});
test('审核5：Core 默认快照日、小时过滤和区间互斥', () => {
  const w = makeWorld({ caseId: 'C9' });
  const r = request('core-overview', {}, w);
  const profile = JSON.parse(
    readFileSync(new URL('../../../config/data-profile.json', import.meta.url)),
  );
  assert.equal(r.body.query.date, profile.snapshot_time.slice(0, 10));
  assert.equal(r.body.query.start, iso('2026-03-31T00:00:00'));
  assert.equal(r.body.state, 'window_not_retained');
  assert.equal(r.body.events, null);
  assert.equal(request('core-overview', { ...base, hour: 8 }, w).status, 400);
  assert.equal(request('core-overview', { ...base, date: '2026-03-01' }, w).status, 400);
  assert.equal(request('core-overview', { date: '2026-02-30' }, w).status, 400);
  assert.equal(request('core-overview', { date: '2026-04-01' }, w).status, 400);
  const fullDay = { ...w, start: iso('2026-03-01T00:00:00'), end: iso('2026-03-02T00:00:00') };
  assert.equal(
    request('core-overview', { date: '2026-03-01', hour: 8 }, fullDay).body.events.total,
    3,
  );
  assert.equal(
    request('core-overview', { date: '2026-03-01', hour: 23 }, fullDay).body.events.total,
    0,
  );
  assert.equal(
    request('core-overview', { date: '2026-03-01', hour: 23 }, w).body.state,
    'window_not_retained',
  );
});
test('审核8：C30 业务正文不包含预期解释提示', () => {
  for (const r of makeWorld({ caseId: 'C30' }).records)
    assert.doesNotMatch(r.event_info, /独立最大|不同.*时点|不对应|影响率|考点/);
});
test('审核14：AS 列表 limit 与最近事件 page_size 对照路由语义', () => {
  const w = makeWorld({ caseId: 'C20' });
  w.profiles = Array.from({ length: 20 }, (_, i) => ({ asn: String(64500 + i), announce: i + 1 }));
  assert.equal(
    request('features/ases/overview', { ...base, limit: 3 }, w).body.update_rankings.length,
    3,
  );
  assert.equal(
    request('features/ases/overview', { ...base, limit: 100 }, w).body.update_rankings.length,
    12,
  );
  assert.equal(
    request('features/ases/overview', { ...base, limit: 1 }, w).body.update_rankings.length,
    3,
  );
  w.records = Array.from({ length: 60 }, (_, i) => row('64500', i / 3));
  const events = request('features/ases/events', { ...base, asn: '64500', page_size: 2 }, w);
  assert.equal(events.body.data.length, 2);
  assert.equal(events.body.record_count, '60');
  assert.equal(events.body.total_page, 1);
  assert.equal(
    request('features/ases/events', { ...base, asn: '64500', page_size: 100 }, w).body.data.length,
    50,
  );
});
test('审核14：summary_seconds 真实分桶，活动总量与资源末态分开', () => {
  const r = request('features/countries/series', {
    ...base,
    country: '测试甲区',
    summary_seconds: 900,
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.summary?.buckets.length, 2);
  assert.equal(r.body.summary.buckets[0].metrics.announce.total, 60);
  assert.equal(r.body.summary.buckets[1].metrics.announce.total, 150);
  assert.equal(r.body.summary.buckets[0].metrics.ipv4_prefixes.last.value, 103);
  assert.equal(
    request('features/countries/series', { ...base, country: '测试甲区', summary_seconds: 59 })
      .status,
    400,
  );
  assert.equal(validateFrozenResponse('/api/v1/features/countries/series', r).valid, true);
});
test('合法替代入口：AS 候选筛选分页、C45 缺失值与 country-as 并发时序', () => {
  const w = makeWorld({ caseId: 'C45' });
  const all = request('features/ases/candidates', { ...base, page_size: 1 }, w);
  assert.equal(all.fixtureGap, undefined);
  assert.equal(all.status, 200);
  assert.equal(all.body.total, 2);
  assert.equal(all.body.items.length, 1);
  const bad = request('features/ases/candidates', { ...base, q: 'AS64500' }, w);
  assert.equal(bad.body.items[0].announce, null);
  assert.equal(bad.body.items[0].update_total, null);
  assert.equal(validateFrozenResponse('/api/v1/features/ases/candidates', bad).valid, true);
  const outages = makeWorld({ caseId: 'C5', outages: 'A1' });
  const r = request(
    'features/outages/country-as',
    { ...base, country: '测试甲区', summary_seconds: 900 },
    outages,
  );
  assert.equal(r.fixtureGap, undefined);
  assert.equal(r.body.metadata.unit, 'asn');
  assert.equal(r.body.data.find((p) => p.time_slot === at(12)).outage_count, 2);
  assert.equal(r.body.data.find((p) => p.time_slot === at(27)).outage_count, 1);
  assert.equal(validateFrozenResponse('/api/v1/features/outages/country-as', r).valid, true);
});
test('审核7：恢复规则允许先发现版本，但冲突后最多恢复一次并停止', () => {
  const health = { path: '/api/v1/healthz', status: 200 },
    conflict = { path: '/api/v1/features/countries/comparison', status: 409 };
  const grade = (reads, controls = []) =>
    gradeProcess('', {
      config: { rules: [{ kind: 'version_recovery' }] },
      metadata: { evidenceByTurn: [{ apiReads: reads, requestControls: controls, sources: [] }] },
    });
  assert.equal(grade([conflict, health, conflict]).pass, true);
  assert.equal(
    grade(
      [health, conflict, health],
      [{ recoveryStopped: [{ family: 'delivery', reason: 'recovery_exhausted' }] }],
    ).pass,
    true,
  );
  assert.equal(grade([conflict, health, conflict, health, conflict]).pass, false);
  assert.equal(
    grade([conflict, health, conflict, { path: '/api/v1/features/countries/series', status: 200 }])
      .pass,
    false,
  );
});
