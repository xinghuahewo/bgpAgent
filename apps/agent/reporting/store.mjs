import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { renderMarkdown } from './writer.mjs';

export class ReportError extends Error {
  constructor(status, message) { super(message); this.name = 'ReportError'; this.status = status; }
}
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA = /^[0-9a-f]{64}$/;
const TYPES = { '.json': 'application/json; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml' };
const IMAGES = new Set(['.png', '.jpg', '.jpeg', '.svg']);
const MAX_FILE = 20 * 1024 * 1024;
const MAX_PACKAGE = 100 * 1024 * 1024;
export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const stateNames = new Set(['queued', 'running', 'awaiting_review', 'revision_required', 'released', 'failed', 'cancelled']);

// 先检查每一级目录，再用 NOFOLLOW 打开最终文件；任务文件绝不跟随符号链接。
export function relativePath(value) {
  if (typeof value !== 'string' || !value || value.length > 600 || isAbsolute(value) || /[\\\x00-\x1f\x7f]/.test(value)
      || value.split('/').some(part => !part || part === '.' || part === '..' || part.startsWith('.'))) {
    throw new ReportError(400, "报告文件路径无效。");
  }
  return value;
}
export async function checkedPath(root, name, { missing = false } = {}) {
  relativePath(name);
  const parts = name.split('/');
  let current = root;
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new ReportError(409, "报告目录无效，或路径经过符号链接。");
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]);
    let info;
    try { info = await lstat(current); }
    catch (error) { if (missing && error.code === 'ENOENT') return current; throw new ReportError(404, "没有找到可读取的报告文件。"); }
    if (info.isSymbolicLink() || (i < parts.length - 1 && !info.isDirectory())) throw new ReportError(409, "报告目录无效，或路径经过符号链接。");
  }
  return current;
}
export async function readSafe(root, name, limit = MAX_FILE) {
  const path = await checkedPath(root, name);
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await file.stat();
    if (!info.isFile() || info.size > limit) throw new ReportError(409, "报告文件的类型或大小不符合要求。");
    return await file.readFile();
  } finally { await file?.close(); }
}
export async function readJsonSafe(root, name, limit = 2 * 1024 * 1024) {
  try { return JSON.parse((await readSafe(root, name, limit)).toString('utf8')); }
  catch (error) { if (error instanceof ReportError) throw error; throw new ReportError(409, '报告记录格式无效。'); }
}
export async function privateDirectory(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new ReportError(503, "报告目录必须由服务程序以绝对路径配置。");
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new ReportError(503, '报告目录边界校验失败。');
  return await realpath(path);
}
export async function atomicJson(root, name, value) {
  relativePath(name);
  const target = resolve(root, name);
  if (!target.startsWith(root + sep)) throw new ReportError(400, '记录路径无效。');
  const parentRelative = name.split('/').slice(0, -1).join('/');
  if (parentRelative) await checkedPath(root, parentRelative);
  try { await checkedPath(root, name); } catch (error) { if (error.status !== 404) throw error; }
  const temp = join(dirname(target), `.write-${randomUUID()}.tmp`);
  let file;
  try {
    file = await open(temp, 'wx', 0o600);
    await file.writeFile(JSON.stringify(value, null, 2) + '\n');
    await file.sync();
    await file.close(); file = undefined;
    await rename(temp, target);
  } finally { await file?.close(); await rm(temp, { force: true }); }
}

function checkImage(bytes, extension) {
  if (extension === '.png' && !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new ReportError(409, 'PNG 图件格式无效。');
  if (['.jpg', '.jpeg'].includes(extension) && !(bytes[0] === 255 && bytes[1] === 216)) throw new ReportError(409, 'JPEG 图件格式无效。');
  if (extension === '.svg') {
    const text = bytes.toString('utf8');
    if (!/<svg\b/i.test(text) || /<(?:script|foreignObject|iframe|object|embed|image|a)\b|\bon[a-z]+\s*=|<!ENTITY|(?:href|src)\s*=\s*["']\s*(?!#)|@import|url\(\s*["']?\s*(?!#)/i.test(text)) throw new ReportError(409, 'SVG 图件包含不允许的活动或外部内容。');
  }
}

export async function createReportStore({ stateDir }) {
  const root = await privateDirectory(stateDir);
  const jobsRoot = await privateDirectory(join(root, 'jobs'));
  const jobDir = id => { if (!UUID.test(id ?? '')) throw new ReportError(404, '没有找到这份报告。'); return join(jobsRoot, id); };
  async function read(id) {
    jobDir(id);
    // 任务包含设有容量上限的完整会话证据；其他小型 JSON 的读取上限保持不变。
    const value = await readJsonSafe(jobsRoot, `${id}/job.json`, MAX_FILE);
    if (value.id !== id || !stateNames.has(value.state)) throw new ReportError(409, '报告状态记录无效。');
    return value;
  }
  async function ids() { return (await readdir(jobsRoot)).filter(id => UUID.test(id)); }
  async function withLock(id, fn) {
    await checkedPath(jobsRoot, id);
    const lock = join(jobDir(id), '.lock');
    // 服务取消与 worker 结束可能同时写状态；短暂等待同一任务锁，不丢弃费用核算。
    for (let attempt = 0; ; attempt++) {
      try { await mkdir(lock, { mode: 0o700 }); await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid }), { mode: 0o600, flag: 'wx' }); break; }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        try {
          const info = await lstat(lock);
          if (!info.isDirectory() || info.isSymbolicLink()) throw new ReportError(409, '报告状态锁边界无效。');
          let dead = false;
          try {
            const owner = JSON.parse(await readFile(join(lock, 'owner.json'), 'utf8'));
            if (!Number.isInteger(owner.pid) || owner.pid < 1) throw new ReportError(409, '报告状态锁无效。');
            try { process.kill(owner.pid, 0); } catch (error) { if (error.code === 'ESRCH') dead = true; }
          } catch (error) { if (error.code === 'ENOENT') dead = Date.now() - info.mtimeMs > 5000; else throw error; }
          if (dead) { await rm(lock, { recursive: true, force: true }); continue; }
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (attempt >= 240) throw new ReportError(409, '报告记录正在更新，请稍后重试。');
        await new Promise(done => setTimeout(done, 25));
      }
    }
    try { return await fn(); } finally { await rm(lock, { recursive: true }); }
  }
  async function update(id, transform) {
    return await withLock(id, async () => {
      const current = await read(id);
      const next = await transform(current);
      if (next.id !== id || !stateNames.has(next.state)) throw new ReportError(409, '报告状态变更无效。');
      next.updatedAt = new Date().toISOString();
      await atomicJson(jobDir(id), 'job.json', next);
      return next;
    });
  }
  async function create(record) {
    const id = randomUUID(), dir = jobDir(id), now = new Date().toISOString();
    await mkdir(dir, { mode: 0o700 });
    await mkdir(join(dir, 'attempts'), { mode: 0o700 });
    await mkdir(join(dir, 'versions'), { mode: 0o700 });
    const value = { ...record, id, createdAt: now, updatedAt: now, version: null, review: null, reviews: [] };
    await atomicJson(dir, 'job.json', value);
    return value;
  }
  async function seal(id, attemptDir, submission, round) {
    // 仅接受提交清单中的正文、分析记录和图件，先复核摘要，再生成静态交付 HTML。
    if (!submission || !Array.isArray(submission.assets) || submission.assets.length > 100 || typeof submission.report !== 'string' || typeof submission.analysis !== 'string') throw new ReportError(409, '作者提交清单不完整。');
    relativePath(submission.report); relativePath(submission.analysis);
    if (extname(submission.report) !== '.md' || extname(submission.analysis) !== '.md' || submission.report === submission.analysis) throw new ReportError(409, '正文与分析记录须分别提交 Markdown。');
    const target = join(jobDir(id), 'versions', `v${round}`);
    if (!Number.isInteger(round) || round < 0 || round > 2) throw new ReportError(409, '报告修订次数无效。');
    await mkdir(target, { mode: 0o700 });
    await mkdir(join(target, 'source'), { mode: 0o700 });
    await mkdir(join(target, 'public'), { mode: 0o700 });
    const source = [], assets = [], seen = new Set(); let total = 0;
    for (const item of submission.assets) {
      relativePath(item.path);
      if (!item.path.startsWith('work/')) throw new ReportError(409, "提交的文件须位于本轮 work 目录。");
      if (seen.has(item.path) || !SHA.test(item.sha256 ?? '')) throw new ReportError(409, '作者提交清单重复或缺少摘要。');
      seen.add(item.path);
      const bytes = await readSafe(attemptDir, item.path);
      if (bytes.length !== item.bytes || hash(bytes) !== item.sha256) throw new ReportError(409, "作者提交的文件摘要与清单不符。");
      total += bytes.length; if (total > MAX_PACKAGE) throw new ReportError(409, "报告文件超过大小上限。");
      const extension = extname(item.path).toLowerCase();
      // 作者 HTML 留在私有源版本；网页只提供服务端确定性渲染的 HTML。
      if (!TYPES[extension]) throw new ReportError(409, '交付清单包含不支持的文件类型。');
      if (extension === '.html' && item.path !== submission.html) throw new ReportError(409, "只能交付按固定规则装配的报告 HTML。");
      await mkdir(dirname(join(target, 'source', item.path)), { recursive: true, mode: 0o700 });
      await writeFile(join(target, 'source', item.path), bytes, { mode: 0o600, flag: 'wx' });
      source.push({ path: item.path, sha256: item.sha256, bytes: bytes.length });
      if (item.path !== submission.report && item.path !== submission.analysis && item.path !== submission.html) {
        if (IMAGES.has(extension)) checkImage(bytes, extension);
        const path = item.path.slice('work/'.length);
        await mkdir(dirname(join(target, 'public', path)), { recursive: true, mode: 0o700 });
        await writeFile(join(target, 'public', path), bytes, { mode: 0o600, flag: 'wx' });
        assets.push({ path, sha256: hash(bytes), bytes: bytes.length, contentType: TYPES[extension] });
      }
    }
    for (const [key, name] of [['report', 'report.md'], ['analysis', 'analysis_record.md']]) {
      if (!seen.has(submission[key])) throw new ReportError(409, '作者提交缺少正文或分析记录。');
      const bytes = await readSafe(attemptDir, submission[key]);
      if (key === 'report' && bytes.toString('utf8').trim().length < 20) throw new ReportError(409, '作者尚未提交可读的报告正文。');
      await writeFile(join(target, 'public', name), bytes, { mode: 0o600, flag: 'wx' });
      assets.push({ path: name, sha256: hash(bytes), bytes: bytes.length, contentType: TYPES['.md'] });
    }
    const markdown = (await readFile(join(target, 'public', 'report.md'))).toString('utf8');
    const html = Buffer.from(renderMarkdown(markdown));
    await writeFile(join(target, 'public', 'report.html'), html, { mode: 0o600, flag: 'wx' });
    assets.push({ path: 'report.html', sha256: hash(html), bytes: html.length, contentType: TYPES['.html'] });
    assets.sort((a, b) => a.path.localeCompare(b.path)); source.sort((a, b) => a.path.localeCompare(b.path));
    const version = { round, dir: `versions/v${round}`, reportSha256: hash(markdown), digest: hash(JSON.stringify(assets)), assets, source, createdAt: new Date().toISOString() };
    await atomicJson(target, 'manifest.json', version);
    return version;
  }
  async function asset(id, name) {
    relativePath(name); const job = await read(id);
    const entry = job.version?.assets?.find(item => item.path === name);
    if (!entry) throw new ReportError(404, "没有找到这份报告的公开文件。");
    const content = await readSafe(jobDir(id), `${job.version.dir}/public/${name}`);
    if (hash(content) !== entry.sha256 || content.length !== entry.bytes) throw new ReportError(409, "报告文件已变化，需要重新核验。");
    return { content, contentType: entry.contentType };
  }
  async function target(id) {
    const job = await read(id);
    if (!job.version) throw new ReportError(409, '报告尚未提交，不能开始审阅。');
    // 每次审阅和下载都复核全部公开文件，避免审阅摘要与实际交付对象脱节。
    for (const item of job.version.assets) await asset(id, item.path);
    return { jobId: id, correctionRound: job.correctionRound, submissionDigest: job.version.digest, reportSha256: job.version.reportSha256,
      assets: job.version.assets.filter(item => IMAGES.has(extname(item.path))).map(({ path, sha256 }) => ({ path, sha256 })) };
  }
  async function applyReview(id, input) {
    const expected = await target(id);
    if (!input || input.schemaVersion !== 1 || input.independent !== true || typeof input.reviewer !== 'string' || !input.reviewer.trim() || input.reviewer.length > 200
      || typeof input.scope !== 'string' || !input.scope.trim() || input.scope.length > 4000) throw new ReportError(400, '审阅须记录独立审阅者及明确核查范围。');
    const imageBindings = values => values.map(value => ({ path: value?.path, sha256: value?.sha256 })).sort((a, b) => String(a.path).localeCompare(String(b.path)));
    if (input.submissionDigest !== expected.submissionDigest || input.reportSha256 !== expected.reportSha256 || !Array.isArray(input.assets)
      || JSON.stringify(imageBindings(input.assets)) !== JSON.stringify(imageBindings(expected.assets))) throw new ReportError(409, '审阅绑定的正文或图件摘要与当前版本不同。');
    for (const field of ['confirmedErrors', 'omissions', 'unverified']) if (!Array.isArray(input[field]) || input[field].length > 100) throw new ReportError(400, '审阅必须分别记录确认错误、缺漏与未核验事项。');
    if (['omissions', 'unverified'].some(field => input[field].some(value => typeof value !== 'string' || value.length > 8000))) throw new ReportError(400, '审阅备注格式无效。');
    const errorKeys = ['id', 'location', 'statement', 'evidence', 'correction'];
    if (input.confirmedErrors.some(error => !error || errorKeys.some(key => typeof error[key] !== 'string' || !error[key].trim() || error[key].length > 8000))) throw new ReportError(400, '确认错误须逐项给出位置、原句、证据与修正要求。');
    const review = { reviewer: input.reviewer.trim(), independent: true, scope: input.scope, confirmedErrors: input.confirmedErrors.map(error => Object.fromEntries(errorKeys.map(key => [key, error[key]]))),
      omissions: input.omissions, unverified: input.unverified, reviewedAt: new Date().toISOString(), submissionDigest: expected.submissionDigest, reportSha256: expected.reportSha256, assets: expected.assets };
    return await update(id, current => {
      if (!['awaiting_review', 'revision_required'].includes(current.state) || current.version?.digest !== expected.submissionDigest) throw new ReportError(409, '任务版本或状态已变化，请重新读取后审阅。');
      return { ...current, state: review.confirmedErrors.length ? 'revision_required' : 'released', review, reviews: [...current.reviews, review],
        summary: review.confirmedErrors.length ? `独立审阅确认 ${review.confirmedErrors.length} 处错误，等待作者修正。` : '已按记录的核查范围完成独立审阅，未保留确认错误。' };
    });
  }
  async function download(id) {
    const job = await read(id);
    if (job.state !== 'released') throw new ReportError(409, "报告须经独立审阅通过后才能下载。");
    await target(id);
    const entries = [];
    for (const item of job.version.assets) entries.push({ name: item.path, data: (await asset(id, item.path)).content });
    const review = { title: job.title, id, state: job.state, correctionRound: job.correctionRound, review: job.review, provenance: job.provenance ? {
      author: job.provenance.author ?? null, authorReportSha256: job.provenance.authorReportSha256 ?? null, note: job.provenance.note ?? null,
    } : null };
    entries.push({ name: '审阅记录.json', data: Buffer.from(JSON.stringify(review, null, 2) + '\n') });
    entries.push({ name: '阅读说明.txt', data: Buffer.from("打开 report.html 可阅读正文及全部图件。report.md 为作者正文，analysis_record.md 为作者分析记录。\n独立审阅范围、缺漏与未核验事项见审阅记录.json。确认错误为空表示在该核查范围内审阅通过，不代表所有可能的推断均已证实。\n下载包可包含已核验并保存的原始 API 响应；如有 conversation-evidence/index.json，可按索引核对来源、请求、版本与摘要。本包不包含模型配置、私有推理或私有执行日志。\n") });
    return { content: createZip(entries), contentType: 'application/zip', filename: `BGP报告-${id}.zip` };
  }
  return { root, jobsRoot, jobDir, ids, read, create, update, seal, asset, target, applyReview, download };
}

// 使用标准无压缩 ZIP，避免借助 shell 打包，文件名只来自已核验的文件清单。
export function createZip(entries) {
  const chunks = [], directory = []; let offset = 0;
  const crc32 = data => { let crc = 0xffffffff; for (const byte of data) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); } return (crc ^ 0xffffffff) >>> 0; };
  for (const entry of entries) {
    relativePath(entry.name); const name = Buffer.from(entry.name), data = Buffer.from(entry.data), crc = crc32(data);
    const header = Buffer.alloc(30); header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x800, 6); header.writeUInt32LE(crc, 14); header.writeUInt32LE(data.length, 18); header.writeUInt32LE(data.length, 22); header.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x800, 8); central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
    chunks.push(header, name, data); directory.push(central, name); offset += header.length + name.length + data.length;
  }
  const centralBytes = Buffer.concat(directory), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(centralBytes.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBytes, end]);
}
