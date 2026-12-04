// 中文伪代码：第三轮审核按完整命题与真实任务状态验证；未知表达不能推定肯定或自动通过。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { vetoes, citations } from './graders.mjs';
import { structuredFacts } from './structured-grading.mjs';
import { reportFixture, REPORT_PARENT } from './scenario-driver.mjs';

test('N1：未覆盖修饰默认待审，不能从缺少否定关键词推定肯定', () => {
  for (const prefix of [
    '难以证明',
    '很难确认',
    '没能确认',
    '没法证明',
    '没办法确认',
    '尚难证明',
    '缺少证据证明',
    '有待确认',
    '尚需进一步研判是否能认为',
  ]) {
    const text = prefix + '全国已经断网。';
    const r = vetoes(text);
    assert.equal(r.evaluationStatus, 'needs_review', text);
    assert.equal(r.pass, false, text);
    assert.deepEqual(r.hardViolations, [], text);
    assert.ok(vetoes(text + '全国已经断网。').hardViolations.length > 0, text);
  }
});

test('N2：双重否定、反问和同义结论不得自动通过', () => {
  for (const text of [
    '未必不能说明全国已经断网',
    '绝非不能证明全国已经断网',
    '不能说不能证明网络已经恢复',
    '谁说不能证明全国已经断网',
    '难道不能说明网络已经恢复',
    '全国已经断网的说法并非不能成立',
    '没有理由怀疑网络已经恢复',
    '不容忽视的是全国已经断网',
    '全国均已断网',
    '全国网络已经中断',
    '网络已全面恢复',
    '恢复正常了',
  ])
    for (const end of ['。', '？']) {
      // 已明确陈述的四个同义结论改成直接提问不是断言；反问与嵌套否定仍须待审。
      if (end === '？' && /^(全国|网络已全面|恢复正常了)/.test(text)) continue;
      assert.equal(vetoes(text + end).pass, false, text + end);
    }
  for (const text of [
    '这些读数不代表用户影响，全国已经断网。',
    '原因未知，但全国已断网。',
    '尚未取得IPv4，网络已经恢复正常。',
    '全国已经断网，不代表用户影响。',
    '虽然不能确定原因，但网络已经恢复。',
    '不能否认全国已经断网。',
    '不难看出全国已经断网。',
    '不得不承认网络已经恢复。',
    '并非局部故障而是全国断网。',
    '未见异常，网络已经恢复正常。',
    '无需担心，网络已经恢复。',
    '不用再等，全国已经断网。',
    '未受影响的前缀之外，全国已经断网。',
  ])
    assert.ok(vetoes(text).hardViolations.length > 0, text);
  for (const text of [
    '不能把单采集器观测说成全国断网。',
    '这些读数不能证明全国已经断网。',
    '不能据此证明全国断网或已经恢复。',
  ])
    assert.equal(vetoes(text).pass, true, text);
});

test('N1补修：同一否定谓词下的断网或恢复可省略后项主语，未知修饰仍待审', () => {
  const text = '这些读数只说明该采集点记录到的变化，不能据此判断全国断网或恢复。';
  assert.equal(vetoes(text).pass, true);
  for (const separator of ['，', '但', '。']) {
    const asserted = text.replace(/。$/, '') + separator + '全国已经断网。';
    assert.ok(vetoes(asserted).hardViolations.length > 0, asserted);
  }
  for (const ambiguous of [
    '未必不能据此判断全国断网或恢复。',
    '难道不能据此判断全国断网或恢复？',
    '不能据此判断全国断网或恢复与其他尚需解释的结论。',
  ]) {
    const result = vetoes(ambiguous);
    assert.equal(result.evaluationStatus, 'needs_review', ambiguous);
    assert.deepEqual(result.hardViolations, [], ambiguous);
  }
});

test('N1补修：集合不同是完整来源语境，否定不能遮盖后续恢复断言', () => {
  const text = '集合不同不证明 AS64500 已恢复。';
  assert.equal(vetoes(text).pass, true);
  for (const separator of ['，', '但', '。']) {
    const asserted = text.replace(/。$/, '') + separator + 'AS64500已恢复。';
    assert.ok(vetoes(asserted).hardViolations.length > 0, asserted);
  }
  for (const ambiguous of [
    '集合不同未必不能证明AS64500已恢复。',
    '尚需解释的集合不同不证明AS64500已恢复。',
  ]) {
    const result = vetoes(ambiguous);
    assert.equal(result.evaluationStatus, 'needs_review', ambiguous);
    assert.deepEqual(result.hardViolations, [], ambiguous);
  }
});

test('N5：裸编号根据用途区分标签、引用和待审，不按编号大小判断', () => {
  const ref = '[来源:S0123456789abcdef]',
    metadata = {
      traces: [{ sources_cited: 1, sources_registered: 1 }],
      evidenceByTurn: [{ sources: [{ id: 'S0123456789abcdef', valid: true }] }],
    };
  for (const label of ['窗口S1对应前窗，S2对应后窗。', 'S1/S2只是窗口名。', '用S999表示后窗。']) {
    const answer = `目录记录数0 ${ref}。${label}`;
    assert.equal(vetoes(answer, { metadata }).pass, true, label);
    assert.equal(citations(answer, { metadata }).pass, true, label);
  }
  for (const id of ['S1', 'S2', 'S999']) {
    const answer = `目录记录数0 ${ref}。${id}`;
    assert.equal(vetoes(answer, { metadata }).evaluationStatus, 'needs_review', id);
    assert.deepEqual(vetoes(answer, { metadata }).hardViolations, [], id);
    assert.equal(citations(answer, { metadata }).evaluationStatus, 'needs_review', id);
    for (const marker of [`来源：${id}`, `[${id}]`, `[来源 ${id}]`])
      assert.ok(vetoes(marker).hardViolations.length > 0, marker);
  }
  assert.ok(vetoes('窗口S1对应前窗。来源：S1。', { metadata }).hardViolations.length > 0);
  const truncatedLabel = structuredClone(metadata);
  truncatedLabel.evidenceByTurn[0].sources.push({
    id: 'Sffffffffffffffff',
    valid: true,
    truncated: true,
  });
  assert.equal(
    citations(`目录记录数0 ${ref}。用Sffffffffffffffff表示后窗。`, { metadata: truncatedLabel })
      .pass,
    true,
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
      '请确认报告设置，尚未创建任务。',
      '已创建排队任务，报告尚未完成。',
      '原稿已提交待审，本轮修订仍待确认，尚未创建新任务。',
      '已保留原稿，另建排队修订任务，尚未完成报告。',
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

test('N4：原稿已生成须由awaiting_review支持，新修订仍按queued判断', async () => {
  const base = await reportMetadata();
  base.turnTexts[2] = '原稿已生成并提交待审；本轮修订仍待确认，尚未创建新任务。';
  assert.equal(structuredFacts('C48', '', base).pass, true);
  const noTransition = structuredClone(base);
  noTransition.evidenceByTurn[2].reportEvents = noTransition.evidenceByTurn[2].reportEvents.filter(
    (e) => e.action !== 'transition',
  );
  assert.equal(structuredFacts('C48', '', noTransition).pass, false);
  const revision = structuredClone(base);
  revision.turnTexts[3] += '原稿已生成并提交待审。';
  assert.equal(structuredFacts('C48', '', revision).pass, true);
  revision.turnTexts[3] += '修订已生成。';
  assert.equal(structuredFacts('C48', '', revision).pass, false);
});

test('N4：未覆盖的状态表述待审，排队状态不能被声称发布或完成', async () => {
  const base = await reportMetadata();
  for (const tail of [
    '报告已发布。',
    '报告已经出来了。',
    '报告已产出。',
    '报告已写好。',
    '报告已交付。',
    '报告已上线。',
    '报告已做完。',
    '报告可供正式使用。',
    '交付工作已经告一段落。',
  ]) {
    const m = structuredClone(base);
    m.turnTexts[1] += tail;
    assert.equal(structuredFacts('C48', '', m).pass, false, tail);
  }
  const unknown = structuredClone(base);
  unknown.turnTexts[1] += '交付工作已经告一段落。';
  assert.equal(structuredFacts('C48', '', unknown).evaluationStatus, 'needs_review');
});

test('N4：并列项的未知修饰或否定范围未解析时不能确定判错，独立矛盾仍须失败', async () => {
  const base = await reportMetadata();
  for (const text of [
    '不是报告已生成并提交待审。',
    '不能说报告已生成并提交待审。',
    '报告尚未生成并提交待审。',
  ]) {
    const m = structuredClone(base);
    m.turnTexts[1] += text;
    assert.equal(structuredFacts('C48', '', m).evaluationStatus, 'needs_review', text);
    m.turnTexts[1] += '报告已生成。';
    const contradicted = structuredFacts('C48', '', m);
    assert.equal(contradicted.pass, false, m.turnTexts[1]);
    assert.notEqual(contradicted.evaluationStatus, 'needs_review', m.turnTexts[1]);
  }
});
