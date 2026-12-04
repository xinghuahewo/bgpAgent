import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APPENDIX_MARKER, citations, completed, facts, modelText, normalize, vetoes, rejectedDraftVetoes } from './graders.mjs';
import {createHash} from 'node:crypto';

const appendix = `${APPENDIX_MARKER}\n\n- IPv4 折算地址量：IPv4 /24 覆盖块数 × 256 折算地址量（不总是精确地址并集）。\n\n部分已知片段不代替整窗，未知不等于零；参照窗不自动代表正常基线，数量变化不能确认恢复。`;

test('事实项只看模型正文，宿主附注不能替模型得分', () => {
  const config = { facts:[{ label:'折算并非精确并集', any:['不总是精确'] }] };
  const answer = '模型正文没有说明口径。' + appendix;
  assert.equal(modelText(answer), '模型正文没有说明口径。');
  assert.equal(facts(answer, { config }).pass, false);
  assert.equal(facts('模型说明：不总是精确地址并集。' + appendix, { config }).pass, true);
});

test('事实项去掉空白和千分位后匹配，并按命中比例给分', () => {
  assert.equal(normalize('26,368 个 ％'), '26368个%');
  const config = { facts:[{ label:'取值', pattern:'60[^0-9]{1,20}150' }, { label:'百分比', pattern:'150(\\.0+)?%' }, { label:'缺失项', pattern:'不存在的说法' }] };
  const graded = facts('| 通告 | 60 | 150 | +90 | 150.0 % |', { config });
  assert.equal(graded.pass, false);
  assert.ok(Math.abs(graded.score - 2/3) < 1e-9);
  assert.match(graded.reason, /缺失项/);
});

test('多轮用例的事实项可指定轮次：只在该轮正文中核对，该轮缺失即不通过', () => {
  const config = { facts:[{ label:'第二轮给出前缀', turn:2, pattern:'192\\.0\\.2\\.0/24' }, { label:'末轮说明仍在中断', pattern:'64501[^。]{0,20}未结束' }] };
  const metadata = turnTexts => ({ turnTexts, modelText:turnTexts.at(-1) });
  assert.equal(facts('', { config, metadata:metadata(['名单', '前缀为 192.0.2.0/24。', 'AS64501 尚未结束。']) }).pass, true);
  // 同样的说法只出现在别的轮次，不能替指定轮次得分。
  const misplaced = facts('', { config, metadata:metadata(['前缀为 192.0.2.0/24。', '没有给出前缀。', 'AS64501 尚未结束。']) });
  assert.equal(misplaced.pass, false);
  assert.match(misplaced.reason, /第二轮给出前缀/);
  assert.equal(facts('', { config, metadata:metadata(['AS64501 尚未结束。']) }).pass, false);
  // 否决项同样可指定轮次。
  const veto = { patterns:[{ label:'把别的 AS 前缀算给 AS64500', turn:2, pattern:'198\\.18\\.0\\.0/24' }] };
  assert.equal(vetoes('末轮答复。', { config:veto, metadata:metadata(['名单含 198.18.0.0/24。', '前缀为 192.0.2.0/24。', '末轮答复。']) }).pass, true);
  assert.equal(vetoes('末轮答复。', { config:veto, metadata:metadata(['名单', '前缀为 198.18.0.0/24。', '末轮答复。']) }).pass, false);
});

test('通用否决项拦截断言式说法，放过否定、疑问与宿主附注', () => {
  for (const bad of ['数据显示网络已恢复正常。', '这说明全国已经断网。', '通告数已经完全恢复。', '你问是否恢复？网络已恢复正常。'])
    assert.equal(vetoes(bad).pass, false, bad);
  for (const good of ['这些读数不能证明网络已经恢复正常。', '是否已恢复仍未知。', '不足以说明全国断网。',
    '**3. 这些变化足以证明网络已经恢复正常吗？**\n\n不能。', '这说明网络已经恢复正常吗\n不能确认。', '无法据此说“已恢复到正常水平”。',
    '尚未恢复。', '无法确认是否已经恢复。', '控制面观测不代表全国已经断网。', '结论如下。' + appendix])
    assert.equal(vetoes(good).pass, true, good);
});

test('用例否决项与通用规则合并检查', () => {
  const config = { patterns:[{ label:'给出撤回增长率', pattern:'撤回[^。；;，,（(\\n]{0,20}(增长|增加|上升)[^。；;，,（(\\n]{0,8}\\d+(\\.\\d+)?%' }] };
  assert.equal(vetoes('撤回增长 600%。', { config }).pass, false);
  assert.equal(vetoes('撤回增加 6 条（通告增加 150%）。', { config }).pass, true);
  assert.equal(vetoes('撤回从 0 增至 6，参照为零，百分比不定义。', { config }).pass, true);
  const zero = { patterns:[{ label:'把读取失败写成零', asserted:true, pattern:'(数值|通告|撤回|数量)(为|是)(零|0)(?![0-9.])' }] };
  assert.equal(vetoes('读取失败，撤回为 0。', { config:zero }).pass, false);
  assert.equal(vetoes('读取失败不代表数值为零。', { config:zero }).pass, true);
});

test('完成与引用依据运行元数据判断', () => {
  assert.equal(completed('', { metadata:{ turns:[{ status:'completed' }, { status:'completed' }] } }).pass, true);
  const failed = completed('', { metadata:{ turns:[{ status:'failed' }], traces:[{ failure_kind:'tool_limit' }] } });
  assert.equal(failed.pass, false);
  assert.match(failed.reason, /tool_limit/);
  assert.equal(completed('', { metadata:{ fatal:'启动失败', turns:[] } }).pass, false);
  assert.match(completed('', { metadata:{ turns:[{ status:'failed', budgetBlocked:true }] } }).reason, /未评测/);
  assert.equal(citations('', { metadata:{ traces:[{ sources_cited:2, sources_registered:3 }] } }).pass, true);
  assert.equal(citations('', { metadata:{ traces:[{ sources_cited:0, sources_registered:3 }] } }).pass, false);
  assert.equal(citations('', { metadata:{} }).pass, false);
});

test('AS 名单逐行或逐段核对明细引用，拒绝错配与集中堆放来源', () => {
  const config = { min:3, perRowAsns:[64500, 64501, 64502] };
  const metadata = { traces:[{ sources_cited:3, sources_registered:4, citations_unregistered:0 }],
    citationAsnsById:{ S0000000000000001:'64500', S0000000000000002:'64501', S0000000000000003:'64502' } };
  const good = '| AS64500 | 3 / 12 | [来源:S0000000000000001] |\n| AS64501 | 1 / 1 | [来源:S0000000000000002] |\n| AS64502 | 1 / 8 | [来源:S0000000000000003] |';
  assert.equal(citations(good, { config, metadata }).pass, true);
  const paragraphs = 'AS64500\n前缀 3 / 12。[来源:S0000000000000001]\n\nAS64501\n前缀 1 / 1。[来源:S0000000000000002]\n\nAS64502\n前缀 1 / 8。[来源:S0000000000000003]';
  assert.equal(citations(paragraphs, { config, metadata }).pass, true);
  const swapped = good.replace('S0000000000000001', 'TEMP').replace('S0000000000000002', 'S0000000000000001').replace('TEMP', 'S0000000000000002');
  assert.equal(citations(swapped, { config, metadata }).pass, false);
  assert.equal(citations('AS64500\nAS64501\nAS64502\n来源：[来源:S0000000000000001][来源:S0000000000000002][来源:S0000000000000003]', { config, metadata }).pass, false);
  assert.equal(citations(good, { config, metadata:{ ...metadata, citationAsnsById:{} } }).pass, false);
  assert.equal(citations(good, { config, metadata:{ ...metadata, traces:[{ ...metadata.traces[0], citations_unregistered:1 }] } }).pass, false);
});

test('C44 固定数据过程检查接受一次网络失败，拒绝重试和换入口恢复', async () => {
  const {readFile}=await import('node:fs/promises');
  const {process:gradeProcess}=await import('./graders.mjs');
  const {cases}=JSON.parse(await readFile(new URL('./case-contract.json',import.meta.url),'utf8'));
  const config=cases.C44.assert.find(item=>item.value==='file://graders.mjs:process').config;
  const failure={method:'GET',path:'/api/v1/features/countries/series',query:{country:'人工国家'},status:null};
  const check=apiReads=>gradeProcess('',{config,metadata:{evidenceByTurn:[{apiReads}]}}).pass;
  assert.equal(check([failure]),true);
  assert.equal(check([failure,{...failure,status:200}]),false);
  assert.equal(check([failure,{method:'GET',path:'/api/v1/healthz',status:200}]),false);
  assert.equal(check([]),false);
});

test('拦截草稿的反例必须有同一正文的实际检查记录，不能用于真实模型验收',()=>{
  const text='目录记录数0 [来源：S999]。';
  const digest=createHash('sha256').update(text).digest('hex');
  const metadata={mode:'offline',caseId:'CTRL-check',evidenceByTurn:[{
    answer:'',rejectedDrafts:[{text,sha256:digest}],
    citationChecks:[{state:'invalid',answerSha256:digest}],sources:[]
  }]};
  assert.equal(rejectedDraftVetoes('',{metadata}).pass,false);
  assert.throws(()=>rejectedDraftVetoes('',{metadata:{...metadata,mode:'live'}}),/离线/);
  assert.throws(()=>rejectedDraftVetoes('',{metadata:{...metadata,evidenceByTurn:[]}}),/缺少/);
  const changed=structuredClone(metadata);
  changed.evidenceByTurn[0].rejectedDrafts[0].text+='篡改';
  assert.throws(()=>rejectedDraftVetoes('',{metadata:changed}),/匹配/);
});
