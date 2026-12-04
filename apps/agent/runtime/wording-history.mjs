import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

const digest = (value) => createHash('sha256').update(value).digest('hex');
const HISTORY_SHA256 = 'f5c92e6021cb1f476f704b4add605287694958f3e1a8bf42e048623120f3e54a';
const INSTRUCTIONS_SHA256 = 'a16b38508f23ed81304faa4728c8eff5064a91a552e6b6a11eb7520fb573ebd3';
const CURRENT_HASHES = {
  "unified:chat": "481b44856d2cc8c5f22a5d200142fab2e3a4361f1235fc8097531919a646faff",
  "unified:report": "e29c1ec5559bc3759747f915eaddc8fa721c24da574fd32b4f23572edc614626",
  "completed-files:chat": "b70c2dfe416030368c8713025d4b53cdc3cf0e0401542b026f37585503575346",
  "completed-files:report": "7c7db36d6990705addca8eaae4b709ae0a1a4f2db814ef42e885e4fb3a34063e",
  "three-day:chat": "e04518669800c269dd5edc7aedac99558150e1ff32098c91ef7c6d19e5362d52",
  "three-day:report": "7bfa45cf36771b5fa7195a1573aa2988e670d87c746a2e3346d4f705b1295c76"
};

// 保留正式发布中已接受的旧说明和本次工具目录原文，只按精确身份恢复会话。
export async function loadWordingHistory() {
  let history, priorCitation, priorPipeline;
  try {
    const raw = await readFile(new URL('../data/agent-wording-before-20261104-deploy.json.gz', import.meta.url));
    if (digest(raw) !== HISTORY_SHA256) return null;
    history = JSON.parse(gunzipSync(raw).toString('utf8'));
    const prior = await readFile(new URL('../data/agent-wording-before-20261108-citations.json.gz', import.meta.url));
    if (digest(prior) !== '427d8755918221a6a3326f894215ceb125e5254c707fdc369faf7bf83405bd9b') return null;
    priorCitation = JSON.parse(gunzipSync(prior).toString('utf8'));
    const pipeline = await readFile(new URL('../data/agent-tools-before-20261114-trend-removal.json.gz', import.meta.url));
    if (digest(pipeline) !== '887a4fd6dbf3687894794f57474674984677d41391f4826e214f2ab71b7f712f') return null;
    priorPipeline = JSON.parse(gunzipSync(pipeline).toString('utf8'));
  } catch {
    return null;
  }
  return {
    instructions: history.instructions,
    acceptsInstructions: (text) => digest(text) === INSTRUCTIONS_SHA256,
    compatiblePrompts({ datasetId, report, systemPrompt, tools }) {
      const key = datasetId + (report ? ':report' : ':chat');
      // 文字改写兼容只取决于提示词和工具，不随业务接口说明的发布失效。
      const current = { systemPrompt, tools };
      if (digest(JSON.stringify(current)) !== CURRENT_HASHES[key]) return [];
      const seen = new Set();
      return [history, priorCitation, priorPipeline].flatMap(snapshot => snapshot.modes[key].bindings.map(({ prompt, tools: toolSet }) => ({
        systemPrompt: snapshot.prompts[prompt],
        tools: snapshot.tools[toolSet],
      }))).filter(value => {
        const hash = digest(JSON.stringify(value));
        if (seen.has(hash)) return false;
        seen.add(hash);
        return true;
      });
    },
  };
}
