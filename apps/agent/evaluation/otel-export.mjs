// 中文伪代码：把一轮问答已记录的计时与取证事件转换为 OpenTelemetry span（GenAI 语义约定），
// 以原始时刻挂在 promptfoo 下发的 traceparent 之下，经 OTLP/HTTP 发给 promptfoo 内置接收端。
// 只在评测进程中使用（合成数据，可含工具参数摘录）；线上服务仍只写不含原文的 JSONL 诊断记录。
import { defaultTextMapGetter, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { ExportResultCode, W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BasicTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';

const MAX_ARGUMENTS = 4000, MAX_MESSAGE = 500;
const clip = (text, limit) => text.length > limit ? `${text.slice(0, limit)}…（截断，原长 ${text.length}）` : text;
const textOf = content => typeof content === 'string' ? content : (content ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n');
const finite = value => Number.isFinite(value);

// 纯函数：返回 { name, start, end, attributes, error, events, children }，时间为毫秒时间戳。
export function turnSpanPlan(turn, record = {}, { turnIndex = 0 } = {}) {
  const base = Date.parse(turn.started_at);
  if (!finite(base)) return null;
  const at = ms => finite(ms) ? base + ms : null;
  const model = record.identity?.model ?? turn.model?.model ?? 'unknown';
  const provider = record.identity?.provider ?? turn.model?.provider ?? 'unknown';
  const events = turn.events ?? [];
  const valuesOf = type => events.filter(event => event.type === type).map(event => event.value ?? {});
  const starts = new Map(valuesOf('tool_execution_start').map(value => [value.toolCallId, value]));
  const toolErrors = new Map(valuesOf('tool_error').map(value => [value.id, value.error]));
  const toolResults = new Map(valuesOf('message').filter(value => value.role === 'toolResult').map(value => [value.toolCallId, value]));

  const tools = (turn.timings?.tools ?? []).map(tool => {
    const start = at(tool.started_ms) ?? base, args = starts.get(tool.id)?.args, hostError = toolErrors.get(tool.id);
    // 宿主工具有错误类型；SDK 自带工具（如技能 read）只能从工具结果原文取错误说明。
    const error = tool.is_error ? clip(hostError ? `${hostError.kind}：${hostError.message}` : textOf(toolResults.get(tool.id)?.content) || '工具返回错误', MAX_MESSAGE) : null;
    return { name:`execute_tool ${tool.name}`, start, end:at(tool.ended_ms) ?? start, error, events:[], children:[],
      attributes:{ 'gen_ai.operation.name':'execute_tool', 'gen_ai.tool.name':tool.name, 'gen_ai.tool.call.id':tool.id,
        ...(args === undefined ? {} : { 'gen_ai.tool.call.arguments':clip(JSON.stringify(args), MAX_ARGUMENTS) }),
        ...(error ? { 'error.type':hostError?.kind ?? 'tool_error' } : {}) } };
  });

  // HTTP 与策略拦截按发生时刻挂到当时正在执行的工具；不在任何工具区间内的挂在轮次上。
  const turnEvents = [];
  for (const event of events) {
    const value = event.value ?? {}, time = Date.parse(event.at);
    const item = event.type === 'http'
      ? { name:'http', attributes:{ 'http.request.method':value.request?.method ?? 'GET', 'url.path':value.request?.path ?? '', 'http.response.status_code':value.response?.status ?? 0 } }
      : event.type === 'request_policy' && value.type === 'policy_block'
        ? { name:'policy_block', attributes:{ 'domeye.policy.reason':value.reason ?? 'unknown', 'url.path':value.request?.path ?? '' } }
        : null;
    if (!item) continue;
    const owner = finite(time) ? tools.find(tool => tool.start <= time && time <= tool.end) : undefined;
    (owner ? owner.events : turnEvents).push({ ...item, time:finite(time) ? time : null });
  }

  const models = (turn.timings?.models ?? []).map(call => {
    const start = at(call.started_ms) ?? base, usage = call.stream?.usage;
    const failed = (call.requests ?? []).find(request => request.outcome === 'network_error' || request.status >= 400);
    const error = ['error', 'aborted'].includes(call.stop_reason) || failed
      ? `${call.stop_reason ?? 'error'}${failed ? `（${failed.status ? `HTTP ${failed.status}` : failed.outcome}）` : ''}` : null;
    const tokens = usage && ['input', 'output', 'cacheRead'].every(key => finite(usage[key])) ? {
      // SDK 的 input 不含缓存命中；按语义约定 input_tokens 记全部输入，缓存命中另列。
      'gen_ai.usage.input_tokens':usage.input + usage.cacheRead, 'gen_ai.usage.cache_read.input_tokens':usage.cacheRead,
      'gen_ai.usage.output_tokens':usage.output, ...(finite(usage.reasoning) ? { 'gen_ai.usage.reasoning.output_tokens':usage.reasoning } : {}),
    } : {};
    return { name:`chat ${model}`, start, end:at(call.ended_ms) ?? start, error, events:[], children:[],
      attributes:{ 'gen_ai.operation.name':'chat', 'gen_ai.provider.name':provider, 'gen_ai.request.model':model,
        'domeye.model.phase':call.phase ?? 'answer', ...(call.stop_reason ? { 'gen_ai.response.finish_reasons':[call.stop_reason] } : {}),
        ...(finite(call.first_token_ms) && finite(call.started_ms) ? { 'domeye.first_token_ms':Math.round(call.first_token_ms - call.started_ms) } : {}),
        ...tokens } };
  });

  const children = [...models, ...tools].sort((left, right) => left.start - right.start);
  const end = Math.max(at(turn.timings?.generation_end_ms) ?? base, ...children.map(child => child.end));
  return { name:'invoke_agent domeye-query', start:base, end, events:turnEvents, children,
    error:turn.status === 'completed' ? null : clip(`${record.failure_kind ?? turn.status}${turn.error ? `：${turn.error}` : ''}`, MAX_MESSAGE),
    attributes:{ 'gen_ai.operation.name':'invoke_agent', 'gen_ai.agent.name':'domeye-query', 'gen_ai.provider.name':provider,
      'gen_ai.request.model':model, 'gen_ai.turn.index':turnIndex, 'domeye.turn.outcome':turn.status ?? 'unknown',
      ...(record.failure_kind ? { 'domeye.turn.failure_kind':record.failure_kind } : {}),
      ...(record.identity?.system_prompt_sha256 ? { 'domeye.prompt.sha256':record.identity.system_prompt_sha256 } : {}),
      ...(record.identity?.tools_sha256 ? { 'domeye.tools.sha256':record.identity.tools_sha256 } : {}),
      'domeye.sources.cited':record.sources_cited ?? 0, 'domeye.citations.unregistered':record.citations_unregistered ?? 0 } };
}

// 用官方 SDK 与 OTLP/HTTP 导出器发送；返回成功导出的 span 数，导出失败时抛错由调用方记录，不影响用例结果。
export async function exportTurnSpans({ endpoint, traceparent, plans, caseId }) {
  // 接收端在本机；超时设短，避免接收端缺席时每个用例都长时间重试。
  const exporter = new OTLPTraceExporter({ url:endpoint, timeoutMillis:3000 });
  const failures = [];
  let exported = 0;
  const forward = exporter.export.bind(exporter);
  exporter.export = (spans, done) => forward(spans, result => {
    if (result.code === ExportResultCode.SUCCESS) exported += spans.length; else failures.push(String(result.error?.message ?? result.code));
    done(result);
  });
  const provider = new BasicTracerProvider({ resource:resourceFromAttributes({ 'service.name':'domeye-query-eval' }),
    spanProcessors:[new BatchSpanProcessor(exporter)] });
  const tracer = provider.getTracer('domeye-query-eval');
  const parent = traceparent ? new W3CTraceContextPropagator().extract(ROOT_CONTEXT, { traceparent }, defaultTextMapGetter) : ROOT_CONTEXT;
  const emit = (plan, context) => {
    const span = tracer.startSpan(plan.name, { kind:SpanKind.INTERNAL, startTime:new Date(plan.start),
      attributes:{ ...plan.attributes, ...(caseId ? { 'domeye.case_id':caseId } : {}) } }, context);
    for (const event of plan.events) span.addEvent(event.name, event.attributes, event.time === null ? undefined : new Date(event.time));
    if (plan.error) span.setStatus({ code:SpanStatusCode.ERROR, message:plan.error });
    for (const child of plan.children) emit(child, trace.setSpan(context, span));
    span.end(new Date(Math.max(plan.end, plan.start)));
  };
  for (const plan of plans) if (plan) emit(plan, parent);
  let flushError;
  try { await provider.forceFlush(); } catch (error) { flushError = error; }
  await provider.shutdown().catch(() => {});
  if (flushError || failures.length) throw new Error(`OTLP 导出失败：${[...new Set([...failures, flushError?.message].filter(Boolean))].join('；')}`);
  return exported;
}
