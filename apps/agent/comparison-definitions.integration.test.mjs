import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {setup,restore,raw,calls,answer,readCode,readFor,deferred} from './comparison-fixture.mjs';
import {loadSearchSpec} from './spec.mjs';
import {createComparisonPresentation} from './runtime/comparison-presentation.mjs';
after(restore);
const partial=JSON.parse(await readFile(new URL('./fixtures/comparison-S2.json',import.meta.url),'utf8'));
const ordinary='已有统计不能单独确认恢复。';
const semantic=text=>{
 for(const value of ['本轮比较指标口径','已接受的通告路由元素','已接受的撤回路由元素','/24 覆盖块数 × 256','不总是精确地址并集','既有静态粗路由集合筛选','资源末态可在窗口右端点'])assert.ok(text.includes(value),value);
 assert.ok(!text.includes('[[comparison'));
 assert.ok(!text.includes('| 指标 |'),'不重复生成数字表');
};
async function run(t,name,steps,options,check){
 const h=await setup(steps,options);t.after(()=>h.close(name));await check(h);assert.deepEqual(h.fixtureErrors,[]);
}

test('无可选引用：实际工具／Pi／HTTP／原子保存／历史回显获得同一份口径说明',async t=>run(t,'01-普通无引用最终显示与历史',[calls(readCode),answer(ordinary)],{},async h=>{
 await h.web();const session=await h.post('/api/session',{}).then(r=>r.json());
 const stream=(await h.post('/api/chat',{sessionId:session.id,question:'合成比较'}).then(r=>r.text())).trim().split('\n').map(JSON.parse);h.webStream=stream;
 const turn=stream.find(e=>e.type==='done').turn;assert.equal(turn.status,'completed');semantic(turn.answer);assert.ok(turn.answer.startsWith(ordinary));
 const shown=stream.filter(e=>e.type==='text').map(e=>e.text).join('');assert.equal(shown,ordinary,'流式预览不重复追加最终正文');
 const history=await fetch(h.webOrigin+'/api/history/'+session.id).then(r=>r.json());assert.equal(history.turns[0].answer,turn.answer);
 const disk=JSON.parse(await readFile(h.directory+'/'+session.id+'.json','utf8'));assert.equal(disk.turns[0].answer,turn.answer);
 const live=await fetch(h.webOrigin+'/api/session').then(r=>r.json());assert.equal(live.turns[0].answer,turn.answer);
 assert.equal(h.events.find(e=>e.type==='answer_final').text,turn.answer);
 assert.ok(h.events.findIndex(e=>e.type==='answer_final')>h.events.findIndex(e=>e.type==='answer_end'));
 for(const publicValue of [turn,history.turns[0],live.turns[0]]){
  assert.equal(Object.hasOwn(publicValue,'presentation'),false);assert.equal(Object.hasOwn(publicValue,'events'),false);
  assert.equal(JSON.stringify(publicValue).includes('body_sha256'),false);
 }

 assert.equal(disk.turns[0].presentation.semanticReview,'not_performed');assert.equal(disk.turns[0].presentation.bindings.length,1);
 assert.deepEqual(disk.answer_review,{enabled:false});assert.equal(h.requests.length,2);assert.equal(h.reads.length,1);
 assert.equal(h.modelOutputs[1].content.find(p=>p.type==='text').text,ordinary,'未改写原始模型输出');
 assert.ok(h.requests.every(r=>!JSON.stringify(r.messages).includes('presentations')),'不注入可选引用提示');
}));

test('aligned/unaligned 与 complete/partial 只绑定口径，不改 null、zero、真实时间或数值',async t=>{
 const gap=structuredClone(partial);gap.query.current.coverage.state='partial';gap.query.current.coverage.intervals[0].start='2026-03-01T08:20:00+08:00';
 for(const [name,body] of [['aligned',raw],['unaligned',partial],['partial-coverage',gap]])await t.test(name,async t=>run(t,'02-'+name,[calls(readFor(body)),answer(ordinary)],{body},async h=>{
  const r=await h.agent.ask(name);semantic(r.answer);assert.deepEqual(r.events.find(e=>e.type==='http').value.response.body,body);
  assert.equal(r.presentation.bindings.length,1);assert.ok(!r.answer.includes(body.metadata.version));
 }));
 const zero=structuredClone(raw);zero.metrics.as_outage.reference.value=0;zero.metrics.as_outage.current.value=0;
 zero.metrics.as_outage.comparison={state:'comparable',reasons:[],delta:0,percent_of_reference:null};
 zero.metrics.ipv6_prefixes.current.value=null;zero.metrics.ipv6_prefixes.comparison={state:'not_comparable',reasons:['current_value_unknown'],delta:null,percent_of_reference:null};
 await run(t,'02-null-zero',[calls(readCode),answer(ordinary)],{body:zero},async h=>{
  const r=await h.agent.ask('null 和 zero');semantic(r.answer);assert.deepEqual(r.events.find(e=>e.type==='http').value.response.body,zero);
 });
});

test('未知代码按维度显示“含义未登记”；自由正文故意矛盾仍保留，不冒称审核通过',async t=>{
 const body=structuredClone(raw);Object.assign(body.metrics.as_outage,{measurement:'prefix',population:'new_population',unit:'__proto__',statistic:'last_sample'});
 const contradiction='IPv4 地址总是精确地址并集，所有前缀都纳入统计，已经恢复。';
 await run(t,'03-未知与故意矛盾',[calls(readCode),answer(contradiction)],{body},async h=>{
  const r=await h.agent.ask('矛盾反例');assert.equal(r.status,'completed');assert.ok(r.answer.startsWith(contradiction));
  for(const code of ['prefix','new_population','__proto__'])assert.ok(r.answer.includes('含义未登记（'+code+'）'));
  assert.equal(r.presentation.semanticReview,'not_performed');assert.deepEqual(h.saved.at(-1).answer_review,{enabled:false});assert.equal(h.requests.length,2);
 });
});

test('多个对象窗口不取最后一份：相同定义去重，适用范围分别保留',async t=>{
 const second=structuredClone(partial);second.query.country='测试乙区';
 const code=readFor(second,raw.metadata.version);
 await run(t,'04-多个范围',[calls(readCode),calls(code,'second'),answer(ordinary)],{http:(_u,i)=>({status:200,body:i?second:raw})},async h=>{
  const r=await h.agent.ask('两对象');semantic(r.answer);assert.equal(r.presentation.bindings.length,2);
  const audit=r.events.find(e=>e.type==='comparison_definitions').value;assert.equal(audit.scopes.length,2);assert.deepEqual(audit.definitions[0].scopeIds,[1,2]);assert.ok(!r.answer.includes('范围 1'));assert.ok(!r.answer.includes(raw.metadata.version));
  assert.equal((r.answer.match(/已接受的通告路由元素/g)??[]).length,1);
 });
});

test('多版本仅在来源策略允许时分列；无效或旧轮次回执不复活',async()=>{
 const spec=await loadSearchSpec('openapi-three-day.json');const invalid=new Set();
 const p=createComparisonPresentation({schema:spec.components.schemas.CountryComparisonPayload,policy:{assertReusable(ids){if(ids.some(id=>invalid.has(id)))throw new Error('已失效');},snapshot:()=>({restartRequired:false,unresolvedFailures:[]})}});
 const add=(id,body,versionAssurance='confirmed')=>p.observe({id,status:200,request:{path:'/api/v1/features/countries/comparison'},versionAssurance,responseVersion:body.metadata.version},{status:200,body});
 p.beginTurn();add('one',raw);const other=structuredClone(raw);other.metadata.version='fixture-independent-v2';other.query.country='独立来源对象';add('two',other);
 let d=p.definitions();assert.equal(d.bindings.length,2);assert.equal(d.scopes[0].scope.version,raw.metadata.version);assert.equal(d.scopes[1].scope.version,other.metadata.version);assert.ok(!d.appendix.includes(raw.metadata.version));
 invalid.add('one');d=p.definitions();assert.equal(d.bindings.length,1);assert.equal(d.excluded.length,1);assert.ok(!d.appendix.includes(raw.metadata.version));
 p.beginTurn();assert.equal(p.definitions().appendix,'');assert.equal(add('unverified',raw,'unknown'),null);assert.equal(p.definitions().appendix,'');p.close();
});

test('同名指标语义不同才显示范围；共同定义仍合并且来源映射可审计',async()=>{
 const spec=await loadSearchSpec('openapi-three-day.json');
 const p=createComparisonPresentation({schema:spec.components.schemas.CountryComparisonPayload,policy:{assertReusable(){},snapshot:()=>({restartRequired:false,unresolvedFailures:[]})}});
 p.beginTurn();const other=structuredClone(partial);other.query.country='测试乙区';other.metrics.prefix_outage.population='new_population';
 for(const [id,body] of [['one',raw],['two',other]])p.observe({id,status:200,request:{path:'/api/v1/features/countries/comparison'},versionAssurance:'confirmed',responseVersion:body.metadata.version},{status:200,body});
 const d=p.definitions();assert.ok(d.appendix.includes('范围 1：测试甲区'));assert.ok(d.appendix.includes('范围 2：测试乙区'));
 assert.ok(d.appendix.includes('含义未登记（new_population）'));assert.equal((d.appendix.match(/已接受的通告路由元素/g)??[]).length,1);
 assert.ok(!d.appendix.includes('语义审核'));assert.ok(!d.appendix.includes(raw.metadata.version));p.close();
});

test('实际 search 返回修正源的四参数含义，未调用 HTTP；保留退役 Trend 后的34路径合同',async()=>{
 const {createTools}=await import('./tools.mjs');
 const tools=await createTools({apiBaseUrl:'http://127.0.0.1:9',specFile:'openapi-three-day.json'});
 try{
  tools.beginTurn();const result=await tools.tools.find(t=>t.name==='search').execute('contract',{selections:[{operationId:'compareCountryWindows'}]});
  const wire=result.content.map(x=>x.text).join('\n');assert.ok(wire.includes('当前窗起点 start，包含'));assert.ok(wire.includes('当前请求窗排他终点'));
  assert.ok(wire.includes('参照窗起点 start，包含'));assert.ok(wire.includes('参照请求窗排他终点'));
  assert.ok(wire.includes('delta=current-reference'));assert.ok(!wire.includes('兼容原始时序仍保留右端点纳入'));
  const spec=await loadSearchSpec('openapi-three-day.json');assert.equal(Object.keys(spec.paths).length,34);
  assert.ok(!spec.paths['/api/v2/country-outages/{incident_id}/trend']);
  assert.equal(spec.paths['/api/v1/features/ases/candidates'],undefined,'文档不得扩大当前批次的接口能力');
 }finally{await tools.close();}
});

test('失败、结构异常与工具失败不登记口径；后续失败不删除已读定义',async t=>{
 for(const [name,status,body] of [['503',503,{state:'unavailable'}],['结构异常',200,{metadata:raw.metadata,metrics:{}}]])await t.test(name,async t=>run(t,'05-'+name,[calls(readCode),answer('未取得可用比较。')],{http:()=>({status,body})},async h=>{
  const r=await h.agent.ask(name);assert.equal(r.answer,'未取得可用比较。');assert.equal(r.presentation.bindings.length,0);
 }));
 for(const status of [409,503])await t.test('较早成功后'+status,async t=>run(t,'05-失效'+status,[calls(readCode),calls(readFor(raw,raw.metadata.version),'later'),answer('读取失效。')],{http:(_u,i)=>i?{status,body:{state:'unavailable'}}:{status:200,body:raw}},async h=>{
  const r=await h.agent.ask('失效');assert.ok(r.answer.startsWith('读取失效。'));assert.match(r.answer,/本轮比较指标口径/);assert.equal(r.presentation.bindings.length,1);assert.equal(r.presentation.excluded.length,0);
 }));
 await run(t,'05-工具执行失败',[calls(readCode.replace('async()=>domeye.api','async()=>{await domeye.api').replace(/\)$/,');throw new Error("人工计算失败");}')),answer('计算未完成。')],{},async h=>{
  const r=await h.agent.ask('计算失败');assert.equal(r.answer,'计算未完成。');assert.equal(r.presentation.bindings.length,0);
 });
});

test('下一题不读比较便不追加旧定义；无比较的普通回答保持原样',async t=>run(t,'06-轮次隔离',[calls(readCode),answer(ordinary),answer('本题普通回答。')],{},async h=>{
 semantic((await h.agent.ask('首题')).answer);const second=await h.agent.ask('次题');assert.equal(second.answer,'本题普通回答。');assert.equal(second.presentation.bindings.length,0);assert.equal(h.reads.length,1);
}));

test('独立 rib-discovery 族失败不排除仍有效的比较；沿用实际逐回执策略',async t=>run(t,'08-独立族失败仍保留定义',[
 calls(readCode),calls('async()=>domeye.api.discoverRibSnapshots()','independent'),answer('比较结果可用；独立快照目录读取失败。')
],{http:url=>url.pathname==='/api/v1/rib-snapshots'?{status:503,body:{state:'unavailable'}}:{status:200,body:raw}},async h=>{
 const r=await h.agent.ask('比较并查询独立快照目录');assert.equal(r.status,'completed');semantic(r.answer);
 assert.equal(r.presentation.bindings.length,1);assert.deepEqual(r.presentation.excluded,[]);assert.equal(h.reads.length,2);
 const result=r.events.find(e=>e.type==='request_policy' && e.value.request?.path==='/api/v1/rib-snapshots' && e.value.status===503);
 assert.ok(result,'必须实际观察到独立结果族503，不能用没有发起请求的替身冒充');
}));

test('截断、取消、保存失败不发布；提交点期间取消沿用原子保存语义',async t=>{
 for(const reason of ['length','error','aborted'])await t.test(reason,async t=>run(t,'07-'+reason,[calls(readCode),{...answer(ordinary),stopReason:reason}],{},async h=>{
  const r=await h.agent.ask(reason);assert.notEqual(r.status,'completed');assert.equal(r.answer,'');assert.ok(!h.events.some(e=>e.type==='answer_final'));
 }));
 for(const mode of ['取消准备','保存失败','提交取消'])await t.test(mode,async t=>{
  const started=deferred(),release=deferred();let count=0;
  const wait=async()=>{if(++count===1){started.resolve();await release.promise;if(mode==='保存失败')throw new Error('人工保存失败');}};
  await run(t,'07-'+mode,[calls(readCode),answer(ordinary)],mode==='提交取消'?{onRename:wait}:{onWrite:wait},async h=>{
   const pending=h.agent.ask(mode);await started.promise;assert.equal(h.agent.turns[0].answer,'');assert.ok(!h.events.some(e=>e.type==='answer_final'));
   if(mode!=='保存失败')h.agent.stop();release.resolve();const r=await pending;
   if(mode==='提交取消'){assert.equal(r.status,'completed');semantic(r.answer);assert.equal(h.events.filter(e=>e.type==='answer_final').length,1);}
   else {assert.notEqual(r.status,'completed');assert.equal(r.answer,'');assert.ok(!h.events.some(e=>e.type==='answer_final'));}
  });
 });
});
