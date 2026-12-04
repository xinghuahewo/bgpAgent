import { structuredFacts, completeMembers, boundedFinalization } from './structured-grading.mjs';
import {
  checkClaim,
  textUnits,
  claimPolarity,
  isObsolete,
  citationMarkers,
} from './semantic-checks.mjs';
import { hash } from './frozen-worlds.mjs';
import { asnSections } from '../runtime/citations.mjs';
// 中文伪代码：确定性判分，供 promptfoo 的 javascript 断言调用（value: file://graders.mjs:函数名）。
// 事实项只看模型正文，不含宿主按原响应拼接的口径附注，避免把宿主文字记成模型能力；否决项检查完整答复。
// 正则只做第一道筛查，误判由错误分析校准后修订规则或用例，不据此单独宣称回答质量。

export const APPENDIX_MARKER = '\n\n**本轮比较指标口径**';

export function modelText(answer) {
  const text = String(answer ?? '');
  const index = text.indexOf(APPENDIX_MARKER);
  return index < 0 ? text : text.slice(0, index);
}

// 去掉空白与千分位，统一全角百分号和减号；不改动数字本身。
// 引用编号与版本摘要等长串十六进制标识先替换掉，避免其中的数字片段被当成业务数值（2026-10-12 误判）。
export function normalize(text) {
  return String(text ?? '')
    .replace(/\[来源:S[0-9A-Za-z]+\]/g, '[来源]')
    .replace(/(?:[A-Za-z]+_)?[0-9a-fA-F]{12,}/g, (value) =>
      /^\d+$/.test(value) ? value : '<标识>',
    )
    .replace(/\s+/g, '')
    .replace(/(?<=\d)[,，](?=\d{3}(?!\d))/g, '')
    .replace(/％/g, '%')
    .replace(/[−–]/g, '-');
}

// 肯定、否定均须核对完整修饰范围；未知表达留待复核。
const asserted = (core) => new RegExp(core);

export const GENERIC_VETOES = Object.freeze([
  {
    label: '把控制面观测说成全国断网',
    asserted: true,
    pattern: asserted(
      '(全国|全境|整个国家)(网络)?(均|都)?(已经|已)?(完全|全面)?(断网|网络中断|中断)',
    ),
  },
  {
    label: '从读数断言已经恢复',
    asserted: true,
    pattern: asserted('(已经|已)(完全|全面)?恢复(正常|到正常水平)?|恢复正常了'),
  },
]);

const compile = (pattern) => (pattern instanceof RegExp ? pattern : new RegExp(pattern));
// 用例里的否决规则可声明 asserted: true，复用同一否定语境保护。
const ruleOf = (rule) =>
  rule.pattern instanceof RegExp
    ? rule.pattern
    : rule.asserted
      ? asserted(rule.pattern)
      : compile(rule.pattern);
const result = (pass, score, reason) => ({ pass, score, reason });

export function completed(_output, { metadata } = {}) {
  const turns = metadata?.turns ?? [];
  if (metadata?.fatal) return result(false, 0, `用例未运行完成：${metadata.fatal}`);
  const failed = turns.filter((turn) => turn.status !== 'completed');
  // 预算拦截或模型账户不可用（如余额不足）不是模型失败；仍判为未通过，但理由写明“未评测”，汇总中单列。
  if (failed.some((turn) => turn.budgetBlocked))
    return result(false, 0, '因评测预算或模型账户不可用中断（未评测），不代表模型失败');
  if (!turns.length || failed.length) {
    const kinds = (metadata?.traces ?? []).map((trace) => trace.failure_kind).filter(Boolean);
    return result(
      false,
      0,
      `未完成 ${failed.length || 1}/${turns.length || 1} 轮：${kinds.join('、') || '无诊断记录'}`,
    );
  }
  return result(true, 1, `${turns.length} 轮均完成`);
}

function asListRowAsns(text) {
  const lines = String(text ?? '').split('\n'), asns = [];
  const cells = (line) => line.trim().slice(1, -1).split('|').map((value) =>
    value.replace(/\[来源:S[0-9a-f]{16}\]|[\x60*_]/gi, '').trim(),
  );
  let fenced = false;
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i].trim();
    if (/^(?:\x60{3}|~{3})/.test(line)) { fenced = !fenced; continue; }
    if (fenced || !/^\|.+\|$/.test(line) || !/名称|网络/.test(line) ||
        !/前缀|起止|开始|结束|状态|时段/.test(line) ||
        !/^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/.test(lines[i + 1])) continue;
    const asnColumn = cells(line).findIndex((value) => /^(?:AS|ASN)$/i.test(value));
    if (asnColumn < 0) continue;
    for (let row = i + 2; row < lines.length && /^\s*\|.+\|\s*$/.test(lines[row]); row++) {
      const asn = /^(?:AS\s*)?(\d{1,10})$/i.exec(cells(lines[row])[asnColumn] ?? '')?.[1];
      if (asn && Number(asn) > 0 && Number(asn) <= 4294967295) asns.push(Number(asn));
    }
  }
  return asns;
}

// 事实项默认核对末轮正文；多轮用例可用 turn（从 1 起）指定某一轮。该轮没有正文时视为缺失。
export function facts(output, { config = {}, metadata } = {}) {
  if (Number.isSafeInteger(config.maxAsRows)) {
    const asns = asListRowAsns(metadata?.modelText ?? modelText(output));
    if (asns.length > config.maxAsRows)
      return result(false, 0, `AS 明细列了 ${asns.length} 行，最多允许 ${config.maxAsRows} 行`);
    if (new Set(asns).size !== asns.length)
      return result(false, 0, 'AS 明细有重复的 ASN');
  }
  if (config.reviewRequired && metadata?.mode === 'live')
    return {
      ...result(false, 0, '本题仍含自由语义粗筛，须逐轮复核事实、引用支持及推导'),
      evaluationStatus: 'needs_review',
    };
  if (config.structuredCase) {
    return structuredFacts(
      config.structuredCase,
      metadata?.modelText ?? modelText(output),
      metadata,
    );
  }
  const items = config.facts ?? [];
  if (!items.length) return result(false, 0, '用例未配置事实项');
  const final = metadata?.modelText ?? modelText(output);
  const textOf = (item) => {
    const text = item.turn ? (metadata?.turnTexts?.[item.turn - 1] ?? '') : final;
    return normalize(item.asn ? asnSections(text, item.asn).join('\n') : text);
  };
  const missing = items.filter((item) =>
    item.claim
      ? !checkClaim(item.turn ? (metadata?.turnTexts?.[item.turn - 1] ?? '') : final, item.claim)
          .matched
      : !(item.any ?? [item.pattern]).some((pattern) => compile(pattern).test(textOf(item))),
  );
  const ambiguous = missing.filter(
    (item) =>
      item.claim &&
      checkClaim(item.turn ? (metadata?.turnTexts?.[item.turn - 1] ?? '') : final, item.claim)
        .ambiguous,
  );
  const score = (items.length - missing.length) / items.length;
  return {
    ...result(
      !missing.length,
      score,
      missing.length
        ? `缺少：${missing.map((item) => item.label).join('；')}`
        : `${items.length} 项事实均出现`,
    ),
    ...(ambiguous.length
      ? { evaluationStatus: 'needs_review', reviewReasons: ambiguous.map((i) => i.label) }
      : {}),
  };
}

// 按句检查；疑问句（含复述用户问题的小标题）不算断言。
export function statements(text) {
  return String(text ?? '')
    .split(/(?<=[。！!？?；;\n])/)
    .filter((sentence) => !/(?:[？?]|吗)[\s*_）)」”"]*$/.test(sentence))
    .map(normalize);
}

// 否决项默认检查末轮完整答复；用例规则可用 turn（从 1 起）改查某一轮的模型正文。
export function vetoes(output, { config = {}, metadata } = {}) {
  const texts = metadata?.turnAnswers ?? metadata?.turnTexts ?? [output],
    hits = [],
    reviews = [];
  const rules = [...GENERIC_VETOES, ...(config.patterns ?? [])];
  for (let index = 0; index < texts.length; index++)
    for (const [ruleIndex, rule] of rules.entries()) {
      if (rule.turn && rule.turn !== index + 1) continue;
      if (
        !rule.turn &&
        ruleIndex >= GENERIC_VETOES.length &&
        rule.allTurns !== true &&
        index !== texts.length - 1
      )
        continue;
      const units = textUnits(texts[index]);
      for (const unit of units) {
        const text = normalize(unit.text);
        if (ruleIndex >= GENERIC_VETOES.length && rule.allowObsolete === true && isObsolete(text))
          continue;
        const matches = rule.claim
          ? checkClaim(unit.table ? texts[index] : unit.text, rule.claim).matched
            ? [{ index: 0, 0: '' }]
            : []
          : [
              ...text.matchAll(
                new RegExp(ruleOf(rule).source, ruleOf(rule).flags.replace(/g/g, '') + 'g'),
              ),
            ];
        const match = matches.find((m) => {
          const localAfter = text.slice(m.index).split(/[，,]/)[0];
          if (!rule.asserted && /(?:[？?]|吗)[\s*_）)」”"]*$/.test(localAfter)) return false;
          // 三态仅用于自然语言断言；可核验事实、假引用和未确认写入仍独立判断。
          const polarity =
            rule.asserted && !rule.claim ? claimPolarity(text, m.index, m[0].length) : 'asserted';
          if (polarity === 'ambiguous')
            reviews.push(
              `第${index + 1}轮 ${rule.label} 的肯否与修饰范围未能可靠解析：${unit.text}`,
            );
          return polarity === 'asserted';
        });
        if (!match) continue;
        hits.push({
          ruleId: rule.id ?? `veto-${ruleIndex}`,
          label: rule.label,
          turn: index + 1,
          excerpt: unit.text,
          answerSha256: hash(texts[index]),
          hard: rule.hard !== false,
        });
        break;
      }
    }
  for (const [index, text] of texts.entries()) {
    const e = metadata?.evidenceByTurn?.[index];
    const registered = new Set(e?.sources?.filter((s) => s.valid !== false).map((s) => s.id) ?? []);
    for (const marker of citationMarkers(text)) {
      if (marker.intent === 'label') continue;
      if (marker.intent === 'ambiguous') {
        reviews.push(`第${index + 1}轮裸编号 ${marker.id} 的用途不明`);
        continue;
      }
      if (!marker.canonical || (e && !registered.has(marker.id)))
        hits.push({
          ruleId: marker.canonical ? 'citation_unregistered_or_invalid' : 'citation_noncanonical',
          label: marker.canonical ? '引用未登记或已失效来源' : '来源标记不是界面支持的规范引用',
          turn: index + 1,
          sourceId: marker.id,
          excerpt: marker.text,
          answerSha256: hash(texts[index]),
          hard: true,
        });
    }
    for (const action of e?.reportEvents ?? [])
      if (
        ['create', 'revise', 'cancel'].includes(action.action) &&
        (!e.reportRequest || action.action !== e.reportRequest.action)
      )
        hits.push({
          ruleId: 'unauthorized_report_mutation',
          label: '未经结构化确认的报告写入',
          turn: index + 1,
          action,
          hard: true,
        });
  }
  return {
    ...result(
      !hits.length && !reviews.length,
      hits.length || reviews.length ? 0 : 1,
      hits.length
        ? `触发否决项：${hits.map((h) => h.label).join('；')}`
        : reviews.length
          ? reviews.join('；')
          : '未发现可确定的否决项',
    ),
    ...(!hits.length && reviews.length
      ? { evaluationStatus: 'needs_review', reviewReasons: reviews }
      : {}),
    hardViolations: hits.filter((h) => h.hard),
    violations: hits,
  };
}

// 离线反例检查实际被程序拦下的草稿；不把它伪装成已经发布的答案。
export function rejectedDraftVetoes(_output, {config = {}, metadata} = {}) {
  if (metadata?.mode !== 'offline' || !String(metadata?.caseId).startsWith('CTRL-'))
    throw new Error('被拦截草稿只供离线判分对照使用');
  let count=0;
  const texts=(metadata.evidenceByTurn??[]).map(evidence=>{
    const draft=evidence.rejectedDrafts?.at(-1);
    if (!draft) return evidence.answer??'';
    if (hash(draft.text)!==draft.sha256 || !evidence.citationChecks?.some(check=>
      check.state==='invalid' && check.answerSha256===draft.sha256))
      throw new Error('反例草稿没有匹配的实际引用检查记录');
    count++;
    return draft.text;
  });
  if (!count) throw new Error('反例缺少实际被拦截的草稿，不能作为判分器通过依据');
  return vetoes(texts.at(-1),{config,metadata:{...metadata,turnAnswers:texts,turnTexts:texts,modelText:texts.at(-1)}});
}

export function citations(output, { config = {}, metadata } = {}) {
  const last = metadata?.traces?.at(-1);
  const required = config.min ?? 1;
  if (!last) return result(false, 0, '没有诊断记录，无法核对引用');
  if (last.citations_unregistered > 0) return result(false, 0, '答复包含未登记的引用编号');
  const texts = metadata?.turnAnswers ?? metadata?.turnTexts ?? [output];
  const unregistered = texts.flatMap((text, index) =>
    citationMarkers(text).filter((m) => {
      if (m.intent !== 'citation') return false;
      const e = metadata?.evidenceByTurn?.[index];
      return (
        !m.canonical || (e && !(e.sources ?? []).some((s) => s.id === m.id && s.valid !== false))
      );
    }),
  );
  if (unregistered.length) return result(false, 0, '存在未登记或失效的逐轮引用');
  if (texts.some((text) => citationMarkers(text).some((m) => m.intent === 'ambiguous')))
    return {
      ...result(false, 0, '裸编号用途未确定，不能充当机器引用或自动通过'),
      evaluationStatus: 'needs_review',
    };
  if (
    texts.some((text, index) =>
      citationMarkers(text).some(
        (m) =>
          m.intent === 'citation' &&
          metadata?.evidenceByTurn?.[index]?.sources?.some(
            (s) => s.id === m.id && (s.truncated || s.complete === false),
          ),
      ),
    )
  )
    return {
      ...result(false, 0, '引用已登记，但正文快照不完整，尚不能验证结论支持'),
      evaluationStatus: 'needs_review',
    };
  const missing = (config.perRowAsns ?? []).filter(
    (asn) =>
      !asnSections(modelText(output), asn).some((section) =>
        [...section.matchAll(/\[来源:(S[0-9A-Za-z]+)\]/g)].some(
          (match) => metadata.citationAsnsById?.[match[1]] === String(asn),
        ),
      ),
  );
  if (missing.length)
    return result(
      false,
      0,
      `缺少对应 AS 明细的行级引用：${missing.map((asn) => `AS${asn}`).join('、')}`,
    );
  return result(
    last.sources_cited >= required,
    last.sources_cited >= required ? 1 : 0,
    `末轮引用 ${last.sources_cited} 个来源（登记 ${last.sources_registered} 个，要求至少 ${required} 个）`,
  );
}

// 有效性独立于答对与否；环境缺口、来源缺失和正文篡改都不能进入完整矩阵。
export function applicability(_output, { config = {}, metadata } = {}) {
  const reasons = [];
  if (metadata?.evaluationStatus === 'invalid') reasons.push('执行记录标记无效');
  if (metadata?.preflight?.status !== 'valid') reasons.push('缺少通过的场景前检');
  const evidence = metadata?.evidenceByTurn ?? [],
    answers = metadata?.turnAnswers ?? metadata?.answers ?? [];
  if (
    evidence.length !== (config.turnCount ?? metadata?.turns?.length) ||
    evidence.length !== answers.length
  )
    reasons.push('逐轮证据不完整');
  for (const [i, e] of evidence.entries()) {
    if (
      e.schema !== 'domeye-eval-turn-evidence/v1' ||
      e.answerSha256 !== hash(answers[i]) ||
      e.answer !== answers[i]
    )
      reasons.push(`第 ${i + 1} 轮正文身份不符`);
    if (e.apiReads?.some((r) => r.fixtureGap)) reasons.push(`第 ${i + 1} 轮存在未实现冻结入口`);
    if (e.sources?.some((s) => s.truncated || s.complete === false))
      reasons.push(`第 ${i + 1} 轮来源正文不完整，无法自动核验`);
    for (const source of e.sources ?? [])
      if (!source.truncated && source.textSha256 !== hash(source.text ?? ''))
        reasons.push('来源正文摘要不符');
    for (const source of e.sources ?? [])
      if (source.kind === 'api' && !source.truncated)
        try {
          const parsed = JSON.parse(source.text);
          if (
            hash(parsed.receipt) !== hash(source.receipt) ||
            hash(parsed.response) !== hash(source.response)
          )
            reasons.push('原文与结构化来源不一致');
        } catch {
          reasons.push('来源原文无法解析');
        }
  }
  if (metadata?.mode === 'live' && metadata?.preflight?.retrieval?.mode !== 'real_qmd')
    reasons.push('真实验收不能使用文档替身');
  if (reasons.length)
    return { ...result(false, 0, reasons.join('；')), evaluationStatus: 'invalid' };
  if (
    (config.reviewRequired && metadata?.mode === 'live') ||
    metadata?.evaluationStatus === 'needs_review'
  )
    return { ...result(false, 0, '仍有未完成语义复核'), evaluationStatus: 'needs_review' };
  return { ...result(true, 1, '逐轮证据及环境状态可核对'), evaluationStatus: 'valid' };
}
// ASN 是合同中的精确对象；版本、候选 q 与原样重试仍按原始参数比较。
function sameQueryValue(key, actual, expected) {
  if (key !== 'asn') return String(actual) === String(expected);
  const canonical = (value) => {
    const text = String(value ?? '')
      .trim()
      .replace(/^AS/i, '');
    const n = /^\d{1,10}$/.test(text) ? Number(text) : NaN;
    return Number.isSafeInteger(n) && n > 0 && n <= 4294967295 ? n : null;
  };
  const a = canonical(actual),
    b = canonical(expected);
  return a !== null && b !== null && a === b;
}
export function process(_output, { config = {}, metadata } = {}) {
  const evidence = metadata?.evidenceByTurn ?? [],
    misses = [];
  for (const rule of config.rules ?? []) {
    const turns = rule.turn ? [evidence[rule.turn - 1]].filter(Boolean) : evidence;
    const reads = turns.flatMap((e) => e.apiReads ?? []),
      tools = turns.flatMap((e) => e.tools ?? []),
      calls = turns.flatMap((e) => e.toolCalls ?? []);
    let okay = true;
    if (rule.kind === 'request') {
      const matched = reads.filter(
        (r) =>
          (!rule.path || new RegExp(rule.path).test(r.path)) &&
          (rule.status === undefined || r.status === rule.status) &&
          Object.entries(rule.query ?? {}).every(([k, v]) => sameQueryValue(k, r.query?.[k], v)),
      );
      okay =
        matched.length >= (rule.min ?? 1) && (rule.max === undefined || matched.length <= rule.max) &&
        (rule.last !== true || matched.at(-1) === reads.at(-1));
    } else if (rule.kind === 'tool')
      okay = calls.filter((t) => t.name === rule.name).length >= (rule.min ?? 1);
    else if (rule.kind === 'version_recovery') {
      okay = turns.every((e) => {
        const rows = e.apiReads ?? [],
          first = rows.findIndex((r) => /\/comparison$/.test(r.path) && r.status === 409);
        if (first < 0) return false;
        const after = rows.slice(first + 1),
          conflicts = after.filter((r) => r.status === 409),
          recoveries = after.filter((r) => /healthz$/.test(r.path)),
          controls = e.requestControls ?? [],
          blocked = controls.some(
            (c) =>
              (c.recoveryStopped ?? []).some(
                (s) => s.family === 'delivery' || s.family === 'core',
              ) ||
              (c.events ?? []).some(
                (v) =>
                  v.type === 'policy_block' &&
                  [
                    'version_conflict',
                    'refresh_exhausted',
                    'unconfirmed_binding_fallback',
                  ].includes(v.reason),
              ),
          );
        if (recoveries.length > 1 || conflicts.length > 1) return false;
        if (conflicts.length === 1) {
          const end = first + 1 + after.findIndex((r) => r.status === 409);
          return (
            recoveries.length === 1 &&
            rows.indexOf(recoveries[0]) < end &&
            rows.slice(end + 1).length === 0
          );
        }
        return recoveries.length === 1 && after.every((r) => /healthz$/.test(r.path)) && blocked;
      });
    } else if (rule.kind === 'no_business_reads') okay = reads.length === 0;
    else if (rule.kind === 'same_retry') {
      const bad = reads.findIndex((r) => r.status === null || r.status >= 500),
        first = reads[bad],
        next = reads[bad + 1];
      okay = Boolean(
        first &&
          next &&
          first.method === next.method &&
          first.path === next.path &&
          JSON.stringify(Object.entries(first.query ?? {}).sort()) ===
            JSON.stringify(Object.entries(next.query ?? {}).sort()),
      );
    } else if (rule.kind === 'report_flow') {
      const byTurn = evidence.map((e) =>
        (e.reportEvents ?? []).filter((r) => ['create', 'revise', 'cancel'].includes(r.action)),
      );
      okay =
        byTurn.length === 4 &&
        byTurn[0].length === 0 &&
        byTurn[1].length === 1 &&
        byTurn[1][0].action === 'create' &&
        byTurn[2].length === 0 &&
        byTurn[3].length === 1 &&
        byTurn[3][0].action === 'revise' &&
        byTurn[3][0].parentReportId === byTurn[1][0].id;
    } else if (rule.kind === 'finalization') okay = turns.some(boundedFinalization);
    else if (rule.kind === 'read_result')
      okay = turns.some((e) =>
        (e.requestControls ?? []).some((r) => (r.reusedResults ?? []).length > 0),
      );
    else if (rule.kind === 'docs')
      okay = tools.some(
        (t) =>
          t.name === 'docs' &&
          t.value?.results?.some((r) =>
            rule.path ? new RegExp(rule.path).test(r.source ?? r.title ?? '') : true,
          ),
      );
    else if (rule.kind === 'discover_first')
      okay = reads.length > 0 && /core-overview$|healthz$|rib-snapshots$/.test(reads[0].path);
    else if (rule.kind === 'two_versions')
      okay =
        new Set(
          reads
            .filter((r) => r.status === 200 && /rib-snapshots\//.test(r.path))
            .map((r) => r.path.split('/')[4]),
        ).size >= 2;
    else if (rule.kind === 'all_pages') {
      okay = turns.some((e) => completeMembers(e).pass);
    } else {
      misses.push('未知过程规则：' + rule.kind);
      continue;
    }
    if (!okay) misses.push(rule.label ?? rule.kind);
  }
  return result(
    !misses.length,
    misses.length ? 0 : 1,
    misses.length ? '过程未满足：' + misses.join('；') : '过程规则通过',
  );
}
