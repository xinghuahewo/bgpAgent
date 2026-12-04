// 中文伪代码：仅用临时语料、索引字节和模拟 createDocs 核验校准及前检，不加载嵌入模型。
import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { CONTRACT_SOURCE_COMMIT } from '../source.mjs';
import { preflightCases } from './preflight.mjs';
import {
  C40_NAVIGATION_QUERY,
  C40_DEFINITION_QUERY,
  captureRetrievalBinding,
  retrievalDigest,
  verifyRetrievalPrecondition,
} from './retrieval-preconditions.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
let active;
const replacement = mock.module(new URL('../docs.mjs', import.meta.url).href, {
  namedExports: {
    createDocs: async (config) => {
      active.config = config;
      const docs = async ({ query }) => {
        active.queries.push(query);
        await active.onQuery?.(query);
        return structuredClone(active.responses[active.queries.length - 1]);
      };
      docs.close = async () => {
        active.closed = true;
      };
      return docs;
    },
  },
});
after(() => replacement.restore());
const { calibrateRetrieval } = await import('./calibrate-retrieval.mjs');

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'domeye-retrieval-calibration-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runtimeDir = join(dir, 'qmd-runtime'),
    corpusDir = join(dir, 'docs-corpus');
  const docsConfig = {
    runtimeDir,
    corpusDir,
    manifestPath: join(dir, 'docs-manifest.json'),
    dbPath: join(runtimeDir, 'index.sqlite'),
    retrievalPreconditionPath: join(dir, 'retrieval-precondition.json'),
  };
  const originals = {
    'docs/usage/metrics/README.md':
      '# 指标目录\n\n[资源数量](resources.md)\n[共同规则](../rules/time-and-aggregation.md)\n',
    'docs/usage/api/read-api.md': '# 只读业务 API 导航\n\n[资源数量](../metrics/resources.md)\n',
    'docs/usage/metrics/resources.md': await readFile(
      new URL('../../../docs/usage/metrics/resources.md', import.meta.url),
      'utf8',
    ),
    'docs/usage/rules/time-and-aggregation.md': '# 共同规则\n\n未知不是零。\n',
  };
  for (const [path, text] of Object.entries(originals)) {
    await mkdir(join(corpusDir, path, '..'), { recursive: true });
    await writeFile(join(corpusDir, path), text);
  }
  await mkdir(join(runtimeDir, 'cache/qmd/models'), { recursive: true });
  await mkdir(join(runtimeDir, 'node_modules/@tobilu/qmd/dist'), { recursive: true });
  await writeFile(docsConfig.dbPath, 'offline-index');
  await writeFile(
    join(runtimeDir, 'cache/qmd/models/hf_Qwen_Qwen3-Embedding-0.6B-Q8_0.gguf'),
    'offline-model',
  );
  await writeFile(
    join(runtimeDir, 'node_modules/@tobilu/qmd/package.json'),
    JSON.stringify({ name: '@tobilu/qmd', version: '2.8.3' }),
  );
  await writeFile(
    join(runtimeDir, 'node_modules/@tobilu/qmd/dist/index.js'),
    '// 人工 SDK；测试不得加载',
  );
  await writeFile(join(runtimeDir, 'package-lock.json'), '{}');
  await writeFile(
    docsConfig.manifestPath,
    JSON.stringify({
      sourceCommit: CONTRACT_SOURCE_COMMIT,
      files: Object.entries(originals).map(([path, text]) => ({ path, sha256: hash(text) })),
    }),
  );
  const hit = (path) => ({
    title: path,
    source: `domeye@${CONTRACT_SOURCE_COMMIT}:${path}:L1-L${originals[path].trimEnd().split('\n').length}`,
    text: originals[path].trimEnd(),
  });
  const navigation = hit('docs/usage/metrics/README.md'),
    rule = { ...hit('docs/usage/rules/time-and-aggregation.md'), relatedTo: [navigation.source] },
    definition = hit('docs/usage/metrics/resources.md');
  active = { queries: [], responses: [{ results: [navigation, rule] }, { results: [definition] }] };
  return { docsConfig, navigation, apiNavigation: hit('docs/usage/api/read-api.md'), rule, definition };
}

test('同版 API 导航可以共同命中；导航正文提前包含目标定义仍拒绝', async (t) => {
  const { docsConfig, apiNavigation } = await fixture(t);
  active.responses[0].results.push(apiNavigation);
  const receipt = await calibrateRetrieval({ docsConfig });
  assert.equal(receipt.status, 'valid');
  assert.equal(receipt.checks.navigationSources.length, 2);
  assert.deepEqual(receipt.observations[0].response, active.responses[0], '不能裁剪真实命中');

  const path = 'docs/usage/api/read-api.md';
  const text = '# 只读业务 API 导航\n\nresource_change 取绝对值。\n';
  await writeFile(join(docsConfig.corpusDir, path), text);
  const manifest = JSON.parse(await readFile(docsConfig.manifestPath, 'utf8'));
  manifest.files.find(file => file.path === path).sha256 = hash(text);
  await writeFile(docsConfig.manifestPath, JSON.stringify(manifest));
  active.queries = [];
  active.responses[0].results[2] = { ...apiNavigation,
    source: `domeye@${CONTRACT_SOURCE_COMMIT}:${path}:L1-L3`, text: text.trimEnd() };
  const rejected = await calibrateRetrieval({ docsConfig });
  assert.equal(rejected.status, 'invalid');
  assert.match(rejected.failures.join('；'), /首查/);
  assert.equal(rejected.observations[0].response.results.length, 3);
});

test('完整原始两次命中可核定C40；前检不重新运行检索，且不凭verified字段放行', async (t) => {
  const { docsConfig } = await fixture(t);
  const receipt = await calibrateRetrieval({ docsConfig });
  assert.deepEqual(active.queries, [C40_NAVIGATION_QUERY, C40_DEFINITION_QUERY]);
  assert.equal(active.closed, true);
  assert.deepEqual(
    receipt.observations.map((item) => item.response),
    active.responses,
  );
  await writeFile(docsConfig.retrievalPreconditionPath, JSON.stringify(receipt));
  assert.equal((await preflightCases({ cases: ['C40'], docsConfig })).status, 'valid');
  assert.equal(active.queries.length, 2, '只读前检不能触发嵌入或重查');
  await writeFile(docsConfig.retrievalPreconditionPath, JSON.stringify({ verified: true }));
  assert.equal((await preflightCases({ cases: ['C40'], docsConfig })).status, 'invalid');
});

test('首查混入真实定义不得裁剪成导航；错误行段或伪造正文均拒绝', async (t) => {
  const { docsConfig, definition } = await fixture(t);
  active.responses[0].results.push(definition);
  const receipt = await calibrateRetrieval({ docsConfig });
  assert.equal(receipt.status, 'invalid');
  assert.equal(receipt.observations[0].response.results.length, 3);
  assert.match(receipt.failures.join('；'), /首查/);
  active.queries = [];
  active.responses[0].results.pop();
  const valid = await calibrateRetrieval({ docsConfig });
  for (const corrupt of [
    (r) => (r.observations[0].response.results[0].text += '伪造正文'),
    (r) =>
      (r.observations[1].response.results[0].source =
        r.observations[1].response.results[0].source.replace('L1-', 'L2-')),
    (r) => (r.observations[1].query = '随意的问题'),
  ]) {
    const changed = structuredClone(valid);
    corrupt(changed);
    changed.observationsSha256 = retrievalDigest(changed.observations);
    await assert.rejects(
      () => verifyRetrievalPrecondition({ receipt: changed, docsConfig }),
      /原文|区间|查询|摘要/,
    );
  }
});

test('重算响应摘要不能放行伪造补文关系、非定义命中或伪造成功状态', async (t) => {
  const { docsConfig, navigation, definition } = await fixture(t);
  const valid = await calibrateRetrieval({ docsConfig });
  for (const corrupt of [
    (r) => {
      r.observations[0].response.results[1].relatedTo = [definition.source];
    },
    (r) => {
      r.observations[0].response.results.push({ ...definition, relatedTo: [navigation.source] });
    },
    (r) => {
      r.observations[1].response.results = [navigation];
    },
    (r) => {
      r.failures = ['实际曾失败'];
    },
  ]) {
    const changed = structuredClone(valid);
    corrupt(changed);
    changed.observationsSha256 = retrievalDigest(changed.observations);
    await assert.rejects(
      () => verifyRetrievalPrecondition({ receipt: changed, docsConfig }),
      /共同规则|定义|回执/,
    );
  }
});

test('检索失败或校准中资产变化保留原始响应并关闭检索器，不能产出有效回执', async (t) => {
  const { docsConfig } = await fixture(t);
  active.responses[1] = { error: { kind: 'retrieval', message: '模拟不可用' } };
  const failed = await calibrateRetrieval({ docsConfig });
  assert.equal(failed.status, 'invalid');
  assert.equal(active.closed, true);
  assert.deepEqual(failed.observations[1].response, active.responses[1]);
  active.queries = [];
  active.closed = false;
  active.onQuery = async () => {
    await writeFile(docsConfig.dbPath, 'changed-during-search');
  };
  const changed = await calibrateRetrieval({ docsConfig });
  assert.equal(changed.status, 'invalid');
  assert.equal(active.closed, true);
  assert.match(changed.failures.join('；'), /校准期间检索绑定/);
});

test('空 WAL 的创建和清理不改变数据身份，非空日志仍须重新核对', async (t) => {
  const { docsConfig } = await fixture(t);
  const receipt = await calibrateRetrieval({ docsConfig });
  assert.equal(receipt.status,'valid');
  await writeFile(docsConfig.dbPath+'-wal','');
  await assert.doesNotReject(verifyRetrievalPrecondition({receipt,docsConfig}));
  await writeFile(docsConfig.dbPath+'-wal','new-pages');
  await assert.rejects(verifyRetrievalPrecondition({receipt,docsConfig}),/绑定/);
});

test('SQLite WAL 与清单原文也是前置身份，不能只匹配主索引', async (t) => {
  const { docsConfig } = await fixture(t),
    receipt = await calibrateRetrieval({ docsConfig });
  await writeFile(docsConfig.dbPath + '-wal', 'new-pages');
  await assert.rejects(() => verifyRetrievalPrecondition({ receipt, docsConfig }), /绑定/);
  await rm(docsConfig.dbPath + '-wal');
  await writeFile(join(docsConfig.corpusDir, 'docs/usage/metrics/resources.md'), '伪造资源定义');
  await assert.rejects(() => verifyRetrievalPrecondition({ receipt, docsConfig }), /原文/);
});

test('校准回执绑定索引字节、源提交、模型、检索设置与执行实现，错配全部关闭', async (t) => {
  const { docsConfig } = await fixture(t),
    receipt = await calibrateRetrieval({ docsConfig });
  await assert.rejects(
    () => verifyRetrievalPrecondition({ receipt, docsConfig: { ...docsConfig, maxResults: 1 } }),
    /绑定/,
  );
  for (const file of [
    docsConfig.dbPath,
    join(docsConfig.runtimeDir, 'cache/qmd/models/hf_Qwen_Qwen3-Embedding-0.6B-Q8_0.gguf'),
    join(docsConfig.runtimeDir, 'node_modules/@tobilu/qmd/dist/index.js'),
  ]) {
    const original = await readFile(file);
    await writeFile(file, Buffer.concat([original, Buffer.from('changed')]));
    await assert.rejects(() => verifyRetrievalPrecondition({ receipt, docsConfig }), /绑定/);
    await writeFile(file, original);
  }
  const manifest = JSON.parse(await readFile(docsConfig.manifestPath, 'utf8'));
  manifest.sourceCommit = '0'.repeat(40);
  await writeFile(docsConfig.manifestPath, JSON.stringify(manifest));
  await assert.rejects(() => captureRetrievalBinding(docsConfig), /合同/);
});

test('缺少校准回执时C40仍invalid，不放宽其他案例或离线范围', async (t) => {
  const { docsConfig } = await fixture(t);
  const before = await preflightCases({ cases: ['C40'], docsConfig });
  assert.equal(before.status, 'invalid');
  assert.ok(before.failures.some((item) => item.code === 'navigation_precondition_unverified'));
  assert.equal((await preflightCases({ cases: ['C39'], docsConfig })).status, 'valid');
  assert.equal(
    (await preflightCases({ mode: 'offline', cases: ['C40'] })).retrieval.verified,
    false,
  );
  assert.deepEqual(active.queries, []);
});
