# Personal Agent v2 领域语言

本文件定义 Zhiyu Personal Agent v2 控制台与内核中的核心概念。它描述业务语义，不替代接口契约。

## Core Concepts

**主管家（Chief-of-Staff Agent）**：常驻本地的主交互智能体，负责日常对话、按需调度后台研究与维护个人长期上下文。
_避免_：把一次模型请求或后台定时器称为独立人格实体。

**任务与定时（Task & Schedule）**：围绕明确研究或周期目标建立的受控后台任务安排；每次执行必须通过租约互斥、支持心跳续约与暂停/恢复。
_避免_：孤立的无人看管 cron、不带状态与失败原因的后台“已启动”提示。

**运行与租约（Task Run & Lease）**：某项任务的一次具名执行记录，携带 `lease_owner`、`lease_expires_at`、检查点与 `error_code`，防止重启并发重入并支持过期恢复。
_避免_：把“Daemon 在线”混同于“任务正在运行”。

**统一收件箱（Unified Inbox）**：承接所有需要主人决策的待批动作（`approval`）、定时研究简报（`briefing`）与异常接管（`attention`）；任何批准动作在执行前都必须重新通过策略重验并受 `idempotency_key` 幂等保护。
_避免_：把待批动作埋在后台日志中，或允许未经过确认的外部消息外发。

**执行状态（Execution State）**：实时反映 Daemon 心跳、活跃运行数、模型连接与外设通道（MCP / 微信）在线或显式降级警告的客观事实状态。
_避免_：用静默空结果掩盖外部通道离线或服务报错。

**策略边界（Policy Engine）**：遵循 `denied > confirm > allow` 原则的工具护栏；`external_send*`（如微信发送）即使在 `full_access` 模式下也受不可变确认保护。
_避免_：依赖系统提示词或 `SKILL.md` 软约束替代程序侧强策略拦截。

**三层记忆（Three-Layer Memory）**：由只追加原始观测（`raw_events`）、人机共读 Markdown 工作区（含 `IDENTITY.md` / `memory/` / `daily/` / `knowledge/`）与混合检索/版本快照（FTS5 + `sqlite-vec` + `memory_revisions`）组成的个人状态估计器；`owner_override` 永远优先于自动沉淀记忆。
_避免_：把聊天历史无差别堆入向量库或覆盖主人显式纠错。
