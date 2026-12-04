import { createComparisonPresentation } from "./runtime/comparison-presentation.mjs";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { CONTRACT_SOURCE_COMMIT } from "./source.mjs";
import { Type } from "typebox";
import { createDocs } from "./docs.mjs";
import { loadSpecDocument, resolveLocalRefs } from "./spec.mjs";
import {
  createRequest,
  runCode,
  EXECUTION_LIMITS,
  ToolFailure,
} from "./runtime/executor.mjs";
import { createRequestPolicy } from "./runtime/request-policy.mjs";
import { makeSourceReceipt } from "./runtime/source-receipt.mjs";
import { truncateResponse } from "./runtime/truncate.mjs";
import { collectOperations, createApiDiscovery } from "./api-operations.mjs";
import { outlineSchema, selectSchema } from "./schema-tools.mjs";

export const EXECUTE_TYPES = `type QueryValue = string | number | boolean;
declare const domeye: {
  api: Record<string, (params?: Record<string, QueryValue>) => Promise<{status: number; body: unknown; headers?: Record<string, string>}>>;
  request(input: {method: "GET"; path: string; query?: Record<string, QueryValue>}):
    Promise<{status: number; body: unknown; headers?: Record<string, string>}>;
  readResult(toolCallId: string): Promise<unknown>;
};`;
// 虚构响应：类别互斥、同端点桶可加；字段与路径须按实际 search 结果选择。
export const CALCULATION_EXAMPLE = `async () => {
  const response = await domeye.request({method: "GET", path: "/从发现结果选定的完整路径",
    query: {start_time: "已确定的请求开始", end_time: "已确定的请求结束"}});
  if (response.status !== 200 || response.body?.state !== "available") return response;
  const {scope, total, series} = response.body;
  if (!Array.isArray(series) || series.some(row => !Array.isArray(row?.buckets))) {
    return {...response, reason: "所需明细结构未齐，尚不能计算"};
  }
  const intervals = new Map();
  for (const row of series) for (const bucket of row.buckets) {
    if (!bucket?.start || !bucket?.end_exclusive) return {...response, reason: "分桶端点未齐"};
    intervals.set(JSON.stringify([bucket.start, bucket.end_exclusive]),
      {start: bucket.start, end_exclusive: bucket.end_exclusive});
  }
  const timeCandidates = [...intervals.values()].map(interval => {
    const parts = series.map(row => row.buckets.filter(bucket =>
      bucket.start === interval.start && bucket.end_exclusive === interval.end_exclusive));
    const complete = parts.every(matches => matches.length === 1 && Number.isFinite(matches[0].value));
    return {...interval, value: complete ? parts.reduce((sum, matches) => sum + matches[0].value, 0) : null};
  });
  const groups = [
    {dimension: "类型", candidates: series.map(row => ({name: row.name, value: row.total}))},
    {dimension: "时段开始数", candidates: timeCandidates}
  ];
  return groups.map(({dimension, candidates}) => {
    if (!candidates.length || candidates.some(row => !Number.isFinite(row.value))) {
      return {scope, dimension, candidates, ranked: null, reason: "比较所需值未齐"};
    }
    const ranked = candidates.map(row => ({...row})).sort((a, b) => b.value - a.value);
    for (let i = 0; i < ranked.length; i++) {
      const row = ranked[i];
      row.rank = i > 0 && row.value === ranked[i - 1].value ? ranked[i - 1].rank : i + 1;
      row.percent = Number.isFinite(total) && total > 0 ? 100 * row.value / total : null;
      row.isMajority = Number.isFinite(total) && total > 0 ? row.value > total / 2 : null;
    }
    return {scope, dimension, total, ranked};
  });
}`;

// 虚构资源读数；只供工具说明引用，不是运行时使用条件检查或答案评分。
export const COMPARISON_EXAMPLE = `async () => {
  // 本示例已确认同一资源定义、单位与观察范围；活动和事件另按其实际窗口条件判断。
  // 每侧末态时间都必须来自返回该侧值的响应；label 仅为文件标签。
  const scope = {metric: "虚构资源量", unit: "个", collector: "虚构观察点"};
  const pairs = [
    {object: "完整时点示例", left: {value: 12, state_at: "2000-01-01T01:00:00Z"},
      right: {value: 8, state_at: "2000-01-01T02:00:00Z"}},
    {object: "仅有标签示例", left: {value: 12, state_at: null, label: "01:00"},
      right: {value: 8, state_at: null, label: "02:00"}},
    {object: "缺值示例", left: {value: null, state_at: "2000-01-01T01:00:00Z"},
      right: {value: 3, state_at: "2000-01-01T02:00:00Z"}}
  ];
  return {scope, results: pairs.map(row => {
    const {left, right} = row, missing = [];
    if (!left.state_at || !right.state_at) missing.push("两侧实际资源时点");
    if (!Number.isFinite(left.value) || !Number.isFinite(right.value)) missing.push("两侧已知数值");
    if (missing.length) {
      return {...row, comparison: null, missing, note: "分别陈述已有样本，变化尚不能确认"};
    }
    const delta = right.value - left.value;
    return {...row, missing, comparison: {delta, changePercent: left.value > 0 ? 100 * delta / left.value : null}};
  })};
}`;

export async function createTools({
  apiBaseUrl,
  specFile,
  docsConfig,
  onEvidence = () => {},
  cite,
}) {
  const sourceSpec = await loadSpecDocument(specFile);
  const spec = resolveLocalRefs(sourceSpec);
  const operations = collectOperations(spec);
  const discovery = createApiDiscovery(
    spec,
    operations,
    outlineSchema,
    selectSchema,
    sourceSpec,
  );
  const docs = await createDocs(docsConfig);
  const paths = Object.entries(spec.paths)
    .filter(([, item]) => item.get)
    .map(([path]) => path);
  const policy = createRequestPolicy({
    spec,
    request: createRequest({
      baseUrl: apiBaseUrl,
      paths,
      onResponse: (value) => onEvidence("http", value),
    }),
    onEvidence: (value) => onEvidence("request_policy", value),
  });
  const presentation = createComparisonPresentation({
    schema: spec.components?.schemas?.CountryComparisonPayload,
    policy,
    onEvidence,
  });
  const definitionSource = {
    contractCommit: CONTRACT_SOURCE_COMMIT,
    mappingSha256: createHash("sha256")
      .update(
        await readFile(
          new URL("./runtime/comparison-presentation.mjs", import.meta.url),
        ),
      )
      .digest("hex"),
  };
  const request = policy.request;
  const docTexts = new Map();
  // 仅保存本题 execute 的完整返回；每题原有的 20 次工具、单结果 4 MiB 额度仍适用。
  const results = new Map();
  let turn = 0,
    closed = false;
  const docsForModel = (value, toolCallId) =>
    !Array.isArray(value?.results)
      ? value
      : {
          ...value,
          results: value.results.map((item) => {
            if (
              typeof item.source !== "string" ||
              typeof item.text !== "string"
            )
              return item;
            const key = JSON.stringify([item.source, item.text]),
              previous = docTexts.get(key);
            if (previous) {
              const { text, ...identity } = item;
              return { ...identity, textReference: previous };
            }
            docTexts.set(key, { toolCallId, source: item.source });
            return item;
          }),
        };
  const definitions = [
    {
      name: "docs",
      label: "查询业务说明",
      description:
        "查询 Domeye 业务说明，返回标题、固定版本来源和相关原文，不生成标准答案。query 使用要解释的指标或字段，以及要核实的含义、单位或判断条件。首次解释指标时，读到它的计量对象与限制才算取得说明；命中其他指标或只有接口导航时，围绕缺少的定义继续检索。已有且适用的原文可复用。同一题内完全相同来源和原文以 textReference 指向此前工具调用，沿用该调用原文；新问题重新返回全文。search 的参数结构不替代业务说明；无命中不证明业务不支持，实际范围还需查询接口。",
      parameters: Type.Object(
        { query: Type.String({ minLength: 1, pattern: "\\S" }) },
        { additionalProperties: false },
      ),
      call: (params, signal) => docs(params, signal),
    },
    {
      name: "search",
      label: "查找业务接口",
      description: `按 selections 查询所选数据的 OpenAPI，不读取业务数据。先从目录选 operationId，可以同时选多个接口。返回内容说明怎样调用接口，以及响应里有什么。
responseState=complete：responseContract.schema 给出完整结构，references 保存 $ref 对应的定义，按完整引用字符串查找。
responseState=outline：responseStructure 只有目录。fields 给出 name 和完整 schemaPath；要读某一项，原样传入它的 schemaPath。
responseState=selected：只返回选中的子树，保留原约束和字段说明。较大的子树仍返回 outline，路径始终相对于原响应结构。
not_declared 表示规范没有声明该响应结构。目录不合并 oneOf 等分支，不能把目录当作完整约束。
schemaPath 由字段名或数组下标组成；status 默认 200。业务含义按需用 docs 核对。调用方式已明确时就用 execute；后续请求需要的操作和字段可在一次 search 中选择。
返回最多 24000 字符，目录仍过大时会报错，请缩小选择范围。deprecated 接口保留原限制。
操作目录：
${Object.values(operations)
  .map(
    (op) =>
      `${JSON.stringify(op.operationId)}：${op.summary ?? op.path}${op.deprecated ? "（deprecated）" : ""}`,
  )
  .join("\n")}`,
      parameters: Type.Object(
        {
          selections: Type.Array(
            Type.Object(
              {
                operationId: Type.String({ minLength: 1 }),
                schemaPath: Type.Optional(
                  Type.Array(
                    Type.Union([Type.String(), Type.Integer({ minimum: 0 })]),
                  ),
                ),
                status: Type.Optional(Type.String({ minLength: 1 })),
              },
              { additionalProperties: false },
            ),
            { minItems: 1, maxItems: 32 },
          ),
        },
        { additionalProperties: false },
      ),
      call: (params, signal) => {
        if (signal?.aborted) throw new ToolFailure("code", "本次查询已停止。");
        if (
          !params ||
          typeof params !== "object" ||
          Object.keys(params).some((key) => key !== "selections") ||
          !Array.isArray(params.selections) ||
          !params.selections.length ||
          params.selections.length > 32 ||
          params.selections.some(
            (selection) =>
              !selection ||
              typeof selection !== "object" ||
              Array.isArray(selection),
          )
        ) {
          throw new ToolFailure(
            "input",
            "search 接受 selections 数组，包含 1 至 32 项接口选择，不接受 code。",
          );
        }
        try {
          return JSON.parse(
            JSON.stringify(discovery.describe(params.selections)),
          );
        } catch (error) {
          throw new ToolFailure("input", error.message);
        }
      },
    },
    {
      name: "execute",
      label: "读取并整理数据",
      description: `用 JavaScript 查询数据并计算。code 是返回 JSON 值的 async 箭头函数；可以组合请求，也可以直接计算之前取得的数值。
单次执行最多 ${EXECUTION_LIMITS.timeoutMs / 1000} 秒，等待请求也计时。操作调用、domeye.request 和 domeye.readResult 合计最多 ${EXECUTION_LIMITS.maxRequests} 次；被拒绝的调用也计数。
可用类型：
${EXECUTE_TYPES}
调用方式：优先用 search 返回的 domeye.api[操作名](params)。参数按接口名称传入对象，由程序检查类型并填写路径和查询参数；返回原始 {status,body,headers?}。操作名和字段以 search 给出的完整结构或所选子树为准。
后续请求需要的标识和版本，必须从对应的实际响应取得，不猜字段或补常量。domeye.request 仍可使用，完整路径和参数也先从 search 确认。路径中的 {参数} 逐段用 encodeURIComponent 编码；query 传原值，由程序统一编码。接口要求的 version、ref 等标识从对应实际响应复制；操作调用不会代填参数。
处理响应：保留用户要求的时间范围，另行说明实际覆盖。每次先检查 status 和业务 state；失败就 return 原响应。成功且所需值存在时才计算，null 保持 null。结构已知时，在同一段代码中完成查询和本题需要的计算。
结果过长：超过 24000 字符会标为 TRUNCATED，片段不能当作完整结果。同一问题中可用 await domeye.readResult(resultReference.toolCallId) 读取之前 execute 的完整返回，筛选后 return 所需内容，无需重复 HTTP。只能恢复当时实际返回的内容；它不会更新版本，也不证明数据完整或可以比较。请求范围以当时的记录为准，新问题不能复用。
headers 的键为小写，只保留 x-domeye-result- 下的 state、version、start、end-exclusive、coverage。没有的项不补齐。这些是服务端的交付说明，不一定适用于每条样本，须结合响应来源判断。
计算前先核对各自对象。指标含义和单位须一致，实际时段也须满足比较条件。新增合计、比例、差值、排名和必要的时间换算，都要由代码计算并 return。最大值和最小值只在用户指定的候选中选择；不同分组分别计算。已有原值可直接引用，依据不足的项目保持未知。
工具附带的 responses 保存每次 HTTP 的原始请求及范围说明。按各自的 request、source 和 scope 解释，不能把一份响应的覆盖或版本借给另一份。程序不会自动判断代码返回的字段来自哪份输入，组合结果时应保留对应关系。
HTTP 或网络失败时，保留实际错误并说明哪部分没取得；不重新发现版本、不重试或整题重查。环境没有 Node、fetch 或外部模块。
资源比较示例：虚构输入，只演示实际时点完整、只有标签、缺少数值三种情况。真实使用时带入各自响应中的原值和来源；条件不足就返回已有样本和缺少的条件，不重复请求：
${COMPARISON_EXAMPLE}
请求与排名示例：虚构的 body 含 state、scope、total 和 series。scope 说明统计对象及数据范围；类别互斥，同一时段的分桶可以相加。代码先算时段合计，再分别比较类型和时段，总体取原始 total。真实调用按 search 确认的结构处理。窗口保留实际起止时间，需要时长时由代码换算并注明单位：
${CALCULATION_EXAMPLE}`,
      parameters: Type.Object(
        {
          code: Type.String({
            minLength: 1,
            pattern: "\\S",
            description:
              "返回 JSON 值的 async 箭头函数；return 本题各目标的读取结果或实际算出的比较结果。",
          }),
        },
        { additionalProperties: false },
      ),
      call: ({ code }, signal, observers) =>
        runCode({
          code,
          operations,
          request: (input, options) =>
            request(input, { ...options, ...observers }),
          readResult: observers.readResult,
          signal,
        }),
    },
  ];
  // 与首轮模型请求重叠准备本地嵌入；失败仍由实际 docs 调用报告，不阻塞其他工具。
  void docs.warmup?.();
  return {
    tools: definitions.map(({ call, ...definition }) => ({
      ...definition,
      execute: async (id, params, signal) => {
        const events = [],
          responses = [],
          reusedResults = [],
          hostComparisons = [];
        const executionTurn = turn;
        const assertCurrent = () => {
          if (closed || executionTurn !== turn)
            throw new ToolFailure("policy", "执行所属问题已结束或会话已关闭。");
        };
        const requestControl = () => ({
          note: "responses 是本次工具调用内各次 HTTP 的请求及覆盖范围说明；scope 仅摘录各自正文，缺失不从其他响应补入。reusedResults 引用本题此前的完整返回及原 HTTP 执行记录，不代表新请求，范围说明沿用被引用的工具调用。代码结果原样在前一块；执行记录不自动证明其中任意字段的来源。纯计算没有新的 HTTP 执行记录。工具失败时仅保留已观察到的执行记录，不能视为代码成功。",
          responses,
          reusedResults,
          events,
        });
        try {
          assertCurrent();
          const value = await call(params, signal, {
            readResult: (toolCallId) => {
              assertCurrent();
              if (typeof toolCallId !== "string" || !results.has(toolCallId))
                throw new ToolFailure(
                  "input",
                  "本题没有该 execute 的完整结果；请使用本题执行记录中的 resultReference.toolCallId。",
                );
              const saved = results.get(toolCallId);
              policy.assertReusable(saved.responseIds);
              const reference = { toolCallId, responseIds: saved.responseIds };
              if (!reusedResults.some((item) => item.toolCallId === toolCallId))
                reusedResults.push(reference);
              onEvidence("result_reuse", { id, ...reference });
              return JSON.parse(saved.json);
            },
            onPolicyEvent: (event) => events.push(event),
            onResponse: (event, response) => {
              const receipt = makeSourceReceipt({
                toolCallId: id,
                event,
                response,
              });
              const source = cite?.("api", {
                title: "GET " + event.request.path,
                locator: JSON.stringify(event.request.query ?? {}),
                version: receipt.source.responseVersion ?? "Unknown",
                body: { receipt, response },
              });
              responses.push({
                ...receipt,
                ...(source ? { citation: `[来源:${source.id}]` } : {}),
              });
              // 只暂存服务程序原响应；工具完整成功后注册，模型返回筛选不能替换它。
              if (
                event.request.path === "/api/v1/features/countries/comparison"
              )
                hostComparisons.push([
                  structuredClone(event),
                  structuredClone(response),
                ]);
            },
          });
          assertCurrent();
          if (definition.name === "docs" && value?.error)
            throw Object.assign(new Error(value.error.message), {
              kind: value.error.kind,
            });
          if (definition.name === "execute")
            results.set(id, {
              json: JSON.stringify(value),
              responseIds: [
                ...new Set([
                  ...responses.map((response) => response.id),
                  ...reusedResults.flatMap((item) => item.responseIds),
                ]),
              ],
            });
          if (definition.name === "execute")
            for (const [event, response] of hostComparisons)
              presentation.observe(event, response);
          onEvidence("tool_result", {
            id,
            name: definition.name,
            params,
            value,
          });
          let modelValue = docsForModel(value, id);
          if (
            definition.name === "docs" &&
            cite &&
            Array.isArray(value?.results)
          )
            modelValue = {
              ...modelValue,
              results: modelValue.results.map((item, index) => {
                const raw = value.results[index];
                if (typeof raw.text !== "string") return item;
                const source = cite("document", {
                  title: raw.title ?? "业务说明",
                  locator: raw.source ?? "Unknown",
                  version: raw.source ?? "Unknown",
                  text: raw.text,
                });
                return { ...item, citation: `[来源:${source.id}]` };
              }),
            };
          const content = [
            {
              type: "text",
              text: ["search", "execute"].includes(definition.name)
                ? truncateResponse(
                    value,
                    definition.name === "execute" ? { toolCallId: id } : {},
                  )
                : JSON.stringify(modelValue),
            },
          ];
          if (definition.name === "execute") {
            // 仅同次完整成功且仍可复用的服务返回结果提供现有定义；模型筛选的结果和旧工具结果不能伪造来源。
            const result = presentation.definitions(
              hostComparisons.map(([receipt]) => receipt.id),
            );
            const comparisonDefinitions = result.appendix
              ? {
                  text: result.appendix,
                  bindings: result.bindings,
                  definitionSource,
                }
              : undefined;
            content.push({
              type: "text",
              text: JSON.stringify({
                resultReference: { toolCallId: id },
                requestControl: requestControl(),
                ...(comparisonDefinitions ? { comparisonDefinitions } : {}),
              }),
            });
          }
          return { content, details: value };
        } catch (error) {
          const detail = {
            kind:
              error.kind ?? (definition.name === "docs" ? "retrieval" : "code"),
            message: error.message,
          };
          onEvidence("tool_error", {
            id,
            name: definition.name,
            params,
            error: detail,
          });
          // Pi 通过异常标记工具失败；收到的 HTTP 错误没有走到这里，正文仍是普通结果。
          throw new Error(
            JSON.stringify({
              error: detail,
              ...(definition.name === "execute"
                ? { requestControl: requestControl() }
                : {}),
            }),
          );
        }
      },
    })),
    canUseSource: (source) => {
      try {
        const { receipt } = JSON.parse(source.text);
        if (!receipt || receipt.turn !== policy.snapshot().turn) return false;
        policy.assertReusable([receipt.id]);
        return true;
      } catch {
        return false;
      }
    },
    finalizeAnswer: (text) => {
      // 普通正常答复与有效执行记录的口径说明按固定规则补充，保留模型自由正文。
      const result = presentation.definitions();
      onEvidence("comparison_definitions", result);
      return { text: text + result.appendix, ...result };
    },
    beginTurn: () => {
      const state = policy.beginTurn();
      presentation.beginTurn();
      turn++;
      docTexts.clear();
      results.clear();
      return state;
    },
    close: async () => {
      closed = true;
      presentation.close();
      results.clear();
      await docs.close?.();
    },
  };
}
