import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TRACE_SCHEMA, FAILURE_KINDS, failureKind, turnTrace, createTraceSink } from './trace.mjs';

const identity = {provider:'deepseek', model:'deepseek-v4-pro', system_prompt_sha256:'a'.repeat(64)};
const usage = {input:40, output:12, reasoning:8, cacheRead:24, cacheWrite:0, totalTokens:52};
const completed = () => ({
  id:'turn-1', status:'completed', question:'不应进入记录的问题',
  answer:'结论 [来源:S1]，另见 [来源:S2] 与 [来源:S1]，宿主格式 [来源:S3a9f0c1d2e4b5a67]，以及未登记的 [来源:S9]。',
  started_at:'2026-10-12T01:00:00.000Z', completed_at:'2026-10-12T01:00:05.000Z', sources:[{id:'S1'},{id:'S2'},{id:'S3a9f0c1d2e4b5a67'}],
  timings:{generation_end_ms:5000, final_first_text_ms:4200,
    models:[{phase:'answer', started_ms:10, first_token_ms:310, ended_ms:900, stop_reason:'toolUse', requests:[{status:200,outcome:'response'}], stream:{usage}},
      {phase:'answer', started_ms:1500, first_token_ms:1700, ended_ms:4900, stop_reason:'stop', requests:[{status:200,outcome:'response'}], stream:{usage}}],
    tools:[{id:'c1', name:'search', started_ms:900, ended_ms:1000, is_error:false},
      {id:'c2', name:'execute', started_ms:1000, ended_ms:1400, is_error:true}]},
  events:[{type:'http', value:{response:{status:200}}}, {type:'http', value:{response:{status:503}}},
    {type:'tool_error', value:{error:{kind:'code', message:'不应进入记录的错误原文'}}},
    {type:'request_policy', value:{type:'policy_block', reason:'version_required'}},
    {type:'tool_execution_start', value:{args:{code:'不应进入记录的代码'}}}],
});

test('正常完成的轮次派生计数、耗时与用量，不含问答、参数或错误原文', () => {
  const record = turnTrace(completed(), {sessionId:'session-1', identity});
  assert.equal(record.schema, TRACE_SCHEMA);
  assert.equal(record.outcome, 'completed');
  assert.equal(record.failure_kind, null);
  assert.equal(record.duration_ms, 5000);
  assert.deepEqual(record.model_calls.map(call => [call.stop_reason, call.duration_ms, call.first_token_ms]), [['toolUse',890,300],['stop',3400,200]]);
  assert.deepEqual(record.tool_calls.map(call => [call.name, call.is_error, call.duration_ms]), [['search',false,100],['execute',true,400]]);
  assert.deepEqual(record.tool_error_kinds, {code:1});
  assert.deepEqual(record.http_status, {'2xx':1, '5xx':1});
  assert.deepEqual(record.policy_blocks, {version_required:1});
  assert.deepEqual(record.tokens, {input:80, output:24, reasoning:16, cache_read:48});
  assert.equal(record.sources_registered, 3);
  assert.equal(record.sources_cited, 3);
  assert.equal(record.citations_unregistered, 1);
  const text = JSON.stringify(record);
  for (const secret of ['不应进入记录的问题','不应进入记录的错误原文','不应进入记录的代码','结论']) assert.ok(!text.includes(secret), secret);
});

test('任一模型轮缺少用量时总量保持未知，不补零', () => {
  const turn = completed();
  turn.timings.models[1].stream.usage = null;
  assert.deepEqual(turnTrace(turn, {sessionId:'s', identity}).tokens, {input:null, output:null, reasoning:null, cache_read:null});
});

test('失败类型按宿主已记录的状态归类', () => {
  const failed = extra => ({status:'failed', timings:{models:[]}, ...extra});
  assert.equal(failureKind({status:'cancelled'}), 'cancelled');
  assert.equal(failureKind(failed({error:'历史记录保存失败：磁盘已满'})), 'history_save');
  assert.equal(failureKind(failed({inputError:true})), 'input_too_large');
  assert.equal(failureKind(failed({contextError:true})), 'context_compaction');
  assert.equal(failureKind(failed({contextError:true,summaryModelUnavailable:true})), 'model_error');
  assert.equal(failureKind(failed({finalizationError:true})), 'budget_finalization');
  assert.equal(failureKind(failed({failure:'本轮超过工具调用上限，取数未完成。'})), 'tool_limit');
  assert.equal(failureKind(failed({stopReason:'length'})), 'output_length');
  assert.equal(failureKind(failed({timings:{models:[{requests:[{status:402,outcome:'response'}]}]}})), 'model_error');
  assert.equal(failureKind(failed({timings:{models:[{requests:[{status:null,outcome:'network_error'}]}]}})), 'model_error');
  assert.equal(failureKind(failed({})), 'no_final_answer');
  for (const kind of ['cancelled','history_save','input_too_large','context_compaction','tool_limit','output_length','model_error','no_final_answer'])
    assert.ok(FAILURE_KINDS.includes(kind), kind);
});

test('收尾记录区分已结束的部分答复与收尾失败，不记录来源正文', () => {
  const turn={...completed(),finalization:{state:'completed',attemptedTools:18,executedTools:18,excludedSources:['S3']}};
  const record=turnTrace(turn,{sessionId:'s',identity});
  assert.deepEqual(record.budget_finalization,{state:'completed',attempted_tools:18,executed_tools:18,excluded_sources:1});
  assert.equal(record.outcome,'completed');assert.equal(record.failure_kind,null);
  turn.status='failed';turn.finalization.state='failed';turn.finalizationError=true;
  assert.equal(turnTrace(turn,{sessionId:'s',identity}).failure_kind,'budget_finalization');
});

test('收尾阶段的提供方拒绝或断流仍是环境模型错误，不冒充预算作答失败', () => {
  for (const request of [{ status:429, outcome:'response' }, { status:400, outcome:'response' }, { status:503, outcome:'response' }, { status:null, outcome:'network_error' }]) {
    const turn = { status:'failed', finalizationError:true, finalization:{ state:'failed' }, timings:{ models:[{ phase:'finalization', requests:[request] }] } };
    assert.equal(failureKind(turn), 'model_error');
  }
});

test('模型连接失败不因上下文整理阶段而改变分类，阶段只保留在诊断记录中', () => {
  const turn={status:'failed',contextError:true,timings:{models:[{phase:'context',stop_reason:'error',
    requests:[{status:null,outcome:'network_error'}]}]}};
  const record=turnTrace(turn,{sessionId:'s',identity});
  assert.equal(record.failure_kind,'model_error');
  assert.equal(record.model_calls[0].phase,'context');
});

test('先前失败请求已恢复时，保留最终工具、输出或收尾失败的实际归因', () => {
  for (const models of [
    [{ requests:[{ status:429 }, { status:200 }] }],
    [{ requests:[{ status:null, outcome:'network_error' }] }, { requests:[{ status:200 }] }],
  ]) {
    for (const [extra, expected] of [
      [{ failure:'达到工具调用上限' }, 'tool_limit'],
      [{ stopReason:'length' }, 'output_length'],
      [{ finalizationError:true }, 'budget_finalization'],
    ]) assert.equal(failureKind({ status:'failed', timings:{ models }, ...extra }), expected);
    assert.equal(failureKind({ status:'failed', stopReason:'error', timings:{ models } }), 'model_error');
  }
  assert.equal(failureKind({ status:'failed', finalizationError:true,
    timings:{ models:[{ requests:[{ status:200 }, { status:429 }] }] } }), 'model_error');
});

test('记录按完成日追加为私有 JSONL', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'domeye-trace-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const target = join(dir, 'nested');
  const sink = createTraceSink(target);
  await sink({completed_at:'2026-10-12T23:59:59.000Z', turn_id:'a'});
  await sink({completed_at:'2026-10-12T00:00:01.000Z', turn_id:'b'});
  const file = join(target, '2026-10-12.jsonl');
  assert.deepEqual((await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line).turn_id), ['a','b']);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(target)).mode & 0o777, 0o700);
});
