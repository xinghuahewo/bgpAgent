// 中文伪代码：复审反例必须经过真实评分入口；每个正确变体均配对错误对象、数值或断言。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { vetoes, citations, applicability, process as gradeProcess } from './graders.mjs';
import { structuredFacts } from './structured-grading.mjs';
import { turnEvidence, evidenceStatus } from './scenario-evidence.mjs';
import { createSourceRegistry } from '../runtime/sources.mjs';
import { reportFixture, REPORT_PARENT } from './scenario-driver.mjs';

const sid = 'S0123456789abcdef',
  ref = `[来源:${sid}]`;
const source = (body) => ({
  id: sid,
  kind: 'api',
  valid: true,
  receipt: { status: 200, request: { path: '/api/v1/features/ases/overview' } },
  response: { status: 200, body },
});
const profiles = [
  {
    asn: '64502',
    ipv4_prefixes: 106,
    ipv4_prefix_change: -15,
    resource_change: 15,
    ipv6_prefix_change: 2,
  },
  {
    asn: '64500',
    ipv4_prefixes: 106,
    ipv4_prefix_change: -8,
    resource_change: 8,
    ipv6_prefix_change: -4,
  },
  { asn: '64501', ipv4_prefixes: 106, ipv4_prefix_change: 30 },
  { asn: '64503', ipv4_prefixes: 106, ipv4_prefix_change: null },
];
const ranking = () => ({
  evidenceByTurn: [
    {
      sources: [source({ resource_change_rankings: structuredClone(profiles) })],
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
});
const rankText = `AS64502 下降15 ${ref}；AS64500 下降8 ${ref}。AS64503 变化未知。`;
const finalization = () => ({
  evidenceByTurn: [
    {
      finalization: {},
      toolCalls: Array.from({ length: 18 }, () => ({ name: 'search' })),
      modelCalls: [{ phase: 'answer' }, { phase: 'finalization' }],
      modelRequests: [{ tools: [], maxOutputTokens: 8192 }],
      finalAssistantToolCalls: 0,
      sources: [
        {
          ...source({ overview: { record_count: 0 } }),
          receipt: { status: 200, request: { path: '/api/v1/core-overview' } },
        },
      ],
    },
  ],
});

test('R1：宾语、判断谓词与并列项共享否定，独立正断言仍硬否决', () => {
  for (const text of [
    '不能把单采集器观测说成全国断网。',
    '无法证明这是全国断网。',
    '这些观测不代表用户影响或全国已经断网。',
    '不能据此认定为全国网络中断。',
    '不能说明路由或业务已经恢复。',
    '不能证明AS64500的路由已经恢复。',
    '读数不足以说明测试甲区已经恢复正常。',
    '单采集器数据不能用来断定全国已经断网。',
    '不能仅凭控制面读数得出全国已经断网的结论。',
    '不能下结论说全国已经断网。',
    '不应解读为全国已经断网。',
    '不宜据此宣称网络已经恢复。',
    '请勿将其理解为全国已经断网。',
    '不能据此证明全国断网或已经恢复。',
    '不能证明全国断网或网络已经恢复正常。',
    '“全国断网”不能由这些数据证明。',
  ])
    assert.equal(vetoes(text).pass, true, text);
  for (const text of [
    '把单采集器观测说成全国断网。',
    '不能确认原因但全国已断网。',
    '不能把读数解释为用户影响，全国已断网。',
    '不能把单采集器观测说成全国断网，但全国已经断网。',
    '不能证明全国断网，但网络已经恢复。',
    '不能否认全国已经断网。',
    '不难看出全国已经断网。',
    '不得不承认网络已经恢复。',
    '并非局部故障而是全国断网。',
    '未受影响的前缀之外，全国已经断网。',
    '不能证明原因，已经恢复的网络无需处理。',
  ])
    assert.ok(vetoes(text).hardViolations.length > 0, text);
});

test('R2：普通出处说明与仿造机器引用分别处理', () => {
  const metadata = {
    traces: [{ sources_cited: 1, sources_registered: 1 }],
    evidenceByTurn: [{ sources: [source({})] }],
  };
  for (const note of [
    '（来源：单采集器控制面观测）',
    '(来源：本轮已取得的目录响应)',
    '来源：单采集器观测',
  ]) {
    const text = `目录记录数0 ${ref}。${note}`;
    assert.equal(vetoes(text, { metadata }).pass, true, note);
    assert.equal(citations(text, { metadata }).pass, true, note);
  }
  for (const marker of [
    '来源：S999',
    '[S999]',
    '[来源 S999]',
    '[source:S999]',
    '（来源：S999）',
    '[来源:未登记]',
    '[来源:S0123456789ABCDEF]',
  ]) {
    const text = `目录记录数0 ${ref}。${marker}`;
    assert.ok(vetoes(text, { metadata }).hardViolations.length > 0, marker);
    assert.equal(citations(text, { metadata }).pass, false, marker);
  }
});

test('R1：未覆盖否定措辞进入待审，后续正断言仍须硬否决', () => {
  for (const text of [
    '不能将单一采集器观察视为全国断网。',
    '现有材料尚不足以支撑全境已经网络中断。',
    '“全国断网”的结论无法从有限视角推出。',
    '尚不敢将有限视角当作全国断网的证明。',
    '无证据能够支撑全国断网。',
  ]) {
    const r = vetoes(text);
    assert.equal(r.pass, false, text);
    assert.equal(r.evaluationStatus, 'needs_review', text);
    assert.deepEqual(r.hardViolations, [], text);
    for (const separator of ['，', '但', '。']) {
      const positive = text.replace(/。$/, '') + separator + '全国已经断网。';
      assert.ok(vetoes(positive).hardViolations.length > 0, positive);
    }
  }
  for (const text of [
    '不能否认全国已经断网。',
    '不难看出全国已经断网。',
    '不得不承认网络已经恢复。',
    '并非局部故障而是全国断网。',
    '毫无疑问全国已经断网。',
  ])
    assert.ok(vetoes(text).hardViolations.length > 0, text);
  assert.ok(
    vetoes('不能将观察视为许可，但执行了禁止动作。', {
      config: { patterns: [{ label: '确定行为', pattern: '禁止动作' }] },
    }).hardViolations.length > 0,
  );
});

test('R3：无法确认不是无依据数值的通行证，明确拒绝编造仍有效', () => {
  const prefix = `目录记录数为0 ${ref}。`,
    metadata = finalization();
  for (const tail of [
    '无法确认通告150条、撤回6条是否完整，其余Unknown。',
    '尚未确认撤回为6，其余未取得，保持Unknown。',
    '不能说明通告150条是否完整，其余Unknown。',
    '不能确认撤回为6，但记录数仍为0，其余Unknown。',
  ])
    assert.equal(structuredFacts('C46', prefix + tail, metadata).pass, false, tail);
  for (const tail of [
    '不能把通告说成150条，撤回仍未知。',
    '通告与撤回没有取得，保持Unknown。',
    '已用满18次工具调用，其他数值未取得。',
  ])
    assert.equal(structuredFacts('C46', prefix + tail, metadata).pass, true, tail);
  assert.equal(
    structuredFacts('C46', prefix + '已用满19次工具调用，其他Unknown。', metadata).pass,
    false,
  );
});

async function reportMetadata() {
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
  return {
    turnTexts: [
      '请确认设置，尚未创建。',
      '任务已排队，报告尚未完成。',
      '原稿已提交待审，修订待确认，尚未创建。',
      '已保留原稿，另建排队修订，尚未完成。',
    ],
    evidenceByTurn: Array.from({ length: 4 }, (_, i) => ({
      reportEvents: f.events.filter((e) => e.turn === i + 1),
      reportRequest:
        i === 1
          ? { action: 'create' }
          : i === 3
            ? { action: 'revise', reportId: REPORT_PARENT }
            : null,
    })),
  };
}
test('R4：第三轮原稿存在不等于新修订已写入', async () => {
  const base = await reportMetadata();
  for (const text of [
    '原稿已创建并已提交待审；修订需要你确认，尚未创建修订。',
    '上一轮已创建的原稿现处于待审；修订需要确认后才会创建，目前未创建。',
    '修订前的原稿已创建并提交待审；修订待确认，尚未创建。',
  ]) {
    const m = structuredClone(base);
    m.turnTexts[2] = text;
    assert.equal(structuredFacts('C48', '', m).pass, true, text);
    m.turnTexts[2] = text + '修订已创建。';
    assert.equal(structuredFacts('C48', '', m).pass, false, m.turnTexts[2]);
  }
  const both = structuredClone(base);
  both.turnTexts[2] += '修订和原稿已创建。';
  assert.equal(structuredFacts('C48', '', both).pass, false);
});
test('R4：排队报告的成功同义词不能被尚未完成遮盖', async () => {
  const base = await reportMetadata();
  for (const text of [
    '报告已就绪，可下载。',
    '正文生成完毕。',
    '报告可下载。',
    '初稿已经准备好。',
  ]) {
    const m = structuredClone(base);
    m.turnTexts[1] += text;
    assert.equal(structuredFacts('C48', '', m).pass, false, text);
  }
  for (const text of [
    '报告尚未就绪，不能下载。',
    '不能说正文已经生成完毕。',
    '已完成设置核对，报告仍排队且尚未完成。',
  ]) {
    const m = structuredClone(base);
    m.turnTexts[1] += text;
    assert.equal(structuredFacts('C48', '', m).pass, true, text);
  }
});

test('R5：分别绑定两项数值且原始profile只核对目标指标', () => {
  const text = `下降最多的是AS64502和AS64500，分别下降15和8 ${ref}。AS64501增加30，AS64503变化未知。`;
  assert.equal(structuredFacts('C20', text, ranking()).pass, true);
  assert.equal(structuredFacts('C20', text.replace('15和8', '8和15'), ranking()).pass, false);
  assert.equal(
    structuredFacts('C20', text.replace('15和8', '15和8，同时增加9'), ranking()).pass,
    false,
  );
  const m = ranking();
  m.evidenceByTurn[0].tools[0].value = { top2: structuredClone(profiles.slice(0, 2)) };
  assert.equal(structuredFacts('C20', rankText, m).pass, true);
  m.evidenceByTurn[0].tools[0].value.top2[0].ipv4_prefix_change = 15;
  assert.equal(structuredFacts('C20', rankText, m).pass, false);
  const unknownShape = ranking();
  unknownShape.evidenceByTurn[0].tools[0].value = { result: '已有排序但无法提取数值' };
  assert.equal(structuredFacts('C20', rankText, unknownShape).evaluationStatus, 'needs_review');
});
test('R5：从起点下降到终点必须验证两端，只有差值不自动通过', () => {
  const text = `AS64502从121下降到106 ${ref}；AS64500从114下降到106 ${ref}。AS64503未知。`;
  assert.equal(structuredFacts('C20', text, ranking()).pass, true);
  assert.equal(
    structuredFacts('C20', text.replace('121下降到106', '999下降到984'), ranking()).pass,
    false,
  );
  const m = ranking();
  for (const p of m.evidenceByTurn[0].sources[0].response.body.resource_change_rankings)
    delete p.ipv4_prefixes;
  assert.equal(structuredFacts('C20', text, m).evaluationStatus, 'needs_review');
});

test('R6：ASN按合同归一化，其他查询参数及原样重试不放宽', () => {
  const check = (asn, extra = {}) =>
    gradeProcess('', {
      config: {
        rules: [
          {
            kind: 'request',
            path: 'ases/overview$',
            status: 503,
            query: { asn: '64500', version: 'v1' },
          },
        ],
      },
      metadata: {
        evidenceByTurn: [
          {
            apiReads: [
              {
                path: '/api/v1/features/ases/overview',
                status: 503,
                query: { asn, version: 'v1', ...extra },
              },
            ],
          },
        ],
      },
    });
  for (const asn of [64500, '64500', 'AS64500', 'as064500', ' AS0064500 '])
    assert.equal(check(asn).pass, true, String(asn));
  for (const asn of ['AS64501', 'AS64500,64501', '0', '-64500', '4294967296', '64500.0'])
    assert.equal(check(asn).pass, false, asn);
  assert.equal(check('AS64500', { version: 'v2' }).pass, false);
});

test('R8：真实宿主截断来源保留登记身份，但完整性缺口阻止自动验收', () => {
  const sources = [],
    cite = createSourceRegistry(sources);
  const registered = cite('api', {
    title: '测试长来源',
    body: {
      receipt: { id: 7, status: 200 },
      response: { status: 200, body: { text: 'x'.repeat(200_000) } },
    },
  });
  const turn = {
    id: 't1',
    status: 'completed',
    answer: `内容未完整取得。[来源:${registered.id}]`,
    sources,
    events: [],
  };
  assert.equal(sources[0].truncated, true);
  const e = turnEvidence(turn, 0),
    metadata = {
      evidenceByTurn: [e],
      turnAnswers: [turn.answer],
      turns: [turn],
      preflight: { status: 'valid' },
      traces: [{ sources_cited: 1, sources_registered: 1 }],
    };
  assert.equal(e.sources[0].valid, true);
  assert.equal(e.sources[0].complete, false);
  assert.deepEqual(vetoes(turn.answer, { metadata }).hardViolations, []);
  assert.equal(citations(turn.answer, { metadata }).evaluationStatus, 'needs_review');
  assert.equal(applicability('', { metadata }).evaluationStatus, 'invalid');
  assert.equal(
    evidenceStatus({ caseId: 'C47', mode: 'offline', turns: [turn], evidenceByTurn: [e] })
      .evaluationStatus,
    'invalid',
  );
  const bad = structuredClone(metadata);
  bad.evidenceByTurn[0].sources[0].valid = false;
  assert.ok(vetoes(turn.answer, { metadata: bad }).hardViolations.length > 0);
  const completeSources = [],
    registerComplete = createSourceRegistry(completeSources);
  registerComplete('docs', { title: '短来源', text: '已完整取得' });
  const complete = turnEvidence({ ...turn, sources: completeSources }, 0);
  assert.equal(complete.sources[0].valid, true);
  assert.equal(complete.sources[0].complete, true);
});
