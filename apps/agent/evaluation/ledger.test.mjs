import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { responsesSse } from '../fixtures/responses.mjs';
import { createLedgerFetch, openLedger } from './ledger.mjs';

const endpoint = 'https://api.deepseek.com/responses';
const usage = { input_tokens:1000, input_tokens_details:{cached_tokens:0}, output_tokens:500, output_tokens_details:{reasoning_tokens:0}, total_tokens:1500 };
const body = (extra = {}) => JSON.stringify({ model:'deepseek-flash', max_output_tokens:32768, input:[{ role:'user', content:'合成' }], ...extra });
const sse = withUsage => new Response(responsesSse({ text:['合成回答'], ...(withUsage ? { usage } : {}) }), { headers:{ 'content-type':'text/event-stream' } });

async function setup(t, limit = 5) {
  const dir = await mkdtemp(join(tmpdir(), 'domeye-ledger-'));
  t.after(() => rm(dir, { recursive:true, force:true }));
  const ledgerPath = join(dir, 'ledger.json');
  return { ledgerPath, ledger: await openLedger(ledgerPath, limit) };
}

test('明确授权无限额时仍预留和结算每笔请求，未知费用继续阻止调用', async t => {
  const { ledgerPath, ledger } = await setup(t, 'unlimited');
  assert.equal(ledger.limitCny, 'unlimited');
  const client = createLedgerFetch({ ledgerPath, ledger, model:'deepseek-flash', caseId:'C1', realFetch:async () => sse(true) });
  await (await client.fetch(endpoint, { method:'POST', body:body() })).text();
  await client.settled();
  assert.ok(ledger.usedPeakCny > 0);
  assert.equal(ledger.uncertain, false);
  assert.ok(Number.isFinite(ledger.calls[0].reserveCny));
  assert.equal((await openLedger(ledgerPath, 'unlimited')).calls.length, 1);
  await assert.rejects(openLedger(ledgerPath, 10), /预算不一致/);
  const missing = await setup(t, 'unlimited');
  const unknown = createLedgerFetch({ ...missing, model:'deepseek-flash', caseId:'C2', realFetch:async () => sse(false) });
  await (await unknown.fetch(endpoint, { method:'POST', body:body() })).text();
  await unknown.settled();
  await assert.rejects(unknown.fetch(endpoint, { method:'POST', body:body() }), /未结算/);
});

test('按提供方用量与所测模型的峰值费率结算并释放预留，账本落盘', async t => {
  const { ledgerPath, ledger } = await setup(t);
  const { fetch, settled } = createLedgerFetch({ ledgerPath, ledger, model:'deepseek-flash', caseId:'C1', realFetch:async () => sse(true) });
  const response = await fetch(endpoint, { method:'POST', body:body() });
  await response.text();
  await settled();
  const saved = JSON.parse(await readFile(ledgerPath, 'utf8'));
  assert.equal(saved.uncertain, false);
  assert.ok(Math.abs(saved.reservedCny) < 1e-9);
  assert.ok(Math.abs(saved.usedPeakCny - (1000*2 + 500*8) / 1e6) < 1e-9);
  assert.deepEqual([saved.calls[0].model, saved.calls[0].case], ['deepseek-flash', 'C1']);
});

test('两个模型各用一本账：GLM 只放行智谱入口并按智谱费率结算', async t => {
  const { ledgerPath, ledger } = await setup(t);
  const glm = 'https://open.bigmodel.cn/api/v1/responses';
  const deepseek = createLedgerFetch({ ledgerPath, ledger, model:'deepseek-flash', caseId:'C1', realFetch:async () => sse(true) });
  await (await deepseek.fetch(endpoint, { method:'POST', body:body() })).text();
  await deepseek.settled();
  assert.throws(() => createLedgerFetch({ ledgerPath, ledger, model:'glm-5.3-flashx', caseId:'C1' }), /单模型绑定/);
  const separate = await setup(t);
  const zai = createLedgerFetch({ ...separate, model:'glm-5.3-flashx', caseId:'C1', realFetch:async () => sse(true) });
  await assert.rejects(zai.fetch(endpoint, { method:'POST', body:body({ model:'glm-5.3-flashx' }) }), /非登记/);
  await (await zai.fetch(glm, { method:'POST', body:body({ model:'glm-5.3-flashx' }) })).text();
  await zai.settled();
  const saved = JSON.parse(await readFile(ledgerPath, 'utf8'));
  assert.deepEqual(saved.calls.map(call => call.model), ['deepseek-flash']);
  const counterpart = JSON.parse(await readFile(separate.ledgerPath, 'utf8'));
  assert.deepEqual(counterpart.calls.map(call => call.model), ['glm-5.3-flashx']);
  assert.ok(Math.abs(counterpart.calls[0].costPeakCny - (1000*2 + 500*7) / 1e6) < 1e-9);
  assert.ok(Math.abs(saved.usedPeakCny - 6000 / 1e6) < 1e-9);
});

test('用量缺失时保留预留并拒绝后续请求，不把未知费用当作零', async t => {
  const { ledgerPath, ledger } = await setup(t);
  const { fetch, settled } = createLedgerFetch({ ledgerPath, ledger, model:'deepseek-flash', caseId:'C1', realFetch:async () => sse(false) });
  await (await fetch(endpoint, { method:'POST', body:body() })).text();
  await settled();
  assert.equal(ledger.uncertain, true);
  assert.ok(ledger.reservedCny > 0);
  await assert.rejects(fetch(endpoint, { method:'POST', body:body() }), /未结算/);
});

test('收到响应头后断流，记录失败发生的位置和原因，未确认用量前停止', async t => {
  const { ledgerPath, ledger } = await setup(t, 'unlimited');
  let sent = 0;
  const realFetch = async () => {
    sent++;
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"response.created"}\n\n'));
      },
      pull(controller) {
        const cause = Object.assign(new Error('connection closed'), { code:'UND_ERR_SOCKET' });
        controller.error(new TypeError('terminated', { cause }));
      },
    }), { headers:{ 'content-type':'text/event-stream' } });
  };
  const { fetch, settled } = createLedgerFetch({ ledgerPath, ledger, model:'deepseek-flash', caseId:'C1', realFetch });
  const response = await fetch(endpoint, { method:'POST', body:body() });
  assert.equal(response.status, 200);
  await assert.rejects(response.text(), /terminated/);
  await settled();
  await assert.rejects(fetch(endpoint, { method:'POST', body:body() }), /未结算/);
  const saved = JSON.parse(await readFile(ledgerPath, 'utf8'));
  const call = saved.calls[0];
  assert.equal(sent, 1);
  assert.equal(saved.uncertain, true);
  assert.equal(saved.usedPeakCny, 0);
  assert.equal(saved.reservedCny, call.reserveCny);
  assert.equal(call.costPeakCny, undefined);
  assert.deepEqual([call.status, call.errorStage, call.causeCode], [200, 'response_body', 'UND_ERR_SOCKET']);
});

test('只放行登记计价的模型入口，预算不足以覆盖输出上限时拒绝', async t => {
  // 32768 输出上限按 8 元/百万计约 0.26 元，0.2 元不足以覆盖。
  const { ledgerPath, ledger } = await setup(t, 0.2);
  let calls = 0;
  const { fetch, blocked } = createLedgerFetch({ ledgerPath, ledger, model:'deepseek-flash', caseId:'C1', realFetch:async () => { calls++; return sse(true); } });
  await assert.rejects(fetch('https://example.org/responses', { method:'POST', body:body() }), /非登记/);
  await assert.rejects(fetch(endpoint, { method:'POST', body:body({ model:'deepseek-v4-pro' }) }), /不一致/);
  await assert.rejects(fetch(endpoint, { method:'POST', body:body() }), /预算不足|超过剩余预算/);
  assert.equal(calls, 0);
  // 预算拦截写入账本并计数，供运行器标记“未评测”。
  assert.equal(blocked(), 1);
  assert.equal(JSON.parse(await readFile(ledgerPath, 'utf8')).blocked[0].case, 'C1');
  // 2026-10-12 起评测不再使用 V4 Pro，未登记计价即拒绝真实评测。
  assert.throws(() => createLedgerFetch({ ledgerPath, ledger, model:'deepseek-v4-pro', caseId:'C1' }), /尚未登记评测计价/);
});

test('提供方拒绝的请求按零结算；账户不可用只停止该模型，其他模型照常（2026-10-12 余额不足）', async t => {
  const { ledgerPath, ledger } = await setup(t);
  const glmEndpoint = 'https://open.bigmodel.cn/api/v1/responses';
  const rejected = status => async () => new Response('{"error":{"message":"Insufficient Balance"}}', { status, headers:{ 'content-type':'application/json' } });
  const limited = createLedgerFetch({ ledgerPath, ledger, model:'deepseek-flash', caseId:'C1', realFetch:rejected(429) });
  assert.equal((await limited.fetch(endpoint, { method:'POST', body:body() })).status, 429);
  assert.deepEqual([ledger.uncertain, ledger.usedPeakCny, ledger.unavailableModels, limited.blocked()], [false, 0, undefined, 0]);
  const deepseek = createLedgerFetch({ ledgerPath, ledger, model:'deepseek-flash', caseId:'C6', realFetch:rejected(402) });
  assert.equal((await deepseek.fetch(endpoint, { method:'POST', body:body() })).status, 402);
  assert.equal(deepseek.blocked(), 1);
  assert.ok(Math.abs(ledger.reservedCny) < 1e-9);
  await assert.rejects(deepseek.fetch(endpoint, { method:'POST', body:body() }), /模型账户不可用（HTTP 402）/);
  // 另一个模型使用自己的账本，不读取失败模型的额度或账户状态。
  const separate = await setup(t);
  const zai = createLedgerFetch({ ...separate, model:'glm-5.3-flashx', caseId:'C6', realFetch:async () => sse(true) });
  await (await zai.fetch(glmEndpoint, { method:'POST', body:body({ model:'glm-5.3-flashx' }) })).text();
  await zai.settled();
  const saved = JSON.parse(await readFile(ledgerPath, 'utf8'));
  assert.equal(saved.uncertain, false);
  assert.deepEqual(saved.calls.map(call => [call.model, call.status, call.costPeakCny > 0]), [['deepseek-flash', 429, false], ['deepseek-flash', 402, false]]);
  assert.deepEqual(saved.blocked.map(item => item.reason), ['模型账户不可用（HTTP 402）', '模型账户不可用（HTTP 402），停止该模型的后续请求。']);
});

test('续用账本须与本次预算一致', async t => {
  const { ledgerPath } = await setup(t, 5);
  await assert.rejects(openLedger(ledgerPath, 3), /不一致/);
  assert.equal((await openLedger(ledgerPath, 5)).limitCny, 5);
});

test('账本按单模型绑定：同一路径即使另开句柄也不得跨模型发请求', async t => {
  const { ledgerPath, ledger } = await setup(t);
  const stale = await openLedger(ledgerPath, 5);
  const deepseek = createLedgerFetch({ ledgerPath, ledger, model:'deepseek-flash', caseId:'C1', realFetch:async () => sse(true) });
  let leaked = 0;
  const zai = createLedgerFetch({ ledgerPath, ledger:stale, model:'glm-5.3-flashx', caseId:'C1', realFetch:async () => { leaked++; return sse(true); } });
  await (await deepseek.fetch(endpoint, { method:'POST', body:body() })).text();
  await deepseek.settled();
  await assert.rejects(zai.fetch('https://open.bigmodel.cn/api/v1/responses', { method:'POST', body:body({ model:'glm-5.3-flashx' }) }), /单模型|绑定/);
  assert.equal(leaked, 0);
  assert.equal(JSON.parse(await readFile(ledgerPath, 'utf8')).model, 'deepseek-flash');
});

test('GLM 未结算只冻结自己的账本，单独 DeepSeek 账本仍可正常结算', async t => {
  const glm = await setup(t), ds = await setup(t);
  const zai = createLedgerFetch({ ...glm, model:'glm-5.3-flashx', caseId:'C1', realFetch:async () => sse(false) });
  await (await zai.fetch('https://open.bigmodel.cn/api/v1/responses', { method:'POST', body:body({ model:'glm-5.3-flashx' }) })).text();
  await zai.settled();
  assert.equal(glm.ledger.uncertain, true);
  const deepseek = createLedgerFetch({ ...ds, model:'deepseek-flash', caseId:'C1', realFetch:async () => sse(true) });
  await (await deepseek.fetch(endpoint, { method:'POST', body:body() })).text();
  await deepseek.settled();
  assert.equal(ds.ledger.uncertain, false);
  assert.equal(ds.ledger.model, 'deepseek-flash');
  assert.equal(glm.ledger.model, 'glm-5.3-flashx');
  assert.equal(ds.ledger.calls.length, 1);
});

test('旧单模型账本可绑定续用；旧混合账本可读取但不能再发请求', async t => {
  const { ledgerPath, ledger } = await setup(t);
  ledger.calls = [{ id:1, model:'deepseek-flash', costPeakCny:0 }];
  await writeFile(ledgerPath, JSON.stringify(ledger));
  const reopened = await openLedger(ledgerPath, 5);
  const single = createLedgerFetch({ ledgerPath, ledger:reopened, model:'deepseek-flash', caseId:'C1', realFetch:async () => sse(true) });
  await (await single.fetch(endpoint, { method:'POST', body:body() })).text();
  await single.settled();
  assert.equal(reopened.model, 'deepseek-flash');
  delete reopened.model;
  reopened.calls.push({ id:3, model:'glm-5.3-flashx', costPeakCny:0 });
  const historical = JSON.stringify(reopened);
  await writeFile(ledgerPath, historical);
  const mixed = await openLedger(ledgerPath, 5);
  for (const model of ['deepseek-flash', 'glm-5.3-flashx'])
    assert.throws(() => createLedgerFetch({ ledgerPath, ledger:mixed, model, caseId:'C1' }), /单模型绑定/);
  assert.equal(await readFile(ledgerPath, 'utf8'), historical);
});

test('两个空账本句柄竞争同一路径时最多一个模型能发出请求', async t => {
  const { ledgerPath, ledger } = await setup(t);
  const other = await openLedger(ledgerPath, 5), sent = [];
  const modelFetch = (state, model) => createLedgerFetch({ ledgerPath, ledger:state, model, caseId:'C1', realFetch:async () => { sent.push(model); return sse(true); } });
  const ds = modelFetch(ledger, 'deepseek-flash'), glm = modelFetch(other, 'glm-5.3-flashx');
  const results = await Promise.allSettled([
    ds.fetch(endpoint, { method:'POST', body:body() }),
    glm.fetch('https://open.bigmodel.cn/api/v1/responses', { method:'POST', body:body({ model:'glm-5.3-flashx' }) }),
  ]);
  for (const result of results) if (result.status === 'fulfilled') await result.value.text();
  await Promise.all([ds.settled(), glm.settled()]);
  assert.equal(sent.length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  assert.equal(JSON.parse(await readFile(ledgerPath, 'utf8')).model, sent[0]);
});
