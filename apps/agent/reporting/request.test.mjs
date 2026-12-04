import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {reportRequest} from './request.mjs';
import {createReportBridge} from './chat-tool.mjs';

// 中文伪代码：模型故意提供不同范围和对象，验证宿主仍按用户确认的设置执行。
test('显式报告设置拒绝旧字段类型错误、重复网络、不完整窗口和修订范围覆盖',()=>{
  assert.equal(reportRequest(undefined),null);
  for(const request of [{action:'create',maxCostCny:'2'},{action:'create',maxCostCny:2,asns:['1','1']},{action:'create',maxCostCny:2,mode:'windows'},{action:'revise',maxCostCny:2,reportId:randomUUID(),mode:'full'},{action:'revise',maxCostCny:2,reportId:'other'}])assert.throws(()=>reportRequest(request),/报告设置无效/);
  const input={action:'create',maxCostCny:.5,mode:'full',asns:[]};assert.deepEqual(reportRequest(input),{action:'create',mode:'full',asns:[]});
});

test('工具创建强制使用确认的范围和网络，丢弃旧金额字段，普通聊天须先确认',async()=>{
  let current={id:randomUUID(),question:'生成报告',sources:[],reportRequest:{action:'create',maxCostCny:.5,mode:'full',asns:['43754']}};
  const calls=[];const service={create:async(task,options)=>{calls.push({task,options});return {id:randomUUID(),state:'queued',title:'夹具报告'};}};
  const bridge=createReportBridge({service,current:()=>current,turns:()=>[current],sessionId:()=> 'session',cite(){}});
  await bridge.tool.execute('call',{action:'create',instructions:'本轮要求',maxCostCny:3,mode:'windows',asns:['65001'],reference:{start:'wrong'},comparison:{end:'wrong'}});
  assert.deepEqual(calls[0].task,{mode:'full',asns:['43754'],instructions:'本轮要求'});assert.equal(calls[0].options.conversation.turnId,current.id);
  await assert.rejects(bridge.tool.execute('call',{action:'revise',reportId:randomUUID(),instructions:'替换'}),/页面确认/);
  current={id:randomUUID(),question:'自然语言生成',sources:[]};
  const result=await bridge.tool.execute('call',{action:'create',instructions:'保持原入口',maxCostCny:1});
  assert.equal(JSON.parse(result.content[0].text).state,'confirmation_required');assert.equal(calls.length,1);
});

test('修订目标必须匹配所选且属于本会话，新稿记录不覆盖原稿',async()=>{
  const id=randomUUID(),next=randomUUID(),history={id:'old-turn',reports:[{id,title:'原稿',state:'awaiting_review'}]},current={id:'new-turn',sources:[],reportRequest:{action:'revise',reportId:id,maxCostCny:.7}};
  const revised=[];const service={get:async()=>({id,title:'原稿'}),revise:async(reportId,request)=>{revised.push({reportId,request});return {id:next,title:'修订稿',parentReportId:id,state:'queued'};}};
  const bridge=createReportBridge({service,current:()=>current,turns:()=>[history,current],sessionId:()=> 'session',cite(){}});
  await assert.rejects(bridge.tool.execute('call',{action:'revise',reportId:randomUUID(),instructions:'改变目标'}),/选中的报告/);
  await bridge.tool.execute('call',{action:'revise',reportId:id,instructions:'修改图注',maxCostCny:3});
  assert.equal(revised[0].request.maxCostCny,undefined);assert.equal(history.reports[0].id,id);assert.equal(current.reports[0].parentReportId,id);assert.equal(current.reports[0].id,next);
});
