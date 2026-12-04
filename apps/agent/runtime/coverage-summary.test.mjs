import {test} from 'node:test';
import assert from 'node:assert/strict';
import {coverageSummary} from './coverage-summary.mjs';
import {finalizationContext} from './chat-finalization.mjs';

const span = (start, end_exclusive) => ({start, end_exclusive});
const day = span('2026-02-28T16:00:00Z', '2026-03-01T16:00:00Z');
const halfHour = span('2026-03-01T00:00:00Z', '2026-03-01T00:30:00Z');
function source({query=day, intervals=[halfHour], state='partial', timezone='Asia/Shanghai'}={}) {
  return {id:'Sfixture', kind:'api', text:JSON.stringify({receipt:{status:200, request:{method:'GET', path:'/api/v1/core-overview'}},
    response:{status:200, body:{state:'available', query, metadata:{interpretation_version:'completed-file-results/v2',
      data_profile:{timezone}, query_coverage:{state, intervals}, result_delivery:{...day, intervals:[day]}}}}})};
}

test('半小时覆盖保留前后两个缺口，23.5 小时合计不归给后半天', () => {
  const evidence = source(), before = JSON.stringify(evidence), result = coverageSummary(evidence);
  assert.equal(result.requested.durationText, '24小时');
  assert.deepEqual(result.covered.map(v => v.durationText), ['30分钟']);
  assert.deepEqual(result.uncovered.map(v => [v.start, v.endExclusive, v.durationText]), [
    ['2026-03-01 00:00:00 UTC+08:00', '2026-03-01 08:00:00 UTC+08:00', '8小时'],
    ['2026-03-01 08:30:00 UTC+08:00', '2026-03-02 00:00:00 UTC+08:00', '15小时30分钟'],
  ]);
  assert.equal(result.uncoveredDuration, '23小时30分钟');
  assert.equal(JSON.stringify(evidence), before);
});

test('只按实际区间裁剪合并，交付首尾和记录数量不填补内部缺口', () => {
  const result = coverageSummary(source({intervals:[
    span('2026-03-01T03:00:00Z','2026-03-02T00:00:00Z'),
    span('2026-03-01T00:20:00Z','2026-03-01T01:00:00Z'), halfHour,
    span('2026-02-27T00:00:00Z','2026-02-28T18:00:00Z'),
    span('2026-03-01T01:00:00Z','2026-03-01T02:00:00Z'),
  ]}));
  assert.deepEqual(result.covered.map(v=>v.durationText), ['2小时','2小时','13小时']);
  assert.deepEqual(result.uncovered.map(v=>v.durationText), ['6小时','1小时']);
  assert.equal(result.uncoveredDuration,'7小时');
});

test('有明确覆盖状态才能区分全覆盖与无覆盖；空缺不自动算零', () => {
  const full = coverageSummary(source({intervals:[day], state:'complete'}));
  assert.deepEqual(full.uncovered,[]); assert.equal(full.uncoveredDuration,'0秒');
  const none = coverageSummary(source({intervals:[], state:'none'}));
  assert.deepEqual(none.covered,[]); assert.equal(none.uncoveredDuration,'24小时');
  for (const changes of [{intervals:undefined},{intervals:null},{intervals:[],state:'partial'},{intervals:[day],state:'none'}]) {
    const evidence = source(), raw = JSON.parse(evidence.text);
    Object.assign(raw.response.body.metadata.query_coverage,changes); evidence.text = JSON.stringify(raw);
    assert.equal(coverageSummary(evidence),undefined);
  }
});

test('跨日夏令时按绝对时间算时长，显示两端真实时区偏移', () => {
  const window = span('2026-03-08T00:00:00-06:00','2026-03-09T00:00:00-05:00');
  const result = coverageSummary(source({query:window, intervals:[window], state:'complete',timezone:'America/Chicago'}));
  assert.equal(result.requested.durationText,'23小时');
  assert.equal(result.requested.start,'2026-03-08 00:00:00 UTC-06:00');
  assert.equal(result.requested.endExclusive,'2026-03-09 00:00:00 UTC-05:00');
});

test('不支持的来源、状态和时间信息只保留原文，不产生确定的覆盖说明', () => {
  const mutations = [
    s=>{s.kind='document';}, s=>{s.truncated=true;}, s=>{s.text='非 JSON';},
    (_s,r)=>{r.receipt.status=500;}, (_s,r)=>{r.response.status=500;},
    (_s,r)=>{r.response.body.state='unavailable';}, (_s,r)=>{r.response.body.metadata.interpretation_version='other';},
    (_s,r)=>{delete r.response.body.metadata.query_coverage;},
    (_s,r)=>{r.response.body.metadata.data_profile.timezone='不存在';},
    (_s,r)=>{delete r.response.body.metadata.data_profile.timezone;},
    (_s,r)=>{r.response.body.query.start='2026-03-01 00:00:00';},
    (_s,r)=>{r.response.body.query.start='2026-02-30T00:00:00Z';},
    (_s,r)=>{r.response.body.metadata.query_coverage.intervals=[span(halfHour.end_exclusive,halfHour.start)];},
  ];
  for (const mutate of mutations) {
    const evidence=source(), raw=JSON.parse(evidence.text); mutate(evidence,raw);
    if(evidence.text!=='非 JSON')evidence.text=JSON.stringify(raw);
    assert.equal(coverageSummary(evidence),undefined);
  }
});

test('收尾只给本轮可用来源附时间说明，保留原文、引用和完整来源预算', () => {
  const evidence=source();
  const build = canUseSource => finalizationContext({systemPrompt:'原有答复规则',turn:{question:'覆盖多久',sources:[evidence]},canUseSource});
  const allowed=JSON.parse(build(()=>true).context.messages.at(-1).content);
  assert.equal(allowed.sources[0].text,evidence.text);
  assert.equal(allowed.sources[0].citation,'[来源:Sfixture]');
  assert.equal(allowed.sources[0].coverageSummary.uncoveredDuration,'23小时30分钟');
  assert.deepEqual(JSON.parse(build(()=>false).context.messages.at(-1).content).sources,[]);
  evidence.text=JSON.stringify({...JSON.parse(evidence.text), extra:'长'.repeat(48000)});
  assert.deepEqual(build(()=>true).excluded,['Sfixture']);
});
