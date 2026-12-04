// 只解释已完成文件接口给出的查询覆盖，不从交付首尾、记录数量或模型筛选的结果推断覆盖。
const stamp = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return NaN;
  const local = Date.parse(value.slice(0, 19) + 'Z');
  if (!Number.isFinite(local) || new Date(local).toISOString().slice(0, 19) !== value.slice(0, 19)) return NaN;
  return Date.parse(value);
};
const interval = value => {
  const start = stamp(value?.start), end = stamp(value?.end_exclusive);
  return Number.isFinite(start) && Number.isFinite(end) && start < end ? [start, end] : null;
};
const duration = milliseconds => {
  if (!milliseconds) return '0秒';
  return [[3600000, '小时'], [60000, '分钟'], [1000, '秒'], [1, '毫秒']].map(([unit, name]) => {
    const amount = Math.floor(milliseconds / unit); milliseconds %= unit;
    return amount ? `${amount}${name}` : '';
  }).join('');
};

export function coverageSummary(source) {
  if (source.kind !== 'api' || source.truncated) return undefined;
  try {
    const {receipt, response} = JSON.parse(source.text);
    const body = response?.body, meta = body?.metadata, coverage = meta?.query_coverage;
    if (receipt?.status !== 200 || receipt.request?.method !== 'GET' || response?.status !== 200 || body?.state !== 'available'
      || meta?.interpretation_version !== 'completed-file-results/v2' || !['complete', 'partial', 'none'].includes(coverage?.state)
      || !Array.isArray(coverage.intervals) || typeof meta.data_profile?.timezone !== 'string') return undefined;
    const request = interval(body.query);
    if (!request) return undefined;
    const parsed = coverage.intervals.map(interval);
    if (parsed.some(value => !value)) return undefined;
    const [start, end] = request, covered = [];
    // 与数据层相同：裁剪后合并重叠及相邻区间，保留中间缺口。
    for (const [left, right] of parsed.map(([a, b]) => [Math.max(a, start), Math.min(b, end)]).sort((a, b) => a[0] - b[0])) {
      if (left >= right) continue;
      const previous = covered.at(-1);
      if (previous && left <= previous[1]) previous[1] = Math.max(previous[1], right);
      else covered.push([left, right]);
    }
    const actualState = !covered.length ? 'none' : covered.length === 1 && covered[0][0] === start && covered[0][1] === end ? 'complete' : 'partial';
    if (coverage.state !== actualState) return undefined;
    const uncovered = []; let cursor = start;
    for (const [left, right] of covered) { if (cursor < left) uncovered.push([cursor, left]); cursor = right; }
    if (cursor < end) uncovered.push([cursor, end]);
    const timeZone = meta.data_profile.timezone;
    const format = new Intl.DateTimeFormat('en-GB', {timeZone, year:'numeric', month:'2-digit', day:'2-digit',
      hour:'2-digit', minute:'2-digit', second:'2-digit', fractionalSecondDigits:3, hourCycle:'h23', timeZoneName:'longOffset'});
    const moment = milliseconds => {
      const p = Object.fromEntries(format.formatToParts(milliseconds).map(part => [part.type, part.value]));
      return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}${p.fractionalSecond === '000' ? '' : '.' + p.fractionalSecond} ${p.timeZoneName.replace('GMT', 'UTC')}`;
    };
    const project = ([a, b]) => ({start:moment(a), endExclusive:moment(b), durationMilliseconds:b-a, durationText:duration(b-a)});
    const total = values => values.reduce((sum, [a, b]) => sum + b - a, 0);
    const result = {timeZone, requested:project(request), covered:covered.map(project), uncovered:uncovered.map(project),
      coveredDuration:duration(total(covered)), uncoveredDuration:duration(total(uncovered))};
    const describe = values => values.map(v => `${v.start} 至 ${v.endExclusive}（${v.durationText}）`).join('；') || '无';
    result.statement = `请求范围：${describe([result.requested])}。已覆盖：${describe(result.covered)}，合计${result.coveredDuration}。未覆盖：${describe(result.uncovered)}，合计${result.uncoveredDuration}。区间均包含起点、不含终点。这是查询的已完成文件覆盖，不代表指标有值、零事件或网络影响。`;
    return result;
  } catch { return undefined; } // 非本接口规范、缺失或矛盾信息不生成时间结论，原响应照常保留。
}
