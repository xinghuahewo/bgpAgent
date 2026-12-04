import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { makeWorld, at } from './frozen-worlds.mjs';
import { worldResponse, eventRecord } from './world-response.mjs';
import { validateFrozenResponse } from './frozen-contract.mjs';
import { controlledPrefix } from './scenario-driver.mjs';
const cases = JSON.parse(readFileSync(new URL('./case-contract.json', import.meta.url))).cases;
const contract = JSON.parse(
  readFileSync(new URL('../../../contracts/openapi.json', import.meta.url)),
);
test('48题离线取数路径的成功响应逐一通过真实OpenAPI合同', async (t) => {
  for (const [id, entry] of Object.entries(cases))
    await t.test(id, async () => {
      const world = makeWorld({ ...entry.vars.spec, caseId: id }),
        saved = new Map();
      let reads = 0;
      const request = async ({ path, query = {}, method = 'GET' }) => {
        const url = new URL('http://fixture' + path);
        for (const [k, v] of Object.entries(query))
          if (v !== undefined) url.searchParams.set(k, String(v));
        const r = worldResponse(url, world, { method });
        reads++;
        assert.equal(r.fixtureGap, undefined, `${id} ${path}: ${r.fixtureGap}`);
        const checked = validateFrozenResponse(path, r);
        assert.equal(checked.valid, true, `${id} ${path} ${JSON.stringify(checked.errors)}`);
        assert.ok([200, 400, 404, 409, 503].includes(r.status), JSON.stringify(r));
        return r;
      };
      const api = Object.fromEntries(
        Object.entries(contract.paths)
          .filter(([, m]) => m.get)
          .map(([path, m]) => [
            m.get.operationId,
            (params) => {
              const query = { ...params };
              let p = path.startsWith('/api/') ? path : '/api/v1' + path;
              p = p.replace(/\{([^}]+)\}/g, (_, name) => {
                const value = query[name];
                delete query[name];
                return encodeURIComponent(value);
              });
              return request({ path: p, query });
            },
          ]),
      );
      for (const [index, step] of [...controlledPrefix(id), ...entry.vars.spec.replay].entries()) {
        if (step.call?.name !== 'execute') continue;
        const domeye = {
          request,
          api,
          readResult: async (id) => {
            assert.ok(saved.has(id), '未知完整结果 ' + id);
            return structuredClone(saved.get(id));
          },
        };
        const result = await runInNewContext(
          `(${step.call.arguments.code})()`,
          { domeye },
          { timeout: 1000 },
        );
        saved.set('replay-' + (index + 1) + '|fc_fixture_' + (index + 1), result);
      }
      if (!['C12', 'C46', 'C48'].includes(id)) assert.ok(reads > 0);
    });
});
test('参数、时间等价、首查可不带版本及严格成员分页', () => {
  const w = makeWorld({ caseId: 'C29' }),
    query = (entries) =>
      new URL('http://fixture/api/v1/country-samples/members?' + new URLSearchParams(entries));
  const a = worldResponse(
    query({
      country: 'AA',
      version: w.version,
      at: '2026-03-01T08:30:00+08:00',
      kind: 'prefixes',
      classification: 'partial',
      page_size: 100,
    }),
    w,
  );
  assert.equal(a.status, 200);
  assert.equal(a.body.items.length, 100);
  assert.equal(a.body.total, 101);
  assert.equal(a.body.page_count, undefined);
  assert.equal(
    worldResponse(query({ country: 'AA', version: w.version, at: at(30), page_size: 101 }), w)
      .status,
    400,
  );
  assert.equal(worldResponse(query({ country: 'AA', at: at(30) }), w).status, 400);
  const b = worldResponse(query({ country: 'AA', version: w.version, at: at(29) }), w);
  assert.equal(b.body.total, null);
  assert.equal(b.body.state, 'unobserved');
  const compare = new URL(
    'http://fixture/api/v1/features/countries/comparison?' +
      new URLSearchParams({
        country: '测试甲区',
        start_time: '2026-03-01T00:15:00Z',
        end_time: '2026-03-01T08:30:00+08:00',
        reference_start_time: '2026-03-01 08:00:00',
        reference_end_time: '2026-03-01 08:15:00',
      }),
  );
  assert.equal(worldResponse(compare, makeWorld()).status, 200);
  compare.searchParams.set('version', 'old');
  assert.equal(worldResponse(compare, makeWorld()).status, 409);
});
test('真实定义约束：缺口主值空、空结束文本未知、单ASN不伪造前窗', () => {
  const w = makeWorld({ caseId: 'C22' }),
    s = w.samples[0].sample;
  assert.deepEqual(s.resources, { ipv4_addresses: null, ipv6_addresses: null });
  assert.equal(s.resources_lower_bound.ipv6_addresses, '18446744073709551617');
  const life = makeWorld({ caseId: 'C25' });
  assert.equal(eventRecord(life.records[2], life).item.lifecycle.state, 'unknown');
  const r = worldResponse(
    new URL(
      'http://fixture/api/v1/features/ases/overview?asn=64500&start_time=2026-03-01%2008:00:00&end_time=2026-03-01%2008:30:00',
    ),
    makeWorld({ caseId: 'C20' }),
  );
  assert.equal(r.body.selected_asn.ipv4_prefix_change, null);
  assert.equal(r.body.selected_asn.previous_sample_count, 0);
});

test('路径关联先按受影响 AS 与搜索词过滤，再分页；无匹配不返回其他 AS', () => {
  const w = makeWorld({ caseId: 'C36' });
  const path = '/api/v2/country-outages/synthetic-incident/path-downstreams';
  const get = (extra) =>
    worldResponse(
      new URL(
        'http://fixture' +
          path +
          '?' +
          new URLSearchParams({ publication_id: w.publication, ...extra }),
      ),
      w,
    );
  for (const query of [{ affected_asn: '64501' }, { query: 'AS99999' }]) {
    const result = get(query);
    assert.equal(result.status, 200);
    assert.equal(result.body.total, 0);
    assert.deepEqual(result.body.items, []);
    assert.equal(validateFrozenResponse(path, result).valid, true);
  }
  const result = get({
    affected_asn: '64500',
    query: ' AS64501 ',
    scope: 'concurrent',
    page: '9',
    page_size: '1',
  });
  assert.equal(result.body.total, 1);
  assert.equal(result.body.page, 1);
  assert.equal(result.body.items[0].affected_asn, 64500);
});

test('版本错误逐入口遵守错误合同，不能因错误正文格式使模型调用变成评测无效', () => {
  const w = makeWorld({ caseId: 'C28' });
  for (const [path, query] of [
    ['/api/v1/core-overview', {}],
    ['/api/v1/core-overview/record', { ref: 'synthetic' }],
    ['/api/v1/country-samples/members', { country: 'AA', at: at(30) }],
    [
      '/api/v1/features/countries/series',
      { country: '测试甲区', start_time: at(0), end_time: at(30) },
    ],
  ]) {
    const result = worldResponse(
      new URL(
        'http://fixture' +
          path +
          '?' +
          new URLSearchParams({ ...query, version: 'delivery_' + '0'.repeat(64) }),
      ),
      w,
    );
    assert.equal(result.status, 409);
    const checked = validateFrozenResponse(path, result);
    assert.equal(checked.valid, true, path + JSON.stringify(checked.errors));
  }
});

test('国家名单无效版本参数返回合同规定的不可用错误，不伪装成版本冲突', () => {
  const path = '/api/v1/country-samples/members';
  const result = worldResponse(new URL('http://fixture' + path + '?' +
    new URLSearchParams({ country: 'AA', at: at(30), version: 'wrong-version' })), makeWorld({ caseId: 'C28' }));
  assert.equal(result.status, 400);
  assert.equal(result.body.state, 'unavailable');
  assert.equal(validateFrozenResponse(path, result).valid, true);
});

test('引用型响应合同也校验正文；C30 摘要与结构化事件类型一致', () => {
  assert.equal(
    validateFrozenResponse('/api/v1/features/outages/country-prefix', { status: 200, body: {} })
      .valid,
    false,
  );
  const w = makeWorld({ caseId: 'C30' });
  const result = eventRecord(w.records[0], w);
  assert.equal(result.item.kind, 'as_outage');
  assert.equal(result.record.record.common.summary.value, 'AS64500 AS 中断记录');
});
