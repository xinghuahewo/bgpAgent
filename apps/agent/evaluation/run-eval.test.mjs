// 中文伪代码：前检使用隔离输出目录与不存在的模型配置，验证任何付费准备之前即拒绝环境缺口。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile), runner = fileURLToPath(new URL('./run-eval.mjs', import.meta.url));
async function run(t, args) {
  const root = await mkdtemp(join(tmpdir(), 'domeye-eval-preflight-'));
  t.after(() => rm(root, { recursive:true, force:true }));
  const env = { ...process.env };
  delete env.DOMEYE_EVAL_DOCS_CONFIG;
  delete env.DOMEYE_EVAL_MODEL_CONFIG;
  let code = 0, stdout;
  try { ({ stdout } = await exec(process.execPath, [runner, '--out-root', root, ...args], { env, timeout:10000 })); }
  catch (error) { code = error.code; stdout = error.stdout; }
  const dirs = await readdir(join(root, 'runs'));
  assert.equal(dirs.length, 1);
  const directory = join(root, 'runs', dirs[0]);
  assert.deepEqual((await readdir(directory)).sort(), ['preflight.json', 'provenance.json']);
  assert.deepEqual((await readdir(root)).sort(), ['runs'], '未创建 promptfoo 状态库或费用账本');
  return { code, stdout, receipt:JSON.parse(await readFile(join(directory, 'preflight.json'), 'utf8')) };
}
test('无密钥和预算仍能只读前检；缺少真实索引与C40前置时不启动评测', async t => {
  const { code, stdout, receipt } = await run(t, ['--mode', 'live', '--preflight-only']);
  assert.equal(code, 1);
  assert.equal(receipt.modelRequests, 0);
  assert.equal(receipt.status, 'invalid');
  assert.deepEqual(receipt.models, ['deepseek-flash']);
  assert.equal(receipt.cases.length, 46);
  assert.ok(!receipt.cases.includes('C8') && !receipt.cases.includes('C43'));
  assert.ok(receipt.cases.includes('C44') && receipt.cases.includes('C45') && receipt.cases.includes('C46'));
  assert.ok(receipt.failures.some(item => item.code === 'navigation_precondition_unverified'));
  assert.ok(receipt.failures.some(item => item.code === 'qmd_config_missing'));
  assert.match(stdout, /未启动模型或 promptfoo/);
});
test('正常 live 入口也先检查全批次，不读取不存在的模型配置或花费预算', async t => {
  const { code, receipt } = await run(t, ['--mode', 'live', '--cases', 'C20', '--model-config', '/missing-synthetic-model-config', '--budget', '1']);
  assert.equal(code, 1);
  assert.equal(receipt.modelRequests, 0);
  assert.deepEqual(receipt.cases, ['C20']);
  assert.deepEqual(receipt.failures.map(item => item.code), ['qmd_config_missing']);
});
test('离线只读前检可以通过，仍不启动promptfoo或回放', async t => {
  const { code, receipt } = await run(t, ['--mode', 'offline', '--preflight-only']);
  assert.equal(code, 0);
  assert.equal(receipt.status, 'valid');
  assert.equal(receipt.modelRequests, 0);
  assert.equal(receipt.retrieval.mode, 'frozen_stub');
});

test('明确授权无限额后仍先检查环境，不因旧数额上限拒绝', async t => {
  const { code, receipt } = await run(t, ['--mode', 'live', '--cases', 'C20', '--model-config', '/missing-synthetic-model-config', '--budget', 'unlimited']);
  assert.equal(code, 1);
  assert.equal(receipt.modelRequests, 0);
  assert.deepEqual(receipt.failures.map(item => item.code), ['qmd_config_missing']);
});

test('真实主验收与GLM对照禁止同批共用账本，入口在任何请求前拒绝', async () => {
  await assert.rejects(exec(process.execPath, [runner, '--mode', 'live', '--preflight-only', '--models', 'deepseek-flash,glm-5.3-flashx']), /主验收与对照须分开运行/);
});
