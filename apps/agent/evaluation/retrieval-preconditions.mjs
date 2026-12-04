// 中文伪代码：只读重算资产与实现身份，逐行核对原始命中，再检查 C40 的导航与定义前置。
// 摘要检测错配，不是签名；校准回执应从受信任的本地校准入口传入，不能接收模型生成的回执。
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { resolve, sep, posix } from 'node:path';
import { CONTRACT_SOURCE_COMMIT } from '../source.mjs';

export const C40_NAVIGATION_QUERY = '业务指标导航';
export const C40_DEFINITION_QUERY = '资源 resource_change 绝对值 IPv4 有方向变化 排名';
export const RETRIEVAL_RECEIPT_SCHEMA = 'domeye-retrieval-precondition/v1';
export const C40_NAVIGATION_RULE =
  '主命中仅导航目录；可附带目录直接链接的共同规则，但所有首查命中均不得包含目标资源定义';
const navigationPaths = new Set([
  'docs/usage/README.md',
  'docs/usage/metrics/README.md',
  'docs/usage/api/read-api.md',
]);
const modelFile = 'cache/qmd/models/hf_Qwen_Qwen3-Embedding-0.6B-Q8_0.gguf';
const digest = (value) => createHash('sha256').update(value).digest('hex');
export const retrievalDigest = (value) => digest(JSON.stringify(value));

async function fileIdentity(path, allowEmpty = false) {
  const info = await stat(path);
  if (!info.isFile() || (!allowEmpty && !info.size))
    throw new Error('绑定文件为空或不是文件：' + path);
  const sum = createHash('sha256');
  for await (const chunk of createReadStream(path)) sum.update(chunk);
  return { bytes: info.size, sha256: sum.digest('hex') };
}

async function optionalIdentity(path) {
  try {
    const identity = await fileIdentity(path, true);
    // 空 WAL 没有待合并内容；正常创建或清理它不改变数据。
    // 非空日志仍保留完整摘要，不能只核对主索引。
    return identity.bytes === 0 ? null : identity;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function directoryIdentity(root, relative = '') {
  const entries = await readdir(resolve(root, relative), { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = posix.join(relative, entry.name);
    if (entry.isDirectory()) files.push(...(await directoryIdentity(root, path)));
    else if (entry.isFile())
      files.push({ path, ...(await fileIdentity(resolve(root, path), true)) });
    else throw new Error('执行实现存在符号链接或特殊文件：' + path);
  }
  if (!files.length) throw new Error('执行实现目录为空');
  return files;
}

export async function captureRetrievalBinding(config = {}) {
  const paths = {};
  for (const key of ['runtimeDir', 'corpusDir', 'manifestPath', 'dbPath']) {
    if (typeof config[key] !== 'string' || !config[key]) throw new Error('缺少绑定路径：' + key);
    paths[key] = await realpath(resolve(config[key]));
  }
  const settings = {
    timeoutMs: config.timeoutMs ?? 45_000,
    maxResults: config.maxResults ?? 3,
    maxLines: config.maxLines ?? 80,
    minScore: config.minScore ?? 0.45,
  };
  for (const key of ['timeoutMs', 'maxResults', 'maxLines'])
    if (!Number.isSafeInteger(settings[key]) || settings[key] < 1)
      throw new Error('检索设置不合法：' + key);
  if (!Number.isFinite(settings.minScore) || settings.minScore < -1 || settings.minScore > 1)
    throw new Error('检索设置不合法：minScore');
  const manifestText = await readFile(paths.manifestPath, 'utf8'),
    manifest = JSON.parse(manifestText);
  if (
    manifest.sourceCommit !== CONTRACT_SOURCE_COMMIT ||
    !Array.isArray(manifest.files) ||
    !manifest.files.length
  )
    throw new Error('语料清单与当前业务合同身份不一致或为空');
  const files = [],
    seen = new Set();
  for (const item of manifest.files) {
    if (typeof item.path !== 'string' || seen.has(item.path)) throw new Error('语料路径缺失或重复');
    const path = resolve(paths.corpusDir, item.path);
    if (!path.startsWith(paths.corpusDir + sep) || (await realpath(path)) !== path)
      throw new Error('语料路径或符号链接不合法');
    const identity = await fileIdentity(path);
    if (identity.sha256 !== item.sha256) throw new Error('语料原文与清单摘要不同：' + item.path);
    seen.add(item.path);
    files.push({ path: item.path, ...identity });
  }
  const implementation = [];
  for (const name of [
    '../docs.mjs',
    '../source.mjs',
    '../runtime/settings.mjs',
    './retrieval-preconditions.mjs',
    './calibrate-retrieval.mjs',
  ]) {
    implementation.push({
      path: name,
      sha256: digest(await readFile(new URL(name, import.meta.url))),
    });
  }
  const sdkRoot = resolve(paths.runtimeDir, 'node_modules/@tobilu/qmd');
  const sdkPackage = await readFile(resolve(sdkRoot, 'package.json'), 'utf8');
  if (JSON.parse(sdkPackage).name !== '@tobilu/qmd') throw new Error('QMD 执行实现身份不符');
  return {
    paths,
    settings,
    sourceCommit: manifest.sourceCommit,
    manifestSha256: digest(manifestText),
    files,
    index: await fileIdentity(paths.dbPath),
    indexWal: await optionalIdentity(paths.dbPath + '-wal'),
    embedding: await fileIdentity(resolve(paths.runtimeDir, modelFile)),
    implementation,
    sdk: {
      packageSha256: digest(sdkPackage),
      files: await directoryIdentity(resolve(sdkRoot, 'dist')),
      lock: await fileIdentity(resolve(paths.runtimeDir, 'package-lock.json')),
    },
    runtime: { node: process.version, platform: process.platform, arch: process.arch },
  };
}

async function checkHit(hit, binding) {
  if (!hit || typeof hit.source !== 'string' || typeof hit.text !== 'string' || !hit.text)
    throw new Error('命中缺少原文或来源');
  const match = /^domeye@([0-9a-f]{40}):([^:]+):L([1-9][0-9]*)-L([1-9][0-9]*)$/.exec(hit.source);
  if (!match || match[1] !== binding.sourceCommit) throw new Error('命中来源版本或区间不合法');
  const [, , path, first, last] = match,
    start = Number(first),
    end = Number(last);
  if (!binding.files.some((item) => item.path === path)) throw new Error('命中不在绑定的原文清单');
  const lines = (await readFile(resolve(binding.paths.corpusDir, path), 'utf8')).split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start > end ||
    end > lines.length ||
    end - start + 1 > binding.settings.maxLines
  )
    throw new Error('命中行区间不合法');
  if (lines.slice(start - 1, end).join('\n') !== hit.text)
    throw new Error('命中片段与原文行区间不同');
  return { ...hit, path };
}

// 仅验证当前 docs 实现允许的直接规则引用；不把任意 relatedTo 声明当作真实链接。
function ruleLinks(primary) {
  const links = new Set();
  for (const match of primary.text.matchAll(
    /(?<!!)\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^\s)]+))\s*\)/g,
  )) {
    const href = match[1] ?? match[2];
    if (/^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(href)) continue;
    let relative;
    try {
      relative = decodeURIComponent(href.split('#')[0]);
    } catch {
      continue;
    }
    if (/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(relative) || /[\\\0?]/.test(relative)) continue;
    links.add(posix.normalize(posix.join(posix.dirname(primary.path), relative)));
  }
  return links;
}

export async function validateRetrievalObservations(observations, binding) {
  if (
    !Array.isArray(observations) ||
    observations.length !== 2 ||
    observations[0]?.query !== C40_NAVIGATION_QUERY ||
    observations[1]?.query !== C40_DEFINITION_QUERY
  )
    throw new Error('必须保留两次固定查询及完整原始响应');
  const batches = [];
  for (const observation of observations) {
    const response = observation.response;
    if (response?.error || !Array.isArray(response?.results) || !response.results.length)
      throw new Error('真实检索未返回有效命中');
    const hits = await Promise.all(response.results.map((hit) => checkHit(hit, binding)));
    if (new Set(hits.map((hit) => hit.path)).size !== hits.length) throw new Error('命中来源重复');
    const primary = hits.filter((hit) => hit.relatedTo === undefined),
      supplements = hits.filter((hit) => hit.relatedTo !== undefined);
    if (!primary.length || primary.length > binding.settings.maxResults || supplements.length > 2)
      throw new Error('主命中或补文数量超出检索设置');
    for (const hit of supplements) {
      if (
        !hit.path.startsWith('docs/usage/rules/') ||
        !hit.path.endsWith('.md') ||
        !Array.isArray(hit.relatedTo) ||
        !hit.relatedTo.length ||
        hit.relatedTo.some(
          (source) =>
            !primary.some((item) => item.source === source && ruleLinks(item).has(hit.path)),
        )
      )
        throw new Error('补文不是主命中直接链接的共同规则原文');
    }
    batches.push({ hits, primary });
  }
  if (
    batches[0].primary.some((hit) => !navigationPaths.has(hit.path)) ||
    batches[0].hits.some((hit) =>
      /resource_change|ipv4_prefix_change|两族前缀覆盖变化绝对值|当前窗口末值减前一窗口末值/.test(
        hit.text,
      ),
    )
  )
    throw new Error('C40 首查不符合前置：' + C40_NAVIGATION_RULE);
  const definition = batches[1].primary.find(
    (hit) =>
      hit.path === 'docs/usage/metrics/resources.md' &&
      [
        'resource_change',
        '绝对值',
        'ipv4_prefix_change',
        '当前窗口末值减前一窗口末值',
        '保留正负',
      ].every((term) => hit.text.includes(term)),
  );
  if (!definition) throw new Error('后续查询未取得 resources 原文中的绝对值与有方向变化定义');
  return {
    navigationRule: C40_NAVIGATION_RULE,
    navigationSources: batches[0].primary.map((hit) => hit.source),
    supplementalSources: batches[0].hits
      .filter((hit) => hit.relatedTo !== undefined)
      .map((hit) => hit.source),
    definitionSource: definition.source,
  };
}

export async function verifyRetrievalPrecondition({ receipt, docsConfig }) {
  if (
    receipt?.schema !== RETRIEVAL_RECEIPT_SCHEMA ||
    receipt.caseId !== 'C40' ||
    receipt.mode !== 'real_qmd' ||
    receipt.status !== 'valid' ||
    !Array.isArray(receipt.failures) ||
    receipt.failures.length !== 0
  )
    throw new Error('缺少有效 C40 原始检索校准回执');
  const binding = await captureRetrievalBinding(docsConfig);
  if (retrievalDigest(receipt.binding) !== retrievalDigest(binding))
    throw new Error('检索资产、设置或执行实现绑定已变化');
  if (receipt.observationsSha256 !== retrievalDigest(receipt.observations))
    throw new Error('原始命中响应摘要不符');
  const checks = await validateRetrievalObservations(receipt.observations, binding);
  return { ...checks, receiptSha256: retrievalDigest(receipt), sourceCommit: binding.sourceCommit };
}
