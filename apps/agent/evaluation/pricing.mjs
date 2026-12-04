// 中文伪代码：评测账本自用的计价工具。算法沿用报告作者 reporting/model-call.mjs 2026-10-12 前的版本，
// 改为按所测模型传入费率；与报告代码解耦，报告侧的计费改动不影响评测（线上报告已改写该模块）。
//   requestBound：发出请求前按输入上界与 32768 输出上限预留峰值费用；预算不足抛 BudgetBlockedError。
//   usageCharge：按提供方终止事件的用量结算；用量缺失或不一致返回 null（未知，不当作零）。
import { rename, writeFile } from 'node:fs/promises';

export class BudgetBlockedError extends Error {
  constructor(message) { super(message); this.name = 'BudgetBlockedError'; this.code = 'REPORT_BUDGET_BLOCKED'; }
}

export async function atomicJson(path, value) {
  const temporary = path + '.tmp';
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { mode:0o600 });
  await rename(temporary, path);
}

export function requestBound(payload, remainingCny, price) {
  const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  const items = payload.input ?? payload.messages;
  const tokens = bytes + 8192 + 512*(Array.isArray(items) ? items.length : 0) + 2048*(payload.tools?.length ?? 0);
  const inputUpperCny = tokens*price.miss/1e6;
  const maxTokens = Math.min(32768, Math.floor((remainingCny - inputUpperCny - 0.02)*1e6/price.output));
  if (maxTokens < 512) throw new BudgetBlockedError('剩余预算不足以覆盖本次请求上界。');
  const reserveCny = inputUpperCny + maxTokens*price.output/1e6 + 0.02;
  if (reserveCny > remainingCny + 1e-9) throw new BudgetBlockedError('请求上界超过剩余预算。');
  return { serializedBytes:bytes, inputTokenUpper:tokens, inputUpperCny, maxTokens, reserveCny };
}

export function usageCharge(usage, price) {
  // Responses 用量取原始 input/output 字段；缓存命中拆分不一致时全部按未命中计。
  const responses = usage && Object.hasOwn(usage, 'input_tokens');
  const input = responses ? usage.input_tokens : usage?.prompt_tokens, output = responses ? usage.output_tokens : usage?.completion_tokens;
  if (!Number.isInteger(input) || input < 0 || !Number.isInteger(output) || output < 0) return null;
  const hit = responses ? usage.input_tokens_details?.cached_tokens : usage.prompt_cache_hit_tokens;
  const miss = responses ? input - hit : usage.prompt_cache_miss_tokens;
  const split = Number.isInteger(hit) && hit >= 0 && Number.isInteger(miss) && miss >= 0 && hit + miss === input;
  return ((split ? hit : 0)*price.hit + (split ? miss : input)*price.miss + output*price.output)/1e6;
}

export function parseUsage(responses) {
  let result = null;
  const collect = parsed => {
    // Responses 只从终止事件结算，不能把 response.created 的占位用量当成零费用。
    if (['response.completed', 'response.incomplete', 'response.failed'].includes(parsed.type)) result = parsed.response?.usage ?? result;
    else if (!parsed.type && parsed.usage) result = parsed.usage;
  };
  for (const response of responses) {
    const body = response.body ?? '';
    try { collect(JSON.parse(body)); } catch {}
    for (const line of body.split('\n')) {
      if (!line.startsWith('data: ') || line.slice(6) === '[DONE]') continue;
      try { collect(JSON.parse(line.slice(6))); } catch {}
    }
  }
  return result;
}
