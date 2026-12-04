import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {citationIssues,formatRegisteredCitations} from './citations.mjs';
import {addressCountRevision} from './resource-citations.mjs';
import {countryEventRevision} from './country-event-citations.mjs';

const record=(asn,id)=>{
  const ref=`as_outage/2026-03-01 08:00:00/${asn}/1/r`;
  return {id,kind:'api',text:JSON.stringify({
    receipt:{status:200,request:{path:'/api/v1/core-overview/record',query:{ref}}},
    response:{status:200,body:{state:'available',item:{kind:'as_outage',object:String(asn),reference:ref}}}
  })};
};
const sources=[record(64500,'S0000000000000001'),record(64501,'S0000000000000002')];
const refs=sources.map(source=>`[来源:${source.id}]`);
const header='| ASN | 网络名称 | 中断开始 |\n| --- | --- | --- |\n';
const table=(first='',second='')=>header+`| AS64500 | A | 08:00 ${first} |\n| AS64501 | B | 08:00 ${second} |`;

test('接口名和普通英文字段不被当成引用，包括完整可用接口目录',async()=>{
  const spec=JSON.parse(await readFile(new URL('../data/openapi-unified.json',import.meta.url),'utf8'));
  const operations=Object.values(spec.paths).flatMap(path=>Object.values(path))
    .map(operation=>operation.operationId).filter(Boolean);
  assert.ok(operations.includes('queryResourceStatistics'));
  for(const name of operations){
    for(const text of [name,`可调用 ${name}。`,`**${name}**`,`[${name}](#api)`])
      assert.deepEqual(citationIssues(text,[]),[],text);
  }
  for(const name of ['sourceStatistics','sourceStatus','citationStyle','resourceSummary'])
    assert.deepEqual(citationIssues(`字段 ${name} 可用于代码。`,[]),[],name);
});

test('英文引用需要独立标签和分隔符，明确的错误引用仍被检查',()=>{
  const id=sources[0].id;
  for(const label of ['source','SOURCE','citation','CITATION']){
    for(const separator of [':','：',' ',': ','\n']){
      const text=`依据 ${label}${separator}${id}。`;
      assert.deepEqual(citationIssues(text,sources).map(issue=>issue.id),[id],text);
    }
  }
  for(const text of [`来源${id}`,`（source:${id}）`,`[citation:${id}]`,'[来源:S…]',
    '[来源:S000000000000000f]'])assert.equal(citationIssues(text,sources).length,1,text);
  assert.deepEqual(citationIssues(refs[0],sources),[]);
});

test('正文、代码示例与机器引用分开解析，格式整理也不能改写代码',()=>{
  const example='[来源:S…]';
  const code=`[citation:${sources[0].id}]`;
  for(const text of [
    '[sourceStatistics](#api) 与 [citationStyle](#field) 是名称。',
    `引用示例为 \`${example}\`，应复制工具给出的真实标记。`,
    `\`\`\`text\n${example}\n${code}\n\`\`\``,
    'source Statistics 与 citation Style 是普通词语。',
    'source: Statistics、citation: Style 与 来源：Science 是普通出处或字段说明。',
  ])assert.deepEqual(citationIssues(text,sources),[],text);
  const text=`代码 \`${code}\`，正文 ${code}。`;
  assert.equal(formatRegisteredCitations(text,sources).text,`代码 \`${code}\`，正文 ${refs[0]}。`);
  const mixed=`[来源:\`${sources[0].id}\`]`;
  assert.equal(formatRegisteredCitations(mixed,sources).text,mixed,'无法规范的混合标记不得改写内部代码');
  const suffix=`[来源:${sources[0].id}\`示例\`]`;
  assert.equal(formatRegisteredCitations(suffix,sources).text,suffix,'不能通过忽略代码内容补出一个有效引用');
  for(const marker of ['[S999]','[source:S999]','来源：S999','[来源 S999]',example])
    assert.equal(citationIssues(`正文 ${marker}`,sources).length,1,marker);
});

test('英文 citation 明确表示引用，不能当作普通编号跳过检查',()=>{
  for (const label of ['citation','CITATION']) {
    const issues=citationIssues(`记录为0。[${label}:${sources[0].id}]`,sources);
    assert.ok(issues.some(issue=>issue.id===sources[0].id && issue.canonical===false));
  }
  assert.deepEqual(citationIssues('窗口S1与S2只是本次比较的标签。',sources),[]);
});

test('只规范已登记的完整编号，未知编号和引用对象错配仍会被检查',()=>{
  const [first,second]=sources;
  const missing='S000000000000000f';
  const text=`【来源：${first.id}】 [citation:${missing}] [source:${first.id}】 [来源:${second.id}a]`;
  assert.deepEqual(formatRegisteredCitations(text,sources),{
    text:text.replace(`【来源：${first.id}】`,refs[0]),sourceIds:[first.id]
  });
  const english=`[citation:${first.id}]`;
  assert.equal(formatRegisteredCitations(english,[{...first,truncated:true}]).text,english);
  assert.equal(formatRegisteredCitations(english,[{...first,valid:false}]).text,english);
  assert.deepEqual(citationIssues(
    formatRegisteredCitations(table(`[citation:${second.id}]`,english),sources).text,sources),[
    {kind:'as_detail',asn:'64500'},{kind:'as_detail',asn:'64501'}
  ]);
});

test('AS 明细分别对应实际记录；集中引用不能替代每个 AS 的对应关系',()=>{
  assert.deepEqual(citationIssues(table(...refs),sources),[]);
  assert.deepEqual(citationIssues(table()+`\n\n${refs.join('')}`,sources),[{kind:'as_detail',asn:'64500'}]);
  assert.deepEqual(citationIssues(table(refs[1],refs[0]),sources),[
    {kind:'as_detail',asn:'64500'},{kind:'as_detail',asn:'64501'}
  ]);
  const explicit=table()+`\n\nAS64500 见明细 ${refs[0]}。\nAS64501 见明细 ${refs[1]}。`;
  assert.deepEqual(citationIssues(explicit,sources),[]);
});

test('其他表格、未取得的明细及不完整来源不按 AS 明细表补造引用',()=>{
  assert.deepEqual(citationIssues(table(),[]),[]);
  for (const change of [{truncated:true},{complete:false},{valid:false},{text:'invalid JSON'}])
    assert.deepEqual(citationIssues(table(),sources.map(source=>({...source,...change}))),[]);
  for (const field of ['IPv4 资源','活动次数','中断次数']) {
    const text=`| ASN | 网络名称 | ${field} |\n| --- | --- | --- |\n| AS64500 | A | 8 |\n| AS64501 | B | 6 |`;
    assert.deepEqual(citationIssues(text,sources),[]);
  }
});

test('前缀明细和全未知行不要求借用 AS 中断记录作为依据',()=>{
  const prefix={id:'S0000000000000003',kind:'api',text:'前缀记录，实际内容由接口提供。'};
  const text='| ASN | 网络名称 | 中断前缀 |\n| --- | --- | --- |\n'+
    `| AS64500 | A | 192.0.2.0/24 [来源:${prefix.id}] |\n`+
    `| AS64501 | B | 2001:db8::/48 [来源:${prefix.id}] |`;
  assert.deepEqual(citationIssues(text,[...sources,prefix]),[]);
  const unknown=header+'| AS64500 | 未知 | 未取得 |\n| AS64501 | 未知 | 未知 |';
  assert.deepEqual(citationIssues(unknown,sources),[]);
});

test('AS 汇总明细附带前缀示例时仍检查引用；常见 Markdown 字体不改变 ASN',()=>{
  const mixed='| ASN | 网络名称 | 中断开始 | 中断前缀数 | 前缀示例 |\n| --- | --- | --- | --- | --- |\n'+
    '| AS64500 | A | 08:00 | 3 | 192.0.2.0/24 |\n| AS64501 | B | 08:00 | 1 | 2001:db8::/48 |\n'+refs.join('');
  assert.deepEqual(citationIssues(mixed,sources),[{kind:'as_detail',asn:'64500'}]);
  const styled=table(refs[1],refs[1]).replace('| ASN |','| **ASN** |').replaceAll('AS64500','`AS64500`');
  assert.deepEqual(citationIssues(styled,sources),[{kind:'as_detail',asn:'64500'}]);
});

test('两种地址量的引用不能证明同一前缀或实际差额的归因',()=>{
  const api=(id,path,body)=>({id,kind:'api',text:JSON.stringify({
    receipt:{status:200,request:{path}},response:{status:200,body}
  })});
  const feature=api('S0000000000000004','/api/v1/features/countries/series',{
    metadata:{measurement:{ipv4_addresses:'ipv4_24_union_blocks_x256'}},
    data:{resources:[{ipv4_addresses:256}]}
  });
  const sample=api('S0000000000000005','/api/v1/country-samples',{
    points:[{sample:{resources:{ipv4_addresses:'128'}}}]
  });
  const intro=`Feature 地址量为 256 个地址。[来源:${feature.id}] 国家采样为 128 个地址。[来源:${sample.id}]`;
  const limit='Feature 响应没有返回它统计的前缀名单，无法核实本次差额由哪些前缀造成。';
  for(const claim of [
    '两个入口读到的都是同一条可见前缀。',
    '这次两边都只有这一条前缀。',
    '两边同一个 08:15 时点下都是 1 条前缀。',
    '因此 256−128=128 的差额，就是 /25 被 /24 覆盖块规则放大出来的部分。',
    '差额来自把 /25 按整块 /24 折算的规则。',
    '这个差值不是成员范围不同造成的。',
    '采样名单只有一条 192.0.2.0/25。这个 /25 落在同一个 /24 覆盖块内，Feature 按 1×256 记为 256。',
    '因此差值 128（256−128）正好是“一个 /24 块”与“一个 /25 的真实地址数”的差。',
    '差额是把这条 /25 按整块 /24 折算出来的。',
    '两个数差 128，原因是算法口径不同，不是时点或成员不同。',
  ]) assert.deepEqual(citationIssues(intro+claim+limit,[feature,sample]),[{kind:'resource_attribution'}],claim);
  for(const statement of [
    '两个数的算法不同。假如两边都统计一个 /25，换算可以是 256 对 128；这个例子不代表本次的名单。'+limit,
    '例如两边都统计一个 /25，这个 /25 在 Feature 按 /24 计为 256 个地址。'+limit,
    '若两边统计的是同一条前缀，可以对照计算方式；当前无法确认是否相同。',
    '缺少 Feature 的前缀名单，不能认定两边用了同一批前缀。',
    '两项相差 128。Feature 只给出块数、没有前缀名单，无法确认这次差额由哪些前缀造成。',
    '两边时点和交付版本相同。国家采样看到一个 /25，仅说明该样本的成员。',
  ]) assert.deepEqual(citationIssues(intro+statement,[feature,sample]),[],statement);
  for (const incomplete of [
    '两项相差 128。用不同方法计数，两项不必相等。',
    '两项相差 128。Feature 响应没有返回前缀名单。',
    '两项相差 128。无法核实差额由哪些前缀造成。',
  ]) assert.deepEqual(citationIssues(intro+incomplete,[feature,sample]),[{kind:'resource_attribution'}],incomplete);
  assert.deepEqual(citationIssues(intro+'两边都是同一条前缀。',[feature,{...sample,valid:false}]),[]);
  assert.deepEqual(citationIssues(
    `Feature 地址量为 256 个地址。[来源:${feature.id}] 两边都是同一条前缀。`,[feature,sample]),[]);
});

test('改写材料只使用本轮同一版本和时点的精确读数与已经查到的定义',()=>{
  const api=(id,path,body)=>({id,kind:'api',text:JSON.stringify({
    receipt:{status:200,request:{path}},response:{status:200,body}
  })});
  const timezone='Asia/Shanghai',at='2026-07-08T02:45:00Z', version='v1',collector='collector';
  const feature=api('S0000000000000006','/api/v1/features/countries/series',{
    query:{country:'测试乙区',timezone},metadata:{version,collector_id:collector,
      interpretation_version:'country-feature-series/v4',measurement:{ipv4_addresses:'ipv4_24_union_blocks_x256'}},
    data:{resources:[{at,ipv4_prefixes:3,ipv4_addresses:768}]}
  });
  const sampleBody={country:'BB',timezone,version,source:{collector},schema:'country-samples/v1',state:'available',
    points:[{at:'2026-07-08T10:45:00+08:00',sample:{state:'available',quality:'complete',resources:{ipv4_addresses:'364'}}}]};
  const sample=body=>api('S0000000000000007','/api/v1/country-samples',body);
  const docs=[
    {id:'S0000000000000008',kind:'document',locator:'domeye@x:docs/usage/metrics/resources.md:L1-L40',text:'/24 覆盖块乘以 256。'},
    {id:'S0000000000000009',kind:'document',locator:'domeye@x:docs/usage/metrics/country-samples.md:L1-L43',text:'确认可见前缀的精确地址并集。'}
  ];
  const text=addressCountRevision([feature,sample(sampleBody)],docs);
  assert.match(text,/10:45:00（北京时间）.*测试乙区.*3 个 \/24.*768/);
  assert.match(text,/国家采样（BB）.*364/);
  assert.deepEqual(citationIssues(text,[feature,sample(sampleBody),...docs]),[]);
  for (const update of [
    s=>s.version='v2',
    s=>s.points[0].at='2026-07-08T10:50:00+08:00',
    s=>s.points[0].sample.resources.ipv4_addresses=null,
    s=>s.points.push({...s.points[0]}),
  ]) {
    const body=structuredClone(sampleBody);update(body);
    assert.equal(addressCountRevision([feature,sample(body)],docs),'');
  }
  assert.equal(addressCountRevision([feature,sample(sampleBody)],docs.slice(0,1)),'');
});

test('国家事件的最后观察和数据覆盖分别核对，不扩张持续时长',()=>{
  const at='2026-07-08T03:20:00Z', onset='2026-07-08T03:03:00Z', end='2026-07-08T03:40:00Z';
  const version='v', ref='country_outage/乙区', id='S000000000000000a';
  const api=(changes={})=>({id,kind:'api',text:JSON.stringify({
    receipt:{status:200,request:{path:'/api/v1/core-overview/record',query:{version,ref}}},
    response:{status:200,body:{state:'available',version,metadata:{interpretation_version:'completed-file-results/v2',
      data_profile:{timezone:'Asia/Shanghai'}},item:{reference:ref,kind:'country_outage',
      country_incident:{schema_version:'country-outage-incident/v2',duration_state:'lower_bound',
        onset_at:onset,observation_end_at:at},
      lifecycle:{state:'ongoing',basis:'country_incident',observed_at:at,data_end_exclusive:end,...changes}}}}
  })});
  const source=api(), cite=`[来源:${id}]`;
  for (const claim of [
    '截至交付截止的 11:40，该事件仍未结束。',
    '因此该事件的状态只能确认到这个数据截止时间为止。',
    '该事件至少持续 37 分钟。',
  ]) assert.deepEqual(citationIssues(claim+cite,[source]),[{kind:'event_observation'}],claim);
  for (const text of [
    '这条事件在 11:20 最后一次被观察到，当时仍未关闭；数据覆盖到 11:40。',
    '截至 11:40 是否仍未结束，现有数据不能证明。',
    '不能断定这次中断至少持续 37 分钟。',
    countryEventRevision([source]),
  ]) assert.deepEqual(citationIssues(text+cite,[source]),[],text);
  assert.match(countryEventRevision([source]),/11:20:00.+17 分钟.+11:40:00.+无法确认/);
  for (const item of [api({state:'ended'}),api({observed_at:end}),{...source,truncated:true}])
    assert.equal(countryEventRevision([item]),'');
});
