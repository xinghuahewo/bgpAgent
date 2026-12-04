// Feature 时序只有覆盖块数；用它和国家采样解释差额时，须说明缺少哪份明细。
// 单独报告两个数或举换算例子，不等于认定这次统计用了同一批前缀。
const featurePath = '/api/v1/features/countries/series';
const samplePath = '/api/v1/country-samples';
const example = /^\s*(?:[-+>•]\s*)?(?:仅举例[：:]?|例如|比如|举例|假设|假如|如果|若)/;
const uncertain = /例如|比如|举例|假设|假如|如果|若|可能|不能|无法|未能|未核实|没法|尚未|不代表|不证明|不意味着|有待|是否|能否/;
const claims = [
  /(?:两边|两侧|两者|双方|两个入口|本例成员)[^，,。；！？]{0,35}?(?:同一[个条批](?:可见|已知)?前缀|这一条(?:可见)?前缀|都(?:只?有|是)\s*(?:1|一)\s*条(?:可见)?前缀|前缀(?:完全)?相同)/g,
  /(?:差额|差异|差别|差值)(?:\s*\d+)?\s*(?:[（(][^）)\n]{1,30}[）)])?\s*[，,:：]?\s*(?:全部|完全|主要)?(?:就是|正好是|正是|来自|源于|由|是)[^。；！？]{0,55}?(?:\/\d{1,2}\b|(?:这|那|同)一?条(?:可见)?前缀)/g,
  /(?:这个|该|上述|采样(?:中的|里的)?)[^，,。；！？]{0,18}?\/\d{1,2}\b[^。；！？]{0,45}?(?:Feature|前者)\s*(?:按|计作|算作|记为|折算)/gi,
  /(?:就是|正是|是)\s*(?:把|将)\s*(?:这|那|采样)[^，,。；！？]{0,18}?\/\d{1,2}\b[^，,。；！？]{0,22}?(?:折算|算作|计作|记作)/g,
  /(?:不是|并非)[^，,。；！？]{0,14}?(?:成员|前缀)(?:的?(?:集合|范围|名单))?(?:不一致|不同|差异|变化)/g,
  /(?:不是两批不同的?前缀|不是成员(?:集合|范围)不同造成的|(?:这层|成员范围)没有(?:额外)?造成(?:数量|数值)差)/g,
];
const comparison = /差额|差异|差别|差值|相差|为何不同|为什么不同|(?:口径|计算方式|算法)不同|不必相等/;
const missingMembers = [
  /\bFeature\b[^。；！？\n]{0,50}?(?:(?:没有|没)(?:返回|提供|给出|列出)?|(?:未(?:能)?|不)(?:返回|提供|给出|列出|含有|包含))[^，,。；！？\n]{0,18}?(?:前缀|成员)(?:名单|列表|明细|集合)/i,
  /(?:缺少|缺乏|未取得|没有|拿不到)\s*Feature\s*(?:一?侧|这边)?\s*的?[^，,。；！？\n]{0,10}?(?:前缀|成员)(?:名单|列表|明细|集合)/i,
];
const cannotAttribute = [
  /(?:无法|不能|没法|尚不能|不足以|未能)[^。；！？\n]{0,24}?(?:确认|确定|判断|核实|区分|解释|推断|认定|归因|说明)[^。；！？\n]{0,38}?(?:差额|差异|差值|差别|(?:前缀|成员)[^，,。；！？\n]{0,12}?(?:一致|相同|造成|导致)|同一(?:批|条)前缀)/,
  /(?:差额|差异|差别|差值)[^。；！？\n]{0,45}?(?:无法|不能|没法|尚未)(?:核实|确认|确定|判断|归因)/,
];

function readAddressCounts(source) {
  if (source.kind !== 'api' || source.valid === false || source.complete === false || source.truncated)
    return null;
  try {
    const { receipt, response } = JSON.parse(source.text);
    if (receipt?.status !== 200 || response?.status !== 200) return null;
    const path = receipt.request?.path;
    const body = response.body;
    if (path === featurePath &&
        body?.metadata?.measurement?.ipv4_addresses === 'ipv4_24_union_blocks_x256' &&
        body?.data?.resources?.some((row) => Number.isInteger(row.ipv4_addresses)))
      return {kind: 'feature', body, source};
    if (path === samplePath && body?.points?.some((row) =>
      /^\d+$/.test(String(row?.sample?.resources?.ipv4_addresses ?? ''))))
      return {kind: 'sample', body, source};
  } catch { /* 缺少原始响应时，不猜它查到了什么。 */ }
  return null;
}

export function unsupportedResourceAttribution(text, citedSources) {
  if (!/\bFeature\b/i.test(text) || !/国家采样|country-samples/i.test(text) || !/地址量|个地址/.test(text))
    return false;
  const facts = new Set(citedSources.map(source => readAddressCounts(source)?.kind));
  if (!facts.has('feature') || !facts.has('sample')) return false;
  const prose = text.replace(/\[来源:S[0-9a-f]{16}\]|[\x60*_]/g, '');
  for (const sentence of prose.split(/[。；！？\r\n]/)) {
    if (example.test(sentence)) continue;
    for (const pattern of claims) for (const match of sentence.matchAll(pattern)) {
      const context = sentence.slice(0, match.index).split(/[，,：:]/).at(-1);
      if (!uncertain.test(context) && !uncertain.test(match[0])) return true;
    }
  }
  return comparison.test(prose) &&
    (!missingMembers.some(pattern => pattern.test(prose)) ||
     !cannotAttribute.some(pattern => pattern.test(prose)));
}

// 只为已经读取且唯一可配对的时点提供改写材料。两边的国家标识分别按响应显示，
// 同一版本、时点和采集器仍不能证明统计了同一批前缀。
export function addressCountRevision(citedSources, turnSources) {
  const reads = citedSources.map(readAddressCounts).filter(Boolean);
  const feature = reads.find(read => read.kind === 'feature');
  const sample = reads.find(read => read.kind === 'sample');
  if (reads.length !== 2 || !feature || !sample) return '';
  const {metadata, query, data} = feature.body;
  const {schema, state, version, source, points, country, timezone} = sample.body;
  if (metadata.interpretation_version !== 'country-feature-series/v4' ||
      schema !== 'country-samples/v1' || state !== 'available' ||
      !version || version !== metadata.version ||
      !source?.collector || source.collector !== metadata.collector_id ||
      query?.timezone !== timezone || data.resources.length !== 1 || points.length !== 1)
    return '';
  const [f] = data.resources, [s] = points;
  const at = Date.parse(f.at);
  const label = /^[\p{L}\p{M}\p{N} ·.'-]{1,80}$/u;
  const addressCount = value => Number.isSafeInteger(value) && value >= 0 && value <= 2 ** 32;
  const exact = s?.sample?.resources?.ipv4_addresses;
  if (!Number.isFinite(at) || !/(?:Z|[+-]\d\d:\d\d)$/.test(f.at) ||
      !/(?:Z|[+-]\d\d:\d\d)$/.test(s.at) || Date.parse(s.at) !== at ||
      typeof query.country !== 'string' || !label.test(query.country) ||
      typeof country !== 'string' || !label.test(country) ||
      !addressCount(f.ipv4_addresses) || !Number.isSafeInteger(f.ipv4_prefixes) ||
      f.ipv4_prefixes * 256 !== f.ipv4_addresses ||
      s.sample?.state !== 'available' || s.sample.quality !== 'complete' ||
      !/^\d{1,10}$/.test(exact) || !addressCount(Number(exact)))
    return '';
  const definition = (file, words) => turnSources.find(item =>
    item.kind === 'document' && !item.truncated && item.valid !== false && item.complete !== false &&
    item.locator?.includes('/'+file+'.md:') && words.every(word => item.text?.includes(word)));
  const featureDoc = definition('resources',['/24 覆盖块','256']);
  const sampleDoc = definition('country-samples',['精确地址并集','确认可见前缀']);
  if (!featureDoc || !sampleDoc) return '';
  const ref = ({id}) => `[来源:${id}]`;
  let instant;
  try {
    const local = new Intl.DateTimeFormat('zh-CN', {timeZone: timezone, year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'});
    instant = local.format(at) + (timezone === 'Asia/Shanghai' ? '（北京时间）' : `（${timezone}）`);
  } catch { return ''; }
  return [
    `在 ${instant}，Feature（${query.country}）有 ${f.ipv4_prefixes} 个 /24 覆盖块，按块数乘以 256，折算为 ${f.ipv4_addresses} 个 IPv4 地址。${ref(feature.source)}${ref(featureDoc)}`,
    `国家采样（${country}）把确认可见的前缀合起来，每个 IPv4 地址只数一次，这个时点共 ${Number(exact)} 个。${ref(sample.source)}${ref(sampleDoc)}`,
    `两种算法可以得出不同的数。例如，假如两边都统计一个 /25，按 Feature 的口径折算为 256 个地址，精确计算是 128 个。${ref(featureDoc)} Feature 响应没有返回它统计的前缀名单，无法核实这次差额由哪些前缀造成。${ref(feature.source)}`,
  ].join('\n\n');
}
