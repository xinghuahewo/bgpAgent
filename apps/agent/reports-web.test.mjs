import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('./web/reports.js', import.meta.url), 'utf8');
const html = await readFile(new URL('./web/index.html', import.meta.url), 'utf8');
const scope = { collector: 'rrc25', country: 'IR', start: '2026-02-27T00:00:00Z', end: '2026-03-06T00:35:00Z', timezone: 'UTC' };
const configuration = () => ({ configured: true, busy: false, activeJobId: null, scope,
  limits: { maxCalls:32, maxCorrectionRounds: 2, timeoutSeconds: 1200 },
  catalog: { scope, entities: [{ asn: '43754', name: 'ASIATECH', organization: 'Asiatech Data Transmission' }], modes: ['full', 'windows'],
    defaults: { reference: { start: '2026-02-27T00:00:00Z', end: '2026-02-27T06:00:00Z' }, comparison: { start: '2026-02-28T09:00:00Z', end: '2026-02-28T15:00:00Z' } } } });
const job = (state = 'awaiting_review', id = 'report-one') => ({ id, state, title: '伊朗 BGP 观测报告',
  createdAt: '2026-10-08T12:00:00Z', updatedAt: '2026-10-08T12:00:00Z', task: { mode: 'full', asns: [] },
  correctionRound: 0, maxCostCny: 2, usage: { costCny: 0.8, calls: 3, uncertain: false }, summary: '', review: null,
  assets: [], previewUrl: null, markdownUrl: null, downloadUrl: null });
const flush = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

// 使用小型 DOM 与 HTTP 夹具验证交互；不访问业务数据、模型或真实浏览器。
async function fixture({ config = configuration(), jobs = [], request } = {}) {
  const nodes = new Map(), timers = new Map(), listeners = new Map(), posts = [], locations = [], changes = [], events = [];
  let timerId = 0;
  const element = (tag = 'div') => {
    let content = '';
    const attributes = new Map(), handlers = new Map(), classes = new Set();
    const node = {
      tag, children: [], dataset: {}, value: '', checked: false, disabled: false, hidden: false, navigations: [],
      classList: { toggle(name, on) { if (on) classes.add(name); else classes.delete(name); }, add(name) { classes.add(name); }, remove(name) { classes.delete(name); } },
      addEventListener(name, handler) { handlers.set(name, handler); },
      focus() {}, scrollIntoView() {}, getClientRects(){return [1];},
      showModal() { this.open = true; }, close() { this.open = false; handlers.get('close')?.(); },
      async dispatch(name) { return handlers.get(name)?.({ preventDefault() {} }); },
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { content = ''; this.children = items; },
      setAttribute(name, value) { attributes.set(name, String(value)); },
      getAttribute(name) { return attributes.get(name) ?? null; },
      removeAttribute(name) { attributes.delete(name); },
      get src() { return attributes.get('src'); }, set src(value) { attributes.set('src', value); this.navigations.push(value); },
      get textContent() { return content + this.children.map(child => child.textContent).join(''); },
      set textContent(value) { content = String(value); this.children = []; },
      get childElementCount() { return this.children.length; },
      querySelectorAll(selector) {
        const nested = this.children.flatMap(child => [child, ...child.querySelectorAll('*')]);
        if (selector === '*') return nested;
        if (selector === 'input:checked') return nested.filter(child => child.tag === 'input' && child.checked);
        return nested.filter(child => child.tag === selector);
      },
    };
    return node;
  };
  for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) nodes.set(id, element());
  const modes = ['full', 'windows'].map(value => { const input = element('input'); input.value = value; input.checked = value === 'full'; return input; });
  const data = { config, jobs };
  const context = {
    URL, URLSearchParams, AbortController,
    location: { origin: 'https://query.example.test', search: '' }, history: { replaceState(_state, _title, url) { locations.push(url); } },
    CustomEvent: class { constructor(type, options={}) { this.type=type; this.detail=options.detail; } },
    setTimeout(callback, delay) { timers.set(++timerId, { callback, delay }); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    document: { hidden: false, getElementById: id => nodes.get(id), createElement: element,
      createTextNode(value) { const text = element('#text'); text.textContent = value; return text; },
      querySelector: () => modes.find(input => input.checked), querySelectorAll: () => modes,
      addEventListener(name, handler) { listeners.set(name, handler); } },
    window: { matchMedia:()=>({matches:false,addEventListener(){}}), addEventListener() {}, dispatchEvent(event) { events.push(event);if(event.type==='domeye-report-change')changes.push(event.detail); } },
    fetch: async (path, options = {}) => {
      if (options.method === 'POST') posts.push({ path, value: JSON.parse(options.body) });
      let result = await request?.(path, options, data);
      if (result instanceof Error) throw result;
      if (result === undefined) {
        if (path === '/api/reports/config') result = data.config;
        else if (path === '/api/reports') result = { jobs: data.jobs };
        else result = data.jobs.find(item => path === '/api/reports/' + item.id);
      }
      return result?.response || { ok: true, json: async () => result };
    },
  };
  runInNewContext(source + '\nglobalThis.check={reportState,refreshReports,mutateReport,openReport,closeReports,reportRequest,restoreSettings,readReportSettings,setComposer,safeReportUrl,paintReportDetail,checkReportPreview};', context);
  await flush();
  return { context, check: context.check, nodes, modes, data, posts, timers, listeners, element, locations, changes, events };
}

test('报告状态和关键词组合筛选，刷新保留筛选并更新各状态数量', async () => {
  const running={...job('running','active-one'),title:'AS4134 路由变化',task:{mode:'full',asns:['4134']}};
  const ready={...job('released','done-one'),title:'伊朗事件分析'};
  const review={...job('awaiting_review','review-one'),title:'待审报告'};
  const f=await fixture({jobs:[running,ready,review]});
  assert.equal(f.nodes.get('report-count-all').textContent,'3');
  assert.equal(f.nodes.get('report-count-active').textContent,'1');
  assert.equal(f.nodes.get('report-count-released').textContent,'1');
  assert.equal(f.nodes.get('report-count-attention').textContent,'1');
  await f.nodes.get('report-filter-active').dispatch('click');
  assert.match(f.nodes.get('report-history').textContent,/AS4134/);
  assert.doesNotMatch(f.nodes.get('report-history').textContent,/伊朗事件分析|待审报告/);
  f.nodes.get('report-history-search').value='as4134';
  await f.nodes.get('report-history-search').dispatch('input');
  f.data.jobs=[{...running,state:'released'},ready,review];
  await f.check.refreshReports();
  assert.equal(f.nodes.get('report-filter-active').getAttribute('aria-pressed'),'true');
  assert.match(f.nodes.get('report-history').textContent,/没有匹配/);
  await f.nodes.get('report-filter-released').dispatch('click');
  assert.match(f.nodes.get('report-history').textContent,/AS4134/);
  assert.doesNotMatch(f.nodes.get('report-history').textContent,/伊朗事件分析/);
});

test('报告卡片只为已发布报告提供同源下载，未发布和跨源地址没有下载入口', async () => {
  const good={...job('released','done-one'),downloadUrl:'/api/reports/done-one/download'};
  const pending={...job('running','active-one'),downloadUrl:'/api/reports/active-one/download'};
  const unsafe={...job('released','external-one'),downloadUrl:'https://elsewhere.test/report.zip'};
  const f=await fixture({jobs:[good,pending,unsafe]});
  const links=f.nodes.get('report-history').querySelectorAll('a');
  assert.equal(links.length,1);
  assert.equal(links[0].href,'/api/reports/done-one/download');
  assert.equal(f.posts.length,0);
});

test('阅读面板可关闭，迟到的详情不重开；新建入口只切换会话模式', async () => {
  const gate=deferred();let delay=true;
  const f=await fixture({jobs:[job()],request:async path=>{if(path==='/api/reports/report-one'&&delay){await gate.promise;return job();}}});
  f.context.window.domeyeReports.open();assert.equal(f.events.at(-1).type,'domeye-compose-report');assert.equal(f.posts.length,0);
  f.context.window.domeyeReports.open('report-one');await flush();assert.equal(f.nodes.get('report-dialog').open,true);
  await f.nodes.get('close-reports').dispatch('click');assert.equal(f.locations.at(-1),'/');
  delay=false;gate.resolve();await flush();await flush();
  assert.equal(f.nodes.get('report-dialog').open,false);assert.equal(f.posts.length,0);
  assert.equal(f.nodes.get('detail-state').textContent,'待审阅');
});

test('未配置、离线和任务繁忙均阻止报告提交；历史失败不冒充空记录',async()=>{
  const config=configuration();config.configured=false;config.reason='尚未绑定报告数据。';
  const unavailable=await fixture({config});unavailable.check.setComposer('create');
  assert.equal(unavailable.nodes.get('report-fields').disabled,true);assert.match(unavailable.nodes.get('service-unavailable').textContent,/尚未绑定/);
  assert.throws(()=>unavailable.check.reportRequest(),/尚未就绪/);assert.equal(unavailable.posts.length,0);
  const failed=await fixture({request:path=>path==='/api/reports'?new Error('离线'):undefined});
  assert.match(failed.nodes.get('report-history').textContent,/无法读取/);assert.doesNotMatch(failed.nodes.get('report-history').textContent,/还没有报告/);
  const busy=await fixture({jobs:[job('running')]});busy.check.setComposer('create');
  assert.equal(busy.nodes.get('report-fields').disabled,true);assert.throws(()=>busy.check.reportRequest(),/已有报告/);
});

test('观察范围按实际国家展示，未选国家不默认伊朗',async()=>{
  const config=configuration();config.scope={...scope,country:'TR'};config.catalog.scope=config.scope;
  const tr=await fixture({config});assert.match(tr.nodes.get('page-subtitle').textContent,/土耳其/);assert.doesNotMatch(tr.nodes.get('page-subtitle').textContent,/伊朗/);
  config.scope={...scope,country:null};config.catalog.scope=config.scope;config.catalog.entities=[];
  const pending=await fixture({config});assert.match(pending.nodes.get('page-subtitle').textContent,/国家待选择/);
});

test('运行限制区分额外调查与作者调用，两个阶段共用总时限且兼容旧配置',async()=>{
  const config=configuration();config.limits.maxTotalCalls=64;config.limits.investigation={configured:true,maxCalls:32,timeoutSeconds:900,maxOutputTokens:32768,contextBytes:131072};
  const f=await fixture({config}),text=f.nodes.get('run-limit-summary').textContent;
  assert.match(text,/作者每次生成或修正最多 32 次/);assert.match(text,/调查，最多 32 次、15 分钟/);assert.match(text,/理论上限 64 次/);assert.match(text,/共用 20 分钟总时限/);assert.match(text,/未匹配事件的概览和修正不增加调查次数/);
  const legacy=await fixture();assert.match(legacy.nodes.get('run-limit-summary').textContent,/作者每次生成或修正最多 32 次模型请求、20 分钟/);assert.doesNotMatch(legacy.nodes.get('run-limit-summary').textContent,/64|另有调查/);
  config.limits.investigation.configured=false;const disabled=await fixture({config});assert.doesNotMatch(disabled.nodes.get('run-limit-summary').textContent,/64|另有调查/);
});

test('未提交的失败报告显示熔断原因，不显示待审或金额设置',async()=>{
  const failed=job('failed');failed.summary='作者反复读取相同材料且没有写作进展，已停止并保留运行记录。';
  const f=await fixture({jobs:[failed]});await f.check.openReport(failed.id);
  assert.match(f.nodes.get('job-summary').textContent,/反复读取/);
  assert.match(f.nodes.get('preview-note').textContent,/尚未进入审阅/);
  assert.equal(f.nodes.has('report-budget'),false);assert.equal(f.nodes.has('job-budget'),false);
  f.check.restoreSettings({mode:'full',maxCostCny:0.001});f.check.setComposer('create');
  assert.equal(f.check.reportRequest().maxCostCny,undefined);assert.equal(f.check.readReportSettings().maxCostCny,undefined);
});

test('只有繁忙回执而尚无任务标识时继续刷新，解除繁忙后恢复报告输入', async () => {
  const f = await fixture({ config: { ...configuration(), busy: true } });
  assert.equal(f.nodes.get('active-report-note').hidden, false);
  assert.equal(f.nodes.get('view-active-report').hidden, true);
  const polling = [...f.timers.values()].find(timer => timer.delay === 4000);
  assert.ok(polling, '缺少任务标识不能停止核对服务端繁忙状态');
  f.data.config = configuration();
  await polling.callback(); await flush();
  f.check.setComposer('create');
  assert.equal(f.nodes.get('active-report-note').hidden, true);
  assert.equal(f.nodes.get('report-fields').disabled, false);
  assert.equal(f.changes.at(-1).busy, false);
  assert.deepEqual(JSON.parse(JSON.stringify(f.check.reportRequest())), {});
});

test('范围默认沿用对话；显式国家和两窗设置、UTC 时间均校验且无金额设置',async()=>{
  const f=await fixture();f.check.setComposer('create');
  assert.deepEqual(JSON.parse(JSON.stringify(f.check.reportRequest())),{});
  f.nodes.get('report-mode').value='windows';f.nodes.get('report-network-mode').value='country';
  let body=JSON.parse(JSON.stringify(f.check.reportRequest()));
  assert.deepEqual(body.asns,[]);assert.equal(body.reference.start,'2026-02-27T00:00:00Z');assert.equal(body.comparison.end,'2026-02-28T15:00:00Z');
  f.nodes.get('report-network-mode').value='selected';assert.throws(()=>f.check.reportRequest(),/请选择/);
  f.nodes.get('network-options').querySelectorAll('input')[0].checked=true;
  assert.deepEqual([...f.check.reportRequest().asns],['43754']);
  assert.equal(f.nodes.has('report-budget'),false);
  f.nodes.get('comparison-end').value='2026-03-07T00:00';assert.throws(()=>f.check.reportRequest(),/超出已有数据范围/);
});

test('设置按保存值恢复，目录之外的既选 AS 保留；旧预算丢弃且修订不带范围',async()=>{
  const f=await fixture();f.check.setComposer('create');
  f.check.restoreSettings({mode:'full',networkMode:'selected',asns:['65001'],maxCostCny:'1.2'});
  assert.deepEqual([...f.check.reportRequest().asns],['65001']);assert.equal(f.check.reportRequest().mode,'full');
  f.check.setComposer('revise');assert.equal(f.nodes.get('report-scope-settings').hidden,true);
  assert.deepEqual(JSON.parse(JSON.stringify(f.check.reportRequest())),{});
  f.check.restoreSettings();assert.equal(f.check.readReportSettings().mode,'context');assert.equal(f.check.readReportSettings().asns.length,0);
});

test('停止等待期间保持操作锁，服务端仍运行时不能误报已停止',async()=>{
  const gate=deferred();const current=job('running');
  const f=await fixture({jobs:[current],request:async path=>{if(path.endsWith('/cancel')){await gate.promise;return current;}}});
  await f.check.openReport(current.id);
  const stopping=f.nodes.get('cancel-report').dispatch('click');await flush();
  assert.equal(f.nodes.get('cancel-report').disabled,true);await f.nodes.get('cancel-report').dispatch('click');assert.equal(f.posts.length,1);
  gate.resolve();await stopping;await flush();assert.equal(f.nodes.get('detail-state').textContent,'生成中');assert.throws(()=>f.check.reportRequest(),/已有报告/);
});

test('停止与旧状态读取交错，保持操作锁直到回执后的重新读取；失败提示保留',async()=>{
  const gate=deferred();let hold=false;
  const f=await fixture({jobs:[job('running')],request:async(path,options,data)=>{
    if(options.method==='POST'){data.jobs=[job('cancelled')];return {response:{ok:false,json:async()=>({error:'停止回执暂时无法读取。'})}};}
    if(hold&&(path==='/api/reports/config'||path==='/api/reports')){const previous=structuredClone(path==='/api/reports/config'?data.config:{jobs:data.jobs});await gate.promise;return previous;}
  }});
  await f.check.openReport('report-one');hold=true;const reading=f.check.refreshReports();await flush();
  const stopping=f.nodes.get('cancel-report').dispatch('click');await flush();assert.equal(f.nodes.get('cancel-report').disabled,true);
  hold=false;gate.resolve();await reading;await stopping;await flush();
  assert.equal(f.check.reportState.detail.state,'cancelled');assert.match(f.nodes.get('report-notice').textContent,/停止回执/);
});

test('只显示审阅结果，只有确认错误可发起修正，缺漏和未核验不当作失败', async () => {
  const reviewed = job('revision_required');
  reviewed.review = { reviewer: '独立审阅', scope: '数值与图件', confirmedErrors: [{ id: 'E1', location: '第二段', statement: '<script>不执行</script>', evidence: '夹具证据', correction: '按证据修正' }], omissions: ['一个非关键定义未说明'], unverified: ['会话解释待核验'], reviewedAt: '2026-10-08T13:00:00Z' };
  const f = await fixture({ jobs: [reviewed], request: (path, options, data) => path.endsWith('/correct') ? data.jobs[0] : undefined });
  await f.check.openReport(reviewed.id);
  assert.equal(f.nodes.get('correction-actions').hidden, false);
  assert.match(f.nodes.get('review-findings').textContent, /<script>不执行<\/script>/);
  assert.equal(f.nodes.get('review-findings').querySelectorAll('script').length, 0);
  assert.equal(f.nodes.get('report-downloads').hidden, true);
  await f.nodes.get('correct-report').dispatch('click'); await flush();
  assert.deepEqual(f.posts.at(-1), { path: '/api/reports/report-one/correct', value: {} });
  reviewed.correctionRound = 2; f.check.paintReportDetail(reviewed);
  assert.equal(f.nodes.get('correction-actions').hidden, true);
  reviewed.correctionRound = 0; reviewed.review.confirmedErrors = []; reviewed.state = 'released';
  f.check.paintReportDetail(reviewed);
  assert.equal(f.nodes.get('detail-state').textContent, '审阅通过');
  assert.match(f.nodes.get('review-summary').textContent, /没有剩余的确认错误/);
  assert.match(f.nodes.get('review-findings').textContent, /缺漏记录 · 1 项/);
});

test('预览与下载只接受当前任务的同源资产，Markdown 使用明确正文身份，脚本能力不进入 iframe', async () => {
  const released = job('released');
  released.previewUrl = '/api/reports/report-one/assets/report.html';
  released.markdownUrl = '/api/reports/report-one/assets/report.md';
  released.downloadUrl = '/api/reports/report-one/download';
  released.assets = [{ path: 'analysis.md', contentType: 'text/markdown', url: '/api/reports/report-one/assets/analysis.md' }, { path: 'figure.png', contentType: 'image/png', url: '/api/reports/report-one/assets/figure.png' }];
  const f = await fixture({ jobs: [released] }); await f.check.openReport(released.id);
  const hrefs = f.nodes.get('report-downloads').children.map(link => link.href);
  assert.ok(hrefs.includes(released.markdownUrl)); assert.ok(!hrefs.includes(released.assets[0].url));
  const links = f.nodes.get('report-downloads').children;
  assert.equal(links[0].textContent, '下载报告与图件'); assert.equal(links[0].href, released.downloadUrl);
  assert.equal(links[0].getAttribute('download'), '');
  const web = links.find(link => link.textContent === '打开网页版');
  assert.equal(web.href, released.previewUrl); assert.equal(web.getAttribute('download'), null);
  assert.equal(web.target, '_blank'); assert.equal(web.rel, 'noopener noreferrer');
  assert.equal(links.find(link => link.href === released.markdownUrl).getAttribute('download'), '');
  assert.match(html, /sandbox="allow-same-origin"/); assert.doesNotMatch(html, /allow-scripts|放行报告|批准放行/);
  for (const url of ['https://evil.test/report.html', '//evil.test/report.html', '/api/reports/other/assets/report.html', '/api/reports/report-one/assets/%2e%2e%2Fprivate', '/api/reports/report-one/assets/report.html?x=1', 'javascript:alert(1)']) assert.equal(f.check.safeReportUrl(url, released), null, url);
  assert.equal(f.nodes.get('report-preview').getAttribute('src'), released.previewUrl);
});

test('同轮修正从运行中的旧稿到已提交新稿时刷新预览，重复轮询不重载', async () => {
  const current = job('queued'); current.correctionRound = 1;
  current.previewUrl = '/api/reports/report-one/assets/report.html';
  const f = await fixture({ jobs: [current] }); await f.check.openReport(current.id);
  const frame = f.nodes.get('report-preview');
  frame.contentDocument = { readyState: 'complete', contentType: 'text/html', body: { textContent: 'v0 已封存旧稿' }, images: [] };
  await frame.dispatch('load');
  current.state = 'running'; await f.check.refreshReports();
  const runningNote = f.nodes.get('preview-note').textContent;
  assert.equal(frame.navigations.length, 1);
  current.updatedAt = '2026-10-08T12:01:00Z'; await f.check.refreshReports();
  assert.equal(frame.navigations.length, 1, '运行中的费用或状态更新时间不能重载旧稿');
  current.state = 'awaiting_review'; current.updatedAt = '2026-10-08T12:02:00Z';
  await f.check.refreshReports();
  assert.equal(frame.navigations.length, 2, '同 round、同 URL 提交新稿后必须重新读取，不能停留在旧 iframe');
  assert.match(f.nodes.get('preview-note').textContent, /正在读取/, '更换 src 后旧 contentDocument 不能冒充新稿加载成功');
  await f.check.refreshReports();
  assert.match(f.nodes.get('preview-note').textContent, /正在读取/, '新 iframe 尚未加载时轮询也不能确认旧正文');
  frame.contentDocument = { contentType: 'text/html', body: { textContent: 'v1 已封存修正稿' }, images: [] };
  await frame.dispatch('load');
  await f.check.refreshReports();
  current.state = 'released'; current.updatedAt = '2026-10-08T12:03:00Z'; await f.check.refreshReports();
  assert.equal(frame.navigations.length, 2, '同一封存稿重复轮询和审阅放行不能重载');
  assert.equal(frame.src, current.previewUrl);
  assert.match(runningNote, /上一已提交版本/); assert.match(runningNote, /本轮.*尚未提交/);
  assert.doesNotMatch(f.nodes.get('preview-note').textContent, /上一已提交版本/);
});

test('完整图文包仅在已放行状态显示，旧下载地址不能让其他状态出现下载入口', async () => {
  const current = job('released');
  current.previewUrl = '/api/reports/report-one/assets/report.html';
  current.markdownUrl = '/api/reports/report-one/assets/report.md';
  current.downloadUrl = '/api/reports/report-one/download';
  const f = await fixture({ jobs: [current] }); await f.check.openReport(current.id);
  assert.equal(f.nodes.get('report-downloads').hidden, false);
  for (const state of ['queued', 'running', 'awaiting_review', 'revision_required', 'failed', 'cancelled']) {
    current.state = state; f.check.paintReportDetail(current);
    assert.equal(f.nodes.get('report-downloads').hidden, true, state);
    assert.equal(f.nodes.get('report-downloads').childElementCount, 0, state);
  }
});

test('图表实际加载才显示可见数量，缺图和缺少嵌图都有提示，未知费用不补为零', async () => {
  const current = job('released'); current.previewUrl = '/api/reports/report-one/assets/report.html';
  current.assets = [{ path: 'figure.png', contentType: 'image/png', url: '/api/reports/report-one/assets/figure.png' }]; current.usage = { costCny: null, uncertain: true };
  const f = await fixture({ jobs: [current] }); await f.check.openReport(current.id);
  const frame = f.nodes.get('report-preview');
  frame.contentDocument = { contentType: 'text/html', body: { textContent: '测试报告' }, images: [{ complete: true, naturalWidth: 800 }] };
  await frame.dispatch('load');
  assert.match(f.nodes.get('preview-note').textContent, /1 张图已显示/);
  assert.equal(f.nodes.get('job-cost').textContent, '未知');
  frame.contentDocument.images[0].naturalWidth = 0; f.check.checkReportPreview();
  assert.match(f.nodes.get('preview-error').textContent, /1 张图未能加载/);
  frame.contentDocument.images = []; f.check.checkReportPreview();
  assert.match(f.nodes.get('preview-error').textContent, /尚未嵌入图片/);
});

test('生成与停止收尾费用显示核算中，结束后恢复参考费用和未知说明', async () => {
  const config = configuration(); config.busy = true; config.activeJobId = 'report-one';
  const current = job('queued'); current.usage = { costCny: 0, calls: 0, uncertain: false };
  const f = await fixture({ config, jobs: [current] }); await f.check.openReport(current.id);
  for (const state of ['queued', 'running', 'cancelled']) {
    current.state = state; f.check.paintReportDetail(current);
    assert.equal(f.nodes.get('job-cost').textContent, '核算中', state);
    assert.match(f.nodes.get('usage-note').textContent, /任务结束后更新/);
  }
  config.busy = false; config.activeJobId = null;
  current.usage = { costCny: 0.4, calls: 1, uncertain: false }; f.check.paintReportDetail(current);
  assert.equal(f.nodes.get('job-cost').textContent, '0.40 元');
  assert.doesNotMatch(f.nodes.get('usage-note').textContent, /任务结束后更新/);
  config.busy = true; config.activeJobId = 'another-report';
  current.usage = { costCny: 2, calls: 1, uncertain: true }; f.check.paintReportDetail(current);
  assert.equal(f.nodes.get('job-cost').textContent, '未知');
  assert.match(f.nodes.get('usage-note').textContent, /用量记录不完整/);
});

test('历史导入明确说明本次未新增模型费用，不把零费用解释成原报告免费生成', async () => {
  const imported = job('released'); imported.origin = 'historical_import';
  imported.usage = { costCny: 0, calls: 0, uncertain: false };
  const f = await fixture({ jobs: [imported] }); await f.check.openReport(imported.id);
  assert.equal(f.nodes.get('job-cost').textContent, '0.00 元');
  assert.equal(f.nodes.get('usage-note').textContent, '本次导入未新增模型费用。');
});

test('迟到的详情不会覆盖新选择；后台页面停止轮询，恢复可见后重新确认', async () => {
  const old = job('failed', 'old-report'), next = job('released', 'next-report'), gate = deferred();
  let delayed = true;
  const f = await fixture({ jobs: [old, next], request: async path => {
    if (path.endsWith('/old-report') && delayed) { await gate.promise; return old; }
  } });
  const reading = f.check.openReport(old.id); await flush();
  await f.check.openReport(next.id); gate.resolve(); await reading; delayed = false;
  assert.equal(f.check.reportState.detail.id, next.id);
  f.context.document.hidden = true; f.listeners.get('visibilitychange')();
  assert.equal(f.check.reportState.poll, null);
  await f.check.refreshReports(); assert.equal(f.check.reportState.poll, null);
  f.context.document.hidden = false; f.listeners.get('visibilitychange')(); await flush();
  assert.ok(f.check.reportState.poll);
});

test('报告分类切换保留真实报告，未接入的定时分类不显示零值或提交任务', async () => {
  const f = await fixture({jobs:[job('released')]});
  await f.nodes.get('report-category-scheduled').dispatch('click');
  assert.match(f.nodes.get('report-history').textContent,/定时报告未接入/);
  assert.equal(f.nodes.get('report-history-total').textContent,'—');
  assert.equal(f.nodes.get('report-count-all').textContent,'—');
  assert.equal(f.nodes.get('report-category-scheduled').getAttribute('aria-pressed'),'true');
  await f.nodes.get('report-category-routing').dispatch('click');
  assert.match(f.nodes.get('report-history').textContent,/伊朗 BGP 观测报告/);
  assert.equal(f.posts.length,0);
});

test('阅读栏下载只开放当前已放行报告，切换失败任务后清除旧地址', async () => {
  const released={...job('released'),downloadUrl:'/api/reports/report-one/download'};
  const failed={...job('failed','failed-two'),downloadUrl:'/api/reports/failed-two/download'};
  const f=await fixture({jobs:[released,failed]});
  await f.check.openReport(released.id);
  assert.equal(f.nodes.get('reader-download').getAttribute('href'),released.downloadUrl);
  assert.equal(f.nodes.get('reader-download').hidden,false);
  await f.check.openReport(failed.id);
  assert.equal(f.nodes.get('reader-download').hidden,true);
  assert.equal(f.nodes.get('reader-download').getAttribute('href'),null);
});

test('切换报告等待响应和读取失败时立即清除上一份下载地址',async()=>{
  const gate=deferred(),released={...job('released'),downloadUrl:'/api/reports/report-one/download'};
  const f=await fixture({jobs:[released],request:async path=>{if(path==='/api/reports/unavailable-two'){await gate.promise;throw new Error('读取失败');}}});
  await f.check.openReport(released.id);
  const next=f.check.openReport('unavailable-two');
  assert.equal(f.nodes.get('reader-download').hidden,true);
  assert.equal(f.nodes.get('reader-download').getAttribute('href'),null);
  assert.equal(f.nodes.get('reader-context').textContent,'正在读取报告…');
  gate.resolve();await next;
  assert.equal(f.nodes.get('reader-download').getAttribute('href'),null);
  assert.equal(f.nodes.get('report-detail').hidden,true);
  assert.match(f.nodes.get('report-notice').textContent,/读取失败/);assert.equal(f.posts.length,0);
});
