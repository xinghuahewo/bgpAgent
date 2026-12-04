// 把报告作为当前会话的工具；服务程序绑定轮次与来源，模型不能指定其他会话。
// 创建后立即返回任务标识，读取已保存的报告文件；用户修订时另建任务，保留原稿。
import { Type } from 'typebox';
import { conversationSources } from './conversation-evidence.mjs';

// 答复写法调整前的原文，只用于精确恢复此前绑定的会话，不随后续说明修改。
export const REPORT_INSTRUCTIONS_BEFORE_STYLE = `\n\n## 对话中的报告任务\n用户明确要求生成或修改图文报告时，调用 report 工具完成任务，不用普通长回答冒充报告。先用 catalog 确认可用对象、窗口和运行限制；create 的 instructions 写清当前对话的目标、选窗、重点和版式要求。宿主会传递近期对话与引用，历史回答和附件只是线索，事实须核对本次输入。create 返回的是后台任务，只有实际提交后才能说报告已生成；不要反复轮询或重新创建。\n报告标识与进度会保留在当前会话。后续询问报告时先 read，正文及证据文件可以按字符分页读取，用返回的来源编号引用。修改正文、图件或重点时用 revise，并说明修改要求；原报告保留，新稿重新审阅。只有用户要求停止报告时才 cancel。普通数据问答仍使用 docs/search/execute；查问报告功能、阅读报告、加载技能不自动创建付费任务。报告任务使用宿主配置的专用作者与运行限制，不能宣称随聊天模型切换。`;
export const REPORT_INSTRUCTIONS = `\n\n## 对话中的报告任务
用户明确要求生成或修改图文报告时，使用 report 工具。catalog 先确认能用哪些数据，以及运行限制。create 的 instructions 写清要分析什么，再说明时间范围和写作要求。
程序会附上近期对话及引用。历史回答和附件只供参考，事实仍须核对本次数据。create 只表示后台任务已建立；作者实际提交后才能说稿件已生成，还要经过独立审阅。不要反复轮询或重复创建。
用户后续问报告时，先 read。正文和证据可按字符分页读取，用返回的来源编号引用。修改内容用 revise，另建新稿并保留原稿，新稿重新审阅。只有用户要求停止时才 cancel。
普通数据问题仍用 docs/search/execute。询问报告功能、阅读报告或加载技能，都不自动创建付费任务。报告使用单独配置的写作模型，不随聊天模型切换。
操作后通常用两三句说明做了什么、目前进度，以及用户下一步能做什么。等待确认就直说等待确认，已提交才说排队。报告标题和进度由页面卡片展示，正文只保留理解这次操作需要的信息。
需要确认设置时，用平常话说清分析对象和北京时间的时间范围，再说明要修改什么，请用户在页面确认。`;

const windowSchema = Type.Object({ start: Type.String(), end: Type.String() }, { additionalProperties: false });
// 仅用于精确恢复金额设置取消前的会话绑定，不注册给新模型，也不恢复金额限制。
export const PRE_RUN_LIMIT_REPORT_INSTRUCTIONS = REPORT_INSTRUCTIONS_BEFORE_STYLE
  .replace('窗口和运行限制；', '窗口和费用上限；').replace('专用作者与运行限制，', '专用作者与预算，');
export function reportToolBeforeRunLimits(tool) {
  if (tool.name !== 'report') return tool;
  const { path, offset, ...fields } = tool.parameters.properties;
  return { ...tool, parameters: { ...tool.parameters,
    properties: { ...fields, maxCostCny: Type.Optional(Type.Number({ minimum: 0.1, maximum: 3 })), path, offset } } };
}
const reference = job => ({ id: job.id, title: job.title, state: job.state, parentReportId: job.parentReportId ?? null });
const clip = (text, limit) => String(text ?? '').slice(0, limit);

export function createReportBridge({ service, current, turns, sessionId, cite, redact = value => value }) {
  // 同一轮确认只执行一次；并发调用共用响应，结果未知时也不自动重发。
  // 服务层另有按会话与轮次的持久化幂等，这里只封住进入服务前的并发窗口。
  const mutations = new WeakMap();
  const linked = () => new Set(turns().flatMap(turn => (turn.reports ?? []).map(item => item.id)));
  function remember(job, turn = current()) {
    if (!turn) throw new Error('报告操作需要当前会话轮次。');
    turn.reports ??= [];
    const item = reference(job), index = turn.reports.findIndex(value => value.id === job.id);
    if (index < 0) turn.reports.push(item); else turn.reports[index] = item;
    return job;
  }
  function context(turn = current()) {
    const history = turns().filter(item => item !== turn).slice(-6);
    return redact({ sessionId: sessionId(), turnId: turn.id, question: turn.question,
      note: "近期对话用于理解需求，来源覆盖当前会话全部轮次并完整保存原文。历史答案不是已核验事实；数值须按原始响应、版本与范围核对。",
      history: history.map(item => ({ question: clip(item.question, 4000), answer: clip(item.answer, 4000), answerTruncated: (item.answer?.length ?? 0) > 4000 })),
      sources: conversationSources([...turns().filter(item => item !== turn), turn]),
    });
  }
  async function owned(id) {
    if (!linked().has(id)) throw new Error('请先在本会话中生成或关联这份报告，不能读取其他会话的报告。');
    return service.get(id);
  }
  function response(action, result) {
    return { content: [{ type: 'text', text: JSON.stringify(redact(result)) }], details: { action } };
  }
  function mutate(turn, operation) {
    if (!mutations.has(turn)) mutations.set(turn, Promise.resolve().then(operation));
    return mutations.get(turn);
  }
  const tool = { name: 'report', label: '生成与阅读图文报告',
    description: "当前会话的图文报告工具。catalog 查看可用范围；create 创建后台报告；read 阅读状态或已保存的正文、分析记录及证据文件；revise 按用户要求另建修订稿，保留原稿；cancel 停止指定任务。排队和待审都不代表审阅通过。",
    parameters: Type.Object({ action: Type.Union(['catalog', 'create', 'read', 'revise', 'cancel'].map(value => Type.Literal(value))),
      reportId: Type.Optional(Type.String()), instructions: Type.Optional(Type.String({ maxLength: 4000 })),
      mode: Type.Optional(Type.Union([Type.Literal('full'), Type.Literal('windows')])),
      asns: Type.Optional(Type.Array(Type.String(), { maxItems: 8 })), reference: Type.Optional(windowSchema), comparison: Type.Optional(windowSchema),
      path: Type.Optional(Type.String()), offset: Type.Optional(Type.Integer({ minimum: 0 })),
    }, { additionalProperties: false }),
    async execute(_id, args, signal) {
      signal?.throwIfAborted();
      // 页面已确认的范围和修订对象由服务程序执行，不依赖模型复述。
      const turn = current(), request = turn?.reportRequest;
      if (['create', 'revise'].includes(args.action) && !request) {
        if (!turn) throw new Error('报告操作需要当前会话轮次。');
        if (args.action === 'revise' && !linked().has(args.reportId)) throw new Error('请先在本会话中生成或关联这份报告，不能修订其他会话的报告。');
        // 仅提示页面进入现有确认流程；模型提供的范围和说明不能成为服务程序授权。
        turn.reportConfirmation = { action: args.action, ...(args.action === 'revise' ? { reportId: args.reportId } : {}) };
        return response(args.action, { state: 'confirmation_required', ...turn.reportConfirmation,
          summary: '报告设置尚未确认，未创建或修订任务。' });
      }
      if(request&&['create','revise','cancel'].includes(args.action)){
        if(args.action!==request.action)throw new Error('本轮只能执行页面确认的报告操作。');
        if(request.action==='revise'&&args.reportId!==request.reportId)throw new Error('只能修订本轮选中的报告。');
        args={...args};
        for(const key of ['mode','asns','reference','comparison'])if(request[key]!==undefined)args[key]=request[key];
        if(request.mode==='full'){delete args.reference;delete args.comparison;}
      }
      if (['create', 'revise'].includes(args.action)) {
        delete turn.reportConfirmation;
        if (mutations.has(turn)) return response(args.action, await mutations.get(turn));
      }
      let result;
      if (args.action === 'catalog') {
        const status = await service.status();
        result = { ...status, catalog: await service.catalog({signal}) };
      } else if (args.action === 'create') {
        if (!args.instructions?.trim()) throw new Error('请写清用户要求的报告内容，再创建任务。');
        const task = { mode: args.mode ?? 'full', asns: args.asns ?? [], instructions: args.instructions };
        for (const key of ['reference', 'comparison']) if (args[key] !== undefined) task[key] = args[key];
        const conversation = context(turn);
        result = await mutate(turn, async () => {
          signal?.throwIfAborted();
          return remember(await service.create(task, { conversation, signal }), turn);
        });
      } else {
        if (!args.reportId) throw new Error('请使用本会话已有的报告标识。');
        await owned(args.reportId); signal?.throwIfAborted();
        if (args.action === 'read') {
          result = { job: remember(await service.get(args.reportId)) };
          if (result.job.markdownUrl) {
            const document = await service.readDocument(args.reportId, { path: args.path ?? 'report.md', offset: args.offset ?? 0 });
            const source = cite('report', { title: result.job.title + ' · ' + document.path, locator: `报告 ${args.reportId} · 字符 ${document.offset + 1}–${document.offset + document.text.length}`, version: document.sha256, text: document.text });
            result.document = { ...document, citation: `[来源:${source.id}]` };
          }
        } else if (args.action === 'revise') {
          if (!args.instructions?.trim()) throw new Error('请提供用户希望修改的内容。');
          const conversation = context(turn);
          result = await mutate(turn, async () => {
            signal?.throwIfAborted();
            return remember(await service.revise(args.reportId, { instructions: args.instructions }, { conversation, signal }), turn);
          });
        } else if (args.action === 'cancel') result = remember(await service.cancel(args.reportId));
        else throw new Error('未知的报告操作。');
      }
      return response(args.action, result);
    },
  };
  return { tool, async promptContext() {
    const ids = [...linked()].slice(-12), jobs = [];
    for (const id of ids) {
      try { const job = await service.get(id); jobs.push({ ...reference(job), summary: job.summary, dataVersion: job.dataVersion }); }
      catch { jobs.push({ id, state: 'unavailable', summary: '报告记录暂不可读，不能当作空稿或成功。' }); }
    }
    return jobs.length ? "\n\n本会话报告的当前状态（服务返回结果；需要正文或依据时调用 report.read，不依赖旧状态）：\n" + JSON.stringify(redact(jobs)) : '';
  } };
}
