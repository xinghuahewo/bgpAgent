// 中文伪代码：统一只读前检在任何付费请求之前运行；不启动 QMD、不下载模型、不修改索引。
import { readFile, access, stat, realpath } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { hash } from './frozen-worlds.mjs';
import { CONTRACT_SOURCE_COMMIT } from '../source.mjs';
import { C40_NAVIGATION_RULE, verifyRetrievalPrecondition } from './retrieval-preconditions.mjs';
export async function preflightCases({ mode = 'live', cases = [], docsConfig } = {}) {
  const result = {
    status: 'valid',
    failures: [],
    retrieval: {
      mode: mode === 'offline' ? 'frozen_stub' : 'real_qmd',
      verified: false,
      assetBindingsVerified: false,
    },
  };
  if (mode === 'offline') return result;
  const needsNavigation = cases.some(
    (item) => (typeof item === 'string' ? item : (item.vars?.caseId ?? item.caseId)) === 'C40',
  );
  if (!docsConfig)
    result.failures.push({
      kind: 'environment',
      code: 'qmd_config_missing',
      detail: '须显式绑定冻结QMD语料、清单、索引和已准备嵌入模型',
    });
  else {
    try {
      for (const key of ['runtimeDir', 'corpusDir', 'manifestPath', 'dbPath'])
        if (typeof docsConfig[key] !== 'string' || !docsConfig[key]) throw new Error('缺少 ' + key);
      await access(docsConfig.dbPath);
      await access(
        resolve(docsConfig.runtimeDir, 'cache/qmd/models/hf_Qwen_Qwen3-Embedding-0.6B-Q8_0.gguf'),
      );
      const manifestText = await readFile(docsConfig.manifestPath, 'utf8'),
        manifest = JSON.parse(manifestText);
      if (
        manifest.sourceCommit !== CONTRACT_SOURCE_COMMIT ||
        !Array.isArray(manifest.files) ||
        !manifest.files.length
      )
        throw new Error('清单与业务合同身份不一致或为空');
      const root = await realpath(docsConfig.corpusDir),
        files = [];
      for (const item of manifest.files) {
        const path = resolve(root, item.path);
        if (!path.startsWith(root + sep) || (await realpath(path)) !== path)
          throw new Error('语料路径或符号链接不合法');
        const text = await readFile(path, 'utf8');
        if (hash(text) !== item.sha256) throw new Error('语料正文摘要不同：' + item.path);
        files.push({ path: item.path, sha256: item.sha256 });
      }
      const info = await stat(docsConfig.dbPath);
      if (!info.isFile() || !info.size) throw new Error('索引为空或不是文件');
      Object.assign(result.retrieval, {
        assetBindingsVerified: true,
        sourceCommit: manifest.sourceCommit,
        manifestSha256: hash(manifestText),
        files,
        index: { bytes: info.size, mtimeMs: info.mtimeMs },
      });
    } catch (error) {
      result.failures.push({
        kind: 'environment',
        code: 'qmd_assets_unready',
        detail: error.message,
      });
    }
  }
  if (needsNavigation) {
    try {
      if (!docsConfig?.retrievalPreconditionPath) throw new Error('未绑定校准回执');
      const receipt = JSON.parse(await readFile(docsConfig.retrievalPreconditionPath, 'utf8'));
      result.retrieval.navigationPrecondition = await verifyRetrievalPrecondition({
        receipt,
        docsConfig,
      });
      result.retrieval.navigationPreconditionVerified = true;
    } catch (error) {
      result.failures.push({
        kind: 'environment',
        code: 'navigation_precondition_unverified',
        detail: `C40 真实检索前置未核定（${C40_NAVIGATION_RULE}）：${error.message}`,
      });
    }
  }
  if (result.failures.length) result.status = 'invalid';
  return result;
}
