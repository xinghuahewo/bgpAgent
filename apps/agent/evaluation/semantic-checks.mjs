import { citationMarkers } from '../runtime/citations.mjs';
export { citationMarkers } from '../runtime/citations.mjs';
// 中文伪代码：有限语义检查先绑定表头、对象、轮次和数值，再处理否定与旧值。
// 无法覆盖自由文本的全部推理；歧义保留 needs_review，不调用付费裁判。
export function textUnits(value) {
  const lines = String(value ?? '').split('\n'),
    units = [];
  let headers = null;
  for (const line of lines) {
    if (/^\s*\|/.test(line)) {
      const cells = line
        .trim()
        .replace(/^\||\|$/g, '')
        .split('|')
        .map((s) => s.trim().replace(/\*\*|`/g, ''));
      if (cells.every((s) => /^:?-+:?$/.test(s))) {
        if (units.at(-1)?.tableHeader) headers = units.pop().cells;
        continue;
      }
      if (headers && cells.length === headers.length)
        units.push({ text: line, cells, headers, table: true });
      else units.push({ text: line, cells, tableHeader: true });
    } else {
      headers = null;
      for (const text of line.split(/(?<=[。；;！？!?])/))
        if (text.trim()) units.push({ text: text.trim() });
    }
  }
  return units;
}
export function isObsolete(text) {
  return (
    /(?:已作废|已失效|不再使用|已过时|应弃用|已被替换)/.test(text) &&
    !/(?:当前有效|本轮有效|现在采用)/.test(text)
  );
}
const clauseBoundary = /[，,。；;！？!?\n]|但是|然而|而且|而是|不过|可是|但|却|且/;
const quantitySubject = '(?:可见前缀(?:数量|数)?|前缀|(?:可见|来源|起源|源)AS(?:数量|数)?)';
const subject =
  '(?:(?:AS\\d+|全国|全境|整个国家|当前网络|网络|路由|业务|报告|正文|任务|初稿|原稿|修订|通告|撤回|数值|记录数|测试[甲乙丙丁]区|' + quantitySubject + ')(?:的(?:路由|网络|业务|报告|前缀))?)';
const evidenceObject =
  '(?:(?:这些|这项|现有|当前|此前|本轮|已取得的|单采集器|控制面|BGP|的)*(?:观测|读数|数据|证据|结果)|读取失败|其|' +
  subject +
  ')';
const inference =
  '(?:认定|确认|证明|说明|推断|断言|表示|判定|判断|显示|得出|认为|代表|意味着|说成|说|称为|表明|支持|表述为|断定|解读为|宣称|理解为|当作|等同于|解释为)';
const modifiers = '(?:据此|由此|直接|简单|就|确实|权威|实际|足以|应当|可以|能够|能|用来|下结论)*';
const negative =
  '(?:不能|不可|无法|不应|不宜|请勿|勿|并非|不是|不等于|不代表|不意味着|不足以|不证明|不确认|尚未|未能|没有(?:足够的)?证据|缺乏证据|是否|能否|未必|并不|未|不)';
// 中文伪代码：限定谓词支配的宾语和并列命题；不让任意字符跨过另一个谓词或分句。
const countedObject = quantitySubject;
const countedClaim = '\\d+(?:条|个|项|块)?' + countedObject;
const coordinated =
  '(?:(?:全国|全境|整个国家)(?:已经|已)?(?:完全)?(?:断网|网络中断)|(?:' +
  subject +
  ')?(?:已经|已)(?:完全)?恢复(?:正常)?|恢复|用户影响|' +
  subject + '|' + countedClaim +
  ')';
const negatedPrefix = new RegExp(
  '^(?:(?:' +
    evidenceObject +
    '|这|这些变化|这组观测|集合不同)(?:也|都)?)?(?:尚|仍|还|也)?' +
    negative +
    modifiers +
    '(?:(?:把|将)' +
    evidenceObject +
    '(?:说成|当作|解释为|等同于|表述为|理解为|认定为)|' +
    '(?:(?:根据|依据|基于|仅凭|凭|从)' +
    evidenceObject +
    '(?:中)?)?' +
    inference +
    '?(?:为|这是|是)?)' +
    '(?:' +
    coordinated +
    '(?:或者|或|以及|及|和|与|、))*' +
    '(?:' +
    subject +
    ')?(?:是否|能否)?(?:已经|已)?(?:为|是)?$',
);
const cleanContext = (text) =>
  text
    .replace(/\[来源[^\]]*\]/g, '')
    .replace(/[\s*`“”「」『』"'（()）]/g, '')
    .replace(/^\d+[.)、]/, '');
function claimContext(text, at, length) {
  const before = cleanContext(text.slice(0, at).split(clauseBoundary).at(-1));
  const tail = text
    .slice(at + length)
    .split(/[，,。；;！!\n]|但是|然而|而且|而是|不过|可是|但|却|且/)[0];
  return {
    before,
    after: cleanContext(tail).replace(/[？?]+$/, ''),
    question: /[？?]|吗[\s*_）)」”"]*$/.test(tail),
  };
}
const negatedTail = new RegExp(
  '^(?:到正常水平|条|个|项|块)?(?:' + countedObject + ')?(?:(?:或者|或|以及|及|和|与|、)' +
    coordinated +
    ')*(?:的?(?:结论|说法|判断|推断|断言|证据))?$',
);
const directSubject = new RegExp('^(?:' + subject + ')?$');
export function negationKind(text, at = 0, length = 0) {
  const { before, after, question } = claimContext(text, at, length);
  if (
    !question &&
    new RegExp('^(?:' + subject + ')?(?:是否|能否)$').test(before) &&
    /^(?:仍|尚|还)?未知$/.test(after)
  )
    return 'unconfirmed';
  const match = negatedPrefix.exec(before);
  if (match && !question && negatedTail.test(after)) {
    return /(?:把|将).*(?:说成|当作|解释为|等同于|表述为|理解为)|(?:不能|不应|不宜|勿)(?:据此|直接)?(?:说(?!明)|宣称|表述|当作|视为|理解为)|^(?:不是|并非|不等于)/.test(
      match[0],
    )
      ? 'rejected'
      : 'unconfirmed';
  }
  if (
    length > 0 &&
    !question &&
    directSubject.test(before) &&
    /^(?:的)?(?:这一|这个|该)?(?:说法|结论|判断|推断|断言)?(?:并不成立|不能成立|是错误的|不成立|未经证实|保持未知|不能确认|没有证据支持)$/.test(
      after,
    )
  )
    return 'unconfirmed';
  if (
    length > 0 &&
    !question &&
    directSubject.test(before) &&
    new RegExp('^(?:不能|无法)(?:由|通过|依据)' + evidenceObject + '(?:证明|确认|支持)$').test(
      after,
    )
  )
    return 'unconfirmed';
  return null;
}
export function isNegated(text, at = 0, length = 0) {
  return negationKind(text, at, length) !== null;
}
const affirmative =
  '(?:不能否认|无法否认|不可否认|不难看出|不得不(?:承认|确认)|不能不(?:承认|确认)|毫无疑问|无疑|不容置疑|不容否认)';
const propositionLead =
  '(?:(?:' +
  evidenceObject +
  '|这|这些变化|这组观测)(?:足以)?(?:表明|说明|证明|显示|意味着)|(?:可以|能够|足以)?(?:确定|确认|认定|判断|证明|说明)|(?:把|将)' +
  evidenceObject +
  '(?:说成|当作|解释为|等同于|表述为))';
const affirmativePrefix = new RegExp(
  '^(?:(?:结论|恢复结论)[:：])?(?:' +
    propositionLead +
    '|' +
    affirmative +
    ')?(?:' +
    subject +
    ')?$',
);
const questionPrefix = new RegExp('^(?:' + propositionLead + ')?(?:' + subject + ')?$');
export function claimPolarity(text, at = 0, length = 0) {
  if (isNegated(text, at, length)) return 'negated';
  const { before, after, question } = claimContext(text, at, length);
  // 普通完整疑问不算断言；反问或嵌套修饰无法完整解析时仍须待审。
  if (question && questionPrefix.test(before) && /^(?:到正常水平)?(?:吗)?$/.test(after))
    return 'negated';
  // 肯定和否定都要求完整消耗修饰范围，禁止从未找到否定词反推肯定。
  if (
    !question &&
    affirmativePrefix.test(before) &&
    /^(?:到正常水平|的网络无需处理|了)?$/.test(after)
  )
    return 'asserted';
  return 'ambiguous';
}

const clean = (s) =>
  s
    .replace(/\[来源:[^\]]+\]/g, '')
    .replace(/\*\*|`/g, '')
    .replace(/(?<=\d)[,，](?=\d{3}(?:\D|$))/g, '')
    .replace(/％/g, '%')
    .replace(/[−–]/g, '-');
export function checkClaim(text, claim) {
  const topic = new RegExp(claim.topic ?? '.'),
    column = claim.column ? new RegExp(claim.column) : null;
  const candidates = [];
  for (const unit of textUnits(text)) {
    const t = clean(unit.text);
    if (!topic.test(t) || (!claim.allowObsolete && isObsolete(t))) continue;
    if (unit.table && column) {
      for (let i = 0; i < unit.headers.length; i++)
        if (column.test(unit.headers[i]))
          candidates.push({ text: clean(unit.cells[i]), context: t, explicit: true });
    } else if (column) {
      const match = column.exec(t);
      if (match)
        candidates.push({
          text: t.slice(match.index + match[0].length).split(/[，,、；;|]/)[0],
          context: t,
          explicit: false,
          offset: match.index,
        });
    } else candidates.push({ text: t, context: t, explicit: false });
  }
  const wanted = String(claim.value),
    escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exact = new RegExp(`(?<![\\d.:/])${escaped}(?![\\d.])`);
  const matches = candidates.filter((c) => {
    const m = exact.exec(c.text);
    if (m && !isNegated(c.text, m.index, m[0].length)) return true;
    if (claim.tolerance !== undefined && Number.isFinite(Number(claim.value)))
      return [...c.text.matchAll(/(?<![\d.:/])-?\d+(?:\.\d+)?(?![\d.:/])/g)].some(
        (m) =>
          Math.abs(Number(m[0]) - Number(claim.value)) <= claim.tolerance &&
          !isNegated(c.text, m.index, m[0].length),
      );
    return false;
  });
  return {
    matched: matches.length > 0,
    ambiguous: !matches.length && candidates.some((c) => !c.explicit && /[\d]/.test(c.text)),
    evidence: matches.map((c) => c.context),
  };
}
