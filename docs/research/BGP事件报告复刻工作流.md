# BGP 事件报告复刻工作流

从已批准的本地 BGP 小表开始，完成分析、写作、绘图和报告生成。作者决定问题、重要性与解释；工具负责计算、字段绑定、表格和格式。操作顺序适用于新上下文作者，输入为本次基础包和[通用报告技能](../../skills/bgp-event-report/SKILL.md)。

范围遵守 [CONTEXT](../../CONTEXT.md)。输出与真实数据保存在 Git 外。基础数据不足时，记录已有发现和所需最小输入；新采集、数据库查询与 MRT 重处理按任务授权另行安排。历史报告及审阅结果由独立审阅者保留。

## 执行顺序

命令从仓库根目录执行。先用 `--help` 确认环境中的参数；每次选择新的输出目录。

| 步骤 | 操作 | 完成条件 |
| --- | --- | --- |
| 分析基础数据 | 对已准备的 bundle 执行 `analyze`，用 `author-init` 取得事实导读、问题目录和初始方案 | 读清时区、单位、观察范围、统计窗口和可执行的后续分支。 |
| 定向追问 | 用 `window` 查看过程，`compare-windows` 比较同一实体，`path-compare` 查路径，再 `merge` | 数字及比例对应同一对象、指标和合格窗口；选窗有理由。 |
| 写报告 | 从最终分析执行 `author-init`，读写作辅助及对应事实，完成自然草稿，再绑定正文、按需选表 | 段落解释过程和样本选择，成稿保留所选主要发现。 |
| 配图 | 同一入口生成总览、局部放大、网络后续与状态分布图 | 图窗服务正文问题，标注来自实际行，全部交付图形可读。 |
| 生成 | 执行 `validate`、`render`，核正文、来源与导出图像 | Markdown／HTML 同文，初稿与生成执行记录已留存。 |
| 复核与修正 | 按[协作交接](../../skills/bgp-event-report/references/分析与写作方法.md#协作交接)独立核查已写内容，在任务预算内修正 | 确认错误有原文位置和依据；初稿、最终交付分别判定，缺漏单列。 |

问题目录的 `required_fact_ids` 提示证据覆盖，`aliases` 提供短名。先读来源选样与覆盖说明，再按问题取事实；正文选关键比较，完整资料保留到证据附录。已有输入的 `not_run` 分支先执行。

## 最短开始路径

将 `BUNDLE_PATH` 设为获准基础包目录，`RUN_DIR` 设为本次 Git 外输出目录：

```bash
BUNDLE_PATH='/获准的基础包目录'
RUN_DIR='/Git外的本次输出目录'
python3 scripts/research/bgp_report_workflow.py analyze --bundle "$BUNDLE_PATH" --out "$RUN_DIR/analysis"
ANALYSIS_PATH="$RUN_DIR/analysis/analysis.json"
python3 scripts/research/bgp_report_assembly.py author-init --analysis "$ANALYSIS_PATH" --out "$RUN_DIR/initial_draft"
```

先读 `initial_draft/事实导读.md`。相邻资源变化按实际时间展示两侧完整观察、差值和源行，同时保留原数组索引及可复制的观察引用；选集仍是原事实中绝对差值最大的前 K 对。作者据此选择值得解释的变化，再核查阶段窗口。导读也列出来源已声明的前缀纳入和后态保存条件，沿用来源原文。

固定前缀事实的 `values.comparison_basis` 分别提供 `baseline_at`（固定集合基线）、`before_at`／`after_at`（两次实际观测）。`values.category_comparisons` 按 `fixed_population`、`known_pairs`、`changed_known_pairs` 分别给出分母、分项、份额及全部最大类别；导读展示这些字段，作者按所述集合解释“主要类别”或“主要变化方向”。旧分析缺少新增字段时仍可读取，时点与分母回到原来源核对。

再读 `question_catalog.json`、`写作辅助.json` 和 `写作说明.md`。辅助的 `fact_index` 并列 alias、id、kind、metric、unit、population、time_window；编号只用于定位。按短名读取完整事实的对象、时窗和 limitations，再列实际窗口下的发现与证据提纲：

```bash
python3 scripts/research/bgp_report_assembly.py fact --analysis "$ANALYSIS_PATH" --fact-id resources --out "$RUN_DIR/resource_fact.json"
```

常用短名包括 `resources`、`changes`、`activity.announce`、`activity.withdraw`、`network.AS<ASN>`、`objects`、`objects.AS<ASN>`、`paths`、`followup`、`resource_day.YYYY-MM-DD`；以本次目录实际提供的别名为准。

尚无基础包时，先按现有配置规范填写来源及分析参数，运行 `bgp_report_workflow.py prepare --config CONFIG_PATH --out BUNDLE_PATH`。适配器与原始表结构须匹配；更换数据后重新生成分析。

## 按问题补充取证

| 问题 | 所需动作与判断 |
| --- | --- |
| 主要变化有多大、持续到何时？ | 以实际对象、指标和时窗组织阶段，核极值、代表值、转折两侧相邻观察与期末。 |
| 网络之间有何差异？ | 采用相同选窗，各网使用自己的参照；按比较需要选核心表，名称和 ASN 一同列出。 |
| 数量变化涉及哪些原前缀？ | 先读纳入与保存条件，再解释样本变化；与地址空间并列时保留各自口径，量化贡献需同口径对象对应。 |
| 具体路径怎样改变？ | 有输入时运行 `path-compare`；比较同前缀、同对等体与两个实际时点，保留完整路径和来源条件。 |
| 后续变化值得怎样展开？ | 依据候选与实际记录选择窗口或网络，再用局部图、精确观察和同窗比较解释。 |

以下时间、ASN 和理由均从本次问题确定。国家及多个网络的两窗比较与图件优先用[两窗交付入口](#两窗比较与配图)。单独取证时，`window` 查看点值与阶段过程，同一实体的跨窗变化用 `compare-windows`：

```bash
python3 scripts/research/bgp_report_workflow.py window --bundle "$BUNDLE_PATH" --series country --start UTC_START --end UTC_END --reason '查看极值前后的变化过程' --out "$RUN_DIR/window_check"
python3 scripts/research/bgp_report_workflow.py compare-windows --bundle "$BUNDLE_PATH" --series asn --asn ASN --reference-start REF_START --reference-end REF_END --start UTC_START --end UTC_END --metric all --reason '比较该网络两个窗口的变化' --out "$RUN_DIR/window_comparison"
python3 scripts/research/bgp_report_workflow.py path-compare --bundle "$BUNDLE_PATH" --out "$RUN_DIR/path_check"
python3 scripts/research/bgp_report_assembly.py merge --analysis "$ANALYSIS_PATH" --supplement "$RUN_DIR/window_check/window.json" --supplement "$RUN_DIR/window_comparison/compare_windows.json" --supplement "$RUN_DIR/path_check/path_compare.json" --out "$RUN_DIR/analysis_with_checks.json"
ANALYSIS_PATH="$RUN_DIR/analysis_with_checks.json"
python3 scripts/research/bgp_report_assembly.py author-init --analysis "$ANALYSIS_PATH" --out "$RUN_DIR/draft"
```

单网补点使用 `window --series asn --asn ASN`。全国两窗比较用 `compare-windows --series country`，省略 `--asn`；`--metric` 可选 all、resource、announce、withdraw。它同时保存 `compare_windows.json` 与来源索引，也可直接作为 `author-init --analysis` 的输入完成小范围报告。

只合并实际执行、绑定同一输入的补充文件；合并后以最终分析重新初始化并查看目录，核正文短名／ID 的实际绑定。编号仅定位；按对象、指标、实际起止和边界识别阶段，相同窗合为一个阶段。短窗含逐点 observations，长窗先读首末、极值、代表值与相邻变化。

### 读清每个窗口

- `window` 按资源时刻取 `[start,end]`；`compare-windows` 的资源取 `(start,end]`，通告／撤回取完整落入 `[start,end)` 的来源区间。各事实保留自己的边界。
- 网络参照为事件前一个 UTC 来源日，事件范围由基础包 `scope.event_date` 与 `parameters.event_window_days` 决定；资源窗采用 `(start, end]`。另行补窗会产生新事实，原网络比较保持原窗口。
- 网络事实显式提供 `reference_window`、`event_window`、`report_window` 和 `reobservation_search_window`。`event_samples/event_missing_slots` 属于事件窗，`actual_samples/observed_slot_audit.missing_slots` 属于全窗。
- `event_reobserved` 限事件窗，`first_reobserved` 可在事件窗后；状态采用 `event_status_text`。各观察记录同时含行键、时刻、值与单位。
- 新报告的资源日比较使用 `resource_calendar_day`，短名为 `resource_day.YYYY-MM-DD`：按资源实际 `at` 的 UTC 日期 `[当日零时,次日零时)` 分组，正文与 `resource_days` 表共用同一日事实。各卡绑定该日期确切已保存行；首末日可能不完整，未知 保持未知。
- 历史 `resource_daily`／`day.YYYY-MM-DD` 保留原值，按活动来源日分组，资源边界为 `(当日零时,次日零时]`；目录的 `reading_note` 标明区别。没有新日卡的旧分析，日表继续读取 `followup.daily_by_resource_at`。原参照可用性说明、参照分母及活动统计沿用各自定义，使用原绑定参照进行比较。

单 CSV 助手的 `[start, end)` 约定仅适用于该助手。

两窗结果的 `values.comparable_summary.qualified` 表明完整比较条件：资源比较两个完整窗中位数，通告／撤回比较完整且等长窗口的总量。`difference` 为比较减参照，`ratio` 为比较除参照，`relative_change` 为 ratio 减一；零参照的后两项仍为未知。该入口计算自身变化，不计算国家份额。

有缺测时，`known_sample_sum` 表示已知样本合计，`complete_window_total` 保留未知；资源的 `sample_reference_median`、`sample_status_text` 只解释同一对象的已知样本。预期、实际、已知样本数随结果保留，详细不可比原因在事实附录。

## 编辑事实绑定的主张方案

按[写作方法](../../skills/bgp-event-report/references/分析与写作方法.md#从证据组织正文)完成自然草稿后，用可选的 `--draft` 将原段落导入待绑定方案，再逐处替换事实引用：

```bash
NATURAL_DRAFT_PATH="$RUN_DIR/正文草稿.md"
python3 -B scripts/research/bgp_report_assembly.py author-init --analysis "$ANALYSIS_PATH" --draft "$NATURAL_DRAFT_PATH" --out "$RUN_DIR/bound_draft"
```

草稿为 UTF-8，仅支持一个起始 `# 主标题`、`## 章节`及空行分隔的普通段落；主标题后、首章前的文字保留为无章节标题的开篇。列表、表格、代码、引用、HTML、行内格式及其他标题层级须显式映射，识别到未支持结构时按原行报错，整次导入停止。省略 `--draft` 时保留原主题占位入口，此参数只用于 `author-init`。

方案的 `draft_source` 保存原稿路径、SHA-256、标题行和段落数；各段保留稳定 `id` 与 `source_lines`。编辑计划，保留原稿和对应身份；原稿变化后重新导入及审阅。初始自然数字可进入待绑定方案，仍需通过原有校验。根据证据纠错、合并或删改时保留依据，不机械保留草稿错误。下面只演示一段绑定正文，图 ID 按本次清单分配：

```json
{
  "id": "main_event",
  "title": "主要路由变化",
  "blocks": [
    {
      "type": "paragraph",
      "template": "可见 IPv4 地址空间的最低观测为 {{resources#/values/minimum_observation|observation_prose}}。"
    }
  ],
  "chart_ids": ["timeline_zoom"]
}
```

首句写变化，再交代阶段与比较；在发现附近说明实际纳入或保存条件。度量定义集中，关系词按对象和时间核实。段落 `fact_ids/answers` 由插值推导；首稿用 `model_draft`，操作细节留工作记录。

| 写法 | 用途 |
| --- | --- |
| `{{短名#/字段/路径\|observation_prose}}` | 输出“值 单位（UTC 日期时刻）”；通告／撤回保留完整来源区间及左闭右开边界。整分省秒，其余保留，适合正文。 |
| `{{短名#/字段/路径\|observation}}` | 保留原来的时刻／区间在前、值与单位在后的完整观察格式。 |
| `{{短名#/字段/路径\|quantity}}` | 输出数量及该字段对应的对象单位。 |
| `{{短名#/time_window\|window}}` | 展示窗口及开闭边界。 |
| `{{objects#/values/comparison_basis\|prefix_basis}}` | 一并给出固定集合基线与两次实际配对时点；逐 AS 事实使用对应短名。 |
| `{{objects#/values/category_comparisons/known_pairs\|category_comparison}}` | 给出该分母内的最大类别、数量与份额，保留并列或空集合；比较其他集合时替换为其实际字段。 |
| `relative_change`／`relative_increase` 字段配 `\|change` | 整体输出“上升／下降”与正幅度、零时“不变”、空值 未知；无需另加方向词。 |
| `number`、`integer`、`fixed2`、`percent2`、`raw` | 常规标量格式；`percent2` 将比例乘百并保留符号，适合“相对变化为…”。 |

绑定输入的 `model_draft` 用完整观察格式输出点值与时间；`raw` 或省略格式时只接受标量，字典／列表改用对应展示格式或真实表格块，完整结构留在证据附录。旧散字段会提示替代引用，明确的方向词与负百分比矛盾会被拒绝。分布中位数、计数可单独引用，标题支持插值；`IPv4`、`IPv6`、`/24`、`/48` 可直接写。倍数、份额及正向降幅按各自含义表达，`change` 仅用于上述有符号变化字段。

未绑定数字的错误提供段落 ID 或标题位置及附近片段，按定位修正事实引用；原有严格绑定仍生效。失败保留当次命令、退出码和原始 stdout／stderr，事后说明另记。

`写作辅助.json` 的 `optional_tables` 列出有证据的表、用途和可复制的 `block`。段落引用表时可写 `"table_refs": ["path_examples"]`，对应类型的真实 `table` 块须出现在报告中，允许放在后续章节；工具不自动插表。绑定稿零表时另检查少量表引用句式，完整中文含义仍由作者核查。路径表注保留时点、选择范围和条件简注，完整执行条件仍在事实证据中；目录和提示保留在写作侧。

`prefix_pairs` 的近表注从绑定 manifest 的 `adapter_metadata.prefix_basis` 与 `prefix_snapshots.capture_scope` 照录非空原文，分别标为前缀纳入依据、后态保存范围，与报告选例规则分开。表格的 `source_conditions` 保留字段名、原文及清单摘要；清单摘要变化时拒绝读取。绑定旧计划重新渲染时也会新增这些来源注和元数据；无绑定的旧分析沿用原有显示，旧报告结果文件保持原样。

旧 `init/claims` 结构保持兼容；绑定输入的新稿仍受完整观察规则约束。`toolchain_demo` 与无绑定的历史分析保留原结构展示方式；新写作使用 `author-init`。

## 同一入口生成图表

使用已安装锁定报告依赖的 Python，环境准备见[事件报告部署](../runbooks/问数服务.md#事件报告部署)。将 `DOCS_PY` 设为该环境的实际入口。图 ID 为 `timeline`、`transitions`、`timeline_zoom`、`network_followup`，多页网络图继续编号。

```bash
DOCS_PY='/报告虚拟环境/bin/python'
"$DOCS_PY" scripts/research/bgp_report_charts.py --bundle "$BUNDLE_PATH" --analysis "$ANALYSIS_PATH" --out "$RUN_DIR/charts"
```

默认窗口用于初看；定稿按段落选择实际图窗，局部图包含主要转折前后。调整时加 `--config CHART_CONFIG` 并用新输出目录；`--font FONT_PATH` 可指定字体。配置为 JSON，各窗口含 `start`、`end`（带时区 ISO 时间）和非空 `reason`，须位于数据范围内：

| 键 | 格式与作用 |
| --- | --- |
| `main_window` | 正文所述局部窗口，须为全观察期的严格子窗，可共享一个端点，含两端实际坐标。显式全期配置在输出前拒绝。 |
| `followup_window` | 声明事件窗之后的网络观察；起点不早于 `scope.event_date` 的 UTC 零点加 `event_window_days`。 |
| `network_window` | 任意选定网络时段；与 `followup_window` 互斥，显示为“选定时段”。 |
| `network_asns` | 本次基础包实际提供、无重复的 ASN 列表；默认全部，每页最多八网。 |
| `annotations` | 按图 ID、指标组织；每条只给 `row_id` 或实际 `at`，每面板至多四条。 |

未指定 `main_window` 且默认范围覆盖全期时，保留全部样本，显示为“观察期总览”（`overview`）；严格子窗为 `local_zoom`。历史 ID `timeline_zoom` 保留，两张时序图的清单与规范均提供实际 `role/window`，标题、图注和文件名与角色一致。

未指定网络窗口时，存在声明事件窗之后的观察区间则默认画后续，其他情形画一般观察期。该边界属于声明的分析窗。历史 ID `network_followup` 保持兼容；标题、图注及规范按实际角色和 UTC 日期显示，规范的 `windows.network_window` 保存有效窗。

标注位置与文字从选中行生成。`annotations` 可用 `timeline`、`timeline_zoom`、`network_followup:ASN`，指标为 `resource`、`announce`、`withdraw`（网络图只用 resource）；装配用 `charts.json` 中的图 ID。`at` 匹配行的实际资源时刻；通告／撤回推荐用 `row_id`，工具以活动区间中点定位并显示完整起止。

`charts.json` 用于装配；`chart_contract.json` 保存图窗、角色、刻度、断线与行标注；`generation_receipt.json` 保存入口、代码、字体和输入摘要。逐张查看 PNG，核对 SVG 的对应图形、量轴刻度和单位；图注与实际时间轴一致。

### 两窗比较与配图

`deliver-windows` 一次完成国家及指定 AS 的资源、通告、撤回比较，并复用同一事实的绑定行导出和绘图。各 AS 使用自己的参照。`--asns` 可省略以仅比较国家；指定时使用基础包中实际存在且不重复的 ASN，至多八个。

```bash
"$DOCS_PY" -B scripts/research/bgp_report_series.py deliver-windows --bundle "$BUNDLE_PATH" --asns ASN1 ASN2 --reference-start REF_START --reference-end REF_END --start UTC_START --end UTC_END --reason '比较国家与选定网络的两个窗口' --plot-python "$DOCS_PY" --out "$RUN_DIR/two_windows"
```

`comparison.json` 可直接作为 `author-init --analysis` 的输入，`charts.json` 用于该分析的 `render --charts`。输出还包括 PNG／SVG、`series/<alias>/` 中的 CSV、来源规范与绘图绑定核对，以及 `delivery_receipt.json` 和逐图调用日志。资源坐标使用实际 `at`，活动坐标使用 `activity_start`，CSV 同时保留活动起止与资源时点；筛选边界沿用[窗口定义](#读清每个窗口)。

没有已知数值的图保留在执行记录的 `omissions` 中；已完成生成的状态为 `delivered_visual_review_pending`，绘图失败保留 `generation_incomplete`。生成与绑定核对后仍需查看实际图形并复核正文。

已有单项两窗事实时，用实际短名导出其绑定行，再调用已有绘图器：

```bash
python3 scripts/research/bgp_report_series.py --analysis "$RUN_DIR/window_comparison/compare_windows.json" --fact-id FACT_ALIAS --out "$RUN_DIR/series" --plot-python "$DOCS_PY"
sh "$RUN_DIR/series/plot.sh"
```

导出 `series.csv`、`source_contract.json`、`plot.sh` 和 `绘图说明.md`；脚本生成 PNG／SVG 后核对绑定行，结果见 `plot_binding_check.json`。此入口沿用事实所选行，不再传筛选用 start/end；资源按实际时点、通告／撤回按来源区间起点定位。独立 CSV 仍使用[制图入口](../../skills/bgp-event-report/scripts/plot_timeline.py)及文档 Python。

## 生成正文并完成审阅

开头写主要发现，简短方法放后，证据采用独立索引。用 `sections[].chart_ids` 将图放到解释它的章节，摘要可设 `[]`。只要有一节显式指定，清单中的每张图就须分配一次；按实际 ID 覆盖多页图。省略全部 `chart_ids` 时兼容旧方案的按问题自动放置。

```bash
PLAN_PATH="$RUN_DIR/bound_draft/plan.json"
python3 scripts/research/bgp_report_assembly.py validate --analysis "$ANALYSIS_PATH" --plan "$PLAN_PATH" --out "$RUN_DIR/plan_check.json"
python3 scripts/research/bgp_report_assembly.py render --analysis "$ANALYSIS_PATH" --plan "$PLAN_PATH" --charts "$RUN_DIR/charts/charts.json" --out "$RUN_DIR/report"
```

`PLAN_PATH` 指向本次实际编辑的方案；使用未导入草稿的原入口时，改为对应的 `draft/plan.json` 或 `initial_draft/plan.json`。不交付图表时省略 `--charts`，各节 `chart_ids` 为空或省略。

`render` 同时生成 `report.md`、`report.html`、`document_content.json`、`evidence_index.json`、`assembly_receipt.json` 与所用 `plan.json`。两种阅读格式来自同一组正文段落与表格。正文用短证据编号链接附录；长 ID、来源状态和校验详情留在附录及执行记录。

带 `draft_source` 的计划还生成 `draft_comparison.json` 和 `草稿逐段对照.md`。原稿摘要在校验和渲染时复核；对照按原段落 ID 比较实际保存到文件的 `document_content.json`，并保留原文、最终文字、原行及结果文件摘要。状态为 `same_text`（文本相同）、`rewritten`（改写）、`missing`（缺失），新增段落另列。插值展开后完全同文仍是相同；同 ID 改成表格算正文段落缺失。无原稿绑定的旧方案不生成这两份对照。

逐项结合证据检查改写、合并与删除，尽量保留未受纠错影响的分析和证据；缺失段落记入内容保留记录。机器对照描述文本变化，文本相同、引用覆盖和结构通过均不证明自然语言解释正确，正文仍须独立复核。

`validate` 结果和 `assembly_receipt.json` 的 `body_fact_ids` 记录标题、段落与显式表引用，`appendix_fact_ids` 记录自动证据附录收录的全部已用事实，`appendix_only_fact_ids` 为后者减前者；`coverage.by_question` 给各问题的数量。这些字段只报告引用覆盖，`structural_pass_semantics_unreviewed` 仍需含义审阅。

结构通过后按[协作交接](../../skills/bgp-event-report/references/分析与写作方法.md#协作交接)复核正文与实际图像；“主要类别”等解释连同其分母核对，固定集合基线与两次观测分别读取。缺漏、编辑建议和未核验范围留在审阅及交付记录，修正只接收确认错误的位置与依据。页面视觉检查另行记录。

`smoke --analysis ANALYSIS --out OUT` 保留为有明确标识的无模型工具演示。自动计算、模型写作与独立审阅分别记录；一次运行结果不能替代跨事件效果验证。作者材料保持基础数据与通用方法，历史答案留在审阅侧。
