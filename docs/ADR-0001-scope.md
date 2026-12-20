# ADR-0001：YiDot 核心目标、范围边界与终态模块架构（A1）

- **状态**：`Accepted`（已获用户确认，作为 YiDot 实施基线）
- **决策日期**：2026-12-20
- **关联契约**：[`ARCH-CONTRACT.md`](./ARCH-CONTRACT.md) · [`CUT-LIST.md`](./CUT-LIST.md) · [`GLOSSARY.md`](./GLOSSARY.md)
- **术语约束**：全文严格遵守 `GLOSSARY.md` 单一规范名词，零上游品牌泄漏，零 OpenDot 函数实现代码拷贝。

---

## 一、核心目标（What YiDot Builds）

YiDot 是从零独立构建的自托管、多用户个人 AI 助手与长任务执行平台。其核心目标是在**不破坏 OpenDot 经过验证的七层核心架构与安全/一致性不变量**的前提下，以单源契约、显式依赖注入和极简依赖树重建整套终态骨架：

1. **完整终态七层核心闭环（拒绝残缺缩水版）**：
   - 覆盖 `L1` 入口编排（HTTP/WS、`SessionQueue`、`Schedule`、`TurnOutputCoordinator`、优雅停机）、`L2` 能力解析（`DotProfile`、5 层 `Skill` 递归哈希、Managed `McpServer` 显式白名单与同源 `CapabilityPreview`）、`L3` 上下文与记忆（`PromptPlan`、模型感知 `ContextBudget`、`Workspace Memory` FTS5+CAS、`Home OwnerProfile` 精确轮次门禁、`RunContextSnapshot`）、`L4` 统一 Runtime 接缝（`coding` Container/Host 双模式 + `durable` 双引擎隔离封装 + `MeteredModelTransport`）、`L5` Durable 长任务运行时（每 Session 私有 `node:sqlite` + `.owner.sqlite` 排他锁、`InputReceipt` 负载摘要、`QueueControl`、`Goal` 状态机、统一 `Handoff` 与轻量 `Room`）、`L6` 安全与审批边界（多用户零 admin 跨 owner 旁路 ACL + 404 防枚举、Host 活体权限撤销栅栏、Mount Allowlist 运行前复验、唯一泛化 `ApprovalLedger`、AES-256-GCM+AAD、Stop-Only 最小撤销权）与 `L7` 持久化与可观测（单一 `node:sqlite` + DI `DatabaseContext`、`0600` 预迁移备份/禁降级、`pino` JSON-Lines 日志、诚实用量账本、标准化 OTLP 有界脱敏导出器）。
2. **Conversation-First Web/PWA 产品面**：
   - 遵循 OpenDot `DESIGN.md` 交互与视觉契约（直达默认 `Dot` 会话、桌面双视觉平面、移动 Bottom Sheet、无 Dashboard 首页、无硬编码 `"Chief"`），让安全审批、上下文预算、长周期 `Goal` 与 Durable 队列控制作为按需次级表面自然融入对话体验。
3. **高内聚、低认知成本与零原生 C++ 编译依赖**：
   - 相对 OpenDot 324,003 物理行与 197 张主库表，YiDot 将全仓控制在 `<= 60,000` 物理行（后端核心 `<= 35,000` 行）、主库基表控制在 `30` 张、单条消息主链路收敛至 `<= 8` 文件 / `<= 5` 线性层；全仓统一 Node 24 内置 `node:sqlite`，彻底消除 `better-sqlite3`、`node-pty` 等原生 C++ 编译依赖。

---

## 二、明确不做什么（Explicit Non-Goals）

### 1. 彻底消灭（零代码、零表、零接缝）

| 剔除项 | 剔除依据 |
| --- | --- |
| Claude Agent SDK 死代码与回滚路径 | 生产已完全转向 Pi 契约，不背负未编译历史代码（`CUT-LIST.md` C01） |
| `HappyClaw` / `Miniclaw` / `OpenDot` 三代品牌兼容层、双写表与路由别名 | YiDot 为全新仓库，零老部署迁移包袱（`CUT-LIST.md` C02/C03） |
| `host_claude` 原生 `~/.claude/{agents,commands,hooks,workflows,output-styles,plugins}` 目录兼容桥接 | YiDot 不再绑定 Claude Code 本地目录结构（`D7`） |
| 垂直外围产品线：Smart Home、Kimi Computer Use、Mem0 私有云适配、SaaS 计费/Kaboo 价格表/兑换码、Claude Plugin 市场导入器与内联 Bash 展开 | 属于非核心垂直域，未来若需外部能力一律走标准 MCP 扩展（`CUT-LIST.md` C09/C10） |
| 重复多 Agent 协作栈：独立 `collaboration` 24 表父子线程树、自主多轮群讨论状态机（`relay-v1` / `discussion-store`）、`member-inbox-store` | 统一收敛为 Run 内临时 `Subtask`（L4）+ 轻量 `Room` 与跨 Session 持久 `Handoff`（L5）（`CUT-LIST.md` C06、`D7`） |
| 容器交互式 Web 终端（`node-pty` + `@xterm/xterm`）与重型报表图表（`recharts`） | 消除原生 C++ 终端编译依赖与控制台膨胀（`D6`） |
| 模型 Provider 交互式 OAuth 登录流与复杂加权负载均衡池 | 收敛为加密 API Key + 自定义 Base URL + 简洁主/备故障切换（`D8`） |
| `@langfuse/client` 私有 SDK 及消息反馈评分导出队列 | 统一收口至标准 `OTLP/HTTP JSON` 脱敏有界导出器（`D7`） |
| 臃肿容器镜像工具集（Chromium CDP、C++ 工具链 + N-API watcher、ffmpeg、ImageMagick、Ghostscript、Pandoc、数据库 CLI、`headroom-ai`、`feishu-cli`、`oh-my-zsh`） | 保持精简安全非 root `node:24-slim` 镜像（`D8`） |
| Electron 桌面打包工程 | Web/PWA 保持纯 HTTP/WS 协议零桌面耦合，不维护 Electron 构建链（`D1`） |

### 2. 仅留稳定 Seam 接缝（定义窄接口 + 契约测试，不写重型实现）

| 接缝域 | 保留的稳定契约 | 明确不写的内容 |
| --- | --- | --- |
| **L1 外部 IM 渠道** | `ChannelAdapter` 窄接口、`ChannelAccount`/`ChannelBinding`/`channel_deliveries` 存储与通用 Inbox/Turn/Outbox 状态机 + 内存 `MockChannelAdapter` | 核心仓库内置 `0` 个真实 IM 厂商 SDK/流式卡片/CLI 胶水（飞书、Telegram 等未来以独立外部插件包接入） |
| **L4 远端云执行位置** | L4/L5 契约与执行位置解耦，保持 Session `engine_kind` 不可变绑定语义 | 不实现 Cloudflare Workers / Durable Object 工程与 HMAC 回调网关 |
| **L6 远端设备传输** | 在统一 `ApprovalLedger` 与受控 `McpClient` 保留 `DeviceTransport` 注入点 | 不实现本地设备配对守护进程、文件回执缓存与桌面屏幕租约 |
| **L7 外部遥测采集** | `TelemetrySink` 接口 + 标准 `OTLP/HTTP JSON` 白名单脱敏有界导出器（默认关闭） | 不内置商业 APM 专用 SDK 或未脱敏正文采集 |

---

## 三、决策总账（`D1`–`D9` 收敛记录）

| 编号 | 决策主题 | 锁定结论 | 关键客观依据 |
| --- | --- | --- | --- |
| **D1** | 产品形态与交付面 | `Core Server` + `Web/PWA`（Conversation-First）；不含 `Cloudflare DO` 与 `Electron` | OpenDot `electron/` 仅 405 行纯 URL 壳；Cloud DO 为 10.6k 行未部署 PoC |
| **D2** | 七层终态骨架划分 | L1–L7 核心全量洁净实现；IM/Device/Cloud/OTel 留稳定 Seam；10 类历史包袱彻底消灭 | 保留完整终态架构不缩水，砍除 11.7 万+ 行非核心外围适配 |
| **D3** | 技术栈与单库约束 | `Node >= 24`、`npm Workspaces`、全仓统一 `node:sqlite`（DI `DatabaseContext`）、`Hono` + `ws` + `pino`；业务全量 `Zod v4` + 外部 MCP 派发边界唯一隔离叶 `Ajv2020(strict: true)` | 实测本机 `Node v24.15.0` 的 `node:sqlite` 原生支持 FTS5/trigram/JSON1/`VACUUM INTO`/`backup()`；`@earendil-works/pi-mcp@1.3.0` 无内置 Schema 校验器，需 `Ajv2020` 校验动态下发的 Draft 2020-12 Schema |
| **D4** | 多用户与安全模型 | 完整自托管多用户 + L6 零 admin 跨 owner 旁路 ACL + 404 防枚举 + HMAC Cookie + WS Origin CSWSH + `admin` 独占 Host 活体权限 | 防止 Prompt 注入借 admin Home 跨租户植任务与窃密（`docs/ACL-MATRIX.md:316-326`） |
| **D5** | 代码量与性能红线 | 后端 `<= 35,000` 行，全仓 `<= 60,000` 行，单文件目标 `<= 400` / 硬上限 `600` 行，主库基表 `<= 30` 张，主链路 `<= 8` 文件 / `<= 5` 线性层；冷启动 `< 500ms`，热鉴权/快照 P95 `< 20ms`，同步阻塞子进程 `= 0`，遥测内存 `<= 64 KiB` | 量化防膨胀，根治 OpenDot 上帝文件与事件循环阻塞回归 |
| **D6** | Web/PWA 前端范围 | React 19 + Vite 6 + Tailwind v4 + Zustand + Radix UI（`<= 25,000` 行）；涵盖 Auth、对话画布、Approval/Context/QueueControl 抽屉、`/work`（Goal+Schedule）、Dot/Skill/MCP 预览、Workspace Memory、Settings/Admin；不含 Web PTY 终端与重型图表 | 消除 `node-pty` 原生编译依赖，严守 `DESIGN.md` 低噪双平面规范 |
| **D7** | 外围 Seam 与协作边界 | `0` 内置真实 IM（仅 `MockChannelAdapter`）；轻量 `Room` + 统一 `Handoff`；无 `host_claude` `~/.claude` 桥接；标准 `OTLP/HTTP JSON` 脱敏导出器 | 杜绝具体渠道与上游工具形态反向污染核心编排层 |
| **D8** | L4 双引擎与容器镜像 | `packages/runner-coding` 独占封装 `pi-coding-agent@0.84.2`，`packages/runtime-durable` 独占封装 `pi-durable@1.3.0` + `pi-ai@1.3.0`，零互导；精简 `node:24-slim` 非 root 镜像（仅含 `git`/`ripgrep`/`curl`/`jq`/`python3`+`uv`）；Provider 仅支持 API Key + 主备切换 | `pi-coding-agent@0.84.2`（shrinkwrap 锁 `pi-ai@^0.84.2`）与 `pi-durable@1.3.0`（锁 `pi-ai@1.3.0`）存在破坏性不兼容，通过 Workspace 包边界彻底隔离 |
| **D9** | Monorepo 包拓扑与 CI 门禁 | 6 包无环拓扑；30 张物理基表 + 1 个 FTS5 虚拟索引；首日建立 4 类 CI 静态与契约门禁 | 机械化守住架构边界，避免依赖腐化与术语漂移 |

---

## 四、终态模块边界（A1：Monorepo 六包架构）

### 1. 有向无环包依赖图

```mermaid
flowchart TD
    PROTO["packages/protocol\n唯一共享类型 · Zod Schema · RuntimeEvent · StreamEvent · 错误码"]
    CORE["packages/core\nL7 持久化/可观测 · L6 安全/ACL/统一审批 · L2 能力解析 · L3 Prompt/Budget/Memory"]
    DUR["packages/runtime-durable\nL5 Durable 长任务运行时 · L4 Durable 适配 · MeteredModelTransport"]
    COD["packages/runner-coding\nL4 Coding 独立执行器（Host / Container 共用入口）"]
    SRV["packages/server\nL1 入口编排 · Hono/WS · SessionQueue · Scheduler · TurnOutputCoordinator · Channel Seam · 组合根 AppContext"]
    WEB["packages/web\nConversation-First React 19 + Vite 6 + Tailwind v4 PWA"]

    CORE --> PROTO
    DUR --> CORE
    DUR --> PROTO
    COD --> PROTO
    SRV --> CORE
    SRV --> DUR
    SRV --> PROTO
    SRV -. "子进程 / Docker 帧协议（零源码直导）" .-> COD
    WEB --> PROTO
```

### 2. 各包职责、禁令与物理行预算

| 包路径 | 映射架构层 | 核心职责与内部模块划分 | 允许依赖 | 严禁依赖 / 硬边界 | 物理行预算 |
| --- | --- | --- | --- | --- | ---: |
| `packages/protocol` | 跨层共享契约 | `GLOSSARY` 领域实体类型、API 请求/响应 Zod Schema、`RuntimeEvent`、`StreamEvent`、错误码枚举、脱敏 DTO | `zod` | 严禁含任何 Node IO、DB、HTTP 或 SDK 依赖 | `<= 2,500` |
| `packages/core` | L7 + L6 + L2 + L3 | **L7**：`DatabaseContext`（`node:sqlite` + 语句缓存 + 事务/Savepoint）、版本化迁移器、`0600` 备份校验、`pino` 日志、有界 `OTLP/HTTP` 脱敏导出、`AuditSink`、`UsageStore`；<br>**L6**：Auth/HMAC Cookie/WS Origin 守卫、全仓唯一 ACL 模块、Host 活体权限与撤销栅栏、`MountAllowlist`、AES-256-GCM(AAD)、统一 `ApprovalLedger` & `GrantStore`、统一 `IdempotencyStore`；<br>**L2**：`DotRegistry`、5 层 `SkillResolver`（递归哈希）、Managed `McpCatalog` + `McpClient`（唯一 `Ajv2020` 隔离叶）、`CapabilityPreview`；<br>**L3**：`PromptPlanner`、`ContextBudget`、`MemoryService`（FTS5+CAS）、`OwnerProfileService`、`RunContextSnapshot` | `protocol`, `zod`, `@earendil-works/pi-mcp`, `ajv`（仅限 `mcp/schema-validator.ts` 单文件）, `pino`, `bcryptjs` | 严禁反向导入 `server`/`runtime-durable`/`runner-coding`/`web`；严禁出现模块级 `let db = null` 全局单例；业务代码禁导 `ajv`/`typebox` | `<= 14,500` |
| `packages/runtime-durable` | L5 + L4(Durable) | `DurableOwnership`（`.owner.sqlite` `BEGIN IMMEDIATE` + 强引用防 GC）、`DurableRuntimeAdapter`（`open != activate` 门禁）、`InputLedger`（SHA-256 摘要绑定）、`QueueControl`（乐观 digest）、`GoalEngine`（预算/栅栏/证据核验）、`HandoffService`、`MeteredModelTransport`（60s 超时、禁 SDK 重试、排队/传输分离观测）、Durable 工具桥（审批驱动执行） | `protocol`, `core`, `@earendil-works/pi-durable@1.3.0`, `@earendil-works/pi-ai@1.3.0`, `@earendil-works/chord@1.3.0`, `undici` | 严禁导入 `pi-coding-agent` 或 `runner-coding`；严禁直接操作 Hono/WS；严禁在无激活校验前派发模型/工具 | `<= 8,000` |
| `packages/runner-coding` | L4(Coding) | 独立可执行入口（Host 子进程与 Docker 非 root 容器完全复用）：stdin 接收冻结 `RunInputEnvelope`、stdout 结构化帧输出、受控 IPC/Broker 通道、`PiCodingAdapter`（`pi-coding-agent@0.84.2` + `@tintinweb/pi-subagents`）、`PromptPlan`/`ContextBudget` 执行端挂载、事件归一化至 `RuntimeEvent`/`StreamEvent` | `protocol`, `@earendil-works/pi-coding-agent@0.84.2`, `@earendil-works/pi-ai@0.84.2`, `@tintinweb/pi-subagents@0.16.1`, `typebox@1.3.7`（仅限内部工具桥） | **零主库访问权、零宿主加密主密钥**；不依赖 `core`/`server`/`runtime-durable`；严禁引入任何 Claude SDK | `<= 3,000` |
| `packages/server` | L1 | 唯一组合根 `AppContext`（显式 DI）、Hono HTTP 路由族（一概念一路由，零兼容别名）、WebSocket 实时网关、`SessionQueue`（串行/Container 并发池/Host 无池/Quiesce/退避）、`CodingProcessLauncher`（Docker/Host 启动与 `MountAllowlist` 运行前复验）、`Scheduler`（`cron`/`interval`/`once` + Lease + 错失推进）、`TurnOutputCoordinator`、`RoomService`、`ChannelRouter` + `ChannelAdapter` 窄接口 + `MockChannelAdapter`、分阶段优雅停机 | `protocol`, `core`, `runtime-durable`, `hono`, `@hono/node-server`, `ws`, `cron-parser` | 严禁在源码层导入 `runner-coding` 内部实现（仅通过进程/容器协议通信）；严禁出现任何具体 IM 厂商专有分支；严禁使用 `execSync`/`spawnSync` | `<= 7,000` |
| `packages/web` | 前端表现层 | React 19 + Vite 6 + Tailwind v4 + Zustand + Radix UI：Conversation-First 画布、左侧单 Rail、次级抽屉/Sheet（Approval / Context / QueueControl）、`/work`、Dot & Capability 预览、Workspace Memory、Settings/Admin、PWA 离线壳与断线重连快照同步 | `protocol`, React/Vite/Tailwind/Zustand/Radix 生态 | 严禁导入任何服务端包；严禁首页 Dashboard 化；严禁在一级导航暴露基础设施词或硬编码 `"Chief"` | `<= 25,000` |
| **全仓合计** | **L1–L7 + Web** | **6 个 Workspace 包 + `container/Dockerfile` + CI 门禁脚本** | 单一 `package-lock.json` | 后端 5 包合计 `<= 35,000` 行；含前端全仓 `<= 60,000` 行 | **`<= 60,000`** |

### 3. 单条消息终态主链路边界（目标 `<= 8` 文件 / `<= 5` 线性层）

```text
[1] HTTP/WS Gateway (packages/server/routes/messages.ts)
     │ 校验 Zod DTO + L6 Auth/ACL（404 防枚举）
     ▼
[2] TurnOrchestrator (packages/server/orchestration/turn-orchestrator.ts)
     │ 按 Session 不可变 engine_kind 分发至 SessionQueue(coding) 或 DurableService(durable)
     ▼
[3] Capability & Prompt Resolver (packages/core/capabilities + prompt/planner.ts)
     │ 活体角色解析 -> Skill/MCP 确定性哈希 -> PromptPlan & ContextBudget & Memory/OwnerProfile 门禁
     ▼
[4] Unified RuntimeAdapter (CodingProcessLauncher -> runner-coding  |  DurableRuntimeAdapter)
     │ MeteredModelTransport + 受控工具调用全部经 L6 ApprovalLedger 门禁
     ▼
[5] TurnOutputCoordinator + EventBus / Storage (packages/server + packages/core/storage)
       旁白与终态分离 -> 主库落盘 + Usage/Audit -> WS StreamEvent / 快照刷新通知
```

---

## 五、主库 Schema v1 精确表清单（30 张物理基表 + 1 个 FTS5 虚拟索引）

> 所有主库表由 `packages/core/src/db/migrations/0001_init.sql` 声明，统一运行于 `node:sqlite`（`WAL`、`synchronous=NORMAL`、`foreign_keys=ON`、`busy_timeout=5000`）。每条 Durable `Session` 另在 `data/durable-sessions/<session_id>.sqlite`（`0600`）持有引擎原生 Checkpoint，并配独立 `.owner.sqlite` 排他协调锁。

| 归属层 | 物理基表清单 | 数量 | 核心职责与硬约束 |
| --- | --- | ---: | --- |
| **L7 持久化与治理** | `schema_migrations`, `system_config`, `audit_events` | 3 | 单调迁移审计；持久配置（覆盖 env/默认）；只追加脱敏安全审计 |
| **L6 安全、审批与用量** | `users`, `user_sessions`, `invite_codes`, `idempotency_keys`, `grants`, `approvals`, `usage_records` | 7 | 多用户与 HMAC 会话；跨资源统一幂等防冲突键（取代 OpenDot 8 张散落请求表）；统一泛化 `approvals`（含 SQL `BEFORE UPDATE` 不可变与状态迁移触发器）；诚实用量（`pricing_status`） |
| **L2 身份与能力** | `dots`, `dot_prompt_versions`, `mcp_servers`, `providers` | 4 | Dot 四段 Prompt 及版本线；受控 MCP 白名单与密文凭据；Provider 主备配置与密文 API Key |
| **L1 空间、会话、消息与渠道** | `workspaces`, `sessions`, `messages`, `rooms`, `room_members`, `channel_accounts`, `channel_bindings`, `channel_deliveries` | 8 | `workspaces` 含 `is_home`/`execution_mode`/挂载配置/`onboarding_state`/`memory_store_revision`；`sessions` 1:1 内置不可变 `engine_kind`（SQL 触发器冻结）与 `channel_owner`/双游标；`messages` 统一承载 Session/Room 消息；`channel_deliveries` 统一承载通用渠道 Inbox/Turn/Outbox 状态机 |
| **L3 记忆** | `memory_items`, `memory_versions` *(+ 派生虚拟索引 `memory_fts`)* | 2 *(+1 虚拟)* | Workspace 唯一在线知识表（含 Home 保留键 `yidot.owner.preferred_address`）、`expectedRevision` CAS、墓碑遗忘与版本审计；`memory_fts` 为 FTS5 `trigram` 检索索引 |
| **L5 调度与 Durable 长任务** | `input_receipts`, `queue_controls`, `schedules`, `schedule_runs`, `goals`, `handoffs` | 6 | `input_receipts` 负载 SHA-256 绑定与答案投影；`queue_controls` 乐观队列编辑/取消/精确 `abort(taskId)`；`schedules`/`schedule_runs` 租约与独立通知状态；`goals` 预算/栅栏/证据；`handoffs` 不可变来源标记与受限 `grant_id` |
| **合计** | **30 张物理基表（+ 1 个 FTS5 派生虚拟索引）** | **30** | 较 OpenDot 主库 197 张表缩减 **84.8%**，零双写兼容表 |

---

## 六、量化红线与 CI 自动化验收门禁

编码启动前在根目录先落地以下自动化检查脚本，作为每次提交的强制准入门槛：

1. **术语防漂移检查（`check:glossary`）**：扫描全仓代码、SQL、配置与 API 路径，拦截 `GLOSSARY.md` 中列明的禁用词（`happyclaw`、`miniclaw`、`MINICLAW_`、`mcp__miniclaw__`、`registered_groups`、`target_main_jid`、`target_agent_id`、`=== 'Chief'` 等）。
2. **代码体量检查（`check:size`）**：单源文件超过 `400` 物理行告警、超过 `600` 物理行构建失败；后端 5 包物理行合计超过 `35,000` 或全仓超过 `60,000` 构建失败。
3. **静态架构边界检查（`check:arch`）**：校验 6 包单向依赖图无环；禁止 `packages/core` 反向依赖上层；禁止非 `mcp/schema-validator.ts` 导入 `ajv`；禁止 `packages/runner-coding` 以外的业务包导入 `typebox` 或 `pi-coding-agent`；禁止主服务代码调用 `execSync`/`spawnSync`；禁止模块级 `bind*Database` 单例模式。
4. **核心不变量契约测试套件（`test:invariants`）**：
   - **安全与 ACL 矩阵**：owner 成功、非 owner 拒绝、admin 跨 owner 拒绝（404 防枚举）、Host 活体降权与撤销中栅栏、Mount Allowlist 符号链接与黑名单拦截、HTTP/WS/Channel/Tool 四面同源。
   - **统一审批崩溃窗**：`pending -> approved -> dispatching -> completed/uncertain` 触发器强校验、`Ajv2020` 派发前 `not_sent` 与回执异常 `uncertain`、进程在派发落标前/后被 `SIGKILL` 时的单次执行与不重放证明。
   - **Durable 排他与恢复**：多进程争抢 `.owner.sqlite` 拒绝、对象被 GC 回收仍持锁、`SIGKILL` 后 `open() != activate()` 摘要全检、异常 Session 单独 `blocked` 隔离、`requestId` 同键异负载 `409`、旧 `abort(taskId)` 不误伤新代次 `Run`。
   - **存储与性能基线**：`0600` 预迁移在线备份 + `quick_check` + 拒绝降级；冷启动 `< 500ms`、热鉴权/快照 P95 `< 20ms`；遥测采集端挂起/超 64 KiB 严格 fail-open 不影响主链路。
