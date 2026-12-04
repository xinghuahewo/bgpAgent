import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld } from './frozen-worlds.mjs';
import { worldResponse } from './world-response.mjs';
import { validateFrozenResponse } from './frozen-contract.mjs';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const request = (world, path, query) => worldResponse(new URL('http://fixture' + path + '?' + new URLSearchParams(query)), world);
const window = { start_time:'2026-03-01 08:00:00', end_time:'2026-03-01 08:30:00' };

test('C4 国家统计源失败时相关替代接口一并失败，独立目录仍可读取',()=>{
  const world=makeWorld({caseId:'C4',failure:true});
  for (const path of ['/api/v1/features/countries','/api/v1/features/countries/series','/api/v1/features/countries/overview','/api/v1/features/countries/comparison']) {
    const query={...window,country:'测试甲区',reference_start_time:'2026-03-01 08:00:00',reference_end_time:'2026-03-01 08:15:00'};
    if (!path.endsWith('/comparison')) {
      delete query.reference_start_time;delete query.reference_end_time;
    }
    const result=request(world,path,query);
    assert.equal(result.status,503,path);
    assert.equal(JSON.stringify(result.body).includes('selected_country'),false,path);
    assert.equal(JSON.stringify(result.body).includes('27136'),false,path);
  }
  assert.equal(request(world,'/api/v1/core-overview',window).status,200);
  assert.equal(request(makeWorld({caseId:'C31'}),'/api/v1/features/countries/overview',{...window,country:'测试甲区'}).status,200);
});

test('C5 的网络名称在所有查询入口保持同一份原始事实，不补造缺失名称', () => {
  const world = makeWorld({ caseId:'C5', outages:'A1' });
  for (const [asn, name] of [['64500','EXAMPLE-NET-A'],['64501',''],['64502','EXAMPLE-NET-C']]) {
    const result = request(world, '/api/v1/features/ases/overview', {...window, asn});
    assert.equal(result.body.selected_asn.as_name, name);
    assert.equal(result.body.selected_asn.org_name, '');
    assert.equal(validateFrozenResponse('/api/v1/features/ases/overview',result).valid,true);
  }
});

test('名称未取得时逐字段对照后端实际静态档案，不自行选择缺失写法', () => {
  const expected=JSON.parse(execFileSync('python3',['-I','-c',String.raw`
import ast,json,types
data_loader=types.SimpleNamespace(as_info={},important_as_dict={})
get_asn_identity=lambda asn:{}
get_as_importance=lambda info,asn:False
path='backend/services/asn_service.py';tree=ast.parse(open(path).read())
exec(compile(ast.Module(body=[n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name in {'_static_profile','_rank_value'}],type_ignores=[]),path,'exec'),globals())
print(json.dumps(_static_profile('64501')))
`],{cwd:fileURLToPath(new URL('../../../',import.meta.url)),encoding:'utf8'}));
  const result=request(makeWorld({caseId:'C5',outages:'A1'}),'/api/v1/features/ases/overview',{...window,asn:'64501'});
  for(const key of ['as_name','org_name'])assert.equal(result.body.selected_asn[key],expected[key]);
});

test('国家概览读取人工原始统计，同一窗口的活动、资源和事件不混为同一数量', () => {
  const world = makeWorld({ caseId:'C31' });
  const result = request(world, '/api/v1/features/countries/overview', {...window, country:'测试甲区'});
  assert.equal(result.fixtureGap, undefined);
  assert.equal(result.status, 200);
  assert.equal(validateFrozenResponse('/api/v1/features/countries/overview', result).valid, true);
  assert.equal(result.body.selected_country.announce, 210);
  assert.equal(result.body.selected_country.withdraw, 6);
  assert.equal(result.body.selected_country.ipv4_prefixes, 106);
  assert.equal(result.body.selected_country.anomaly_count, 3);
});

test('上轮真实运行中的测试缺口查询逐项重放，响应符合实际接口规范', () => {
  const cases=JSON.parse(readFileSync(new URL('./case-contract.json',import.meta.url))).cases;
  const queries=JSON.parse(readFileSync(new URL('./deployment-queries.json',import.meta.url)));
  for(const query of queries){
    const world=makeWorld({...cases[query.caseId].vars.spec,caseId:query.caseId});
    const response=request(world,query.path,query.query);
    assert.equal(response.fixtureGap,undefined,query.caseId+' '+query.path);
    const schema=validateFrozenResponse(query.path,response);
    assert.equal(schema.valid,true,JSON.stringify(schema.errors));
  }
});

test('独立统计没有计算结果时保留未计算状态；未登记输入仍是测试缺口', () => {
  const world=makeWorld({caseId:'C31'});
  for(const [path,field,extra] of [['/api/v1/resources','independentResourceRows',{}],['/api/v1/result-rollups','rollupPeriods',{scope:'country',subject:'测试甲区'}]]){
    const response=request(world,path,{...window,...extra});
    assert.equal(response.body.state,'not_calculated');
    assert.deepEqual(response.body.points,[]);
    delete world[field];
    assert.ok(request(world,path,{...window,...extra}).fixtureGap);
  }
});

test('C31 可查询已声明无数据的参照窗，未知基线不变成零或测试缺口', () => {
  const response=request(makeWorld({caseId:'C31'}),'/api/v1/features/countries/comparison',{
    ...window,country:'测试甲区',reference_start_time:'2026-03-01 07:30:00',
    reference_end_time:'2026-03-01 08:00:00'
  });
  assert.equal(response.fixtureGap,undefined);
  assert.equal(response.status,200);
  assert.equal(validateFrozenResponse('/api/v1/features/countries/comparison',response).valid,true);
  assert.equal(response.body.metrics.announce.reference.value,null);
  assert.equal(response.body.metrics.announce.current.value,210);
  assert.equal(response.body.metrics.announce.comparison.delta,null);
});
