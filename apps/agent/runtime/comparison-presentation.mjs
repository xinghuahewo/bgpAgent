import { randomUUID, createHash } from 'node:crypto';
import { Check } from 'typebox/value';

// 只按本版接口规范及已核对的说明解释术语；未知码照录，不按字段名猜近似含义。空值和未登记代码用中文写明，正文不出现英文 Unknown。
const labels = {
  accepted_announce_elements:'已接受的通告路由元素', accepted_withdraw_elements:'已接受的撤回路由元素',
  ipv4_24_union_blocks:'IPv4 /24 覆盖块并集', ipv6_48_union_blocks:'IPv6 /48 覆盖块并集',
  ipv4_24_union_blocks_x256:'IPv4 /24 覆盖块数 × 256 折算地址量（不总是精确地址并集）',
  concurrent_outage_objects:'时点中断对象数', country_feature_records:'国家 Feature 记录',
  detected_asns:'检测到的 ASN', coarse_routing_prefixes:'既有静态粗路由集合筛选的前缀（不是所有 CIDR，也不是国家事件峰值成员）',
  accepted_route_element:'路由元素条数', ipv4_24_covered_block:'个 /24 覆盖块',
  ipv6_48_covered_block:'个 /48 覆盖块', ipv4_address:'个折算地址', asn:'个 ASN', prefix:'条前缀',
  last_sample:'这段时间内最后一次采样的值', window_total:'整窗合计',
  reference_total_unknown:'参照窗完整合计未知',current_total_unknown:'当前窗完整合计未知',
  reference_value_unknown:'参照样本值未知',current_value_unknown:'当前样本值未知',window_duration_mismatch:'两窗时长不同',
  complete:'完整',partial:'部分',none:'无覆盖',
};
const safe = value => String(value).replace(/[|`*\[\]<>\\\r\n]/g,c=>({'|':'／','`':'ˋ','*':'＊','[':'［',']':'］','<':'＜','>':'＞','\\':'＼','\r':' ','\n':' '})[c]);
const vocabularies={
  measurement:new Set(['accepted_announce_elements','accepted_withdraw_elements','ipv4_24_union_blocks','ipv6_48_union_blocks','ipv4_24_union_blocks_x256','concurrent_outage_objects']),
  population:new Set(['country_feature_records','detected_asns','coarse_routing_prefixes']),
  unit:new Set(['accepted_route_element','ipv4_24_covered_block','ipv6_48_covered_block','ipv4_address','asn','prefix']),
  statistic:new Set(['last_sample','window_total']),
  reason:new Set(['reference_total_unknown','current_total_unknown','reference_value_unknown','current_value_unknown','window_duration_mismatch']),
  coverage:new Set(['complete','partial','none'])
};
const term = (code,kind) => vocabularies[kind]?.has(code) && Object.hasOwn(labels,code) ? labels[code] : `含义未登记（${safe(code)}）`;
const number = value => value===null?'未知':Number.isFinite(value)?value.toLocaleString('zh-CN',{maximumFractionDigits:4}):'未知';
const moment = value => value===null?'未知':safe(value); // 保留原始时区偏移与秒，不拿请求端点替代实际时点。
const intervals = values => values.length?values.map(v=>`[${moment(v.start)}, ${moment(v.end_exclusive)})`).join('；'):'无已知区间';
const reading = (value,kind) => kind==='last_sample'
  ? `${number(value.value)}；实际时点 ${moment(value.at)}`
  : `${number(value.value)}；已知区间合计 ${number(value.known_window_sum)}；实际区间 ${intervals(value.source_intervals)}`;
const prefix='[[comparison';
const marker=/^\[\[comparison:([a-f0-9-]{36}):([a-z0-9_]+(?:,[a-z0-9_]+)*)\]\]$/;
const hash = value => createHash('sha256').update(value).digest('hex');

// 在普通流式正文中仅扣留可能的保留标记；不等待整行，更不等待整篇答案。
export function createReferenceFilter() {
  let pending='', inside=false;
  const drain = finish => {
    let out='';
    while(pending){
      if(inside){
        const end=pending.indexOf(']]');
        if(end<0){if(finish){pending='';inside=false;}else pending=pending.endsWith(']')?']':'';break;}
        pending=pending.slice(end+2);inside=false;continue;
      }
      if(pending.startsWith(prefix)){out+='〔比较引用，完成后核对〕';pending=pending.slice(prefix.length);inside=true;continue;}
      if(prefix.startsWith(pending)){
        if(finish){out+=pending.startsWith('[[comparison')?'〔未完成的比较引用〕':pending;pending='';}
        break;
      }
      out+=pending[0];pending=pending.slice(1);
    }
    return out;
  };
  return {push:text=>{pending+=text;return drain(false);},finish:()=>drain(true)};
}

// 仅识别独占一行的引用；围栏、缩进代码、行引用和行内代码中的标记只作示例。
function expandText(text, resolve) {
  let fence=null, ticks=0;
  return text.split('\n').map(line=>{
    const boundary=/^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const opening=!ticks && boundary && (boundary[1][0]!=='`' || !boundary[2].includes('`'));
    const code=Boolean(fence)||Boolean(opening)||/^( {4}|\t|\s*>)/.test(line);
    if(fence){
      if(boundary && boundary[1][0]===fence.character && boundary[1].length>=fence.length && !boundary[2].trim())fence=null;
    }else if(opening)fence={character:boundary[1][0],length:boundary[1].length};
    if(code)return line.replace(/\[\[comparison[^\n]*?(?:\]\]|$)/g,'〔引用示例，未执行〕');
    const exact=marker.exec(line.trim());
    if(exact && !ticks)return resolve(exact[1],exact[2].split(','));
    // 行内代码中的示例允许显示，但内部标识符永不发给页面。
    const masked=line.replace(/`+|\[\[comparison[^\n]*?(?:\]\]|$)/g,(token,offset)=>{
      if(token.startsWith('`')){ticks=ticks===token.length?0:ticks||token.length;return token;}
      if(ticks || line[offset-1]==='\\')return '〔引用示例，未执行〕';
      throw new Error('比较引用格式无效：须独占一行并只选择本题响应及指标。');
    });
    return masked;
  }).join('\n');
}

const metricNames={announce:'通告',withdraw:'撤回',ipv4_prefixes:'IPv4 资源',ipv6_prefixes:'IPv6 资源',ipv4_addresses:'IPv4 折算地址量',as_outage:'AS 中断数量',prefix_outage:'前缀中断数量'};
function renderComparison(record,keys) {
        const {query:q,metadata:meta,metrics}=record.response.body;
        const window=(label,v)=>`${label}请求窗：[${moment(v.start)}, ${moment(v.end_exclusive)})；处理覆盖 ${term(v.coverage.state,'coverage')}：${intervals(v.coverage.intervals)}`;
        const rows=keys.map(key=>{
          const m=metrics[key],c=m.comparison;
          return `| ${metricNames[key]??safe(key)} | ${term(m.measurement,'measurement')}；总体 ${term(m.population,'population')}；单位 ${term(m.unit,'unit')}；${term(m.statistic,'statistic')} | ${reading(m.reference,m.statistic)} | ${reading(m.current,m.statistic)} | ${c.state==='comparable'?'可比较':'不可比较'}${c.reasons.length?'：'+c.reasons.map(reason=>term(reason,'reason')).join('；'):''}；差值 ${number(c.delta)}；相对参照变化 ${c.percent_of_reference===null?'未知':number(c.percent_of_reference)+'%'} |`;
        });
        return ['','**国家同期统计比较**',`国家：${safe(q.country)}；时区：${safe(q.timezone)}；采集器：${safe(meta.collector_id)}。`,
          window('参照',q.reference),window('当前',q.current),
          '参照窗未被验证为正常基线。处理覆盖不替代各指标实际采样范围。','',
          '| 指标 | 定义、总体、单位与统计方式 | 参照 | 当前 | 比较结果 |','| --- | --- | --- | --- | --- |',...rows,'',
          '范围：国家同期统计，不是事件峰值成员；本接口未评估恢复，以上增减不能据此确认事件恢复、全国实际断网或用户影响。',
          `来源版本：${safe(meta.version)}；解释版本：${safe(meta.interpretation_version)}。`,''].join('\n');
}

export function createComparisonPresentation({schema,policy,onEvidence=()=>{}}) {
  const records=new Map();let turn=0;
  const assertReady = record => {
    if(!record || record.turn!==turn)throw new Error('比较引用不存在或不属于本题。');
    policy.assertReusable([record.receipt.id]);
  };
  return {
    beginTurn(){turn++;records.clear();},
    // 必须从请求策略的同次 onResponse 配对注册，绝不使用模型 return 中自行筛选的结果。
    observe(receipt,response){
      if(receipt.request.path!=='/api/v1/features/countries/comparison')return null;
      let valid=false;
      try{valid=response.status===200 && receipt.status===200 && schema && Check(schema,response.body);}catch{}
      const body=response.body;
      if(valid)valid=body.metadata.interpretation_version==='country-window-comparison/v1' &&
        ['confirmed','matched'].includes(receipt.versionAssurance) && receipt.responseVersion===body.metadata.version &&
        Object.values(body.metrics).every(m=>{
          const shape=m.statistic==='last_sample'?'at':'source_intervals';
          return shape in m.reference && shape in m.current &&
            [m.reference.value,m.current.value,m.comparison.delta].every(v=>v===null||Number.isSafeInteger(v)) &&
            (m.comparison.state==='not_comparable'
              ?m.comparison.delta===null&&m.comparison.percent_of_reference===null
              :m.reference.value!==null&&m.current.value!==null&&m.comparison.delta!==null&&m.comparison.reasons.length===0)&&
            (m.reference.value!==0||m.comparison.percent_of_reference===null);
        });
      if(!valid){onEvidence('comparison_presentation_unavailable',{responseId:receipt.id,reason:'状态、来源或结构不支持；原响应照常保留'});return null;}
      const id=randomUUID();
      const record={turn,receipt:structuredClone(receipt),response:structuredClone(response),body_sha256:hash(JSON.stringify(body))};
      const preview=renderComparison(record,Object.keys(body.metrics));
      if(preview.length>24000){onEvidence('comparison_presentation_unavailable',{responseId:receipt.id,reason:'完整呈现预览超出上限，保持原读取路径'});return null;}
      records.set(id,record);
      onEvidence('comparison_presentation_registered',{id,...record});
      return {id,metrics:Object.keys(body.metrics),preview,syntax:`[[comparison:${id}:指标键,指标键]]`,
        note:"preview 来自本次原始响应，程序已检查其完整性。最终展示所选指标行，并保留全部共同适用条件，不能用 execute 的筛选或计算替换。可在最终答复中独占一行引用本题响应及所选指标，程序会按原响应补齐指标说明，不改数值。只在正常 stop 后核对并保存，不会自动结束本题。仍须回答用户的其他问题，但不用重复生成已引用的数字表格。代码及引用示例不会执行。"};
    },
    definitions(responseIds){
      // 工具只提前提供同次新取得的执行记录；最终展示不传筛选，沿用本题全部有效执行记录。
      const selected=responseIds===undefined?null:new Set(responseIds);
      const valid=[], excluded=[];
      for(const record of records.values()){
        if(selected && !selected.has(record.receipt.id))continue;
        try { assertReady(record); valid.push(record); }
        catch(error){excluded.push({responseId:record.receipt.id,reason:error.message});}
      }
      const groups=new Map();
      for(const record of valid){
        const {query:q,metadata:meta,metrics}=record.response.body;
        const scope={country:q.country,reference:q.reference,current:q.current,version:meta.version,
          collector:meta.collector_id,interpretation:meta.interpretation_version};
        // 定义按四种语义代码组合；相同定义合并，所有对象、窗口和版本保持各自范围。
        for(const [key,m] of Object.entries(metrics)){
          const codes={measurement:m.measurement,population:m.population,unit:m.unit,statistic:m.statistic};
          const identity=JSON.stringify(codes);
          if(!groups.has(identity))groups.set(identity,{codes,metrics:new Set(),scopes:new Map()});
          const group=groups.get(identity);group.metrics.add(key);group.scopes.set(JSON.stringify(scope),scope);
        }
      }
      const allScopes=new Map();
      for(const group of groups.values())for(const [identity,scope] of group.scopes)if(!allScopes.has(identity))allScopes.set(identity,{number:allScopes.size+1,scope});
      const metricGroups=new Map();
      for(const group of groups.values())for(const key of group.metrics){
        if(!metricGroups.has(key))metricGroups.set(key,new Set());metricGroups.get(key).add(group);
      }
      const conflicting=[...metricGroups].filter(([,values])=>values.size>1).map(([key])=>key);
      // 只有同名指标的四维定义冲突时才在产品文字中消歧；完整身份和映射留在审计记录。
      const scopeIds=g=>[...g.scopes.keys()].map(key=>allScopes.get(key).number);
      const shownScopes=new Set();
      const definitions=[...groups.values()].map(g=>{
        const ids=scopeIds(g),needsScope=[...g.metrics].some(key=>conflicting.includes(key));
        if(needsScope)for(const id of ids)shownScopes.add(id);
        return `- ${[...g.metrics].map(key=>metricNames[key]??safe(key)).join('／')}${needsScope?'（范围 '+ids.join('、')+'）':''}：${term(g.codes.measurement,'measurement')}；总体为${term(g.codes.population,'population')}；单位为${term(g.codes.unit,'unit')}；${term(g.codes.statistic,'statistic')}。`;
      });
      const scopes=[...allScopes.values()].filter(({number})=>shownScopes.has(number)).map(({number,scope:s})=>{
        const sameWindow=[...allScopes.values()].filter(({scope:x})=>x.country===s.country &&
          x.current.start===s.current.start && x.current.end_exclusive===s.current.end_exclusive &&
          x.reference.start===s.reference.start && x.reference.end_exclusive===s.reference.end_exclusive);
        const version=sameWindow.some(({scope:x})=>x.version!==s.version)?`；版本 ${safe(s.version)}`:'';
        const collector=sameWindow.some(({scope:x})=>x.collector!==s.collector)?`；采集器 ${safe(s.collector)}`:'';
        return `范围 ${number}：${safe(s.country)}；参照 [${moment(s.reference.start)}, ${moment(s.reference.end_exclusive)})；当前 [${moment(s.current.start)}, ${moment(s.current.end_exclusive)})${version}${collector}。`;
      });
      const appendix=groups.size?['','**本轮比较指标口径**',...scopes,...definitions,
        '活动只纳入完整文件区间；资源末态可在窗口右端点，中断采样时刻小于右端点。部分已知片段不代替整窗，未知不等于零；参照窗不自动代表正常基线，数量变化不能确认恢复。'].join('\n\n'):'';
      if(appendix.length>200000)throw new Error('比较口径说明超过本轮呈现上限，未发布。');
      return {appendix,bindings:valid.map(record=>({responseId:record.receipt.id,body_sha256:record.body_sha256})),excluded,
        scopes:[...allScopes.values()],definitions:[...groups.values()].map(g=>({codes:g.codes,metrics:[...g.metrics],scopeIds:scopeIds(g)})),
        semanticReview:'not_performed'};
    },
    expand(text){
      const references=[];
      const expanded=expandText(text,(id,keys)=>{
        const record=records.get(id);assertReady(record);
        if(new Set(keys).size!==keys.length || keys.some(key=>!Object.hasOwn(record.response.body.metrics,key)))throw new Error('比较引用含重复或不存在的指标。');
        references.push({id,metrics:keys,responseId:record.receipt.id,body_sha256:record.body_sha256});
        return renderComparison(record,keys);
      });
      if(expanded.length>200000)throw new Error('展开结果超过本轮呈现上限，未发布。');
      return {text:expanded,references,raw_sha256:hash(text),expanded_sha256:hash(expanded)};
    },
    close(){records.clear();}
  };
}
