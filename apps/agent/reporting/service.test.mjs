// 中文伪代码：仅用临时冻结小表和模拟 worker 验证状态、费用、审阅与文件边界。
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import { EventEmitter } from 'node:events';
import { promises as fileOperations } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createReportService } from './service.mjs';
import { createReportStore, atomicJson, hash, readSafe } from './store.mjs';
import { assembleReport } from './writer.mjs';
import { runReviewCli } from './review-cli.mjs';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jM1cAAAAASUVORK5CYII=', 'base64');
const PROSE = '# 伊朗 BGP 观测报告\n\n' + '本报告使用冻结测试小表，核对指定窗口内的地址空间与路由更新。样本仅供任务服务验证，所有测试数值均为合成资料。\n\n'.repeat(14);
const ERROR = { id: 'E1', location: '第二段', statement: '下降 1%', evidence: '合成数据核对为 2%', correction: '据该证据修正降幅。' };

async function fixture(t, extra = {}) {
  const temp = await mkdtemp(join(tmpdir(), 'domeye-report-service-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const [bundleDir, repoRoot] = [join(temp, 'bundle'), join(temp, 'repo')];
  await mkdir(bundleDir); await mkdir(repoRoot);
  for (const file of ['python', 'font.ttf', 'model.json']) await writeFile(join(temp, file), file === 'model.json' ? '{"private_key":"never-public"}' : 'fixture');
  const data = { country: [{ at: '2026-02-27T00:05:00Z', resource: 1 }], asn: [{ entity: '43754' }], metadata: [{ asn: '43754', as_name: 'ASIATECH', org_name: '合成组织' }], prefix_states: [],
    path_states: { prefixes: ['192.0.2.0/24'], peers: [{ peer_id: 'rrc25|192.0.2.1|64500', peer_asn: 64500, peer_ip: '192.0.2.1' }],
      before: [{ prefix: '192.0.2.0/24', peer_id: 'rrc25|192.0.2.1|64500', status: 'present', as_path: [64500, 64501] }],
      after: [{ prefix: '192.0.2.0/24', peer_id: 'rrc25|192.0.2.1|64500', status: 'unknown', as_path: null }], scope: { before: '2026-02-28T08:00:00Z', after: '2026-02-28T13:20:00Z' } } };
  const tables = {};
  for (const [name, rows] of Object.entries(data)) { const bytes = Buffer.from(JSON.stringify(rows)); await writeFile(join(bundleDir, name + '.json'), bytes); tables[name] = { file: name + '.json', sha256: hash(bytes), rows: name === 'path_states' ? rows.before.length + rows.after.length : rows.length }; }
  await writeFile(join(bundleDir, 'manifest.json'), JSON.stringify({ scope: { collector: 'rrc25', country: 'IR', start: '2026-02-27T00:00:00Z', end: '2026-03-06T00:35:00Z' }, tables }));
  const config = { stateDir: join(temp, 'state'), bundleDir, repoRoot, pythonPath: join(temp, 'python'), fontPath: join(temp, 'font.ttf'), modelConfigPath: join(temp, 'model.json'), ...extra };
  return { temp, config };
}
async function submit(request, { cost = 0.2, svg } = {}) {
  await mkdir(join(request.jobDir, 'work'), { recursive: true });
  await writeFile(join(request.jobDir, 'work', 'author.md'), PROSE);
  await writeFile(join(request.jobDir, 'work', 'analysis_record.md'), '分析记录：仅核对合成冻结输入的字段与时点，不涉及真实业务数据。');
  await writeFile(join(request.jobDir, 'work', 'figure.png'), PNG);
  if (svg) await writeFile(join(request.jobDir, 'work', 'figure.svg'), svg);
  const submission = await assembleReport({ jobDir: request.jobDir, reportPath: 'work/author.md', analysisPath: 'work/analysis_record.md' });
  await atomicJson(request.jobDir, 'worker-result.json', { state: 'submitted', released: true, usage: { costCny: cost, calls: 1, uncertain: false } });
  return submission;
}
function workerFactory(requests, handler = submit) {
  return (path, { request }) => {
    requests.push(request); const child = new EventEmitter(); child.pid = 0;
    child.kill = signal => { child.killed = signal; setImmediate(() => child.emit('close', null, signal)); return true; };
    setImmediate(async () => {
      try { await handler(request, child); if (!child.killed) child.emit('close', 0, null); }
      catch (error) { child.emit('error', error); }
    });
    return child;
  };
}
async function settled(service, id) {
  for (let i = 0; i < 400; i++) { const job = await service.get(id); if (!['queued', 'running'].includes(job.state) && !(await service.status()).busy) return job; await new Promise(done => setTimeout(done, 5)); }
  throw new Error('模拟任务未及时结束');
}
async function reviewInput(service, id, errors = []) { return { schemaVersion: 1, independent: true, reviewer: '独立 fixture 审阅者', scope: '合成正文与全部图件；未进行浏览器验收', ...(await service.inspectReview(id)), confirmedErrors: errors, omissions: ['缺少附加背景，仅记录。'], unverified: ['未核验真实 BGP 会话。'] }; }

test('没有报告绑定时现有问数可获得明确的未配置状态', async () => {
  const service = await createReportService();
  assert.equal((await service.status()).configured, false); assert.deepEqual(await service.list(), []);
  await assert.rejects(async () => service.create({ mode: 'full' }), { status: 503 });
});

test('失败分类到达公开报告状态；原始错误和未知失败分类不得泄漏',async t=>{
  const {config}=await fixture(t);
  for(const code of ['REPORT_NO_PROGRESS','REPORT_MODEL_PAYMENT_REQUIRED','unexpected /private/secret']) {
    const service=await createReportService({config,spawnWorker:workerFactory([],async request=>{
      await atomicJson(request.jobDir,'worker-result.json',{state:'failed',failureCode:code,summary:'/private/secret',usage:{costCny:5,calls:8,uncertain:false}});
    })});
    try {
      const created=await service.create({mode:'full',maxCostCny:0.001});const done=await settled(service,created.id);
      assert.equal(done.state,'failed');assert.equal(done.usage.costCny,5);assert.doesNotMatch(done.summary,/private|secret/);
      if(code==='REPORT_NO_PROGRESS')assert.match(done.summary,/连续多轮未保存/);
      if(code==='REPORT_MODEL_PAYMENT_REQUIRED')assert.match(done.summary,/余额不足（HTTP 402）/);
      assert.equal(done.previewUrl,null);
    } finally {await service.close();}
  }
});

test('对话报告携带需求、轮次和引用；重复创建幂等，修订另存且原稿保持可追溯',async t=>{
  const {config}=await fixture(t),requests=[];
  const service=await createReportService({config,spawnWorker:workerFactory(requests)});t.after(()=>service.close());
  const conversation={sessionId:randomUUID(),turnId:randomUUID(),question:'根据刚才的讨论生成报告',history:[{question:'查看合成网络',answer:'数据未知，保留 Unknown'}],sources:[{id:'S0000000000000000',text:'合成原文',version:'fixture-v1'}]};
  const task={mode:'full',instructions:'重点解释已有图件，不把 Unknown 写成零'};
  const created=await service.create(task,{conversation});
  assert.equal((await service.create(task,{conversation})).id,created.id);
  const original=await settled(service,created.id),before=await service.readDocument(created.id);
  assert.equal(requests.length,1);assert.deepEqual(requests[0].conversation,conversation);
  assert.deepEqual(original.conversation,{sessionId:conversation.sessionId,turnId:conversation.turnId});
  assert.doesNotMatch(JSON.stringify(original),/合成原文/);
  assert.match(before.text,/合成/);assert.equal(before.sha256,hash((await service.asset(created.id,'report.md')).content));
  await assert.rejects(service.readDocument(created.id,{path:'../job.json'}));
  await assert.rejects(service.readDocument(created.id,{offset:before.totalCharacters+1}),{status:400});
  const revisedContext={...conversation,turnId:randomUUID(),question:'修改第二张图'};
  const revision=await service.revise(created.id,{instructions:'修改图注并保留原稿'},{conversation:revisedContext});
  assert.notEqual(revision.id,created.id);assert.equal(revision.parentReportId,created.id);
  assert.equal((await service.revise(created.id,{instructions:'修改图注并保留原稿'},{conversation:revisedContext})).id,revision.id);
  assert.equal((await settled(service,revision.id)).state,'awaiting_review');
  assert.equal(requests[1].userRevision,true);assert.equal(requests[1].task.instructions,'修改图注并保留原稿');assert.ok(requests[1].previousAssets.some(asset=>asset.path==='report.md'));
  assert.deepEqual(await service.get(created.id),original);assert.deepEqual(await service.readDocument(created.id),before);
});

test('纠错失败仍可从最后已提交稿另建修订，失败记录与原版本不变，空稿不能修订',async t=>{
  const {config}=await fixture(t),requests=[];
  const service=await createReportService({config,spawnWorker:workerFactory(requests,async request=>{
    if(request.correctionRound>0||request.task.instructions==='合成空稿失败')return atomicJson(request.jobDir,'worker-result.json',{state:'failed',usage:{costCny:0,calls:0,uncertain:false}});
    return submit(request);
  })});t.after(()=>service.close());
  const original=await service.create({mode:'full'});await settled(service,original.id);
  await service.applyReview(original.id,await reviewInput(service,original.id,[ERROR]));await service.requestCorrection(original.id);
  const failed=await settled(service,original.id);assert.equal(failed.state,'failed');assert.ok(failed.previewUrl);
  const document=await service.readDocument(original.id),revision=await service.revise(original.id,{instructions:'只修正已确认的来源定位'});
  assert.equal(revision.parentReportId,original.id);assert.equal((await settled(service,revision.id)).state,'awaiting_review');
  assert.deepEqual(await service.get(original.id),failed);assert.deepEqual(await service.readDocument(original.id),document);
  const empty=await service.create({mode:'full',instructions:'合成空稿失败'});await settled(service,empty.id);
  await assert.rejects(service.revise(empty.id,{instructions:'修订空稿'}),{status:409});
});

test('完整来源超过旧记录读取上限仍可保存和恢复，超过证据上限明确拒绝而非截断',async t=>{
  const {config}=await fixture(t),requests=[];
  const service=await createReportService({config,spawnWorker:workerFactory(requests)});t.after(()=>service.close());
  const conversation={sessionId:randomUUID(),turnId:randomUUID(),question:'使用全部来源',sources:[{id:'Sfixture',text:'x'.repeat(3*1024*1024)}]};
  const created=await service.create({mode:'full'},{conversation});
  assert.equal((await settled(service,created.id)).state,'awaiting_review');
  assert.equal(requests[0].conversation.sources[0].text.length,3*1024*1024);
  assert.equal((await service.create({mode:'full'},{conversation})).id,created.id);
  await assert.rejects(service.create({mode:'full'},{conversation:{...conversation,turnId:randomUUID(),sources:[{text:'x'.repeat(8*1024*1024)}]}}),/未截断或丢弃来源/);
});

test('冻结数据摘要与有限任务参数会阻止错误输入，目录与凭据不对外暴露', async t => {
  const { config } = await fixture(t); const requests = [];
  const service = await createReportService({ config, spawnWorker: workerFactory(requests) }); t.after(() => service.close());
  for (const input of [
    { mode: 'full', prompt: '自由指令' }, { mode: 'full', asns: ['1'] }, { mode: 'full', maxCostCny: '4' },
    { mode: 'windows', asns: ['43754'], reference: { start: '2026-02-30T00:00:00Z', end: '2026-03-01T00:00:00Z' }, comparison: { start: '2026-02-28T09:00:00Z', end: '2026-02-28T15:00:00Z' } },
    { mode: 'windows', asns: ['43754'], reference: { start: '2026-02-27T00:00:00+00:00', end: '2026-02-27T06:00:00Z' }, comparison: { start: '2026-02-28T09:00:00Z', end: '2026-02-28T15:00:00Z' } },
  ]) await assert.rejects(service.create(input), { status: 400 });
  const catalog = await service.catalog(); assert.deepEqual(catalog.entities, [{ asn: '43754', name: 'ASIATECH', organization: '合成组织' }]);
  assert.equal(JSON.stringify({ ...(await service.status()), catalog }).includes(config.modelConfigPath), false);
  await writeFile(join(config.bundleDir, 'country.json'), '[]');
  await assert.rejects(createReportService({ config }), { status: 503 }); assert.equal(requests.length, 0);
});

test('作者自行声称放行无效；独立审阅、两轮上限及运行限制共同约束交付', async t => {
  const { config } = await fixture(t); const requests = [];
  const service = await createReportService({ config, spawnWorker: workerFactory(requests) }); t.after(() => service.close());
  const created = await service.create({ mode: 'windows', asns: ['43754'], ...(await service.catalog()).defaults });
  await assert.rejects(service.create({ mode: 'full' }), { status: 409 });
  let job = await settled(service, created.id); assert.equal(job.state, 'awaiting_review');
  assert.equal(job.usage.costCny, 0.2); assert.equal(job.downloadUrl, null); assert.match(job.markdownUrl, /report\.md$/);
  await assert.rejects(service.download(job.id), { status: 409 });
  const html = (await service.asset(job.id, 'report.html')).content.toString(); assert.match(html, /<img /); assert.match(html, /figure\.png/);
  const input = await reviewInput(service, job.id, [ERROR]);
  await assert.rejects(service.applyReview(job.id, { ...input, reportSha256: '0'.repeat(64) }), { status: 409 });
  job = await service.applyReview(job.id, input); assert.equal(job.state, 'revision_required');
  for (let round = 1; round <= 2; round++) {
    await service.requestCorrection(job.id); job = await settled(service, job.id);
    assert.equal(job.state, 'awaiting_review'); assert.equal(job.correctionRound, round);
    assert.deepEqual(requests[round].confirmedErrors, [ERROR]);
    assert.equal(Object.hasOwn(requests[round], 'omissions'), false);
    assert.equal(requests[round].maxCostCny, undefined);
    await service.applyReview(job.id, await reviewInput(service, job.id, [ERROR]));
  }
  await assert.rejects(service.requestCorrection(job.id), { status: 409 });
  job = await service.applyReview(job.id, await reviewInput(service, job.id));
  assert.equal(job.state, 'released'); assert.equal(job.review.omissions.length, 1); assert.equal(job.review.unverified.length, 1);
  const archive = await service.download(job.id); assert.equal(archive.content.readUInt32LE(0), 0x04034b50);
  assert.ok(archive.content.includes(Buffer.from('figure.png'))); assert.ok(archive.content.includes(PNG));
  assert.equal(archive.content.includes(Buffer.from('never-public')), false); assert.equal(archive.content.includes(Buffer.from('model.json')), false);
  assert.ok(archive.content.includes(Buffer.from('审阅记录.json')));
});

test('停止会结束 worker；无法确定的费用保持未知，不自动重发', async t => {
  const { config } = await fixture(t); const requests = [];
  let childRef;
  const service = await createReportService({ config, spawnWorker: (path, { request }) => {
    requests.push(request); const child = new EventEmitter(); childRef = child; child.pid = 0; child.kill = signal => { setImmediate(() => child.emit('close', null, signal)); return true; }; return child;
  } }); t.after(() => service.close());
  const job = await service.create({ mode: 'full' });
  for (let i = 0; i < 100 && !childRef; i++) await new Promise(done => setTimeout(done, 5));
  await service.cancel(job.id); const final = await settled(service, job.id);
  assert.equal(final.state, 'cancelled'); assert.equal(final.usage.uncertain, true); assert.equal(final.usage.costCny, null); assert.equal(requests.length, 1);
  assert.equal((await service.status()).busy, false);
});

test('兼容旧金额字段但不传入新作者请求；路径表对象逐态计数', async t => {
  const { config } = await fixture(t); const requests = [];
  const service = await createReportService({ config, spawnWorker: workerFactory(requests) }); t.after(() => service.close());
  assert.equal((await service.status()).limits.maxCostCny,undefined);
  for (const value of [0.001, 4]) {
    const job = await service.create({ mode: 'full', maxCostCny: value }); assert.equal(job.maxCostCny, undefined); assert.equal((await settled(service, job.id)).state, 'awaiting_review');
  }
  assert.deepEqual(requests.map(request => request.maxCostCny), [undefined, undefined]);
  const manifestPath = join(config.bundleDir, 'manifest.json'), manifest = JSON.parse(await readFile(manifestPath));
  assert.equal(manifest.tables.path_states.rows, 2); manifest.tables.path_states.rows = 1;
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(createReportService({ config }), { status: 503 });
});

test('封存图件途中停止仍保持 cancelled，不被最后的提交回调覆盖', async t => {
  const { config } = await fixture(t); let allowSubmit;
  const barrier = new Promise(done => { allowSubmit = done; });
  const service = await createReportService({ config, spawnWorker: workerFactory([], async request => { await barrier; await submit(request); }) }); t.after(() => service.close());
  const job = await service.create({ mode: 'full' });
  // 文件通知可能只报告父目录名；在真实封存 mkdir 完成边界注入取消，避免依赖通知时序。
  let cancelPromise;const originalMkdir=fileOperations.mkdir;
  const sealPath=join(await fileOperations.realpath(config.stateDir),'jobs',job.id,'versions','v0');
  fileOperations.mkdir=async(path,...options)=>{
    const result=await originalMkdir(path,...options);
    if(path===sealPath){cancelPromise=service.cancel(job.id);await cancelPromise;}
    return result;
  };
  syncBuiltinESMExports();
  t.after(()=>{fileOperations.mkdir=originalMkdir;syncBuiltinESMExports();});
  allowSubmit(); const final = await settled(service, job.id); await cancelPromise;
  assert.ok(cancelPromise); assert.equal(final.state, 'cancelled'); assert.equal(final.downloadUrl, null); assert.equal(final.usage.costCny, 0.2);
});

test('Python 虚拟环境入口核验真实目标后仍保留入口路径', async t => {
  const { config, temp } = await fixture(t), requests = [];
  const entry = join(temp, 'venv', 'bin', 'python'); await mkdir(dirname(entry), { recursive: true }); await symlink(config.pythonPath, entry);
  const service = await createReportService({ config: { ...config, pythonPath: entry }, spawnWorker: workerFactory(requests) }); t.after(() => service.close());
  const job = await service.create({ mode: 'full' }); await settled(service, job.id);
  assert.equal(requests[0].pythonPath, entry);
});

test('服务重启只标记中断；审阅 CLI 不触发恢复或模型调用', async t => {
  const { config, temp } = await fixture(t); const store = await createReportStore({ stateDir: config.stateDir });
  const job = await store.create({ title: '遗留任务', state: 'running', task: { mode: 'full', asns: [] }, correctionRound: 0, maxCostCny: 2, usage: { costCny: 0.1, calls: 1, uncertain: false } });
  let spawned = 0;
  const inspectOnly = await createReportService({ config, recover: false, spawnWorker: () => { spawned++; throw new Error(); } });
  assert.equal((await inspectOnly.get(job.id)).state, 'running'); await inspectOnly.close();
  const resumed = await createReportService({ config, spawnWorker: () => { spawned++; throw new Error(); } }); t.after(() => resumed.close());
  const final = await resumed.get(job.id); assert.equal(final.state, 'failed'); assert.equal(final.usage.costCny, null); assert.equal(final.usage.uncertain, true); assert.equal(spawned, 0);
  const configPath = join(temp, 'report-config.json'); await writeFile(configPath, JSON.stringify(config));
  await assert.rejects(runReviewCli(['--config', configPath, '--job', job.id, '--inspect']), { status: 409 });
});

test('路径穿越、符号链接、图件改写和活动 SVG 不会越过封存审阅边界', async t => {
  const { config, temp } = await fixture(t); const service = await createReportService({ config, spawnWorker: workerFactory([]) }); t.after(() => service.close());
  const job = await service.create({ mode: 'full' }); await settled(service, job.id);
  await assert.rejects(service.asset(job.id, '../model.json'), { status: 400 });
  await assert.rejects(service.asset(job.id, 'request.json'), { status: 404 });
  const outside = join(temp, 'secret.txt'); await writeFile(outside, 'private');
  const publicDir = join(config.stateDir, 'jobs', job.id, 'versions', 'v0', 'public');
  await rm(join(publicDir, 'figure.png')); await symlink(outside, join(publicDir, 'figure.png'));
  await assert.rejects(service.asset(job.id, 'figure.png'), { status: 409 });
  await assert.rejects(service.inspectReview(job.id), { status: 409 });
  await rm(join(publicDir, 'figure.png')); await writeFile(join(publicDir, 'figure.png'), Buffer.concat([PNG, Buffer.from('changed')]));
  await assert.rejects(service.asset(job.id, 'figure.png'), { status: 409 });
  const malicious = await createReportService({ config: { ...config, stateDir: join(temp, 'other-state') }, spawnWorker: workerFactory([], request => submit(request, { svg: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>' })) }); t.after(() => malicious.close());
  const bad = await malicious.create({ mode: 'full' }); assert.equal((await settled(malicious, bad.id)).state, 'failed');
});

test('历史导入使用同一装配器，保持作者原文与图件，绑定审阅前不自动发布', async t => {
  const { config, temp } = await fixture(t); const sourceDir = join(temp, 'historical'); await mkdir(sourceDir);
  await writeFile(join(sourceDir, '正文.md'), PROSE); await writeFile(join(sourceDir, '分析.md'), '历史分析记录：记录合成数据与正文的对应关系，未读取模型凭据。'); await writeFile(join(sourceDir, '图.png'), PNG);
  let calls = 0; const service = await createReportService({ config, spawnWorker: () => { calls++; throw new Error(); } }); t.after(() => service.close());
  const job = await service.importReviewed({ title: '已审历史报告导入', task: { mode: 'full', asns: [] }, sourceDir, report: '正文.md', analysis: '分析.md', assets: ['图.png'], provenance: { author: 'DeepSeek V4 Pro', authorReportSha256: hash(PROSE), sourceReview: '/private/old-review.json', note: '正文与图件摘要核对；浏览器显示尚待检查。' } });
  assert.equal(job.state, 'awaiting_review'); assert.equal(job.origin, 'historical_import'); assert.equal(calls, 0);
  const raw = await readFile(join(config.stateDir, 'jobs', job.id, 'attempts', '0', 'drafts', 'author-report.md')); assert.equal(hash(raw), hash(PROSE));
  assert.deepEqual((await service.asset(job.id, '图.png')).content, PNG);
  await service.applyReview(job.id, await reviewInput(service, job.id));
  const archive = await service.download(job.id); assert.equal(archive.content.includes(Buffer.from('/private/old-review.json')), false);
});
