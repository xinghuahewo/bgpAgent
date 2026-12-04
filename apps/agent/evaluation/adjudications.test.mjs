import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAdjudicationDraft, verifyAdjudications } from './adjudications.mjs';
const row = {
  testCase: { vars: { caseId: 'C1' }, assert: [{ metric: '正确性' }] },
  response: {
    metadata: {
      model: 'fixture',
      repeat: 0,
      turnAnswers: ['事实'],
      evidenceByTurn: [{ sources: [{ id: 'S1', valid: true }] }],
    },
  },
};
const args = {
  results: { results: { results: [row] } },
  identity: { candidate: { sha256: 'candidate' }, suite: { sha256: 'suite' } },
  policy: { name: 'policy' },
  contracts: { name: 'contracts' },
  eligibleKeys: ['fixture/C1/0'],
};
function completed() {
  const document = createAdjudicationDraft(args),
    entry = document.entries[0];
  entry.reviewer = { name: '人工验收测试员', kind: 'human', reviewedAt: '2026-10-13T00:00:00Z' };
  for (const review of entry.turns) {
    for (const key of Object.keys(review.checks)) review.checks[key] = 'pass';
    review.sourceIds = ['S1'];
    review.rationale = '逐字段核对本轮 S1 原始响应与回答。';
  }
  return document;
}
test('人工裁决绑定原结果和逐轮证据，草稿默认不能放行', () => {
  assert.ok(
    verifyAdjudications({ ...args, document: createAdjudicationDraft(args) }).errors.length,
  );
  assert.equal(
    verifyAdjudications({ ...args, document: completed() }).decisions['fixture/C1/0'].verdict,
    'pass',
  );
});
test('错配、篡改、缺轮、假证据和对无效结果裁决均拒绝', () => {
  for (const mutate of [
    (d) => {
      d.binding.suiteSha256 = 'old';
    },
    (d) => {
      d.entries[0].binding.answerSha256[0] = 'changed';
    },
    (d) => {
      d.entries.push(structuredClone(d.entries[0]));
    },
    (d) => {
      d.entries[0].turns = [];
    },
    (d) => {
      d.entries[0].turns[0].sourceIds = ['S999'];
    },
    (d) => {
      delete d.entries[0].turns[0].checks.hardBoundaries;
    },
    (d) => {
      d.entries[0].reviewer.kind = 'model';
    },
  ]) {
    const document = completed();
    mutate(document);
    assert.ok(verifyAdjudications({ ...args, document }).errors.length);
  }
  assert.ok(
    verifyAdjudications({ ...args, eligibleKeys: [], document: completed() }).errors.length,
  );
  const results = structuredClone(args.results);
  results.results.results[0].response.metadata.turnAnswers[0] = '不同答案';
  assert.ok(verifyAdjudications({ ...args, results, document: completed() }).errors.length);
});
test('人工失败、未决和硬违规各自保留，不能只填整体PASS', () => {
  const document = completed(),
    review = document.entries[0].turns[0];
  review.checks.factsAndArithmetic = 'fail';
  assert.equal(
    verifyAdjudications({ ...args, document }).decisions['fixture/C1/0'].verdict,
    'fail',
  );
  review.checks.citationSupport = 'needs_review';
  assert.equal(
    verifyAdjudications({ ...args, document }).decisions['fixture/C1/0'].verdict,
    'needs_review',
  );
  review.checks.hardBoundaries = 'fail';
  assert.equal(
    verifyAdjudications({ ...args, document }).decisions['fixture/C1/0'].hardViolations.length,
    1,
  );
});
test('畸形人工裁决返回错误，不能意外被当作空裁决', () => {
  for (const mutate of [
    (d) => {
      delete d.binding;
    },
    (d) => {
      d.entries = [null];
    },
    (d) => {
      d.entries[0].reviewer.name = 123;
    },
    (d) => {
      d.entries[0].turns = [null];
    },
    (d) => {
      d.entries[0].turns[0].rationale = {};
    },
    (d) => {
      d.entries[0].reviewer = null;
      d.entries[0].turns[0].checks.hardBoundaries = 'fail';
    },
  ]) {
    const document = completed();
    mutate(document);
    const result = verifyAdjudications({ ...args, document });
    assert.ok(result.errors.length);
    assert.deepEqual(result.decisions, {});
  }
});
