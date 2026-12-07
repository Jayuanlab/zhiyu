# Zhiyu Personal Agent v2 架构重构总览与控制契约

本文档记录围绕「将 Zhiyu 重构为真正的个人智能体（Personal Agent）」所对齐的架构决策、目标分层、数据与记忆设计、工程控制论约束及分阶段落地路线。

本架构在保留原项目 **Pi Harness 执行底座** 与 **工程控制论安全边界** 精华的前提下，解决原单体架构中“Web 耦合内核、记忆/调度概念分裂、多车间工厂心智过重、垂直业务硬编码、依赖 Docker PostgreSQL”的问题。

> 核心定位：**一个常驻本地的个人智能体内核（`apps/daemon`）+ 瘦桌面 Web 控制台（`apps/console`）+ 零 Docker 本地存储（SQLite + 可读 Markdown）+ 插件化能力外设。**

---

## 1. 背景与现状诊断

基于 `pi` 分支当前仓库结构，现有实现已演进为塞在 Next.js 中的重型多领域单体：

- **代码体量高度耦合在 Web 单体中**：
  - `apps/web/lib` 包含 39 个子目录、922 个 TypeScript 文件；
  - `apps/web/app/api` 包含 221 个 API 路由文件；
  - `apps/web/components` 包含 350 个组件文件；
  - `packages/` 包含 16 个子包、403 个 TypeScript 文件。
- **核心架构痛点**：
  1. **Agent 内核与 Web UI 紧耦合**：对话、Pi Runtime、定时任务、记忆管理、权限审核全写在 Next.js 内部，难以作为常驻后台服务独立运行并同时服务桌面 Web、微信、CLI 等多交互通道。
  2. **历史演进导致记忆与执行层概念分裂**：
     - 记忆/上下文分裂为 `brain`、`memory`、`interactions`、`insights`、`knowledge-pipeline`、`owner-context`、`rag`、`personal-day`、`chronicle` 等近十个目录；
     - 运行/调度分裂为 `workshops`、`work-runtime`、`loops`、`cron`、`runtime`、`runtime-api`、`runtime-worker`、`work-evolution`、`harness-evolution`；
     - 存储同时背负 PostgreSQL（`apps/web/lib/db/migrations` 累积 170 个迁移文件，含 `affiliates`、`stripeEvents`、`subscriptions`、`marketing_automation`、`characters` 等历史 SaaS/多租户遗留表）、SQLite/`sqlite-vec`、IndexedDB 与 Chroma/Redis 适配。
  3. **垂直业务硬编码在核心仓库里**：`quant`、`markets`、`douyin`、`video`、`wechat-desktop`、`wechat-local`、`markmap`、`editors` 直接散落于 `apps/web/lib` 与 `app/api`，修改内核容易牵动业务，扩展外设成本高。
  4. **产品心智偏重**：“老板管理多个 YAML 车间（Work / Loop / 协作请求 / 质量管家）”更偏多智能体工厂控制台，对单人高频使用的 Personal Agent 而言运维与理解成本过高。

---

## 2. 核心架构决策汇总（8 项 ADR）

| 序号 | 决策维度 | 最终选择 | 核心取舍与边界说明 |
| --- | --- | --- | --- |
| **ADR-1** | 产品心智与智能体形态 | **单一主管家 + 按需轻量专职模式** | 平时只与 1 个懂主人的主 Agent（Chief-of-Staff）对话；复杂或周期性事务由它按需派生轻量后台任务或专职子流程，不再暴露重型“多车间工厂”管理面板。 |
| **ADR-2** | 核心场景与业务取舍 | **聚焦个人通用闭环，剥离垂类重模块** | **一等保留**：个人记忆/知识与每日上下文、主动信息追踪与深度研究、个人消息通道（微信等）、本机文件与电脑协同。<br>**剥离/归档**：量化投资模拟盘（`quant`/`markets`）、视频与抖音发布（`video`/`douyin`）及历史 SaaS 多租户/计费模块。 |
| **ADR-3** | 运行时进程拓扑 | **独立本地 Agent Daemon + 瘦 Web 控制台** | 核心引擎抽离为独立本机常驻进程 `apps/daemon`（绑定 `127.0.0.1` 提供 HTTP/SSE/WS API）；`apps/console` 降级为纯客户端控制台，便于未来无缝接入微信、CLI 与桌面托盘。 |
| **ADR-4** | 存储与持久化架构 | **零 Docker 轻量存储（SQLite + 本地 Markdown）** | 结构化状态、原始事件、审批收件箱、审计与检索索引（FTS5 + `sqlite-vec`）存 SQLite；个人画像、记忆、每日简报、知识笔记与产物存本地可读 Markdown 目录。开机秒启，单目录即可完整备份且人机共读。 |
| **ADR-5** | 记忆分层与写入策略 | **三层统一 + 低摩擦透明沉淀** | Layer 1 原始观测只追加不可变（SQLite）；Layer 2 工作态与 Layer 3 长期记忆/知识以 Markdown + SQLite 索引协同保存。普通事实/资料由 Agent 带来源自动写入，主人可随时一键纠错（`owner_override` 最高优先级）；仅修改 `IDENTITY.md` 核心规则或敏感偏好需主人确认。 |
| **ADR-6** | 自主边界与主动触达 | **风险分级 + 统一收件箱（Inbox）** | 继承 `denied` 优先于 `allowed` 原则：只读观测、检索研究、整理笔记、草拟回复自动执行；对外发微信、破坏性文件操作、高危本机命令一律进统一收件箱审批；后台定期简报与异常接管同样汇聚于收件箱。 |
| **ADR-7** | 扩展性与插件架构 | **极简内置原子工具 + MCP + `SKILL.md` + Channel Adapter** | 内核仅保留记忆、任务/调度、审批、基础文件与受控 Shell 原子工具；外部工具（搜索/浏览器/日历等）走标准 MCP；方法论走 `SKILL.md`（不授权限）；微信等交互入口走 Channel Adapter。 |
| **ADR-8** | 工程落地与重构策略 | **新分支绞杀者模式（Strangler Fig）** | 从 `pi` 切出 `arch/personal-agent-v2` 分支，在 monorepo 内新建干净的 `apps/daemon`、`apps/console` 与 `packages/agent-core`，精准抽取旧代码精华；过渡期保留 `apps/web` 对照与运行，新主干跑通日常使用后再于 Phase 4 归档移除旧模块。 |

---

## 3. 目标整体架构与目录骨架

### 3.1 四层系统架构图

```mermaid
flowchart TB
    subgraph Channels["1. 交互与触发通道 (Channels)"]
        Console["apps/console (瘦桌面 Web 控制台)"]
        WeChat["WeChatChannelAdapter (接 tools/wechat-desktop-service)"]
        Scheduler["Cron / Event Trigger (定时与事件唤醒)"]
        CLI["未来扩展: CLI / 桌面托盘"]
    end

    subgraph Daemon["2. 个人智能体常驻内核 (apps/daemon · 127.0.0.1)"]
        API["Local HTTP + SSE/WS API"]
        Agent["主管家 Chief-of-Staff & 轻量 Task Runner"]
        Harness["Pi Agent Harness (复用模型协议与工具适配)"]
        Policy["Policy Engine (denied 优先 · 风险分级 · 租约 · 幂等)"]
        Inbox["Unified Inbox (审批队列 · 定时简报 · 异常接管)"]
    end

    subgraph State["3. 三层个人状态与记忆 (packages/agent-core)"]
        RawDB[("Layer 1 & 控制态: SQLite (raw_events / tasks / inbox / audit)")]
        IndexDB[("检索索引: SQLite FTS5 + sqlite-vec")]
        Workspace["本地可读 Workspace (Markdown: IDENTITY / memory / daily / knowledge / artifacts)"]
    end

    subgraph Capabilities["4. 能力插件层 (Capabilities)"]
        Builtin["内置原子工具 (记忆 / 任务 / 审批 / 受控文件与Shell)"]
        MCP["MCP Servers (搜索 / 浏览器 / 日历 / 外部扩展)"]
        Skills["skills/*/SKILL.md (只读方法论, 不授予工具权限)"]
    end

    Console & WeChat & Scheduler & CLI --> API
    API --> Agent
    Agent --> Harness
    Harness --> Policy
    Policy -->|允许| Builtin & MCP
    Policy -->|需审核| Inbox
    Policy -->|拒绝| RawDB
    Inbox -->|批准后重验| Policy
    Skills -.->|按需只读注入| Harness
    Agent & WeChat & Builtin --> RawDB
    Agent --> Workspace
    Workspace <--> IndexDB
```

### 3.2 Monorepo 与个人数据目录目标骨架

#### 仓库结构（新骨架与过渡期旧目录关系）

```text
zhiyu/
├── apps/
│   ├── daemon/                 # 独立常驻 Personal Agent 内核（HTTP/SSE + 调度器 + 通道适配）
│   └── console/                # 瘦桌面 Web 控制台（对话 / 收件箱 / 记忆与知识 / 任务与定时 / 设置）
├── packages/
│   └── agent-core/             # 核心领域库（SQLite + Markdown 同步 + Policy + Scheduler + MCP + WeChat + src/pi-runtime）
├── skills/                     # 精选保留的个人通用技能（只读方法论，不授予工具权限）
└── tools/
    └── wechat-desktop-service/ # 独立微信桌面外设服务（通过 WeChatChannelAdapter 接入 daemon）
```

> **Phase 4 归档说明**：原 `apps/web`、16 个旧单体子包、量化/视频垂类工具（`tools/quant-service`、`tools/douyin-publisher`、`tools/ai-release-video-agent`）与车间模板 `manifests/` 已在 Phase 4 从主工作区移除；完整历史代码保留于 Git 分支 `pi`（提交 `445e89d`）。

#### 本地个人数据根目录（默认 `~/.zhiyu/` 或可配置 `./data/`）

单目录即可完成个人全部数据备份、迁移或用 Obsidian / VSCode 直接浏览编辑：

```text
~/.zhiyu/
├── zhiyu.db                    # SQLite 主库（WAL 模式，含 FTS5 与 sqlite-vec 索引表）
├── config.json                 # 非敏感运行配置（端口、MCP 清单、通道开关、工作区白名单路径）
└── workspace/                  # 人机共读 Markdown 工作区
    ├── IDENTITY.md             # 主人画像、长期偏好、工作风格与红线规则（改动需确认）
    ├── memory/                 # 自动沉淀的结构化长期记忆（带 source_event_ids 与修订标记）
    │   ├── people/             # 联系人与关系上下文
    │   ├── projects/           # 进行中事项与项目笔记
    │   └── facts.md            # 通用事实、习惯与环境约束
    ├── daily/                  # 每日上下文与晨/晚简报（YYYY-MM-DD.md）
    ├── knowledge/              # 深度研究报告、沉淀文档与个人资料整理
    └── artifacts/              # 任务产出的文件与草稿附件
```

---

## 4. 数据存储与三层记忆详细设计

### 4.1 SQLite 核心表蓝图（12 张核心表）

从旧仓库 170 个 PG 迁移文件收敛为清晰、自包含的 SQLite Schema，按职责分为四组：

| 分组 | 表名 | 核心字段与设计约束 |
| --- | --- | --- |
| **Layer 1 原始事实** | `raw_events` | `id`, `source` (`console`/`wechat`/`file`/`web`/`scheduler`), `external_id`, `payload_json`, `observed_at`, `freshness_ttl_sec`, `provider_status`, `warning`, `created_at`。<br>**约束**：严格只追加（append-only），任何 Agent 或任务不可修改/删除。 |
| **Layer 2 运行与工作态** | `sessions` | `id`, `channel`, `title`, `mode` (`chief`/`task`), `status`, `created_at`, `updated_at`。 |
| | `messages` | `id`, `session_id`, `role`, `content_json`, `raw_event_id`, `token_usage`, `created_at`。 |
| | `tasks` | `id`, `title`, `goal`, `owner_mode` (`chief`/`subtask`), `status` (`active`/`paused`/`completed`/`failed`), `checkpoint_json`, `source_event_ids_json`, `created_at`, `updated_at`。 |
| | `task_runs` | `id`, `task_id`, `schedule_id`, `status`, `lease_owner`, `lease_expires_at`, `heartbeat_at`, `input_snapshot_json`, `result_summary`, `error_code`, `error_message`, `started_at`, `finished_at`。<br>**约束**：通过 `lease_owner` + `lease_expires_at` 防止重启后并发重入。 |
| | `schedules` | `id`, `task_id`, `cron_expr`, `timezone`, `enabled`, `next_run_at`, `last_run_at`, `last_status`, `failure_streak`。<br>**约束**：连续失败自动退避并在页面显式暴露状态。 |
| **Layer 3 记忆检索与溯源** | `memory_index` | `id`, `file_path`, `section_anchor`, `kind` (`identity`/`fact`/`preference`/`person`/`project`/`daily`/`knowledge`), `content_hash`, `summary`, `source_event_ids_json`, `confidence`, `trust_level` (`auto`/`verified`/`owner_override`), `valid_until`, `updated_at`。<br>配合 `memory_fts`（SQLite FTS5 虚表）与 `memory_vectors`（`sqlite-vec` 向量表）做混合检索。 |
| | `memory_revisions` | `id`, `file_path`, `memory_id`, `actor` (`agent`/`owner`), `action` (`create`/`update`/`override`/`rollback`), `before_snapshot`, `after_snapshot`, `reason`, `source_event_ids_json`, `created_at`。<br>**约束**：支持控制台一键回滚任意一次记忆改写。 |
| **控制边界与配置** | `inbox_items` | `id`, `kind` (`approval`/`briefing`/`attention`), `status` (`pending`/`approved`/`rejected`/`expired`/`executed`/`failed`), `title`, `summary`, `action_type`, `action_payload_json`, `risk_level`, `idempotency_key`, `expires_at`, `resolved_by`, `resolved_at`, `execution_result_json`, `created_at`。<br>**约束**：`idempotency_key` 唯一约束保证批准不会重复执行；批准后重新校验策略再执行。 |
| | `policy_rules` | `id`, `scope` (`global`/`channel`/`tool`), `effect` (`deny`/`confirm`/`allow`), `action_pattern`, `resource_pattern`, `condition_json`, `priority`, `reason`, `enabled`。<br>**约束**：评估时 `deny` 永远优先于 `confirm` 和 `allow`。 |
| | `audit_logs` | `id`, `actor`, `run_id`, `session_id`, `tool_name`, `action_type`, `decision` (`allow`/`confirm`/`deny`), `idempotency_key`, `target_resource`, `input_summary`, `outcome`, `error`, `created_at`。<br>**约束**：所有工具调用与策略裁决全量只追加记录。 |
| | `model_profiles` | `id`, `name`, `purpose` (`main`/`fast`/`embedding`), `protocol` (`openai-completions`/`openai-responses`/`anthropic-messages`), `base_url`, `api_key_encrypted`, `model_id`, `is_active`, `revision`, `updated_at`。 |

### 4.2 Markdown Workspace 与 SQLite 索引同步规范

1. **人机共读，文件即正本（Memory/Knowledge）**：
   - 长期记忆、每日简报、知识文档与 `IDENTITY.md` 均以标准 Markdown（含轻量 YAML Frontmatter：`id`、`sources`、`updated_at`、`trust_level`）落盘在 `workspace/`。
   - 每次写入前先生成 `memory_revisions` 快照；删除或大幅重写受保护文件需经 Policy 检查。
2. **增量监听与哈希对齐**：
   - Daemon 启动文件监听器（及启动全量核对），比对 `workspace/**/*.md` 的 `content_hash` 与 `memory_index`：
     - 用户用 Obsidian / VSCode 手动修改了任意 Markdown 文件，系统自动检测变更并标记为 `trust_level = 'owner_override'`，同步更新 FTS5 与向量索引。
3. **冲突与纠错优先级**：
   - 召回与上下文组装优先级：**`IDENTITY.md` 规则 > `owner_override` 手工纠错 > `verified` 已核验记忆 > `auto` 自动沉淀记忆**。
   - Agent 不得覆写标记为 `owner_override` 的段落，除非通过收件箱获主人批准。

---

## 5. 工程控制论十要素契约（对齐 `AGENTS.md`）

1. **被控对象**：个人本地工作区文件、三层个人记忆与知识库、后台研究与定时任务、受控本机命令与微信消息外发队列。
2. **观测输入与新鲜度**：
   - 所有外部消息、文件读取、网页抓取、MCP 返回在进入推理前先落 `raw_events` 或附带 `input_snapshot`（来源、抓取时间、TTL、provider 状态）。
   - 任一数据源离线或降级（如 `wechat-desktop-service` 未启动、某 MCP Server 断连、Embedding 离线）必须在返回结果与控制台状态栏显式暴露 `provider` / `warning` / `degraded` 原因，严禁伪装成完整数据。
3. **结构化可追溯状态**：
   - 运行态、任务检查点、审批流、审计日志全部存 SQLite；每条自动沉淀记忆与每份简报都必须携带 `source_event_ids` 追溯链路。
4. **控制动作（幂等、可审计、可回滚）**：
   - 所有带副作用的工具动作在执行前生成确定性 `idempotency_key`，防止重试/重连导致重复发微信或重复创建文件；
   - 文件写/改前在 `memory_revisions` 或临时快照保留原内容，支持在控制台一键回滚；
   - 每次控制决策与执行结果强制写入 `audit_logs`。
5. **三层安全边界矩阵（`denied` 永远优先于 `allowed`）**：
   - **`Deny`（永禁，直接阻断）**：真实资金/支付/交易、关闭或篡改审计日志、修改自身安全策略放宽权限、访问敏感系统目录（如浏览器凭据库/SSH 私钥/系统关键目录）、不可逆批量清空数据。
   - **`Confirm -> Inbox`（需审核，进收件箱）**：对外发送微信或任何外部消息、删除或覆盖工作区白名单外文件、执行非只读/非白名单本机 Shell 命令、修改 `IDENTITY.md` 核心约束、安装或修改外部 MCP Server 配置。
   - **`Allow`（可自动执行）**：只读检索（本地索引、文件、网页搜索）、运行定时研究并写入 `daily/` 或 `knowledge/` 草稿、带来源沉淀普通事实记忆、生成微信草拟回复（不发送）。
   - **重验规则**：收件箱点击「批准」后，执行前必须重新过一次 `Policy Engine`（若期间规则收紧为 `deny`，或动作已过期，则必须拒绝执行并记录原因）。
6. **反馈信号闭环**：
   - 主人在收件箱的批准/驳回理由、记忆页面的一键纠错（`owner_override`）、以及对定时简报的评价，均写入 `raw_events` 与 `memory_revisions`，并在后续上下文组装时作为高优先级修正依据。
7. **异常、扰动、降级与人工接管**：
   - 模型流式超时/中断、MCP 进程异常退出、本地磁盘或服务异常均落入 `task_runs.error_code`；
   - 后台定时任务通过执行租约（`lease_owner` + `lease_expires_at` + 心跳）确保进程崩溃重启后不会重复并发执行，超时租约由恢复器标记为 `interrupted` 并可选通知收件箱由人工决定重跑或取消。
8. **用户审核、暂停与纠错入口**：
   - **收件箱**：审批待发送消息/高危操作、查看与签收后台简报、一键处置异常任务；
   - **任务与定时视图**：一键暂停/恢复/立即触发/取消任意后台任务或 `schedule`；
   - **记忆与知识视图**：查看任意记忆的原始事件来源、直接编辑或一键回滚。
9. **页面状态可见性（瘦控制台 5 个核心视图）**：
   - 顶部全局状态栏实时展示：**Daemon 心跳**、**当前模型连接状态**、**外设通道在线状态（微信 / MCP）**、**当前正在运行的任务数**、**收件箱待处理数**（严格区分“后台服务在线”与“任务正在执行”）。
   - 核心 5 个桌面视图：**对话（Chat）**、**收件箱（Inbox）**、**记忆与知识（Memory & Knowledge）**、**任务与定时（Tasks & Schedules）**、**设置与边界（Settings & Policy）**。
10. **防越权、防重复、防静默失败测试矩阵**：
    - `Policy Engine` 单元测试：`deny` 覆盖 `allow`、模糊路径穿越拦截、批准后重验规则变更拒绝；
    - `Inbox` 幂等测试：同一 `idempotency_key` 连续提交批准只执行 1 次外部发送；
    - `Task Lease` 并发与恢复测试：同一 `schedule` 跨节点/重启不双跑，过期租约正确转为可恢复/人工接管状态；
    - `Memory Override` 测试：主人纠错后，旧的自动记忆不再压过 `owner_override`，且回滚能恢复精确快照；
    - 降级显式暴露测试：微信服务离线或 MCP 断连时，返回结构化 `degraded/warning` 而非空成功。

---

## 6. 扩展与能力接入契约

1. **内置原子工具（`packages/agent-core` 内极简闭环，~8–10 个工具）**：
   - 记忆与工作区：`memory_search`、`memory_write`（强制带 `source_event_ids`）、`workspace_read`、`workspace_write`、`workspace_list`；
   - 任务与控制：`task_spawn`（派生轻量后台任务/定时研究）、`inbox_submit`（提交待审动作或简报）；
   - 本机受控执行：`shell_exec`（经 Policy Engine 路径/命令分级，仅只读白名单可直放，其余一律进 Inbox）。
2. **外部工具（MCP）**：
   - 复用 `packages/ai/mcp/src/loader.ts` 作为标准客户端加载器；
   - 所有 MCP 工具在注册进 Pi Harness 前必须包装一层 `PolicyGuard`，按 `<mcp_server>:<tool_name>` 匹配 `policy_rules` 并记录 `audit_logs`；外部新增 MCP 默认处于 `confirm` 保守策略直到主人调整规则。
3. **技能方法论（`SKILL.md`）**：
   - 按需注入 `skills/*/SKILL.md` 说明文本；严格坚持 **读取 Skill 不会授予任何工具权限** 的原则，工具调用仍受当前任务/主会话 Policy 约束。
4. **交互与采集通道（Channel Adapter）**：
   - 统一定义 `ChannelAdapter` 接口：`health()`、`pullEvents(cursor)`（转存 `raw_events`）、`deliverDraft(draft)` / `executeApprovedOutbox(item)`。
   - 首批实现 `WeChatChannelAdapter`，对接独立进程 `tools/wechat-desktop-service`（`127.0.0.1:8765`）；微信采集消息先只追加写入 `raw_events`，任何外发消息必须经过 `inbox_items` 人工批准与幂等发送账本。

---

## 7. 现有仓库资产抽取与处置清单

### 7.1 精准抽离复用的核心资产

| 现有真实路径 | 目标去向 | 复用方式 |
| --- | --- | --- |
| `apps/web/lib/ai/runtime/pi-tool-adapter.ts` | `packages/agent-core` | 抽离 Pi 工具适配契约与结果标准化逻辑 |
| `apps/web/lib/ai/tools/pi-core-tools.ts` | `packages/agent-core` | 参考工具定义与安全路径校验，裁剪掉多租户/车间耦合 |
| `apps/web/lib/ai/model-configuration.ts` | `packages/agent-core` | 复用三协议模型连接解析、校验与配置一致性口径 |
| `packages/ai/mcp/src/loader.ts` | `apps/daemon` / `packages/agent-core` | 直接复用 MCP Server 连接、工具发现与生命周期管理 |
| `packages/ai/rag/src/sqlite-vec-store.ts`、`packages/ai/rag/src/chunking.ts` | `packages/agent-core` | 抽离并适配为 `workspace/` Markdown 分块与 `sqlite-vec` 检索底座 |
| `tools/wechat-desktop-service/server.py`、`apps/web/lib/wechat-desktop/client.ts` | `tools/wechat-desktop-service` + `apps/daemon` | 外设服务原样保留；TS 客户端封装为 `WeChatChannelAdapter` |
| `skills/` 中通用个人技能（如 `agent-frontier-research`、`document-markdown-cleaning`、`agent-browser`、`pdf`、`docx` 等） | `skills/` | 精选保留并按需微调以适配新工具名 |

### 7.2 不迁入新架构 / Phase 4 归档移除的资产

- 垂直重业务：`apps/web/lib/quant`、`apps/web/lib/markets`、`apps/web/lib/douyin`、`apps/web/lib/video`、`tools/quant-service`、`tools/douyin-publisher`、`tools/ai-release-video-agent`、量化专属 `skills/` 与 `manifests/workshops/` 量化模板；
- 历史 SaaS 与多租户遗留：`apps/web/lib/db/affiliates.ts`、`stripeEvents.ts`、`subscriptions.ts`、`vote-queries.ts`、170 个 PG 迁移及 Docker Postgres 启动强依赖；
- 过重的多车间工厂层：重型 `workshops` 编排面板、`work-collaboration`、`harness-evolution` 多车间实验框架，以及分裂的 9 个旧记忆/上下文目录。

---

## 8. 分阶段落地路线图

日常开发与阶段验收遵循桌面 Web 优先原则及开发模式针对性测试策略（无需每次微调跑完整生产构建）。

| 阶段 | 核心目标 | 关键交付物 | 客观验收标准 |
| --- | --- | --- | --- |
| **Phase 0 · 分支与契约落盘** ✅ | 锁定架构基准与目录边界 | `arch/personal-agent-v2` 分支、本架构文档、`docs/README.md` 索引 | 架构决策、表结构、十要素控制契约、资产清单齐备且已落地 |
| **Phase 1 · 最小可运行内核 + 瘦控制台（MVP）** ✅ | 脱离 Docker，跑通“对话 + 本机受控工具 + 审批收件箱”闭环 | `packages/agent-core`（SQLite 建表、Policy Engine、Pi Harness 封装）、`apps/daemon`（HTTP/SSE）、`apps/console`（对话 / 收件箱 / 设置 3 视图） | 1. 零 Docker 秒启 `daemon + console`；<br>2. 对话流式响应与对话内审批正常；<br>3. 触发工作区外写文件或高危命令被拦截进收件箱，批准后重验执行且幂等；`denied` 路径测试全绿 |
| **Phase 2 · 三层记忆与知识检索闭环** ✅ | 跑通个人记忆自动沉淀、人机共读 Markdown 与一键纠错 | `raw_events` 落库、Markdown 监听同步、SQLite FTS5 + `sqlite-vec` 混合检索、控制台「记忆与知识」视图 | 1. 对话与文件事实带 `source_event_ids` 自动写入 `workspace/memory/`；<br>2. 手改 Markdown 或页面纠错立即触发 `owner_override` 并覆盖旧召回；<br>3. 支持任意记忆修订一键回滚 |
| **Phase 3 · 主动研究 + MCP + 微信通道闭环** ✅ | 跑通后台持续研究、外部 MCP 挂载与微信采集-草拟-审批发送 | `schedules` + `task_runs` 租约调度器、MCP Guard 集成、`WeChatChannelAdapter`、控制台「任务与定时」视图 | 1. 定时研究后台跑通并推送简报至收件箱，重启不双跑；<br>2. 挂载 MCP Server 并受 Policy 拦截；<br>3. 微信消息只追加落 `raw_events`，回复草稿经收件箱批准后幂等发出，微信离线时显式暴露降级 |
| **Phase 4 · 全面切换与旧代码归档** ✅ | 完成新旧替换，收口仓库体积 | 抽离自包含 `pi-runtime`、移除 `apps/web` 与废弃垂类/旧包（完整归档见分支 `pi` 提交 `445e89d`）、根目录 `pnpm dev` 默认启动 `daemon + console`、CI 与文档切换 | 仓库仅保留 `packages/agent-core` + `apps/daemon` + `apps/console` + `tools/wechat-desktop-service` + 通用 `skills/`；零 Docker 测试与实时接口全部通过 |

---

## 9. Phase 1 启动前待拍板工程细项

在正式动手写 `apps/daemon` 与 `apps/console` 第一行代码前，仅需快速确认以下 3 个工程实现选型：

1. **`apps/console` 前端框架**：推荐 **Vite + React + TypeScript + Tailwind + shadcn/ui**（纯静态/SPA 瘦客户端，直接调 `daemon` 本地 API，彻底告别 Next.js SSR/服务端状态包袱）；或继续沿用精简版 Next.js。
2. **`apps/daemon` HTTP/WS 框架**：推荐 **Hono**（轻量、TypeScript 友好、SSE/Node 适配简洁）或 **Fastify**。
3. **默认 Embedding 来源**：Phase 2 检索索引默认优先使用现有模型配置中心里的**云端 Embedding API**（免本机下载大模型权重，启动最轻），同时保留 `packages/ai/rag` 本地 `transformers` 作为离线可选。
