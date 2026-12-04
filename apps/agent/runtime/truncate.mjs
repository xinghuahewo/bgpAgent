// 对照 Cloudflare mcp/src/truncate.ts：按 JS 字符长度限制模型可见文本。
// token 数仅按每 token 四字符估算，不是实际 tokenizer 计数。
const CHARS_PER_TOKEN = 4;
const MAX_TOKENS = 6000;
const MAX_CHARS = MAX_TOKENS * CHARS_PER_TOKEN;

export function truncateResponse(content, {toolCallId} = {}) {
  // 模型读取完整 JSON 时不传排版缩进；保留字段、值和字符串内部空白。
  const compact = typeof content === 'string' ? content : JSON.stringify(content);
  if (compact.length <= MAX_CHARS) return compact;
  // 超限内容沿用原预览与收窄提示，不改变既有截断边界。
  const text = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
  const estimatedTokens = Math.ceil(text.length / CHARS_PER_TOKEN);
  const guidance = toolCallId
    ? `完整返回已保留。本题下一次 execute 用 await domeye.readResult(${JSON.stringify(toolCallId)}) 读取后筛选或计算，无需重复 HTTP。`
    : '请使用更具体的查询减少返回内容。';
  return `${text.slice(0, MAX_CHARS)}\n\n--- TRUNCATED ---\n响应约 ${estimatedTokens.toLocaleString()} tokens（估算上限：${MAX_TOKENS.toLocaleString()}）。${guidance}`;
}
