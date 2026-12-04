// 页面确认的报告设置独立校验并保存原文；模型只能补充未指定的范围，不能更换已确认范围或修订对象。
export function reportRequest(value) {
  if (value === undefined || value === null) return null;
  const fail = () => { throw new Error('报告设置无效，请重新选择范围和网络。'); };
  if (typeof value !== 'object' || Array.isArray(value)) return fail();
  const keys = ['action', 'reportId', 'maxCostCny', 'mode', 'asns', 'reference', 'comparison'];
  if (Object.keys(value).some(key => !keys.includes(key)) || !['create', 'revise'].includes(value.action)) return fail();
  // 兼容旧页面与历史草稿的数值字段，规范化时移除，不恢复金额限制。
  if (value.maxCostCny !== undefined && !Number.isFinite(value.maxCostCny)) return fail();
  const result = { action: value.action };
  if (value.action === 'revise') {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.reportId ?? '') || Object.keys(value).some(key => !['action', 'reportId', 'maxCostCny'].includes(key))) return fail();
    return { ...result, reportId: value.reportId };
  }
  if (value.reportId !== undefined) return fail();
  if (value.mode !== undefined) {
    if (!['full', 'windows'].includes(value.mode)) return fail();
    result.mode = value.mode;
  }
  if (value.asns !== undefined) {
    if (!Array.isArray(value.asns) || value.asns.length > 8 || value.asns.some(asn => typeof asn !== 'string' || !/^[1-9][0-9]{0,9}$/.test(asn) || Number(asn) > 4294967295) || new Set(value.asns).size !== value.asns.length) return fail();
    result.asns = [...value.asns];
  }
  for (const name of ['reference', 'comparison']) {
    if (value.mode !== 'windows') { if (value[name] !== undefined) return fail(); continue; }
    const window = value[name];
    if (!window || typeof window !== 'object' || Object.keys(window).some(key => !['start', 'end'].includes(key))) return fail();
    for (const edge of ['start', 'end']) {
      if (typeof window[edge] !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(window[edge]) || !Number.isFinite(Date.parse(window[edge])) || new Date(window[edge]).toISOString().replace('.000Z','Z') !== window[edge]) return fail();
    }
    if (Date.parse(window.start) >= Date.parse(window.end)) return fail();
    result[name] = { start: window.start, end: window.end };
  }
  return result;
}
