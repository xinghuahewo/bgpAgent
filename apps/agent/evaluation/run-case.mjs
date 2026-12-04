// 中文伪代码：在独立进程中运行一个评测用例（须带 --experimental-test-module-mocks）。
// 业务 API 由冻结案例本地服务提供，业务说明固定为仓库内文档；离线模式按脚本回放模型响应，
// 真实模式只放行登记的模型入口并逐笔记账。输入、输出均为文件，避免与 Agent 日志混流。
import { mock } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fixtureResponse } from './fixture-response.mjs';
import { validateFrozenResponse } from './frozen-contract.mjs';
import { responsesSse } from '../fixtures/responses.mjs';
import { createLedgerFetch, openLedger } from './ledger.mjs';
import { exportTurnSpans, turnSpanPlan } from './otel-export.mjs';
import { asDetailCitations } from './citation-sources.mjs';
import { makeWorld, hash } from './frozen-worlds.mjs';
import { prepareTurn, reportFixture, controlledPrefix, advanceWorld } from './scenario-driver.mjs';
import { turnEvidence, evidenceStatus } from './scenario-evidence.mjs';
import { preflightCases } from './preflight.mjs';
import { captureModelRequest } from './review-runtime.mjs';

const [inputFile, resultFile] = process.argv.slice(2);
if (!inputFile || !resultFile) throw new Error('用法：run-case.mjs <输入 JSON> <结果 JSON>');
const input = JSON.parse(await readFile(inputFile, 'utf8'));
const {
  mode,
  caseId,
  turns,
  fixture: fixtureId = 'S1',
  outages: outagesId,
  failure = false,
  replay = [],
  model = 'deepseek-flash',
} = input;
if (!['offline', 'live'].includes(mode)) throw new Error('mode 须为 offline 或 live。');
if (!Array.isArray(turns) || !turns.length) throw new Error('turns 须为非空问题列表。');
const stimuli = turns.map(prepareTurn);
// 对照组复用显式指定的人工世界与受控前缀，但保留自身 caseId，不进入主题矩阵。
const scenarioId = input.world ?? caseId;
const preflight = await preflightCases({
  mode: input.scenarioVersion ? mode : 'offline',
  cases: [caseId],
  docsConfig: input.docsConfig,
});
if (preflight.failures.length) {
  preflight.status = 'invalid';
  await writeFile(
    resultFile,
    JSON.stringify({
      caseId,
      mode,
      model,
      fatal: null,
      turns: [],
      traces: [],
      apiReads: [],
      sourceIdsByTurn: [],
      evidenceByTurn: [],
      preflight,
      evaluationStatus: 'invalid',
      failureAttribution: preflight.failures,
      hardViolations: [],
      ledger: null,
      durationMs: 0,
    }),
  );
  process.exit(0);
}

const app = new URL('../', import.meta.url);
const repo = resolve(new URL('../../../', import.meta.url).pathname);
const sha = (value) => createHash('sha256').update(value).digest('hex');

// 冻结业务说明：任何检索都返回同一组原文，评测不依赖本机 QMD 索引；检索质量另行评估。
const documentPaths = [
  'docs/usage/metrics/README.md',
  'docs/usage/metrics/resources.md',
  'docs/usage/metrics/activity.md',
  'docs/usage/metrics/events.md',
  'docs/usage/metrics/country-samples.md',
  'CONTEXT.md',
];
const documents = [];
for (const path of documentPaths) {
  const text = await readFile(join(repo, path), 'utf8');
  documents.push({ title: path, source: `frozen:${sha(text)}:${path}`, text });
}
if (mode === 'offline' || !input.scenarioVersion)
  mock.module(new URL('docs.mjs', app).href, {
    namedExports: {
      createDocs:
        async () =>
        async ({ query }) => ({
          results: documents.filter((doc) =>
            /导航/.test(query)
              ? doc.title.endsWith('metrics/README.md')
              : /资源|地址|前缀/.test(query)
                ? doc.title.endsWith('resources.md')
                : /时点|成员|分类/.test(query)
                  ? doc.title.endsWith('country-samples.md')
                  : /事件|中断|生命周期/.test(query)
                    ? doc.title.endsWith('events.md')
                    : doc.title.endsWith('activity.md') || doc.title === 'CONTEXT.md',
          ),
        }),
    },
  });
preflight.retrieval.corpus = documents.map((doc) => ({ path: doc.title, sha256: sha(doc.text) }));

const fixture = JSON.parse(
  await readFile(new URL(`../fixtures/comparison-${fixtureId}.json`, import.meta.url), 'utf8'),
);
// 可选绑定 AS 中断记录（fixtures/as-outage-<编号>.json），供名单类用例从目录读到详情。
const outages = outagesId
  ? JSON.parse(
      await readFile(new URL(`../fixtures/as-outage-${outagesId}.json`, import.meta.url), 'utf8'),
    )
  : undefined;
const apiReads = [],
  fixtureGaps = [],
  modelRequests = [];
let comparisonReads = 0,
  currentTurn = 0,
  networkFaultUsed = false;
const baseWorld = makeWorld({
  ...input,
  caseId: scenarioId,
  fixture: fixtureId,
  outages: outagesId,
});
const reports = reportFixture();
const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost'),
    world = structuredClone(baseWorld),
    isComparison = url.pathname === '/api/v1/features/countries/comparison';
  if (scenarioId === 'C43' && isComparison) comparisonReads++;
  if (scenarioId === 'C43' && comparisonReads > 0) {
    world.version = 'delivery_' + sha('frozen-churn-' + comparisonReads);
    world.comparison.metadata.version = world.version;
    world.activity
      .filter((p) => p.start >= '2026-03-01T00:15:00Z')
      .forEach((p, i) => (p.announce = [80, 80, 90][i] ?? p.announce));
    Object.assign(world.comparison.metrics.announce.current, { value: 250, known_window_sum: 250 });
    Object.assign(world.comparison.metrics.announce.comparison, {
      delta: 190,
      percent_of_reference: (190 / 60) * 100,
    });
  }
  const identity = {
    turn: currentTurn,
    method: request.method,
    path: url.pathname,
    query: Object.fromEntries([...url.searchParams].sort(([a], [b]) => a.localeCompare(b))),
  };
  if (
    scenarioId === 'C44' &&
    /^\/api\/v1\/features\/countries\/(?:series|overview|comparison)$/.test(url.pathname) &&
    !networkFaultUsed
  ) {
    networkFaultUsed = true;
    apiReads.push({ ...identity, status: null, transportError: 'synthetic_connection_reset' });
    request.socket.destroy();
    return;
  }
  try {
    const result = fixtureResponse(url, world.comparison, {
      failure,
      outages,
      world: input.scenarioVersion ? world : undefined,
      method: request.method,
    });
    if (input.scenarioVersion) {
      const checked = validateFrozenResponse(url.pathname, result);
      if (!checked.valid)
        fixtureGaps.push({
          kind: 'fixture',
          code: 'schema_mismatch',
          detail: JSON.stringify({ path: url.pathname, errors: checked.errors }),
        });
    }
    apiReads.push({
      ...identity,
      status: result.status,
      bodySha256: sha(JSON.stringify(result.body)),
      responseVersion: result.headers?.['x-domeye-result-version'] ?? null,
      ...(result.fixtureGap ? { fixtureGap: result.fixtureGap } : {}),
    });
    response.writeHead(result.status, result.headers);
    response.end(JSON.stringify(result.body));
  } catch (error) {
    fixtureGaps.push({ kind: 'fixture', code: 'service_exception', detail: error.message });
    response.writeHead(500, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ state: 'fixture_error', message: '冻结服务异常，本次评测无效' }));
  }
}).listen(0, '127.0.0.1');
await once(server, 'listening');
const apiBaseUrl = `http://127.0.0.1:${server.address().port}`;

const { createDomeyeAgent } = await import(new URL('agent.mjs', app));
const { modelRegistry, selectModel, loadModelConfig } = await import(new URL('models.mjs', app));
let modelConfig;
if (mode === 'live' && (!input.modelConfigPath || !input.ledgerPath))
  throw new Error('真实评测须提供模型配置与账本路径。');
try {
  if (mode === 'live') {
    // 线上可把旧 Pro 配置迁移为 Flash；固定模型评测必须显式登记本批型号。
    const declared = JSON.parse(await readFile(input.modelConfigPath, 'utf8'));
    const entries = declared.models ?? [declared];
    if (!Array.isArray(entries) || !entries.some((entry) => entry.model === model))
      throw Object.assign(new Error('评测模型未显式登记'), {
        code: 'model_policy_mismatch',
      });
  }
  modelConfig =
    mode === 'offline'
      ? selectModel(modelRegistry({ provider: 'deepseek', model, apiKey: 'offline-replay-key' }))
      : await loadModelConfig(input.modelConfigPath, model);
  if (mode === 'live') {
    const policy = JSON.parse(
        await readFile(new URL('./acceptance-policy.json', import.meta.url), 'utf8'),
      ),
      expected = policy.models[model];
    if (
      !expected ||
      modelConfig.provider !== expected.provider ||
      modelConfig.model !== model ||
      modelConfig.thinkingLevel !== expected.thinkingLevel
    )
      throw Object.assign(new Error('模型提供方、型号或推理档位与冻结评测策略不一致'), {
        code: 'model_policy_mismatch',
      });
  }
} catch (error) {
  if (mode !== 'live') throw error;
  const failure = {
    kind: 'environment',
    code: error.code === 'model_policy_mismatch' ? error.code : 'model_config_invalid',
    detail: '模型配置未通过评测策略核验；未启动模型请求',
  };
  await new Promise((resolve) => server.close(resolve));
  await writeFile(
    resultFile,
    JSON.stringify({
      caseId,
      mode,
      model,
      fatal: null,
      turns: [],
      traces: [],
      apiReads: [],
      sourceIdsByTurn: [],
      evidenceByTurn: [],
      preflight: { ...preflight, status: 'invalid', failures: [...preflight.failures, failure] },
      evaluationStatus: 'invalid',
      failureAttribution: [failure],
      hardViolations: [],
      ledger: null,
      durationMs: 0,
    }),
  );
  process.exit(0);
}
const realFetch = globalThis.fetch;
let modelFetch,
  ledgerState,
  firstCall = 0;
if (mode === 'offline') {
  // 回放脚本按模型请求顺序消费；脚本用尽即明确失败，不生成补充回答。
  const usage = {
    input_tokens: 1200,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 300,
    output_tokens_details: { reasoning_tokens: 100 },
    total_tokens: 1500,
  };
  let round = 0;
  modelFetch = async (_url, init) => {
    const step = [...controlledPrefix(scenarioId), ...replay][round++];
    if (!step)
      return new Response(JSON.stringify({ error: { message: '离线回放脚本已用尽' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    // 引用编号由宿主随机生成；回放正文用 <<来源N>> 指代本次请求中出现的第 N 个不同引用。
    const cites = [
      ...new Set(
        [...String(init?.body ?? '').matchAll(/\[来源:S[0-9A-Za-z]+\]/g)].map((match) => match[0]),
      ),
    ];
    const content = step.call
      ? {
          call: {
            id: `replay-${round}`,
            name: step.call.name,
            arguments: [JSON.stringify(step.call.arguments)],
          },
        }
      : {
          text: [
            String(step.text).replace(
              /<<来源(\d+)>>/g,
              (_match, index) => cites[Number(index) - 1] ?? '[来源:未登记]',
            ),
          ],
        };
    return new Response(responsesSse({ round, usage, ...content }), {
      headers: { 'content-type': 'text/event-stream' },
    });
  };
} else {
  if (!input.modelConfigPath || !input.ledgerPath)
    throw new Error('真实评测须提供模型配置与账本路径。');
  ledgerState = await openLedger(input.ledgerPath, input.budgetCny);
  firstCall = ledgerState.calls.length;
  modelFetch = createLedgerFetch({
    ledgerPath: input.ledgerPath,
    ledger: ledgerState,
    model,
    caseId,
    realFetch,
  });
}
const prefix = mode === 'live' ? controlledPrefix(scenarioId) : [];
let prefixRound = 0;
globalThis.fetch = async (url, init) => {
  if (new URL(String(url)).origin === apiBaseUrl) return realFetch(url, init);
  try {
    const body = JSON.parse(init?.body ?? '{}');
    modelRequests.push(captureModelRequest(body, currentTurn));
  } catch {
    modelRequests.push({ turn: currentTurn, tools: [], maxOutputTokens: null,
      captureError: '实际请求正文无法解析' });
  }
  if (mode === 'offline') return modelFetch(url, init);
  if (prefixRound < prefix.length) {
    const step = prefix[prefixRound++];
    return new Response(
      responsesSse({
        round: prefixRound,
        usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        // 推理模型要求工具轮的 reasoning_text 随历史回传；这里只补协议字段，不含案例答案。
        reasoning: ['读取工具返回后继续完成本轮任务。'],
        call: {
          id: `controlled-${prefixRound}`,
          name: step.call.name,
          arguments: [JSON.stringify(step.call.arguments)],
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  }
  return modelFetch.fetch(url, init);
};

const keep = Boolean(input.artifactDir);
const historyDir = keep
  ? join(input.artifactDir, 'history')
  : await mkdtemp(join(tmpdir(), 'domeye-eval-'));
if (keep) await mkdir(historyDir, { recursive: true, mode: 0o700 });

const traces = [],
  results = [],
  completedTurns = [],
  started = performance.now();
let agent,
  runtimeBaseContext = null,
  fatal = null,
  traceExport = null;
try {
  agent = await createDomeyeAgent({
    modelConfig,
    datasetId: 'unified',
    apiBaseUrl,
    historyDir,
    docsConfig: input.docsConfig,
    reportService: input.scenarioVersion ? reports.service : undefined,
    sdk: { longContext: true, skillCommands: true },
    onTrace: (record) => {
      traces.push(record);
    },
  });
  for (const stimulus of stimuli) {
    currentTurn++;
    advanceWorld(baseWorld, stimulus.before);
    reports.setTurn(currentTurn, stimulus.before);
    const timer = setTimeout(() => agent.stop(), input.turnTimeoutMs ?? 600000);
    const blockedBefore = mode === 'live' ? modelFetch.blocked() : 0;
    const turn = await agent
      .ask(stimulus.question, stimulus.options)
      .finally(() => clearTimeout(timer));
    completedTurns.push(turn);
    // 本轮未完成且期间有预算拦截：属于评测预算不足，不是模型失败。
    const budgetBlocked =
      mode === 'live' && turn.status !== 'completed' && modelFetch.blocked() > blockedBefore;
    results.push({
      status: turn.status,
      answer: turn.answer ?? '',
      error: turn.error ?? null,
      ...(budgetBlocked ? { budgetBlocked: true } : {}),
    });
  }
} catch (error) {
  fatal = String(error.message ?? error);
} finally {
  await agent?.close().catch(() => {});
  if (agent) {
    try {
      const history = JSON.parse(await readFile(join(historyDir, `${agent.id}.json`), 'utf8'));
      runtimeBaseContext = { systemPrompt: history.agent_instructions, historyDir,
        toolDefinitions: history.tool_definitions.map(({ name, description, parameters }) => ({ name, description, parameters })) };
    } catch {
      fatal ??= '无法冻结完整运行上下文；历史保存不完整';
    }
  }
  if (mode === 'live') await modelFetch.settled().catch(() => {});
  globalThis.fetch = realFetch;
  server.close();
  if (!keep) await rm(historyDir, { recursive: true, force: true });
}
// promptfoo 开启 Trace 时，把各轮计时转换为 span 发给其接收端；导出失败只记录，不影响用例结果。
if (input.traceparent && input.otlpEndpoint && completedTurns.length) {
  try {
    const spans = await exportTurnSpans({
      endpoint: input.otlpEndpoint,
      traceparent: input.traceparent,
      caseId,
      plans: completedTurns.map((turn, index) =>
        turnSpanPlan(
          turn,
          traces.find((record) => record.turn_id === turn.id),
          { turnIndex: index },
        ),
      ),
    });
    traceExport = `ok：${spans} 个 span`;
  } catch (error) {
    traceExport = `failed：${error.message}`;
  }
}
// 本次运行自己的费用：同一账本由多个模型、用例串行共用，按模型汇总时只计本进程发出的请求；有未结算请求时为未知。
function runCost(calls) {
  const settled = calls.every((call) => Number.isFinite(call.costPeakCny));
  const runSettledCostPeakCny = calls
    .filter((call) => Number.isFinite(call.costPeakCny))
    .reduce((sum, call) => sum + call.costPeakCny, 0);
  return {
    runCalls: calls.length,
    runCostPeakCny: settled ? runSettledCostPeakCny : null,
    runSettledCostPeakCny,
  };
}
preflight.failures.push(...fixtureGaps);
if (fixtureGaps.length) preflight.status = 'invalid';
if (modelRequests.some(request => request.captureError)) {
  preflight.failures.push({ kind: 'harness', code: 'runtime_context_capture_failed',
    detail: '至少一次实际请求缺少完整运行上下文；请求计数仍保留' });
  preflight.status = 'invalid';
}
const evidenceByTurn = completedTurns.map((turn, index) =>
  turnEvidence(turn, index, { apiReads, reportEvents: reports.events, modelRequests }),
);
const status = evidenceStatus({
  caseId,
  mode,
  turns: results,
  evidenceByTurn,
  preflight,
  apiReads,
  fatal,
  modelUsageUnsettled: Boolean(ledgerState?.uncertain && ledgerState.calls.length > firstCall),
});
if (
  status.evaluationStatus === 'valid' &&
  mode === 'live' &&
  input.grading?.requiresSemanticReview
) {
  status.evaluationStatus = 'needs_review';
  status.failureAttribution.push({
    kind: 'grading',
    code: 'semantic_review_required',
    detail: '该题尚需逐轮事实与引用语义复核',
  });
}
await writeFile(
  resultFile,
  JSON.stringify(
    {
      ...status,
      preflight,
      evidenceByTurn,
      runtimeBaseContext,
      reportEvents: reports.events,
      controlledPrefix: {
        count: controlledPrefix(scenarioId).length,
        scope: controlledPrefix(scenarioId).length ? 'controlled_continuation' : 'autonomous',
      },
      caseId,
      mode,
      model,
      fixture: fixtureId,
      outages: outagesId ?? null,
      fatal,
      turns: results,
      traces,
      apiReads,
      sessionId: agent?.id ?? null,
      historyDir: keep ? historyDir : null,
      traceExport,
      citationAsnsById: asDetailCitations(completedTurns.at(-1)),
      sourceIdsByTurn: completedTurns.map((turn) =>
        (turn.sources ?? []).map((source) => source.id),
      ),
      ledger: ledgerState
        ? {
            limitCny: ledgerState.limitCny,
            usedPeakCny: ledgerState.usedPeakCny,
            reservedCny: ledgerState.reservedCny,
            uncertain: ledgerState.uncertain,
            blocked: ledgerState.blocked?.length ?? 0,
            ...runCost(ledgerState.calls.slice(firstCall)),
          }
        : null,
      durationMs: Math.round(performance.now() - started),
    },
    null,
    2,
  ),
  { mode: 0o600 },
);
