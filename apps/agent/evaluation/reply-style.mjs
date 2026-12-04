// 中文伪代码：答复写法粗筛，只记录、不判失败。逐个回答统计三项：正文篇幅、正文里的内部编码、
// 用户没问时主动加的证据边界免责。对应 agent-instructions.md“答复写法”；词表取自 2026-10-14
// 写法调整前后的真实回答，命中只说明值得人工看，不代表答错。
import { modelText } from './graders.mjs';

const CITATION = /\[来源[:：]\s*S[0-9A-Za-z]+\]/g;
// 先匹配路径与文件，再匹配字段名、版本串、英文状态和工具名；已匹配的片段不再重复计数。
const CODE_PATTERNS = [
  /\/api\/v\d[\w/{}.-]*/g,
  /\b[\w.-]+\.(?:md|json|jsonl|yaml|csv)\b/g,
  /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g,
  /\b(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/g,
  /\b(?:null|NULL|[Uu]nknown|ongoing|partial|complete|comparable|available|unavailable|queued|running|succeeded|failed|high|middle|low)\b/g,
  /\b(?:execute|readResult|docs|search|report\.(?:read|create|revise|cancel))\b/g,
];
const DISCLAIMER = /(全国|实际|真实)的?断网|用户(影响|受影响|侧)|实际影响|因果|原因或责任|控制面/;
const ASKED = /断网|影响|用户|恢复|正常|原因|责任|因果|控制面|边界|限制/;

// 字数去掉引用标记、Markdown 表格与强调符号及空白；宿主补的比较口径附注不算模型正文。
export function bodyChars(answer) {
  return Array.from(
    modelText(answer)
      .replace(CITATION, '')
      .replace(/^\s*\|?[\s:|-]*-{3,}[\s:|-]*$/gm, '')
      .replace(/[|*#`>\s]/g, ''),
  ).length;
}

// 用户问题里出现的词不计：用户问的正是这些编码时可以原样回答。
export function internalCodes(question, answer) {
  let text = modelText(answer).replace(CITATION, ' ');
  const asked = String(question ?? '').toLowerCase(),
    found = [];
  for (const pattern of CODE_PATTERNS)
    text = text.replace(pattern, (token) => {
      if (!asked.includes(token.toLowerCase())) found.push(token);
      return ' '.repeat(token.length);
    });
  return [...new Set(found)];
}

export function replyStyle(question, answer) {
  const body = modelText(answer);
  return {
    chars: bodyChars(answer),
    codes: internalCodes(question, answer),
    unaskedDisclaimer: DISCLAIMER.test(body) && !ASKED.test(String(question ?? '')),
  };
}
