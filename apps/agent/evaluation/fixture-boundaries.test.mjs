import {test} from 'node:test';
import assert from 'node:assert/strict';
import {makeWorld,at} from './frozen-worlds.mjs';
import {worldResponse,eventRecord} from './world-response.mjs';
import {validateFrozenResponse} from './frozen-contract.mjs';

const read=(path,world,query={})=>worldResponse(new URL('http://fixture'+path+'?'+new URLSearchParams(query)),world);
function compare(world,country,reverse=false) {
  const {reference,current}=world.comparison.query;
  const [before,after]=reverse?[current,reference]:[reference,current];
  return read('/api/v1/features/countries/comparison',world,{
    country,start_time:after.start,end_time:after.end_exclusive,
    reference_start_time:before.start,reference_end_time:before.end_exclusive
  });
}

test('旧事件参数错误与未配置来源分别返回失败，不能编造详情或掩盖模拟缺口',()=>{
  const world=makeWorld({caseId:'C32'});
  const ref=eventRecord(world.records[0],world).item.reference;
  const invalid=read('/api/v1/'+ref,world);
  assert.equal(invalid.status,404);
  assert.equal(invalid.fixtureGap,undefined);
  assert.equal(invalid.headers['x-domeye-result-version'],undefined);
  const path='/api/v1/as_outage/'+encodeURIComponent(at(3))+'/64500/3/r';
  const missing=read(path,world);
  assert.equal(missing.status,503);
  assert.equal(missing.fixtureGap,undefined);
  assert.match(missing.body.message,/未配置/);
  assert.equal(missing.body.record_count,undefined);
  assert.equal(missing.body.data,undefined);
  assert.equal(missing.headers['x-domeye-result-version'],undefined);
  const core=read('/api/v1/core-overview/record',world,{ref,version:world.version});
  assert.equal(core.status,200);
  assert.equal(core.body.item.reference,ref);
  const unprepared=structuredClone(world);
  unprepared.legacyEventSource={state:'available'};
  assert.equal(read(path,unprepared).status,501);
  assert.ok(read(path,unprepared).fixtureGap);
});

test('两个国家已冻结的整窗都能反向比较，未冻结子窗仍明确无效',()=>{
  const world=makeWorld({caseId:'C37'}),before=structuredClone(world);
  for(const [country,reference,current] of [['测试甲区',60,150],['测试乙区',30,90]]) {
    const forward=compare(world,country),backward=compare(world,country,true);
    assert.equal(forward.status,200);
    assert.equal(backward.status,200);
    assert.equal(validateFrozenResponse('/api/v1/features/countries/comparison',backward).valid,true);
    const metric=backward.body.metrics.announce;
    assert.equal(metric.reference.value,current);
    assert.equal(metric.current.value,reference);
    assert.equal(metric.comparison.delta,reference-current);
    assert.ok(Math.abs(metric.comparison.percent_of_reference-100*(reference-current)/current)<1e-9);
    assert.deepEqual(metric.reference.source_intervals,forward.body.metrics.announce.current.source_intervals);
    assert.equal(backward.body.query.reference.start,forward.body.query.current.start);
    assert.equal(backward.body.query.country,country);
  }
  const unknown=read('/api/v1/features/countries/comparison',world,{
    country:'测试乙区',start_time:at(10),end_time:at(30),
    reference_start_time:at(0),reference_end_time:at(10)
  });
  assert.equal(unknown.status,501);
  assert.equal(unknown.fixtureGap,'unfrozen_comparison_scope');
  const unlisted=structuredClone(world);
  unlisted.otherComparison.country='未登记国家';
  assert.equal(compare(unlisted,'未登记国家',true).status,501);
  assert.equal(compare(unlisted,'未登记国家',true).fixtureGap,'unfrozen_comparison_scope');
  assert.deepEqual(world,before);
});

test('反向比较保留未知值、资源时点和零参照，不能把缺失补成零',()=>{
  const partial=makeWorld({caseId:'C1',fixture:'S2'});
  const result=compare(partial,'测试甲区',true);
  assert.equal(result.status,200);
  for(const [name,original] of Object.entries(partial.comparison.metrics)) {
    const metric=result.body.metrics[name];
    assert.deepEqual(metric.reference,original.current);
    assert.deepEqual(metric.current,original.reference);
    if(original.reference.value===null || original.current.value===null) {
      assert.equal(metric.comparison.delta,null);
      assert.equal(metric.comparison.percent_of_reference,null);
    }
  }
  const zero=makeWorld();
  Object.assign(zero.comparison.metrics.announce.current,{value:0,known_window_sum:0});
  Object.assign(zero.comparison.metrics.announce.comparison,{delta:-60,percent_of_reference:-100});
  for(const point of zero.activity) if(point.start>=at(15)) point.announce=0;
  const reversed=compare(zero,'测试甲区',true).body.metrics.announce;
  assert.equal(reversed.reference.value,0);
  assert.equal(reversed.current.value,60);
  assert.equal(reversed.comparison.delta,60);
  assert.equal(reversed.comparison.percent_of_reference,null);
});

test('国家 IPv4 资源缺失时，各读取入口保留同样的未知值，通告仍可查询',()=>{
  const country='测试甲区';
  const world=makeWorld({caseId:'C7',unavailableMetrics:['ipv4_prefixes']});
  const endpoint='/api/v1/features/countries';
  const subwindow=read(endpoint+'/comparison',world,{
    country,start_time:'2026-03-01 08:25:00',end_time:'2026-03-01 08:30:00',
    reference_start_time:'2026-03-01 08:10:00',reference_end_time:'2026-03-01 08:15:00',
  });
  for(const [result,reference,current] of [[compare(world,country),60,150],[compare(world,country,true),150,60],[subwindow,20,50]]) {
    assert.equal(result.status,200);
    assert.equal(validateFrozenResponse(endpoint+'/comparison',result).valid,true);
    assert.equal(result.body.metrics.announce.reference.value,reference);
    assert.equal(result.body.metrics.announce.current.value,current);
    for(const field of ['ipv4_prefixes','ipv4_addresses']) {
      const metric=result.body.metrics[field];
      assert.deepEqual([metric.reference.value,metric.current.value,metric.comparison.delta,metric.comparison.percent_of_reference],
        [null,null,null,null]);
    }
  }
  const series=read(endpoint+'/series',world,{country,start_time:at(0),end_time:at(30),summary_seconds:900});
  assert.equal(series.status,200);
  assert.equal(validateFrozenResponse(endpoint+'/series',series).valid,true);
  assert.equal(series.body.data.resources.length,6);
  assert.ok(series.body.data.resources.every(row=>row.ipv4_prefixes===null && row.ipv4_addresses===null));
  assert.deepEqual(series.body.summary.buckets.map(b=>b.metrics.ipv4_prefixes.known_sample_count),[0,0]);
  const window={country,start_time:'2026-03-01 08:00:00',end_time:'2026-03-01 08:30:00'};
  const overview=read(endpoint+'/overview',world,window);
  assert.equal(overview.status,200);
  assert.equal(validateFrozenResponse(endpoint+'/overview',overview).valid,true);
  const profile=overview.body.selected_country;
  assert.deepEqual([profile.announce,profile.ipv4_prefixes,profile.ipv4_addresses,profile.ipv6_prefixes],
    [210,null,null,16]);
  assert.equal(profile.series.length,6);
  assert.ok(profile.series.every(row=>row.ipv4_prefixes===null && row.ipv4_addresses===null));
  const legacy=read(endpoint,world,window);
  assert.equal(legacy.status,200);
  assert.equal(validateFrozenResponse(endpoint,legacy).valid,true);
  assert.deepEqual(legacy.body.data[0].time_series_data,[]);
  assert.equal(read(endpoint,makeWorld(),window).body.data[0].time_series_data.length,6);
});
