# YiDot 统一术语表（Project Glossary）

> **定位**：YiDot 全仓（文档、数据库 Schema、HTTP/WebSocket API、协议包、代码标识符、UI 文案）的**唯一术语真相源**。  
> **规则**：同一概念全仓只允许一个规范名词（Canonical Term）；严禁引入历史兼容别名、跨层同义词漂移或第三方/上游品牌残留。  
> **依据**：基于 `d:\Yi\Desktop\OpenDot`（以下路径均相对 OpenDot 仓库根）的只读审计提炼，零实现代码拷贝。

---

## LOD-0：术语治理总则

1. **一概念一名词（Bijection Rule）**：每个核心领域对象仅对应唯一名词、唯一主键前缀与唯一状态 Owner 层（详见 [`ARCH-CONTRACT.md`](./ARCH-CONTRACT.md)）。
2. **产品展示名与内部稳定键解耦**：用户可见名称使用对象自身的 `displayName` 字段；系统逻辑只判断稳定布尔/枚举字段（如 `isDefault`、`isHome`、`role`），禁止依赖展示字符串（如 `"Chief"`、`"Miniclaw"`）。依据：`DESIGN.md:87-113`。
3. **零上游品牌泄漏**：YiDot 全仓代码、表名、环境变量、Cookie、MCP 命名空间与存储键一律使用 `yidot` / `YIDOT_*` 命名空间，禁止沿用 `happyclaw`、`miniclaw`、`claude_*`（指代平台通用配置时）或 `registered_groups` 等历史命名。依据：`docs/miniclaw-migration-cleanup.md:7-18`、`docs/opendot-brand-compatibility.md:12-24`。
4. **类型与协议同源**：API 契约、事件模型与数据库实体共享同一术语词表，由单一共享契约包统一导出。

---

## LOD-1：全仓规范术语词表

### 1. 身份、空间与渠道域

| YiDot 规范术语 | 主键 / 标识格式 | 精确定义 | 唯一状态 Owner 层 | 禁用同义词 | OpenDot 命名漂移依据 |
| --- | --- | --- | --- | --- | --- |
| **User** | `user_id` (UUID) | 平台认证主体，拥有角色（`admin` \| `member`）、状态（`active` \| `disabled` \| `deleted`）与显式权限集。 | L6 安全与控制面 | `Account`（混用渠道账号时）、`Owner`（作为类型名） | `src/types.ts`、`src/db.ts:950`、`src/owner-gate.ts:23-29` |
| **Dot** | `dot_id` (UUID) | 产品一级 AI 身份实体，承载 `displayName`、头像、四段 Prompt（`identity` / `soul` / `workflow` / `tools`）、能力策略（`DotPolicy`）与不可变版本哈希。默认协调 Dot 由 `isDefault: true` 标识。 | L2 能力解析层 | `Bot`、`Agent`、`AgentProfile`、`Chief`（硬编码名） | `DESIGN.md:60-113`、`CLAUDE.md:29-42`、`src/db.ts:1073`、`src/bot-groups/store.ts` |
| **Workspace** | `workspace_id` (UUID) | 单用户独占的文件系统目录、执行隔离模式（`ExecutionMode`）、环境变量与长期记忆边界。每个 User 有且仅有一个不可删除、永久绑定默认 Dot 的 Home Workspace（`isHome: true`）。 | L1 编排层（元数据） / L6 安全层（ACL） | `Group`、`RegisteredGroup`、`Folder`（作主键）、`JID`（作主键） | `CLAUDE.md:30-44`、`docs/agent-first-architecture-plan.md:19,97-115`、`src/db.ts:825,890` |
| **Room** | `room_id` (UUID) | 显式多成员协作聊天空间（人类成员 + 多个 Dot），拥有独立有序消息时间线；成员资格不授予任何 Workspace、工具或私密记忆权限。 | L1 编排层 / L6 安全层 | `BotGroup`、`Group`、`GroupChat`、`Team` | `docs/API.md:704-729`、`src/bot-groups/schema.ts:5`、`docs/personal-agent/security.md:149-170` |
| **ChannelAccount** | `channel_account_id` (UUID) | 绑定到单一 `user_id` 的外部消息平台机器人凭据与连接实例（凭据加密存储）。 | L1 编排层 / L6 凭据边界 | `UserIMConfig`、`BotAccount`、`Connector` | `CLAUDE.md:165-170`、`src/db.ts:834`、`src/routes/config.ts:2711-4302` |
| **ChannelBinding** | `binding_id` (UUID) | 外部渠道会话（群聊/私聊/原生话题）与 YiDot `Workspace` 或 `Session` 之间的唯一路由绑定，携带独立的 `activationMode`、`audienceMode`、`routingMode` 与 `ownerExternalId`。 | L1 编排层 | `ChannelMount`、`AgentChannelMount`、`ImBinding`、`ImContextBinding`、`target_main_jid` | `CLAUDE.md:203-205`、`src/db.ts:859,874,920`、`src/channel-mount-service.ts:121-139` |

### 2. 对话、执行与长任务域

| YiDot 规范术语 | 主键 / 标识格式 | 精确定义 | 唯一状态 Owner 层 | 禁用同义词 | OpenDot 命名漂移依据 |
| --- | --- | --- | --- | --- | --- |
| **Session** | `session_id` (UUID) | `Workspace` 内的单个独立对话上下文与执行队列单元；同一 Workspace 内多个 Session 共享文件目录但隔离对话历史与运行时状态。创建时永久绑定 `EngineKind`。 | L1 编排层 / L4 Runtime 接缝 | `Agent`（`agents` 表）、`SubAgent`、`RuntimeSession`、`ProductSession`、`Conversation`、`NativeRoot` | `CLAUDE.md:31-44`、`src/db.ts:819,905,1045`、`src/personal-agent/product-runtime-store.ts:110` |
| **Input** | `input_id` (UUID) + `request_id` | 进入 `Session` 的单条幂等用户输入或触发负载，强制绑定 `(session_id, request_id, payload_digest)`，原始负载不可变。 | L5 Durable 运行时 / L1 入口层 | `Submission`（混作产品层对象）、`FollowUp`（作独立模型）、`QueuedMessage` | `src/personal-agent/product-runtime-store.ts:86-98`、`src/personal-agent/durable-input-ledger.ts:11-20` |
| **Turn** | `turn_id` (UUID) | 一次逻辑交互轮次（消费一个或多个连续 `Input` 直到产出终态可见回复或明确中止/失败），拥有独立的渠道上下文快照（`ChannelTurnContext`）与输出归约状态。 | L1 编排层 | `Query`、`Batch`、`Round`、`MessageTurn` | `src/channel-reliability-store.ts:105-126`、`src/turn-output-coordinator.ts:58-67`、`src/group-queue.ts:173-176` |
| **Run** | `run_id` (UUID) | 对一次 `Turn`、`Schedule` 触发或 `Goal` 步骤的**单次具体执行尝试**；失败重试或恢复会产生新的 Run 或新的 `attempt` 计数，原始 `Run` 绑定不可变执行快照。 | L1 编排层 / L5 Durable 运行时 | `TaskRun`、`Occurrence`、`Execution`、`Job` | `src/db.ts:766`、`src/task-scheduler.ts:44-50`、`apps/cloud-agent/src/execution-grants.ts:22` |
| **Schedule** | `schedule_id` (UUID) | 周期性（`cron` / `interval`）或一次性（`once`）定时触发定义，支持 `session`（注入目标 Session）或 `isolated`（隔离 Run）上下文模式。 | L1 编排层 | `ScheduledTask`、`Task`、`Routine`、`CronJob` | `src/db.ts:727`、`src/routes/tasks.ts`、`src/routes/routines.ts` |
| **Goal** | `goal_id` (UUID) | 跨越多次 `Run` 的长周期目标状态机，持有显式验收条件、冻结执行上下文、`maxRuns` 硬预算、证据引用与审批/暂停栅栏。 | L5 Durable 运行时 | `PersonalGoal`、`Objective`、`GoalTeam` | `src/personal-agent/goal-store.ts:141-180`、`docs/API.md:88-105` |
| **Handoff** | `handoff_id` (UUID) | 经显式授权创建的跨 Session 持久化任务委派（例如 Room 中定向委派给某 Dot），拥有独立受限 `Grant` 与不可变来源标记（`origin`）。 | L5 Durable 运行时 | `Delegation`、`CollaborationChild`、`Spawn` | `src/bot-groups/handoff-schema.ts:22-76`、`src/personal-agent/collaboration/schema.ts:71` |
| **Subtask** | `subtask_id` (UUID) | 单次 `Run` 内部由 Runtime 派生的短生命周期子任务（不跨 Session 独立存在，对 `Workspace` Memory 只读，无 `OwnerProfile` 访问权）。 | L4 Runtime 接缝 | `SubAgent`、`TaskAgent`、`SpawnAgent` | `docs/ACL-MATRIX.md:169,187`、`container/agent-runner/src/runtime/pi/pi-subagents.ts` |

### 3. 能力、上下文与运行时域

| YiDot 规范术语 | 主键 / 标识格式 | 精确定义 | 唯一状态 Owner 层 | 禁用同义词 | OpenDot 命名漂移依据 |
| --- | --- | --- | --- | --- | --- |
| **Skill** | `skill_id` (`string`, 命名规范) | 可声明、可递归哈希校验的指令/脚本能力包，按严格优先级层解析并产出确定性 `SkillManifest`。 | L2 能力解析层 | `PluginSkill`（作为独立模型）、`SlashCommand`（混用） | `src/effective-skill-resolver.ts:7-56`、`CLAUDE.md:141-161` |
| **McpServer** | `mcp_server_id` (UUID) | 受控声明的外部 MCP 服务端定义（`stdio` \| `streamable-http`），工具必须显式白名单选择，配置与密钥分离存储。 | L2 能力解析层 / L6 安全层 | `ExternalMcp`、`ManagedMcp`、`PluginMcp` | `src/mcp-contract.ts`、`src/mcp-client.ts:53-115`、`docs/mcp-integration.md:30-48` |
| **Tool** | `tool_name` (`namespace.name`) | 暴露给模型的单个可执行能力契约（含严格 JSON Schema 输入定义、风险级别与审批要求）。 | L2 能力解析层 / L4 Runtime 接缝 | `McpTool`（与内置工具割裂命名 `mcp__miniclaw__*`） | `container/agent-runner/src/runtime/pi/pi-tools.ts:64-72`、`docs/runtime-migration.md:76-77` |
| **PromptPlan** | `plan_hash` (SHA-256) | 按固定契约顺序组装的结构化系统提示词块清单（含 `id`/`version`/`scope`/`owner`/`required`/`hash`/`bytes`/`estimatedTokens`）。 | L3 Prompt/Context 预算层 | `SystemPrompt`（非结构化字符串）、`MiniclawPromptPlan` | `container/agent-runner/src/prompt-plan.ts:10-35` |
| **ContextBudget** | `ContextBudgetAssessment` | 基于目标模型真实上下文窗口计算的静态启动上下文预算评估结果（`ok` \| `warning` \| `hard_exceeded` \| `unavailable`）。 | L3 Prompt/Context 预算层 | `AutoCompactWindow`、`TokenLimit` | `container/agent-runner/src/context-budget.ts:15-93` |
| **EngineKind** | `'coding' \| 'durable'` | `Session` 创建时永久绑定的底层执行引擎语义：`coding`（短交互/隔离工具编码执行器）或 `durable`（Checkpoint 持久状态机执行器）。 | L4 Runtime 接缝 | `RuntimeKind`、`RuntimeRouter`、`Placement` | OpenDot 存在三套重叠枚举：`container/agent-runner/src/runtime/types.ts:9`（`claude\|pi`）、`src/personal-agent/product-runtime-store.ts:51`（`pi-coding-agent\|pi-durable`）、`docs/personal-agent/session-ownership.md:14`（`local-pi\|node-durable\|cloudflare-durable`） |
| **ExecutionMode** | `'container' \| 'host'` | `Workspace` 的物理执行隔离边界：`container`（非 root Docker 容器 + allowlist 挂载）或 `host`（仅限当前有效 `admin` 的宿主机进程）。 | L4 Runtime 接缝 / L6 安全层 | `RunnerRuntime`、`SandboxMode` | `src/types.ts:37`、`CLAUDE.md:115-119`、`src/host-execution-policy.ts:18-26` |
| **RuntimeAdapter** | 接口契约 | 屏蔽底层模型/Agent SDK 差异的统一抽象接口，负责创建/恢复 `RuntimeSession` 并将原生事件归一化为 `RuntimeEvent`。 | L4 Runtime 接缝 | `Runner`、`AgentRunner`、`Harness`（在接缝之上暴露） | `container/agent-runner/src/runtime/types.ts:154-170`、`src/personal-agent/durable-runtime.ts:137` |
| **StreamEvent** | 联合类型契约 | 跨越 Runtime、主服务、Web/客户端的唯一结构化实时流事件协议（含 `scope` 与 `displayLevel`）。 | L4 Runtime 接缝 | `RawSdkEvent`（泄漏到上层）、`DurableProgress`（割裂协议） | `shared/stream-event.ts:12-39`、`docs/API.md:80,637-652` |

### 4. 安全、审批、持久化与可观测域

| YiDot 规范术语 | 主键 / 标识格式 | 精确定义 | 唯一状态 Owner 层 | 禁用同义词 | OpenDot 命名漂移依据 |
| --- | --- | --- | --- | --- | --- |
| **Grant** | `grant_id` (UUID) | 具备明确主体、目标资源范围、工具白名单、调用上限与过期时间的可撤销长期/会话级能力授权（不等于单次副作用批准）。 | L6 控制面/安全层 | `Allowance`、`Scope`、`Permission`（混用角色权限） | `src/bot-groups/handoff-schema.ts:5`、`src/personal-agent/device-store.ts:149,158`、`src/personal-agent/mcp-approval-store.ts:98` |
| **Approval** | `approval_id` (UUID) | 针对单次高风险副作用调用的人类显式裁决记录，通过 `parametersDigest` 与精确操作意图不可变绑定（`pending -> approved -> dispatching -> completed \| uncertain` 或终态 `denied \| cancelled`）。 | L6 控制面/安全层 | `Consent`、`Intent`（作审批同义词）、`Confirmation` | `src/personal-agent/approval-store.ts:37-61`、`src/personal-agent/mcp-approval-store.ts:43-114`、`src/smart-home/store.ts:93` |
| **Lease** | `lease_token` (UUID/单调整数) | 分布式/跨进程防脑裂的限时或 OS 锁独占执行权证明（含 `owner`、`token`、`expiresAt` 或 SQLite `BEGIN IMMEDIATE` 锁）。 | L5 Durable 运行时 / L1 编排层 | `Claim`、`Lock`、`Ownership` | `src/personal-agent/durable-ownership.ts:28-110`、`src/channel-turn-runtime.ts:64-91`、`src/task-scheduler.ts:81-82` |
| **Fence** | `fence_epoch` (单调整数) | 单调递增的逻辑代际屏障，用于阻断旧 Run、已撤销权限、已停机 Runner 或历史 Stop/Control 请求对后续状态的延迟写入。 | L6 安全层 / L5 Durable 运行时 | `Generation`、`Epoch`、`CancelGeneration`、`Revision`（混作数据版本时） | `src/group-queue.ts:160-161`、`src/personal-agent/mcp-approval-store.ts:71-74`、`src/personal-agent/host-observability.ts` |
| **Receipt** | `receipt_id` (UUID) + `idempotency_key` | 不可变的业务受理或外部副作用执行存证；当网络/进程崩溃发生在派发标记之后、确认之前时进入 `uncertain` 终态等待人工或幂等对账。 | L7 持久化层 / L6 安全层 | `OutboxRow`、`Ack`、`DeliveryRecord` | `src/channel-reliability-store.ts:53-63`、`src/personal-agent/mcp-approval-store.ts:92-97`、`docs/personal-agent/security.md:58-60` |
| **Checkpoint** | 引擎原生存储记录 | Durable 执行引擎持久化在每 Session 独立存储中的任务进度、工具备忘（Memo）与收件箱提交状态；仅归属 Durable 引擎内部，不由产品层直接改写。 | L5 Durable 运行时 | `Snapshot`、`State` | `docs/personal-agent/durable-runtime.md:38,58`、`apps/cloud-agent/src/input-checkpoints.ts` |
| **Memory** | `memory_id` (UUID) | 归属单一 `Workspace`、跨 `Session` 复用的结构化长期知识条目（`fact` \| `decision` \| `lesson` \| `open_loop`），带 `revision` CAS、来源溯源（`provenance`）与墓碑遗忘。 | L3 Prompt/Context 预算层 / L7 持久化层 | `WorkspaceMemory`（冗余前缀）、`PersonalMemory`（跨区复制）、`MemoryFile` | `docs/workspace-memory-v2.md:8-16,59-64`、`src/memory-store.ts:496-625`、`src/personal-agent/personal-memory-store.ts:99` |
| **OwnerProfile** | 保留键 `yidot.owner.preferred_address` | 仅限用户 `Home Workspace` + 默认 `Dot` + 经验证真实 owner 交互轮次可读写的称呼与首次唤醒状态；不进入通用 Memory 检索与列表。 | L3 Prompt/Context 预算层 / L6 安全层 | `MiniclawOwnerProfile`、`UserProfile`（与账户资料混用） | `docs/workspace-memory-v2.md:32-53`、`src/owner-profile-store.ts:195` |
| **RunContextSnapshot** | `snapshot_id` | 单次 `Run` 启动后捕获的脱敏可观测快照（PromptPlan 哈希、Skill/MCP 清单哈希、实际模型 ContextUsage 与预算状态），不含原始 Prompt、密钥或宿主机路径。 | L3 Prompt/Context 预算层 / L7 可观测层 | `ClaudeContextAudit`、`EffectiveContext` | `src/run-context-snapshot.ts:7-61`、`shared/stream-event.ts:86-120` |
| **AuditEvent** | `audit_id` (UUID) | 安全与治理域的只追加不可变审计事件（认证、权限变更、审批裁决、资源挂载/撤销、配置变更），仅记录身份、目标 ID 与摘要哈希，不落明文密钥或私有正文。 | L7 持久化与可观测层 | `AuditLog`、`SecurityEvent`、`DeviceAudit` | `src/db.ts:998`、`src/memory-store.ts:625`、`src/personal-agent/device-store.ts:180` |
| **Trace** | `trace_id` / `span_id` | 遵循 OpenTelemetry 语义的只读遥测链路，仅允许固定白名单元数据（哈希 ID、延迟、状态码、尝试次数），严格 fail-open，绝不参与业务权威判定。 | L7 持久化与可观测层 | `Observation`、`LangfuseTrace` | `src/personal-agent/host-observability.ts:22-57`、`docs/langfuse-node-observability.md:47-66` |

---

## LOD-2：高危概念消歧与 CI 静态防漂移门禁

### 1. 易混淆概念硬边界

| 对比组 | YiDot 硬区分规则 |
| --- | --- |
| **Dot vs Session vs Subtask** | `Dot` 是跨 Workspace 可复用的身份与能力策略模板；`Session` 是某 Workspace 内持久化对话实例；`Subtask` 是单次 `Run` 内部的临时子执行，不得跨 Run 持久化或写 `Memory`。 |
| **Workspace vs Room vs ChannelBinding** | `Workspace` 是单 owner 私有文件与隔离边界；`Room` 是多成员共享消息时间线（无文件/工具继承）；`ChannelBinding` 是外部 IM 到 Workspace/Session 的路由映射。三者严禁共用同一张表（消灭 OpenDot `registered_groups` 一表三用问题）。 |
| **Input vs Turn vs Run** | 一次用户发送产生 1 条不可变 `Input`；1 个 `Turn` 可合并消费 1..N 条连续 `Input`；1 个 `Turn`（或 1 次 `Schedule` 触发）在重试/恢复时可产生 1..N 次 `Run`。 |
| **Grant vs Approval vs Policy** | `Policy`（如 `DotPolicy`）是静态能力偏好声明，**不授予运行时权限**；`Grant` 是经 owner 确认的边界化能力授权（谁、在哪、哪些工具、多少次、何时过期）；`Approval` 是对某一次具体调用精确参数摘要（`parametersDigest`）的一次性放行裁决。 |
| **EngineKind vs ExecutionMode** | `EngineKind`（`coding` \| `durable`）决定对话/状态机语义；`ExecutionMode`（`container` \| `host`）决定 OS 进程/文件系统隔离边界。二者正交，禁止混入同一字段。 |
| **Receipt vs Checkpoint vs AuditEvent** | `Checkpoint` 属于 Durable 引擎私有恢复点；`Receipt` 是主服务用于幂等防重与 `uncertain` 对账的业务存证；`AuditEvent` 是面向运维/合规的只追加安全日志。 |
| **Memory vs OwnerProfile vs Transcript** | `Transcript` 是原始对话消息历史；`Memory` 是 Workspace 内显式提炼的结构化知识（遗忘不删 Transcript）；`OwnerProfile` 是 Home 默认 Dot 的保留称呼元数据（不混入通用 Memory）。 |

### 2. YiDot 仓库级术语防漂移门禁（CI 建议规则）

在 YiDot 进入编码阶段时，以下标识符应配置为静态扫描禁用词（仅允许出现在 `docs/` 历史对照章节中）：

- 历史品牌与上游泄漏：`happyclaw`、`miniclaw`、`MINICLAW_`、`mcp__miniclaw__`、`__MINICLAW_`、`kaboo`
- 历史兼容表与路由名：`registered_groups`、`target_main_jid`、`target_agent_id`、`user_im`、`/api/groups/:jid/agents`、`/api/config/claude`
- 硬编码展示名判定：`=== 'Chief'`、`? 'Chief' :`
- 非规范聚合命名：在主数据库层禁止将“会话”命名为 `agents` / `sub_agents`，禁止将“工作区”命名为 `groups`。
