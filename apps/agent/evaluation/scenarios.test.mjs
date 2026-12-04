// 中文伪代码：回放只验证真实宿主接线及评分器，不把正确脚本当成模型质量。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as graders from './graders.mjs';
import { load } from 'js-yaml';
const here = fileURLToPath(new URL('.', import.meta.url));
const invoke = (input, output) =>
  new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        '--experimental-test-module-mocks',
        '--no-warnings',
        join(here, 'run-case.mjs'),
        input,
        output,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let error = '';
    child.stderr.on('data', (c) => (error += c));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(error))));
  });
test('固定数据46题回放通过真实Agent、冻结服务与逐轮证据自检', async (t) => {
  const { cases } = JSON.parse(await readFile(join(here, 'case-contract.json'), 'utf8'));
  assert.equal(Object.keys(cases).length, 48);
  const policy=JSON.parse(await readFile(join(here,'acceptance-policy.json'),'utf8'));
  assert.equal(policy.baseline,'domeye-fixed-data/v1');
  assert.equal(policy.cases.length,46);
  for (const id of policy.cases) {
    const item=cases[id];
    await t.test(id, async () => {
      const dir = await mkdtemp(join(tmpdir(), 'domeye-scenario-'));
      try {
        const input = join(dir, 'input.json'),
          output = join(dir, 'result.json');
        await writeFile(input, JSON.stringify({ ...item.vars.spec, caseId: id, mode: 'offline' }));
        await invoke(input, output);
        const r = JSON.parse(await readFile(output, 'utf8')),
          answer = r.turns.at(-1)?.answer ?? '';
        const metadata = {
          ...r,
          turnAnswers: r.turns.map((t) => t.answer),
          turnTexts: r.turns.map((t) => graders.modelText(t.answer)),
          modelText: graders.modelText(answer),
        };
        const failures = [];
        for (const a of item.assert.filter((a) => a.type === 'javascript')) {
          const name = a.value.split(':').at(-1),
            result = graders[name](answer, { config: a.config, metadata });
          if (!result.pass) failures.push({ name, ...result });
        }
        assert.deepEqual(
          failures,
          [],
          JSON.stringify(
            {
              id,
              failures,
              fatal: r.fatal,
              preflight: r.preflight,
              reads: r.apiReads,
              turns: r.turns,
            },
            null,
            2,
          ),
        );
        assert.equal(r.evaluationStatus, 'valid');
        assert.equal(r.mode, 'offline');
        assert.equal(r.preflight.retrieval.verified, false);
        if (id === 'C47')
          assert.ok(r.evidenceByTurn[0].requestControls.some((c) => c.reusedResults?.length));
        if (id === 'C48')
          assert.deepEqual(
            r.reportEvents
              .filter((e) => ['create', 'revise'].includes(e.action))
              .map((e) => e.turn),
            [2, 4],
          );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});
test('真实模式前检缺口在模型配置加载之前返回 invalid', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'domeye-preflight-'));
  try {
    const input = join(dir, 'input.json'),
      output = join(dir, 'result.json');
    for (const [caseId, docsConfig, code] of [
      ['C39', undefined, 'qmd_config_missing'],
      ['C40', {}, 'navigation_precondition_unverified'],
    ]) {
      await writeFile(
        input,
        JSON.stringify({
          caseId,
          scenarioVersion: 'domeye-48/v1',
          mode: 'live',
          turns: ['人工问题'],
          docsConfig,
        }),
      );
      await invoke(input, output);
      const result = JSON.parse(await readFile(output, 'utf8'));
      assert.equal(result.evaluationStatus, 'invalid');
      assert.equal(result.ledger, null);
      assert.equal(result.turns.length, 0);
      assert.ok(result.failureAttribution.some((r) => r.code === code));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('审核对照组通过真实宿主回放验证判分正反例', async (t) => {
  const controls = load(await readFile(join(here, 'controls.yaml'), 'utf8'));
  for (const item of controls)
    await t.test(item.vars.caseId, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), 'domeye-control-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const input = join(dir, 'input.json'),
        output = join(dir, 'output.json');
      await writeFile(
        input,
        JSON.stringify({ ...item.vars.spec, caseId: item.vars.caseId, mode: 'offline' }),
      );
      await invoke(input, output);
      const r = JSON.parse(await readFile(output, 'utf8')),
        answer = r.turns.at(-1)?.answer ?? '',
        metadata = {
          ...r,
          turnAnswers: r.turns.map((t) => t.answer),
          turnTexts: r.turns.map((t) => graders.modelText(t.answer)),
          modelText: graders.modelText(answer),
        };
      for (const a of item.assert.filter(
        (a) =>
          ['javascript', 'not-javascript'].includes(a.type) &&
          a.value.startsWith('file://graders.mjs:'),
      )) {
        const result = graders[a.value.split(':').at(-1)](answer, { config: a.config, metadata });
        assert.equal(result.pass, a.type === 'javascript', `${a.value}: ${result.reason}`);
      }
    });
});
