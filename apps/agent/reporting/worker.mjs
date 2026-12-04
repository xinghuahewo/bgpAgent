// 验证服务程序请求；固定输入；逐次调用实际作者并执行白名单工具；
// 保存原始失败、首稿和提交记录，停止时中断子进程。只将提交的稿件标为待审，不能自行判定通过。
import { readFile,mkdir,realpath,stat } from 'node:fs/promises';
import { resolve,join,isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { atomicJson,createModelCaller,MODEL_ID } from './model-call.mjs';
import { RUN_LIMITS, ReportRunError, failureSummary } from './policy.mjs';
import { prepareInput,verifyFrozenInput,createWriter,systemPrompt,taskText,TOOLS,assembleReport,saveToolResult,saveToolIndex,writingState,prepareWindowEvidence,utf8Prefix } from './writer.mjs';

// 固定六事实约 45 KB；为完整草稿进展和最近整轮工具结果留位，避免裁剪后反复重读。
// 费用只记录；会话容量、次数、时间与进展各自限制运行。
// 96 KB 是旧轮次整理目标，不应拒绝一次正常长回复之后的提交。
// 固定输入仍限 96 KB；只为最新完整轮次及作者记录扩容，整体硬上限 512 KB。
const HISTORY_CONTEXT_BYTES=96000;
export const MODEL_CONTEXT_BYTES=512000;
const serializedBytes=value=>Buffer.byteLength(JSON.stringify(value),'utf8');

// 新报告固定使用同一 DeepSeek Flash Responses 模型。SDK 重放读取完整签名，
// thinking 是签名中文本的展示副本；仅在逐字核对后移除副本，原始日志不变。
function replayContext(context) {
  return {...context,messages:context.messages.map(message=>{
    if(message.role!=='assistant'||message.api!=='openai-responses'||message.provider!=='deepseek'||message.model!==MODEL_ID)return message;
    return {...message,content:message.content.map(block=>{
      if(block.type!=='thinking'||!block.thinking||!block.thinkingSignature)return block;
      try {
        const item=JSON.parse(block.thinkingSignature);
        if(item.type!=='reasoning')return block;
        const text=item.summary?.map(part=>part.text).join('\n\n')||item.content?.map(part=>part.text).join('\n\n');
        return text===block.thinking?{...block,thinking:''}:block;
      }catch{return block;}
    })};
  })};
}

// 完整会话仍在私有日志；只移除已经结束的整轮工具对话，不留下孤立 toolResult。
// 服务程序只保留工具调用索引和作者自己的原文，不概括或补写事件结论。
export function compactModelContext(context,{receipts=[],authorFiles=[],maxBytes=MODEL_CONTEXT_BYTES,progress=null}={}) {
  context=replayContext(context);
  if(!progress&&serializedBytes(context)<=Math.min(HISTORY_CONTEXT_BYTES,maxBytes))return {context,compacted:false,bytes:serializedBytes(context),omittedTurns:0};
  const groups=[];
  for(const message of context.messages.slice(1)) {
    if(message.role==='assistant')groups.push([message]);
    else if(groups.length)groups[groups.length-1].push(message);
  }
  const note={history_index:'work/.tool-results/index.json',recent_tool_receipts:receipts.slice(-12),author_files:authorFiles,...(progress?{progress}:{}),
    instruction:'较早完成的工具轮次已从当前上下文移除，原始工具返回均可按 result_file 重读。保留的作者原文属于本任务。请沿用已有图件，定向补证；已有关键比较时先分章保存正文与分析记录。'};
  const noteMessage={role:'user',content:JSON.stringify(note),timestamp:Date.now()};
  const result={...context,messages:[context.messages[0],noteMessage]};
  const withLatestBytes=()=>serializedBytes({...result,messages:[...result.messages,...(groups.at(-1)??[])]});
  // 固定证据及技能全文不可裁剪；先为最近完整工具轮次留位，再缩短重复工作记录。
  if(withLatestBytes()>maxBytes) {
    note.recent_tool_receipts=receipts.slice(-3);note.author_files=authorFiles.map(file=>({...file,author_text_prefix:utf8Prefix(file.author_text_prefix??'',1000),truncated:true}));
    noteMessage.content=JSON.stringify(note);
  }
  if(withLatestBytes()>maxBytes) {
    note.recent_tool_receipts=[];note.author_files=authorFiles.map(({path,bytes})=>({path,bytes}));noteMessage.content=JSON.stringify(note);
  }
  if(serializedBytes(result)>maxBytes)throw new ReportRunError('REPORT_CONTEXT_LIMIT');
  if(withLatestBytes()>maxBytes)throw Object.assign(new Error('最近整轮工具结果无法完整保留，已停止；不会丢掉进展后重新请求模型。'),{code:'REPORT_CONTEXT_LIMIT'});
  const historyLimit=Math.max(Math.min(HISTORY_CONTEXT_BYTES,maxBytes),withLatestBytes());
  let kept=0;
  for(let index=groups.length-1;index>=0;index--) {
    const candidate={...result,messages:[context.messages[0],noteMessage,...groups.slice(index).flat()]};
    if(serializedBytes(candidate)>historyLimit)break;
    result.messages=candidate.messages;kept=groups.length-index;
  }
  return {context:result,compacted:true,bytes:serializedBytes(result),omittedTurns:groups.length-kept};
}

export async function validateRequest(value) {
  const request={...value,maxCalls:value.maxCalls??RUN_LIMITS.maxCalls,
    timeoutSeconds:value.timeoutSeconds??1200,correctionRound:value.correctionRound??0};
  for(const key of ['jobDir','bundleDir','repoRoot','pythonPath','fontPath','modelConfigPath']) {
    if(typeof request[key]!=='string'||!isAbsolute(request[key]))throw new Error("服务程序的文件路径无效："+key);
  }
  delete request.maxCostCny; // 仅兼容旧请求文件，金额不再进入运行约束。
  if(!Number.isInteger(request.maxCalls)||request.maxCalls<1||request.maxCalls>32)throw new Error('模型请求次数须在 1 至 32 次。');
  if(!Number.isInteger(request.timeoutSeconds)||request.timeoutSeconds<1||request.timeoutSeconds>1200)throw new Error('任务时限须在 1 至 1200 秒。');
  if(!Number.isInteger(request.correctionRound)||request.correctionRound<0||request.correctionRound>2)throw new Error('最多修正两轮。');
  if(typeof request.task!=='string'&&(!request.task||!['full','windows'].includes(request.task.mode)))throw new Error('报告任务无效。');
  if(request.task?.mode==='windows') {
    if(!Array.isArray(request.task.asns)||request.task.asns.length>8||new Set(request.task.asns.map(String)).size!==request.task.asns.length||request.task.asns.some(asn=>!/^\d+$/.test(String(asn))||Number(asn)<1))throw new Error('两窗对象须为至多八个不重复 ASN。');
    for(const role of ['reference','comparison']) {
      const window=request.task[role];
      if(!window||!Number.isFinite(Date.parse(window.start))||!Number.isFinite(Date.parse(window.end))||Date.parse(window.start)>=Date.parse(window.end)||![window.start,window.end].every(at=>/(?:Z|[+-]\d{2}:\d{2})$/.test(at)))throw new Error('两窗时间须明确时区且起点早于终点。');
    }
  }
  if(request.correctionRound>0&&(!request.previousReportDir||!request.confirmedErrors))throw new Error('修正请求缺少独立确认错误。');
  return request;
}

function usageSummary(ledger,calls) {
  const uncertain=ledger?.uncertain??false;
  return {costCny:uncertain?null:ledger?.usagePeakCny??0,calls:ledger?.calls??calls,uncertain,
    costBasis:'按记录用量及固定参考费率估算；不是提供方最终账单'};
}
const stable=value=>JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);
const progressIdentity=files=>stable(files.map(({path,sha256})=>({path,sha256})));
const READ_TOOLS=new Set(['read_text','read_json','list_files','search_text']);
const CHECKPOINT_TOOLS=new Set(['copy_previous_text','write_text','submit_report']);

// 测试可注入 callerFactory；CLI 永不接受这一参数。
export async function runWorker(raw,{signal,callerFactory=createModelCaller}={}) {
  const request=await validateRequest(raw);
  await mkdir(request.jobDir,{recursive:true,mode:0o700});request.jobDir=await realpath(request.jobDir);
  const privateLogs=join(request.jobDir,'private-logs');await mkdir(privateLogs,{recursive:true,mode:0o700});
  const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(new ReportRunError('REPORT_TIMEOUT')),request.timeoutSeconds*1000);
  const abort=()=>controller.abort(new Error('任务已取消。'));signal?.addEventListener('abort',abort,{once:true});
  if(signal?.aborted)abort();
  const resultPath=join(request.jobDir,'worker-result.json');
  let caller=null,calls=0,context=null,state='failed',summary='报告未提交。',failureCode=null,readOnlyRounds=0,toolErrorRounds=0;const receipts=[],reads=new Map();
  await atomicJson(resultPath,{state:'running',summary:'作者正在准备报告。',startedAt:new Date().toISOString()});
  try {
    await prepareInput(request);
    const writer=await createWriter(request,{signal:controller.signal});
    const prepared=await prepareWindowEvidence(request,writer,{signal:controller.signal});
    context={systemPrompt:systemPrompt(request,prepared),messages:[{role:'user',content:taskText(request,prepared),timestamp:Date.now()}],tools:TOOLS};
    if(serializedBytes(context)>HISTORY_CONTEXT_BYTES-1024)throw new ReportRunError('REPORT_CONTEXT_LIMIT');
    await atomicJson(join(request.jobDir,'author-context.json'),context);
    caller=await callerFactory({...request,signal:controller.signal});
    const start=Date.now();
    for(let i=0;i<request.maxCalls;i++) {
      controller.signal.throwIfAborted();
      const remaining=request.timeoutSeconds*1000-(Date.now()-start);if(remaining<=0)throw new ReportRunError('REPORT_TIMEOUT');
      const authorFiles=await writingState(request.jobDir),beforeProgress=progressIdentity(authorFiles);
      // 连续取证后先留下可审阅的进展，不能只靠软提示让作者停止目录探索。
      const checkpointRequired=readOnlyRounds>=3;
      // 笔记持续变化不等于正文完成；最后四分之一调用固定用于成稿和提交。
      const finalizing=request.maxCalls-calls<=Math.max(1,Math.floor(request.maxCalls/4));
      const writingRequired=checkpointRequired||finalizing;
      const progress={completedCalls:calls,remainingCalls:request.maxCalls-calls,remainingSeconds:Math.max(0,Math.floor(remaining/1000)),readOnlyRounds,
        phase:finalizing?'finalize':'research',checkpointDue:writingRequired,
        instruction:finalizing?"已进入收尾阶段，只能使用 write_text、copy_previous_text 与 submit_report，不再恢复取证工具。现在用已取得的事实和记录完成 work/report.md 与 work/analysis_record.md，未知项明确写“未知”；删除待补占位，保留来源、比较条件和缺测限制，沿用已生成图件，然后立即 submit_report。不得用历史线索填补证据缺口。":checkpointRequired?"请先保存写作进度，当前只能使用 write_text、copy_previous_text 与 submit_report。请把已确认发现、来源和 Unknown 保存到 work/report.md 或 work/analysis_record.md；内容有进展后恢复取证工具，不必等证据齐全才保存。":'按已确认事实分章写作，来源与未核验项保存在分析记录。'};
      const roundContext={...context,tools:writingRequired?TOOLS.filter(tool=>CHECKPOINT_TOOLS.has(tool.name)):TOOLS};
      const compact=compactModelContext(roundContext,{receipts,authorFiles,progress});
      await atomicJson(join(privateLogs,`context-${i+1}.json`),{compacted:compact.compacted,bytes:compact.bytes,omittedTurns:compact.omittedTurns,fullBytes:serializedBytes(context)});
      const message=await caller.call(compact.context,{timeoutMs:Math.min(360000,remaining)});calls++;
      context.messages.push(message);await atomicJson(join(request.jobDir,'author-context.json'),context);
      if(message.stopReason==='length')throw new ReportRunError('REPORT_OUTPUT_LIMIT');
      const toolCalls=(message.content??[]).filter(part=>part.type==='toolCall');
      if(!toolCalls.length)throw new ReportRunError('REPORT_NOT_SUBMITTED');
      if(toolCalls.length>RUN_LIMITS.maxToolCallsPerRound)throw new ReportRunError('REPORT_TOOL_LIMIT');
      let roundErrors=0,toolProgress=beforeProgress;
      for(const call of toolCalls) {
        controller.signal.throwIfAborted();let output,isError=false;
        try {
          if(writingRequired&&!CHECKPOINT_TOOLS.has(call.name))throw new Error(finalizing?progress.instruction:"请先用 write_text 保存 work/report.md 或 work/analysis_record.md 的新进展，再继续取证；未知项写“未知”。");
          output=await writer.dispatch(call.name,call.arguments);
        }
        catch(error){output={error:String(error.message??error)};isError=true;roundErrors++;}
        const limits={remainingCalls:request.maxCalls-calls,remainingSeconds:Math.max(0,Math.floor((request.timeoutSeconds*1000-(Date.now()-start))/1000))};
        await atomicJson(join(privateLogs,`model-${calls}-tool-${context.messages.length}.json`),{name:call.name,arguments:call.arguments,isError,output});
        const archived=await saveToolResult(request.jobDir,receipts.length+1,{name:call.name,args:call.arguments,output,isError});
        receipts.push(archived.receipt);await saveToolIndex(request.jobDir,receipts);
        context.messages.push({role:'toolResult',toolCallId:call.id,toolName:call.name,content:[{type:'text',text:JSON.stringify({...archived.visible,limits})}],isError,timestamp:Date.now()});
        await atomicJson(join(request.jobDir,'author-context.json'),context);
        if(writer.submitted){await atomicJson(join(request.jobDir,'input-verification.json'),await verifyFrozenInput(request.jobDir));state='submitted';summary='图文报告已提交，等待独立审阅。';break;}
        if(!isError&&['write_text','copy_previous_text'].includes(call.name)) {
          const changed=progressIdentity(await writingState(request.jobDir));
          if(changed!==toolProgress)reads.clear();
          toolProgress=changed;
        }
        // 比较实际返回内容，工作文件更新后的同参重读不算重复；原始结果先留档再停止。
        if(!isError&&READ_TOOLS.has(call.name)) {
          const key=stable({name:call.name,args:call.arguments,output}),count=(reads.get(key)??0)+1;
          reads.set(key,count);if(count>=RUN_LIMITS.maxRepeatedReads)throw new ReportRunError('REPORT_REPEATED_READ');
        }
      }
      if(writer.submitted)break;
      const progressed=progressIdentity(await writingState(request.jobDir))!==beforeProgress;
      readOnlyRounds=progressed?0:readOnlyRounds+1;
      if(progressed)reads.clear();
      toolErrorRounds=roundErrors?toolErrorRounds+1:0;
      if(toolErrorRounds>=RUN_LIMITS.maxToolErrorRounds)throw new ReportRunError('REPORT_TOOL_ERRORS');
      if(readOnlyRounds>=RUN_LIMITS.maxReadOnlyRounds)throw new ReportRunError('REPORT_NO_PROGRESS');
    }
    if(state!=='submitted')throw new ReportRunError('REPORT_CALL_LIMIT');
  } catch(error) {
    // 仅服务程序私有日志保留具体错误；公开状态不回传配置或完整内部路径。
    await atomicJson(join(privateLogs,'worker-failure.json'),{error:String(error.message??error),at:new Date().toISOString()});
    const timedOut=controller.signal.reason?.code==='REPORT_TIMEOUT';
    state=controller.signal.aborted&&!timedOut?'cancelled':'failed';
    failureCode=timedOut?'REPORT_TIMEOUT':error.code??'REPORT_FAILED';
    summary=state==='cancelled'?'任务已停止；现有文件与用量记录已保留。':failureSummary(failureCode);
  } finally {clearTimeout(timeout);signal?.removeEventListener('abort',abort);}
  const result={state,summary,failureCode,usage:usageSummary(caller?.ledger,calls),submission:state==='submitted'?'submission.json':null,endedAt:new Date().toISOString()};
  await atomicJson(resultPath,result);return result;
}

async function main() {
  const args=process.argv.slice(2);
  if(args.length!==2||!['--request','--assemble'].includes(args[0])||!isAbsolute(args[1]))throw new Error('使用 worker.mjs --request 或 --assemble /绝对路径/request.json');
  const info=await stat(args[1]);if(!info.isFile()||(info.mode&0o077))throw new Error('请求文件须为仅当前用户可读写的普通文件。');
  const raw=JSON.parse(await readFile(args[1],'utf8'));
  if(args[0]==='--assemble') {const receipt=await assembleReport(raw);console.log(JSON.stringify({state:'submitted',report:receipt.report,reviewRequired:true}));return;}
  const controller=new AbortController();const stop=()=>controller.abort(new Error("服务程序请求停止。"));
  process.once('SIGTERM',stop);process.once('SIGINT',stop);
  const result=await runWorker(raw,{signal:controller.signal});console.log(JSON.stringify(result));
  if(result.state!=='submitted')process.exitCode=1;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main().catch(error=>{console.error('报告运行器无法启动：'+error.message);process.exitCode=1;});
