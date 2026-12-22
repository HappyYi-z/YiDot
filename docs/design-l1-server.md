# DESIGN-L1：`packages/server` 入口编排、队列、定时调度与渠道接缝架构设计

- **状态**：`Proposed`（纯架构设计，待用户确认后进入业务实现）
- **关联契约**：[`ARCH-CONTRACT.md`](./ARCH-CONTRACT.md)（`INV-L1-01..07`）· [`GLOSSARY.md`](./GLOSSARY.md) · [`ADR-0001-scope.md`](./ADR-0001-scope.md)（D5/D7/D9）· [`design-l6-security.md`](./design-l6-security.md) · [`design-l4-runner-coding.md`](./design-l4-runner-coding.md) · [`AGENTS.md`](../AGENTS.md)
- **硬边界**（[check-boundaries.mjs](file:///d:/Yi/Desktop/YiDot/scripts/check-boundaries.mjs#L10) 强制）：
  - `packages/server` 仅允许依赖 `@yidot/protocol`、`@yidot/core`、`@yidot/runtime-durable`、`hono`、`@hono/node-server`、`ws`、`cron-parser`、`zod`；
  - 严禁源码直导 `@yidot/runner-coding`（仅经由 `@yidot/protocol` 帧协议跨进程通信）；
  - 严禁任何具体 IM 厂商专有分支、严禁 `execSync`/`spawnSync`/`execFileSync`、严禁模块级 `bind*Database` 全局单例；
  - 预算红线：`packages/server <= 7,000` 行（本设计预估 `~4,060` 行），单文件 `<= 400` 行目标 / `<= 600` 行硬上限；单条消息主链路 `<= 8` 文件 / `<= 5` 线性层。

---

## LOD-0：核心裁决总览

| 维度 | 选定结论 |
| --- | --- |
| **问题本质（`/reframe` 校准）** | 非传统无状态 REST CRUD 网关，而是**单机事件驱动编排控制面 + 键控串行执行通道 + Transactional Outbox 调度核（Single-Host Control-Plane Orchestrator with Keyed Serial Lanes, Lease Scheduler & Outbox Relay）**。 |
| **选定形态** | **形态 B：单一显式组合根 `AppContext` + 7 个深度编排单主模块 + 薄 Hono/WS 规范路由族**（17 文件，预估 `~4,060` 行，彻底消灭 OpenDot 20,800 行 `index.ts`、3,341 行 `group-queue.ts` 与 3,750 行 `task-scheduler.ts` 上帝文件）。 |
| **删除检验结果** | 砍除一切具体 IM 厂商胶水与流式卡片状态机、砍除 `Controller`/`Service`/`Manager` 三层重复转发、砍除全部历史兼容别名路由（`/api/groups/*`、`/api/config/claude`）、砍除 `host` 模式全局并发池。 |
| **主链路复杂度验收** | 一条消息从入站到回复严格收敛为 **`5` 线性层 / `7` 文件**：`routes-workspaces-messages.ts -> turn-orchestrator.ts -> core(capabilities+prompt) -> coding-launcher / DurableSessionManager -> turn-output.ts + gateway.ts`。 |

---

## 一、`/reframe` 概念校准与专家术语表

### 1. 问题形态消歧（避免按错误品类建模）

| 候选问题形态 | 核心标志词 | 可观测判别信号 | 是否匹配 YiDot L1 |
| --- | --- | --- | --- |
| 无状态 HTTP Controller 集合 | **Stateless REST CRUD** | 每个 POST 路由直接拉起模型或子进程、无队列串行、无双游标、无优雅停机编排 | **否**：并发消息将交错破坏同一 `Session` 对话上下文，修改 `DotPolicy` 会与在途 Run 竞态，崩溃必丢消息 |
| 分布式微服务任务总线 | **External MQ / Temporal / Redis** | 引入外部 Broker 集群、多节点 Leader Election 与分布式事务编排 | **否**：违背 YiDot 单宿主自托管 `node:sqlite` 极简部署目标与 `< 500 ms` 冷启动指标 |
| **单机控制面编排核 + 串行通道 + Outbox 调度器** | **Control-Plane Orchestrator + Keyed Serial Lanes + Transactional Outbox** | 内存 `SessionQueue` 管理瞬时串行、仅 Container 并发池与暖进程；SQLite 承担 `MessageCursor`、`schedule_runs` Lease 与 `channel_deliveries` Outbox 崩溃恢复；单组合根 `AppContext` 执行 5 阶段逆序停机 | **是（选定）**：完整满足 `INV-L1-01..07` 与 `ADR-0001` D5/D9 |

### 2. 8 个核心专家术语（按架构影响力排序）

| 排名 | 专家术语 | 单句精准含义 | 映射 YiDot L1 部件 | 经核验权威出处 | 解锁的工程指令 |
| --- | --- | --- | --- | --- | --- |
| 1 | **Keyed Serial Execution Lane + Quiesce Barrier**（键控串行通道与静默停稳栅栏） | 按 `(workspaceId, sessionId, scope)` 串行化任务；变更策略/模式前先停稳并暂停该通道，提交失败自动解栅栏。 | `SessionQueue`（`INV-L1-01`） | Actor Mailbox 串行模型；OpenDot `agent-profile-runtime.ts:104-120` | 要求 `quiesce(key)` 返回 RAII 释放令牌并在 `finally` 保证异常恢复 |
| 2 | **Selective Resource Semaphore**（差异化物理资源信号量） | 仅对强占宿主机内核资源的 `ExecutionMode === 'container'` 施加 `maxConcurrentContainers` 上限，`host` 模式不受其阻塞。 | `SessionQueue` 并发池（`INV-L1-06`） | 物理资源隔离原则；OpenDot `CLAUDE.md:117-130` | 要求 `host` 通道直接跳过容器信号量获取 |
| 3 | **Lexicographical Dual-Cursor Watermark**（复合字典序双游标水位） | 以 `(timestamp, messageId)` 复合全序推进 `nextPullCursor` 与 `committedCursor`，彻底消除同毫秒乱序与崩溃跳消息。 | `MessageCursor` + `sessions.*_cursor_json`（`INV-L1-02`） | 顺序日志位点提交（Commit Offset） | 要求仅在更早消息全部落盘确认后按 `lex-max` 推进 `committedCursor` |
| 4 | **Pure Functional Stream Reducer**（无 I/O 纯函数流归约器） | 将模型流事件到旁白剥离、终态回复、`proactive` 熔断与混合批次隔离的判断收敛为纯函数状态机。 | `reduceTurnOutput` / `finalizeTurnOutput`（`INV-L1-04`/`05`） | Elm / Redux 纯归约器模式 | 要求归约函数零 DB、零网络、零渠道分支，可直接用 `fast-check` 穷举 |
| 5 | **Transactional Outbox & Idempotent Relay**（事务性发件箱与幂等中继） | 业务回复与 `channel_deliveries` 同事务落盘；外发前先落标 `sending`，越线故障入 `uncertain` 绝不重复外发。 | `ChannelRouter` + `channel_deliveries` | Chris Richardson, *Microservices Patterns*（Transactional Outbox） | 要求外部字节离境前原子写 `status = 'sending'`，超时/崩后入 `uncertain` |
| 6 | **Decoupled Execution vs Notification State**（任务执行态与通知态解耦） | `schedule_runs` 独立维护 `status` 与 `notification_status`，通知失败只重试通知而绝不重跑任务体。 | `Scheduler`（`INV-L1-07`） | 幂等作业调度实践 | 要求通知重试泵只查 `status = 'completed' AND notification_status IN ('pending','failed')` |
| 7 | **Generation-Fenced Teardown**（代际栅栏进程回收） | 每次启动 Coding 进程递增 `runnerGeneration`，超时强杀后的旧进程延迟退出回调无法误清后续新 Run 状态。 | `SessionQueue` + `CodingProcessLauncher` | 代际编号并发控制（Generation Counter） | 要求所有 `onExit`/`finally` 清理前必验 `lane.generation === myGeneration` |
| 8 | **Phased Reverse-Order Graceful Shutdown**（分层逆序优雅停机） | 按“停入站 -> 排调度 -> 停活跃 Runtime -> 刷遥测(<=3s) -> 清密钥关库”逆序释放资源，杜绝孤儿容器与 WAL 损坏。 | `AppContext.shutdown()` | 十二要素进程治理；OpenDot `index.ts:20759-20800` | 要求单次幂等停机承诺（重复 `SIGTERM` 复用同一 Promise） |

### 3. 邻域借鉴与类比失效边界

| 邻域系统 | 可直接迁移的原语 | 类比失效处（不可照搬的边界） | 回归 YiDot 规范名词（[`GLOSSARY.md`](./GLOSSARY.md)） |
| --- | --- | --- | --- |
| **Actor 模型**（Erlang / Akka） | 每键单活串行邮箱、监督重启退避、消息驱动隔离 | 不在单进程内引入复杂分布式 Actor 集群与远程邮箱协议；内存队列仅管瞬时排程，持久化与崩溃恢复全交 SQLite 与 L5 Durable | `Session`、`Turn`、`Run` |
| **Cron / 作业调度系统**（Kubernetes CronJob / Quartz） | `idempotency_key` 防重复物化、Lease 续期、重启后跳过历史积压（`missed`）防补跑风暴 | CronJob 无区分 `once` 与周期任务的个人助手语义；YiDot 对过期 `cron`/`interval` 记 `missed` 推进未来，对过期 `once` 执行一次补跑 | `Schedule`、`Goal`、`Run` |
| **Hexagonal Architecture（端口与适配器）** | 外部 IM 生态被压成单一 5 方法 `ChannelAdapter` 窄端口，核心编排零厂商概念 | 不为数据库或内部域滥建无意义抽象 Port（已在 L6/L7 Deletion Test 中砍除所有 Repo 接口） | `ChannelAccount`、`ChannelBinding` |

### 4. 原需求未明示但必须前置治理的隐式盲区
1. **双引擎共享单一模型计量出口**：L5 Durable 直接注入 `MeteredModelTransport`（已实现于 `packages/runtime-durable/src/metered-transport.ts`），而 L4 Coding 通过 `HostModelProxy` 转发至同一 `MeteredModelTransport` 实例。这样 Coding 与 Durable 共享同一 `60s` 硬超时、`maxRetries: 0`、同一 Provider 主备降级、同一 L6 活体权限复验与同一 L7 `UsageStore` + `OtlpTraceExporter`！
2. **Hono HTTP 与 Node `ws` 同端口挂载**：`@hono/node-server` 返回标准 Node `http.Server`，`ws.WebSocketServer({ noServer: true })` 在 `server.on('upgrade', ...)` 阶段先调用 L6 `SecurityKernel.verifyWebSocketUpgrade({ originHeader, cookieHeader, allowedOrigins })` 验证 CSWSH Origin 白名单与认证会话，失败直接写 `HTTP/1.1 403/401` 并销毁 Socket，成功才 `wss.handleUpgrade(...)`。
3. **WS 实时流与 HTTP 快照同序对账**：客户端在 WS 重连期间可能错过 `StreamEvent`。服务端向 WS 推送的每个事件附带 `(sessionId, turnId, seq)`，同时提供 `GET /api/sessions/:id/snapshot` 返回当前活跃 `Turn` 的已落盘消息、排队列表、待决 `Approval` 与最新 `RunContextSnapshot`，让前端 `WsReconciler` 可确定性完成 Snapshot-Then-Delta 合并。
4. **Workspace 首次创建与 Home Workspace 自举**：首个注册/引导用户初始化时，在单事务内原子创建默认 `Dot`（`is_default = 1`，展示名可配置且永不硬编码 `"Chief"`）与 Home `Workspace`（`is_home = 1`, `onboarding_state = 'pending'`），但**不**自动创建空 `Session`（遵循 `DESIGN.md:178`）。

### 5. 用校准后术语重写 L1 Server 子系统定义
> YiDot L1（`packages/server`）是单宿主自托管的**控制面组合根与事件驱动编排核**：它通过唯一的 `createAppContext()` 显式按 DAG 顺序（`L7 -> L6 -> L2 -> L3 -> L5 -> L1`）组装所有子系统，由 `SessionQueue`（键控串行通道、仅 Container 并发池、`quiesce` 停稳栅栏与 `runnerGeneration` 防错清）、`CodingProcessLauncher` + `HostModelProxy`（凭证驱动的非 root 容器/宿主启动与统一模型代理）、纯函数 `TurnOutputCoordinator`（旁白剥离、`proactive` 熔断、混合批次 IM 隔离）、`TurnOrchestrator`（按不可变 `engine_kind` 分流 Coding/Durable 并维护复合双游标）、`Scheduler`（周期 `missed` / `once` 补跑、通知解耦与 `Goal` Lease 签发）、`ChannelRouter`（一次锁定归属 + Outbox 中继 + 5 方法 `ChannelAdapter` Seam）、`RoomService` 与规范 Hono/WS 网关，完整强制 `INV-L1-01..07` 与 5 阶段逆序优雅停机。

---

## 二、两套不同形态的设计方案对比与 Deep Modules 分析

### 方案对比总表

| 维度 | 形态 A：巨石启动脚本 + 全局单例总线 + 三层 CRUD 包装（OpenDot 现状） | **形态 B（选定）：单一组合根 `AppContext` + 7 个深度编排单主模块 + 薄规范路由** |
| --- | --- | --- |
| **依赖组装与可测性** | 20,800 行 `index.ts` 与全局 `let db` / `WebContext` 单例交织，集成测试只能全局串行并大量 `vi.mock` | `createAppContext(config)` 唯一显式 DI 组合根；单进程内可并行启动多个完全隔离的 `:memory:` 服务端实例 |
| **Coding 进程与模型代理** | 3,300 行 `container-runner.ts` 混杂 Docker CLI、磁盘 IPC、模型回退与飞书凭据 | 拆分为 `CodingProcessLauncher`（`~340` 行，强制收 L6 `VerifiedMountPlan`/`HostExecutionWitness`）+ `HostModelProxy`（`~210` 行，直连 `MeteredModelTransport`） |
| **Turn 输出归约** | 可变类混杂卡片流回调、DB 写入与厂商判断（591 行） | 无 I/O 纯函数 `reduceTurnOutput` / `finalizeTurnOutput`（`~230` 行），零厂商逻辑 |
| **外部 IM 与路由清晰度** | 路由含大量 `/api/groups/*` 兼容别名，核心队列直接导入 `feishu-cli-runtime` | “一概念一路由”规范 REST/WS；核心仓零真实 IM SDK，仅通过 5 方法 `ChannelAdapter` + `MockChannelAdapter` |
| **Deep Modules 评估** | **浅壳套巨石**：入口薄包装下面是一坨跨职责互调的巨型文件 | **深度模块**：每个编排模块 200–350 行、拥有清晰窄接口与唯一内存/持久化状态域 |

### 形态 A 关键签名示例（对照用，不采纳）

```ts
// 形态 A：全局单例 + 渠道厂商泄漏进核心队列 + 路由转发三层套娃
import { getFeishuCliAccount } from './feishu-cli-runtime.js'; // 渠道耦合污染控制面！
export const globalQueue = new GroupQueue(); // 全局可变单例
export class WorkspaceController {
  constructor(private svc: WorkspaceService) {}
  get(id: string) { return this.svc.getById(id); } // 1:1 无增量转发
}
```

### 形态 B（选定）可变状态唯一 Owner 映射

| 可变状态 | 物理媒介 | 唯一写入 Owner（形态 B） | 其他层访问方式 |
| --- | --- | --- | --- |
| 全站组件依赖图与停机状态机 | `AppContext` 实例内存 | `AppContext` | 仅在启动时构造注入、停机时调用幂等 `shutdown()` |
| Coding 串行通道队列、Container 信号量、暖子进程句柄与 `runnerGeneration` | `SessionQueue` 私有内存 | `SessionQueue` | 仅调 `enqueue` / `quiesce` / `interrupt` / `invalidateWarm` / `stopAll` |
| 每 Run 一次性 `ephemeralToken -> (sessionId, runId, ownerUserId)` 注册表 | `HostModelProxy` 私有内存 | `HostModelProxy` | 仅调 `registerRun` / `revokeRun` / `close` |
| `workspaces`、`sessions`、`messages`、`sessions.*_cursor_json` | 主 SQLite | `TurnOrchestrator`（及 Workspace/Session 写方法，经 L6 ACL） | 其他模块只读或经编排入口触发 |
| `schedules` + `schedule_runs`（`status` / `notification_status` / `lease_token`） | 主 SQLite + `Scheduler` 定时泵 | `Scheduler` | 仅调 CRUD、`recoverOnBoot`、`tick`、`stop` |
| `channel_accounts` / `channel_bindings` / `channel_deliveries` / `sessions.channel_owner_address` | 主 SQLite + `ChannelRouter` Outbox 泵 | `ChannelRouter` | 外部适配器仅通过 5 方法 `ChannelAdapter` 交互 |
| `rooms` + `room_members` | 主 SQLite | `RoomService` | 通过 Hono 路由与 L5 `HandoffService` 定向委派 |
| 活跃 WebSocket 订阅连接池（`userId` / `sessionId` 扇出映射） | `Gateway` 私有内存 | `http/gateway.ts` | 仅调 `broadcastStreamEvent` / `broadcastSessionChanged` |

---

## 三、Deletion Test（逐层删除检验）

| 候选中间层 | 若删掉它，复杂度去向？ | 结论 |
| --- | --- | --- |
| 独立 `Controller -> Service -> Repository` 三层套娃 | 1:1 透传参数，删掉后 Hono 路由直接调领域模块 + L6 ACL，复杂度**直接消失** | **删除** |
| 所有历史兼容路由别名（`/api/groups/*`、`/api/config/claude`） | 遵循 `ADR-0001` D7“一概念一路由”，路由分歧与测试双倍维护成本**直接消失** | **删除** |
| 真实 IM 厂商胶水（Feishu/Telegram/WhatsApp/WeChat/Discord/Slack/QQ/DingTalk）与流式卡片状态机 | 留在外围可选适配器层，核心仓只保留 5 方法 `ChannelAdapter` + `MockChannelAdapter`，数万行厂商耦合**直接消失** | **删除** |
| `Host` 模式全局并发信号量 | 遵循 `INV-L1-06` 删掉，消除无意义的宿主机串行瓶颈 | **删除** |
| `SessionQueue` 内 `feishuCliAccountId` 身份耦合 | 彻底删除，恢复执行队列的渠道无关性 | **删除** |
| `TurnOrchestrator` | 删掉后 `coding` vs `durable` 不可变分流、双游标推进与 `RunContextSnapshot` 捕获将复制到 HTTP、WS、Channel、Scheduler 四个入口 | **保留（深度模块）** |
| `HostModelProxy` | 删掉后真实 Provider API Key 将被迫进入 Coding 容器/子进程，直接击穿 `INV-L4-03` | **保留（深度安全模块）** |

---

## 四、选定方案（形态 B）完整类型定义、规范路由表与模块布局

### 1. `packages/server/src/types.ts` 核心类型定义

```ts
import { z } from 'zod';
import type {
  ChannelAccountId,
  ChannelBindingId,
  ExecutionMode,
  InteractionMode,
  SessionId,
  StreamEvent,
  TurnId,
  UtcIsoTimestamp,
  WorkspaceId,
} from '@yidot/protocol';
import { SessionIdSchema, UtcIsoTimestampSchema, WorkspaceIdSchema } from '@yidot/protocol';

export const SessionQueueKeySchema = z.object({
  workspaceId: WorkspaceIdSchema,
  sessionId: SessionIdSchema,
  scope: z.enum(['session', 'isolated_run']),
});
export type SessionQueueKey = z.infer<typeof SessionQueueKeySchema>;
export const serializeQueueKey = (k: SessionQueueKey): string =>
  `${k.workspaceId}:${k.sessionId}:${k.scope}`;

export const MessageCursorSchema = z.object({
  timestamp: UtcIsoTimestampSchema,
  messageId: z.string().min(1).max(128),
});
export type MessageCursor = z.infer<typeof MessageCursorSchema>;

export function compareMessageCursor(a: MessageCursor, b: MessageCursor): -1 | 0 | 1 {
  if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1;
  if (a.messageId === b.messageId) return 0;
  return a.messageId < b.messageId ? -1 : 1;
}

/** 纯公共路由元数据：严禁包含 Access Token / 凭据 / 签名密钥（INV-L1-03） */
export interface ChannelTurnContext {
  readonly provider: string;
  readonly channelAccountId: ChannelAccountId;
  readonly bindingId: ChannelBindingId;
  readonly externalAddress: string;
  readonly messageId: string;
  readonly senderExternalId: string;
  readonly isGroupChat: boolean;
}

export interface NormalizedInboundMessage {
  readonly provider: string;
  readonly channelAccountId: ChannelAccountId;
  readonly externalAddress: string;
  readonly externalMessageId: string;
  readonly senderExternalId: string;
  readonly senderDisplayName: string;
  readonly isGroupChat: boolean;
  readonly mentionedBot: boolean;
  readonly text: string;
  readonly timestamp: UtcIsoTimestamp;
}

export interface OutboundChannelEnvelope {
  readonly deliveryId: string;
  readonly idempotencyKey: string;
  readonly channelAccountId: ChannelAccountId;
  readonly externalAddress: string;
  readonly text: string;
  readonly replyToMessageId?: string;
  readonly artifactPaths?: readonly string[];
}

/** 唯一外部渠道窄接缝（核心仓内置 0 个真实 IM SDK，仅内置 MockChannelAdapter） */
export interface ChannelAdapter {
  readonly provider: string;
  connect(onInbound: (event: NormalizedInboundMessage) => Promise<void>): Promise<void>;
  pauseInbound(): Promise<void>;
  disconnect(): Promise<void>;
  send(envelope: OutboundChannelEnvelope): Promise<{ readonly providerMessageId: string }>;
}

/** Turn 输出纯函数归约状态（INV-L1-04 / INV-L1-05） */
export interface TurnOutputState {
  readonly turnId: TurnId;
  readonly sessionId: SessionId;
  readonly interactionMode: InteractionMode;
  /** true 时严禁向外部 IM 静默广播（INV-L1-05） */
  readonly hasWebSourceInBatch: boolean;
  /** proactive 模式由框架强制熔断，0 表示不限制，绝不注入 Prompt（INV-L1-04） */
  readonly maxUtterances: number;
  readonly activeSegmentText: string;
  readonly activeSegmentHasTopLevelTool: boolean;
  readonly answerCandidate: string;
  readonly narrationSegments: readonly string[];
  readonly deliveredFingerprints: ReadonlySet<string>;
  readonly deliveredCount: number;
  readonly finalized: boolean;
}

export type TurnDeliveryEffect =
  | { readonly kind: 'deliver_web_stream'; readonly event: StreamEvent }
  | { readonly kind: 'deliver_final'; readonly target: 'web_only' | 'origin_channel'; readonly text: string }
  | { readonly kind: 'deliver_proactive_utterance'; readonly text: string }
  | { readonly kind: 'utterance_limit_refused'; readonly limit: number };

export interface SessionQueueOptions {
  /** 仅作用于 ExecutionMode === 'container'（INV-L1-06） */
  readonly maxConcurrentContainers: number;
  readonly maxRetries?: number; // 默认 5
  readonly baseRetryMs?: number; // 默认 5_000
  readonly teardownTimeoutMs?: number; // 默认 15_000
  readonly warmIdleMs?: number; // 默认 300_000
}

export interface QuiesceLease {
  readonly key: SessionQueueKey;
  release(): void; // 幂等释放，须在 finally 中调用
}

export interface ServerConfig {
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly allowedOrigins: readonly string[];
  readonly defaultEngineKind: 'coding' | 'durable'; // 仅作用于新建 Session（INV-L4-01）
  readonly maxConcurrentContainers: number;
  readonly dockerImage: string;
  readonly runnerCliPath: string;
  readonly mountAllowlistPath: string;
}
```

### 2. 规范 HTTP & WebSocket 路由表（一概念一路由，零旧别名）

| 分组 | 规范路径 | 安全与幂等约束 |
| --- | --- | --- |
| **Auth & Admin** | `POST /api/auth/{register,login,logout}` · `GET /api/auth/me` · `GET/POST /api/admin/{users,invites,providers,system-config}` · `POST /api/admin/users/:id/revoke-host` | Cookie + `SameSite=Lax`；Admin 写路由校验角色权限与 `withHostPrivilegeRevocation` |
| **Workspaces & Sessions** | `GET/POST /api/workspaces` · `GET/PATCH/DELETE /api/workspaces/:id` · `GET/POST /api/workspaces/:id/sessions` · `GET /api/sessions/:id/snapshot` · `POST /api/sessions/:id/messages` · `POST /api/sessions/:id/{abort,stop}` · `POST /api/sessions/:id/queue-control` | 全路径 L6 `authorizeResource`（跨 owner 统一 `404`）；Home 删/改 Dot `403`；发消息强制 `requestId` 幂等；降权/停用可走 `StopOnly` 调 `/stop` |
| **Memory & OwnerProfile** | `GET/POST /api/workspaces/:id/memory` · `GET /api/workspaces/:id/memory/search` · `PATCH/DELETE /api/workspaces/:id/memory/:memoryId` · `GET/PATCH /api/workspaces/:id/owner-profile` | `PATCH/DELETE` 必传 `expectedRevision`（冲突 `409 REVISION_CONFLICT`）；`OwnerProfile` 限 Home + 精确上下文 |
| **Capabilities & Approvals** | `GET/POST/PATCH /api/dots` · `GET /api/dots/:id/versions` · `GET/POST/PATCH/DELETE /api/mcp-servers` · `GET /api/workspaces/:id/capability-preview` · `GET /api/sessions/:id/approvals` · `POST /api/approvals/:id/decision` · `POST /api/grants/:id/revoke` | Dot/Mode 变更前执行 `SessionQueue.quiesce`；审批裁决强制 `requestId` + `parametersDigest` |
| **Work & Rooms & Channels** | `GET/POST/PATCH/DELETE /api/schedules` · `GET /api/schedules/:id/runs` · `GET/POST /api/goals` · `POST /api/goals/:id/{pause,resume,cancel,complete}` · `GET/POST /api/rooms` · `POST /api/rooms/:id/{messages,handoffs}` · `GET/POST/DELETE /api/channels/{accounts,bindings}` | 全量 owner 隔离；Goal `pause/cancel` 先落栅栏再停机（超时 `409 GOAL_STOP_PENDING`） |
| **WebSocket** | `GET /api/ws` (HTTP Upgrade) | Upgrade 阶段 L6 `verifyWebSocketUpgrade` 校验精确 `Origin` 白名单 + Cookie，失败 `403`/`401` 拒握 |

### 3. 17 文件模块布局与公开签名（`packages/server/src/`）

| 文件（`packages/server/src/`） | 核心公开签名与唯一状态 Owner | 预估行数 |
| --- | --- | ---: |
| `types.ts` | `SessionQueueKey`、`MessageCursor`、`ChannelAdapter`、`TurnOutputState`、`ServerConfig` 等全部 L1 契约 | `~190` |
| `app-context.ts` | `createAppContext(config)`（严格拓扑序 `L7 -> L6 -> L2 -> L3 -> L5 -> L1` 组装）+ 幂等 5 阶段 `shutdown()` | `~270` |
| `orchestration/session-queue.ts` | `SessionQueue`: `enqueue(key, mode, job)`、`quiesce(key) -> Promise<QuiesceLease>`、`interrupt(key, reason)`、`invalidateWarm(key)`、`stopAll()`（仅 Container 并发池、`runnerGeneration` 防错清、指数退避） | `~350` |
| `orchestration/coding-launcher.ts` | `CodingProcessLauncher`: `acquireOrStart(plan)`、`runTurn(...)`、`followUp(...)`、`steer(...)`、`abort(...)`、`terminate(...)`（收 L6 `VerifiedMountPlan` 或 `HostExecutionWitness`，执行反向 `broker_request` L6 鉴权分发） | `~350` |
| `orchestration/host-model-proxy.ts` | `HostModelProxy`: `start()`、`registerRun(binding) -> { baseUrl, ephemeralToken }`、`revokeRun(runId)`、`close()`（恒定时间校验 256-bit Nonce，复验 L6 活体权限后转发至 L5 `MeteredModelTransport`） | `~220` |
| `orchestration/turn-output.ts` | 纯函数 `createTurnOutputState(...)`、`reduceTurnOutput(state, runtimeEvent) -> { state, effects }`、`finalizeTurnOutput(state) -> { state, effects }`（`INV-L1-04`/`05`） | `~230` |
| `orchestration/turn-orchestrator.ts` | `TurnOrchestrator`: `submitUserMessage(...)`、`getSessionSnapshot(...)`、`stopSession(stopWitness)`、`changeWorkspaceExecutionOrDot(...)`（`quiesce` 保护 + 按不可变 `engine_kind` 分流 Coding/Durable + 双游标 `MessageCursor` + `RunContextSnapshot`） | `~330` |
| `orchestration/scheduler.ts` | `Scheduler`: `start()`、`recoverOnBoot()`、`stop()`、`createSchedule`/`pauseSchedule`/`deleteSchedule`、`tick()`（`cron`/`interval`/`once` 物化、`idempotency_key`、Lease 续期、重启 `missed` / `once` 补跑、独立 `notification_status` 重试泵、`Goal` Lease 签发） | `~340` |
| `channels/channel-router.ts` | `ChannelRouter`: `registerAdapter(adapter)`、`handleInbound(msg)`、`enqueueOutbound(tx, envelope)`、`setChannelOwnerOnce(sessionId, address)`、`relayPendingOutbox()`、`pauseAllInbound()`、`disconnectAll()` | `~310` |
| `channels/mock-adapter.ts` | `MockChannelAdapter implements ChannelAdapter`（契约测试与离线演示用，零外部 SDK） | `~120` |
| `rooms/room-service.ts` | `RoomService`: `createRoom`、`addMember`、`postMessage`、`createHandoffToDot`（经 L5 `HandoffService` 创建受独立 `Grant` 约束的定向委派，Room 成员绝不继承他人 Workspace/Memory 权限） | `~230` |
| `http/gateway.ts` | `createHttpGateway(ctx)`: Hono 应用、Cookie/机器回调中间件、统一 `YiDotError -> HTTP JSON` 映射、`ws` Upgrade + CSWSH Origin 校验、按 `(userId, sessionId)` 扇出带单调 `seq` 的 `StreamEvent` | `~280` |
| `http/routes-auth-admin.ts` | Auth 与 Admin 规范路由（含首次用户自举默认 Dot + Home Workspace、Host 权限撤销触发 `withHostPrivilegeRevocation`） | `~240` |
| `http/routes-workspaces-messages.ts` | Workspace / Session / Snapshot / Messages / Memory / OwnerProfile / QueueControl 规范路由 | `~320` |
| `http/routes-capabilities-work.ts` | Dot / Skill / MCP / CapabilityPreview / Approval / Grant / Schedule / Goal / Room / Channel 规范路由 | `~320` |
| `cli.ts` | 进程入口：解析配置优先级 `PersistedConfig > Env > Defaults`，启动网关并挂载 `SIGINT`/`SIGTERM` 触发 5 阶段停机 | `~110` |
| `index.ts` | `@yidot/server` 公开出口（供进程内端到端测试无子进程启动） | `~50` |
| **合计** | **17 文件，单文件均 `<= 350` 行，总计 `~4,060` 行（远低于 `7,000` 红线）** | **`~4,060`** |

---

## 五、状态转移与不可破坏不变量列表

### 1. 优雅停机 5 阶段、`SessionQueue` 通道与 `channel_deliveries` Outbox 状态机

```mermaid
flowchart LR
    P1["1. Pause Inbound\nHTTP 拒新写 · WS 停止接新消息 · ChannelAdapter.pauseInbound()"] --> P2["2. Drain Scheduler\n停止新触发 · 排空在途独立任务 / 释放 Lease"]
    P2 --> P3["3. Stop Active Runtimes\nSessionQueue.stopAll() + DurableSessionManager.closeAll()"]
    P3 --> P4["4. Flush Telemetry\nOtlpTraceExporter.shutdown() <= 3s"]
    P4 --> P5["5. Zeroize & Close DB\nSecretsVault.close() + HostModelProxy.close() + DatabaseContext.close()"]
```

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> running : enqueue() [container 模式须先获 Container Semaphore]
    running --> idle : settled (warm 进程保活至 warmIdleMs 或指纹失效)
    idle --> paused : quiesce() 立即生效
    running --> quiescing : quiesce() 等待当前 Run 完成或中止，阻塞新入队
    quiescing --> paused : 在途 Run 结束，签发 QuiesceLease
    paused --> idle : QuiesceLease.release() [事务失败于 finally 同样恢复]
    running --> draining : stopAll() / teardownTimeout 阶梯强杀
    draining --> [*]
```

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> claimed : Relay 原子抢占 (lease_owner, lease_expires_at)
    claimed --> sending : 外部字节离境前先写 sending (attempt += 1)
    sending --> delivered : 收到 providerMessageId
    sending --> uncertain : 网络超时 / 崩溃 / 丢失回执（严禁自动重复外发）
    sending --> failed : 明确 4xx 不可重试拒收
    pending --> cancelled : Session 或 ChannelAccount 撤销
```

### 2. L1 不可破坏系统不变量（`INV-L1-01..07`）

| 编号 | 不变量陈述 | 强制层 |
| --- | --- | --- |
| **INV-L1-01** | **同 Session 严格串行与变更前 Quiesce**：同一 `SessionQueueKey` 任意时刻至多 1 个活跃 Run；变更 `Dot` 策略或 `ExecutionMode` 前必先 `quiesce()`，提交失败在 `finally` 恢复 | `SessionQueue` + `TurnOrchestrator` |
| **INV-L1-02** | **复合双游标单调不回退**：`nextPullCursor` 与 `committedCursor` 按 `(timestamp, messageId)` `lex-max` 推进，崩溃恢复绝不跳过未确认消息 | `compareMessageCursor` + `TurnOrchestrator` |
| **INV-L1-03** | **渠道归属一次锁定与零凭据路由**：首个外部原生渠道经 `setChannelOwnerOnce` 永久写入 `sessions.channel_owner_address`，Web 续聊不篡改；`ChannelTurnContext` 零凭据 | `ChannelRouter` + `ChannelTurnContext` |
| **INV-L1-04** | **旁白与终态答案分离 + `proactive` 框架熔断**：顶层工具调用前文本回滚为旁白；`proactive` `maxUtterances` 由框架强制熔断且绝不注入 Prompt | `reduceTurnOutput` / `finalizeTurnOutput` |
| **INV-L1-05** | **混合 Web+IM 批次严禁向 IM 静默广播**：`hasWebSourceInBatch === true` 时终态回复强制 `target: 'web_only'` | `finalizeTurnOutput` |
| **INV-L1-06** | **Host 无全局应用并发池**：`maxConcurrentContainers` 仅约束 `ExecutionMode === 'container'`，`host` 模式不进入该信号量 | `SessionQueue` |
| **INV-L1-07** | **通知与执行解耦**：`schedule_runs.status` 与 `notification_status` 独立持久化，通知失败只重试通知绝不重跑任务主体 | `Scheduler` |

---

## 六、路线止损、二/三阶效应推演与最强反对者反面证伪

### 1. 路线止损（主动推翻过度设计）
1. **收回“自研通用路由/DI 装饰器框架”**：用 1 个 270 行的强类型纯工厂函数 `createAppContext(config)` 显式装配所有实例，编译期即可校验全部依赖完整性，零运行时反射魔法。
2. **收回“在服务端内置真实 IM Webhook 验证器或插件热加载器”**：严格守住 `ADR-0001` D7，只把 `ChannelAdapter` 5 方法窄接口做硬、用 `MockChannelAdapter` 跑满契约与 Outbox 测试，未来真实渠道作为独立外围适配器包插接即可。

### 2. 二阶与三阶效应推演

| 维度 | 二阶效应（直接工程后果） | 三阶效应（跨切片与长期演化影响） |
| --- | --- | --- |
| **并发** | Container 池有界保护宿主机内存/CPU；`Host` 通道不被满载容器池饿死；`runnerGeneration` 彻底消灭超时强杀竞态 | 并发审批、并发策略修改、并发定时调度全部由同步 SQLite 事务 + 键控通道无死锁协调 |
| **测试难度** | `createAppContext` 注入 `:memory:` DB + 临时目录 + `MockChannelAdapter` + Faux LLM Proxy | 完整后端 HTTP/WS/Coding/Durable/Scheduler 端到端测试无需外网或 Docker，并行毫秒级运行 |
| **后续切片耦合** | Web 前端仅依赖规范 HTTP/WS 路由与 `@yidot/protocol`，与后端实现细节 100% 解耦 | Coding 与 Durable 通过同一 `TurnOrchestrator` + `TurnOutputCoordinator` + `MeteredModelTransport` 提供一致的体验与计量 |
| **长期维护成本** | 17 个聚焦文件每文件 `<= 350` 行，单条消息主链路 `<= 7` 文件 / `5` 线性层 | 新工程师 10 分钟内可读通一条完整消息主链路（对照 OpenDot 跨 10+ 层与 2 万行上帝文件） |

### 3. 最强反对者反面证伪（6 组边界反例与硬回应）

| 反例编号 | 最强反对者攻击 / 故障路径 | 原始朴素设计为何会崩？ | 本设计硬防御与残余边界声明 |
| --- | --- | --- | --- |
| **C1：策略/执行模式修改与在途 Run 并发交错** | 用户发消息同时把 Workspace 从 `host` 切到 `container` 或改 `DotPolicy`，随后 DB 更新因唯一约束失败 | 在途 Run 读到一半旧策略一半新策略；或加锁后异常退出忘记解锁导致队列永久死锁 | `changeWorkspaceExecutionOrDot` 先 `await sessionQueue.quiesce(key)` 停稳并暂停通道，DB 写入包在 `try/finally { lease.release() }` 中，无论成功失败绝不留死锁（`INV-L1-01`） |
| **C2：同毫秒两条入站消息导致游标漏消费** | 同一毫秒内写入 `m1` 与 `m2`；仅按 `timestamp` 推进游标把 `m2` 跳过 | 字符串 `>` 比较丢弃同毫秒后续 ID | `MessageCursor` 严格按 `(timestamp, messageId)` 二元组全序推进，且仅当批次内所有更早消息已确认落盘才推进 `committedCursor`（`INV-L1-02`） |
| **C3：Web 与外部 IM 混合批次把私密 Web 回复广播进外部群聊** | 某 Session 先收到外部群消息又在同一拉取批次收到用户 Web 输入 | 朴素路由器按 `channel_owner_address` 统一外发，把 Web 回复泄露到外部群 | `TurnOutputState.hasWebSourceInBatch = true` 强制 `finalizeTurnOutput` 产出 `target: 'web_only'`，零外部群投递（`INV-L1-05`） |
| **C4：Schedule 执行成功但通知外发失败 3 次引发任务重跑** | 定时任务已向外部系统发送报表，随后通知渠道 502 超时 | 把任务与通知绑在同一个重试循环中导致报表被重复发 4 次 | `schedule_runs` 拆分 `status = 'completed'` 与 `notification_status = 'failed'`；重试循环只重发通知绝不重跑任务体（`INV-L1-07`） |
| **C5：服务器停机 3 天重启后每小时 Cron 触发 72 次补跑风暴** | 宿主机休眠 72 小时后恢复开机 | 朴素 `while (nextRun < now) execute()` 瞬间打爆模型额度与容器池 | `Scheduler.recoverOnBoot()` 对过期周期任务（`cron`/`interval`）仅写 1 条 `status = 'missed'` 记录并将 `next_run_at` 跳至当前时间之后下一个槽位；仅对过期 `once` 执行一次补跑 |
| **C6：Outbox 外发至外部 IM 时超时崩溃引发重复群消息轰炸** | `ChannelAdapter.send()` 网络发出后本进程被 `SIGKILL` 未收到 `providerMessageId` | 重启后把 `claimed` 重置为 `pending` 再次外发导致用户看到重复消息 | 外部字节离境前原子更新 `status = 'sending'`；崩溃恢复扫描过期 `sending` 行一律收敛至 `uncertain` 终态，绝不自动重发 |

---

## 七、可机器执行的外部验收测试清单（后续实现阶段准入门槛）

1. **队列串行、Quiesce 与差异化并发池套件（`packages/server/tests/session-queue.test.ts`）**
   - 验证同 `SessionQueueKey` 严格串行；验证不同 `sessionId` 天然并发；
   - 验证 `quiesce()` 等待在途 Run 完成、阻塞新入队、DB 事务抛错后 `finally` 释放恢复；
   - 验证 `container` 并发永不超 `maxConcurrentContainers`，同时 `host` 任务在容器池满载时零阻塞立即启动（`INV-L1-06`）；
   - 验证超时强杀后旧 `runnerGeneration` 延迟退出回调绝不误清后续新 Run 状态。
2. **`TurnOutputCoordinator` 纯函数与属性测试套件（`packages/server/tests/turn-output.test.ts`）**
   - 验证顶层工具调用前文本被归类为旁白并从终态答案回滚（`INV-L1-04`）；
   - 验证 `proactive` 模式达到 `maxUtterances` 触发 `utterance_limit_refused` 熔断且 Prompt 不含该数字；
   - 验证混合 Web+IM 批次强制 `web_only`（`INV-L1-05`）；
   - 固定种子 `fast-check`（`N >= 500`）验证任意事件序列下绝不重复投递相同指纹文本。
3. **Scheduler 恢复、Lease 与通知解耦套件（`packages/server/tests/scheduler.test.ts`）**
   - 验证重启后过期 `cron`/`interval` 记 `missed` 推进至未来、过期 `once` 补跑一次；
   - 验证通知回调连续失败 3 次后任务执行计数严格为 `1`（`INV-L1-07`）；
   - 验证 `Goal` 调度触发携带有效 `SchedulerLeaseToken` 才能激活 L5 Goal Harness（`INV-L5-04`）。
4. **Channel Seam、双游标与 5 阶段停机集成套件（`packages/server/tests/channel-and-shutdown.test.ts`）**
   - 使用 `MockChannelAdapter` 验证 `setChannelOwnerOnce` 不可被 Web 续聊篡改（`INV-L1-03`）、同毫秒 `(timestamp, messageId)` 双游标不漏不重（`INV-L1-02`）、`sending` 阶段超时/崩溃收敛至 `uncertain` 禁重发；
   - 验证 `AppContext.shutdown()` 按 5 阶段严格逆序在预算内退出、释放所有 SQLite/锁句柄并清零 `SecretsVault`。
5. **端到端 HTTP/WS 网关、性能与边界验证套件（`packages/server/tests/gateway-e2e.test.ts`）**
   - 实测冷启动 `< 500 ms`、热鉴权与快照读 P95 `< 20 ms`（对齐 `ADR-0001` D5）；
   - 验证 CSWSH 缺失/`null`/跨域 `Origin` 在 WS Upgrade 阶段即 `403` 拒收；
   - 验证跨 owner 资源访问统一 `404`、Home 删除 `403`、Coding 与 Durable 双引擎通过同一网关完成全链路对话、审批与停止。

---

## 八、Slice 4 实施同步记录（离线零新增依赖裁决）

- **状态更新**：L1 控制面全套模块（`cron-expr.ts`、`scheduler.ts`、`channels/mock-adapter.ts`、`channels/channel-router.ts`、`rooms/room-service.ts`、`http/{http-utils,routes-core,routes-work,gateway}.ts`、`app-context.ts`）已在 Slice 4 落地。
- **离线替代选型**：使用 Node 24 原生 `node:http` + 已安装 `ws@8.23.4`（配合零 `any` 声明 [ws.d.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/ws.d.ts)）替代 `hono`/`@hono/node-server`；使用零依赖 5 字段 UTC [cron-expr.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/orchestration/cron-expr.ts) 替代 `cron-parser`，保持零外部 npm 新增依赖。

---

## 九、Slice 5A 实施同步记录（全量后端真接线与独立 CLI）

- **真实 Provider HTTP 客户端**：[provider-client.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/providers/provider-client.ts)（Anthropic Messages / OpenAI Chat Completions，API Key 经 `SecretsVault` 加密存库、仅在单次 `invoke` 作用域解密、错误回显脱敏、零重试、诚实 `reportedCostUsd: null`），并暴露 `GET/POST /api/admin/providers`。
- **L5 Durable 工厂隔离**：在 `@yidot/runtime-durable` 新增 `createDefaultDurableSessionManager()`，封装 `@earendil-works/pi-durable`/`pi-ai` 默认构造，确保 `@yidot/server` 零直导 `@earendil-works/*`；由 [durable-bridge.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/orchestration/durable-bridge.ts) 统一管理 `verifyAndActivate`、`submitInput`、`StopOnly` 与停机 `closeAll()`。
- **新建会话初始指纹不变量**：`POST /api/workspaces/:id/sessions` 必须调用 `TurnOrchestrator.computeInitialSessionConfig(wsId)` 写入真实默认 `provider_id` 与匹配的 `config_fingerprint`，否则新建 Durable 会话首次激活必触发 `CONFIG_FINGERPRINT_DRIFT`。
- **独立启动入口**：[config-loader.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/config-loader.ts) 实现 `PersistedConfig > Env > Defaults`（首启生成 `0600` 32 字节 `master.key` 与默认拒绝 `mount-allowlist.json`），[cli.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/cli.ts) 使用 `StructuredLogger`（零 `console.*`）启动并处理 `SIGINT`/`SIGTERM` 五阶段逆序停机。

---

## 十、Slice 5C 实施同步记录（缺陷收敛与构造式不变量）

- **FIFO `LaneItem` 屏障与真实中止**（[session-queue.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/orchestration/session-queue.ts)、[coding-launcher.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/orchestration/coding-launcher.ts)、[host-model-proxy.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/orchestration/host-model-proxy.ts)）：以 `{ kind: 'task' | 'barrier' }` 判别联合队列取代布尔 `quiesced` 轮询；`quiesce()` 仅等待屏障前任务并阻断屏障后任务，消除死锁。`stop()` 立即取消排队任务并触发活跃 `AbortController`，穿透至 `HostModelProxy` 与 `CodingProcessLauncher`（发送 `abort_run` + `SIGTERM` 并吞掉已关闭子进程 `stdin` 的 `EPIPE`）。
- **Coding 回合原子落库与失败诚实化**（[turn-orchestrator.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/orchestration/turn-orchestrator.ts)、[turn-snapshot.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/orchestration/turn-snapshot.ts)）：`runCodingTurn` 穷尽检查 `settled.finalizationReason`（`error` 抛 `502`、`interrupted` 抛 `409`），仅在成功完成后由 `commitCodingTurnAtomically` 在同一同步事务写入 `user` + `dot` 消息、游标与幂等键；并发同 `requestId` 通过 `inFlightTurns` 合并且负载冲突抛 `409` 零污染。
- **单一资源解析入口**（[resource-resolver.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/http/resource-resolver.ts)）：统一校验 `dotId`/`sessionId`/`goalId` 的存在性、归属、状态、`workspaceId` 匹配与 `engine_kind`；默认 Dot 注册统一采用 `canonicalJson` 哈希；`PATCH /api/workspaces/:id` 与 `PATCH /api/dots/:id` 同步刷新受影响会话 `config_fingerprint` 并驱逐缓存句柄。
- **最新窗口、`PromptPlan` 与 `isolated` 调度**：`listSessionMessages` / `RoomService.listMessages` 返回最新 200 / 100 条并恢复时间升序；`compileTurnContext` 纳入 `dot.workflow` 与 `dot.tools`；`Scheduler` 对 `contextMode: 'session'` 强制校验 `sessionId`，对 `contextMode: 'isolated'` 创建 `origin_kind='schedule'` 的独立编码会话执行并在无可用 Provider 或所有者停用时诚实失败。
- **仍保留的运行时边界校验（不可由类型构造消除）**：外部 HTTP/WS/DB 输入的一次性 Zod 解析、`child.stdin.destroyed && child.stdin.writable`（OS 管道生命周期外部状态）、`settled.finalizationReason` 穷尽分支与 `providerId === null`（用户尚未配置默认模型这一合法运行态）。

---

## 十一、Slice 6 实施同步记录（Provider 工具协议、单一 Broker 与真实 Durable 闭环）

- **Provider 工具编解码与错误语义**（[provider-codec.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/providers/provider-codec.ts)、[provider-client.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/providers/provider-client.ts)、[host-model-proxy.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/orchestration/host-model-proxy.ts)）：支持 Anthropic `tools`/`tool_use`/`tool_result` 与 OpenAI `tools`/`tool_calls`/`role: 'tool'`；边界一次性 Zod 解析，`choices: []`、非法 JSON、HTTP 非 2xx、中止与超时分别映射为 `PROVIDER_ERROR`/`TURN_ABORTED`/`PROVIDER_TIMEOUT`，严禁空文本成功。当前 Provider 客户端为非 SSE 单响应模式（Durable 侧在 `message_end` 补齐未流式输出的文本后缀与 `usage`）。
- **单一宿主工具授权边界**（[tool-broker.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/orchestration/tool-broker.ts)）：`HostToolBroker` 同时服务 `runner-coding` Broker RPC 与 `runtime-durable` 注册工具；模型返回值无法扩大 `allowedToolNames`，每次执行复验 L6 会话权限并记录脱敏日志（`sessionId`/`turnId`/`requestId`/`toolName`/`status`/`durationMs`）。
- **Durable 真实结算**：[durable-bridge.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/orchestration/durable-bridge.ts) 与 [turn-orchestrator.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/orchestration/turn-orchestrator.ts) 接入 `executeTurn` 与 `createDurableModelDelegate`（按单次模型调用生成独立 `runId` 计量，避免多轮 `UsageStore` 覆盖），完成态原子写入 `user`+`dot` 消息、游标与 `input_receipts.answer_message_id`；`failed`/`aborted` 不写助手消息。
