import {test, mock} from 'node:test';
import assert from 'node:assert/strict';
import {loadSpecDocument, resolveLocalRefs} from './spec.mjs';

test('search 直接交付所选操作的完整合同，模型无需编写或投影发现代码', async () => {
  const docsMock = mock.module(new URL('./docs.mjs', import.meta.url).href,
    {namedExports:{createDocs:async()=>async()=>({results:[]})}});
  const events=[];
  let registered;
  try {
    const {createTools}=await import('./tools.mjs?structured-discovery');
    registered=await createTools({apiBaseUrl:'http://127.0.0.1:1',specFile:'openapi-three-day.json',
      onEvidence:(type,value)=>events.push({type,value})});
    const search=registered.tools.find(tool=>tool.name==='search');
    const result=await search.execute('contract',{selections:[{operationId:'compareCountryWindows'}]});
    const [contract]=JSON.parse(result.content[0].text);
    assert.equal(contract.responseState,'complete');
    assert.ok(contract.responseContract);
    assert.ok(contract.parameters.some(parameter=>parameter.name==='version'));
    assert.deepEqual(result.details,JSON.parse(result.content[0].text));
    assert.deepEqual(events.find(event=>event.type==='tool_result').value.value,result.details);

    const schemaPath=['properties','metadata','properties','countries'];
    const selected=await search.execute('fields',{selections:[
      {operationId:'getCoreOverview',schemaPath},
      {operationId:'getCoreOverview',schemaPath:['properties','version']}
    ]});
    const source=resolveLocalRefs(await loadSpecDocument('openapi-three-day.json'));
    const schema=source.paths['/api/v1/core-overview'].get.responses['200'].content['application/json'].schema;
    assert.equal(selected.details[0].responseState,'selected');
    assert.deepEqual(selected.details[0].schemaPath,schemaPath);
    assert.deepEqual(selected.details[0].schema,schema.properties.metadata.properties.countries);
    assert.deepEqual(selected.details[1].schema,schema.properties.version);
    const directory=await search.execute('directory',{selections:[
      {operationId:'getCoreOverview'}, {operationId:'getCountryOutageOverview'}, {operationId:'getEventDetail'}
    ]});
    const overview=directory.details.find(item=>item.operationId==='getCoreOverview');
    assert.equal(overview.responseState,'outline');
    const field=overview.responseStructure.fields.find(field=>field.name==='metadata');
    const metadata=await search.execute('metadata',{selections:[{
      operationId:overview.operationId,schemaPath:field.schemaPath
    }]});
    assert.deepEqual(metadata.details[0].schema,schema.properties.metadata,
      '目录直接提供可用路径，调用方无需从字段名猜测 JSON Schema 层级');
    assert.equal(events.some(event=>event.type==='http'),false);

    for(const input of [
      {code:'async () => ({responseState:"complete"})'},
      {selections:[]},
      {selections:[{operationId:'compareCountryWindows',projection:['responseState']}]},
      {selections:[{operationId:'getCoreOverview',schemaPath:['missing']}]}
    ]) await assert.rejects(search.execute('bad-selection',input));
  } finally {
    await registered?.close();docsMock.restore();
  }
});

test('search 无效路径保留严格失败并给出同版可选路径与批次位置', async () => {
  // 先以合成合同触发真实 search → discovery → ToolFailure，禁止业务请求。
  const schema={type:'object',properties:{catalog:{type:'array',items:{oneOf:[false,{properties:{value:{type:'number'}}}]}}}};
  const fixture={paths:{'/fixture':{get:{operationId:'readFixture',responses:{
    200:{content:{'application/json':{schema}}},503:{content:{'application/json':{schema:{properties:{reason:false}}}}}
  }}}}};
  const docsMock=mock.module(new URL('./docs.mjs',import.meta.url).href,
    {namedExports:{createDocs:async()=>async()=>({results:[]})}});
  const specMock=mock.module(new URL('./spec.mjs',import.meta.url).href,
    {namedExports:{loadSpecDocument:async()=>fixture,resolveLocalRefs}});
  let registered;
  const events=[];
  try {
    const {createTools}=await import('./tools.mjs?path-feedback');
    registered=await createTools({apiBaseUrl:'http://127.0.0.1:1',onEvidence:(type,value)=>events.push({type,value})});
    const search=registered.tools.find(tool=>tool.name==='search');
    await assert.rejects(search.execute('bad-path',{selections:[
      {operationId:'readFixture'},
      {operationId:'readFixture',status:'503',schemaPath:['properties','absent']}
    ]}),error=>{
      const detail=JSON.parse(error.message).error;
      assert.equal(detail.kind,'input');
      const diagnostic=JSON.parse(detail.message.split('\n')[1]);
      assert.equal(diagnostic.selectionIndex,1);
      assert.equal(diagnostic.operationId,'readFixture');
      assert.equal(diagnostic.status,'503');
      assert.deepEqual(diagnostic.reachedPath,{segments:['properties'],omittedSegments:0});
      assert.equal(diagnostic.failedAt,1);
      assert.deepEqual(diagnostic.availablePaths,[['properties','reason']]);
      return true;
    });
    const good=await search.execute('explicit-choice',{selections:[
      {operationId:'readFixture',status:'503',schemaPath:['properties','reason']}
    ]});
    assert.equal(good.details[0].schema,false);
    assert.equal(events.some(event=>event.type==='http'),false);
    assert.equal(events.filter(event=>event.type==='tool_error').length,1);
  } finally {await registered?.close();specMock.restore();docsMock.restore();}
});
