# DESIGN-L7：`packages/core/src/observability` 可观测、不可变审计与诚实用量账本架构设计

- **状态**：`Proposed`（纯架构设计，待用户确认后进入业务实现）
- **关联契约**：[`ARCH-CONTRACT.md`](./ARCH-CONTRACT.md)（L7：`INV-L7-03..05`）· [`GLOSSARY.md`](./GLOSSARY.md) · [`ADR-0001-scope.md`](./ADR-0001-scope.md)（D5/D7）· [`design-l6-security.md`](./design-l6-security.md) · [`AGENTS.md`](../AGENTS.md)
- **依赖方向**（[check-boundaries.mjs](file:///d:/Yi/Desktop/YiDot/scripts/check-boundaries.mjs#L25) 强制）：`packages/core/src/observability` 仅允许依赖 `@yidot/protocol`、`zod`、`pino`、Node 24 内置模块及 `../db/index.js`（严禁依赖 `security`/`capabilities`/`memory`/`prompt`/`runtime-durable`/`server`）。
- **硬门禁**：单文件 `<= 400` 行告警 / `<= 600` 行失败；仅使用 `zod` 单一校验库；零 `any`、零 `as`、零 `!`、零同步 `child_process`、零全局单例 `TracerProvider` 或 `bind*Database`。

---

## LOD-0：核心裁决总览

| 维度 | 选定结论 |
| --- | --- |
| **问题本质（`/reframe` 校准）** | 非商业全栈 APM 探针，而是**零反压字节有界遥测、只追加不可变审计与单调诚实用量账本（Fail-Open Byte-Bounded Telemetry, Append-Only Audit & Monotonic Usage Ledger）**。 |
| **选定形态** | **形态 B：零重型 OTel/Langfuse SDK 树，原生 OTLP/HTTP JSON + 4 个深度单主模块**（`StructuredLogger`、`AuditSink`、`UsageStore`、`OtlpTraceExporter` + `types.ts` + `index.ts`，共 6 文件，预估 `~980` 行）。 |
| **删除检验结果** | 彻底砍除 8 个 `@opentelemetry/*` 与 `@langfuse/*` 厂商包、`MessageFeedbackScoreQueue`、全局 `AsyncLocalStorage` Tracer 注册表与独立 `UsageRepo`/`AuditRepo` 转发层。 |
| **消灭 OpenDot 缺陷** | 用 Node 24 原生 `fetch()` + `AbortController` 取代不可中断的官方 Exporter（根治 `host-observability.ts:86-99` 挂起 Socket 泄漏与永久熔断无自愈）；用单调防覆写 SQL Upsert 根治 `dacfc64` `cost_usd` 被二次回调清零回归；拟通过增量迁移 Schema v3 为 `audit_events` 增加数据库级只追加触发器。 |

---

## 一、`/reframe` 概念校准与专家术语表

### 1. 问题形态消歧（避免按错误品类建模）

| 候选问题形态 | 核心标志词 | 可观测判别信号 | 是否匹配 YiDot L7 |
| --- | --- | --- | --- |
| 商业全栈 APM / 调试录屏器 | **Auto-Instrumentation APM** | 引入进程级 monkey-patch、自动捕获 HTTP body / SQL 参数 / Prompt 正文 / 工具输出 | **否**：直接击穿 `INV-L7-05` 隐私默认拒绝白名单，并拖入数万行间接依赖 |
| 业务权威事件总线 | **Reliable Event Pipeline** | 遥测发送失败触发业务重试、队列满时反压阻塞主链路 | **否**：违背 `INV-L7-03` 严格 Fail-Open，采集端宕机绝不可拖垮本地 Agent |
| **有界脱敏观测与不可变存证内核** | **Fail-Open Bounded Telemetry + Append-Only Audit + Honest Ledger** | 审计与用量落在主 SQLite 强一致表；日志走 `pino` JSON-Lines；可选外发 Trace 仅允许白名单元数据、按真实 UTF-8 字节封顶（`<= 64 KiB`）、单在途可中止、三态熔断自愈 | **是（选定）**：完整覆盖 `INV-L7-03..05` 与 `ADR-0001` D5/D7 |

### 2. 8 个核心专家术语（按架构影响力排序）

| 排名 | 专家术语 | 单句精准含义 | 映射 YiDot L7 部件 | 经核验权威出处 | 解锁的工程指令 |
| --- | --- | --- | --- | --- | --- |
| 1 | **Fail-Open Telemetry & Drop-Tail Load Shedding**（开路降级与尾丢弃削峰） | 观测通道过载、超时或故障时主动丢弃新数据并递增可观测丢弃计数，绝不向主业务抛错或施压。 | `OtlpTraceExporter`（`INV-L7-03`） | Google SRE Book（Overload / Graceful Degradation）；OpenDot `host-observability.ts:58-85` | 要求 `enqueue()` 同步无抛错返回布尔值，满载只增 `dropped` |
| 2 | **Byte-Bounded Queue Budget**（真实字节有界队列） | 按序列化后实际 UTF-8 字节数（叠加批次数）双重封顶内存，而非仅按对象条数计数。 | `OtlpTraceExporter`（`<= 65,536 B`, `<= 64` 批） | `ADR-0001` D5（遥测内存 `<= 64 KiB`） | 要求入队前先编码并检查 `queuedBytes + batchBytes <= maxQueuedBytes` |
| 3 | **Abortable Single-In-Flight Transport + Half-Open Circuit Breaker**（可中止单在途传输与半开熔断器） | 每次外发绑定 `AbortController` 硬超时真实断开挂起 Socket；故障跳闸后经冷却窗允许单次探测自愈。 | `OtlpTraceExporter` 状态机 | 对比 OpenDot `host-observability.ts:86-99` 无 Abort 句柄只能永久跳闸 | 要求单在途微任务泵 + 3s `AbortController` + 30s 冷却 `half_open` 探测 |
| 4 | **OTLP/HTTP JSON Proto3 Wire Mapping**（OTLP JSON 标准线格式映射） | `POST /v1/traces` (`application/json`)；`traceId`/`spanId` 必须十六进制编码、`kind`/`status.code` 必须整数、`int64`/`fixed64` 必须十进制字符串。 | `serializeOtlpTracePayload` | OpenTelemetry OTLP/HTTP JSON Specification（`opentelemetry.io`） | 要求不引入任何 `@opentelemetry/*` 包即可与任意标准 OTLP 后端互通 |
| 5 | **Allowlist-Only Attribute Projection**（默认拒绝白名单属性投影） | 仅显式声明的脱敏字段与 SHA-256 哈希允许进入日志与外发 Span，未声明字段一律丢弃。 | `SanitizedSpanSchema`（`.strict()`）+ `StructuredLogger`（`INV-L7-05`） | Privacy-by-Construction 默认拒绝原则 | 要求禁止黑名单正则拼凑，改为 Zod `.strict()` 白名单对象 |
| 6 | **Monotonic Non-Clobbering Upsert**（单调防覆写计量落库） | 对同一 `run_id` 的多次用量回报，已核实的 `priced` 费用与更大 Token 计数只能单调保留，严禁被后续缺失价格的回调降级回 `null/0`。 | `UsageStore.recordUsage` | 根治 OpenDot `dacfc64` 费用归零回归 | 要求在 SQL `ON CONFLICT(run_id) DO UPDATE` 内编码单调保护表达式 |
| 7 | **Queueing vs Service Time Separation**（排队时间与服务时间分离） | 严格区分请求在本地并发池/信号量等待耗时与真实外部模型网络耗时，防止把系统拥塞误判为模型慢。 | `queueWaitMs` vs `providerLatencyMs`（`INV-L7-04`） | 排队论（Little's Law / M/G/c）；OpenDot `docs/langfuse-node-observability.md:36-45` | 要求协议与 Span 字段强制拆分为两个独立数值，无单字段聚合 |
| 8 | **Append-Only Tamper-Evident Audit Log**（只追加防篡改审计日志） | 安全与治理事件表仅允许 `INSERT` 与脱敏只读查询，由数据库触发器拒绝一切历史行 `UPDATE` 与 `DELETE`。 | `AuditSink` + `audit_events`（Schema v3 触发器） | 安全审计日志不可变性标准（NIST SP 800-92） | 要求 `AuditSink` 不暴露修改/删除方法，且 DB 层 `BEFORE UPDATE/DELETE` `RAISE(ABORT)` |

### 3. 邻域借鉴与类比失效边界

| 邻域系统 | 可直接迁移的原语 | 类比失效处（不可照搬的边界） | 回归 YiDot 规范名词（[`GLOSSARY.md`](./GLOSSARY.md)） |
| --- | --- | --- | --- |
| **云原生分布式追踪**（OpenTelemetry / Jaeger） | 标准 OTLP/HTTP JSON 协议、W3C 128-bit `traceId` / 64-bit `spanId`、父子 Span 关联 | 分布式微服务需要 `AsyncLocalStorage` 自动透传与全量 Baggage 传播；YiDot 为单机显式控制流，应显式传递 `TraceContext`，消除全局静态 `TracerProvider` 泄漏 | `AuditEvent`、`Run`、`Turn` |
| **计费与清结算账本**（Stripe Metering / Cloud Billing） | 明确区分 `priced` 与 `unpriced`（绝不把未知价标 `0`）、按唯一 `run_id` 幂等单调更新 | 云厂商计费后台有离线对账管道补价；YiDot 仅在 Provider 真实回报或用户维护的显式费率核实后才标 `priced`，缺省诚实显示 `unpriced` | `UsageRecord`、`Provider`、`Run` |
| **Linux Auditd / SIEM** | 仅追加审计记录、统一结构化 `actor / action / resource / metadata`、拒绝正文入审计 | SIEM 允许外推全量原始载荷；YiDot 个人隐私优先，连本地 `audit_events` 也严禁记录明文 API Key、Cookie 或聊天正文 | `AuditEvent`、`User` |

### 4. 原需求未明示但必须前置治理的隐式盲区
1. **OTLP Proto3 JSON 的 `intValue` 编码陷阱**：OTLP JSON 规范要求 `AnyValue.intValue`（`int64`）与 `startTimeUnixNano`（`fixed64`）必须序列化为**十进制字符串**（如 `"1734680000000000000"`），而 `status.code` / `kind` 必须是**整数**；写错类型会导致标准 OTLP Collector（含 Grafana Tempo / Jaeger / Langfuse OTLP endpoint）直接 `400 Bad Request`。
2. **定时器的 `unref()` 防阻止进程退出**：熔断冷却或 `AbortController` 超时定时器若未调用 `timer.unref()`，在测试或短命 CLI 工具中会挂住 Node 事件循环。
3. **跨层凭据注入方向**：`OtlpTraceExporter` 需要外部端点鉴权头（如 `Authorization: Bearer ...`），但 `observability` 严禁依赖 `security`（[check-boundaries.mjs](file:///d:/Yi/Desktop/YiDot/scripts/check-boundaries.mjs#L25)）。正确做法是由 L1 组合根 `AppContext` 先用 L6 `SecretsVault` 解密 `telemetry.credentials`，再通过 `TelemetryExporterConfig.authHeader` 构造注入 L7，并在 `shutdown()` 释放引用。
4. **`pino` 默认序列化器泄漏敏感键**：即使调用方不小心传入包含 `authorization`/`apiKey`/`cookie`/`password`/`prompt`/`content` 的对象，`StructuredLogger` 也必须在构建时配置 `pino` `redact` 路径 + 出口白名单清洗，保证零意外泄露。

### 5. 用校准后术语重写 L7 Observability 子系统定义
> YiDot L7 Observability（`packages/core/src/observability`）是单宿主、零全局单例的**脱敏可观测与诚实计量内核**：它由显式注入的 `StructuredLogger`（白名单清洗的 `pino` JSON-Lines 日志器）、`AuditSink`（只追加、DB 触发器保护的 `audit_events` 存证器）、`UsageStore`（`run_id` 幂等、单调防覆写、诚实区分 `priced`/`unpriced` 的用量账本）与 `OtlpTraceExporter`（零 OTel SDK 依赖、严格白名单、64 KiB 字节有界、单在途 3s `AbortController`、三态熔断自愈的标准 OTLP/HTTP JSON 导出器）组成，严格强制 `INV-L7-03..05` 而不对业务主链路施加任何反压或耦合。

---

## 二、两套不同形态的设计方案对比与 Deep Modules 分析

### 方案对比总表

| 维度 | 形态 A：完整 `@opentelemetry/sdk-trace-base` + `LangfuseSpanProcessor` + 全局 Tracer | **形态 B（选定）：零 OTel SDK 树 + 4 个深度单主模块** |
| --- | --- | --- |
| **模块与依赖体积** | 引入 8 个 `@opentelemetry/*` / `@langfuse/*` 包、全局 `BasicTracerProvider`、多套 Processor/Exporter/ScoreQueue 包装 | **零外部 OTel/Langfuse 包**：仅 `pino` + Node 24 原生 `fetch`/`AbortController`/`node:crypto` + `DatabaseContext`（6 文件 `~980` 行） |
| **停机与中断控制** | 官方 HTTP Exporter 不支持传入每请求 `AbortSignal`，超时只能 `Promise.race` 放弃等待而挂起底层连接，迫使熔断永久锁死 | 每次外发原生 `fetch(url, { signal })` + `3,000 ms` `AbortController`，超时物理关闭连接并进入 `open -> half_open` 自愈循环 |
| **状态 Owner 归属** | 进程级静态全局 `trace.setGlobalTracerProvider()`（违背 `INV-L7-02`，并行测试互相污染） | 全部实例由 L1 `AppContext` 显式构造注入；并行测试可同时创建互不干扰的 `OtlpTraceExporter` 与 `:memory:` `UsageStore` |
| **Deep Modules 评估** | **浅且重的框架包装**：调用方暴露 Span/Context/Tracer/Processor 概念，内部仍需手写超时与队列补丁 | **深度模块**：4 个窄语义模块（每个 2–4 个公开方法），内部完全隐藏 OTLP 线格式、字节计费队列、熔断状态机与单调 SQL Upsert |

### 形态 A 关键签名示例（对照用，不采纳）

```ts
// 形态 A：重依赖框架包装 + 全局可变单例 + 不可中断外发
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
let globalProvider: BasicTracerProvider | null = null; // 违背 INV-L7-02
export function initTelemetry(cfg: Record<string, unknown>): void {
  globalProvider = new BasicTracerProvider({ /* 不可中断 delegate + 厂商 SpanProcessor */ });
}
export function recordRawUsage(db: unknown, runId: string, costUsd?: number): void {
  // 危险：直接 INSERT OR REPLACE 导致二次无价回调覆写已核实 cost_usd 为 0/null
}
```

### 形态 B（选定）可变状态唯一 Owner 映射

| 可变状态 | 物理媒介 | 唯一写入 Owner（形态 B） | 其他层访问方式 |
| --- | --- | --- | --- |
| 结构化日志流配置与输出目标 | `pino` 实例私有状态 / stdout / 自定义流 | `StructuredLogger` | 仅调 `child(bindings)` / `info` / `warn` / `error` / `debug` |
| `audit_events` 表 | 主 SQLite（附加只追加触发器） | `AuditSink` | 仅调 `append(input)` 与只读 `query(filter)` |
| `usage_records` 表 | 主 SQLite | `UsageStore` | 仅调单调 `recordUsage(input)` 与只读聚合 `summarize(filter)` |
| 64 KiB 遥测队列、单在途 `AbortController`、熔断器与丢弃计数器 | `OtlpTraceExporter` 实例私有内存 | `OtlpTraceExporter` | 仅调 `enqueue(span)`、`getCounters()`、`shutdown()` |

---

## 三、Deletion Test（逐层删除检验）

| 候选中间层 | 若删掉它，复杂度去向？ | 结论 |
| --- | --- | --- |
| `@opentelemetry/sdk-trace-base` + `BatchSpanProcessor` + `OTLPTraceExporter` | 复杂度**直接消失**（用 ~270 行纯原生 `OtlpTraceExporter` 替代 8 个外部包且获得真实 `AbortController`） | **删除** |
| `@langfuse/client` + `MessageFeedbackScoreQueue` | 按 `ADR-0001` D7 彻底归零，复杂度**直接消失** | **删除** |
| 独立 `AuditRepo` / `UsageRepo` 仓储层 | 1:1 单调用方 SQL 转发层，删掉后 SQL 收敛至 `AuditSink` / `UsageStore` 内部，复杂度**直接消失** | **删除** |
| 独立 `TelemetryPrivacyScrubber` 通用黑名单正则引擎 | 被 Zod `.strict()` 白名单 `SanitizedSpanSchema` 替代，黑名单漏脱敏风险与维护复杂度**直接消失** | **删除** |
| `OtlpTraceExporter` 定时后台 flush `setInterval` 轮询器 | 改为事件驱动单在途微任务泵（`pump()`），定时器泄漏与停机竞态**直接消失** | **删除** |
| `AuditSink` | 删掉后 `audit_events` 脱敏检查、时间戳规范化与只追加约束将散落到 L1/L2/L5/L6 | **保留（深度模块）** |
| `UsageStore` | 删掉后单调防覆写 SQL、`priced`/`unpriced` 分账聚合将散落到 L5/L1/路由层 | **保留（深度模块）** |
| `OtlpTraceExporter` | 删掉后 OTLP JSON 编码、64 KiB 字节预算、3s `AbortController` 与三态熔断将扩散或缺失 | **保留（深度模块）** |

---

## 四、选定方案（形态 B）完整类型定义、公开签名与模块布局

### 1. 增量数据库迁移提案（Schema v3 辅助加固）

```sql
-- packages/core/src/db/migrations/0003-audit-append-only.ts（实现 L7 时落盘）
CREATE TRIGGER IF NOT EXISTS trg_audit_events_no_update
BEFORE UPDATE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_audit_events_no_delete
BEFORE DELETE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit_events is append-only');
END;
```

### 2. `packages/core/src/observability/types.ts` 完整类型与白名单契约

```ts
import { z } from 'zod';
import type {
  PricingStatus,
  ProviderId,
  RunId,
  SessionId,
  Sha256Hex,
  UserId,
  UtcIsoTimestamp,
  WorkspaceId,
} from '@yidot/protocol';
import { PricingStatusSchema, Sha256HexSchema } from '@yidot/protocol';

export const TraceIdSchema = z.string().regex(/^[0-9a-f]{32}$/).brand<'TraceId'>();
export type TraceId = z.infer<typeof TraceIdSchema>;

export const SpanIdSchema = z.string().regex(/^[0-9a-f]{16}$/).brand<'SpanId'>();
export type SpanId = z.infer<typeof SpanIdSchema>;

export interface TraceContext {
  readonly traceId: TraceId;
  readonly spanId: SpanId;
  readonly parentSpanId?: SpanId;
}

export const AuditMetadataValueSchema = z.union([
  z.string().max(512),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);

export const AuditEventInputSchema = z.object({
  actorUserId: z.string().min(1).max(128).nullable(),
  action: z.string().regex(/^[a-z0-9_]+\.[a-z0-9_]+$/), // e.g. 'approval.decided', 'host_privilege.revoked'
  resourceKind: z.string().min(1).max(64),
  resourceId: z.string().min(1).max(128).nullable(),
  /** 仅允许白名单元数据与摘要哈希，禁止明文密钥/Prompt/私有正文 */
  metadata: z.record(z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/), AuditMetadataValueSchema),
});
export type AuditEventInput = {
  readonly actorUserId: UserId | null;
  readonly action: string;
  readonly resourceKind: string;
  readonly resourceId: string | null;
  readonly metadata: Readonly<Record<string, string | number | boolean | null>>;
};

export interface AuditEventRecord {
  readonly id: string;
  readonly actorUserId: UserId | null;
  readonly action: string;
  readonly resourceKind: string;
  readonly resourceId: string | null;
  readonly metadata: Readonly<Record<string, string | number | boolean | null>>;
  readonly createdAt: UtcIsoTimestamp;
}

export interface AuditQueryFilter {
  readonly actorUserId?: UserId;
  readonly resourceKind?: string;
  readonly resourceId?: string;
  readonly actionPrefix?: string;
  readonly since?: UtcIsoTimestamp;
  readonly until?: UtcIsoTimestamp;
  readonly limit?: number; // 默认 50，硬上限 500
}

export interface UsageUpsertInput {
  readonly runId: RunId;
  readonly userId: UserId;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly providerId: ProviderId | null;
  readonly modelId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  /** null 表示未从 Provider 核实真实价格（INV-L7-05 -> pricingStatus='unpriced', cost_usd=NULL） */
  readonly verifiedCostUsd: number | null;
}

export interface UsageRecord {
  readonly id: string;
  readonly runId: RunId;
  readonly userId: UserId;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly providerId: ProviderId | null;
  readonly modelId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly pricingStatus: PricingStatus;
  readonly costUsd: number | null;
  readonly createdAt: UtcIsoTimestamp;
}

export interface UsageSummary {
  readonly totalRuns: number;
  readonly pricedRuns: number;
  readonly unpricedRuns: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCacheReadTokens: number;
  /** 仅汇总 pricingStatus = 'priced' 的已核实费用，严禁把 unpriced 混作 0 误导统计 */
  readonly verifiedCostUsd: number;
}

/** 严格白名单脱敏 Span：编译期 + 运行时双层拦截正文/密钥/宿主机路径（INV-L7-05） */
export const SanitizedSpanSchema = z
  .object({
    traceId: TraceIdSchema,
    spanId: SpanIdSchema,
    parentSpanId: SpanIdSchema.optional(),
    name: z.enum([
      'yidot.turn',
      'yidot.model.dispatch',
      'yidot.tool.execute',
      'yidot.approval.decision',
      'yidot.schedule.run',
    ]),
    kind: z.union([z.literal(1), z.literal(3)]), // OTLP int: INTERNAL=1, CLIENT=3
    startTimeUnixNano: z.string().regex(/^\d+$/),
    endTimeUnixNano: z.string().regex(/^\d+$/),
    statusCode: z.union([z.literal(0), z.literal(1), z.literal(2)]), // UNSET=0, OK=1, ERROR=2
    attributes: z
      .object({
        sessionIdHash: Sha256HexSchema.optional(),
        workspaceIdHash: Sha256HexSchema.optional(),
        runId: z.string().max(128).optional(),
        providerId: z.string().max(64).optional(),
        modelId: z.string().max(128).optional(),
        queueWaitMs: z.number().nonnegative().optional(), // 与 providerLatencyMs 严格分离（INV-L7-04）
        providerLatencyMs: z.number().nonnegative().optional(),
        httpStatusCode: z.number().int().optional(),
        inputTokens: z.number().int().nonnegative().optional(),
        outputTokens: z.number().int().nonnegative().optional(),
        pricingStatus: PricingStatusSchema.optional(),
        attempt: z.number().int().nonnegative().optional(),
        outcome: z.enum(['ok', 'error', 'timeout', 'uncertain', 'denied', 'cancelled']).optional(),
      })
      .strict(),
  })
  .strict();
export type SanitizedSpan = z.infer<typeof SanitizedSpanSchema>;

export interface TelemetryExporterConfig {
  readonly enabled: boolean; // 默认 false
  readonly endpointUrl: string; // 生产强制 https://；测试可显式 allowInsecureLoopback: true 放行 127.0.0.1
  readonly allowInsecureLoopback?: boolean;
  readonly authHeader?: string; // 由 L1 AppContext 经 L6 SecretsVault 解密后注入，L7 不导入 L6
  readonly serviceName?: string; // 默认 'yidot'
  readonly serviceVersion?: string;
  readonly sampleRate: number; // 0..1
  readonly maxQueuedBytes?: number; // 默认 65_536
  readonly maxBatches?: number; // 默认 64
  readonly inFlightTimeoutMs?: number; // 默认 3_000
  readonly shutdownFlushBudgetMs?: number; // 默认 3_000
  readonly circuitResetCooldownMs?: number; // 默认 30_000
  readonly fetchImpl?: typeof fetch; // 测试可注入模拟网络栈
}

export type TelemetryCircuitState = 'closed' | 'open' | 'half_open';

export interface TelemetryCounters {
  readonly exported: number;
  readonly dropped: number;
  readonly failed: number;
  readonly queuedBytes: number;
  readonly queuedBatches: number;
  readonly circuitState: TelemetryCircuitState;
}
```

### 3. 4 个深度模块公开签名与 6 文件布局

| 文件（`packages/core/src/observability/`） | 核心公开签名与唯一职责 | 预估行数 |
| --- | --- | ---: |
| `types.ts` | 全部品牌 ID（`TraceId`/`SpanId`）、`SanitizedSpanSchema`、`AuditEventInput`/`UsageUpsertInput`/`TelemetryExporterConfig` 及 `createTraceId()`/`createSpanId()`/`hashIdentifierForTelemetry()` | `~180` |
| `logger.ts` | `StructuredLogger`: `child(bindings)`、`debug(event, fields?)`、`info(event, fields?)`、`warn(event, fields?)`、`error(event, fields?)`（封装 `pino` JSON-Lines，自动强制 `redact` 禁用键并附加 `ts`/`traceId`/`spanId`） | `~140` |
| `audit-sink.ts` | `AuditSink`: `append(input: AuditEventInput): AuditEventRecord`、`query(filter: AuditQueryFilter): readonly AuditEventRecord[]`（拒绝敏感键、仅追加写入 `audit_events`） | `~150` |
| `usage-store.ts` | `UsageStore`: `recordUsage(input: UsageUpsertInput): UsageRecord`（单调防覆写 Upsert）、`getByRunId(runId): UsageRecord \| null`、`summarize(filter: { userId: UserId; workspaceId?: WorkspaceId; since?: UtcIsoTimestamp; until?: UtcIsoTimestamp }): UsageSummary` | `~200` |
| `otlp-exporter.ts` | `OtlpTraceExporter`: `enqueue(span: unknown): boolean`（永不抛错，先白名单校验再按字节入队）、`getCounters(): TelemetryCounters`、`shutdown(): Promise<void>`（<= 3s 总预算并中止挂起请求）；导出纯函数 `serializeOtlpTracePayload(spans, resource)` | `~260` |
| `index.ts` | `packages/core/src/observability` 唯一公开出口 | `~50` |
| **合计** | **6 文件，单文件均 `<= 260` 行，零全局单例，零 OTel/Langfuse 依赖** | **`~980`** |

---

## 五、状态转移与不可破坏不变量列表

### 1. `OtlpTraceExporter` 三态熔断器与单在途泵状态机

```mermaid
stateDiagram-v2
    [*] --> closed
    closed --> open : 单次发送触发3s Abort超时 或 连续3次5xx/网络异常（立即清空待发队列并计入 dropped）
    open --> half_open : 冷却窗到期(30s)且有新 Span 到达（仅放行 1 批探测，其余暂拒）
    half_open --> closed : 探测请求返回 2xx（重置失败计数）
    half_open --> open : 探测超时/非2xx/网络异常（重开 30s 冷却窗）
```

### 2. L7 Observability 不可破坏系统不变量（`INV-L7-03` – `INV-L7-07`）

| 编号 | 不变量陈述 | 强制层 |
| --- | --- | --- |
| **INV-L7-03** | **遥测严格 Fail-Open 与有界内存**：`OtlpTraceExporter.enqueue()` 永不抛错；队列严格满足 `queuedBytes <= 65,536` 且 `queuedBatches <= 64`，在途请求数 `<= 1`，单请求 `AbortController` 硬超时 `3,000 ms`，停机刷出总预算 `<= 3,000 ms` | `OtlpTraceExporter` |
| **INV-L7-04** | **排队延迟与供应商延迟强制分离**：`SanitizedSpanSchema.attributes` 与日志字段分别记录 `queueWaitMs` 与 `providerLatencyMs`，严禁以单一总耗时混淆两类延迟 | `SanitizedSpanSchema` + L5 `MeteredModelTransport` 回调 |
| **INV-L7-05** | **隐私白名单与费用诚实**：外发 Span 仅允许白名单属性键（`.strict()`），`sessionId`/`workspaceId` 仅允许 SHA-256 哈希；未经核实的费用落库必为 `pricing_status = 'unpriced'` 且 `cost_usd = NULL` | `SanitizedSpanSchema` + `StructuredLogger` + `UsageStore` |
| **INV-L7-06** | **用量单调防覆写**：对同一 `run_id` 的二次写入不得将已核实的 `priced` / `cost_usd` 覆写回 `unpriced` / `NULL`，Token 计数仅取 `MAX(existing, excluded)` | `UsageStore` SQL `ON CONFLICT(run_id) DO UPDATE` |
| **INV-L7-07** | **审计只追加与零凭据**：`audit_events` 拒绝任何历史行修改与删除；`metadata` 键名拒绝 `apiKey`/`secret`/`password`/`token`/`cookie`/`prompt`/`content` | `AuditSink` + Schema v3 `trg_audit_events_no_update/delete` |

---

## 六、路线止损、二/三阶效应推演与最强反对者反面证伪

### 1. 路线止损（主动推翻过度设计）
1. **收回“按时间窗口定时聚合 Batch（如 5s `setInterval`）”**：单机自托管助手并发低，定时批聚合只增加事件循环定时器泄漏与停机竞态；改为“单在途空闲即发、在途忙时排入 64 KiB 环队列”的事件驱动微任务泵，复杂度减半且零常驻空闲定时器。
2. **收回“在 L7 内部自行读取 `system_config` 并解密遥测密钥”**：这会造成 `observability -> security` 反向依赖循环；坚持 L1 `AppContext` 作为唯一组合根解密后以纯数据配置注入 L7。

### 2. 二阶与三阶效应推演

| 维度 | 二阶效应（直接工程后果） | 三阶效应（跨切片与长期演化影响） |
| --- | --- | --- |
| **并发** | 单在途 `fetch` + 同步 `enqueue()` 无锁无阻塞；`UsageStore` / `AuditSink` 为亚毫秒同步 SQLite 写 | 高频工具调用爆发期内存峰值恒定 `<= 64 KiB`，绝不引发 Node 堆增长或 OOM |
| **测试难度** | 构造注入 `fetchImpl`、`Clock` 与 `:memory:` `DatabaseContext` | 全部熔断、超时、黑洞停机、防覆写测试可在 `< 200 ms` 内确定性跑完，无需真实外网或 `vi.useFakeTimers` 全局污染 |
| **后续切片耦合** | `observability` 居于 L7（仅高于 `db`），L6/L2/L3/L5/L1 均可直接注入 `StructuredLogger`/`AuditSink`/`UsageStore` | L5 `MeteredModelTransport` 与 L1 `HostModelProxy` 通过同一 `UsageStore` + `OtlpTraceExporter` 汇总计量，消除 Coding 与 Durable 统计割裂 |
| **长期维护成本** | 零 `@opentelemetry/*` 大版本破坏性升级负担；纯标准 OTLP/HTTP JSON 协议 | 用户可自由对接 Grafana Tempo、Jaeger、Axiom、Honeycomb 或 Langfuse OTLP 端点而无需改一行代码 |

### 3. 最强反对者反面证伪（5 组边界反例与硬回应）

| 反例编号 | 最强反对者攻击 / 故障路径 | 原始朴素设计为何会崩？ | 本设计硬防御与残余边界声明 |
| --- | --- | --- | --- |
| **C1：OTLP 黑洞采集端永不回包** | 目标服务器 `accept()` TCP 后永久挂起，服务收到 `SIGTERM` 准备优雅停机 | OpenDot `host-observability.ts:86-99` 的 OTel Exporter 无法中止在途请求，挂起 Socket 永久泄漏且熔断后无法恢复 | 每次 `fetch` 绑定 `AbortController` + `unref()` `3,000 ms` 看门狗；超时真实 abort 连接并切 `open` 丢弃排队批次；`shutdown()` 同样受 `3,000 ms` 总预算封顶并中止在途探测 |
| **C2：单条恶意超大 Span / 非白名单 PII 注入** | 调用方传入带 `promptText`、`apiKey` 或 `100 KiB` 扩展字段的对象试图挤爆队列或泄密 | 黑名单正则漏掉新字段名；按条数限制队列被单条 100 KiB Span 击穿内存上限 | `SanitizedSpanSchema`（`.strict()`）在入队前先白名单校验，任何未声明键直接丢弃计入 `dropped`；序列化后检查 `byteLength <= 65,536` 超限直接丢弃 |
| **C3：二次缺省用量回调把已核实费用清零** | 模型流首包回报 `verifiedCostUsd = 0.042` (`priced`)，终态回调因 SDK 未带价格传 `null` | 朴素 `INSERT OR REPLACE` 把 `cost_usd` 覆写为 `NULL` 或 `0`（OpenDot `dacfc64` 真实事故） | SQL `ON CONFLICT(run_id) DO UPDATE` 强制 `pricing_status = CASE WHEN usage_records.pricing_status = 'priced' OR excluded.pricing_status = 'priced' THEN 'priced' ELSE 'unpriced' END`、`cost_usd = COALESCE(excluded.cost_usd, usage_records.cost_usd)` 与 Token `MAX(...)` |
| **C4：OTLP 端点被配置为内网元数据地址（SSRF）** | 恶意或误配的 `endpointUrl` 指向 `http://169.254.169.254/latest/meta-data` | 允许任意 HTTP URL 直接外发导致云宿主机 SSRF 探测 | 生产配置强制 `https://` 且仅允许 `admin` 经 L6 校验修改；默认关闭（`enabled: false`）；测试仅显式 `allowInsecureLoopback: true` 放行 `127.0.0.1`/`::1` |
| **C5：篡改本地审计记录抹除越权痕迹** | 某模块误执行 `DELETE FROM audit_events` 或 `UPDATE audit_events SET action = ...` | 仅靠应用层约定“不写 update 方法”无法拦住原生 SQL | Schema v3 `trg_audit_events_no_update` 与 `trg_audit_events_no_delete` 在 SQLite 引擎层强制 `RAISE(ABORT)`；残余边界：拥有宿主机操作系统文件写权限的攻击者仍可直接修改 `.sqlite` 文件，属 OS 失陷边界 |

---

## 七、可机器执行的外部验收测试清单（后续实现阶段准入门槛）

1. **静态与编译期负向类型测试（`packages/core/tests/observability-typestate.typecheck.test.ts`）**
   - `@ts-expect-error` 证明裸字符串无法直接作为 `TraceId` / `SpanId` 传入；
   - `@ts-expect-error` 证明在 `SanitizedSpan['attributes']` 写入未白名单键（如 `promptText`、`apiKey`）编译期直接报错。
2. **有界内存、可中止看门狗与三态熔断测试（`packages/core/tests/observability-otlp.test.ts`）**
   - 启动本地模拟 HTTP 桩（黑洞挂起 / `500` / 慢速 / 恢复 `200`）；
   - 验证连续压入 500 条 Span 时 `queuedBytes <= 65,536`、`queuedBatches <= 64`、超限准确递增 `dropped` 且 `enqueue()` 永不抛错；
   - 验证黑洞桩在 `inFlightTimeoutMs` 到期时真实收到 `AbortSignal` 中止并切入 `open` 态，经 `circuitResetCooldownMs` 后进入 `half_open` 单次探测并成功自愈回 `closed`；
   - 验证黑洞桩场景下 `shutdown()` 在 `shutdownFlushBudgetMs + 200 ms` 内返回。
3. **OTLP/HTTP JSON 线格式与白名单脱敏测试（`packages/core/tests/observability-otlp-wire.test.ts`）**
   - 校验外发请求路径 `/v1/traces`、`Content-Type: application/json`、`traceId`（32 hex）、`spanId`（16 hex）、`kind`（int `1`/`3`）、`status.code`（int `0`/`1`/`2`）、`startTimeUnixNano`/`intValue` 为十进制字符串；
   - 注入含 `prompt`/`apiKey`/`cookie` 的未声明字段被 `.strict()` 拦截计入 `dropped` 且零外发；验证 `StructuredLogger` 输出合法 JSON-Lines 且敏感键自动脱敏。
4. **诚实用量单调防覆写与审计不可变测试（`packages/core/tests/usage-and-audit.test.ts`）**
   - 验证 `verifiedCostUsd: null` 落库为 `pricing_status = 'unpriced', cost_usd = NULL`（严禁为 `0`），`summarize()` 正确区分 `pricedRuns` 与 `unpricedRuns`；
   - 验证先写 `(input=100, cost=0.05, priced)` 再写 `(input=80, cost=null, unpriced)` 后库内仍保留 `input=100, cost=0.05, priced`；
   - 验证 `AuditSink.append()` 拒绝含敏感键名的 metadata，且原生 SQL 对 `audit_events` 执行 `UPDATE` 或 `DELETE` 被 Schema v3 触发器 `ABORT` 拒绝。

---

## 八、Slice 1 实施同步记录（零外网依赖实测裁决）

- **状态更新**：L7 `packages/core/src/observability` 与 Schema v3 迁移 `packages/core/src/db/migrations/0003-audit-append-only.ts` 已在 Slice 1 落地并通过 `npm run check`。
- **关键工程变更**：`StructuredLogger` 改为零依赖原生 Node 24 JSON-Lines `Writable` 流实现（替代原草案中的 `pino`），递归脱敏 `apiKey`/`password`/`cookie`/`authorization`/`token`/`secret`/`prompt`/`content` 等敏感键；零外部 npm 新增依赖。

---

## 九、Slice 6 实施同步记录（多轮计量与执行日志）

- **按单次模型调用独立计量**：`createDurableModelDelegate`（[durable-bridge.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/orchestration/durable-bridge.ts)）为工具循环内的每次模型请求生成独立 `runId`（`drun_<uuid>`），防止 `UsageStore.recordRunUsage` 按相同 `runId` 幂等合并时覆盖前轮 Token。
- **结构化执行日志**：[provider-client.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/providers/provider-client.ts)、[tool-broker.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/orchestration/tool-broker.ts)、[turn-orchestrator.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/orchestration/turn-orchestrator.ts) 注入 `StructuredLogger`，记录 `sessionId`/`turnId`/`requestId`/`runId`/`toolName`/`status`/`durationMs`/`inputTokens`/`outputTokens`，不记录 API Key、原始 `Authorization` 或完整提示词内容。
