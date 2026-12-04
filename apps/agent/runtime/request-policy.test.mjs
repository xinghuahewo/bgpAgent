import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadSearchSpec } from '../spec.mjs';
import { ToolFailure } from './executor.mjs';
import { createRequestPolicy } from './request-policy.mjs';

// 全部数字、版本、响应都是人工边界样本，不调用模型、业务库或共享服务。
const spec = await loadSearchSpec();
const paths = { discover: '/api/v1/data-availability', statistics: '/api/v1/events/statistics', feature: '/api/v1/features/summary', resource: '/api/v1/resources', core: '/api/v1/core-overview', detail: '/api/v1/core-overview/record', legacy: '/api/v1/events', legacyTop: '/api/v1/events/top', health: '/api/v1/healthz' };
const input = (name, query = {}) => ({ method: 'GET', path: paths[name], query });
const available = (version = 'synthetic-v1', extra = {}) => ({ status: 200, body: { state: 'available', version, ...extra } });
const failed = status => ({ status, body: { state: 'unavailable', message: `人工 HTTP ${status}；不是零或无数据`, count: null } });
function harness(respond) {
  const calls = [], events = [];
  const policy = createRequestPolicy({ spec, request: async (request, options) => {
    calls.push(structuredClone(request));
    return respond(request, calls.length, options);
  }, onEvidence: value => events.push(value) });
  policy.beginTurn();
  return { ...policy, calls, events };
}
test('连续查询不附加版本门禁或代填参数；每次只记录自身来源', async () => {
  const h = harness((_request, n) => available('synthetic-v' + n));
  const first = input('discover'), second = input('statistics'), third = input('core');
  for (const value of [first, second, third]) await h.request(value);
  assert.deepEqual(h.calls, [first, second, third]);
  assert.deepEqual(h.events.map(e => e.responseVersion), ['synthetic-v1', 'synthetic-v2', 'synthetic-v3']);
  assert.deepEqual(h.events.map(e => e.versionAssurance), ['confirmed', 'confirmed', 'confirmed']);
  h.assertReusable(h.events.map(e => e.id));
  assert.deepEqual(Object.keys(h.snapshot()).sort(), ['evidence', 'turn']);
});

test('409、503 与网络错误保留原文；没有隐式请求或跨入口、跨 AS 阻断', async () => {
  for (const fault of [failed(409), failed(503), new ToolFailure('network', '人工网络中断')]) {
    const h = harness((_request, n) => {
      if (n === 1) { if (fault instanceof Error) throw fault; return fault; }
      return available();
    });
    if (fault instanceof Error) await assert.rejects(h.request(input('feature', {scope:'asn', subject:64500})), e => e === fault);
    else assert.deepEqual(await h.request(input('feature', {scope:'asn', subject:64500})), fault);
    assert.equal(h.calls.length, 1, '失败不能触发隐式恢复');
    await h.request(input('feature', {scope:'asn', subject:64501}));
    await h.request(input('core'));
    await h.request(input('legacy'));
    assert.equal(h.calls.length, 4);
    assert.ok(h.events.every(e => ['response', 'network_failure'].includes(e.type)));
    h.beginTurn();
    await h.request(input('statistics'));
    assert.equal(h.calls.length, 5, '故障状态不传播到新问题');
  }
});

test('只核对显式请求与该次正文版本；缺失、失败和不符不标成匹配', async () => {
  const h = harness((_request, n) => n === 3 ? {status:200,body:{count:null}} : n === 4 ? failed(409) : available());
  await h.request(input('statistics', {version:'synthetic-v1'}));
  await h.request(input('statistics', {version:'another-version'}));
  await h.request(input('statistics'));
  await h.request(input('statistics', {version:'synthetic-v1'}));
  assert.deepEqual(h.events.map(e => e.versionAssurance), ['matched', 'mismatch', 'missing', 'missing']);
  assert.equal(h.events[1].expectedVersion, 'another-version');
  assert.equal(h.events[1].responseVersion, 'synthetic-v1');
  assert.equal(h.events[2].responseVersion, null);
  assert.equal(h.events[2].expectedVersion, null);
});

test('HTTP 状态、未知、零和缺失字段原样保留；兼容来源不借版本', async () => {
  const values = [failed(400), failed(404), {status:200,body:{count:0}},
    {status:200,body:{state:'no_data',count:null}}, {status:200,body:{}}];
  const h = harness((_request,n) => values[n-1]);
  for (const value of values) assert.deepEqual(await h.request(input('legacy')), value);
  assert.ok(h.events.every(e => e.versionAssurance === 'unverified'));
});

test('来源复用只认本轮已取得回执；其他失败不抹去已读内容，新题清空', async () => {
  const h = harness((_request,n) => n === 1 ? available() : failed(503));
  await h.request(input('statistics'));
  await h.request(input('statistics'));
  h.assertReusable([1,2]);
  assert.throws(() => h.assertReusable([999]), /不存在或不属于本题/);
  h.beginTurn();
  assert.throws(() => h.assertReusable([1]), /不存在或不属于本题/);
  assert.deepEqual(h.snapshot().evidence, []);
});

test('并发工具回调分别配对；在途不可切轮次，取消不会继续发请求', async () => {
  let release, started;
  const ready = new Promise(resolve => { started = resolve; });
  const h = harness(async (_request,n) => {
    if (n === 1) { started(); await new Promise(resolve => { release = resolve; }); }
    return available('synthetic-v' + n);
  });
  const left = [], right = [], controller = new AbortController();
  const first = h.request(input('statistics'), {onResponse:(receipt,response) => left.push({receipt,response})});
  const second = h.request(input('resource'), {onResponse:(receipt,response) => right.push({receipt,response})});
  const cancelled = h.request(input('core'), {signal:controller.signal});
  await ready;
  assert.throws(() => h.beginTurn(), /在途请求/);
  controller.abort(); release();
  await Promise.all([first,second]);
  await assert.rejects(cancelled, /停止/);
  assert.equal(h.calls.length, 2);
  assert.equal(left.length,1); assert.equal(right.length,1);
  assert.equal(left[0].receipt.request.path, paths.statistics);
  assert.equal(right[0].receipt.request.path, paths.resource);
  for (const item of [...left,...right]) assert.equal(item.receipt.responseVersion, item.response.body.version);
  left[0].receipt.responseVersion = 'mutated';
  assert.equal(h.snapshot().evidence[0].responseVersion, 'synthetic-v1');
  h.beginTurn();
});
