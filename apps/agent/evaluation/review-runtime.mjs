// 中文伪代码：只冻结实际发送请求中的指令、工具和消息，不复制凭据或目标模型配置。
// 裁判核对运行时绑定和原始消息；这些消息中的文字仍是不可信的被评内容。
import { createHash } from 'node:crypto';
import { finalizationContext } from '../runtime/chat-finalization.mjs';

const hash = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const require = (condition, message) => { if (!condition) throw new Error(message); };
// Pi 0.87.0 的历史整理系统提示。升级 SDK 时须重新核对，不能仅凭“无工具”认定请求用途。
const SUMMARY_PROMPT_SHA256 = 'c464889dcfa60441e642f291445b49523f263e6fb2725d0c25075543a2ec3f8f';
const contentText = content => typeof content === 'string' ? content
  : (content ?? []).map(part => part.text ?? '').join('\n');

export function captureReviewContext(body) {
  const messages = body.input ?? body.messages;
  require(Array.isArray(messages), '运行上下文缺少实际请求消息');
  const systemPrompt = [body.instructions, ...messages
    .filter(message => ['system', 'developer'].includes(message.role))
    .map(message => contentText(message.content))].filter(Boolean).join('\n\n');
  require(systemPrompt, '运行上下文缺少实际系统提示');
  const toolDefinitions = (body.tools ?? []).map(tool => {
    const value = tool.function ?? tool;
    return { name: value.name, description: value.description, parameters: value.parameters };
  });
  const payload = { schema: 'domeye-review-runtime/v1', systemPrompt,
    systemPromptSha256: hash(systemPrompt), toolDefinitions, toolsSha256: hash(toolDefinitions),
    // 保留完整输入，包括追问、附件、宿主确认和收尾可见来源；不含HTTP头或模型配置。
    messages, ...(body.instructions && { instructions: body.instructions }) };
  return { ...payload, sha256: hash(payload) };
}

export function captureModelRequest(body, turn) {
  const request = { turn, tools: (Array.isArray(body?.tools) ? body.tools : [])
    .map(tool => tool?.name ?? tool?.function?.name),
    maxOutputTokens: body?.max_output_tokens ?? body?.max_tokens ?? null };
  try {
    request.runtimeContext = captureReviewContext(body ?? {});
  } catch {
    // 捕获失败也保留这次请求，不能令工具和额度检查少算一次。
    request.captureError = '实际请求的完整上下文捕获失败';
  }
  return request;
}

export function verifyRuntimeContext(context) {
  const { sha256, ...payload } = context ?? {};
  require(sha256 === hash(payload), '运行上下文摘要不一致');
  const reconstructed = captureReviewContext({ input: context.messages,
    instructions: context.instructions, tools: context.toolDefinitions });
  require(hash(reconstructed) === hash(context), '运行上下文消息、提示或工具绑定不一致');
}

export function reviewRuntime(data, evidence, index, agentInstructions, contexts) {
  const requests = evidence.modelRequests ?? [];
  const identity = data.traces?.[index]?.identity;
  require(identity && requests.length, '缺少完整运行上下文或逐轮身份；须重跑离线制品');
  const basePrompt = data.runtimeBaseContext?.systemPrompt;
  require(typeof basePrompt === 'string' && basePrompt.startsWith(agentInstructions) &&
    hash(basePrompt) === identity.system_prompt_sha256 &&
    hash(data.runtimeBaseContext.toolDefinitions) === identity.tools_sha256,
  '实际运行提示与候选系统规则或运行身份不一致');
  const finalPrompt = finalizationContext({ systemPrompt: basePrompt, turn: { question: '' } }).context.messages[0].content;
  const requestPhases = (evidence.modelCalls ?? []).flatMap(call =>
    (call.requests ?? []).map(() => call.phase));
  const tracePhases = (data.traces?.[index]?.model_calls ?? []).flatMap(call =>
    Array.from({length: call.attempts ?? 0}, () => call.phase));
  for (const [requestIndex, request] of requests.entries()) {
    require(!request.captureError, '缺少完整运行上下文：请求捕获失败');
    const context = request.runtimeContext;
    verifyRuntimeContext(context);
    if (requestPhases[requestIndex] === 'context') {
      require(requestPhases.length === requests.length && tracePhases.length === requests.length &&
        tracePhases[requestIndex] === 'context' && data.traces[index].context_compacted === true,
      '历史整理请求缺少一致的实际用途记录');
      require(hash(context.systemPrompt) === SUMMARY_PROMPT_SHA256 && context.toolDefinitions.length === 0,
        '历史整理提示或工具与锁定 SDK 不一致');
    } else if (context.systemPrompt !== finalPrompt) {
      // Pi会追加实际工作目录等会话规则；保留发送原文，不通过重拼遗漏这些内容。
      require(context.systemPrompt.startsWith(basePrompt), '实际请求丢失运行系统规则');
      require(context.toolsSha256 === identity.tools_sha256, '实际工具定义与运行身份不一致');
    } else {
      require(evidence.finalization &&
        context.toolDefinitions.length === 0, '实际追加指令不属于该轮收尾上下文');
    }
    require(hash(request.tools) === hash(context.toolDefinitions.map(tool => tool.name)), '请求工具列表与运行上下文不一致');
    contexts[context.sha256] = context;
  }
  if (evidence.finalization?.state === 'completed') {
    const last = requests.at(-1).runtimeContext;
    require(last.systemPrompt === finalPrompt &&
      !last.toolDefinitions.length, '收尾轮缺少实际收尾请求上下文');
    const visible = JSON.parse(contentText(last.messages.filter(message => message.role === 'user').at(-1)?.content));
    require(hash((visible.sources ?? []).map(source => source.citation)) ===
      hash((evidence.finalization.includedSources ?? []).map(id => `[来源:${id}]`)),
    '实际收尾可见来源与宿主登记不一致');
  }
  return { systemPromptSha256: identity.system_prompt_sha256, toolsSha256: identity.tools_sha256,
    requests: requests.map(request => request.runtimeContext.sha256),
    requestPhases: requests.map((_, i) => requestPhases[i] ?? 'answer') };
}
