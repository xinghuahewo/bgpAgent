import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { truncateResponse } from './runtime/truncate.mjs';

test('Cloudflare 字符边界：短文本原样，超长正文前缀后明确提示收窄', () => {
  for (const size of [23999, 24000]) {
    const text = '中'.repeat(size);
    assert.equal(truncateResponse(text), text);
  }
  const long = '中'.repeat(24001);
  const visible = truncateResponse(long);
  assert.equal(visible.slice(0, 24000), long.slice(0, 24000));
  assert.match(visible.slice(24000), /TRUNCATED/);
  assert.match(visible.slice(24000), /更具体的查询/);
  assert.equal(truncateResponse(null), 'null');
  const value = { description: '原文  保留\n换行', count: null, observed: 0, applicable: false };
  assert.equal(truncateResponse(value), JSON.stringify(value));
});

test('实际 search 返回完整合同或显式目录，原始结构留档，收窄后取得原子树', async () => {
  const docsMock = mock.module(new URL('./docs.mjs', import.meta.url).href, {
    namedExports: { createDocs: async () => async () => ({ matches: [] }) }
  });
  let registered;
  const evidence = [];
  try {
    const { createTools } = await import('./tools.mjs?search-truncation');
    const { loadSearchSpec } = await import('./spec.mjs');
    registered = await createTools({ apiBaseUrl: 'http://127.0.0.1:1',
      onEvidence: (type, value) => evidence.push({ type, value }) });
    assert.deepEqual(registered.tools.map(tool => tool.name), ['docs', 'search', 'execute']);
    const search = registered.tools.find(tool => tool.name === 'search');
    const source=(await loadSearchSpec()).paths['/api/v1/features/ases/overview'].get.responses['200'].content['application/json'].schema;
    const wide = await search.execute('wide', {selections:[{operationId:'getAsWorkbenchOverview',schemaPath:[]}]});
    assert.equal(wide.details[0].responseState,'outline');
    assert.equal(wide.details[0].responseContract,undefined);
    assert.ok(!wide.content[0].text.includes('TRUNCATED'));
    assert.deepEqual(JSON.parse(wide.content[0].text),wide.details);
    assert.deepEqual(evidence.find(item => item.value.id === 'wide').value.value, wide.details);
    const schemaPath=['properties','selected_asn','anyOf',0,'properties','sample_count'];
    const narrow = await search.execute('narrow', {selections:[{operationId:'getAsWorkbenchOverview',schemaPath}]});
    assert.deepEqual(narrow.details[0].schema,source.properties.selected_asn.anyOf[0].properties.sample_count);
    assert.equal(narrow.details[0].responseState,'selected');
    assert.deepEqual(narrow.details[0].schemaPath,schemaPath);
    const execute = registered.tools.find(tool => tool.name === 'execute');
    const calculated = await execute.execute('execute-small', {code:'async () => ({scope:{version:"fixture-v1",unit:"个"},data:[{value:0},{value:null}]})'});
    assert.equal(calculated.content[0].text, JSON.stringify(calculated.details));
    assert.deepEqual(JSON.parse(calculated.content[0].text), calculated.details);
    const executed = await execute.execute('execute-wide',{code:'async () => ({known:0,unknown:null,rows:"中".repeat(25000)})'});
    assert.match(executed.content[0].text, /TRUNCATED/);
    assert.equal(executed.details.rows.length,25000);
    assert.equal(executed.details.unknown,null);
    assert.deepEqual(evidence.find(item=>item.value.id==='execute-wide').value.value,executed.details);
    assert.deepEqual(JSON.parse(executed.content[1].text).requestControl.responses,[]);
    await assert.rejects(search.execute('bad-operation',{selections:[{operationId:'不存在的操作'}]}),/操作不存在/);
    assert.equal(evidence.some(item => item.type === 'http'), false, 'search 只读规范，不访问业务 API');
  } finally {
    await registered?.close();docsMock.restore();
  }
});

test('实际 execute 的完整嵌套时序不因缩进丢失时间与空值，正文和留档一致', async () => {
  const docsMock = mock.module(new URL('./docs.mjs', import.meta.url).href, {
    namedExports: { createDocs: async () => async () => ({ results: [] }) }
  });
  let registered;
  const records = [];
  try {
    const { createTools } = await import('./tools.mjs?lossless-structure');
    registered = await createTools({ apiBaseUrl: 'http://127.0.0.1:1',
      onEvidence: (type,value) => records.push({type,value}) });
    const execute = registered.tools.find(tool => tool.name === 'execute');
    const result = await execute.execute('observations', {code: `async () => ({
      scope: {version:'synthetic-v1', unit:'synthetic-unit', note:'原文  保留\\n换行'},
      data: Array.from({length:72}, (_,i) => ({
        label: new Date(i*300000).toISOString(), value:i % 2 ? 0 : null,
        resource_state_at:new Date((i+1)*300000).toISOString(),
        source_window:{source_id:'synthetic-'+i,start:new Date(i*300000).toISOString(),
          end_exclusive:new Date((i+1)*300000).toISOString()},
        evidence:{applicable:false, reference:null}
      }))
    })`});
    assert.ok(JSON.stringify(result.details,null,2).length > 24000);
    assert.ok(JSON.stringify(result.details).length <= 24000);
    assert.deepEqual(JSON.parse(result.content[0].text),result.details);
    assert.deepEqual(records.find(r=>r.value.id==='observations').value.value,result.details);
    assert.deepEqual(JSON.parse(result.content[1].text).requestControl.responses,[]);
  } finally {
    await registered?.close(); docsMock.restore();
  }
});

test('紧凑 JSON 的边界不放宽原额度，字符串内部空白不被删改', () => {
  const value={point:{value:null,at:'2000-01-01T00:00:00Z',note:'字段内  空格\n换行'},padding:''};
  value.padding='x'.repeat(24000-JSON.stringify(value).length);
  assert.equal(JSON.stringify(value).length,24000);
  assert.deepEqual(JSON.parse(truncateResponse(value)),value);
  value.padding+='x';
  assert.match(truncateResponse(value),/TRUNCATED/);
});

test('真实复合合同按明确位置读取原始字段，分支与未知状态原样保留', async () => {
  const docsMock = mock.module(new URL('./docs.mjs', import.meta.url).href, {
    namedExports: { createDocs: async () => async () => ({ results: [] }) }
  });
  let registered;
  const evidence = [];
  try {
    const { createTools } = await import('./tools.mjs?schema-navigation');
    const { loadSearchSpec } = await import('./spec.mjs');
    registered = await createTools({ apiBaseUrl: 'http://127.0.0.1:1', specFile: 'openapi-three-day.json',
      onEvidence: (type, value) => evidence.push({ type, value }) });
    const search = registered.tools.find(tool => tool.name === 'search');
    const schema = (await loadSearchSpec('openapi-three-day.json')).paths['/api/v2/events/resolve'].get.responses['200'].content['application/json'].schema;
    const catalog = await search.execute('branches', {selections:[{operationId:'resolveCountryOutage',schemaPath:[]}]});
    assert.equal(catalog.details[0].responseState,'selected');
    assert.deepEqual(catalog.details[0].schema, schema, '各复合分支及必填约束保持原样');
    const schemaPath = ['oneOf', 0, 'properties', 'event', 'properties', 'item', 'properties', 'lifecycle'];
    const projected = await search.execute('field', {selections:[{operationId:'resolveCountryOutage',schemaPath}]});
    const expected = schemaPath.reduce((value, key) => value[key], schema);
    assert.deepEqual(projected.details[0].schema, expected, '返回原始子树，包括可空、时间和状态说明');
    assert.deepEqual(projected.details[0].schemaPath, schemaPath);
    assert.ok(!projected.content[0].text.includes('TRUNCATED'));
    await assert.rejects(search.execute('missing-field', {selections:[{operationId:'resolveCountryOutage',schemaPath:['oneOf',0,'properties','不存在的字段']}]}), /不存在/);
    assert.equal(evidence.some(item => item.type === 'http'), false);
  } finally {
    await registered?.close();docsMock.restore();
  }
});
