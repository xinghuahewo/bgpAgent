// 服务程序读取独立审阅文件，核对当前正文与图件摘要；
// 根据确认错误决定修订或通过。此入口不对网页开放，也不调用作者模型。
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createReportService, ReportError } from './service.mjs';

function argumentsOf(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index++) {
    const key = argv[index];
    if (!['--config', '--job', '--review', '--import', '--inspect'].includes(key) || Object.hasOwn(args, key)) throw new ReportError(400, '审阅命令参数无效。');
    if (key === '--inspect') args[key] = true;
    else { const value = argv[++index]; if (!value || value.startsWith('--')) throw new ReportError(400, '审阅命令缺少参数值。'); args[key] = value; }
  }
  if (!args['--config'] || !isAbsolute(args['--config'])) throw new ReportError(400, "请用 --config 指定服务程序的私有配置的绝对路径。");
  const actions = ['--inspect', '--review', '--import'].filter(key => args[key]);
  if (actions.length !== 1 || (!args['--import'] && !args['--job']) || (args['--import'] && args['--job'])) throw new ReportError(400, '请选择一项：--job 标识 --inspect；--job 标识 --review 审阅.json；或 --import 导入说明.json。');
  return args;
}
async function boundedJson(path) {
  if (!isAbsolute(path)) throw new ReportError(400, '配置与审阅材料须使用绝对路径。');
  const bytes = await readFile(path);
  if (bytes.length > 2 * 1024 * 1024) throw new ReportError(400, '配置或审阅材料过大。');
  return JSON.parse(bytes);
}
export async function runReviewCli(argv) {
  const args = argumentsOf(argv), config = await boundedJson(args['--config']);
  // CLI 可能与服务同时运行，因此不得替代服务恢复逻辑或停止其他任务。
  const service = await createReportService({ config, recover: false });
  try {
    if (args['--inspect']) return await service.inspectReview(args['--job']);
    if (args['--review']) return await service.applyReview(args['--job'], await boundedJson(args['--review']));
    return await service.importReviewed(await boundedJson(args['--import']));
  } finally { await service.close(); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await runReviewCli(process.argv.slice(2)), null, 2)); }
  catch (error) { console.error(error instanceof ReportError ? error.message : '审阅操作未完成，请检查配置、材料和目录权限。'); process.exitCode = 1; }
}
