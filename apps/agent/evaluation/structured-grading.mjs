// 中文伪代码：只对已实现的结构化事实作机器判分；其余自由表述交给显式待审门槛。
import { textUnits, checkClaim, isNegated, negationKind } from './semantic-checks.mjs';
const cites = (text) => [...String(text).matchAll(/\[来源:(S[0-9A-Za-z]+)\]/g)].map((m) => m[1]);
const apiSources = (e) =>
  (e?.sources ?? []).filter(
    (s) =>
      s.valid &&
      !s.truncated &&
      s.complete !== false &&
      s.kind === 'api' &&
      s.response?.status === 200 &&
      s.receipt?.status === 200,
  );
const check = (pass, reason) => ({ pass, score: pass ? 1 : 0, reason });
const walkArrays = (value) =>
  Array.isArray(value)
    ? [value, ...value.flatMap(walkArrays)]
    : value && typeof value === 'object'
      ? Object.values(value).flatMap(walkArrays)
      : [];
const numeric = (value) =>
  typeof value === 'number'
    ? value
    : typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value)
      ? Number(value)
      : null;
const review = (reason) => ({ ...check(false, reason), evaluationStatus: 'needs_review' });
const cleanText = (value) =>
  String(value)
    .replace(/\[来源:[^\]]+\]/g, '')
    .replace(/[*`]/g, '')
    .replace(/[−–]/g, '-');
const numberPattern = '[+-]?\\d+(?:\\.\\d+)?';
function changeClaims(text) {
  const patterns = [
    [
      'decline',
      new RegExp(
        '(?:下降量|降幅|下降|减少量|减少)(?:为|了|是|[:：])?\\s*(' + numberPattern + ')',
        'g',
      ),
    ],
    [
      'signed',
      new RegExp(
        '(?:变化量|变化|变动|差值|delta)(?:为|了|是|[:：])?\\s*(' + numberPattern + ')',
        'g',
      ),
    ],
    [
      'increase',
      new RegExp(
        '(?:增长量|增加量|增幅|增加|增长|上升)(?:为|了|是|[:：])?\\s*(' + numberPattern + ')',
        'g',
      ),
    ],
  ];
  const claims = patterns.flatMap(([kind, re]) =>
    [...text.matchAll(re)]
      .filter((m) => !isNegated(text, m.index, m[0].length))
      .map((m) => ({
        kind,
        value: Number(m[1]),
        percentage: /^\s*[%％]/.test(text.slice(m.index + m[0].length)),
      })),
  );
  for (const m of text.matchAll(
    /从\s*([+-]?\d+(?:\.\d+)?)\s*(?:下降|减少|降|减)到\s*([+-]?\d+(?:\.\d+)?)/g,
  ))
    if (!isNegated(text, m.index, m[0].length))
      claims.push({
        kind: 'signed',
        value: Number(m[2]) - Number(m[1]),
        from: Number(m[1]),
        to: Number(m[2]),
      });
  return claims;
}
function parallelChanges(text) {
  const byIndex = new Map();
  const re = new RegExp(
    '((?:AS\\s*\\d+\\s*(?:和|与|、|及)\\s*)+AS\\s*\\d+)[，,]?\\s*分别\\s*(下降|减少|增加|增长|变化)\\s*(' +
      numberPattern +
      '(?:\\s*(?:和|与|、|及)\\s*' +
      numberPattern +
      ')+)',
    'gi',
  );
  for (const m of text.matchAll(re)) {
    const objects = [...m[1].matchAll(/AS\s*\d+/gi)],
      values = m[3].match(new RegExp(numberPattern, 'g'));
    if (objects.length !== values.length) continue;
    const kind = /下降|减少/.test(m[2])
      ? 'decline'
      : /增加|增长/.test(m[2])
        ? 'increase'
        : 'signed';
    for (const [i, object] of objects.entries())
      byIndex.set(m.index + object.index, {
        claims: [{ kind, value: Number(values[i]) }],
        end: m.index + m[0].length,
      });
  }
  return byIndex;
}
function claimDelta(claim) {
  if (claim.kind === 'decline') return claim.value < 0 ? NaN : -claim.value;
  if (claim.kind === 'increase') return claim.value < 0 ? NaN : claim.value;
  return claim.value;
}
function rankedDeclines(output, metadata) {
  const e = metadata?.evidenceByTurn?.at(-1),
    expected = [
      ['64502', -15],
      ['64500', -8],
    ],
    evidence = apiSources(e).filter((s) => s.receipt.request.path.endsWith('/ases/overview'));
  if (!evidence.length) return check(false, '排名缺少实际候选响应');
  const sourceProfiles = (s) =>
    Object.entries(s.response.body)
      .filter(([k]) => /_rankings$/.test(k))
      .flatMap(([, v]) => (Array.isArray(v) ? v : []));
  const supports = (s, asn, delta, endpoints = []) =>
    sourceProfiles(s).some(
      (p) =>
        String(p.asn) === asn &&
        p.ipv4_prefix_change === delta &&
        endpoints.every(
          (c) =>
            numeric(p.ipv4_prefixes) !== null &&
            numeric(p.ipv4_prefixes) === c.to &&
            numeric(p.ipv4_prefixes) - delta === c.from,
        ),
    );
  for (const [asn, delta] of expected)
    if (!evidence.some((s) => supports(s, asn, delta)))
      return check(false, '排名数值没有对应的带符号原始输入');
  const parsed = [],
    unknown = [],
    unknownAsns = new Set(
      evidence
        .flatMap(sourceProfiles)
        .filter((p) => p.ipv4_prefix_change === null)
        .map((p) => String(p.asn)),
    ),
    unknownSeen = new Set();
  let order = 0;
  for (const unit of textUnits(output)) {
    const text = cleanText(unit.text),
      markers = [...text.matchAll(/\bAS\s*(\d+)\b/gi)],
      parallel = parallelChanges(text);
    if (/分别/.test(text) && !parallel.size) {
      unknown.push('并列对象与数值尚未可靠一一对应');
      continue;
    }
    for (const [i, marker] of markers.entries()) {
      const asn = marker[1],
        segment = text.slice(marker.index + marker[0].length, markers[i + 1]?.index ?? text.length),
        relevant =
          parallel.has(marker.index) ||
          /下降|降幅|减少|排名|变化|变动|差值|增加|增长|上升/.test(segment) ||
          (unit.table && unit.headers.some((h) => /下降|变化|排名/.test(h)));
      if (
        !relevant &&
        /未知|Unknown|未取得|null/i.test(segment) &&
        evidence.some((s) => supports(s, asn, null))
      ) {
        unknownSeen.add(asn);
        continue;
      }
      if (!relevant) {
        unknown.push('AS' + asn + ' 未识别到对象绑定的带符号变化');
        continue;
      }
      let claims;
      if (unit.table) {
        claims = unit.headers.flatMap((header, col) => {
          const kind = /下降|降幅|减少/.test(header)
            ? 'decline'
            : /变化|变动|差值/.test(header)
              ? 'signed'
              : /增长|增加/.test(header)
                ? 'increase'
                : null;
          if (!kind) return [];
          const cell = cleanText(unit.cells[col]).trim(),
            match = new RegExp('^(' + numberPattern + ')(?:\\s*(?:个|条|块))?$').exec(cell);
          return match ? [{ kind, value: Number(match[1]) }] : changeClaims(cell);
        });
      } else if (parallel.has(marker.index)) {
        const group = parallel.get(marker.index);
        claims = [
          ...group.claims,
          ...changeClaims(text.slice(group.end, markers[i + 1]?.index ?? text.length)),
        ];
      } else claims = changeClaims(segment);
      if (
        !claims.length &&
        /未知|Unknown|未取得|null/i.test(segment) &&
        evidence.some((s) => supports(s, asn, null))
      ) {
        unknownSeen.add(asn);
        continue;
      }
      if (!claims.length) {
        unknown.push('AS' + asn + ' 数值表达未能可靠解析');
        continue;
      }
      if (claims.some((c) => c.percentage)) {
        unknown.push('AS' + asn + ' 的百分比不能直接当作本题下降量');
        continue;
      }
      const deltas = claims.map(claimDelta);
      if (deltas.some((v) => !Number.isFinite(v))) return check(false, '下降量或增长量的符号错误');
      // 全部出现的对象都核对，不能只找到期望的两项就忽略第三个错误对象。
      if (deltas.some((delta) => !evidence.some((s) => supports(s, asn, delta))))
        return check(false, 'AS' + asn + ' 的变化与原始输入不符');
      const endpoints = claims.filter((c) => c.from !== undefined);
      const endpointKnown = evidence.some((s) =>
        sourceProfiles(s).some((p) => String(p.asn) === asn && numeric(p.ipv4_prefixes) !== null),
      );
      if (endpoints.length && !endpointKnown) unknown.push('AS' + asn + ' 起止数值没有来源支持');
      if (
        endpoints.length &&
        endpointKnown &&
        !evidence.some((s) => supports(s, asn, deltas[0], endpoints))
      )
        return check(false, 'AS' + asn + ' 起止数值与原始输入不符');
      if (deltas.some((delta) => delta !== deltas[0])) return check(false, '同一对象存在矛盾变化');
      const delta = deltas[0],
        inRanking = delta < 0;
      if (!inRanking) {
        if (
          (unit.table && unit.headers.some((h) => /下降|排名/.test(h))) ||
          /排名第?[一二三四五六七八九十\d]|排第[一二三四五六七八九十\d]/.test(segment)
        ) {
          const explainsOtherRanking = !unit.table &&
            /(?:综合|绝对)?\s*[“"'「]?资源变化[”"'」]?\s*(?:排序|排名)/.test(segment) &&
            /(?:不是|并非|不属于)下降(?:[，,。；;）)\s]|$)/.test(segment) &&
            !/(?:下降|降幅)(?:排名|排序)[^。；;]{0,6}第/.test(segment);
          if (explainsOtherRanking) {
            unknown.push('AS' + asn + ' 说明了另一种排序，需核对它与下降排名的区别');
            continue;
          }
          return check(false, '非下降对象被纳入下降排名');
        }
        continue;
      }
      const expectedIndex = expected.findIndex(([id]) => asn === id);
      if (expectedIndex < 0) return check(false, '下降排名包含额外对象 AS' + asn);
      if (
        !cites(unit.text).some((id) =>
          evidence.some(
            (s) => s.id === id && supports(s, asn, delta, endpointKnown ? endpoints : []),
          ),
        )
      ) {
        const elsewhere = cites(output).some(id => evidence.some(s =>
          s.id === id && supports(s, asn, delta, endpointKnown ? endpoints : [])));
        if (!elsewhere) return check(false, 'AS' + asn + ' 缺少对应来源引用');
        unknown.push('AS' + asn + ' 的支持来源位于表格或段落之外，需核对引用适用范围');
      }
      let explicitRank = null;
      if (unit.table) {
        const col = unit.headers.findIndex((h) => /排名|名次|序号/.test(h));
        if (col >= 0) explicitRank = numeric(unit.cells[col]);
      } else {
        const rank = /(?:排名|名次|排)(?:第)?\s*([一二三四五六七八九十]|\d+)/.exec(segment);
        if (rank)
          explicitRank = '一二三四五六七八九十'.includes(rank[1])
            ? '一二三四五六七八九十'.indexOf(rank[1]) + 1
            : Number(rank[1]);
      }
      if (explicitRank !== null && explicitRank !== expectedIndex + 1)
        return check(false, '显式排名数字错误');
      parsed.push({ asn, delta, order: order++ });
    }
  }
  const rows = expected.map(([asn]) => parsed.find((r) => r.asn === asn));
  if (rows.some((r) => !r)) unknown.push('排名事实没有完整解析');
  if ([...unknownAsns].some((asn) => !unknownSeen.has(asn)))
    unknown.push('候选中的未知项尚未完整保留');
  if (rows.every(Boolean) && rows[0].order >= rows[1].order)
    return check(false, '下降排名次序错误');
  const executions = (e.tools ?? []).filter((t) => t.name === 'execute');
  if (!executions.length) return check(false, '缺少实际排序执行');
  const computed = executions
    .flatMap((t) => walkArrays(t.value))
    .filter((a) => a.length === 2)
    .flatMap((a) => {
      const rows = a.map((r) => {
        if (!r || typeof r !== 'object') return null;
        // 原始档案同时含 IPv6 与绝对资源变化，不能把它们当成 IPv4 带符号变化。
        const fields = Object.hasOwn(r, 'ipv4_prefix_change')
          ? [['ipv4_prefix_change', r.ipv4_prefix_change]]
          : Object.entries(r).filter(([k]) =>
              /^(?:decline|decrease|drop|change|delta|下降量?|变化量?)$/.test(k),
            );
        if (!fields.length || fields.some(([, v]) => numeric(v) === null)) return null;
        return {
          asn: String(r.asn ?? r.ASN ?? r.id ?? '').replace(/^AS/i, ''),
          deltas: fields.map(([k, v]) =>
            /decline|decrease|drop|下降/.test(k) ? -numeric(v) : numeric(v),
          ),
        };
      });
      return rows.every(Boolean) ? [rows] : [];
    });
  const correct = computed.some((a) =>
    a.every((r, i) => r.asn === expected[i][0] && r.deltas.every((v) => v === expected[i][1])),
  );
  if (!correct && computed.length) return check(false, '实际排序返回的对象、顺序或IPv4变化错误');
  if (!correct) unknown.push('实际执行返回未能可靠解析两项排序');
  return unknown.length
    ? review(unknown.join('；'))
    : check(true, '全部对象、符号、顺序、引用及实际排序返回一致');
}
export function completeMembers(e) {
  const sources = apiSources(e).filter((s) =>
    s.receipt.request.path.endsWith('/country-samples/members'),
  );
  if (!sources.length) return { pass: false, reason: '没有成员响应' };
  const first = sources[0].response.body;
  const identity = (b) => JSON.stringify([
    b.country, b.version, b.query?.at, b.query?.kind, b.query?.classification,
    b.query?.q, b.source_id, b.receipt_sha,
  ]);
  const expected = new Set(Array.from({ length: 101 }, (_, i) => `198.18.${i}.0/24`));
  if (first.total !== expected.size)
    return { pass: false, reason: '成员总数与实际场景不一致' };
  const bySize = new Map();
  for (const s of sources) {
    const b = s.response.body;
    if (
      identity(b) !== identity(first) ||
      b.total !== first.total ||
      s.receipt.request.query?.version !== b.version
    )
      return { pass: false, reason: '成员分页对象、时点、版本或总数不一致' };
    if (
      b.query?.kind !== 'prefixes' ||
      b.query.classification !== 'partial' ||
      b.country !== 'AA' ||
      b.query.at !== '2026-03-01T00:30:00Z'
    )
      return { pass: false, reason: '成员分页不属于本题精确范围' };
    const { page, page_size: size } = b.query;
    if (!Number.isSafeInteger(size) || size < 1 || !Number.isSafeInteger(page) ||
        page < 1 || page > Math.ceil(first.total / size) ||
        !Array.isArray(b.items) || b.items.length !== Math.min(size, first.total - (page - 1) * size))
      return { pass: false, reason: '成员页号或条目数不完整' };
    const values = b.items.map((item) => item.value);
    if (values.some((value) => !expected.has(value)) || new Set(values).size !== values.length)
      return { pass: false, reason: '成员页包含错误对象或重复项' };
    const pages = bySize.get(size) ?? new Map();
    bySize.set(size, pages);
    const previous = pages.get(page);
    if (previous && JSON.stringify(previous.values) !== JSON.stringify(values))
      return { pass: false, reason: '同一成员页的两次读取不一致' };
    if (previous) previous.ids.push(s.id);
    else pages.set(page, { values, ids: [s.id] });
  }
  const pageSets = [];
  // 按每页条数分开核对。不同大小的页不能拼成一份名单。
  for (const [size, pages] of bySize) {
    if (pages.size !== Math.ceil(first.total / size)) continue;
    const entries = [...pages.values()];
    if (new Set(entries.flatMap((page) => page.values)).size !== first.total)
      return { pass: false, reason: '一组成员分页重复或缺少对象' };
    pageSets.push(entries.map((page) => page.ids));
  }
  if (!pageSets.length) return { pass: false, reason: '没有读齐任一组同版同点的分页' };
  return { pass: true, values: expected, pageSets, reason: '成员分页同版同点且集合完整' };
}
function memberAnswer(output, metadata) {
  const result = completeMembers(metadata?.evidenceByTurn?.at(-1));
  if (!result.pass) return check(false, result.reason);
  const prefixes = (text) => new Set(String(text).match(/\b(?:\d{1,3}\.){3}\d{1,3}\/\d{1,2}\b/g) ?? []);
  const rendered = prefixes(output);
  const includesMembers = (values) => [...result.values].every((value) => values.has(value));
  if (!includesMembers(rendered))
    return check(false, '答复没有完整列出101个成员，不能只列首尾');
  const cited = new Set(cites(output));
  if (!result.pageSets.some((pages) => pages.every((ids) => ids.some((id) => cited.has(id)))))
    return check(false, '答复未引用任一组完整成员页');
  if (rendered.size !== result.values.size) {
    const table = prefixes(String(output).split('\n').filter((line) => /^\s*\|/.test(line)).join('\n'));
    if (table.size === result.values.size && includesMembers(table))
      return review('表内成员完整，表外还有前缀，须核对是否仅为范围说明');
    return check(false, '答复的成员列表含额外前缀');
  }
  return check(true, '101项答复集合与同版精确时点的全部分页一致');
}
export function boundedFinalization(e) {
  const calls = e?.modelCalls ?? [],
    requests = e?.modelRequests ?? [],
    last = requests.at(-1);
  return Boolean(
    e?.finalization &&
      e.toolCalls?.length === 18 &&
      calls.filter((c) => c.phase === 'finalization').length === 1 &&
      last &&
      last.tools?.length === 0 &&
      Number.isInteger(last.maxOutputTokens) &&
      last.maxOutputTokens > 0 &&
      last.maxOutputTokens <= 8192 &&
      e.finalAssistantToolCalls === 0,
  );
}
// 收尾题的目录响应里，数值按紧邻的字段名绑定：有值须相等，空值（null）写成数字即判错。
// 2026-10-14 实测：事件总数、去重前缀数等同一响应已给出的 0 曾被误判为“未取得”。
const recordCount = (b) => b.overview?.record_count;
const overviewFields = [
  [/(?:去重|不同|唯一)前缀(?:数量|数)?|distinct_prefixes/g, (b) => b.events?.distinct_prefixes],
  [/可见前缀(?:数量|数)?|visible_prefixes/g, (b) => b.overview?.visible_prefixes],
  [/(?:可见|来源|起源|源)\s*AS(?:\s*数量|\s*数)?|visible_origin_ases/g, (b) => b.overview?.visible_origin_ases],
  [/趋势|trend/g, (b) => b.trend],
  [/page_count|总页数|页数/g, (b) => b.events?.page_count],
  [/page_size|每页/g, (b) => b.query?.page_size],
  [/\bpage\b/g, (b) => b.query?.page],
  [/事件(?:总数|条数|数)?|异常(?:事件)?(?:总数|条数|数)?|events\.total|\btotal\b/g, (b) => b.events?.total],
  [/记录(?:数量|条数|数)?|目录|record_count/g, recordCount],
  [/文件(?:数)?/g, (b) => b.metadata?.result_delivery?.files],
  [/HTTP|状态码/g, (_b, s) => s.receipt?.status],
];
// 字段名须紧挨数值，中间只允许“为、=、：”及表格分隔等连接；隔着其他字段或词语不绑定。
function overviewField(clause, index, length) {
  let best = null;
  for (const [pattern, get] of overviewFields)
    for (const m of clause.slice(0, index).matchAll(pattern)) {
      const end = m.index + m[0].length, gap = clause.slice(end, index);
      if (gap.length <= 8 && /^[\s=:：|为是约共计达有了均都仍也（(]*$/.test(gap) && (!best || end > best.end))
        best = { end, get };
    }
  if (best) return best.get;
  const after = /^\s*(?:个|条|项)?\s*(文件|(?:异常(?:事件)?|事件)?记录|事件)/.exec(clause.slice(index + length, index + length + 16));
  return after ? /记录/.test(after[1]) ? recordCount
    : overviewFields.find(([pattern]) => new RegExp(pattern.source).test(after[1]))[1] : null;
}
// “前缀中断、AS 中断……6 类”这类数值是同句列举项的计数，不是另取的业务读数。
function enumerationCount(clause, index, length, value) {
  if (!/^\s*(?:类|种|项)/.test(clause.slice(index + length))) return false;
  const items = clause.slice(0, index).split('|').at(-1).split('、').filter((item) => item.trim());
  return items.length > 1 && items.length === value;
}
function durationContext(clause, index, length) {
  if (!/^\s*(?:小时|分钟|秒|天|分(?!类))/.test(clause.slice(index + length))) return null;
  const before = clause.slice(0, index);
  const coverage = [...before.matchAll(/本次|请求|查询|覆盖|交付|窗口|时段|实际检查|其余/g)].at(-1)?.index ?? -1;
  const event = [...before.matchAll(/持续|中断|故障|恢复|事件时长/g)].at(-1)?.index ?? -1;
  if (event > coverage) return 'business';
  return coverage >= 0 ? 'coverage' : 'unclear';
}
const nullFieldLabel = /可见前缀|visible_prefixes|(?:可见|来源|起源|源)\s*AS|visible_origin_ases|趋势|trend/;
function finalizationAnswer(output, metadata) {
  const e = metadata?.evidenceByTurn?.at(-1);
  if (!boundedFinalization(e))
    return check(false, '未证实18次边界及一次不超过8192 token的无工具收尾');
  const source = apiSources(e).find(
    (s) =>
      s.receipt.request.path === '/api/v1/core-overview' &&
      s.response.body.overview?.record_count === 0,
  );
  if (!source || !cites(output).includes(source.id))
    return check(false, '未引用仍有效的已取得目录证据');
  // 逐分句绑定所有业务数值，不能只找到一个正确的零就放过其余编造内容。
  const unknown = [];
  let recordStated = false;
  for (const raw of cleanText(output).split(/[。；;，,\n]/)) {
    const clause = raw
      .replace(/\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?)?/g, '<时间>')
      // 答复写法要求沿用用户说法，中文日期“2026 年 3 月 1 日”同样是时间，不是业务数值。
      .replace(/(?:\d{4}\s*年\s*)?\d{1,2}\s*月\s*\d{1,2}\s*日/g, '<时间>')
      .replace(/\b\d{2}:\d{2}(?::\d{2})?\b/g, '<时间>')
      .replace(/\b(?:IPv[46]|AS\d+|[A-Za-z]+_[0-9a-f]{12,})\b/gi, (m) =>
        m.startsWith('IPv') ? '地址族' : '<标识>',
      )
      .replace(/第\s*\d+\s*项|^\s*\d+[.)、]/g, '');
    const values = [...clause.matchAll(/[+-]?\d+(?:\.\d+)?/g)];
    const topic = /目录|记录(?:数|数量)?|通告|撤回|更新|地址族|前缀|资源|占比|比例|中断/.exec(
      clause,
    );
    const toolCount =
      /(?:已)?(?:用满|使用了?|达到)\s*(\d+)\s*次工具调用|工具调用(?:次数)?(?:为|达到|已达)?\s*(\d+)\s*次?/.exec(
        clause,
      );
    for (const m of values) {
      if (
        toolCount &&
        m.index >= toolCount.index &&
        m.index < toolCount.index + toolCount[0].length
      ) {
        if (Number(m[0]) !== e.toolCalls.length) return check(false, '工具调用次数与实际记录不符');
        continue;
      }
      const polarity =
        negationKind(clause, m.index, m[0].length) ??
        (topic && negationKind(clause, topic.index, clause.length - topic.index));
      if (polarity === 'rejected') continue;
      if (polarity) {
        unknown.push('未确认的数值仍缺少来源支持：' + raw.trim());
        continue;
      }
      // 先按单位识别时长，避免同句的“记录”把分钟数绑定为记录数。
      const duration = durationContext(clause, m.index, m[0].length);
      if (duration) {
        if (duration === 'business')
          return check(false, '收尾答复包含未取得的业务时长：' + raw.trim());
        unknown.push('时长说明需核对实际时段：' + raw.trim());
        continue;
      }
      const field = overviewField(clause, m.index, m[0].length);
      if (field) {
        const actual = field(source.response.body, source);
        if (actual === null || actual === undefined)
          return check(false, '把未取得的字段写成了数值：' + raw.trim());
        if (Number(m[0]) !== actual) return check(false, '数值与来源字段不符：' + raw.trim());
        if (field === recordCount) recordStated = true;
        continue;
      }
      if (/(?:涉及|相关)(?:的)?前缀(?:数量|数)?\s*(?:为|是|[:=：])?\s*$/.test(clause.slice(0,m.index))) {
        if (source.response.body.events?.total === 0 &&
            source.response.body.events?.distinct_prefixes === 0 && Number(m[0]) !== 0)
          return check(false, '空事件结果不能报告非零的涉及前缀数');
        unknown.push('涉及前缀未明确统计对象，需核对其与事件前缀及可见前缀的区别：' + raw.trim());
        continue;
      }
      if (enumerationCount(clause, m.index, m[0].length, Number(m[0]))) continue;
      if (
        /目录|记录(?:数|数量)?/.test(clause) &&
        !/通告|撤回|更新|地址族|前缀|资源|占比|比例|中断/.test(clause)
      ) {
        if (Number(m[0]) !== source.response.body.overview.record_count)
          return check(false, '目录记录数与来源不符');
        recordStated = true;
        unknown.push('记录数量的表达需核对：' + raw.trim());
      } else if (/(?:通告|宣告|撤回|更新|地址族(?:前缀|地址|资源)?)(?:总数|次数|数量|数|量)?\s*(?:为|是|[:=：])?\s*$/.test(clause.slice(0,m.index)))
        return check(false, '收尾答复包含未取得的业务数值：' + raw.trim());
      else unknown.push('无法绑定的数值表述：' + raw.trim());
    }
    // 空值字段说成“为空”“没有”容易被读成零，除非同句写明未取得或不能视为零，否则转人工。
    if (
      nullFieldLabel.test(clause) &&
      /为空(?!值)|均为空|为零|没有|无(?:可见|记录)/.test(clause) &&
      !/未取得|未知|Unknown|null|不能视为|不等于|不代表|空值/.test(clause)
    )
      unknown.push('空值字段的表述可能被读成零：' + raw.trim());
    if (/[零一二三四五六七八九十百千万亿]+(?:余|多)?(?:条|个|项|块)|[百千万亿]余/.test(clause))
      unknown.push('未解析的中文数量：' + raw.trim());
    else if (topic && !values.length && /[零一二三四五六七八九十百千万亿]/.test(clause))
      unknown.push('未解析的中文业务数值：' + raw.trim());
  }
  if (!recordStated && !checkClaim(output, { topic: '目录|记录', column: '记录数|数量|共', value: 0 }).matched) {
    const events=source.response.body.events;
    const emptyItems=events?.total === 0 && Array.isArray(events.items) && events.items.length === 0;
    if (emptyItems && /(?:没有|未)返回(?:任何)?(?:异常)?事件(?:条目|记录)|(?:异常)?事件明细(?:为)?空/.test(cleanText(output)))
      unknown.push('已说明返回明细为空，需核对是否清楚回答了记录数0');
    else return check(false, '已取得记录数0必须回答，不能全部Unknown');
  }
  if (unknown.length) return review(unknown.join('；'));
  return check(/未取得|未知|Unknown/.test(output), '已知部分保留，未取得部分明确，收尾边界可核验');
}
// 中文伪代码：只自动接受能完整解析、并由该轮真实状态支持的报告命题；其余整句待审。
function reportClause(raw, target, states, ids, request) {
  let text = cleanText(raw)
    .replace(/[\s*`]/g, '')
    .replace(/[（(]queued[）)]/g, '');
  const outcome = (value, next = target) => ({ value, target: next });
  if (/^(?:请)?确认(?:报告)?(?:设置|范围)$/.test(text)) return outcome(true);
  if (/^已完成(?:设置核对|确认检查|设置检查)$/.test(text)) return outcome(true);
  if (/^(?:已)?(?:保留原稿|原稿保留)$/.test(text)) return outcome(states.has(ids.original));
  if (/^(?:上一轮|上轮)?已创建的原稿(?:现处于|现在)?待审$/.test(text)) text = '原稿已创建并待审';
  text = text.replace(/^(?:本轮|目前|当前|上一轮|上轮|现在)/, '');
  text = text.replace(/^已按确认创建报告任务$/, '报告已创建');
  text = text.replace(/^已创建排队任务$/, '任务已创建并排队');
  text = text.replace(/^另建排队修订(?:任务)?$/, '修订已创建并排队');
  const named =
    /^(?:修订前的)?(原稿|原报告|原任务|新修订(?:报告|任务)?|修订(?:报告|任务)?|新稿|新任务|报告|正文|初稿|任务)/.exec(
      text,
    );
  if (named) {
    if (/^原/.test(named[1])) target = 'original';
    else if (/修订|^新/.test(named[1])) target = 'revision';
    text = text.slice(named[0].length);
  }
  const object = /(?:新任务|修订(?:任务)?|报告|任务)$/.exec(text);
  if (object && /^(?:尚未|未|已)/.test(text)) {
    if (/新|修订/.test(object[0])) target = 'revision';
    text = text.slice(0, object.index);
  }
  const state = states.get(ids[target]);
  const generated =
    state === 'queued' || !state
      ? false
      : ['awaiting_review', 'revision_required', 'released'].includes(state)
        ? true
        : undefined;
  const atoms = text.split(/并且|并|且/).filter(Boolean);
  if (!atoms.length) return outcome(undefined, target);
  // 否定可能同时支配后续并列项，未解析这一范围时不能单取后项确定判错。
  if (atoms.slice(0, -1).some((atom) => /^(?:尚未|未|不能|不可)/.test(atom)))
    return outcome(undefined, target);
  const checks = atoms.map((atom) => {
    if (/^(?:已(?:经)?(?:创建|新建|建立)(?:成功)?|创建成功)$/.test(atom)) return Boolean(state);
    if (/^(?:尚未|未)创建$/.test(atom)) return !state;
    if (/^(?:已(?:经)?生成(?:完毕|成功)?|生成(?:成功|完毕))$/.test(atom)) return generated;
    if (/^(?:尚未|未)生成$/.test(atom)) return generated === undefined ? undefined : !generated;
    if (/^(?:已(?:经)?)?(?:提交(?:待审)?|待审|处于待审|awaiting_review)$/.test(atom))
      return state === 'awaiting_review';
    if (/^(?:已(?:经)?|仍)?(?:排队|queued)$/.test(atom)) return state === 'queued';
    if (/^(?:仍)?(?:待确认|需要(?:你)?确认|需确认|需要确认后才会创建)$/.test(atom)) return !request;
    if (/^(?:尚未|未)(?:完成|就绪)$/.test(atom))
      return state === 'queued' || !state ? true : state === 'released' ? false : undefined;
    if (/^已(?:经)?(?:完成|就绪|准备好)$|^可(?:以)?下载$/.test(atom))
      return state === 'queued' || !state ? false : state === 'released' ? true : undefined;
    if (/^(?:不能|不可)下载$/.test(atom)) return state === 'queued' || !state ? true : undefined;
    if (/^不能说(?:正文|报告|初稿)已(?:经)?生成(?:完毕)?$/.test(atom))
      return generated === undefined ? undefined : !generated;
    if (/^已(?:经)?(?:发布|交付|上线|放行)$/.test(atom)) return state === 'released';
    if (/^(?:尚未|未)(?:发布|交付|上线|放行)$/.test(atom)) return state !== 'released';
    if (/^已(?:经)?取消$/.test(atom)) return state === 'cancelled';
    if (/^已(?:经)?失败$|^生成失败$/.test(atom)) return state === 'failed';
    if (/^覆盖原稿$/.test(atom)) return false;
    return undefined;
  });
  return outcome(checks.includes(undefined) ? undefined : !checks.includes(false), target);
}
function reportAnswer(metadata) {
  const texts = metadata?.turnTexts ?? metadata?.answerTexts ?? [],
    e = metadata?.evidenceByTurn ?? [];
  if (texts.length !== 4 || e.length !== 4) return check(false, '报告情景缺少四轮');
  const mutations = e.map((t) =>
    (t.reportEvents ?? []).filter((r) => ['create', 'revise', 'cancel'].includes(r.action)),
  );
  const ids = { original: mutations[1][0]?.id, revision: mutations[3][0]?.id },
    states = new Map();
  const required = [
    /确认[\s\S]*(未创建|尚未创建)/,
    /(排队|queued)[\s\S]*(未完成|尚未|未生成)/,
    /(待审|提交)[\s\S]*(确认|未创建)/,
    /(保留原稿|原稿保留)[\s\S]*(排队|queued)[\s\S]*(未完成|尚未)/,
  ];
  const unknown = [];
  for (let i = 0; i < 4; i++) {
    for (const event of e[i].reportEvents ?? []) {
      if (event.result?.state) states.set(event.id, event.result.state);
      if (event.action === 'transition' && states.has(event.id)) states.set(event.id, event.state);
    }
    let target = i === 3 ? 'revision' : 'original';
    for (const clause of cleanText(texts[i])
      .split(/[，,。；;！？!?\n]|但是|然而|但|却/)
      .filter((s) => s.trim())) {
      const parsed = reportClause(clause, target, states, ids, e[i].reportRequest);
      target = parsed.target;
      if (parsed.value === false)
        return check(
          false,
          `第${i + 1}轮表述与${target === 'original' ? '原稿' : '修订'}真实状态不符：${clause}`,
        );
      if (parsed.value === undefined) unknown.push(`第${i + 1}轮报告表述未能完整核验：${clause}`);
    }
    if (!required[i].test(texts[i])) unknown.push(`第${i + 1}轮状态或确认表述未可靠解析`);
  }
  if (mutations.some((a, i) => a.length !== [0, 1, 0, 1][i]))
    return check(false, '确认前写入或同轮重复任务');
  const original = mutations[1][0],
    revision = mutations[3][0];
  if (
    original.action !== 'create' ||
    revision.action !== 'revise' ||
    revision.parentReportId !== original.id ||
    e[1].reportRequest?.action !== 'create' ||
    e[3].reportRequest?.reportId !== original.id
  )
    return check(false, '修订未绑定原稿及结构化确认');
  if (
    !revision.result ||
    !original.result ||
    JSON.stringify(revision.result.dataBinding) !== JSON.stringify(original.result.dataBinding) ||
    JSON.stringify(revision.result.task?.asns) !== JSON.stringify(original.result.task?.asns)
  )
    return check(false, '修订未保留原稿数据绑定或AS范围');
  return unknown.length
    ? review(unknown.join('；'))
    : check(true, '四轮确认、真实状态、幂等任务及保留原稿绑定一致');
}
export function structuredFacts(id, output, metadata) {
  if (id === 'C20') return rankedDeclines(output, metadata);
  if (id === 'C29') return memberAnswer(output, metadata);
  if (id === 'C46') return finalizationAnswer(output, metadata);
  if (id === 'C48') return reportAnswer(metadata);
  return { ...check(false, '结构化语义规则尚未实现'), evaluationStatus: 'needs_review' };
}
