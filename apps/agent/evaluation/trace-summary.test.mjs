import { test } from 'node:test';
import assert from 'node:assert/strict';
import { percentile, renderSummary, summarize } from './trace-summary.mjs';

const trace = extra => ({ outcome:'completed', failure_kind:null, duration_ms:1000, model_calls:[{}, {}], tool_calls:[{ name:'execute', is_error:false }],
  tool_error_kinds:{}, policy_blocks:{}, citations_unregistered:0, tokens:{ input:10, output:5, reasoning:1, cache_read:2 }, identity:{ model:'m' }, ...extra });
const row = (caseId, success, { traces = [trace()], control = false, failureReason = success ? 0 : 1, ledger, components = [], provider = '模型甲' } = {}) => ({
  success, failureReason, error:success ? '' : '断言未通过', provider:{ label:provider },
  testCase:{ vars:{ caseId }, ...(control ? { metadata:{ control:true } } : {}) },
  gradingResult:{ componentResults:components }, response:{ metadata:{ traces, ledger } } });

test('按用例聚合重复运行：单次通过率与每题全部通过分开统计', () => {
  const summary = summarize({ results:{ results:[
    row('C1', true, { components:[{ pass:true, assertion:{ metric:'正确性' } }] }),
    row('C1', false, { components:[{ pass:false, reason:'缺少：通告差值', assertion:{ metric:'正确性' } }] }),
    row('C2', true), row('C2', true),
  ] } }, { mode:'live', repeat:2 });
  const item = summary.providers['模型甲'];
  assert.equal(item.passRate, 0.75);
  assert.equal(item.passAllRepeats, 0.5);
  assert.deepEqual(item.partialCases, []);
  const partial = summarize({ results:{ results:[row('C1', true), row('C1', true), row('C2', true)] } }, { mode:'live', repeat:2 });
  assert.equal(partial.providers['模型甲'].passAllRepeats, 1);
  assert.deepEqual(partial.providers['模型甲'].partialCases, ['C2']);
  assert.match(renderSummary(partial), /不含次数不足的 C2/);
  assert.deepEqual(item.metrics['正确性'], { pass:1, total:2, rate:0.5 });
  assert.deepEqual(item.perCase.C1.reasons, ['缺少：通告差值']);
  assert.equal(summary.gate.pass, false);
  assert.deepEqual(summary.gate.errors, []);
});

test('过程指标来自诊断记录；缺少用量时保持未知', () => {
  const summary = summarize({ results:{ results:[
    row('C1', true, { traces:[trace(), trace({ outcome:'failed', failure_kind:'tool_limit', duration_ms:3000,
      tool_calls:[{ name:'read', is_error:true }, { name:'search', is_error:false }], tool_error_kinds:{ code:1 }, policy_blocks:{ version_required:2 }, citations_unregistered:1, tokens:{ input:null } })] }),
  ] } }, { mode:'offline', repeat:1 });
  const item = summary.providers['模型甲'];
  assert.equal(item.completionRate, 0.5);
  assert.ok(Math.abs(item.toolSuccessRate - 2/3) < 1e-9);
  assert.deepEqual(item.failureKinds, { tool_limit:1 });
  assert.deepEqual(item.toolErrorKinds, { code:1 });
  assert.deepEqual(item.toolErrorsByTool, { read:1 });
  assert.deepEqual(item.policyBlocks, { version_required:2 });
  assert.equal(item.unregisteredCitations, 1);
  assert.equal(item.tokens.input, null);
  assert.equal(item.turnDurationMs.p90, 3000);
});

test('对照组不计入 Agent 指标，失效时门禁不通过；运行错误单列', () => {
  const summary = summarize({ results:{ results:[
    row('C1', true), row('CTRL-veto', false, { control:true }), row('C2', false, { failureReason:2 }),
  ] } }, { mode:'offline', repeat:1 });
  assert.equal(summary.providers['模型甲'].cases, 2);
  assert.deepEqual(summary.controls, { total:1, passed:0, failed:['CTRL-veto'] });
  assert.deepEqual(summary.gate.errors, ['模型甲 C2：断言未通过']);
  assert.equal(summary.gate.pass, false);
  const text = renderSummary(summary);
  assert.match(text, /判分器对照组：0\/1 通过，失效：CTRL-veto/);
  assert.match(text, /本次评测检查：未通过/);
});

test('因预算中断的运行列为未评测，不计入指标，门禁提示结果不完整', () => {
  const blocked = row('C4', false, { traces:[trace({ outcome:'failed', failure_kind:'model_error' })], ledger:{ usedPeakCny:3.5, uncertain:false } });
  blocked.response.metadata.turns = [{ status:'failed', budgetBlocked:true, error:'deepseek API error (402): Insufficient Balance' }, { status:'failed', budgetBlocked:true, error:'Connection error.' }];
  const summary = summarize({ results:{ results:[row('C1', true, { ledger:{ usedPeakCny:2.9, uncertain:false } }), blocked] } }, { mode:'live', repeat:1 });
  assert.equal(summary.providers['模型甲'].runs, 1);
  assert.equal(summary.providers['模型甲'].passRate, 1);
  // 费用按整次运行计，包含被中断的运行。
  assert.equal(summary.providers['模型甲'].costPeakCny, 3.5);
  assert.deepEqual(summary.budgetBlocked, { runs:1, cases:['模型甲 C4'], reasons:['deepseek API error (402): Insufficient Balance'] });
  assert.equal(summary.gate.pass, false);
  assert.match(renderSummary(summary), /结果不完整：1 次运行因评测预算或模型账户不可用而中断/);
  assert.match(renderSummary(summary), /- deepseek API error \(402\): Insufficient Balance/);
});

test('真实评测汇总账本峰值费用并提示未结算请求', () => {
  const summary = summarize({ results:{ results:[
    row('C1', true, { ledger:{ usedPeakCny:0.12, uncertain:false } }), row('C2', true, { ledger:{ usedPeakCny:0.31, uncertain:true } }),
  ] } }, { mode:'live', repeat:1 });
  assert.equal(summary.providers['模型甲'].costPeakCny, null);
  assert.equal(summary.providers['模型甲'].settledCostPeakCny, 0.31);
  assert.equal(summary.gate.pass, false);
  assert.match(renderSummary(summary), /未知（有未结算请求；已结算小计 0\.3100）/);
  assert.equal(percentile([], 0.5), null);
});

test('两个模型共用一本账：各模型费用按本次运行自己的请求求和，另报整次合计，并给出并排对比', () => {
  const ledger = (usedPeakCny, runCostPeakCny) => ({ usedPeakCny, uncertain:false, runCalls:2, runCostPeakCny });
  const summary = summarize({ results:{ results:[
    row('C1', true, { provider:'deepseek-flash', ledger:ledger(0.02, 0.02), components:[{ pass:true, assertion:{ metric:'正确性' } }] }),
    row('C1', false, { provider:'glm-5.3-flashx', ledger:ledger(0.05, 0.03), components:[{ pass:false, reason:'缺少：撤回', assertion:{ metric:'正确性' } }] }),
    row('C2', true, { provider:'deepseek-flash', ledger:ledger(0.09, 0.04) }),
    row('C2', true, { provider:'glm-5.3-flashx', ledger:ledger(0.12, null) }),
  ] } }, { mode:'live', repeat:1 });
  assert.ok(Math.abs(summary.providers['deepseek-flash'].costPeakCny - 0.06) < 1e-9);
  assert.equal(summary.providers['deepseek-flash'].costUncertain, false);
  assert.equal(summary.providers['glm-5.3-flashx'].costUncertain, true);
  assert.deepEqual(summary.cost, { totalPeakCny:null, settledPeakCny:0.12, uncertain:true });
  const text = renderSummary(summary);
  assert.match(text, /### 模型对比\n\n\| 指标 \| deepseek-flash \| glm-5\.3-flashx \|/);
  assert.match(text, /\| 单次通过率 \| 100\.0% \| 50\.0% \|/);
  assert.match(text, /\| 判分：正确性 \| 1\/1 \| 0\/1 \|/);
  assert.match(text, /整次运行费用未知：仍有未结算请求；已结算小计 0\.1200 元/);
  // 单个模型时不出现对比表。
  assert.doesNotMatch(renderSummary(summarize({ results:{ results:[row('C1', true)] } }, { mode:'live', repeat:1 })), /模型对比/);
});

test('末次响应用量缺失时总费用保持未知，已结算小计保留且门禁拒绝通过', () => {
  const summary = summarize({ results:{ results:[row('C1', true, {
    ledger:{ usedPeakCny:0.02, runCostPeakCny:null, runSettledCostPeakCny:0.02, uncertain:true },
  })] } }, { mode:'live', repeat:1 });
  assert.equal(summary.providers['模型甲'].costPeakCny, null);
  assert.equal(summary.providers['模型甲'].settledCostPeakCny, 0.02);
  assert.deepEqual(summary.cost, { totalPeakCny:null, settledPeakCny:0.02, uncertain:true });
  assert.equal(summary.gate.pass, false);
  const text = renderSummary(summary);
  assert.match(text, /费用.*未知/);
  assert.match(text, /已结算小计 0\.0200/);
  assert.doesNotMatch(text, /费用[^\n]*0\.0000/);
});

test('没有用例结果或没有已结算费用字段时，不补成功或零费用', () => {
  assert.equal(summarize({ results:{ results:[] } }, { mode:'offline', repeat:1 }).gate.pass, false);
  const summary = summarize({ results:{ results:[row('C1', true, { ledger:{ runCostPeakCny:null, uncertain:true } })] } }, { mode:'live', repeat:1 });
  assert.equal(summary.providers['模型甲'].settledCostPeakCny, null);
  assert.equal(summary.cost.settledPeakCny, null);
  assert.equal(summary.gate.pass, false);
  assert.match(renderSummary(summary), /已结算小计 未知/);
});

test('写法粗筛覆盖全部已完成回答，只记录，不影响通过与门禁', () => {
  const answered = (caseId, turnAnswers, statuses) => ({ ...row(caseId, true),
    testCase:{ vars:{ caseId, spec:{ turns:['测试甲区有哪些 AS 中断？', '其中 AS64500 何时结束？'] } } },
    response:{ output:turnAnswers.at(-1), metadata:{ traces:[trace(), trace()], repeat:0, turnAnswers, turns:statuses.map(status => ({ status })) } } });
  const summary = summarize({ results:{ results:[
    answered('C1', ['RRC25 记录到 3 个 AS 中断。', '状态 `ongoing`，不代表用户受影响。'], ['completed', 'completed']),
    answered('C2', ['同版交付 delivery_78cd01b8 的数据。', ''], ['completed', 'failed']),
  ] } }, { mode:'live', repeat:1 });
  const style = summary.providers['模型甲'].style;
  assert.equal(style.answers, 3);
  assert.equal(style.withCodes, 2);
  assert.deepEqual(style.codeCounts, { ongoing:1, delivery_78cd01b8:1 });
  assert.equal(style.unaskedDisclaimers, 1);
  assert.deepEqual(style.flagged.map(item => `${item.caseId}/${item.turn}`), ['C1/2', 'C2/1']);
  assert.equal(summary.providers['模型甲'].passRate, 1);
  assert.equal(summary.gate.pass, true);
  const markdown = renderSummary(summary);
  assert.match(markdown, /正文含内部编码的回答 \| 2\/3（66\.7%）/);
  assert.match(markdown, /- C1 第1次 第2轮：编码 ongoing；主动免责/);
});

test('固定数据汇总携带独立基线标识，旧汇总不被改标', () => {
  const results={results:{results:[row('C44',true)]}};
  const current=summarize(results,{mode:'offline',repeat:1,policy:{baseline:'domeye-fixed-data/v1'}});
  assert.equal(current.baseline,'domeye-fixed-data/v1');
  assert.match(renderSummary(current),/基线：domeye-fixed-data\/v1/);
  const old=summarize(results,{mode:'offline',repeat:1});
  assert.equal(Object.hasOwn(old,'baseline'),false);
});
