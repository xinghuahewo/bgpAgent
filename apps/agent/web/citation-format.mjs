// 来源引用的文字协议，由运行时、评测和页面共同使用；不访问 DOM、文件或网络。
// 正文默认是普通文字。只有明确的标签、分隔符或来源编号括号才表示引用。
const brackets = {'[':']', '［':'］', '【':'】', '〔':'〕', '(' : ')', '（':'）'};
const sourceToken = 'S(?:\\d[0-9A-Za-z]*|[0-9a-f]{16})';
export const validSource = value => typeof value === 'string' && /^S[0-9a-f]{16}$/.test(value);

// 与页面支持的反引号代码保持一致。保留偏移量，代码示例既不校验也不改写。
function prose(text) {
  let fenced = false;
  const masked = String(text ?? '').split('\n').map(line => {
    if (/^```/.test(line)) { fenced = !fenced; return ' '.repeat(line.length); }
    return fenced ? ' '.repeat(line.length) : line;
  }).join('\n');
  return masked.replace(/`[^`]+`/g, value => value.replace(/[^\n]/g, ' '));
}

function references(text) {
  const original = String(text ?? '');
  const value = prose(text);
  // 带标签的方括号保留无效编号供报错；圆括号和裸写法需有来源编号形状，
  // 避免把“（来源：单采集器观测）”等普通出处说明当成机器引用。
  const patterns = [
    {pattern:/[\[［【〔][ \t]*(?:来源|source|citation)(?:[ \t]*[:：][ \t]*|[ \t]+)([^\]］】〕\n]*)(?:[\]］】〕]|(?=\n|$))/gi, labelled:true},
    {pattern:new RegExp('[\\[［【〔][ \\t]*(' + sourceToken + ')[ \\t]*[\\]］】〕]', 'gi')},
    {pattern:new RegExp('[（(][ \\t]*(?:来源|source|citation)(?:[ \\t]*[:：][ \\t]*|[ \\t]+)(' + sourceToken + ')[ \\t]*[）)]', 'gi'), labelled:true},
    {pattern:new RegExp('(?<![\\w$])(?:来源|source|citation)[ \\t]*[:：][ \\t]*(' + sourceToken + ')\\b', 'gi')},
    {pattern:new RegExp('(?<![\\w$])(?:来源|source|citation)\\s+(' + sourceToken + ')\\b', 'gi')},
    {pattern:new RegExp('来源(' + sourceToken + ')\\b', 'g')},
  ];
  const matches = patterns.flatMap(({pattern,labelled}) =>
    [...value.matchAll(pattern)].map(match => ({match,labelled})))
    .sort((a,b) => a.match.index - b.match.index || b.match[0].length - a.match[0].length);
  const markers = [];
  for (const {match,labelled} of matches) {
    if (markers.some(marker => match.index < marker.index + marker.text.length)) continue;
    const id = match[1].trim();
    const raw = original.slice(match.index, match.index + match[0].length);
    markers.push({text:raw, id, index:match.index,
      canonical:raw === `[来源:${id}]` && validSource(id), intent:'citation',
      normalizable:Boolean(labelled && raw === match[0] && brackets[raw[0]] === raw.at(-1) && validSource(id))});
  }
  return markers;
}

export function citationMarkers(text) {
  const value = prose(text);
  const markers = references(text).map(({normalizable:_normalizable,...marker}) => marker);
  // 裸编号的用途留给评测判断。它们不属于明确引用，不触发运行时拒绝。
  const labels = new Set(), list = sourceToken + '(?:\\s*[/、和与]\\s*' + sourceToken + ')*';
  for (const pattern of [
    new RegExp('(?:窗口|时窗|标签|样本|方案|分组)\\s*(' + list + ')', 'g'),
    new RegExp('(' + list + ')\\s*(?:只是|分别|对应|表示|是|为)*(?:前窗|后窗|窗口|时窗|标签|样本|方案|分组)(?:名)?', 'g'),
    new RegExp('(?:用|将)\\s*(' + sourceToken + ')\\s*(?:表示|作为|标记为)(?:前窗|后窗|窗口|时窗|标签|样本|方案|分组)', 'g'),
  ]) for (const match of value.matchAll(pattern))
    for (const id of match[1].match(new RegExp(sourceToken, 'g'))) labels.add(id);
  for (const match of value.matchAll(new RegExp('\\b(' + sourceToken + ')\\b', 'g'))) {
    if (markers.some(marker => match.index >= marker.index && match.index < marker.index + marker.text.length)) continue;
    markers.push({text:match[0], id:match[1], index:match.index, canonical:false,
      intent:labels.has(match[1]) ? 'label' : 'ambiguous'});
  }
  return markers.sort((a,b) => a.index - b.index);
}

// 仅整理明确引用中已经登记的完整编号；不猜编号、不补来源、不改代码示例。
export function formatRegisteredCitations(text, sources) {
  const available = new Set(sources.filter(source => source.valid !== false &&
    source.complete !== false && !source.truncated).map(source => source.id));
  const sourceIds = [];
  let result = '', cursor = 0;
  for (const marker of references(text)) {
    result += text.slice(cursor, marker.index);
    if (!marker.canonical && marker.normalizable && available.has(marker.id)) {
      result += `[来源:${marker.id}]`;
      sourceIds.push(marker.id);
    } else result += marker.text;
    cursor = marker.index + marker.text.length;
  }
  return {text:result + text.slice(cursor), sourceIds};
}
