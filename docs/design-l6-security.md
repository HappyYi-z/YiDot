# DESIGN-L6：`packages/core/src/security` 控制面 / 执行面安全、ACL 与统一审批引擎架构设计

- **状态**：`Proposed`（纯架构设计，待用户确认后进入业务实现）
- **关联契约**：[`ARCH-CONTRACT.md`](./ARCH-CONTRACT.md) · [`GLOSSARY.md`](./GLOSSARY.md) · [`ADR-0001-scope.md`](./ADR-0001-scope.md) · [`DESIGN-L5-runtime-durable.md`](./DESIGN-L5-runtime-durable.md) · [`AGENTS.md`](../AGENTS.md)
- **依赖方向**：`packages/core/src/security` 仅允许依赖 `@yidot/protocol`、`zod` 及 `packages/core/src/{db,observability}/index.js`（严禁依赖 `capabilities`、`memory`、`prompt`、`runtime-durable`、`server`）。
- **硬门禁**：单文件 `<= 400` 行告警 / `<= 600` 行失败；仅使用 `zod` 单一校验库；零 `any`、零 `as`、零 `!`、零同步 `child_process`、零模块级 `bind*Database` 或全局可变单例。

---

## LOD-0：核心裁决总览

| 维度 | 选定结论 |
| --- | --- |
| **问题本质（`/reframe` 校准）** | 非传统“Web 入口 RBAC 鉴权中间件”，而是**宿主强制能力凭证与困惑代理人中介内核（Host-Enforced Capability & Confused-Deputy Mediation Kernel）**。 |
| **选定形态** | **形态 B：编译期能力凭证核 + 5 个深度单主模块**（`SecretsVault`、`SecurityKernel`、`MountConfinementPolicy`、`ApprovalLedger`、`IdempotencyLedger` + `types.ts` + `index.ts`，共 7 文件，预估 `~1,850` 行）。 |
| **删除检验结果** | 砍除独立 `Repo` 层、泛化 `PolicyEngine` DSL、独立 `GrantStore`/`HostExecutionPolicy`/`WebSocketOriginGuard` 类、OpenDot 兼容转发包装及 7 张冗余 MCP 控制表。 |
| **跨层接缝收敛** | 将已存在于 L5 的 `ApprovalDispatchPort` 上移至 `@yidot/protocol`，由 L6 `ApprovalLedger` 直接实现，消除 L5 ↔ L6 适配器胶水。 |

---

## 一、`/reframe` 概念校准与专家术语表

### 1. 问题形态消歧（避免按错误品类建模）

| 候选问题形态 | 核心标志词 | 可观测判别信号 | 是否匹配 YiDot L6 |
| --- | --- | --- | --- |
| 传统 Web 入口鉴权 | **Perimeter RBAC** | 仅在 HTTP 路由入口校验 `role === 'admin'`，服务内部靠隐式环境权限（Ambient Authority）放行 | **否**：LLM Prompt 注入下，Admin 的 Home Workspace 会沦为跨租户困惑代理人 |
| 分布式微服务零信任 | **External PDP / Policy Mesh** | 独立 OPA/IAM 鉴权服务、跨节点短期 JWT 同步与网络分区容错 | **否**：过度设计；YiDot 为单机自托管 SQLite 核，引入外部策略服务徒增延迟与故障面 |
| **宿主能力中介内核** | **Confused-Deputy Capability Kernel** | 不可信文本（LLM/外部 IM/容器）与高危宿主权限（密钥/宿主机进程/外部 MCP/挂载目录）共存于单宿主；所有跨界写与副作用必须持有不可伪造的上下文绑定凭证并经两阶段防重放账本 | **是（选定）**：直接对应 `INV-L6-01..08` 全部安全边界 |

### 2. 10 个核心专家术语（按对架构实现的影响力排序）

| 排名 | 专家术语 | 单句精准含义 | 映射 YiDot L6 部件 | 经核验权威出处 | 解锁的工程指令 |
| --- | --- | --- | --- | --- | --- |
| 1 | **Confused Deputy & Ambient Authority**（困惑代理人与环境权限） | 拥有高权限的中介程序因未分离“目标指定”与“调用者授权”，被不可信输入诱骗滥用自身权限。 | `INV-L6-01`（零 Admin 跨 Owner 旁路）、`INV-L6-07`（模型文本无审批效力） | Norm Hardy (1988), *The Confused Deputy*, ACM SIGOPS Operating Systems Review | 要求用编译期不可伪造 Capability Witness 替代裸字符串 ID + 布尔判断 |
| 2 | **Capability Witness / Proof-Carrying API**（能力凭证对象） | 只有鉴权/策略校验模块能构造的私有品牌类型，作为下游危险函数的强制入参。 | `AuthorizedResource<K>`、`HostExecutionWitness`、`VerifiedMountPlan`、`StopOnlyWitness` | 物件能力安全（Object-Capability Model）与 TypeScript Branded Types | 要求危险执行函数只收 Witness 而非原始 `workspaceId`/`hostPath` |
| 3 | **AEAD Cryptographic Context Binding**（带关联数据的上下文密文绑定） | 将 `(ownerUserId, recordId, purpose)` 作为非秘密 AAD 数学绑定到 AES-GCM 认证标签，阻断跨用户/跨列密文置换。 | `SecretsVault`（`AES-256-GCM + AAD`） | IETF RFC 5116 (*Authenticated Encryption*); AWS KMS Encryption Context 文档 | 要求 AAD 采用单射（无拼接碰撞）编码并在所有密文列强制必传 |
| 4 | **Two-Phase Claim-Before-Dispatch Outbox**（先落标后外发两阶段账本） | 在外部网络字节离境前于本地 ACID 事务独占赢得 `approved -> dispatching`；越线后任何异常只能收敛至 `uncertain` 终态。 | `ApprovalLedger`（`INV-L6-05`） | 金融支付单次派发账本 + L5/L6 共享 `ApprovalDispatchPort` | 要求将“本地状态抢占”与“异步外部 I/O”彻底解耦，绝不在 SQLite 事务内 `await` 网络 |
| 5 | **Monotonic Fencing Token**（单调栅栏令牌） | 每次所有权或生命周期变更递增的单调整数，由存储引擎拒绝一切过期代际的延迟写入或派发。 | `sessions.fence_epoch` + `trg_approvals_dispatch_fence` | Martin Kleppmann (2016), *How to do distributed locking* | 要求 `ApprovalLedger.claimDispatch` 强制核验当前 `fence_epoch` |
| 6 | **Reference-Counted Revocation Quiesce Barrier**（引用计数撤销静默栅栏） | 权限降级/停用期间阻止新执行进入、直至所有并发撤销排干在途执行的计数屏障。 | `SecurityKernel` 内置 `HostRevocationFence`（`INV-L6-03`） | 并发控制读-写/排干栅栏（取代 OpenDot 易竞态的布尔 `Set`） | 要求用 RAII `withHostPrivilegeRevocation` + 计数防双重并发提前解栅栏 |
| 7 | **Indistinguishable Authorization Denial**（不可区分授权拒绝） | 对“资源不存在”与“无权访问他人资源”统一返回完全一致的 `404 Not Found`，消除存在性枚举预言机。 | `authorizeResource` 统一抛出 `404 NOT_FOUND`（`INV-L6-01`） | IETF RFC 9110 §15.5.4 (*HTTP Semantics: 403 Forbidden / 404 hide existence*) | 要求 HTTP/WS/IM/Tool 四面同源调用单一 `authorizeResource` |
| 8 | **Payload-Bound Idempotency Key**（负载绑定幂等键） | 将 `(owner, scope, requestId)` 与请求体 SHA-256 摘要原子绑定；同键同摘要重放原响应，同键异摘要返回 `409`。 | `IdempotencyLedger`（统一 `idempotency_keys` 表） | IETF [`draft-ietf-httpapi-idempotency-key-header`](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/) | 要求将 OpenDot 8 张散落请求表收敛为单一同步事务账本 |
| 9 | **Pre-Exec Canonical Path Confinement & TOCTOU Window**（执行前规范路径限域与检查使用竞态） | 每次启动容器前实时解析真实路径（穿透符号链接/联接点）并校验根目录与黑名单，同时正视用户态校验与内核/Docker 挂载间的残余 TOCTOU 边界。 | `MountConfinementPolicy`（`INV-L6-04`） | Linux `openat2(2)` (`RESOLVE_BENEATH`, `RESOLVE_NO_SYMLINKS`) 手册 | 要求每次 `docker run` 前实时重验、使用 `--mount` 结构化参数并诚实建档残余风险 |
| 10 | **Cross-Site WebSocket Hijacking (CSWSH) Origin Binding**（跨站 WS 劫持源白名单绑定） | 因浏览器 WS 握手不受同源策略阻止且自动附带 Cookie，必须在 HTTP Upgrade 阶段强制校验 `Origin` 精确白名单。 | `SecurityKernel.verifyWebSocketUpgrade` | OWASP WebSocket Security Cheat Sheet | 要求拒绝缺失 `Origin`、`Origin: null` 与前缀/子串伪造 |

### 3. 邻域借鉴与类比失效边界

| 邻域系统 | 可直接迁移的原语 | 类比失效处（不可照搬的边界） | 回归 YiDot 规范名词（[`GLOSSARY.md`](./GLOSSARY.md)） |
| --- | --- | --- | --- |
| **物件能力操作系统**（Capsicum / seL4 / Linux `openat2`） | 将授权与目标绑定进不可伪造句柄；最小权限撤销（`StopOnly`） | Node.js 无内核级 FD 透传给 Docker CLI，无法彻底消除宿主 root 级并发改链 TOCTOU，只能靠运行前实时复验 + 非 root 容器收窄窗口 | `Grant`、`Approval`、`ExecutionMode`、`Fence` |
| **支付清算网关**（Stripe / Adyen） | `Idempotency-Key` 负载摘要防冲突；外部银行扣款前写 `dispatching`、超时入 `uncertain` 禁自动重试 | 支付网关依赖全局长生命周期补偿对账 Job；YiDot 是个人本地 Agent，不自动重试外部工具，直接暴露 `uncertain` 终态交由人类决定 | `Approval`、`Receipt`、`Fence` |
| **云密钥管理与容器运行时**（AWS KMS / NIST SP 800-38D） | `Encryption Context` 作为 AAD 防跨租户密文替换；96-bit CSPRNG Nonce 与 [`NIST SP 800-38D`](https://csrc.nist.gov/publications/detail/sp/800-38d/final) $2^{32}$ 单钥上限预警与 `keyId` 版本信封 | 自托管本地无独立 HSM，主密钥驻留宿主进程内存与 `0600` 文件；需依赖 L4 进程隔离确保 Coding Executor 绝对无权接触主密钥 | `AuthPrincipal`、`SecretsVault`、`AuditEvent` |

### 4. 原需求未明示但必须前置治理的隐式盲区
1. **AAD 拼接单射性**：`("ab","c")` 与 `("a","bc")` 的简单 `:` 拼接碰撞，必须用 JSON 字符串数组或长度前缀编码。
2. **UTC 时间戳字典序**：SQLite 中 `expires_at` 为 `TEXT`，若混入 `+08:00` 偏移量将彻底破坏 `expires_at > ?` 过期判定，必须以品牌类型 `UtcIsoTimestamp` 锁死 24 字符规范 UTC ISO-8601。
3. **只读接口无副作用**：OpenDot 的 `getMcpApproval` 在 GET 读路径上偷偷执行 `UPDATE` 写库（`mcp-approval-store.ts:244-253`）；YiDot 读路径必须纯只读，过期收敛仅在写路径事务内或显式清理中执行。
4. **同步事务禁 `await`**：L5 原型 A（Probe 2.1b）已实证在 SQLite `BEGIN IMMEDIATE` 内跨越 `await` 会引发单线程事件循环自死锁；L6 所有数据库事务（`IdempotencyLedger`、`ApprovalLedger`）必须保持纯同步并在类型层面禁止 `PromiseLike` 回调。
5. **机器回调防重放窗口**：除绑定 method/path/body 哈希外，必须叠加短期时间窗（`<= 60s`）与有界已用签名哈希集合，阻断截获重放。

### 5. 用校准后术语重写 L6 子系统定义
> YiDot L6（`packages/core/src/security`）是单宿主自托管的**能力凭证与困惑代理人中介内核**：它以唯一构造注入的 `SecretsVault`（RFC 5116 / NIST SP 800-38D 单射 AAD + 版本信封）、`SecurityKernel`（Cookie/CSWSH Origin 认证、域隔离机器回调验签、四面同源不可区分 `404` 所有权校验、引用计数 `Host` 撤销静默栅栏与 `StopOnly` 最小撤销权）、`MountConfinementPolicy`（执行前实时规范路径限域与 fail-closed 黑名单）、`ApprovalLedger`（统一 `Grant` 与两阶段先落标后外发 `Approval` 状态机，直接实现 `@yidot/protocol` 的 `ApprovalDispatchPort`）及 `IdempotencyLedger`（纯同步负载绑定幂等键账本），将全部跨面安全不变量 `INV-L6-01..08` 下沉为编译期 Witness 与 SQLite 触发器的双重硬约束。

---

## 二、两套不同形态的设计方案对比与 Deep Modules 分析

### 方案对比总表

| 维度 | 形态 A：横切策略引擎 + 仓储/服务分层 | **形态 B（选定）：编译期能力凭证核 + 5 个深度单主模块** |
| --- | --- | --- |
| **模块切分** | `PolicyEngine` + `UserRepo`/`GrantRepo`/`ApprovalRepo`/`IdempotencyRepo` + `AuthService`/`AclService`/`ApprovalService`/`GrantService`/`HostPolicyService`/`MountService`/`CryptoService`（13+ 类） | `SecretsVault` + `SecurityKernel` + `MountConfinementPolicy` + `ApprovalLedger` + `IdempotencyLedger`（5 个深度单主类 + `types.ts` + `index.ts`，共 7 文件） |
| **鉴权返回形态** | `canAccess(user, res): boolean`、`canExecuteOnHost(user): boolean` | 抛出 `404`/`403` 或返回不可伪造私有符号品牌凭证：`AuthorizedResource<K>`、`HostExecutionWitness`、`VerifiedMountPlan`、`StopOnlyWitness` |
| **状态 Owner 归属** | 同一张表（如 `approvals`/`grants`）被多个 Service 通过 Repo 交错读写；撤销 Grant 时跨两服务协调 | 每张物理表与每份内存态严格归属**唯一模块**；`grants` + `approvals` 同属 `ApprovalLedger` 单事务原子演进 |
| **Deep Modules 评估** | **浅模块（Shallow Modules）**：导出接口宽（40+ 公开方法）、每层内部薄（大量 1:1 转发）；调用方须背诵 4 步检查顺序且漏掉任一步编译期零报错 | **深度模块（Deep Modules）**：导出窄（每模块 2–6 个语义闭环方法），内部封装全部密码学、TOCTOU、SQLite 触发器、幂等键与状态机细节；漏检直接编译失败 |
| **典型失效风险** | (1) 忘记对 WS 活体复验；(2) 把未校验路径字符串直接送入 `docker run`；(3) 遗漏 `owner.id` 绕过撤销栅栏（OpenDot 真实缺陷） | 调用方仅需理解“先拿凭证再调危险入口”，无法凭裸 ID 绕过任何安全门禁 |

### 形态 A 关键签名示例（对照用，不采纳）

```ts
// 形态 A：布尔盲视（Boolean Blindness）+ 浅仓储转发
interface PolicyEngine {
  evaluate(subject: AuthPrincipal, action: string, resource: { kind: string; id: string }): boolean;
}
class ApprovalRepo {
  findById(id: string): ApprovalRow | undefined;
  updateState(id: string, state: ApprovalState): void; // 无 Witness、无 Fence 约束
}
class ApprovalService {
  constructor(private repo: ApprovalRepo, private policy: PolicyEngine, private grantRepo: GrantRepo) {}
  decide(actor: AuthPrincipal, approvalId: string, decision: 'approve' | 'deny'): Promise<ApprovalRecord>;
}
```

### 形态 B（选定）可变状态唯一 Owner 映射

| 可变状态 | 物理媒介 | 唯一写入 Owner（形态 B） | 其他层访问方式 |
| --- | --- | --- | --- |
| 主密钥环与已用回调防重放集合 | 进程私有内存（`close()` 清零）+ `0600` 密钥文件 | `SecretsVault` | 仅调 `seal`/`open`/`signToken`/`verifyToken` |
| `users` / `user_sessions` / `invite_codes` + `HostRevocationFence` 引用计数 Map | 主 SQLite + `SecurityKernel` 私有内存 | `SecurityKernel` | 仅经认证与凭证签发方法，绝不直接改计数 Map |
| `mount-allowlist.json` 元数据签名缓存 | `MountConfinementPolicy` 实例私有内存 | `MountConfinementPolicy` | 仅调 `resolveContainerMounts` / `canBrowseHostPath` |
| `grants` + `approvals` | 主 SQLite（触发器保护） | `ApprovalLedger` | L5/L2/L1 仅调状态机方法或 `ApprovalDispatchPort` |
| `idempotency_keys` | 主 SQLite | `IdempotencyLedger` | 仅调同步事务包装 `runIdempotent` |

---

## 三、Deletion Test（逐层删除检验）

对所有候选中间抽象执行删除检验（原则：**删掉它后复杂度消失则必删；复杂度扩散到多调用方才保留**）：

| 候选中间层 | 若删掉它，复杂度去向？ | 结论 |
| --- | --- | --- |
| `UserRepo` / `GrantRepo` / `ApprovalRepo` / `IdempotencyRepo` | 复杂度**直接消失**（原为 1:1 单调用方 SQL 转发层，删掉后 SQL 收敛在唯一状态 Owner 内部） | **删除** |
| 通用 `PolicyEngine` 规则解释器 | 复杂度**直接消失**（YiDot 8 条不变量固定且需编译期穷尽校验，规则引擎反增不确定性） | **删除** |
| 独立 `GrantStore` 类 | 删掉并入 `ApprovalLedger` 后，`revokeGrant` 级联取消关联 `approvals` 成为单 Owner 单事务，跨模块协调复杂度**消失** | **删除（并入 `ApprovalLedger`）** |
| 独立 `HostExecutionPolicy` 单例模块 | 删掉并入 `SecurityKernel` 后，用户活体查库与引用计数撤销栅栏合为一体，消除模块全局变量与传参遗漏风险 | **删除（并入 `SecurityKernel`）** |
| 独立 `WebSocketOriginGuard` 类 | 删掉并入 `SecurityKernel.verifyWebSocketUpgrade` 纯函数，减少无状态胶水类 | **删除** |
| OpenDot `validateAdditionalMounts` 兼容包装器 | 复杂度**直接消失**（纯单调用方字段裁剪转发） | **删除** |
| OpenDot 7 张散落 MCP 审批/决策/取消代际表 | 由 `approvals` + `idempotency_keys` + `sessions.fence_epoch` 完全覆盖，复杂度**直接消失** | **删除** |
| `SecretsVault` | 删掉后 AAD 编码、IV 生成、Tag 校验与密钥清零将扩散到 L1/L2/L6/L7 全部调用方 | **保留（深度模块）** |
| `IdempotencyLedger` | 删掉后事务内查重/摘要比对/`409` 逻辑将扩散到审批、创建 Workspace、调度等所有写路由 | **保留（深度模块）** |
| `DeviceDispatchTransport` 抽象基类 | 删掉抽象基类，仅保留 1 个 4 行 TypeScript 接口 Seam（遵循 `ADR-0001` D2） | **降格为纯接口 Seam** |

---

## 四、选定方案（形态 B）完整类型定义、公开签名与模块布局

### 1. `@yidot/protocol` 共享契约补齐（消除 L5 ↔ L6 胶水）

```ts
// packages/protocol/src/ids.ts（增量）
/** 严格 24 字符规范 UTC ISO-8601 时间戳（保证 SQLite 字典序与时间序完全等价） */
export const UtcIsoTimestampSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'Must be canonical UTC ISO-8601')
  .brand<'UtcIsoTimestamp'>();
export type UtcIsoTimestamp = z.infer<typeof UtcIsoTimestampSchema>;
export const toUtcIsoTimestamp = (date: Date = new Date()): UtcIsoTimestamp =>
  UtcIsoTimestampSchema.parse(date.toISOString());

// packages/protocol/src/approvals.ts（从 L5 上移共享，零循环依赖）
export interface ApprovalDispatchPort {
  claimDispatch(input: {
    readonly approvalId: ApprovalId;
    readonly sessionId: SessionId;
    readonly parametersDigest: Sha256Hex;
    readonly fenceEpoch: FenceEpoch;
    readonly dispatchOwner: string;
  }): 'claimed' | 'not_approved' | 'stale_fence';
  completeDispatch(input: {
    readonly approvalId: ApprovalId;
    readonly resultCiphertext: string;
    readonly resultDigest: Sha256Hex;
  }): void;
  markUncertain(input: {
    readonly approvalId: ApprovalId;
    readonly reason: string;
  }): void;
}
```

### 2. `packages/core/src/security/types.ts` 核心品牌、判别联合与凭证契约

```ts
import { z } from 'zod';
import type {
  ApprovalId,
  ApprovalOperation,
  ApprovalState,
  ChannelAccountId,
  DotId,
  FenceEpoch,
  GoalId,
  GrantId,
  HandoffId,
  McpServerId,
  MemoryId,
  Permission,
  ProviderId,
  RequestId,
  RoomId,
  ScheduleId,
  SessionId,
  Sha256Hex,
  TurnId,
  UserId,
  UserRole,
  UserStatus,
  UtcIsoTimestamp,
  WorkspaceId,
} from '@yidot/protocol';

// 仅在 packages/core/src/security 内部使用的不可伪造凭证符号（严禁从 index.ts 导出）
export const AUTH_WITNESS_CAP: unique symbol = Symbol('YiDotAuthWitness');
export const HOST_EXEC_WITNESS_CAP: unique symbol = Symbol('YiDotHostExecWitness');
export const STOP_ONLY_WITNESS_CAP: unique symbol = Symbol('YiDotStopOnlyWitness');
export const MOUNT_PLAN_WITNESS_CAP: unique symbol = Symbol('YiDotMountPlanWitness');

export const SealedEnvelopeSchema = z
  .string()
  .regex(/^v1:[A-Za-z0-9_-]{1,32}:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]*$/)
  .brand<'SealedEnvelope'>();
export type SealedEnvelope = z.infer<typeof SealedEnvelopeSchema>;

export const SecretPurposeSchema = z.enum([
  'provider.api_key',
  'channel.credentials',
  'mcp.secrets',
  'workspace.env',
  'approval.arguments',
  'approval.result',
  'telemetry.credentials',
]);
export type SecretPurpose = z.infer<typeof SecretPurposeSchema>;

export interface SecretAadContext {
  readonly ownerUserId: UserId | 'system';
  readonly recordId: string;
  readonly purpose: SecretPurpose;
}

export type TokenPurpose = 'browser.session' | 'machine.callback';

export type AccessSurface = 'http' | 'ws' | 'channel' | 'tool_ipc';

export interface AuthPrincipal {
  readonly userId: UserId;
  readonly role: UserRole;
  readonly status: UserStatus;
  readonly permissions: ReadonlySet<Permission>;
  readonly authSessionId: string;
  readonly surface: AccessSurface;
}

export type ResourceTarget =
  | { readonly kind: 'workspace'; readonly id: WorkspaceId }
  | { readonly kind: 'session'; readonly id: SessionId }
  | { readonly kind: 'memory'; readonly id: MemoryId }
  | { readonly kind: 'schedule'; readonly id: ScheduleId }
  | { readonly kind: 'goal'; readonly id: GoalId }
  | { readonly kind: 'room'; readonly id: RoomId }
  | { readonly kind: 'handoff'; readonly id: HandoffId }
  | { readonly kind: 'approval'; readonly id: ApprovalId }
  | { readonly kind: 'grant'; readonly id: GrantId }
  | { readonly kind: 'dot'; readonly id: DotId }
  | { readonly kind: 'mcp_server'; readonly id: McpServerId }
  | { readonly kind: 'provider'; readonly id: ProviderId }
  | { readonly kind: 'channel_account'; readonly id: ChannelAccountId };

export type ResourceAction = 'read' | 'modify' | 'delete' | 'change_dot' | 'decide';

export interface AuthorizedResource<TKind extends ResourceTarget['kind'] = ResourceTarget['kind']> {
  readonly [AUTH_WITNESS_CAP]: true;
  readonly kind: TKind;
  readonly resourceId: Extract<ResourceTarget, { readonly kind: TKind }>['id'];
  readonly ownerUserId: UserId;
  readonly actor: AuthPrincipal;
  readonly action: ResourceAction;
}

export interface HostExecutionWitness {
  readonly [HOST_EXEC_WITNESS_CAP]: true;
  readonly ownerUserId: UserId;
  readonly verifiedAt: UtcIsoTimestamp;
  readonly revocationEpoch: number;
}

export interface StopOnlyWitness {
  readonly [STOP_ONLY_WITNESS_CAP]: true;
  readonly ownerUserId: UserId;
  readonly sessionId: SessionId;
  readonly actorUserId: UserId;
}

export interface VerifiedMountSpec {
  readonly realHostPath: string;
  readonly containerTargetPath: string; // 恒以 /workspace/extra/<relative> 开头
  readonly readonly: boolean;
}

export interface VerifiedMountPlan {
  readonly [MOUNT_PLAN_WITNESS_CAP]: true;
  readonly mounts: readonly VerifiedMountSpec[];
  readonly allowlistDigest: Sha256Hex;
  readonly validatedAt: UtcIsoTimestamp;
}

export interface ExecutionContextTag {
  readonly origin: 'human_turn' | 'schedule' | 'subtask' | 'goal';
  readonly workspaceId: WorkspaceId;
  readonly isHomeWorkspace: boolean;
  readonly isDefaultDot: boolean;
  readonly turnId?: TurnId;
}

export interface GrantRecord {
  readonly grantId: GrantId;
  readonly ownerUserId: UserId;
  readonly scopeKind: 'session' | 'handoff' | 'workspace';
  readonly scopeId: string;
  readonly allowedTools: readonly string[];
  readonly maxCalls: number;
  readonly callsUsed: number;
  readonly revision: number;
  readonly expiresAt: UtcIsoTimestamp;
  readonly revokedAt: UtcIsoTimestamp | null;
  readonly createdAt: UtcIsoTimestamp;
}

export interface ApprovalRecord {
  readonly approvalId: ApprovalId;
  readonly ownerUserId: UserId;
  readonly sessionId: SessionId;
  readonly grantId: GrantId | null;
  readonly operation: ApprovalOperation;
  readonly targetDescriptor: string;
  readonly sourceRuntime: 'coding' | 'durable';
  readonly sourceKey: string;
  readonly parametersDigest: Sha256Hex;
  readonly fenceEpoch: FenceEpoch;
  readonly state: ApprovalState;
  readonly createdAt: UtcIsoTimestamp;
  readonly expiresAt: UtcIsoTimestamp;
  readonly decidedAt: UtcIsoTimestamp | null;
  readonly dispatchedAt: UtcIsoTimestamp | null;
  readonly dispatchOwner: string | null;
  readonly settledAt: UtcIsoTimestamp | null;
  readonly resultDigest: Sha256Hex | null;
  readonly resolution: string | null;
}

/** L6 远端设备传输 Seam（ADR-0001 D2：仅留窄接口，首版不写重型设备实现） */
export interface DeviceDispatchTransport {
  dispatch(input: {
    readonly deviceId: string;
    readonly capability: string;
    readonly resourcePath: string;
    readonly args: Record<string, unknown>;
    readonly signal: AbortSignal;
    readonly markDispatched: () => void;
  }): Promise<{ readonly payload: unknown }>;
}

/** 编译期禁止在同步 SQLite 事务内传入异步 Promise 回调（消灭 Probe 2.1b 事件循环死锁） */
export type SyncResult<T> = T extends PromiseLike<unknown> ? never : T;
```

### 3. 5 个深度模块公开签名与 7 文件布局

| 文件（`packages/core/src/security/`） | 核心公开签名 | 预估行数 |
| --- | --- | ---: |
| `types.ts` | 全部品牌、Witness 接口、Zod 行解析 Schema、`DeviceDispatchTransport` Seam | `~260` |
| `crypto-vault.ts` | `SecretsVault`: `seal(aad, value) -> SealedEnvelope`、`open(aad, envelope, schema) -> T`、`signToken(purpose, payload, ttlMs) -> string`、`verifyToken(purpose, token, schema) -> T`、`verifyHmacSignature(purpose, payloadBytes, signatureHex) -> boolean`、`close(): void` | `~220` |
| `auth-and-acl.ts` | `SecurityKernel`: `authenticateCookie(cookieHeader, surface)`、`verifyWebSocketUpgrade({ originHeader, cookieHeader, allowedOrigins })`、`verifyMachineCallback({ method, pathWithQuery, rawBody, timestamp, signature })`、`authorizeResource(actor, target, action)`、`authorizeMemoryWrite(actor, ctx)`、`authorizeOwnerProfile(actor, ctx, expectedTurnId)`、`acquireHostExecutionWitness(ownerUserId)`、`withHostPrivilegeRevocation(userId, drainFn)`、`authorizeStopOnly(actor, sessionId)` | `~340` |
| `mount-confinement.ts` | `MountConfinementPolicy`: `resolveContainerMounts(rawMounts, { isHomeWorkspace }) -> VerifiedMountPlan`、`canBrowseHostPath(candidatePath) -> boolean` | `~280` |
| `idempotency-ledger.ts` | `IdempotencyLedger`: `runIdempotent<T>({ ownerUserId, scope, requestId, payloadDigest, responseSchema, execute: () => SyncResult<T> }) -> { response: T; deduplicated: boolean }` | `~170` |
| `approval-ledger.ts` | `ApprovalLedger implements ApprovalDispatchPort`: `issueGrant(...)`、`revokeGrant(...)`、`proposeApproval(...)`、`getApproval(...)`（纯只读）、`listSessionApprovals(...)`（纯只读）、`decideApproval(witness, req)`、`readDecryptedArguments(approvalId, ownerUserId, schema)`、`claimDispatch(...)`、`completeDispatch(...)`、`markUncertain(...)`、`executeWithClaim({ ..., dispatchFn })`、`cancelApprovalsForScope(witness, scope)` | `~360` |
| `index.ts` | `packages/core/src/security` 唯一公开出口（严禁导出私有 Witness 符号，仅导出类与类型） | `~90` |
| **合计** | **7 文件，单文件均 `<= 360` 行，零全局单例，零 `as`/`any`** | **`~1,720`** |

*(注：若实现期 `approval-ledger.ts` 逼近 370 行，可内拆纯私有 SQL 映射文件 `approval-codec.ts`（不经 `index.ts` 导出），保持单公开 Owner 与 `<= 350` 行/文件。)*

---

## 五、状态转移与不可破坏不变量列表

### 1. 统一 `Approval` 与 `HostRevocationFence` 状态机

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> approved : owner 显式批准（匹配 parametersDigest 且 now < expiresAt）
    pending --> denied : owner 拒绝
    pending --> cancelled : 过期 / Session Abort / Grant 撤销 / StopOnly
    approved --> dispatching : BEGIN IMMEDIATE 独占抢占（匹配 parametersDigest + fence_epoch + now < expiresAt）
    approved --> denied : 派发前 owner 拒绝
    approved --> cancelled : 派发前过期 / Session Abort / Grant 撤销 / StopOnly
    dispatching --> completed : 收到外部回执并校验 resultDigest 与 AAD 落盘
    dispatching --> uncertain : 进程崩溃 / 断连 / 超时 / 中止 / 非法回执
    denied --> [*]
    cancelled --> [*]
    completed --> [*]
    uncertain --> [*]
```

```mermaid
stateDiagram-v2
    [*] --> Open : activeRevocations = 0
    Open --> Fenced : withHostPrivilegeRevocation(+1) [禁止新 Host 执行]
    Fenced --> Fenced : 并发第二次撤销(+1) / 首撤销完成(-1, 仍 > 0)
    Fenced --> Open : 全部并发撤销 drain 完成(-1 -> 0) [仍须查库 role=admin && status=active]
```

### 2. L6 不可破坏系统不变量（`INV-L6-01` – `INV-L6-10`）

| 编号 | 不变量陈述 | 强制层（四层防线） |
| --- | --- | --- |
| **INV-L6-01** | **零 Admin 跨 Owner 旁路 + `404` 防枚举**：`authorizeResource` 严格要求 `resource.ownerUserId === actor.userId`；无权与不存在统一抛相同 `404 NOT_FOUND` | `SecurityKernel`（HTTP/WS/IM/Tool 四面同源） |
| **INV-L6-02** | **Home Workspace 不可删、不可迁移 Dot**：`is_home === 1` 的 Workspace 拒绝 `delete` 与 `change_dot`（抛 `403 HOME_WORKSPACE_IMMUTABLE`） | `SecurityKernel` + SQLite 唯一索引 |
| **INV-L6-03** | **Host 执行活体查库 + 引用计数撤销栅栏**：`acquireHostExecutionWitness(ownerUserId)` 每次执行前查库 `role === 'admin' && status === 'active'` 且 `activeRevocations === 0` | 编译期 `HostExecutionWitness` + `SecurityKernel` |
| **INV-L6-04** | **Mount Allowlist Fail-Closed + 运行前实时复验**：缺失/损坏 `mount-allowlist.json` 一律拒绝；每次 `docker run` 前实时重验并产出 `VerifiedMountPlan` | 编译期 `VerifiedMountPlan` + `MountConfinementPolicy` |
| **INV-L6-05** | **先落标后外发，越线异常必入 `uncertain`**：外部字节离境前必须独占赢得 `approved -> dispatching`；崩溃/断连/超时/非法回执一律入 `uncertain` 终态且绝不重放 | `ApprovalLedger` + SQLite `trg_approvals_state_transition` / `trg_approvals_dispatch_fence` |
| **INV-L6-06** | **审批意图、派发身份与结果回执数据库级不可变**：SQLite `BEFORE UPDATE` 触发器锁死意图、首次派发身份与首次结果密文 | Schema v1/v2 4 个审批触发器 |
| **INV-L6-07** | **只读注解不免审、模型文本无审批效力**：`proposeApproval` 忽略 `readOnlyHint`；`decideApproval` 仅允许认证人类 `AuthPrincipal` 经 HTTP/WS 触发 | `ApprovalLedger` + 入口路由隔离 |
| **INV-L6-08** | **Stop-Only 最小撤销权**：用户被降权/停用后仍可获取 `StopOnlyWitness` 终止本人名下活跃 Run/Approval，但无法读正文、调模型或执行工具 | `SecurityKernel.authorizeStopOnly` + L5 `StopOnlyDurableSession` |
| **INV-L6-09** | **单射 AAD 密文绑定与版本信封**：所有静态密文强制绑定 `JSON.stringify(['v1', keyId, ownerUserId, recordId, purpose])` 作为 AES-256-GCM AAD，96-bit CSPRNG IV，`<= 256 KiB` | `SecretsVault` |
| **INV-L6-10** | **同步事务零 `await` 幂等与严格 UTC 过期比较**：`IdempotencyLedger` 编译期拒绝 `PromiseLike` 回调；所有 `expires_at` 强制 24 字符 `UtcIsoTimestamp` | `SyncResult<T>` + `UtcIsoTimestamp` Zod 品牌 |

---

## 六、路线止损、二/三阶效应推演与最强反对者反面证伪

### 1. 路线止损（主动推翻过度设计）
1. **收回“所有读接口都必须走逐行 Witness”的过度仪式**：单资源写/删/裁决/宿主执行强制 Witness；列表查询（如 `listWorkspaces`、`listApprovals`）只需以 `principal.userId` 作为 `WHERE owner_user_id = ?` 过滤条件，避免无意义的 N 次对象包装。
2. **收回“通用异步 `IdempotencyLedger`”方案**：若允许异步回调在 `BEGIN IMMEDIATE` 内执行，必然重演 L5 原型 A（Probe 2.1b）的 5 秒事件循环自死锁。强约束 `IdempotencyLedger` 仅包纯同步主库事务；凡涉外部异步副作用一律走 `ApprovalLedger` 两阶段状态机。
3. **收回“L5 与 L6 各自声明一份派发接口再写 Adapter”**：直接把 `ApprovalDispatchPort` 上移 `@yidot/protocol`，`ApprovalLedger implements ApprovalDispatchPort` 零胶水直连。

### 2. 二阶与三阶效应推演

| 维度 | 二阶效应（直接工程后果） | 三阶效应（跨切片与长期演化影响） |
| --- | --- | --- |
| **并发** | 所有 L6 DB 事务均为亚毫秒同步 `BEGIN IMMEDIATE`；引用计数 `HostRevocationFence` 支持多管理员并发撤销 | 消灭全服事件循环写锁死锁；WS/HTTP/Durable/Coding 并发争抢同一 `Approval` 时严格至多 1 个胜出者 |
| **测试难度** | 零全局单例 + 显式注入 `DatabaseContext` / `Clock` / `allowlistPath` | 全部 L6 测试可在 `:memory:` SQLite 上并行毫秒级执行，无需 `vi.mock` 或跨用例重置全局状态 |
| **后续切片耦合** | L2（`McpClient`）、L3（`MemoryService`/`OwnerProfileService`）、L4（`CodingProcessLauncher`）、L5（`zod-tool-bridge`）均只依赖 L6 窄接口与 Witness | 杜绝 OpenDot 式的 `await import('../runtime-config.js')` 动态导入破环黑科技；新增受保护资源类型时 TypeScript 穷尽检查自动标红遗漏处 |
| **长期维护成本** | 密码信封内置 `keyId` 版本头；`DeviceDispatchTransport` 留窄接口 Seam | 未来主密钥轮转（应对 NIST SP 800-38D $2^{32}$ 上限）与远端设备审批扩展无需改表结构或重推翻 L6 契约 |

### 3. 最强反对者反面证伪（7 组边界攻击反例与硬回应）

| 反例编号 | 最强反对者攻击路径 | 原始朴素设计为何会崩？ | 本设计硬防御与残余边界声明 |
| --- | --- | --- | --- |
| **C1：跨租户密文替换 + AAD 拼接碰撞** | 攻击者把用户 `ab` 记录 `c` 的密文换到用户 `a` 记录 `bc`，或把 `provider.api_key` 密文换入 `approval.arguments` | `${owner}:${record}:${purpose}` 拼接非单射；无 AAD 加密路径（如 OpenDot `runtime-config.ts:738`）允许任意置换 | `SecretsVault` 强制使用单射 `JSON.stringify(['v1', keyId, ownerUserId, recordId, purpose])` 作为 AAD，并消灭一切无 AAD 加密函数 |
| **C2：非 UTC 偏移时间戳绕过过期门禁** | 注入 `expires_at = '2026-12-20T09:00:00+08:00'`（实际已过期 7 小时）而 SQLite 字符串比较大于 `'...08:00:00.000Z'` | SQLite `TEXT` 比较不懂时区偏移，导致过期审批被非法派发 | 品牌类型 `UtcIsoTimestamp` 正则锁死 `YYYY-MM-DDTHH:MM:SS.sssZ`；非 UTC 输入在边界立即 `400 VALIDATION_FAILED` |
| **C3：Mount Allowlist 到 `docker run` 间 TOCTOU 换链** | 本机同权限进程在 `realpathSync` 后、`docker run` 前把挂载目录替换为指向 `~/.ssh` 的符号链接 | Node 无法向外部 `docker` CLI 透传 `openat2(RESOLVE_BENEATH)` 文件描述符 | (1) 每次 `docker run` 前实时重验不缓存 verdict；(2) 使用 `--mount type=bind,source=<canonical>,target=...,readonly` 替代易注入的 `-v`；(3) 诚实建档残余边界：若宿主机已有同 UID 本地写攻击者可并发篡改允许根目录，属 OS 主机失陷边界而非单进程防护范围 |
| **C4：双重并发 Host 撤销提前解栅栏** | 管理员 A 降权触发撤销 1、管理员 B 停用触发撤销 2；撤销 1 先结束清除布尔 `Set` 导致撤销 2 排干期间新 Host 进程偷跑 | OpenDot 布尔 `Set<string>` 不记录并发深度，且 `(!owner.id \|\| ...)` 漏传 ID 时静默放行 | `activeRevocations` 引用计数（`+1`/`-1` in `finally`）+ 必传品牌 `UserId`；任一撤销未排干前计数 `> 0` 持续阻断 |
| **C5：只读工具欺骗 / 跨审批重放 / 派发后 `SIGKILL`** | 恶意 MCP 报 `readOnlyHint: true`；复用旧 `requestId` 批另一审批；`claimDispatch` 后进程被 `SIGKILL` | 信任工具元数据或跨审批共享未绑定摘要的请求键；崩溃后自动重放导致外部双执行 | 忽略 `readOnlyHint`；`IdempotencyLedger` 绑定 `sha256({ approvalId, parametersDigest, decision })` 冲突报 `409`；`claimDispatch` 先赢 `approved -> dispatching` + L5 恢复将旧 `fence_epoch` `dispatching` 原子收敛为 `uncertain` 终态 |
| **C6：CSWSH（含 `Origin: null`）与机器回调重放** | 沙箱 iframe 发 `Origin: null` 携带有效 Cookie 建 WS；截获机器回调 HMAC 5 分钟后改 `POST` 重放 | 正则/子串匹配绕过或放行缺失/`null` Origin；回调未绑方法/时间戳/防重放窗口 | `verifyWebSocketUpgrade` 拒绝缺失及 `null` Origin，仅精确比对规范化白名单 + `SameSite=Lax`；`verifyMachineCallback` 使用域隔离独立密钥签 `canonical([ts, method, pathWithQuery, sha256(body)])`，拒超 `60s` 偏移并在有界重放窗中拦截重复签名 |
| **C7：Admin Home Prompt 注入越权 + 403/404 枚举** | 网页内容注入指令让 Admin 的 Home Dot 访问 Member 的 `Workspace`/`Schedule` 并探测不存在的 UUID | 给 `admin` 放开全库读权限，或对他人资源返回 `403`、不存在返回 `404` 形成存在性预言机 | `authorizeResource` 无任何 `admin` 跨 owner 旁路；他人资源与不存在资源统一抛完全相同的 `404 NOT_FOUND` |

---

## 七、可机器执行的外部验收测试清单（后续实现阶段准入门槛）

进入 `packages/core/src/security` 编码阶段时，须先按 TDD 落地以下 5 类测试并全部通过 `npm run check`：

1. **静态与编译期负向类型测试（`packages/core/tests/security-typestate.typecheck.test.ts`）**
   - `@ts-expect-error` 证明外部代码无法伪造 `AuthorizedResource`、`HostExecutionWitness`、`VerifiedMountPlan`、`StopOnlyWitness`（因私有 Symbol 未导出）；
   - `@ts-expect-error` 证明向 `IdempotencyLedger.runIdempotent({ execute: async () => ... })` 传入 `async` 回调编译报错；
   - `@ts-expect-error` 证明裸字符串无法直接作为 `UtcIsoTimestamp` 或 `SealedEnvelope` 传入。
2. **密码学与传输对抗套件（`packages/core/tests/crypto-and-auth.test.ts`）**
   - AAD 单射碰撞测试：`("ab", "c")` 密文绝不可被 `("a", "bc")` 解密；跨 `purpose`、跨 `ownerUserId`、篡改 1 bit 密文/Tag/IV 均解密失败；超 `256 KiB` 拒封；`close()` 后密钥缓冲全零化；
   - Cookie 篡改/过期/签名伪造拒绝；CSWSH 缺失 `Origin`、`Origin: null`、`https://trusted.local.evil.com` 均拒绝；机器回调改方法/改路径/改 body/超 `60s` 偏移/同窗重放均拒绝。
3. **四面同源 ACL、`Host` 并发撤销与 `StopOnly` 矩阵（`packages/core/tests/acl-and-host-fence.test.ts`）**
   - 覆盖 `http`/`ws`/`channel`/`tool_ipc` 4 入口 × `{owner, otherMember, adminCrossOwner, disabledUser, missingResource}`：验证 `admin` 跨 owner 统一返回 `404 NOT_FOUND`、Home Workspace 删除/换 Dot 返回 `403 HOME_WORKSPACE_IMMUTABLE`；
   - 并发双重 `withHostPrivilegeRevocation` 交叉完成，验证第 1 个结束后、第 2 个结束前 `acquireHostExecutionWitness` 仍持续拒绝；
   - 降权/停用后 `authorizeStopOnly` 仍成功签发 `StopOnlyWitness` 并能取消在途审批，但无法触发 `decideApproval` 或 `acquireHostExecutionWitness`。
4. **Mount 路径限域与畸形输入测试（`packages/core/tests/mount-confinement.test.ts`）**
   - 缺失/损坏 `mount-allowlist.json` fail-closed；穿透符号链接/Windows Junction 到 `~/.ssh`/`.env`/`dataDir`/`docker.sock` 全部拒绝；最具体根目录优先级（父目录 RW、子目录 RO -> 子目录强制 RO）；非 Home Workspace 强制只读；容器目标路径重叠（`a` 与 `a/b`）、`..`、控制字符、未知字段全部原子拒收。
5. **审批状态机、`IdempotencyLedger` 并发与 `fast-check` 属性测试（`packages/core/tests/approval-and-idempotency.test.ts`）**
   - 纯读方法 `getApproval`/`listSessionApprovals` 零数据库写入（校验 SQLite `total_changes` 不变）；
   - 非 UTC 时间戳拒绝；过期 `pending`/`approved` 在决策或派发前收敛至 `cancelled`；
   - `executeWithClaim` 在回调抛错/中止/超时/返回非法摘要时一律收敛至 `uncertain` 终态，后续重试绝不二次触发外部回调；
   - `revokeGrant` 原子取消绑定 `grant_id` 的 `pending`/`approved` 并置 `dispatching` 为 `uncertain`，且零波及无关 Grant；
   - 固定种子 `fast-check`（`N >= 500`）交错执行 `propose`/`decide`/`claim`/`complete`/`fail`/`revokeGrant`/`cancelScope`/`expire`，断言与 Reference Oracle 零偏离、SQLite 触发器零绕过。

---

## 八、Slice 5C 实施同步记录

- **WebSocket 活体鉴权复验**（[auth-helpers.ts](file:///d:/Yi/Desktop/YiDot/packages/core/src/security/auth-helpers.ts)、[auth-and-acl.ts](file:///d:/Yi/Desktop/YiDot/packages/core/src/security/auth-and-acl.ts)、[gateway.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/http/gateway.ts)）：新增 `SecurityKernel.assertAuthSessionActive(principal)`。每次 `broadcastStreamEvent` 与入站 WS 命令（`subscribe`/`ping`）均复验 Cookie 会话未撤销且用户处于 `active` 状态；`POST /api/auth/logout` 同步调用 `disconnectAuthSession` 立即断开既有 WS；鉴权失败以 `4401` 关闭并返回真实 `YiDotError.code`（`UNAUTHORIZED` / `NOT_FOUND`），消除误报 `VALIDATION_FAILED`。
- **关联资源防枚举与归属收敛**（[resource-resolver.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/http/resource-resolver.ts)、[room-service.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/rooms/room-service.ts)）：`workspace.dotId`、`goal.sessionId`、`schedule.sessionId/goalId`、`handoff.targetDotId/sourceMessageId` 全量经统一解析入口校验存在性、归属与工作区匹配，跨用户 ID 统一按 `404 NOT_FOUND` 防枚举；`handoff` 使用真实 `computeSessionConfig` 生成配置指纹，移除 `'0'.repeat(64)` 占位。
- **Workspace 删除安全停机**：`DELETE /api/workspaces/:id` 保留 Home `403 HOME_WORKSPACE_IMMUTABLE` 不变量，删除非 Home 工作区前先中止/停稳其下 coding 会话并销毁 durable 句柄与存储文件。
