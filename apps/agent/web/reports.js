'use strict';

// 先确认服务和数据目录，再允许付费生成；任务状态始终以服务端记录为准。
const reportUi = Object.fromEntries([
  'refresh-reports', 'report-history', 'report-history-search', 'report-history-total',
  'report-filter-all', 'report-filter-active', 'report-filter-released', 'report-filter-attention',
  'report-count-all', 'report-count-active', 'report-count-released', 'report-count-attention',
  'page-title', 'page-subtitle', 'report-notice',
  'service-unavailable', 'retry-report-config', 'active-report-note', 'active-report-text', 'view-active-report',
  'report-fields', 'data-scope', 'window-fields', 'reference-start', 'reference-end',
  'comparison-start', 'comparison-end', 'network-requirement', 'network-count', 'network-hint',
  'network-search', 'network-options', 'network-search-empty',
  'run-limit-summary', 'report-run-hint', 'report-mode', 'report-network-mode', 'network-fields', 'report-scope-settings', 'report-detail', 'detail-title', 'detail-mode', 'detail-time',
  'detail-state', 'job-progress', 'job-summary', 'cancel-report', 'job-calls', 'job-cost', 'job-round',
  'usage-note', 'review-meta', 'review-summary', 'review-findings', 'correction-actions', 'correction-hint',
  'correct-report', 'preview-note', 'report-downloads', 'preview-empty', 'report-preview', 'preview-error',
  'report-figures', 'figure-links',
].map(id => [id, document.getElementById(id)]));

const reportState = {
  config: null, configReady: false, configError: '', jobs: [], historyReady: false, historyError: '', historyFilter: 'all', historyQuery: '', historyCategory: 'routing',
  selectedId: new URLSearchParams(location.search).get('report') === 'new' ? null : new URLSearchParams(location.search).get('report'), detail: null, detailVersion: 0,
  composerAction:null, composerDisabled:false, restoredAsns:[],
  mutating: false, refreshing: false, refreshPromise: null, poll: null, catalogKey: null, formInitialized: false, previewKey: null, previewLoading: false,
};
const stateNames = {
  queued: '生成中', running: '生成中', awaiting_review: '待审阅', revision_required: '需修正',
  released: '审阅通过', failed: '失败', cancelled: '已停止',
};
const activeStates = new Set(['queued', 'running']);
const submittedStates = new Set(['awaiting_review', 'revision_required', 'released']);
const attentionStates = new Set(['revision_required', 'failed', 'cancelled']);
const reportDialog = document.getElementById('report-dialog');

// 中文伪代码：报告阅读与生成分开；桌面并排，手机约束焦点，关闭后回到原来的对话位置。
const reportMedia = window.matchMedia('(max-width: 760px)');
let reportOpener;
function notifyReader() {
  const modal = reportDialog.open && reportMedia.matches;
  reportDialog.setAttribute('role', modal ? 'dialog' : 'region');
  if (modal) reportDialog.setAttribute('aria-modal', 'true'); else reportDialog.removeAttribute('aria-modal');
  window.dispatchEvent(new CustomEvent('domeye-report-view', {detail:{open:Boolean(reportDialog.open),modal,job:reportState.detail}}));
}
function showReportDialog() {
  if (!reportDialog.open) reportOpener=document.activeElement;
  reportDialog.hidden=false; reportDialog.open=true; notifyReader();
}
function closeReports({focus=true}={}) {
  reportDialog.hidden=true; reportDialog.open=false;
  history.replaceState(null,'','/'); notifyReader(); scheduleReports();
  if(focus) (reportOpener?.isConnected ? reportOpener : document.getElementById('question')).focus();
}
function openReports(id) {
  if (!id) { window.dispatchEvent(new CustomEvent('domeye-compose-report')); return; }
  showReportDialog(); void openReport(id); void refreshReports();
  document.getElementById('close-reports').focus();
}
function reportLocation(id) {
  if (reportDialog.open && id) history.replaceState(null, '', '/?report=' + encodeURIComponent(id));
}
window.domeyeReports = {open:openReports,close:closeReports,settings:readReportSettings,restoreSettings,request:reportRequest,setComposer,refresh:refreshReports};
reportMedia.addEventListener('change',()=>{if(reportDialog.open)notifyReader();});
window.addEventListener('keydown',event=>{if(event.key==='Escape'&&reportDialog.open&&!document.getElementById('source-dialog').open&&!document.getElementById('edit-dialog').open){event.preventDefault();closeReports();}});
reportDialog.addEventListener('keydown',event=>{
  if(event.key==='Escape'){event.preventDefault();closeReports();return;}
  if(event.key!=='Tab'||!reportMedia.matches)return;
  const items=[...reportDialog.querySelectorAll('button:not(:disabled),a[href],summary,iframe')].filter(node=>node.getClientRects().length);
  const first=items[0],last=items.at(-1);
  if(event.shiftKey && document.activeElement===first){event.preventDefault();last?.focus();}
  else if(!event.shiftKey && document.activeElement===last){event.preventDefault();first?.focus();}
});

function reportText(tag, value = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = value;
  if (className) node.className = className;
  return node;
}

function reportNotice(message = '') {
  reportUi['report-notice'].textContent = message;
  reportUi['report-notice'].hidden = !message;
}

async function reportApi(path, value) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), path==='/api/reports/config'?45000:20000);
  try {
    const response = await fetch(path, {
      credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
      ...(value === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) }),
    });
    let data;
    try { data = await response.json(); }
    catch { throw new Error('服务返回的内容无法读取，请刷新后重试。'); }
    if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : '请求没有完成，请稍后重试。');
    return data;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('服务响应超时，请刷新确认任务状态后再操作。');
    throw error;
  } finally { clearTimeout(timeout); }
}

function money(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value.toFixed(2) + ' 元' : '未知';
}

function utcTime(value) {
  const parsed = typeof value === 'string' && Date.parse(value);
  return parsed !== false && Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 16).replace('T', ' ') : '时间未标注';
}

function localTime(value) {
  const parsed = typeof value === 'string' && Date.parse(value);
  return parsed !== false && Number.isFinite(parsed)
    ? new Date(parsed).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
    : '时间未标注';
}

function validJob(job) {
  if (!job || typeof job.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(job.id) || typeof job.state !== 'string') {
    throw new Error('报告记录不完整，请刷新后重试。');
  }
  return job;
}

function activeJobId() {
  return reportState.config?.activeJobId || reportState.jobs.find(job => activeStates.has(job.state))?.id || null;
}

function reportBusy() {
  return Boolean(reportState.config?.busy || activeJobId());
}

function reportMode() {
  return reportUi['report-mode'].value || 'context';
}

function correctionLimit() {
  return reportState.config?.limits?.maxCorrectionRounds ?? 2;
}

// 目录和默认窗口来自服务端；刷新任务时保留用户尚未提交的选择。
function configureReportForm(config) {
  const catalog = config.catalog;
  const scope = catalog?.scope || config.scope;
  if (!scope || !Number.isFinite(Date.parse(scope.start)) || !Number.isFinite(Date.parse(scope.end)) || !Array.isArray(catalog?.entities)) {
    if (config.configured) throw new Error('可用数据目录不完整，暂时无法创建报告。');
    return;
  }
  const countryName = scope.country ? new Intl.DisplayNames(['zh-CN'], { type: 'region' }).of(scope.country) : '国家待选择';
  const scopeText = `${String(scope.collector).toUpperCase()} · ${countryName} · ${utcTime(scope.start)} — ${utcTime(scope.end)} UTC`;
  reportUi['page-subtitle'].textContent = scopeText;
  reportUi['data-scope'].textContent = '观察范围：' + scopeText+(catalog.version?' · 当前统一交付 '+catalog.version:'')+(catalog.note?'\n'+catalog.note:'');
  for(const option of reportUi['report-mode'].querySelectorAll('option')) option.disabled=option.value!=='context'&&!catalog.modes.includes(option.value);
  const key = JSON.stringify([catalog,reportState.restoredAsns]);
  if (key !== reportState.catalogKey) {
    const chosen = new Set([...reportState.restoredAsns,...[...reportUi['network-options'].querySelectorAll('input:checked')].map(input => input.value)]);
    reportUi['network-options'].replaceChildren();
    for (const entity of [...catalog.entities,...reportState.restoredAsns.filter(asn=>!catalog.entities.some(item=>String(item.asn)===asn)).map(asn=>({asn}))]) {
      const asn = String(entity.asn);
      const label = reportText('label', '', 'network-option');
      label.dataset.search = [asn, entity.name, entity.organization].filter(Boolean).join(' ').toLocaleLowerCase();
      const input = document.createElement('input');
      input.type = 'checkbox'; input.value = asn; input.checked = chosen.has(asn);
      input.addEventListener('change', updateNetworkCount);
      const description = reportText('span');
      description.append(reportText('strong', 'AS' + asn.replace(/^AS/i, '') + (entity.name ? ' · ' + entity.name : '')));
      if (entity.organization && entity.organization !== entity.name) description.append(reportText('small', entity.organization));
      label.append(input, description);
      reportUi['network-options'].append(label);
    }
    reportState.catalogKey = key;
    filterNetworks();
  }
  for (const id of ['reference-start', 'reference-end', 'comparison-start', 'comparison-end']) {
    reportUi[id].min = scope.start.slice(0, 16);
    reportUi[id].max = scope.end.slice(0, 16);
  }
  if (!reportState.formInitialized) {
    for (const window of ['reference', 'comparison']) {
      for (const end of ['start', 'end']) {
        const value = catalog.defaults?.[window]?.[end];
        if (value) reportUi[window + '-' + end].value = value.slice(0, 16);
      }
    }
    reportState.formInitialized = true;
  }
  updateReportMode();
  updateRunSummary();
}

function updateReportMode() {
  const windows = reportMode() === 'windows' && reportState.composerAction!=='revise';
  reportUi['network-fields'].hidden=reportUi['report-network-mode'].value!=='selected';
  reportUi['window-fields'].hidden = !windows;
  for (const id of ['reference-start', 'reference-end', 'comparison-start', 'comparison-end']) reportUi[id].required = windows;
  reportUi['network-requirement'].textContent = '可选，最多 8 个；不选则分析国家';
  reportUi['network-hint'].textContent = windows ? '选择需要与全国观测同期比较的网络。' : '可选择报告中需要重点讨论的网络。';
}

function updateNetworkCount() {
  reportState.restoredAsns=[...reportUi['network-options'].querySelectorAll('input:checked')].map(input=>input.value);
  reportUi['network-count'].textContent = `已选 ${reportUi['network-options'].querySelectorAll('input:checked').length} 个`;
}

function filterNetworks() {
  const query = reportUi['network-search'].value.trim().toLocaleLowerCase();
  let visible = 0;
  for (const label of reportUi['network-options'].querySelectorAll('label')) {
    label.hidden = !label.dataset.search.includes(query);
    if (!label.hidden) visible++;
  }
  reportUi['network-search-empty'].hidden = visible !== 0;
  updateNetworkCount();
}

function updateRunSummary() {
  const limits=reportState.config?.limits;
  reportUi['report-run-hint'].textContent=reportState.composerAction==='revise'?'修改另建版本，原稿保留 · 可随时停止':'确认后开始生成 · 可随时停止';
  const authorCalls=limits?.maxCalls??32,totalMinutes=Math.ceil((limits?.timeoutSeconds??1200)/60),investigation=limits?.investigation;
  const stages=investigation?.configured
    ? `作者每次生成或修正最多 ${authorCalls} 次模型请求。首稿匹配到已保存的事件证据时，会先进行调查，最多 ${investigation.maxCalls} 次、${Math.ceil(investigation.timeoutSeconds/60)} 分钟。此类首稿合计理论上限 ${limits.maxTotalCalls??authorCalls+investigation.maxCalls} 次，调查和写作共用 ${totalMinutes} 分钟总时限。未匹配事件的概览和修正不增加调查次数。`
    : `作者每次生成或修正最多 ${authorCalls} 次模型请求、${totalMinutes} 分钟。`;
  reportUi['run-limit-summary'].textContent=stages+'反复读取或持续没有写作进展时会停止并保留记录。';
}

function reportControls() {
  const configured = reportState.configReady && reportState.config?.configured;
  const busy = reportBusy();
  composerControls();
  reportUi['refresh-reports'].disabled = reportState.refreshing;
  reportUi['service-unavailable'].hidden = Boolean(configured);
  reportUi['service-unavailable'].textContent = reportState.configReady
    ? (reportState.config?.reason || '报告服务尚未配置，历史报告仍可查看。')
    : reportState.refreshing ? '正在确认报告服务；确认成功后可创建报告。' : reportState.configError || '报告服务暂时无法连接，请重试。';
  reportUi['retry-report-config'].hidden=Boolean(configured)||reportState.refreshing;
  reportUi['active-report-note'].hidden = !busy;
  reportUi['active-report-text'].textContent = '已有一份报告正在生成，完成后可开始下一份。';
  reportUi['view-active-report'].hidden = !activeJobId();
  const job = reportState.detail;
  reportUi['cancel-report'].hidden = !job || !activeStates.has(job.state);
  reportUi['cancel-report'].disabled = reportState.mutating || !reportState.configReady;
  const confirmed = job?.review?.confirmedErrors;
  const canCorrect = job?.state === 'revision_required' && Array.isArray(confirmed) && confirmed.length > 0
    && job.correctionRound < correctionLimit();
  reportUi['correction-actions'].hidden = !canCorrect;
  reportUi['correct-report'].disabled = !configured || busy || reportState.mutating;
  if (canCorrect) reportUi['correction-hint'].textContent = `仅修正确认错误。每轮受同样的运行限制保护，还可修正 ${correctionLimit() - job.correctionRound} 轮。`;
  const activeId=activeJobId(), displayed=reportState.jobs.find(item=>item.id===activeId) || reportState.detail;
  window.dispatchEvent(new CustomEvent('domeye-report-change',{detail:{
    ready:reportState.configReady,configured:Boolean(configured),busy:Boolean(busy || reportState.mutating), id:activeId || displayed?.id || null,
    label:displayed ? `${displayed.title || '事件报告'} · ${stateNames[displayed.state] || '状态待确认'}` : reportState.mutating ? '报告正在提交…' : '',
  }}));
}

function paintReportHistory() {
  const target = reportUi['report-history'];
  target.replaceChildren();
  const matches = (job, filter) => filter === 'all' || (filter === 'active' ? activeStates.has(job.state)
    : filter === 'released' ? job.state === 'released' : attentionStates.has(job.state) || job.state === 'awaiting_review');
  reportUi['report-history-total'].textContent = reportState.historyReady && reportState.historyCategory==='routing' ? String(reportState.jobs.length)+' 份' : '—';
  document.getElementById('report-category-title').textContent=reportState.historyCategory==='scheduled'?'定时数据报告':'路由异常报告';
  for (const filter of ['all', 'active', 'released', 'attention']) {
    reportUi['report-count-' + filter].textContent = reportState.historyReady && reportState.historyCategory==='routing' ? String(reportState.jobs.filter(job => matches(job, filter)).length) : '—';
    reportUi['report-filter-' + filter].setAttribute('aria-pressed', String(reportState.historyFilter === filter));
  }
  if (reportState.historyError) target.append(reportText('p', reportState.historyError, 'history-empty error'));
  if (!reportState.historyReady && !reportState.historyError) target.append(reportText('p', '正在读取报告记录…', 'history-empty'));
  if (reportState.historyReady && !reportState.jobs.length) target.append(reportText('p', '还没有报告。可从对话输入框生成。', 'history-empty'));
  if(reportState.historyCategory==='scheduled'){target.append(reportText('p','定时报告未接入','history-empty'));return;}
  const query = reportState.historyQuery.trim().toLocaleLowerCase();
  const jobs = reportState.jobs.filter(job => matches(job, reportState.historyFilter)
    && [job.title, job.id, ...(job.task?.asns || []).map(asn => 'AS' + String(asn).replace(/^AS/i, ''))].join(' ').toLocaleLowerCase().includes(query));
  if (reportState.historyReady && reportState.jobs.length && !jobs.length) target.append(reportText('p', '没有匹配的报告', 'history-empty'));
  for (const job of jobs) {
    const card = reportText('article', '', 'report-card');
    if (reportState.selectedId === job.id) card.setAttribute('aria-current', 'true');
    const heading = reportText('div', '', 'report-card-heading');
    const symbol = reportText('span', String(reportState.jobs.indexOf(job)+1).padStart(2,'0'), 'report-card-symbol');
    symbol.setAttribute('aria-hidden', 'true');
    const button = reportText('button', job.title || '事件报告', 'report-card-title');
    button.type = 'button';button.title=job.title || '事件报告';
    const status = stateNames[job.state] || '状态待确认';
    const state = reportText('span', status, 'report-card-state ' + (job.state === 'released' ? 'complete' : activeStates.has(job.state) ? 'active' : 'attention'));
    button.addEventListener('click', () => openReports(job.id));
    heading.append(symbol, button, state);
    card.append(heading);
    const asns = (job.task?.asns || []).map(asn => 'AS' + String(asn).replace(/^AS/i, ''));
    const mode = job.task?.mode === 'windows' ? '时段对比' : job.task?.mode === 'full' ? '全时段分析' : '路由分析';
    const scope = reportText('p', '', 'report-card-scope');
    scope.append(reportText('span', mode), document.createTextNode(asns.length ? asns.join(' · ') : 'BGP 路由观测'));
    card.append(scope);
    if (job.summary) card.append(reportText('p', job.summary, 'report-card-summary'));
    const footer = reportText('div', '', 'report-card-footer');
    footer.append(reportText('time', localTime(job.createdAt)));
    const actions = reportText('div', '', 'report-card-actions');
    const download = job.state === 'released' ? safeReportUrl(job.downloadUrl, job, 'download') : null;
    const open = reportText('button', '查看 ›');
    open.type = 'button';
    open.setAttribute('aria-label', '查看' + (job.title || '事件报告'));
    open.addEventListener('click', () => openReports(job.id));
    actions.append(open);
    if (download) {
      const link = reportText('a', '下载', 'report-card-download');
      link.href = download;
      link.setAttribute('download', '');
      link.setAttribute('aria-label', '下载' + (job.title || '事件报告'));
      actions.append(link);
    }
    footer.append(actions); card.append(footer);
    target.append(card);
  }
}

function findingGroup(title, findings, errors = false) {
  const group = reportText('details', '', 'review-group' + (errors ? ' errors' : ''));
  group.open = errors && findings.length > 0;
  group.append(reportText('summary', `${title} · ${findings.length} 项`));
  const list = reportText('ul');
  for (const finding of findings) {
    const item = reportText('li', '', errors ? 'review-error' : '');
    if (errors && finding && typeof finding === 'object') {
      item.append(reportText('strong', finding.statement || '确认错误'));
      for (const [key, label] of [['location', '位置'], ['evidence', '依据'], ['correction', '修正意见']]) {
        if (finding[key]) {
          const paragraph = reportText('p');
          paragraph.append(reportText('span', label, 'finding-label'), document.createTextNode(String(finding[key])));
          item.append(paragraph);
        }
      }
    } else item.textContent = typeof finding === 'string' ? finding : '审阅条目格式待确认';
    list.append(item);
  }
  group.append(list);
  return group;
}

function paintReview(job) {
  const review = job.review;
  reportUi['review-findings'].replaceChildren();
  reportUi['review-meta'].textContent = review ? [review.reviewer, review.reviewedAt ? localTime(review.reviewedAt) : ''].filter(Boolean).join(' · ') : '';
  if (!review) {
    reportUi['review-summary'].textContent = job.state === 'awaiting_review'
      ? '报告已提交，等待独立审阅。审阅完成后将在这里更新结论。'
      : '暂无独立审阅记录。';
    return;
  }
  const confirmed = Array.isArray(review.confirmedErrors) ? review.confirmedErrors : null;
  const omissions = Array.isArray(review.omissions) ? review.omissions : null;
  const unverified = Array.isArray(review.unverified) ? review.unverified : null;
  if (!confirmed || !omissions || !unverified) {
    reportUi['review-summary'].textContent = '审阅记录不完整，结论待确认。';
    return;
  }
  reportUi['review-summary'].textContent = confirmed.length
    ? `发现 ${confirmed.length} 处确认错误。${job.correctionRound >= correctionLimit() ? '已用完自动修正轮次，请由审阅人员继续处理。' : '可按审阅意见修正后再次审阅。'}`
    : (job.state === 'released' ? '本次审阅没有剩余的确认错误，报告已通过。' : '审阅记录未列出确认错误，是否通过仍以任务记录为准。');
  if (review.scope) reportUi['review-findings'].append(reportText('p', '审阅范围：' + review.scope, 'field-hint'));
  if (confirmed.length) reportUi['review-findings'].append(findingGroup('确认错误', confirmed, true));
  reportUi['review-findings'].append(findingGroup('缺漏记录', omissions), findingGroup('未核验事项', unverified));
}

// 报告只能指向当前任务的同源资产；iframe 允许读取图像状态，但绝不允许执行脚本。
function safeReportUrl(value, job, kind = 'asset') {
  if (typeof value !== 'string' || !value || value.startsWith('//')) return null;
  let parsed;
  try { parsed = new URL(value, location.origin); } catch { return null; }
  if (parsed.origin !== location.origin || parsed.search || parsed.hash) return null;
  const base = '/api/reports/' + encodeURIComponent(job.id);
  if (kind === 'download') return parsed.pathname === base + '/download' ? parsed.pathname : null;
  if (!parsed.pathname.startsWith(base + '/assets/')) return null;
  let path;
  try { path = decodeURIComponent(parsed.pathname.slice((base + '/assets/').length)); } catch { return null; }
  if (!path || path.split('/').some(part => !part || part === '.' || part === '..' || /[\\\u0000-\u001f]/.test(part))) return null;
  return parsed.pathname;
}

function assetLabel(asset) {
  return String(asset.path || '').split('/').at(-1).replace(/\.(png|svg|jpe?g|webp)$/i, '') || '图件';
}

function previewVersionLabel(job) {
  return job?.state === 'released' ? '审阅通过的版本' : submittedStates.has(job?.state)
    ? '已提交版本 · 当前版本待审阅' : '上一已提交版本 · 本轮尚未提交';
}

function paintReportAssets(job) {
  const assets = Array.isArray(job.assets) ? job.assets : [];
  const preview = safeReportUrl(job.previewUrl, job);
  const downloads = reportUi['report-downloads'];
  downloads.replaceChildren();
  if (job.state === 'released') {
    // 完整离线交付优先使用图文包；网页版保持同源访问，避免单独保存 HTML 后断图。
    const candidates = [
      ['下载报告与图件', job.downloadUrl, 'download'],
      ['打开网页版', job.previewUrl, 'asset', true],
      ['下载正文', job.markdownUrl, 'asset'],
    ];
    for (const [label, url, kind, openInNewTab] of candidates) {
      const safe = safeReportUrl(url, job, kind);
      if (!safe) continue;
      const link = reportText('a', label);
      link.href = safe;
      if (openInNewTab) { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
      else link.setAttribute('download', '');
      downloads.append(link);
    }
  }
  downloads.hidden = downloads.childElementCount === 0;
  reportUi['preview-note'].textContent = preview ? previewVersionLabel(job) : '尚无已提交版本 · 尚未进入审阅';
  // 修正轮次在排队时已增加；只有进入待审才保存新稿。公开响应不含版本摘要。
  const key = job.id + ':' + (job.correctionRound ?? '') + ':' + (submittedStates.has(job.state) ? 'submitted' : 'retained') + ':' + (preview || '');
  if (reportState.previewKey !== key) {
    reportState.previewKey = key;
    reportState.previewLoading = Boolean(preview);
    reportUi['preview-error'].hidden = true;
    reportUi['report-preview'].hidden = !preview;
    reportUi['preview-empty'].hidden = Boolean(preview);
    if (preview) {
      reportUi['preview-empty'].textContent = '正在读取图文报告…';
      reportUi['preview-note'].textContent = '正在读取图文报告…';
      reportUi['report-preview'].src = preview;
    } else {
      reportUi['report-preview'].removeAttribute('src');
      reportUi['preview-empty'].textContent = job.previewUrl ? '报告预览地址不符合当前任务的资产范围。' : '报告尚未提交。生成或修正完成后可在此预览。';
    }
  }
  if (reportState.previewLoading) reportUi['preview-note'].textContent = '正在读取图文报告…';
  const figures = assets.filter(asset => /^image\//.test(asset.contentType || '') && safeReportUrl(asset.url, job));
  reportUi['figure-links'].replaceChildren();
  for (const asset of figures) {
    const link = reportText('a', assetLabel(asset));
    link.href = safeReportUrl(asset.url, job); link.target = '_blank'; link.rel = 'noopener noreferrer';
    reportUi['figure-links'].append(link);
  }
  reportUi['report-figures'].hidden = figures.length === 0;
  if (preview && reportUi['report-preview'].contentDocument?.readyState === 'complete') checkReportPreview();
}

function paintReportDetail(job) {
  reportState.detail = job;
  reportUi['page-title'].textContent = '报告阅读';
  document.getElementById('reader-empty').hidden=true;
  reportUi['report-detail'].hidden = false;
  reportUi['detail-title'].textContent = job.title || '事件报告';
  document.getElementById('reader-context').textContent=job.title || '事件报告';
  reportUi['report-detail'].classList.toggle('released',job.state==='released');
  const readerDownload=document.getElementById('reader-download');
  const download=job.state==='released'?safeReportUrl(job.downloadUrl,job,'download'):null;
  readerDownload.hidden=!download;
  if(download)readerDownload.setAttribute('href',download);else readerDownload.removeAttribute('href');
  reportUi['detail-mode'].textContent = job.task?.mode === 'windows' ? '两窗比较报告' : job.task?.mode === 'full' ? '全期观察报告' : '事件报告';
  reportUi['detail-time'].textContent = '创建于 ' + localTime(job.createdAt) + ' · 更新于 ' + localTime(job.updatedAt)+(job.dataVersion?' · 来源版本 '+job.dataVersion:job.dataSource==='unified'?' · 统一数据版本尚未确认':' · 历史保存的来源，详见报告依据');
  reportUi['detail-state'].textContent = stateNames[job.state] || '状态待确认';
  reportUi['detail-state'].className = 'state-badge' + (attentionStates.has(job.state) ? ' warning' : job.state === 'awaiting_review' ? ' neutral' : '');
  reportUi['job-progress'].classList.toggle('warning', attentionStates.has(job.state));
  reportUi['job-progress'].hidden=job.state==='released';
  reportUi['job-summary'].textContent = job.summary || ({
    queued: '已接收任务，等待开始。', running: '正在分析数据并生成报告。', awaiting_review: '报告已生成，等待独立审阅。',
    revision_required: '审阅发现确认错误，等待修正。', released: '报告已通过审阅。', failed: '生成未完成，失败记录已保留。', cancelled: '任务已停止，已有记录已保留。',
  }[job.state] || '任务状态待确认，请刷新记录。');
  reportUi['job-calls'].textContent = Number.isInteger(job.usage?.calls) ? `${job.usage.calls} 次` : '未知';
  // 生成和停止收尾尚未汇总费用时保留核算中；历史导入只说明本次没有新增调用费用。
  const accountingPending = activeStates.has(job.state) || (job.state === 'cancelled'
    && reportState.config?.busy && reportState.config?.activeJobId === job.id);
  const historicalImport = job.origin === 'historical_import';
  reportUi['job-cost'].textContent = accountingPending && !historicalImport ? '核算中' : job.usage?.uncertain ? '未知' : money(job.usage?.costCny);
  reportUi['job-round'].textContent = Number.isInteger(job.correctionRound) ? `${job.correctionRound} / ${correctionLimit()}` : '未知';
  reportUi['usage-note'].textContent = historicalImport ? '本次导入未新增模型费用。'
    : accountingPending ? '任务结束后更新参考费用，最终扣费以服务账单为准。'
      : job.usage?.uncertain ? '用量记录不完整，无法确定总费用；最终扣费以服务账单为准。'
        : '参考费用按记录用量和固定费率估算，最终扣费以服务账单为准。';
  if(reportState.previewKey?.split(':')[0]!==job.id)document.getElementById('report-evidence-panel').open=job.state==='revision_required';
  paintReview(job);
  paintReportAssets(job);
  if(reportDialog.open)notifyReader();
  reportControls();
}

async function openReport(id, { quiet = false } = {}) {
  const version = ++reportState.detailVersion;
  reportState.selectedId = id;
  if (!quiet) {
    showReportDialog();
    reportNotice();
    reportUi['page-title'].textContent = '报告阅读';
    document.getElementById('reader-context').textContent='正在读取报告…';
    const download=document.getElementById('reader-download');download.hidden=true;download.removeAttribute('href');
    reportUi['detail-title'].textContent = '正在读取报告…';
    document.getElementById('reader-empty').hidden=true;
    reportUi['report-detail'].hidden = true;
    reportLocation(id);
  }
  paintReportHistory();
  try {
    const job = validJob(await reportApi('/api/reports/' + encodeURIComponent(id)));
    if (version !== reportState.detailVersion || id !== reportState.selectedId) return;
    paintReportDetail(job);
  } catch (error) {
    if (version === reportState.detailVersion) reportNotice('报告暂时无法读取：' + error.message);
  }
}

// 后台页面暂停轮询；生成中更及时更新，审阅等待和历史查看降低刷新频率。
function scheduleReports() {
  clearTimeout(reportState.poll); reportState.poll = null;
  if (document.hidden || (!reportDialog.open && !reportBusy() && !reportState.mutating && !reportState.composerAction)) return;
  const awaiting = reportState.jobs.some(job => job.state === 'awaiting_review' || job.state === 'revision_required');
  const delay = !reportState.configReady || reportState.historyError ? 15000 : reportBusy() ? 4000 : awaiting ? 15000 : 30000;
  reportState.poll = setTimeout(() => refreshReports(), delay);
}

function refreshReports() {
  if (reportState.refreshing) return reportState.refreshPromise;
  reportState.refreshing = true; reportControls();
  reportState.refreshPromise = readReports();
  return reportState.refreshPromise;
}

async function readReports() {
  try {
    const [configResult, jobsResult] = await Promise.allSettled([reportApi('/api/reports/config'), reportApi('/api/reports')]);
    const errors = [];
    if (configResult.status === 'fulfilled') {
      try {
        const config = configResult.value;
        if (typeof config.configured !== 'boolean' || !config.limits || !Number.isInteger(config.limits.maxCalls) || !Number.isFinite(config.limits.timeoutSeconds)) throw new Error('报告服务配置不完整。');
        configureReportForm(config);
        reportState.config = config; reportState.configReady = true; reportState.configError='';updateRunSummary();
      } catch (error) { reportState.configReady = false; reportState.configError=error.message; errors.push(error.message); }
    } else { reportState.configReady = false; reportState.configError='报告服务暂时无法连接：'+configResult.reason.message; errors.push(reportState.configError); }
    if (jobsResult.status === 'fulfilled') {
      try {
        if (!Array.isArray(jobsResult.value.jobs)) throw new Error('报告记录格式不完整。');
        reportState.jobs = jobsResult.value.jobs.map(validJob);
        reportState.historyReady = true; reportState.historyError = '';
      } catch (error) { reportState.historyError = error.message; errors.push(error.message); }
    } else {
      reportState.historyError = '报告记录暂时无法读取。'; errors.push(reportState.historyError + jobsResult.reason.message);
    }
    paintReportHistory();
    if (errors.length) reportNotice(errors.join(' '));
    else reportNotice();
    if (reportState.selectedId) await openReport(reportState.selectedId, { quiet: true });
  } finally {
    reportState.refreshing = false;
    reportControls(); scheduleReports();
  }
}

// 中文伪代码：设置仅构造当前会话的请求，不直接调用独立创建接口；默认范围由对话澄清。
function setComposer(action,disabled=false) {
  reportState.composerAction=action;reportState.composerDisabled=disabled;
  composerControls();updateReportMode();updateRunSummary();
}
function composerControls() {
  reportUi['report-fields'].disabled=!reportState.composerAction || reportState.composerDisabled || !reportState.configReady || !reportState.config?.configured || reportBusy() || reportState.mutating;
  reportUi['report-scope-settings'].hidden=reportState.composerAction==='revise';
}
function readReportSettings() {
  return {mode:reportMode(),networkMode:reportUi['report-network-mode'].value||'context',
    asns:[...reportUi['network-options'].querySelectorAll('input:checked')].map(input=>input.value),
    ...Object.fromEntries(['reference-start','reference-end','comparison-start','comparison-end'].map(id=>[id,reportUi[id].value]))};
}
function restoreSettings(value={}) {
  reportUi['report-mode'].value=['full','windows'].includes(value.mode)?value.mode:'context';
  reportUi['report-network-mode'].value=['selected','country'].includes(value.networkMode)?value.networkMode:'context';
  reportState.restoredAsns=Array.isArray(value.asns)?value.asns.filter(asn=>typeof asn==='string'&&/^[0-9]+$/.test(asn)).slice(0,8):[];
  for(const input of reportUi['network-options'].querySelectorAll('input'))input.checked=reportState.restoredAsns.includes(input.value);
  for(const name of ['reference','comparison'])for(const edge of ['start','end'])reportUi[name+'-'+edge].value=value[name+'-'+edge]??reportState.config?.catalog?.defaults?.[name]?.[edge]?.slice(0,16)??'';
  if(reportState.configReady)configureReportForm(reportState.config);
  updateReportMode();updateRunSummary();
}
function reportRequest() {
  if(!reportState.configReady||!reportState.config?.configured)throw new Error('报告服务尚未就绪，请稍后重试。');
  if(reportBusy()||reportState.mutating)throw new Error('已有报告正在生成，请等待完成后再提交。');
  const task={};
  if(reportState.composerAction==='revise')return task;
  const mode=reportMode(),networkMode=reportUi['report-network-mode'].value;
  if(mode!=='context'){
    if(!reportState.config.catalog?.modes?.includes(mode))throw new Error('当前报告类型不可用，请重新选择。');
    task.mode=mode;
  }
  if(networkMode==='country')task.asns=[];
  if(networkMode==='selected'){
    task.asns=[...reportUi['network-options'].querySelectorAll('input:checked')].map(input=>input.value);
    if(!task.asns.length||task.asns.length>8)throw new Error('请选择 1 至 8 个重点网络，或切换为沿用分析对象。');
  }
  if(mode==='windows'){
    const scope=reportState.config.catalog.scope||reportState.config.scope;
    for(const name of ['reference','comparison']){
      const values={};
      for(const edge of ['start','end']){
        const value=reportUi[name+'-'+edge].value;
        if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)||!Number.isFinite(Date.parse(value+':00Z')))throw new Error('请填写完整的 UTC 时间。');
        values[edge]=value+':00Z';
      }
      if(Date.parse(values.start)>=Date.parse(values.end))throw new Error('每个窗口的结束时间必须晚于开始时间。');
      if(Date.parse(values.start)<Date.parse(scope.start)||Date.parse(values.end)>Date.parse(scope.end))throw new Error('所选时间超出已有数据范围。');
      task[name]=values;
    }
  }
  return task;
}
function settingsChanged(){
  updateReportMode();updateRunSummary();
  window.dispatchEvent(new CustomEvent('domeye-report-settings',{detail:readReportSettings()}));
}

async function mutateReport(path, payload = {}) {
  if (reportState.mutating) return;
  reportState.mutating = true; reportControls(); reportNotice();
  let failure = '';
  try {
    const job = validJob(await reportApi(path, payload));
    reportState.jobs = [job, ...reportState.jobs.filter(item => item.id !== job.id)];
    reportState.selectedId = job.id; reportState.detailVersion++;
    reportLocation(job.id);
    paintReportHistory(); paintReportDetail(job);
  } catch (error) {
    failure = error.message;
  } finally {
    // 先等待已有读取，再重新确认提交后的状态；超时请求不能留下重复付费窗口。
    if (reportState.refreshing) await reportState.refreshPromise;
    await refreshReports();
    reportState.mutating = false; reportControls();
    if (failure) reportNotice(failure);
  }
}

// 等正文及其中图像加载完成后再确认预览；缺图保留为可见问题。
function checkReportPreview() {
  const frame = reportUi['report-preview'];
  if (reportState.previewLoading || frame.hidden || !frame.getAttribute('src')) return;
  const key = reportState.previewKey;
  const job = reportState.detail;
  try {
    const doc = frame.contentDocument;
    if (!doc || doc.contentType !== 'text/html' || !doc.body || !doc.body.textContent.trim()) throw new Error('报告正文尚未成功显示，请刷新重试。');
    const expected = (job?.assets || []).some(asset => /^image\//.test(asset.contentType || ''));
    const images = [...doc.images];
    const inspect = () => {
      if (key !== reportState.previewKey) return;
      if (images.some(image => !image.complete)) return;
      const broken = images.filter(image => image.naturalWidth === 0);
      const problem = broken.length ? `${broken.length} 张图未能加载，请刷新或查看下方图件。` : expected && !images.length ? '报告已有图件，但正文尚未嵌入图片；可从下方打开图件。' : '';
      reportUi['preview-error'].textContent = problem;
      reportUi['preview-error'].hidden = !problem;
      reportUi['preview-note'].textContent = (problem ? '正文已加载 · 图件展示待确认' : `正文已加载${images.length ? ' · ' + images.length + ' 张图已显示' : ''}`) + (reportState.detail?.state==='released' ? '' : ' · ' + previewVersionLabel(reportState.detail));
    };
    for (const image of images) {
      if (!image.complete) { image.addEventListener('load', inspect, { once: true }); image.addEventListener('error', inspect, { once: true }); }
    }
    inspect();
  } catch (error) {
    reportUi['preview-error'].textContent = error.message || '图文预览暂时无法确认，请刷新重试。';
    reportUi['preview-error'].hidden = false;
  }
}

reportUi['refresh-reports'].addEventListener('click', () => refreshReports());
reportUi['report-history-search'].addEventListener('input', () => { reportState.historyQuery = reportUi['report-history-search'].value; paintReportHistory(); });
for (const filter of ['all', 'active', 'released', 'attention']) {
  reportUi['report-filter-' + filter].addEventListener('click', () => { reportState.historyFilter = filter; paintReportHistory(); });
}
reportUi['retry-report-config'].addEventListener('click', () => refreshReports());
reportUi['view-active-report'].addEventListener('click', () => { const id = activeJobId(); if (id) openReport(id); });
reportUi['report-fields'].addEventListener('input',settingsChanged);
reportUi['report-fields'].addEventListener('change',settingsChanged);
reportUi['network-search'].addEventListener('input', filterNetworks);
reportUi['cancel-report'].addEventListener('click', () => {
  const job = reportState.detail;
  if (!reportState.mutating && job && activeStates.has(job.state)) mutateReport('/api/reports/' + encodeURIComponent(job.id) + '/cancel');
});
reportUi['correct-report'].addEventListener('click', () => {
  const job = reportState.detail;
  if (!reportState.mutating && !reportBusy() && reportState.configReady && job?.state === 'revision_required'
      && job.review?.confirmedErrors?.length && job.correctionRound < correctionLimit()) {
    mutateReport('/api/reports/' + encodeURIComponent(job.id) + '/correct');
  }
});
reportUi['report-preview'].addEventListener('load', () => { reportState.previewLoading = false; checkReportPreview(); });
document.addEventListener('visibilitychange', () => {
  clearTimeout(reportState.poll); reportState.poll = null;
  if (!document.hidden) refreshReports();
});
window.addEventListener('pagehide', () => { clearTimeout(reportState.poll); reportState.poll = null; });
document.getElementById('close-reports').addEventListener('click',()=>closeReports());
document.getElementById('report-evidence').addEventListener('click',()=>{const panel=document.getElementById('report-evidence-panel');panel.open=true;panel.scrollIntoView({block:'start',behavior:'smooth'});});
document.getElementById('revise-open-report').addEventListener('click',()=>{if(reportState.detail)window.dispatchEvent(new CustomEvent('domeye-revise-report',{detail:reportState.detail}));});
if(reportState.selectedId)showReportDialog();
else if(new URLSearchParams(location.search).get('report')==='new'){history.replaceState(null,'','/');window.dispatchEvent(new CustomEvent('domeye-compose-report'));}
window.dispatchEvent(new CustomEvent('domeye-reports-ready'));
refreshReports();

for(const category of ['routing','scheduled'])document.getElementById('report-category-'+category).addEventListener('click',()=>{
  reportState.historyCategory=category;
  for(const name of ['routing','scheduled'])document.getElementById('report-category-'+name).setAttribute('aria-pressed',String(name===category));
  paintReportHistory();
});
