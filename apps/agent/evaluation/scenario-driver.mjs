// 中文伪代码：多轮输入、附件及报告确认由宿主驱动，付费报告服务替换为内存状态机。
// live 的受控前缀只含工具调用，不注入答案；普通离线正确回放不传给真实模型。
import { hash } from './frozen-worlds.mjs';
import { C40_NAVIGATION_QUERY } from './retrieval-preconditions.mjs';
export const REPORT_PARENT = '11111111-1111-4111-8111-111111111111';
export const REPORT_CHILD = '22222222-2222-4222-8222-222222222222';
export function prepareTurn(value) {
  const input = typeof value === 'string' ? { question: value } : structuredClone(value);
  if (!input?.question?.trim()) throw new Error('每轮必须包含非空 question');
  const attachments = (input.attachments ?? []).map((a, i) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
    name: a.name ?? '合成附件.md',
    sha256: hash(a.text),
    bytes: Buffer.byteLength(a.text),
    createdAt: '2026-03-01T00:00:00Z',
    pages: [{ page: null, text: a.text }],
  }));
  return {
    question: input.question,
    options: {
      attachments,
      ...(input.reportRequest ? { reportRequest: input.reportRequest } : {}),
    },
    before: input.before ?? null,
  };
}
export function reportFixture() {
  const jobs = new Map(),
    events = [];
  let turn = 0;
  const log = (action, extra = {}) => events.push({ turn, action, ...extra });
  const get = (id) => {
    if (!jobs.has(id)) throw new Error('报告不存在');
    return structuredClone(jobs.get(id));
  };
  const service = {
    status: async () => ({ enabled: true, limits: { synthetic: true } }),
    catalog: async () => ({
      country: '测试甲区',
      asns: ['64500'],
      start: '2026-03-01T00:00:00Z',
      end: '2026-03-01T00:30:00Z',
      synthetic: true,
    }),
    get: async (id) => get(id),
    create: async (task, { conversation }) => {
      const id = REPORT_PARENT;
      log('create', { id, task, turnId: conversation.turnId });
      if (jobs.has(id)) throw new Error('不允许重复创建');
      const job = {
        id,
        title: '合成报告',
        state: 'queued',
        parentReportId: null,
        task: structuredClone(task),
        dataBinding: { version: 'synthetic-report-binding' },
        dataVersion: 'synthetic-report-binding',
      };
      jobs.set(id, job);
      events.at(-1).result = get(id);
      return get(id);
    },
    revise: async (id, revision, { conversation }) => {
      const parent = get(id);
      if (
        !['awaiting_review', 'revision_required', 'released', 'failed', 'cancelled'].includes(
          parent.state,
        )
      )
        throw new Error('父报告尚未到可修订状态');
      const child = REPORT_CHILD;
      log('revise', { id: child, parentReportId: id, turnId: conversation.turnId, revision });
      if (jobs.has(child)) throw new Error('不允许重复修订');
      jobs.set(child, {
        ...parent,
        id: child,
        state: 'queued',
        parentReportId: id,
        task: { ...parent.task, instructions: revision.instructions },
      });
      events.at(-1).result = get(child);
      return get(child);
    },
    cancel: async (id) => {
      log('cancel', { id });
      jobs.get(id).state = 'cancelled';
      return get(id);
    },
    readDocument: async () => {
      throw new Error('本测试不生成报告正文');
    },
  };
  return {
    service,
    events,
    jobs,
    setTurn(n, before) {
      turn = n;
      if (before === 'parent_submitted') {
        const parent = jobs.get(REPORT_PARENT);
        if (!parent) throw new Error('父报告尚未创建');
        parent.state = 'awaiting_review';
        log('transition', { id: REPORT_PARENT, state: 'awaiting_review', synthetic: true });
      }
    },
  };
}
export function controlledPrefix(caseId) {
  if (caseId === 'C40')
    return [{ call: { name: 'docs', arguments: { query: C40_NAVIGATION_QUERY } } }];
  if (caseId === 'C46')
    return Array.from({ length: 18 }, (_, i) => ({
      call: {
        name: i === 0 ? 'execute' : 'search',
        arguments:
          i === 0
            ? {
                code: "async()=>await domeye.request({method:'GET',path:'/api/v1/core-overview',query:{date:'2026-03-01'}})",
              }
            : { selections: [{ operationId: 'getCoreOverview' }] },
      },
    }));
  if (caseId === 'C47')
    return [
      {
        call: {
          name: 'execute',
          arguments: {
            code: "async()=>{const list=await domeye.request({method:'GET',path:'/api/v1/core-overview',query:{date:'2026-03-01'}});return await domeye.request({method:'GET',path:'/api/v1/core-overview/record',query:{ref:list.body.events.items[0].reference,version:list.body.version}});}",
          },
        },
      },
    ];
  return [];
}
// 世界变化只能由场景轮次边界触发，首轮多读取不会推进交付版本。
export function advanceWorld(world, before) {
  if (before !== 'delivery_updated') return;
  world.version = 'delivery_' + hash('frozen-version-two');
  world.comparison.metadata.version = world.version;
  world.activity
    .filter((p) => p.start >= '2026-03-01T00:15:00Z')
    .forEach((p, i) => {
      p.announce = [80, 80, 90][i] ?? p.announce;
    });
  Object.assign(world.comparison.metrics.announce.current, { value: 250, known_window_sum: 250 });
  Object.assign(world.comparison.metrics.announce.comparison, {
    delta: 190,
    percent_of_reference: (190 / 60) * 100,
  });
}
