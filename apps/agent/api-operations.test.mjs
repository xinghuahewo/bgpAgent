import {test} from 'node:test';
import assert from 'node:assert/strict';
import {collectOperations, requestForOperation, createApiDiscovery} from './api-operations.mjs';
import {outlineSchema,selectSchema} from './schema-tools.mjs';
import {runCode} from './runtime/executor.mjs';
import {readFile} from 'node:fs/promises';
import {resolveLocalRefs} from './spec.mjs';

const spec = {paths:{'/synthetic/{id}':{parameters:[{name:'id',in:'path',required:true,schema:{type:'string'}}],
  get:{operationId:'getSynthetic',parameters:[{name:'label',in:'query',schema:{type:'string'}},
    {name:'count',in:'query',schema:{type:'integer',minimum:1,maximum:4}},
    {name:'flag',in:'query',schema:{type:'boolean'}},
    {name:'mode',in:'query',schema:{enum:['a','b']}}],responses:{'200':{description:'合成读数，不表示连续状态',content:{'application/json':{
      schema:{oneOf:[{type:'object',required:['value'],properties:{value:{type:'number',nullable:true,description:'未知保持空值'}}},
        {type:'object',properties:{error:{type:'string'}}}]}
    }}}}},post:{operationId:'writeSynthetic'}},'/no-id':{get:{}}}};

test('操作从合同派生，路径参数继承且 GET 以外的方法不注册',()=>{
  const ops=collectOperations(spec);
  assert.deepEqual(Object.keys(ops),['getSynthetic','GET /no-id']);
  assert.equal(ops.getSynthetic.parameters[0].name,'id');
  assert.deepEqual(requestForOperation(ops.getSynthetic,{id:'值 /?#% +',label:'不提前编码 /+%',count:2,flag:false,mode:'b'}),{
    method:'GET',path:'/synthetic/'+encodeURIComponent('值 /?#% +'),query:{label:'不提前编码 /+%',count:2,flag:false,mode:'b'}
  });
  assert.deepEqual(requestForOperation(ops['GET /no-id']),{method:'GET',path:'/no-id',query:{}});
});

test('发现保留参数和原始响应分支，原始子树不被压平或选择',()=>{
  const discovery=createApiDiscovery(spec,collectOperations(spec),outlineSchema,selectSchema);
  const [detail]=discovery.describe('getSynthetic');
  assert.equal(detail.call,'domeye.api["getSynthetic"](params)');
  assert.equal(detail.responseContract.schema.oneOf.length,2);
  assert.deepEqual(discovery.schema('getSynthetic',['oneOf',0,'properties','value']),
    spec.paths['/synthetic/{id}'].get.responses['200'].content['application/json'].schema.oneOf[0].properties.value);
  assert.throws(()=>discovery.describe('invented'),/操作不存在/);
  assert.throws(()=>discovery.schema('getSynthetic',['missing']),/不存在/);
  assert.equal(discovery.list().length,2);
});

test('标量结构在发请求前校验，默认值不擅自注入',()=>{
  const operation=collectOperations(spec).getSynthetic;
  for(const params of [null,[],{id:'a',count:'2'},{id:'a',count:0},{id:'a',flag:0},{id:'a',mode:'c'},
    {id:'a',extra:1},{label:'a'},{id:null},{id:'a',count:NaN}]) assert.throws(()=>requestForOperation(operation,params));
  assert.deepEqual(requestForOperation(operation,{id:'a'}),{method:'GET',path:'/synthetic/a',query:{}});
});

test('重复操作名拒绝，路径参数覆盖遵守 OpenAPI 的同名同位置规则',()=>{
  const copied=structuredClone(spec);
  copied.paths['/duplicate']={get:{operationId:'getSynthetic'}};
  assert.throws(()=>collectOperations(copied),/唯一/);
  delete copied.paths['/duplicate'];
  copied.paths['/synthetic/{id}'].get.parameters.push({name:'id',in:'path',required:true,schema:{type:'string',minLength:2}});
  const operation=collectOperations(copied).getSynthetic;
  assert.equal(operation.parameters.filter(p=>p.name==='id').length,1);
  assert.throws(()=>requestForOperation(operation,{id:'x'}),/id/);
});

test('同名不同位置和宿主不支持的参数位置不暴露可调用方法',()=>{
  const copied=structuredClone(spec);
  copied.paths['/synthetic/{id}'].get.parameters.push({name:'id',in:'query'});
  assert.equal(collectOperations(copied).getSynthetic.callable,false);
  copied.paths['/synthetic/{id}'].get.parameters.pop();
  copied.paths['/synthetic/{id}'].get.parameters.push({name:'token',in:'header'});
  assert.equal(collectOperations(copied).getSynthetic.callable,false);
});

test('实际 QuickJS 操作调用保留失败响应并共用原宿主调用额度',async()=>{
  const operations=collectOperations(spec), reads=[];
  const response={status:503,body:{state:'unavailable',value:null},headers:{'x-domeye-result-state':'unavailable'}};
  const request=async value=>{reads.push(value);return response;};
  const result=await runCode({operations,request,code:'async()=>domeye.api.getSynthetic({id:"a/b"})'});
  assert.deepEqual(result,response);
  assert.equal(reads[0].path,'/synthetic/a%2Fb');
  await assert.rejects(runCode({operations,request,maxRequests:1,code:`async()=>{
    await domeye.api.getSynthetic({id:'a'}); return await domeye.api.getSynthetic({id:'b'});
  }`}),/次数/);
  assert.equal(reads.length,2,'额度外请求没有传至宿主');
  await assert.rejects(runCode({operations,request,maxRequests:1,code:`async()=>{
    try {await domeye.api.getSynthetic({id:'a',unknown:true});} catch {}
    return await domeye.api.getSynthetic({id:'a'});
  }`}),/次数/);
  assert.equal(reads.length,2,'校验失败的操作也消耗额度，不能绕过原限制');
});

test('同次发现交付完整小合同及引用定义，大合同保留目录；完整合同与展开结果等价',async()=>{
  const raw=JSON.parse(await readFile(new URL('./data/openapi-three-day.json',import.meta.url),'utf8'));
  const expanded=resolveLocalRefs(raw), operations=collectOperations(expanded);
  const discovery=createApiDiscovery(expanded,operations,outlineSchema,selectSchema,raw);
  const items=discovery.describe(['compareCountryWindows','getCoreOverview']);
  const comparison=items[0], overview=items[1];
  assert.equal(comparison.responseState,'complete');
  assert.equal(overview.responseState,'outline');
  assert.ok(JSON.stringify(items).length<=24000);
  const contract=comparison.responseContract;
  const restored={root:contract.schema};
  for(const [ref,value] of Object.entries(contract.references)){
    const path=decodeURIComponent(ref.slice(2)).split('/').map(part=>part.replace(/~1/g,'/').replace(/~0/g,'~'));
    let at=restored;
    for(const part of path.slice(0,-1))at=at[part]??={};
    at[path.at(-1)]=value;
  }
  assert.deepEqual(resolveLocalRefs(restored).root,
    expanded.paths['/api/v1/features/countries/comparison'].get.responses['200'].content['application/json'].schema);
  assert.ok(JSON.stringify(contract).length<JSON.stringify(resolveLocalRefs(restored).root).length/2,
    '重复引用只保存一次，不靠删除字段、约束或业务说明缩短合同');
  assert.ok(overview.responseStructure.fields.some(field=>field.name==='metadata'));
});

test('完整合同保留转义引用、旁侧约束与复合分支，规范未声明的响应不补造结构',()=>{
  const raw={paths:{'/ref':{get:{operationId:'getRef',responses:{200:{content:{'application/json':{
    schema:{$ref:'#/definitions/a~1b~0c',maxProperties:2,description:'旁侧说明'}
  }}}}}},'/undeclared':{get:{operationId:'getUndeclared'}}},
    definitions:{'a/b~c':{oneOf:[{type:'null'},{type:'object',required:['value'],properties:{value:{type:'number'}}}]}}};
  const spec=resolveLocalRefs(raw);
  const [result,undeclared]=createApiDiscovery(spec,collectOperations(spec),outlineSchema,selectSchema,raw)
    .describe(['getRef','getUndeclared']);
  assert.equal(result.responseState,'complete');
  assert.deepEqual(result.responseContract.schema,raw.paths['/ref'].get.responses[200].content['application/json'].schema);
  assert.deepEqual(result.responseContract.references,{'#/definitions/a~1b~0c':raw.definitions['a/b~c']});
  assert.equal(undeclared.responseState,'not_declared');
  assert.equal(undeclared.responseContract,undefined);
});

test('结构化选择保留状态码与分支位置，大子树目录可继续原样定位，字段约束可单独读取',()=>{
  const schema={type:'object',required:['nullable'],properties:{nullable:{type:['number','null'],description:'未知保持空值'},
    branch:{oneOf:[{type:'object',properties:{payload:{type:'string',description:'说明'.repeat(15000)}}},{type:'null'}]}}};
  const local={paths:{'/fixture':{get:{operationId:'readFixture',responses:{
    200:{content:{'application/json':{schema}}},503:{description:'读取失败',content:{'application/json':{schema:{type:'null'}}}}
  }}}}};
  const discovery=createApiDiscovery(local,collectOperations(local),outlineSchema,selectSchema);
  const [selected]=discovery.describe([{operationId:'readFixture',status:'503'}]);
  assert.equal(selected.responseStatus,'503');
  assert.deepEqual(selected.responseContract.schema,{type:'null'});
  const [large]=discovery.describe([{operationId:'readFixture',schemaPath:['properties','branch']}]);
  assert.equal(large.responseState,'outline');
  assert.deepEqual(large.responseStructure.oneOf[0].schemaPath,['properties','branch','oneOf',0]);
  const [branch]=discovery.describe([{operationId:'readFixture',schemaPath:large.responseStructure.oneOf[1].schemaPath}]);
  assert.equal(branch.responseState,'selected');
  assert.deepEqual(branch.schema,{type:'null'});
  const [required]=discovery.describe([{operationId:'readFixture',schemaPath:['required']}]);
  assert.deepEqual(required.schema,['nullable']);
  for(const selection of [{operationId:'readFixture',status:null},{operationId:'readFixture',schemaPath:['oneOf',-1]},
    {operationId:'readFixture',responseState:'complete'}]) assert.throws(()=>discovery.describe([selection]));
});

test('路径失败候选可选且有界，覆盖数组分支、false、原型键及长路径',()=>{
  // 候选必须能用原 select 重新定位；不把继承属性、省略文本或相邻分支当作修正。
  const schema={type:'object',properties:{records:{type:'array',items:{allOf:[
    {anyOf:[false,{oneOf:[{properties:{value:{type:'number'}}},true]}]}
  ]}},blocked:false,missing:undefined}};
  const discover=root=>{
    const fixture={paths:{'/fixture':{get:{operationId:'readFixture',responses:{200:{content:{'application/json':{schema:root}}}}}}}};
    return createApiDiscovery(fixture,collectOperations(fixture),outlineSchema,selectSchema);
  };
  const reject=(root,path)=>{
    let error;
    try {discover(root).describe([{operationId:'readFixture',schemaPath:path}]);} catch(caught) {error=caught;}
    assert.ok(error,/无效路径须拒绝/);
    assert.match(error.message,/结构路径不存在/);
    assert.ok(error.message.length<12000);
    const diagnostic=JSON.parse(error.message.split('\n')[1]);
    assert.ok(diagnostic.availablePaths.length<=16);
    for(const candidate of diagnostic.availablePaths) assert.notEqual(selectSchema(root,candidate),undefined);
    return diagnostic;
  };
  assert.ok(reject(schema,['records']).availablePaths.some(path=>JSON.stringify(path)==='["properties","records"]'));
  const prefix=['properties','records','items','allOf',0,'anyOf'];
  const branches=reject(schema,[...prefix,9]);
  assert.equal(branches.failedAt,prefix.length);
  assert.deepEqual(branches.reachedPath,{segments:prefix,omittedSegments:0});
  assert.deepEqual(branches.availablePaths,[[...prefix,0],[...prefix,1]]);
  assert.deepEqual(reject(schema,['properties','blocked','x']).availablePaths,[]);
  assert.equal(discover(schema).describe([{operationId:'readFixture',schemaPath:['properties','blocked']}])[0].schema,false);
  for(const key of ['constructor','__proto__','toString']) reject(schema,[key]);
  const own=JSON.parse('{"properties":{"__proto__":false,"constructor":{"type":"string"}}}');
  const ownHint=reject(own,['properties','absent']);
  assert.deepEqual(ownHint.availablePaths,[['properties','__proto__'],['properties','constructor']]);
  assert.equal(selectSchema(own,['properties','__proto__']),false);
  const inherited=Object.create({properties:{inherited:false}});
  inherited.actual=false;
  assert.deepEqual(reject(inherited,['properties']).availablePaths,[['actual']]);
  assert.deepEqual(reject(undefined,[]).availablePaths,[]);
  assert.deepEqual(reject({properties:{leaf:{const:0}}},['properties','leaf','const','x']).availablePaths,[]);
  const wide={properties:Object.fromEntries(Array.from({length:100},(_,i)=>['field'+i,false]))};
  assert.equal(reject(wide,['absent']).availablePathsTruncated,true);
  const longKey='长'.repeat(15000),deep={};let node=deep;
  const deepPath=Array(200).fill('next');
  for(const key of deepPath){node[key]={};node=node[key];}
  node[longKey]=false;
  const long=reject(deep,[...deepPath,longKey,'absent']);
  assert.ok(long.reachedPath.omittedSegments>0);
  assert.equal(long.failedAt,201);
  const before=structuredClone(schema);
  reject(schema,['properties','unknown']);
  assert.deepEqual(schema,before);
});

test('有界错误保留转义字段与稀疏数组真实路径，且兼容隔离发现调用',async()=>{
  // 超长字段不返回伪造截断候选；稀疏数组只列实际存在的下标。
  const items=[];items[3]=false;
  const schema={properties:{['\u0000"\\'.repeat(4000)]:false,'a/b~c':false},items};
  const fixture={paths:{'/fixture':{get:{operationId:'readFixture',responses:{200:{content:{'application/json':{schema}}}}}}}};
  const discovery=createApiDiscovery(fixture,collectOperations(fixture),outlineSchema,selectSchema);
  let message;
  assert.throws(()=>discovery.describe([{operationId:'readFixture',schemaPath:['missing']}]),error=>{message=error.message;return true;});
  const detail=JSON.parse(message.split('\n')[1]);
  assert.ok(JSON.stringify({error:{kind:'input',message}}).length<24000);
  assert.equal(detail.availablePathsTruncated,true);
  assert.ok(detail.availablePaths.some(path=>JSON.stringify(path)==='["properties","a/b~c"]'));
  for(const path of detail.availablePaths)assert.notEqual(selectSchema(schema,path),undefined);
  assert.throws(()=>discovery.describe([{operationId:'readFixture',schemaPath:['items',0]}]),error=>{
    assert.deepEqual(JSON.parse(error.message.split('\n')[1]).availablePaths,[['items',3]]);return true;
  });
  const result=await runCode({spec:fixture,operations:collectOperations(fixture),code:`async()=>{
    try {api.describe([{operationId:'readFixture',schemaPath:['properties','absent']}]);}
    catch(error){return JSON.parse(error.message.split('\\n')[1]);}
  }`});
  assert.equal(result.operationId,'readFixture');
  assert.deepEqual(result.reachedPath,{segments:['properties'],omittedSegments:0});
});
