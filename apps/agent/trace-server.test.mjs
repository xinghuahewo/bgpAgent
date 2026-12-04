import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createChatServer } from './server.mjs';

// 只核对诊断记录开关如何传给 Agent；假 Agent 不调用模型、QMD 或业务 API。
async function session(t, options) {
  const directory = await mkdtemp(join(tmpdir(), 'domeye-trace-server-'));
  const received = [];
  const createAgent = async input => {
    received.push(input);
    return { id:randomUUID(), turns:[], running:false, stop(){}, async close(){}, async ask(){ throw new Error('未使用'); } };
  };
  const service = await createChatServer({ modelConfig:{provider:'deepseek', model:'deepseek-v4-pro', apiKey:'synthetic-trace-server-key'},
    historyDir:join(directory, 'history'), createAgent, ...options(directory) });
  const origin = await service.listen(0);
  t.after(async () => { await service.close(); await rm(directory, {recursive:true, force:true}); });
  const response = await fetch(origin + '/api/session', {method:'POST', headers:{origin, 'content-type':'application/json'}, body:'{}'});
  assert.equal(response.status, 200);
  return { directory, received };
}

test('未配置诊断目录时不向 Agent 传入记录入口', async t => {
  const { received } = await session(t, () => ({}));
  assert.equal(received.length, 1);
  assert.equal(received[0].onTrace, undefined);
});

test('配置诊断目录后，Agent 的记录按日写入该目录', async t => {
  const { directory, received } = await session(t, directory => ({ traceDir:join(directory, 'trace') }));
  assert.equal(typeof received[0].onTrace, 'function');
  await received[0].onTrace({ schema:'domeye-agent-trace/v1', turn_id:'fixture', completed_at:'2026-10-12T08:00:00.000Z' });
  const traceDir = join(directory, 'trace');
  assert.deepEqual(await readdir(traceDir), ['2026-10-12.jsonl']);
  assert.equal(JSON.parse(await readFile(join(traceDir, '2026-10-12.jsonl'), 'utf8')).turn_id, 'fixture');
});
