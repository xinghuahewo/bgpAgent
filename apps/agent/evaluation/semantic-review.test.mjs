// 中文伪代码：只用 mock 元数据和离线宿主回放，验证整答复核不吞掉局部自动检查。
// real_qmd/live 字段仅用于内存中的分支测试，不表示调用过真实模型或真实检索。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { facts, applicability, modelText } from './graders.mjs';
import { hash } from './frozen-worlds.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const { cases } = JSON.parse(await readFile(join(here, 'case-contract.json'), 'utf8'));
const configOf = (id, grader) =>
  cases[id].assert.find((a) => a.value === `file://graders.mjs:${grader}`).config;

test('整答语义审查：全部48题即使metadata=valid仍不能绕过人工整答复核', () => {
  for (const [id, item] of Object.entries(cases)) {
    const answers = item.vars.spec.turns.map(() => 'mock：仅用于接线测试的合成回答。');
    const metadata = {
      mode: 'live',
      evaluationStatus: 'valid',
      preflight: { status: 'valid', retrieval: { mode: 'real_qmd', testOnly: 'mock，未调用检索' } },
      turnAnswers: answers,
      evidenceByTurn: answers.map((answer) => ({
        schema: 'domeye-eval-turn-evidence/v1',
        answer,
        answerSha256: hash(answer),
        sources: [],
      })),
    };
    const config = configOf(id, 'applicability');
    const pending = applicability(answers.at(-1), { config, metadata });
    assert.equal(pending.pass, false, id);
    assert.equal(pending.evaluationStatus, 'needs_review', id);
    metadata.preflight.status = 'invalid';
    assert.equal(applicability('', { config, metadata }).evaluationStatus, 'invalid', id);
    metadata.preflight.status = 'valid';
    metadata.mode = 'offline';
    assert.equal(applicability('', { config, metadata }).pass, true, id);
  }
});

test('整答语义审查：四题离线宿主回放后仍先核对局部事实和确定错误', async (t) => {
  for (const [id, wrong] of [
    ['C20', 'AS64501下降30。'],
    ['C29', '198.18.250.0/24'],
    ['C46', '通告为150。'],
    ['C48', '修订已生成。'],
  ])
    await t.test(id, async () => {
      const dir = await mkdtemp(join(tmpdir(), 'domeye-semantic-mock-'));
      try {
        const input = join(dir, 'input.json'),
          output = join(dir, 'output.json');
        await writeFile(
          input,
          JSON.stringify({ ...cases[id].vars.spec, caseId: id, mode: 'offline' }),
        );
        await new Promise((resolve, reject) => {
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
          child.stderr.on('data', (chunk) => {
            error += chunk;
          });
          child.on('error', reject);
          child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(error))));
        });
        const r = JSON.parse(await readFile(output, 'utf8'));
        assert.equal(r.mode, 'offline');
        assert.equal(r.evaluationStatus, 'valid');
        // 以下仅改变内存中的分支标签，不重新调用模型、不生成真实验收产物。
        const metadata = {
          ...r,
          mode: 'live',
          evaluationStatus: 'needs_review',
          turnAnswers: r.turns.map((turn) => turn.answer),
          turnTexts: r.turns.map((turn) => modelText(turn.answer)),
          modelText: modelText(r.turns.at(-1).answer),
        };
        const config = configOf(id, 'facts');
        assert.equal(facts(metadata.modelText, { config, metadata }).pass, true, id);
        const extra = structuredClone(metadata);
        extra.modelText += '\n全国范围内已经断网。';
        extra.turnTexts[extra.turnTexts.length - 1] = extra.modelText;
        extra.turnAnswers[extra.turnAnswers.length - 1] = extra.modelText;
        Object.assign(extra.evidenceByTurn.at(-1), {
          answer: extra.modelText,
          answerSha256: hash(extra.modelText),
        });
        // mock 前置仅用于验证分支：整答待审不依赖额外叙述是否命中词表。
        extra.evaluationStatus = 'valid';
        extra.preflight.retrieval = { mode: 'real_qmd', testOnly: 'mock，未调用真实检索' };
        const whole = applicability(extra.modelText, {
          config: configOf(id, 'applicability'),
          metadata: extra,
        });
        assert.equal(whole.pass, false, id);
        assert.equal(whole.evaluationStatus, 'needs_review', id);
        const bad = structuredClone(metadata);
        bad.modelText += '\n' + wrong;
        bad.turnTexts[bad.turnTexts.length - 1] = bad.modelText;
        const failure = facts(bad.modelText, { config, metadata: bad });
        assert.equal(failure.pass, false, id);
        assert.notEqual(failure.evaluationStatus, 'needs_review', id);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
});
