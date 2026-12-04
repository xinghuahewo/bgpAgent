import {test,mock} from 'node:test';
import assert from 'node:assert/strict';

test('后台预热不阻塞会话和其他工具；关闭会话仍释放检索器',async()=>{
  let warmed=false,closed=false;
  const docs=Object.assign(async()=>({results:[]}),{
    warmup:()=>{warmed=true;return new Promise(()=>{});},
    close:async()=>{closed=true;}
  });
  const docsMock=mock.module(new URL('./docs.mjs',import.meta.url).href,{namedExports:{createDocs:async()=>docs}});
  let registered;
  try{
    const {createTools}=await import('./tools.mjs?background-warmup');
    registered=await createTools({apiBaseUrl:'http://127.0.0.1:1'});
    assert.equal(warmed,true);
    const search=registered.tools.find(tool=>tool.name==='search');
    assert.equal((await search.execute('during-warmup',{selections:[{operationId:'getCoreOverview'}]})).details[0].operationId,'getCoreOverview');
    await registered.close();assert.equal(closed,true);
  }finally{await registered?.close();docsMock.restore();}
});

test('同题文档原文只传一次；来源变化、新问题与原始证据不被去重',async()=>{
  let source='domeye@synthetic-v1:rules.md:L1-L2',body='定义\n适用条件';
  const records=[];
  const docsMock=mock.module(new URL('./docs.mjs',import.meta.url).href,{namedExports:{
    createDocs:async()=>async()=>({results:[{title:'人工规则',source,text:body}]})
  }});
  let registered;
  try{
    const {createTools}=await import('./tools.mjs?docs-context');
    registered=await createTools({apiBaseUrl:'http://127.0.0.1:1',onEvidence:(type,value)=>records.push({type,value})});
    const docs=registered.tools.find(t=>t.name==='docs');registered.beginTurn();
    const first=await docs.execute('first',{query:'定义'});
    const repeated=await docs.execute('second',{query:'适用条件'});
    const firstView=JSON.parse(first.content[0].text),view=JSON.parse(repeated.content[0].text);
    assert.equal(firstView.results[0].text,body);
    assert.equal(view.results[0].text,undefined,'重复原文仍占模型上下文');
    assert.deepEqual(view.results[0].textReference,{toolCallId:'first',source});
    assert.equal(repeated.details.results[0].text,body);
    assert.equal(records.find(r=>r.value.id==='second').value.value.results[0].text,body);
    body='定义\n已变化的适用条件';
    assert.equal(JSON.parse((await docs.execute('changed',{query:'定义'})).content[0].text).results[0].text,body);
    source='domeye@synthetic-v2:rules.md:L1-L2';
    assert.equal(JSON.parse((await docs.execute('revision',{query:'定义'})).content[0].text).results[0].text,body);
    registered.beginTurn();
    assert.equal(JSON.parse((await docs.execute('new-turn',{query:'定义'})).content[0].text).results[0].text,body);
  }finally{await registered?.close();docsMock.restore();}
});

test('search 只提供接口合同；已有读取和失败不再增加模型版本管理上下文',async()=>{
  const docsMock=mock.module(new URL('./docs.mjs',import.meta.url).href,{namedExports:{createDocs:async()=>async()=>({results:[]})}});
  let registered;
  try {
    const {createTools}=await import('./tools.mjs?fixed-context');
    registered=await createTools({apiBaseUrl:'http://127.0.0.1:1'});
    registered.beginTurn();
    const search=registered.tools.find(t=>t.name==='search');
    const result=await search.execute('schema',{selections:[{operationId:'getCoreOverviewRecord'}]});
    assert.equal(result.content.length,1);
    assert.doesNotMatch(JSON.stringify(result),/requiredVersions|recoveryStopped|pendingReplay/);
    const execute=registered.tools.find(t=>t.name==='execute');
    assert.doesNotMatch(execute.description,/requiredVersions|recoveryStopped|version_required|整题重新/);
    assert.match(execute.description,/接口要求的 version、ref/);
  } finally {await registered?.close();docsMock.restore();}
});

test('选定接口的 search 同次返回参数和完整小合同；大合同明确返回结构目录',async()=>{
  const docsMock=mock.module(new URL('./docs.mjs',import.meta.url).href,{namedExports:{createDocs:async()=>async()=>({results:[]})}});
  let registered;
  try{
    const {createTools}=await import('./tools.mjs?combined-contract');
    registered=await createTools({apiBaseUrl:'http://127.0.0.1:1'});
    const search=registered.tools.find(t=>t.name==='search');
    const run=operationId=>search.execute('contract',{selections:[{operationId}]});
    const selected=(await run('queryEventStatistics')).details[0];
    assert.ok(selected.parameters.some(p=>p.name==='version'));
    assert.equal(selected.responseState,'complete');assert.ok(selected.responseContract);
    const wide=(await search.execute('wide',{selections:[{operationId:'getAsWorkbenchOverview',schemaPath:[]}]})).details[0];
    assert.equal(wide.responseContract,undefined);assert.equal(wide.responseState,'outline');
    assert.ok(wide.responseStructure.fields.some(field=>field.name==='selected_asn'));
  }finally{await registered?.close();docsMock.restore();}
});
