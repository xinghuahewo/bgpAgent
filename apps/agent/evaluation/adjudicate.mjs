// 人工复核写入新目录，原始回答与原始判分保持原样；不会请求模型或运行 promptfoo。
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { resolve, join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  captureIdentity,
  buildAcceptance,
  checkMatrix,
  pendingReviewKeys,
  digest,
  derivePolicyRuntimeIdentities,
  verifyAdjudicationSelection,
  assertAdjudicationDirectories,
} from './acceptance.mjs';
import { createAdjudicationDraft, verifyAdjudications } from './adjudications.mjs';
import { summarize, renderSummary } from './trace-summary.mjs';

const require = (condition, message) => {
  if (!condition) throw new Error(message);
};
export async function adjudicateRun({
  runDir,
  draftPath,
  documentPath,
  supersedes,
  revisionReason,
  sourceRoot = fileURLToPath(new URL('../../..', import.meta.url)),
}) {
  require(Boolean(draftPath) !== Boolean(documentPath), '须且只能指定 --draft 或 --import');
  runDir = resolve(runDir);
  const raw = await readFile(join(runDir, 'results.json'), 'utf8'),
    results = JSON.parse(raw);
  const before = JSON.parse(await readFile(join(runDir, 'provenance.json'), 'utf8'));
  const receipt = JSON.parse(await readFile(join(runDir, 'acceptance.json'), 'utf8'));
  const current = await captureIdentity(sourceRoot);
  const policy = JSON.parse(
    await readFile(join(sourceRoot, 'apps/query/evaluation/acceptance-policy.json'), 'utf8'),
  );
  const contracts = JSON.parse(
    await readFile(join(sourceRoot, 'apps/query/evaluation/case-contract.json'), 'utf8'),
  );
  require(receipt.schema === 'domeye-agent-acceptance/v2' &&
    receipt.origin === null &&
    !receipt.adjudicationsSha256, '只接受原始运行目录；重判或已导入目录不能冒充新运行');
  require(receipt.mode === 'live', '离线回放没有真实模型回答，不能导入人工验收');
  require(receipt.resultsSha256 === digest(results), '原结果与回执摘要不一致');
  require(receipt.candidate?.sha256 === before.candidate?.sha256 &&
    before.candidate?.sha256 ===
      current.candidate.sha256, '候选已变化，不能用历史回答裁决当前候选');
  require(receipt.suite?.sha256 === before.suite?.sha256 &&
    before.suite?.sha256 === current.suite.sha256 &&
    receipt.policySha256 === digest(policy), '题库或评分依据已变化，旧回答仅能用于诊断重判');
  require(contracts.sourceSha256 ===
    current.suite.files['apps/query/evaluation/cases.yaml'], '固定案例合同尚未同步生成');
  current.runtimeIdentities = await derivePolicyRuntimeIdentities(sourceRoot, policy);
  require(before.runtimeIdentities &&
    digest(before.runtimeIdentities) ===
      digest(current.runtimeIdentities), '候选运行身份不一致，不能进入人工裁决');
  const args = {
    results,
    identity: before,
    policy,
    contracts,
    eligibleKeys: pendingReviewKeys(
      checkMatrix(results, policy, contracts, { runtimeIdentities: current.runtimeIdentities }),
    ),
  };
  if (draftPath) {
    require(args.eligibleKeys.length > 0, '没有可人工裁决的待审运行；无效运行需要修复环境后重跑');
    await writeFile(
      resolve(draftPath),
      JSON.stringify(createAdjudicationDraft(args), null, 2) + '\n',
      { mode: 0o600, flag: 'wx' },
    );
    return { draftPath: resolve(draftPath), pendingRuns: args.eligibleKeys.length };
  }
  const adjudications = JSON.parse(await readFile(documentPath, 'utf8'));
  const reviews = verifyAdjudications({ ...args, document: adjudications });
  require(reviews.errors.length === 0, reviews.errors.join('；'));
  require(adjudications.entries.length > 0, '人工裁决为空');
  const acceptance = buildAcceptance({
    mode: receipt.mode,
    before,
    after: current,
    results,
    policy,
    contracts,
    adjudications,
  });
  const summary = summarize(results, {
    mode: receipt.mode,
    repeat: policy.repeat,
    policy,
    matrix: acceptance.matrix,
  });
  summary.provenance = before;
  summary.releaseAcceptance = { eligible: acceptance.releaseEligible, errors: acceptance.errors };
  // 导入串行化，先写完整新版本，再原子切换当前裁决；中断留下的未选目录不能过门禁。
  const lock = join(runDir, '.adjudication-import.lock');
  await mkdir(lock, { mode: 0o700 });
  try {
    let previous = null;
    try {
      previous = JSON.parse(await readFile(join(runDir, 'adjudication-selection.json'), 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (previous) {
      require(supersedes, '原始运行已有人工裁决；须明确修订当前版本，不能另选有利裁决');
      require(supersedes === digest(previous), '须指定当前裁决版本摘要，旧版本不能覆盖新版本');
      require(typeof revisionReason === 'string' &&
        revisionReason.trim(), '须填写人工裁决修订理由');
      require(/^adjudicated-[A-Za-z0-9-]+$/.test(previous.directory ?? ''), '当前裁决版本目录无效');
      const path = join(runDir, previous.directory, 'acceptance.json');
      await verifyAdjudicationSelection(path, JSON.parse(await readFile(path, 'utf8')));
    } else {
      require(!supersedes && !revisionReason, '不存在可修订的当前裁决版本');
      await assertAdjudicationDirectories(runDir);
    }
    const out = join(
      runDir,
      `adjudicated-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`,
    );
    const selection = {
      schema: 'domeye-adjudication-selection/v1',
      directory: basename(out),
      revision: (previous?.revision ?? 0) + 1,
      resultsSha256: acceptance.resultsSha256,
      candidateSha256: before.candidate.sha256,
      suiteSha256: before.suite.sha256,
      adjudicationsSha256: acceptance.adjudicationsSha256,
      previousSha256: previous ? digest(previous) : null,
      previousDirectory: previous?.directory ?? null,
      revisionReason: previous ? revisionReason.trim() : null,
    };
    acceptance.adjudicationSelection = selection;
    await mkdir(out, { mode: 0o700 });
    for (const [name, value] of Object.entries({
      provenance: before,
      adjudications,
      acceptance,
      summary,
    }))
      await writeFile(join(out, `${name}.json`), JSON.stringify(value, null, 2) + '\n', {
        mode: 0o600,
        flag: 'wx',
      });
    await writeFile(join(out, 'results.json'), raw, { mode: 0o600, flag: 'wx' });
    await writeFile(join(out, 'summary.md'), renderSummary(summary), { mode: 0o600, flag: 'wx' });
    const next = join(lock, 'selection.json');
    await writeFile(next, JSON.stringify(selection, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(next, join(runDir, 'adjudication-selection.json'));
    return {
      directory: out,
      selectionSha256: digest(selection),
      revision: selection.revision,
      releaseEligible: acceptance.releaseEligible,
      errors: acceptance.errors,
    };
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      run: { type: 'string' },
      draft: { type: 'string' },
      import: { type: 'string' },
      supersedes: { type: 'string' },
      'revision-reason': { type: 'string' },
    },
  });
  require(values.run, '须提供 --run 原始运行目录');
  const result = await adjudicateRun({
    runDir: values.run,
    draftPath: values.draft,
    documentPath: values.import,
    supersedes: values.supersedes,
    revisionReason: values['revision-reason'],
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.releaseEligible === false) process.exitCode = 1;
}
