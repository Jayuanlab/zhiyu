<div align="center">

# Zhiyu (Personal Agent v2)

**让个人智能体持续工作，让每一步都有依据。**

A local-first personal agent daemon and desktop Web console.

[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933.svg)](./package.json)
[![pnpm](https://img.shields.io/badge/pnpm-10%2B-F69220.svg)](./package.json)

</div>

---

Zhiyu 是一个本地优先的**个人智能体工作台（Personal Agent v2）**：由独立常驻本机的 Daemon 内核（`apps/daemon`）、瘦桌面 Web 控制台（`apps/console`）、零 Docker 本地存储（SQLite + 可读 Markdown）与可扩展外设（MCP、`SKILL.md`、微信本地桌面通道）组成。

> **v1 历史代码归档**：原 Next.js + PostgreSQL 多车间单体实现（含 `apps/web`、量化/视频工具及 PG 迁移）已于 Phase 4 完成切换归档，完整代码保留在 Git 分支 `pi`（提交 `445e89d`）中。

---

## 核心架构

- **`packages/agent-core`**：领域核心库，包含自包含的 Pi Harness 执行运行时（`src/pi-runtime`）、SQLite WAL 状态与 FTS5/`sqlite-vec` 混合检索引擎、Markdown 工作区同步与冲突保护（`IDENTITY.md` / `owner_override` / `memory_revisions`）、策略引擎（`denied > confirm > allow`）、统一收件箱（`inbox_items`）、租约保护定时调度器（`schedules` / `task_runs`）、MCP 工具守卫（`McpManager`）与微信 Loopback 适配器（`WeChatChannelAdapter`）。
- **`apps/daemon`**：常驻本地节点（默认 `http://127.0.0.1:4315`），提供 HTTP/SSE API、后台任务调度与通道接入。
- **`apps/console`**：Vite + React + Tailwind 瘦桌面 Web 控制台（默认 `http://127.0.0.1:4316`），聚焦 5 个核心视图：
  1. **对话（Chat）**：流式对话、对话内审批卡片（含“完全允许”模式选择）、执行轨迹与工具状态。
  2. **收件箱（Inbox）**：待批操作、定时简报（`briefing`）、异常接管（`attention`），批准前强制二次策略重验且幂等执行。
  3. **记忆与知识（Memory & Knowledge）**：人机共读 Markdown、混合检索、`source_event_ids` 溯源、主人一键纠错（`owner_override`）与版本回滚。
  4. **任务与定时（Tasks & Schedules）**：Cron 定时研究、手动运行/暂停/恢复、租约与运行历史监控。
  5. **设置与边界（Settings & Policy）**：多协议模型配置、策略规则管理、MCP Server 管理与微信本地通道状态面板。
- **`tools/wechat-desktop-service`**：独立本机微信桌面服务（`http://127.0.0.1:8765`），采集消息只追加写入 `raw_events`，外发必须经收件箱批准与 `/preview` → `/send` 两步发送。
- **`skills/`**：通用个人技能方法论（如 `agent-frontier-research`、`agent-browser`、`docx`/`pdf`/`pptx`/`xlsx` 等）；读取 Skill 不授予额外工具权限。

---

## 本地个人数据目录（`~/.zhiyu/`）

无需 PostgreSQL、Docker 或云端数据库，单个本地目录即可完成全部备份与直接编辑：

```text
~/.zhiyu/
├── zhiyu.db              # SQLite 主库（WAL + FTS5 + sqlite-vec）
└── workspace/            # 人机共读 Markdown 工作区
    ├── IDENTITY.md       # 主人画像、长期偏好与硬性边界（修改需审批）
    ├── memory/           # 结构化长期记忆（people / projects / facts.md）
    ├── daily/            # 每日上下文与定时研究简报（YYYY-MM-DD.md）
    ├── knowledge/        # 深度研究与整理文档
    └── artifacts/        # 产物与草稿附件
```

---

## 快速开始（零 Docker）

要求：**Node.js >= 22.19.0**、**pnpm >= 10.0.0**（锁版本 `10.14.0`）。

```powershell
pnpm install
pnpm dev
```

启动后访问控制台：**http://127.0.0.1:4316**（Daemon 监听 `http://127.0.0.1:4315`）。首次使用请在设置页配置模型连接，或通过环境变量传入模型参数。

### 常用开发与验证命令

```powershell
pnpm dev            # 同时启动 Daemon (4315) 与 Console (4316)
pnpm dev:daemon     # 仅启动 Daemon
pnpm dev:console    # 仅启动 Console
pnpm tsc            # 全量 TypeScript 类型检查（agent-core / daemon / console）
pnpm test           # 运行 agent-core 与 daemon 自动化测试
pnpm build          # 构建控制台静态产物
```

更多架构设计与控制契约详见 [`docs/architecture/personal-agent-v2.md`](./docs/architecture/personal-agent-v2.md) 与 [`docs/README.md`](./docs/README.md)。
