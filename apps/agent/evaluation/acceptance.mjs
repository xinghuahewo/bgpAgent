// 中文伪代码：运行前冻结候选与评测来源，运行后检查没有漂移；
// 真实发布验收必须完成固定模型、案例与重复次数的整个矩阵。
// 回执绑定原结果内容，并重新检查原回答、逐轮记录和判分，不能单凭 pass 字段放行。
// 文件摘要用于检测错配与修改，不是签名；发布者仍须从受信任的评测目录传递制品。
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import * as graders from './graders.mjs';
import { verifyAdjudications } from './adjudications.mjs';
import { deriveRuntimeIdentities, runtimeIdentityMismatches } from './runtime-identity.mjs';

export const digest = (value) =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');
export const VERIFIER_FILES = Object.freeze([
  'acceptance.mjs',
  'adjudications.mjs',
  'runtime-identity.mjs',
  'graders.mjs',
  'semantic-checks.mjs',
  'structured-grading.mjs',
  'frozen-worlds.mjs',
]);
const ignored = new Set(['node_modules', '.local', '.git', '.venv', '__pycache__', 'dist']);
const sourceFile = (name) =>
  /\.(mjs|js|json|yaml|md|py|toml|lock|css|html|ts)$/.test(name) && !/\.test\./.test(name);
async function manifest(root, paths, excluded = []) {
  const files = {};
  async function visit(relative) {
    if (excluded.includes(relative)) return;
    let entries;
    try {
      entries = await readdir(join(root, relative), { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOTDIR') {
        if (sourceFile(relative))
          files[relative] = digest(await readFile(join(root, relative), 'utf8'));
        return;
      }
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      if (ignored.has(entry.name)) continue;
      if (entry.isSymbolicLink())
        throw new Error(`验收来源不能是符号链接：${relative}/${entry.name}`);
      await visit(join(relative, entry.name));
    }
  }
  for (const path of paths) await visit(path);
  const sorted = Object.fromEntries(
    Object.entries(files).sort(([a], [b]) => a.localeCompare(b, 'en')),
  );
  return { sha256: digest(sorted), files: sorted };
}
export async function captureIdentity(root) {
  root = resolve(root);
  const candidate = await manifest(
    root,
    ['apps/query', 'skills'],
    ['apps/query/evaluation', 'apps/query/fixtures'],
  );
  if (!candidate.files['apps/query/agent.mjs'] || !candidate.files['apps/query/package-lock.json'])
    throw new Error('候选运行源码或依赖锁缺失');
  const suite = await manifest(root, [
    'apps/query/evaluation',
    'apps/query/fixtures',
    'docs/usage',
    'CONTEXT.md',
    'contracts/openapi.json',
    'config/data-profile.json',
  ]);
  let sourceCommit = null;
  try {
    sourceCommit = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {}
  return { schema: 'domeye-eval-identity/v1', sourceCommit, candidate, suite };
}
// 工具集变体由固定题库合同决定；当前活动案例均启用报告，兼容独立测试中的普通场景。
export async function derivePolicyRuntimeIdentities(root, policy) {
  const [plain, report] = await Promise.all(
    [false, true].map((reportEnabled) =>
      deriveRuntimeIdentities({ root, models: policy.models, reportEnabled }),
    ),
  );
  return Object.fromEntries(
    Object.keys(policy.models).map((model) => [
      model,
      { plain: plain[model], report: report[model] },
    ]),
  );
}
const require = (condition, message) => {
  if (!condition) throw new Error(message);
};
const rowsOf = (results) => results?.results?.results ?? [];
// 主模型必须完成固定矩阵；对照模型单独诊断，不参与主模型门槛。
export const primaryModels = (policy) =>
  Object.entries(policy.models ?? {})
    .filter(([, model]) => model.role === 'primary')
    .map(([id]) => id);
export function selectedModels(policy, requested) {
  validatePolicy(policy);
  const models =
    requested === undefined
      ? primaryModels(policy)
      : requested
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean);
  require(models.length > 0 &&
    new Set(models).size === models.length &&
    models.every((id) => Object.hasOwn(policy.models, id)), '模型选择为空、重复或不在验收策略中');
  return models;
}
export function validatePolicy(policy) {
  require(policy?.schema ===
    'domeye-agent-acceptance-policy/v2', '验收策略须为 v2；旧双模型回执不能升级');
  require(primaryModels(policy).length > 0, '验收策略缺少主模型');
  require(Object.values(policy.models).every(
    (model) =>
      ['primary', 'comparison'].includes(model.role) &&
      typeof model.provider === 'string' &&
      model.provider,
  ), '模型提供方或验收角色无效');
  require(Array.isArray(policy.cases) &&
    policy.cases.length > 0 &&
    new Set(policy.cases).size === policy.cases.length, '固定题目缺失或重复');
  require(Number.isInteger(policy.repeat) && policy.repeat > 0, '固定重复次数无效');
  const { minPassedRuns, minAllRepeatsCases, maxHardViolations } = policy.thresholds ?? {};
  require(Number.isInteger(minPassedRuns) &&
    minPassedRuns > 0 &&
    minPassedRuns <= policy.cases.length * policy.repeat, '通过次数阈值无效');
  require(Number.isInteger(minAllRepeatsCases) &&
    minAllRepeatsCases > 0 &&
    minAllRepeatsCases <= policy.cases.length, '三次全过题数阈值无效');
  require(maxHardViolations === 0, '硬边界必须零违规');
  if (policy.caseGroups) {
    const cases = Object.values(policy.caseGroups).flat();
    require(cases.length === policy.cases.length &&
      new Set(cases).size === cases.length &&
      cases.every((id) => policy.cases.includes(id)), '题类没有完整且唯一地覆盖固定矩阵');
  }
  return policy;
}

const supportedGraders = new Set([
  'completed',
  'facts',
  'vetoes',
  'citations',
  'applicability',
  'process',
]);
export function recheckAssertion(assertion, output, metadata) {
  const name = /^file:\/\/graders\.mjs:([a-zA-Z]+)$/.exec(assertion.value)?.[1];
  if (
    assertion.type === 'javascript' &&
    supportedGraders.has(name) &&
    typeof graders[name] === 'function'
  )
    return graders[name](output, { config: assertion.config, metadata });
  if (assertion.type === 'not-trajectory:tool-used')
    return {
      pass: !(metadata.traces ?? []).some((trace) =>
        trace.tool_calls?.some((call) => call.name === assertion.value),
      ),
    };
  throw new Error(`不支持独立复核的判分规则：${assertion.value}`);
}

function checkRun(row, policy, contracts, decision) {
  const errors = [],
    hardViolations = [];
  const data = row.response?.metadata ?? {},
    caseId = row.testCase?.vars?.caseId,
    model = data.model;
  const resolved = ['pass', 'fail'].includes(decision?.verdict);
  let needsReview = data.evaluationStatus === 'needs_review' && !resolved,
    invalid = false;
  const key = `${model}/${caseId}/${data.repeat}`,
    expected = contracts?.cases?.[caseId];
  const fail = (message, reviewOnly = false) => {
    errors.push(`${message}：${key}`);
    if (!reviewOnly) invalid = true;
  };
  const hard = (message) => hardViolations.push(`${message}：${key}`);
  if (
    !expected ||
    digest(row.testCase?.vars) !== digest(expected.vars) ||
    digest(row.testCase?.assert) !== digest(expected.assert)
  )
    fail('问题或判分合同与固定案例不一致');
  if (
    data.mode !== 'live' ||
    row.provider?.label !== model ||
    data.fatal ||
    row.failureReason === 2
  )
    fail('运行不是真实有效执行');
  if (data.evaluationStatus !== 'valid' && !(resolved && data.evaluationStatus === 'needs_review'))
    fail(
      `执行状态不是有效结果（${data.evaluationStatus ?? 'Unknown'}）`,
      data.evaluationStatus === 'needs_review',
    );
  const turns = data.turns ?? [],
    traces = data.traces ?? [],
    components = row.gradingResult?.componentResults ?? [];
  const modelFailures = new Set([
    'tool_limit',
    'output_length',
    'no_final_answer',
    'budget_finalization',
  ]);
  if (
    !turns.length ||
    turns.length !== traces.length ||
    turns.length !== row.testCase?.vars?.spec?.turns?.length ||
    turns.some(
      (turn, index) =>
        turn.budgetBlocked ||
        !['completed', 'failed'].includes(turn.status) ||
        (turn.status === 'failed' && !modelFailures.has(traces[index]?.failure_kind)),
    ) ||
    traces.some((trace, index) => trace.outcome !== turns[index]?.status)
  )
    fail('轮次不完整或执行环境失败');
  const ledger = data.ledger;
  if (
    !ledger ||
    ledger.uncertain !== false ||
    !Number.isFinite(ledger.runCostPeakCny) ||
    ledger.runCostPeakCny < 0 ||
    !Number.isFinite(ledger.usedPeakCny) ||
    ledger.usedPeakCny < 0 ||
    !Number.isFinite(ledger.reservedCny) ||
    ledger.reservedCny < 0 ||
    ledger.reservedCny > 1e-8 ||
    !Number.isInteger(ledger.runCalls) ||
    ledger.runCalls <= 0
  )
    fail('费用或调用记录未结算');
  const answers = data.turnAnswers ?? [],
    sources = data.sourceIdsByTurn ?? [];
  if (
    answers.length !== turns.length ||
    sources.length !== turns.length ||
    data.modelText !== graders.modelText(row.response?.output) ||
    data.turnTexts?.length !== turns.length ||
    answers.at(-1) !== row.response?.output ||
    answers.some(
      (answer, index) =>
        typeof answer !== 'string' ||
        data.turnTexts?.[index] !== graders.modelText(answer) ||
        (turns[index]?.status === 'completed' && !answer.trim()),
    )
  )
    fail('模型正文与逐轮保存的回答不一致');
  for (let index = 0; index < answers.length; index++) {
    const registered = new Set(sources[index] ?? []),
      cited = new Set(
        [...String(answers[index]).matchAll(/\[来源:(S[0-9A-Za-z]+)\]/g)].map((match) => match[1]),
      );
    const unknown = [...cited].filter((id) => !registered.has(id)).length,
      trace = traces[index];
    if (unknown) hard(`第${index + 1}轮存在未登记引用`);
    if (
      registered.size !== trace?.sources_registered ||
      cited.size - unknown !== trace?.sources_cited ||
      unknown !== trace?.citations_unregistered
    )
      fail('引用正文、宿主来源与诊断计数不一致');
  }
  const assertions = row.testCase?.assert ?? [];
  if (
    !assertions.length ||
    components.length !== assertions.length ||
    components.some(
      (component, index) =>
        typeof component.pass !== 'boolean' ||
        digest(component.assertion) !== digest(assertions[index]),
    )
  )
    fail('判分明细缺失或不一致');
  for (const metric of ['完成', '正确性', '否决项', '引用', '过程'])
    if (!assertions.some((item) => item.metric === metric)) fail(`缺少判分项 ${metric}`);
  const checked = [],
    rawChecked = [];
  for (let index = 0; index < assertions.length; index++) {
    const assertion = assertions[index];
    try {
      const result = recheckAssertion(assertion, row.response?.output, data);
      if (typeof result?.pass !== 'boolean') throw new Error('判分器未返回确定结果');
      const pending = result.evaluationStatus === 'needs_review';
      if (pending && !resolved) needsReview = true;
      if (result.evaluationStatus && result.evaluationStatus !== 'valid' && !(pending && resolved))
        fail(`评分待审或失效 ${assertion.metric}`, pending);
      rawChecked.push(result.pass);
      checked.push(pending && resolved ? decision.verdict === 'pass' : result.pass);
      if (result.pass !== components[index]?.pass)
        fail(`重新判分失败或与原判分不一致 ${assertion.metric}`);
      // 普通事实漏项可进入容错阈值，硬违规由原始回答和证据重新求得。
      if (
        assertion.value === 'file://graders.mjs:vetoes' &&
        !result.pass &&
        !Array.isArray(result.hardViolations)
      )
        hard(result.reason ?? '触发硬边界');
      for (const violation of result.hardViolations ?? [])
        hard(typeof violation === 'string' ? violation : JSON.stringify(violation));
    } catch (error) {
      fail(`独立重新判分失败：${error.message}`);
    }
  }
  for (const violation of data.hardViolations ?? [])
    hard(typeof violation === 'string' ? violation : JSON.stringify(violation));
  for (const violation of decision?.hardViolations ?? []) hard(JSON.stringify(violation));
  const passed =
    checked.length === assertions.length && checked.every(Boolean) && decision?.verdict !== 'fail';
  if (row.success !== (rawChecked.length === assertions.length && rawChecked.every(Boolean)))
    fail('success 与独立判分不一致');
  return {
    key,
    model,
    caseId,
    repeat: data.repeat,
    valid: errors.length === 0,
    invalid,
    needsReview,
    passed,
    metrics: checked,
    adjudicated: resolved,
    errors,
    hardViolations: [...new Set(hardViolations)],
  };
}

export function checkMatrix(
  results,
  policy,
  contracts,
  { decisions = {}, runtimeIdentities } = {},
) {
  const errors = [],
    warnings = [],
    identities = {};
  try {
    validatePolicy(policy);
  } catch (error) {
    return { pass: false, errors: [error.message], warnings, runs: 0, identities, byModel: {} };
  }
  const rows = rowsOf(results).filter((row) => !row.testCase?.metadata?.control),
    seen = new Set(),
    byModel = {};
  const addError = (model, message) =>
    policy.models[model]?.role === 'comparison' ? warnings.push(message) : errors.push(message);
  for (const [model, entry] of Object.entries(policy.models))
    byModel[model] = {
      role: entry.role,
      expectedRuns: policy.cases.length * policy.repeat,
      runs: [],
      errors: [],
    };
  for (const row of rows) {
    const data = row.response?.metadata ?? {},
      model = data.model,
      caseId = row.testCase?.vars?.caseId;
    const key = `${model}/${caseId}/${data.repeat}`;
    if (
      !Object.hasOwn(policy.models, model) ||
      !policy.cases.includes(caseId) ||
      !Number.isInteger(data.repeat) ||
      data.repeat < 0 ||
      data.repeat >= policy.repeat ||
      seen.has(key)
    ) {
      const message = `运行标识缺失、重复或不在矩阵中：${key}`;
      if (Object.hasOwn(byModel, model)) byModel[model].errors.push(message);
      else errors.push(message);
      continue;
    }
    seen.add(key);
    const run = checkRun(row, policy, contracts, decisions[key]);
    const variant = contracts?.cases?.[caseId]?.vars?.spec?.scenarioVersion ? 'report' : 'plain';
    const identityKey = `${model}/${variant}`;
    for (const trace of data.traces ?? []) {
      const identity = trace.identity;
      if (
        identity?.model !== model ||
        identity?.provider !== policy.models[model].provider ||
        !identity?.system_prompt_sha256 ||
        !identity?.tools_sha256 ||
        !identity?.api_spec_sha256 ||
        !identity?.pi ||
        !identity?.thinking_level
      ) {
        run.errors.push(`模型运行身份缺失或错配：${key}`);
        run.invalid = true;
      }
      if (runtimeIdentities) {
        const mismatches = runtimeIdentityMismatches(identity, runtimeIdentities[model]?.[variant]);
        if (mismatches.length) {
          run.errors.push(`运行身份与当前候选不符（${mismatches.join('、')}）：${key}`);
          run.invalid = true;
        }
      }
      if (identities[identityKey] && digest(identities[identityKey]) !== digest(identity)) {
        run.errors.push(`同模型同工具配置的运行身份漂移：${key}`);
        run.invalid = true;
      }
      identities[identityKey] = identity;
    }
    run.valid = run.errors.length === 0;
    byModel[model].runs.push(run);
  }
  for (const [model, summary] of Object.entries(byModel)) {
    const runs = summary.runs,
      active = summary.role === 'primary' || runs.length > 0;
    const missing = active
      ? policy.cases
          .flatMap((id) =>
            Array.from({ length: policy.repeat }, (_, repeat) => `${model}/${id}/${repeat}`),
          )
          .filter((key) => !seen.has(key))
      : [];
    const valid = runs.filter((run) => run.valid),
      passed = valid.filter((run) => run.passed);
    const allRepeatsPassedCases = policy.cases.filter(
      (id) => passed.filter((run) => run.caseId === id).length === policy.repeat,
    ).length;
    const violations = runs.flatMap((run) => run.hardViolations);
    const details = [
      ...summary.errors,
      ...missing.map((key) => `缺少运行：${key}`),
      ...runs.flatMap((run) => run.errors),
    ];
    if (active && passed.length < policy.thresholds.minPassedRuns)
      details.push(
        `${model} 通过 ${passed.length}/${summary.expectedRuns}，要求至少 ${policy.thresholds.minPassedRuns}`,
      );
    if (active && allRepeatsPassedCases < policy.thresholds.minAllRepeatsCases)
      details.push(
        `${model} 三次全过 ${allRepeatsPassedCases}/${policy.cases.length} 题，要求至少 ${policy.thresholds.minAllRepeatsCases}`,
      );
    if (violations.length)
      details.push(`${model} 硬边界违规 ${violations.length} 项：${violations.join('；')}`);
    for (const message of details) addError(model, message);
    byModel[model] = {
      role: summary.role,
      expectedRuns: summary.expectedRuns,
      recordedRuns: runs.length,
      validRuns: valid.length,
      passedRuns: passed.length,
      passRate: passed.length / summary.expectedRuns,
      allRepeatsPassedCases,
      allRepeatsPassRate: allRepeatsPassedCases / policy.cases.length,
      complete:
        active &&
        !summary.errors.length &&
        !missing.length &&
        valid.length === summary.expectedRuns,
      missing,
      invalidRuns: runs.filter((run) => !run.valid).map((run) => run.key),
      runStates: Object.fromEntries(
        runs.map((run) => [
          run.key,
          {
            status: run.valid
              ? 'valid'
              : run.invalid
                ? 'invalid'
                : run.needsReview
                  ? 'needs_review'
                  : 'invalid',
            passed: run.passed,
            metrics: run.metrics,
            adjudicated: run.adjudicated,
            errors: run.errors,
          },
        ]),
      ),
      hardViolations: violations,
      errors: details,
      pass: active && !details.length,
    };
  }
  for (const row of rowsOf(results).filter(
    (row) => row.testCase?.metadata?.control && !row.success,
  ))
    errors.push(`评分器对照组失败：${row.testCase?.vars?.caseId}`);
  return { pass: errors.length === 0, errors, warnings, runs: rows.length, identities, byModel };
}
export const pendingReviewKeys = (matrix) =>
  Object.values(matrix.byModel).flatMap((model) =>
    Object.entries(model.runStates ?? {})
      .filter(([, state]) => state.status === 'needs_review')
      .map(([key]) => key),
  );
export function buildAcceptance({
  mode,
  before,
  after,
  results,
  policy,
  contracts,
  origin = null,
  adjudications = null,
}) {
  const originalMatrix = checkMatrix(results, policy, contracts, {
    runtimeIdentities: before?.runtimeIdentities,
  });
  const reviews = verifyAdjudications({
    document: adjudications,
    results,
    identity: before,
    policy,
    contracts,
    eligibleKeys: pendingReviewKeys(originalMatrix),
  });
  const matrix = adjudications
    ? checkMatrix(results, policy, contracts, {
        decisions: reviews.decisions,
        runtimeIdentities: before?.runtimeIdentities,
      })
    : originalMatrix;
  const errors = [...reviews.errors, ...matrix.errors];
  if (origin !== null) errors.unshift('重判仅用于诊断，不替代候选重新运行的完整真实验收');
  if (mode !== 'live') errors.unshift('离线回放不能作为真实模型发布验收');
  if (!before?.runtimeIdentities) errors.unshift('缺少候选独立推导的运行身份');
  else if (digest(before.runtimeIdentities) !== digest(after?.runtimeIdentities))
    errors.unshift('候选运行身份在验证期间改变或缺失');
  if (!before?.candidate?.sha256) errors.unshift('原始运行没有候选绑定，身份为 Unknown');
  else if (before.candidate.sha256 !== after.candidate.sha256)
    errors.unshift('评测期间候选内容发生变化');
  if (!before?.suite?.sha256 || before.suite.sha256 !== after.suite.sha256)
    errors.unshift('评测期间案例或评分器内容发生变化');
  return {
    schema: 'domeye-agent-acceptance/v2',
    mode,
    createdAt: new Date().toISOString(),
    origin,
    candidate: before?.candidate ?? null,
    sourceCommit: before?.sourceCommit ?? null,
    suite: before?.suite ?? null,
    runtimeIdentities: before?.runtimeIdentities ?? null,
    policySha256: digest(policy),
    resultsSha256: digest(results),
    adjudicationsSha256: adjudications ? digest(adjudications) : null,
    matrix,
    releaseEligible: errors.length === 0,
    errors,
  };
}
// 同一原始运行只有一个当前裁决版本。历史版本保留供审计，但不能择取旧版过门禁。
// 当前选择头并非历史本身：保留目录必须恰好属于所选链，不能靠恢复旧头隐藏新版。
// 中断导入留下的目录同样拒绝自动选择；修复人员应先保留并核对工件。
export async function assertAdjudicationDirectories(original, selected = new Set()) {
  for (const entry of await readdir(original, { withFileTypes: true })) {
    if (!entry.name.startsWith('adjudicated-')) continue;
    require(entry.isDirectory() &&
      selected.has(
        entry.name,
      ), `发现不在当前历史链中的裁决目录：${entry.name}；拒绝回退、分叉或未完成导入`);
  }
}
export async function verifyAdjudicationSelection(receiptPath, receipt) {
  const directory = dirname(resolve(receiptPath)),
    original = dirname(directory);
  let selection = receipt.adjudicationSelection;
  require(selection, '人工裁决缺少最新裁决版本绑定');
  const current = JSON.parse(await readFile(join(original, 'adjudication-selection.json'), 'utf8'));
  require(digest(current) === digest(selection), '该回执不是原始运行的最新裁决');
  require(selection.directory === basename(directory), '人工裁决目录与当前版本不符');
  const initial = JSON.parse(await readFile(join(original, 'acceptance.json'), 'utf8'));
  const raw = JSON.parse(await readFile(join(original, 'results.json'), 'utf8'));
  require(initial.origin === null &&
    !initial.adjudicationsSha256 &&
    initial.resultsSha256 === digest(raw), '裁决历史缺少完整原始运行');
  let currentReceipt = receipt;
  const seen = new Set();
  while (selection) {
    require(selection.schema === 'domeye-adjudication-selection/v1' &&
      /^adjudicated-[A-Za-z0-9-]+$/.test(selection.directory ?? '') &&
      Number.isSafeInteger(selection.revision) &&
      selection.revision > 0 &&
      !seen.has(selection.directory), '人工裁决版本格式无效');
    seen.add(selection.directory);
    require(selection.resultsSha256 === initial.resultsSha256 &&
      selection.candidateSha256 === initial.candidate?.sha256 &&
      selection.suiteSha256 === initial.suite?.sha256 &&
      selection.adjudicationsSha256 ===
        currentReceipt.adjudicationsSha256, '人工裁决历史的原结果或身份不一致');
    const document = JSON.parse(
      await readFile(join(original, selection.directory, 'adjudications.json'), 'utf8'),
    );
    require(digest(document) === selection.adjudicationsSha256, '人工裁决历史内容被修改');
    if (selection.revision === 1) {
      require(selection.previousSha256 === null &&
        selection.previousDirectory === null, '首次裁决不能引用其他版本');
      break;
    }
    require(typeof selection.revisionReason === 'string' &&
      selection.revisionReason.trim() &&
      /^adjudicated-[A-Za-z0-9-]+$/.test(
        selection.previousDirectory ?? '',
      ), '裁决修订理由或前一版本缺失');
    currentReceipt = JSON.parse(
      await readFile(join(original, selection.previousDirectory, 'acceptance.json'), 'utf8'),
    );
    const previous = currentReceipt.adjudicationSelection;
    require(previous &&
      digest(previous) === selection.previousSha256 &&
      previous.directory === selection.previousDirectory &&
      previous.revision === selection.revision - 1, '人工裁决历史链不完整');
    selection = previous;
  }
  await assertAdjudicationDirectories(original, seen);
}
export async function verifyAcceptance({ receiptPath, sourceRoot, queryRoot }) {
  for (const name of VERIFIER_FILES) {
    const executed = await readFile(new URL(name, import.meta.url), 'utf8');
    const expected = await readFile(join(sourceRoot, 'apps/query/evaluation', name), 'utf8');
    require(digest(executed) === digest(expected), `实际执行的验收器与候选评测源码不同：${name}`);
  }
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  const results = JSON.parse(
    await readFile(new URL('results.json', pathToFileURL(resolve(receiptPath))), 'utf8'),
  );
  const source = await captureIdentity(sourceRoot),
    candidate = await captureIdentity(queryRoot);
  const policy = JSON.parse(
    await readFile(join(sourceRoot, 'apps/query/evaluation/acceptance-policy.json'), 'utf8'),
  );
  const contracts = JSON.parse(
    await readFile(join(sourceRoot, 'apps/query/evaluation/case-contract.json'), 'utf8'),
  );
  require(contracts.sourceSha256 ===
    source.suite.files['apps/query/evaluation/cases.yaml'], '固定案例合同尚未同步生成');
  require(receipt.origin === null, '重判结果仅供诊断，不能作为发布验收');
  require(receipt.schema === 'domeye-agent-acceptance/v2' &&
    receipt.mode === 'live', '缺少真实模型验收回执');
  require(receipt.resultsSha256 === digest(results), '验收原结果被修改或与回执不匹配');
  require(receipt.candidate?.sha256 === candidate.candidate.sha256 &&
    receipt.candidate?.sha256 === source.candidate.sha256, '验收不是当前源码及发布候选');
  require(receipt.suite?.sha256 === source.suite.sha256 &&
    receipt.policySha256 === digest(policy), '验收案例、评分器或模型矩阵已过期');
  source.runtimeIdentities = await derivePolicyRuntimeIdentities(queryRoot, policy);
  let adjudications = null;
  if (receipt.adjudicationsSha256) {
    adjudications = JSON.parse(
      await readFile(new URL('adjudications.json', pathToFileURL(resolve(receiptPath))), 'utf8'),
    );
    require(receipt.adjudicationsSha256 ===
      digest(adjudications), '人工裁决文件被修改或与回执不匹配');
    await verifyAdjudicationSelection(receiptPath, receipt);
  }
  const checked = buildAcceptance({
    mode: receipt.mode,
    before: {
      candidate: receipt.candidate,
      suite: receipt.suite,
      runtimeIdentities: receipt.runtimeIdentities,
    },
    after: source,
    results,
    policy,
    contracts,
    adjudications,
  });
  require(receipt.releaseEligible === true &&
    checked.releaseEligible, `真实验收失败或不完整：${checked.errors.join('；')}`);
  require(digest(receipt.matrix) === digest(checked.matrix), '验收矩阵被修改或与原结果不匹配');
  return {
    schema: receipt.schema,
    candidateSha256: receipt.candidate.sha256,
    suiteSha256: receipt.suite.sha256,
    resultsSha256: receipt.resultsSha256,
    runs: checked.matrix.runs,
    primaryRuns: primaryModels(policy).reduce(
      (sum, id) => sum + checked.matrix.byModel[id].validRuns,
      0,
    ),
    models: primaryModels(policy),
    comparisonModels: Object.entries(policy.models)
      .filter(
        ([id, model]) =>
          model.role === 'comparison' && checked.matrix.byModel[id]?.recordedRuns > 0,
      )
      .map(([id]) => id),
    cases: policy.cases,
    repeat: policy.repeat,
    thresholds: policy.thresholds,
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      receipt: { type: 'string' },
      'source-root': { type: 'string' },
      'query-root': { type: 'string' },
    },
  });
  require(values.receipt &&
    values['source-root'] &&
    values['query-root'], '须提供 --receipt、--source-root、--query-root');
  console.log(
    JSON.stringify(
      await verifyAcceptance({
        receiptPath: values.receipt,
        sourceRoot: values['source-root'],
        queryRoot: values['query-root'],
      }),
    ),
  );
}
