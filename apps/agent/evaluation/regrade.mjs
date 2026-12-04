// 中文伪代码：判分规则或用例修订后，用已保存的运行结果按当前 cases.yaml 重新判分，不再调用模型。
// 做法：把原结果整理为回放清单，由 promptfoo 以 saved 模式原样回放并完整重算判分与统计；
// 结果写入原运行目录下新的 regraded-<时间>/，并进入本机结果库（描述带“重判”），原结果保持不变。
//   node regrade.mjs --run <运行目录>
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { renderSummary, summarize } from './trace-summary.mjs';
import { buildAcceptance, captureIdentity, digest } from './acceptance.mjs';

// 旧格式账本不记录预算拦截：若所有已发出的请求都没有网络错误，报“Connection error.”的轮次只能是发出前被拦截。
export function inferLegacyBudgetBlocks(rows, ledger) {
  if (!ledger || ledger.blocked || ledger.calls.some(call => call.error)) return 0;
  let inferred = 0;
  for (const row of rows) for (const turn of row.response?.metadata?.turns ?? [])
    if (turn.status !== 'completed' && turn.error === 'Connection error.' && !turn.budgetBlocked) { turn.budgetBlocked = true; inferred++; }
  return inferred;
}

// 回放清单按“模型 + 题号 + 第几次”定位：模型取运行记录，缺失时取原提供方标签；
// 次数优先取历史目录名中的 -r<次>，没有时按同一模型同题出现顺序。
export function savedEntries(rows) {
  const seen = {};
  return rows.filter(row => !row.testCase?.metadata?.control).map(row => {
    const caseId = row.testCase?.vars?.caseId;
    const model = row.response?.metadata?.model ?? row.provider?.label ?? 'unknown';
    const key = `${model}\u0000${caseId}`;
    const order = seen[key] = (seen[key] ?? -1) + 1;
    const named = /-r(\d+)\/history$/.exec(row.response?.metadata?.historyDir ?? '');
    return { model, caseId, repeat:named ? Number(named[1]) : order, response:row.response };
  });
}

// 只运行原结果中出现过的模型对应的回放提供方（按标签精确匹配）。
export const providerFilter = entries => `^(${[...new Set(entries.map(entry => entry.model))].map(model => model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`;
// 只重判原结果中出现过的题目（用例描述以“题号 + 空格”开头，与 run-eval --cases 相同）；只跑了部分题目的运行不应因其余题目缺结果而报错。
export const caseFilter = entries => `^(${[...new Set(entries.map(entry => entry.caseId))].join('|')}) `;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options:{ run:{ type:'string' } } });
  if (!values.run) throw new Error('请用 --run 指定要重判的运行目录。');
  const here = fileURLToPath(new URL('.', import.meta.url));
  const runDir = resolve(values.run);
  const file = JSON.parse(await readFile(join(runDir, 'results.json'), 'utf8'));
  let ledger = null;
  try { ledger = JSON.parse(await readFile(join(runDir, '费用账本.json'), 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  let original = null;
  try { original = JSON.parse(await readFile(join(runDir, 'provenance.json'), 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const current = await captureIdentity(resolve(here, '../../..'));
  // 重判只更新评分器/案例身份；候选始终继承原始运行，旧记录缺身份时保持 Unknown。
  const provenance = { ...current, candidate:original?.candidate ?? null, sourceCommit:original?.sourceCommit ?? null,
    originalProvenance:original, originalResultsSha256:digest(file), gradingSuite:current.suite };
  let originalReceipt = null;
  try { originalReceipt = JSON.parse(await readFile(join(runDir, 'acceptance.json'), 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  provenance.originalResultVerified = originalReceipt?.resultsSha256 === digest(file);
  const rows = structuredClone(file.results.results);
  const inferred = inferLegacyBudgetBlocks(rows, ledger);
  const entries = savedEntries(rows);
  const mode = entries.find(entry => entry.response?.metadata?.mode)?.response.metadata.mode ?? 'unknown';
  const repeat = Math.max(1, ...entries.map(entry => entry.repeat + 1));
  const out = join(runDir, `regraded-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  await mkdir(out, { recursive:true, mode:0o700 });
  await writeFile(join(out, 'original-results.json'), JSON.stringify(file) + '\n', { mode:0o600 });
  await writeFile(join(out, 'saved.json'), JSON.stringify(entries) + '\n', { mode:0o600 });
  await writeFile(join(out, 'provenance.json'), JSON.stringify(provenance, null, 2) + '\n', { mode:0o600 });
  // 与 run-eval.mjs 相同的隔离状态目录与关闭项。
  const env = { ...process.env, PROMPTFOO_CONFIG_DIR:join(dirname(dirname(runDir)), 'promptfoo'), PROMPTFOO_DISABLE_TELEMETRY:'1',
    PROMPTFOO_DISABLE_UPDATE:'1', PROMPTFOO_DISABLE_SHARING:'1', PROMPTFOO_DISABLE_REMOTE_GENERATION:'1', PROMPTFOO_DISABLE_VAR_EXPANSION:'1',
    DOMEYE_EVAL_SAVED:join(out, 'saved.json') };
  for (const key of ['OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', 'PROMPTFOO_OTEL_ENDPOINT']) delete env[key];
  const code = await new Promise((done, reject) => {
    const child = spawn(process.execPath, [join(here, 'node_modules/.bin/promptfoo'), 'eval', '-c', join(here, 'promptfooconfig.regrade.yaml'),
      '-o', join(out, 'results.json'), '--repeat', String(repeat), '-j', '4', '--no-cache', '--no-progress-bar', '--no-table', '--no-share',
      '--filter-providers', providerFilter(entries), '--filter-pattern', caseFilter(entries)],
      { cwd:here, env, stdio:['ignore', 'ignore', 'inherit'] });
    child.on('error', reject);
    child.on('close', done);
  });
  let regraded;
  try { regraded = JSON.parse(await readFile(join(out, 'results.json'), 'utf8')); }
  catch { throw new Error(`重判未生成结果（退出码 ${code}）。`); }
  const after = await captureIdentity(resolve(here, '../../..'));
  const policy = JSON.parse(await readFile(join(here, 'acceptance-policy.json'), 'utf8'));
  const contracts = JSON.parse(await readFile(join(here, 'case-contract.json'), 'utf8'));
  const acceptance = buildAcceptance({ mode, before:provenance, after, results:regraded, policy, contracts, origin:runDir });
  const summary = summarize(regraded, { mode, repeat, policy, matrix:acceptance.matrix });
  summary.regraded = { from:runDir, inferredLegacyBudgetBlocks:inferred };
  summary.provenance = provenance;
  summary.releaseAcceptance = { eligible:acceptance.releaseEligible, errors:acceptance.errors };
  await writeFile(join(out, 'acceptance.json'), JSON.stringify(acceptance, null, 2) + '\n', { mode:0o600 });
  await writeFile(join(out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', { mode:0o600 });
  const markdown = renderSummary(summary) + (inferred ? `\n注：旧格式账本未记录预算拦截；依据“已发请求均无网络错误”推断 ${inferred} 轮为预算拦截。\n` : '');
  await writeFile(join(out, 'summary.md'), markdown, { mode:0o600 });
  console.log(markdown + `\n重判结果：${out}\n已进入本机结果库，可用 make query-eval-view 查看（描述带“重判”）。\n`);
}
