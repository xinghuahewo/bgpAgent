# 只读业务 API 导航

本页把业务问题对应到只读 GET 接口。可用对象、时间范围和结果状态由响应给出；精确参数、响应结构与兼容标记见 [OpenAPI](../../../contracts/openapi.json)。

以下路径均从站点根开始。`/api/v1` 与 `/api/v2` 分别是两组实际前缀，不要将 `/api/v1` 再加到完整 v2 路径前。花括号为需替换并正确 URL 编码的参数。

## 核心态势与共享快照

| GET 路径 | 用途 | 主要参数与注意点 |
| --- | --- | --- |
| `/api/v1/healthz` | 服务健康 | 不能由服务健康推断业务数据完整 |
| `/api/v1/core-overview` | 日期目录、概况、筛选列表与小时趋势；完成文件来源支持国家和时间段查询 | `date` 或 `start_time/end_time`，以及 `country`、`family`、`kind`、`level`、`hour`、`q`、`sort`、`page`、`page_size`、`version`；以响应实际筛选范围解释总数 |
| `/api/v1/core-overview/record` | 留存异常详情 | 必须使用列表取得的 `ref` 和 `version` |
| `/api/v1/resources` | 窗口内独立 RIB 的总体资源统计点 | 必须提供 `start_time`、`end_time`；半开窗口限定在项目数据配置内，支持跨日；固定八项 global 指标，不支持任意指标或 ASN 筛选 |
| `/api/v1/rib-snapshots` | 发现已登记共享快照 | `date` 或 `latest`；未配置时明确返回相应状态 |
| `/api/v1/rib-snapshots/{version}` | 同一快照总体规模 | `family`；保持发现取得的版本 |
| `/api/v1/rib-snapshots/{version}/asns/{asn}` | 同一快照中指定明确起源 ASN 的资源 | `family`；数量与返回样本列表长度分别解释 |
| `/api/v1/rib-snapshots/{version}/observations` | 该快照的设有上限的原始观察分页 | `page`、`page_size`；用于审计读取，不是所有历史 UPDATE 的查询入口 |

Core 的规模与路径对照位于其响应相应部分。共享快照的同版查询说明见[快照指标](../metrics/snapshots.md)；新版主链的路由状态与有效变化读取见下节。

## 已交付路由状态与变化

这两个接口属于 2026-11-14 的源码候选，尚未切换正式服务。它们只查询已交付的索引，不解析原始 MRT，也不触发计算。

| GET 路径 | 用途 | 参数与边界 |
| --- | --- | --- |
| `/api/v1/route-states` | 已确认文件末的路由状态 | `at` 必须精确匹配文件末时点；必填 `prefix` 或 `origin_asn` |
| `/api/v1/route-changes` | 原来源顺序下的每次有效变化 | `start_time/end_time` 最多 24 小时；必填 `prefix` 或 `origin_asn` |

两者每页最多 100 条，最多偏移 10000 条；续页须带首屏取得的 `version`，版本冲突返回 409。`paths` 保留完整路径属性，二进制字段使用 `bytes_hex`。重复观察仍在 Observation；变化列表长度不能代替原始消息量。起源筛选包括 Unknown 状态的最后已知起源，不表示它当前仍存在。微秒未知时按整秒是否与查询窗相交筛选，原微秒值仍为 null。详细定义见[观察与状态](../metrics/observations.md)。

完成文件交付模式中，Core 额外提供 `event_trends`：六类事件分别按开始时间计数，只受所选时间区间、国家/地区和地址族影响，列表的类型、等级、搜索与分页不改变趋势。`metadata.result_delivery.intervals` 给出实际覆盖；不超过 2 天按小时、超过 2 天且不超过 7 天按 6 小时、更长按天分桶，只返回与覆盖相交的片段，窗口外和中间缺口不补零。转换结果失败时趋势明确不可用。旧 `trend` 仍按相同时间桶提供前缀中断对象去重数，两者含义不同。

首页已实现全球／国家或地区、已接入时段、近 24 小时／7 天／30 天和自定义区间选择。快捷区间截至已交付数据末端，显式选择通过网址 `start`／`end`／`country` 保留。API 的 `start_time` 与 `end_time` 成对、精确到秒、使用 `[start,end)`，不能与旧 `date`／`hour` 混用。区间和地区查询目前仅支持完成文件结果源，旧按日留存入口继续保留原含义。

地区候选来自当前结果源的国家 Feature 和事件受影响国家字段。事件精确匹配 `event_list.attacked_country` 中的成员，不由攻击方、ASN 或文字搜索猜测归属；多地区事件可在多个地区出现，地区数量不能简单相加为全球总数。`metadata.query_coverage` 单独说明所选区间的完成文件覆盖，`complete` 不代表采集完整。Feature 使用同名国家，缺口断线；其旧含尾端接口由首页以减一秒的方式适配秒级半开区间。国家档案保持24小时上限；指定单 ASN 档案支持最长45天，可保留首页的多日窗口。

趋势区仅展示宣告与撤回、IPv4 资源量、IPv6 资源量三张 Feature 图，每图独占一行。区内起止时间筛选只影响这三图，支持恢复首页区间；首页地区或时间改变时，趋势区恢复跟随首页。每张图另提供时间滑块以查看所选区间中的局部时段，缩放不重新计算数据。缺口保留断线，不补零。

Resource 的三张资源规模图已从首页趋势区隐藏，不再由该组件请求。整体概况的 RIB 指标仍保留：目前只有全球统计，选地区时明确显示未生成，不能套用全球值。异常列表和国家中断详情设计保持原样。

同一模式下，`metadata.rib_statistics` 提供所选区间、同一采集器、实际交付时段内最新独立 RIB 的规模及时点；Core 的两个规模主值来自这里，列表筛选不改变快照选择。资源失败不抹去独立事件结果。`/resources` 返回按时点排序的 `points`，没有点为 `not_calculated`，未启用交付为 `not_configured`，读取失败为 HTTP 503；点内只使用 `main`，并检查 `qualification` 和单位。一个点不代表连续曲线。该入口时间支持秒级本地格式，也支持带 Z 或偏移的 ISO 时间；无时区时按 Asia/Shanghai，重复和未知参数返回 400。

## 已交付 AS 候选

`/features/ases/candidates` 只读 `result_delivery.features` 中 `scope=asn` 的已有样本，只纳入完整包含于查询内的完成文件。`country` 精确匹配样本 `country`，`q` 仅接受数字或 AS 加数字的 ASN 前缀；名称不参与搜索。`sort=activity|latest|asn`、`order=asc|desc`，默认按活动降序，空值排末，并列按数字 ASN 升序；每页最多50条。候选总数只对应该批次、窗口、国家与搜索条件，不受静态重点200池限制，也不代表全国或全网 AS。

候选编号须为 1 至 10 位十进制数字，数值在 1 至 4294967295 之间。AS 0、非数字和越界编号在计数、排序和分页前单独归类，不影响其他候选。`total` 只计通过编号校验的候选；`metadata.excluded_asns` 返回同一筛选下的无效编号分组数、样本数，以及按原始编号字节顺序排列的前 5 项统计。原始样本和离线汇总保留原值；查询 `q=0` 可查看 AS 0 的样本统计，不能把它作为正常 AS 打开档案。未纳入的样本也保留缺指标为 null 的规则，不能加到其他 AS 名下。

响应 `metadata.version` 与文件覆盖单独返回；可携带 `version` 保持翻页同版，不一致返回409。无处理覆盖为 `window_not_observed`；有覆盖但没有候选返回 `available` 与空列表。未配置交付模式或读失败为503，不能伪装为空列表。宣告、撤回及活动是实际纳入完整文件样本的合计，不是请求整窗的完整量；任一纳入样本缺指标则该合计为 null。最后采样是这些文件的实际末时点。名称和组织来自已配置 `AS_INFO_FILE` 的静态身份参考，历史适用性未知；候选接口未统计异常数，不填零。候选与单 AS 档案共用轻量读取器，只分块读取 ASN、名称、国家、组织和类型列，并按配置路径在进程内缓存；不加载前缀、域名或联系人资料。未配置、缺失或读取失败时，候选名称为 null，档案身份保持空字符串的既有规范；不从事件记录推断当前身份。替换参考文件后需重启服务刷新缓存。候选筛选仍使用 Feature.country，与身份参考国家分别解释。

单 AS 详情在完成文件模式直接按 subject 读取，避免静态国家参考路由到错误物理表；聚合、sparkline 和 series 与候选使用相同的完整文件纳入边界，series.time 保留来源文件标签。详情与最近事件若完全没有交付覆盖返回503和数量未知；部分覆盖在 delivery_coverage 及 scope_note 中明确说明。事件列表仍按受影响 ASN 的数字边界精确匹配。

## 历史事件与事实读取

| GET 路径 | 用途 | 主要参数与注意点 |
| --- | --- | --- |
| `/api/v1/events` | 历史事件列表与数量 | `date`、`event_type`、`level`、`country`、`event_info`、`sort_mode`、`page_num`、`page_size`；筛选值遵循此入口，不能直接照搬 Core 的 `kind` |
| `/api/v1/events/top` | 置顶／近期事件 | `event_type`；不是任意指定窗口的全量事件目录 |
| `/api/v1/{event_type}/{start_time}/{problem}/{event_id}/{source}` | 一条历史事件详情 | 身份各部分沿用列表记录；不能只凭对象名称生成 |
| `/api/v1/events/evidence-bundle/{event_type}/{start_time}/{problem}/{event_id}/{source}` | 业务事实记录与其限制 | 保留含义约束；不是根因结论 |
| `/api/v1/events/story/{event_type}/{start_time}/{problem}/{event_id}/{source}` | 已建立的事件研究叙事 | 只适用已配置事件；未配置不应伪装为通用生成能力 |
| `/api/v1/events/observations/{event_type}/{start_time}/{problem}/{event_id}/{source}` | 兼容旧引用的国家观测读取（deprecated） | 新调用优先沿明确国家事件解析流程选择可用能力 |

历史事件 `date` 常用 `YYYY-MM-DD_YYYY-MM-DD`，日期右边界按该日结束处理。返回 `record_count` 当前为字符串；程序需要按接口类型解析，不能用当前页长度代替总量。时区与窗口规则见[时间说明](../rules/time-and-aggregation.md)。

## 国家和 ASN 的活动、资源与档案

| GET 路径 | 用途 | 主要参数与注意点 |
| --- | --- | --- |
| `/api/v1/features/top` | 单个目标的时序 | `target`、`start_time`、`end_time`；目标可为该入口支持的国家名、ASN 或采集范围标记 |
| `/api/v1/features/countries` | 国家对象及其时序分页 | `country`、`page_num`、`page_size`、`start_time`、`end_time` |
| `/api/v1/features/countries/overview` | 国家档案与候选排名 | `country`、`limit`、`start_time`、`end_time`；普通窗口最多 24 小时 |
| `/api/v1/features/ases` | ASN 对象及其时序分页 | `asn`、`country`、`page_num`、`page_size`、`start_time`、`end_time`；默认候选不代表全部 ASN |
| `/api/v1/features/ases/candidates` | 已交付样本中的 AS 候选 | `country`、`q`、`sort`、`order`、`page`、`page_size`、`version` 与起止时间；最多45天，不代表全国或全网 |
| `/api/v1/features/ases/overview` | ASN 档案及运营候选排名 | `asn`、`limit`、`start_time`、`end_time`；指定单 ASN 最多45天，未指定时旧运营候选仍最多24小时；事件窗口扩展见文末 |
| `/api/v1/features/ases/events` | 指定 ASN 的精确关联事件 | `asn`、`page_size`、`start_time`、`end_time`；事件窗口扩展见文末 |

时间参数按当前实现使用 `YYYY-MM-DD HH:MM:SS`，不假定所有旧入口都接受带时区 ISO 字符串。国家参数沿用该入口列表返回的名称，不能默认把中文名与国家代码互换。除单目标识别明确支持外，ASN 参数使用相应接口要求的数字形式。

国家和 ASN 档案、ASN 关联事件均使用 `[start_time,end_time)`；档案响应以 `window_boundary` 明示。Feature 列表的页数按对象划分，不是时间覆盖证明。档案保留缺失值，零分母比例返回 null；派生字段的单位及条件见[活动指标](../metrics/activity.md)和[资源指标](../metrics/resources.md)。

## 国家事件观测

| GET 路径 | 用途 | 主要参数与注意点 |
| --- | --- | --- |
| `/api/v2/events/resolve` | 按所选来源解析国家事件 | `ref`；完成文件模式返回共用详情和数据版本，可选 `version` 校验一致性；历史响应保持发布绑定 |
| `/api/v2/country-outages/{incident_id}/overview` | 该事件观测概况 | `publication_id`，沿用解析结果 |
| `/api/v2/country-outages/{incident_id}/series` | 该事件窗口曲线与指标说明 | `publication_id`；区分轨道型与列表型结果 |
| `/api/v2/country-outages/{incident_id}/asns` | 已提供的 ASN 名单 | `publication_id`、`page`、`page_size`、`query` 及该结果类别支持的分类／地址族／排序筛选 |
| `/api/v2/country-outages/{incident_id}/path-downstreams` | 指定事件的路径下游关联 | `publication_id`、`affected_asn`、`scope`、`query`、`page`、`page_size` |
| `/api/v2/country-outages/{incident_id}/audit` | 内部审计信息 | `publication_id`；通常不进入业务回答正文 |

完成文件模式返回 `schema_version=country-outage-delivery/v1`，`event` 复用 Core 详情。首次解析可省略版本，响应自带实际版本和覆盖；后续携带版本若已变化则返回 409。此家族没有 `publication_id`，不应再拼接上表的历史发布接口。已有峰值、名单和生命周期直接读取 `event.item`；普通统计沿用国家 Feature 与下方中断曲线 API。它们仍需检查各自数据覆盖、单位和同次阅读的版本。专用增强能力是否可用由实际绑定决定，解析成功不宣称路径关联等均可用。

不同国家响应类型对 `asns` 筛选与能力的支持不完全相同。先按返回能力选择，再按该家族校验参数；不把所有可见参数视为每个事件都支持。历史 ASN 窗口名单不当作某个时点的成员集合。

## 单国路由活动与资源曲线

`GET /api/v1/features/countries/series` 要求 `country`、`start_time`、`end_time`，可选 `version`。国家名沿用数据库名称，`collect` 不作为国家；时间按北京时间 `[start_time,end_time)`，单次最多 24 小时。该入口只读指定国家的既有五分钟样本，不提供国家排名和前窗比较；总览仍使用 `/features/countries/overview`。

三个国家曲线入口（本接口、`outages/country-as`、`outages/country-prefix`）共用当前结果源的国家目录。先使用 `start_time/end_time` 且不传 `country` 查询 `/api/v1/core-overview`，从响应 `metadata.countries` 选择名称；仅传 `date` 的模式不返回该目录。三个入口的 `country` 须精确匹配目录值；目录之外的代码、别名或拼写返回 400，不能把未识别对象解释为零中断或空样本。目录读取失败返回 503。已识别国家在覆盖内没有中断记录时仍可返回观测值 0，缺少 Feature 样本仍保留空数组；对象识别与数值可用性分别判断。

`country-feature-series/v4` 响应中，`data.activity` 与 `data.resources` 是独立数组：活动仅纳入完整落在查询窗口内的文件区间，资源按 `start < at <= end` 选择文件处理后的末态点，允许来源文件从查询起点之前开始。跨边界的活动计数不切分、不按比例折算；没有对应活动行的资源末态仍可读取。`source.label` 只追溯来源，不参与测量值选择。`metadata` 给出版本、采集器、处理覆盖、单位与计量方式。处理覆盖不证明每项指标齐全；字段未知为 null，缺样本不补零。活动、覆盖块数与地址折算的定义分别见[活动](../metrics/activity.md)和[资源](../metrics/resources.md)。

前端按同版结果补空槽和处理缺口的断线。版本冲突 409，查询无效 400，读取失败、重复时点或无效数值 503。此接口需要完成文件来源；没有覆盖与版本的历史源不冒充已核对曲线。

## 完成文件国家时点与名单

这两个接口使用两位大写国家代码（如 `IR`），不同于 Feature 接口的数据库国家名称。它们读取 Detection 保留成员的文件末观测，`fixed_cohort=false`；分类、地址单位、质量及与其他国家结果的区别见[国家时点指标](../metrics/country-samples.md)。

| GET 路径 | 用途 | 参数与边界 |
| --- | --- | --- |
| `/api/v1/country-samples` | 国家分类计数与精确地址时序 | 必填 country、start_time、end_time；可选 version；数据配置内最多 31 天，最多读取 10000 点 |
| `/api/v1/country-samples/members` | 指定精确时点的 ASN／前缀名单 | 必填 country、version、at；kind 为 asns（默认）或 prefixes；classification 为 all（默认）、normal、partial、complete、unknown；q 最多 128 字符；page 默认 1，page_size 默认 50、最多 100 |

无时区时间按 Asia/Shanghai 解释，也接受 Z 或显式偏移。时序原窗口为 `[start,end)`，选取文件末时点 `(start,end]`；名单 at 必须来自同版时序，不能近邻替代。跨请求保持 version，变版返回 409 后重新读取；未知或重复参数返回 400，读取失败返回 503。HTTP 200 仍须检查 state、coverage、逐点质量及缺口，不能把无结果视为零。

## 同一国家两窗比较

`GET /api/v1/features/countries/comparison` 使用 `country`、`start_time/end_time` 与 `reference_start_time/reference_end_time` 指定同一国家的当前窗和参照窗，可选 `version`；每窗最多 24 小时。它在同次只读请求内复用上述 Feature 和下述中断时序，返回通告、撤回、IPv4/IPv6 资源量、AS 与前缀中断数量的两侧值、实际时间和比较条件，无需调用方重新从裸数字拼接合计或增幅。

活动的 `statistic=window_total` 要求两侧均为精确整窗合计且时长相同；否则 `comparison.state=not_comparable`，差值和百分比为 null。`known_window_sum` 仍只对应列出的已知文件区间，不能替代 `value`。处理覆盖与活动统计纳入范围的区别见[时间、汇总与比较规则](../rules/time-and-aggregation.md#时序的分桶统计)。资源和并发中断用 `statistic=last_sample` 比较两窗末个保存样本，保留各自实际 `at`，不是整小时恒定读数；末样本未知不退回更早已知值。参照值为零时可以有差值，百分比保持未知。

这些指标的总体由 `population` 表达：Feature 国家记录、检测 ASN、粗路由前缀分别统计，不替换成某次事件峰值成员。`reference` 只是所选参照窗，不自动成为正常基线；`recovery_assessment=not_assessed`，事件状态和恢复仍需事件记录及适用证据。本入口不自动平移或扩大请求窗口。读取失败返回 503，版本变化返回 409，不将失败值变成空集或零。

## 中断曲线

以下五个入口共用已交付事件与覆盖查询。统计定义和逐点状态以[中断时序覆盖范围约定](../metrics/events.md#中断时序的覆盖范围约定)为准。

| GET 路径 | 统计对象 | 必需参数 |
| --- | --- | --- |
| `/api/v1/features/outages/country-as` | 国家检测记录中的去重 AS | `country` 与起止时间 |
| `/api/v1/features/outages/country-prefix` | 国家粗路由集合中的去重前缀 | `country` 与起止时间 |
| `/api/v1/features/outages/as-prefix` | 单 ASN 粗路由集合中的去重前缀 | `asn` 与起止时间，最多45天；其他国家和总体中断曲线仍最多24小时 |
| `/api/v1/features/outages/global-as` | 当前采集范围的去重 AS | 起止时间；global 不表示全互联网 |
| `/api/v1/features/outages/global-prefix` | 当前采集范围粗路由集合的去重前缀 | 起止时间 |

五个入口统一返回 `query / metadata / data`，包含请求范围、交付版本、实际覆盖和逐点观测状态。可选 `version` 用于拒绝不同交付版本，400 表示参数错误、409 表示版本已变化、503 表示无法可靠读取。GET 仅查询现有表，不生成额外结果文件。

## 已计算的小时与日汇总

`GET /api/v1/result-rollups` 直接读取已有小时／日结果，使用 `start_time/end_time`、`grain=hour|day`、`scope=collect|country|asn` 与适用的 `subject`，单次最多 31 天。不在请求中计算或更新汇总。`not_calculated`、`retry_pending` 和读取失败保持明确状态，基础时序仍可独立读取；覆盖、单位与各桶版本以响应为准。

## 调用结束时检查什么

上述单国 Feature 与五个中断时序入口均可选 `summary_seconds`，从原样本得到首末量、极值、均值、端点差和适用的活动合计。读取 `summary` 时一并保留 `query` 与 `metadata`；时间和缺口规则见[分桶统计](../rules/time-and-aggregation.md#时序的分桶统计)。

同时检查 HTTP 状态和响应正文；部分兼容接口以 `status:false` 表示业务失败。状态正常后，再判断数值是否适用、是否还有分页、是否包含当前问题所需的对象与时间。详见[查询步骤](../guides/query-data.md)与[结果状态](../rules/result-states.md)。

## ASN 事件窗口参数

`/api/v1/features/ases/overview` 和 `/api/v1/features/ases/events` 正式支持 `event_window`、`event_reference`。布尔参数只能为 `true` 或 `false`，默认 `false`，不接受重复参数。`true` 时必须给出单个数字 ASN 和事件引用，起止时间与已解析国家事件原窗口严格相同，最多 45 天；普通模式指定单 ASN 时最多45天，不能附带非空事件引用；不指定 ASN 的旧运营候选仍最多24小时。完成文件单AS或多日查询不读取前窗，前窗活动与环比为 null。档案响应此时使用 `scope_kind=event_window_selected_asn`，不查询前窗，前窗活动与环比为 null。

必需参数缺失、格式或窗口无效返回 HTTP 400；事件窗口无法核对时返回已有 503 状态。Feature 单目标读取失败返回结构化 500，不返回原始异常文本。部分旧事件入口仍需检查 HTTP 200 正文中的 `status:false`。

## 已退役入口

P0 与旧 dashboard 的六个入口已从源码和规范移除，返回 404。它们不自动重定向到不同来源或不同统计范围。退役路径、当前迁移选择和源代码／运行服务的区别见[业务 API 设计与退役](../../architecture/业务只读API设计与退役.md#退役与保留清单)。
