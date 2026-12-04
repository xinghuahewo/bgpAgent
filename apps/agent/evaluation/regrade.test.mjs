import { test } from 'node:test';
import assert from 'node:assert/strict';
import { caseFilter, inferLegacyBudgetBlocks, providerFilter, savedEntries } from './regrade.mjs';

const row = (caseId, turns = [{ status:'completed' }], historyDir, model) => ({ testCase:{ vars:{ caseId } }, provider:{ label:'deepseek-v4-pro' },
  response:{ output:'回答', metadata:{ turns, traces:[], ...(historyDir ? { historyDir } : {}), ...(model ? { model } : {}) } } });

test('回放清单按历史目录中的次数定位，没有时按同题出现顺序，并排除对照组', () => {
  const control = row('CTRL-veto');
  control.testCase.metadata = { control:true };
  const entries = savedEntries([row('C1', undefined, '/x/cases/C1-r2/history'), row('C1', undefined, '/x/cases/C1-r0/history'), row('C2'), row('C2'), control]);
  assert.deepEqual(entries.map(entry => [entry.caseId, entry.repeat]), [['C1', 2], ['C1', 0], ['C2', 0], ['C2', 1]]);
  assert.equal(entries[0].response.output, '回答');
  // 旧结果没有模型字段时取原提供方标签。
  assert.deepEqual([...new Set(entries.map(entry => entry.model))], ['deepseek-v4-pro']);
});

test('两个模型同跑时按模型分别定位次数，并只启用出现过的模型', () => {
  const entries = savedEntries([row('C1', undefined, undefined, 'deepseek-flash'), row('C1', undefined, undefined, 'glm-5.3-flashx'),
    row('C1', undefined, undefined, 'deepseek-flash'), row('C1', undefined, '/x/cases/glm-5.3-flashx/C1-r1/history', 'glm-5.3-flashx')]);
  assert.deepEqual(entries.map(entry => [entry.model, entry.repeat]),
    [['deepseek-flash', 0], ['glm-5.3-flashx', 0], ['deepseek-flash', 1], ['glm-5.3-flashx', 1]]);
  const filter = new RegExp(providerFilter(entries));
  assert.deepEqual(['deepseek-flash', 'glm-5.3-flashx', 'glm-5x3-flashx', 'deepseek-v4-pro', 'domeye-agent:saved:deepseek-flash'].map(label => filter.test(label)),
    [true, true, false, false, false]);
  // 只跑了 C1 的运行只重判 C1。
  const cases = new RegExp(caseFilter(entries));
  assert.deepEqual(['C1 两窗完整比较', 'C10 其他', 'C6 多轮追问'].map(description => cases.test(description)), [true, false, false]);
});

test('旧格式账本仅在已发请求均无网络错误时推断预算拦截', () => {
  const rows = () => [row('C1', [{ status:'completed' }, { status:'failed', error:'Connection error.' }]), row('C2', [{ status:'failed', error:'其他错误' }])];
  const legacy = rows();
  assert.equal(inferLegacyBudgetBlocks(legacy, { calls:[{ status:200 }] }), 1);
  assert.equal(legacy[0].response.metadata.turns[1].budgetBlocked, true);
  assert.equal(legacy[1].response.metadata.turns[0].budgetBlocked, undefined);
  assert.equal(inferLegacyBudgetBlocks(rows(), { calls:[{ status:200, error:'网络错误' }] }), 0);
  assert.equal(inferLegacyBudgetBlocks(rows(), { calls:[], blocked:[] }), 0);
  assert.equal(inferLegacyBudgetBlocks(rows(), null), 0);
});
