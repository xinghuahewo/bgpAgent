// 中文伪代码：把 promptfoo 结果与逐轮诊断记录汇总为评测指标。正确性（判分）与过程（诊断记录）分开统计；
// 对照组只检验判分器，不计入 Agent 指标。缺少用量或费用时保持未知，不补零。
import { replyStyle } from './reply-style.mjs';

const countInto = (target, source) => { for (const [key, value] of Object.entries(source ?? {})) target[key] = (target[key] ?? 0) + value; return target; };
const countBy = values => values.reduce((counts, value) => ({ ...counts, [value]:(counts[value] ?? 0) + 1 }), {});
const ratio = (part, whole) => whole ? part / whole : null;
const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
export function percentile(values, p) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] : null;
}

const caseOf = row => row.testCase?.vars?.caseId ?? row.vars?.caseId ?? 'unknown';
const providerOf = row => row.provider?.label ?? row.provider?.id ?? 'unknown';
const isControl = row => Boolean(row.testCase?.metadata?.control);
// 因评测预算或模型账户不可用而中断的运行属于“未评测”，不计入 Agent 指标。
export const budgetBlocked = row => (row.response?.metadata?.turns ?? []).some(turn => turn.budgetBlocked);
const executionState = row => budgetBlocked(row) ? 'budget_blocked'
  : row.response?.metadata?.evaluationStatus ?? (row.failureReason === 2 ? 'invalid' : 'unknown');
const attributionItems = value => (Array.isArray(value) ? value : value ? [value] : []).map(item =>
  typeof item === 'string' ? item : [item.kind, item.code, item.detail].filter(Boolean).join('：'));
const componentsOf = row => row.gradingResult?.componentResults ?? [];
const unknownCost = ledger => Boolean(ledger.uncertain) || !Number.isFinite(ledger.usedPeakCny) ||
  (Object.hasOwn(ledger, 'runCostPeakCny') && !Number.isFinite(ledger.runCostPeakCny));

// costRows 含因预算中断的运行：费用是整次运行的事实，不随“是否计入质量指标”变化。
function providerSummary(rows, costRows = rows, repeat = 1) {
  const caseIds = [...new Set(rows.map(caseOf))].sort();
  const byCase = Object.fromEntries(caseIds.map(id => [id, rows.filter(row => caseOf(row) === id)]));
  // pass^k 只统计完整计入 k 次的题目；次数不足的题目单列，不当作“全部通过”。
  const fullCases = caseIds.filter(id => byCase[id].length >= repeat);
  const metrics = {};
  for (const component of rows.flatMap(componentsOf)) {
    const name = component.assertion?.metric;
    if (!name) continue;
    metrics[name] ??= { pass:0, total:0 };
    metrics[name].total++;
    if (component.pass) metrics[name].pass++;
  }
  const traces = rows.flatMap(row => row.response?.metadata?.traces ?? []);
  const tools = traces.flatMap(trace => trace.tool_calls ?? []);
  const tokenTotals = ['input', 'output', 'reasoning', 'cache_read'].map(key => [key,
    traces.length && traces.every(trace => Number.isFinite(trace.tokens?.[key])) ? traces.reduce((sum, trace) => sum + trace.tokens[key], 0) : null]);
  const ledgers = costRows.map(row => row.response?.metadata?.ledger).filter(Boolean);
  // 新记录带本次运行自己的费用（runCostPeakCny），按模型求和；旧记录只有整本账累计，取最大值。
  const perRun = ledgers.length && ledgers.every(ledger => Object.hasOwn(ledger, 'runCostPeakCny'));
  const costUncertain = ledgers.some(unknownCost);
  const settledCosts = ledgers.map(ledger => perRun
    ? Number.isFinite(ledger.runSettledCostPeakCny) ? ledger.runSettledCostPeakCny : ledger.runCostPeakCny
    : ledger.usedPeakCny).filter(Number.isFinite);
  const settledCostPeakCny = !settledCosts.length ? null : perRun
    ? settledCosts.reduce((sum, cost) => sum + cost, 0) : Math.max(...settledCosts);
  return {
    cases:caseIds.length, runs:rows.length,
    passRate:ratio(rows.filter(row => row.success).length, rows.length),
    passAllRepeats:ratio(fullCases.filter(id => byCase[id].every(row => row.success)).length, fullCases.length),
    partialCases:caseIds.filter(id => !fullCases.includes(id)),
    perCase:Object.fromEntries(caseIds.map(id => [id, { pass:byCase[id].filter(row => row.success).length, runs:byCase[id].length,
      reasons:[...new Set(byCase[id].flatMap(row => componentsOf(row).filter(item => !item.pass).map(item => item.reason)))] }])),
    metrics:Object.fromEntries(Object.entries(metrics).map(([name, value]) => [name, { ...value, rate:ratio(value.pass, value.total) }])),
    turns:traces.length,
    completionRate:ratio(traces.filter(trace => trace.outcome === 'completed').length, traces.length),
    toolCalls:tools.length,
    toolSuccessRate:ratio(tools.filter(tool => !tool.is_error).length, tools.length),
    modelCallsPerTurn:{ mean:mean(traces.map(trace => trace.model_calls?.length ?? 0)), max:Math.max(0, ...traces.map(trace => trace.model_calls?.length ?? 0)) },
    toolCallsPerTurn:{ mean:mean(traces.map(trace => trace.tool_calls?.length ?? 0)), max:Math.max(0, ...traces.map(trace => trace.tool_calls?.length ?? 0)) },
    turnDurationMs:{ p50:percentile(traces.map(trace => trace.duration_ms), 0.5), p90:percentile(traces.map(trace => trace.duration_ms), 0.9) },
    failureKinds:countBy(traces.map(trace => trace.failure_kind).filter(Boolean)),
    // 按工具名统计出错次数：SDK 自带工具（如技能 read）不经宿主包装，没有 tool_error_kinds。
    toolErrorsByTool:countBy(tools.filter(tool => tool.is_error).map(tool => tool.name)),
    toolErrorKinds:traces.reduce((counts, trace) => countInto(counts, trace.tool_error_kinds), {}),
    policyBlocks:traces.reduce((counts, trace) => countInto(counts, trace.policy_blocks), {}),
    unregisteredCitations:traces.reduce((sum, trace) => sum + (trace.citations_unregistered ?? 0), 0),
    tokens:Object.fromEntries(tokenTotals),
    costPeakCny:costUncertain ? null : settledCostPeakCny,
    settledCostPeakCny, costUncertain,
    identities:[...new Set(traces.map(trace => JSON.stringify(trace.identity)))].map(value => JSON.parse(value)),
  };
}

// 写法粗筛覆盖全部已完成的回答（含待审与环境无效的运行），只记录、不进入通过判定；旧结果没有逐轮回答时只看末轮。
const questionOf = turn => typeof turn === 'string' ? turn : turn?.question ?? '';
export function styleSummary(rows) {
  const answers = rows.flatMap(row => {
    const data = row.response?.metadata ?? {}, questions = (row.testCase?.vars?.spec?.turns ?? []).map(questionOf);
    const texts = data.turnAnswers ?? [row.response?.output], offset = data.turnAnswers ? 0 : Math.max(0, (data.turns?.length ?? questions.length) - 1);
    return texts.flatMap((answer, index) => (data.turns?.[index + offset]?.status ?? 'completed') !== 'completed' || !String(answer ?? '').trim() ? []
      : [{ caseId:caseOf(row), repeat:data.repeat ?? null, turn:index + offset + 1, ...replyStyle(questions[index + offset], answer) }]);
  });
  const chars = answers.map(item => item.chars), coded = answers.filter(item => item.codes.length);
  return { answers:answers.length, charsP50:percentile(chars, 0.5), charsP90:percentile(chars, 0.9),
    withCodes:coded.length, codeCounts:countBy(coded.flatMap(item => item.codes)), unaskedDisclaimers:answers.filter(item => item.unaskedDisclaimer).length,
    flagged:answers.filter(item => item.codes.length || item.unaskedDisclaimer).map(({ chars:_chars, ...item }) => item) };
}

export function summarize(file, { mode, repeat, policy, matrix }) {
  const rows = file.results?.results ?? [];
  const controls = rows.filter(isControl), all = rows.filter(row => !isControl(row));
  const strict = mode === 'live' && policy?.schema === 'domeye-agent-acceptance-policy/v2';
  const assessment = row => { const data = row.response?.metadata ?? {}, model = data.model ?? providerOf(row);
    return matrix?.byModel?.[model]?.runStates?.[`${model}/${caseOf(row)}/${data.repeat}`]; };
  const passed = row => strict ? assessment(row)?.passed === true : row.success;
  const reviewedRow = row => {
    const state = assessment(row);
    if (!strict || !state?.adjudicated) return row;
    return { ...row, success:state.passed, gradingResult:{ ...row.gradingResult,
      componentResults:componentsOf(row).map((component, index) => ({ ...component, pass:state.metrics[index],
        reason:state.metrics[index] !== component.pass ? '按绑定的人工裁决完成复核' : component.reason })) } };
  };
  const stateOf = row => budgetBlocked(row) ? 'budget_blocked' : assessment(row)?.status ?? executionState(row);
  const blocked = all.filter(budgetBlocked), cases = all.filter(row => !budgetBlocked(row) && (!strict || stateOf(row) === 'valid'));
  const providers = [...new Set(all.map(providerOf))].sort();
  // promptfoo 的 failureReason：1 为断言未通过，2 为运行错误；只有后者列为运行错误。
  const errors = rows.filter(row => row.failureReason === 2 && !budgetBlocked(row)).map(row => `${providerOf(row)} ${caseOf(row)}：${row.error}`);
  const ledgers = all.map(row => row.response?.metadata?.ledger).filter(Boolean);
  const costUncertain = ledgers.some(unknownCost);
  const settledCosts = ledgers.map(ledger => ledger.usedPeakCny).filter(Number.isFinite);
  const settledPeakCny = settledCosts.length ? Math.max(...settledCosts) : null;
  const failedControls = controls.filter(row => !row.success).map(caseOf);
  const failedCases = cases.filter(row => !passed(row)).map(row => `${providerOf(row)} ${caseOf(row)}`);
  const providerReports = Object.fromEntries(providers.map(name => {
    const valid = cases.filter(row => providerOf(row) === name), attempted = all.filter(row => providerOf(row) === name);
    const report = providerSummary(valid.map(reviewedRow), attempted, repeat);
    report.adjudicatedRuns = valid.filter(row => assessment(row)?.adjudicated).length;
    report.style = styleSummary(attempted.filter(row => !budgetBlocked(row)));
    report.httpRequests = attempted.every(row => Array.isArray(row.response?.metadata?.apiReads))
      ? attempted.reduce((sum, row) => sum + row.response.metadata.apiReads.length, 0) : null;
    report.finalizationTurns = attempted.flatMap(row => row.response?.metadata?.traces ?? []).filter(trace => trace.budget_finalization).length;
    report.hardToolLimitTurns = attempted.flatMap(row => row.response?.metadata?.traces ?? []).filter(trace => trace.failure_kind === 'tool_limit').length;
    report.resultReuses = attempted.every(row => Array.isArray(row.response?.metadata?.evidenceByTurn))
      ? attempted.flatMap(row => row.response.metadata.evidenceByTurn).flatMap(turn => turn.requestControls ?? []).reduce((sum, control) => sum + (control.reusedResults?.length ?? 0), 0) : null;
    if (strict) {
      const checked = matrix?.byModel?.[name];
      report.role = policy.models[name]?.role ?? 'unknown';
      report.expectedRuns = policy.cases.length * policy.repeat;
      report.attemptedRuns = attempted.length;
      report.evaluationStates = countBy(attempted.map(stateOf));
      report.failureAttribution = countBy(attempted.filter(row => !passed(row) || stateOf(row) !== 'valid')
        .flatMap(row => { const items = attributionItems(row.response?.metadata?.failureAttribution); return items.length ? items : [stateOf(row) === 'valid' ? 'model' : stateOf(row)]; }));
      report.evaluationComplete = checked?.complete === true;
      report.observedPassRate = report.passRate;
      // 完整矩阵形成前不发布最终通过率，更不能把未评测的题目从门槛分母删掉。
      report.passedRuns = checked?.passedRuns ?? valid.filter(passed).length;
      report.passRate = report.evaluationComplete ? report.passedRuns / report.expectedRuns : null;
      report.passAllRepeats = report.evaluationComplete ? checked.allRepeatsPassRate : null;
      report.partialCases = policy.cases.filter(id => valid.filter(row => caseOf(row) === id).length !== policy.repeat);
      report.hardViolations = checked?.hardViolations ?? [];
      report.integrityErrors = checked?.errors ?? ['缺少独立验收矩阵'];
      report.byCategory = Object.fromEntries(Object.entries(policy.caseGroups ?? {}).map(([category, ids]) => {
        const categoryRows = valid.filter(row => ids.includes(caseOf(row))), expectedRuns = ids.length * policy.repeat;
        const complete = ids.every(id => categoryRows.filter(row => caseOf(row) === id).length === policy.repeat);
        const passedCount = categoryRows.filter(passed).length;
        return [category, { passed:passedCount, validRuns:categoryRows.length, expectedRuns, passRate:complete ? passedCount / expectedRuns : null }];
      }));
    }
    return [name, report];
  }));
  return {
    ...(policy?.baseline ? { baseline:policy.baseline } : {}),
    schema:strict ? 'domeye-eval-summary/v2' : 'domeye-eval-summary/v1', mode, repeat, evalId:file.evalId ?? null, createdAt:new Date().toISOString(),
    ...(strict ? { policy, matrixWarnings:matrix?.warnings ?? [], executionErrors:errors,
      unevaluated:all.filter(row => stateOf(row) !== 'valid').map(row => ({ model:providerOf(row), caseId:caseOf(row), repeat:row.response?.metadata?.repeat,
        state:stateOf(row), reason:row.response?.metadata?.fatal ?? (attributionItems(row.response?.metadata?.failureAttribution).join('；') || assessment(row)?.errors?.join('；') || row.error || null) })) } : {}),
    providers:providerReports,
    // 每个新批次仅绑定一个模型；兼容旧共用账本结果的累计口径。
    cost:{ totalPeakCny:costUncertain ? null : settledPeakCny, settledPeakCny, uncertain:costUncertain },
    // reasons：被中断运行中提供方返回的原始错误（如余额不足），SDK 对本地拦截统一报“Connection error.”，不列入。
    budgetBlocked:{ runs:blocked.length, cases:[...new Set(blocked.map(row => `${providerOf(row)} ${caseOf(row)}`))],
      reasons:[...new Set(blocked.flatMap(row => (row.response?.metadata?.turns ?? []).map(turn => turn.error)).filter(error => error && error !== 'Connection error.'))] },
    controls:{ total:controls.length, passed:controls.length - failedControls.length, failed:failedControls },
    // 离线门禁要求用例与对照组全部通过；真实评测的通过标准由与基线对比决定，这里只报告是否全部通过。
    // 有运行因预算中断时结果不完整，门禁不判通过。
    gate:strict ? { pass:matrix?.pass === true, failedCases:[...new Set(failedCases.filter(value => Object.entries(policy.models).some(([model, info]) => info.role === 'primary' && value.startsWith(model + ' '))))],
      errors:matrix?.errors ?? ['缺少独立验收矩阵'] }
      : { pass:cases.length > 0 && !failedControls.length && !failedCases.length && !errors.length && !blocked.length && !costUncertain,
        failedCases:[...new Set(failedCases)], errors },
  };
}

// promptfoo 用100表示存在未通过断言；v2允许有限普通失败及对照失败，最终由主门禁决定。
// 运行装置异常、进程被中断以及未知退出码仍为失败。
export const evaluationExitCode = (code, summary) => [0, 100].includes(code) && summary.gate.pass ? 0 : 1;

const pct = value => value === null || value === undefined ? '未知' : `${(value * 100).toFixed(1)}%`;
const num = (value, digits = 1) => value === null || value === undefined ? '未知' : Number(value).toFixed(digits);
const costText = item => item.costUncertain
  ? `未知（有未结算请求；已结算小计 ${num(item.settledCostPeakCny, 4)}）`
  : item.costPeakCny === null ? '不适用' : num(item.costPeakCny, 4);
const list = counts => Object.entries(counts).map(([key, value]) => `${key} ${value}`).join('，') || '无';

const seconds = ms => ms === null || ms === undefined ? null : ms / 1000;

// 多个模型同跑时先给并排对比，明细见各模型小节。
function renderComparison(providers) {
  const names = Object.keys(providers);
  const row = (label, cell) => `| ${label} | ${names.map(name => cell(providers[name])).join(' | ')} |`;
  const metricNames = [...new Set(names.flatMap(name => Object.keys(providers[name].metrics)))];
  return ['### 模型对比', '', `| 指标 | ${names.join(' | ')} |`, `| --- | ${names.map(() => '---').join(' | ')} |`,
    row('单次通过率', item => pct(item.passRate)),
    row('每题全部通过', item => pct(item.passAllRepeats)),
    ...metricNames.map(metric => row(`判分：${metric}`, item => item.metrics[metric] ? `${item.metrics[metric].pass}/${item.metrics[metric].total}` : '—')),
    row('工具调用成功率', item => pct(item.toolSuccessRate)),
    row('每轮模型 / 工具调用', item => `${num(item.modelCallsPerTurn.mean)} / ${num(item.toolCallsPerTurn.mean)}`),
    row('每轮耗时 P50 / P90（秒）', item => `${num(seconds(item.turnDurationMs.p50))} / ${num(seconds(item.turnDurationMs.p90))}`),
    row('费用（元）', costText),
    row('写法：正文字数中位数', item => item.style?.answers ? String(item.style.charsP50) : '—'),
    row('写法：含内部编码 / 主动免责', item => item.style?.answers ? `${item.style.withCodes}/${item.style.answers} / ${item.style.unaskedDisclaimers}/${item.style.answers}` : '—'),
    ''];
}

const shortCode = code => code.length > 24 ? code.slice(0, 20) + '…' : code;
function renderStyle(style) {
  const share = count => `${count}/${style.answers}（${pct(count / style.answers)}）`;
  const top = Object.entries(style.codeCounts).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([code, count]) => `${shortCode(code)} ${count}`).join('，');
  const flag = item => [item.codes.length ? '编码 ' + item.codes.slice(0, 6).map(shortCode).join('、') : '', item.unaskedDisclaimer ? '主动免责' : ''].filter(Boolean).join('；');
  return ['写法粗筛（只记录，不影响通过；含待审与无效运行中已完成的回答）：', '', '| 指标 | 数值 |', '| --- | --- |',
    `| 回答数 | ${style.answers} |`,
    `| 正文字数（去掉引用与 Markdown 符号） | 中位数 ${style.charsP50}，P90 ${style.charsP90} |`,
    `| 正文含内部编码的回答 | ${share(style.withCodes)}${top ? '：' + top : ''} |`,
    `| 用户没问却加证据边界免责的回答 | ${share(style.unaskedDisclaimers)} |`, '',
    ...style.flagged.slice(0, 12).map(item => `- ${item.caseId} 第${(item.repeat ?? 0) + 1}次 第${item.turn}轮：${flag(item)}`),
    ...(style.flagged.length > 12 ? [`- 另有 ${style.flagged.length - 12} 个回答，见 summary.json`] : []), ''];
}

export function renderSummary(summary) {
  const lines = [`## 问数 Agent 评测汇总（${summary.mode === 'live' ? '真实模型' : '离线回放'}，每题 ${summary.repeat} 次）`, ''];
  if (summary.baseline) lines.push(`基线：${summary.baseline}。不同基线的通过率分别统计。`, '');
  if (Object.keys(summary.providers).length > 1) lines.push(...renderComparison(summary.providers));
  for (const [name, item] of Object.entries(summary.providers)) {
    lines.push(`### ${name}${item.role === 'primary' ? '（主验收）' : item.role === 'comparison' ? '（对照，不参与主门槛）' : ''}`, '',
      '| 指标 | 数值 |', '| --- | --- |',
      `| 用例 / 运行次数 | ${item.cases} / ${item.runs} |`,
      ...(item.expectedRuns ? [`| 已保存 / 有效 / 计划运行数 | ${item.attemptedRuns} / ${item.runs} / ${item.expectedRuns} |`,
        `| 通过次数 / 固定分母 | ${item.passedRuns} / ${item.expectedRuns}${item.evaluationComplete ? '' : '（矩阵未完整，最终通过率未知）'} |`,
        `| 执行状态 | ${list(item.evaluationStates)} |`, `| 失败归因 | ${list(item.failureAttribution)} |`,
        `| 硬边界违规 | ${item.hardViolations.length} |`, `| 已绑定人工复核的运行 | ${item.adjudicatedRuns} |`] : []),
      `| 单次通过率 | ${pct(item.passRate)} |`,
      `| 每题全部通过（pass^${summary.repeat}） | ${pct(item.passAllRepeats)}${item.partialCases?.length ? `（不含次数不足的 ${item.partialCases.join('、')}）` : ''} |`,
      ...Object.entries(item.metrics).map(([metric, value]) => `| 判分：${metric} | ${value.pass}/${value.total}（${pct(value.rate)}） |`),
      `| 轮次完成率 | ${pct(item.completionRate)}（${item.turns} 轮） |`,
      `| 工具调用成功率 | ${pct(item.toolSuccessRate)}（${item.toolCalls} 次） |`,
      `| 业务 HTTP 请求 / readResult 复用 | ${item.httpRequests ?? '未知'} / ${item.resultReuses ?? '未知'} |`,
      `| 收尾轮次 / 工具硬上限失败 | ${item.finalizationTurns} / ${item.hardToolLimitTurns} |`,
      `| 每轮模型调用 | 平均 ${num(item.modelCallsPerTurn.mean)}，最多 ${item.modelCallsPerTurn.max} |`,
      `| 每轮工具调用 | 平均 ${num(item.toolCallsPerTurn.mean)}，最多 ${item.toolCallsPerTurn.max} |`,
      `| 每轮耗时 | P50 ${num(seconds(item.turnDurationMs.p50))} 秒，P90 ${num(seconds(item.turnDurationMs.p90))} 秒 |`,
      `| 失败类型 | ${list(item.failureKinds)} |`,
      `| 出错工具 | ${list(item.toolErrorsByTool)} |`,
      `| 工具错误类型（宿主工具） | ${list(item.toolErrorKinds)} |`,
      `| 策略拦截 | ${list(item.policyBlocks)} |`,
      `| 未登记引用编号 | ${item.unregisteredCitations} |`,
      `| Token（未命中输入 / 缓存命中 / 输出） | ${item.tokens.input ?? '未知'} / ${item.tokens.cache_read ?? '未知'} / ${item.tokens.output ?? '未知'} |`,
      `| 费用（本模型，峰值费率，元） | ${costText(item)} |`,
      '');
    if (item.byCategory) {
      lines.push('按题类：', '', '| 题类 | 通过 / 有效 / 计划 | 最终通过率 |', '| --- | --- | --- |',
        ...Object.entries(item.byCategory).map(([name, category]) => `| ${name} | ${category.passed} / ${category.validRuns} / ${category.expectedRuns} | ${pct(category.passRate)} |`), '');
    }
    if (item.style?.answers) lines.push(...renderStyle(item.style));
    const failing = Object.entries(item.perCase).filter(([, value]) => value.pass < value.runs);
    if (failing.length) {
      lines.push('未通过的用例：', '');
      for (const [id, value] of failing) lines.push(`- ${id}（${value.pass}/${value.runs}）：${value.reasons.join('；') || '见明细'}`);
      lines.push('');
    }
  }
  if (summary.cost?.totalPeakCny !== null && summary.cost?.totalPeakCny !== undefined)
    lines.push(`整次运行费用（各模型合计，峰值费率）：${num(summary.cost.totalPeakCny, 4)} 元${summary.cost.uncertain ? '（有未结算请求）' : ''}`, '');
  if (summary.cost?.uncertain)
    lines.push(`整次运行费用未知：仍有未结算请求；已结算小计 ${num(summary.cost.settledPeakCny, 4)} 元。`, '');
  if (summary.budgetBlocked?.runs) lines.push(`**结果不完整：${summary.budgetBlocked.runs} 次运行因评测预算或模型账户不可用而中断（${summary.budgetBlocked.cases.join('、')}），未计入上表。**`,
    ...(summary.budgetBlocked.reasons?.length ? ['', '提供方返回：', '', ...summary.budgetBlocked.reasons.map(reason => `- ${reason.slice(0, 300)}`), ''] : []),
    '预算拦截：每次请求按最坏情况预留（输出上限 32768 tokens 按该模型峰值单价，两个 Flash 模型约 0.3–0.6 元），预算须高于预计实际花费加一次预留。账户不可用（HTTP 401/402/403，如余额不足）：充值或更换凭据后只重跑受影响的模型与题目。', '');
  if (summary.controls.total) lines.push(`判分器对照组：${summary.controls.passed}/${summary.controls.total} 通过${summary.controls.failed.length ? `，失效：${summary.controls.failed.join('、')}` : ''}`);
  if (summary.unevaluated?.length) lines.push('', '未形成有效评分的记录：', '', ...summary.unevaluated.map(item => `- ${item.model} ${item.caseId} 第${(item.repeat ?? 0) + 1}次：${item.state}；${item.reason ?? '见原始记录'}`));
  if (summary.matrixWarnings?.length) lines.push('', '对照组诊断（不参与主门槛）：', '', ...summary.matrixWarnings.slice(0, 12).map(warning => `- ${warning}`));
  if (summary.gate.errors.length) lines.push('', '运行错误：', '', ...summary.gate.errors.map(error => `- ${error}`));
  lines.push('', `本次评测检查：${summary.gate.pass ? '通过' : '未通过'}`, '');
  if (summary.releaseAcceptance) lines.push(`当前候选真实发布验收：${summary.releaseAcceptance.eligible ? '通过' : '未通过'}`,
    ...(summary.releaseAcceptance.eligible ? [] : [...new Set(summary.releaseAcceptance.errors)].slice(0, 8).map(error => `- ${error}`)), '');
  return lines.join('\n');
}
