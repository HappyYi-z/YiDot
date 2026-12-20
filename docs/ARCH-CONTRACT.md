# YiDot 架构契约（Architecture Contract）

> **定位**：定义 YiDot 从零独立开发的七层核心架构边界、数据契约、唯一状态 Owner 与不可破坏的系统不变量（Invariants）。  
> **原则**：保留 `d:\Yi\Desktop\OpenDot` 经过验证的分层骨架与安全/一致性不变量，**零实现代码拷贝**，以单一真相源、显式依赖注入、最小抽象层数重构实现。  
> **术语约定**：全文严格遵循 [`GLOSSARY.md`](./GLOSSARY.md) 规范术语；涉及 OpenDot 历史取舍的证据与减法决策见 [`CUT-LIST.md`](./CUT-LIST.md)。

---

## LOD-0：系统总览与七层拓扑

### 1. 分层架构图

```mermaid
flowchart TD
    subgraph CP["控制面（Control Plane · 持有主库、ACL、密钥与审批裁决）"]
        L1["L1 入口编排层\nHTTP/WS Gateway · Channel 适配 · Session 队列 · Schedule 调度 · Turn 输出归约"]
        L2["L2 能力解析层\nDotPolicy · Skill 优先级解析 · Managed MCP 清单 · 能力哈希"]
        L3["L3 Prompt / Context 预算层\nPromptPlan · ContextBudget · Workspace Memory · OwnerProfile"]
        L5["L5 Durable 长任务运行时\nInput 账本 · Queue 控制 · Goal 状态机 · Handoff · 排他恢复"]
        L6["L6 控制面/执行面安全与审批边界\nAuth/Origin · 资源 ACL · Host 撤销栅栏 · Mount Allowlist · 统一 Approval/Grant · AES-GCM"]
        L7["L7 持久化与可观测层\n单一 SQLite 引擎(DI) · 备份与单向迁移 · Receipt/Audit · 有界脱敏 OTel"]
    end

    subgraph SEAM["统一 Runtime 接缝"]
        L4["L4 统一 Runtime 接缝层\nRuntimeAdapter · RuntimeSession · RuntimeEvent · StreamEvent · EngineKind(coding|durable)"]
    end

    subgraph EP["执行面（Execution Plane · 无主库句柄、无主加密密钥、仅持授权能力快照）"]
        E1["Coding Executor\nContainer(Docker 非 root) / Host(受控 admin 进程)"]
        E2["Durable Executor\n每 Session 独立 SQLite + OS 排他协调锁"]
    end

    L1 --> L6
    L1 --> L2
    L1 --> L4
    L1 --> L5
    L2 --> L3
    L5 --> L4
    L5 --> L6
    L4 --> E1
    L4 --> E2
    L1 --> L7
    L2 --> L7
    L3 --> L7
    L5 --> L7
    L6 --> L7
```

### 2. 层间依赖禁令（Dependency Direction Matrix）

| 层级 | 允许依赖 | 严禁依赖（静态架构边界） |
| --- | --- | --- |
| **L7 持久化与可观测** | 标准库、单一 SQLite 驱动、OTel Exporter、协议类型包 | 严禁反向导入 L1–L6 任何业务服务、HTTP 路由或通道适配器（消灭 OpenDot `src/db.ts` 反向调用 24 个业务模块 `bind*Database` 的循环耦合，`src/db.ts:2-184`）。 |
| **L6 安全与审批边界** | L7、协议类型包 | 严禁依赖具体外部 IM 适配器、具体模型 SDK 或前端路由。 |
| **L2 能力解析** | L6（权限与策略校验）、L7、协议类型包 | 严禁直接启动容器、建立网络长连接或绕过 L6 读取宿主敏感目录。 |
| **L3 Prompt/Context 预算** | L2（能力清单哈希）、L6（Memory/OwnerProfile 访问门禁）、L7 | 严禁在预算组装期触发模型调用或写入业务副作用。 |
| **L4 统一 Runtime 接缝** | L3（只读 PromptPlan/Budget 契约）、L6（受控工具/模型代理回调）、协议类型包 | 严禁导入 HTTP 框架（Hono/WS）、具体 IM 协议（Feishu 等）或直接读写主业务库。 |
| **L5 Durable 长任务运行时** | L4（Durable 引擎适配）、L6（活体权限/审批/停止栅栏）、L7 | 严禁绕过 L4 直接耦合 Coding 进程队列，严禁绕过 L6 直接执行外部工具。 |
| **L1 入口编排** | L2、L3、L4、L5、L6、L7 | 严禁在 HTTP/WS/队列核心代码中出现具体 IM 厂商专有分支（消灭 OpenDot `src/web.ts:738` 与 `src/group-queue.ts:11` 直接依赖 `feishu-cli-runtime` 的泄漏）。 |

---

## LOD-1：七层核心架构契约

---

### L1：入口编排层（Entrypoint & Orchestration）

**OpenDot 架构锚点**：`src/web.ts:308-588,1607-1760`、`src/index.ts:3574,5621-5730,10246,17830,20634-20800`、`src/group-queue.ts:22-180`、`src/task-scheduler.ts:1-140`、`src/turn-output-coordinator.ts:58-120`、`src/host-ipc-output-router.ts:32-120`、`src/channel-mount-service.ts:96-120`、`src/channel-reliability-store.ts:31-130`。

#### 1. 职责边界
- **统一接入面**：HTTP REST API、WebSocket 实时通道（消息推送、StreamEvent、容器终端）及可插拔外部 `Channel` 适配器入口。
- **路由解析**：将外部 `ChannelBinding`（群聊 -> `Workspace`，私聊/原生话题 -> `Session`）折叠为规范内部 `(workspace_id, session_id)` 坐标。
- **Session 串行与并发调度**：管理每个 `Session` 的严格串行队列、`Container` 全局并发配额、有界指数退避重试与暖 Runtime 空闲回收；`Host` 模式不设全局应用层并发池（依据：`CLAUDE.md:115-130`）。
- **Schedule 调度与恢复**：维护 `cron` / `interval` / `once` 触发物化、执行 Lease 续期、重启后错过的周期任务标 `missed` 并推进计划、一次性任务补跑（依据：`CLAUDE.md:127`）。
- **Turn 输出归约**：由宿主统一归约流式文本与工具旁白，区分 `progress` / `final` / `separate` 投递角色，避免工具前旁白污染最终回复或重复投递（依据：`src/turn-output-coordinator.ts:58-103`）。
- **优雅停机编排**：按固定阶段顺序暂停入站 -> 排空调度器独立任务 -> 停止活跃 Runtime -> 刷出有界遥测 -> 关闭数据库连接（依据：`src/index.ts:20759-20800`）。

#### 2. 核心数据契约

| 契约名 | 核心字段（声明式定义） | 说明 |
| --- | --- | --- |
| `SessionQueueKey` | `workspaceId: string`, `sessionId: string`, `scope: 'session' \| 'isolated_run'` | 队列严格串行化的唯一键；不同话题/不同 Session 键不同，天然并发。 |
| `MessageCursor` | `timestamp: ISO8601`, `messageId: string` | 字典序全序游标，消除同毫秒消息乱序或漏消费。 |
| `ChannelTurnContext` | `provider`, `channelAccountId`, `sourceAddress`, `chatMeta`, `messageMeta`, `senderMeta` | 纯公共路由元数据，**严禁携带任何凭据或 Access Token**（依据：`src/types.ts:65-119`）。 |
| `TurnOutputState` | `answerCandidate`, `narrationSegments`, `stagedFinal`, `deliveredFingerprints`, `deliveredCount`, `maxUtterances`, `finalized` | 单 `Turn` 纯函数状态机，驱动实时投影与最终去重投递。 |
| `ChannelAdapter` | `connect()`, `disconnect()`, `pauseInbound()`, `send(envelope)`, `parseInbound(raw)` | 外部渠道必须实现的唯一窄接口；核心编排层不感知任何渠道私有扩展（如卡片协议、CLI 账号）。 |

#### 3. 唯一状态 Owner
- `Session` 内存态排队与暖 Runtime 生命周期句柄：归属 L1 `SessionQueue`。
- 逻辑 `Session` 首次原生渠道归属（`session_channel_owner`）：归属 L1 `ChannelRouter` 持久化表。
- `Schedule` 计划推进与 `Run` 触发物化：归属 L1 `Scheduler`。
- `Turn` 可见回复归约状态：归属 L1 `TurnOutputCoordinator`。

#### 4. 不可破坏的系统不变量
- **INV-L1-01（同 Session 严格串行）**：同一 `SessionQueueKey` 下任意时刻最多有 1 个活跃 `Run`；变更 `Dot` 策略或 `ExecutionMode` 前必须先执行 Quiesce（停稳并暂停队列），提交失败则恢复队列（依据：`docs/ACL-MATRIX.md:129-134`、`src/agent-profile-runtime.ts:104-120`）。
- **INV-L1-02（双游标单调不回退）**：`nextPullCursor` 与 `committedCursor` 均按字典序 `(timestamp, messageId)` 执行 lex-max 推进；仅当更早消息均已确认落盘/签收时才推进 `committedCursor`，崩溃重启不得跳过未确认消息（依据：`src/web-context.ts:44-84`）。
- **INV-L1-03（渠道归属一次锁定）**：一个逻辑 `Session` 的首个原生外部渠道由 `setChannelOwnerOnce` 永久记录；后续经 Web 续聊不篡改该归属，文件/图片投递严格使用当前 `Turn` 的 `ChannelTurnContext`，禁止按“最近一条群消息”猜测目标（依据：`CLAUDE.md:176-180`、`src/index.ts:5714-5725`）。
- **INV-L1-04（旁白与终态答案分离）**：顶层工具调用之前产出的原始模型文本视为过程旁白，必须从主答案车道回滚；`proactive` 模式下由框架强制实施 `maxUtterances` 熔断上限，且该上限不注入 Prompt（依据：`src/turn-output-coordinator.ts:58-96`）。
- **INV-L1-05（Web 发起不向 IM 静默广播）**：当同一消费批次混合 Web 与外部 IM 来源消息时，回复仅投递至 Web，不得向外部 IM 群泄露（依据：`src/index.ts:5695-5708`）。
- **INV-L1-06（Host 无全局应用并发池）**：仅 `container` 模式受 `maxConcurrentContainers` 限制；`host` 模式禁止引入全局进程数上限池（依据：`CLAUDE.md:117-130`）。
- **INV-L1-07（通知与执行解耦）**：`Schedule` 的 `Run` 执行状态与结果通知投递状态分开持久化；通知失败仅重试通知，严禁重跑任务主体（依据：`docs/API.md:391-392`）。

---

### L2：能力解析层（Capability Resolution）

**OpenDot 架构锚点**：`src/agent-profile-runtime.ts:21-102`、`src/effective-skill-resolver.ts:7-180`、`src/effective-mcp-manifest.ts:5-95`、`src/claude-context-resolver.ts:19-180`、`src/agent-capability-preview.ts:32-180`、`src/mcp-contract.ts`、`src/mcp-client.ts:53-150`。

#### 1. 职责边界
- **Dot 策略解析**：在**每次执行时**结合当前 `User` 实时角色/状态解析 `Dot` 有效配置（`DotPolicy`），计算确定性 `identityHash` 与 `policyHash`。
- **Skill 确定性分层合并**：按从低到高固定优先级层（`builtin < host < project < managed < workspace`）扫描并合并可用 `Skill`，递归哈希每个 `Skill` 完整可执行目录载荷，输出 `SkillManifest`。
- **Managed MCP 契约解析**：解析系统共享（仅 `admin` 显式标记 `shared` 才对 `member` 可见）、用户级与工作区级 `McpServer` 定义；强制工具显式白名单与规范注册名冲突检测，输出不含明文密钥的 `McpManifest`（SHA-256 哈希）。
- **预览与运行同源**：提供只读 `CapabilityPreview`，与实际 Runtime 消费完全同一套解析器函数，避免“配置页显示一套、运行时加载另一套”（依据：`docs/PROMPT-SKILL-RUNTIME-TEST-PLAN.md:10`、`CLAUDE.md:337`）。

#### 2. 核心数据契约

| 契约名 | 核心字段（声明式定义） | 说明 |
| --- | --- | --- |
| `DotProfile` | `dotId`, `ownerUserId`, `displayName`, `isDefault`, `version`, `prompts: { identity, soul, workflow, tools }`, `policy: DotPolicy`, `identityHash` | 产品级 Dot 定义；内置默认 Dot 平台身份由代码常量版本化绑定，不存放在可编辑字段。 |
| `SkillSelectionPolicy` | `mode: 'inherit' \| 'disabled' \| 'custom'`, `ids: string[]` | 用户受管 Skill 与宿主机 Skill 分别持有独立策略，互不隐式联动。 |
| `SkillManifest` | `schemaVersion`, `hash`, `selected: SkillEntry[]`, `conflicts: string[]`, `missingIds: string[]` | 每个 `SkillEntry` 包含 `id`, `source`, `resolvedPath`, `definitionHash`, `overrides[]`。 |
| `McpManifest` | `schemaVersion`, `hash`, `servers: Array<{ serverId, transport, allowedTools, definitionDigest }>` | 规范化排序后的哈希指纹；严禁包含明文环境变量、Token 或 Header。 |
| `CapabilityPreview` | `dotId`, `workspaceId`, `skillManifest`, `mcpManifest`, `warnings[]`, `lastRunContextStatus: 'none' \| 'current' \| 'stale_profile' \| 'stale_config'` | 对比“当前配置预期”与最近一次 `RunContextSnapshot`。 |

#### 3. 唯一状态 Owner
- `DotProfile` 及其 Prompt 历史版本：归属 L2 `DotRegistry`（持久化于 L7）。
- `SkillManifest` 与 `McpManifest` 的运行时计算逻辑：归属 L2 `CapabilityResolver`（纯确定性函数 + 受控文件系统只读扫描）。
- 宿主机/容器 Session 能力目录对账（清理 ghost Skill）：归属 L2 `CapabilityMaterializer`。

#### 4. 不可破坏的系统不变量
- **INV-L2-01（禁用不作墓碑）**：高层中处于 `disabled` 状态的 `Skill` 定义在优先级合并前移除，不得覆盖或屏蔽低层同名启用 `Skill`（依据：`src/effective-skill-resolver.ts:124-126`、`docs/PROMPT-SKILL-RUNTIME-TEST-PLAN.md:41-46`）。
- **INV-L2-02（精确选择缺失即失败）**：当 `mode = 'custom'` 指定了已禁用、已删除或不存在的 `Skill` 或 `McpServer`/`Tool` 时，配置与启动必须显式失败（fail-closed），严禁静默降级或替换（依据：`CLAUDE.md:156`、`docs/mcp-integration.md:35-38`）。
- **INV-L2-03（执行期实时重算权限）**：持久化 `DotPolicy` 不构成永久授权；若 `admin` 被降权为 `member` 或被禁用，执行期 `resolveEffectiveDot()` 必须自动关闭宿主机上下文与宿主机 Skill，无需重写历史表行（依据：`src/agent-profile-runtime.ts:45-79`）。
- **INV-L2-04（宿主 Skill 显式独立授权）**：宿主机目录 Skill 必须由独立 `hostSkillPolicy` 选择，严禁因开启宿主机上下文开关而隐式继承（依据：`CLAUDE.md:153-154`、`src/claude-context-resolver.ts:15-17,54`）。
- **INV-L2-05（载荷级全量哈希与身份失效）**：`Skill` 哈希必须递归覆盖目录内全部脚本与资源文件（而非仅元数据）；`Dot` Prompt、`SkillManifest.hash` 或 `McpManifest.hash` 任意变化必须立即失效所有绑定该 `Dot` 的暖 Runtime（依据：`src/effective-skill-resolver.ts:76-119`、`CLAUDE.md:157`）。
- **INV-L2-06（MCP 零隐式通配与工具冲突拒绝）**：内部平台工具通配符不得授予任何外部 MCP 工具；外部 MCP 工具名冲突或 Catalog Schema 漂移时连接立即退役并拒绝派发（依据：`docs/mcp-integration.md:35-38`、`src/mcp-client.ts:96-98`）。

---

### L3：Prompt / Context 预算层（PromptPlan & ContextBudget）

**OpenDot 架构锚点**：`container/agent-runner/src/prompt-plan.ts:3-294`、`container/agent-runner/src/context-budget.ts:2-93`、`src/run-context-snapshot.ts:5-180`、`src/memory-store.ts:496-625`、`src/owner-profile-store.ts:195`、`docs/workspace-memory-v2.md:8-110`。

#### 1. 职责边界
- **结构化 Prompt 组装**：将平台身份、安全约束、`Dot` 四段 Prompt、`Workspace` Memory 摘要、渠道格式契约与交付契约按不可变顺序装配为 `PromptPlan`，附带每块 SHA-256 哈希与保守 Token 估算。
- **模型感知上下文预算**：根据底层模型真实上下文窗口计算静态启动上下文占用，输出四态评估（`ok` / `warning` / `hard_exceeded` / `unavailable`），并管理历史图片裁剪与上下文压缩开关。
- **Workspace Memory 治理**：管理以单一 `Workspace` 为唯一权限与存储边界的结构化长期知识（`fact` / `decision` / `lesson` / `open_loop`），维护 `storeRevision` / `itemRevision` CAS 与版本审计线。
- **Home OwnerProfile 门禁投影**：仅在 `Home Workspace` + 默认 `Dot` + 经验证真实 owner 的人类交互 `Turn` 中提供称呼与首次唤醒状态投影。
- **可解释运行快照**：捕获不含 Prompt 正文、密钥或宿主路径的脱敏 `RunContextSnapshot`，供 L2 预览比对配置是否过期。

#### 2. 核心数据契约

| 契约名 | 核心字段（声明式定义） | 说明 |
| --- | --- | --- |
| `PromptBlock` | `id`, `version`, `scope: 'main' \| 'subtask' \| 'both'`, `owner: 'platform' \| 'dot' \| 'workspace' \| 'channel'`, `required: boolean`, `condition`, `text`, `hash`, `bytes`, `estimatedTokens` | 单个可审计系统提示词块。 |
| `PromptPlan` | `version`, `blocks: PromptBlock[]`, `text`, `hash`, `totalBytes`, `estimatedTokens`, `warnings[]`, `errors[]` | 预检硬阈值：`>= 50,000` 估算 tokens 告警，`>= 100,000` 报错阻断（依据：`prompt-plan.ts:107-116`）。 |
| `ContextBudgetAssessment` | `status: 'unavailable' \| 'ok' \| 'warning' \| 'hard_exceeded'`, `startupTokens`, `totalTokens`, `maxTokens`, `warningThreshold`, `hardThreshold` | `warningThreshold = floor(min(50_000, maxTokens * 0.25))`；`hardThreshold = floor(min(100_000, maxTokens * 0.40))`（依据：`context-budget.ts:67-68`）。 |
| `MemoryItem` | `memoryId`, `workspaceId`, `kind: 'fact' \| 'decision' \| 'lesson' \| 'open_loop'`, `title`, `content`, `canonicalKey?`, `status: 'active' \| 'proposed' \| 'conflicted' \| 'superseded' \| 'deleted'`, `importance`, `confidence`, `validFrom?`, `validUntil?`, `expiresAt?`, `revision`, `provenance` | 写操作必须携带 `expectedRevision`（PATCH/DELETE）与可选 `idempotencyKey`。 |
| `RunContextSnapshot` | `workspaceId`, `sessionId`, `turnId`, `capturedAt`, `executionMode`, `dotFingerprint`, `promptPlanHash`, `skillManifestHash`, `mcpManifestHash`, `sdkContextUsage`, `budget`, `warnings[]` | 内存有界环形/LRU 保留（如上限 500 条），绝不保留 Prompt 文本与密钥（依据：`src/run-context-snapshot.ts:5,85-90`）。 |

#### 3. 唯一状态 Owner
- `PromptPlan` 块顺序与校验规则：归属 L3 `PromptPlanner`。
- `Workspace` Memory 正文、版本号与墓碑：归属 L3 `MemoryService`（持久化于 L7 SQLite，**无第二文件真相源**）。
- `Home` 首次唤醒 Lease 与 `OwnerProfile`：归属 L3 `OwnerProfileService`。

#### 4. 不可破坏的系统不变量
- **INV-L3-01（块唯一与必填强校验）**：`PromptPlan` 内禁止重复 `block.id`，禁止 `required: true` 块为空；任一错误阻断本次启动（依据：`prompt-plan.ts:89-97`）。
- **INV-L3-02（Subtask 上下文最小隔离）**：`Subtask` 仅接收 `scope ∈ {'subtask', 'both'}` 的短契约与显式声明的 `Skill`，严禁继承主 `Session` 平台身份或递归获得派生工具（依据：`docs/PROMPT-SKILL-RUNTIME-TEST-PLAN.md:56-60`）。
- **INV-L3-03（Memory 严格 Workspace 隔离与 CAS）**：`Memory` 不跨 `Workspace` 自动共享，不可通过目录名替代 `workspaceId`；所有更新/遗忘采用 `expectedRevision` CAS，冲突返回 `409 revision_conflict` 且不覆盖客户端草稿；遗忘仅写 `deleted` 墓碑与版本历史，不删除来源 `Session` 聊天记录（依据：`docs/workspace-memory-v2.md:22-25,71-84`）。
- **INV-L3-04（非交互执行 Memory 只读）**：`Schedule` 触发的 `Run` 与 `Subtask` 即使继承 Workspace owner 身份，对 `Memory` 也严格只读，由工具暴露面与宿主 IPC Broker 双重强制（依据：`docs/ACL-MATRIX.md:163-172`）。
- **INV-L3-05（OwnerProfile 精确轮次门禁）**：`OwnerProfile` 仅允许 `Home Workspace` + 默认 `Dot` + 真实 owner 交互 `Turn` 访问；读写必须绑定宿主签发的当前精确 `turnId`，`Schedule` / `Subtask` / 自定义 `Dot` / 非 owner 群成员轮次一律拒绝（依据：`docs/ACL-MATRIX.md:174-192`）。
- **INV-L3-06（Memory 唯一在线真相源）**：SQLite 为 `Memory` 唯一在线真相源，严禁与 Markdown/本地文件进行双写（依据：`docs/workspace-memory-v2.md:146`）。

---

### L4：统一 Runtime 接缝层（Unified Runtime Seam）

**OpenDot 架构锚点**：`container/agent-runner/src/runtime/types.ts:9-170`、`container/agent-runner/src/pi-index.ts:1-200`、`container/agent-runner/src/runtime/pi/pi-runtime.ts:46-120`、`container/agent-runner/src/runtime/pi/pi-runner.ts:72-120`、`src/container-runner.ts:1832,2473,2898,3275`、`shared/stream-event.ts:1-120`、`docs/runtime-migration.md:15-82`。

#### 1. 职责边界
- **引擎中立抽象**：向上层暴露统一的 `RuntimeAdapter` / `RuntimeSession` / `RuntimeEvent` 契约，彻底隔离底层 Pi SDK（`@earendil-works/pi-coding-agent` 与 `@earendil-works/pi-durable`）版本差异与事件模型差异。
- **Coding 执行宿主（Host / Container）**：统一管理非 root Docker 容器启动与宿主机子进程启动，通过受控输入通道传递冻结的 `RunInputEnvelope`，消费结构化输出帧并转为规范 `StreamEvent`。
- **Model Provider 路由与计量包装**：封装 Anthropic Messages / OpenAI Completions 传输层、60s 传输超时中断边界（依据：`src/personal-agent/metered-model-api.ts:10`）、Provider 健康度/故障转移及每次实际派发前的实时授权检查。
- **单源共享协议包**：通过 Monorepo 内部包（如 `packages/protocol`）向主服务、Executor、Web 同步导出 `StreamEvent`、`RuntimeEvent` 等契约，**彻底消灭 OpenDot 的 4 份手工复制同步脚本**（依据：`shared/stream-event.ts:4-9`）。

#### 2. 核心数据契约

| 契约名 | 核心字段（声明式定义） | 说明 |
| --- | --- | --- |
| `SessionRuntimeBinding` | `sessionId`, `ownerUserId`, `workspaceId`, `engineKind: 'coding' \| 'durable'`, `executionMode: 'container' \| 'host'`, `providerId`, `configFingerprint`, `state: 'provisioning' \| 'ready' \| 'blocked'`, `revision` | 创建 `Session` 时在主库事务内原子落盘；`engineKind` 永久不可变。 |
| `RuntimeSessionOptions` | `cwd`, `sessionDir`, `sessionId`, `promptPlan`, `modelConfig`, `thinkingLevel`, `customTools`, `skillPaths`, `autoCompactEnabled` | 显式传递受控能力与开关，无隐式环境变量探测。 |
| `RuntimeEvent` | 判别联合：`text_delta` \| `thinking_delta` \| `tool_start` \| `tool_update` \| `tool_end` \| `usage` \| `status` \| `compaction_start` \| `compaction_end` \| `subtask` \| `model_observation` \| `result` \| `error` | 引擎中立细粒度事件，经单一转换器映射为 `StreamEvent`。 |
| `RuntimeResult` | `sessionId`, `text`, `finalizationReason: 'completed' \| 'interrupted' \| 'error' \| 'truncated'`, `stopReason?`, `usage?`, `error?` | 单次 `Run` 终态输出契约。 |
| `StreamEvent` | `eventType`, `scope: 'main' \| 'subtask' \| 'system'`, `displayLevel: 'primary' \| 'detail' \| 'debug'`, `sessionId`, `turnId`, `payload` | 唯一跨进程/跨 WebSocket 实时事件契约。 |

#### 3. 唯一状态 Owner
- `SessionRuntimeBinding` 持久映射：归属 L4 `RuntimeRegistry`（持久化于 L7 主库）。
- Coding 进程/容器子进程句柄与 stdout/IPC 帧解析：归属 L4 `CodingExecutor`。
- 模型单次 HTTP 流生命周期与超时信号：归属 L4 `MeteredModelTransport`。

#### 4. 不可破坏的系统不变量
- **INV-L4-01（引擎绑定永久不可变）**：`Session` 创建后其 `engineKind` 不可被全局开关切换、服务重启或热配置变更重新计算；任何开关仅作用于新建 `Session`（依据：`docs/personal-agent/architecture.md:25,50`、`docs/personal-agent/session-ownership.md:1-8`）。
- **INV-L4-02（不支持引擎快速失败）**：请求未启用或已废弃的引擎类型（如旧 Claude SDK）必须立刻抛出显式错误并中断，严禁静默回退到另一执行引擎（依据：`docs/runtime-migration.md:21,72-79`）。
- **INV-L4-03（执行面零宿主机凭据/主库直连）**：Coding Executor 进程/容器既无主业务 SQLite 访问权，也无宿主加密主密钥；所有跨界能力（Memory 读写、文件/消息发送、受控 MCP 审批）必须经由宿主鉴权 Broker 代理（依据：`docs/mcp-approvals.md:28-29`、`docs/ACL-MATRIX.md:295-305`）。
- **INV-L4-04（仅真实派发计次与禁 SDK 隐式重试）**：在 `MeteredModelTransport` 中禁用模型 SDK 内部静默重试，由外层 Durable/Queue 统一掌控重试与预算扣减；Provider 元数据发现与认证刷新不得消耗模型调用配额（依据：`docs/personal-agent/product-convergence.md:54-58`、`src/personal-agent/metered-model-api.ts:95-107`）。
- **INV-L4-05（压缩开关语义诚实）**：产品层只暴露布尔值 `autoCompactEnabled` 直接映射到 Pi 原生 `SettingsManager.setCompactionEnabled`，不再保留已失效的百分比/窗口伪配置旋钮（依据：`docs/runtime-migration.md:48,155-159`、`container/agent-runner/src/runtime/pi/pi-runtime.ts:57-59`）。

---

### L5：Durable 长任务运行时层（Durable Long-Running Task Runtime）

**OpenDot 架构锚点**：`src/personal-agent/durable-runtime.ts:68-180`、`src/personal-agent/durable-input-ledger.ts:11-110`、`src/personal-agent/durable-ownership.ts:8-110`、`src/personal-agent/product-runtime.ts:3574-3704`、`src/personal-agent/product-runtime-store.ts:50-125`、`src/personal-agent/goal-store.ts:141-180`、`src/personal-agent/queue-control-core.ts`、`docs/personal-agent/durable-runtime.md:1-84`、`docs/personal-agent/session-ownership.md:108-146`。

#### 1. 职责边界
- **每 Session 独立 Durable 存储与排他所有权**：为每个 `engineKind = 'durable'` 的 `Session` 分配私有 SQLite 文件（`0600` 权限），并通过独立 `<db>.owner.sqlite` 协调锁确保同一时刻至多一个进程持有其 `Harness`。
- **负载绑定输入账本（Input Ledger）**：在向底层 Pi Durable 提交前，将 `(sessionId, requestId)` 与请求完整负载 SHA-256 摘要持久化绑定，弥补上游 Pi Durable 仅按 `requestId` 去重而不校验内容一致性的缺口（依据：`docs/personal-agent/durable-runtime.md:35-36`）。
- **乐观队列控制协议（Queue Control）**：支持基于 `expectedQueueDigest` 的 `edit` / `cancel` / `steer` / `reorder` / 精确 `abort(taskId)`，控制回执与 Inbox 变更在同一原生事务提交。
- **Goal 与 Handoff 状态机**：管理跨 `Run` 的长周期 `Goal`（`maxRuns` 预算、冻结上下文、暂停/取消栅栏、真实产物证据验证）与受控 `Handoff`（独立 `Grant`、不可变来源标记）。
- **故障隔离与确定性恢复**：服务重启后逐一校验 `Session` 归属、活体权限、配置指纹与历史 `Input`/Control 回执一致性，异常 Session 单独标记 `blocked`，不影响其他健康 Session。

#### 2. 核心数据契约

| 契约名 | 核心字段（声明式定义） | 说明 |
| --- | --- | --- |
| `DurableOwnershipHandle` | `canonicalDatabasePath`, `coordinatorPath`, `release()` | 持有 `BEGIN IMMEDIATE` 未提交写事务，进程存活期由强引用集合锚定防 GC 释放（依据：`durable-ownership.ts:8,84-109`）。 |
| `InputReceipt` | `inputId`, `sessionId`, `requestId`, `payloadDigest`, `submissionId?`, `state: 'admitted' \| 'submitted' \| 'completed' \| 'failed'`, `failure?` | `requestId` 为 1–256 UTF-8 字节；同键不同摘要返回 `409 INPUT_CONFLICT`。 |
| `QueueControlIntent` | `controlId`, `sessionId`, `requestId`, `expectedQueueDigest`, `command: edit \| cancel \| steer \| reorder \| abort(taskId)`, `state: 'pending' \| 'applied' \| 'rejected'` | 过期 `expectedQueueDigest` 或已落位输入持久化记为 `rejected`，不改动运行态。 |
| `GoalRecord` | `goalId`, `ownerUserId`, `workspaceId`, `sessionId`, `objective`, `criteria`, `state: 'active' \| 'paused' \| 'completed' \| 'cancelled' \| 'failed'`, `budgetMaxRuns`, `runsUsed`, `revision`, `frozenContextDigest` | 终态不可重开；`budgetMaxRuns` 仅计量真实跨过 Scheduler 边界的 `Run` 次数。 |
| `HandoffRecord` | `handoffId`, `originType: 'room' \| 'goal'`, `originId`, `ownerUserId`, `targetDotId`, `sessionId`, `grantId`, `state`, `revision` | 来源标记生命周期长于所属 Room，即使 Room 删除也禁止转变为普通无约束私聊 Session。 |

#### 3. 唯一状态 Owner
- `Checkpoint` / Native `Inbox` / `ToolTask` Memo：归属 L5 封装的每 Session 独立 Durable SQLite（由 Pi Durable `Harness` 独占写入）。
- 产品级 `InputReceipt`、`QueueControlIntent`、`GoalRecord`、`HandoffRecord`：归属 L5 各领域 Store（持久化于 L7 主库）。
- 跨存储一致性桥接（主库 <-> Durable SQLite）：归属 L5 `DurableReconciler`，严禁假装存在跨库分布式原子事务。

#### 4. 不可破坏的系统不变量
- **INV-L5-01（单进程排他协调锁，禁超时抢锁）**：打开任意 Durable SQLite 前必须对规范化真实路径（拒绝硬链接、拒绝符号链接协调器）获取 `<db>.owner.sqlite` 的 `BEGIN IMMEDIATE` 锁；严禁以定时 TTL 偷锁或删除锁文件强制接管，仅显式 `release()` 或 OS 进程终止释放（依据：`src/personal-agent/durable-ownership.ts:22-110`、`docs/personal-agent/durable-runtime.md:60-62`）。
- **INV-L5-02（打开不等于激活）**：`open()` 必须保持 `Harness` 处于非激活态；仅在依次通过当前所有者/权限检查、配置指纹核对及全部历史 `InputReceipt`/Control 摘要核对后才允许调用 `activate()`；未激活前拒绝任何新 `Input` 提交（依据：`docs/personal-agent/durable-runtime.md:6-7,17`）。
- **INV-L5-03（单 Session 故障隔离）**：单个 Durable `Session` 出现存储缺失、跨库备份偏移或权限撤销时，仅将该 `Session` 置为 `blocked`，严禁阻塞服务启动或影响其他有效 `Session` 恢复（依据：`docs/personal-agent/architecture.md:29`）。
- **INV-L5-04（Goal Harness 仅由活跃 Scheduler Lease 激活）**：受管 `Goal` 绑定的 Durable `Session` 仅允许持有当前有效 `Scheduler` Lease 的执行者激活；普通聊天请求或启动恢复不得绕过 Lease 激活 `Goal`（依据：`docs/personal-agent/durable-runtime.md:27`、`docs/personal-agent/security.md:52`）。
- **INV-L5-05（双存储失败闭环与禁盲重放）**：主库与 Durable 存储之间无分布式事务；先写意图/绑定摘要再提交原生操作，崩溃后仅按原 `requestId`/`controlId` 对账恢复，绝不合成新 `requestId` 或重放原始 Prompt 绕过冲突（依据：`docs/personal-agent/durable-runtime.md:35-38`、`docs/personal-agent/migration.md:98`）。
- **INV-L5-06（精确 Task 终止不误伤）**：`QueueControl` 的 `abort` 必须绑定确切 `taskId`；重试旧 `abort` 不得终止后续新代次 `Run`，也不得静默丢弃无关排队 `Input`（依据：`docs/API.md:83`、`docs/personal-agent/durable-runtime.md:70`）。
- **INV-L5-07（Goal 证据硬核验与先建栅栏后停机）**：`Goal` 自动或人工完成前必须核验真实产物哈希/已确认回执，模型文本声明不能跳过证据要求；`pause`/`cancel` 必须先持久化执行栅栏再停止活跃 `Run`，停机失败返回 `409 GOAL_STOP_PENDING` 且保持 `paused`（依据：`docs/API.md:103-105`、`docs/personal-agent/security.md:52,66,325-330`）。

---

### L6：控制面 / 执行面安全与审批边界层（Security & Approval Boundary）

**OpenDot 架构锚点**：`docs/ACL-MATRIX.md:11-427`、`src/web-context.ts`、`src/owner-gate.ts:23-29`、`src/host-execution-policy.ts:3-29`、`src/task-acl.ts:12-75`、`src/mount-security.ts:23-118`、`src/personal-agent/approval-store.ts:37-111`、`src/personal-agent/mcp-approval-store.ts:41-115`、`src/mcp-client.ts:32-150`、`docs/mcp-approvals.md:9-78`、`docs/personal-agent/security.md:38-60,196-225`。

#### 1. 职责边界
- **认证与传输防护**：HMAC 签名 Cookie Session（自动生成或外部注入密钥）、WebSocket Upgrade 阶段同时校验 Session 与 Origin 白名单防 CSWSH（依据：`src/web.ts:1607-1665`、`CLAUDE.md:264`）；机器间私有回调独立验签（HMAC 绑定方法、路径、请求体与短期过期时间），不与浏览器 Cookie 混用。
- **多面同源资源 ACL**：在 HTTP、WebSocket、外部 IM 命令与 Agent Tool/IPC 四个入口统一执行同一套权限裁决（`canAccessWorkspace` / `canModifyWorkspace` / `canDeleteWorkspace` / `canExecuteOnHost` / `checkOwnerActive`）。
- **宿主机与容器挂载安全**：实时校验 `Host` 执行特权及撤销中栅栏；每次 `docker run` 前按 `config/mount-allowlist.json` 重新校验全部额外挂载的真实路径（防符号链接逃逸、阻塞 `.ssh`/`.env`/`docker.sock` 等敏感模式）。
- **统一审批与副作用派发账本（Unified Approval & Effect Ledger）**：将 OpenDot 分裂的 4 套审批表收敛为**唯一强类型审批与副作用派发引擎**，覆盖高风险本地写入、受控 MCP `tools/call` 及未来设备操作，强制精确参数摘要绑定与派发前持久化落标。
- **静态密钥加密（AES-256-GCM + AAD）**：Provider 密钥、ChannelAccount 凭据、MCP 密钥、审批参数/结果密文及遥测项目密钥均由宿主私有密钥加密存储，AAD 强绑定 `(ownerUserId, recordId, purpose)`，防止密文跨用户或跨列置换（依据：`docs/mcp-approvals.md:25-29`、`docs/langfuse-node-observability.md:6-10`）。

#### 2. 核心数据契约

| 契约名 | 核心字段（声明式定义） | 说明 |
| --- | --- | --- |
| `AuthPrincipal` | `userId`, `role: 'admin' \| 'member'`, `status`, `permissions: Set<Permission>`, `sessionId` | WS 建连固定主体身份，但每次资源操作仍实时查库核验所有权与活跃状态。 |
| `GrantRecord` | `grantId`, `ownerUserId`, `scopeKind: 'session' \| 'handoff' \| 'workspace'`, `scopeId`, `allowedTools[]`, `maxCalls`, `callsUsed`, `expiresAt`, `revokedAt?`, `revision` | 声明范围与配额，可随时撤销；替换新 Grant 不静默授权旧提案。 |
| `ApprovalRecord` | `approvalId`, `ownerUserId`, `sessionId`, `operationKind`, `targetDescriptor`, `parametersDigest` (SHA-256), `argumentsCiphertext`, `sourceRuntime`, `sourceKey`, `state`, `fenceEpoch`, `dispatchedAt?`, `dispatchOwner?`, `resultCiphertext?`, `resultDigest?`, `expiresAt` | 唯一强类型审批与派发账本，SQL 触发器冻结意图字段、派发身份与结果回执。 |
| `ApprovalDecisionRequest` | `requestId`, `approvalId`, `parametersDigest`, `decision: 'approve' \| 'deny'` | 裁决必须携带与展示内容一致的 `parametersDigest`；重复同值幂等，冲突返回 `409`。 |

#### 3. 审批与副作用派发状态机（唯一合法迁移）

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> approved : owner 显式批准（匹配 parametersDigest 且未过期）
    pending --> denied : owner 拒绝
    pending --> cancelled : 过期 / Session Abort / Stop / 权限撤销
    approved --> dispatching : 条件原子更新（外部字节离境前唯一胜出者）
    approved --> denied : 派发前拒绝
    approved --> cancelled : 派发前 Abort / Stop / 权限撤销
    dispatching --> completed : 收到有效外部回执并校验摘要
    dispatching --> uncertain : 进程崩溃 / 断连 / 丢失 ACK / 非法回执 / 执行期中止
    denied --> [*]
    cancelled --> [*]
    completed --> [*]
    uncertain --> [*]
```

*(依据：`src/personal-agent/mcp-approval-store.ts:108-113`、`docs/mcp-approvals.md:31-45`)*

#### 4. 唯一状态 Owner
- 用户认证会话、角色、权限与加密主密钥：归属 L6 `AuthAndSecretsService`。
- 资源级 ACL 裁决函数：归属 L6 `AccessControl`（全仓唯一导入点）。
- `Grant` 与 `Approval` 状态机及密文存储：归属 L6 `ApprovalLedger`。

#### 5. 不可破坏的系统不变量
- **INV-L6-01（零 Admin 跨 Owner 旁路与 404 防枚举）**：`admin` 角色不得绕过 `Workspace`、`Session`、`Memory`、`Schedule`、`Goal`、`Room` 或 `Approval` 的 `ownerUserId` 所有权隔离；无权访问与资源不存在统一返回 `404`（依据：`docs/ACL-MATRIX.md:32-37,159,316-326`、`src/task-acl.ts:12-17`）。
- **INV-L6-02（Home Workspace 不可删、不可迁移 Dot）**：每个用户的 Home Workspace 永久禁止删除，且永久绑定该用户 `isDefault = true` 的 Dot，路由层与存储层双重强校验（依据：`docs/ACL-MATRIX.md:108-110,129`、`docs/API.md:159-169`）。
- **INV-L6-03（Host 权限活体校验与撤销中栅栏）**：`Host` 模式执行权不是持久化标签，每次启动 Run、模型调用、文件/MCP 派发前必须重查当前用户 `role === 'admin' && status === 'active'` 且不在 `revokingHostPrivilegeUserIds` 撤销栅栏中（依据：`src/host-execution-policy.ts:13-26`）。
- **INV-L6-04（挂载 Allowlist 默认拒绝与运行前复验）**：未配置有效 `mount-allowlist.json` 时目录浏览与额外挂载一律 fail-closed；已保存的容器挂载在每次 `docker run` 前必须重新解析真实路径并校验 allowlist 与敏感目录黑名单（依据：`src/mount-security.ts:1-8,26-50`、`docs/API.md:190-195`）。
- **INV-L6-05（先落标后外发，崩后入 `uncertain` 禁自动重试）**：任何外部 MCP 调用或不可逆副作用必须在字节离开本进程**之前**通过 SQL 条件更新独占赢得 `approved -> dispatching` 状态；一旦越过该标记，任何超时、断连、进程崩溃或丢失 ACK 一律进入 `uncertain` 终态，严禁自动重试或伪造成功（依据：`src/mcp-client.ts:44-45`、`docs/mcp-approvals.md:32-45`）。
- **INV-L6-06（审批意图与结果数据库级不可变）**：`ApprovalRecord` 的操作意图、参数摘要、密文参数、首次派发身份及首次结果回执由 SQL `BEFORE UPDATE` 触发器锁死；已终态记录不可回退至 `approved`（依据：`src/personal-agent/mcp-approval-store.ts:85-114`）。
- **INV-L6-07（只读注解不自动免审，模型文本无审批效力）**：外部工具声明 `readOnly` 注解或 `Dot` 启用某能力均不得绕过显式 `Approval`；模型输出文本、客户端重连或 `@mention` 均不产生任何执行权或审批同意（依据：`docs/mcp-approvals.md:34`、`DESIGN.md:238`）。
- **INV-L6-08（Stop-Only 最小撤销权限）**：当用户被降权、停用或 Provider 失效时，合法的 `Stop`/`Abort`/`Cancel` 仍必须能够终止其名下已运行的 `Run`/`Goal`/`Handoff`，但该路径严禁授予任何模型调用、工具执行或历史正文读取权（依据：`docs/personal-agent/security.md:196-213`、`src/personal-agent/durable-runtime.ts:140-166`）。

---

### L7：持久化与可观测层（Persistence & Observability）

**OpenDot 架构锚点**：`src/db.ts:193,526-596,15008-15037`、`src/logger.ts`、`src/personal-agent/host-observability.ts:22-120`、`src/personal-agent/metered-model-api.ts:46-120`、`docs/langfuse-node-observability.md:1-137`。

#### 1. 职责边界
- **单一 SQLite 引擎与显式依赖注入**：主业务库与 Durable 运行库统一采用 Node 24 内置稳定 SQLite 或单一锁定驱动（消除 OpenDot `better-sqlite3` + `node:sqlite` + 废弃 `bun:sqlite` 兼容层三套混用），所有仓储通过构造函数接收 `DatabaseContext`（彻底消除 24 个全局 `bind*Database()` 回调单例及漏解绑隐患）。
- **前向确定性迁移与强备份**：采用单调整数 `schema_version` + 独立版本化迁移文件目录（`migrations/0001_init.sql` 等），严禁将所有建表与迁移堆砌进单一 15,037 行 `db.ts`。
- **预编译语句生命周期管理**：由 `DatabaseContext` 集中持有语句缓存并在关闭/重建连接时统一清空（对应 OpenDot 事后补丁 `dacfc64`、`0db7a0d`、`69e4444` 的教训）。
- **结构化日志与有界脱敏遥测**：采用 JSON-Lines 结构化日志（`pino`），强制记录 `timestamp`、`traceId`/`spanId`、`sessionId`、Token 计数、延迟与返回状态码；可选外部 OTel/Langfuse 导出默认关闭，仅输出白名单元数据。
- **诚实用量账本**：区分真实 Provider 汇报 Token/费用与 `unpriced` 状态，绝不将 SDK `0` 占位价伪报为免费消费。

#### 2. 核心数据契约

| 契约名 | 核心字段（声明式定义） | 说明 |
| --- | --- | --- |
| `DatabaseContext` | `db`, `transaction(fn)`, `prepareCached(sql)`, `backup(destPath)`, `close()` | 唯一主库生命周期管理者；关闭时自动释放全部关联语句缓存。 |
| `MigrationStep` | `version: number`, `name: string`, `up(tx)` | 严格前向递增；执行前必须先完成完整在线备份与 `PRAGMA integrity_check`。 |
| `StructuredLogRecord` | `ts`, `level`, `traceId`, `spanId?`, `workspaceId?`, `sessionId?`, `runId?`, `event`, `durationMs?`, `statusCode?`, `usage?` | 严禁写入明文 API Key、Cookie、Prompt 正文或私有文件内容。 |
| `TelemetryExporterConfig` | `enabled`, `origin` (HTTPS), `sampleRate: 0..1`, `maxQueuedBytes: 65536`, `maxBatches: 64`, `inFlightTimeoutMs: 3000`, `shutdownFlushBudgetMs: 3000` | 凭据经 L6 AES-GCM 密文落盘（`0600`），仅白名单字段允许进入导出队列。 |
| `UsageRecord` | `runId`, `userId`, `workspaceId`, `sessionId`, `providerId`, `modelId`, `inputTokens`, `outputTokens`, `cacheReadTokens?`, `pricingStatus: 'priced' \| 'unpriced'`, `costUsd: number \| null` | `costUsd` 在 upsert 路径不得被后续缺失字段覆写为 `null`/`0`（对应 OpenDot 修复 `dacfc64`）。 |

#### 3. 唯一状态 Owner
- 主 SQLite 连接、WAL 配置、备份流程与迁移执行：归属 L7 `StorageEngine`。
- 脱敏遥测导出器、队列字节预算与熔断器：归属 L7 `ObservabilityService`。
- 只追加 `AuditEvent` 写入器：归属 L7 `AuditSink`。

#### 4. 不可破坏的系统不变量
- **INV-L7-01（先备后迁，拒绝降级）**：检测到 `dbVersion < currentVersion` 时必须先生成 `0600` 权限并通过完整性校验的 SQLite 快照备份，备份失败立即中止启动；检测到 `dbVersion > currentVersion` 必须无条件拒绝打开（依据：`src/db.ts:526-596`、`CLAUDE.md:243`）。
- **INV-L7-02（零全局连接单例）**：全仓不得存在模块级 `let db = null` + `bind*Database()` 隐式绑定；所有仓储与服务通过 `DatabaseContext` 构造注入，确保 `close()` 原子彻底释放（消除 `src/db.ts:2716` vs `15008-15037` 漏解绑 `SmartHome` 的结构性缺陷）。
- **INV-L7-03（遥测严格 Fail-Open 与有界内存）**：遥测配置损坏、采集端超时、熔断或队列满（默认上限 64 KiB / 64 批次 / 单请求在途 / 3s 看门狗）只能递增 `dropped`/`failed` 计数，严禁阻塞、报错或改变任何业务回执与审批结果（依据：`src/personal-agent/host-observability.ts:44-120`、`docs/langfuse-node-observability.md:56-66`）。
- **INV-L7-04（排队等待与供应商延迟分离）**：模型遥测必须以各自真实回调时间戳分离记录“容量排队等待”与“真实 Provider 传输延迟”，严禁将并发等待混入模型延迟（依据：`docs/langfuse-node-observability.md:36-45`）。
- **INV-L7-05（脱敏白名单与费用诚实）**：默认导出严禁包含 Prompt、回复正文、思维链、工具参数、截图、本地路径及凭据；未经 Provider 真实价格核实的用量必须显式标记 `pricingStatus = 'unpriced'` 且 `costUsd = null`（依据：`docs/langfuse-node-observability.md:47-54`、`docs/personal-agent/durable-runtime.md:19`）。

---

## LOD-2：全局唯一状态 Owner 总表

| 状态域 | 物理存储媒介 | 唯一写入 Owner | 其他层访问方式 |
| --- | --- | --- | --- |
| `User` / `AuthSession` / `Invite` / 密钥密文 | 主 SQLite（密文列 / `0600` 密钥文件） | L6 `AuthAndSecretsService` | 仅通过 L6 鉴权中间件与脱敏读取接口 |
| `DotProfile` / Prompt 版本 | 主 SQLite | L2 `DotRegistry` | 只读查询 + 变更前经 L1 Quiesce |
| `Workspace` / `Session` 元数据 / `Room` | 主 SQLite | L1 `WorkspaceService`（经 L6 ACL） | 仅通过服务接口，禁跨层直查兼容表 |
| `ChannelAccount` / `ChannelBinding` / `ChannelOwner` | 主 SQLite（凭据经 L6 加密） | L1 `ChannelRegistry` | 外部适配器仅消费已解析绑定 |
| `SessionQueue` 运行态 / 暖 Runtime 句柄 | 主服务内存 | L1 `SessionQueue` | 通过显式控制 API（stop / interrupt / quiesce） |
| `Schedule` 定义与 `Run` 触发记录 | 主 SQLite | L1 `Scheduler` | 只读状态投影 |
| `Memory` / `OwnerProfile` | 主 SQLite（唯一在线真相源） | L3 `MemoryService` / `OwnerProfileService` | 经 L6 ACL + 执行上下文写门禁 |
| `RunContextSnapshot` | 主服务有界内存 | L3 `SnapshotStore` | L2/API 只读脱敏投影 |
| `SessionRuntimeBinding` | 主 SQLite | L4 `RuntimeRegistry` | 创建事务写一次，`engineKind` 只读 |
| `InputReceipt` / `QueueControlIntent` / `GoalRecord` / `HandoffRecord` | 主 SQLite | L5 `DurableProductStore` | 事务内原子校验与更新 |
| Durable `Checkpoint` / Native `Inbox` / Tool `Memo` | 每 Session 私有 SQLite（`0600`）+ `.owner.sqlite` 锁 | L5 `DurableRuntimeAdapter`（独占） | 只读视图经 Storage 接口，绝不开第二个 `Harness` |
| `GrantRecord` / `ApprovalRecord` / `ApprovalDecision` | 主 SQLite（触发器保护） | L6 `ApprovalLedger` | L4/L5/API 仅调用状态机方法 |
| `AuditEvent` / `UsageRecord` / 遥测统计 | 主 SQLite / 进程内存计数 | L7 `AuditSink` / `UsageStore` / `ObservabilityService` | 只追加写入 / 脱敏只读查询 |

---

## 系统配置与前端产品硬边界（跨层补充契约）

1. **配置优先级唯一真值链**：`PersistedConfig (Web/DB) > Environment Variables > Code Defaults`（依据：`CLAUDE.md:276-280`）。
2. **前端 Conversation-First 与低噪视觉契约**：
   - 默认入口直接进入默认 `Dot` 的真实 `Session` 对话画布，禁止打开页面自动新建空 `Session`、禁止重连自动提交输入、禁止首页做成 Dashboard（依据：`DESIGN.md:171-205`）。
   - 桌面端默认仅两视觉平面（左侧 Dot/对话栏 + 中间对话画布），Approval / Goal / Context / Tool Trace 为按需次级表面；移动端活跃会话禁常驻底栏，次级操作用 Bottom Sheet（依据：`DESIGN.md:121-168,682-720`）。
   - 前端一级导航严禁暴露 `Workspace`、`Runtime`、`JID`、`Harness`、`Checkpoint`、`Lease` 等基础设施词（依据：`DESIGN.md:599,632-640,784-787`）。
