import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { exportTurnSpans, turnSpanPlan } from './otel-export.mjs';

const started = '2026-10-12T08:00:00.000Z', base = Date.parse(started);
const usage = { input:100, output:20, reasoning:5, cacheRead:300 };
const turn = () => ({ id:'t1', status:'completed', started_at:started, model:{ provider:'deepseek', model:'deepseek-v4-pro' },
  timings:{ generation_end_ms:5000,
    models:[{ phase:'answer', started_ms:10, first_token_ms:310, ended_ms:900, stop_reason:'toolUse', requests:[{ status:200, outcome:'response' }], stream:{ usage } },
      { phase:'answer', started_ms:2000, ended_ms:4800, stop_reason:'stop', requests:[{ status:200, outcome:'response' }], stream:{ usage } }],
    tools:[{ id:'c1', name:'execute', started_ms:1000, ended_ms:1500, is_error:false }, { id:'c2', name:'read', started_ms:1600, ended_ms:1700, is_error:true }] },
  events:[
    { type:'tool_execution_start', at:new Date(base + 1000).toISOString(), value:{ toolCallId:'c1', toolName:'execute', args:{ code:'async () => 1' } } },
    { type:'http', at:new Date(base + 1200).toISOString(), value:{ request:{ method:'GET', path:'/api/v1/healthz' }, response:{ status:200 } } },
    { type:'request_policy', at:new Date(base + 1800).toISOString(), value:{ type:'policy_block', reason:'version_required', request:{ path:'/api/v1/x' } } },
    { type:'message', at:new Date(base + 1700).toISOString(), value:{ role:'toolResult', toolCallId:'c2', isError:true, content:[{ type:'text', text:'只允许读取本会话已发现的技能 Markdown。' }] } },
  ] });

test('一轮问答规划为 invoke_agent 根 span，模型与工具按开始时间成为子 span', () => {
  const plan = turnSpanPlan(turn(), { failure_kind:null, sources_cited:1, identity:{ model:'deepseek-v4-pro', provider:'deepseek', system_prompt_sha256:'a'.repeat(64) } }, { turnIndex:1 });
  assert.equal(plan.name, 'invoke_agent domeye-query');
  assert.equal(plan.start, base);
  assert.equal(plan.end, base + 5000);
  assert.equal(plan.attributes['gen_ai.turn.index'], 1);
  assert.equal(plan.attributes['domeye.prompt.sha256'], 'a'.repeat(64));
  assert.deepEqual(plan.children.map(child => child.name), ['chat deepseek-v4-pro', 'execute_tool execute', 'execute_tool read', 'chat deepseek-v4-pro']);
  const [chat, execute, read] = plan.children;
  // 语义约定的 input_tokens 记全部输入：SDK 未命中输入 + 缓存命中。
  assert.equal(chat.attributes['gen_ai.usage.input_tokens'], 400);
  assert.equal(chat.attributes['gen_ai.usage.cache_read.input_tokens'], 300);
  assert.equal(chat.attributes['domeye.first_token_ms'], 300);
  assert.deepEqual(chat.attributes['gen_ai.response.finish_reasons'], ['toolUse']);
  assert.equal(execute.attributes['gen_ai.tool.name'], 'execute');
  assert.equal(execute.attributes['gen_ai.tool.call.arguments'], '{"code":"async () => 1"}');
  assert.deepEqual(execute.events.map(event => [event.name, event.attributes['url.path']]), [['http', '/api/v1/healthz']]);
  assert.equal(read.error, '只允许读取本会话已发现的技能 Markdown。');
  // 不在任何工具区间内的拦截挂在轮次上。
  assert.deepEqual(plan.events.map(event => event.name), ['policy_block']);
  assert.equal(plan.error, null);
});

test('失败轮次带失败类型；缺少时间或用量时不编造', () => {
  const failed = { ...turn(), status:'failed', error:'本轮超过工具调用上限，取数未完成。' };
  failed.timings.models[1].stream.usage = null;
  const plan = turnSpanPlan(failed, { failure_kind:'tool_limit' });
  assert.match(plan.error, /^tool_limit：本轮超过工具调用上限/);
  assert.equal(plan.children[3].attributes['gen_ai.usage.input_tokens'], undefined);
  assert.equal(turnSpanPlan({ ...turn(), started_at:'无效时间' }), null);
});

test('经 OTLP/HTTP 导出，span 继承 traceparent 的 trace 与父 span，并保持层级', async t => {
  const bodies = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => { bodies.push(JSON.parse(body)); response.writeHead(200, { 'content-type':'application/json' }); response.end('{}'); });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const traceId = '0af7651916cd43dd8448eb211c80319c', parentId = 'b7ad6b7169203331';
  const exported = await exportTurnSpans({ endpoint:`http://127.0.0.1:${server.address().port}/v1/traces`,
    traceparent:`00-${traceId}-${parentId}-01`, caseId:'C1', plans:[turnSpanPlan(turn())] });
  assert.equal(exported, 5);
  const spans = bodies.flatMap(body => body.resourceSpans.flatMap(resource => resource.scopeSpans.flatMap(scope => scope.spans)));
  assert.equal(spans.length, 5);
  const root = spans.find(span => span.name === 'invoke_agent domeye-query');
  assert.equal(root.traceId, traceId);
  assert.equal(root.parentSpanId, parentId);
  for (const span of spans.filter(span => span !== root)) {
    assert.equal(span.traceId, traceId);
    assert.equal(span.parentSpanId, root.spanId);
  }
  assert.ok(spans.every(span => span.attributes.some(attribute => attribute.key === 'domeye.case_id' && attribute.value.stringValue === 'C1')));
  assert.equal(BigInt(root.startTimeUnixNano), BigInt(base) * 1000000n);
  assert.equal(spans.find(span => span.name === 'execute_tool read').status.code, 2);
});

test('接收端不可用时报告导出失败，由调用方记录', async () => {
  await assert.rejects(exportTurnSpans({ endpoint:'http://127.0.0.1:9/v1/traces', traceparent:'', plans:[turnSpanPlan(turn())] }), /OTLP 导出失败/);
});
