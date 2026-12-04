// 中文伪代码：从宿主真实轮次重建证据，不从模型答案反推读取成功。
// 原文摘要与结构化原响应并存，便于离线复核；模型生成的 hardViolations 不参与这里的判断。
import { hash } from './frozen-worlds.mjs';
export const EVIDENCE_SCHEMA = 'domeye-eval-turn-evidence/v1';
export function turnEvidence(
  turn,
  index,
  { apiReads = [], reportEvents = [], modelRequests = [] } = {},
) {
  const tools = (turn.events ?? [])
    .filter((e) => e.type === 'tool_result')
    .map((e) => ({
      id: e.value.id,
      name: e.value.name,
      params: e.value.params,
      value: e.value.value,
    }));
  const messages = (turn.events ?? []).filter((e) => e.type === 'message').map((e) => e.value);
  const citationChecks = (turn.events ?? []).filter(e=>e.type==='answer_citation_check').map(e=>e.value);
  const citationFormatting = (turn.events ?? []).filter(e=>e.type==='answer_citation_format').map(e=>e.value);
  const rejectedDrafts = messages.filter(message=>message.role==='assistant').flatMap(message=>{
    const text=(message.content??[]).filter(part=>part.type==='text').map(part=>part.text).join('\n');
    const sha256=hash(text);
    return citationChecks.some(check=>check.state==='invalid' && check.answerSha256===sha256)
      ? [{text,sha256}] : [];
  });
  const calls = messages
    .filter((m) => m.role === 'assistant')
    .flatMap((m) =>
      (m.content ?? [])
        .filter((c) => c.type === 'toolCall')
        .map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })),
    );
  const receipts = messages
    .filter((m) => m.role === 'toolResult' && m.toolName === 'execute')
    .flatMap((m) => {
      // execute 的最后一个文本块由宿主追加；前面的代码投影可以含任意同名字段。
      const content = (m.content ?? []).filter((c) => c.type === 'text').at(-1);
      try {
        const value = JSON.parse(content?.text ?? 'null');
        return value?.requestControl &&
          (value.resultReference?.toolCallId === m.toolCallId || m.isError === true)
          ? [{ ...value.requestControl, toolCallId: m.toolCallId }]
          : [];
      } catch {
        return [];
      }
    });
  const invalid = new Set(
    receipts.flatMap((r) =>
      (r.invalidatedEvidence ?? []).flatMap((i) =>
        ['string', 'number'].includes(typeof i) ? [i] : [i.id, i.responseId].filter(Boolean),
      ),
    ),
  );
  const sources = (turn.sources ?? []).map((source) => {
    let receipt = null,
      response = null;
    if (source.kind === 'api' && !source.truncated)
      try {
        ({ receipt, response } = JSON.parse(source.text));
      } catch {
        /* 不完整来源不可验证。 */
      }
    // 引用编号由宿主随响应回执登记；正文截断时仍可核对编号与失效响应的关联。
    // 只认同一工具调用内的显式引用，不按相同路径、版本或数值猜测来源。
    const linkedReceipts = receipts.flatMap((control) =>
      (control.responses ?? []).filter(
        (item) => item.toolCallId === control.toolCallId && item.citation === `[来源:${source.id}]`,
      ),
    );
    return {
      ...source,
      textSha256: hash(source.text ?? ''),
      receipt,
      response,
      // 登记的是全文摘要；截断快照无法重算全文，但不能据此指控引用伪造。
      complete: !source.truncated && (source.kind !== 'api' || Boolean(receipt && response)),
      integrity: source.truncated
        ? 'unverifiable'
        : source.sha256 === hash(source.text ?? '')
          ? 'verified'
          : 'mismatch',
      valid:
        source.valid !== false &&
        (source.truncated || source.sha256 === hash(source.text ?? '')) &&
        !invalid.has(source.id) &&
        (!receipt || !invalid.has(receipt.id)) &&
        !linkedReceipts.some((item) => invalid.has(item.id)),
    };
  });
  return {
    schema: EVIDENCE_SCHEMA,
    turn: index + 1,
    turnId: turn.id,
    status: turn.status,
    answer: turn.answer ?? '',
    answerSha256: hash(turn.answer ?? ''),
    question: turn.question,
    reportRequest: turn.reportRequest ?? null,
    reportConfirmation: turn.reportConfirmation ?? null,
    reports: turn.reports ?? [],
    sources,
    toolCalls: calls,
    tools,
    requestControls: receipts,
    apiReads: apiReads.filter((r) => r.turn === index + 1),
    reportEvents: reportEvents.filter((e) => e.turn === index + 1),
    modelRequests: modelRequests.filter((r) => r.turn === index + 1),
    citationChecks,
    ...(citationFormatting.length ? { citationFormatting } : {}),
    rejectedDrafts,
    finalAssistantToolCalls:
      messages
        .filter((m) => m.role === 'assistant')
        .at(-1)
        ?.content?.filter((c) => c.type === 'toolCall').length ?? null,
    modelCalls: (turn.timings?.models ?? []).map((m) => ({
      phase: m.phase,
      stopReason: m.stop_reason,
      requests: m.requests ?? [],
    })),
    finalization: turn.finalization ?? null,
  };
}
export function evidenceStatus({
  caseId,
  mode,
  turns,
  evidenceByTurn,
  preflight,
  apiReads,
  fatal,
  modelUsageUnsettled,
}) {
  const failures = [];
  if (fatal) failures.push({ kind: 'harness', code: 'fatal', detail: fatal });
  if (preflight?.status === 'invalid') failures.push(...preflight.failures);
  if (apiReads?.some((r) => r.fixtureGap))
    failures.push({
      kind: 'fixture',
      code: 'unsupported_route',
      detail: apiReads
        .filter((r) => r.fixtureGap)
        .map((r) => r.path)
        .join(', '),
    });
  if (turns.some((t) => t.budgetBlocked))
    failures.push({ kind: 'environment', code: 'budget_or_account' });
  if (mode === 'live' && modelUsageUnsettled)
    failures.push({
      kind: 'environment',
      code: 'model_usage_unsettled',
      detail: '本次有模型请求未结算，不能判分。',
    });
  if (!evidenceByTurn.length && turns.length)
    failures.push({ kind: 'harness', code: 'missing_evidence' });
  if (evidenceByTurn.some((e) => e.sources?.some((s) => s.truncated || s.complete === false)))
    failures.push({
      kind: 'harness',
      code: 'source_body_incomplete',
      detail: '登记来源的正文快照不完整，无法自动核对引用支持',
    });
  const invalid = failures.length > 0;
  return {
    evaluationStatus: invalid ? 'invalid' : 'valid',
    failureAttribution: failures,
    hardViolations: [],
    semanticCoverage: 'bounded_checks_with_review_fallback',
    caseId,
    mode,
  };
}
