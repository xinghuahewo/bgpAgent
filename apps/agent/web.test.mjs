import {citationMarkers} from './web/citation-format.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';

const source=await readFile(new URL('./web/app.js',import.meta.url),'utf8');
const tick=()=>new Promise(done=>setImmediate(done));
const response=(value,ok=true)=>({ok,json:async()=>JSON.parse(JSON.stringify(value))});
const pro={id:'deepseek-v4-pro',label:'DeepSeek V4 Pro'},flash={id:'deepseek-flash',label:'DeepSeek V4.1 Flash'};

// 在真实页面脚本上操作事件；仅替换浏览器存储、DOM 和 HTTP，观察可见状态与发出的请求。
async function page({storage=new Map(),current={id:'a',busy:false,turns:[],model:pro},handle,mobile=false}={}){
  const nodes=new Map(),calls=[],copied=[],openedReports=[],windowEvents=new Map();
  const viewport={matches:mobile,addEventListener(name,fn){this.onchange=fn;}};
  const element=(tag='div')=>{
    let value='';
    const node={tag,value:'',children:[],dataset:{},listeners:{},scrollHeight:0,scrollTop:0,clientHeight:0,
      classList:{add(){},remove(){},toggle(){}},focus(){},showModal(){this.open=true;},close(){this.open=false;this.listeners.close?.();},setAttribute(name,v){this[name]=v;},removeAttribute(name){delete this[name];},
      addEventListener(name,fn){const previous=this.listeners[name];this.listeners[name]=previous?event=>{previous(event);return fn(event);}:fn;},requestSubmit(){this.submitted=this.listeners.submit({preventDefault(){}});},
      append(...items){for(const item of items){item.parent=this;this.children.push(item);}},
      replaceChildren(...items){value='';this.children=[];this.append(...items);},
      replaceWith(other){const index=this.parent.children.indexOf(this);this.parent.children[index]=other;other.parent=this.parent;},
      querySelectorAll(selector){const all=this.children.flatMap(child=>[child,...child.querySelectorAll(selector)]);return all.filter(child=>selector==='button'?child.tag==='button':selector==='[data-retry]'?child.dataset.retry:selector==='[aria-label="图文报告"]'?child['aria-label']==='图文报告':false);},
      querySelector(selector){if(selector==='span')return element('span');return this.children.find(child=>child.dataset.turnId&&selector.includes(child.dataset.turnId));},
      get textContent(){return value+this.children.map(child=>child.textContent).join('');},set textContent(text){value=text;this.children=[];}
    };return node;
  };
  const reportOptions={mode:'full'};
  const state={current,storage,calls,copied};
  const context={citationMarkers,URLSearchParams,location:{search:''},document:{getElementById(id){if(!nodes.has(id))nodes.set(id,element());return nodes.get(id);},createElement:element,createElementNS:(_namespace,tag)=>element(tag),
    createTextNode(value){const node=element('#text');node.textContent=value;return node;}},
    window:{matchMedia:()=>viewport,addEventListener:(name,handler)=>windowEvents.set(name,handler),domeyeReports:{open:id=>openedReports.push(id),close(){},request:()=>({...reportOptions}),settings:()=>({...reportOptions}),restoreSettings(value){reportOptions.mode=value?.mode??'full';},setComposer(){}}},
    navigator:{clipboard:{writeText:async value=>copied.push(value)}},setTimeout,clearTimeout,TextDecoder,performance,requestAnimationFrame:callback=>setImmediate(callback),
    localStorage:{getItem:key=>storage.get(key),setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)},
    fetch:async(path,options)=>{
      const body=options?.body?JSON.parse(options.body):undefined;calls.push({path,body});
      const result=await handle?.(path,body,state);if(result)return result;
      if(path==='/api/models')return response({defaultModel:pro.id,models:[pro,flash].map(model=>({...model,available:true}))});
      if(path==='/api/datasets')return response({datasets:[]});
      if(path.startsWith('/api/history'))return response({records:[]});
      if(path==='/api/skills')return response({sessionId:state.current.id,skills:[{name:'bgp-event-report',command:'/skill:bgp-event-report',label:'BGP 事件分析',description:'固定技能描述'}]});
      if(path==='/api/session/model')state.current={...state.current,model:body.modelId===flash.id?flash:pro};
      return response(state.current);
    }};
  runInNewContext(source.replace(/^import .*;\n/gm,'')+'\nglobalThis.check={selectSession,switchModel,syncCurrent,refreshHistory,submit,turnNode,openEdit,forkAndSend,pendingAttachments,current:()=>session};',context);
  await tick();windowEvents.get('domeye-report-change')({detail:{busy:false,ready:true,configured:true,id:null,label:''}});return {...state,nodes,check:context.check,state,openedReports,windowEvents,viewport,reportOptions};
}

test('Qwen 即使已配置也只显示静态文字，不参与网页模型选择',async()=>{
  const p=await page({current:{id:'a',busy:false,turns:[],model:flash},handle:async path=>path==='/api/models'
    ?response({defaultModel:flash.id,models:[flash,{id:'qwen3.8-27b',label:'Qwen3.8-27B'}].map(model=>({...model,available:true}))}):undefined});
  assert.deepEqual(p.nodes.get('model').children.map(node=>node.value),[flash.id]);
  const placeholder=p.nodes.get('qwen-placeholder');
  assert.equal(placeholder.hidden,false);assert.deepEqual(placeholder.listeners,{});
  const html=await readFile(new URL('./web/index.html',import.meta.url),'utf8');
  assert.match(html,/<span id="qwen-placeholder" class="model-placeholder">Qwen3\.8-27B<\/span>/);
  assert.equal(p.calls.some(call=>call.body),false);
  p.nodes.get('compose-report').listeners.click();assert.equal(placeholder.hidden,true);
});

test('示例问题只填入草稿，不发送请求，也不覆盖已有内容',async()=>{
  const p=await page(),q=p.nodes.get('question');
  p.nodes.get('starter-anomalies').listeners.click();
  assert.match(q.value,/高风险路由异常/);assert.equal(p.storage.get('domeye.query.draft.a'),q.value);
  assert.equal(p.calls.some(call=>call.body),false);
  const draft=q.value;p.nodes.get('starter-outages').listeners.click();assert.equal(q.value,draft);
  assert.match(p.nodes.get('notice').textContent,/未发送/);
  p.nodes.get('compose-report').listeners.click();assert.equal(q.value,draft);assert.equal(p.nodes.get('report-mode-bar').hidden,false);
  assert.equal(p.nodes.get('report-composer-settings').hidden,false);assert.equal(p.calls.some(call=>call.body),false);
  p.nodes.get('exit-report-mode').listeners.click();assert.equal(q.value,draft);assert.equal(p.nodes.get('report-composer-settings').hidden,true);
});

test('待确认报告只打开设置，保留用户原要求，发送后才携带确认',async()=>{
  const turn={id:'turn-confirm',question:'根据上文生成报告',answer:'请先确认报告设置。',status:'completed',reportConfirmation:{action:'create'}};
  const current={id:'a',busy:false,turns:[turn],model:pro};
  const p=await page({current,handle:async path=>path==='/api/chat'?response({error:'合成发送结束'},false):undefined});
  const view=p.check.turnNode(turn),button=view.article.querySelectorAll('button').find(node=>node.textContent==='确认报告设置');
  button.listeners.click();
  assert.equal(p.nodes.get('question').value,turn.question);
  assert.equal(p.nodes.get('report-mode-bar').hidden,false);assert.equal(p.nodes.get('report-settings').open,true);
  assert.equal(p.calls.some(call=>call.path==='/api/chat'),false);
  assert.equal(p.calls.some(call=>call.path==='/api/reports'&&call.body),false);
  await p.check.submit({preventDefault(){}});
  assert.deepEqual(p.calls.find(call=>call.path==='/api/chat').body.reportRequest,{action:'create',mode:'full'});
});

test('待确认修订绑定原报告，不覆盖草稿或忙碌会话，读取原稿仍可确认修订',async()=>{
  const turn={id:'turn-revise',question:'补充图注',answer:'待确认',status:'completed',reportConfirmation:{action:'revise',reportId:'job-original'}};
  const p=await page({current:{id:'a',busy:false,turns:[{reports:[{id:'job-original',title:'首份观测报告'}]},turn],model:pro}});
  const button=p.check.turnNode(turn).article.querySelectorAll('button').find(node=>node.textContent==='确认修订设置');
  const q=p.nodes.get('question');q.value='尚未发送的另一个问题';button.listeners.click();
  assert.equal(q.value,'尚未发送的另一个问题');assert.match(p.nodes.get('notice').textContent,/未发送/);
  q.value='';p.check.current().busy=true;button.listeners.click();assert.equal(q.value,'');
  p.check.current().busy=false;button.listeners.click();
  assert.equal(q.value,turn.question);assert.equal(JSON.parse(p.storage.get('domeye.query.report-draft.a')).reportId,'job-original');
  assert.equal(p.nodes.get('report-context-label').textContent,'首份观测报告');
  assert.equal(p.calls.some(call=>call.path==='/api/chat'),false);
  const readFirst=p.check.turnNode({...turn,reports:[{id:'job-original',title:'原稿',state:'released'}]});
  assert.equal(readFirst.article.querySelectorAll('button').some(node=>node.textContent==='确认修订设置'),true);
  const completed=p.check.turnNode({...turn,reportConfirmation:null,reports:[{id:'job-new',title:'修订稿',state:'queued'}]});
  assert.equal(completed.article.querySelectorAll('button').some(node=>node.textContent==='确认修订设置'),false);
});

test('待确认报告保护其他附件草稿，恢复原问题的附件后再确认发送',async()=>{
  const file={id:'original-file',name:'原问题依据.txt'},other={id:'other-file',name:'其他草稿.txt'};
  const turn={id:'turn-file',question:'根据原附件生成报告',answer:'待确认',status:'completed',attachments:[file],reportConfirmation:{action:'create'}};
  const storage=new Map([['domeye.query.attachments.a',JSON.stringify([other])]]);
  const p=await page({storage,current:{id:'a',busy:false,turns:[turn],model:pro},handle:async path=>path==='/api/chat'?response({error:'合成发送结束'},false):undefined});
  const button=p.check.turnNode(turn).article.querySelectorAll('button').find(node=>node.textContent==='确认报告设置');
  button.listeners.click();assert.equal(p.nodes.get('question').value,'');assert.match(p.nodes.get('notice').textContent,/其他附件/);
  assert.equal(p.check.pendingAttachments()[0].id,other.id);
  p.nodes.get('pending-attachments').querySelectorAll('button')[0].listeners.click();
  button.listeners.click();assert.equal(p.check.pendingAttachments()[0].id,file.id);
  assert.equal(p.calls.some(call=>call.path==='/api/chat'),false);
  await p.check.submit({preventDefault(){}});
  const body=p.calls.find(call=>call.path==='/api/chat').body;assert.deepEqual(body.attachmentIds,[file.id]);assert.equal(body.question,turn.question);
});

test('手机默认关闭历史，展开后隔离背景，Escape 关闭且切换宽度恢复桌面偏好',async()=>{
  const p=await page({mobile:true}),toggle=p.nodes.get('history-toggle'),sidebar=p.nodes.get('history-sidebar');
  assert.equal(toggle['aria-expanded'],'false');assert.equal(sidebar.inert,true);
  toggle.listeners.click();assert.equal(toggle['aria-expanded'],'true');assert.equal(sidebar['aria-modal'],'true');
  assert.equal(p.nodes.get('chat-main').inert,true);assert.equal(p.nodes.get('platform-header').inert,true);
  p.windowEvents.get('keydown')({key:'Escape',preventDefault(){}});
  assert.equal(toggle['aria-expanded'],'false');assert.equal(p.nodes.get('chat-main').inert,false);
  p.viewport.matches=false;p.viewport.onchange();assert.equal(toggle['aria-expanded'],'true');
  toggle.listeners.click();assert.equal(toggle['aria-expanded'],'false');
  p.viewport.matches=true;p.viewport.onchange();p.viewport.matches=false;p.viewport.onchange();
  assert.equal(toggle['aria-expanded'],'false');
});

test('技能菜单不重复列出报告命令，按钮和斜杠进入同一模式，后台报告不锁普通聊天',async()=>{
  const p=await page({storage:new Map([['domeye.query.attachments.a',JSON.stringify([{id:'file-a',name:'依据.txt'}])]])}),q=p.nodes.get('question');
  q.value='还没发出的问答';q.listeners.input();p.nodes.get('skills-toggle').listeners.click();
  const menu=p.nodes.get('command-menu');assert.doesNotMatch(menu.textContent,/下载|\/report|\/help|\/new/);assert.match(menu.textContent,/BGP 事件分析/);
  p.nodes.get('compose-report').listeners.click();assert.equal(q.value,'还没发出的问答');assert.equal(p.check.pendingAttachments()[0].id,'file-a');assert.equal(p.calls.some(call=>call.body),false);
  p.windowEvents.get('domeye-report-change')({detail:{ready:true,configured:true,busy:true,id:'job-a',label:'合成报告 · 生成中'}});
  assert.equal(q.disabled,false);assert.equal(p.nodes.get('send').disabled,true);
  p.nodes.get('exit-report-mode').listeners.click();assert.equal(p.nodes.get('send').disabled,false);assert.equal(q.value,'还没发出的问答');
  p.nodes.get('open-report-task').listeners.click();assert.equal(p.openedReports.at(-1),'job-a');
  q.value='/report 当前话题';q.listeners.input();assert.equal(q.value,'当前话题');assert.equal(p.nodes.get('report-mode-bar').hidden,false);
  assert.equal(p.calls.some(call=>call.path==='/api/chat'),false);
});

test('恢复的报告卡片更新状态、预览和继续讨论，原问题仍保留',async()=>{
  const report={id:'job-1',title:'合成图文报告',state:'running'},turn={id:'turn-1',question:'生成报告',answer:'任务已开始。',status:'completed',reports:[report]};
  const p=await page({current:{id:'a',busy:false,turns:[turn],model:pro},handle:async path=>path==='/api/reports/job-1'?response({...report,state:'awaiting_review',previewUrl:'/api/reports/job-1/assets/report.html',summary:'原文及图件已提交。'}):undefined});
  await new Promise(done=>setTimeout(done,20));
  const article=p.nodes.get('messages').children[0],card=article.querySelectorAll('[aria-label="图文报告"]')[0];
  assert.match(card.textContent,/已生成 · 待审阅/);assert.match(article.textContent,/生成报告/);
  const buttons=card.querySelectorAll('button');buttons.find(node=>node.textContent==='预览图文报告').listeners.click();assert.equal(p.openedReports.at(-1),'job-1');
  p.windowEvents.get('domeye-report-change')({detail:{busy:false,id:'job-1',label:'合成图文报告 · 待审阅'}});
  assert.equal(p.nodes.get('report-task').hidden,true);
  p.windowEvents.get('domeye-report-change')({detail:{busy:true,id:'other-job',label:'另一会话的报告 · 生成中'}});
  assert.equal(p.nodes.get('report-task').hidden,false);
  buttons.find(node=>node.textContent==='修改报告').listeners.click();assert.equal(p.nodes.get('question').value,'');assert.equal(p.nodes.get('report-mode-label').textContent,'修改这份报告');assert.equal(JSON.parse(p.storage.get('domeye.query.report-draft.a')).reportId,'job-1');
});

test('页面草稿按会话恢复，技能选择保留问题，未知命令与帮助不请求模型',async()=>{
  const p=await page(),q=p.nodes.get('question');
  q.value='尚未发送的 RRC25 问题';q.listeners.input();
  p.nodes.get('skills-toggle').listeners.click();
  q.listeners.keydown({key:'Tab',preventDefault(){}});
  assert.equal(q.value,'/skill:bgp-event-report 尚未发送的 RRC25 问题');
  assert.equal(p.nodes.get('command-menu').hidden,true);
  p.check.selectSession({id:'b',busy:false,turns:[],model:pro});assert.equal(q.value,'');
  q.value='另一个草稿';q.listeners.input();
  p.check.selectSession({...p.state.current});assert.equal(q.value,'/skill:bgp-event-report 尚未发送的 RRC25 问题');
  const reload=await page({storage:p.storage});assert.equal(reload.nodes.get('question').value,q.value);
  q.value='/unknown';await p.check.submit({preventDefault(){}});assert.equal(q.value,'/unknown');
  q.value='/help';await p.check.submit({preventDefault(){}});assert.equal(q.value,'');
  assert.match(p.nodes.get('notice').textContent,/模型切换从下一条/);assert.equal(p.calls.some(call=>call.path==='/api/chat'),false);
  q.value='/24 块是什么单位？';q.listeners.input();p.nodes.get('skills-toggle').listeners.click();
  q.listeners.keydown({key:'Tab',preventDefault(){}});assert.equal(q.value,'/skill:bgp-event-report /24 块是什么单位？');
});

test('编辑发送先创建分支，保留原草稿和附件；发送失败仍可在新分支重试',async()=>{
  const original={id:'a',busy:false,model:pro,turns:[{id:'turn-1',question:'原问题',answer:'原回答',status:'completed',attachments:[{id:'file-1',name:'笔记.md'}]}]};
  let failFork=true;
  const p=await page({current:original,handle:async(path,body,state)=>{
    if(path==='/api/session/a/fork'){
      if(failFork)return response({error:'原记录未完整确认'},false);
      state.current={id:'fork',busy:false,model:pro,turns:[],context:{branchFrom:{sessionId:'a',turnId:'turn-1',attachmentIds:['file-1']}}};return response(state.current);
    }
    if(path==='/api/chat')return response({error:'人工发送拒绝'},false);
  }});
  const q=p.nodes.get('question');q.value='原会话未发送的草稿';q.listeners.input();
  p.check.openEdit(original.turns[0],'a');p.nodes.get('edit-question').value='修改后的问题';
  await p.check.forkAndSend({preventDefault(){}});assert.equal(p.check.current().id,'a');assert.equal(q.value,'原会话未发送的草稿');assert.match(p.nodes.get('edit-error').textContent,/未完整确认/);assert.equal(p.nodes.get('edit-dialog').open,true);
  failFork=false;await p.check.forkAndSend({preventDefault(){}});
  assert.equal(p.check.current().id,'fork');assert.equal(q.value,'修改后的问题');assert.equal(p.nodes.get('edit-dialog').open,false);
  assert.deepEqual(p.calls.find(call=>call.path==='/api/chat').body,{sessionId:'fork',question:'修改后的问题',attachmentIds:['file-1']});
  assert.equal(p.check.pendingAttachments()[0].name,'笔记.md');assert.equal(original.turns[0].answer,'原回答');
  p.check.selectSession(original);assert.equal(q.value,'原会话未发送的草稿');
});

test('引用只为已保存来源建立链接，打开原文按文字显示并保留错误提示',async()=>{
  const id='S0123456789abcdef';
  const p=await page({handle:async path=>path.includes('/sources/')?response({title:'资料 <script>',locator:'第 2 页 · 第 1–3 行',version:'v1',retrievedAt:'2026-10-09T00:00:00Z',text:'<script>alert(1)</script>\nUnknown',truncated:false}):undefined});
  const turn=p.check.turnNode({id:'turn-1',question:'问题',answer:`事实 [来源:${id}] 无效 [来源:S0000000000000000]`,status:'completed',sources:[{id,title:'资料',locator:'第 2 页'}]});
  const buttons=turn.article.querySelectorAll('button');assert.equal(buttons.filter(button=>button.className==='citation').length,1);
  await buttons.find(button=>button.className==='citation').listeners.click();await tick();
  assert.equal(p.nodes.get('source-dialog').open,true);assert.match(p.nodes.get('source-text').textContent,/<script>alert\(1\)<\/script>/);
  assert.match(p.nodes.get('source-meta').textContent,/第 2 页/);assert.ok(p.calls.some(call=>call.path==='/api/history/a/turns/turn-1/sources/'+id));
});

test('来源缺失的定位与版本在页面显示为“未知”，原文正文照录',async()=>{
  const id='S0123456789abcdef';
  const p=await page({handle:async path=>path.includes('/sources/')?response({title:'资料',locator:'Unknown',version:'Unknown',retrievedAt:'2026-10-09T00:00:00Z',text:'原文含 Unknown',truncated:false}):undefined});
  const turn=p.check.turnNode({id:'turn-1',question:'问题',answer:`事实 [来源:${id}]`,status:'completed',sources:[{id,title:'资料',locator:'Unknown'}]});
  const citation=turn.article.querySelectorAll('button').find(button=>button.className==='citation');
  assert.equal(citation.title,'资料 · 未知');
  await citation.listeners.click();await tick();
  assert.equal(p.nodes.get('source-meta').textContent.split(' · ').slice(0,2).join(' · '),'未知 · 来源版本：未知');
  assert.match(p.nodes.get('source-text').textContent,/原文含 Unknown/);
});

test('页面与服务端使用同一引用协议，代码示例不生成链接，强调正文仍可引用',async()=>{
  const id='S0123456789abcdef',ref=`[来源:${id}]`;
  const p=await page();
  const answer=`queryResourceStatistics 与 [sourceStatistics](#api)。\n\n正文 ${ref}，**强调 ${ref}**。\n\n代码 \`${ref}\`。\n\n\`\`\`text\n${ref}\n\`\`\``;
  const turn=p.check.turnNode({id:'protocol-turn',question:'引用说明',answer,status:'completed',sources:[{id,title:'已读取资料',locator:'固定原文'}]});
  const expected=citationMarkers(answer).filter(marker=>marker.canonical);
  assert.equal(expected.length,2);
  assert.equal(turn.article.querySelectorAll('button').filter(button=>button.className==='citation').length,expected.length);
  assert.match(turn.answer.textContent,/queryResourceStatistics/);
  assert.equal(turn.answer.textContent.split(ref).length-1,2,'代码中的两个示例保持原文');
});

test('模型切换保留草稿并拒绝迟到状态覆盖，失败恢复原选择',async()=>{
  let hold=false,release,entered,reject=false;
  const ready=new Promise(done=>entered=done),gate=new Promise(done=>release=done);
  const p=await page({handle:async(path,body,state)=>{
    if(path==='/api/session'&&hold){const old=state.current;entered();await gate;return response(old);}
    if(path==='/api/session/model'&&reject)return response({error:'切换未完成'},false);
  }});
  const q=p.nodes.get('question'),select=p.nodes.get('model');q.value='切换前的草稿';q.listeners.input();
  hold=true;const stale=p.check.syncCurrent();await ready;
  select.value=flash.id;await p.check.switchModel();assert.equal(q.value,'切换前的草稿');assert.equal(p.check.current().id,'a');
  release();await stale;hold=false;assert.equal(select.value,flash.id);assert.equal(p.check.current().model.id,flash.id);
  reject=true;select.value=pro.id;await p.check.switchModel();assert.equal(select.value,flash.id);assert.equal(q.value,'切换前的草稿');
  assert.match(p.nodes.get('notice').textContent,/切换未完成/);
});

test('浏览器禁止本地存储时，切换模型仍保留页面内草稿',async()=>{
  const storage={get(){throw new Error('存储不可用');},set(){throw new Error('存储不可用');},delete(){throw new Error('存储不可用');}};
  const p=await page({storage}),q=p.nodes.get('question');q.value='页面内草稿';q.listeners.input();
  p.nodes.get('model').value=flash.id;await p.check.switchModel();assert.equal(q.value,'页面内草稿');
  p.check.selectSession({id:'b',busy:false,turns:[],model:pro});q.value='乙';q.listeners.input();
  p.check.selectSession({...p.state.current});assert.equal(q.value,'页面内草稿');
});

test('比较指标口径默认折叠在正文之后，复制回答仍保留完整原文',async()=>{
  const p=await page();
  const full='通告多了 **90 条**。\n\n**本轮比较指标口径**\n\n- 通告：已接受的通告路由元素；整窗合计。\n\n活动只纳入完整文件区间。';
  const turn=p.check.turnNode({question:'问题',answer:full,status:'completed'});
  const definitions=turn.answer.children.find(child=>child.tag==='details');
  assert.equal(definitions.className,'answer-definitions');assert.ok(!definitions.open);
  assert.equal(definitions.children[0].tag,'summary');assert.equal(definitions.children[0].textContent,'本轮比较指标口径');
  assert.match(definitions.textContent,/已接受的通告路由元素/);assert.match(definitions.textContent,/活动只纳入完整文件区间/);
  const main=turn.answer.children.filter(child=>child!==definitions).map(child=>child.textContent).join('');
  assert.equal(main,'通告多了 90 条。');assert.equal(turn.answer.children.at(-1),definitions);
  const plain=p.check.turnNode({question:'问题',answer:'没有口径附录的回答',status:'completed'});
  assert.ok(!plain.answer.children.some(child=>child.tag==='details'));
  await turn.article.querySelectorAll('button').find(button=>button.textContent==='复制回答').listeners.click();
  assert.deepEqual(p.copied,[full]);
});

test('请求被拒时保留草稿；复制回答准确，失败重发保护已有草稿',async()=>{
  const p=await page({handle:async path=>path==='/api/chat'?response({error:'人工拒绝'},false):undefined});
  const q=p.nodes.get('question');q.value='不能丢掉的问题';await p.check.submit({preventDefault(){}});
  assert.equal(q.value,'不能丢掉的问题');assert.equal(p.storage.get('domeye.query.draft.a'),q.value);
  const completed=p.check.turnNode({question:'问题',answer:'保留 **原始 Markdown**',status:'completed'});
  const copy=completed.article.querySelectorAll('button')[0];await copy.listeners.click();
  assert.deepEqual(p.copied,['保留 **原始 Markdown**']);assert.equal(copy.textContent,'已复制');
  const failed=p.check.turnNode({question:'上次失败的问题',answer:'',status:'failed'}),retry=failed.article.querySelectorAll('button')[0];
  const before=p.calls.filter(call=>call.path==='/api/chat').length;retry.listeners.click();
  assert.equal(q.value,'不能丢掉的问题');assert.equal(p.calls.filter(call=>call.path==='/api/chat').length,before);
  q.value='';retry.listeners.click();await p.nodes.get('composer').submitted;
  assert.equal(p.calls.filter(call=>call.path==='/api/chat').at(-1).body.question,'上次失败的问题');
});

test('失败重发恢复原附件，不覆盖其他待发送文件，拒绝后刷新仍能继续',async()=>{
  const attachment={id:'original-file',name:'原始依据.md'},storage=new Map([['domeye.query.attachments.a',JSON.stringify([{id:'other-file',name:'其他草稿.md'}])]]);
  const p=await page({storage,handle:async path=>path==='/api/chat'?response({error:'人工拒绝'},false):undefined});
  const failed=p.check.turnNode({id:'failed-turn',question:'基于附件回答',answer:'',status:'failed',attachments:[attachment]});
  const retry=failed.article.querySelectorAll('button').find(button=>button.dataset.retry);
  retry.listeners.click();assert.equal(p.calls.some(call=>call.path==='/api/chat'),false);assert.match(p.nodes.get('notice').textContent,/还有其他附件/);
  storage.delete('domeye.query.attachments.a');retry.listeners.click();await p.nodes.get('composer').submitted;
  assert.deepEqual(p.calls.find(call=>call.path==='/api/chat').body,{sessionId:'a',question:'基于附件回答',attachmentIds:['original-file']});
  const reload=await page({storage});assert.equal(reload.nodes.get('question').value,'基于附件回答');assert.equal(reload.check.pendingAttachments()[0].id,attachment.id);
});


test('报告要求与范围随会话恢复，发送失败保留模式、文字、附件和设置',async()=>{
  const storage=new Map([['domeye.query.attachments.a',JSON.stringify([{id:'file-a',name:'依据.txt'}])]]);
  const p=await page({storage,handle:path=>path==='/api/chat'?response({error:'合成拒绝'},false):undefined}),q=p.nodes.get('question');
  q.value='比较两个窗口';q.listeners.input();p.nodes.get('compose-report').listeners.click();
  p.windowEvents.get('domeye-report-settings')({detail:{mode:'windows'}});p.reportOptions.mode='windows';
  p.check.selectSession({id:'b',busy:false,turns:[],model:pro});assert.equal(q.value,'');
  p.check.selectSession({...p.state.current});
  const reload=await page({storage});assert.equal(reload.nodes.get('report-mode-bar').hidden,false);assert.equal(reload.nodes.get('question').value,'比较两个窗口');assert.equal(reload.reportOptions.mode,'windows');
  await p.check.submit({preventDefault(){}});
  const sent=p.calls.find(call=>call.path==='/api/chat').body;assert.equal(sent.question,'比较两个窗口');assert.deepEqual(sent.reportRequest,{action:'create',mode:'windows'});
  assert.deepEqual(sent.attachmentIds,['file-a']);assert.equal(q.value,'比较两个窗口');assert.equal(p.nodes.get('report-mode-label').textContent,'图文报告');assert.equal(p.reportOptions.mode,'windows');
  assert.equal(p.calls.some(call=>call.path==='/api/reports'&&call.body),false);
});

test('报告提交期间不允许重复发送，成功后回到普通问答并清除本会话报告草稿',async()=>{
  let release;const gate=new Promise(resolve=>release=resolve);let posts=0;
  const turn={id:'t',question:'报告要求',answer:'已创建任务',status:'completed',reports:[{id:'j',title:'合成报告',state:'awaiting_review'}]};
  const p=await page({handle:async(path,body,state)=>{if(path==='/api/chat'){posts++;await gate;state.current.turns=[turn];state.current.busy=false;let sent=false;return {ok:true,body:{getReader:()=>({read:async()=>sent?{done:true}:(sent=true,{done:false,value:new TextEncoder().encode(JSON.stringify({type:'done',turn})+'\n')}),cancel:async()=>{},releaseLock(){}})}};}}});
  const q=p.nodes.get('question');q.value='报告要求';q.listeners.input();p.nodes.get('compose-report').listeners.click();
  const pending=p.check.submit({preventDefault(){}});await tick();await p.check.submit({preventDefault(){}});assert.equal(posts,1);
  release();await pending;assert.equal(p.nodes.get('report-mode-bar').hidden,true);assert.equal(p.storage.has('domeye.query.report-draft.a'),false);assert.equal(q.value,'');
});


test('模型先澄清范围时保留报告模式和范围，补充问题不会降回普通问答',async()=>{
  const turn={id:'clarify',question:'生成报告',answer:'请补充比较窗口。',status:'completed',reports:[]};
  const p=await page({handle:async(path,body,state)=>{if(path==='/api/chat'){state.current={...state.current,busy:false,turns:[turn]};let sent=false;return {ok:true,body:{getReader:()=>({read:async()=>sent?{done:true}:(sent=true,{done:false,value:new TextEncoder().encode(JSON.stringify({type:'done',turn})+'\n')}),cancel:async()=>{},releaseLock(){}})}};}}});
  const q=p.nodes.get('question');q.value='生成报告';q.listeners.input();p.nodes.get('compose-report').listeners.click();p.reportOptions.mode='windows';
  await p.check.submit({preventDefault(){}});assert.equal(p.nodes.get('report-mode-bar').hidden,false);assert.equal(p.reportOptions.mode,'windows');assert.equal(q.value,'');
  assert.equal(JSON.parse(p.storage.get('domeye.query.report-draft.a')).settings.mode,'windows');
});

test('顶部新建对话沿用会话入口，忙碌时不创建，切换后保留原草稿',async()=>{
  const p=await page({handle:(path,body)=>path==='/api/session'&&body?response({id:'new-session',busy:false,turns:[],model:pro}):undefined});
  p.nodes.get('question').value='原会话的草稿';p.nodes.get('question').listeners.input();
  p.check.current().busy=true;
  await p.nodes.get('reader-new-session').listeners.click();
  assert.equal(p.calls.some(call=>call.path==='/api/session'&&call.body),false);
  p.check.current().busy=false;
  await p.nodes.get('new-session-top').listeners.click();
  assert.equal(p.calls.filter(call=>call.path==='/api/session'&&call.body).length,1);
  assert.equal(p.storage.get('domeye.query.draft.a'),'原会话的草稿');
  assert.equal(p.check.current().id,'new-session');assert.equal(p.nodes.get('question').value,'');
  assert.equal(p.nodes.get('session-title').textContent,'新建分析会话');
  assert.equal(p.calls.some(call=>call.path==='/api/chat'),false);
});
