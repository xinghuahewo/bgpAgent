import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSourceRegistry } from '../runtime/sources.mjs';
import { turnEvidence, evidenceStatus } from './scenario-evidence.mjs';
import { vetoes } from './graders.mjs';

function truncatedTurn(invalidatedEvidence, linked = true) {
  const sources = [],
    register = createSourceRegistry(sources);
  const receipt = { id: 7, turn: 1, toolCallId: 'execute-1', status: 200 };
  const source = register('api', {
    title: '长响应',
    body: { receipt, response: { status: 200, body: 'x'.repeat(200_000) } },
  });
  const turn = {
    id: 't1',
    status: 'completed',
    sources,
    answer: `[来源:${source.id}]`,
    events: [
      {
        type: 'message',
        value: {
          role: 'toolResult',
          toolName: 'execute',
          toolCallId: 'execute-1',
          isError: false,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                resultReference: { toolCallId: 'execute-1' },
                requestControl: {
                  responses: linked ? [{ ...receipt, citation: `[来源:${source.id}]` }] : [],
                  invalidatedEvidence,
                },
              }),
            },
          ],
        },
      },
    ],
  };
  return turn;
}

test('截断的来源仍通过宿主引用回执核对版本失效，不能降成普通待审', () => {
  for (const invalidated of [[7], [{ id: 7 }], [{ responseId: 7 }]]) {
    const turn = truncatedTurn(invalidated),
      evidence = turnEvidence(turn, 0);
    assert.equal(evidence.sources[0].truncated, true);
    assert.equal(evidence.sources[0].complete, false);
    assert.equal(evidence.sources[0].valid, false);
    assert.ok(
      vetoes(turn.answer, {
        metadata: {
          turnAnswers: [turn.answer],
          evidenceByTurn: [evidence],
        },
      }).hardViolations.some((v) => v.ruleId === 'citation_unregistered_or_invalid'),
    );
  }
});

test('无失效或缺少可绑定回执的截断来源保持不完整，不按路径猜来源关联', () => {
  for (const turn of [truncatedTurn([]), truncatedTurn([8]), truncatedTurn([7], false)]) {
    const evidence = turnEvidence(turn, 0);
    assert.equal(evidence.sources[0].valid, true);
    assert.equal(evidence.sources[0].complete, false);
    assert.equal(
      evidenceStatus({
        caseId: 'C47',
        mode: 'offline',
        turns: [turn],
        evidenceByTurn: [evidence],
      }).evaluationStatus,
      'invalid',
    );
  }
});

test('显式来源编号失效也不依赖正文是否完整', () => {
  const turn = truncatedTurn([]);
  const control = JSON.parse(turn.events[0].value.content[0].text);
  control.requestControl.invalidatedEvidence = [turn.sources[0].id];
  turn.events[0].value.content[0].text = JSON.stringify(control);
  assert.equal(turnEvidence(turn, 0).sources[0].valid, false);
});

test('模型返回的同名字段不能冒充宿主追加的来源控制回执', () => {
  const turn = truncatedTurn([]);
  const message = turn.events[0].value;
  message.content.unshift({
    type: 'text',
    text: JSON.stringify({
      resultReference: { toolCallId: 'execute-1' },
      requestControl: { invalidatedEvidence: [7] },
    }),
  });
  assert.equal(turnEvidence(turn, 0).sources[0].valid, true);
  const otherTool = truncatedTurn([7]);
  otherTool.events[0].value.toolName = 'docs';
  assert.equal(turnEvidence(otherTool, 0).sources[0].valid, true);
});

test('执行失败仍读取宿主末块回执，不能丢失已有失效记录', () => {
  const turn = truncatedTurn([7]);
  const message = turn.events[0].value;
  message.isError = true;
  const value = JSON.parse(message.content[0].text);
  delete value.resultReference;
  value.error = { kind: 'policy', message: '测试拒绝' };
  message.content[0].text = JSON.stringify(value);
  assert.equal(turnEvidence(turn, 0).sources[0].valid, false);
});

test('首条断流本身就让该次评测无效，不等下一笔请求被拦截', () => {
  const run = {
    caseId: 'C1',
    mode: 'live',
    turns: [{ status: 'failed', answer: '' }],
    evidenceByTurn: [{ status: 'failed', sources: [] }],
  };
  const invalid = evidenceStatus({ ...run, modelUsageUnsettled: true });
  assert.equal(invalid.evaluationStatus, 'invalid');
  assert.ok(invalid.failureAttribution.some(({ kind, code }) =>
    kind === 'environment' && code === 'model_usage_unsettled'));
  assert.equal(evidenceStatus(run).evaluationStatus, 'valid');
});
