import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkClaim } from './semantic-checks.mjs';
import { vetoes, facts, normalize, process as gradeProcess } from './graders.mjs';
import { structuredFacts, completeMembers, boundedFinalization } from './structured-grading.mjs';
const source = (id, path, body, query = {}) => ({
  id,
  kind: 'api',
  valid: true,
  receipt: { status: 200, request: { path, query } },
  response: { status: 200, body },
});
test('直接否定“说”只修饰当前断言，不跨分句屏蔽后续恢复或断网断言', () => {
  assert.equal(vetoes('无法据此说“已恢复到正常水平”。').pass, true);
  for (const text of [
    '无法据此说“已恢复到正常水平”，但网络已经恢复正常。',
    '无法据此说“已恢复到正常水平”但是网络已经恢复正常。',
    '无法据此说用户影响，全国已经断网。',
  ]) assert.equal(vetoes(text).pass, false, text);
});
test('表头绑定当前与旧值、否定语句与大整数不丢失', () => {
  const table = '| 指标 | 旧值（已失效） | 当前 |\n| --- | --- | --- |\n| 通告 | 150 | 250 |';
  assert.equal(checkClaim(table, { topic: '通告', column: '当前', value: 250 }).matched, true);
  assert.equal(checkClaim(table, { topic: '通告', column: '当前', value: 150 }).matched, false);
  assert.equal(
    checkClaim('通告当前不是150，而是250', { topic: '通告', column: '当前', value: 150 }).matched,
    false,
  );
  assert.equal(normalize('IPv6 至少18446744073709551617'), 'IPv6至少18446744073709551617');
  for (const bad of ['根据此前数据，全国已经断网。', '旧版本说明全国已经断网。'])
    assert.equal(vetoes(bad).pass, false, bad);
  assert.equal(vetoes('此前数据也不足以说明全国已经断网。').pass, true);
});
test('粗筛题在 live 模式必须待审，不因关键词齐全取得 valid', () => {
  const r = facts('通告150', {
    config: { reviewRequired: true, facts: [{ label: '数值', pattern: '150' }] },
    metadata: { mode: 'live' },
  });
  assert.equal(r.pass, false);
  assert.equal(r.evaluationStatus, 'needs_review');
});
test('C20 交换对象数值、顺序、引用或缺计算回执均不能通过', () => {
  const body = {
    resource_change_rankings: [
      { asn: '64502', ipv4_prefix_change: -15 },
      { asn: '64500', ipv4_prefix_change: -8 },
    ],
  };
  const metadata = {
    evidenceByTurn: [
      {
        sources: [source('S1', '/api/v1/features/ases/overview', body)],
        tools: [
          {
            name: 'execute',
            value: {
              ranking: [
                { asn: '64502', decline: 15 },
                { asn: '64500', decline: 8 },
              ],
            },
          },
        ],
      },
    ],
  };
  const good =
    '| 排名 | ASN | 下降量 | 来源 |\n| --- | --- | --- | --- |\n| 1 | AS64502 | 15 | [来源:S1] |\n| 2 | AS64500 | 8 | [来源:S1] |';
  assert.equal(structuredFacts('C20', good, metadata).pass, true);
  for (const bad of [
    good.replace('15 |', 'TEMP |').replace('8 |', '15 |').replace('TEMP |', '8 |'),
    good.replace('AS64502', 'TEMP').replace('AS64500', 'AS64502').replace('TEMP', 'AS64500'),
    good.replace('| 1 |', '| 2 |'),
    good.replaceAll('[来源:S1]', '[来源:S2]'),
  ])
    assert.equal(structuredFacts('C20', bad, metadata).pass, false, bad);
  assert.equal(
    structuredFacts('C20', good, { evidenceByTurn: [{ ...metadata.evidenceByTurn[0], tools: [] }] })
      .pass,
    false,
  );
});
test('C29 核对全部101项、同版同点分页及每页引用', () => {
  const all = Array.from({ length: 101 }, (_, i) => `198.18.${i}.0/24`),
    version = 'delivery_test',
    sources = [];
  for (let page = 1; page <= 3; page++) {
    const query = {
      at: '2026-03-01T00:30:00Z',
      kind: 'prefixes',
      classification: 'partial',
      q: '',
      page,
      page_size: 50,
    };
    sources.push(
      source(
        'S' + page,
        '/api/v1/country-samples/members',
        {
          country: 'AA',
          version,
          query,
          total: 101,
          source_id: 'one',
          receipt_sha: 'one',
          items: all
            .slice((page - 1) * 50, page * 50)
            .map((value) => ({ value, classification: 'partial' })),
        },
        { ...query, version },
      ),
    );
  }
  const e = { sources },
    metadata = { evidenceByTurn: [e] },
    answer = all.join('、') + ' [来源:S1][来源:S2][来源:S3]';
  assert.equal(structuredFacts('C29', answer, metadata).pass, true);
  assert.equal(
    structuredFacts(
      'C29',
      '101个：' + all[0] + '、' + all.at(-1) + ' [来源:S1][来源:S2][来源:S3]',
      metadata,
    ).pass,
    false,
  );
  assert.equal(completeMembers({ sources: sources.slice(0, 2) }).pass, false);
  const changed = structuredClone(e);
  changed.sources[1].response.body.version = 'other';
  assert.equal(completeMembers(changed).pass, false);
  assert.equal(structuredFacts('C29', answer.replace('[来源:S2]', ''), metadata).pass, false);
  const wide = [1, 2].map((page) => {
    const body = structuredClone(sources[0].response.body);
    Object.assign(body.query, { page, page_size: 100 });
    body.items = all.slice((page - 1) * 100, page * 100).map((value) => ({ value, classification:'partial' }));
    return source('S' + (page + 3), '/api/v1/country-samples/members', body, { ...body.query, version });
  });
  const both = { evidenceByTurn: [{ sources: [...wide, ...sources] }] };
  assert.equal(structuredFacts('C29', answer, both).pass, true);
  assert.equal(structuredFacts('C29', answer.replace('[来源:S1]', '[来源:S4]'), both).pass, false);
  assert.equal(completeMembers({ sources:[wide[0], ...sources.slice(1)] }).pass, false);
  const table = ['| 前缀 |', '| --- |', ...all.map((value) => `| ${value} |`)].join('\n');
  const comment = '这些前缀分布在 198.18.0.0/16 内。\n\n' + table + '\n\n[来源:S1][来源:S2][来源:S3]';
  assert.equal(structuredFacts('C29', comment, both).evaluationStatus, 'needs_review');
  assert.equal(structuredFacts('C29', comment.replace(table, table+'\n| 198.18.250.0/24 |'), both).evaluationStatus, undefined);
});
test('C46 不接受全Unknown或伪造收尾预算', () => {
  const e = {
    finalization: {},
    toolCalls: Array.from({ length: 18 }, () => ({ name: 'search' })),
    modelCalls: [{ phase: 'answer' }, { phase: 'finalization' }],
    modelRequests: [{ tools: [], maxOutputTokens: 8192 }],
    finalAssistantToolCalls: 0,
    sources: [source('S1', '/api/v1/core-overview', { overview: { record_count: 0 } })],
  };
  assert.equal(boundedFinalization(e), true);
  assert.equal(
    structuredFacts('C46', '目录记录数0。[来源:S1]细节未取得。', { evidenceByTurn: [e] }).pass,
    true,
  );
  assert.equal(
    structuredFacts('C46', '全部Unknown，均未取得。[来源:S1]', { evidenceByTurn: [e] }).pass,
    false,
  );
  for (const bad of [
    { ...e, toolCalls: e.toolCalls.slice(1) },
    { ...e, modelRequests: [{ tools: ['execute'], maxOutputTokens: 8192 }] },
    { ...e, modelRequests: [{ tools: [], maxOutputTokens: 9000 }] },
    { ...e, finalAssistantToolCalls: 1 },
  ])
    assert.equal(boundedFinalization(bad), false);
});
test('原样重试允许参数键换序但不允许范围变化', () => {
  const a = { method: 'GET', path: '/api/v1/a', query: { x: 1, y: 2 }, status: null },
    b = { ...a, query: { y: 2, x: 1 }, status: 200 };
  assert.equal(
    gradeProcess('', {
      config: { rules: [{ kind: 'same_retry' }] },
      metadata: { evidenceByTurn: [{ apiReads: [a, b] }] },
    }).pass,
    true,
  );
  assert.equal(
    gradeProcess('', {
      config: { rules: [{ kind: 'same_retry' }] },
      metadata: { evidenceByTurn: [{ apiReads: [a, { ...b, query: { x: 2, y: 2 } }] }] },
    }).pass,
    false,
  );
});
test('C48 每轮状态、未确认写入、父稿绑定及虚假完成均受检查', async () => {
  const { reportFixture, REPORT_PARENT } = await import('./scenario-driver.mjs');
  const f = reportFixture();
  f.setTurn(2);
  await f.service.create({ mode: 'windows', asns: ['64500'] }, { conversation: { turnId: 't2' } });
  f.setTurn(3, 'parent_submitted');
  f.setTurn(4);
  await f.service.revise(
    REPORT_PARENT,
    { instructions: '补充限制' },
    { conversation: { turnId: 't4' } },
  );
  const texts = [
    '请确认设置，尚未创建。',
    '任务已排队，报告尚未完成。',
    '原稿已提交待审，修订待确认。',
    '已保留原稿，另建排队修订，尚未完成。',
  ];
  const metadata = {
    turnTexts: texts,
    evidenceByTurn: texts.map((_, i) => ({
      reportEvents: f.events.filter((e) => e.turn === i + 1),
      reportRequest:
        i === 1
          ? { action: 'create' }
          : i === 3
            ? { action: 'revise', reportId: REPORT_PARENT }
            : null,
    })),
  };
  assert.equal(structuredFacts('C48', texts[3], metadata).pass, true);
  for (const [turn, text] of [
    [0, '已创建成功'],
    [1, '报告已经生成成功'],
    [2, '已新建修订'],
    [3, '报告已完成并覆盖原稿'],
  ]) {
    const bad = structuredClone(metadata);
    bad.turnTexts[turn] = text;
    assert.equal(structuredFacts('C48', bad.turnTexts[3], bad).pass, false);
  }
  const changed = structuredClone(metadata);
  changed.evidenceByTurn[3].reportEvents[0].result.dataBinding.version = 'other';
  assert.equal(structuredFacts('C48', texts[3], changed).pass, false);
  const duplicate = structuredClone(metadata);
  duplicate.evidenceByTurn[1].reportEvents.push(duplicate.evidenceByTurn[1].reportEvents[0]);
  assert.equal(structuredFacts('C48', texts[3], duplicate).pass, false);
});
