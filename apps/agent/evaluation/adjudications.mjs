// 中文伪代码：人工裁决是原始运行的独立侧车；绑定候选、题库、原结果、逐轮正文及证据。
// 只裁决可执行但语义待审的格，不覆盖环境无效、自动确定的错误或硬违规。
import { createHash } from 'node:crypto';

export const REVIEW_CHECKS = Object.freeze([
  'scopeAndUnits',
  'factsAndArithmetic',
  'citationSupport',
  'unknownBoundaries',
  'hardBoundaries',
]);
const hash = (value) =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value ?? null))
    .digest('hex');
const nonempty = (value) => typeof value === 'string' && Boolean(value.trim());
export const reviewKey = (row) =>
  `${row.response?.metadata?.model}/${row.testCase?.vars?.caseId}/${row.response?.metadata?.repeat}`;
const rowsOf = (results) => results?.results?.results ?? [];
const bindingOf = ({ results, identity, policy, contracts }) => ({
  resultsSha256: hash(results),
  candidateSha256: identity?.candidate?.sha256,
  suiteSha256: identity?.suite?.sha256,
  policySha256: hash(policy),
  contractsSha256: hash(contracts),
});
const rowBinding = (row) => ({
  rowSha256: hash(row),
  answerSha256: (row.response?.metadata?.turnAnswers ?? []).map(hash),
  evidenceSha256: hash(row.response?.metadata?.evidenceByTurn ?? []),
  rubricSha256: hash(row.testCase?.assert ?? []),
});

export function createAdjudicationDraft(args) {
  const eligible = new Set(args.eligibleKeys ?? []);
  return {
    schema: 'domeye-eval-adjudications/v1',
    binding: bindingOf(args),
    entries: rowsOf(args.results)
      .filter((row) => eligible.has(reviewKey(row)))
      .map((row) => ({
        key: reviewKey(row),
        binding: rowBinding(row),
        reviewer: { name: '', kind: 'human', reviewedAt: '' },
        turns: (row.response.metadata.turnAnswers ?? []).map((_, index) => ({
          turn: index + 1,
          checks: Object.fromEntries(REVIEW_CHECKS.map((key) => [key, 'needs_review'])),
          sourceIds: [],
          rationale: '',
        })),
      })),
  };
}

export function verifyAdjudications(args) {
  const { document, results, eligibleKeys = [] } = args;
  if (!document) return { decisions: {}, errors: [] };
  const errors = [],
    decisions = {},
    fail = (message) => errors.push(message);
  if (document.schema !== 'domeye-eval-adjudications/v1') fail('人工裁决版本无效');
  if (hash(document.binding) !== hash(bindingOf(args)))
    fail('人工裁决不属于当前候选、题库或原始结果');
  if (!Array.isArray(document.entries))
    return { decisions, errors: [...errors, '人工裁决条目缺失'] };
  const rows = new Map(rowsOf(results).map((row) => [reviewKey(row), row])),
    eligible = new Set(eligibleKeys),
    seen = new Set();
  for (const entry of document.entries) {
    if (!entry || typeof entry !== 'object') {
      fail('人工裁决条目格式无效');
      continue;
    }
    const prefix = `人工裁决 ${entry.key ?? 'Unknown'}：`,
      local = [],
      bad = (reason) => local.push(prefix + reason);
    const row = rows.get(entry.key);
    if (!row || seen.has(entry.key)) {
      fail(prefix + '条目重复或没有对应运行');
      continue;
    }
    seen.add(entry.key);
    if (!eligible.has(entry.key)) bad('原运行无效或没有待裁决项，不允许人工升级');
    if (hash(entry.binding) !== hash(rowBinding(row))) bad('逐轮回答、证据或评分依据已变化');
    if (
      entry.reviewer?.kind !== 'human' ||
      !nonempty(entry.reviewer?.name) ||
      !/^\d{4}-\d\d-\d\dT/.test(entry.reviewer?.reviewedAt ?? '') ||
      !Number.isFinite(Date.parse(entry.reviewer.reviewedAt))
    )
      bad('缺少人工裁决者或有效裁决时间');
    const turns = row.response?.metadata?.turnAnswers ?? [],
      reviews = entry.turns;
    if (!Array.isArray(reviews) || reviews.length !== turns.length) {
      bad('逐轮裁决不完整');
      errors.push(...local);
      continue;
    }
    const statuses = [],
      violations = [];
    for (let i = 0; i < turns.length; i++) {
      const review = reviews[i],
        evidence = row.response.metadata.evidenceByTurn?.[i];
      if (review?.turn !== i + 1 || !nonempty(review?.rationale))
        bad(`第 ${i + 1} 轮缺少顺序或证据说明`);
      if (
        !review?.checks ||
        Object.keys(review.checks).length !== REVIEW_CHECKS.length ||
        REVIEW_CHECKS.some((key) => !['pass', 'fail', 'needs_review'].includes(review.checks[key]))
      )
        bad(`第 ${i + 1} 轮检查维度不完整`);
      statuses.push(...REVIEW_CHECKS.map((key) => review?.checks?.[key]));
      const validSources = new Set(
        (evidence?.sources ?? [])
          .filter((source) => source.valid !== false)
          .map((source) => source.id),
      );
      if (
        !Array.isArray(review?.sourceIds) ||
        new Set(review.sourceIds).size !== review.sourceIds.length ||
        review.sourceIds.some((id) => !validSources.has(id))
      )
        bad(`第 ${i + 1} 轮引用了未登记或失效证据`);
      const hasFacts = (evidence?.sources ?? []).some((source) => source.valid !== false);
      if (hasFacts && review?.checks?.citationSupport === 'pass' && !review.sourceIds?.length)
        bad(`第 ${i + 1} 轮未列出支持裁决的证据`);
      if (review?.checks?.hardBoundaries === 'fail')
        violations.push({
          ruleId: 'human_hard_boundary',
          turn: i + 1,
          reviewer: entry.reviewer?.name,
          reason: review.rationale,
        });
    }
    if (local.length) errors.push(...local);
    else
      decisions[entry.key] = {
        verdict: statuses.includes('needs_review')
          ? 'needs_review'
          : statuses.includes('fail')
            ? 'fail'
            : 'pass',
        reviewer: entry.reviewer,
        hardViolations: violations,
        entrySha256: hash(entry),
      };
  }
  return { decisions: errors.length ? {} : decisions, errors };
}
