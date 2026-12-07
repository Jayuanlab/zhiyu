# Zhiyu 技术文档索引

文档分为两类：**现行架构与工程原则（Personal Agent v2）**，以及**已归档的 v1 历史实施与验证文档**（对应旧单体代码已保留于 Git 分支 `pi` 提交 `445e89d`）。

## 现行核心文档（Personal Agent v2）

- [`personal-agent-v2.md`](./architecture/personal-agent-v2.md)：Personal Agent v2 架构总览、ADR 决策、SQLite + Markdown 三层记忆、工程控制论十要素契约与 Phase 0–4 实施总账。
- [`engineering-cybernetics-guiding-principles.md`](./architecture/engineering-cybernetics-guiding-principles.md)：项目遵循的《工程控制论》式工程原则（先观测、先闭环、先边界、先稳定）。
- [`../AGENTS.md`](../AGENTS.md)：仓库工程指导思想、当前约束与智能体进化要求。
- [`../CONTEXT.md`](../CONTEXT.md)：Personal Agent v2 领域术语表。

## 历史架构与参考文档（v1 阶段形成，部分背景仍可参考）

- [`zhiyu-control-architecture-contract.md`](./architecture/zhiyu-control-architecture-contract.md)：控制边界、工具与审核思想源头。
- [`lightweight-core-capabilities-upgrade-plan.md`](./architecture/lightweight-core-capabilities-upgrade-plan.md)：底层能力的轻量化演进设计。
- [`domain-glossary.md`](./reference/domain-glossary.md)：早期 Work / Loop / Harness 术语表。
- [`unified-memory-platform-manual.md`](./reference/unified-memory-platform-manual.md)：统一记忆平台分类与溯源设计参考。
- [`adr/0001-scope-memory-recall-policy.md`](./adr/0001-scope-memory-recall-policy.md)：记忆召回作用域策略 ADR。

## 已归档方案与验证记录（v1 Monolith · 对应分支 `pi` `445e89d`）

以下目录中的方案、评估与验证文档仅保留历史演进背景，不再对应当前 `apps/daemon` + `apps/console` + `packages/agent-core` 的运行时实现：

- `docs/plans/*`（含 `pi-agent-migration-plan.md`、多车间架构、`unified-memory-platform-architecture-plan.md`、`quant-trend-following-foundation-plan.md`、`customer-experience-*` 等）
- `docs/archive/*`、`docs/verification/*`、`docs/reviews/*`、`docs/contracts/*`、`docs/evals/*`、`docs/validation/*`、`docs/deployment/*`、`docs/research/*`
