import { loadWordingHistory } from './runtime/wording-history.mjs';
import { Agent } from '@earendil-works/pi-agent-core';
import { createModels } from '@earendil-works/pi-ai';
import { readFile, mkdir, writeFile, rename, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { createTools } from './tools.mjs';
import { CONTRACT_SOURCE_COMMIT } from './source.mjs';
import { selectDataset, publicDataset } from './datasets.mjs';
import { createTextRedactor } from './runtime/text-stream.mjs';
import { configureModel } from './runtime/model-options.mjs';
import { queryProvider, publicModel, selectSummaryModel } from './models.mjs';
export { loadModelConfig } from './models.mjs';
import { createModelTiming } from './runtime/model-timing.mjs';
import { createModelReasoning } from './runtime/model-reasoning.mjs';
import { runtimePaths } from './runtime/settings.mjs';
import { createSourceRegistry, attachmentPrompt } from './runtime/sources.mjs';
import { citationIssues, citationMarkers, formatRegisteredCitations } from './runtime/citations.mjs';
import { addressCountRevision } from './runtime/resource-citations.mjs';
import { countryEventRevision } from './runtime/country-event-citations.mjs';
import { attachmentInfo } from './attachments.mjs';
import {
  createReportBridge,
  REPORT_INSTRUCTIONS,
  REPORT_INSTRUCTIONS_BEFORE_STYLE,
  PRE_RUN_LIMIT_REPORT_INSTRUCTIONS,
  reportToolBeforeRunLimits,
} from './reporting/chat-tool.mjs';
import { reportRequest as normalizeReportRequest } from './reporting/request.mjs';
import { turnTrace } from './runtime/trace.mjs';
import {
  CHAT_TOOL_LIMIT,
  CHAT_FINALIZE_AFTER,
  CHAT_FINALIZE_TOKENS,
  finalizationContext,
} from './runtime/chat-finalization.mjs';

const textOf = (message) =>
  (message?.content ?? [])
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
// 推理与正文共用输出额度；保留长度上限，不自动续写 length 结果。
const maxOutputTokens = 32768;
// Pi 要求 streamFn 用结束事件表达取消；停止后不再进入模型提供方。
function stoppedStream(model) {
  const message = {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    stopReason: 'aborted',
    errorMessage: '本轮已停止。',
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: 'error', reason: 'aborted', error: message };
    },
    async result() {
      return message;
    },
  };
}

export async function createDomeyeAgent({
  modelConfig,
  summaryModelConfig,
  datasetId,
  apiBaseUrl,
  docsConfig,
  historyDir = runtimePaths().historyDir,
  onEvent = () => {},
  onTrace,
  sdk,
  reportService,
}) {
  if (typeof historyDir !== 'string' || !historyDir.trim())
    throw new Error('须提供会话历史目录以保存模型推理与取证记录。');
  const dataset = selectDataset(datasetId, apiBaseUrl);
  apiBaseUrl = dataset.apiBaseUrl;
  const models = createModels();
  let provider = modelConfig.provider ?? 'deepseek';
  models.setProvider(queryProvider(provider));
  const known = models.getModel(provider, modelConfig.model);
  if (!known) throw new Error('锁定 Pi 版本未登记所配置的模型。');
  let { model, thinkingLevel } = configureModel(known, modelConfig);
  const summaryConfig = summaryModelConfig ?? selectSummaryModel({ models: [{ ...modelConfig, provider }] });
  let summaryModel;
  if (summaryConfig) {
    if (summaryConfig.provider !== 'deepseek' || summaryConfig.model !== 'deepseek-flash' ||
        typeof summaryConfig.apiKey !== 'string' || !summaryConfig.apiKey.trim())
      throw new Error('摘要模型须配置为 DeepSeek V4.1 Flash，并提供有效凭据。');
    models.setProvider(queryProvider('deepseek'));
    summaryModel = configureModel(models.getModel('deepseek', 'deepseek-flash'), {
      ...summaryConfig, thinkingLevel: 'high',
    }).model;
  }
  // 新请求统一读取当前交付，旧历史保留原来源；不引导用户寻找已移除的版本选择。
  const instructions = await readFile(new URL('./agent-instructions.md', import.meta.url), 'utf8');
  const dataPrompt = `\n\n本次数据：${dataset.label}。${dataset.description}
通过只读接口查询本项目已交付的结果，日期和覆盖范围以实际响应为准，版本也从对应响应取得。旧项目 55 天数据不在范围内。
页面使用最新交付，不切换数据批次。旧历史只供定位，当前结论仍核对本次响应。指标含义及使用条件按需用 docs 查阅。\n`;
  const baseSystemPrompt = instructions + dataPrompt;
  const systemPrompt = baseSystemPrompt + (reportService ? REPORT_INSTRUCTIONS : '');
  // 只兼容两版精确旧回答规则：答复写法调整前（data 中存档）及更早的新增 AS 列表规则前；数据、模型、工具和其他提示词差异仍须拒绝。
  // 存档或其前半段与登记摘要不符时不接受对应旧版，旧会话按绑定不同处理。
  const digest = (value) => createHash('sha256').update(value).digest('hex');
  const styleBefore = await readFile(
    new URL('./data/agent-instructions-2026-10-12.md', import.meta.url),
    'utf8',
  );
  const asListBefore = styleBefore.split('\n# AS 列表\n')[0];
  const previousBasePrompts =
    digest(styleBefore) === '35d23d7f1d345e6f863d4280091bd6cf0449cc62cc5f443ab64c6b6024535c50'
      ? [
          styleBefore,
          ...(digest(asListBefore) ===
          'b97d49a40e147ce80064c0f27fab0f06dceb595f2f268e5eb16bfebf68237312'
            ? [asListBefore]
            : []),
        ].map((text) => text + dataPrompt)
      : [];
  const compatiblePrompts = reportService
    ? [{ systemPrompt: baseSystemPrompt, withoutReport: true }]
    : [];
  for (const previousBasePrompt of previousBasePrompts) {
    compatiblePrompts.push({
      systemPrompt: previousBasePrompt + (reportService ? REPORT_INSTRUCTIONS_BEFORE_STYLE : ''),
    });
    if (reportService)
      compatiblePrompts.push({ systemPrompt: previousBasePrompt, withoutReport: true });
  }
  const apiSpecHash = createHash('sha256')
    .update(await readFile(new URL('./data/' + dataset.specFile, import.meta.url)))
    .digest('hex');
  const apiSourceSnapshot = dataset.apiSourceSnapshot
    ? JSON.parse(
        await readFile(new URL('./data/' + dataset.apiSourceSnapshot, import.meta.url), 'utf8'),
      )
    : null;
  let sessionId = randomUUID();
  let sdkSession,
    sdkStorageFailed = false,
    organizing = false;
  const continuedFrom = sdk?.importHistory?.id ?? sdk?.continuedFrom ?? null;
  const branchFrom = sdk?.branchFrom ?? null;
  const turns = [];
  let current,
    busy = false,
    toolCalls = 0,
    startedClock,
    modelTiming,
    modelObserver,
    modelReasoning;
  let canFinalize = false,
    toolAttempts = 0;
  let toolOrdinals = new Map();
  let textBlocks = new Map();
  let committing = false,
    committed = false,
    stopDuringCommit = false;
  const elapsed = () => Math.round((performance.now() - startedClock) * 1000) / 1000;
  const delta = (contentIndex, text) => {
    if (text && current && !current.cancelled && !current.failure) {
      modelTiming.first_public_text_ms ??= elapsed();
      onEvent({ type: 'answer_delta', messageId: modelTiming.id, contentIndex, text });
    }
  };
  const secrets = new Set([modelConfig.apiKey,summaryConfig?.apiKey].filter(Boolean));
  const redact = (value) =>
    JSON.parse(
      [...secrets].reduce(
        (text, key) => text.split(key).join('[已隐藏凭据]'),
        JSON.stringify(value),
      ),
    );
  // 更早的问答可能没有轮次标识；只在续聊副本补齐，避免恢复时把多条旧问答合并为一条。
  const importHistory = sdk?.importHistory
    ? {
        ...sdk.importHistory,
        turns: sdk.importHistory.turns.map((turn) => ({
          ...turn,
          id: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(turn?.id ?? '')
            ? turn.id
            : randomUUID(),
        })),
      }
    : undefined;
  const evidence = (type, value) => {
    if (current) current.events.push({ at: new Date().toISOString(), type, value: redact(value) });
  };
  let cite;
  const registered = await createTools({
    apiBaseUrl,
    specFile: dataset.specFile,
    docsConfig,
    onEvidence: evidence,
    cite: (kind, value) => cite?.(kind, value),
  });
  const reportBridge = reportService
    ? createReportBridge({
        service: reportService,
        current: () => current,
        turns: () => turns,
        sessionId: () => sessionId,
        cite: (...args) => cite(...args),
        redact,
      })
    : null;
  if (reportBridge) registered.tools.push(reportBridge.tool);
  // 诊断记录用摘要标识提示词与工具版本，便于按版本对比评测；不写入原文。
  const sha256 = (value) => createHash('sha256').update(value).digest('hex');
  const promptIdentity = {
    system_prompt_sha256: sha256(systemPrompt),
    api_spec_sha256: apiSpecHash,
    pi: '0.87.0',
    tools_sha256: sha256(
      JSON.stringify(
        registered.tools.map(({ name, description, parameters }) => ({
          name,
          description,
          parameters,
        })),
      ),
    ),
  };
  // 核心 Agent 默认只识别普通消息；必须使用 SDK 消息转换函数，整理摘要才会实际传给模型。
  const convertToLlm = sdk
    ? (await import('@earendil-works/pi-coding-agent')).convertToLlm
    : undefined;
  const agent = new Agent({
    convertToLlm,
    initialState: { systemPrompt, model, thinkingLevel, tools: registered.tools },
    streamFn: (selected, context, options) => {
      if (options?.signal?.aborted || current?.cancelled || current?.failure)
        return stoppedStream(selected);
      if (organizing && !summaryModel) {
        current.summaryModelUnavailable = true;
        throw new Error('摘要模型 DeepSeek V4.1 Flash 未配置。');
      }
      const requestModel = organizing ? summaryModel : selected;
      const requestKey = organizing ? summaryConfig.apiKey : modelConfig.apiKey;
      const finalizing = current.finalization?.state === 'running';
      if (finalizing) {
        const projected = finalizationContext({
          systemPrompt,
          turn: current,
          previousQuestions: turns.slice(0, -1).map((turn) => turn.question),
          canUseSource: registered.canUseSource,
        });
        context = projected.context;
        current.finalization.includedSources = projected.included;
        current.finalization.excludedSources = projected.excluded;
      }
      modelTiming = {
        id: current.timings.models.length + 1,
        provider: requestModel.provider,
        model: requestModel.id,
        phase: organizing ? 'context' : finalizing ? 'finalization' : 'answer',
        started_ms: elapsed(),
        first_token_ms: null,
        first_text_ms: null,
        first_public_text_ms: null,
        ended_ms: null,
      };
      current.timings.models.push(modelTiming);
      modelObserver = createModelTiming(modelTiming, elapsed);
      modelReasoning = createModelReasoning(modelTiming.id, requestKey);
      current.reasoning.push(modelReasoning.record);
      textBlocks = new Map();
      if (!organizing) onEvent({ type: 'answer_start', messageId: modelTiming.id });
      const stream = models.streamSimple(requestModel, context, {
        ...options,
        apiKey: requestKey,
        maxTokens: organizing
          ? options.maxTokens
          : finalizing
            ? Math.min(CHAT_FINALIZE_TOKENS, maxOutputTokens)
            : maxOutputTokens,
        // 摘要固定为 Flash high；仅普通问答的预算收尾使用 low。
        ...(organizing
          ? { reasoning: 'high' }
          : finalizing && selected.provider === 'deepseek' ? { reasoning: 'low' } : {}),
        ...(sdk || finalizing ? { maxRetries: 0 } : {}),
        fetch: modelObserver.wrapFetch(options?.fetch ?? globalThis.fetch),
      });
      if (!organizing) return stream;
      // 摘要也经过同一模型入口并记录用量；摘要正文和推理不作为公开回答增量。
      return {
        async result() {
          const source = await stream;
          for await (const event of source) {
            modelObserver.observe(event);
            modelReasoning.observe(event);
          }
          const message = await source.result();
          modelTiming.ended_ms = elapsed();
          modelTiming.stop_reason = message.stopReason;
          modelObserver.finish(message);
          modelReasoning.finish(message);
          evidence('context_model', { provider:requestModel.provider,model:requestModel.id,stopReason: message.stopReason, usage: message.usage });
          if (message.stopReason !== 'stop' || !textOf(message).trim())
            throw new Error('模型未返回完整的上下文摘要。');
          return message;
        },
      };
    },
    sessionId,
    toolExecution: 'sequential',
    beforeToolCall: async ({ toolCall }, signal) => {
      if (signal?.aborted)
        return { block: true, reason: '本轮已停止；当前取数未完成。', terminate: true };
      if (citationRevisions > 0) {
        if (current) current.failure = '引用改写时仍请求调用工具，本轮未发布。';
        return { block: true, reason: '本次只改写引用，未执行新的工具调用。', terminate: true };
      }
      const ordinal = toolOrdinals.get(toolCall.id) ?? ++toolAttempts;
      if (canFinalize && ordinal > CHAT_FINALIZE_AFTER)
        return { block: true, reason: '本轮工具额度已进入收尾；该调用未执行。', terminate: true };
      if (ordinal > CHAT_TOOL_LIMIT) {
        if (current) current.failure = '本轮超过工具调用上限，取数未完成。';
        return { block: true, reason: '本轮超过工具调用上限；当前取数未完成。', terminate: true };
      }
      toolCalls++;
    },
  });
  if (sdk) {
    const { attachPiSession } = await import('./runtime/pi-session.mjs');
    const toolBindings = registered.tools.map(({ name, description, parameters }) => ({
      name,
      description,
      parameters,
    }));
    if (reportService)
      for (const base of previousBasePrompts) {
        compatiblePrompts.push({
          systemPrompt: base + PRE_RUN_LIMIT_REPORT_INSTRUCTIONS,
          tools: toolBindings.map(reportToolBeforeRunLimits),
        });
      }
    // 固定数据简化前的精确提示词与 execute 说明只用于旧会话身份匹配。
    // 保留转录和原引用；实际执行始终使用当前工具，不启用旧恢复策略。
    const fixedBefore = await readFile(new URL('./data/agent-instructions-2026-10-14.md', import.meta.url), 'utf8');
    const executeBefore = await readFile(new URL('./data/execute-description-2026-10-14.md', import.meta.url), 'utf8');
    if (digest(fixedBefore) === '7d58fb58e9f8aa9897185e204eced13c77c92833c754e95e76ebe10fcfe0b1ca' &&
        digest(executeBefore) === '0f05a89a3f41fa873bdedf955558b38bd7f76dfbb604bf980801d371aa7913f4') {
      const legacyPrompts = [...compatiblePrompts,
        { systemPrompt: fixedBefore + dataPrompt + (reportService ? REPORT_INSTRUCTIONS : '') },
        ...(reportService ? [{ systemPrompt: fixedBefore + dataPrompt, withoutReport: true }] : [])];
      for (const previous of legacyPrompts) compatiblePrompts.push({
        ...previous,
        tools: (previous.tools ?? toolBindings).map(tool => tool.name === 'execute'
          ? { ...tool, description: executeBefore } : tool),
      });
    }
    const wordingHistory = await loadWordingHistory();
    compatiblePrompts.push(...(wordingHistory?.compatiblePrompts({
      datasetId: dataset.id, report: Boolean(reportService), systemPrompt,
      tools: toolBindings,
    }) ?? []));
    try {
      sdkSession = await attachPiSession({
        agent,
        tools: registered.tools,
        systemPrompt,
        historyDir,
        modelConfig,
        summaryModelConfig:summaryConfig,
        compatiblePrompts,
        resumeFile: sdk.resumeFile,
        forkTurnId: sdk.forkTurnId,
        importHistory: importHistory ? redact(importHistory) : undefined,
        onEvidence: evidence,
        binding: {
          dataset: publicDataset(dataset),
          apiBaseUrl,
          apiSpecHash,
          apiSourceSnapshot,
          systemPrompt,
          provider,
          model: model.id,
          baseUrl: model.baseUrl,
          thinkingLevel,
          maxOutputTokens,
          tools: toolBindings,
        },
      });
      sessionId = sdkSession.id;
      turns.push(...sdkSession.turns);
    } catch (error) {
      await registered.close();
      throw error;
    }
  }
  // 保留 SDK 的落盘与上下文刷新钩子，只对收尾这一请求关闭执行能力。
  const prepareRequest = agent.prepareRequest,
    finishTurn = agent.finishTurn;
  let citationRevisions = 0;
  const availableCitationSources = () => {
    const sources = turns.flatMap(turn => turn.sources ?? []);
    return current?.finalization
      ? sources.filter(source => current.finalization.includedSources?.includes(source.id))
      : sources;
  };
  agent.prepareRequest = async (request, signal) => {
    const prepared = await prepareRequest?.(request, signal);
    if (current?.finalization?.state !== 'pending') return prepared;
    current.finalization.state = 'running';
    return { ...prepared, context: { ...(prepared?.context ?? request.context), tools: [] } };
  };
  agent.finishTurn = async (turn, signal) => {
    const decision = await finishTurn?.(turn, signal);
    if (current?.finalization?.state === 'running') {
      const complete =
        turn.message.stopReason === 'stop' &&
        textOf(turn.message).trim() &&
        !turn.message.content.some((part) => part.type === 'toolCall');
      current.finalization.state = current.cancelled
        ? 'cancelled'
        : complete
          ? 'completed'
          : 'failed';
      if (!complete && !current.cancelled) {
        current.finalizationError = true;
        current.failure = '本轮未能完成回答，请缩小问题范围后重试。';
      }
      return { action: 'end' };
    }
    if (!canFinalize && toolAttempts > CHAT_TOOL_LIMIT) {
      current.failure = '本轮超过工具调用上限，取数未完成。';
      return { action: 'end' };
    }
    if (
      canFinalize &&
      toolAttempts >= CHAT_FINALIZE_AFTER &&
      !signal?.aborted &&
      !current?.cancelled &&
      !current?.failure
    ) {
      current.finalization = {
        reason: 'tool_budget',
        state: 'pending',
        toolLimit: CHAT_TOOL_LIMIT,
        attemptedTools: toolAttempts,
        executedTools: toolCalls,
      };
      evidence('budget_finalization', {
        state: 'pending',
        attemptedTools: toolAttempts,
        executedTools: toolCalls,
      });
      return { action: 'continue' };
    }
    if (turn.message.stopReason === 'stop' && !turn.message.content.some(part => part.type === 'toolCall') &&
        !signal?.aborted && !current?.cancelled && !current?.failure) {
      const sources = availableCitationSources();
      const draft = redact(textOf(turn.message));
      const invalid = citationIssues(formatRegisteredCitations(draft, sources).text, sources);
      if (invalid.length) {
        const resourceAttribution = invalid.some(issue=>issue.kind==='resource_attribution');
        const eventObservation = invalid.some(issue=>issue.kind==='event_observation');
        const unsupportedBasis = resourceAttribution || eventObservation;
        evidence('answer_citation_check', { state: 'invalid', revision: citationRevisions,
          answerSha256: sha256(draft),
          markers: invalid.map(({ id, canonical, kind, asn }) => ({ id, canonical, kind, asn })) });
        if (citationRevisions === 0 && !current.finalization) {
          citationRevisions++;
          const recent = new Set(turns.slice(-4).flatMap(item => (item.sources ?? []).map(source => source.id)));
          const references = [], seen = new Set();
          let size = 0;
          for (const source of [...sources].reverse()) {
            if (!recent.has(source.id) || seen.has(source.id)) continue;
            const reference = { citation: `[来源:${source.id}]`, title: source.title, locator: source.locator };
            const length = JSON.stringify(reference).length;
            if (size + length > 8192) continue;
            references.push(reference); seen.add(source.id); size += length;
          }
          const cited = new Set(citationMarkers(draft).filter(marker=>marker.intent==='citation').map(marker=>marker.id));
          const citedThisTurn = current.sources.filter(source=>cited.has(source.id));
          const addressRevision = resourceAttribution
            ? addressCountRevision(citedThisTurn, current.sources)
            : '';
          const eventRevision = eventObservation
            ? countryEventRevision(citedThisTurn)
            : '';
          agent.steer({ role: 'user', timestamp: Date.now(), content:
            (unsupportedBasis
              ? '答复中的一处判断缺少来源支持，刚才的草稿尚未发布。请根据实际响应改写一次答复。'
              : '服务程序检查发现答复中的引用未核对通过，刚才的草稿尚未发布。请核对已读取的原文，改写一次答复。') +
            '这次只改写，不再调用工具或取数。未在当前上下文保留完整原文的来源，不用于补写事实。' +
            '保留已核实的事实和计算，只使用实际支持结论的来源；不能按编号相似程度猜测或替换。' +
            '从工具结果的 citation 字段逐字复制完整引用，含半角方括号和原编号，冒号前必须是中文“来源”。没有可用来源时不添加引用，不输出示例编号。' +
            (invalid.some(issue=>issue.kind==='as_detail')
              ? 'AS 明细表每行引用该 AS 的实际记录，不将多个不同 AS 的引用堆在表后。'
              : '') +
            (resourceAttribution
              ? '分别给出两种读数、算法和来源。说明：Feature 响应没有返回它统计的前缀名单，无法确定这次差额由哪些前缀造成。不要把国家采样的前缀代入 Feature 的实际读数。举例时用“假如两边都统计一个 /25”开头；这是换算例子，不能用它解释这次的实际差额。'
              : '') +
            (eventObservation
              ? '国家事件仍未关闭，只能说到这条记录自己的最后观察时点。保留已核实的开始和发现时间。不要把数据截止当成事件状态的时点，也不要用它计算持续时间。'
              : '') +
            '没有支持的内容就明确说尚未取得依据。以下列出发现的问题和部分近期来源，目录本身不能证明结论：\n' +
            JSON.stringify({issues:invalid, sources:references}) +
            (addressRevision
              ? '\n以下三段来自本轮已核对的时点和业务定义。用这三段替换原稿里关于这两种地址量的解释，不添加差额归因。若问题还有其他要求，保留已核实的其他内容。\n'+addressRevision
              : '') +
            (eventRevision
              ? '\n下段来自这条事件的实际记录。用它替换原稿对持续状态和时长的说明。\n'+eventRevision
              : '') });
          return { action: 'continue' };
        }
        current.failure = unsupportedBasis
          ? '答复中的依据仍未核对通过，本轮未发布。'
          : '答复中的引用仍未核对通过，本轮未发布。';
        return { action: 'end' };
      }
    }
    return decision;
  };
  agent.subscribe((event) => {
    if (event.type === 'message_update' && current && modelTiming) {
      const part = event.assistantMessageEvent;
      modelObserver.observe(part);
      modelReasoning.observe(part);
      if (part.type === 'text_delta' && part.delta && !current.cancelled && !current.failure) {
        modelTiming.first_text_ms ??= elapsed();
        if (!textBlocks.has(part.contentIndex))
          textBlocks.set(part.contentIndex, createTextRedactor(modelConfig.apiKey));
        delta(part.contentIndex, textBlocks.get(part.contentIndex).push(part.delta));
      }
    }
    if (event.type === 'tool_execution_start')
      evidence(event.type, {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.args,
      });
    if (event.type === 'message_end') {
      const message = { ...event.message };
      // SDK 会在 beforeToolCall 前拒绝未知工具或无效参数，因此按产出的全部尝试计预算。
      if (message.role === 'assistant' && current && !organizing)
        for (const part of message.content ?? [])
          if (part.type === 'toolCall') toolOrdinals.set(part.id, ++toolAttempts);
      if (message.role === 'assistant') modelReasoning?.finish(message);
      if (Array.isArray(message.content))
        message.content = message.content.filter((part) => part.type !== 'thinking');
      evidence('message', message);
      if (message.role === 'assistant' && current && modelTiming) {
        modelTiming.ended_ms = elapsed();
        modelTiming.stop_reason = message.stopReason;
        modelObserver.finish(message);
        if (message.stopReason === 'stop' && !current.cancelled && !current.failure) {
          for (const [index, redactor] of textBlocks) delta(index, redactor.finish());
        }
        textBlocks.clear();
        onEvent({
          type: 'answer_end',
          messageId: modelTiming.id,
          stopReason: current.cancelled ? 'aborted' : message.stopReason,
        });
      }
    }
    // 正文是尚未完成的预览；正常结束并保存后才确认最终答案。思考不转发。
    if (event.type === 'tool_execution_start' || event.type === 'tool_execution_end') {
      if (current) {
        if (event.type === 'tool_execution_start')
          current.timings.tools.push({
            id: event.toolCallId,
            name: event.toolName,
            started_ms: elapsed(),
            ended_ms: null,
          });
        else {
          const timing = current.timings.tools.find((item) => item.id === event.toolCallId);
          if (timing) {
            timing.ended_ms = elapsed();
            timing.is_error = Boolean(event.isError);
          }
        }
      }
      onEvent({
        type: event.type,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        isError: event.isError,
      });
    }
  });
  async function save() {
    await mkdir(historyDir, { recursive: true, mode: 0o700 });
    // 准备阶段只写同目录临时文件；取消可更换待提交快照，不先发布 completed 再补写。
    const target = resolve(historyDir, sessionId + '.json'),
      temporary = resolve(historyDir, sessionId + '.' + randomUUID() + '.tmp');
    const snapshot = () =>
      JSON.stringify(
        {
          id: sessionId,
          provider,
          model: model.id,
          model_selection: publicModel({ provider, model: model.id }),
          pi: '0.87.0',
          api_base_url: apiBaseUrl,
          model_options: { thinking_level: thinkingLevel, max_output_tokens: maxOutputTokens },
          agent_instructions: systemPrompt,
          answer_review: { enabled: false },
          dataset: { ...publicDataset(dataset), source_run: dataset.sourceRun },
          source_commit: dataset.apiSourceCommit,
          api_source_snapshot: apiSourceSnapshot,
          api_spec_sha256: apiSpecHash,
          contract_source_commit: CONTRACT_SOURCE_COMMIT,
          tool_definitions: (sdkSession ? agent.state.tools : registered.tools).map(
            ({ name, label, description, parameters }) => ({
              name,
              label,
              description,
              parameters,
            }),
          ),
          ...(sdkSession
            ? {
                sdk: {
                  engine: 'pi-coding-agent',
                  session_file: sdkSession.file,
                  skills: sdkSession.skills,
                },
                continued_from: continuedFrom,
                branch_from: branchFrom,
                context: contextState(),
              }
            : {}),
          tools: sdkSession
            ? agent.state.tools.map((tool) => tool.name)
            : ['docs', 'search', 'execute'],
          turns,
        },
        null,
        2,
      ) + '\n';
    try {
      const cancelledBeforePrepare = Boolean(current?.cancelled);
      if (sdkSession && current) sdkSession.saveTurn(redact(current));
      else if (sdkSession) sdkSession.checkpoint(turns.at(-1));
      await writeFile(temporary, snapshot(), { mode: 0o600, flag: 'wx' });
      // 取消是单向状态转换，只在提交前重做一次准备；准备失败不会覆盖正式历史。
      if (current?.cancelled && !cancelledBeforePrepare) {
        if (sdkSession) sdkSession.saveTurn(redact(current));
        await writeFile(temporary, snapshot(), { mode: 0o600 });
      }
      committing = true;
      await rename(temporary, target);
      // 原子替换成功是提交点；同步锁定完成状态，之后的停止不能倒改已提交状态。
      committed = true;
    } finally {
      committing = false;
      try {
        await unlink(temporary);
      } catch (error) {
        if (error.code !== 'ENOENT')
          evidence('history_prepare_cleanup_failed', { message: error.message });
      }
    }
  }
  function stop() {
    if (committed) return;
    if (committing) {
      stopDuringCommit = true;
      if (current) current.stop_requested_at ??= new Date().toISOString();
      evidence('stop_requested_during_history_commit', { requested_ms: elapsed() });
      return;
    }
    if (current) {
      current.stop_requested_at ??= new Date().toISOString();
      current.cancelled = true;
      current.answer = '';
      current.timings.final_message_id = null;
      current.timings.final_first_text_ms = null;
      if (current.status !== 'failed') current.status = 'cancelled';
      if (modelTiming)
        onEvent({ type: 'answer_end', messageId: modelTiming.id, stopReason: 'aborted' });
    }
    agent.abort();
    agent.clearAllQueues?.();
    sdkSession?.stop();
  }
  function contextState() {
    return {
      compactions: sdkSession?.context().compactions ?? 0,
      organizing,
      continuedFrom,
      branchFrom,
      historyMode: continuedFrom ? 'imported' : 'full',
    };
  }
  const prepareQuestion = (question, request) => {
    if (request) {
      if (!reportBridge) throw new Error('报告服务暂时不可用，请稍后重试。');
      if (
        request.action === 'revise' &&
        !turns.some((turn) => (turn.reports ?? []).some((item) => item.id === request.reportId))
      )
        throw new Error('请在生成这份报告的会话中继续修改。');
      return {
        prompt: `用户已确认${request.action === 'revise' ? '修订所选报告，原稿保留' : '生成图文报告'}。请使用 report 工具执行；需求不清楚时先追问，不猜测时间或对象。页面确认的设置（优先于模型推断）：${JSON.stringify(request)}\n用户要求：${question}`,
      };
    }
    const command = /^\/report(?:\s+([\s\S]*))?$/.exec(question);
    if (command && reportBridge)
      return {
        prompt:
          '请根据当前对话生成一份图文报告。' +
          (command[1]?.trim()
            ? '具体要求：' + command[1].trim()
            : '请结合此前明确的主题和范围；主题不明确时先询问。'),
      };
    return sdk?.skillCommands ? sdkSession.preparePrompt(question) : { prompt: question };
  };
  // 新建时即保存空记录；不等首轮回答，以便刷新和重启后仍找到同一会话。
  if (sdkSession && (!sdk.resumeFile || sdk.forkTurnId)) {
    try {
      await save();
    } catch (error) {
      sdkSession.dispose();
      await registered.close();
      throw error;
    }
  }
  return {
    id: sessionId,
    dataset: publicDataset(dataset),
    get running() {
      return busy;
    },
    get context() {
      return contextState();
    },
    get model() {
      return publicModel({ provider, model: model.id });
    },
    get skills() {
      return sdk?.skillCommands
        ? sdkSession.skills.map(({ name, description }) => ({
            name,
            description,
            label: name === 'bgp-event-report' ? 'BGP 事件分析' : name,
            command: '/skill:' + name,
          }))
        : [];
    },
    validateQuestion: (question, options = {}) => {
      prepareQuestion(question, normalizeReportRequest(options.reportRequest));
    },
    async setModel(nextConfig) {
      if (!sdkSession) throw new Error('当前会话不支持切换模型。');
      if (busy || sdkStorageFailed) throw new Error('请等待本轮及历史保存完成后再切换模型。');
      const previous = { modelConfig, provider, model, thinkingLevel };
      models.setProvider(queryProvider(nextConfig.provider));
      const known = models.getModel(nextConfig.provider, nextConfig.model);
      if (!known) throw new Error('锁定 Pi 版本未登记所选模型。');
      const next = configureModel(known, nextConfig);
      busy = true;
      // 仅改变下一轮模型；保留消息和原轮次身份，转录与业务快照共同保存后才确认切换。
      try {
        secrets.add(nextConfig.apiKey);
        await sdkSession.switchModel({ ...next, apiKey: nextConfig.apiKey });
        modelConfig = nextConfig;
        provider = nextConfig.provider;
        model = next.model;
        thinkingLevel = next.thinkingLevel;
        await save();
      } catch (error) {
        ({ modelConfig, provider, model, thinkingLevel } = previous);
        try {
          await sdkSession.switchModel({ model, thinkingLevel, apiKey: modelConfig.apiKey });
          sdkSession.checkpoint(turns.at(-1));
        } catch {
          sdkStorageFailed = true;
        }
        throw error;
      } finally {
        busy = false;
      }
    },
    ...(sdkSession ? { sdk: { sessionFile: sdkSession.file, skills: sdkSession.skills } } : {}),
    async ask(question, { attachments = [], reportRequest } = {}) {
      // 1. 检查会话状态并建立本轮记录；busy 持续到历史保存结束。
      if (sdkStorageFailed) throw new Error('SDK 历史保存失败，须先核查记录再创建新会话。');
      if (busy) throw new Error('当前回答或记录保存尚未结束，请先等待或停止。');
      const request = normalizeReportRequest(reportRequest),
        prepared = prepareQuestion(question, request),
        attachmentMetadata = attachments.map(attachmentInfo);
      busy = true;
      committing = false;
      committed = false;
      stopDuringCommit = false;
      startedClock = performance.now();
      modelTiming = undefined;
      modelReasoning = undefined;
      textBlocks = new Map();
      const turn = {
        id: randomUUID(),
        question,
        reportRequest: request,
        attachments: attachmentMetadata,
        sources: [],
        model: publicModel({ provider, model: model.id }),
        skill: prepared.skill?.name ?? null,
        started_at: new Date().toISOString(),
        status: 'running',
        events: [],
        reasoning: [],
        timings: {
          clock: 'monotonic_ms_since_turn_start',
          models: [],
          tools: [],
          generation_end_ms: null,
          save_started_ms: null,
          save_finished_ms: null,
          final_message_id: null,
          final_first_text_ms: null,
        },
      };
      current = turn;
      turns.push(turn);
      toolCalls = 0;
      toolAttempts = 0;
      toolOrdinals = new Map();
      citationRevisions = 0;
      canFinalize = !request && !prepared.skill;
      try {
        // 2. 准备本轮来源和模型输入，必要时整理已有上下文。
        cite = createSourceRegistry(turn.sources, redact);
        prepared.prompt += attachmentPrompt(attachments, cite);
        if (reportBridge) prepared.prompt += await reportBridge.promptContext();
        registered.beginTurn?.();
        if (prepared.skill) evidence('skill_invoked', prepared.skill);
        if (sdkSession && sdk.longContext) {
          const before = sdkSession.context(prepared.prompt),
            capacity = before.window - maxOutputTokens - 8192,
            limit = Math.min(100000, Math.floor(before.window * 0.65), capacity);
          // 本轮输入本身无法通过整理历史缩小；空会话也没有可整理的内容。
          if (before.inputTokens > capacity) {
            turn.inputError = true;
            throw new Error(
              '本轮问题与附件超出上下文容量，请拆分附件或缩短问题后重发；原始记录已保留。',
            );
          }
          if (before.hasHistory && before.tokens > limit) {
            organizing = true;
            onEvent({ type: 'context', state: 'organizing' });
            try {
              await sdkSession.compact();
              const after = sdkSession.context(prepared.prompt);
              evidence('context_compacted', {
                before: before.tokens,
                after: after.tokens,
                compactions: after.compactions,
              });
              turn.contextCompacted = true;
              if (after.tokens > before.window - maxOutputTokens - 8192)
                throw new Error('整理后仍超出本轮上下文容量，请缩小问题范围；原始记录已保留。');
              onEvent({ type: 'context', state: 'ready' });
            } catch (error) {
              turn.contextError = true;
              onEvent({ type: 'context', state: 'failed' });
              throw new Error(
                '上下文整理未完成，原始记录已保留，可再次发送问题。' + (error.message ?? ''),
              );
            } finally {
              organizing = false;
            }
          }
        }
        // 3. 交给 Pi 执行模型与工具循环，结束后读取本轮新增消息。
        if (turn.cancelled) throw new Error('本轮已停止。');
        const first = agent.state.messages.length;
        if (sdkSession)
          await sdkSession.prompt(prepared.prompt, { skill: Boolean(prepared.skill) });
        else await agent.prompt(prepared.prompt);
        // 4. 判定回答是否完整，再处理来源和展示内容。
        const messages = agent.state.messages.slice(first);
        const last = [...messages].reverse().find((message) => message.role === 'assistant');
        const endedNormally =
          last?.stopReason === 'stop' &&
          !(last.content ?? []).some((part) => part.type === 'toolCall');
        const draft = endedNormally && !turn.cancelled && !turn.failure ? redact(textOf(last)) : '';
        const sources = draft ? availableCitationSources() : [];
        const formatted = formatRegisteredCitations(draft, sources);
        turn.answer = formatted.text;
        const remainingIssues = turn.answer ? citationIssues(turn.answer, sources) : [];
        if (remainingIssues.length) {
          if (turn.finalization) turn.finalizationError = true;
          turn.failure = remainingIssues.some(issue=>['resource_attribution','event_observation'].includes(issue.kind))
            ? '答复中的依据未核对通过，本轮未发布。'
            : '回答引用了尚未确认可用的来源，本轮未发布。';
          turn.answer = '';
          if (turn.finalization) turn.finalization.state = 'failed';
        }
        turn.stopReason = last?.stopReason;
        if (turn.cancelled) {
          turn.status = 'cancelled';
        } else if (turn.failure) {
          turn.status = 'failed';
        } else if (last?.stopReason === 'aborted') {
          turn.status = 'cancelled';
        } else if (!endedNormally || !turn.answer) {
          turn.status = 'failed';
        } else {
          turn.status = 'completed';
        }
        if (turn.status === 'completed') {
          if (formatted.sourceIds.length) evidence('answer_citation_format', {
            originalSha256: sha256(draft), formattedSha256: sha256(formatted.text),
            sourceIds: formatted.sourceIds,
          });
          // 跨轮引用沿用原快照，不能重新读取后把新版本伪装成旧依据。
          for (const previous of turns.slice(0, -1))
            for (const source of previous.sources ?? [])
              if (
                turn.answer.includes(`[来源:${source.id}]`) &&
                !turn.sources.some((item) => item.id === source.id)
              )
                turn.sources.push(structuredClone(source));
          // 仅在正常完成后合并程序补充的说明；沿用同一次原子保存和最终发布，失败／停止仍清空答复。
          const presentation = registered.finalizeAnswer?.(turn.answer);
          if (presentation) {
            turn.answer = redact(presentation.text);
            turn.presentation = {
              bindings: presentation.bindings,
              excluded: presentation.excluded,
              semanticReview: presentation.semanticReview,
            };
          }
          if (turn.finalization)
            turn.answer +=
              '\n\n本次查询次数已用完，部分结果尚未取得。';
        }
        if (turn.status === 'completed' && modelTiming) {
          turn.timings.final_message_id = modelTiming.id;
          turn.timings.final_first_text_ms = modelTiming.first_public_text_ms;
        }
        if (turn.failure) turn.error = turn.failure;
        else if (last?.stopReason === 'length')
          turn.error = '模型输出达到长度限制，本轮未完整回答。';
        else if (turn.status === 'failed') turn.error = '本轮未取得正常结束的完整回答。';
        if (agent.state.errorMessage && !turn.failure)
          turn.error = redact(agent.state.errorMessage);
      } catch (error) {
        turn.status = turn.cancelled ? 'cancelled' : 'failed';
        turn.error = redact(error.message);
        if (turn.finalization) {
          turn.finalization.state = turn.cancelled ? 'cancelled' : 'failed';
          turn.finalizationError = !turn.cancelled;
        }
      } finally {
        // 5. 成功、失败和取消均尝试保存；保存失败会撤销完成状态。
        // 断流或取消没有完整结束消息时，也保留已经收到的推理并标为不完整。
        modelReasoning?.finish();
        if (turn.cancelled || turn.status === 'failed') turn.answer = '';
        turn.timings.generation_end_ms = elapsed();
        turn.completed_at = new Date().toISOString();
        try {
          turn.timings.save_started_ms = elapsed();
          await save();
        } catch (error) {
          sdkStorageFailed = Boolean(sdkSession);
          if (stopDuringCommit) turn.cancelled = true;
          turn.status = 'failed';
          turn.answer = '';
          turn.error = '历史记录保存失败：' + redact(error.message);
        } finally {
          // 落盘结束时间只能在写入返回后测得，随本轮返回；磁盘快照该值保持 null。
          turn.timings.save_finished_ms = elapsed();
          if (turn.status !== 'completed') {
            turn.timings.final_message_id = null;
            turn.timings.final_first_text_ms = null;
          }
          if (stopDuringCommit)
            evidence('stop_during_history_commit', { committed, status: turn.status });
          current = null;
          busy = false;
          textBlocks.clear();
        }
      }
      // 6. 保存完成后才确认最终回答；诊断输出不阻塞业务结果。
      if (turn.status === 'completed') onEvent({ type: 'answer_final', text: turn.answer });
      // 诊断记录在本轮状态确定后生成，不等待写入；记录或写入失败只丢弃该条。
      if (onTrace) {
        try {
          const pending = onTrace(
            turnTrace(turn, {
              sessionId,
              identity: {
                provider,
                model: model.id,
                thinking_level: thinkingLevel,
                ...promptIdentity,
              },
            }),
          );
          pending?.catch?.(() => {});
        } catch {
          /* 诊断记录不影响回答。 */
        }
      }
      return turn;
    },
    stop,
    close: async () => {
      stop();
      await agent.waitForIdle();
      sdkSession?.dispose();
      await registered.close();
    },
    get turns() {
      return structuredClone(turns).map((turn, index) =>
        busy && index === turns.length - 1
          ? { ...turn, answer: '', status: current?.cancelled ? 'cancelled' : 'running' }
          : turn,
      );
    },
  };
}
