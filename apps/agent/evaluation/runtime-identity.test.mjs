import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, mkdir, readFile, readdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  deriveRuntimeIdentities,
  runtimeIdentityMismatches,
  RUNTIME_IDENTITY_FIELDS,
} from './runtime-identity.mjs';
import { responsesSse } from '../fixtures/responses.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const models = {
  'deepseek-flash': { provider: 'deepseek', thinkingLevel: 'high' },
  'glm-5.3-flashx': { provider: 'zai', thinkingLevel: 'high' },
};
const flash = 'deepseek-flash';
mock.module(new URL('../docs.mjs', import.meta.url).href, {
  namedExports: { createDocs: async () => ({ close: async () => {} }) },
});
const { createDomeyeAgent } = await import('../agent.mjs');
const { modelRegistry, selectModel } = await import('../models.mjs');

async function copyCandidate(t) {
  const candidate = await mkdtemp(join(tmpdir(), 'domeye-identity-candidate-'));
  t.after(() => rm(candidate, { recursive: true, force: true }));
  await mkdir(join(candidate, 'apps'), { recursive: true });
  await cp(join(root, 'apps/query'), join(candidate, 'apps/query'), {
    recursive: true,
    filter: (path) =>
      !['node_modules', 'evaluation', 'fixtures', '.local'].includes(basename(path)) &&
      !path.endsWith('.test.mjs'),
  });
  await cp(join(root, 'skills'), join(candidate, 'skills'), { recursive: true });
  await symlink(
    join(root, 'apps/query/node_modules'),
    join(candidate, 'apps/query/node_modules'),
    'dir',
  );
  return candidate;
}
async function change(candidate, relative, edit) {
  const path = join(candidate, relative);
  await writeFile(path, edit(await readFile(path, 'utf8')));
}

test('探针在宿主指定的临时根实际保存空会话，且仍隔离凭据和业务环境', async (t) => {
  const candidate = await copyCandidate(t);
  const temporaryRoot = join(candidate, '指定临时目录');
  const witness = join(candidate, '探针临时目录回执.json');
  await mkdir(temporaryRoot);
  await change(candidate, 'apps/query/agent.mjs', (text) => {
    const marker = text.match(/  return \{\n\s+id:\s*sessionId,/)?.[0];
    assert.ok(marker, '未定位到会话返回位置');
    return text.replace(marker, `  await writeFile(${JSON.stringify(witness)}, JSON.stringify({
    historyDir,
    savedSessionId:JSON.parse(await readFile(resolve(historyDir,sessionId+'.json'),'utf8')).id,
    inherited:Object.fromEntries(['NODE_OPTIONS','DEEPSEEK_API_KEY','DOMEYE_MODEL_CONFIG'].map(key=>[key,Object.hasOwn(process.env,key)]))
  }));\n${marker}`);
  });
  const environment = {
    TMPDIR: temporaryRoot,
    NODE_OPTIONS: '--fixture-option-must-not-reach-probe',
    DEEPSEEK_API_KEY: 'fixture-secret-do-not-inherit',
    DOMEYE_MODEL_CONFIG: '/fixture-config-must-not-be-read',
  };
  const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  try {
    Object.assign(process.env, environment);
    await deriveRuntimeIdentities({ root:candidate, models:{ [flash]:models[flash] } });
    const receipt = JSON.parse(await readFile(witness, 'utf8'));
    assert.equal(dirname(receipt.historyDir), temporaryRoot);
    assert.match(receipt.savedSessionId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(receipt.inherited, { NODE_OPTIONS:false, DEEPSEEK_API_KEY:false, DOMEYE_MODEL_CONFIG:false });
    assert.deepEqual(await readdir(temporaryRoot), [], '探针完成后清除实际使用的空会话目录');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('候选空会话的期望与真实 Agent 本地回放 trace 一致，普通与报告变体分别绑定', async (t) => {
  const previousFetch = globalThis.fetch;
  const historyDir = await mkdtemp(join(tmpdir(), 'domeye-identity-trace-'));
  t.after(async () => {
    globalThis.fetch = previousFetch;
    await rm(historyDir, { recursive: true, force: true });
  });
  let requests = 0;
  globalThis.fetch = async (url) => {
    assert.ok(['api.deepseek.com', 'open.bigmodel.cn'].includes(new URL(url).hostname));
    requests++;
    return new Response(
      responsesSse({
        text: ['本地固定响应。'],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  };
  const variants = {};
  for (const reportEnabled of [false, true]) {
    const expected = await deriveRuntimeIdentities({ root, models, reportEnabled });
    variants[reportEnabled ? 'report' : 'plain'] = expected;
    for (const [model, config] of Object.entries(models)) {
      let trace;
      const agent = await createDomeyeAgent({
        modelConfig: selectModel(
          modelRegistry({ ...config, model, apiKey: 'fixture-identity-key' }),
        ),
        datasetId: 'unified',
        historyDir,
        apiBaseUrl: 'http://127.0.0.1:1',
        sdk: { longContext: true, skillCommands: true },
        reportService: reportEnabled ? {} : undefined,
        onTrace: (record) => {
          trace = record;
        },
      });
      try {
        const turn = await agent.ask('请回复一条测试文本。');
        assert.equal(turn.status, 'completed', turn.error);
        assert.deepEqual(trace.identity, expected[model]);
        assert.deepEqual(runtimeIdentityMismatches(trace.identity, expected[model]), []);
      } finally {
        await agent.close();
      }
    }
  }
  assert.equal(requests, 4, '只有测试回放请求；预期身份探针不经过模型');
  assert.notEqual(
    variants.plain[flash].system_prompt_sha256,
    variants.report[flash].system_prompt_sha256,
  );
  assert.notEqual(variants.plain[flash].tools_sha256, variants.report[flash].tools_sha256);
  assert.equal(variants.plain[flash].api_spec_sha256, variants.report[flash].api_spec_sha256);
});

test('修改候选提示词、工具说明或 API 合同后，旧身份分别失配', async (t) => {
  const candidate = await copyCandidate(t);
  const options = { root: candidate, models: { [flash]: models[flash] } };
  const original = (await deriveRuntimeIdentities(options))[flash];
  await change(
    candidate,
    'apps/query/agent-instructions.md',
    (text) => `${text}\n仅在测试副本中添加的身份检查规则。\n`,
  );
  const promptChanged = (await deriveRuntimeIdentities(options))[flash];
  assert.deepEqual(runtimeIdentityMismatches(original, promptChanged), ['system_prompt_sha256']);
  // 以真实定义对象的描述字段修改，避免只改变无关注释仍被误当工具摘要变化。
  const reportFile = join(candidate, 'apps/query/reporting/chat-tool.mjs');
  const reportCode = await readFile(reportFile, 'utf8');
  const marker = /description:\s*(['"])/;
  assert.match(reportCode, marker);
  await writeFile(reportFile, reportCode.replace(marker, '$&身份检查工具说明：'));
  const toolChanged = (await deriveRuntimeIdentities(options))[flash];
  assert.deepEqual(runtimeIdentityMismatches(promptChanged, toolChanged), ['tools_sha256']);
  await change(candidate, 'apps/query/data/openapi-unified.json', (text) => `${text}\n`);
  const specChanged = (await deriveRuntimeIdentities(options))[flash];
  assert.deepEqual(runtimeIdentityMismatches(toolChanged, specChanged), ['api_spec_sha256']);
});

test('模型和推理档位取自受信任输入，拒绝未知提供方或档位，不接受缺字段', async () => {
  const high = (await deriveRuntimeIdentities({ root, models: { [flash]: models[flash] } }))[flash];
  const low = (
    await deriveRuntimeIdentities({
      root,
      models: { [flash]: { provider: 'deepseek', thinkingLevel: 'low' } },
    })
  )[flash];
  assert.deepEqual(runtimeIdentityMismatches(high, low), ['thinking_level']);
  for (const field of RUNTIME_IDENTITY_FIELDS) {
    const missing = { ...high };
    delete missing[field];
    assert.deepEqual(runtimeIdentityMismatches(missing, high), [field]);
    assert.deepEqual(runtimeIdentityMismatches(high, missing), [field]);
  }
  await assert.rejects(deriveRuntimeIdentities({ root, models: {} }), /固定模型/);
  await assert.rejects(
    deriveRuntimeIdentities({ root, models: { [flash]: { provider: 'zai' } } }),
    /支持的提供方/,
  );
  await assert.rejects(
    deriveRuntimeIdentities({
      root,
      models: { [flash]: { provider: 'deepseek', thinkingLevel: 'max' } },
    }),
    /推理档位/,
  );
});

test('候选导入期间即使吞掉网络错误，也不能生成预期身份', async (t) => {
  const candidate = await copyCandidate(t);
  await change(
    candidate,
    'apps/query/agent.mjs',
    (text) => `try { await fetch('https://identity-probe.invalid/'); } catch {}\n${text}`,
  );
  await assert.rejects(
    deriveRuntimeIdentities({ root: candidate, models: { [flash]: models[flash] } }),
    /尝试了网络请求/,
  );
});

test('缺少候选源码或 SDK 绑定不一致时明确失败，不退回原结果或静态摘要', async (t) => {
  const candidate = await copyCandidate(t);
  await change(candidate, 'apps/query/runtime/pi-session.mjs', (text) =>
    text.replaceAll("pi:'0.87.0'", "pi:'fixture-mismatch'"),
  );
  await assert.rejects(
    deriveRuntimeIdentities({ root: candidate, models: { [flash]: models[flash] } }),
    /启动身份不一致：pi/,
  );
  await rm(join(candidate, 'apps/query/agent.mjs'));
  await assert.rejects(
    deriveRuntimeIdentities({ root: candidate, models: { [flash]: models[flash] } }),
    /Cannot find module/,
  );
});
