// 中文伪代码：评测统一入口。建立本次运行目录与隔离的 promptfoo 状态目录，关闭使用统计、更新检查与分享，
// 运行 promptfoo，再由结果和逐轮诊断记录生成指标汇总。运行结果放在仓库 .local/（Git 外），不上传。
//   离线：node run-eval.mjs --mode offline
//   只读前检：node run-eval.mjs --mode live --preflight-only [--docs-config <检索配置>]
//   真实：node run-eval.mjs --mode live --model-config <问数模型配置副本> --budget <元> [--repeat 3] [--cases C1,C3] [--models deepseek-flash]
//   真实评测默认只跑 DeepSeek 主模型；GLM 仅在显式 --models 选择时作对照，不参与主门槛。
// 只在研发 Mac 上运行；模型配置使用当前问数 Agent 的配置副本（见运行手册「运行位置与密钥」）。
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { EVAL_MODELS } from './ledger.mjs';
import { evaluationExitCode, renderSummary, summarize } from './trace-summary.mjs';
import { buildAcceptance, captureIdentity, selectedModels, derivePolicyRuntimeIdentities } from './acceptance.mjs';
import { preflightCases } from './preflight.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const repo = resolve(here, '../../..');
const { values } = parseArgs({ options:{ mode:{ type:'string' }, repeat:{ type:'string' }, 'model-config':{ type:'string' }, 'docs-config':{ type:'string' },
  'preflight-only':{ type:'boolean', default:false }, budget:{ type:'string' }, cases:{ type:'string' }, models:{ type:'string' }, 'out-root':{ type:'string' } } });
const mode = values.mode;
if (!['offline', 'live'].includes(mode)) throw new Error('请用 --mode offline 或 --mode live。');
const repeat = Number(values.repeat ?? (mode === 'live' ? 3 : 1));
if (!Number.isInteger(repeat) || repeat < 1 || repeat > 10) throw new Error('--repeat 须为 1 至 10 的整数。');
const budget = values.budget === 'unlimited' ? 'unlimited' : Number(values.budget);
if (mode === 'live' && !values['preflight-only'] && (!values['model-config'] ||
    (budget !== 'unlimited' && (!Number.isFinite(budget) || budget <= 0))))
  throw new Error('真实评测须提供 --model-config（问数模型配置副本，仓库外、0600）与 --budget（本次费用上限，元；明确授权无限额时填 unlimited）。');
const policy = JSON.parse(await readFile(join(here, 'acceptance-policy.json'), 'utf8'));
const contracts = JSON.parse(await readFile(join(here, 'case-contract.json'), 'utf8'));
const models = selectedModels(policy, values.models);
if (mode === 'live' && models.length !== 1) throw new Error('主验收与对照须分开运行；每批只选一个模型，并分别授权预算、建立账本。');
if (models.some(id => !EVAL_MODELS[id])) throw new Error(`--models 只能取已登记评测计价的模型：${Object.keys(EVAL_MODELS).join('、')}。`);
const caseIds = values.cases?.split(',').map(id => id.trim()).filter(Boolean);
if (caseIds && (!caseIds.length || new Set(caseIds).size !== caseIds.length || caseIds.some(id => !policy.cases.includes(id)))) throw new Error('--cases 须为固定题库中不重复的题号。');

const outRoot = resolve(values['out-root'] ?? join(repo, '.local/query-eval'));
const runDir = join(outRoot, 'runs', `${new Date().toISOString().replace(/[:.]/g, '-')}-${values['preflight-only'] ? 'preflight-' : ''}${mode}`);
await mkdir(runDir, { recursive:true, mode:0o700 });
const env = { ...process.env,
  PROMPTFOO_CONFIG_DIR:join(outRoot, 'promptfoo'), PROMPTFOO_DISABLE_TELEMETRY:'1', PROMPTFOO_DISABLE_UPDATE:'1',
  PROMPTFOO_DISABLE_SHARING:'1', PROMPTFOO_DISABLE_REMOTE_GENERATION:'1', PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION:'1',
  PROMPTFOO_FAILED_TEST_EXIT_CODE:'100', PROMPTFOO_PASS_RATE_THRESHOLD:'100',
  PROMPTFOO_DISABLE_VAR_EXPANSION:'1', DOMEYE_EVAL_RUN_DIR:runDir,
  ...(mode === 'live' ? { ...(values['model-config'] ? { DOMEYE_EVAL_MODEL_CONFIG:resolve(values['model-config']) } : {}), DOMEYE_EVAL_BUDGET_CNY:String(budget),
    DOMEYE_EVAL_LEDGER:join(runDir, '费用账本.json'),
    ...(values['docs-config'] ? { DOMEYE_EVAL_DOCS_CONFIG:resolve(values['docs-config']) } : {}) } : {}) };
// Trace 只进入本机 promptfoo 结果库：清除可能让 promptfoo 把 span 另行导出到外部的环境变量。
for (const key of ['OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', 'PROMPTFOO_OTEL_ENDPOINT']) delete env[key];
const before = await captureIdentity(repo);
await writeFile(join(runDir, 'provenance.json'), JSON.stringify(before, null, 2) + '\n', { mode:0o600 });
if (contracts.sourceSha256 !== before.suite.files['apps/query/evaluation/cases.yaml']) throw new Error('固定题库合同未同步；先生成 case-contract.json，再运行评测。');
// 在任何模型配置读取或 promptfoo 启动之前检查整个计划，避免花费后才发现末尾题目不可执行。
let docsConfig, configError;
if (mode === 'live' && env.DOMEYE_EVAL_DOCS_CONFIG) {
  try { docsConfig = JSON.parse(await readFile(env.DOMEYE_EVAL_DOCS_CONFIG, 'utf8')); }
  catch { configError = { kind:'environment', code:'docs_config_unreadable', detail:'检索配置无法读取或不是合法 JSON' }; }
}
const preflight = await preflightCases({ mode, cases:caseIds ?? policy.cases, docsConfig });
if (configError) { preflight.status = 'invalid'; preflight.failures.push(configError); }
await writeFile(join(runDir, 'preflight.json'), JSON.stringify({ schema:'domeye-eval-preflight/v1', mode, models, cases:caseIds ?? policy.cases,
  modelRequests:0, ...preflight }, null, 2) + '\n', { mode:0o600 });
if (values['preflight-only'] || preflight.status !== 'valid') {
  console.log(`只读预检${preflight.status === 'valid' ? '通过' : '未就绪'}；未启动模型或 promptfoo。\n${preflight.failures.map(item => `${item.code}：${item.detail}`).join('\n')}\n预检记录：${join(runDir, 'preflight.json')}`);
  process.exit(preflight.status === 'valid' ? 0 : 1);
}
const resultsFile = join(runDir, 'results.json');
if (mode === 'live') {
  before.runtimeIdentities = await derivePolicyRuntimeIdentities(repo, policy);
  await writeFile(join(runDir, 'provenance.json'), JSON.stringify(before, null, 2) + '\n', { mode:0o600 });
}
const args = [join(here, 'node_modules/.bin/promptfoo'), 'eval', '-c', join(here, `promptfooconfig.${mode}.yaml`), '-o', resultsFile,
  '--repeat', String(repeat), '-j', mode === 'live' ? '1' : '4', '--no-cache', '--no-progress-bar', '--no-table', '--no-share',
  '--filter-pattern', `^(${(caseIds ?? policy.cases).join('|')}) ${!caseIds && mode === 'offline' ? '|^对照：' : ''}`,
  // 提供方标签与模型 ID 相同，按标签精确匹配。
  ...(mode === 'live' && models?.length ? ['--filter-providers', `^(${models.map(id => id.replace(/\./g, '\\.')).join('|')})$`] : [])];

const code = await new Promise((done, reject) => {
  const child = spawn(process.execPath, args, { cwd:here, env, stdio:'inherit' });
  child.on('error', reject);
  child.on('close', done);
});
let results;
try { results = JSON.parse(await readFile(resultsFile, 'utf8')); }
catch { throw new Error(`promptfoo 未生成结果（退出码 ${code}），请查看上方输出。`); }
const after = await captureIdentity(repo);
if (mode === 'live') after.runtimeIdentities = await derivePolicyRuntimeIdentities(repo, policy);
const acceptance = buildAcceptance({ mode, before, after, results, policy, contracts });
const summary = summarize(results, { mode, repeat, policy, matrix:acceptance.matrix });
summary.provenance = before;
summary.releaseAcceptance = { eligible:acceptance.releaseEligible, errors:acceptance.errors };
if (before.candidate.sha256 !== after.candidate.sha256 || before.suite.sha256 !== after.suite.sha256) {
  summary.gate.pass = false;
  summary.gate.errors.push('评测期间候选、案例或评分器内容发生变化');
}
await writeFile(join(runDir, 'acceptance.json'), JSON.stringify(acceptance, null, 2) + '\n', { mode:0o600 });
await writeFile(join(runDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', { mode:0o600 });
const markdown = renderSummary(summary);
await writeFile(join(runDir, 'summary.md'), markdown, { mode:0o600 });
console.log('\n' + markdown + `\n结果目录：${runDir}\n浏览明细：在仓库根目录运行 make query-eval-view\n`);
process.exitCode = evaluationExitCode(code, summary);
