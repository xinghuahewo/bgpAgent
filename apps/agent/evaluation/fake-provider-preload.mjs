// 中文伪代码：仅供 run-case 真实模式的离线测试，经 node --import 预加载。把官方模型入口替换为固定 SSE 回放，
// 其余请求仍走原网络（本地冻结数据服务）。回放脚本由环境变量 DOMEYE_FAKE_PROVIDER_SCRIPT 提供。
import { responsesSse } from '../fixtures/responses.mjs';

const script = JSON.parse(process.env.DOMEYE_FAKE_PROVIDER_SCRIPT ?? '[]');
const usage = { input_tokens:2000, input_tokens_details:{ cached_tokens:500 }, output_tokens:400, output_tokens_details:{ reasoning_tokens:100 }, total_tokens:2400 };
const original = globalThis.fetch;
let round = 0;
globalThis.fetch = async (url, init) => {
  if (String(url) !== 'https://api.deepseek.com/responses') return original(url, init);
  const step = script[round++];
  if (!step) return new Response('{"error":{"message":"回放用尽"}}', { status:500, headers:{ 'content-type':'application/json' } });
  const content = step.call ? { call:{ id:`fake-${round}`, name:step.call.name, arguments:[JSON.stringify(step.call.arguments)] } } : { text:[step.text] };
  return new Response(responsesSse({ round, usage, ...content }), { headers:{ 'content-type':'text/event-stream' } });
};
