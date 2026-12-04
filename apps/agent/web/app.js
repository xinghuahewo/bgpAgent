import {citationMarkers} from './citation-format.mjs';
'use strict';
const $ = id => document.getElementById(id);
// 顶部各入口返回同一主机的数据平台；仅设置地址，不介入会话和报告状态。
if (window.location) {
  for(const [id,path] of [['data-platform-link','/'],['platform-home','/'],['platform-events','/events'],['platform-ases','/knowledge'],['platform-account-link','/settings?tab=account'],['platform-settings-link','/settings']]){
    const platformUrl = new URL(path, window.location.href);
    platformUrl.port = '28471';
    $(id).href = platformUrl.href;
  }
}
const ui = Object.fromEntries(['model','session-dataset','new-session','refresh-history','current-session','history','session-title','connection','notice','reading-pane','empty','messages','read-only','back-current','composer','question','send','stop','composer-hint','skills-toggle','command-menu','history-search','attach','attachment-file','pending-attachments','edit-dialog','edit-form','edit-question','edit-attachments','edit-cancel','edit-send','edit-error','source-dialog','source-title','source-meta','source-text','source-close'].map(id => [id, $(id)]));
// 中文伪代码：桌面可收起会话栏；手机默认关闭抽屉，打开后约束焦点，关闭时归还焦点。
const historyMedia=window.matchMedia('(max-width: 760px)');
let historyOpen=false,desktopHistoryOpen=true;
function setHistoryOpen(open,focus=false){
  historyOpen=open;
  const modal=historyMedia.matches&&open,sidebar=$('history-sidebar');
  $('app-shell').classList.toggle('history-collapsed',!open);
  $('app-shell').classList.toggle('history-open',modal);
  $('history-toggle').setAttribute('aria-expanded',String(open));
  $('history-toggle').setAttribute('aria-label',open?'收起会话记录':'打开会话记录');
  $('history-backdrop').hidden=!modal;sidebar.inert=!open;
  $('chat-main').inert=modal;$('platform-header').inert=modal;
  if(modal){sidebar.setAttribute('role','dialog');sidebar.setAttribute('aria-modal','true');}
  else{sidebar.removeAttribute('role');sidebar.removeAttribute('aria-modal');}
  if(focus)(modal?$('history-close'):$('history-toggle')).focus();
}
function closeMobileHistory(){if(historyMedia.matches)setHistoryOpen(false);}
$('history-toggle').addEventListener('click',()=>{if($('report-dialog').open){window.domeyeReports?.close?.({focus:false});desktopHistoryOpen=true;setHistoryOpen(true,true);return;}if(!historyMedia.matches)desktopHistoryOpen=!historyOpen;setHistoryOpen(!historyOpen,true);});
for(const id of ['history-close','history-backdrop'])$(id).addEventListener('click',()=>setHistoryOpen(false,true));
historyMedia.addEventListener('change',()=>setHistoryOpen(historyMedia.matches?false:desktopHistoryOpen));
window.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&historyMedia.matches&&historyOpen){event.preventDefault();setHistoryOpen(false,true);}
});
$('history-sidebar').addEventListener('keydown',event=>{
  if(event.key!=='Tab'||!historyMedia.matches||!historyOpen)return;
  const items=[...$('history-sidebar').querySelectorAll('a[href],button:not(:disabled),input:not(:disabled)')].filter(node=>node.getClientRects().length);
  const first=items[0],last=items.at(-1);
  if(event.shiftKey&&document.activeElement===first){event.preventDefault();last?.focus();}
  else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first?.focus();}
});
setHistoryOpen(!historyMedia.matches);
let session = { id: null, busy: false, turns: [] }, readingId = null, streaming = false, switching = false, records = [], poll, syncVersion = 0;
const latencyByTurn=new Map();
const drafts=new Map();
const commandPrefix=/^\/(?:[a-z][^\s]*)?(?:\s+|$)/i;
let uploading=false,editing=null,sourceRequest=0;
const attachmentDrafts=new Map();
let skills=[],commandItems=[],commandIndex=0,menuForced=false,menuDismissed=false,historyVersion=0,searchTimer;
let workspaceReport={busy:false,id:null,label:'',ready:false,configured:false},reportDraft=null,readerJob=null,pendingReportMode=false;
const reportCards=new Map();let reportPoll,reportGeneration=0;
const reportLabels={queued:'正在准备数据',running:'正在生成',awaiting_review:'已生成 · 待审阅',revision_required:'待修正',released:'已审阅',failed:'生成未完成',cancelled:'已停止'};
// 报告卡片属于发起任务的轮次；异步刷新只更新卡片，不覆盖聊天、草稿或原报告。
function reportCard(reference,conversationId){
  const card=text('section','','conversation-report');card.setAttribute('aria-label','图文报告');
  const views=reportCards.get(reference.id)??[];views.push({card,reference,conversationId});reportCards.set(reference.id,views);
  paintReportCard(views.at(-1),reference);scheduleReportRefresh(0);return card;
}
function reportFollowup(view,action){
  if(readingId||view.conversationId!==session.id){notice('请先继续这份会话，再讨论或修改报告。');return;}
  if(session.busy||streaming||switching)return;
  if(ui.question.value.trim()){notice('输入框还有未发送的内容，请先发送或保存后再使用报告操作。');return;}
  if(action==='revise'){composeReport({action:'revise',reportId:view.reference.id,title:view.reference.title});return;}
  setReportDraft(null);
  ui.question.value=`请读取报告 ${view.reference.id} 的正文和 analysis_record.md，说明其主要结论及依据。`;
  saveDraft();closeCommands();controls();ui.question.focus();
}
function paintReportCard(view,job){
  const card=view.card;card.replaceChildren();card.dataset.reportId=job.id;
  const heading=text('div','','report-card-heading');heading.append(text('span','图文报告','report-card-kind'),text('span',reportLabels[job.state]??'状态待核对','report-card-state'));
  card.append(heading,text('h3',job.title||view.reference.title),text('p',job.summary||'任务已保存，可以继续聊天。','report-card-summary'));
  if(job.parentReportId)card.append(text('p','修订稿 · 原报告已保留','report-card-meta'));
  if(job.dataVersion)card.append(text('p','数据版本：'+job.dataVersion,'report-card-meta'));
  const actions=text('div','','report-card-actions'),open=text('button',job.previewUrl?'预览图文报告':'查看进度');open.type='button';open.addEventListener('click',()=>showWorkspaceReports(job.id));actions.append(open);
  if(job.previewUrl){
    for(const [action,label] of [['read','阅读依据'],['revise','修改报告']]){const button=text('button',label);button.type='button';button.dataset.reportAction='true';button.disabled=Boolean(readingId)||session.busy||streaming||switching;button.addEventListener('click',()=>reportFollowup(view,action));actions.append(button);}
  }
  if(job.downloadUrl){const download=text('a','下载报告');download.href=job.downloadUrl;actions.append(download);}
  if(['queued','running'].includes(job.state)){const cancel=text('button','停止生成');cancel.type='button';cancel.addEventListener('click',async()=>{cancel.disabled=true;try{await api('/api/reports/'+encodeURIComponent(job.id)+'/cancel',{});await refreshLinkedReports();}catch(error){notice(error.message);cancel.disabled=false;}});actions.append(cancel);}
  card.append(actions);
}
function scheduleReportRefresh(delay=2000){clearTimeout(reportPoll);if(reportCards.size){reportPoll=setTimeout(()=>refreshLinkedReports(),delay);reportPoll?.unref?.();}}
async function refreshLinkedReports(){
  const generation=reportGeneration,entries=[...reportCards.entries()];let active=false;
  await Promise.all(entries.map(async([id,views])=>{
    try{const job=await api('/api/reports/'+encodeURIComponent(id));if(generation!==reportGeneration)return;views.forEach(view=>paintReportCard(view,job));active ||= ['queued','running'].includes(job.state);}
    catch{if(generation===reportGeneration)views.forEach(view=>paintReportCard(view,{...view.reference,state:'unavailable',summary:'暂时无法读取状态，任务记录仍保留。可打开报告重试。'}));}
  }));
  if(generation===reportGeneration&&active)scheduleReportRefresh();
}
// 浏览器保存会话标识和未发送草稿；已发送内容与模型上下文从服务端恢复。
function savedSession(){try{return localStorage.getItem('domeye.query.session');}catch{return null;}}
function rememberSession(){try{if(session.id)localStorage.setItem('domeye.query.session',session.id);}catch{/* 隐私模式不阻止问答。 */}}
function draftKey(id=session.id){return 'domeye.query.draft.'+(id||'new');}
function readDraft(id=session.id){const key=draftKey(id);if(drafts.has(key))return drafts.get(key);try{return localStorage.getItem(key)||'';}catch{return '';}}
function saveDraft(value=ui.question.value,id=session.id){if(id===session.id)saveReportDraft();const key=draftKey(id);drafts.set(key,value);try{if(value)localStorage.setItem(key,value);else localStorage.removeItem(key);}catch{/* 存储不可用时保留页面内草稿。 */}}
// 中文伪代码：报告模式和设置与文字草稿一起按会话保存；切换、刷新和失败不丢失要求。
const reportDrafts=new Map();
function reportDraftKey(id=session.id){return 'domeye.query.report-draft.'+(id||'new');}
function readReportDraft(){
  const key=reportDraftKey();
  try{const value=reportDrafts.has(key)?reportDrafts.get(key):JSON.parse(localStorage.getItem(key)||'null');return value&&['create','revise'].includes(value.action)?value:null;}catch{return null;}
}
function saveReportDraft(){
  const key=reportDraftKey();reportDrafts.set(key,reportDraft);
  try{if(reportDraft)localStorage.setItem(key,JSON.stringify(reportDraft));else localStorage.removeItem(key);}catch{/* 页面内保留。 */}
}
function setReportDraft(value){
  reportDraft=value;saveReportDraft();
  window.domeyeReports?.restoreSettings?.(reportDraft?.settings);
}
function draftFromReportRequest(request){
  return request?{action:request.action,reportId:request.reportId,settings:{mode:request.mode||'context',networkMode:request.asns?.length?'selected':request.asns?'country':'context',asns:request.asns||[],
    ...Object.fromEntries(['reference','comparison'].flatMap(name=>['start','end'].map(edge=>[name+'-'+edge,request[name]?.[edge]?.slice(0,16)||''])))} }:null;
}
function pendingReport(){if(pendingReportMode&&session.id&&!readingId){pendingReportMode=false;composeReport();}}

function restoreReportDraft(){
  reportDraft=readReportDraft();window.domeyeReports?.restoreSettings?.(reportDraft?.settings);
}

function selectSession(value){
  if(session.id!==value.id){saveDraft();if(session.id)window.domeyeReports?.close?.({focus:false});}
  session=value;ui.question.value=readDraft();restoreReportDraft();readingId=null;rememberSession();
  if(session.model)ui.model.value=session.model.id;
  paintAttachments();paintTurns(session.turns);ui['session-title'].textContent=session.turns[0]?.question || '新建分析会话';
  ui['session-dataset'].textContent=sessionContext(session);pendingReport();
}

function notice(message = '') { ui.notice.textContent = message; ui.notice.hidden = !message; }
async function api(path, value) {
  const response = await fetch(path, value === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '请求没有完成，请稍后再试。');
  return data;
}
function text(tag, value, className) { const node = document.createElement(tag); node.textContent = value; if (className) node.className = className; return node; }
function messageIcon(kind){
  const paths={user:'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21v-2c0-8 16-8 16 0v2',agent:'M9 3h6v5H9zM3 16h6v5H3zM15 16h6v5h-6zM12 8v4M6 16v-4h12v4',history:'M21 11.5a8.5 8.5 0 0 1-12.3 7.6L3 21l1.9-5.7A8.5 8.5 0 1 1 21 11.5Z'};
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg'),path=document.createElementNS('http://www.w3.org/2000/svg','path');
  svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');path.setAttribute('d',paths[kind]);svg.append(path);return svg;
}
function messageAvatar(kind){const avatar=text('span','','message-avatar '+(kind==='user'?'user-avatar':'assistant-avatar'));avatar.append(messageIcon(kind));return avatar;}

// 来源记录用 Unknown 标记缺失的版本或定位；页面显示为中文，存储值不变以兼容旧会话。
const shown = value => value === 'Unknown' ? '未知' : value;
function inline(node, value, view) {
  let cursor = 0;
  const parts=[
    ...[...value.matchAll(/\*\*([^*]+)\*\*|`([^`]+)`/g)].map(match=>({index:match.index,text:match[0],
      tag:match[1]?'strong':'code',body:match[1]||match[2]})),
    ...citationMarkers(value).filter(marker=>marker.canonical),
  ].sort((a,b)=>a.index-b.index||b.text.length-a.text.length);
  for (const part of parts) {
    if(part.index<cursor)continue;
    node.append(document.createTextNode(value.slice(cursor, part.index)));
    const index=part.id?view?.sources?.findIndex(source=>source.id===part.id):-1;
    if(index>=0){const button=text('button','['+(index+1)+']','citation');button.type='button';button.title=view.sources[index].title+' · '+shown(view.sources[index].locator);button.addEventListener('click',()=>showSource(view.sessionId,view.turnId,part.id));node.append(button);}
    else if(part.tag==='strong'){const strong=text('strong','');inline(strong,part.body,view);node.append(strong);}
    else node.append(text(part.tag||'span',part.body||part.text));
    cursor = part.index + part.text.length;
  }
  node.append(document.createTextNode(value.slice(cursor)));
}
// 以 DOM 和 textContent 显示有限 Markdown；任何原始 HTML 都作为普通文字。
function markdown(target, source, view) {
  target.replaceChildren(); target.classList.remove('streaming');
  const lines = source.split('\n');
  const isTableRule = line => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line ?? '');
  const cells = line => line.trim().replace(/^\|/,'').replace(/\|$/,'').split('|').map(cell => cell.trim());
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (/^```/.test(line)) {
      const contents = []; i++;
      while (i < lines.length && !/^```/.test(lines[i])) contents.push(lines[i++]);
      if (i < lines.length) i++;
      const pre = document.createElement('pre'); pre.append(text('code', contents.join('\n'))); target.append(pre); continue;
    }
    if (isTableRule(lines[i + 1])) {
      const wrap = text('div','', 'table-wrap'), table = document.createElement('table'), head = document.createElement('thead'), body = document.createElement('tbody');
      const row = (items, tag) => { const tr = document.createElement('tr'); for (const value of items) { const td = document.createElement(tag); inline(td, value, view); tr.append(td); } return tr; };
      head.append(row(cells(line), 'th')); i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) body.append(row(cells(lines[i++]), 'td'));
      table.append(head, body); wrap.append(table); target.append(wrap); continue;
    }
    const heading = /^(#{1,4})\s+(.+)$/.exec(line);
    if (heading) { const node = document.createElement(heading[1].length < 3 ? 'h3' : 'h4'); inline(node,heading[2],view); target.append(node); i++; continue; }
    const bullet = /^\s*([-*]|\d+[.)])\s+(.+)$/.exec(line);
    if (bullet) {
      const ordered = /^\d/.test(bullet[1]), list = document.createElement(ordered ? 'ol' : 'ul');
      while (i < lines.length) { const item = /^\s*([-*]|\d+[.)])\s+(.+)$/.exec(lines[i]); if (!item || /^\d/.test(item[1]) !== ordered) break; const li = document.createElement('li'); inline(li,item[2],view); list.append(li); i++; }
      target.append(list); continue;
    }
    const paragraph = [line]; i++;
    while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|```|\s*([-*]|\d+[.)])\s)/.test(lines[i]) && !isTableRule(lines[i + 1])) paragraph.push(lines[i++]);
    const p = document.createElement('p'); inline(p,paragraph.join('\n'),view); target.append(p);
  }
}
// 程序在比较答复末尾补充的指标说明默认折叠，先读正文；复制回答仍是完整原文。
const DEFINITIONS_MARKER='\n\n**本轮比较指标口径**';
function answerBody(target, source, view) {
  const split=source.lastIndexOf(DEFINITIONS_MARKER);
  markdown(target,split<0?source:source.slice(0,split),view);
  if(split<0)return;
  const definitions=text('details','','answer-definitions'),body=text('div','');
  markdown(body,source.slice(split+DEFINITIONS_MARKER.length),view);
  definitions.append(text('summary','本轮比较指标口径'),body);target.append(definitions);
}
function turnNode(turn) {
  const article = text('article','','turn');
  if(turn.id){article.dataset.turnId=turn.id;if(latencyByTurn.has(turn.id))article.dataset.latency=JSON.stringify(latencyByTurn.get(turn.id));}
  const userRow=text('div','','message-row user-row'),userContent=text('div','','user-content');
  userContent.append(text('h2',turn.question,'question'));
  if(turn.reportRequest)userContent.append(text('p',turn.reportRequest.action==='revise'?'修改报告':'图文报告','turn-report-label'));
  userRow.append(messageAvatar('user'),userContent);article.append(userRow);
  const assistantRow=text('div','','message-row assistant-row'),bubble=text('div','','assistant-bubble'),label=text('div','智能体','answer-label');
  if(turn.model?.label)label.append(text('span',turn.model.label,'answer-model'));
  if(turn.skill)label.append(text('span','已使用技能','answer-model'));
  bubble.append(label);assistantRow.append(messageAvatar('agent'),bubble);article.append(assistantRow);
  const conversationId=readingId||session.id;
  const answer = text('div','','answer'); answerBody(answer,turn.answer || '',{sessionId:conversationId,turnId:turn.id,sources:turn.sources??[]});
  if(turn.attachments?.length){const files=text('div','','attachment-list sent-attachments');for(const file of turn.attachments){const link=text('a',file.name,'attachment-chip');link.href='/api/attachments/'+encodeURIComponent(file.id)+'/download?sessionId='+encodeURIComponent(conversationId);files.append(link);}userContent.append(files);}
  const tool = text('div','','tool-status'), status = text('div','','turn-status');
  if (turn.status === 'cancelled') { status.textContent = '已停止 · 本次回答未完成'; status.classList.add('warning'); }
  if (turn.status === 'failed') { status.textContent = turn.failureReason || '回答未完成，可以继续追问或重新尝试。'; status.classList.add('warning'); }
  bubble.append(tool,answer,status);
  for(const report of turn.reports??[])bubble.append(reportCard(report,conversationId));
  const actions=text('div','','turn-actions');
  if(turn.reportConfirmation){
    const confirm=text('button',turn.reportConfirmation.action==='revise'?'确认修订设置':'确认报告设置');confirm.type='button';confirm.dataset.reportAction='true';
    confirm.disabled=Boolean(readingId)||session.busy||streaming||switching;
    confirm.addEventListener('click',()=>{
      if(readingId||conversationId!==session.id||session.busy||streaming||switching)return;
      if(ui.question.value.trim()&&ui.question.value.trim()!==turn.question){notice('输入框还有未发送的内容，请先发送或保存后再确认报告。');return;}
      const files=turn.attachments??[],pending=pendingAttachments();
      if(pending.length&&(pending.length!==files.length||pending.some(file=>!files.some(item=>item.id===file.id)))){notice('输入框还有其他附件，请先发送或移除，再确认这条报告请求。');return;}
      const target=turn.reportConfirmation.action==='revise'?session.turns.flatMap(item=>item.reports??[]).find(item=>item.id===turn.reportConfirmation.reportId):null;
      const settings={...turn.reportConfirmation,...(turn.reportConfirmation.action==='revise'?{title:target?.title||'报告 '+turn.reportConfirmation.reportId}:{})};
      // 点击仅进入既有设置；保留用户原问题，再次发送后才带上已确认的设置。
      setAttachments([...files]);ui.question.value=turn.question;composeReport(settings);$('report-settings').open=true;saveDraft();
    });actions.append(confirm);
  }
  if(turn.status==='completed' && turn.answer){
    const copy=text('button','复制回答');copy.type='button';
    copy.addEventListener('click',async()=>{try{await navigator.clipboard.writeText(turn.answer);copy.textContent='已复制';}catch{notice('未能复制，请选择回答文字后复制。');}});actions.append(copy);
  }
  if(['failed','cancelled'].includes(turn.status)){
    const retry=text('button','重新发送');retry.type='button';retry.dataset.retry='true';
    retry.addEventListener('click',()=>{if(readingId||session.busy||streaming||switching)return;
      if(ui.question.value.trim()&&ui.question.value.trim()!==turn.question){notice('输入框里还有未发送的内容，请先发送或清空，再重新发送这条问题。');return;}
      // 重发沿用原问题的附件；其他草稿文件须由用户处理，不能静默覆盖或混入。
      const files=turn.attachments??[],pending=pendingAttachments();
      if(pending.length&&(pending.length!==files.length||pending.some(file=>!files.some(item=>item.id===file.id)))){notice('输入框里还有其他附件，请先发送或移除，再重新发送这条问题。');return;}
      setAttachments([...files]);ui.question.value=turn.question;
      setReportDraft(draftFromReportRequest(turn.reportRequest));saveDraft();ui.composer.requestSubmit();});actions.append(retry);
  }
  if(turn.id){const edit=text('button','编辑并分支');edit.type='button';edit.dataset.edit='true';edit.addEventListener('click',()=>openEdit(turn,conversationId));actions.append(edit);}
  if(turn.sources?.length){const sources=text('details','','turn-sources');sources.append(text('summary','读取记录与引用 · '+turn.sources.length+' 项'));turn.sources.forEach((source,index)=>{const button=text('button',(index+1)+'. '+source.title+' · '+shown(source.locator),'source-link');button.type='button';button.addEventListener('click',()=>showSource(conversationId,turn.id,source.id));sources.append(button);});bubble.append(sources);}
  bubble.append(actions);return { article,answer,tool,status };
}
function paintTurns(turns) {
  reportGeneration++;reportCards.clear();clearTimeout(reportPoll);
  ui.messages.replaceChildren(); ui.empty.hidden = turns.length > 0;
  if(!readingId && session.context?.branchFrom){const link=text('button','↖ 返回原会话','branch-link');link.type='button';link.addEventListener('click',()=>openHistory(session.context.branchFrom.sessionId));ui.messages.append(link);}
  for (const turn of turns) ui.messages.append(turnNode(turn).article);
}
function scrollToBottom(force = false) {
  const pane = ui['reading-pane'];
  if (force || pane.scrollHeight - pane.scrollTop - pane.clientHeight < 180) pane.scrollTop = pane.scrollHeight;
}
function controls() {
  const busy = session.busy || streaming || switching;
  // 后台报告独立占用报告队列，当前会话仍可查询进度、追问或切换。
  const answering = streaming || session.busy;
  // 当前会话已有报告卡时不再重复展示浮条；其他会话的后台报告仍可快速打开。
  $('report-task').hidden=!workspaceReport.label||reportCards.has(workspaceReport.id);
  $('compose-report').disabled=busy||Boolean(readingId);
  for(const id of ['starter-anomalies', 'starter-outages', 'starter-hijacks', 'starter-leaks', 'starter-asn', 'starter-rpki', 'starter-updates', 'starter-resource', 'starter-rankings', 'starter-border'])$(id).disabled=busy||Boolean(readingId);
  const reporting=Boolean(reportDraft),reportUnavailable=reporting&&(!workspaceReport.ready||!workspaceReport.configured||workspaceReport.busy);
  $('report-mode-bar').hidden=!reporting;$('report-composer-settings').hidden=!reporting;
  $('compose-report').hidden=reporting;$('report-author').hidden=!reporting;ui.model.hidden=reporting;$('qwen-placeholder').hidden=reporting;
  $('report-mode-label').textContent=reportDraft?.action==='revise'?'修改这份报告':'图文报告';
  $('report-context-label').textContent=reportDraft?.action==='revise'?(reportDraft.title||'原稿保留，另建修订'):'沿用当前对话';
  $('exit-report-mode').disabled=busy;
  ui.question.placeholder=reporting?(reportDraft.action==='revise'?'描述你希望修改的内容…':'补充报告要求，或直接沿用当前对话…'):'输入分析问题、IP 前缀、ASN 或事件编号';
  ui.composer.classList.toggle('report-mode',reporting);
  $('send-label').hidden=false;$('send-label').textContent=reporting?(reportDraft.action==='revise'?'提交修改':'生成报告'):'发送';
  ui.send.setAttribute('aria-label',reporting?$('send-label').textContent:'发送问题');
  ui.send.title=reporting?$('send-label').textContent:'发送问题';
  if(reporting)ui.question.setAttribute('aria-describedby','report-run-hint');else ui.question.removeAttribute('aria-describedby');
  window.domeyeReports?.setComposer?.(reportDraft?.action,busy||Boolean(readingId));
  $('revise-open-report').disabled=busy||Boolean(readingId)||!readerJob?.previewUrl||!reportCards.has(readerJob?.id);
  ui['skills-toggle'].disabled=answering||switching||Boolean(readingId);ui.attach.disabled=busy||Boolean(readingId)||uploading;
  for(const button of ui.messages.querySelectorAll('[data-edit]'))button.disabled=busy||uploading;
  for(const button of ui['pending-attachments'].querySelectorAll('button'))button.disabled=busy||uploading;
  for(const button of ui.messages.querySelectorAll('[data-retry]'))button.disabled=busy||Boolean(readingId);
  for(const button of ui.messages.querySelectorAll('[data-report-action]'))button.disabled=busy||Boolean(readingId);
  ui['new-session'].disabled = busy; $('new-session-top').disabled=busy; $('reader-new-session').disabled=busy; ui['refresh-history'].disabled = busy;
  ui.model.disabled = busy||Boolean(readingId);
  ui['current-session'].disabled = streaming || switching;
  ui.composer.hidden = Boolean(readingId); ui['read-only'].hidden = !readingId;
  ui.question.disabled = busy; ui.send.hidden = answering; ui.send.disabled = busy || uploading || !session.id || reportUnavailable || (!ui.question.value.trim()&&(!reporting||reportDraft.action==='revise'||!session.turns.length));
  ui.stop.hidden = !answering; ui.stop.disabled = switching;
  ui.connection.textContent = workspaceReport.busy ? '正在生成报告' : session.context?.organizing ? '正在整理上下文' : answering ? '正在回答' : '已连接';
  ui.connection.dataset.connected = 'true';
  ui['composer-hint'].textContent=workspaceReport.busy?'报告在后台生成，可继续聊天，也可在报告卡片中停止':session.context?.organizing?'正在整理较早内容，完整记录保留在会话中':
    session.context?.compactions?'已整理 '+session.context.compactions+' 次 · 完整记录已保留 · Enter 发送':'Enter 发送 · Shift + Enter 换行';
  ui['composer-hint'].classList.toggle('idle',!workspaceReport.busy&&!session.context?.organizing&&!session.context?.compactions);
  ui['current-session'].classList.toggle('selected',!readingId);
  ui['current-session'].querySelector('span').textContent = workspaceReport.busy ? '报告生成中' : session.busy ? '回答中' : '可继续';
  for (const button of ui.history.querySelectorAll('button')) button.disabled = busy;
}
function sessionContext(value) {
  return (value.dataset?.label || '数据批次未标注') + ' · ' + (value.model?.label || '模型未标注');
}
function paintHistory() {
  ui.history.replaceChildren(); $('history-count').textContent=String(records.length);
  let group='';
  if (!records.length) ui.history.append(text('p',ui['history-search'].value?'没有找到匹配的会话':'还没有保存的会话','history-empty'));
  for (const item of records) {
    const date=new Date(item.updatedAt), today=new Date(), label=date.toDateString()===today.toDateString()?'今天':date.toLocaleDateString('zh-CN',{month:'long',day:'numeric'});
    if(label!==group){ui.history.append(text('p',label,'history-group'));group=label;}
    const button = text('button','','history-item'); button.type = 'button'; button.classList.toggle('selected',(readingId || session.id) === item.id);
    button.title=(item.title||'未命名会话')+' · '+sessionContext(item)+' · '+item.count+' 次提问';
    button.append(messageIcon('history'),text('strong',item.title || '未命名会话'),text('small',new Date(item.updatedAt).toLocaleDateString('zh-CN',{month:'short',day:'numeric'}) + ' · ' + item.count + ' 次提问'));
    button.addEventListener('click',()=>openHistory(item.id)); ui.history.append(button);
  }
  controls();
}
async function refreshHistory() {
  const version=++historyVersion,q=ui['history-search'].value.trim();
  const data=await api('/api/history'+(q?'?q='+encodeURIComponent(q):''));
  if(version!==historyVersion)return;records=data.records;paintHistory();
}
async function refreshSkills(){
  const id=session.id,data=await api('/api/skills');
  if(id!==session.id)return;skills=data.sessionId===id?(data.skills||[]):[];renderCommands();
}
function closeCommands(){menuForced=false;menuDismissed=true;ui['command-menu'].hidden=true;ui['skills-toggle'].setAttribute('aria-expanded','false');ui.question.removeAttribute('aria-activedescendant');}
function renderCommands(){
  const menu=ui['command-menu'],value=ui.question.value,token=/^\/([^\s]*)$/.exec(value);
  if(menuDismissed || (!menuForced && !token) || readingId || streaming || session.busy || switching){menu.hidden=true;ui['skills-toggle'].setAttribute('aria-expanded','false');ui.question.removeAttribute('aria-activedescendant');return;}
  const skillChoices=skills.map(skill=>({command:skill.command,label:skill.label,description:skill.description,skill:true}));
  const choices=menuForced?skillChoices:[...skillChoices,
    {command:'/report',label:'生成图文报告',description:'进入图文报告模式，确认要求与费用后生成'},
    {command:'/help',label:'使用帮助',description:'查看命令、快捷键和模型切换说明'},
    {command:'/new',label:'开始新会话',description:'保存当前草稿，使用当前模型开启独立对话'}];
  const q=token?.[1]?.toLowerCase()||'';commandItems=choices.filter(item=>(item.command+' '+item.label).toLowerCase().includes(q));
  commandIndex=Math.max(0,Math.min(commandIndex,commandItems.length-1));menu.replaceChildren();
  commandItems.forEach((item,index)=>{
    const option=text('button','','command-option');option.type='button';option.id='command-option-'+index;option.setAttribute('role','option');option.setAttribute('aria-selected',String(index===commandIndex));
    option.append(text('strong',item.label+'  '+item.command),text('small',item.description));
    option.addEventListener('mousedown',event=>event.preventDefault());option.addEventListener('click',()=>chooseCommand(index));menu.append(option);
  });
  if(!commandItems.length)menu.append(text('p','没有匹配的命令。可输入 /help 查看帮助。','command-empty'));
  menu.hidden=false;ui['skills-toggle'].setAttribute('aria-expanded','true');
  if(commandItems.length)ui.question.setAttribute('aria-activedescendant','command-option-'+commandIndex);
  else ui.question.removeAttribute('aria-activedescendant');
}
function chooseCommand(index){
  const item=commandItems[index];if(!item||readingId||streaming||session.busy||switching)return;
  if(item.command==='/report'){composeReport();return;}
  // 选择技能时保留已写问题，等待发送；帮助和新会话直接执行本地操作。
  const existing=ui.question.value.replace(commandPrefix, '');
  if(!item.skill){
    closeCommands();
    if(commandPrefix.test(ui.question.value)){ui.question.value='';saveDraft();}
    if(item.command==='/new'){void newSession();return;}
    notice('输入 / 选择技能，在命令后写问题。模型切换从下一条回答生效；Enter 发送，Shift + Enter 换行。');controls();ui.question.focus();return;
  }
  setReportDraft(null);ui.question.value=item.command+(item.skill?' '+existing:'');saveDraft();closeCommands();controls();ui.question.focus();
}
function showWorkspaceReports(id){
  // 查看已生成报告时保留尚未发送的命令、问题和附件。
  if(!window.domeyeReports){notice('报告面板尚未就绪，请刷新页面后重试。');return;}
  saveDraft();closeCommands();controls();window.domeyeReports.open(id);
}
function composeReport(options={}){
  if(readingId||session.busy||streaming||switching)return;
  const existing=ui.question.value.replace(commandPrefix,'');
  const value=options.action==='revise'?{action:'revise',reportId:options.reportId,title:options.title}:{action:'create'};
  if(reportDraft?.action===value.action&&reportDraft?.reportId===value.reportId)value.settings=reportDraft.settings;
  setReportDraft(value);ui.question.value=existing;
  $('report-settings').open=false;saveDraft();closeCommands();controls();void window.domeyeReports?.refresh?.();ui.question.focus();
}

// 示例只填入问题，等待用户确认发送；已有草稿保留，避免误触覆盖。
function useStarter(question){
  if(readingId||session.busy||streaming||switching)return;
  if(ui.question.value.trim()){notice('输入框里还有未发送的内容，请先发送或清空，再选择示例问题。');ui.question.focus();return;}
  ui.question.value=question;saveDraft();closeCommands();controls();ui.question.focus();
}
async function switchModel(){
  const id=ui.model.value;if(!session.id)return;
  if(streaming||session.busy||switching){ui.model.value=session.model?.id||id;return;}
  syncVersion++;clearTimeout(poll);saveDraft();closeCommands();switching=true;controls();notice();
  try{selectSession(await api('/api/session/model',{sessionId:session.id,modelId:id}));notice('模型已切换，下一条回答将使用 '+session.model.label+'。已有对话保留。');await refreshHistory();}
  catch(error){ui.model.value=session.model?.id||id;notice(error.message);}
  finally{switching=false;controls();ui.question.focus();}
}
async function syncCurrent() {
  const version = ++syncVersion, updated = await api('/api/session');
  if (version !== syncVersion) return;
  const changed=session.id!==updated.id,hadSession=Boolean(session.id);
  if(changed && !streaming)saveDraft();session = updated;
  if(changed && !streaming){if(hadSession)window.domeyeReports?.close?.({focus:false});ui.question.value=readDraft();restoreReportDraft();paintAttachments();}
  if(!readingId)rememberSession();
  if (!readingId && !streaming) { if(session.model)ui.model.value=session.model.id;paintTurns(session.turns); ui['session-title'].textContent = session.turns[0]?.question || '新建分析会话'; ui['session-dataset'].textContent = session.id ? sessionContext(session) : ''; }
  controls();pendingReport();
  clearTimeout(poll);
  if (session.busy && !streaming) poll = setTimeout(()=>syncCurrent().catch(error=>notice(error.message)),1200);
}
async function openHistory(id) {
  if (streaming || session.busy || switching) return;
  closeMobileHistory();
  syncVersion++;clearTimeout(poll);closeCommands();switching = true; controls(); notice();
  try {
    const data = await api('/api/history/' + encodeURIComponent(id));
    let reason=data.resumeReason;
    if(!data.readOnly) {
      let resumed;
      try {resumed=await api('/api/session/'+encodeURIComponent(id)+'/resume',{});} catch(error){reason=error.message;}
      if(resumed){
        selectSession(resumed);
        if(session.context?.historyMode==='imported')notice('已从旧会话继续。原记录保留；旧版仅恢复已有问答，涉及具体数据时会重新核对。');
        await refreshHistory();await refreshSkills();scrollToBottom(true);return;
      }
    }
    readingId=id;ui['session-dataset'].textContent=sessionContext(data);
    paintTurns(data.turns);ui['session-title'].textContent=data.turns[0]?.question || '历史会话';
    notice(reason || '这份会话暂时只能阅读。');paintHistory();scrollToBottom(true);
  } catch (error) { notice(error.message); } finally { switching = false; controls(); if(!readingId)ui.question.focus(); }
}
async function backCurrent() {
  if (streaming || switching) return;
  switching = true; controls();
  try { readingId = null; notice(); await syncCurrent(); paintHistory(); scrollToBottom(true); }
  finally { switching = false; controls(); }
}
async function newSession() {
  if (streaming || session.busy || switching) return;
  window.domeyeReports?.close({focus:false});
  closeMobileHistory();
  syncVersion++; clearTimeout(poll);
  switching = true; controls(); notice();
  try { closeCommands();selectSession(await api('/api/session',{modelId:ui.model.value})); ui.question.value = ''; paintTurns([]); ui['session-title'].textContent = '新建分析会话'; ui['session-dataset'].textContent = session.id ? sessionContext(session) : ''; await refreshHistory();await refreshSkills(); }
  catch (error) { notice(error.message); }
  finally { switching = false; controls(); ui.question.focus(); }
}
async function submit(event) {
  event.preventDefault();
  let question = ui.question.value.trim();
  if(/^\/report(?:\s|$)/.test(question)){composeReport();return;}
  if ((!question && (!reportDraft||reportDraft.action==='revise'||!session.turns.length)) || !session.id || session.busy || streaming || switching || readingId) return;
  if(!reportDraft&&question==='/help'){notice('输入 / 查看命令；/skill:技能名 后写问题可调用技能，/report 后写需求可在当前会话生成图文报告。模型切换从下一条回答生效，保留已有对话。Enter 发送，Shift + Enter 换行。');ui.question.value='';saveDraft();closeCommands();controls();return;}
  if(!reportDraft&&question==='/skills'){ui.question.value='/skill:';menuDismissed=false;menuForced=true;renderCommands();saveDraft();controls();return;}
  if(!reportDraft&&question==='/new'){ui.question.value='';saveDraft();await newSession();return;}
  if(!reportDraft&&/^\/[a-z]/i.test(question)&&!/^\/report(?:\s|$)/.test(question)){
    const match=/^\/skill:([a-z0-9-]+)\s+([\s\S]+)$/i.exec(question);
    if(!match || !skills.some(skill=>skill.name===match[1])){notice('请从 / 菜单选择已安装技能，并在命令后写下问题。');return;}
  }
  if(uploading)return;
  let selectedReport=null;
  if(reportDraft){
    try{if(!window.domeyeReports?.request)throw new Error('报告面板尚未就绪，请稍后重试。');selectedReport={action:reportDraft.action,...window.domeyeReports.request(),...(reportDraft.reportId?{reportId:reportDraft.reportId}:{})};}
    catch(error){notice(error.message);$('report-settings').open=true;return;}
    question ||= '请根据当前对话生成图文报告。';
    reportDraft.settings=window.domeyeReports.settings();
  }
  const submittedReportIds=new Set(session.turns.flatMap(turn=>(turn.reports??[]).map(report=>report.id)));
  const submittedSessionId=session.id,submittedAttachments=pendingAttachments(),submittedText=ui.question.value,submittedReportDraft=reportDraft?JSON.parse(JSON.stringify(reportDraft)):null;saveDraft();closeCommands();
  syncVersion++; clearTimeout(poll);
  notice(); streaming = true; session.busy = true; controls(); ui.empty.hidden = true;
  const nodes = turnNode({question,answer:'',status:'running',reportRequest:selectedReport}); nodes.answer.classList.add('streaming'); nodes.tool.textContent = '正在理解问题'; nodes.tool.classList.add('running');
  nodes.status.textContent='生成中 · 回答尚未完成';
  ui.messages.append(nodes.article); ui.question.value = ''; scrollToBottom(true);
  const startedClock=performance.now(), firstTextByMessage=new Map();
  const timing={firstStatusMs:null,firstTextMs:null,firstTextFrameMs:null,finalFirstTextMs:null,doneMs:null};
  let answer = '', completed = false, messageId=null, blocks=new Map(), display=nodes.article, turnId;
  const recordTiming=()=>{
    display.dataset.latency=JSON.stringify(timing);
    if(turnId){const visible=ui.messages.querySelector('[data-turn-id="'+turnId+'"]');if(visible)visible.dataset.latency=JSON.stringify(timing);}
  };
  const clearPreview=()=>{answer='';blocks.clear();nodes.answer.textContent='';};
  try {
    const response = await fetch('/api/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sessionId:session.id,question,attachmentIds:submittedAttachments.map(item=>item.id),...(selectedReport?{reportRequest:selectedReport}:{})})});
    if (!response.ok) throw new Error((await response.json()).error || '请求没有开始。');
    setReportDraft(null);saveDraft('',submittedSessionId);setAttachments([],submittedSessionId);controls();
    const reader = response.body.getReader(), decoder = new TextDecoder(); let pending = '';
    /** @param {import('./chat-types').ChatStreamEvent} item */
    const receive = item => {
      if(item.type==='start')timing.firstStatusMs=performance.now()-startedClock;
      if(item.type==='context'){
        session.context={...session.context,organizing:item.state==='organizing'};controls();
        nodes.tool.textContent=item.state==='organizing'?'正在整理较早内容，稍后继续回答':item.state==='ready'?'上下文已整理，继续回答':'整理未完成，记录已保留';
      }
      if(item.type==='answer_start'){
        messageId=item.messageId;clearPreview();
        nodes.status.textContent='生成中 · 回答尚未完成';
        nodes.tool.textContent='正在理解与整理';nodes.tool.classList.add('running');
      }
      if (item.type === 'text' && item.messageId===messageId) {
        blocks.set(item.contentIndex,(blocks.get(item.contentIndex) ?? '')+item.text);
        answer=[...blocks].sort(([a],[b])=>a-b).map(([,value])=>value).join('\n');
        nodes.answer.textContent = answer;
        if(item.text){
          const ms=performance.now()-startedClock;
          firstTextByMessage.set(messageId,firstTextByMessage.get(messageId) ?? ms);
          if(timing.firstTextMs===null){
            timing.firstTextMs=ms;
            // 下一绘制帧是展示机会的近似值；后台标签页可能不调度，不冒充真实像素时间。
            requestAnimationFrame(()=>{timing.firstTextFrameMs=performance.now()-startedClock;recordTiming();});
          }
        }
      }
      if(item.type==='answer_end' && item.messageId===messageId){
        if(item.state==='discarded'){clearPreview();nodes.status.textContent='正在继续处理 · 回答尚未完成';}
        else nodes.status.textContent='正文已生成 · 正在完成并保存';
      }
      if (item.type === 'tool') { nodes.tool.textContent = item.label + (item.state === 'running' ? '…' : item.state === 'failed' ? ' · 暂未完成' : ' · 已完成'); nodes.tool.classList.toggle('running',item.state === 'running'); }
      if (item.type === 'done') {
        timing.doneMs=performance.now()-startedClock;
        if(item.turn.status==='completed')timing.finalFirstTextMs=firstTextByMessage.get(messageId) ?? null;
        turnId=item.turn.id;if(turnId)latencyByTurn.set(turnId,timing);
        const replacement = turnNode(item.turn); nodes.article.replaceWith(replacement.article);display=replacement.article;
        completed = true; notice();
        // 需要补充范围时保持报告模式与范围设置，用户下一轮确认后仍沿用同一设置。
        if(selectedReport && !(item.turn.reports??[]).some(report=>!submittedReportIds.has(report.id))){setReportDraft(submittedReportDraft);saveDraft('',submittedSessionId);}
        if(item.turn.reports?.length)void window.domeyeReports?.refresh?.();
      }
      if (item.type === 'error') throw new Error(item.message);
      recordTiming();
      scrollToBottom();
    };
    try {
      while (true) { const {value,done} = await reader.read(); pending += decoder.decode(value,{stream:!done}); let end; while ((end=pending.indexOf('\n')) >= 0) { const line = pending.slice(0,end); pending = pending.slice(end+1); if (line) receive(JSON.parse(line)); } if (done) break; }
      if (!completed) throw new Error('连接已结束，本次回答可能尚未完成。');
    } finally { await reader.cancel().catch(()=>{}); reader.releaseLock(); }
  } catch (error) { setAttachments(submittedAttachments,submittedSessionId);if(session.id===submittedSessionId){setReportDraft(submittedReportDraft);ui.question.value=submittedText;}saveDraft(submittedText,submittedSessionId);clearPreview();nodes.tool.classList.remove('running'); nodes.status.textContent = '回答未完成'; nodes.status.classList.add('warning'); notice(error.message); }
  finally {
    streaming = false;
    try { await syncCurrent(); await refreshHistory(); } catch { session.busy = false; notice('暂时无法连接问数服务。请确认入口仍在运行，再刷新页面。'); }
    controls(); ui.question.focus();
  }
}
// 附件草稿按会话保存标识；服务端校验归属与正文，浏览器不保存原文件内容。
function pendingAttachments(id=session.id){
  if(attachmentDrafts.has(id))return attachmentDrafts.get(id);
  try{const value=JSON.parse(localStorage.getItem('domeye.query.attachments.'+id)||'[]');return Array.isArray(value)?value:[];}catch{return [];}
}
function setAttachments(value,id=session.id){attachmentDrafts.set(id,value);try{localStorage.setItem('domeye.query.attachments.'+id,JSON.stringify(value));}catch{/* 页面内仍可发送附件。 */}if(id===session.id)paintAttachments();}
function paintAttachments(){
  ui['pending-attachments'].replaceChildren();
  for(const file of pendingAttachments()){const chip=text('span',file.name,'attachment-chip'),remove=text('button','×');remove.type='button';remove.setAttribute('aria-label','移除附件 '+file.name);remove.addEventListener('click',()=>{if(!streaming&&!session.busy&&!uploading)setAttachments(pendingAttachments().filter(item=>item.id!==file.id));});chip.append(remove);ui['pending-attachments'].append(chip);}
}
async function uploadFiles(){
  const files=[...(ui['attachment-file'].files??[])];ui['attachment-file'].value='';
  if(!files.length||uploading||session.busy||streaming||switching||readingId)return;
  if(pendingAttachments().length+files.length>4){notice('每条问题最多附加 4 个文件。');return;}
  uploading=true;switching=true;syncVersion++;clearTimeout(poll);controls();const id=session.id;
  try{
    for(const file of files){
      if(file.size>4*1024*1024)throw new Error(file.name+' 超过 4 MB，请拆分后上传。');
      notice('正在读取附件：'+file.name);
      const base64=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onerror=()=>reject(new Error('附件读取失败。'));reader.onload=()=>resolve(String(reader.result).split(',')[1]);reader.readAsDataURL(file);});
      const added=await api('/api/attachments',{sessionId:id,name:file.name,base64});setAttachments([...pendingAttachments(id),added],id);
    }
    notice('附件已就绪，将随下一条问题发送。');
  }catch(error){notice(error.message);}finally{uploading=false;switching=false;controls();ui.question.focus();}
}
function openEdit(turn,conversationId){
  if(session.busy||streaming||switching||uploading)return;
  editing={turn,sessionId:conversationId,attachments:[...(turn.attachments??[])]};ui['edit-question'].value=turn.question;ui['edit-error'].textContent='';paintEditAttachments();ui['edit-dialog'].showModal();ui['edit-question'].focus();
}
function paintEditAttachments(){
  ui['edit-attachments'].replaceChildren();
  for(const file of editing?.attachments??[]){const chip=text('span',file.name,'attachment-chip'),remove=text('button','×');remove.type='button';remove.setAttribute('aria-label','移除附件 '+file.name);remove.addEventListener('click',()=>{if(switching)return;editing.attachments=editing.attachments.filter(item=>item.id!==file.id);paintEditAttachments();});chip.append(remove);ui['edit-attachments'].append(chip);}
}
async function forkAndSend(event){
  event.preventDefault();const question=ui['edit-question'].value.trim();if(!editing||!question||question.length>4000||switching)return;
  const target=editing;switching=true;syncVersion++;clearTimeout(poll);controls();ui['edit-send'].disabled=true;ui['edit-cancel'].disabled=true;ui['edit-error'].textContent='';
  let ready=false;
  try{
    const fork=await api('/api/session/'+encodeURIComponent(target.sessionId)+'/fork',{turnId:target.turn.id});
    selectSession(fork);setReportDraft(draftFromReportRequest(target.turn.reportRequest));ui.question.value=question;saveDraft();setAttachments(target.attachments);ui['edit-dialog'].close();editing=null;ready=true;
    await refreshHistory();await refreshSkills();
  }catch(error){if(ready)notice(error.message);else ui['edit-error'].textContent=error.message;}
  finally{switching=false;ui['edit-send'].disabled=false;ui['edit-cancel'].disabled=false;controls();}
  if(ready)await submit({preventDefault(){}});
}
async function showSource(sessionId,turnId,sourceId){
  const request=++sourceRequest;ui['source-title'].textContent='回答依据';ui['source-meta'].textContent='正在打开保存的资料…';ui['source-text'].textContent='';ui['source-dialog'].showModal();
  try{
    const value=await api('/api/history/'+encodeURIComponent(sessionId)+'/turns/'+encodeURIComponent(turnId)+'/sources/'+encodeURIComponent(sourceId));
    if(request!==sourceRequest)return;ui['source-title'].textContent=value.title;
    ui['source-meta'].textContent=[shown(value.locator),'来源版本：'+shown(value.version),'读取于 '+new Date(value.retrievedAt).toLocaleString('zh-CN'),value.truncated?'快照已截取至 192000 字':'回答时保存的原文快照'].filter(Boolean).join(' · ');
    ui['source-text'].textContent=value.text;
  }catch(error){if(request===sourceRequest)ui['source-meta'].textContent=error.message;}
}
window.addEventListener('domeye-report-change',event=>{
  workspaceReport=event.detail;
  $('report-task-label').textContent=workspaceReport.label;
  $('open-report-task').disabled=!workspaceReport.id;
  controls();
});
// 阅读面板只调整布局；报告设置及修订目标仍属于当前会话的输入草稿。
window.addEventListener('domeye-report-view',event=>{
  const {open,modal,job}=event.detail;readerJob=job;
  $('app-shell').classList.toggle('report-open',open);
  setHistoryOpen(historyMedia.matches?false:desktopHistoryOpen);
  $('chat-main').inert=Boolean(modal);$('platform-header').inert=Boolean(modal);
  controls();
});
window.addEventListener('domeye-compose-report',()=>{if(!session.id)pendingReportMode=true;else composeReport();});
window.addEventListener('domeye-reports-ready',()=>{window.domeyeReports.restoreSettings(reportDraft?.settings);controls();});
window.addEventListener('domeye-report-settings',event=>{if(reportDraft){reportDraft.settings=event.detail;saveReportDraft();}});
window.addEventListener('domeye-revise-report',event=>{
  const view=reportCards.get(event.detail.id)?.find(item=>item.conversationId===session.id);
  if(view){reportFollowup(view,'revise');if(historyMedia.matches)window.domeyeReports.close();}
  else notice('请打开生成这份报告的会话，再继续修改。');
});
$('exit-report-mode').addEventListener('click',()=>{setReportDraft(null);saveDraft();controls();ui.question.focus();});
$('open-report-task').addEventListener('click',()=>showWorkspaceReports(workspaceReport.id));
$('compose-report').addEventListener('click',composeReport);
for(const [id,question] of [["anomalies", "今日国内有哪些高风险路由异常？"], ["outages", "全球哪些国家或 AS 出现了中断？"], ["hijacks", "有哪些前缀、子前缀或路径劫持？"], ["leaks", "路由泄露影响了哪些前缀和 AS？"], ["asn", "如何查询一个 IP 前缀或 AS？"], ["rpki", "哪些前缀的 RPKI 授权异常？"], ["updates", "路由更新和回撤报文有异常吗？"], ["resource", "今日国家路由资源情况如何？"], ["rankings", "全球 AS 规模和国家排名如何？"], ["border", "国家边界和跨境邻接有哪些变化？"]])$('starter-'+id).addEventListener('click',()=>useStarter(question));
ui.attach.addEventListener('click',()=>ui['attachment-file'].click());
ui['attachment-file'].addEventListener('change',uploadFiles);
ui['edit-form'].addEventListener('submit',forkAndSend);
ui['edit-cancel'].addEventListener('click',()=>{if(!switching)ui['edit-dialog'].close();});
ui['edit-dialog'].addEventListener('cancel',event=>{if(switching)event.preventDefault();});
ui['source-close'].addEventListener('click',()=>ui['source-dialog'].close());
ui['source-dialog'].addEventListener('close',()=>{sourceRequest++;});
ui.composer.addEventListener('submit',submit);
ui.question.addEventListener('input',()=>{if(/^\/report(?:\s|$)/.test(ui.question.value)){composeReport();return;}saveDraft();menuDismissed=false;menuForced=false;commandIndex=0;renderCommands();controls();});
ui.question.addEventListener('keydown',event=>{
  if(event.isComposing)return;
  if(!ui['command-menu'].hidden){
    if(event.key==='Escape'){event.preventDefault();closeCommands();return;}
    if(['ArrowDown','ArrowUp'].includes(event.key)&&commandItems.length){event.preventDefault();commandIndex=(commandIndex+(event.key==='ArrowDown'?1:commandItems.length-1))%commandItems.length;renderCommands();return;}
    if(['Tab','Enter'].includes(event.key)&&!event.shiftKey&&commandItems.length){event.preventDefault();chooseCommand(commandIndex);return;}
  }
  if(event.key==='Enter'&&!event.shiftKey){event.preventDefault();ui.composer.requestSubmit();}
});
ui.model.addEventListener('change',switchModel);
ui['skills-toggle'].addEventListener('click',()=>{menuDismissed=false;menuForced=ui['command-menu'].hidden;if(!menuForced){closeCommands();return;}commandIndex=0;renderCommands();ui.question.focus();});
ui['history-search'].addEventListener('input',()=>{historyVersion++;clearTimeout(searchTimer);searchTimer=setTimeout(()=>refreshHistory().catch(error=>notice(error.message)),180);});
ui.stop.addEventListener('click',async()=>{ui.stop.disabled=true;notice('已请求停止，正在等待当前处理结果。');try{await api('/api/stop',{sessionId:session.id});}catch(error){notice(error.message);ui.stop.disabled=false;}});
ui['new-session'].addEventListener('click',newSession);
$('new-session-top').addEventListener('click',newSession);
$('reader-new-session').addEventListener('click',newSession);
for(const id of ['attach','skills-toggle','compose-report'])$(id).addEventListener('click',()=>{$('composer-options').open=false;});
ui['back-current'].addEventListener('click',()=>backCurrent().catch(error=>notice(error.message)));
ui['current-session'].addEventListener('click',()=>backCurrent().catch(error=>notice(error.message)));
ui['refresh-history'].addEventListener('click',()=>refreshHistory().catch(error=>notice(error.message)));
(async()=>{try{
  const {models,defaultModel} = await api('/api/models');
  for (const item of models.filter(item=>!['deepseek-v4-pro','qwen3.8-27b'].includes(item.id))) { const option = text('option',item.label + (item.available ? '' : '（未配置）')); option.value = item.id; option.disabled = !item.available; ui.model.append(option); }
  ui.model.value = defaultModel;
  const previous=savedSession();
  await syncCurrent();
  if(previous && previous!==session.id && !session.busy)await openHistory(previous);
  if (session.model) ui.model.value = session.model.id;
  if(!session.id && !readingId)await newSession();await refreshHistory();await refreshSkills();
  const prompt=new URLSearchParams(location.search).get('prompt');
  if(prompt && prompt.length<=4000){useStarter(prompt);}
}catch(error){notice(error.message);ui.connection.textContent='未连接';ui.connection.dataset.connected='false';}})();

// 报告栏布局只保存在当前页面，不改变会话与任务状态。
function setReportPanel(expanded){
  for(const id of ['report-panel-toggle','reader-panel-toggle']){
    $(id).setAttribute('aria-expanded',String(expanded));$(id).setAttribute('aria-label',expanded?'收起报告栏':'展开报告栏');
  }
  $('app-shell').classList.toggle('reports-collapsed',!expanded);
}
for(const id of ['report-panel-toggle','reader-panel-toggle'])$(id).addEventListener('click',()=>setReportPanel($(id).getAttribute('aria-expanded')!=='true'));
$('close-report-library').addEventListener('click',()=>{if(!window.matchMedia('(max-width: 1250px)').matches)setReportPanel(false);});
$('sidebar-monitor-link').href=$('platform-home').href;
