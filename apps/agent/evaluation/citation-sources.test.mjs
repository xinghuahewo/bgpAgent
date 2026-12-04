import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fixtureResponse } from './fixture-response.mjs';
import { asDetailCitations } from './citation-sources.mjs';

test('AS 明细引用只认同次成功响应与匹配的记录引用', () => {
  const fixture = JSON.parse(readFileSync(new URL('../fixtures/comparison-S1.json', import.meta.url)));
  const outages = JSON.parse(readFileSync(new URL('../fixtures/as-outage-A1.json', import.meta.url)));
  const listUrl = new URL('http://localhost/api/v1/core-overview');
  listUrl.search = new URLSearchParams({ country:'测试甲区', kind:'as_outage', start_time:'2026-03-01 08:00:00', end_time:'2026-03-01 08:30:00' });
  const list = fixtureResponse(listUrl, fixture, { outages });
  assert.equal(list.status, 200);
  const item = list.body.events.items[0];
  const query = { ref:item.reference, version:list.body.version };
  const url = new URL('http://localhost/api/v1/core-overview/record');
  url.search = new URLSearchParams(query);
  const response = fixtureResponse(url, fixture, { outages });
  const receipt = { request:{ path:url.pathname, query }, status:response.status };
  const source = { id:'S001', kind:'api', text:JSON.stringify({ receipt, response }) };
  assert.deepEqual(asDetailCitations({ sources:[source] }), { S001:'64500' });
  assert.deepEqual(asDetailCitations({ sources:[{ ...source, truncated:true }, { ...source, kind:'docs' }] }), {});
  const wrong = structuredClone(receipt); wrong.request.query.ref = 'other-record';
  assert.deepEqual(asDetailCitations({ sources:[{ ...source, text:JSON.stringify({ receipt:wrong, response }) }] }), {});
  assert.deepEqual(asDetailCitations({ sources:[{ ...source, text:JSON.stringify({ receipt, response:{ ...response, status:503 } }) }] }), {});
  assert.deepEqual(asDetailCitations({ sources:[{ ...source, text:'invalid JSON' }] }), {});
});
