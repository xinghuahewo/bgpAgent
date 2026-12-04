// 绑定唯一指定的数据包，串行启动作者任务；作者提交只进入待审，
// 独立审阅程序判断稿件是否通过或需要纠错；重启、取消与未知费用均不得自动重发请求。
import { spawn } from "node:child_process";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createReportStore,
  ReportError,
  UUID,
  atomicJson,
  checkedPath,
  hash,
  privateDirectory,
  readJsonSafe,
  readSafe,
  relativePath,
} from "./store.mjs";
import { assembleReport } from "./writer.mjs";
import { RUN_LIMITS, failureSummary } from "./policy.mjs";
import { CONVERSATION_BYTES } from "./conversation-evidence.mjs";
import { createUnifiedReportSource } from "./unified-source.mjs";

export { ReportError } from "./store.mjs";
const moduleDir = dirname(fileURLToPath(import.meta.url));
const TERMINAL = new Set(["failed", "cancelled", "released"]);
const MAX_CORRECTIONS = 2;
const EXACT_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const roundMoney = (value) => Math.round(value * 1e9) / 1e9;
const encodePath = (path) => path.split("/").map(encodeURIComponent).join("/");
const contains = (root, path) => path === root || path.startsWith(root + sep);
const isObject = (value) =>
  value && typeof value === "object" && !Array.isArray(value);

function keys(value, allowed) {
  if (
    !isObject(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  )
    throw new ReportError(400, "请求包含未支持的字段。");
}
function exactTime(value) {
  if (
    typeof value !== "string" ||
    !EXACT_UTC.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value.replace("Z", ".000Z")
  )
    throw new ReportError(
      400,
      "时间须为真实 UTC 秒时刻，例如 2026-02-27T00:00:00Z。",
    );
  return value;
}
function boundedWindow(value, scope) {
  keys(value, ["start", "end"]);
  const start = exactTime(value.start),
    end = exactTime(value.end);
  if (!(start < end && start >= scope.start && end <= scope.end))
    throw new ReportError(400, "比较窗口须按先后顺序位于指定数据的观察期内。");
  return { start, end };
}
async function configuredFile(value, { preserveEntrypoint = false } = {}) {
  if (typeof value !== "string" || !isAbsolute(value))
    throw new ReportError(503, "报告运行文件须由服务程序以绝对路径配置。");
  const path = await realpath(value);
  const info = await lstat(path);
  if (!info.isFile()) throw new ReportError(503, "报告运行文件配置无效。");
  // Python 虚拟环境常用符号链接入口；核验目标后仍通过原入口启动以保留 site-packages。
  return preserveEntrypoint ? resolve(value) : path;
}
async function configure(input) {
  if (!isObject(input)) throw new ReportError(503, "报告服务配置无效。");
  for (const key of [
    "stateDir",
    "repoRoot",
    ...(input.unifiedApiBaseUrl ? [] : ["bundleDir"]),
  ])
    if (typeof input[key] !== "string" || !isAbsolute(input[key]))
      throw new ReportError(503, "报告目录须由服务程序以绝对路径配置。");
  const repoRoot = await realpath(input.repoRoot),
    bundleDir = input.unifiedApiBaseUrl
      ? null
      : await realpath(input.bundleDir);
  const stateDir = await privateDirectory(input.stateDir);
  if (
    contains(repoRoot, stateDir) ||
    (bundleDir &&
      (contains(repoRoot, bundleDir) ||
        contains(stateDir, bundleDir) ||
        contains(bundleDir, stateDir)))
  )
    throw new ReportError(503, "报告状态与指定的数据须使用 Git 外的独立目录。");
  const [pythonPath, fontPath, modelConfigPath] = await Promise.all(
    ["pythonPath", "fontPath", "modelConfigPath"].map((key) =>
      configuredFile(input[key], { preserveEntrypoint: key === "pythonPath" }),
    ),
  );
  // 旧配置中的金额字段仅兼容读取，不再参与运行。
  const timeoutSeconds = input.timeoutSeconds ?? 1200;
  if (
    !Number.isInteger(timeoutSeconds) ||
    timeoutSeconds < 1 ||
    timeoutSeconds > 1200
  )
    throw new ReportError(503, "报告时限必须不超过 20 分钟。");
  if (input.unifiedApiBaseUrl) {
    const endpoint = new URL(input.unifiedApiBaseUrl);
    if (
      !["http:", "https:"].includes(endpoint.protocol) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash
    )
      throw new ReportError(503, "统一业务入口无效。");
    return {
      stateDir,
      repoRoot,
      pythonPath,
      fontPath,
      modelConfigPath,
      timeoutSeconds,
      scope: null,
      entities: [],
      defaults: null,
      unifiedSource: createUnifiedReportSource({
        apiBaseUrl: endpoint.origin,
        cacheDir: stateDir + "-unified-data",
      }),
    };
  }
  const manifestRaw = await readSafe(bundleDir, "manifest.json"),
    manifest = JSON.parse(manifestRaw);
  const scope = {
    collector: String(manifest.scope?.collector ?? "").toLowerCase(),
    country: manifest.scope?.country,
    start: exactTime(manifest.scope?.start),
    end: exactTime(manifest.scope?.end),
    timezone: "UTC",
  };
  if (
    scope.collector !== "rrc25" ||
    scope.country !== "IR" ||
    scope.start >= scope.end
  )
    throw new ReportError(503, "本试用版仅支持已配置的 RRC25 伊朗数据表。");
  const tables = {};
  for (const name of [
    "country",
    "asn",
    "metadata",
    "prefix_states",
    "path_states",
  ]) {
    const item = manifest.tables?.[name];
    if (
      !item ||
      typeof item.file !== "string" ||
      item.file.includes("/") ||
      extname(item.file) !== ".json"
    )
      throw new ReportError(503, "指定的数据缺少必需表。");
    const bytes = await readSafe(bundleDir, item.file);
    if (hash(bytes) !== item.sha256)
      throw new ReportError(503, "指定的数据摘要校验失败。");
    tables[name] = JSON.parse(bytes);
    // 路径表保留前、后两个状态数组及固定前缀/邻居集合，其 rows 是 before+after。
    if (name === "path_states") {
      const paths = tables[name];
      if (
        !isObject(paths) ||
        !["prefixes", "peers", "before", "after"].every((key) =>
          Array.isArray(paths[key]),
        ) ||
        !isObject(paths.scope) ||
        paths.before.length + paths.after.length !== item.rows
      )
        throw new ReportError(503, "已保存的路径状态表结构或行数校验失败。");
    } else if (
      !Array.isArray(tables[name]) ||
      tables[name].length !== item.rows
    )
      throw new ReportError(503, "指定的数据表行数校验失败。");
  }
  const asns = [
    ...new Set(tables.asn.map((row) => String(row.entity ?? row.asn ?? ""))),
  ];
  if (
    !asns.length ||
    asns.some((asn) => !/^[1-9]\d{0,9}$/.test(asn) || Number(asn) > 4294967295)
  )
    throw new ReportError(503, "指定的数据没有有效的 AS 时序。");
  const metadata = new Map(
    tables.metadata.map((row) => [String(row.asn), row]),
  );
  const entities = asns
    .sort((a, b) => Number(a) - Number(b))
    .map((asn) => ({
      asn,
      name: String(metadata.get(asn)?.as_name ?? `AS${asn}`),
      organization: String(metadata.get(asn)?.org_name ?? "Unknown"),
    }));
  const expected = {
    reference: { start: "2026-02-27T00:00:00Z", end: "2026-02-27T06:00:00Z" },
    comparison: { start: "2026-02-28T09:00:00Z", end: "2026-02-28T15:00:00Z" },
  };
  const defaults = Object.values(expected).every(
    (window) => window.start >= scope.start && window.end <= scope.end,
  )
    ? expected
    : null;
  return {
    stateDir,
    repoRoot,
    bundleDir,
    pythonPath,
    fontPath,
    modelConfigPath,
    timeoutSeconds,
    scope,
    entities,
    defaults,
    manifestSha256: hash(manifestRaw),
  };
}

export async function createReportService({
  config: input,
  spawnWorker,
  recover = true,
} = {}) {
  if (!input) {
    const unavailable = () => {
      throw new ReportError(503, "报告功能尚未配置。");
    };
    return {
      status: async () => ({
        configured: false,
        busy: false,
        activeJobId: null,
        reason: "报告功能尚未配置。",
        limits: {
          ...RUN_LIMITS,
          maxCorrectionRounds: MAX_CORRECTIONS,
        },
        scope: null,
      }),
      catalog: async () => ({
        scope: null,
        entities: [],
        modes: [],
        defaults: null,
      }),
      list: async () => [],
      get: unavailable,
      create: unavailable,
      revise: unavailable,
      readDocument: unavailable,
      cancel: unavailable,
      requestCorrection: unavailable,
      asset: unavailable,
      download: unavailable,
      review: unavailable,
      inspectReview: unavailable,
      applyReview: unavailable,
      importReviewed: unavailable,
      close: async () => {},
    };
  }
  let config;
  try {
    config = await configure(input);
  } catch (error) {
    if (error instanceof ReportError && error.status === 503) throw error;
    throw new ReportError(
      503,
      "报告配置或指定的数据未通过校验，请检查服务程序配置。",
    );
  }
  const store = await createReportStore({ stateDir: config.stateDir });
  let active = null,
    closing = false;
  const limits = {
    ...RUN_LIMITS,
    timeoutSeconds: config.timeoutSeconds,
    maxCorrectionRounds: MAX_CORRECTIONS,
  };
  const publicJob = (job) => ({
    id: job.id,
    title: job.title,
    state: job.state,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    task: job.task,
    correctionRound: job.correctionRound,
    parentReportId: job.parentReportId ?? null,
    conversation: job.conversation
      ? {
          sessionId: job.conversation.sessionId,
          turnId: job.conversation.turnId,
        }
      : null,
    dataVersion: job.dataBinding?.version ?? null,
    dataSource: job.sourceMode === "unified" ? "unified" : "historical",
    ...(Number.isFinite(job.maxCostCny) ? { maxCostCny: job.maxCostCny } : {}),
    usage: job.usage,
    summary: job.summary ?? "",
    review: job.review
      ? {
          reviewer: job.review.reviewer,
          scope: job.review.scope,
          confirmedErrors: job.review.confirmedErrors,
          omissions: job.review.omissions,
          unverified: job.review.unverified,
          reviewedAt: job.review.reviewedAt,
        }
      : null,
    origin: job.origin ?? "generated",
    assets: (job.version?.assets ?? []).map(({ path, bytes, contentType }) => ({
      path,
      bytes,
      contentType,
      url: `/api/reports/${job.id}/assets/${encodePath(path)}`,
    })),
    previewUrl: job.version
      ? `/api/reports/${job.id}/assets/report.html`
      : null,
    markdownUrl: job.version ? `/api/reports/${job.id}/assets/report.md` : null,
    downloadUrl:
      job.state === "released" ? `/api/reports/${job.id}/download` : null,
  });
  const assertIdle = () => {
    if (closing) throw new ReportError(503, "报告服务正在关闭。");
    if (active)
      throw new ReportError(409, "已有报告正在生成，请等待或停止当前任务。");
  };
  function validateTask(value, scope = config.scope) {
    keys(value, [
      "mode",
      "asns",
      "reference",
      "comparison",
      "maxCostCny",
      "instructions",
    ]);
    if (value.maxCostCny !== undefined && !Number.isFinite(value.maxCostCny))
      throw new ReportError(400, "旧金额字段必须为数值。");
    if (!["full", "windows"].includes(value.mode))
      throw new ReportError(400, "请选择全期报告或两窗比较。");
    const asns = value.asns ?? [];
    if (
      !Array.isArray(asns) ||
      asns.length > (config.unifiedSource ? 8 : config.entities.length) ||
      asns.some(
        (asn) =>
          typeof asn !== "string" ||
          (config.unifiedSource
            ? !/^[1-9]\d{0,9}$/.test(asn) || Number(asn) > 4294967295
            : !config.entities.some((entity) => entity.asn === asn)),
      ) ||
      new Set(asns).size !== asns.length
    )
      throw new ReportError(400, "请指定有效的 AS；统一报告每份最多 8 个。");
    const task = { mode: value.mode, asns: [...asns] };
    if (value.instructions !== undefined)
      task.instructions = instructions(value.instructions);
    if (value.mode === "windows") {
      task.reference = boundedWindow(value.reference, scope);
      task.comparison = boundedWindow(value.comparison, scope);
    } else if (value.reference !== undefined || value.comparison !== undefined)
      throw new ReportError(400, "全期报告不接受自定义比较窗口。");
    return task;
  }
  function instructions(value) {
    if (typeof value !== "string" || !value.trim() || value.length > 4000)
      throw new ReportError(400, "请提供不超过 4000 字的报告要求。");
    return value.trim();
  }
  function conversationContext(value) {
    if (value === undefined) return null;
    if (
      !isObject(value) ||
      !UUID.test(value.sessionId ?? "") ||
      !UUID.test(value.turnId ?? "") ||
      typeof value.question !== "string" ||
      Buffer.byteLength(JSON.stringify(value)) > CONVERSATION_BYTES
    )
      throw new ReportError(
        400,
        "报告会话上下文无效或超过 8 MiB；未截断或丢弃来源。",
      );
    return structuredClone(value);
  }
  // 同一轮工具重放只返回原任务，不重复启动模型或产生重复调用。
  async function priorTask(conversation, parentReportId = null) {
    if (!conversation) return null;
    for (const id of await store.ids()) {
      const job = await store.read(id);
      if (
        job.conversation?.sessionId === conversation.sessionId &&
        job.conversation?.turnId === conversation.turnId &&
        (job.parentReportId ?? null) === parentReportId
      )
        return job;
    }
    return null;
  }
  // 恢复只标记中断；既不重放队列，也不复用可能仍在结算的请求额度。
  if (recover)
    for (const id of await store.ids()) {
      const item = await store.read(id);
      if (["queued", "running"].includes(item.state))
        await store.update(id, (current) => ({
          ...current,
          state: "failed",
          summary: "服务重启中断了本次任务；未自动重发模型请求。",
          usage: {
            ...current.usage,
            costCny: current.state === "running" ? null : current.usage.costCny,
            calls: current.state === "running" ? null : current.usage.calls,
            uncertain: current.state === "running" || current.usage.uncertain,
          },
        }));
    }
  function stopChild(run) {
    run.inputController?.abort();
    if (!run.child || run.exited) return;
    const kill = (signal) => {
      try {
        if (run.child.pid && !spawnWorker && process.platform !== "win32")
          process.kill(-run.child.pid, signal);
        else run.child.kill(signal);
      } catch {
        /* 已退出的进程无需再停止。 */
      }
    };
    kill("SIGTERM");
    run.forceTimer = setTimeout(() => {
      if (!run.exited) kill("SIGKILL");
    }, 2000);
    run.forceTimer.unref?.();
  }
  async function execute(run) {
    let attemptDir,
      request,
      result,
      interrupted = false;
    run.timer = setTimeout(() => {
      run.timedOut = true;
      stopChild(run);
    }, config.timeoutSeconds * 1000);
    run.timer.unref?.();
    try {
      let job = await store.read(run.id);
      if (job.state !== "queued" || run.cancelled || closing) return;
      if (job.sourceMode === "unified" && !job.dataBinding) {
        // 先返回持久任务标识，再读取输入；保存输入期间也可停止，尚未发生模型费用。
        const dataBinding = await config.unifiedSource.freeze({
          signal: run.inputController.signal,
          task: job.task,
        });
        if (job.task.mode === "windows")
          for (const window of [job.task.reference, job.task.comparison])
            boundedWindow(window, dataBinding.scope);
        if (run.cancelled || closing) return;
        job = await store.update(job.id, (current) => {
          if (run.cancelled || closing || current.state !== "queued")
            throw new ReportError(409, "输入读取已停止。");
          return { ...current, dataBinding };
        });
      }
      const binding = job.dataBinding ?? config;
      if (
        hash(await readSafe(binding.bundleDir, "manifest.json")) !==
        binding.manifestSha256
      )
        throw new ReportError(
          503,
          "指定的数据绑定发生变化，请检查后重新配置。",
        );
      attemptDir = await privateDirectory(
        join(store.jobDir(job.id), "attempts", String(job.correctionRound)),
      );
      request = {
        jobDir: attemptDir,
        bundleDir: binding.bundleDir,
        repoRoot: config.repoRoot,
        pythonPath: config.pythonPath,
        fontPath: config.fontPath,
        modelConfigPath: config.modelConfigPath,
        task: job.task,
        maxCalls: RUN_LIMITS.maxCalls,
        timeoutSeconds: config.timeoutSeconds,
        correctionRound: job.correctionRound,
        bundleManifestSha256: binding.manifestSha256,
      };
      if (job.conversation) request.conversation = job.conversation;
      if (job.parentVersion && job.correctionRound === 0) {
        request.userRevision = true;
        request.previousReportDir = join(
          store.jobDir(job.parentReportId),
          job.parentVersion.dir,
          "public",
        );
        request.previousAssets = job.parentVersion.assets;
      }
      if (job.correctionRound > 0) {
        request.previousReportDir = join(
          store.jobDir(job.id),
          job.version.dir,
          "public",
        );
        request.confirmedErrors = job.review.confirmedErrors;
      }
      const requestPath = join(attemptDir, "request.json");
      await atomicJson(attemptDir, "request.json", request);
      await store.update(job.id, (current) => {
        if (current.state !== "queued")
          throw new ReportError(409, "任务已停止。");
        return {
          ...current,
          state: "running",
          summary: job.correctionRound
            ? "作者正在根据独立审阅的确认错误修订报告。"
            : "作者正在读取已保存的数据，计算并撰写报告。",
        };
      });
      if (run.cancelled || closing) {
        interrupted = true;
        return;
      }
      if (run.timedOut)
        throw new ReportError(
          409,
          `任务超过 ${config.timeoutSeconds} 秒时限，已停止。`,
        );
      run.child = spawnWorker
        ? spawnWorker(requestPath, { cwd: moduleDir, request })
        : spawn(
            process.execPath,
            [join(moduleDir, "worker.mjs"), "--request", requestPath],
            {
              cwd: moduleDir,
              stdio: "ignore",
              detached: process.platform !== "win32",
              env: { ...process.env },
            },
          );
      await new Promise((done, reject) => {
        run.child.once("error", reject);
        run.child.once("close", (code, signal) => {
          run.exited = true;
          run.exitCode = code;
          run.exitSignal = signal;
          done();
        });
      });
      try {
        result = await readJsonSafe(attemptDir, "worker-result.json");
      } catch {
        result = null;
      }
      const rawUsage = result?.usage;
      const validUsage =
        rawUsage &&
        Number.isFinite(rawUsage.costCny) &&
        rawUsage.costCny >= 0 &&
        rawUsage.uncertain === false;
      const usage = {
        costCny: validUsage ? roundMoney(rawUsage.costCny) : null,
        calls:
          Number.isInteger(rawUsage?.calls) && rawUsage.calls >= 0
            ? rawUsage.calls
            : null,
        uncertain: !validUsage,
      };
      job = await store.update(job.id, (current) => ({
        ...current,
        usage: {
          costCny:
            current.usage.costCny === null ||
            usage.costCny === null ||
            current.usage.uncertain
              ? null
              : roundMoney(current.usage.costCny + usage.costCny),
          calls:
            current.usage.calls === null || usage.calls === null
              ? null
              : current.usage.calls + usage.calls,
          uncertain: current.usage.uncertain || usage.uncertain,
        },
        attempts: [
          ...(current.attempts ?? []),
          {
            round: job.correctionRound,
            usage,
            completedAt: new Date().toISOString(),
          },
        ],
      }));
      if (
        run.cancelled ||
        closing ||
        job.state === "cancelled" ||
        result?.state === "cancelled"
      ) {
        await store.update(job.id, (current) => ({
          ...current,
          state: "cancelled",
          summary: "任务已停止，未自动重发模型请求。",
        }));
        return;
      }
      if (run.timedOut)
        throw new ReportError(
          409,
          `任务超过 ${config.timeoutSeconds} 秒时限，已停止。`,
        );
      if (result?.state !== "submitted" || run.exitCode !== 0)
        throw new ReportError(409, failureSummary(result?.failureCode));
      const submission = await readJsonSafe(attemptDir, "submission.json");
      const version = await store.seal(
        job.id,
        attemptDir,
        submission,
        job.correctionRound,
      );
      await store.update(job.id, (current) => {
        // 保存报告需要读写文件；用户在这段时间停止时，完成回调不得覆盖已保存的取消。
        if (run.cancelled || closing || current.state === "cancelled")
          return {
            ...current,
            state: "cancelled",
            summary: "任务已停止，未自动重发模型请求。",
          };
        if (run.timedOut)
          return {
            ...current,
            state: "failed",
            summary: `任务超过 ${config.timeoutSeconds} 秒时限，已停止。`,
          };
        if (current.state !== "running")
          throw new ReportError(409, "报告状态已变化，不能覆盖为待审。");
        return {
          ...current,
          state: "awaiting_review",
          version,
          review: null,
          summary: "作者已提交图文报告，等待独立审阅；当前可预览。",
        };
      });
    } catch (error) {
      try {
        await store.update(run.id, (current) => {
          if (current.state === "cancelled") return current;
          const state = run.cancelled || closing ? "cancelled" : "failed";
          return {
            ...current,
            state,
            summary: run.timedOut
              ? `任务超过 ${config.timeoutSeconds} 秒时限，已停止。`
              : error instanceof ReportError
                ? error.message
                : "报告生成或文件校验未完成，运行记录已保存。",
            usage:
              request && !result && run.child
                ? {
                    ...current.usage,
                    costCny: null,
                    calls: null,
                    uncertain: true,
                  }
                : current.usage,
          };
        });
      } catch {
        /* 主状态记录不可写时保留原记录，启动恢复会明确中断。 */
      }
    } finally {
      clearTimeout(run.timer);
      clearTimeout(run.forceTimer);
      if (interrupted)
        await store.update(run.id, (current) => ({
          ...current,
          state: "cancelled",
          summary: "任务在模型请求前停止。",
        }));
      if (active === run) active = null;
    }
  }
  function schedule(id) {
    const run = {
      id,
      cancelled: false,
      child: null,
      promise: null,
      exited: false,
      inputController: new AbortController(),
    };
    active = run;
    run.promise = Promise.resolve().then(() => execute(run));
    return run;
  }
  return {
    status: async () => ({
      configured: true,
      busy: Boolean(active),
      activeJobId: active?.id ?? null,
      limits,
      scope: config.scope,
    }),
    catalog: async (options) =>
      config.unifiedSource
        ? config.unifiedSource.catalog(options)
        : {
            scope: config.scope,
            entities: config.entities,
            modes: ["full", "windows"],
            defaults: config.defaults,
          },
    async list() {
      const jobs = [];
      for (const id of await store.ids()) {
        try {
          jobs.push(publicJob(await store.read(id)));
        } catch {
          /* 损坏记录不伪装成已通过报告。 */
        }
      }
      return jobs
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 100);
    },
    async get(id) {
      return publicJob(await store.read(id));
    },
    async create(value, { conversation, signal } = {}) {
      conversation = conversationContext(conversation);
      const prior = await priorTask(conversation);
      if (prior) return publicJob(prior);
      signal?.throwIfAborted();
      assertIdle();
      active = { id: null, pending: true };
      try {
        const scope =
          config.unifiedSource && value?.mode === "windows"
            ? (await config.unifiedSource.catalog({ signal })).scope
            : config.scope;
        const task = validateTask(value, scope);
        if (closing)
          throw new ReportError(503, "报告服务正在关闭，未请求模型。");
        const job = await store.create({
          title:
            (task.asns.length
              ? "伊朗与 " + task.asns.map((asn) => "AS" + asn).join("、")
              : "伊朗 BGP") +
            (task.mode === "full" ? " 全期观测报告" : " 两窗比较"),
          task,
          conversation,
          sourceMode: config.unifiedSource ? "unified" : "historical",
          correctionRound: 0,
          state: "queued",
          summary: config.unifiedSource
            ? "正在读取最新统一数据，尚未请求模型。"
            : "任务已排队，准备使用指定的数据生成。",
          usage: { costCny: 0, calls: 0, uncertain: false },
          attempts: [],
        });
        if (signal?.aborted) {
          active = null;
          return publicJob(
            await store.update(job.id, (current) => ({
              ...current,
              state: "cancelled",
              summary: "请求已停止，未启动报告模型。",
            })),
          );
        }
        schedule(job.id);
        return publicJob(job);
      } catch (error) {
        active = null;
        throw error;
      }
    },
    async revise(id, value, { conversation, signal } = {}) {
      keys(value, ["instructions", "maxCostCny"]);
      if (value.maxCostCny !== undefined && !Number.isFinite(value.maxCostCny))
        throw new ReportError(400, "旧金额字段必须为数值。");
      const requirement = instructions(value.instructions);
      conversation = conversationContext(conversation);
      const prior = await priorTask(conversation, id);
      if (prior) return publicJob(prior);
      signal?.throwIfAborted();
      assertIdle();
      active = { id: null, pending: true };
      try {
        const parent = await store.read(id);
        await store.target(id);
        if (
          ![
            "awaiting_review",
            "revision_required",
            "released",
            "failed",
            "cancelled",
          ].includes(parent.state)
        )
          throw new ReportError(409, "只有已提交的报告可以按用户要求修订。");
        if (config.unifiedSource && !parent.dataBinding)
          throw new ReportError(
            409,
            "这份旧报告没有统一数据绑定；请先从最新数据创建报告。",
          );
        const task = { ...parent.task, instructions: requirement };
        const job = await store.create({
          title: parent.title.replace(/ · 修订稿$/, "") + " · 修订稿",
          task,
          conversation,
          parentReportId: id,
          parentVersion: parent.version,
          sourceMode: parent.sourceMode,
          dataBinding: parent.dataBinding,
          correctionRound: 0,
          state: "queued",
          summary:
            "已保留原稿；正在按本次修改要求生成新稿，沿用原报告数据版本。",
          usage: { costCny: 0, calls: 0, uncertain: false },
          attempts: [],
        });
        if (signal?.aborted) {
          active = null;
          return publicJob(
            await store.update(job.id, (current) => ({
              ...current,
              state: "cancelled",
              summary: "请求已停止，原稿保留，未启动修订模型。",
            })),
          );
        }
        schedule(job.id);
        return publicJob(job);
      } catch (error) {
        active = null;
        throw error;
      }
    },
    async readDocument(id, { path = "report.md", offset = 0 } = {}) {
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        ![".md", ".json", ".csv", ".txt", ".svg"].includes(extname(path))
      )
        throw new ReportError(
          400,
          "请选择报告中的文本或证据文件，并使用有效的字符位置。",
        );
      const { content } = await store.asset(id, path),
        text = content.toString("utf8");
      if (offset > text.length)
        throw new ReportError(400, "读取位置超出文件长度。");
      const page = text.slice(offset, offset + 12000);
      return {
        path,
        sha256: hash(content),
        offset,
        text: page,
        totalCharacters: text.length,
        nextOffset:
          offset + page.length < text.length ? offset + page.length : null,
      };
    },
    async cancel(id) {
      const current = await store.read(id);
      if (!["queued", "running"].includes(current.state))
        return publicJob(current);
      if (!active || active.id !== id)
        throw new ReportError(409, "本任务没有可停止的运行进程。");
      active.cancelled = true;
      stopChild(active);
      return publicJob(
        await store.update(id, (job) => ({
          ...job,
          state: "cancelled",
          summary: "正在停止任务，已发生请求的费用仍会核算。",
        })),
      );
    },
    async requestCorrection(id) {
      assertIdle();
      active = { id, pending: true };
      try {
        const job = await store.update(id, (current) => {
          if (config.unifiedSource && !current.dataBinding)
            throw new ReportError(
              409,
              "这份报告属于旧数据版本，保留原文与审阅记录；请新建报告使用最新统一数据。",
            );
          if (
            current.state !== "revision_required" ||
            !current.review?.confirmedErrors?.length ||
            current.review.submissionDigest !== current.version?.digest
          )
            throw new ReportError(
              409,
              "只有当前独立审阅确认的错误可以交回修正。",
            );
          if (current.correctionRound >= MAX_CORRECTIONS)
            throw new ReportError(409, "已达到两轮确认错误修正上限。");
          return {
            ...current,
            state: "queued",
            correctionRound: current.correctionRound + 1,
            summary: "准备将本版本确认错误交回作者修正。",
          };
        });
        schedule(id);
        return publicJob(job);
      } catch (error) {
        active = null;
        throw error;
      }
    },
    asset: store.asset,
    download: store.download,
    async review(id) {
      return (await this.get(id)).review;
    },
    inspectReview: store.target,
    async applyReview(id, review) {
      return publicJob(await store.applyReview(id, review));
    },
    async importReviewed(value) {
      assertIdle();
      keys(value, [
        "title",
        "task",
        "sourceDir",
        "report",
        "analysis",
        "assets",
        "provenance",
      ]);
      const task = validateTask(value.task),
        sourceDir = await realpath(value.sourceDir);
      if (
        typeof value.title !== "string" ||
        !value.title.trim() ||
        value.title.length > 200 ||
        !Array.isArray(value.assets) ||
        value.assets.length > 100
      )
        throw new ReportError(400, "历史导入须提供标题和明确图件清单。");
      relativePath(value.report);
      relativePath(value.analysis);
      const paths = [
        ...new Set([value.report, value.analysis, ...value.assets]),
      ];
      if (
        paths.some(
          (path) =>
            ![
              ".md",
              ".png",
              ".svg",
              ".jpg",
              ".jpeg",
              ".csv",
              ".json",
              ".txt",
            ].includes(extname(path)),
        )
      )
        throw new ReportError(400, "历史导入清单包含不支持的文件类型。");
      const provenance = isObject(value.provenance)
        ? Object.fromEntries(
            ["author", "authorReportSha256", "sourceReview", "note"]
              .filter((key) => typeof value.provenance[key] === "string")
              .map((key) => [key, value.provenance[key]]),
          )
        : {};
      const original = await readSafe(sourceDir, value.report);
      if (
        provenance.authorReportSha256 &&
        hash(original) !== provenance.authorReportSha256
      )
        throw new ReportError(409, "历史作者正文摘要与导入说明不符。");
      provenance.authorReportSha256 = hash(original);
      const job = await store.create({
        title: value.title,
        task,
        correctionRound: 0,
        state: "queued",
        summary: "正在复制历史报告文件。",
        origin: "historical_import",
        provenance,
        usage: { costCny: 0, calls: 0, uncertain: false },
        attempts: [],
      });
      try {
        const attemptDir = await privateDirectory(
          join(store.jobDir(job.id), "attempts", "0"),
        );
        await mkdir(join(attemptDir, "work"), { mode: 0o700 });
        for (const path of paths) {
          relativePath(path);
          const bytes = await readSafe(sourceDir, path);
          await mkdir(dirname(join(attemptDir, "work", path)), {
            recursive: true,
            mode: 0o700,
          });
          await writeFile(join(attemptDir, "work", path), bytes, {
            mode: 0o600,
            flag: "wx",
          });
        }
        const submission = await assembleReport({
          jobDir: attemptDir,
          reportPath: `work/${value.report}`,
          analysisPath: `work/${value.analysis}`,
        });
        const version = await store.seal(job.id, attemptDir, submission, 0);
        return publicJob(
          await store.update(job.id, (current) => ({
            ...current,
            state: "awaiting_review",
            version,
            summary:
              "历史作者材料已复制并装配图件，等待服务程序绑定独立审阅记录。",
          })),
        );
      } catch (error) {
        await store.update(job.id, (current) => ({
          ...current,
          state: "failed",
          summary: "历史导入或文件校验未完成。",
        }));
        throw error;
      }
    },
    async close() {
      closing = true;
      config.unifiedSource?.close();
      const run = active;
      if (run && !run.pending) {
        run.cancelled = true;
        stopChild(run);
        await run.promise;
      }
    },
  };
}
