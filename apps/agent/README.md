# 问数智能体

网页从 `server.mjs` 接收提问并流式显示回复。服务用 Pi 管理模型会话，将工具返回的文档、接口说明和计算结果登记为来源。完成回答后，服务检查引用并保存该轮结果。用户可继续追问、恢复历史、从某一轮建立分支，也可上传附件供当前会话引用。

| 模块 | 职责 |
| --- | --- |
| [agent.mjs](agent.mjs)、[runtime/pi-session.mjs](runtime/pi-session.mjs) | 创建会话，装配模型、技能与工具，处理停止和历史恢复 |
| [docs.mjs](docs.mjs) | 从固定版本的业务文档中检索原文，返回路径和行号 |
| [tools.mjs](tools.mjs)、[api-operations.mjs](api-operations.mjs) | 提供接口检索及参数说明 |
| [runtime/executor.mjs](runtime/executor.mjs) | 在 QuickJS 中执行计算，通过受限的 GET 请求读取业务数据 |
| [web/](web/) | 提问、查看引用、切换已配置的模型、浏览会话与报告 |
| [reporting/](reporting/) | 从会话和业务 API 准备输入，在后台生成报告，保存修订与审阅状态 |
| [evaluation/](evaluation/) | 管理固定题库、回放、判分与模型评测 |

## 使用与开发

本应用按单用户、单进程运行。HTTP 接口及流式事件见 [OpenAPI](openapi.json)。本地配置、依赖安装和离线检查见[运行说明](../../docs/runbooks/问数服务.md)。应用以 `apps/agent/source.mjs` 固定检索文档的来源版本。业务查询使用本次响应中的版本和覆盖范围。

图文报告通过聊天中的报告工具创建。在生成期间可以继续聊天。报告正文、图件和来源保存在同一任务目录，发布下载取决于审阅状态。分析与写作方法见[报告技能](../../skills/bgp-event-report/SKILL.md)。
