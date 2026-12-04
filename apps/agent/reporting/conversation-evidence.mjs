// 完整保留当前会话的来源，正文单独保存原文并按字段读取；
// 摘要、HTTP 与版本只核验传递身份，不替作者判断时间窗、总体或因果。
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const CONVERSATION_BYTES = 8 * 1024 * 1024;
const digest = text => createHash('sha256').update(text).digest('hex');
const pointerKey = value => value.replaceAll('~', '~0').replaceAll('/', '~1');
const fields = ['id', 'kind', 'title', 'locator', 'version', 'retrievedAt', 'sha256', 'truncated'];
const publicIndex = index => {
  const sources = index.sources.filter(source => source.reportPath).map(source => ({ ...source, path: source.reportPath }));
  return { ...index, sourceCount: sources.length, sources };
};
const jsonText = value => JSON.stringify(value, null, 2) + '\n';

export function conversationSources(turns) {
  const sources = new Map();
  for (const turn of turns) for (const source of turn.sources ?? []) {
    const prior = sources.get(source.id);
    if (prior) {
      if (prior.text !== source.text || fields.some(key => prior[key] !== source[key]))
        throw new Error('同一来源编号对应不同原文，报告取证已停止。');
      if (!prior.turnIds.includes(turn.id)) prior.turnIds.push(turn.id);
    } else sources.set(source.id, {
      ...Object.fromEntries(fields.filter(key => source[key] !== undefined).map(key => [key, source[key]])),
      text: source.text, turnIds: [turn.id],
    });
  }
  return [...sources.values()];
}

export async function freezeConversationEvidence(jobDir, conversation, dataVersion) {
  if (Buffer.byteLength(JSON.stringify(conversation)) > CONVERSATION_BYTES)
    throw new Error('报告会话证据超过 8 MiB，未截断或丢弃来源，已停止。');
  const input = join(jobDir, 'input'), sources = [];
  await mkdir(join(input, 'conversation-sources'), { recursive: true, mode: 0o700 });
  for (const [i, source] of (conversation.sources ?? []).entries()) {
    const text = typeof source.text === 'string' ? source.text : '', frozenSha256 = digest(text);
    let value;
    try { value = JSON.parse(text); } catch { /* 文档、附件和已截断执行记录保留原文，不能伪装成完整 JSON。 */ }
    const filename = 'source-' + String(i + 1).padStart(4, '0') + (value === undefined ? '.txt' : '.json');
    await writeFile(join(input, 'conversation-sources', filename), text, { mode: 0o600 });
    const integrity = source.truncated ? 'source_truncated' : !source.sha256 ? 'digest_missing'
      : source.sha256 === frozenSha256 ? 'verified' : 'digest_mismatch';
    const entry = {
      ...Object.fromEntries(fields.filter(key => source[key] !== undefined).map(key => [key, source[key]])),
      turnIds: source.turnIds ?? [], path: 'input/conversation-sources/' + filename,
      bytes: Buffer.byteLength(text), frozenSha256, integrity,
    };
    if (source.kind === 'api') {
      const receipt = value?.receipt, response = value?.response, binding = receipt?.source;
      const versionPath = binding?.versionPath;
      const bodyVersion = Array.isArray(versionPath) && versionPath.length
        ? versionPath.reduce((value, key) => value && Object.hasOwn(value, key) ? value[key] : undefined, response?.body) : undefined;
      const reported = binding?.responseVersion;
      const versions = [source.version, reported, bodyVersion, binding?.expectedVersion, binding?.requestVersion]
        .filter(value => value !== null && value !== undefined && value !== 'Unknown');
      const matched = Boolean(dataVersion && reported === dataVersion && bodyVersion === dataVersion &&
        ['matched', 'confirmed'].includes(binding?.versionAssurance) && versions.every(value => value === dataVersion));
      entry.request = receipt?.request ?? null;
      entry.httpStatus = response?.status ?? null;
      entry.versionCheck = matched ? 'matched' : versions.some(value => dataVersion && value !== dataVersion) ? 'mismatch' : 'unverified';
      entry.receiptVersion = reported ?? null;
      entry.bodyVersion = bodyVersion ?? null;
      entry.bodyPointers = response?.body && typeof response.body === 'object'
        ? Object.keys(response.body).map(key => '/response/body/' + pointerKey(key)) : [];
      entry.sameVersionResponse = integrity === 'verified' && matched && response.status >= 200 && response.status < 300;
      // 只导出完整、成功且同版的 API 原始响应；不把对话、附件、历史报告放进下载包。
      if (entry.sameVersionResponse) {
        await mkdir(join(jobDir, 'work', 'conversation-evidence'), { recursive: true, mode: 0o700 });
        entry.reportPath = 'conversation-evidence/' + filename;
        await writeFile(join(jobDir, 'work', entry.reportPath), text, { mode: 0o600 });
      }
    }
    sources.push(entry);
  }
  const index = {
    schemaVersion: 1, dataVersion: dataVersion ?? null, sourceCount: sources.length,
    note: "每份来源均保存完整原文，没有新增截断。sameVersionResponse 只确认原文摘要、HTTP 状态和版本。使用字段前，仍须核对采集器及实际时段，再检查单位、分页是否完整和成员统计范围。历史回答、附件和旧报告只供定位。原文被截断、摘要不符、请求失败或版本不明时，分别说明，不能补零。",
    sources,
  };
  const save = (path, value) => writeFile(path, jsonText(value), { mode: 0o600 });
  await save(join(input, 'conversation-sources', 'index.json'), index);
  await save(join(input, 'conversation.json'), { ...conversation, sources, evidenceIndex: 'input/conversation-sources/index.json' });
  const published = publicIndex(index);
  if (published.sourceCount)
    await save(join(jobDir, 'work', 'conversation-evidence', 'index.json'), published);
  return index;
}

export async function verifyConversationExports(jobDir) {
  let index;
  try { index = JSON.parse(await readFile(join(jobDir, 'input/conversation-sources/index.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const published = publicIndex(index);
  if (!published.sourceCount) return [];
  for (const source of published.sources)
    if (digest(await readFile(join(jobDir, 'work', source.reportPath))) !== source.frozenSha256)
      throw new Error("会话原始响应导出已变化，不能保存报告。");
  if (await readFile(join(jobDir, 'work/conversation-evidence/index.json'), 'utf8') !== jsonText(published))
    throw new Error("会话证据导出索引已变化，不能保存报告。");
  return ['conversation-evidence/index.json', ...published.sources.map(source => source.reportPath)];
}
