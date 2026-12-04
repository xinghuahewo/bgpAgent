import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequestPolicy } from './request-policy.mjs';
import { makeSourceReceipt } from './source-receipt.mjs';

// 人工合同边界，不使用真实数据库或模型。覆盖 Core → 时序 → 详情的实际调用顺序。
const core = '/api/v1/core-overview', series = '/api/v1/features/outages/country-as';
const features = '/api/v1/features/countries/series', resolve = '/api/v2/events/resolve';
const health = '/api/v1/healthz';
const comparison = '/api/v1/features/countries/comparison';
const spec = { paths: Object.fromEntries([core, series, features, comparison, resolve, health].map(path =>
  [path, { get: { parameters: path === health ? [] : [{ in: 'query', name: 'version' }] } }])) };
const delivered = version => ({ state: 'available', version, binding: {
  schema_version: 'completed-file-delivery/v1', source_run: 'synthetic-run', collector: 'synthetic-collector',
} });
const detail = version => ({ state: 'available', version, metadata: {
  interpretation_version: 'completed-file-results/v2', result_delivery: delivered(version),
}, item: { lifecycle: { state: 'ongoing', observed_at: '2026-02-28T09:58:12Z', data_end_exclusive: '2026-02-28T10:00:00Z' } } });
const samples = (version, feature = false) => ({ query: { country: '人工国家' }, metadata: {
  version, interpretation_version: feature ? 'country-feature-series/v1' : 'outage-series/v2',
  collector_id: 'synthetic-collector', sample_seconds: feature ? 300 : 180,
  ...(feature ? { units: { announce: 'accepted_route_element' } } : { unit: 'asn' }),
  coverage: { state: 'complete', intervals: [] },
}, data: [] });
const input = (path, version) => ({ method: 'GET', path, query: version === undefined ? {} : { version } });
function harness(respond) {
  const calls = [], events = [];
  const policy = createRequestPolicy({ spec, request: async request => {
    calls.push(structuredClone(request)); return { status: 200, body: await respond(request) };
  }, onEvidence: event => events.push(event) });
  policy.beginTurn();
  return { ...policy, calls, events };
}

test('单国时序 v2 的计量和时间含义进入来源回执，保留同次响应版本', async () => {
  const body = samples('synthetic-v1', true);
  body.metadata.interpretation_version = 'country-feature-series/v2';
  body.metadata.measurement = { ipv4_addresses: 'ipv4_24_union_blocks_x256' };
  body.metadata.time_basis = { time: 'source_file_label', activity: 'source_window', resource: 'resource_state_at' };
  const h = harness(() => body);
  const response = await h.request(input(features));
  const event = h.events.at(-1);
  assert.equal(event.versionAssurance, 'confirmed');
  const receipt = makeSourceReceipt({ toolCallId: 'feature-v2', event, response });
  assert.deepEqual(receipt.scope.metadata.measurement, body.metadata.measurement);
  assert.deepEqual(receipt.scope.metadata.time_basis, body.metadata.time_basis);
  await h.request(input(features, 'synthetic-v1'));
  assert.equal(h.events.at(-1).versionAssurance, 'matched');
});

test('嵌套版本和范围进入同一次 HTTP 回执，后续请求不代填版本', async () => {
  const h = harness(() => samples('synthetic-v1'));
  const response = await h.request(input(series));
  const event = h.events.at(-1);
  assert.equal(event.responseVersion, 'synthetic-v1');
  assert.equal(event.versionAssurance, 'confirmed');
  const receipt = makeSourceReceipt({ toolCallId: 'test-series', event, response });
  assert.deepEqual(receipt.scope.metadata, response.body.metadata);
  assert.doesNotMatch(receipt.note, /本次正文未返回整体版本/);
  await h.request(input(series));
  assert.equal(h.calls.length, 2);
  await h.request(input(series, 'synthetic-v1'));
  assert.equal(h.events.at(-1).versionAssurance, 'matched');
});

test('单国时序 v4 独立选择活动和资源，显式请求参数只核对本次响应', async () => {
  const body = samples('synthetic-v1', true);
  body.metadata.interpretation_version = 'country-feature-series/v4';
  body.data = { activity: [], resources: [{ source: { id: 'synthetic-file', label: '2026-02-28T10:00:00Z' },
    at: '2026-02-28T10:02:00Z', ipv4_addresses: 256, ipv4_prefixes: 1, ipv6_prefixes: null }] };
  const h = harness(request => request.path === core ? detail('synthetic-v1') : body);
  await h.request(input(core));
  const response = await h.request(input(features, 'synthetic-v1'));
  assert.equal(h.events.at(-1).versionAssurance, 'matched');
  assert.deepEqual(response.body, body);
  body.metadata.version = 'synthetic-v2';
  await h.request(input(features, 'synthetic-v1'));
  assert.equal(h.events.at(-1).versionAssurance, 'mismatch');
});

test('Core v2、两种时序和完成文件详情分别保留版本与原文', async () => {
  const h = harness(request => request.path === core ? detail('synthetic-v1') : request.path === resolve
    ? { schema_version: 'country-outage-delivery/v1', event: detail('synthetic-v1') }
    : samples('synthetic-v1', request.path === features));
  await h.request(input(core));
  assert.equal(h.events.at(-1).binding, 'delivery');
  await h.request(input(series));
  for (const path of [series, features, resolve]) {
    const response = await h.request(input(path, 'synthetic-v1'));
    const event = h.events.at(-1);
    assert.equal(event.versionAssurance, 'matched');
    assert.equal(event.responseVersion, 'synthetic-v1');
    if (path === resolve) {
      const receipt = makeSourceReceipt({ toolCallId: 'test-resolve', event, response });
      assert.deepEqual(receipt.scope['event.item.lifecycle'], response.body.event.item.lifecycle);
      assert.deepEqual(receipt.scope['event.metadata'], response.body.event.metadata);
    }
  }
  assert.equal(h.events.at(-1).binding, 'delivery');
});

test('两窗比较保留不可比指标与范围，核对显式参数', async () => {
  const body = {query: {country: '人工国家', reference: {start: '2026-02-28T09:00:00Z'}, current: {start: '2026-02-28T10:00:00Z'}},
    metadata: {interpretation_version: 'country-window-comparison/v1', version: 'synthetic-v1',
      collector_id: 'synthetic-collector', scope: 'country_statistics', recovery_assessment: 'not_assessed'},
    metrics: {withdraw: {comparison: {state: 'not_comparable', reasons: ['reference_total_unknown'], delta: null}}}};
  const h = harness(request => request.path === core ? detail('synthetic-v1') : body);
  await h.request(input(core));
  await h.request(input(comparison));
  const response = await h.request(input(comparison, 'synthetic-v1'));
  assert.equal(h.events.at(-1).versionAssurance, 'matched');
  assert.deepEqual(response.body, body);
  const receipt = makeSourceReceipt({toolCallId: 'comparison', event: h.events.at(-1), response});
  assert.deepEqual(receipt.scope.query, body.query);
  assert.deepEqual(receipt.scope.metadata, body.metadata);
  body.metadata.version = 'synthetic-v2';
  await h.request(input(comparison, 'synthetic-v1'));
  assert.equal(h.events.at(-1).versionAssurance, 'mismatch');
});

test('嵌套返回版本不符保留原文；不要求其他查询重取', async () => {
  const h = harness(request => request.path === core ? detail('synthetic-v1') : samples('synthetic-v2'));
  await h.request(input(core));
  const response = await h.request(input(series, 'synthetic-v1'));
  assert.equal(response.body.metadata.version, 'synthetic-v2');
  assert.equal(h.events.at(-1).versionAssurance, 'mismatch');
  h.assertReusable([h.events[0].id]);
  await h.request(input(core));
  assert.equal(h.events.at(-1).versionAssurance, 'confirmed');
  assert.equal(h.calls.length,3);
});

test('完成文件解析保留来源类型；历史发布和未知元数据不冒充交付', async () => {
  const h = harness(request => request.path === resolve
    ? { schema_version: 'country-outage-delivery/v1', event: detail('synthetic-v1') }
    : samples('synthetic-v1'));
  await h.request(input(resolve));
  await h.request(input(series));
  await h.request(input(series, 'synthetic-v1'));
  assert.equal(h.events.at(-1).versionAssurance, 'matched');

  const unknown = harness(() => ({ metadata: { version: 'synthetic-v1', interpretation_version: 'unknown/v1' }, data: [] }));
  await unknown.request(input(series));
  assert.equal(unknown.events.at(-1).versionAssurance, 'missing');
  assert.equal(unknown.events.at(-1).responseVersion, null);
  const historical = harness(() => ({ schema_version: 'historical/v1', event: { version: 'synthetic-v1' }, publication_id: 'synthetic-p1' }));
  await historical.request(input(resolve));
  assert.equal(historical.events.at(-1).responseVersion, null);
  assert.notEqual(historical.events.at(-1).binding, 'delivery');
});

test('不同来源各自保留 collector 与交付身份，不建立共享状态', async () => {
  const h = harness(request => {
    if (request.path === core) return detail('synthetic-v1');
    const body = samples('synthetic-v1'); body.metadata.collector_id = 'other-collector'; return body;
  });
  const first = await h.request(input(core));
  const next = await h.request(input(series));
  const receipt = makeSourceReceipt({toolCallId:'other',event:h.events.at(-1),response:next});
  assert.equal(receipt.scope.metadata.collector_id,'other-collector');
  assert.equal(first.body.metadata.result_delivery.binding.collector,'synthetic-collector');
  assert.equal(h.events.at(-1).expectedVersion,null);
});
