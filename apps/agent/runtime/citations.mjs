import {isIP} from 'node:net';
import {unsupportedResourceAttribution} from './resource-citations.mjs';
import {unsupportedCountryEventCutoff} from './country-event-citations.mjs';

// 引用的文字协议与页面共用；本文件只校验来源是否可用及业务依据是否对应。
import {citationMarkers} from '../web/citation-format.mjs';
export {citationMarkers,formatRegisteredCitations} from '../web/citation-format.mjs';

export function invalidCitations(text, sources) {
  const ids = new Set(sources.map(source => typeof source === 'string' ? source : source.id));
  return citationMarkers(text).filter(marker => marker.intent === 'citation' &&
    (!marker.canonical || !ids.has(marker.id)));
}

// 只从实际登记的完整 AS 中断明细取对应关系，不按标题或相似编号猜测。
export function asDetailCitations(turn) {
  const mapping = {};
  for (const source of turn?.sources ?? []) {
    if (source.kind !== 'api' || source.truncated) continue;
    try {
      const { receipt, response } = JSON.parse(source.text);
      const item = response?.body?.item;
      if (receipt?.request?.path !== '/api/v1/core-overview/record' || receipt.status !== 200 ||
          response?.status !== 200 || response.body.state !== 'available' || item?.kind !== 'as_outage' ||
          receipt.request.query?.ref !== item.reference) continue;
      const asn = String(item.object).replace(/^AS/i, '');
      if (/^\d+$/.test(asn)) mapping[source.id] = asn;
    } catch { /* 不完整来源保持不可核对。 */ }
  }
  return mapping;
}

// 表格行或分段叙述从 ASN 标签起读到下一个标签，不同 AS 的引用不能互相替代。
export function asnSections(text, asn) {
  const value = String(text ?? '');
  const markers = [...value.matchAll(/\bAS\s*(\d+)\b|^\s*\|\s*(\d+)\s*\|/gim)];
  return markers.flatMap((match, index) =>
    String(match[1] ?? match[2]) === String(asn)
      ? [value.slice(match.index, markers[index + 1]?.index ?? value.length)]
      : [],
  );
}

export function citationIssues(text, sources) {
  const issues = invalidCitations(text, sources);
  const mapping = asDetailCitations({sources:sources.filter(source=>source.valid!==false && source.complete!==false)});
  const known = new Set(Object.values(mapping)), asns = new Set();
  const lines = String(text ?? '').split('\n');
  for (let i=0;i<lines.length-1;i++) {
    const header=lines[i];
    // 仅检查可明确识别的 AS 明细表；排名、活动量和其他表达继续另行审阅。
    if (!/^\s*\|/.test(header) || !/\b(?:ASN|AS)\b/i.test(header) || !/名称|网络/.test(header) ||
        !/中断/.test(header) || !/开始|结束|起止|前缀/.test(header) ||
        !/^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/.test(lines[i+1])) continue;
    const columns=header.trim().slice(1,-1).split('|').map(cell=>cell.replace(/[*_`]/g,'').trim());
    const index=columns.findIndex(cell=>/^(?:ASN|AS)$/i.test(cell));
    if (index<0) continue;
    for (let row=i+2;row<lines.length && /^\s*\|/.test(lines[row]);row++) {
      const cells=lines[row].trim().slice(1,-1).split('|').map(cell=>cell.trim());
      // 前缀明细使用自身记录；没有取得的字段也不借另一种记录补写。
      const hasPrefix=[...lines[row].matchAll(/([0-9a-f:.]+)\/\d+\b/gi)].some(match=>isIP(match[1]));
      if (hasPrefix && !/前缀(?:数量|数)|比例/.test(header)) continue;
      const details=cells.filter((_,column)=>column!==index);
      if (details.every(cell=>/^(?:未知|未取得|未提供|未查询|未读取|待查|Unknown|null|[—-]*)(?:[（(].*[）)])?$/i.test(cell))) continue;
      const cell=(cells[index] ?? '').replace(/\[来源:S[0-9a-f]{16}\]/g,'').replace(/[*_`]/g,'').trim();
      const asn=/^(?:AS\s*)?(\d+)$/i.exec(cell)?.[1];
      if (asn && known.has(asn)) asns.add(asn);
    }
  }
  for (const asn of asns) {
    const supported = asnSections(text,asn).some(section=>citationMarkers(section).some(marker=>
      marker.canonical && mapping[marker.id]===asn));
    if (!supported) issues.push({kind:'as_detail',asn});
  }
  const cited = new Set(citationMarkers(text).filter(marker=>marker.intent==='citation').map(marker=>marker.id));
  const citedSources = sources.filter(source=>cited.has(source.id));
  if (unsupportedResourceAttribution(text, citedSources))
    issues.push({kind:'resource_attribution'});
  if (unsupportedCountryEventCutoff(text, citedSources))
    issues.push({kind:'event_observation'});
  return issues;
}
