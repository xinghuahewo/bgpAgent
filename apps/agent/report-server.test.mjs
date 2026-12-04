import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createChatServer } from './server.mjs';
import { ReportError } from './reporting/service.mjs';

// 用任务服务替身验证 HTTP 接线、同源边界和待审状态，不访问真实数据或模型。
async function fixture(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'domeye-report-http-'));
  const id = randomUUID();
  const job = { id, title: '合成测试报告', state: 'awaiting_review', task: { mode: 'full', asns: [] },
    correctionRound: 0, maxCostCny: 2, createdAt: '2032-01-01T00:00:00Z', updatedAt: '2032-01-01T00:00:00Z', assets: [] };
  const calls = [];
  const reports = {
    status: async () => ({ configured: true, busy: false, limits: { defaultMaxCostCny: 2, maxCostCny: 3 } }),
    catalog: async () => ({ scope: null, entities: [], modes: ['full', 'windows'] }),
    list: async () => [job], get: async value => { calls.push(['get', value]); return job; },
    create: async value => { calls.push(['create', value]); return job; },
    cancel: async value => { calls.push(['cancel', value]); return { ...job, state: 'cancelled' }; },
    requestCorrection: async value => { calls.push(['correct', value]); return { ...job, state: 'running' }; },
    asset: async (value, path) => { calls.push(['asset', value, path]); return { content: Buffer.from('<p>合成正文</p>'), contentType: 'text/html; charset=utf-8' }; },
    download: async () => { throw new ReportError(409, '报告仍待独立审阅。'); },
    close: async () => { calls.push(['close']); }, ...overrides,
  };
  let asked = false;
  const server = await createChatServer({ modelConfig: { provider: 'deepseek', model: 'deepseek-v4-pro', apiKey: 'synthetic-report-secret' },
    historyDir: join(directory, 'history'), reportService: reports,
    createAgent: async () => ({ id: randomUUID(), turns: [], stop() {}, async close() {},
      async ask(question) { asked = true; return { question, answer: '合成答案', status: 'completed' }; } }),
  });
  const origin = await server.listen(0);
  t.after(async () => { await server.close(); await rm(directory, { recursive: true, force: true }); });
  const post = (path, value = {}, includeOrigin = true) => fetch(origin + path, { method: 'POST',
    headers: { 'content-type': 'application/json', ...(includeOrigin ? { origin } : {}) }, body: JSON.stringify(value) });
  return { server, origin, id, job, calls, reports, post, asked: () => asked };
}

test('报告旧书签回到统一页面并保留任务，主页不再提供页面跳转入口', async t => {
  const f=await fixture(t);
  const home=await fetch(f.origin+'/').then(r=>r.text());
  assert.doesNotMatch(home,/href="\/reports"/);assert.match(home,/id="report-dialog"/);
  assert.match(home,/src="\/reports.js"/);
  const redirected=await fetch(f.origin+'/reports?report='+f.id,{redirect:'manual'});
  assert.equal(redirected.status,302);assert.equal(redirected.headers.get('location'),'/?report='+f.id);
  assert.equal((await fetch(f.origin+'/reports',{redirect:'manual'})).headers.get('location'),'/?report=new');
  assert.equal((await fetch(f.origin+'/reports?report='+f.id)).status,200);
  assert.equal(f.calls.some(call=>call[0]==='create'),false);
});

test('报告任务创建、待审预览和修正走独立服务，HTTP 不提供自行放行入口', async t => {
  const f = await fixture(t);
  assert.equal((await fetch(f.origin + '/api/reports/config').then(r => r.json())).configured, true);
  assert.equal((await fetch(f.origin + '/api/reports').then(r => r.json())).jobs[0].id, f.id);
  assert.equal((await fetch(f.origin + '/api/reports/' + f.id).then(r => r.json())).state, 'awaiting_review');
  const created = await f.post('/api/reports', { mode: 'full', maxCostCny: 2 });
  assert.equal(created.status, 201); assert.equal((await created.json()).state, 'awaiting_review');
  assert.deepEqual(f.calls.find(x => x[0] === 'create')[1], { mode: 'full', maxCostCny: 2 });
  assert.equal((await f.post(`/api/reports/${f.id}/review`, { approved: true })).status, 404);
  assert.equal((await f.post(`/api/reports/${f.id}/correct`, { text: '不允许绕过已有审阅' })).status, 400);
  assert.equal((await f.post(`/api/reports/${f.id}/correct`)).status, 200);
  assert.equal((await f.post(`/api/reports/${f.id}/cancel`)).status, 200);
  assert.equal(f.asked(), false);
});

test('报告请求沿用同源校验，未审稿不能下载', async t => {
  const f = await fixture(t);
  assert.equal((await f.post('/api/reports', { mode: 'full' }, false)).status, 403);
  const response = await fetch(f.origin + `/api/reports/${f.id}/download`);
  assert.equal(response.status, 409); assert.match((await response.json()).error, /待独立审阅/);
  assert.equal((await fetch(f.origin + '/api/reports/not-a-uuid')).status, 404);
  assert.equal((await fetch(f.origin + '/api/reports/' + f.id, { headers: { origin: 'https://unrelated.invalid' } })).status, 403);
});

test('图文资产只按任务清单取出，浏览器策略禁止报告脚本运行', async t => {
  const f = await fixture(t);
  const response = await fetch(f.origin + `/api/reports/${f.id}/assets/charts/%E4%B8%AD%E6%96%87.svg`);
  assert.equal(response.status, 200);
  assert.deepEqual(f.calls.find(x => x[0] === 'asset'), ['asset', f.id, 'charts/中文.svg']);
  const csp = response.headers.get('content-security-policy');
  assert.match(csp, /default-src 'none'/); assert.match(csp, /sandbox allow-same-origin/);
  assert.doesNotMatch(csp, /allow-scripts/); assert.match(csp, /frame-ancestors 'self'/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
});

test('后台报告不锁住聊天和会话恢复，未配置报告不影响既有问数', async t => {
  const f = await fixture(t);
  const session = await f.post('/api/session').then(r => r.json());
  f.reports.status = async () => ({ configured: true, busy: true });
  assert.equal((await fetch(f.origin + '/api/healthz').then(r => r.json())).busy, true);
  assert.equal((await fetch(f.origin + '/api/session').then(r => r.json())).busy, false);
  const during=await f.post('/api/chat', { sessionId: session.id, question: '合成测试' });
  assert.equal(during.status,200);await during.text();assert.equal(f.asked(),true);
  f.reports.status = async () => ({ configured: false, busy: false });
  const response = await f.post('/api/chat', { sessionId: session.id, question: '合成测试' });
  assert.equal(response.status, 200); await response.text(); assert.equal(f.asked(), true);
});

test('公开接口不返回未知错误中的宿主路径和凭据', async t => {
  const f = await fixture(t, { get: async () => { throw new Error('/private/path synthetic-report-secret'); } });
  const response = await fetch(f.origin + '/api/reports/' + f.id);
  assert.equal(response.status, 500);
  const text = await response.text(); assert.doesNotMatch(text, /private\/path|synthetic-report-secret/);
});
