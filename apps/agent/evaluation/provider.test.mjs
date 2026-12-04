import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DomeyeAgentProvider from './provider.mjs';

const started = '2026-10-12T08:00:00.000Z';
const turn = { id:'t1', status:'completed', started_at:started, model:{ provider:'deepseek', model:'deepseek-v4-pro' },
  timings:{ generation_end_ms:3000, models:[{ phase:'answer', started_ms:0, ended_ms:2900, stop_reason:'stop', requests:[] }],
    tools:[{ id:'c1', name:'execute', started_ms:100, ended_ms:200, is_error:false }] }, events:[] };

test('重判模式按题号与次数回放保存结果，并由保存的历史重建时间线', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'domeye-provider-'));
  t.after(() => rm(dir, { recursive:true, force:true }));
  const historyDir = join(dir, 'cases', 'C1-r1', 'history');
  await mkdir(historyDir, { recursive:true });
  await writeFile(join(historyDir, 's1.json'), JSON.stringify({ turns:[turn] }));
  const response = { output:'回答', metadata:{ historyDir, sessionId:'s1', traces:[{ turn_id:'t1', failure_kind:null }], turns:[{ status:'completed' }] } };
  await writeFile(join(dir, 'saved.json'), JSON.stringify([{ caseId:'C1', repeat:0, response:{ output:'别的', metadata:{} } }, { caseId:'C1', repeat:1, response }]));
  const received = [];
  const server = createServer((request, reply) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => { received.push(JSON.parse(body)); reply.writeHead(200, { 'content-type':'application/json' }); reply.end('{}'); });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const previous = process.env.DOMEYE_EVAL_SAVED;
  process.env.DOMEYE_EVAL_SAVED = join(dir, 'saved.json');
  t.after(() => { if (previous === undefined) delete process.env.DOMEYE_EVAL_SAVED; else process.env.DOMEYE_EVAL_SAVED = previous; });
  const provider = new DomeyeAgentProvider({ config:{ mode:'saved', model:'saved-results', otlpEndpoint:`http://127.0.0.1:${server.address().port}/v1/traces` } });
  const traceparent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
  const result = await provider.callApi('C1', { vars:{ caseId:'C1' }, repeatIndex:1, traceparent });
  assert.equal(result.output, '回答');
  assert.equal(result.metadata.traceExport, 'ok：3 个 span（由保存的历史重建）');
  const names = received.flatMap(body => body.resourceSpans.flatMap(item => item.scopeSpans.flatMap(scope => scope.spans.map(span => span.name))));
  assert.deepEqual(names.sort(), ['chat deepseek-v4-pro', 'execute_tool execute', 'invoke_agent domeye-query']);
  // 没有历史的保存结果原样返回，不报错。
  assert.equal((await provider.callApi('C1', { vars:{ caseId:'C1' }, repeatIndex:0, traceparent })).output, '别的');
  assert.match((await provider.callApi('C9', { vars:{ caseId:'C9' }, repeatIndex:0 })).error, /没有保存的结果/);
});

test('多模型回放清单只返回本提供方模型的结果', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'domeye-provider-'));
  t.after(() => rm(dir, { recursive:true, force:true }));
  await writeFile(join(dir, 'saved.json'), JSON.stringify([
    { model:'deepseek-flash', caseId:'C1', repeat:0, response:{ output:'甲', metadata:{} } },
    { model:'glm-5.3-flashx', caseId:'C1', repeat:0, response:{ output:'乙', metadata:{} } }]));
  const previous = process.env.DOMEYE_EVAL_SAVED;
  process.env.DOMEYE_EVAL_SAVED = join(dir, 'saved.json');
  t.after(() => { if (previous === undefined) delete process.env.DOMEYE_EVAL_SAVED; else process.env.DOMEYE_EVAL_SAVED = previous; });
  const output = async model => (await new DomeyeAgentProvider({ config:{ mode:'saved', model } }).callApi('C1', { vars:{ caseId:'C1' }, repeatIndex:0 })).output;
  assert.deepEqual([await output('deepseek-flash'), await output('glm-5.3-flashx')], ['甲', '乙']);
});
