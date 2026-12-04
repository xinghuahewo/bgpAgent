import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('路径拒绝说明真实原因，操作调用和 raw request 保留相同权限与宿主额度', async () => {
  // 通过真实工具、QuickJS 和请求策略核对反馈；服务器只返回本测试的合成正文。
  const reads = [], evidence = [];
  let status = 200;
  const server = createServer((req, res) => {
    reads.push(req.url);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ marker: 'synthetic-path-response', value: null }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const docsMock = mock.module(new URL('./docs.mjs', import.meta.url).href, {
    namedExports: { createDocs: async () => async () => ({ results: [] }) },
  });
  let registered;
  try {
    const { createTools } = await import('./tools.mjs?path-feedback');
    registered = await createTools({ apiBaseUrl: `http://127.0.0.1:${server.address().port}`,
      onEvidence: (type, value) => evidence.push({ type, value }) });
    registered.beginTurn();
    const execute = registered.tools.find(tool => tool.name === 'execute');
    const path = value => '/api/v2/country-outages/' + value + '/overview';
    const operation = value => `domeye.api.getCountryOutageOverview({incident_id:${JSON.stringify(value)}})`;
    const raw = (value, method = 'GET') => `domeye.request(${JSON.stringify({ method, path: value })})`;
    let sequence = 0;
    async function rejected(expression, reason) {
      const id = `path-rejected-${++sequence}`, before = reads.length;
      await assert.rejects(execute.execute(id, { code: `async () => ${expression}` }), error => {
        const result = JSON.parse(error.message);
        assert.equal(result.error.kind, 'input');
        assert.match(result.error.message, reason);
        assert.match(result.error.message, /未发送 HTTP/);
        assert.deepEqual(result.requestControl.responses, []);
        return true;
      });
      assert.equal(reads.length, before, '被拒绝的调用不得发 HTTP');
      assert.equal(evidence.find(e => e.type === 'tool_error' && e.value.id === id).value.error.kind, 'input');
    }
    for (const [value, reason] of [
      ['group/item', /解码后含斜杠/], ['group\\item', /解码后含斜杠或反斜杠/],
      ['group%2Fitem', /解码后仍含百分号/], ['group%5Citem', /解码后仍含百分号/],
      ['.', /点段/], ['..', /点段/], ['', /不能为空/], ['item\0', /控制字符/], ['item\x7f', /控制字符/],
    ]) {
      await rejected(operation(value), reason);
      await rejected(raw(path(encodeURIComponent(value))), reason);
    }
    await rejected(raw(path('%ZZ')), /不是有效的百分号编码/);
    await rejected(raw(path('%2E%2E')), /点段/);
    await rejected(raw(path('unencoded space')), /未编码的空白/);
    await rejected(raw(path('raw\\value')), /未编码.*反斜杠/);
    await rejected(raw('/unregistered'), /未匹配已登记/);
    await rejected(raw(path('valid'), 'POST'), /仅支持 GET 方法/);
    assert.equal(reads.length, 0);

    // 拒绝不污染后续合法请求，也不改变合法加号、中文和空格的编码含义。
    for (const value of ['普通对象', 'with space', 'with+plus', 'item:42']) {
      for (const expression of [operation(value), raw(path(encodeURIComponent(value)))]) {
        const result = await execute.execute(`valid-${++sequence}`, { code: `async () => ${expression}` });
        assert.deepEqual(JSON.parse(result.content[0].text), { status: 200, body: { marker: 'synthetic-path-response', value: null } });
        assert.equal(reads.at(-1), path(encodeURIComponent(value)));
      }
    }
    const beforeLimit = reads.length;
    await assert.rejects(execute.execute('invalid-still-counted', { code: `async () => {
      for (let i=0;i<16;i++) {try {await ${operation('group/item')};} catch {}}
      return await ${operation('valid')};
    }` }), /读取调用次数/);
    assert.equal(reads.length, beforeLimit, '16 次拒绝仍耗尽单次执行的宿主额度');
    status = 400;
    const response = await execute.execute('valid-after-limit', { code: `async () => ${operation('valid')}` });
    assert.deepEqual(response.details, { status: 400, body: { marker: 'synthetic-path-response', value: null } });
    assert.equal(reads.length, beforeLimit + 1, '下次 execute 仍可合法读取并保留 HTTP 错误原文');
  } finally {
    await registered?.close(); docsMock.restore(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('实际 execute 保留同次交付响应头、原文和失败，响应头不冒充正文版本', async () => {
  const deliveryHeaders = {
    'x-domeye-result-state': 'available',
    'x-domeye-result-version': 'synthetic-delivery-v1',
    'x-domeye-result-start': '2000-01-01T00:00:00Z',
    'x-domeye-result-end-exclusive': '2000-01-01T00:05:00Z',
    'x-domeye-result-coverage': 'partial_window',
  };
  const rows = [{ t: '2000-01-01 08:00:00', announce: 0, withdraw: null }];
  let unavailable = false;
  const evidence = [];
  const server = createServer((req, res) => {
    res.writeHead(unavailable ? 503 : 200, {
      ...deliveryHeaders,
      'x-domeye-result-state': unavailable ? 'unavailable' : 'available',
      'content-type': 'application/json',
      'set-cookie': 'synthetic-cookie=not-for-tools',
      'x-domeye-result-debug': 'synthetic-internal-detail',
    });
    res.end(JSON.stringify(unavailable ? { state: 'unavailable', message: '合成读取失败' } : rows));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const docsMock = mock.module(new URL('./docs.mjs', import.meta.url).href, {
    namedExports: { createDocs: async () => async () => ({ matches: [] }) },
  });
  let registered;
  try {
    const { createTools } = await import('./tools.mjs?response-headers');
    registered = await createTools({ apiBaseUrl: `http://127.0.0.1:${server.address().port}`,
      onEvidence: (type, value) => evidence.push({ type, value }) });
    registered.beginTurn();
    const execute = registered.tools.find(tool => tool.name === 'execute');
    const requestCode = 'await domeye.request({method:"GET",path:"/api/v1/features/top"})';
    const raw = await execute.execute('headers-raw', { code: `async () => ${requestCode}` });
    assert.deepEqual(raw.details, { status: 200, body: rows, headers: deliveryHeaders });
    assert.deepEqual(JSON.parse(raw.content[0].text), raw.details);
    assert.deepEqual(evidence.find(item => item.type === 'http').value.response, raw.details);

    const projected = await execute.execute('headers-projected', {
      code: `async () => {const response = ${requestCode}; return {samples: response.body.length};}`,
    });
    assert.deepEqual(projected.details, { samples: 1 });
    const receipt = JSON.parse(projected.content[1].text).requestControl.responses[0];
    assert.deepEqual(receipt.headers, deliveryHeaders);
    assert.deepEqual(receipt.scope, {});
    assert.equal(receipt.source.responseVersion, null);
    assert.equal(receipt.source.versionAssurance, 'unverified');
    assert.equal(receipt.source.family, 'compatibility');

    unavailable = true;
    const failed = await execute.execute('headers-failure', { code: `async () => ${requestCode}` });
    assert.equal(failed.details.status, 503);
    assert.deepEqual(failed.details.body, { state: 'unavailable', message: '合成读取失败' });
    assert.deepEqual(failed.details.headers, { ...deliveryHeaders, 'x-domeye-result-state': 'unavailable' });
    assert.deepEqual(JSON.parse(failed.content[1].text).requestControl.responses[0].headers, failed.details.headers);
    assert.equal(JSON.stringify([raw, projected, failed, evidence]).includes('synthetic-cookie'), false);
    assert.equal(JSON.stringify([raw, projected, failed, evidence]).includes('synthetic-internal-detail'), false);
  } finally {
    await registered?.close(); docsMock.restore(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('并行工具的范围回执只绑定各自 HTTP；合并与纯计算不伪造字段血缘', async () => {
  const rawBodies = {
    '/api/v1/features/summary': { state:'available', version:'synthetic-v1', query:{subject:'example-a'}, coverage:{state:'partial',seconds:7200}, count:0 },
    '/api/v1/features/ases/overview': { start_time:'synthetic-start', end_time:'synthetic-end', timezone:'Asia/Shanghai', count:0 }
  };
  const evidence=[];
  const server=createServer((req,res)=>{
    const body=rawBodies[new URL(req.url,'http://127.0.0.1').pathname];
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(body));
  }).listen(0,'127.0.0.1');await once(server,'listening');
  const docsMock=mock.module(new URL('./docs.mjs',import.meta.url).href,{namedExports:{createDocs:async()=>async()=>({matches:[]})}});
  let registered;
  try {
    const {createTools}=await import('./tools.mjs?source-receipt-integration');
    registered=await createTools({apiBaseUrl:`http://127.0.0.1:${server.address().port}`,onEvidence:(type,value)=>evidence.push({type,value})});
    registered.beginTurn();
    const execute=registered.tools.find(t=>t.name==='execute');
    const invoke=(id,path)=>execute.execute(id,{code:`async () => { const r=await domeye.request(${JSON.stringify({method:'GET',path})}); return {status:r.status,count:r.body.count}; }`});
    const results=await Promise.all([invoke('delivery-call','/api/v1/features/summary'),invoke('compatibility-call','/api/v1/features/ases/overview')]);
    for(const [i,result] of results.entries()) {
      assert.deepEqual(result.details,{status:200,count:0});
      assert.deepEqual(JSON.parse(result.content[0].text),result.details);
      const control=JSON.parse(result.content[1].text).requestControl;
      assert.equal(control.events.length,1,'并行调用的事件不能混进同一工具结果');
      assert.equal(control.responses.length,1);
      const receipt=control.responses[0];
      assert.equal(receipt.toolCallId,i===0?'delivery-call':'compatibility-call');
      assert.equal(receipt.request.path,i===0?'/api/v1/features/summary':'/api/v1/features/ases/overview');
      assert.equal(receipt.source.family,i===0?'delivery':'compatibility');
      assert.equal(receipt.source.versionAssurance,i===0?'confirmed':'unverified');
      assert.equal(Object.hasOwn(receipt.scope,'coverage'),i===0,'不能给相同零值的兼容结果借用交付覆盖');
      assert.equal(Object.hasOwn(receipt.scope,'count'),false,'回执不把未返回的业务数值增添为计算结果');
    }
    assert.equal(evidence.filter(e=>e.type==='http').length,2);
    const pure=await execute.execute('pure',{code:'async () => ({total:3+4})'});
    assert.deepEqual(pure.details,{total:7});
    const pureControl=JSON.parse(pure.content[1].text).requestControl;
    assert.deepEqual(pureControl.responses,[]);assert.deepEqual(pureControl.events,[]);
    const merged=await execute.execute('merged',{code:`async () => {
      const a=await domeye.request({method:'GET',path:'/api/v1/features/summary',query:{version:'synthetic-v1'}});
      const b=await domeye.request({method:'GET',path:'/api/v1/features/ases/overview'});
      return {a:a.body.count,b:b.body.count};
    }`});
    assert.deepEqual(merged.details,{a:0,b:0});
    const mergedControl=JSON.parse(merged.content[1].text).requestControl;
    assert.deepEqual(mergedControl.responses.map(r=>r.source.family),['delivery','compatibility']);
    assert.equal(new Set(mergedControl.responses.map(r=>r.id)).size,2);
    await assert.rejects(execute.execute('failed-after-read',{code:`async () => {
      await domeye.request({method:'GET',path:'/api/v1/features/ases/overview'});
      throw new Error('人工代码失败');
    }`}),error=>{
      const failed=JSON.parse(error.message);
      assert.equal(failed.error.kind,'code');
      assert.match(failed.error.message,/人工代码失败/);
      assert.equal(failed.requestControl.responses.length,1);
      assert.equal(failed.requestControl.responses[0].toolCallId,'failed-after-read');
      assert.equal(failed.requestControl.responses[0].status,200);
      return true;
    });
  } finally {
    await registered?.close();docsMock.restore();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  }
});

test('agent 每次 ask 仅重置一次；重置错误记 failed、不调用模型，后续提问可继续', async () => {
  // 问答保存只写本测试的临时历史，不能依赖发布目录可写或污染宿主记录。
  const historyDir=await mkdtemp(join(tmpdir(),'domeye-request-policy-'));
  let beginCount = 0, promptCount = 0, emitEvidence;
  class FakeAgent {
    constructor(options) { this.options=options; this.state = { messages: [] }; }
    subscribe() {}
    async prompt(question) {
      promptCount++; const message={ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: `${question}：人工完整响应` }] };
      this.state.messages.push(message);await this.options.finishTurn?.({message});
    }
    abort() {}
    async waitForIdle() {}
  }
  const mocks = [
    mock.module('@earendil-works/pi-agent-core', { namedExports: { Agent: FakeAgent } }),
    mock.module('@earendil-works/pi-ai', { namedExports: { createModels: () => ({ setProvider() {}, getModel() { return { id: 'synthetic-model' }; } }) } }),
    mock.module('@earendil-works/pi-ai/providers/deepseek', { namedExports: { deepseekProvider: () => ({getModels:()=>[]}) } }),
    mock.module(new URL('./tools.mjs', import.meta.url).href, { namedExports: { createTools: async ({ onEvidence }) => {
      emitEvidence = onEvidence;
      return { tools: [], close: async () => {}, beginTurn() {
        beginCount++; emitEvidence('request_policy', { type: 'synthetic_begin_turn', turn: beginCount });
        if (beginCount === 2) throw new Error('人工：上轮在途，不能重置');
      } };
    } } }),
  ];
  try {
    const { createDomeyeAgent } = await import('./agent.mjs?request-policy-integration');
    const agent = await createDomeyeAgent({ modelConfig: { model: 'synthetic-model', apiKey: 'synthetic-test-key' },historyDir });
    const first = await agent.ask('第一题');
    assert.equal(first.status, 'completed');
    assert.equal(first.events[0].value.turn, 1, '重置时 current 已创建，事件属于当前题');
    const rejected = await agent.ask('第二题');
    assert.equal(rejected.status, 'failed');
    assert.match(rejected.error, /不能重置/);
    assert.equal(agent.running, false);
    assert.equal(promptCount, 1);
    const third = await agent.ask('第三题');
    assert.equal(third.status, 'completed');
    assert.equal(third.events[0].value.turn, 3);
    assert.equal(beginCount, 3); assert.equal(promptCount, 2);
    assert.equal(agent.turns.length, 3);
    await agent.close();
  } finally { for (const entry of mocks.reverse()) entry.restore(); await rm(historyDir,{recursive:true,force:true}); }
});

test('固定数据取数保留必需标识、原始引用与报告导出，不产生版本管理提示', async t => {
  const {createSourceRegistry} = await import('./runtime/sources.mjs');
  const {freezeConversationEvidence, verifyConversationExports} = await import('./reporting/conversation-evidence.mjs');
  const sources = [], reads = [];
  let status = 200;
  const server = createServer((req,res) => {
    const url = new URL(req.url,'http://127.0.0.1');
    reads.push({path:url.pathname,query:Object.fromEntries(url.searchParams)});
    res.writeHead(status,{'content-type':'application/json'});
    res.end(JSON.stringify({state:status === 200 ? 'available' : 'unavailable',version:'synthetic-v1',ref:'synthetic-record',count:status === 200 ? 3 : null}));
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  const directory=await mkdtemp(join(tmpdir(),'domeye-fixed-source-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const docsMock=mock.module(new URL('./docs.mjs',import.meta.url).href,{namedExports:{createDocs:async()=>async()=>({results:[]})}});
  let registered;
  try {
    const {createTools}=await import('./tools.mjs?fixed-report-source');
    registered=await createTools({apiBaseUrl:`http://127.0.0.1:${server.address().port}`,specFile:'openapi-unified.json',cite:createSourceRegistry(sources)});
    registered.beginTurn();
    const execute=registered.tools.find(tool=>tool.name==='execute');
    const run=(id,code)=>execute.execute(id,{code});
    const chain=await run('chain','async()=>{const list=await domeye.api.getCoreOverview({});return domeye.api.getCoreOverviewRecord({ref:list.body.ref,version:list.body.version});}');
    assert.equal(chain.details.body.count,3);
    assert.deepEqual(reads[1],{path:'/api/v1/core-overview/record',query:{ref:'synthetic-record',version:'synthetic-v1'}});
    await assert.rejects(run('missing','async()=>domeye.api.getCoreOverviewRecord({ref:"synthetic-record"})'),/version/);
    assert.equal(reads.length,2,'合同必填参数仍在发出请求前检查');
    const control=JSON.parse(chain.content[1].text).requestControl;
    assert.deepEqual(control.responses.map(r=>r.source.versionAssurance),['confirmed','matched']);
    assert.doesNotMatch(JSON.stringify(control),/requiredVersions|invalidatedEvidence|pendingReplay|recoveryStopped|epoch/);
    status=503;
    const failed=await run('failed','async()=>domeye.api.getCoreOverview({})');
    assert.equal(failed.details.status,503);assert.equal(failed.details.body.count,null);
    assert.equal(reads.length,3,'没有恢复或重试 HTTP');
    const index=await freezeConversationEvidence(directory,{sources},'synthetic-v1');
    assert.deepEqual(index.sources.map(s=>s.sameVersionResponse),[true,true,false]);
    assert.equal((await verifyConversationExports(directory)).length,3,'两个成功原文与一个索引可导出');
    for (const source of sources) assert.equal(registered.canUseSource(source),true,'失败原文仍能支撑未取得数据的说明');
    registered.beginTurn();
    for (const source of sources) assert.equal(registered.canUseSource(source),false,'下一题不继承本题回执');
  } finally {
    await registered?.close();docsMock.restore();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  }
});
