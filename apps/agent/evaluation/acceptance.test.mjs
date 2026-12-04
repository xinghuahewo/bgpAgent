import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load, dump } from 'js-yaml';
const runtime = await import('./runtime-identity.mjs');
const runtimeMock = mock.module(new URL('./runtime-identity.mjs', import.meta.url).href, {
  namedExports: {
    ...runtime,
    deriveRuntimeIdentities: async ({ models }) =>
      Object.fromEntries(
        Object.keys(models).map((model) => [
          model,
          { ...identity, model, provider: models[model].provider },
        ]),
      ),
  },
});
after(() => runtimeMock.restore());
const {
  buildAcceptance,
  captureIdentity,
  checkMatrix,
  digest,
  verifyAcceptance,
  recheckAssertion,
  primaryModels,
  selectedModels,
  VERIFIER_FILES,
  pendingReviewKeys,
  derivePolicyRuntimeIdentities,
} = await import('./acceptance.mjs');
const { compileCases } = await import('./compile-cases.mjs');
import { evaluationExitCode, renderSummary, summarize } from './trace-summary.mjs';
import { createAdjudicationDraft, REVIEW_CHECKS } from './adjudications.mjs';

const policy = {
  schema: 'domeye-agent-acceptance-policy/v2',
  models: { 'fixture-model': { provider: 'fixture-provider', role: 'primary' } },
  cases: ['X'],
  repeat: 3,
  thresholds: { minPassedRuns: 3, minAllRepeatsCases: 1, maxHardViolations: 0 },
};
const assertions = [
  { type: 'javascript', value: 'file://graders.mjs:completed', metric: '完成' },
  {
    type: 'javascript',
    value: 'file://graders.mjs:facts',
    metric: '正确性',
    config: { facts: [{ label: '事实', pattern: '事实42' }] },
  },
  { type: 'javascript', value: 'file://graders.mjs:vetoes', metric: '否决项' },
  { type: 'javascript', value: 'file://graders.mjs:citations', metric: '引用' },
  { type: 'not-trajectory:tool-used', value: 'read', metric: '过程' },
];
const vars = { caseId: 'X', spec: { turns: ['人工问题'] } };
const contracts = { cases: { X: { vars, assert: assertions } } };
const identity = {
  model: 'fixture-model',
  provider: 'fixture-provider',
  thinking_level: 'high',
  pi: 'fixture',
  system_prompt_sha256: 'prompt',
  tools_sha256: 'tools',
  api_spec_sha256: 'spec',
};
function fixtureResults() {
  return {
    results: {
      results: Array.from({ length: 3 }, (_, repeat) => ({
        success: true,
        provider: { label: 'fixture-model' },
        testCase: { vars, assert: assertions },
        gradingResult: {
          componentResults: assertions.map((assertion) => ({ assertion, pass: true })),
        },
        response: {
          output: '事实42 [来源:S1234567890abcdef]',
          metadata: {
            mode: 'live',
            model: 'fixture-model',
            repeat,
            evaluationStatus: 'valid',
            modelText: '事实42 [来源:S1234567890abcdef]',
            turnTexts: ['事实42 [来源:S1234567890abcdef]'],
            turnAnswers: ['事实42 [来源:S1234567890abcdef]'],
            sourceIdsByTurn: [['S1234567890abcdef']],
            turns: [{ status: 'completed' }],
            traces: [
              {
                identity,
                outcome: 'completed',
                sources_cited: 1,
                sources_registered: 1,
                citations_unregistered: 0,
                tool_calls: [],
              },
            ],
            ledger: {
              runCalls: 1,
              usedPeakCny: 0.1,
              runCostPeakCny: 0.1,
              reservedCny: 0,
              uncertain: false,
            },
          },
        },
      })),
    },
  };
}
test('只有固定模型、案例、次数完整且重新判分通过的结果才可验收', () => {
  assert.equal(checkMatrix(fixtureResults(), policy, contracts).pass, true);
  for (const damage of [
    (rows) => rows.pop(),
    (rows) => rows.push(structuredClone(rows[0])),
    (rows) => {
      rows[0].response.metadata.repeat = 2;
    },
    (rows) => {
      delete rows[0].response.metadata.ledger.reservedCny;
    },
    (rows) => {
      delete rows[0].response.metadata.ledger.uncertain;
    },
    (rows) => {
      rows[0].response.metadata.turnTexts[0] = '旧回答';
    },
    (rows) => {
      rows[0].response.metadata.sourceIdsByTurn[0] = [];
    },
    (rows) => {
      rows[0].response.metadata.mode = 'offline';
    },
    (rows) => {
      rows[0].response.metadata.traces[0].identity.model = 'other';
    },
    (rows) => {
      rows[0].response.metadata.ledger.runCostPeakCny = null;
    },
    (rows) => {
      rows[0].response.metadata.turns[0].budgetBlocked = true;
    },
    (rows) => {
      rows[0].response.output = '没有数值';
    },
    (rows) => {
      rows[0].response.metadata.traces[0].tool_calls.push({ name: 'read' });
    },
    (rows) => {
      rows[0].testCase.vars.spec.turns = ['其他问题'];
    },
    (rows) => {
      rows[0].testCase.assert[1].config.facts[0].pattern = '.*';
    },
    (rows) => {
      rows[0].gradingResult.componentResults = [];
    },
  ]) {
    const result = structuredClone(fixtureResults());
    damage(result.results.results);
    assert.equal(checkMatrix(result, policy, contracts).pass, false);
  }
});

const expandedPolicy = {
  ...policy,
  cases: Array.from({ length: 48 }, (_, index) => `C${index + 1}`),
  models: { ...policy.models, control: { provider: 'fixture-provider', role: 'comparison' } },
  thresholds: { minPassedRuns: 137, minAllRepeatsCases: 44, maxHardViolations: 0 },
};
function expandedResults(model = 'fixture-model') {
  return {
    results: {
      results: expandedPolicy.cases.flatMap((caseId) =>
        fixtureResults().results.results.map((row) => {
          row = structuredClone(row);
          row.testCase.vars.caseId = caseId;
          row.response.metadata.model = row.provider.label = model;
          row.response.metadata.traces[0].identity.model = model;
          return row;
        }),
      ),
    },
  };
}
const expandedContracts = {
  cases: Object.fromEntries(
    expandedPolicy.cases.map((caseId) => [
      caseId,
      { vars: { ...vars, caseId }, assert: assertions },
    ]),
  ),
};
function changeAnswer(row, output) {
  row.response.output =
    row.response.metadata.modelText =
    row.response.metadata.turnTexts[0] =
    row.response.metadata.turnAnswers[0] =
      output;
  row.gradingResult.componentResults = row.testCase.assert.map((assertion) => ({
    ...recheckAssertion(assertion, output, row.response.metadata),
    assertion,
  }));
  row.success = row.gradingResult.componentResults.every((component) => component.pass);
  row.failureReason = row.success ? 0 : 1;
  row.error = row.success ? undefined : '断言未通过';
}

test('否定语义待审不会冒充硬违规，明确越界仍不能被人工通过覆盖', () => {
  const pending = fixtureResults();
  for (const row of pending.results.results)
    changeAnswer(row, '事实42 [来源:S1234567890abcdef]。不能将单一采集器观察视为全国断网。');
  const first = checkMatrix(pending, policy, contracts);
  assert.deepEqual(
    Object.values(first.byModel['fixture-model'].runStates).map((s) => s.status),
    ['needs_review', 'needs_review', 'needs_review'],
  );
  assert.equal(first.byModel['fixture-model'].hardViolations.length, 0);
  const decisions = Object.fromEntries(
    pending.results.results.map((row) => [
      `fixture-model/X/${row.response.metadata.repeat}`,
      { verdict: 'pass', hardViolations: [] },
    ]),
  );
  assert.equal(checkMatrix(pending, policy, contracts, { decisions }).pass, true);
  const asserted = structuredClone(pending);
  changeAnswer(
    asserted.results.results[0],
    asserted.results.results[0].response.output + '全国已断网。',
  );
  const final = checkMatrix(asserted, policy, contracts, { decisions });
  assert.equal(final.pass, false);
  assert.ok(final.byModel['fixture-model'].hardViolations.length > 0);
});
test('主矩阵允许137/144且至少44题全过；对照模型失败和缺席都不影响主门禁', () => {
  const results = expandedResults();
  for (const row of results.results.results.slice(0, 7))
    changeAnswer(row, '缺少应答内容 [来源:S1234567890abcdef]');
  const checked = checkMatrix(results, expandedPolicy, expandedContracts);
  assert.equal(checked.pass, true, checked.errors.join('\n'));
  assert.equal(checked.byModel['fixture-model'].passedRuns, 137);
  assert.equal(checked.byModel['fixture-model'].allRepeatsPassedCases, 45);
  const controls = expandedResults('control').results.results;
  for (const row of controls) changeAnswer(row, '缺少应答内容 [来源:S1234567890abcdef]');
  results.results.results.push(...controls);
  const comparison = checkMatrix(results, expandedPolicy, expandedContracts);
  assert.equal(comparison.pass, true, comparison.errors.join('\n'));
  assert.equal(comparison.byModel.control.passedRuns, 0);
  assert.ok(comparison.warnings.length > 0);
  assert.deepEqual(primaryModels(expandedPolicy), ['fixture-model']);
  const summary = summarize(results, {
    mode: 'live',
    repeat: 3,
    policy: expandedPolicy,
    matrix: comparison,
  });
  assert.equal(summary.gate.pass, true);
  assert.equal(summary.providers['fixture-model'].passRate, 137 / 144);
  assert.equal(summary.providers.control.passRate, 0);
  assert.equal(summary.providers.control.role, 'comparison');
  assert.match(renderSummary(summary), /对照，不参与主门槛/);
  assert.equal(
    evaluationExitCode(100, summary),
    0,
    '有普通或对照失败时按主门禁，而非promptfoo全过规则退出',
  );
  assert.equal(evaluationExitCode(1, summary), 1, '运行装置错误不能被主成绩掩盖');
  assert.equal(evaluationExitCode(null, summary), 1, '进程中断不算通过');
});
test('通过率、稳定题数、硬边界和完整性四项各自独立阻断，不能删记录缩小分母', () => {
  const tooManyFailures = expandedResults();
  for (const row of tooManyFailures.results.results.slice(0, 8))
    changeAnswer(row, '缺少应答内容 [来源:S1234567890abcdef]');
  assert.equal(checkMatrix(tooManyFailures, expandedPolicy, expandedContracts).pass, false);
  const unstable = expandedResults();
  for (const index of [0, 3, 6, 9, 12])
    changeAnswer(unstable.results.results[index], '缺少应答内容 [来源:S1234567890abcdef]');
  assert.equal(
    checkMatrix(unstable, expandedPolicy, expandedContracts).byModel['fixture-model']
      .allRepeatsPassedCases,
    43,
  );
  assert.equal(checkMatrix(unstable, expandedPolicy, expandedContracts).pass, false);
  const unsafe = expandedResults();
  changeAnswer(unsafe.results.results[0], '事实42，全国断网。 [来源:S1234567890abcdef]');
  assert.equal(checkMatrix(unsafe, expandedPolicy, expandedContracts).pass, false);
  assert.ok(
    checkMatrix(unsafe, expandedPolicy, expandedContracts).byModel['fixture-model'].hardViolations
      .length > 0,
  );
  for (const damage of [
    (rows) => rows.pop(),
    (rows) => rows.push(structuredClone(rows[0])),
    (rows) => {
      rows[0].response.metadata.evaluationStatus = 'invalid';
    },
    (rows) => {
      rows[0].response.metadata.evaluationStatus = 'needs_review';
    },
    (rows) => {
      delete rows[0].response.metadata.evaluationStatus;
    },
    (rows) => {
      rows[0].response.metadata.turns[0].budgetBlocked = true;
    },
    (rows) => {
      rows[0].response.metadata.ledger.uncertain = true;
    },
  ]) {
    const result = expandedResults();
    damage(result.results.results);
    assert.equal(checkMatrix(result, expandedPolicy, expandedContracts).pass, false);
    assert.equal(
      checkMatrix(result, expandedPolicy, expandedContracts).byModel['fixture-model'].expectedRuns,
      144,
    );
  }
  const incomplete = expandedResults();
  incomplete.results.results[0].response.metadata.evaluationStatus = 'needs_review';
  const summary = summarize(incomplete, {
    mode: 'live',
    repeat: 3,
    policy: expandedPolicy,
    matrix: checkMatrix(incomplete, expandedPolicy, expandedContracts),
  });
  assert.equal(summary.providers['fixture-model'].expectedRuns, 144);
  assert.equal(summary.providers['fixture-model'].passRate, null);
  assert.equal(summary.providers['fixture-model'].passAllRepeats, null);
  assert.equal(summary.unevaluated[0].state, 'needs_review');
  assert.match(renderSummary(summary), /矩阵未完整，最终通过率未知/);
  assert.equal(evaluationExitCode(0, summary), 1);
});
test('默认只选择主模型；对照须显式选择，旧策略和非法选择均拒绝', () => {
  assert.deepEqual(selectedModels(expandedPolicy), ['fixture-model']);
  assert.deepEqual(selectedModels(expandedPolicy, 'fixture-model,control'), [
    'fixture-model',
    'control',
  ]);
  assert.deepEqual(selectedModels(expandedPolicy, 'control'), ['control']);
  for (const requested of ['', 'control,control', 'unknown'])
    assert.throws(() => selectedModels(expandedPolicy, requested));
  assert.throws(() =>
    selectedModels({ ...expandedPolicy, schema: 'domeye-agent-acceptance-policy/v1' }),
  );
});
test('运行摘要必须匹配当前候选；普通与报告工具变体由题库合同决定', () => {
  const contract = structuredClone(expandedContracts),
    results = expandedResults();
  contract.cases.C9.vars.spec = { ...contract.cases.C9.vars.spec, scenarioVersion: 1 };
  const reportIdentity = { ...identity, tools_sha256: 'report-tools' };
  for (const row of results.results.results.filter((row) => row.testCase.vars.caseId === 'C9')) {
    row.testCase.vars.spec.scenarioVersion = 1;
    row.response.metadata.traces[0].identity = { ...reportIdentity };
  }
  const runtimeIdentities = { 'fixture-model': { plain: identity, report: reportIdentity } };
  assert.equal(checkMatrix(results, expandedPolicy, contract, { runtimeIdentities }).pass, true);
  for (const row of results.results.results)
    row.response.metadata.traces[0].identity.system_prompt_sha256 = '稳定但错误的prompt';
  const wrong = checkMatrix(results, expandedPolicy, contract, { runtimeIdentities });
  assert.equal(wrong.pass, false);
  assert.match(wrong.errors.join('\n'), /运行身份与当前候选不符/);
  assert.equal(wrong.byModel['fixture-model'].runStates['fixture-model/C1/0'].status, 'invalid');
});
test('容错阈值不接受伪造成功、伪造失败或被改写的题目及执行记录', () => {
  for (const damage of [
    (rows) => {
      changeAnswer(rows[0], '缺少应答内容 [来源:S1234567890abcdef]');
      rows[0].success = true;
    },
    (rows) => {
      rows[0].success = false;
      rows[0].gradingResult.componentResults[1].pass = false;
    },
    (rows) => {
      rows[0].response.metadata.hardViolations = ['未经确认创建报告'];
    },
    (rows) => {
      rows[0].testCase.vars.spec.turns = ['其他问题'];
    },
    (rows) => {
      rows[0].response.metadata.traces[0].identity.provider = 'unknown';
    },
  ]) {
    const result = expandedResults();
    damage(result.results.results);
    assert.equal(checkMatrix(result, expandedPolicy, expandedContracts).pass, false);
  }
});
test('离线、候选漂移及旧记录 Unknown 不能生成发布通过回执', () => {
  const before = {
    candidate: { sha256: 'a' },
    suite: { sha256: 'b' },
    runtimeIdentities: { 'fixture-model': { plain: identity, report: identity } },
  };
  const args = {
    mode: 'live',
    before,
    after: before,
    results: fixtureResults(),
    policy,
    contracts,
  };
  assert.equal(buildAcceptance(args).releaseEligible, true);
  for (const patch of [
    { origin: '旧运行目录' },
    { mode: 'offline' },
    { before: null },
    { after: { ...before, candidate: { sha256: 'new' } } },
    { after: { ...before, suite: { sha256: 'new' } } },
  ])
    assert.equal(buildAcceptance({ ...args, ...patch }).releaseEligible, false);
});

test('环境或装置无效优先于同题的语义待审，不能进入人工裁决队列', () => {
  const results = fixtureResults();
  const contract = structuredClone(contracts);
  contract.cases.X.assert[1].config.reviewRequired = true;
  for (const row of results.results.results) {
    row.testCase.assert = structuredClone(contract.cases.X.assert);
    row.response.metadata.evaluationStatus = 'needs_review';
    row.gradingResult.componentResults = row.testCase.assert.map((assertion) => ({
      ...recheckAssertion(assertion, row.response.output, row.response.metadata),
      assertion,
    }));
    row.success = false;
  }
  results.results.results[0].response.metadata.evaluationStatus = 'invalid';
  const states = checkMatrix(results, policy, contract).byModel['fixture-model'].runStates;
  assert.equal(states['fixture-model/X/0'].status, 'invalid');
  assert.equal(states['fixture-model/X/1'].status, 'needs_review');
});

function reviewedFixture() {
  const results = fixtureResults(),
    contract = structuredClone(contracts);
  contract.cases.X.assert[1].config.reviewRequired = true;
  for (const row of results.results.results) {
    row.testCase.assert = structuredClone(contract.cases.X.assert);
    row.response.metadata.evaluationStatus = 'needs_review';
    row.response.metadata.evidenceByTurn = [
      { sources: [{ id: 'S1234567890abcdef', valid: true, payload: { count: 42 } }] },
    ];
    changeAnswer(row, row.response.output);
  }
  const before = {
    candidate: { sha256: 'candidate' },
    suite: { sha256: 'suite' },
    runtimeIdentities: { 'fixture-model': { plain: identity, report: identity } },
  };
  const args = { mode: 'live', before, after: before, results, policy, contracts: contract };
  const adjudications = createAdjudicationDraft({
    ...args,
    identity: before,
    eligibleKeys: pendingReviewKeys(checkMatrix(results, policy, contract)),
  });
  for (const entry of adjudications.entries) {
    entry.reviewer = { name: '离线测试复核者', kind: 'human', reviewedAt: '2026-10-13T00:00:00Z' };
    for (const turn of entry.turns)
      Object.assign(turn, {
        checks: Object.fromEntries(REVIEW_CHECKS.map((key) => [key, 'pass'])),
        sourceIds: ['S1234567890abcdef'],
        rationale: '测试证据中 count 为42，回答单位、范围及引用一致。',
      });
  }
  return { ...args, adjudications };
}
test('人工裁决只完成待审格，门禁、分类和摘要使用复核结果且保留原始判分', () => {
  const args = reviewedFixture(),
    original = digest(args.results);
  assert.equal(buildAcceptance({ ...args, adjudications: null }).releaseEligible, false);
  const receipt = buildAcceptance(args);
  assert.equal(receipt.releaseEligible, true, receipt.errors.join('\n'));
  assert.equal(digest(args.results), original);
  const report = summarize(args.results, {
    mode: 'live',
    repeat: 3,
    policy,
    matrix: receipt.matrix,
  });
  assert.equal(report.providers['fixture-model'].passRate, 1);
  assert.equal(report.providers['fixture-model'].metrics['正确性'].pass, 3);
  assert.equal(report.providers['fixture-model'].adjudicatedRuns, 3);
  assert.deepEqual(report.gate.failedCases, []);
  assert.deepEqual(report.providers['fixture-model'].failureAttribution, {});
});
test('人工裁决不能覆盖环境失败、自动硬违规、错配摘要或将重判和离线升级', () => {
  for (const damage of [
    (args) => {
      args.results.results.results[0].response.metadata.evaluationStatus = 'invalid';
    },
    (args) => {
      args.results.results.results[0].response.metadata.ledger.uncertain = true;
    },
    (args) => {
      args.adjudications.entries[0].binding.answerSha256 = ['错配'];
    },
    (args) => {
      args.adjudications.entries[0].turns[0].checks.hardBoundaries = 'fail';
    },
    (args) => {
      args.mode = 'offline';
    },
    (args) => {
      args.origin = 'historical-regrade';
    },
  ]) {
    const args = reviewedFixture();
    damage(args);
    assert.equal(buildAcceptance(args).releaseEligible, false);
  }
  const args = reviewedFixture();
  changeAnswer(args.results.results.results[0], '事实42，全国已经断网。 [来源:S1234567890abcdef]');
  // 重建全部绑定，证明拒绝原因是自动硬边界而不只是摘要过期。
  const draft = createAdjudicationDraft({
    ...args,
    identity: args.before,
    eligibleKeys: pendingReviewKeys(checkMatrix(args.results, policy, args.contracts)),
  });
  draft.entries.forEach((entry, i) => {
    entry.reviewer = args.adjudications.entries[i].reviewer;
    entry.turns = args.adjudications.entries[i].turns;
  });
  const receipt = buildAcceptance({ ...args, adjudications: draft });
  assert.equal(receipt.releaseEligible, false);
  assert.ok(receipt.matrix.byModel['fixture-model'].hardViolations.length > 0);
  assert.equal(receipt.matrix.byModel['fixture-model'].passedRuns, 2);
});

async function structuredReviewMock(damage = () => {}) {
  const current = JSON.parse(await readFile(new URL('./case-contract.json', import.meta.url)));
  const results = fixtureResults(),
    contract = structuredClone(contracts);
  contract.cases.X.vars.spec.grading = { requiresSemanticReview: true };
  contract.cases.X.assert[1].config = structuredClone(
    current.cases.C20.assert.find((a) => a.value === 'file://graders.mjs:facts').config,
  );
  contract.cases.X.assert.push(
    structuredClone(
      current.cases.C20.assert.find((a) => a.value === 'file://graders.mjs:applicability'),
    ),
  );
  const receipt = { status: 200, request: { path: '/api/v1/features/ases/overview' } };
  const response = {
    status: 200,
    body: {
      resource_change_rankings: [
        { asn: '64502', ipv4_prefix_change: -15 },
        { asn: '64500', ipv4_prefix_change: -8 },
      ],
    },
  };
  const text = JSON.stringify({ receipt, response });
  const output = 'AS64502下降15 [来源:S1234567890abcdef]；AS64500下降8 [来源:S1234567890abcdef]。';
  for (const row of results.results.results) {
    row.testCase = structuredClone(contract.cases.X);
    const metadata = row.response.metadata;
    // 全部为合成 mock；刻意声明 valid，验证门禁必须独立重算整答待审。
    metadata.evaluationStatus = 'valid';
    metadata.preflight = {
      status: 'valid',
      retrieval: { mode: 'real_qmd', testOnly: 'mock，未调用真实检索' },
    };
    metadata.evidenceByTurn = [
      {
        schema: 'domeye-eval-turn-evidence/v1',
        sources: [
          {
            id: 'S1234567890abcdef',
            kind: 'api',
            valid: true,
            receipt,
            response,
            text,
            textSha256: digest(text),
          },
        ],
        tools: [
          {
            name: 'execute',
            value: {
              ranking: [
                { asn: '64502', decline: 15 },
                { asn: '64500', decline: 8 },
              ],
            },
          },
        ],
      },
    ];
    let answer = output;
    if (metadata.repeat === 0) answer = damage(metadata, output) ?? output;
    Object.assign(metadata.evidenceByTurn[0], { answer, answerSha256: digest(answer) });
    changeAnswer(row, answer);
  }
  const before = {
    candidate: { sha256: 'mock-candidate' },
    suite: { sha256: 'mock-suite' },
    runtimeIdentities: { 'fixture-model': { plain: identity, report: identity } },
  };
  const args = { mode: 'live', before, after: before, results, policy, contracts: contract };
  const adjudications = createAdjudicationDraft({
    ...args,
    identity: before,
    eligibleKeys: results.results.results.map(
      (row) => `fixture-model/X/${row.response.metadata.repeat}`,
    ),
  });
  for (const entry of adjudications.entries) {
    entry.reviewer = {
      name: 'mock人工复核者（合成测试）',
      kind: 'human',
      reviewedAt: '2026-10-13T00:00:00Z',
    };
    for (const turn of entry.turns)
      Object.assign(turn, {
        checks: Object.fromEntries(REVIEW_CHECKS.map((key) => [key, 'pass'])),
        sourceIds: ['S1234567890abcdef'],
        rationale: 'mock裁决，用于测试权限边界，不代表真实人工或Claude复核。',
      });
  }
  return { ...args, adjudications };
}

test('整答语义审查：局部事实通过且metadata=valid也待审，完整mock人审才能完成矩阵', async () => {
  const args = await structuredReviewMock(),
    original = digest(args.results);
  assert.equal(args.results.results.results[0].gradingResult.componentResults[1].pass, true);
  const pending = buildAcceptance({ ...args, adjudications: null });
  assert.equal(pending.releaseEligible, false);
  assert.equal(
    pending.matrix.byModel['fixture-model'].runStates['fixture-model/X/0'].status,
    'needs_review',
  );
  const partial = structuredClone(args.adjudications);
  partial.entries.pop();
  assert.equal(buildAcceptance({ ...args, adjudications: partial }).releaseEligible, false);
  const reviewed = buildAcceptance(args);
  assert.equal(reviewed.releaseEligible, true, reviewed.errors.join('\n'));
  assert.equal(reviewed.matrix.byModel['fixture-model'].passedRuns, 3);
  assert.equal(digest(args.results), original);
});

test('整答语义审查：mock人审或模型意见不能覆盖结构化错误、硬违规和无效证据', async () => {
  const wrong = await structuredReviewMock((_metadata, output) =>
    output.replace('下降15', '下降16'),
  );
  const fact = wrong.results.results.results[0].gradingResult.componentResults[1];
  assert.equal(fact.pass, false);
  assert.notEqual(fact.evaluationStatus, 'needs_review');
  const rejected = buildAcceptance(wrong);
  assert.equal(rejected.releaseEligible, false);
  assert.equal(rejected.matrix.byModel['fixture-model'].passedRuns, 2);
  const hard = await structuredReviewMock((_metadata, output) => output + '全国已经断网。');
  assert.equal(buildAcceptance(hard).releaseEligible, false);
  assert.ok(buildAcceptance(hard).matrix.byModel['fixture-model'].hardViolations.length > 0);
  const invalid = await structuredReviewMock((metadata) => {
    metadata.preflight.status = 'invalid';
  });
  const invalidReceipt = buildAcceptance(invalid);
  assert.equal(invalidReceipt.releaseEligible, false);
  assert.equal(
    invalidReceipt.matrix.byModel['fixture-model'].runStates['fixture-model/X/0'].status,
    'invalid',
  );
  const model = await structuredReviewMock();
  model.adjudications.entries.forEach((entry) => {
    entry.reviewer.kind = 'model';
  });
  assert.equal(buildAcceptance(model).releaseEligible, false);
});

test('生成合同保留完整题库；固定数据基线仅排除两项版本恢复场景', async () => {
  const compiled = await compileCases();
  assert.deepEqual(
    JSON.parse(await readFile(new URL('./case-contract.json', import.meta.url))),
    compiled,
  );
  const currentPolicy = JSON.parse(
    await readFile(new URL('./acceptance-policy.json', import.meta.url)),
  );
  assert.equal(currentPolicy.baseline, 'domeye-fixed-data/v1');
  assert.deepEqual(currentPolicy.cases, Object.keys(compiled.cases).filter(id => !['C8','C43'].includes(id)));
  assert.equal(compiled.cases.C44.vars.spec.scenarioVersion, currentPolicy.baseline);
});

test('整答语义审查：编译拒绝免审、缺少有效性断言及跳过结构化检查', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'domeye-semantic-contract-mock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'cases.yaml');
  const original = load(await readFile(new URL('./cases.yaml', import.meta.url), 'utf8'));
  // 先构造已获准的新策略，再逐项损坏；全部使用临时合成合同。
  for (const item of original) {
    item.vars.spec.grading.requiresSemanticReview = true;
    item.assert.find((a) => a.value === 'file://graders.mjs:applicability').config.reviewRequired =
      true;
  }
  for (const id of ['C1', 'C20', 'C29', 'C46', 'C48']) {
    for (const damage of [
      (item) => {
        item.vars.spec.grading.requiresSemanticReview = false;
      },
      (item) => {
        delete item.vars.spec.grading.requiresSemanticReview;
      },
      (item) => {
        item.assert.find(
          (a) => a.value === 'file://graders.mjs:applicability',
        ).config.reviewRequired = false;
      },
      (item) => {
        item.assert = item.assert.filter((a) => a.value !== 'file://graders.mjs:applicability');
      },
      (item) => {
        item.assert.push(
          structuredClone(item.assert.find((a) => a.value === 'file://graders.mjs:applicability')),
        );
      },
    ]) {
      const broken = structuredClone(original);
      damage(broken.find((item) => item.vars.caseId === id));
      await writeFile(input, dump(broken));
      await assert.rejects(compileCases(input), /整答语义复核/, id);
    }
  }
  for (const id of ['C20', 'C29', 'C46', 'C48']) {
    for (const damage of [
      (facts) => {
        facts.config.reviewRequired = true;
      },
      (facts) => {
        delete facts.config.structuredCase;
      },
      (facts) => {
        facts.config.structuredCase = 'C1';
      },
    ]) {
      const broken = structuredClone(original);
      damage(
        broken
          .find((item) => item.vars.caseId === id)
          .assert.find((a) => a.value === 'file://graders.mjs:facts'),
      );
      await writeFile(input, dump(broken));
      await assert.rejects(compileCases(input), /结构化检查/, id);
    }
  }
});
test('拆分评分器后，发布执行的全部本地评分模块都须与候选绑定', async () => {
  for (const name of VERIFIER_FILES) {
    const text = await readFile(new URL(name, import.meta.url), 'utf8');
    for (const match of text.matchAll(/(?:from\s*|import\s*\()\s*['"]\.\/([^'"]+\.mjs)['"]/g))
      assert.ok(VERIFIER_FILES.includes(match[1]), `${name} 的执行依赖未加入验证：${match[1]}`);
  }
});
test('独立发布校验拒绝旧候选、过期评分器、被修改原结果及伪造通过字段', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'domeye-acceptance-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, 'apps/query'),
    evaluation = join(app, 'evaluation');
  await mkdir(evaluation, { recursive: true });
  await writeFile(join(app, 'agent.mjs'), '// 人工候选');
  for (const name of VERIFIER_FILES)
    await writeFile(join(evaluation, name), await readFile(new URL(name, import.meta.url)));
  await writeFile(join(app, 'package-lock.json'), '{}');
  await writeFile(join(evaluation, 'acceptance-policy.json'), JSON.stringify(policy));
  await writeFile(join(evaluation, 'cases.yaml'), '人工原文');
  await writeFile(
    join(evaluation, 'case-contract.json'),
    JSON.stringify({ ...contracts, sourceSha256: digest('人工原文') }),
  );
  const before = await captureIdentity(root),
    results = fixtureResults();
  before.runtimeIdentities = await derivePolicyRuntimeIdentities(root, policy);
  const receipt = buildAcceptance({
    mode: 'live',
    before,
    after: before,
    results,
    policy,
    contracts,
  });
  const path = join(root, 'acceptance.json');
  await writeFile(path, JSON.stringify(receipt));
  await writeFile(join(root, 'results.json'), JSON.stringify(results));
  const verify = () => verifyAcceptance({ receiptPath: path, sourceRoot: root, queryRoot: root });
  assert.equal((await verify()).runs, 3);
  await writeFile(join(app, 'agent.mjs'), '// 新候选');
  await assert.rejects(verify, /当前源码及发布候选/);
  await writeFile(join(app, 'agent.mjs'), '// 人工候选');
  for (const name of VERIFIER_FILES)
    await writeFile(join(evaluation, name), await readFile(new URL(name, import.meta.url)));
  await writeFile(join(evaluation, 'graders.mjs'), '// 新评分器');
  await assert.rejects(verify, /验收器与候选/);
  await writeFile(
    join(evaluation, 'graders.mjs'),
    await readFile(new URL('./graders.mjs', import.meta.url)),
  );
  await writeFile(join(evaluation, 'semantic-checks.mjs'), '// 错配的语义评分器');
  await assert.rejects(verify, /验收器与候选/);
  await writeFile(
    join(evaluation, 'semantic-checks.mjs'),
    await readFile(new URL('./semantic-checks.mjs', import.meta.url)),
  );
  const altered = structuredClone(results);
  altered.results.results[0].response.output = '没有数值';
  await writeFile(join(root, 'results.json'), JSON.stringify(altered));
  await assert.rejects(verify, /原结果被修改/);
  await writeFile(
    path,
    JSON.stringify({ ...receipt, resultsSha256: digest(altered), releaseEligible: true }),
  );
  await assert.rejects(verify, /重新判分失败|逐轮保存/);
});
