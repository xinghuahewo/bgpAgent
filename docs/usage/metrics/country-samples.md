# 完成文件国家时点与名单

适用范围：`/api/v1/country-samples` 和 `/api/v1/country-samples/members` 返回的 `country-samples/v1`，每个样本另用 `sample.rule` 标识计算规则。当前线上样本为 `country-detector-samples/v2`。这是已交付文件末的检测器成员观测，不固定事件前集合；`fixed_cohort=false`，路径为 `not_computed`。

<a id="先区分国家结果家族"></a>

## 先区分国家结果类别

| 结果类别 | 对象与分类 | 使用边界 |
| --- | --- | --- |
| 本页国家时点 | Detection 此时保留的已知前缀和 ASN，包括已撤回对象；normal、partial、complete、unknown | 时点成员集合可能变化，不作为固定事件分母；分类不同于阈值触发的中断事件 |
| [新国家计算](country-calculation.md) | 事件前固定集合；ASN 使用 normal、affected、route_interrupted 与 unknown | 不能把固定集合、端点×前缀方向或分类优先级套到本页 |
| [历史国家观测](country-published.md) | 按 publication_id 绑定的轨道、曲线及窗口名单 | 使用响应自己的定义；历史 affected 与 route_interrupted 的互斥关系仍为 未知 |
| [完成文件事件详情](events.md#开始结束持续和峰值) | country-outage-delivery/v1 的事件记录、生命周期与峰值名单 | 峰值成员不是本页任意时点成员；同期 Feature 和中断曲线各用自己的总体 |

## v2 分类与计数

方向沿用旧 Detection 的 VP 身份，按 peer ASN 折叠，不是规范 Peer／Session，也不是新国家计算的端点身份。

| 分类 | 前缀 | ASN |
| --- | --- | --- |
| partial | 同时存在确认可见和确认不可见方向，即使另有未知方向仍保留此分类 | 至少一个前缀为 partial，或同时有 normal 与 complete 前缀；其他未知前缀不抹去已确认的部分状态 |
| unknown | 未满足上述 partial 条件，且有未知方向或无可判定方向 | 未满足上述 partial 条件，且有 unknown 前缀或没有可分类前缀 |
| normal | 无上述不确定性，已知方向全部可见 | 前缀全部 normal |
| complete | 无上述不确定性，已知方向全部不可见 | 前缀全部 complete |

`sample.counts.prefixes` 和 `sample.counts.asns` 分别按这四类互斥计数，单位为唯一前缀条数和 ASN 个数。相加仅得到该时点保留的已知成员总数，不代表全国全部网络。时点数量不能沿时间累加为唯一对象数；分类减少不能单独证明原成员恢复。旧 v1 不使用上述 v2 的局部方向可用性说明规则，不能仅凭相同 HTTP schema 混用。

## 资源、质量与缺口

`sample.resources.ipv4_addresses`、`ipv6_addresses` 是确认可见前缀的精确地址并集，单位均为地址个数，以十进制整数字符串返回；IPv6 不是 /48 块数，不经浮点数转换。v2 的 `resources_lower_bound` 保留确认可见地址下界；精确量为 null 时只可说“至少”，不能用下界替代主值。

同时检查样本 `state`、`quality`、`qualification` 和 `gap_refs`。历史缺口可能遗漏尚未见到的成员；后续接受的更新只恢复对应对象当前方向，不能补成历史连续。`coverage=complete` 只说明所查文件区间的覆盖，不能覆盖样本质量、采集完整性或全国可见性限制。不同 RIB 建态段之间的事件连续性为 未知，不拼接为固定集合的连续事件。

`not_configured`、`unobserved`、`not_computed`、`partial`、`unavailable` 应按响应保留；空 points/items 或 null 总数不等于观测到零。读取失败返回 503，版本不匹配返回 409，参数错误返回 400。

## 时间和名单读取

时序按原文件窗口 `[start,end)` 请求，选择文件末左极限时点 `(start,end]`，每点保留实际 `window` 和 `at`。例如请求北京时间 08:00—08:05，可返回 08:05 的文件末样本；它不包含 08:05 及以后的新更新。查询边界不改变原文件窗口，缺口不补零、不插值。

先读时序，再用返回的同一 `version` 与精确 `at` 读取名单；不存在该时点时不能自动改用最近点。名单 `total` 为 kind、classification、q 筛选后的总数，items 仅是当前页，不能用页长替代总量。接口参数、31 天窗口上限与分页见 [API 导航](../api/read-api.md#完成文件国家时点与名单)。

所有结论限定于返回的采集器、版本、时间和成员范围，不直接推断全国断网、实际用户影响、原因或责任。
