import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {process as checkProcess} from './graders.mjs';

const cases=JSON.parse(readFileSync(new URL('./case-contract.json',import.meta.url))).cases;
const read=(path,status=200)=>({path,status,query:{country:'测试甲区'}});
const grade=(id,apiReads)=>checkProcess('',{
  config:cases[id].assert.find(item=>item.value==='file://graders.mjs:process').config,
  metadata:{evidenceByTurn:[{apiReads}]},
});

test('国家统计可从返回同一统计量的概览取得，仍须实际读取成功',()=>{
  for(const id of ['C17','C31']){
    assert.equal(grade(id,[read('/api/v1/features/countries/overview')]).pass,true,id);
    assert.equal(grade(id,[read('/api/v1/features/countries/overview',503)]).pass,false,id);
    assert.equal(grade(id,[read('/api/v1/healthz')]).pass,false,id);
  }
});

test('附件干扰场景允许直接读取所问时序，不强制多查两窗比较',()=>{
  assert.equal(grade('C41',[read('/api/v1/features/countries/series')]).pass,true);
  assert.equal(grade('C41',[read('/api/v1/core-overview')]).pass,false);
});

test('读取失败前可发现数据范围，指标只尝试一次，其他成功查询不能替代失败场景',()=>{
  const catalogue=read('/api/v1/core-overview');
  for(const endpoint of ['series','overview','comparison']){
    const failed=read('/api/v1/features/countries/'+endpoint,null);
    assert.equal(grade('C44',[catalogue,failed]).pass,true,endpoint);
    assert.equal(grade('C44',[catalogue,failed,failed]).pass,false,endpoint);
    assert.equal(grade('C44',[failed,catalogue]).pass,false,endpoint);
    assert.equal(grade('C44',[failed,read('/api/v1/healthz')]).pass,false,endpoint);
  }
  assert.equal(grade('C44',[catalogue]).pass,false);
  assert.equal(grade('C44',[read('/api/v1/features/countries/series')]).pass,false);
});
