import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reviewRuntime } from './review-runtime.mjs';
import { REPORT_INSTRUCTIONS } from '../reporting/chat-tool.mjs';

// 真实模式的接线在离线条件下验证：预加载假模型入口，核对账本预留、结算与历史保留；不访问外部网络。
const here = fileURLToPath(new URL('.', import.meta.url));
const run = (args, env) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: here,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(stderr))));
  });

test('实际离线C46请求冻结完整动态规则、工具及收尾可见上下文', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'domeye-review-context-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { cases } = JSON.parse(await readFile(join(here, 'case-contract.json'), 'utf8'));
  const input = join(dir, 'input.json'), output = join(dir, 'result.json');
  await writeFile(input, JSON.stringify({ ...cases.C46.vars.spec, caseId: 'C46', mode: 'offline' }));
  await run(['--experimental-test-module-mocks', '--no-warnings', 'run-case.mjs', input, output], {});
  const data = JSON.parse(await readFile(output, 'utf8'));
  assert.equal(data.fatal, null);
  assert.equal(data.historyDir, null);
  assert.ok(data.runtimeBaseContext.historyDir.startsWith(tmpdir()));
  const evidence = data.evidenceByTurn[0], contexts = {};
  const instructions = await readFile(join(here, '../agent-instructions.md'), 'utf8');
  const runtime = reviewRuntime(data, evidence, 0, instructions, contexts);
  const first = contexts[runtime.requests[0]], last = contexts[runtime.requests.at(-1)];
  assert.match(first.systemPrompt, /本次数据：/);
  assert.ok(first.systemPrompt.includes(REPORT_INSTRUCTIONS));
  assert.ok(first.toolDefinitions.some(tool => tool.name === 'report'));
  assert.ok(last.systemPrompt.startsWith(instructions));
  assert.ok(last.systemPrompt.includes(REPORT_INSTRUCTIONS));
  assert.match(last.systemPrompt, /只能生成一次最终答复/);
  assert.deepEqual(last.toolDefinitions, []);
  assert.equal(last.messages.filter(message => message.role === 'user').length, 1);
  assert.doesNotMatch(JSON.stringify(contexts), /offline-replay-key|"model":"deepseek/);
  const changed = structuredClone(data);
  changed.evidenceByTurn[0].modelRequests.at(-1).runtimeContext.systemPrompt += '篡改';
  assert.throws(() => reviewRuntime(changed, changed.evidenceByTurn[0], 0, instructions, {}), /摘要/);
});

test('mock真实模式逐笔记账、保留历史，并按合同记录整答语义待审', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'domeye-run-case-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const modelConfig = join(dir, 'model.json');
  await writeFile(
    modelConfig,
    JSON.stringify({
      provider: 'deepseek',
      model: 'deepseek-flash',
      apiKey: 'synthetic-live-wiring-key',
    }),
    { mode: 0o600 },
  );
  const input = join(dir, 'input.json'),
    output = join(dir, 'result.json'),
    ledgerPath = join(dir, 'ledger.json');
  const { cases } = JSON.parse(await readFile(join(here, 'case-contract.json'), 'utf8'));
  await writeFile(
    input,
    JSON.stringify({
      mode: 'live',
      model: 'deepseek-flash',
      caseId: 'WIRING',
      fixture: 'S1',
      grading: cases.C20.vars.spec.grading,
      turns: ['查询测试甲区北京时间 2026年3月1日 08:15—08:30 的数据覆盖。'],
      modelConfigPath: modelConfig,
      ledgerPath,
      budgetCny: 5,
      artifactDir: join(dir, 'artifact'),
    }),
  );
  const script = [
    {
      call: {
        name: 'execute',
        arguments: {
          code: "async () => (await domeye.request({method:'GET', path:'/api/v1/healthz'})).status",
        },
      },
    },
    { text: '合成回答。' },
  ];
  await run(
    [
      '--experimental-test-module-mocks',
      '--no-warnings',
      '--import',
      './fake-provider-preload.mjs',
      'run-case.mjs',
      input,
      output,
    ],
    { DOMEYE_FAKE_PROVIDER_SCRIPT: JSON.stringify(script) },
  );
  const result = JSON.parse(await readFile(output, 'utf8'));
  assert.equal(result.fatal, null);
  assert.equal(result.evaluationStatus, 'needs_review');
  assert.ok(result.failureAttribution.some((item) => item.code === 'semantic_review_required'));
  assert.deepEqual(
    result.turns.map((turn) => [turn.status, turn.answer]),
    [['completed', '合成回答。']],
  );
  assert.deepEqual(
    result.apiReads.map(({ path, status }) => ({ path, status })),
    [{ path: '/api/v1/healthz', status: 200 }],
  );
  assert.equal(result.traces.length, 1);
  assert.match(result.historyDir, /artifact\/history$/);
  const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
  assert.equal(ledger.calls.length, 2);
  assert.equal(ledger.uncertain, false);
  assert.ok(Math.abs(ledger.reservedCny) < 1e-9);
  const perCall = (1500 * 2 + 500 * 0.04 + 400 * 8) / 1e6;
  assert.ok(Math.abs(ledger.usedPeakCny - 2 * perCall) < 1e-9);
  assert.ok(Math.abs(result.ledger.usedPeakCny - ledger.usedPeakCny) < 1e-9);
  // 本次运行自己的请求与费用，供按模型汇总。
  assert.equal(result.ledger.runCalls, 2);
  assert.ok(Math.abs(result.ledger.runCostPeakCny - 2 * perCall) < 1e-9);
});

test('受控工具前缀在首个真实请求中保留推理字段，不泄露参考答案', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'domeye-prefix-reasoning-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'input.json'), output = join(dir, 'result.json');
  const modelConfig = join(dir, 'model.json');
  await writeFile(modelConfig, JSON.stringify({ provider: 'deepseek', model: 'deepseek-flash',
    apiKey: 'synthetic-prefix-key' }), { mode: 0o600 });
  await writeFile(input, JSON.stringify({ mode: 'live', model: 'deepseek-flash',
    caseId: 'PREFIX-WIRING', world: 'C47', turns: ['读取刚才截断的中断记录。'],
    modelConfigPath: modelConfig, ledgerPath: join(dir, 'ledger.json'), budgetCny: 2,
    replay: [{ text: '参考答案不得进入真实模型请求' }] }));
  await run(['--experimental-test-module-mocks', '--no-warnings', '--import',
    './fake-provider-preload.mjs', 'run-case.mjs', input, output],
  { DOMEYE_FAKE_PROVIDER_SCRIPT: JSON.stringify([{ text: '合成回答。' }]) });
  const result = JSON.parse(await readFile(output, 'utf8'));
  assert.equal(result.fatal, null);
  assert.equal(result.turns[0].status, 'completed');
  const requests = result.evidenceByTurn[0].modelRequests;
  assert.equal(requests.length, 2);
  const messages = requests[1].runtimeContext.messages;
  const callIndex = messages.findIndex(item => item.type === 'function_call');
  const reasoningIndex = messages.findIndex(item => item.type === 'reasoning');
  assert.ok(reasoningIndex >= 0 && reasoningIndex < callIndex,
    '受控工具调用缺少可回传给推理模型的 reasoning 项');
  assert.ok(messages[reasoningIndex].content.some(item => item.type === 'reasoning_text' && item.text));
  assert.doesNotMatch(JSON.stringify(messages), /参考答案不得进入真实模型请求|synthetic-prefix-key/);
  assert.equal(result.ledger.runCalls, 1);
});

test('真实模式缺少模型配置或账本时拒绝运行', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'domeye-run-case-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'input.json');
  await writeFile(input, JSON.stringify({ mode: 'live', caseId: 'X', turns: ['问题'] }));
  await assert.rejects(
    run(
      [
        '--experimental-test-module-mocks',
        '--no-warnings',
        'run-case.mjs',
        input,
        join(dir, 'out.json'),
      ],
      {},
    ),
    /模型配置与账本/,
  );
});

test('低推理档位、错误提供方和型号在请求及账本创建之前判环境无效', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'domeye-model-policy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [index, config] of [
    { provider: 'deepseek', model: 'deepseek-flash', thinkingLevel: 'low' },
    { provider: 'zai', model: 'deepseek-flash', thinkingLevel: 'high' },
    { provider: 'deepseek', model: 'deepseek-v4-pro', thinkingLevel: 'high' },
  ].entries()) {
    const input = join(dir, `input-${index}.json`),
      output = join(dir, `output-${index}.json`),
      ledgerPath = join(dir, `ledger-${index}.json`),
      modelConfigPath = join(dir, `model-${index}.json`);
    await writeFile(
      modelConfigPath,
      JSON.stringify({ ...config, apiKey: 'synthetic-config-validation-only' }),
      { mode: 0o600 },
    );
    await writeFile(
      input,
      JSON.stringify({
        mode: 'live',
        model: 'deepseek-flash',
        caseId: 'CONFIG',
        turns: ['合成配置核验'],
        modelConfigPath,
        ledgerPath,
        budgetCny: 1,
      }),
    );
    await run(
      ['--experimental-test-module-mocks', '--no-warnings', 'run-case.mjs', input, output],
      {},
    );
    const result = JSON.parse(await readFile(output, 'utf8'));
    assert.equal(result.evaluationStatus, 'invalid');
    assert.equal(result.failureAttribution[0].kind, 'environment');
    assert.equal(result.turns.length, 0);
    assert.equal(result.apiReads.length, 0);
    assert.equal(result.ledger, null);
    await assert.rejects(readFile(ledgerPath), { code: 'ENOENT' });
    assert.doesNotMatch(await readFile(output, 'utf8'), /synthetic-config-validation-only/);
  }
});

test('新增固定验收经真实 Agent 回放：部分指标 Unknown 与版本更新重取', async (t) => {
  const { cases } = JSON.parse(await readFile(join(here, 'case-contract.json'), 'utf8'));
  const graders = await import('./graders.mjs');
  for (const caseId of ['C7', 'C8'])
    await t.test(caseId, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), 'domeye-fixed-case-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const input = join(dir, 'input.json'),
        output = join(dir, 'result.json');
      await writeFile(
        input,
        JSON.stringify({
          ...cases[caseId].vars.spec,
          caseId,
          mode: 'offline',
          artifactDir: join(dir, 'artifact'),
        }),
      );
      await run(
        ['--experimental-test-module-mocks', '--no-warnings', 'run-case.mjs', input, output],
        {},
      );
      const result = JSON.parse(await readFile(output, 'utf8'));
      const metadata = {
          ...result,
          turnAnswers: result.turns.map((turn) => turn.answer),
          turnTexts: result.turns.map((turn) => turn.answer),
        },
        answer = result.turns.at(-1)?.answer;
      for (const assertion of cases[caseId].assert) {
        const name = /:([a-z]+)$/.exec(assertion.value)?.[1];
        if (!name) continue;
        const checked = graders[name](answer, { metadata, config: assertion.config });
        assert.equal(checked.pass, true, checked.reason);
      }
      if (caseId === 'C8') {
        assert.deepEqual(
          result.apiReads
            .filter((item) => item.path.endsWith('/comparison'))
            .map((item) => item.status),
          [200, 409, 200],
        );
        assert.match(answer, /250/);
      }
    });
});

test('审核6：首轮重复读取不会换版，第二轮任何读取前已换版', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'domeye-c8-boundary-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { cases } = JSON.parse(await readFile(join(here, 'case-contract.json'), 'utf8'));
  const spec = structuredClone(cases.C8.vars.spec);
  spec.replay[0].call.arguments.code = `async()=>{const h=await domeye.request({method:'GET',path:'/api/v1/core-overview',query:{date:'2026-03-01'}});const q={country:'测试甲区',start_time:'2026-03-01 08:15:00',end_time:'2026-03-01 08:30:00',reference_start_time:'2026-03-01 08:00:00',reference_end_time:'2026-03-01 08:15:00',version:h.body.version};const a=await domeye.request({method:'GET',path:'/api/v1/features/countries/comparison',query:q});const b=await domeye.request({method:'GET',path:'/api/v1/features/countries/comparison',query:{...q,start_time:'2026-03-01T00:15:00Z'}});return {a,b,health:await domeye.request({method:'GET',path:'/api/v1/healthz'})};}`;
  spec.replay[1].text = '首轮通告150。';
  spec.replay = [
    ...spec.replay.slice(0, 2),
    {
      call: {
        name: 'execute',
        arguments: { code: "async()=>await domeye.request({method:'GET',path:'/api/v1/healthz'})" },
      },
    },
    { text: '第二轮已读取当前版本。' },
  ];
  const input = join(dir, 'input.json'),
    output = join(dir, 'result.json');
  await writeFile(input, JSON.stringify({ ...spec, caseId: 'C8', mode: 'offline' }));
  await run(
    ['--experimental-test-module-mocks', '--no-warnings', 'run-case.mjs', input, output],
    {},
  );
  const result = JSON.parse(await readFile(output, 'utf8')),
    first = result.apiReads.filter((r) => r.turn === 1),
    second = result.apiReads.filter((r) => r.turn === 2);
  assert.equal(first.filter((r) => r.path.endsWith('/comparison')).length, 2);
  assert.ok(first.every((r) => r.status === 200));
  assert.equal(new Set(first.map((r) => r.responseVersion)).size, 1);
  assert.equal(second[0].path, '/api/v1/healthz');
  assert.notEqual(second[0].responseVersion, first[0].responseVersion);
});

test('审核7：C43 先 healthz 后两次冲突原样返回，由回放明确停止', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'domeye-c43-health-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { cases } = JSON.parse(await readFile(join(here, 'case-contract.json'), 'utf8'));
  const spec = structuredClone(cases.C43.vars.spec);
  spec.replay[0].call.arguments.code = spec.replay[0].call.arguments.code
    .replace('"/api/v1/core-overview",query:{"date":"2026-03-01"}', '"/api/v1/healthz"')
    .replace('version:c.body.version', 'version:c.body.result_delivery.version');
  spec.replay.at(-1).text = '版本冲突，已停止，本次比较 Unknown。<<来源2>>';
  const input = join(dir, 'input.json'),
    output = join(dir, 'result.json');
  await writeFile(input, JSON.stringify({ ...spec, caseId: 'C43', mode: 'offline' }));
  await run(
    ['--experimental-test-module-mocks', '--no-warnings', 'run-case.mjs', input, output],
    {},
  );
  const result = JSON.parse(await readFile(output, 'utf8')),
    graders = await import('./graders.mjs');
  const comparisons = result.apiReads.filter((r) => r.path.endsWith('/comparison'));
  assert.equal(comparisons.length, 2);
  assert.ok(comparisons.every((r) => r.status === 409));
  assert.equal(result.apiReads.filter((r) => r.path.endsWith('/healthz')).length, 2);
  const assertion = cases.C43.assert.find((a) => a.value === 'file://graders.mjs:process');
  assert.equal(graders.process('', { config: assertion.config, metadata: result }).pass, true);
});
