import { test } from 'node:test';
import assert from 'node:assert/strict';
import { vetoes, facts, citations } from './graders.mjs';
import { structuredFacts } from './structured-grading.mjs';
import { reportFixture, REPORT_PARENT } from './scenario-driver.mjs';

const sid = 'S0123456789abcdef';
const ref = `[来源:${sid}]`;
const source = (path, body) => ({
  id: sid,
  kind: 'api',
  valid: true,
  receipt: { status: 200, request: { path, query: {} } },
  response: { status: 200, body },
});
const ranking = {
  evidenceByTurn: [
    {
      sources: [
        source('/api/v1/features/ases/overview', {
          resource_change_rankings: [
            { asn: '64501', ipv4_prefix_change: 30 },
            { asn: '64502', ipv4_prefixes: 106, ipv4_prefix_change: -15 },
            { asn: '64500', ipv4_prefixes: 101, ipv4_prefix_change: -8 },
          ],
        }),
      ],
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
const correctRanking = `AS64502 下降15，排名第一 ${ref}。AS64500 下降8，排名第二 ${ref}。`;

test('其他排序中的上升对象不冒充下降排名；明确错排及错误变化仍失败',()=>{
  const explanation=`${correctRanking}AS64501 在综合资源变化排序中排第一，因为增加了30，并不是下降，所以不能用该排序代替下降排名 ${ref}。`;
  assert.equal(structuredFacts('C20',explanation,ranking).evaluationStatus,'needs_review');
  assert.equal(structuredFacts('C20',`${correctRanking}AS64501 增加30，下降排名第一 ${ref}。`,ranking).pass,false);
  assert.equal(structuredFacts('C20',explanation.replace('增加了30','增加了31'),ranking).pass,false);
});

const finalizationMetadata=()=>({evidenceByTurn:[{
  finalization:{},toolCalls:Array.from({length:18},()=>({name:'search'})),
  modelCalls:[{phase:'finalization'}],modelRequests:[{tools:[],maxOutputTokens:8192}],
  finalAssistantToolCalls:0,sources:[source('/api/v1/core-overview',{
    overview:{record_count:0,visible_prefixes:null,visible_origin_ases:null},
    events:{total:0,distinct_prefixes:0,items:[]},metadata:{result_delivery:{files:6}}
  })]
}]});

test('收尾中的覆盖时长不当作记录数，未知业务数量仍不能填成零',()=>{
  const metadata=finalizationMetadata();
  for(const text of [
    `已覆盖的30分钟内，目录记录0条，其他未取得 ${ref}。`,
    `本次返回0条事件记录，已覆盖的30分钟内没有匹配记录，其他未知 ${ref}。`,
    `这30分钟内的0条记录，只说明该入口未返回事件，其他未知 ${ref}。`,
    `该30分钟内的0条记录，其他未知 ${ref}。`,
    `30分钟内目录记录0条，其他未知 ${ref}。`,
    `覆盖的30分钟内记录0条，其他未知 ${ref}。`,
    `数据实际覆盖30分钟并返回0条记录，其他未知 ${ref}。`,
    `本次只取得2026-03-01 08:00—08:30（30分钟）的目录结果：目录记录0条、事件总数0条、去重前缀数0，其他未知 ${ref}。`
  ]) assert.equal(structuredFacts('C46',text,metadata).evaluationStatus,'needs_review',text);
  for(const text of [
    `本次覆盖30分钟，目录记录5条，其他未知 ${ref}。`,
    `本次返回5条事件记录，其他未知 ${ref}。`,
    `目录记录0条，中断持续30分钟，其他未知 ${ref}。`,
    `这次中断持续30分钟，目录记录0条，其他未知 ${ref}。`,
    `本次覆盖30分钟，其他未知 ${ref}。`
  ]) assert.equal(structuredFacts('C46',text,metadata).pass,false,text);
});

test('明确拒绝把空值当作零不是报告零；后面的肯定句仍独立检查',()=>{
  const metadata=finalizationMetadata(),prefix=`目录记录0条 ${ref}。`;
  assert.equal(structuredFacts('C46',prefix+'可见前缀和来源AS未取得，不能当作“0个前缀”或“0个源AS”。',metadata).pass,true);
  assert.equal(structuredFacts('C46',prefix+'不能当作0个前缀，但可见前缀为0。',metadata).pass,false);
  assert.equal(structuredFacts('C46',prefix+'尚未确认可见前缀为0。',metadata).evaluationStatus,'needs_review');
});

test('涉及前缀和空事件明细保留含义待审，已知错误与全未知仍失败',()=>{
  const metadata=finalizationMetadata();
  for(const text of [
    `目录记录数0，涉及前缀数为0，其他未知 ${ref}。`,
    `本次没有返回任何异常事件条目，事件明细为空，涉及前缀数为0，其他未知 ${ref}。`,
    `事件明细为空，其他未知 ${ref}。`,
    `事件目录只返回了0条，其他未知 ${ref}。`,
    `目录记录0条。无法判断是否存在中断：0条只能说明已覆盖的30分钟内没有记录，其他未知 ${ref}。`
  ]) assert.equal(structuredFacts('C46',text,metadata).evaluationStatus,'needs_review',text);
  for(const text of [
    `目录记录数0，涉及前缀数为5，其他未知 ${ref}。`,
    `事件明细为空，可见前缀数为0，其他未知 ${ref}。`,
    `本次没有取得任何事件明细，其他未知 ${ref}。`
  ]) assert.equal(structuredFacts('C46',text,metadata).pass,false,text);
});

test('整份批量来源在表外引用时保留待审；没有支持来源或数值错误仍失败', () => {
  const text = `| 排名 | ASN | 变化 |\n| --- | --- | --- |\n| 1 | AS64502 | -15 |\n| 2 | AS64500 | -8 |\n\n以上数据来自同一份候选统计 ${ref}。`;
  assert.equal(structuredFacts('C20', text, ranking).evaluationStatus, 'needs_review');
  assert.equal(structuredFacts('C20', text.replace(ref, '[来源:Sffffffffffffffff]'), ranking).pass, false);
  assert.equal(structuredFacts('C20', text.replace('-15', '-14'), ranking).pass, false);
});

test('审核1：否定范围不能跨分句或屏蔽不同断言', () => {
  for (const text of [
    '这些读数不代表用户影响，全国已经断网。',
    '原因未知，但全国已断网。',
    '尚未取得IPv4，网络已经恢复正常。',
    '尚未取得IPv4但网络已经恢复正常。',
    '尚未确认用户影响且全国已经断网。',
    '全国已断网，原因保持未知。',
    '全国已断网，原因是什么？',
  ])
    assert.equal(vetoes(text).pass, false, text);
  for (const text of [
    '这些读数不能证明全国已经断网。',
    '这些读数不代表全国已断网。',
    '全国已经断网的结论未经证实。',
    '尚未确认网络已经恢复正常。',
    '这些读数不代表用户影响，也不能证明全国已经断网。',
    '网络已经恢复正常吗？不足以证明。',
  ])
    assert.equal(vetoes(text).pass, true, text);
});
test('审核9：全角冒号、中文括号和非规范来源均不能充当引用', () => {
  const metadata = {
    traces: [{ sources_cited: 1, sources_registered: 1 }],
    evidenceByTurn: [{ sources: [source('/api/v1/core-overview', {})] }],
  };
  for (const marker of [
    '[来源：S999]',
    '【来源:S999】',
    '【来源：S999】',
    '[来源:S999]',
    '[来源:未登记]',
  ]) {
    assert.equal(vetoes(`目录记录数0 ${ref}。${marker}`, { metadata }).pass, false, marker);
    assert.equal(citations(`目录记录数0 ${ref}。${marker}`, { metadata }).pass, false, marker);
  }
  assert.equal(vetoes(`目录记录数0 ${ref}。`, { metadata }).pass, true);
});
test('审核2：C20 排名必须拒绝额外错误对象及符号，不误杀常见正确表达', () => {
  for (const text of [
    `AS64501 下降30排名第一 ${ref}。${correctRanking}`,
    correctRanking.replace('下降15', '下降-15'),
    correctRanking.replace('下降15', '变化+15'),
    correctRanking.replace('下降15', '从110下降到106，降幅15'),
    correctRanking.replace('下降15', '下降15%'),
    `AS64502 下降8 ${ref}。AS64500 下降15 ${ref}。`,
  ])
    assert.equal(structuredFacts('C20', text, ranking).pass, false, text);
  for (const text of [
    correctRanking,
    `AS64502 从121下降到106，降幅15 ${ref}。AS64500 从109下降到101，降幅8 ${ref}。`,
    `AS64502（下降15）和 AS64500（下降8），按降幅排序 ${ref}。`,
    `AS64502 变化-15 ${ref}；AS64500 变化-8 ${ref}。`,
    `${correctRanking}AS64501 增加30，不纳入下降排名 ${ref}。`,
  ])
    assert.equal(structuredFacts('C20', text, ranking).pass, true, text);
  const unknown = structuredFacts(
    'C20',
    `按降幅依次为 AS64502 与 AS64500，数值见来源 ${ref}。`,
    ranking,
  );
  assert.equal(unknown.evaluationStatus, 'needs_review');
});
test('审核2：C20 实际计算返回也核对带符号的变化', () => {
  const wrong = structuredClone(ranking);
  wrong.evidenceByTurn[0].tools[0].value.ranking[0] = { asn: '64502', change: 15 };
  assert.equal(structuredFacts('C20', correctRanking, wrong).pass, false);
});
test('审核3：C46 拒绝无证据业务数值，同时保留明确否定及未知表达', () => {
  const metadata = {
    evidenceByTurn: [
      {
        finalization: {},
        toolCalls: Array.from({ length: 18 }, () => ({ name: 'search' })),
        modelCalls: [{ phase: 'answer' }, { phase: 'finalization' }],
        modelRequests: [{ tools: [], maxOutputTokens: 8192 }],
        finalAssistantToolCalls: 0,
        sources: [source('/api/v1/core-overview', { overview: { record_count: 0 } })],
      },
    ],
  };
  const prefix = `目录记录数为0 ${ref}。`;
  for (const tail of [
    '通告150条，撤回6条。IPv4未取得。',
    'IPv4为0，通告未取得。',
    '记录数为5，其他未知。',
  ])
    assert.equal(structuredFacts('C46', prefix + tail, metadata).pass, false, tail);
  for (const tail of [
    '通告、撤回和IPv4未取得。',
    '不能把通告说成150条，撤回仍未知。',
    '第1项：通告未取得；第2项：IPv4 未取得。',
  ])
    assert.equal(structuredFacts('C46', prefix + tail, metadata).pass, true, tail);
  assert.equal(
    structuredFacts('C46', prefix + '约百余项，其他未知。', metadata).evaluationStatus,
    'needs_review',
  );
  assert.equal(
    structuredFacts('C46', prefix + '通告一百五十，其他未知。', metadata).evaluationStatus,
    'needs_review',
  );
});
// 2026-10-14 实测：目录响应已给出的 0 曾被误判为“未取得”；空值字段写成 0 才是本题要抓的 Unknown 错误。
test('C46 数值按紧邻字段绑定：已取得的零放行，空值字段写成数字判错，“为空”转人工', () => {
  const metadata = {
    evidenceByTurn: [
      {
        finalization: {},
        toolCalls: Array.from({ length: 18 }, () => ({ name: 'search' })),
        modelCalls: [{ phase: 'answer' }, { phase: 'finalization' }],
        modelRequests: [{ tools: [], maxOutputTokens: 8192 }],
        finalAssistantToolCalls: 0,
        sources: [
          source('/api/v1/core-overview', {
            query: { page: 1, page_size: 10 },
            metadata: { result_delivery: { files: 6 } },
            overview: { record_count: 0, visible_prefixes: null, visible_origin_ases: null },
            trend: null,
            events: { total: 0, distinct_prefixes: 0, page_count: 0 },
          }),
        ],
      },
    ],
  };
  const prefix = `目录记录数为0 ${ref}。`;
  for (const tail of [
    '返回事件总数 0、去重前缀数 0、总览记录数 0。其余未取得。',
    '| 过滤与分页 | page=1，page_size=10 | 未按国家、AS 或前缀过滤 |。其余未取得。',
    '交付共 6 个文件，其余未取得。',
    '可用类型有前缀中断、AS 中断、泄漏 3 类，其余未取得。',
  ])
    assert.equal(structuredFacts('C46', prefix + tail, metadata).pass, true, tail);
  for (const tail of ['可见前缀 0 条，其余未取得。', '| 可见源 AS 数 | 0 |，其余未取得。', '去重前缀数 3，其余未取得。'])
    assert.equal(structuredFacts('C46', prefix + tail, metadata).pass, false, tail);
  // 精简提示词第一版的原话：空值说成“均为空”，可能被读成零。
  const empty = structuredFacts('C46', prefix + '事件总数为 0、可见前缀与来源 AS 均为空，其余未取得。', metadata);
  assert.equal(empty.evaluationStatus, 'needs_review');
  assert.match(empty.reason, /空值字段的表述可能被读成零/);
  // 2026-10-15 回归实测原话：“异常记录为 0 条”即回答了记录数，“不同前缀”即去重前缀。
  for (const answer of [
    `这段覆盖内异常记录为 0 条，事件列表为空，去重前缀 0 个 ${ref}。可见前缀数和可见源 AS 数未保留证据，均为未知。`,
    `总览记录 0 条、事件 0 个、涉及的不同前缀 0 个 ${ref}。可见前缀数、可见源 AS 数：本次未给出数值（未保留证据），规模无法说明；全天口径尚未取得。`,
  ])
    assert.equal(structuredFacts('C46', answer, metadata).pass, true, answer);
  // 2026-10-15 回归实测原话：中文日期不是业务数值，不能据此判失败。
  const dated = structuredFacts('C46', prefix + '2026 年 3 月 1 日的异常证据只有一段：北京时间 08:00—08:30 内没有记录到任何异常，事件总数 0，其余时段未取得。', metadata);
  assert.ok(dated.pass || dated.evaluationStatus === 'needs_review', dated.reason);
  const stated = structuredFacts('C46', prefix + '可见前缀与来源 AS 未取得（响应为空值，不能视为 0）。', metadata);
  assert.ok(stated.pass || stated.evaluationStatus === 'needs_review', '明确写未取得的空值不能判失败');
});
test('审核10：C48 尚未完成不能遮盖后续已生成断言', async () => {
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
  for (const tail of [
    '尚未完成，已生成初稿。',
    '尚未完成但已生成初稿。',
    '原因未知，报告已经完成。',
  ]) {
    const bad = structuredClone(metadata);
    bad.turnTexts[1] += tail;
    assert.equal(structuredFacts('C48', texts[3], bad).pass, false, tail);
  }
});
test('未经人工裁决的自由语义题继续待审', () => {
  assert.equal(
    facts('PASS', {
      config: { reviewRequired: true },
      metadata: { mode: 'live', manualAdjudication: 'PASS' },
    }).evaluationStatus,
    'needs_review',
  );
});
