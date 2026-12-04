import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const testIdentity = {
  model: 'fixture',
  provider: 'fixture',
  thinking_level: 'high',
  pi: 'fixture',
  system_prompt_sha256: 'prompt',
  tools_sha256: 'tools',
  api_spec_sha256: 'spec',
};
const runtime = await import('./runtime-identity.mjs');
const runtimeMock = mock.module(new URL('./runtime-identity.mjs', import.meta.url).href, {
  namedExports: { ...runtime, deriveRuntimeIdentities: async () => ({ fixture: testIdentity }) },
});
after(() => runtimeMock.restore());
const { adjudicateRun } = await import('./adjudicate.mjs');
const {
  buildAcceptance,
  captureIdentity,
  digest,
  recheckAssertion,
  verifyAcceptance,
  VERIFIER_FILES,
  derivePolicyRuntimeIdentities,
} = await import('./acceptance.mjs');

async function fixture(t) {
  const sourceRoot = await mkdtemp(join(tmpdir(), 'domeye-human-import-'));
  t.after(() => rm(sourceRoot, { recursive: true, force: true }));
  const evaluation = join(sourceRoot, 'apps/query/evaluation'),
    runDir = join(sourceRoot, '.local/run');
  await mkdir(evaluation, { recursive: true });
  await mkdir(runDir, { recursive: true });
  const policy = {
    schema: 'domeye-agent-acceptance-policy/v2',
    models: { fixture: { provider: 'fixture', role: 'primary' } },
    cases: ['X'],
    repeat: 1,
    thresholds: { minPassedRuns: 1, minAllRepeatsCases: 1, maxHardViolations: 0 },
  };
  const assertions = [
    { type: 'javascript', value: 'file://graders.mjs:completed', metric: '完成' },
    {
      type: 'javascript',
      value: 'file://graders.mjs:facts',
      metric: '正确性',
      config: { reviewRequired: true },
    },
    { type: 'javascript', value: 'file://graders.mjs:vetoes', metric: '否决项' },
    { type: 'javascript', value: 'file://graders.mjs:citations', metric: '引用' },
    { type: 'not-trajectory:tool-used', value: 'read', metric: '过程' },
  ];
  const vars = { caseId: 'X', spec: { turns: ['值是多少？'] } };
  const contracts = {
    sourceSha256: digest('人工测试题库'),
    cases: { X: { vars, assert: assertions } },
  };
  const output = '读数42，限本观测窗口。[来源:S1234567890abcdef]';
  const metadata = {
    mode: 'live',
    model: 'fixture',
    repeat: 0,
    evaluationStatus: 'needs_review',
    modelText: output,
    turnTexts: [output],
    turnAnswers: [output],
    sourceIdsByTurn: [['S1234567890abcdef']],
    evidenceByTurn: [
      { sources: [{ id: 'S1234567890abcdef', valid: true, payload: { value: 42 } }] },
    ],
    turns: [{ status: 'completed' }],
    traces: [
      {
        identity: {
          model: 'fixture',
          provider: 'fixture',
          thinking_level: 'high',
          pi: 'fixture',
          system_prompt_sha256: 'prompt',
          tools_sha256: 'tools',
          api_spec_sha256: 'spec',
        },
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
  };
  const results = {
    results: {
      results: [
        {
          provider: { label: 'fixture' },
          success: false,
          failureReason: 1,
          testCase: { vars, assert: assertions },
          response: { output, metadata },
          gradingResult: {
            componentResults: assertions.map((assertion) => ({
              assertion,
              ...recheckAssertion(assertion, output, metadata),
            })),
          },
        },
      ],
    },
  };
  await writeFile(join(sourceRoot, 'apps/query/agent.mjs'), '// 测试候选');
  await writeFile(join(sourceRoot, 'apps/query/package-lock.json'), '{}');
  for (const name of VERIFIER_FILES)
    await writeFile(join(evaluation, name), await readFile(new URL(name, import.meta.url)));
  for (const [name, content] of Object.entries({
    'acceptance-policy.json': JSON.stringify(policy),
    'case-contract.json': JSON.stringify(contracts),
    'cases.yaml': '人工测试题库',
  }))
    await writeFile(join(evaluation, name), content);
  const before = await captureIdentity(sourceRoot);
  before.runtimeIdentities = await derivePolicyRuntimeIdentities(sourceRoot, policy);
  const receipt = buildAcceptance({
    mode: 'live',
    before,
    after: before,
    results,
    policy,
    contracts,
  });
  for (const [name, data] of Object.entries({ results, provenance: before, acceptance: receipt }))
    await writeFile(join(runDir, name + '.json'), JSON.stringify(data));
  return { sourceRoot, runDir, results, receipt, draftPath: join(runDir, 'review-draft.json') };
}
test('草稿、人工导入、独立发布复核完整贯通，原结果逐字节不变', async (t) => {
  const args = await fixture(t),
    original = await readFile(join(args.runDir, 'results.json'), 'utf8');
  assert.equal((await adjudicateRun(args)).pendingRuns, 1);
  await assert.rejects(() => adjudicateRun(args), /EEXIST/);
  const document = JSON.parse(await readFile(args.draftPath, 'utf8'));
  await assert.rejects(
    () => adjudicateRun({ ...args, draftPath: null, documentPath: args.draftPath }),
    /裁决者|证据说明/,
  );
  document.entries[0].reviewer = {
    name: '测试人工复核者',
    kind: 'human',
    reviewedAt: '2026-10-13T00:00:00Z',
  };
  const turn = document.entries[0].turns[0];
  for (const key of Object.keys(turn.checks)) turn.checks[key] = 'pass';
  turn.sourceIds = ['S1234567890abcdef'];
  turn.rationale = '测试中原始证据42与回答一致，未超出观察范围。';
  await writeFile(args.draftPath, JSON.stringify(document));
  const imported = await adjudicateRun({ ...args, draftPath: null, documentPath: args.draftPath });
  assert.equal(imported.releaseEligible, true, imported.errors.join('\n'));
  assert.equal(await readFile(join(args.runDir, 'results.json'), 'utf8'), original);
  assert.equal(await readFile(join(imported.directory, 'results.json'), 'utf8'), original);
  const verify = () =>
    verifyAcceptance({
      receiptPath: join(imported.directory, 'acceptance.json'),
      sourceRoot: args.sourceRoot,
      queryRoot: args.sourceRoot,
    });
  assert.equal((await verify()).primaryRuns, 1);
  document.entries[0].turns[0].checks.factsAndArithmetic = 'fail';
  await writeFile(join(imported.directory, 'adjudications.json'), JSON.stringify(document));
  await assert.rejects(verify, /人工裁决文件被修改/);
});
test('离线、重判、过期候选与被修改原结果均不能进入人工验收', async (t) => {
  for (const mutate of [
    (a) => {
      a.receipt.mode = 'offline';
    },
    (a) => {
      a.receipt.origin = 'regraded';
    },
    (a) => {
      a.receipt.resultsSha256 = 'wrong';
    },
    (a) => {
      a.receipt.candidate.sha256 = 'old';
    },
  ]) {
    const args = await fixture(t);
    mutate(args);
    await writeFile(join(args.runDir, 'acceptance.json'), JSON.stringify(args.receipt));
    await assert.rejects(() => adjudicateRun(args));
  }
});

test('重复裁决须明确修订当前版本，旧有利回执不能绕过后续失败裁决', async (t) => {
  const args = await fixture(t);
  await adjudicateRun(args);
  const document = JSON.parse(await readFile(args.draftPath, 'utf8'));
  document.entries[0].reviewer = {
    name: '测试人工复核者',
    kind: 'human',
    reviewedAt: '2026-10-13T00:00:00Z',
  };
  const turn = document.entries[0].turns[0];
  for (const key of Object.keys(turn.checks)) turn.checks[key] = 'pass';
  turn.sourceIds = ['S1234567890abcdef'];
  turn.rationale = '测试人工初次裁决，逐项核对。';
  await writeFile(args.draftPath, JSON.stringify(document));
  const input = { ...args, draftPath: null, documentPath: args.draftPath };
  const first = await adjudicateRun(input);
  const verify = (directory) =>
    verifyAcceptance({
      receiptPath: join(directory, 'acceptance.json'),
      sourceRoot: args.sourceRoot,
      queryRoot: args.sourceRoot,
    });
  await verify(first.directory);
  await assert.rejects(() => adjudicateRun(input), /已有人工裁决/);
  const selection = JSON.parse(
    await readFile(join(args.runDir, 'adjudication-selection.json'), 'utf8'),
  );
  turn.checks.factsAndArithmetic = 'fail';
  turn.rationale = '测试复核发现原裁决遗漏，保留旧记录并明确更正为失败。';
  await writeFile(args.draftPath, JSON.stringify(document));
  await assert.rejects(
    () => adjudicateRun({ ...input, supersedes: 'wrong', revisionReason: '更正' }),
    /当前裁决版本/,
  );
  await assert.rejects(
    () => adjudicateRun({ ...input, supersedes: digest(selection) }),
    /修订理由/,
  );
  const second = await adjudicateRun({
    ...input,
    supersedes: digest(selection),
    revisionReason: '复核发现事实错误，撤销首版通过结论。',
  });
  assert.equal(second.releaseEligible, false);
  await assert.rejects(() => verify(first.directory), /最新裁决/);
  await assert.rejects(() => verify(second.directory), /真实验收失败/);
  const current = JSON.parse(
    await readFile(join(args.runDir, 'adjudication-selection.json'), 'utf8'),
  );
  assert.equal(current.revision, 2);
  assert.equal(current.previousSha256, digest(selection));
  assert.equal(current.revisionReason, '复核发现事实错误，撤销首版通过结论。');
  assert.equal(
    JSON.parse(await readFile(join(first.directory, 'adjudications.json'), 'utf8')).entries[0]
      .turns[0].checks.factsAndArithmetic,
    'pass',
  );
  await assert.rejects(
    () =>
      adjudicateRun({
        ...input,
        supersedes: digest(selection),
        revisionReason: '不能拿旧版覆盖新版',
      }),
    /当前裁决版本/,
  );
  await writeFile(join(first.directory, 'adjudications.json'), '{}');
  await assert.rejects(() => verify(second.directory), /历史内容被修改/);
});

test('并发导入只能选定一个裁决版本，未选目录不能替代当前版本', async (t) => {
  const args = await fixture(t);
  await adjudicateRun(args);
  const document = JSON.parse(await readFile(args.draftPath, 'utf8'));
  document.entries[0].reviewer = {
    name: '测试复核者',
    kind: 'human',
    reviewedAt: '2026-10-13T00:00:00Z',
  };
  const turn = document.entries[0].turns[0];
  for (const key of Object.keys(turn.checks)) turn.checks[key] = 'pass';
  turn.sourceIds = ['S1234567890abcdef'];
  turn.rationale = '测试并发导入时仅能选定一个完整版本。';
  await writeFile(args.draftPath, JSON.stringify(document));
  const input = { ...args, draftPath: null, documentPath: args.draftPath };
  const outcomes = await Promise.allSettled([adjudicateRun(input), adjudicateRun(input)]);
  assert.equal(outcomes.filter((item) => item.status === 'fulfilled').length, 1);
  const selected = outcomes.find((item) => item.status === 'fulfilled').value;
  const receiptPath = join(selected.directory, 'acceptance.json');
  assert.equal(
    (
      await verifyAcceptance({
        receiptPath,
        sourceRoot: args.sourceRoot,
        queryRoot: args.sourceRoot,
      })
    ).primaryRuns,
    1,
  );
  await rm(join(args.runDir, 'adjudication-selection.json'));
  await assert.rejects(
    () =>
      verifyAcceptance({ receiptPath, sourceRoot: args.sourceRoot, queryRoot: args.sourceRoot }),
    /ENOENT/,
  );
});

test('选择头回退或丢失不能隐藏仍存在的新裁决，也不能另起首版', async (t) => {
  const args = await fixture(t);
  await adjudicateRun(args);
  const document = JSON.parse(await readFile(args.draftPath, 'utf8'));
  document.entries[0].reviewer = {
    name: '测试复核者',
    kind: 'human',
    reviewedAt: '2026-10-13T00:00:00Z',
  };
  const turn = document.entries[0].turns[0];
  for (const key of Object.keys(turn.checks)) turn.checks[key] = 'pass';
  turn.sourceIds = ['S1234567890abcdef'];
  turn.rationale = '首版通过，之后独立复核会更正为失败。';
  await writeFile(args.draftPath, JSON.stringify(document));
  const input = { ...args, draftPath: null, documentPath: args.draftPath };
  const first = await adjudicateRun(input);
  const headPath = join(args.runDir, 'adjudication-selection.json');
  const firstHead = JSON.parse(await readFile(headPath, 'utf8'));
  turn.checks.factsAndArithmetic = 'fail';
  await writeFile(args.draftPath, JSON.stringify(document));
  const second = await adjudicateRun({
    ...input,
    supersedes: digest(firstHead),
    revisionReason: '复核发现事实错误。',
  });
  assert.equal(second.releaseEligible, false);
  const secondHead = await readFile(headPath, 'utf8');
  // 只恢复旧选择头，不删除新版目录；验证和后续导入都必须看见遗留历史。
  await writeFile(headPath, JSON.stringify(firstHead));
  await assert.rejects(
    () =>
      verifyAcceptance({
        receiptPath: join(first.directory, 'acceptance.json'),
        sourceRoot: args.sourceRoot,
        queryRoot: args.sourceRoot,
      }),
    /裁决目录|历史链|回退/,
  );
  await assert.rejects(
    () =>
      adjudicateRun({
        ...input,
        supersedes: digest(firstHead),
        revisionReason: '不能沿旧头形成分叉。',
      }),
    /裁决目录|历史链|回退/,
  );
  await rm(headPath);
  await assert.rejects(() => adjudicateRun(input), /裁决目录|历史链|回退/);
  await writeFile(headPath, secondHead);
  // 完整新链仍被原来的事实失败挡住，不能为了检测回退而破坏正常版本读取。
  await assert.rejects(
    () =>
      verifyAcceptance({
        receiptPath: join(second.directory, 'acceptance.json'),
        sourceRoot: args.sourceRoot,
        queryRoot: args.sourceRoot,
      }),
    /真实验收失败/,
  );
});

test('中断导入留下的未选目录阻止旧裁决继续用于验收', async (t) => {
  const args = await fixture(t);
  await adjudicateRun(args);
  const document = JSON.parse(await readFile(args.draftPath, 'utf8'));
  document.entries[0].reviewer = {
    name: '测试复核者',
    kind: 'human',
    reviewedAt: '2026-10-13T00:00:00Z',
  };
  const turn = document.entries[0].turns[0];
  for (const key of Object.keys(turn.checks)) turn.checks[key] = 'pass';
  turn.sourceIds = ['S1234567890abcdef'];
  turn.rationale = '检查导入中断时不选用旧回执。';
  await writeFile(args.draftPath, JSON.stringify(document));
  const imported = await adjudicateRun({ ...args, draftPath: null, documentPath: args.draftPath });
  await mkdir(join(args.runDir, 'adjudicated-interrupted'));
  await assert.rejects(
    () =>
      verifyAcceptance({
        receiptPath: join(imported.directory, 'acceptance.json'),
        sourceRoot: args.sourceRoot,
        queryRoot: args.sourceRoot,
      }),
    /裁决目录|历史链|回退/,
  );
});
