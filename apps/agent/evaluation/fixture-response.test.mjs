// 中文伪代码：先发现国家和版本，随后按两窗取数；核验错误时间和故障不泄漏可用数值。
import {test,mock} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {fixtureResponse} from './fixture-response.mjs';
test('真实模型试验的目录和比较入口满足同一合成绑定',async()=>{
  for(const id of ['S1','S2']) {
    const fixture=JSON.parse(await readFile(new URL(`../fixtures/comparison-${id}.json`,import.meta.url),'utf8'));
    const directory=fixtureResponse(new URL('http://fixture/api/v1/core-overview?start_time=2026-03-01%2008:00:00&end_time=2026-03-01%2009:00:00'),fixture);
    const url=new URL('http://fixture/api/v1/features/countries/comparison');
    url.searchParams.set('country',directory.body.metadata.countries[0]);
    url.searchParams.set('version',directory.body.version);
    for(const [prefix,window] of [['',fixture.query.current],['reference_',fixture.query.reference]]) {
      url.searchParams.set(prefix+'start_time',window.start.replace('T',' ').slice(0,19));
      url.searchParams.set(prefix+'end_time',window.end_exclusive.replace('T',' ').slice(0,19));
    }
    const comparison=fixtureResponse(url,fixture);
    assert.equal(comparison.status,200);assert.deepEqual(comparison.body,fixture);
    assert.equal(comparison.headers['x-domeye-result-version'],directory.body.version);
    const unavailable=fixtureResponse(url,fixture,{failure:true});
    assert.equal(unavailable.status,503);assert.equal(unavailable.body.metrics,undefined);
    url.searchParams.set('start_time','2026-03-01 00:00:00');
    assert.equal(fixtureResponse(url,fixture).status,400);
    assert.equal(fixtureResponse(new URL('http://fixture/api/v1/unknown'),fixture).status,404);
  }
});
test('合成目录可通过真实业务工具完成发现到取数',async()=>{
  let fixture;
  const server=createServer((req,res)=>{
    const response=fixtureResponse(new URL(req.url,'http://fixture'),fixture);
    res.writeHead(response.status,response.headers);res.end(JSON.stringify(response.body));
  }).listen(0,'127.0.0.1');await once(server,'listening');
  const docsMock=mock.module(new URL('../docs.mjs',import.meta.url).href,{namedExports:{createDocs:async()=>async()=>({results:[]})}});
  let registered;
  try {
    const {createTools}=await import('../tools.mjs?quality-fixture');
    registered=await createTools({apiBaseUrl:`http://127.0.0.1:${server.address().port}`,specFile:'openapi-three-day.json'});
    const execute=registered.tools.find(tool=>tool.name==='execute');
    let knownVersion;
    for(const id of ['S1','S2']) {
      fixture=JSON.parse(await readFile(new URL(`../fixtures/comparison-${id}.json`,import.meta.url),'utf8'));
      registered.beginTurn();
      const result=await execute.execute(id,{code:`async()=>{
        const fixture=${JSON.stringify(fixture.query)};
        const time=value=>value.replace('T',' ').slice(0,19);
        const window={start_time:time(fixture.current.start),end_time:time(fixture.current.end_exclusive),
          ...${JSON.stringify(knownVersion?{version:knownVersion}:{})}};
        const directory=await domeye.api.getCoreOverview(window);
        return await domeye.api.compareCountryWindows({...window,country:directory.body.metadata.countries[0],
          version:directory.body.version,reference_start_time:time(fixture.reference.start),
          reference_end_time:time(fixture.reference.end_exclusive)});
      }`});
      assert.equal(result.details.status,200);assert.deepEqual(result.details.body,fixture);
      assert.equal(JSON.parse(result.content[1].text).requestControl.responses.length,2);
      knownVersion=result.details.body.metadata.version;
    }
  } finally {
    await registered?.close();docsMock.restore();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  }
});
test('AS 中断名单：目录按窗口与级别列出，详情须带列表版本，时间以 UTC 返回',async()=>{
  const fixture=JSON.parse(await readFile(new URL('../fixtures/comparison-S1.json',import.meta.url),'utf8'));
  const outages=JSON.parse(await readFile(new URL('../fixtures/as-outage-A1.json',import.meta.url),'utf8'));
  const listing=fixtureResponse(new URL('http://fixture/api/v1/core-overview?country=测试甲区&kind=as_outage&start_time=2026-03-01%2008:00:00&end_time=2026-03-01%2008:30:00'),fixture,{outages});
  assert.equal(listing.status,200);
  assert.deepEqual(listing.body.events.items.map(item=>[item.object,item.level,item.lifecycle.state]),[['64500','high','ended'],['64501','middle','ongoing'],['64502','low','ended']]);
  assert.equal(listing.body.events.items[0].start_time,'2026-03-01T00:03:00Z');
  assert.deepEqual(listing.body.events.items[1].end_time,{state:'unknown',value:null,precision:null});
  assert.equal(listing.body.events.items[2].address_family,'ipv6');
  // 未绑定 AS 记录的用例，目录仍是原来的最小响应。
  assert.equal(fixtureResponse(new URL('http://fixture/api/v1/core-overview?kind=as_outage'),fixture).body.events,undefined);
  const narrow=fixtureResponse(new URL('http://fixture/api/v1/core-overview?kind=as_outage&start_time=2026-03-01%2008:15:00&end_time=2026-03-01%2008:30:00&sort=time'),fixture,{outages});
  assert.deepEqual(narrow.body.events.items.map(item=>item.object),['64502']);
  const record=(ref,version)=>{
    const url=new URL('http://fixture/api/v1/core-overview/record');
    url.searchParams.set('ref',ref);
    if(version)url.searchParams.set('version',version);
    return fixtureResponse(url,fixture,{outages});
  };
  const second=listing.body.events.items[1];
  const detail=record(second.reference,listing.body.version);
  assert.equal(detail.status,200);
  assert.deepEqual(detail.body.item,second);
  assert.equal(detail.body.record.content_version,second.content_version);
  assert.deepEqual(detail.body.record.record.common.summary,{state:'unknown',value:null});
  assert.deepEqual(detail.body.record.record.details.outage_prefixes.value,['198.18.0.0/24']);
  assert.equal(record(second.reference).status,400);
  assert.equal(record(second.reference,'other').status,409);
  assert.equal(record('as_outage/x',listing.body.version).status,404);
  // 带时区的 ISO 时间与本地秒级时间等价；无法解析或终点不晚于起点时返回 400，不能使服务崩溃。
  const iso=fixtureResponse(new URL('http://fixture/api/v1/core-overview?kind=as_outage&start_time=2026-03-01T08:00:00%2B08:00&end_time=2026-03-01T00:30:00Z'),fixture,{outages});
  assert.deepEqual(iso.body.events.items.map(item=>item.object),['64500','64501','64502']);
  for(const query of ['start_time=已确定的请求开始&end_time=2026-03-01%2008:30:00','start_time=2026-03-01%2008:30:00&end_time=2026-03-01%2008:00:00','date=2026-13-01'])
    assert.equal(fixtureResponse(new URL('http://fixture/api/v1/core-overview?kind=as_outage&'+query),fixture,{outages}).status,400,query);
  // 冻结案例不提供单 ASN 档案，名称缺失时只能保留未知。
  assert.equal(fixtureResponse(new URL('http://fixture/api/v1/features/ases/overview?asn=64501'),fixture,{outages}).status,404);
});
test('AS 中断名单可经真实业务工具与请求策略完成目录到详情的取数',async()=>{
  const fixture=JSON.parse(await readFile(new URL('../fixtures/comparison-S1.json',import.meta.url),'utf8'));
  const outages=JSON.parse(await readFile(new URL('../fixtures/as-outage-A1.json',import.meta.url),'utf8'));
  const server=createServer((req,res)=>{
    const response=fixtureResponse(new URL(req.url,'http://fixture'),fixture,{outages});
    res.writeHead(response.status,response.headers);res.end(JSON.stringify(response.body));
  }).listen(0,'127.0.0.1');await once(server,'listening');
  const docsMock=mock.module(new URL('../docs.mjs',import.meta.url).href,{namedExports:{createDocs:async()=>async()=>({results:[]})}});
  let registered;
  try {
    const {createTools}=await import('../tools.mjs?as-outage-fixture');
    registered=await createTools({apiBaseUrl:`http://127.0.0.1:${server.address().port}`,specFile:'openapi-unified.json'});
    const execute=registered.tools.find(tool=>tool.name==='execute');
    registered.beginTurn();
    const result=await execute.execute('as',{code:`async()=>{
      const list=await domeye.request({method:'GET',path:'/api/v1/core-overview',query:{country:'测试甲区',kind:'as_outage',start_time:'2026-03-01 08:00:00',end_time:'2026-03-01 08:30:00'}});
      const details=await Promise.all(list.body.events.items.map(item=>domeye.request({method:'GET',path:'/api/v1/core-overview/record',query:{ref:item.reference,version:list.body.version}})));
      return details.map(detail=>({status:detail.status,asn:detail.body.item.object,summary:detail.body.record.record.common.summary.value}));
    }`});
    assert.deepEqual(result.details,[{status:200,asn:'64500',summary:'AS64500 EXAMPLE-NET-A'},{status:200,asn:'64501',summary:null},{status:200,asn:'64502',summary:'AS64502 EXAMPLE-NET-C'}]);
    assert.equal(JSON.parse(result.content[1].text).requestControl.responses.length,4);
  } finally {
    await registered?.close();docsMock.restore();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  }
});
