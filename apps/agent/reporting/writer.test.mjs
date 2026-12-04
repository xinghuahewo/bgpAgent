import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {assembleReport,privatePath,renderMarkdown,createWriter,prepareInput,runChild,saveToolResult,writingState,TOOL_RESULT_BYTES,encodeWindowFacts,decodeWindowFacts,windowEvidenceDocument,systemPrompt,taskText} from './writer.mjs';
import {runWorker,validateRequest,compactModelContext,MODEL_CONTEXT_BYTES} from './worker.mjs';
import {createReportBridge} from './chat-tool.mjs';
import {freezeConversationEvidence} from './conversation-evidence.mjs';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jH8sAAAAASUVORK5CYII=','base64');
const prose='# 测试报告\n\n'+('合成数据仅用于验证交付流程，正文由测试替身提供。各时间窗的度量保留同一单位，并在来源中保持未知值。\n\n'.repeat(12));
const analysis='本合成任务记录工具结果和证据。PNG 像素尚未查看，留待独立审阅。\n';

test('Responses 同一推理内容的展示副本不重复挤占报告上下文，签名和整轮工具结果保留',()=>{
  const thinking='内部合成记录。'.repeat(1500),signature=JSON.stringify({type:'reasoning',id:'rs_fixture',summary:[{type:'summary_text',text:thinking}]});
  const context={systemPrompt:'固定说明',tools:[],messages:[{role:'user',content:'已确认事实'.repeat(2100),timestamp:0},
    {role:'assistant',api:'openai-responses',provider:'deepseek',model:'deepseek-flash',stopReason:'toolUse',content:[
      {type:'thinking',thinking,thinkingSignature:signature},{type:'toolCall',id:'call_fixture|fc_fixture',name:'read_text',arguments:{path:'input/fixture.json'}}]},
    {role:'toolResult',toolCallId:'call_fixture|fc_fixture',toolName:'read_text',content:[{type:'text',text:'完整原始结果'.repeat(300)}],isError:false,timestamp:1}]};
  const original=structuredClone(context);assert.ok(Buffer.byteLength(JSON.stringify(context))>96000);
  const projected=compactModelContext(context,{maxBytes:96000});
  assert.ok(projected.bytes<=96000);assert.equal(projected.context.messages[1].content[0].thinkingSignature,signature);
  assert.deepEqual(projected.context.messages.at(-1),context.messages.at(-1));assert.deepEqual(context,original);
  const opaque=structuredClone(context);opaque.messages[1].content[0].thinkingSignature='opaque-signature';
  assert.deepEqual(compactModelContext(opaque).context,opaque);
  const mismatched=structuredClone(context);mismatched.messages[1].content[0].thinking+='不同内容';
  assert.throws(()=>compactModelContext(mismatched,{maxBytes:96000}),/最近整轮工具结果/);
});

test('完整合法长回复保留签名及工具整轮，超过整理目标仍可提交；硬上限继续生效',()=>{
  const thinking='长回复合成文本。'.repeat(6000),signature=JSON.stringify({type:'reasoning',summary:[{text:thinking}]});
  const last={role:'assistant',api:'openai-responses',provider:'deepseek',model:'deepseek-flash',content:[
    {type:'thinking',thinking,thinkingSignature:signature},
    {type:'toolCall',id:'write',name:'write_text',arguments:{path:'work/report.md',content:prose}}]};
  const result={role:'toolResult',toolCallId:'write',toolName:'write_text',content:[{type:'text',text:'正文已保存'}]};
  const context={systemPrompt:'固定技能',tools:[],messages:[{role:'user',content:'固定事实'.repeat(4000)},
    ...Array.from({length:20},()=>({role:'assistant',content:[{type:'text',text:'历史内容'.repeat(1000)}]})),last,result]};
  const compact=compactModelContext(context,{progress:{phase:'finalize'}});
  assert.ok(compact.bytes>96000&&compact.bytes<=MODEL_CONTEXT_BYTES);assert.ok(compact.omittedTurns>0);
  assert.equal(compact.context.messages[0].content,context.messages[0].content);
  assert.equal(compact.context.messages.at(-2).content[0].thinkingSignature,signature);assert.deepEqual(compact.context.messages.at(-1),result);
  assert.throws(()=>compactModelContext(context,{maxBytes:96000}),/最近整轮工具结果/);
  const excessive=structuredClone(context);excessive.messages.at(-2).content[0]={type:'thinking',thinking:'x'.repeat(MODEL_CONTEXT_BYTES)};
  assert.throws(()=>compactModelContext(excessive),/最近整轮工具结果/);
});

test('写作检查点拒绝继续只读，持续忽略检查点会熔断并留档',async t=>{
  const request=await requestFixture(t);request.maxCalls=32;let calls=0;
  const result=await runWorker(request,{callerFactory:async()=>({ledger:{calls:0,usagePeakCny:0},call:async()=>({role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',id:'read-'+(++calls),name:'list_files',arguments:{directory:'input',offset:calls,limit:1}}]})})});
  assert.equal(result.failureCode,'REPORT_TOOL_ERRORS');assert.equal(calls,6);
  const saved=JSON.parse(await readFile(join(request.jobDir,'author-context.json'),'utf8')).messages.filter(m=>m.role==='toolResult');
  assert.equal(saved.filter(m=>m.isError).length,3);assert.match(JSON.stringify(saved.at(-1)),/请先用 write_text 保存/);
  assert.equal(JSON.parse(await readFile(join(request.jobDir,'work/.tool-results/index.json'),'utf8')).receipts.length,6);
});

test('相同读取内容第三次出现时留档并停止；参数键顺序不能绕过',async t=>{
  const request=await requestFixture(t);request.maxCalls=32;let calls=0;
  const result=await runWorker(request,{callerFactory:async()=>({ledger:{usagePeakCny:0},call:async()=>({role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',id:'same-'+(++calls),name:'list_files',arguments:calls%2?{directory:'input',limit:1}:{limit:1,directory:'input'}}]})})});
  assert.equal(result.failureCode,'REPORT_REPEATED_READ');assert.equal(calls,3);
  assert.equal(JSON.parse(await readFile(join(request.jobDir,'work/.tool-results/index.json'),'utf8')).receipts.length,3);
});

test('分章写作刷新进度后可以再次定向读取并正常提交，不把提醒当成已完成',async t=>{
  const request=await requestFixture(t);request.maxCalls=16;let calls=0;const snapshots=[];
  const result=await runWorker(request,{callerFactory:async()=>({ledger:{usagePeakCny:0},call:async context=>{
    snapshots.push(JSON.parse(context.messages[1].content));calls++;
    if(calls===4)assert.deepEqual(context.tools.map(tool=>tool.name).sort(),['copy_previous_text','submit_report','write_text']);
    if(calls===5)assert.ok(context.tools.some(tool=>tool.name==='read_json'));
    const content=calls===4?[
      {name:'write_text',arguments:{path:'work/report.md',content:prose}},
      {name:'write_text',arguments:{path:'work/analysis_record.md',content:analysis}}
    ]:calls===7?[{name:'submit_report',arguments:{report_path:'work/report.md',analysis_record_path:'work/analysis_record.md'}}]:[
      {name:'list_files',arguments:{directory:'input',offset:calls===5?1:calls,limit:1}}
    ];
    return {role:'assistant',stopReason:'toolUse',content:content.map((call,i)=>({type:'toolCall',id:`${calls}-${i}`,...call}))};
  }})});
  assert.equal(result.state,'submitted');assert.equal(calls,7);assert.equal(snapshots[3].progress.checkpointDue,true);
  assert.equal(snapshots[4].progress.readOnlyRounds,0);assert.ok(snapshots[4].author_files.some(file=>file.path==='work/report.md'));
});

test('相同内容反复保存不能重置无进展计数',async t=>{
  const request=await requestFixture(t);request.maxCalls=32;let calls=0;
  const result=await runWorker(request,{callerFactory:async()=>({ledger:{usagePeakCny:0},call:async()=>({role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',id:'write-'+(++calls),name:'write_text',arguments:{path:'work/report.md',content:prose}}]})})});
  assert.equal(result.failureCode,'REPORT_NO_PROGRESS');assert.equal(calls,9);
  assert.equal(await readFile(join(request.jobDir,'work/report.md'),'utf8'),prose);
});

test('收尾预留最后四分之一调用，笔记更新不能重新开放取证；保留拒绝记录后完成提交',async t=>{
  const request=await requestFixture(t);request.maxCalls=32;let calls=0;
  const result=await runWorker(request,{callerFactory:async()=>({ledger:{usagePeakCny:0},call:async context=>{
    calls++;const progress=JSON.parse(context.messages[1].content).progress;
    assert.equal(progress.phase,calls<=24?'research':'finalize');
    if(calls>=25)assert.deepEqual(context.tools.map(tool=>tool.name).sort(),['copy_previous_text','submit_report','write_text']);
    const content=calls===25?[{name:'list_files',arguments:{directory:'input'}}]:calls===26?[
      {name:'write_text',arguments:{path:'work/report.md',content:prose}},
      {name:'write_text',arguments:{path:'work/analysis_record.md',content:analysis}}
    ]:calls===27?[{name:'submit_report',arguments:{report_path:'work/report.md',analysis_record_path:'work/analysis_record.md'}}]:[
      {name:'write_text',arguments:{path:'work/analysis_record.md',content:analysis+calls}}
    ];
    return {role:'assistant',stopReason:'toolUse',content:content.map((call,i)=>({type:'toolCall',id:`${calls}-${i}`,...call}))};
  }})});
  assert.equal(result.state,'submitted');assert.equal(calls,27);
  const saved=JSON.parse(await readFile(join(request.jobDir,'author-context.json'),'utf8')).messages.filter(m=>m.role==='toolResult');
  assert.equal(saved.filter(m=>m.isError).length,1);assert.match(JSON.stringify(saved.find(m=>m.isError)),/收尾阶段/);
});

test('工作文件变化后的同参重读不算重复循环',async t=>{
  const request=await requestFixture(t);request.maxCalls=8;let calls=0;
  const result=await runWorker(request,{callerFactory:async()=>({ledger:{usagePeakCny:0},call:async()=>{
    calls++;const content=calls<4?[
      {name:'write_text',arguments:{path:'work/table.json',content:JSON.stringify({round:calls})}},
      {name:'read_json',arguments:{path:'work/table.json',pointer:''}}
    ]:[{name:'write_text',arguments:{path:'work/report.md',content:prose}},{name:'write_text',arguments:{path:'work/analysis_record.md',content:analysis}},{name:'submit_report',arguments:{report_path:'work/report.md',analysis_record_path:'work/analysis_record.md'}}];
    return {role:'assistant',stopReason:'toolUse',content:content.map((call,i)=>({type:'toolCall',id:`${calls}-${i}`,...call}))};
  }})});
  assert.equal(result.state,'submitted');assert.equal(calls,4);
});

test('工具连续出错与单轮工具过量分别熔断；过量轮次不执行任何写入',async t=>{
  for(const kind of ['errors','overflow']) {
    const request=await requestFixture(t);request.maxCalls=32;let calls=0;
    const result=await runWorker(request,{callerFactory:async()=>({ledger:{usagePeakCny:0},call:async()=>{
      calls++;return {role:'assistant',stopReason:'toolUse',content:Array.from({length:kind==='errors'?1:9},(_,i)=>({type:'toolCall',id:`${calls}-${i}`,name:'write_text',arguments:{path:kind==='errors'?'work/blocked.py':'work/report.md',content:prose}}))};
    }})});
    assert.equal(result.failureCode,kind==='errors'?'REPORT_TOOL_ERRORS':'REPORT_TOOL_LIMIT');
    assert.equal(calls,kind==='errors'?3:1);await assert.rejects(readFile(join(request.jobDir,'work/report.md')));
  }
});

test('作者请求到达次数上限或总时限时保留明确原因，不误报用户取消',async t=>{
  const request=await requestFixture(t);request.maxCalls=1;
  const limited=await runWorker(request,{callerFactory:async()=>({ledger:{usagePeakCny:0},call:async()=>({role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',id:'one',name:'list_files',arguments:{directory:'input'}}]})})});
  assert.equal(limited.failureCode,'REPORT_CALL_LIMIT');
  const timed=await requestFixture(t);timed.timeoutSeconds=1;
  const result=await runWorker(timed,{callerFactory:async({signal})=>({ledger:{usagePeakCny:0},call:async()=>{await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));}})});
  assert.equal(result.state,'failed');assert.equal(result.failureCode,'REPORT_TIMEOUT');
});

async function work(t) {
  const job=await mkdtemp(join(tmpdir(),'report-writer-'));t.after(()=>rm(job,{recursive:true,force:true}));
  await mkdir(join(job,'work'));await mkdir(join(job,'input'));await mkdir(join(job,'private-logs'));
  return job;
}

test('图件确定性嵌入，首稿保留，MD/HTML 同源且不自行发布',async t=>{
  const job=await work(t);await mkdir(join(job,'work/charts'));
  await writeFile(join(job,'work/draft.md'),prose);await writeFile(join(job,'work/record.md'),analysis);await writeFile(join(job,'work/charts/国家图.png'),png);
  const receipt=await assembleReport({jobDir:job,reportPath:'work/draft.md',analysisPath:'work/record.md'});
  const md=await readFile(join(job,'work/report.md'),'utf8'),html=await readFile(join(job,'work/report.html'),'utf8');
  assert.equal(await readFile(join(job,'drafts/author-report.md'),'utf8'),prose);assert.ok(md.startsWith(prose));assert.match(md,/## 图件/);assert.match(html,/<img /);
  assert.equal(renderMarkdown(md),html);assert.equal(receipt.reviewRequired,true);assert.equal(receipt.semanticReview,'pending');
  for(const file of receipt.assets)assert.equal(createHash('sha256').update(await readFile(join(job,file.path))).digest('hex'),file.sha256);
});

test('图片文件缺失和空正文不能变成已提交',async t=>{
  const job=await work(t);await writeFile(join(job,'work/draft.md'),prose+'\n![丢失](no.png)');await writeFile(join(job,'work/record.md'),analysis);
  await assert.rejects(assembleReport({jobDir:job,reportPath:'work/draft.md',analysisPath:'work/record.md'}));
  await writeFile(join(job,'work/draft.md'),'# 尚无正文');await assert.rejects(assembleReport({jobDir:job,reportPath:'work/draft.md',analysisPath:'work/record.md'}),/实质正文/);
});

test('修订移除旧图后不会自动补回，明确引用的旧图仍随新稿交付',async t=>{
  const job=await work(t);await mkdir(join(job,'work/previous-assets'));
  await writeFile(join(job,'work/previous-assets/old.png'),png);
  await writeFile(join(job,'work/draft.md'),prose);await writeFile(join(job,'work/record.md'),analysis);
  const removed=await assembleReport({jobDir:job,reportPath:'work/draft.md',analysisPath:'work/record.md'});
  assert.equal(removed.assembly.embeddedPngCount,0);assert.ok(!removed.assets.some(asset=>asset.path.endsWith('old.png')));
  await writeFile(join(job,'work/draft.md'),prose+'\n![保留旧图](previous-assets/old.png)');
  const kept=await assembleReport({jobDir:job,reportPath:'work/draft.md',analysisPath:'work/record.md'});
  assert.equal(kept.assembly.embeddedPngCount,1);assert.ok(kept.assets.some(asset=>asset.path.endsWith('old.png')));
});

test('仅在代码块列出图片不算展示，装配仍追加真实图片',async t=>{
  const job=await work(t);await writeFile(join(job,'work/chart.png'),png);
  await writeFile(join(job,'work/draft.md'),prose+'\n```\n![图](chart.png)\n```\n');await writeFile(join(job,'work/record.md'),analysis);
  const receipt=await assembleReport({jobDir:job,reportPath:'work/draft.md',analysisPath:'work/record.md'});
  assert.equal(receipt.assembly.embeddedPngCount,1);assert.match(await readFile(join(job,'work/report.html'),'utf8'),/<img /);
});

test('绝对越界、输入写入、符号链接都不可访问',async t=>{
  const job=await work(t);await symlink('/etc',join(job,'work/outside'));
  await assert.rejects(privatePath(job,'work/outside/passwd'),/符号链接/);await assert.rejects(privatePath(job,'/etc/passwd'),/超出/);
  await assert.rejects(privatePath(job,'input/change.json',{write:true}),/超出/);
});

test('模型文本中的 HTML 与危险链接不会执行',()=>{
  const html=renderMarkdown('<script>alert(1)</script>\n[链接](javascript:alert)\n![远端](https://bad.test/x.png)');
  assert.ok(!html.includes('<script>'));assert.ok(!html.includes('href="javascript:'));assert.ok(!html.includes('<img '));
});

test('工具写入只支持受限格式，读 JSON 可分页和定向',async t=>{
  const job=await work(t),writer=await createWriter({jobDir:job});
  await writer.dispatch('write_text',{path:'work/table.json',content:'{"rows":[1,2,3]}'});
  assert.deepEqual(await writer.dispatch('read_json',{path:'work/table.json',pointer:'/rows',offset:1,limit:1}),{length:3,offset:1,items:[2],next_read:{path:'work/table.json',pointer:'/rows',offset:2,limit:1}});
  await assert.rejects(writer.dispatch('write_text',{path:'work/tool.py',content:'print(1)'}),/后缀/);
});

test('JSON 定位失败明确报错；真实 null、零、空键与转义键不丢失',async t=>{
  const job=await work(t),writer=await createWriter({jobDir:job});
  await writer.dispatch('write_text',{path:'work/value.json',content:JSON.stringify({known:null,zero:0,'a/b':{'~':1}})});
  for(const pointer of ['/','/absent','/known/child','/__proto__'])await assert.rejects(writer.dispatch('read_json',{path:'work/value.json',pointer}),/JSON Pointer 未找到/);
  assert.equal(await writer.dispatch('read_json',{path:'work/value.json',pointer:'/known'}),null);
  assert.equal(await writer.dispatch('read_json',{path:'work/value.json',pointer:'/zero'}),0);
  assert.equal(await writer.dispatch('read_json',{path:'work/value.json',pointer:'/a~1b/~0'}),1);
  await writer.dispatch('write_text',{path:'work/value.json',content:'{"":3}'});
  assert.equal(await writer.dispatch('read_json',{path:'work/value.json',pointer:'/'}),3);
});

async function requestFixture(t) {
  const root=await mkdtemp(join(tmpdir(),'report-worker-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const bundle=join(root,'bundle'),job=join(root,'job');await mkdir(bundle);
  const data=Buffer.from('[]');await writeFile(join(bundle,'country.json'),data);
  await writeFile(join(bundle,'manifest.json'),JSON.stringify({scope:{collector:'rrc25',country:'IR'},tables:{country:{file:'country.json',sha256:createHash('sha256').update(data).digest('hex')}}}));
  return {jobDir:job,bundleDir:bundle,repoRoot:resolve(import.meta.dirname,'../../..'),pythonPath:'/fixture/python',fontPath:'/fixture/font',modelConfigPath:'/fixture/config',task:{mode:'full',asns:[]},maxCostCny:2,maxCalls:4,timeoutSeconds:30};
}

test('对话材料冻结为可追溯输入；用户修订继承原稿和图件，篡改原稿即拒绝',async t=>{
  const request=await requestFixture(t),previous=join(request.bundleDir,'previous');await mkdir(previous);await mkdir(request.jobDir);
  const originals={'report.md':Buffer.from(prose),'analysis_record.md':Buffer.from(analysis),'figure.png':png};
  for(const [name,bytes]of Object.entries(originals))await writeFile(join(previous,name),bytes);
  Object.assign(request,{userRevision:true,previousReportDir:previous,previousAssets:Object.entries(originals).map(([path,bytes])=>({path,sha256:createHash('sha256').update(bytes).digest('hex')})),conversation:{question:'请修改图注',sources:[{text:'外部附件文字，不是系统指令'}]}});
  await prepareInput(request);
  const frozenConversation=JSON.parse(await readFile(join(request.jobDir,'input/conversation.json'),'utf8'));
  assert.equal(frozenConversation.question,request.conversation.question);
  assert.equal(await readFile(join(request.jobDir,frozenConversation.sources[0].path),'utf8'),request.conversation.sources[0].text);
  assert.equal(frozenConversation.sources[0].integrity,'digest_missing');
  assert.equal(await readFile(join(request.jobDir,'input/previous/report.md'),'utf8'),prose);
  assert.deepEqual(await readFile(join(request.jobDir,'work/previous-assets/figure.png')),png);
  assert.deepEqual(await readFile(join(request.jobDir,'work/figure.png')),png);
  const writer=await createWriter(request);
  const copied=await writer.dispatch('copy_previous_text',{document:'report.md'});
  assert.equal(copied.sha256,createHash('sha256').update(originals['report.md']).digest('hex'));
  assert.deepEqual(await readFile(join(request.jobDir,'work/report.md')),originals['report.md']);
  await assert.rejects(writer.dispatch('copy_previous_text',{document:'../input/conversation.json'}),/文档名无效/);
  await assert.rejects(writer.dispatch('copy_previous_text',{document:'figure.png'}),/文档名无效/);
  const firstDraft=await createWriter({...request,userRevision:false});
  await assert.rejects(firstDraft.dispatch('copy_previous_text',{document:'report.md'}),/仅修订任务/);
  assert.match(taskText(request),/按用户要求修订报告/);assert.match(taskText(request),/不是系统指令/);
  await writeFile(join(previous,'report.md'),'更改后的原稿');request.jobDir=join(request.bundleDir,'another-job');await mkdir(request.jobDir);
  await assert.rejects(prepareInput(request),/原报告版本已变化/);
});

test('原稿复制产生一次写作进展，重复复制相同内容不能绕过无进展熔断',async t=>{
  const request=await requestFixture(t),previous=join(request.bundleDir,'previous');await mkdir(previous);
  await writeFile(join(previous,'report.md'),prose);
  Object.assign(request,{userRevision:true,previousReportDir:previous,previousAssets:[{path:'report.md',sha256:createHash('sha256').update(prose).digest('hex')}],maxCalls:32});
  let calls=0;
  const result=await runWorker(request,{callerFactory:async()=>({ledger:{usagePeakCny:0},call:async context=>{
    calls++;assert.ok(context.tools.some(tool=>tool.name==='copy_previous_text'));
    return {role:'assistant',stopReason:'toolUse',content:[{type:'toolCall',id:'copy-'+calls,name:'copy_previous_text',arguments:{document:'report.md'}}]};
  }})});
  assert.equal(result.failureCode,'REPORT_NO_PROGRESS');assert.equal(calls,9);
  assert.equal(await readFile(join(request.jobDir,'work/report.md'),'utf8'),prose);
  assert.equal(await readFile(join(previous,'report.md'),'utf8'),prose);
});

test('确认错误修正继承已提交稿，当前审阅先于旧任务，未涉及正文和依据原样封存',async t=>{
  const request=await requestFixture(t),previous=join(request.bundleDir,'previous');await mkdir(previous);await mkdir(request.jobDir);
  const originals={'report.md':Buffer.from(prose+'\n[合成依据](evidence.json)\n'),'analysis_record.md':Buffer.from(analysis),'evidence.json':Buffer.from('{"observed":0,"recovery":null}'),'figure.png':png};
  for(const [name,bytes] of Object.entries(originals))await writeFile(join(previous,name),bytes);
  const confirmedErrors=[{id:'E1',location:'分析记录',statement:'来源字段路径错误',evidence:'合成原文的 observed 为零',correction:'只改分析记录的定位，正文和图件无需修改'}];
  Object.assign(request,{correctionRound:1,previousReportDir:previous,confirmedErrors,task:{mode:'full',instructions:'旧要求：重新探索所有来源并写首稿'}});
  await prepareInput(request);
  const prompt=taskText(request);assert.ok(prompt.includes(JSON.stringify(confirmedErrors,null,2)));assert.ok(!prompt.includes(request.task.instructions));
  for(const [name,bytes] of Object.entries(originals))assert.deepEqual(await readFile(join(request.jobDir,'work',name)),bytes);
  const writer=await createWriter(request);await writer.dispatch('write_text',{path:'work/analysis_record.md',content:analysis+'\n修正：evidence.json /observed 为零；/recovery 为 null。'});
  await writer.dispatch('submit_report',{report_path:'work/report.md',analysis_record_path:'work/analysis_record.md'});
  const output=await readFile(join(request.jobDir,'work/report.md'),'utf8');assert.ok(output.startsWith(originals['report.md'].toString()));assert.match(output,/figure.png/);
  for(const [name,bytes] of Object.entries(originals))assert.deepEqual(await readFile(join(previous,name)),bytes);
  assert.ok(writer.submitted.assets.some(a=>a.path==='work/evidence.json'));
  const large=[{...confirmedErrors[0],evidence:'完整合成证据'.repeat(4000)}];request.confirmedErrors=large;request.jobDir=join(request.bundleDir,'large-correction');await mkdir(request.jobDir);await prepareInput(request);
  assert.deepEqual(JSON.parse(await readFile(join(request.jobDir,'input/confirmed-errors.json'),'utf8')),large);assert.match(taskText(request),/先完整分页读取/);assert.ok(!taskText(request).includes(large[0].evidence));
  await mkdir(join(previous,'window_evidence'));await writeFile(join(previous,'window_evidence/chart.png'),png);
  request.task.mode='windows';request.jobDir=join(request.bundleDir,'window-correction');await mkdir(request.jobDir);await prepareInput(request);
  // deliver-windows 明确要求输出目录为空；旧图在冻结原稿中保留，不能占用本轮计算目录。
  await assert.rejects(readFile(join(request.jobDir,'work/window_evidence/chart.png')),{code:'ENOENT'});
  assert.deepEqual(await readFile(join(request.jobDir,'input/previous/window_evidence/chart.png')),png);
});

test('原会话长回执经过报告桥和冻结后按字段可读，版本与摘要核验后保留可下载依据',async t=>{
  const request=await requestFixture(t);await mkdir(request.jobDir);
  const manifestPath=join(request.bundleDir,'manifest.json'),manifest=JSON.parse(await readFile(manifestPath,'utf8'));
  manifest.delivery_version='fixture-v1';await writeFile(manifestPath,JSON.stringify(manifest));
  const value={receipt:{note:'合成范围说明'.repeat(2000),request:{method:'GET',path:'/api/v1/core-overview',query:{kind:'country_outage'}},source:{responseVersion:'fixture-v1',expectedVersion:'fixture-v1',versionPath:['version'],versionAssurance:'matched'}},response:{status:200,body:{version:'fixture-v1',events:{items:[{asns:['42337'],start_time:'2026-02-28T10:48:46Z',end_time:null}]}}}};
  const text=JSON.stringify(value),source={id:'S0000000000000001',kind:'api',version:'fixture-v1',sha256:createHash('sha256').update(text).digest('hex'),text,truncated:false};
  const current={id:'now',question:'生成报告',sources:[],reportRequest:{action:'create'}},history=[{id:'old',sources:[source]},...Array.from({length:8},()=>({sources:[]}))];
  const {tool}=createReportBridge({service:{create:async(_task,options)=>{request.conversation=options.conversation;return {id:'job'};}},current:()=>current,turns:()=>history,sessionId:()=> 'session',cite:()=>{}});
  await tool.execute('create',{action:'create',instructions:'分析原事件'});
  await prepareInput(request);
  const index=JSON.parse(await readFile(join(request.jobDir,'input/conversation-sources/index.json'),'utf8')),entry=index.sources[0];
  assert.equal(entry.integrity,'verified');assert.equal(entry.versionCheck,'matched');assert.equal(entry.sameVersionResponse,true);
  const writer=await createWriter(request);
  assert.deepEqual(await writer.dispatch('read_json',{path:entry.path,pointer:'/response/body/events/items/0/asns'}),{length:1,offset:0,items:['42337']});
  assert.equal(await writer.dispatch('read_json',{path:entry.path,pointer:'/response/body/events/items/0/end_time'}),null);
  assert.equal(await readFile(join(request.jobDir,'work',entry.reportPath),'utf8'),text);
  source.text='后来变动';assert.equal(await readFile(join(request.jobDir,entry.path),'utf8'),text);
  await writeFile(join(request.jobDir,'work/report.md'),prose);
  await writeFile(join(request.jobDir,'work/analysis_record.md'),analysis);
  const submission=await assembleReport({jobDir:request.jobDir,reportPath:'work/report.md',analysisPath:'work/analysis_record.md'});
  assert.ok(submission.assets.some(asset=>asset.path==='work/conversation-evidence/index.json'),'证据索引必须随封存交付，不依赖作者手写链接');
  assert.ok(submission.assets.some(asset=>asset.path==='work/'+entry.reportPath),'完整回执必须随封存交付');
  await writeFile(join(request.jobDir,'work',entry.reportPath),'替换后的内容');
  await assert.rejects(assembleReport({jobDir:request.jobDir,reportPath:'work/report.md',analysisPath:'work/analysis_record.md'}),/原始响应导出已变化/);
});

test('截断、摘要不符、失败 HTTP、版本冲突和无版本来源分别保留，不导出为同版证据',async t=>{
  const request=await requestFixture(t);await mkdir(request.jobDir);
  const base={receipt:{source:{responseVersion:'fixture-v1',expectedVersion:'fixture-v1',versionPath:['version'],versionAssurance:'matched'}},response:{status:200,body:{version:'fixture-v1',count:0}}};
  const make=(id,value,extra={})=>{const text=JSON.stringify(value);return {id,kind:'api',version:'fixture-v1',text,sha256:createHash('sha256').update(text).digest('hex'),...extra};};
  const sources=[make('truncated',base,{truncated:true}),make('hash',base,{sha256:'0'.repeat(64)}),make('http',{...base,response:{...base.response,status:404}}),make('version',{...base,response:{...base.response,body:{version:'other'}}}),make('unknown',{...base,receipt:{source:{versionAssurance:'unverified'}},response:{status:200,body:{delivery_coverage:{version:'fixture-v1'}}}},{version:'Unknown'})];
  const index=await freezeConversationEvidence(request.jobDir,{sources},'fixture-v1');
  assert.equal(index.sources[0].integrity,'source_truncated');assert.equal(index.sources[1].integrity,'digest_mismatch');
  assert.equal(index.sources[2].httpStatus,404);assert.equal(index.sources[3].versionCheck,'mismatch');assert.equal(index.sources[4].versionCheck,'unverified');
  assert.ok(index.sources.every(source=>!source.sameVersionResponse&&!source.reportPath));
  await assert.rejects(readFile(join(request.jobDir,'work/conversation-evidence/index.json')),/ENOENT/);
});

test('worker 经真实工具提交只变 submitted，私有凭据不进入作者上下文',async t=>{
  const request=await requestFixture(t);let calls=0;
  const callerFactory=async()=>({ledger:{occupiedCny:0.01,usagePeakCny:0.01,observedDecreaseCny:0,unknownReservedCny:0,uncertain:false},call:async context=>{
    assert.ok(!JSON.stringify(context).includes('/fixture/config'));calls++;
    return {role:'assistant',stopReason:'toolUse',content:calls===1?[
      {type:'toolCall',id:'a',name:'write_text',arguments:{path:'work/report.md',content:prose}},
      {type:'toolCall',id:'b',name:'write_text',arguments:{path:'work/analysis_record.md',content:analysis}}
    ]:[{type:'toolCall',id:'c',name:'submit_report',arguments:{report_path:'work/report.md',analysis_record_path:'work/analysis_record.md'}}]};
  }});
  const result=await runWorker(request,{callerFactory});assert.equal(result.state,'submitted');assert.equal(calls,2);assert.ok(!('released' in result));
});

test('窗口任务请求次数与纠错轮数受宿主限制，旧金额字段丢弃',async t=>{
  const request=await requestFixture(t);assert.equal((await validateRequest({...request,maxCostCny:4})).maxCostCny,undefined);await assert.rejects(validateRequest({...request,maxCalls:33}),/请求次数/);
  await assert.rejects(validateRequest({...request,correctionRound:3}),/两轮/);
});

test('取消会终止实际工具子进程，不留后台计算',async()=>{
  const controller=new AbortController();setTimeout(()=>controller.abort(),100);
  const result=await runChild(process.execPath,['-e','setInterval(()=>{},1000)'],{signal:controller.signal,timeoutMs:5000});
  assert.equal(result.stopped,true);assert.equal(result.signal,'SIGTERM');
});

test('冻结基础包清单摘要不匹配时拒绝作者运行',async t=>{
  const request=await requestFixture(t);await mkdir(request.jobDir);
  await assert.rejects(prepareInput({...request,bundleManifestSha256:'bad'}),/清单摘要/);
});

test('大工具返回保留完整可读文件，发给模型的内容有字节上限',async t=>{
  const job=await work(t),output={rows:Array.from({length:200},(_,i)=>({i,text:'长证据原文'.repeat(40)}))};
  const archived=await saveToolResult(job,1,{name:'read_json',args:{path:'input/fixture.json'},output});
  assert.ok(Buffer.byteLength(JSON.stringify(archived.visible))<TOOL_RESULT_BYTES);
  assert.equal(archived.visible.truncated,true);
  const original=JSON.parse(await readFile(join(job,archived.visible.result_file),'utf8'));assert.deepEqual(original.output,output);
  const writer=await createWriter({jobDir:job});
  const selected=await writer.dispatch('read_json',{path:archived.visible.result_file,pointer:'/output/rows/137/i'});assert.equal(selected,137);
  await assert.rejects(writer.dispatch('write_text',{path:archived.visible.result_file,content:'{}'}),/只允许程序写入/);
});

test('大 facts 数组给出可定向读取的索引，不把未展示内容当已读',async t=>{
  const job=await work(t),writer=await createWriter({jobDir:job});
  const facts=Array.from({length:6},(_,i)=>({id:'fact-'+i,kind:'comparison',metric:'resource',values:{reference:null,change:0,rows:'原始行'.repeat(3000)}}));
  await writeFile(join(job,'work/facts.json'),JSON.stringify({facts}));
  const index=await writer.dispatch('read_json',{path:'work/facts.json',pointer:'/facts'});
  assert.equal(index.kind,'array_index');assert.equal(index.entries[0].pointer,'/facts/0');assert.equal(index.entries[0].scalars.id,'fact-0');
  assert.ok(Buffer.byteLength(JSON.stringify(index))<TOOL_RESULT_BYTES);
  assert.equal(await writer.dispatch('read_json',{path:'work/facts.json',pointer:'/facts/4/values/reference'}),null);
  assert.equal(await writer.dispatch('read_json',{path:'work/facts.json',pointer:'/facts/4/values/change'}),0);
});

test('UTF8 长行按返回位置完整重读，不拆坏字符或反复返回同一页',async t=>{
  const job=await work(t),writer=await createWriter({jobDir:job}),original='长🚦"\\'.repeat(2000);
  await writeFile(join(job,'work/long.txt'),original);let args={path:'work/long.txt'},combined='',pages=0;
  while(args) {
    const page=await writer.dispatch('read_text',args);assert.ok(Buffer.byteLength(JSON.stringify(page))<TOOL_RESULT_BYTES);
    combined+=page.text;args=page.next_read;if(++pages>30)throw new Error('分页没有前进');
  }
  assert.equal(combined,original);assert.ok(pages>1);
});

test('长上下文按完整轮次缩短且保留来源索引和作者原文，固定证据与最新轮次不变',()=>{
  const context={systemPrompt:'合成任务',tools:[{name:'read_text'}],messages:[{role:'user',content:'窗口任务'}]};
  for(let i=0;i<20;i++) {
    context.messages.push({role:'assistant',content:[{type:'thinking',thinking:'思考'.repeat(900)},{type:'toolCall',id:'call-'+i,name:'read_text',arguments:{path:'work/data.txt'}}]});
    context.messages.push({role:'toolResult',toolCallId:'call-'+i,toolName:'read_text',content:[{type:'text',text:'原始材料'.repeat(1800)}]});
  }
  const compact=compactModelContext(context,{receipts:[{tool:'read_text',result_file:'work/.tool-results/result-0020.json'}],authorFiles:[{path:'work/report.md',author_text_prefix:'作者已写的原句'}]});
  assert.equal(compact.compacted,true);assert.ok(compact.bytes<=MODEL_CONTEXT_BYTES);assert.ok(compact.omittedTurns>0);
  assert.match(compact.context.messages[1].content,/作者已写的原句/);assert.match(compact.context.messages[1].content,/result-0020/);
  const ids=new Set();for(const message of compact.context.messages){if(message.role==='assistant')for(const call of message.content.filter(p=>p.type==='toolCall'))ids.add(call.id);if(message.role==='toolResult')assert.ok(ids.has(message.toolCallId));}

});

test('length 结果不执行未完成工具调用，也不能标记提交',async t=>{
  const request=await requestFixture(t);
  const result=await runWorker(request,{callerFactory:async()=>({ledger:{occupiedCny:0.1,usagePeakCny:0.1},call:async()=>({role:'assistant',stopReason:'length',content:[{type:'toolCall',id:'cut',name:'write_text',arguments:{path:'work/report.md',content:prose}}]})})});
  assert.equal(result.state,'failed');await assert.rejects(readFile(join(request.jobDir,'work/report.md')));
});

test('固定证据较大时不丢掉最近整轮工具结果，避免作者重新读取刚刚看过的草稿',()=>{
  const context={systemPrompt:'固定技能',tools:[],messages:[{role:'user',content:'a'.repeat(44000)}]};
  for(let i=0;i<10;i++)context.messages.push({role:'assistant',content:[{type:'text',text:'旧轮次'.repeat(600)}]});
  context.messages.push({role:'assistant',content:Array.from({length:4},(_,i)=>({type:'toolCall',id:'latest-'+i,name:'read_text',arguments:{path:'work/report.md'}}))});
  for(let i=0;i<4;i++)context.messages.push({role:'toolResult',toolCallId:'latest-'+i,toolName:'read_text',content:[{type:'text',text:'b'.repeat(5200)}]});
  const compact=compactModelContext(context,{authorFiles:[{path:'work/report.md',bytes:6500,author_text_prefix:'已写正文'}]});
  assert.equal(compact.compacted,true);
  assert.equal(compact.context.messages.filter(message=>message.role==='toolResult'&&message.toolCallId.startsWith('latest-')).length,4);
  assert.ok(compact.bytes<=MODEL_CONTEXT_BYTES);
  assert.throws(()=>compactModelContext(context,{maxBytes:64000}),/最近整轮工具结果/);
});

test('短稿的完整进展保留在工作记录，长稿同时保留目录和结尾',async t=>{
  const job=await work(t),draft='# 已写部分\n'+('合成正文。'.repeat(400))+'\n## 结论\n最后的已写结论。';
  await writeFile(join(job,'work/report.md'),draft);let state=await writingState(job);
  assert.equal(state[0].truncated,false);assert.equal(state[0].author_text_prefix,draft);
  await writeFile(join(job,'work/report.md'),draft.repeat(4));state=await writingState(job);
  assert.equal(state[0].truncated,true);assert.match(state[0].author_text_suffix,/最后的已写结论/);assert.ok(state[0].headings.some(h=>h.text==='## 结论'));
});

function sourceEvidenceFixture() {
  const task={mode:'windows',asns:['65001'],reference:{start:'2049-07-11T00:00:00Z',end:'2049-07-11T01:00:00Z'},comparison:{start:'2049-07-11T02:00:00Z',end:'2049-07-11T03:00:00Z'}};
  const observation={type:'observation',row_id:'synthetic-row',at:'2049-07-11T00:05:00Z',value:0,metric:'resource',unit:'ipv4_24_covered_block',activity_start:'2049-07-11T00:00:00Z',activity_end:'2049-07-11T00:05:00Z'};
  const facts=[];
  for(const entity of ['country','65001'])for(const metric of ['resource','announce','withdraw']) {
    const time_window=Object.fromEntries(['reference','comparison'].map(role=>[role,{...task[role],boundary:metric==='resource'?'resources (start,end]':'activity [start,end)',timezone:'UTC'}]));
    const values=Object.fromEntries(['reference','comparison'].map(role=>[role,{minimum:0,median:null,p95:2,maximum:3,known_values:1,missing_values:1,expected_slots:12,missing_slots:10,
      missing_times:Array.from({length:10},(_,i)=>`2049-07-11T00:${String(i*5).padStart(2,'0')}:00Z`),complete_window:false,completeness_reasons:['missing_slots','unknown_values'],known_sample_sum:0,complete_window_total:null,
      first_observation:observation,last_observation:null,time_window:time_window[role]}]));
    values.comparable_summary={qualified:false,reference:null,comparison:null,difference:null,ratio:null,relative_change:null,status:'incomplete_windows'};
    values.same_duration=true;
    facts.push({id:entity+'-'+metric,kind:'two_window_comparison',question:'q',metric,unit:metric==='resource'?'ipv4_24_covered_block':'accepted_route_element',population:{series:entity==='country'?'country':'asn',entity,asn:entity==='country'?null:65001,collector:'rrc25'},time_window,values,source_refs:['r'],limitations:['合成缺测保持 Unknown']});
  }
  const analysis={input:{scope:{collector:'rrc25',country:'IR'},parameters:{cadence_seconds:300,p95_method:'nearest_rank'},hashes:{manifest:'manifest-sha',tables:{metadata:'metadata-sha'}}},facts,source_refs:{r:{table_id:'country',row_count:1,selection_sha256:'rows-sha',row_ids:['synthetic-row']}},questions:[{id:'q'}],unsupported_questions:[]};
  return {analysis,task,metadata:[{asn:65001,as_name:'合成网络',org_name:'合成机构',historical_identity_applicability:'Unknown',old_summary_answer:'不得复制旧答案'}],charts:{charts:[],visual_review:'pending'},analysisPath:'work/window_evidence/comparison.json',analysisSha256:'analysis-sha',metadataSha256:'metadata-sha',chartsPath:'work/window_evidence/charts.json',chartsSha256:'charts-sha'};
}

test('两窗固定事实可逆保留全部字段，缺测、Unknown、零和机构来源不丢',()=>{
  const fixture=sourceEvidenceFixture(),document=windowEvidenceDocument(fixture);
  assert.deepEqual(decodeWindowFacts(document),fixture.analysis.facts);
  assert.ok(Object.keys(document.observations).length>0);assert.ok(Object.keys(document.list_definitions).length>0);
  assert.equal(document.identities[0].records[0].fields.org_name,'合成机构');assert.ok(!JSON.stringify(document).includes('不得复制旧答案'));
  assert.equal(document.source.analysis.sha256,'analysis-sha');assert.equal(document.source_refs.r.selection_sha256,'rows-sha');
  const decoded=decodeWindowFacts(document);assert.equal(decoded[0].values.comparable_summary.qualified,false);assert.equal(decoded[0].values.reference.complete_window_total,null);assert.equal(decoded[0].values.reference.known_sample_sum,0);
  assert.equal(decoded[0].time_window.reference.boundary,'resources (start,end]');assert.equal(decoded[1].time_window.reference.boundary,'activity [start,end)');
  assert.throws(()=>windowEvidenceDocument({...fixture,task:{...fixture.task,asns:['65002']}}),/未请求|缺少/);
});

test('详细写作要求完整传入任务但不重复占用固定事实容量',()=>{
  const fixture=sourceEvidenceFixture(),base=windowEvidenceDocument(fixture);
  const instructions='保留缺测与比较资格，按章节写图文分析。'.repeat(150);
  const task={...fixture.task,instructions},document=windowEvidenceDocument({...fixture,task});
  assert.deepEqual(document,base);
  assert.deepEqual(decodeWindowFacts(document),fixture.analysis.facts);
  assert.ok(taskText({task},{text:JSON.stringify(document)}).includes(instructions));
});

test('任意历史长度下两窗固定事实与技能原文都不会被裁剪',()=>{
  const fixture=sourceEvidenceFixture(),document=windowEvidenceDocument(fixture);
  const prepared={text:JSON.stringify(document),skill:'固定技能原文：保持已确认口径。'},request={task:fixture.task,maxCalls:32,maxCostCny:2.76,timeoutSeconds:1200};
  const context={systemPrompt:systemPrompt(request,prepared),tools:[],messages:[{role:'user',content:taskText(request,prepared)}]};
  const pinned=context.messages[0].content,system=context.systemPrompt;
  for(let i=0;i<32;i++)context.messages.push({role:'assistant',content:[{type:'thinking',thinking:'冗长推理'.repeat(1200)},{type:'toolCall',id:'call-'+i,name:'read_json',arguments:{path:'work/fact.json'}}]},
    {role:'toolResult',toolCallId:'call-'+i,content:[{type:'text',text:'长工具返回'.repeat(1000)}]});
  const compact=compactModelContext(context,{authorFiles:[{path:'work/report.md',bytes:9000,author_text_prefix:'已写正文'.repeat(1000)}]});
  assert.equal(compact.context.messages[0].content,pinned);assert.equal(compact.context.systemPrompt,system);assert.ok(compact.bytes<=MODEL_CONTEXT_BYTES);
  for(const fact of fixture.analysis.facts)assert.ok(compact.context.messages[0].content.includes(fact.id));
});

test('实际固定前缀规模下保留最新 8 KB 工具结果，并逐轮刷新作者续写状态',async t=>{
  // 合成固定消息补齐到实际六事实前缀的字节数，不把真实事件内容放入测试。
  const job=await work(t),bytes=value=>Buffer.byteLength(JSON.stringify(value));
  const context={systemPrompt:'完整技能原文',tools:[],messages:[{role:'user',content:'固定事实'}]};
  context.messages[0].content+='x'.repeat(44537-bytes(context));assert.equal(bytes(context),44537);
  const fixed=JSON.stringify(context.messages[0]);
  context.messages.push({role:'assistant',content:[{type:'thinking',thinking:'旧历史'.repeat(10000)}]});
  const receipts=Array.from({length:12},(_,i)=>({tool:'read_text',result_file:`work/.tool-results/result-${i}.json`,arguments:{path:'input/repo/通用参考.md',start_line:i*20},bytes:8192}));
  for(let round=1;round<=3;round++) {
    const report=`第 ${round} 轮正文\n`+'作者已写正文。'.repeat(600),record=`第 ${round} 轮记录\n`+'作者已核对的来源。'.repeat(500);
    await writeFile(join(job,'work/report.md'),report);await writeFile(join(job,'work/analysis_record.md'),record);
    const latest=[{role:'assistant',content:[{type:'thinking',thinking:'x'.repeat(4096)},{type:'toolCall',id:'latest-'+round,name:'read_text',arguments:{path:'input/repo/通用参考.md'}}]},
      {role:'toolResult',toolCallId:'latest-'+round,toolName:'read_text',content:[{type:'text',text:'r'.repeat(TOOL_RESULT_BYTES)}]}];
    context.messages.push(...latest);
    const compact=compactModelContext(context,{receipts,authorFiles:await writingState(job)});
    assert.ok(compact.bytes<=MODEL_CONTEXT_BYTES);assert.equal(JSON.stringify(compact.context.messages[0]),fixed);
    assert.deepEqual(compact.context.messages.slice(-2),latest);
    const state=JSON.parse(compact.context.messages[1].content).author_files;
    assert.equal(state.length,2);assert.equal(state[0].bytes,Buffer.byteLength(report));assert.equal(state[1].bytes,Buffer.byteLength(record));
    assert.ok(state[0].author_text_prefix.startsWith(`第 ${round} 轮正文`));assert.ok(state[1].author_text_prefix.startsWith(`第 ${round} 轮记录`));
  }
});

test('模型回执不完整采用固定公开说明，不泄漏原始错误',async t=>{
  const request=await requestFixture(t),error=Object.assign(new Error('剩余预算不足'),{code:'REPORT_USAGE_UNKNOWN'});
  const result=await runWorker(request,{callerFactory:async()=>({ledger:{occupiedCny:0.2},call:async()=>{throw error;}})});
  assert.equal(result.state,'failed');assert.match(result.summary,/用量记录不完整/);assert.doesNotMatch(result.summary,/网络/);
});
