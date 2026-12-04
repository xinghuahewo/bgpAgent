import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, at } from './frozen-worlds.mjs';
import { worldResponse } from './world-response.mjs';
import { validateFrozenResponse } from './frozen-contract.mjs';
const request = (w, path, query = {}) =>
  worldResponse(new URL('http://fixture/api/v1/' + path + '?' + new URLSearchParams(query)), w);
const window = {
  country: '测试甲区',
  start_time: '2026-03-01 08:00:00',
  end_time: '2026-03-01 08:30:00',
};
test('旧国家时序独立点、闭区间、搜索、分页及真实错误合同', () => {
  const w = makeWorld({ caseId: 'C39' });
  const path = 'features/countries';
  const result = request(w, path, window);
  assert.equal(result.fixtureGap, undefined);
  assert.equal(validateFrozenResponse('/api/v1/' + path, result).valid, true);
  assert.equal(result.body.data.length, 1);
  const point = w.legacyCountryRows[0];
  const exact = request(w, path, { ...window, end_time: window.start_time });
  assert.equal(exact.body.data[0].time_series_data.length, 1);
  assert.equal(exact.body.data[0].time_series_data[0].announce, point.announce);
  assert.equal(request(w, path, { ...window, page_num: '2' }).body.data.length, 0);
  assert.equal(request(w, path, { ...window, country: '不存在' }).body.record_count, 0);
  assert.equal(request(w, path, { ...window, start_time: at(0) }).status, 400);
  delete w.legacyCountryRows;
  assert.ok(request(w, path, window).fixtureGap);
});
test('前缀曲线粗路由筛选、重复事件结束优先、半开区间、对象去重及缺口不补零', () => {
  const w = makeWorld({ caseId: 'C42' });
  w.coarseRoutingPrefixes = ['192.0.2.0/24'];
  w.prefixOutageRows = [
    { country: '测试乙区', prefix: '192.0.2.0/24', s_time: at(0), e_time: at(1) },
    { country: '测试甲区', prefix: '192.0.2.0/24', s_time: at(0), e_time: null },
    { country: '测试甲区', prefix: '192.0.2.0/24', s_time: at(0), e_time: at(6) },
    { country: '测试甲区', prefix: '192.0.2.0/25', s_time: at(0), e_time: null },
    { country: '测试甲区', prefix: '192.0.2.0/24', s_time: at(3), e_time: at(9) },
  ];
  w.intervals = [{ start: at(0), end_exclusive: at(30) }];
  let result = request(w, 'features/outages/country-prefix', window);
  assert.equal(result.fixtureGap, undefined);
  assert.equal(
    validateFrozenResponse('/api/v1/features/outages/country-prefix', result).valid,
    true,
  );
  assert.deepEqual(
    result.body.data.slice(0, 4).map((p) => p.outage_count),
    [1, 1, 1, 0],
  );
  assert.equal(result.body.metadata.unit, 'prefix');
  assert.equal(result.body.metadata.population, 'coarse_routing_prefixes');
  w.intervals = [
    { start: at(0), end_exclusive: at(3) },
    { start: at(6), end_exclusive: at(30) },
  ];
  result = request(w, 'features/outages/country-prefix', { ...window, summary_seconds: '900' });
  assert.equal(result.body.data[1].observation_state, 'not_observed');
  assert.equal(result.body.data[1].outage_count, null);
  assert.equal(result.body.data[2].observation_state, 'unknown');
  assert.equal(result.body.data[2].outage_count, null);
  assert.ok(result.body.summary);
  w.coarseRoutingPrefixes = [];
  assert.equal(request(w, 'features/outages/country-prefix', window).status, 503);
  delete w.coarseRoutingPrefixes;
  assert.ok(request(w, 'features/outages/country-prefix', window).fixtureGap);
});

test('旧 ASN 时序按半开标签筛选，保留原始 ASN、独立失败与分页行为', () => {
  const w = makeWorld({ caseId: 'C45' }),
    path = 'features/ases';
  const valid = request(w, path, { ...window, asn: '64501' });
  assert.equal(validateFrozenResponse('/api/v1/' + path, valid).valid, true);
  assert.equal(valid.body.data[0].time_series_data[0].announce, 40);
  assert.deepEqual(request(w, path, { ...window, asn: '64500' }).body.data[0].time_series_data, []);
  assert.deepEqual(request(w, path, { ...window, asn: 'AS64501' }).body.data[0], {
    asn: 'AS64501',
    as_name: '',
    country: '',
    org_name: '',
    time_series_data: [],
  });
  assert.equal(
    request(w, path, { ...window, asn: '64501', country: '不存在' }).body.record_count,
    1,
  );
  assert.deepEqual(
    request(w, path, { ...window, asn: '64501', end_time: window.start_time }).body.data[0]
      .time_series_data,
    [],
  );
  assert.equal(
    request(w, path, { ...window, page_num: 'bad', page_size: '999' }).body.page_size,
    5,
  );
  assert.deepEqual(request(w, path, { ...window, page_num: '2' }).body.data, []);
  // 真实旧接口目录为空时缺少两个分页字段，显式保留并标记合同不通过。
  const empty = request(w, path, { ...window, country: '不存在' });
  assert.deepEqual(empty.body, { total_page: 1, record_count: 0, data: [] });
  assert.equal(validateFrozenResponse('/api/v1/' + path, empty).valid, false);
  delete w.legacyAsRows;
  assert.ok(request(w, path, window).fixtureGap);
});

test('历史概况与窗口 ASN 名单保留发布、筛选、分页和来源家族', () => {
  const w = makeWorld({ caseId: 'C36' });
  const get = (suffix, query = {}, incident = 'synthetic-incident') =>
    worldResponse(
      new URL(
        `http://fixture/api/v2/country-outages/${incident}/${suffix}?` + new URLSearchParams(query),
      ),
      w,
    );
  for (const suffix of ['overview', 'asns']) {
    const response = get(suffix, { publication_id: w.publication });
    assert.equal(
      validateFrozenResponse(`/api/v2/country-outages/synthetic-incident/${suffix}`, response)
        .valid,
      true,
    );
    assert.equal(get(suffix).status, 200);
    assert.equal(get(suffix, { publication_id: '不存在' }).status, 404);
    assert.equal(get(suffix, {}, '不存在').body.observation_state, 'event_not_found');
  }
  assert.equal(get('overview').body.event.event_end_at_utc, null);
  assert.deepEqual(
    get('asns', { classification: 'route_interrupted' }).body.items.map((e) => e.asn),
    [64502],
  );
  assert.equal(get('asns', { query: 'AS64501' }).body.total, 0);
  assert.deepEqual(
    get('asns', { query: 'AS64500' }).body.items.map((e) => e.asn),
    [64500],
  );
  const page = get('asns', { page: '999', page_size: '1' }).body;
  assert.equal(page.page, 2);
  assert.equal(page.items[0].asn, 64502);
  assert.equal(get('asns', { page_size: '999' }).body.page_size, 60);
  assert.equal(get('asns', { sort: 'longest_fully_invisible_desc' }).status, 400);
  delete w.historicalAsns;
  assert.ok(get('asns').fixtureGap);
});
