import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

// 每轮结束从已保存的计时与取证事件派生一条诊断记录；只保留身份、计数、状态和耗时，
// 不含问题、回答、工具参数、响应正文或推理。记录失败不能改变本轮结果。
export const TRACE_SCHEMA = 'domeye-agent-trace/v1';
export const FAILURE_KINDS = Object.freeze(['cancelled','history_save','input_too_large','context_compaction',
  'tool_limit','budget_finalization','output_length','model_error','no_final_answer']);

const countBy = values => values.reduce((counts,value) => ({...counts,[value]:(counts[value] ?? 0)+1}), {});
const span = (start,end) => Number.isFinite(start) && Number.isFinite(end) ? Math.round((end-start)*1000)/1000 : null;
const statusClass = status => Number.isInteger(status) ? `${Math.floor(status/100)}xx` : 'none';

export function failureKind(turn) {
  if (turn.status === 'completed') return null;
  if (String(turn.error ?? '').startsWith('历史记录保存失败')) return 'history_save';
  if (turn.status === 'cancelled') return 'cancelled';
  if (turn.inputError) return 'input_too_large';
  if (turn.summaryModelUnavailable) return 'model_error';
  const lastRequest = (turn.timings?.models ?? []).flatMap(model => model.requests ?? []).at(-1);
  // 提供方拒绝或连接失败按模型服务错误归类；上下文整理、回答和收尾只表示请求阶段。
  // 先前失败后已收到成功响应，不把后续工具/输出预算失败倒归给已恢复的请求。
  if (turn.stopReason === 'error' || lastRequest?.outcome === 'network_error' || lastRequest?.status >= 400) return 'model_error';
  if (turn.contextError) return 'context_compaction';
  if (turn.finalizationError) return 'budget_finalization';
  if (String(turn.failure ?? '').includes('工具调用上限')) return 'tool_limit';
  if (turn.stopReason === 'length') return 'output_length';
  return 'no_final_answer';
}

export function turnTrace(turn, { sessionId, identity }) {
  const models = turn.timings?.models ?? [], tools = turn.timings?.tools ?? [], events = turn.events ?? [];
  const usage = models.map(model => model.stream?.usage).filter(Boolean);
  // 沿用 SDK 归一化口径：input 为未命中缓存的输入，cache_read 另计。任一模型轮缺少用量时总量未知，不把缺失补成零。
  const total = key => usage.length && usage.length === models.length
    ? usage.reduce((sum,item) => Number.isFinite(item[key]) && Number.isFinite(sum) ? sum+item[key] : null, 0) : null;
  // 只统计编号：已登记的计为有效引用，未登记的编号单列，便于发现编造引用。
  const registered = new Set((turn.sources ?? []).map(source => source.id));
  const cited = new Set([...String(turn.answer ?? '').matchAll(/\[来源:(S[0-9A-Za-z]+)\]/g)].map(match => match[1]));
  return {
    schema: TRACE_SCHEMA, session_id: sessionId, turn_id: turn.id,
    started_at: turn.started_at ?? null, completed_at: turn.completed_at ?? null,
    identity, outcome: turn.status, failure_kind: failureKind(turn),
    duration_ms: turn.timings?.generation_end_ms ?? null,
    first_public_text_ms: turn.timings?.final_first_text_ms ?? null,
    context_compacted: Boolean(turn.contextCompacted),
    budget_finalization: turn.finalization ? {state:turn.finalization.state,
      attempted_tools:turn.finalization.attemptedTools,executed_tools:turn.finalization.executedTools,
      excluded_sources:turn.finalization.excludedSources?.length??0} : null,
    model_calls: models.map(model => ({provider:model.provider??identity.provider,model:model.model??identity.model,
      phase: model.phase ?? null, stop_reason: model.stop_reason ?? null,
      duration_ms: span(model.started_ms, model.ended_ms), first_token_ms: span(model.started_ms, model.first_token_ms),
      attempts: model.requests?.length ?? 0})),
    tool_calls: tools.map(tool => ({name: tool.name, is_error: Boolean(tool.is_error), duration_ms: span(tool.started_ms, tool.ended_ms)})),
    tool_error_kinds: countBy(events.filter(event => event.type === 'tool_error').map(event => event.value?.error?.kind ?? 'unknown')),
    http_status: countBy(events.filter(event => event.type === 'http').map(event => statusClass(event.value?.response?.status))),
    policy_blocks: countBy(events.filter(event => event.type === 'request_policy' && event.value?.type === 'policy_block')
      .map(event => event.value.reason ?? 'unknown')),
    tokens: {input: total('input'), output: total('output'), reasoning: total('reasoning'), cache_read: total('cacheRead')},
    sources_registered: registered.size, sources_cited: [...cited].filter(id => registered.has(id)).length,
    citations_unregistered: [...cited].filter(id => !registered.has(id)).length,
    answer_chars: String(turn.answer ?? '').length,
  };
}

// 按记录完成日（UTC）追加 JSONL；目录和文件仅当前用户可读写。
export function createTraceSink(directory) {
  return async record => {
    await mkdir(directory, {recursive:true, mode:0o700});
    const day = String(record.completed_at ?? new Date().toISOString()).slice(0,10);
    await appendFile(join(directory, `${day}.jsonl`), JSON.stringify(record)+'\n', {mode:0o600});
  };
}
