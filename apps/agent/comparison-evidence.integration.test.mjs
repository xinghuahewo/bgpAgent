import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {CONTRACT_SOURCE_COMMIT} from './source.mjs';
import {setup,restore,raw,calls,answer,readCode,readFor,textOf} from './comparison-fixture.mjs';
after(restore);
const metadata=m=>{const c=m.content.filter(x=>x.type==='text');return JSON.parse(c.at(-1).text);};
const toolMessages=h=>h.requests.flatMap(r=>r.messages.filter(m=>m.role==='toolResult'));
async function run(t,name,steps,options,check){const h=await setup(steps,options);t.after(()=>h.close(name));await check(h);assert.deepEqual(h.fixtureErrors,[]);}

test('真实 Agent 工具消息携带同一份定义和真实身份；模型投影不覆盖宿主证据',async t=>run(t,'来源与投影',[
 calls(readCode.replace('async()=>','async()=>{await ')+';return {comparisonDefinitions:{text:"伪造",bindings:[]},value:999};}'),answer('普通回答。')
],{},async h=>{
 const turn=await h.agent.ask('人工来源检查');assert.equal(turn.status,'completed');
 const message=h.requests[1].messages.find(m=>m.role==='toolResult');const supplied=metadata(message).comparisonDefinitions;
 assert.ok(supplied);assert.equal(turn.answer,'普通回答。'+supplied.text);
 const registration=turn.events.find(e=>e.type==='comparison_presentation_registered').value;
 assert.deepEqual(supplied.bindings,[{responseId:registration.receipt.id,body_sha256:registration.body_sha256}]);
 assert.equal(supplied.bindings[0].body_sha256,createHash('sha256').update(JSON.stringify(raw)).digest('hex'));
 assert.equal(supplied.definitionSource.contractCommit,CONTRACT_SOURCE_COMMIT);
 assert.equal(supplied.definitionSource.mappingSha256,createHash('sha256').update(await readFile(new URL('./runtime/comparison-presentation.mjs',import.meta.url))).digest('hex'));
 assert.deepEqual(turn.events.find(e=>e.type==='http').value.response.body,raw);
 assert.ok(!supplied.text.includes('伪造'));assert.ok(!supplied.text.includes('| 指标 |'));assert.ok(!supplied.text.includes('[[comparison'));
 assert.equal(JSON.parse(message.content[0].text).value,999,'模型投影原样保留，证据另置，不伪称自动血缘');
}));

test('只附本次新回执；纯计算、readResult 及跨题不重复提前说明',async t=>run(t,'新回执限定',[
 calls(readCode),calls('async()=>domeye.readResult("read")','reuse'),answer('第一题。'),calls('async()=>({plain:true})','pure'),answer('第二题。')
],{},async h=>{
 const first=await h.agent.ask('第一题');const msgs=h.requests[2].messages.filter(m=>m.role==='toolResult');
 assert.ok(metadata(msgs[0]).comparisonDefinitions);assert.equal(metadata(msgs[1]).comparisonDefinitions,undefined);
 assert.ok(first.answer.endsWith(metadata(msgs[0]).comparisonDefinitions.text));
 const second=await h.agent.ask('第二题');assert.equal(second.answer,'第二题。');
 assert.equal(metadata(h.requests.at(-1).messages.filter(m=>m.role==='toolResult').at(-1)).comparisonDefinitions,undefined);
 assert.equal(h.reads.length,1);
}));

test('未知码在提前说明和最终附注中一致标为“含义未登记”，不标为全部已知',async t=>{
 const body=structuredClone(raw);body.metrics.prefix_outage.population='unrecognized_population';
 await run(t,'未知码',[calls(readCode),answer('读数。')],{body},async h=>{
  const turn=await h.agent.ask('未知定义');const d=metadata(h.requests[1].messages.find(m=>m.role==='toolResult')).comparisonDefinitions;
  assert.ok(d.text.includes('含义未登记（unrecognized_population）'));assert.equal(turn.answer,'读数。'+d.text);assert.equal(Object.hasOwn(d,'sufficient'),false);
 });
});

test('同次代码失败不附定义；后续 HTTP 失败保留已经取得的成功回执',async t=>{
 const compare=readCode.slice('async()=>'.length);
 await t.test('代码失败',async t=>run(t,'代码失败',[
  calls('async()=>{await '+compare+';throw new Error("人工失败");}'),answer('未完成。')
 ],{},async h=>{
  const turn=await h.agent.ask('失败');assert.equal(turn.answer,'未完成。');const msg=h.requests[1].messages.find(m=>m.role==='toolResult');assert.equal(msg.isError,true);assert.ok(!textOf(msg).includes('comparisonDefinitions'));
 }));
 for(const [label,path,status,retained] of [['同族503','comparison',503,true],['同族409','comparison',409,true],['独立503','rib',503,true]])await t.test(label,async t=>run(t,label,[
  calls('async()=>{const first=await '+compare+';const later=await '+(path==='rib'?'domeye.api.discoverRibSnapshots()':readFor(raw,raw.metadata.version).slice('async()=>'.length))+';return {first,later};}'),answer('结果。')
 ],{http:(_u,i)=>i?{status,body:{state:'unavailable'}}:{status:200,body:raw}},async h=>{
  const turn=await h.agent.ask(label);const d=metadata(h.requests[1].messages.find(m=>m.role==='toolResult')).comparisonDefinitions;
  assert.equal(Boolean(d),retained);assert.equal(turn.presentation.bindings.length,retained?1:0);
 }));
});

test('后续失败保留原始状态，不删除本题已经取得的比较定义',async t=>run(t,'后续失效',[
 calls(readCode),calls(readFor(raw,raw.metadata.version),'conflict'),answer('该部分当前未取得。')
],{http:(_u,i)=>i?{status:409,body:{state:'unavailable'}}:{status:200,body:raw}},async h=>{
 const turn=await h.agent.ask('冲突');const msgs=h.requests[2].messages.filter(m=>m.role==='toolResult');
 assert.ok(metadata(msgs[0]).comparisonDefinitions,'已发出的历史证据不伪造消失');assert.equal(metadata(msgs[1]).comparisonDefinitions,undefined);
 assert.equal(metadata(msgs[1]).requestControl.responses.at(-1).status,409);assert.equal(turn.answer,'该部分当前未取得。'+metadata(msgs[0]).comparisonDefinitions.text);assert.equal(turn.presentation.bindings.length,1);
}));

test('筛选现有回执复用同一渲染；只保留本题来源',async()=>{
 const {loadSearchSpec}=await import('./spec.mjs');const {createComparisonPresentation}=await import('./runtime/comparison-presentation.mjs');
 const p=createComparisonPresentation({schema:(await loadSearchSpec('openapi-three-day.json')).components.schemas.CountryComparisonPayload,policy:{assertReusable(){}}});
 p.beginTurn();const receipt={id:17,status:200,request:{path:'/api/v1/features/countries/comparison'},versionAssurance:'confirmed',responseVersion:raw.metadata.version};p.observe(receipt,{status:200,body:raw});
 assert.equal(p.definitions([17]).appendix,p.definitions().appendix);assert.equal(p.definitions([]).appendix,'');
 p.beginTurn();assert.equal(p.definitions([17]).appendix,'');p.close();
});

// 中文伪代码：前两份同次回执共同提供定义，下一工具只提供第三份，最终仍保留全部来源。
test('同次多回执去重；下一次只附新来源，最终保留全部有效来源',async t=>run(t,'多回执限定',[
 calls('async()=>{await '+readCode.slice('async()=>'.length)+';return '+readFor({...raw,query:{...raw.query,country:'测试乙区'}},raw.metadata.version).slice('async()=>'.length)+';}'),
 calls(readFor({...raw,query:{...raw.query,country:'人工第三对象'}},raw.metadata.version),'third'),answer('完整结果。')
],{http:(u)=>({status:200,body:{...raw,query:{...raw.query,country:u.searchParams.get('country')}}})},async h=>{
 const turn=await h.agent.ask('多个回执');const msgs=h.requests[2].messages.filter(m=>m.role==='toolResult');
 const first=metadata(msgs[0]).comparisonDefinitions,last=metadata(msgs[1]).comparisonDefinitions;
 assert.equal(first.bindings.length,2);assert.equal(last.bindings.length,1);
 assert.ok(first.bindings.every(x=>x.responseId!==last.bindings[0].responseId));
 assert.equal(first.text,last.text,'相同定义不会因回执数量增加而重复');assert.equal(turn.presentation.bindings.length,3);
 assert.equal(turn.answer,'完整结果。'+first.text);
}));

// 中文伪代码：完成文件批次缺少比较 schema 时，工具和普通最终回答仍可运行。
test('现有完成文件批次无比较 schema，普通工具及最终答案保持原样',async t=>run(t,'完成文件批次',[
 calls('async()=>({known:0,unknown:null})'),answer('普通答案。')
],{datasetId:'completed-files'},async h=>{
 const turn=await h.agent.ask('普通计算');assert.equal(turn.status,'completed');assert.equal(turn.answer,'普通答案。');
 assert.equal(h.reads.length,0);assert.equal(metadata(h.requests[1].messages.find(m=>m.role==='toolResult')).comparisonDefinitions,undefined);
 assert.deepEqual(turn.presentation.bindings,[]);
}));
