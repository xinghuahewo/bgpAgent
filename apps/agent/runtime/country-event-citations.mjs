// 国家事件有自己的最后观察时点。整批数据的覆盖时间不能延长这条事件的状态。
const instant = value => typeof value === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(value)
  ? Date.parse(value) : NaN;

function readObservation(source) {
  if (source.kind !== 'api' || source.valid === false || source.complete === false || source.truncated)
    return null;
  try {
    const {receipt, response} = JSON.parse(source.text);
    if (receipt?.status !== 200 || response?.status !== 200 ||
        receipt.request?.path !== '/api/v1/core-overview/record') return null;
    const {state, version, metadata, item} = response.body;
    const {lifecycle, country_incident: incident} = item ?? {};
    if (state !== 'available' || !version || receipt.request.query?.version !== version ||
        receipt.request.query?.ref !== item?.reference || item?.kind !== 'country_outage' ||
        metadata?.interpretation_version !== 'completed-file-results/v2' ||
        lifecycle?.state !== 'ongoing' || lifecycle.basis !== 'country_incident' ||
        incident?.schema_version !== 'country-outage-incident/v2' || incident.duration_state !== 'lower_bound')
      return null;
    const observed = instant(lifecycle.observed_at), start = instant(incident.onset_at);
    const cutoff = instant(lifecycle.data_end_exclusive);
    const timezone = metadata.data_profile?.timezone;
    if (!(start <= observed && observed < cutoff) || observed !== instant(incident.observation_end_at) ||
        typeof timezone !== 'string' || !timezone) return null;
    const clock = zone => new Intl.DateTimeFormat('zh-CN', {
      timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    const local = clock(timezone), utc = clock('UTC');
    const full = new Intl.DateTimeFormat('zh-CN', {timeZone: timezone, year: 'numeric',
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      second: '2-digit', hourCycle: 'h23'});
    const observedClocks = [local.format(observed), utc.format(observed)];
    const cutoffClocks = [...new Set([local.format(cutoff), utc.format(cutoff)])]
      .filter(value => !observedClocks.includes(value));
    return {id: source.id, observed, cutoff, start, full, timezone, cutoffClocks};
  } catch { return null; }
}

function singleObservation(sources) {
  const observations = sources.map(readObservation).filter(Boolean);
  return observations.length === 1 ? observations[0] : null;
}

export function unsupportedCountryEventCutoff(text, citedSources) {
  if (!/事件|中断|状态|持续|未结束|未关闭/.test(text)) return false;
  const event = singleObservation(citedSources);
  if (!event) return false;
  const limit = (event.cutoff - event.start) / 60000;
  const clock = event.cutoffClocks.map(value => '(?<!\\d)' + value.replace(/^0/, '0?') + '(?!\\d)');
  const coverage = '(?:整批|这批|本批|本次交付|数据(?:覆盖)?|交付)(?:的)?(?:截止|结束|末尾)';
  const later = '(?:' + [coverage, ...clock].join('|') + ')';
  const certain = '(?:(?!是否|能否|无法|不能|不足以)[^。；！？\\n])';
  const open = '(?:仍(?:然)?(?:未结束|未关闭|在持续|持续|在中断)|尚未(?:结束|关闭))';
  const claims = [
    new RegExp('(?:截至|直到|一直到|持续到|持续至|到)' + certain + '{0,26}' + later +
      certain + '{0,18}' + open, 'g'),
    new RegExp('(?:事件的?状态|中断状态|未结束|未关闭)[^。；！？\\n]{0,3}(?:只|仅)?(?:能|可)?' +
      '(?:确认|解释|判断|说明)(?:到|至)' + certain + '{0,12}' + later, 'g'),
    new RegExp('(?:交付|数据)(?:整体|范围)?[^。；！？\\n]{0,14}覆盖' + certain + '{0,24}' + later +
      certain + '{0,20}(?:未结束|未关闭)[^。；！？\\n]{0,6}(?:解释到|延续到|确认到)(?:该|这)(?:时段|段时间)(?:为止)?', 'g'),
  ];
  if (Number.isSafeInteger(limit) && limit > 0) claims.push(
    new RegExp('(?:至少\\s*(?:持续)?\\s*' + limit + '\\s*分钟|' + limit +
      '\\s*分钟[，,]\\s*(?:这|它)?(?:只能|可)(?:作为|算作)[^。；！？\\n]{0,12}(?:下界|最短))', 'g'));
  const prose = text.replace(/\[来源:S[0-9a-f]{16}\]|[\x60*_“”]/g, '').replaceAll('：', ':');
  const negative = /(?:无法|不能|不宜|不足以|尚不能|不代表|并非|不表示)(?:据此)?[^。；！？]{0,20}$/;
  for (const sentence of prose.split(/[。；！？\r\n]/)) {
    if (/^\s*(?:如果|假如|假设|若|例如|比如)/.test(sentence)) continue;
    for (const pattern of claims) for (const match of sentence.matchAll(pattern)) {
      const before = sentence.slice(0, match.index);
      const after = sentence.slice(match.index + match[0].length);
      if (!negative.test(before) &&
          !/^(?:吗|(?:这一点|这件事)?(?:无法|不能|不足以|尚未)(?:确定|确认|核实|证明|判断))/.test(after.trim()))
        return true;
    }
  }
  return false;
}

export function countryEventRevision(citedSources) {
  const event = singleObservation(citedSources);
  if (!event) return '';
  const zone = event.timezone === 'Asia/Shanghai' ? '北京时间' : event.timezone;
  const observed = event.full.format(event.observed), coverage = event.full.format(event.cutoff);
  const ref = `[来源:${event.id}]`;
  const elapsed = (event.observed - event.start) / 60000;
  const minimum = Number.isSafeInteger(elapsed) && elapsed > 0
    ? `从开始到这次观察共 ${elapsed} 分钟，这是能确认的最短时长。`
    : '';
  return `这条事件最后一次实际观察是 ${observed}（${zone}），当时仍未关闭。${minimum}${ref} 数据覆盖到 ${coverage}（${zone}），仅凭这个截止时间无法确认该事件在最后一次观察之后的状态。${ref}`;
}
