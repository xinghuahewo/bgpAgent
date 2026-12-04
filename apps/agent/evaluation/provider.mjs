// 中文伪代码：promptfoo 自定义提供方。每个用例在独立子进程运行，避免并发用例共用全局网络替换；
// 回答作为 output，逐轮状态、模型正文与诊断记录放入 metadata 供判分和汇总。运行参数由 run-eval.mjs 经环境变量传入。
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { modelText } from './graders.mjs';
import { exportTurnSpans, turnSpanPlan } from './otel-export.mjs';
import { asDetailCitations } from './citation-sources.mjs';

const runCase = fileURLToPath(new URL('./run-case.mjs', import.meta.url));

function runChild(inputFile, resultFile, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--experimental-test-module-mocks', '--no-warnings', runCase, inputFile, resultFile],
      { stdio: ['ignore', 'ignore', 'pipe'], signal },
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`用例进程退出码 ${code}：${stderr.trim()}`)),
    );
  });
}

export default class DomeyeAgentProvider {
  constructor(options = {}) {
    this.config = options.config ?? {};
    if (!['offline', 'live', 'saved'].includes(this.config.mode) || !this.config.model)
      throw new Error('提供方须配置 mode（offline/live/saved）与 model。');
  }

  id() {
    return `domeye-agent:${this.config.mode}:${this.config.model}`;
  }

  // 重判时从该次运行保存的完整历史重建时间线；没有历史（如离线运行）或导出失败时只记录状态，不影响判分。
  async savedWithTrace(response, traceparent, caseId) {
    const { historyDir, sessionId, traces = [] } = response.metadata ?? {};
    if (!historyDir || !sessionId) return response;
    let traceExport;
    try {
      const history = JSON.parse(await readFile(join(historyDir, `${sessionId}.json`), 'utf8'));
      response = {
        ...response,
        metadata: {
          ...response.metadata,
          citationAsnsById: asDetailCitations(history.turns.at(-1)),
        },
      };
      if (!traceparent || !this.config.otlpEndpoint) return response;
      const spans = await exportTurnSpans({
        endpoint: this.config.otlpEndpoint,
        traceparent,
        caseId,
        plans: history.turns.map((turn, index) =>
          turnSpanPlan(
            turn,
            traces.find((record) => record.turn_id === turn.id),
            { turnIndex: index },
          ),
        ),
      });
      traceExport = `ok：${spans} 个 span（由保存的历史重建）`;
    } catch (error) {
      traceExport = `failed：${error.message}`;
    }
    return { ...response, metadata: { ...response.metadata, traceExport } };
  }

  async callApi(_prompt, context = {}, options = {}) {
    // 用例规格放在单个对象变量里，避免 promptfoo 把数组变量展开成多个用例。
    const vars = { caseId: context.vars?.caseId, ...(context.vars?.spec ?? {}) };
    const env = process.env;
    const mode = this.config.mode;
    const repeat = context.repeatIndex ?? 0;
    // 重判：原样返回已保存的回答与元数据，不调用模型，由 promptfoo 按当前用例重新判分。
    if (mode === 'saved') {
      this.saved ??= JSON.parse(await readFile(env.DOMEYE_EVAL_SAVED, 'utf8'));
      // 多模型运行的回放清单按“模型 + 题号 + 次数”定位；旧清单没有模型字段时按题号与次数。
      const entry = this.saved.find(
        (item) =>
          item.caseId === vars.caseId &&
          item.repeat === repeat &&
          (item.model ?? this.config.model) === this.config.model,
      );
      if (!entry)
        return {
          error: '该次运行没有保存的结果',
          metadata: { caseId: vars.caseId, fatal: '没有保存的结果', turns: [], traces: [] },
        };
      return this.savedWithTrace(entry.response, context.traceparent, vars.caseId);
    }
    const runDir = env.DOMEYE_EVAL_RUN_DIR;
    // 保留每次运行的历史，供错误分析与重判时重建 Trace（过程规则依赖 Trace）；多个模型同跑时按模型分目录。
    const artifactDir = runDir
      ? join(runDir, 'cases', this.config.model, `${vars.caseId}-r${repeat}`)
      : undefined;
    const work = await mkdtemp(join(tmpdir(), 'domeye-eval-case-'));
    try {
      if (artifactDir) await mkdir(artifactDir, { recursive: true, mode: 0o700 });
      const inputFile = join(work, 'input.json'),
        resultFile = join(work, 'result.json');
      await writeFile(
        inputFile,
        JSON.stringify({
          ...Object.fromEntries(Object.entries(vars).filter(([key]) => key !== 'replay')),
          mode,
          model: this.config.model,
          caseId: vars.caseId,
          turns: vars.turns,
          fixture: vars.fixture,
          outages: vars.outages,
          failure: Boolean(vars.failure),
          docsConfig: env.DOMEYE_EVAL_DOCS_CONFIG
            ? JSON.parse(await readFile(env.DOMEYE_EVAL_DOCS_CONFIG, 'utf8'))
            : undefined,
          unavailableMetrics: vars.unavailableMetrics,
          replay: mode === 'offline' ? (vars.replay ?? []) : [],
          artifactDir,
          modelConfigPath: env.DOMEYE_EVAL_MODEL_CONFIG,
          ledgerPath: env.DOMEYE_EVAL_LEDGER,
          // promptfoo 开启 Trace 时下发 traceparent；接收端地址与配置文件中的 tracing 端口一致。
          traceparent: context.traceparent,
          otlpEndpoint: this.config.otlpEndpoint,
          budgetCny: env.DOMEYE_EVAL_BUDGET_CNY === 'unlimited'
            ? 'unlimited'
            : env.DOMEYE_EVAL_BUDGET_CNY ? Number(env.DOMEYE_EVAL_BUDGET_CNY) : undefined,
        }),
        { mode: 0o600 },
      );
      await runChild(inputFile, resultFile, options.abortSignal);
      const result = JSON.parse(await readFile(resultFile, 'utf8'));
      const answer = result.turns.at(-1)?.answer ?? '';
      const tokens = result.traces.map((trace) => trace.tokens);
      const known =
        tokens.length &&
        tokens.every((item) => Number.isFinite(item?.input) && Number.isFinite(item?.output));
      return {
        output: answer,
        latencyMs: result.durationMs,
        ...(known
          ? {
              tokenUsage: {
                prompt: tokens.reduce((sum, item) => sum + item.input + (item.cache_read ?? 0), 0),
                completion: tokens.reduce((sum, item) => sum + item.output, 0),
                total: tokens.reduce(
                  (sum, item) => sum + item.input + (item.cache_read ?? 0) + item.output,
                  0,
                ),
              },
            }
          : {}),
        // turnTexts：各轮模型正文，供多轮用例按轮核对事实；modelText 为末轮正文。
        metadata: {
          evaluationStatus: result.evaluationStatus,
          failureAttribution: result.failureAttribution,
          hardViolations: result.hardViolations,
          evidenceByTurn: result.evidenceByTurn,
          runtimeBaseContext: result.runtimeBaseContext,
          preflight: result.preflight,
          reportEvents: result.reportEvents,
          controlledPrefix: result.controlledPrefix,
          semanticCoverage: result.semanticCoverage,
          caseId: result.caseId,
          mode: result.mode,
          model: result.model,
          repeat,
          fatal: result.fatal,
          modelText: modelText(answer),
          turnTexts: result.turns.map((turn) => modelText(turn.answer)),
          answers: result.turns.map((turn) => turn.answer),
          answerTexts: result.turns.map((turn) => modelText(turn.answer)),
          turnAnswers: result.turns.map((turn) => turn.answer),
          sourceIdsByTurn: result.sourceIdsByTurn,
          turns: result.turns.map(({ status, error, budgetBlocked }) => ({
            status,
            error,
            ...(budgetBlocked ? { budgetBlocked } : {}),
          })),
          traces: result.traces,
          apiReads: result.apiReads,
          ledger: result.ledger,
          citationAsnsById: result.citationAsnsById,
          sessionId: result.sessionId,
          historyDir: result.historyDir,
          traceExport: result.traceExport,
        },
        ...(result.fatal ? { error: result.fatal } : {}),
      };
    } catch (error) {
      return {
        error: String(error.message ?? error),
        metadata: {
          caseId: vars.caseId,
          evaluationStatus: 'invalid',
          failureAttribution: [
            { kind: 'harness', code: 'child_error', detail: String(error.message ?? error) },
          ],
          hardViolations: [],
          fatal: String(error.message ?? error),
          turns: [],
          traces: [],
        },
      };
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
}
