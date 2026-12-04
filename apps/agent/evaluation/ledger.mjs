// 中文伪代码：真实评测串行运行，账本文件跨用例进程共享。每次模型请求前按峰值费率预留上界，
// 只放行已登记计价的官方入口；结束后按提供方终止事件的用量结算，用量未知时保留预留并拒绝后续请求。
import { readFile, rm, writeFile } from 'node:fs/promises';
import { atomicJson, BudgetBlockedError, parseUsage, requestBound, usageCharge } from './pricing.mjs';

// 只有已登记入口与费率的模型可做真实评测；其他模型须先登记价格，不能把未知费用当作零。
// 费率为元/百万 tokens，按峰值取值，作为预留上界与结算口径（DeepSeek 非高峰时段实际半价）。
// 主模型与对照模型分别运行、分别记账；一个模型的未结算请求不能冻结另一个模型的评测。
export const EVAL_MODELS = Object.freeze({
  // https://api-docs.deepseek.com/zh-cn/quick_start/pricing（2026-10-12 核对）：高峰 缓存命中 0.04、未命中 2、输出 8。
  'deepseek-flash': Object.freeze({ endpoint:'https://api.deepseek.com/responses', price:Object.freeze({ miss:2, hit:0.04, output:8 }) }),
  // https://docs.bigmodel.cn/cn/guide/start/pricing.md（2026-10-12 核对）：输入 2、缓存命中 0.57、输出 7，无分段；缓存存储限时免费。
  'glm-5.3-flashx': Object.freeze({ endpoint:'https://open.bigmodel.cn/api/v1/responses', price:Object.freeze({ miss:2, hit:0.57, output:7 }) }),
});

export async function openLedger(path, limitCny) {
  try {
    const ledger = JSON.parse(await readFile(path, 'utf8'));
    if (ledger.schema !== 'domeye-eval-ledger/v1' || ledger.limitCny !== limitCny) throw new Error('账本与本次预算不一致，拒绝续用。');
    return ledger;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (limitCny !== 'unlimited' && (!Number.isFinite(limitCny) || limitCny <= 0))
      throw new Error('真实评测须给出大于零的费用上限（元），或明确授权的 unlimited。');
    const ledger = { schema:'domeye-eval-ledger/v1', currency:'CNY', limitCny, usedPeakCny:0, reservedCny:0, uncertain:false, calls:[] };
    // 独占创建，避免两个初次打开者覆盖对方刚写入的模型绑定或费用记录。
    try { await writeFile(path, JSON.stringify(ledger, null, 2) + '\n', { flag:'wx', mode:0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; return openLedger(path, limitCny); }
    return ledger;
  }
}

// 旧账本仍可读取和汇总；只有模型身份唯一的账本才可继续发请求，绝不把混合旧账本改写成单模型。
function assertModel(ledger, model) {
  const recorded = new Set([ledger.model, ...(ledger.calls ?? []).map(call => call.model),
    ...(ledger.blocked ?? []).map(call => call.model), ...Object.keys(ledger.unavailableModels ?? {})].filter(Boolean));
  if ((ledger.calls ?? []).some(call => !call.model) || recorded.size > 1 || (recorded.size === 1 && !recorded.has(model)))
    throw new Error('评测账本须为单模型绑定；旧混合账本只可读取，请为本模型使用独立账本。');
}

// 在任何预留/网络请求前独占确认磁盘身份，堵住两个进程同时打开空账本后分别绑定不同模型的竞态。
// 锁只覆盖本地绑定；异常或竞争均不发模型请求，也不等待未知的外部持锁者。
async function bindLedgerModel(path, ledger, model) {
  const lock = path + '.model-lock';
  try { await writeFile(lock, '', { flag:'wx', mode:0o600 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('评测账本正在确认单模型绑定，拒绝并发续用。');
    throw error;
  }
  try {
    const saved = JSON.parse(await readFile(path, 'utf8'));
    if (saved.schema !== ledger.schema || saved.limitCny !== ledger.limitCny) throw new Error('账本与本次预算不一致，拒绝续用。');
    assertModel(saved, model);
    Object.assign(ledger, saved, { model });
    await atomicJson(path, ledger);
  } finally { await rm(lock); }
}

const remaining = ledger => ledger.limitCny === 'unlimited'
  ? Infinity
  : ledger.limitCny - ledger.usedPeakCny - ledger.reservedCny;

function recordFetchError(record, errorStage, error) {
  record.error = String(error?.message ?? error);
  record.errorStage = errorStage;
  const code = error?.cause?.code ?? error?.code;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)) record.causeCode = code;
}

export function createLedgerFetch({ ledgerPath, ledger, model, caseId, realFetch = globalThis.fetch }) {
  const registered = EVAL_MODELS[model];
  if (!registered) throw new Error(`模型 ${model} 尚未登记评测计价，不能做真实评测。`);
  assertModel(ledger, model);
  const { endpoint, price } = registered;
  let pending = Promise.resolve(), blocked = 0;
  const save = () => atomicJson(ledgerPath, ledger);
  // 预算拦截也写入账本并计数：SDK 只会报“连接错误”，评测须能区分“未评测”与模型失败。
  const block = async reason => {
    blocked++;
    (ledger.blocked ??= []).push({ model, case:caseId, reason, at:new Date().toISOString() });
    await save();
    throw new BudgetBlockedError(reason);
  };
  const fetcher = async (url, init = {}) => {
    if (String(url) !== endpoint) throw new Error('评测拒绝非登记的模型网络入口。');
    await pending;
    const payload = JSON.parse(init.body);
    if (payload.model !== model) throw new Error('请求模型与评测登记不一致。');
    await bindLedgerModel(ledgerPath, ledger, model);
    if (ledger.uncertain) return block('存在费用未结算的请求，停止继续调用。');
    const unavailable = ledger.unavailableModels?.[model];
    if (unavailable) return block(`模型账户不可用（HTTP ${unavailable.status}），停止该模型的后续请求。`);
    let bound;
    try { bound = requestBound(payload, remaining(ledger), price); }
    catch (error) { if (error instanceof BudgetBlockedError) return block(error.message); throw error; }
    // 预算必须覆盖本次请求实际的输出上限，不能为凑预算缩小输出配置。
    if (bound.maxTokens < (payload.max_output_tokens ?? 32768)) return block('剩余预算不足以覆盖本次请求上界。');
    const record = { id:ledger.calls.length+1, model, case:caseId, reserveCny:bound.reserveCny, startedAt:new Date().toISOString() };
    ledger.calls.push(record);
    ledger.reservedCny += bound.reserveCny;
    ledger.uncertain = true;
    await save();
    let response;
    try { response = await realFetch(url, { ...init, redirect:'error' }); }
    catch (error) { recordFetchError(record, 'response_headers', error); await save(); throw error; }
    record.status = response.status;
    // 提供方在生成前拒绝的请求（HTTP 4xx，如余额不足、限流、参数错误）不计费：按零结算并释放预留，
    // 不让一笔拒绝留下未结算预留。账户或凭据不可用（401/402/403）时本模型后续请求必然失败，
    // 计为拦截（未评测，不算模型失败）；其他模型使用自己的账本，不读写这里的状态。
    if (response.status >= 400 && response.status < 500) {
      Object.assign(record, { rejected:true, costPeakCny:0, endedAt:new Date().toISOString() });
      ledger.reservedCny -= record.reserveCny; ledger.uncertain = false;
      if ([401, 402, 403].includes(response.status)) {
        (ledger.unavailableModels ??= {})[model] = { status:response.status, at:record.endedAt };
        blocked++;
        (ledger.blocked ??= []).push({ model, case:caseId, reason:`模型账户不可用（HTTP ${response.status}）`, at:record.endedAt });
      }
      await save();
      return response;
    }
    pending = response.clone().text().then(async text => {
      const usage = parseUsage([{ body:text }]), cost = usageCharge(usage, price);
      record.usage = usage ?? null; record.costPeakCny = cost; record.endedAt = new Date().toISOString();
      if (cost !== null && cost <= record.reserveCny) {
        ledger.usedPeakCny += cost; ledger.reservedCny -= record.reserveCny; ledger.uncertain = false;
      }
      await save();
    }, async error => { recordFetchError(record, 'response_body', error); await save(); });
    return response;
  };
  return { fetch:fetcher, settled:() => pending, blocked:() => blocked };
}
