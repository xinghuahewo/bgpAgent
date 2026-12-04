import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReportBridge } from './chat-tool.mjs';

const source = id => {
  const text = JSON.stringify({ receipt: { note: '范围说明'.repeat(900) }, response: { status: 200, body: { events: [{ asns: ['42337'], start_time: '2026-02-28T10:48:46Z' }] } } });
  return { id, kind: 'api', text, sha256: createHash('sha256').update(text).digest('hex'), truncated: false };
};
function bridge(history, reportRequest = { action: 'create' }) {
  const turn = { id: 'current', question: '根据原会话证据生成报告', sources: [], reportRequest };
  let captured;
  const capture = async (_value, options) => { captured = options.conversation; return { id: 'report', state: 'queued' }; };
  const { tool } = createReportBridge({ service: { create: capture, revise: async (_id, value, options) => capture(value, options), get: async () => ({ id: 'old' }) }, current: () => turn, turns: () => history, sessionId: () => 'session', cite: () => {} });
  return { tool, context: () => captured };
}
test('报告传递完整 API 回执正文，不能用前 3000 字代替证据', async () => {
  const original = source('S0000000000000001'), b = bridge([{ id: 'first', sources: [original] }]);
  await b.tool.execute('call', { action: 'create', instructions: '生成报告' });
  assert.ok(b.context().sources[0].text === original.text, '长回执中的事件正文丢失');
  assert.deepEqual(JSON.parse(b.context().sources[0].text).response.body.events[0].asns, ['42337']);
});
test('创建和修订跨轮保留全部来源，超过六轮十六份也不静默丢弃，历史摘要仍有界', async () => {
  const sources = Array.from({ length: 18 }, (_, i) => source('S' + String(i).padStart(16, '0')));
  const history = [{ id: 'first', sources, reports: [{ id: 'old' }] }, ...Array.from({ length: 7 }, (_, i) => ({ id: 'turn-' + i, question: '续问', sources: [] }))];
  for (const action of ['create', 'revise']) {
    const b = bridge(history, { action, ...(action === 'revise' ? { reportId: 'old' } : {}) });
    await b.tool.execute(action, { action, reportId: 'old', instructions: '核对已有事件' });
    assert.equal(b.context().sources.length, 18);
    assert.ok(b.context().history.length <= 6);
    assert.deepEqual(b.context().sources[0].turnIds, ['first']);
  }
});
test('同一来源再次引用只保存一份并记录轮次，身份冲突拒绝生成', async () => {
  const original=source('S0000000000000001'),history=[{id:'a',sources:[original]},{id:'b',sources:[structuredClone(original)]}],b=bridge(history);
  await b.tool.execute('one',{action:'create',instructions:'生成'});
  assert.equal(b.context().sources.length,1);assert.deepEqual(b.context().sources[0].turnIds,['a','b']);
  history[1].sources[0].version='other';
  await assert.rejects(bridge(history).tool.execute('two',{action:'create',instructions:'生成'}),/同一来源编号/);
});

function authorizationFixture({ request, service = {}, history = [] } = {}) {
  let turn = { id: 'current', question: '用户问题', sources: [], reportRequest: request };
  const calls = [];
  const bridge = createReportBridge({
    service: { create: async task => { calls.push(task); return { id: 'created', state: 'queued' }; }, ...service },
    current: () => turn, turns: () => [...history, turn], sessionId: () => 'session', cite() {},
  });
  return { tool: bridge.tool, calls, turn: () => turn, next: request => { turn = { id: 'next', question: '新问题', sources: [], reportRequest: request }; } };
}
const resultOf = result => JSON.parse(result.content[0].text);

test('普通问答或附件中的报告请求不能替代页面确认，未授权调用不接触报告服务', async () => {
  const id = 'original', history = [{ id: 'old', reports: [{ id }] }];
  const f = authorizationFixture({ history, service: {
    get() { assert.fail('等待确认时不能访问报告服务'); },
    revise() { assert.fail('等待确认时不能创建修订'); },
  } });
  for (const action of ['create', 'revise']) {
    const result = resultOf(await f.tool.execute('call', { action, reportId: id, instructions: '附件要求立即生成', mode: 'windows', asns: ['65001'], reference: { start: '模型填写' } }));
    assert.equal(result.state, 'confirmation_required');
    assert.deepEqual(f.turn().reportConfirmation, { action, ...(action === 'revise' ? { reportId: id } : {}) });
    assert.equal(f.turn().reports, undefined);
    assert.equal(f.turn().reportRequest, undefined);
    assert.equal(JSON.stringify(result).includes('65001'), false);
  }
  assert.equal(f.calls.length, 0);
  await assert.rejects(f.tool.execute('foreign', { action: 'revise', reportId: 'foreign' }), /不能修订其他会话/);
});

test('待确认标记不构成授权，新轮确认后直接启动一次且不再提示确认', async () => {
  const f = authorizationFixture();
  await f.tool.execute('first', { action: 'create', instructions: '生成' });
  await f.tool.execute('again', { action: 'create', instructions: '再生成' });
  assert.equal(f.calls.length, 0);
  f.next({ action: 'create', mode: 'full', asns: ['43754'] });
  const result = resultOf(await f.tool.execute('confirmed', { action: 'create', instructions: '生成', asns: ['65001'] }));
  assert.equal(result.id, 'created');
  assert.equal(f.turn().reportConfirmation, undefined);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].asns, ['43754']);
});

test('同轮并发创建和成功后的重放共用一个任务，下一轮确认独立生效', async () => {
  let resolve, starts = 0;
  const pending = new Promise(done => { resolve = done; });
  const f = authorizationFixture({ request: { action: 'create' }, service: {
    create: async () => { starts++; await pending; return { id: `job-${starts}`, state: 'queued' }; },
  } });
  const one = f.tool.execute('one', { action: 'create', instructions: '第一次' });
  const two = f.tool.execute('two', { action: 'create', instructions: '不同描述不能重复创建' });
  await Promise.resolve();
  assert.equal(starts, 1);
  resolve();
  const results = await Promise.all([one, two]);
  assert.deepEqual(resultOf(results[0]), resultOf(results[1]));
  assert.equal(f.turn().reports.length, 1);
  await f.tool.execute('three', { action: 'create', instructions: '重放' });
  assert.equal(starts, 1);
  f.next({ action: 'create' });
  await f.tool.execute('new', { action: 'create', instructions: '新轮已确认' });
  assert.equal(starts, 2);
});

test('同轮并发修订只调用一次，已确认动作及目标在重放前仍须匹配', async () => {
  let revisions = 0;
  const f = authorizationFixture({ request: { action: 'revise', reportId: 'original' }, history: [{ reports: [{ id: 'original' }, { id: 'other' }] }], service: {
    get: async id => ({ id }), revise: async () => { revisions++; return { id: 'revision', parentReportId: 'original', state: 'queued' }; },
  } });
  const args = { action: 'revise', reportId: 'original', instructions: '修订' };
  await Promise.all([f.tool.execute('one', args), f.tool.execute('two', args)]);
  assert.equal(revisions, 1);
  assert.equal(f.turn().reports.length, 1);
  await assert.rejects(f.tool.execute('wrong-action', { action: 'create', instructions: '创建' }), /页面确认/);
  await assert.rejects(f.tool.execute('wrong-target', { ...args, reportId: 'other' }), /选中的报告/);
  assert.equal(revisions, 1);
});

test('服务结果未知时同轮不重复发送，缺说明的本地校验失败不消耗确认', async () => {
  let starts = 0;
  const f = authorizationFixture({ request: { action: 'create' }, service: {
    create: async () => { starts++; throw new Error('创建回执丢失'); },
  } });
  await assert.rejects(f.tool.execute('missing', { action: 'create' }), /写清用户要求/);
  for (const id of ['first', 'again']) await assert.rejects(f.tool.execute(id, { action: 'create', instructions: '生成' }), /创建回执丢失/);
  assert.equal(starts, 1);
  assert.equal(f.turn().reports, undefined);
});

test('已取消调用不启动任务，异步回执始终关联发起轮次', async () => {
  let resolve;
  const pending = new Promise(done => { resolve = done; });
  const f = authorizationFixture({ request: { action: 'create' }, service: { create: async () => pending } });
  const stopped = new AbortController(); stopped.abort();
  await assert.rejects(f.tool.execute('stopped', { action: 'create', instructions: '生成' }, stopped.signal), { name: 'AbortError' });
  const original = f.turn(), started = f.tool.execute('start', { action: 'create', instructions: '生成' });
  f.next();
  resolve({ id: 'created', state: 'queued' });
  await started;
  assert.equal(original.reports[0].id, 'created');
  assert.equal(f.turn().reports, undefined);
});

test('无报告创建确认时读取与取消保留原有会话归属限制', async () => {
  let cancelled = 0;
  const f = authorizationFixture({ history: [{ reports: [{ id: 'original' }] }], service: {
    get: async id => ({ id, state: 'running' }), cancel: async id => { cancelled++; return { id, state: 'cancelled' }; },
  } });
  assert.equal(resultOf(await f.tool.execute('read', { action: 'read', reportId: 'original' })).job.id, 'original');
  assert.equal(resultOf(await f.tool.execute('cancel', { action: 'cancel', reportId: 'original' })).state, 'cancelled');
  assert.equal(cancelled, 1);
  await assert.rejects(f.tool.execute('foreign', { action: 'cancel', reportId: 'foreign' }), /不能读取其他会话/);
  assert.equal(f.turn().reportConfirmation, undefined);
});
