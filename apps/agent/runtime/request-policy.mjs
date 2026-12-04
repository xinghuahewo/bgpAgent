import { ToolFailure } from './executor.mjs';
import { createPathMatcher } from './paths.mjs';
import { DELIVERY_STATISTICS, responseSource } from './response-source.mjs';

const DELIVERY = new Set(['/api/v1/data-availability', '/api/v1/events/statistics', '/api/v1/features/summary', '/api/v1/resources']);
const CORE = new Set(['/api/v1/core-overview', '/api/v1/core-overview/record']);
const RETAINED_INTERPRETATIONS = new Set(['recorded-anomaly-overview/v1', 'recorded-anomaly-overview/v2', 'recorded-anomaly-overview/v3']);
const hasVersion = value => typeof value === 'string' && value.trim().length > 0;
function coreBinding(body) {
  const meta = body?.metadata, binding = meta?.result_delivery?.binding;
  if (['completed-file-results/v1', 'completed-file-results/v2'].includes(meta?.interpretation_version) && hasVersion(binding?.source_run) && hasVersion(binding?.collector)) return 'delivery';
  if (RETAINED_INTERPRETATIONS.has(meta?.interpretation_version) && hasVersion(meta.source?.instance) && hasVersion(meta.source?.collector_id) && !Object.hasOwn(meta, 'result_delivery')) return 'retained';
  return 'unknown';
}

/**
 * 固定数据前提下只记录本轮请求。保留既有入口与同次响应配对，不管理跨请求版本或恢复。
 * 版本字段描述该次来源与显式请求参数是否相符，不证明跨响应可比或数据完整。
 * HTTP 白名单、参数、超时与取消仍由底层 createRequest / runCode 执行。
 */
export function createRequestPolicy({ spec, request, onEvidence = () => {} }) {
  if (typeof request !== 'function') throw new TypeError("须提供实际执行请求的 request 函数。");
  const routes = new Map(Object.entries(spec.paths).filter(([, item]) => item.get).map(([path, item]) => {
    const versioned = [...(item.parameters ?? []), ...(item.get.parameters ?? [])].some(parameter => parameter.in === 'query' && parameter.name === 'version');
    const family = DELIVERY.has(path) || (versioned && DELIVERY_STATISTICS.has(path)) ? 'delivery' : CORE.has(path) ? 'core' : path === '/api/v1/healthz' ? 'health' : path === '/api/v1/rib-snapshots' ? 'rib-discovery' : path === '/api/v2/events/resolve' ? 'country-publication' : versioned ? path : 'compatibility';
    return [path, { family, versioned }];
  }));
  const matchPath = createPathMatcher([...routes.keys()]);
  let turn = 0, sequence = 0, pending = 0, tail = Promise.resolve();
  let evidence = [], responses = new Map();
  const emit = (value, observe) => {
    evidence.push(value);
    onEvidence(structuredClone(value));
    observe?.(structuredClone(value));
  };
  const snapshot = () => structuredClone({ turn, evidence });
  const beginTurn = () => {
    if (pending) throw new ToolFailure('policy', '上轮仍有在途请求，不能重置请求状态。');
    turn++;
    evidence = []; responses = new Map();
    return snapshot();
  };
  async function perform(input, options, queuedTurn) {
    if (options.signal?.aborted) throw new ToolFailure('code', '本次请求已停止。');
    if (queuedTurn !== turn) throw new ToolFailure('policy', '请求所属用户轮次已结束。');
    const route = routes.get(matchPath(input?.path));
    // 不扩大底层请求权限，也不代填接口要求的标识或版本参数。
    if (!route || input.method !== 'GET') return request(input, options);
    const report = value => emit(value, options.onPolicyEvent);
    let response;
    try { response = await request(input, options); }
    catch (error) {
      if (error.kind === 'network' && !options.signal?.aborted)
        report({ type: 'network_failure', turn, family: route.family, request: input, message: error.message });
      throw error;
    }
    const source = responseSource(input.path, response.body), version = input.query?.version;
    let versionAssurance = route.versioned ? 'missing' : 'unverified';
    if (route.versioned && response.status >= 200 && response.status < 300 &&
        hasVersion(source.version) && source.record?.state !== 'unavailable') {
      versionAssurance = version === undefined ? 'confirmed' : version === source.version ? 'matched' : 'mismatch';
    }
    const receipt = { type: 'response', id: ++sequence, turn, family: route.family,
      request: input, status: response.status, versionAssurance,
      expectedVersion: version ?? null, responseVersion: source.version, versionPath: source.versionPath,
      binding: ['core', 'country-publication'].includes(route.family) ? coreBinding(source.record) : route.family };
    responses.set(receipt.id, receipt);
    report(receipt);
    options.onResponse?.(structuredClone(receipt), structuredClone(response));
    return response;
  }
  function controlled(input, options = {}) {
    // 沿用请求顺序与在途轮次保护；每次执行记录只交给发起它的工具调用。
    const captured = structuredClone(input), queuedTurn = turn;
    pending++;
    const result = tail.then(() => perform(captured, options, queuedTurn));
    tail = result.catch(() => {});
    return result.finally(() => { pending--; });
  }
  const assertReusable = responseIds => {
    for (const id of responseIds) {
      if (responses.get(id)?.turn !== turn)
        throw new ToolFailure('policy', '原始响应不存在或不属于本题。');
    }
  };
  return { request: controlled, beginTurn, snapshot, assertReusable };
}
