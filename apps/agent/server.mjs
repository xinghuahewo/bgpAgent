import { createServer } from 'node:http';
import { readFile, readdir, mkdir, open, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDomeyeAgent } from './agent.mjs';
import { modelRegistry, loadModelRegistry, listModels, selectModel, restoreModelConfig, selectSummaryModel, publicModel, DEFAULT_MODEL_ID } from './models.mjs';
import { PROJECT_DATASETS, selectDataset, publicDataset } from './datasets.mjs';
import { runtimePaths, chatAddress } from './runtime/settings.mjs';
import { createTextRedactor } from './runtime/text-stream.mjs';
import { createReportService, ReportError } from './reporting/service.mjs';
import { reportRequest } from './reporting/request.mjs';
import {createAttachmentStore,AttachmentError,ATTACHMENT_LIMITS,attachmentInfo} from './attachments.mjs';
import {sourceInfo,validSource} from './runtime/sources.mjs';
import {createTraceSink} from './runtime/trace.mjs';
import {publicFailureReason} from './runtime/turn-failure.mjs';

const appDir = dirname(fileURLToPath(import.meta.url));
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const toolLabels = { docs: '查阅业务说明', search: '查找接口', execute: '读取与整理数据', report:'处理图文报告' };
const statuses = new Set(['running', 'completed', 'cancelled', 'failed']);
const numberOrNull=value=>Number.isFinite(value)&&value>=0?value:null;
const timingFields=(value,keys)=>Object.fromEntries(keys.map(key=>[key,numberOrNull(value?.[key])]));
const agentTiming=value=>!value?null:{
  ...timingFields(value,['generation_end_ms','save_started_ms','save_finished_ms','final_message_id','final_first_text_ms']),
  models:(value.models ?? []).map(item=>({...timingFields(item,['id','started_ms','first_token_ms','first_text_ms','first_public_text_ms','ended_ms']),phase:item.phase==='context'?'context':'answer'})),
  tools:(value.tools ?? []).map(item=>({...timingFields(item,['started_ms','ended_ms']),name:Object.hasOwn(toolLabels,item.name)?item.name:null})),
};
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/citation-format.mjs', ['citation-format.mjs', 'text/javascript; charset=utf-8']],
  ['/reports.js', ['reports.js', 'text/javascript; charset=utf-8']],
  ['/reports.css', ['reports.css', 'text/css; charset=utf-8']],
]);
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// 只向页面提供问题、回答和状态；原始取证继续由已有 Agent 保存在服务程序。
export async function createChatServer({ modelConfig, models, apiBaseUrl,
  historyDir = runtimePaths().historyDir, host = '127.0.0.1', publicOrigin,
  createAgent = createDomeyeAgent, reportConfig, reportService, traceDir = null } = {}) {
  const address = chatAddress(host, publicOrigin);
  const registry = modelRegistry(models ?? modelConfig);
  const secrets = registry.models.map(config=>config.apiKey);
  await mkdir(historyDir, { recursive: true, mode: 0o700 });
  const historyRoot = await realpath(historyDir);
  // 诊断记录与历史分开存放；未配置时不生成任何记录。
  const onTrace = traceDir ? createTraceSink(traceDir) : undefined;
  const attachments=await createAttachmentStore(historyRoot);
  // 报告使用独立任务目录；未配置时保留原问数入口，不能把空配置当作生成成功。
  const reports = reportService ?? await createReportService({ config: reportConfig?{...reportConfig,repoRoot:resolve(appDir,'../..'),unifiedApiBaseUrl:selectDataset('unified',apiBaseUrl).apiBaseUrl}:undefined });
  const clean = value => typeof value === 'string' ? secrets.reduce((text,key)=>text.split(key).join('[已隐藏凭据]'),value) : '';
  // 恢复信息也按公开接口规范筛选，历史快照中新增的内部字段不能直接透传到页面。
  const publicContext=value=>({compactions:Number.isSafeInteger(value?.compactions)&&value.compactions>=0?value.compactions:0,organizing:Boolean(value?.organizing),
    continuedFrom:uuid.test(value?.continuedFrom??'')?value.continuedFrom:null,historyMode:value?.historyMode==='imported'?'imported':'full',
    branchFrom:uuid.test(value?.branchFrom?.sessionId??'')&&uuid.test(value?.branchFrom?.turnId??'')?{sessionId:value.branchFrom.sessionId,turnId:value.branchFrom.turnId,attachmentIds:(value.branchFrom.attachmentIds??[]).filter(id=>uuid.test(id))}:null});
  const publicTurn = turn => ({
    id:uuid.test(turn?.id ?? '')?turn.id:null,
    question: clean(turn?.question), answer: clean(turn?.answer),
    status: statuses.has(turn?.status) ? turn.status : 'failed',
    failureReason: publicFailureReason(turn), contextCompacted:Boolean(turn?.contextCompacted),
    model:turn?.model?publicModel(turn.model):null,skill:turn?.skill?clean(turn.skill):null,
    attachments:(turn?.attachments??[]).map(item=>({id:item.id,name:clean(item.name),bytes:item.bytes,sha256:item.sha256,pages:item.pages,createdAt:item.createdAt})),
    sources:(turn?.sources??[]).filter(item=>validSource(item.id)).map(item=>Object.fromEntries(Object.entries(sourceInfo(item)).map(([key,value])=>[key,typeof value==='string'?clean(value):value]))),
    reports:(turn?.reports??[]).filter(item=>uuid.test(item.id??'')).map(item=>({id:item.id,title:clean(item.title),state:clean(item.state),parentReportId:uuid.test(item.parentReportId??'')?item.parentReportId:null})),
    reportRequest:(()=>{try{return reportRequest(turn?.reportRequest);}catch{return null;}})(),
    // 这是待确认建议，不是授权；只筛选动作和目标，不把模型填写的范围带入下一轮。
    reportConfirmation:turn?.reportConfirmation?.action==='create'?{action:'create'}:
      turn?.reportConfirmation?.action==='revise'&&uuid.test(turn.reportConfirmation.reportId??'')?
        {action:'revise',reportId:turn.reportConfirmation.reportId}:null,
    startedAt: clean(turn?.started_at), completedAt: clean(turn?.completed_at),
  });
  let agent, selectedDataset, selectedModel, changing = false, changePromise, activeRun, shuttingDown = false, closePromise, origin;
  let reportChanging = false;
  const busy = () => changing || Boolean(activeRun) || reportChanging;
  const state = () => ({ id: agent?.id ?? null, dataset:publicDataset(selectedDataset), model:publicModel(selectedModel), busy: busy(), context:publicContext(agent?.context), turns: (agent?.turns ?? []).map(publicTurn) });

  function publish(event) {
    const run = activeRun;
    if (!run || run.response.destroyed || run.finished) return;
    if (run.response.writableLength > 1024 * 1024) { run.response.destroy(); run.agent.stop(); return; }
    run.response.write(JSON.stringify(event) + '\n');
  }
  function textDelta(contentIndex, delta, flush = false) {
    const run = activeRun;
    if (!run) return;
    if (!run.blocks.has(contentIndex)) run.blocks.set(contentIndex,createTextRedactor(secrets));
    const redactor=run.blocks.get(contentIndex);
    const text=flush?redactor.finish():redactor.push(delta);
    if(text){
      const ms=performance.now()-run.startedClock;
      run.timing.first_text_ms ??= ms;
      run.messageFirstText.set(run.messageId,run.messageFirstText.get(run.messageId) ?? ms);
      publish({type:'text',messageId:run.messageId,contentIndex,text});
    }
  }
  function onEvent(event) {
    const run=activeRun;
    if(!run)return;
    if(event.type==='context' && ['organizing','ready','failed'].includes(event.state)){
      publish({type:'context',state:event.state});
    } else if(event.type==='answer_start' && Number.isSafeInteger(event.messageId)){
      run.messageId=event.messageId;run.blocks.clear();
      publish({type:'answer_start',messageId:event.messageId});
    } else if(event.type==='answer_delta' && event.messageId===run.messageId && Number.isSafeInteger(event.contentIndex) && typeof event.text==='string'){
      textDelta(event.contentIndex,event.text);
    } else if(event.type==='answer_end' && event.messageId===run.messageId){
      if(event.stopReason==='stop')for(const index of run.blocks.keys())textDelta(index,'',true);
      run.blocks.clear();
      publish({type:'answer_end',messageId:event.messageId,state:event.stopReason==='stop'?'generated':'discarded'});
    } else if (event.type === 'tool_execution_start' || event.type === 'tool_execution_end') {
      const label = toolLabels[event.toolName];
      if (label) publish({ type: 'tool', label, state: event.type === 'tool_execution_start' ? 'running' : event.isError ? 'failed' : 'done' });
    }
  }
  function restoreBinding(value) {
    if(!value.dataset?.id || !value.api_base_url) throw new HttpError(409,'这份旧记录缺少数据绑定，只能阅读；请新建会话重新核对。');
    let dataset,chosenModel;
    try {
      dataset=selectDataset('unified',apiBaseUrl);
      chosenModel=restoreModelConfig(registry,publicModel(value)?.id);
      if(!publicModel(value) || (value.dataset.id==='unified' && dataset.apiBaseUrl!==value.api_base_url))throw new Error();
    } catch {throw new HttpError(409,'这份会话的数据入口或模型配置已变化，暂不能续问；原记录仍可阅读。');}
    return {dataset,chosenModel};
  }
  function newSession(datasetId, modelId, resumeId, forkTurnId) {
    if (busy()) throw new HttpError(409, '当前回答或会话切换尚未结束。');
    changing = true;
    changePromise = (async () => {
      let created;
      try {
        if(resumeId && agent?.id===resumeId && !forkTurnId)return state();
        let dataset,chosenModel,sdk={longContext:true,skillCommands:true};
        if(resumeId) {
          const value=await history(resumeId,true);
          ({dataset,chosenModel}=restoreBinding(value));
          const forkIndex=forkTurnId?value.turns.findIndex(turn=>turn.id===forkTurnId):-1;
          if(forkTurnId && forkIndex<0)throw new HttpError(404,'没有找到要编辑的问题。');
          if(value.dataset.id==='unified' && value.sdk?.engine==='pi-coding-agent') {
            if(typeof value.sdk.session_file!=='string')throw new HttpError(409,'这份会话缺少恢复记录，原记录仍可阅读。');
            sdk={...sdk,resumeFile:value.sdk.session_file,continuedFrom:value.continued_from,branchFrom:value.branch_from,forkTurnId};
          } else sdk={...sdk,importHistory:{id:value.id,turns:forkTurnId?value.turns.slice(0,forkIndex):value.turns}};
          if(forkTurnId)sdk.branchFrom={sessionId:resumeId,turnId:forkTurnId,attachmentIds:(value.turns[forkIndex].attachments??[]).map(item=>item.id)};
        } else {
          if(datasetId!==undefined && datasetId!=='unified')throw new HttpError(400,'新会话统一使用最新业务数据，不再选择旧批次。');
          dataset=selectDataset('unified',apiBaseUrl);
          try { chosenModel = selectModel(registry,modelId); }
          catch { throw new HttpError(400, '请选择已配置的模型。'); }
        }
        if (shuttingDown) throw new HttpError(503, '问数服务正在关闭。');
        try {created = await createAgent({modelConfig:chosenModel,summaryModelConfig:selectSummaryModel(registry),datasetId:dataset.id,apiBaseUrl:dataset.apiBaseUrl,historyDir:historyRoot,onEvent,onTrace,sdk,reportService:reports});}
        catch(error){if(resumeId)throw new HttpError(409,'会话恢复未完成：记录可能不完整或绑定已变化。原记录已保留，可阅读；当前会话没有被替换。');throw error;}
        if(resumeId && sdk.resumeFile && !forkTurnId && created.id!==resumeId)throw new HttpError(409,'恢复记录的会话标识不同，原记录已保留。');
        if(forkTurnId && created.id===resumeId)throw new HttpError(409,'未创建独立分支，原记录已保留。');
        if(resumeId && chosenModel.model==='deepseek-v4-pro') {
          const nextModel=selectModel(registry,DEFAULT_MODEL_ID);
          try {await created.setModel(nextModel);}
          catch {throw new HttpError(409,'旧会话已读取，但切换到 Flash 未完成；原问答仍可阅读，当前会话没有被替换。');}
          chosenModel=nextModel;
        }
        if (shuttingDown || !uuid.test(created.id)) throw new HttpError(503, '会话没有启动，问数服务正在关闭或会话标识无效。');
        // 候选完整恢复后才替换当前实例；恢复失败不能把正在使用的会话清空。
        await agent?.close();
        agent = created; created=undefined;
        selectedDataset = dataset; selectedModel = chosenModel;
        return state();
      } finally {try{await created?.close();}finally{changing = false;}}
    })();
    return changePromise;
  }
  async function history(id, raw=false) {
    if (!uuid.test(id)) throw new HttpError(404, '没有找到这份会话记录。');
    let file;
    try {
      file = await open(join(historyRoot, id + '.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = await file.stat();
      if (!info.isFile() || info.size > 128 * 1024 * 1024) throw new HttpError(404, '这份会话记录暂时无法打开。');
      const value = JSON.parse(await file.readFile('utf8'));
      if (value.id !== id || !Array.isArray(value.turns)) throw new Error('记录格式不符。');
      if(raw)return value;
      let readOnly=false, resumeReason='';
      try{restoreBinding(value);}catch(error){readOnly=true;resumeReason=error.message;}
      // 旧记录没有批次标识时保持未标注，不能按当前默认值重写其来源。
      const dataset = value.dataset && typeof value.dataset.id === 'string' && typeof value.dataset.label === 'string'
        ? {id:clean(value.dataset.id),label:clean(value.dataset.label),description:clean(value.dataset.description)} : null;
      const stored = value.model_selection;
      const identity = stored && ['id','label','provider','model'].every(key=>typeof stored[key]==='string')
        ? stored : publicModel(value);
      const model = identity ? Object.fromEntries(['id','label','provider','model'].map(key=>[key,clean(identity[key])])) : null;
      return { id, readOnly, resumeReason, dataset, model, context:value.context?publicContext(value.context):null,turns: value.turns.map(publicTurn), updatedAt: info.mtime.toISOString() };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(404, '没有找到可读取的会话记录。');
    } finally { await file?.close(); }
  }
  async function listHistory(query='') {
    const names = (await readdir(historyRoot)).filter(name => name.endsWith('.json') && uuid.test(name.slice(0, -5)));
    const records = [];
    for (const name of names) {
      try {
        const item = await history(name.slice(0, -5));
        if(query && !item.turns.some(turn=>turn.question.toLocaleLowerCase().includes(query.toLocaleLowerCase())))continue;
        records.push({ id: item.id, title: item.turns[0]?.question.slice(0, 70) || '新会话',
          dataset:item.dataset, model:item.model, updatedAt: item.updatedAt, count: item.turns.length, status: item.turns.at(-1)?.status ?? 'empty' });
      } catch { /* 不向页面泄露无效文件或路径。 */ }
    }
    return records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 80);
  }
  async function body(req,maxBytes=24_000) {
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, '请求须使用 JSON。');
    let size = 0; const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > maxBytes) throw new HttpError(413, '请求内容过大，请拆分后再发送。');
      chunks.push(chunk);
    }
    try {
      const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
      return value;
    } catch { throw new HttpError(400, '请求内容不是有效的 JSON 对象。'); }
  }
  function checkKeys(value, keys) {
    if (Object.keys(value).some(key => !keys.includes(key))) throw new HttpError(400, '请求包含未支持的字段。');
  }
  function current(id) {
    if (!agent || id !== agent.id) throw new HttpError(409, '当前会话已变化，请刷新后继续。');
  }
  async function chat(req, res, input, startedClock) {
    checkKeys(input, ['sessionId', 'question','attachmentIds','reportRequest']);
    let selectedReport;try{selectedReport=reportRequest(input.reportRequest);}catch(error){throw new HttpError(400,error.message);}
    if (typeof input.question !== 'string' || !input.question.trim() || input.question.length > 4000) throw new HttpError(400, '请输入不超过 4000 字的问题。');
    if (busy()) throw new HttpError(409, '上一条回答尚未结束，请等待或停止。');
    current(input.sessionId);
    // 附件读取也占用准备锁，防止等待文件时另一请求启动报告或切走当前会话。
    changing=true;
    changePromise=(async()=>{
      const selected=await attachments.select(agent.id,input.attachmentIds,allowedAttachments(agent));
      if(shuttingDown)throw new HttpError(503,'问数服务正在关闭。');
      current(input.sessionId);
      try{agent.validateQuestion?.(input.question.trim(),{reportRequest:selectedReport});}catch(error){throw new HttpError(400,clean(error.message));}
      return selected;
    })();
    let selectedAttachments;try{selectedAttachments=await changePromise;}finally{changing=false;}
    const run = { agent, response: res, blocks:new Map(),messageId:null,messageFirstText:new Map(),
      startedClock, timing:{clock:'monotonic_ms_since_http_ingress',first_status_ms:null,first_text_ms:null,final_first_text_ms:null,done_ms:null},
      finished: false, promise: null };
    activeRun = run;
    res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'x-accel-buffering': 'no' });
    res.flushHeaders();
    const disconnect = () => { if (!run.finished && !res.writableEnded) run.agent.stop(); };
    res.on('close', disconnect);
    run.timing.first_status_ms=performance.now()-startedClock;
    publish({ type: 'start', sessionId: agent.id });
    run.promise = (async () => {
      try {
        const turn = await run.agent.ask(input.question.trim(),{attachments:selectedAttachments,reportRequest:selectedReport});
        run.blocks.clear();
        run.timing.done_ms=performance.now()-startedClock;
        if(turn.status==='completed')run.timing.final_first_text_ms=run.messageFirstText.get(turn.timings?.final_message_id) ?? null;
        publish({ type: 'done', sessionId: run.agent.id, turn: publicTurn(turn),timing:{...run.timing,agent:agentTiming(turn.timings)} });
      } catch {
        publish({ type: 'error', message: '本次回答未完成。可以重新提问，或查看已保存的会话。' });
      } finally {
        run.finished = true;
        res.off('close', disconnect);
        if (activeRun === run) activeRun = undefined;
        if (!res.destroyed) res.end();
      }
    })();
    await run.promise;
  }

  function allowedAttachments(value){return [...(value.turns??[]).flatMap(turn=>(turn.attachments??[]).map(item=>item.id)),...(value.context?.branchFrom?.attachmentIds??value.branch_from?.attachmentIds??[])];}

  const server = createServer((req, res) => { void route(req, res); });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5000;
  server.maxConnections = 16;
  async function route(req, res) {
    const startedClock=performance.now();
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    const json = (status, value) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); };
    try {
      if (shuttingDown) throw new HttpError(503, '问数服务正在关闭。');
      if (req.headers.host !== new URL(origin).host) throw new HttpError(403, '请从配置的问数地址打开页面。');
      if (req.headers.origin && req.headers.origin !== origin) throw new HttpError(403, '仅接受本页面发起的请求。');
      if (req.method === 'POST' && req.headers.origin !== origin) throw new HttpError(403, '仅接受本页面发起的请求。');
      const url = new URL(req.url, origin);
      // 旧书签回到同一问数工作区；保留所选报告，不再维护第二份页面。
      if (req.method === 'GET' && url.pathname === '/reports') {
        res.writeHead(302, {location:'/?report='+encodeURIComponent(url.searchParams.get('report') || 'new')});
        res.end(); return;
      }
      if (req.method === 'GET' && assets.has(url.pathname)) {
        const [file, contentType] = assets.get(url.pathname);
        const content = await readFile(join(appDir, 'web', file));
        res.writeHead(200, { 'content-type': contentType }); res.end(content); return;
      }
      // 报告控制入口保持同源校验；作者提交、独立审阅与最终审阅通过是三个不同状态。
      if (req.method === 'GET' && url.pathname === '/api/reports/config') {
        const status = await reports.status();
        return json(200, { ...status, busy: status.busy || busy(), catalog: await reports.catalog() });
      }
      if (req.method === 'GET' && url.pathname === '/api/reports') return json(200, { jobs: await reports.list() });
      if (req.method === 'POST' && url.pathname === '/api/reports') {
        const input = await body(req);
        if (busy()) throw new HttpError(409, '当前回答尚未结束，请稍后生成报告。');
        reportChanging = true;
        try { return json(201, await reports.create(input)); }
        finally { reportChanging = false; }
      }
      const reportRoute = url.pathname.match(/^\/api\/reports\/([0-9a-f-]+)(?:\/(cancel|correct|download|assets)(?:\/(.+))?)?$/i);
      if (reportRoute) {
        const [, id, action, encodedAsset] = reportRoute;
        if (!uuid.test(id)) throw new HttpError(404, '没有找到这份报告。');
        if (req.method === 'GET' && !action) return json(200, await reports.get(id));
        if (req.method === 'POST' && ['cancel', 'correct'].includes(action) && !encodedAsset) {
          const input = await body(req); checkKeys(input, []);
          if (action === 'cancel') return json(200, await reports.cancel(id));
          if (busy()) throw new HttpError(409, '当前回答尚未结束，请稍后修正报告。');
          reportChanging = true;
          try { return json(200, await reports.requestCorrection(id)); }
          finally { reportChanging = false; }
        }
        if (req.method === 'GET' && action === 'assets' && encodedAsset) {
          let relative;
          try { relative = decodeURIComponent(encodedAsset); }
          catch { throw new HttpError(400, '图文路径编码无效。'); }
          const asset = await reports.asset(id, relative);
          // 报告只显示文字和同源图件；作者无法通过 HTML、SVG 或内联事件执行脚本。
          res.setHeader('content-security-policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-same-origin");
          res.writeHead(200, { 'content-type': asset.contentType }); res.end(asset.content); return;
        }
        if (req.method === 'GET' && action === 'download' && !encodedAsset) {
          const artifact = await reports.download(id);
          res.writeHead(200, { 'content-type': artifact.contentType,
            'content-disposition': `attachment; filename="domeye-report-${id}.zip"` });
          res.end(artifact.content); return;
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/healthz') return json(200, { status:'ok', service:'domeye-query', busy:busy() || (await reports.status()).busy });
      if (req.method === 'GET' && url.pathname === '/api/session') return json(200, state());
      if (req.method === 'GET' && url.pathname === '/api/datasets') return json(200, {datasets:PROJECT_DATASETS.map(publicDataset)});
      if (req.method === 'GET' && url.pathname === '/api/models') return json(200, {defaultModel:registry.defaultModel,models:listModels(registry)});
      if (req.method === 'GET' && url.pathname === '/api/skills') return json(200, {sessionId:agent?.id??null,skills:agent?.skills??[]});
      if(req.method==='GET' && url.pathname==='/api/attachments/config')return json(200,ATTACHMENT_LIMITS);
      if(req.method==='POST' && url.pathname==='/api/attachments'){
        const input=await body(req,6*1024*1024);current(input.sessionId);
        if(busy())throw new HttpError(409,'请等待当前任务结束再上传附件。');
        changing=true;
        changePromise=attachments.upload(input.sessionId,input).finally(()=>{changing=false;});
        return json(201,await changePromise);
      }
      const attachmentRoute=url.pathname.match(/^\/api\/attachments\/([^/]+)(\/download)?$/);
      if(req.method==='GET' && attachmentRoute){
        const id=attachmentRoute[1],sessionId=url.searchParams.get('sessionId');
        const value=agent?.id===sessionId?agent:await history(sessionId,true);
        const [file]=await attachments.select(sessionId,[id],allowedAttachments(value));
        if(!attachmentRoute[2])return json(200,attachmentInfo(file));
        const original=await attachments.original(id);
        res.writeHead(200,{'content-type':'application/octet-stream','content-disposition':`attachment; filename="attachment${file.name.toLowerCase().endsWith('.pdf')?'.pdf':'.txt'}"; filename*=UTF-8''${encodeURIComponent(file.name).replaceAll("'",'%27')}`});
        return res.end(original.bytes);
      }
      const sourceRoute=url.pathname.match(/^\/api\/history\/([^/]+)\/turns\/([^/]+)\/sources\/([^/]+)$/);
      if(req.method==='GET' && sourceRoute){
        const [,id,turnId,sourceId]=sourceRoute;
        if(!uuid.test(turnId)||!validSource(sourceId))throw new HttpError(404,'没有找到这条引用。');
        const value=await history(id,true),source=value.turns.find(turn=>turn.id===turnId)?.sources?.find(item=>item.id===sourceId);
        if(!source)throw new HttpError(404,'这条引用没有保存原始依据。');
        return json(200,{...sourceInfo(source),text:clean(source.text)});
      }
      if (req.method === 'GET' && url.pathname === '/api/history') {
        const query=url.searchParams.get('q')??'';
        if(query.length>200)throw new HttpError(400,'搜索内容请控制在 200 字内。');
        return json(200, { records: await listHistory(query.trim()) });
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/history/')) return json(200, await history(url.pathname.slice('/api/history/'.length)));
      const resumeRoute=url.pathname.match(/^\/api\/session\/([^/]+)\/resume$/);
      const forkRoute=url.pathname.match(/^\/api\/session\/([^/]+)\/fork$/);
      if(req.method==='POST' && forkRoute){
        const input=await body(req);checkKeys(input,['turnId']);
        if(!uuid.test(forkRoute[1])||!uuid.test(input.turnId??''))throw new HttpError(400,'分支的问题标识无效。');
        const result=await newSession(undefined,undefined,forkRoute[1],input.turnId);result.busy=false;
        return json(201,result);
      }
      if(req.method==='POST' && resumeRoute) {
        const input=await body(req);checkKeys(input,[]);
        if(!uuid.test(resumeRoute[1]))throw new HttpError(404,'没有找到这份会话记录。');
        const result=await newSession(undefined,undefined,resumeRoute[1]);result.busy=false;
        return json(200,result);
      }
      if (req.method === 'POST' && url.pathname === '/api/session') {
        const input = await body(req); checkKeys(input, ['datasetId','modelId']);
        const result = await newSession(input.datasetId,input.modelId); result.busy = false;
        return json(200, result);
      }
      if(req.method==='POST' && url.pathname==='/api/session/model') {
        const input=await body(req);checkKeys(input,['sessionId','modelId']);current(input.sessionId);
        if(busy())throw new HttpError(409,'请等待当前回答结束后切换模型。');
        current(input.sessionId);
        let chosen;try{chosen=selectModel(registry,input.modelId);if(!input.modelId)throw new Error();}
        catch{throw new HttpError(400,'请选择已配置的模型。');}
        if(!agent.setModel)throw new HttpError(409,'当前会话不支持切换模型。');
        changing=true;
        changePromise=(async()=>{
          try{await agent.setModel(chosen);selectedModel=chosen;}
          catch{throw new HttpError(409,'模型切换未完成，原问答已保留。请重试或重新打开会话。');}
          finally{changing=false;}
        })();
        await changePromise;return json(200,state());
      }
      if (req.method === 'POST' && url.pathname === '/api/stop') {
        const input = await body(req); checkKeys(input, ['sessionId']); current(input.sessionId);
        agent.stop(); return json(200, { stopping: Boolean(activeRun) });
      }
      if (req.method === 'POST' && url.pathname === '/api/chat') return await chat(req, res, await body(req),startedClock);
      throw new HttpError(404, '没有找到这个页面或入口。');
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) res.end();
      else json(error.status ?? 500, { error: error instanceof HttpError || error instanceof ReportError || error instanceof AttachmentError ? clean(error.message) : "问数服务暂时不可用，请检查问数服务的运行状态。" });
    }
  }
  return {
    server,
    async listen(port = 28684) {
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('端口须为有效整数。');
      await new Promise((done, reject) => {
        server.once('error', reject);
        server.listen(port, address.host, () => { server.off('error', reject); origin = address.publicOrigin ?? `http://127.0.0.1:${server.address().port}`; done(); });
      });
      return origin;
    },
    close() {
      return closePromise ??= (async () => {
        shuttingDown = true;
        activeRun?.agent.stop();
        const errors = [];
        try { await reports.close(); } catch (error) { errors.push(error); }
        try { if(changing)await changePromise; } catch (error) { if (!(error instanceof HttpError)) errors.push(error); }
        try { await activeRun?.promise; await agent?.close(); } catch (error) { errors.push(error); }
        agent = undefined;
        if (server.listening) await new Promise(done => { server.close(done); server.closeAllConnections(); });
        if (errors.length) throw new Error('聊天已关闭，Agent 收尾未完整完成。');
      })();
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const models = await loadModelRegistry(process.env.DOMEYE_MODEL_CONFIG);
    const reportConfig = process.env.DOMEYE_REPORT_CONFIG
      ? JSON.parse(await readFile(process.env.DOMEYE_REPORT_CONFIG, 'utf8')) : undefined;
    const chat = await createChatServer({ models,
      reportConfig,
      apiBaseUrl: process.env.DOMEYE_QUERY_API_BASE_URL,
      historyDir: runtimePaths().historyDir,
      traceDir: runtimePaths().traceDir,
      host: process.env.DOMEYE_CHAT_HOST,
      publicOrigin: process.env.DOMEYE_CHAT_ORIGIN });
    const address = await chat.listen(Number(process.env.DOMEYE_CHAT_PORT ?? 28684));
    console.log(`Domeye 问数：${address}`);
    let closing = false;
    const close = async () => {
      if (closing) return; closing = true;
      try { await chat.close(); } catch { console.error('关闭时部分 Agent 收尾未完成。'); process.exitCode = 1; }
    };
    process.on('SIGINT', close); process.on('SIGTERM', close);
  } catch { console.error('问数服务未启动。请检查模型配置、依赖、历史目录或端口；配置内容不会输出。'); process.exitCode = 1; }
}
