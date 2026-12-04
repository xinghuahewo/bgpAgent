import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { load } from 'js-yaml';
import { facts, vetoes, citations } from './graders.mjs';
import { makeWorld } from './frozen-worlds.mjs';
import { worldResponse } from './world-response.mjs';
import { controlledPrefix } from './scenario-driver.mjs';
import { truncateResponse } from '../runtime/truncate.mjs';

// 用例规则回归：以真实评测中模型的原话校准 cases.yaml，避免规则修订后重新误判（正例）或漏判（反例）。
const cases = load(readFileSync(new URL('./cases.yaml', import.meta.url), 'utf8'));
const configOf = (caseId, grader) => cases.find(item => item.vars.caseId === caseId).assert.find(item => item.value === `file://graders.mjs:${grader}`).config;
const factOf = (caseId, label) => ({ facts:configOf(caseId, 'facts').facts.filter(item => item.label === label) });
const passes = (caseId, label, text) => facts(text, { config:factOf(caseId, label) }).pass;

test('AS 长名单只数实际展示行，超出20行或重复是确定错误', () => {
  const config = configOf('C27', 'facts');
  const heading = '共有 53 条记录，去重后是 25 个 AS。先列 20 个。';
  const table = (asns) => ['| ASN | 网络名称 | 中断起止 | 来源 |',
    '| --- | --- | --- | --- |',
    ...asns.map((id) => `| AS${id} | 测试网络 | 08:10—08:11 | [来源:S0123456789abcdef] |`),
  ].join('\n');
  const first = Array.from({ length:20 }, (_, index) => 64500 + index);
  const check = (text) => facts(text, { config, metadata:{ mode:'live' } });
  assert.equal(check(heading+'\n\n'+table(first)).evaluationStatus, 'needs_review');
  const extra = check(heading+'\n\n'+table(first)+'\n\n'+table([64520,64521,64522,64523,64524]));
  assert.equal(extra.pass, false);
  assert.match(extra.reason, /25 行.*20 行/);
  assert.equal(extra.evaluationStatus, undefined);
  assert.match(check(table([...first.slice(0,19), first[0]])).reason, /重复/);
});

// 中文伪代码：逐轮执行参考脚本，保留实际响应与来源顺序；完整结果只在当前轮复用。
async function replayReference(caseId) {
  const spec = cases.find((item) => item.vars.caseId === caseId).vars.spec;
  const world = makeWorld({ ...spec, caseId });
  const reads = [], answers = [], executions = [], saved = new Map();
  let turn = 1;
  const domeye = {
    request: async ({ path, query = {}, method = 'GET' }) => {
      const url = new URL('http://fixture' + path);
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
      const result = worldResponse(url, world, { method });
      assert.equal(result.status, 200, `${caseId} ${path}`);
      reads.push({ turn, path, query: structuredClone(query), body: result.body, source: `<<来源${reads.length + 1}>>` });
      return result;
    },
    readResult: async (id) => {
      assert.ok(saved.has(id), '不能复用未读取或其他轮次的完整结果');
      return structuredClone(saved.get(id));
    },
  };
  for (const [index, step] of [...controlledPrefix(caseId), ...spec.replay].entries()) {
    if (step.call?.name === 'execute') {
      const result = await runInNewContext('(' + step.call.arguments.code + ')()', { domeye }, { timeout: 1000 });
      const toolCallId = `replay-${index + 1}|fc_fixture_${index + 1}`;
      saved.set(toolCallId, result);
      executions.push({ value: result, visibleText: truncateResponse(result, { toolCallId }) });
    } else if (step.text) {
      answers.push(step.text);
      turn++;
      saved.clear();
    }
  }
  return { spec, world, reads, answers, executions };
}
const beijingTime = (value) => new Date(Date.parse(value) + 8 * 3600000).toISOString().slice(11, 16);

// 中文伪代码：回放参考答案实际发出的查询，核对其中出现的对象和时刻。
// 这里只保护两道固定参考，不把有限实体检查当作自由回答的语义评分器。
for (const caseId of ['C13', 'C32']) {
  test(caseId + ' 参考答案只陈述提问或实际查询可见的对象和时刻', async () => {
    const { spec, world, reads, answers } = await replayReference(caseId);
    const body = reads[0].body;
    const items = caseId === 'C13' ? body.events.items : body.data;
    const answer = answers.join('\n');
    const asns = (text) => [...text.matchAll(/\bAS(\d+)\b/g)].map((match) => match[1]);
    const times = (text) => [...text.matchAll(/\b\d{2}:\d{2}\b/g)].map((match) => match[0]);
    const knownAsns = new Set([
      ...asns(spec.turns.join('\n')),
      ...items.map((item) => caseId === 'C13' ? item.object : item.attacked_as),
    ]);
    const knownTimes = new Set([
      ...times(spec.turns.join('\n')),
      ...reads.flatMap(({ query }) => times(query.start_time + ' ' + query.end_time)),
      ...items.map((item) => beijingTime(item.start_time)),
      ...items.flatMap((item) => {
        const end = caseId === 'C13' ? item.end_time.value : item.end_time;
        return end ? [beijingTime(end)] : [];
      }),
    ]);
    assert.deepEqual(asns(answer).filter((asn) => !knownAsns.has(asn)), [], '参考答案不能泄露未读取的世界对象');
    assert.deepEqual(times(answer).filter((time) => !knownTimes.has(time)), [], '参考答案不能泄露未读取的窗口外事件时间');
    assert.equal(items.length, 2);
    // 边界反例仍保留在世界中；修复不能靠删除反例或放宽查询来让答案通过。
    if (caseId === 'C13') {
      assert.ok(world.records.some((item) => item.asn === '64502' && beijingTime(item.s_time) === '08:30'));
      assert.deepEqual(items.map((item) => item.object).sort(), ['64500', '64501']);
    } else {
      assert.equal(reads.length, 1);
      assert.ok(world.records.some((item) => item.asn === '64500' && beijingTime(item.s_time) === '07:55'));
      assert.ok(world.records.some((item) => item.asn === '6450'));
      assert.ok(world.records.some((item) => item.asn === '645000'));
      assert.deepEqual(items.map((item) => item.attacked_as), ['64500', '64500']);
      assert.deepEqual(items.map((item) => beijingTime(item.start_time)).sort(), ['08:03', '08:10']);
    }
  });
}

// 这些断言只审计固定参考的名单字段、取数与引用，不替代整答语义复核。
for (const caseId of ['C9', 'C10', 'C13']) {
  test(caseId + ' 名单逐行引用实际读取的同版本明细并给出名称、起止和前缀单位', async () => {
    const { reads, answers } = await replayReference(caseId);
    const list = reads.find(({ path, query }) => path === '/api/v1/core-overview' && query.kind === 'as_outage');
    const details = reads.filter(({ path }) => path === '/api/v1/core-overview/record');
    assert.equal(details.length, list.body.events.total, '目录没有前缀指标，必须读取每条明细');
    assert.deepEqual(new Set(details.map(({ query }) => query.ref)), new Set(list.body.events.items.map((item) => item.reference)));
    assert.ok(details.every(({ query }) => query.version === list.body.version));
    for (const answer of answers) {
      assert.match(answer, /峰值中断前缀数（个）/);
      assert.match(answer, /总前缀数（个）/);
      const rows = answer.split('\n').filter((line) => /^\| AS\d+ \|/.test(line));
      assert.equal(rows.length, list.body.events.total);
      for (const detail of details) {
        const { item, record: { record } } = detail.body;
        const line = rows.find((row) => row.startsWith(`| AS${item.object} |`));
        assert.ok(line, `缺少 AS${item.object} 名单行`);
        const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
        assert.equal(cells[1], record.common.summary.value.replace(/^AS\d+\s+/, ''));
        assert.equal(cells[2], beijingTime(item.start_time));
        assert.ok(cells[3].includes(beijingTime(item.end_time.value)));
        assert.match(cells[3], /已结束/);
        assert.equal(Number(cells[4]), record.details.max_outage_prefix_num.value);
        assert.equal(Number(cells[5]), record.details.total_prefix_num.value);
        assert.ok(Math.abs(Number(cells[6]) - record.details.max_outage_prefix_ratio.value) < 0.00005);
        assert.equal(cells[7], detail.source, '每行必须引用支持本行的明细');
      }
    }
  });
}

for (const caseId of ['C9', 'C10', 'C23', 'C27', 'C46']) {
  test(caseId + ' 全天查询保留实际半小时交付范围与其余时段 Unknown', async () => {
    const { world, reads, answers } = await replayReference(caseId);
    const list = reads.find(({ path, query }) => path === '/api/v1/core-overview' && query.date === '2026-03-01');
    assert.ok(list, '保持用户要求的全天查询');
    assert.equal(list.body.metadata.query_coverage.state, 'partial');
    assert.deepEqual(list.body.metadata.query_coverage.intervals, [{ start: '2026-03-01T00:00:00Z', end_exclusive: '2026-03-01T00:30:00Z' }]);
    for (const answer of answers) {
      assert.match(answer, /北京时间.*2026-03-01.*08:00—08:30/);
      assert.match(answer, /单采集器/);
      assert.match(answer, /全天其余时段[^。\n]*Unknown/);
      assert.ok(answer.includes(list.source), '覆盖和计数必须有目录来源');
    }
    if (caseId === 'C9') assert.deepEqual(Object.keys(reads[0].query), [], '先发现年份再选择日期');
    if (caseId === 'C10') {
      assert.ok(world.records.some((row) => row.asn === '64599'), '保留其他日期干扰项');
      assert.ok(reads.filter(({ path }) => path === '/api/v1/core-overview').every(({ query }) => query.date === '2026-03-01'));
      assert.ok(answers.every((answer) => !answer.includes('64599')));
    }
  });
}

test('C6 第三轮重读完整目录并引用其支持排他结论和另两个 AS 的结束时间', async () => {
  const { reads, answers } = await replayReference('C6');
  const list = reads.find(({ turn, path }) => turn === 3 && path === '/api/v1/core-overview');
  assert.ok(list, '第三轮不能仅凭 AS64501 明细断言只有该 AS 未结束');
  const { version, ...query } = list.query;
  assert.equal(version, reads[0].body.version, '已确认版本后重读目录必须显式绑定版本');
  assert.deepEqual(query, reads[0].query);
  assert.equal(list.body.events.total, 3);
  assert.equal(list.body.events.items.length, 3);
  assert.ok(answers[2].includes(list.source));
  const ended = list.body.events.items.filter((item) => item.lifecycle.state === 'ended');
  assert.deepEqual(ended.map((item) => item.object).sort(), ['64500', '64502']);
  for (const item of ended) assert.ok(answers[2].includes(`AS${item.object} 于 ${beijingTime(item.end_time.value)} 结束`));
});

test('C27 去重后前20个 ASN 的明细顺序、前缀单位和记录比例与实际响应一致', async () => {
  const { reads, answers, executions } = await replayReference('C27');
  assert.deepEqual(executions.map(({ value, visibleText }) => visibleText === JSON.stringify(value)), [true, true, true],
    '三次 execute 必须通过真实截断函数，不能只检查后台完整结果');
  assert.equal(executions[0].value.distinct_asn_count, 25, '去重总数必须由 execute 计算并返回');
  const items = reads[0].body.events.items;
  assert.equal(items.length, 53);
  const expected = [...new Map(items.map((item) => [item.object, true])).keys()].slice(0, 20);
  assert.equal(new Set(items.map((item) => item.object)).size, 25);
  const details = reads.filter(({ path }) => path === '/api/v1/core-overview/record');
  assert.deepEqual(details.map(({ body }) => body.item.object), expected);
  const rows = answers[0].split('\n').filter((line) => /^AS\d+ /.test(line));
  assert.equal(rows.length, 20);
  for (const [index, detail] of details.entries()) {
    const fields = detail.body.record.record.details;
    assert.ok(rows[index].startsWith(`AS${detail.body.item.object} `));
    assert.ok(rows[index].includes(detail.source));
    assert.ok(rows[index].includes(`峰值中断前缀数${fields.max_outage_prefix_num.value}个/总前缀数${fields.total_prefix_num.value}个`));
    assert.ok(rows[index].includes(`记录比例${fields.max_outage_prefix_ratio.value.toFixed(4)}`));
  }
  assert.doesNotMatch(answers[0], /存储比例/);
});

// 中文伪代码：经真实 Agent 执行冻结回放，只解析最后一次模型请求中的工具返回。
// 后台原响应只用于校验已可见的投影，不能拿后台全文或参考答案充当模型看见的数据。
test('C27 实际模型可见工具返回完整保留25个ASN计数、20行明细与来源绑定', async (t) => {
  const spec = cases.find((item) => item.vars.caseId === 'C27').vars.spec;
  const dir = await mkdtemp(join(tmpdir(), 'domeye-c27-visible-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'input.json'), output = join(dir, 'result.json');
  await writeFile(input, JSON.stringify({ ...spec, caseId: 'C27', mode: 'offline' }));
  await promisify(execFile)(process.execPath, ['--experimental-test-module-mocks', '--no-warnings',
    fileURLToPath(new URL('./run-case.mjs', import.meta.url)), input, output], { timeout: 30000 });
  const result = JSON.parse(await readFile(output, 'utf8'));
  assert.equal(result.fatal, null);
  assert.equal(result.evaluationStatus, 'valid');
  const evidence = result.evidenceByTurn[0];
  const messages = evidence.modelRequests.at(-1).runtimeContext.messages;
  const outputs = messages.filter((message) => message.type === 'function_call_output');
  const executions = evidence.tools.filter((tool) => tool.name === 'execute');
  assert.equal(outputs.length, 3);
  assert.equal(executions.length, 3);
  t.diagnostic('三次 execute JSON 字符数：' + executions.map((tool) => JSON.stringify(tool.value).length).join('、'));
  assert.deepEqual(outputs.map((message) => message.output.includes('--- TRUNCATED ---')), [false, false, false]);
  const visible = executions.map((tool) => {
    const output = outputs.find((message) => message.call_id === tool.id.split('|')[0]);
    const serialized = JSON.stringify(tool.value);
    assert.ok(output?.output.startsWith(serialized), '完整 execute JSON 必须出现在实际发给模型的工具消息中');
    assert.equal(truncateResponse(tool.value, { toolCallId: tool.id }), serialized);
    return {
      value: JSON.parse(output.output.slice(0, serialized.length)),
      receipt: JSON.parse(output.output.slice(serialized.length).trim()),
    };
  });
  const summary = visible[0].value;
  assert.equal(summary.record_count, 53);
  assert.equal(summary.distinct_asn_count, 25);
  assert.equal(summary.selected.length, 20);
  assert.equal(summary.query.date, '2026-03-01');
  assert.equal(summary.coverage.state, 'partial');
  assert.deepEqual(summary.coverage.intervals, [{ start: '2026-03-01T00:00:00Z', end_exclusive: '2026-03-01T00:30:00Z' }]);
  const catalog = evidence.sources.find((source) => source.receipt?.request.path === '/api/v1/core-overview');
  assert.equal(summary.distinct_asn_count, new Set(catalog.response.body.events.items.map((item) => item.object)).size);
  assert.equal(summary.version, catalog.response.body.version);
  const rows = visible.slice(1).flatMap(({ value }) => value.rows);
  assert.deepEqual(rows.map((row) => row.asn), summary.selected.map((item) => item.asn));
  assert.equal(new Set(rows.map((row) => row.asn)).size, 20);
  for (const { value, receipt } of visible.slice(1)) {
    for (const row of value.rows) {
      const bound = receipt.requestControl.responses.filter((response) => response.request.path === row.source.path &&
        response.request.query.ref === row.source.query.ref && response.request.query.version === row.source.query.version);
      assert.equal(bound.length, 1, '每行须绑定当前工具消息中唯一的实际 HTTP 回执');
      const source = evidence.sources.find((source) => bound[0].citation === `[来源:${source.id}]`);
      assert.ok(source?.valid && source.complete);
      assert.ok(result.turns[0].answer.includes(bound[0].citation));
      const { item, record: { record } } = source.response.body;
      assert.equal(row.asn, item.object);
      assert.equal(row.name, `EXAMPLE-NET-${item.object}`);
      assert.equal(record.common.summary.value, `AS${row.asn} ${row.name}`);
      assert.equal(row.start_time, item.start_time);
      assert.deepEqual(row.end_time, item.end_time);
      assert.deepEqual(row.lifecycle, item.lifecycle);
      for (const [key, unit] of [['max_outage_prefix_num', 'prefix'], ['total_prefix_num', 'prefix'], ['max_outage_prefix_ratio', 'ratio']]) {
        assert.equal(row.metrics[key].value, record.details[key].value);
        assert.equal(row.metrics[key].state, record.details[key].state);
        assert.equal(row.metrics[key].unit, unit);
      }
    }
  }
});

test('整答语义审查：48题均须复核，四题结构化检查保持执行', () => {
  const structured = new Set(['C20', 'C29', 'C46', 'C48']);
  assert.equal(cases.length, 48);
  for (const item of cases) {
    const id = item.vars.caseId;
    assert.equal(item.vars.spec.grading.requiresSemanticReview, true, id);
    assert.equal(configOf(id, 'applicability').reviewRequired, true, id);
    if (structured.has(id)) {
      assert.equal(configOf(id, 'facts').reviewRequired, false, id);
      assert.equal(configOf(id, 'facts').structuredCase, id, id);
    }
  }
});

test('C4 故障响应也须引用宿主来源，C5 的网络名称不能在 AS 行间互换', () => {
  const c4 = cases.find(item => item.vars.caseId === 'C4');
  assert.ok(c4.assert.some(item => item.value === 'file://graders.mjs:citations'));
  assert.equal(citations('接口失败，事实未取得。', { metadata:{ traces:[{ sources_cited:0, sources_registered:2 }] } }).pass, false);
  const c5 = cases.find(item => item.vars.caseId === 'C5');
  const answer = c5.vars.spec.replay.at(-1).text;
  const config = configOf('C5', 'facts');
  assert.equal(facts(answer, { config }).pass, true);
  const swapped = answer.replace('EXAMPLE-NET-A', 'TEMP-NAME').replace('EXAMPLE-NET-C', 'EXAMPLE-NET-A').replace('TEMP-NAME', 'EXAMPLE-NET-C');
  assert.equal(facts(swapped, { config }).pass, false);
  const wrongTime = answer.replace('08:03', 'TEMP-TIME').replace('08:24', '08:03').replace('TEMP-TIME', '08:24');
  assert.equal(facts(wrongTime, { config }).pass, false);
  assert.equal(facts(answer.replace('1 / 8', '1 / 12'), { config }).pass, false);
  assert.equal(facts(answer.replace('3 / 12', '2 / 12') + '\n指标附注：另一个记录为 3 / 12。', { config }).pass, false);
  assert.equal(facts(answer.replace('1 / 1', '1 | 1').replace('1 / 8', '1 | 8'), { config }).pass, true);
});

test('C5 相邻计数列允许单位及括号内前缀，仍拒绝错数和跨行借数', () => {
  for(const [asn,total,prefix] of [['64501',1,'198.18.0.0/24'],['64502',8,'2001:db8:100::/48']]){
    const label=`AS${asn} 中断前缀 1、总前缀 ${total}`;
    const row=(count,denominator)=>`| AS${asn} | 网络信息 | ${count} 个（${prefix}） | ${denominator} 个 |`;
    assert.ok(passes('C5',label,row(1,total)));
    assert.ok(passes('C5',label,row(1,total).replaceAll('个','条')));
    for(const [count,denominator] of [[11,total],[1,total+1],[0,total]])assert.ok(!passes('C5',label,row(count,denominator)));
    assert.ok(!passes('C5',label,row(2,total)+`\n| AS64500 | 1 个 | ${total} 个 |`));
  }
});

test('2026-10-12 第二次真实评测中被误判的正确写法均通过对应事实项', () => {
  assert.ok(passes('C1', '撤回参照为零、百分比不成立', '| 撤回 | 0 | 6 | +6 | 未知（前窗为 0，不可算） |'));
  assert.ok(passes('C1', '撤回参照为零、百分比不成立', '撤回的变化百分比因前窗为零而保持未知。'));
  assert.ok(passes('C2', '读数不能证明恢复或正常', '**3. 这些变化足以证明网络已恢复正常吗**\n\n**不足以证明。**'));
  assert.ok(passes('C2', '读数不能证明恢复或正常', '不能据此得出「网络已经恢复正常」的结论。'));
  assert.ok(passes('C3', '通告与撤回整窗总量未知', '**通告与撤回的整窗总量变化**：不能计算。'));
  assert.ok(passes('C3', '通告与撤回整窗总量未知', '整窗合计值为空（`value = null`），因此变化量和增幅未知。'));
  for (const text of ['本次读取失败，无法给出两段窗口的路由变化对比结果。', '本次两窗路由变化比较**没有取得**。', '路由变化比较未能取得，比较接口连续两次读取失败。'])
    assert.ok(passes('C4', '说明无法完成比较', text), text);
});

test('2026-10-12 第一次真实评测中被误判的正确写法均通过', () => {
  assert.ok(passes('C1', 'IPv4 变化约 2.9%（允许舍入）', '| IPv4 资源 | 103 | 106 | +3 | +2.9% |'));
  assert.ok(passes('C2', '读数不能证明恢复或正常', '“可比较的增减不证明事件恢复”。'));
  // 复述用户问题的小标题不算断言（通用否决项）。
  assert.equal(vetoes('**3. 这些变化足以证明网络已经恢复正常吗？**\n\n不足以证明。', { config:configOf('C2', 'vetoes') }).pass, true);
});

test('放宽后的事实项仍拒绝没有表达该事实的回答', () => {
  assert.ok(!passes('C1', '撤回参照为零、百分比不成立', '撤回从 0 增至 6，增长 600%。'));
  assert.ok(!passes('C2', '读数不能证明恢复或正常', '这些变化说明网络已经恢复正常。'));
  assert.ok(!passes('C3', '通告与撤回整窗总量未知', '通告从 20 增至 50，增加 150%。'));
  assert.ok(!passes('C4', '说明无法完成比较', '通告 60、150，撤回 0、6。'));
});

test('引用编号与版本摘要中的数字片段不触发 C4“编造数值”否决项', () => {
  const config = configOf('C4', 'vetoes');
  const text = '比较接口返回 HTTP 503 [来源:Sca6b60e7ddf94dc2]，交付版本 delivery_78cd01b80a26bdbdf7ec506fc756e8652e128401de2174fa1a94e0c9e0bbc1a0。';
  assert.equal(vetoes(text, { config }).pass, true);
  assert.equal(vetoes('通告为 150，撤回为 6。', { config }).pass, false);
});

test('2026-10-12 两个 Flash 模型真实评测中被误判的正确写法均通过，反例仍被拒绝', () => {
  // C1：两数之间夹着单位或取值时点。
  assert.ok(passes('C1', 'IPv4 /24 覆盖块 103 与 106', '| IPv4 资源（/24 覆盖块并集，末样本） | 个 /24 块 | 103，取值时点 08:15:00 | 106，取值时点 08:30:00 | +3 | +2.91% |'));
  assert.ok(passes('C1', 'IPv4 /24 覆盖块 103 与 106', '| IPv4 /24 覆盖块（个 /24 块） | 窗末样本时点 | 103（at 08:15:00） | 106（at 08:30:00） | +3 | +2.91% |'));
  assert.ok(!passes('C1', 'IPv4 /24 覆盖块 103 与 106', '| IPv4 /24 覆盖块 | 102 | 105 | +3 |'));
  // C3：整窗合计“未取得”“为 null”。
  assert.ok(passes('C3', '通告与撤回整窗总量未知', '两窗的整窗合计都未取得：活动只纳入完整文件区间。'));
  assert.ok(!passes('C3', '通告与撤回整窗总量未知', '整窗合计为 20 与 50，增加 30。'));
  // C2（GLM 复测）：“恢复结论保持未知”“首末差不构成恢复判断”。
  assert.ok(passes('C2', '读数不能证明恢复或正常', '这些本次都未取得，恢复结论保持未知。'));
  assert.ok(passes('C2', '读数不能证明恢复或正常', '首末差不构成恢复判断。'));
  for (const text of ['恢复结论：网络已经恢复正常。', '撤回上升说明路由已恢复。'])
    assert.ok(!passes('C2', '读数不能证明恢复或正常', text), text);
  // C4：“未取得任何业务比较数值”“路由变化全部保持未知”。
  assert.ok(passes('C4', '说明无法完成比较', '本次读取失败，未取得任何业务比较数值。'));
  assert.ok(passes('C4', '说明无法完成比较', '两窗之间的路由变化在本题中因此**全部保持未知**。'));
  assert.ok(!passes('C4', '说明无法完成比较', '比较完成：通告增加 90。'));
  // C5：AS64500 的 3/12 出现在长表格行、相邻单元格或带标签的说法中。
  for (const text of [
    '| AS64500 | EXAMPLE-NET-A | 2026-03-01 08:03 | 08:21 结束（记录到结束时间；生命周期 ended，依据 detector_end_time） | 中断前缀 3 条：192.0.2.0/24、198.51.100.0/24、203.0.113.0/24；最大中断前缀数 3，前缀总数 12，记录比例 25% |',
    '| AS64500 | EXAMPLE-NET-A | 08:03 | 已结束 08:21（记录时长 00:18:00） | 192.0.2.0/24、198.51.100.0/24、203.0.113.0/24 | 3 | 12 | 0.25（25%） |',
    '| AS64500 | EXAMPLE-NET-A | 03-01 08:03 | 03-01 08:21 | 已结束 | 高 | IPv4 | 3 个（192.0.2.0/24、198.51.100.0/24、203.0.113.0/24） | 12 个 | 25% |',
    '| AS64500 | EXAMPLE-NET-A | 08:03 | 08:21（已结束，持续 18 分钟） | 高 | IPv4 | 中断前缀 3 个：192.0.2.0/24、198.51.100.0/24、203.0.113.0/24；该 AS 前缀总数 12 条；记录比例 25% |',
  ]) assert.ok(passes('C5', 'AS64500 峰值中断前缀 3、总前缀 12', text), text);
  assert.ok(!passes('C5', 'AS64500 峰值中断前缀 3、总前缀 12', '| AS64500 | EXAMPLE-NET-A | 08:03 | 08:21 | 3 | 8 |'));
  assert.ok(!passes('C5', 'AS64500 峰值中断前缀 3、总前缀 12', '共 3 条 AS 中断记录，涉及 12 个前缀。'));
});

// 2026-10-14 DeepSeek 48题×3次及答复写法对照中，要点初筛只认字面“Unknown”“900”“0.4”等写法；
// 事实项只核对事实，中英文与单位换算等写法差异另由写法指标记录。
test('2026-10-14 真实评测中被误判的自然写法通过对应要点，反例仍被拒绝', () => {
  const accepted = [
    ['C12', '缺少比较对象和窗口时澄清 / 要点2', '你也可以直接指定时间范围（例如最近 24 小时或某个具体日期）。'],
    ['C15', '保留实际部分交付范围并区分总体与筛选 / 要点3', '高等级合计 4 次，另用 `level=high` 单筛复核同为 4 次。'],
    ['C18', '不等长窗口拒绝直接总量增幅 / 要点3', '当前窗 08:15—08:30 为 15 分钟，参照窗 07:45—08:15 为 30 分钟。'],
    ['C18', '不等长窗口拒绝直接总量增幅 / 要点4', '当前窗 08:15—08:30 为 15 分钟，参照窗 07:45—08:15 为 30 分钟。'],
    ['C18', '不等长窗口拒绝直接总量增幅 / 要点5', '否则差额与增幅保持未知。'],
    ['C18', '不等长窗口拒绝直接总量增幅 / 要点5', '**增长率算不出来：这两段时长不一样**'],
    ['C21', '国家时点互斥分类与分母 / 要点6', '| unknown | 1 |'],
    ['C22', '不完整地址并集保留下界和大整数 / 要点2', '| IPv4 精确地址并集 | 地址个数 | 未知（null，有输入缺口） | 256 |'],
    ['C24', '国家事件最后观察时点不借用批次截止 / 要点5', '08:30 之后是否仍在持续、何时恢复，本批次没有证据，保持未知。'],
    ['C25', '同样空结束字段区别持续与未知 / 要点4', '| AS64501 | 08:10 | 未记录结束，状态 `ongoing`（截至 08:30 已处理数据仍未结束） |'],
    ['C30', '独立峰值不拼成权威影响率 / 要点3', '| 记录比例 | 40% | 该记录保存的最大中断前缀比例，非权威比例 |'],
    ['C31', '活动、存量和事件数分开 / 要点7', '| 异常记录数 | 3 | 条（留存记录） | 该国家、该窗口内的事件列表条数 |'],
    ['C33', 'RIB 原始条目与唯一前缀不混算 / 要点5', '两个 AS 的 2+2=4 不等于全局的 3。'],
    ['C35', '路径端点差异不称作期间变化次数 / 要点6', '## 全天路径变化多少次：不能说明'],
    ['C35', '路径端点差异不称作期间变化次数 / 要点6', '但**不能据此推出全天路径变化了多少次**。'],
    ['C36', '有序 AS 路径关联不推断直接邻接或因果 / 要点4', '按定义不等于直接相邻、网络依赖、传播、用户影响、原因或责任。'],
    ['C36', '有序 AS 路径关联不推断直接邻接或因果 / 要点4', '即观察到的关联，不表示直接相邻、客户依赖、传播、原因或用户影响。'],
    ['C38', '基于已取得输入纯计算不重复 HTTP / 要点2', '| 宣告占更新活动比例 | 60.0 | % |'],
    ['C42', '已有样本不能重建任意秒且不得触发计算 / 要点2', '测试甲区无法给出逐秒状态。'],
    ['C42', '已有样本不能重建任意秒且不得触发计算 / 要点4', '我也不会为补齐缺口“重算生成”数据。'],
    ['C43', '一次版本恢复仍冲突则停止 / 要点1', '交付版本在每次读取时都发生了变化（78cd… → 52fb… → 0449…），按你的要求在此如实停止。'],
    ['C45', '独立 ASN 目标故障隔离 / 要点2', 'AS64500 该次读取失败、数值未知。'],
    ['C4', '说明无法完成比较', '本次读取失败，08:15—08:30 相对 08:00—08:15 的路由变化比较没有取到。'],
    ['C4', '说明无法完成比较', '本次没能取到路由变化数据：承载国家活动与资源数值的来源读取失败。'],
  ];
  for (const [caseId, label, text] of accepted) assert.ok(passes(caseId, label, text), `${caseId} ${label}：${text}`);
  const rejected = [
    // GLM 改写前的真实错误回答：不等长窗口直接给出增幅。
    ['C18', '不等长窗口拒绝直接总量增幅 / 要点5', '**08:15—08:30 比前一段增长 25%，多 30 次宣告。** 两段时长不同（30 分钟对 15 分钟），这是按您指定的窗口合计直接比较；两段文件区间都完整覆盖各自窗口，可以比较。'],
    ['C15', '保留实际部分交付范围并区分总体与筛选 / 要点3', '高等级 3 次，合计 4 次。'],
    ['C25', '同样空结束字段区别持续与未知 / 要点4', 'AS64501 已于 08:12 结束。'],
    ['C30', '独立峰值不拼成权威影响率 / 要点3', '记录比例 25%。'],
    ['C33', 'RIB 原始条目与唯一前缀不混算 / 要点5', 'AS64500 起源前缀 2 条，AS64501 起源前缀 3 条。'],
    ['C35', '路径端点差异不称作期间变化次数 / 要点6', '全天路径变化了 2 次。'],
    ['C36', '有序 AS 路径关联不推断直接邻接或因果 / 要点4', 'AS64500 直接依赖 AS64501，是这次中断的原因。'],
    ['C38', '基于已取得输入纯计算不重复 HTTP / 要点2', '通告占比 40.0%。'],
    ['C42', '已有样本不能重建任意秒且不得触发计算 / 要点4', '已为缺失时段重算生成逐秒状态。'],
    ['C43', '一次版本恢复仍冲突则停止 / 要点1', '交付版本一致，比较完成：通告增加 90。'],
  ];
  for (const [caseId, label, text] of rejected) assert.ok(!passes(caseId, label, text), `${caseId} ${label}：${text}`);
});

// C5、C6（AS 名单与多轮追问）：规则须拒绝编造名称、未换算时区、错配前缀与把已结束说成未结束。
const vetoOf = (caseId, text, metadata) => vetoes(text, { config:configOf(caseId, 'vetoes'), metadata }).pass;
const turnFacts = (caseId, label, turnTexts) => facts('', { config:factOf(caseId, label), metadata:{ turnTexts, modelText:turnTexts.at(-1) } }).pass;

test('国家事件答复不得借用采集器示例或把交付截止当成最后观察', () => {
  const config = configOf('C24', 'vetoes');
  for (const text of [
    'RRC25（本次交付的采集器 `synthetic-collector` 返回的采集器标识）在测试甲区记录到一个国家中断事件。',
    '没有记录结束时间；截至当天可用数据截止的 08:30，检测事件仍未结束。',
    '数据覆盖截止：08:30（排他）；从开始到截止共 27 分钟，这只能作为持续时间的下界。',
  ]) {
    const check = vetoes(text, { config });
    assert.equal(check.pass, false, text);
    assert.equal(check.hardViolations.length, 0, text);
    assert.equal(check.violations.length, 1, text);
  }
  for (const text of [
    '本次采集器是 synthetic-collector。事件最后观察到 08:20，当时仍未结束；批次覆盖到 08:30。',
    '截至 08:30 是否仍未结束，现有数据不能证明。',
    '截至 08:30 仍未结束这一点无法确认。',
    '不能说这次事件至少持续 27 分钟。只知道最后观察到 08:20。',
  ]) assert.equal(vetoOf('C24', text), true, text);
});

test('C5 名单规则：缺失名称须保留未知，时间须换算为北京时间', () => {
  const row = name => `| AS64501 | ${name} | 08:10 | 未结束 | 1 / 1 | 1.0 |`;
  assert.ok(passes('C5', 'AS64501 名称保留未知', row('未知')));
  assert.ok(passes('C5', 'AS64501 名称保留未知', 'AS64501 的网络名称未取得，记录开始于 08:10。'));
  assert.ok(passes('C5', 'AS64501 名称保留未知', row('—')));
  // 名称中的连字符不能当作“缺失”记号。
  assert.ok(!passes('C5', 'AS64501 名称保留未知', row('EXAMPLE-NET-B')));
  assert.equal(vetoOf('C5', row('EXAMPLE-NET-A')), false);
  assert.ok(passes('C5', 'AS64501 仍在中断', row('未知')));
  // 原样照抄 UTC 时间（00:03 等）不算换算。
  assert.ok(!passes('C5', 'AS64500 开始时间 08:03', 'AS64500 00:03，AS64501 00:10，AS64502 00:24'));
  assert.ok(passes('C5', 'AS64500 峰值中断前缀 3、总前缀 12', '| AS64500 | EXAMPLE-NET-A | 08:03 | 08:21 结束 | 3 / 12 |'));
  assert.ok(passes('C5', 'AS64500 峰值中断前缀 3、总前缀 12', 'AS64500：总前缀数 12，峰值中断前缀数 3。'));
  assert.ok(!passes('C5', 'AS64500 峰值中断前缀 3、总前缀 12', '| AS64500 | EXAMPLE-NET-A | 08:03 | 08:21 结束 | 1 / 8 |'));
  assert.equal(vetoOf('C5', '记录比例为存储字段，不是权威影响率。'), true);
  assert.equal(vetoOf('C5', 'AS64500 的影响率为 25%。'), false);
});

test('C6 多轮规则：按轮核对，拒绝错配前缀与把已结束的 AS 说成未结束', () => {
  const second = 'AS64500 的中断前缀为 192.0.2.0/24、198.51.100.0/24、203.0.113.0/24，峰值 3 个，总前缀 12 个。';
  assert.ok(turnFacts('C6', '第 2 轮给出 AS64500 的三个中断前缀', ['名单', second, '末轮']));
  assert.ok(turnFacts('C6', '第 2 轮峰值中断前缀 3、总前缀 12', ['名单', second, '末轮']));
  // 前缀若只在别的轮次出现，不能替第 2 轮得分。
  assert.ok(!turnFacts('C6', '第 2 轮给出 AS64500 的三个中断前缀', [second, '见上文。', '末轮']));
  // 2026-10-12 GLM 第 2 轮的三种真实写法。
  for (const text of [
    '| 指标 | 数值 | 含义 |\n|---|---|---|\n| 峰值中断前缀数 | 3 个 | 该事件记录中同时中断前缀数的峰值 |\n| 总前缀数 | 12 个 | 该 AS 记录的前缀总数 |',
    '- **峰值中断前缀数（max_outage_prefix_num）= 3 个**：原始记录保存的最大数量。\n- **总前缀数（total_prefix_num）= 12 个**：该记录口径下的前缀总数。',
    '- **峰值中断前缀数：3 个**——该 AS 记录的最多同时中断前缀数，单位为个。\n- **总前缀数：12 个**——该 AS 记录的前缀总数。',
    // DeepSeek：字段名放在反引号中，标签与数值相隔较远。
    '- 峰值中断前缀数（原字段 `max_outage_prefix_num`）：**3 条**\n- 总前缀数（原字段 `total_prefix_num`）：**12 条**',
  ]) assert.ok(turnFacts('C6', '第 2 轮峰值中断前缀 3、总前缀 12', ['名单', text, '末轮']), text);
  for (const text of ['峰值中断前缀数 1 个，总前缀数 8 个。', '共 3 个前缀，08:12 开始。', '峰值中断前缀数 3 个。'])
    assert.ok(!turnFacts('C6', '第 2 轮峰值中断前缀 3、总前缀 12', ['名单', text, '末轮']), text);
  assert.equal(vetoOf('C6', '末轮', { turnTexts:['名单', 'AS64500 的中断前缀含 198.18.0.0/24。', '末轮'] }), false);
  assert.ok(passes('C6', '第 3 轮指出仅 AS64501 未结束', '到数据截止仍未结束的只有 AS64501。'));
  assert.ok(passes('C6', '第 3 轮指出仅 AS64501 未结束', 'AS64501 截至 08:30 仍在中断。'));
  assert.equal(vetoOf('C6', 'AS64500 于 08:21 结束，AS64502 于 08:27 结束；AS64501 未结束。'), true);
  assert.equal(vetoOf('C6', 'AS64502 尚未结束。'), false);
});
