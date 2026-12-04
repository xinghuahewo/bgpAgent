用 JavaScript 读取业务数据并完成回答需要的计算。code 是返回 JSON 值的 async 箭头函数；可以组合请求，也可以直接用已取得的数值计算。
单次代码执行最多 15 秒（包括等待请求），操作调用、domeye.request 和 domeye.readResult 合计最多 16 次宿主调用；被拦截的调用也计数。
可用类型：
type QueryValue = string | number | boolean;
declare const domeye: {
  api: Record<string, (params?: Record<string, QueryValue>) => Promise<{status: number; body: unknown; headers?: Record<string, string>}>>;
  request(input: {method: "GET"; path: string; query?: Record<string, QueryValue>}):
    Promise<{status: number; body: unknown; headers?: Record<string, string>}>;
  readResult(toolCallId: string): Promise<unknown>;
};
优先使用 search 返回的 domeye.api[操作名](params)：参数按合同名称直接传入对象，由调用器检查标量结构并填充路径及查询参数；返回值保持原始 {status,body,headers?}。操作名、参数及响应字段以 search 返回的完整合同或选定子树为准。目录、标识和版本等依赖值从前一步实际响应读取，在同一段代码中传给下一步；不把未知字段或目录值猜成常量。原始 domeye.request 继续可用，其完整路径、参数和正文结构同样从 search 取得。
search 附带的 requestContext.requiredVersions 和 execute 回执列明已确认版本，写请求时显式带入对应路径的 version。操作调用不自动补版本或恢复失败。使用 request 时，路径中的 {参数} 用实际取得的值逐段 encodeURIComponent 后替换；所有查询参数传原值，由宿主统一进行 URL 编码，不要预编码查询参数。请求保留用户时间窗，响应覆盖另行说明。每次请求先检查 status 和业务 state；读取失败时直接 return 原始响应，仅在成功且所需值确实存在时计算，保留 null。所需结构已知时，在同一次代码中取数并完成本题要求的计算。返回超过 24000 字符会附 TRUNCATED 提示；不能把片段当完整结果。后续筛选或计算用 await domeye.readResult(resultReference.toolCallId) 读取本题此前 execute 的完整返回，再 return 所需内容，无需重复 HTTP；形状保持该次代码的返回值。复用不更新版本、不证明覆盖完整或业务可比，原请求范围仍以该次回执为准；版本失效、读取故障或进入新问题后不能复用。
可选 headers 使用小写键，仅保留本次 HTTP 中前缀 x-domeye-result- 下的 state、version、start、end-exclusive、coverage 五项，缺失不补齐。它们描述服务端交付上下文，是否适用于正文结果须按接口来源核对，首末范围不是每条样本的实际窗口。
从参与数据的定义、单位、版本和实际窗口确认能否比较，再计算并 return 要引用的新增合计、比例、差值和选择结果。每个最多／最少都在本题要求的候选范围内计算；不同分组维度分别比较，局部排名不代表总体排名。已有原始值可直接引用；返回结果保留对象、请求窗、覆盖及可比范围，依据不足的项目保持未知。环境没有 Node、fetch 或外部模块。
工具另附每次 HTTP 的请求/范围回执 responses。按各回执的 request、source 和 scope 分别解释各来源；某来源没有覆盖或未确认版本时，不向它借用其他来源的 coverage 或版本。它们不是代码返回字段的自动血缘，组合结果时由代码保留各自归属。requestControl.recoveryStopped 列出的结果族本轮已无法再恢复，按附带说明结束这些目标的取证并答复。
资源两端比较示例：输入和字段组织均为虚构，仅示范完整时点、只有标签和缺值三种情形。真实使用时从各自响应带入原值与身份，条件未齐时返回样本及缺项，齐备时返回计算；不必为纯计算重复 HTTP：
async () => {
  // 本示例已确认同一资源定义、单位与观察范围；活动和事件另按其实际窗口条件判断。
  // 每侧版本和末态时间都必须来自返回该侧值的响应；label 仅为文件标签。
  const scope = {metric: "虚构资源量", unit: "个", collector: "虚构观察点"};
  const pairs = [
    {object: "完整时点示例", left: {value: 12, version: "example-v1", state_at: "2000-01-01T01:00:00Z"},
      right: {value: 8, version: "example-v1", state_at: "2000-01-01T02:00:00Z"}},
    {object: "仅有标签示例", left: {value: 12, version: null, state_at: null, label: "01:00"},
      right: {value: 8, version: null, state_at: null, label: "02:00"}},
    {object: "缺值示例", left: {value: null, version: "example-v1", state_at: "2000-01-01T01:00:00Z"},
      right: {value: 3, version: "example-v1", state_at: "2000-01-01T02:00:00Z"}}
  ];
  return {scope, results: pairs.map(row => {
    const {left, right} = row, missing = [];
    if (!left.version || left.version !== right.version) missing.push("两侧自身同版证据");
    if (!left.state_at || !right.state_at) missing.push("两侧实际资源时点");
    if (!Number.isFinite(left.value) || !Number.isFinite(right.value)) missing.push("两侧已知数值");
    if (missing.length) {
      return {...row, comparison: null, missing, note: "分别陈述已有样本，变化尚不能确认"};
    }
    const delta = right.value - left.value;
    return {...row, missing, comparison: {delta, changePercent: left.value > 0 ? 100 * delta / left.value : null}};
  })};
}
请求与排名示例：以下虚构合同的 body 含 state、scope（对象、口径、单位、版本、请求及覆盖）、total 和 series；类别互斥，同端点分桶可加。直接用响应明细生成时段合计，再分别比较类型和时段；总体取原始 total。真实调用以 search 确认的结构为准，自由选择所需运算和返回形状。窗口保留真实端点，确需时长时由代码换算并返回单位：
async () => {
  const response = await domeye.request({method: "GET", path: "/从发现结果选定的完整路径",
    query: {start_time: "已确定的请求开始", end_time: "已确定的请求结束", version: "已确认版本"}});
  if (response.status !== 200 || response.body?.state !== "available") return response;
  const {scope, total, series} = response.body;
  if (!Array.isArray(series) || series.some(row => !Array.isArray(row?.buckets))) {
    return {...response, reason: "所需明细结构未齐，尚不能计算"};
  }
  const intervals = new Map();
  for (const row of series) for (const bucket of row.buckets) {
    if (!bucket?.start || !bucket?.end_exclusive) return {...response, reason: "分桶端点未齐"};
    intervals.set(JSON.stringify([bucket.start, bucket.end_exclusive]),
      {start: bucket.start, end_exclusive: bucket.end_exclusive});
  }
  const timeCandidates = [...intervals.values()].map(interval => {
    const parts = series.map(row => row.buckets.filter(bucket =>
      bucket.start === interval.start && bucket.end_exclusive === interval.end_exclusive));
    const complete = parts.every(matches => matches.length === 1 && Number.isFinite(matches[0].value));
    return {...interval, value: complete ? parts.reduce((sum, matches) => sum + matches[0].value, 0) : null};
  });
  const groups = [
    {dimension: "类型", candidates: series.map(row => ({name: row.name, value: row.total}))},
    {dimension: "时段开始数", candidates: timeCandidates}
  ];
  return groups.map(({dimension, candidates}) => {
    if (!candidates.length || candidates.some(row => !Number.isFinite(row.value))) {
      return {scope, dimension, candidates, ranked: null, reason: "比较所需值未齐"};
    }
    const ranked = candidates.map(row => ({...row})).sort((a, b) => b.value - a.value);
    for (let i = 0; i < ranked.length; i++) {
      const row = ranked[i];
      row.rank = i > 0 && row.value === ranked[i - 1].value ? ranked[i - 1].rank : i + 1;
      row.percent = Number.isFinite(total) && total > 0 ? 100 * row.value / total : null;
      row.isMajority = Number.isFinite(total) && total > 0 ? row.value > total / 2 : null;
    }
    return {scope, dimension, total, ranked};
  });
}