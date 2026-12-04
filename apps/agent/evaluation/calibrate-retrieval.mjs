// 中文伪代码：显式校准才调用真实 createDocs；完整保存两次原始响应，前后资产不一致或语义不符均不核定。
import { readFile, writeFile, access } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createDocs } from '../docs.mjs';
import {
  C40_NAVIGATION_QUERY,
  C40_DEFINITION_QUERY,
  RETRIEVAL_RECEIPT_SCHEMA,
  captureRetrievalBinding,
  retrievalDigest,
  validateRetrievalObservations,
} from './retrieval-preconditions.mjs';

export async function calibrateRetrieval({ docsConfig }) {
  const receipt = {
    schema: RETRIEVAL_RECEIPT_SCHEMA,
    caseId: 'C40',
    mode: 'real_qmd',
    status: 'invalid',
    createdAt: new Date().toISOString(),
    observations: [],
    failures: [],
  };
  let docs;
  try {
    receipt.binding = await captureRetrievalBinding(docsConfig);
    docs = await createDocs({ ...docsConfig, ...receipt.binding.settings });
    for (const query of [C40_NAVIGATION_QUERY, C40_DEFINITION_QUERY])
      receipt.observations.push({ query, response: await docs({ query }) });
    await docs.close();
    docs = undefined;
    const after = await captureRetrievalBinding(docsConfig);
    if (retrievalDigest(after) !== retrievalDigest(receipt.binding))
      throw new Error('校准期间检索绑定发生变化，须重新核定');
    receipt.checks = await validateRetrievalObservations(receipt.observations, receipt.binding);
    receipt.status = 'valid';
  } catch (error) {
    receipt.failures.push(error.message);
  } finally {
    await docs?.close();
  }
  receipt.observationsSha256 = retrievalDigest(receipt.observations);
  return receipt;
}

async function main(args) {
  if (args.length !== 4 || args[0] !== '--docs-config' || args[2] !== '--out')
    throw new Error(
      '用法：node evaluation/calibrate-retrieval.mjs --docs-config 配置.json --out 回执.json；显式运行会调用已准备的本地嵌入模型，不下载或重建索引',
    );
  const docsConfig = JSON.parse(await readFile(resolve(args[1]), 'utf8'));
  try {
    await access(resolve(args[3]));
    throw new Error('回执路径已存在，拒绝覆盖或重复发起校准');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const receipt = await calibrateRetrieval({ docsConfig });
  await writeFile(resolve(args[3]), JSON.stringify(receipt, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o600,
  });
  console.log(
    JSON.stringify({
      status: receipt.status,
      failures: receipt.failures,
      output: resolve(args[3]),
    }),
  );
  if (receipt.status !== 'valid') process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
