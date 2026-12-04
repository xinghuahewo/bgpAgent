# BGPAgent

BGPAgent 用自然语言查询 Domeye 已交付的 BGP 观测结果。用户可在网页中连续提问，查看回答引用的原文，并根据会话中的数据生成图文报告。回答的适用范围取决于采集器、数据覆盖和查询窗口。

本仓库从 Domeye 主线提交 `7c6668fcc4bc3ff00b7543fa6dbeee8f555682ac` 提取智能体。应用在 `apps/agent/`，`apps/query` 是原有路径的兼容入口。业务数据由单独运行的 Domeye 只读 API 提供。

| 用途 | 位置 |
| --- | --- |
| 理解会话、工具和后台报告 | [应用说明](apps/agent/README.md) |
| 安装依赖、配置模型、准备检索索引和启动网页 | [运行说明](docs/runbooks/问数服务.md) |
| 查看接口定义 | [智能体 HTTP 接口](apps/agent/openapi.json) · [数据查询工具使用的业务接口](apps/agent/data/openapi-unified.json) |
| 阅读检索语料 | [业务文档](docs/usage/README.md) |
| 理解报告分析方法 | [报告技能](skills/bgp-event-report/SKILL.md) · [工作流](docs/research/BGP事件报告复刻工作流.md) |
| 查看评测题目和判定条件 | [题库规格](apps/agent/evaluation/题库规格.md) |
| 查看有验收记录的版本和故障修复 | [版本记录](docs/history/问数服务发布记录.md) |
