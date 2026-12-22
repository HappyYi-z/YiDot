# DESIGN-L4：`packages/runner-coding` Coding 执行器与双工隔离帧协议架构设计

- **状态**：`Proposed`（纯架构设计，待用户确认后进入业务实现）
- **关联契约**：[`ARCH-CONTRACT.md`](./ARCH-CONTRACT.md)（`INV-L4-01..05`, `INV-L3-02`）· [`GLOSSARY.md`](./GLOSSARY.md) · [`ADR-0001-scope.md`](./ADR-0001-scope.md)（D8/C01）· [`design-l6-security.md`](./design-l6-security.md) · [`AGENTS.md`](../AGENTS.md)
- **硬边界**（[check-boundaries.mjs](file:///d:/Yi/Desktop/YiDot/scripts/check-boundaries.mjs#L9) 与 [L220-L298](file:///d:/Yi/Desktop/YiDot/scripts/check-boundaries.mjs#L220-L298) 强制）：
  - `packages/runner-coding` **仅允许依赖 `@yidot/protocol`**、`zod@4.3.6` 及 Pi Coding SDK（`@earendil-works/pi-coding-agent@0.84.2`、`@earendil-works/pi-ai@0.84.2`、`@tintinweb/pi-subagents@0.16.1`）；
  - 严禁导入 `@yidot/core`、`@yidot/runtime-durable`、`@yidot/server`、`node:sqlite` 或任何 Claude SDK；
  - `packages/server` 严禁源码直导 `@yidot/runner-coding`，双方仅经由 `@yidot/protocol` 定义的哨兵前缀 NDJSON 双工帧跨进程 / 跨容器通信。
- **预算与门禁**：`packages/runner-coding` 总计 `<= 3,000` 行（本设计预估 `~1,320` 行），单文件 `<= 400` 行；零 `any`、零 `as`、零 `!`。

---

## LOD-0：核心裁决总览

| 维度 | 选定结论 |
| --- | --- |
| **问题本质（`/reframe` 校准）** | 非“带全量凭据的厚容器 Agent”，而是**零凭据沙箱执行面 + 宿主能力中介双工帧协议（Zero-Credential Execution Plane with Host-Mediated Capability Broker & Ephemeral Model Egress Proxy）**。 |
| **选定形态** | **形态 B：Host / Container 100% 共用进程入口 + 哨兵前缀 NDJSON 双工帧协议 + 每 Run 宿主一次性模型出口代理**（`packages/runner-coding` 6 文件 `~1,260` 行 + `container/Dockerfile` `~60` 行）。 |
| **删除检验结果** | 彻底砍除 OpenDot `claude` 旧引擎与回滚分支、砍除基于磁盘轮询的 `ipc/input/` 与 `ipc/messages/` 临时文件队列、砍除容器内重复拼装的 `prompt-plan` 副本、砍除臃肿镜像工具（Chromium / C++ toolchain / ffmpeg / Pandoc / feishu-cli）。 |
| **编码前小原型提示** | 进入编码前执行 1 个一次性临时脚本核验 `pi-coding-agent@0.84.2` 是否与 `pi-durable@1.3.0`（原型 C）同样直接接受 Zod v4 `z.toJSONSchema()`；若验证通过，全仓 6 包实现 100% 零 `typebox` 依赖（取代 `ADR-0001` D8 仅对 `runner-coding` 的豁免注记）。 |

---

## 一、`/reframe` 概念校准与专家术语表

### 1. 问题形态消歧（避免按错误品类建模）

| 候选问题形态 | 核心标志词 | 可观测判别信号 | 是否匹配 YiDot L4 |
| --- | --- | --- | --- |
| 厚容器全栈 Agent | **Privileged All-in-One Container** | 把真实 `ANTHROPIC_API_KEY`/`OPENAI_API_KEY`、主 SQLite 或 MCP 凭据挂载进容器，由容器内代码直连外网与数据库 | **否**：容器内任意 `bash` 工具或 Prompt 注入执行一行 `env`/`cat` 即可窃取全宿主密钥与跨租户数据，直接击穿 `INV-L4-03` |
| 共享目录文件轮询 IPC（OpenDot 现状） | **Filesystem Polling Queue** | 宿主与容器通过周期扫描 `ipc/input/*.json` 与 `ipc/messages/*.json` 通信 | **否**：引入跨平台 `fs.watch` 不可靠、临时文件泄漏、原子重命名竞态与 100–500 ms 轮询抖动 |
| **零凭据执行面 + 双工帧 Broker + 模型出口代理** | **Privilege-Separated Execution Plane** | 执行面仅持有冻结 `PromptPlan`、允许挂载目录与一根 `stdin`/`stdout` 双工帧管道；零真实 API Key、零主库句柄进入执行面，所有特权动作（模型出口、Memory、OwnerProfile、受控 MCP/Approval、产物投递）均由宿主控制面实时鉴权代理 | **是（选定）**：完整满足 `INV-L4-01..05` 与 `INV-L3-02` |

### 2. 8 个核心专家术语（按架构影响力排序）

| 排名 | 专家术语 | 单句精准含义 | 映射 YiDot L4 部件 | 经核验权威出处 | 解锁的工程指令 |
| --- | --- | --- | --- | --- | --- |
| 1 | **Privilege Separation (Control Plane vs Execution Plane)**（特权分离） | 将持有密钥与数据库的特权控制进程与运行不可信代码/工具的非特权工作进程通过 OS 进程/容器边界硬隔离。 | `packages/server`（控制面）vs `packages/runner-coding`（执行面，`INV-L4-03`） | Niels Provos (2003), *Preventing Privilege Escalation* (OpenSSH Privilege Separation) | 要求零真实 API Key、零 SQLite 主库路径进入执行面环境变量或挂载 |
| 2 | **Sentinel-Framed Duplex NDJSON RPC over Stdio**（哨兵前缀双工帧管道） | 在标准输入输出管道用固定协议前缀 + 单行 JSON 承载异步事件流与带 `rpcId` 的反向 Broker RPC，抗第三方 SDK 杂讯输出污染。 | `YIDOT_FRAME_V1:<json>\n`（`frame-channel.ts` + `@yidot/protocol/src/runner-ipc.ts`） | LSP / JSON-RPC over stdio 协议模式 | 要求启动第 1 行重定向 `console`/`stdout` 到 `stderr`，宿主仅解析前缀行且限单行 `<= 4 MiB` |
| 3 | **Ephemeral Per-Run Model Egress Proxy**（每 Run 一次性模型出口代理） | 宿主为单次 `Run` 生成随机 256-bit Nonce 绑定本地代理地址，代为注入真实 Provider API Key、走统一计量并在 Run 结束或权限撤销瞬间作废 Nonce。 | L1 `HostModelProxy` -> L5 `MeteredModelTransport`（`INV-L4-03`/`04`） | Sidecar / Credential-Free Sandbox 模式（Envoy / GitHub Actions OIDC Proxy） | 要求容器仅获一次性 `ephemeralToken`，真实 API Key 永不离宿主内存 |
| 4 | **Non-Root Least-Privilege OCI Container**（非 root 最小权限容器） | 容器以固定非 root UID/GID 运行，显式 `--cap-drop=ALL`、`--security-opt=no-new-privileges`、`--pids-limit`、`--memory` 与结构化 `--mount`。 | `container/Dockerfile`（`node:24-slim` `USER node`）+ L1 `CodingProcessLauncher` | OCI Runtime Spec / CIS Docker Benchmark | 要求零 shell 拼接、强制从 L6 `VerifiedMountPlan` 构造 argv |
| 5 | **Host-Authoritative Identity Binding**（宿主权威身份绑定） | 宿主控制面在处理执行面发回的任意 Broker RPC 时，仅使用宿主启动该 Run 时绑定的 `(ownerUserId, workspaceId, sessionId, turnId, isHome, isScheduled)`，绝不信任执行面帧内自报的身份字段。 | L1 `CodingProcessLauncher` Broker 分发器 | 零信任控制面原则（Untrusted Worker Model） | 要求 `broker_request` 协议里甚至不设 `ownerUserId` / `isHome` 字段 |
| 6 | **Warm Process Pooling with Fingerprint Invalidation**（指纹失效暖进程复用） | 同一 `Session` 连续多轮对话复用已启动的空闲 `runner-coding` 进程避免 Docker 1–2s 冷启动；`configFingerprint` 任一字节变动即刻淘汰重建。 | `cli.ts` `idle <-> running` 循环 + L1 `SessionQueue` | 无服务器容器热复用（Warm Sandbox Pooling） | 要求 `cli.ts` 支持 `start_run -> run_settled -> follow_up -> shutdown` 与 `runnerGeneration` 防串台 |
| 7 | **Bounded Subtask Delegation**（有界子任务委派） | 子任务仅获独立的 `subtaskPromptPlan`（`scope ∈ {'subtask','both'}`），剔除 Memory 写工具与递归派生工具。 | `subtask-bridge.ts`（`@tintinweb/pi-subagents@0.16.1`，`INV-L3-02`） | 最小权限委派（Bounded Delegation） | 要求 `RunInputEnvelope` 同时携带冻结的 `promptPlan` 与独立 `subtaskPromptPlan` |
| 8 | **Honest Compaction Control**（诚实压缩开关） | 仅暴露布尔开关 `autoCompactEnabled` 直接驱动 Pi 原生 `SettingsManager.setCompactionEnabled`，消灭失效百分比伪旋钮。 | `pi-adapter.ts`（`INV-L4-05`） | OpenDot `docs/runtime-migration.md:48,155-159` 教训 | 要求 `RunInputEnvelope` 只收布尔 `autoCompactEnabled`，零失效阈值字段 |

### 3. 邻域借鉴与类比失效边界

| 邻域系统 | 可直接迁移的原语 | 类比失效处（不可照搬的边界） | 回归 YiDot 规范名词（[`GLOSSARY.md`](./GLOSSARY.md)） |
| --- | --- | --- | --- |
| **LSP / MCP Stdio 传输** | 单管道结构化帧通信、带 `rpcId` 双向关联与取消、子进程退出即自动释放管道 | LSP 假设两端均受信任；YiDot 的 `runner-coding` 处于执行面（可能执行不可信代码），宿主必须对其所有 `broker_request` 做 Zod 校验、大小限制与 L6 鉴权 | `Run`、`RuntimeEvent`、`Approval` |
| **CI Runner / Firecracker 沙箱** | 一次性每作业代理 Token、零宿主机长密钥注入、容器退出自动销毁临时态 | YiDot 为单机自托管（需支持 Windows Docker Desktop 与 Linux Docker Engine），不引入 KVM/Firecracker 虚拟化依赖，统一基于非 root Docker + `Host` 严格 `admin` 受控模式 | `ExecutionMode`（`container` / `host`）、`Workspace` |
| **微服务 Sidecar 出口代理** | 出口代理统一做超时、重试禁止与用量遥测 | 无需独立 Envoy 二进制进程；宿主 Node 进程内置轻量 `HostModelProxy` 直接转发至 `MeteredModelTransport`，同时覆盖 `host` 与 `container` 两种模式 | `Provider`、`UsageRecord` |

### 4. 原需求未明示但必须前置治理的隐式盲区
1. **Docker 容器访问宿主机 `HostModelProxy` 的跨 OS 网络差异**：
   - `host` 模式下，`runner-coding` 直接访问 `http://127.0.0.1:<port>`；
   - `container` 模式下，容器内 `127.0.0.1` 是容器自身而非宿主机！在 Windows/macOS Docker Desktop 上可用 `host.docker.internal`，在 Linux Docker Engine 上必须在 `docker run` 显式附加 `--add-host=host.docker.internal:host-gateway`（并在绑定地址严格校验 256-bit `ephemeralToken`，避免宿主同网段未授权访问）。
2. **第三方 SDK / 工具库污染 `stdout`**：即使我们自己不写 `console.log`，Pi SDK 或其依赖可能在警告时向 `stdout` 打印普通文本。必须在 `cli.ts` 模块加载最顶层保存原始 `process.stdout.write` 引用专供 `FrameChannel`，并将全局 `console.log`/`console.info`/`process.stdout.write` 重定向到 `stderr`，同时要求宿主端仅识别以 `YIDOT_FRAME_V1:` 开头的行。
3. **跨进程多帧大文本 / Base64 图片触发行缓冲 OOM**：单个 `tool_end` 或恶意脚本打印 `50 MiB` 单行 JSON 可打爆宿主堆内存。`FrameChannel` 必须按字节累加行缓冲，超过 `MAX_RUNNER_FRAME_BYTES = 4 MiB` 立即中止解析、向宿主报错并强杀子进程。
4. **历史图片上下文膨胀**：多轮对话中携带过多历史 Base64 图片会瞬间击穿模型上下文窗口或请求体限制；`pi-adapter.ts` 须在转入模型前对早于最近 `N` 轮的历史图片执行确定性裁剪占位。

### 5. 用校准后术语重写 L4 Runner-Coding 子系统定义
> YiDot L4 Coding 执行器（`packages/runner-coding` + `container/Dockerfile`）是与控制面彻底物理隔离的**零凭据执行面工作进程**：它对 `host` 与非 root `container` 两种 `ExecutionMode` 暴露完全同一份 `cli.ts` 入口，通过 `@yidot/protocol` 规定的哨兵前缀 NDJSON 双工帧（`YIDOT_FRAME_V1:`，`<= 4 MiB`/帧）接收宿主机 L3 预编译冻结的 `RunInputEnvelope`（含主/子任务双 `PromptPlan`、一次性每 Run 模型出口代理凭据与诚实 `autoCompactEnabled` 开关），将 `pi-coding-agent@0.84.2` 与 `pi-subagents@0.16.1` 事件归一化为引擎中立 `RuntimeEvent`，并把所有跨界操作（Memory、OwnerProfile、受控 MCP/Approval、产物投递）以反向 `broker_request` RPC 回送宿主机 L6 鉴权执行。

---

## 二、两套不同形态的设计方案对比与 Deep Modules 分析

### 方案对比总表

| 维度 | 形态 A：文件目录轮询 IPC + 容器直连外部 LLM API + 双份 Prompt 代码（OpenDot 现状） | **形态 B（选定）：哨兵前缀双工帧管道 + 每 Run 宿主模型代理 + 冻结快照下发** |
| --- | --- | --- |
| **凭据暴露面** | 真实 Provider API Key 直接注入容器 `env`；任意 `bash` 命令 `env` 即全盘泄露 | **零真实 API Key 进入执行面**；容器仅获单次 Run 有效的 256-bit `ephemeralToken`，Run 结束或用户停用瞬间立即失效 |
| **跨进程 IPC** | 定时器轮询 `ipc/input/*.json` 与 `ipc/messages/*.json`，遗留孤儿文件且延迟抖动 | 单根 `stdin`/`stdout` 哨兵前缀 NDJSON 双工管道（单向事件流 + 并发 `rpcId` 双向 RPC），子进程死则 OS 自动关管道 |
| **Host vs Container 复用** | `runHostAgent` 与 `runContainerAgent` 维护两套差异化启动与环境拼装路径 | **执行器侧 100% 同一份 `cli.js` 与帧协议**；仅宿主侧 `CodingProcessLauncher` 在 `spawn('node', ...)` 与 `spawn('docker', ['run', ...])` 分叉 |
| **Deep Modules 评估** | **浅且割裂**：容器内再实现一遍 `prompt-plan`、`context-budget`、模型重试与用量估算 | **深度模块**：`packages/runner-coding` 仅 6 个聚焦文件，零 DB、零密钥、零 Prompt 拼接，所有复杂控制收口宿主控制面 |

### 形态 A 关键签名示例（对照用，不采纳）

```ts
// 形态 A：真实 API Key 进容器 + 磁盘目录轮询 IPC + 遗留引擎枚举
type LegacyRuntimeKind = 'claude' | 'pi'; // 违背 INV-L4-02
interface LegacyContainerEnv {
  ANTHROPIC_API_KEY: string; // 危险：容器内 bash 一行 env 泄露
  IPC_INPUT_DIR: string;     // 磁盘轮询队列，遗留孤儿文件与延迟抖动
}
function pollIpcInputDir(dir: string): void { /* setInterval 100ms 扫描目录 */ }
```

### 形态 B（选定）可变状态唯一 Owner 映射

| 可变状态 | 物理媒介 | 唯一写入 Owner（形态 B） | 其他层访问方式 |
| --- | --- | --- | --- |
| 在途 `broker_request` `rpcId -> Deferred + AbortController` 表 | `runner-coding` 进程私有内存 | `FrameChannel` | 仅经 `callBroker(method, params, signal)` |
| 当前活跃 `pi-coding-agent` 会话实例、运行态与 `AbortController` | `runner-coding` 进程私有内存 | `PiCodingAdapter` | 仅由 `cli.ts` 驱动 `startRun` / `followUp` / `steer` / `abort` / `dispose` |
| Coding 会话私有会话日志（Pi JSONL） | `<sessionStateDir>`（由宿主隔离挂载，无主 DB） | `PiCodingAdapter` | 宿主仅按需只读归档或删除整目录 |
| 一次性每 Run 模型出口 `ephemeralToken` 映射与真实 API Key | **宿主机** `HostModelProxy` 私有内存（绝不进执行面） | L1 `HostModelProxy` | 执行面仅凭 `ephemeralToken` 发 HTTP，由宿主校验转发至 `MeteredModelTransport` |

---

## 三、Deletion Test（逐层删除检验）

| 候选中间层 | 若删掉它，复杂度去向？ | 结论 |
| --- | --- | --- |
| `RuntimeKind = 'claude'` 与所有回退适配层 | 按 `ADR-0001` C01 与 `INV-L4-02` 归零，双引擎分支复杂度**直接消失** | **删除** |
| 磁盘目录轮询器（`ipc/input/`、`ipc/messages/`、`ipc/tasks/`） | 被 `FrameChannel` 双工管道替代，文件清理、原子重命名与轮询延迟复杂度**直接消失** | **删除** |
| 容器内 `prompt-plan.ts` 与 `context-budget.ts` 副本 | 改为消费宿主机 L3 预编译冻结的 `RunInputEnvelope.promptPlan`，漂移复杂度**直接消失** | **删除** |
| 容器内常驻控制 HTTP Server + 随机端口映射 | 标准 `stdin`/`stdout` 管道随子进程天然生灭，零端口分配与防火墙管理复杂度**直接消失** | **删除** |
| 臃肿 Docker 镜像工具栈（Chromium / C++ toolchain / ffmpeg / Pandoc / feishu-cli） | 保留精简 `node:24-slim`（`git`/`ripgrep`/`curl`/`jq`/`python3`+`uv`），构建时间与攻击面大幅缩小 | **删除** |
| `PiCodingAdapter` | 删掉后 `pi-coding-agent@0.84.2` 私有事件、工具注册与 `SettingsManager` API 将直接泄漏至 `cli.ts` 与协议层 | **保留（窄封装深度模块）** |
| `FrameChannel` | 删掉后行边界、4 MiB 防 OOM、stdout 重定向与 `rpcId` 相关性映射将散落多处 | **保留（深度模块）** |

---

## 四、选定方案（形态 B）完整类型定义、公开签名与模块布局

### 1. `@yidot/protocol/src/runner-ipc.ts` 共享帧协议契约（唯一跨进程界面）

```ts
import { z } from 'zod';
import {
  ErrorCodeSchema,
  PromptPlanSchema,
  ProviderApiKindSchema,
  RunIdSchema,
  RuntimeEventSchema,
  RuntimeResultSchema,
  SessionIdSchema,
  TurnIdSchema,
} from './index.js';

export const RUNNER_FRAME_PREFIX = 'YIDOT_FRAME_V1:' as const;
export const MAX_RUNNER_FRAME_BYTES = 4 * 1024 * 1024; // 4 MiB 单帧硬上限防 OOM

export const RunnerThinkingLevelSchema = z.enum([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);
export type RunnerThinkingLevel = z.infer<typeof RunnerThinkingLevelSchema>;

export const BrokerToolDescriptorSchema = z.object({
  registeredName: z.string().min(1).max(160),
  description: z.string().max(4_096),
  inputJsonSchema: z.record(z.string(), z.unknown()),
  requiresApproval: z.boolean(),
});
export type BrokerToolDescriptor = z.infer<typeof BrokerToolDescriptorSchema>;

export const RunInputEnvelopeSchema = z
  .object({
    protocolVersion: z.literal(1),
    runId: RunIdSchema,
    sessionId: SessionIdSchema,
    turnId: TurnIdSchema,
    workspaceDir: z.string().min(1),
    sessionStateDir: z.string().min(1),
    /** 由宿主机 L3 预编译冻结（INV-L3-01）；执行面绝不二次拼装 */
    promptPlan: PromptPlanSchema,
    /** 严格仅含 scope ∈ {'subtask','both'} 块（INV-L3-02） */
    subtaskPromptPlan: PromptPlanSchema,
    modelProxy: z.object({
      apiKind: ProviderApiKindSchema,
      baseUrl: z.string().url(),
      ephemeralToken: z.string().min(32).max(256), // 仅本次 Run 有效，绝非真实 API Key
      modelId: z.string().min(1).max(128),
      contextWindowTokens: z.number().int().positive(),
      thinkingLevel: RunnerThinkingLevelSchema,
    }),
    /** 直接映射 SettingsManager.setCompactionEnabled（INV-L4-05） */
    autoCompactEnabled: z.boolean(),
    skillPaths: z.array(z.string().min(1)),
    brokerTools: z.array(BrokerToolDescriptorSchema),
    /** 允许执行面内声明的内置记忆工具（宿主侧仍按 ExecutionContextTag 二次硬门禁） */
    allowMemoryWriteTools: z.boolean(),
    allowOwnerProfileTools: z.boolean(),
    initialInput: z.object({
      text: z.string(),
      images: z
        .array(
          z.object({
            dataBase64: z.string().min(1),
            mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
          }),
        )
        .max(16)
        .optional(),
    }),
  })
  .strict();
export type RunInputEnvelope = z.infer<typeof RunInputEnvelopeSchema>;

/** 宿主 -> 执行器 下行帧（严禁包含真实 API Key 或其他租户元数据） */
export const HostToRunnerFrameSchema = z.discriminatedUnion('frameType', [
  z.object({ frameType: z.literal('start_run'), envelope: RunInputEnvelopeSchema }),
  z.object({
    frameType: z.literal('follow_up'),
    runId: RunIdSchema,
    turnId: TurnIdSchema,
    ephemeralToken: z.string().min(32).max(256), // 每新 Turn/Run 轮换一次性代理 Token
    text: z.string(),
    images: z
      .array(
        z.object({
          dataBase64: z.string().min(1),
          mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
        }),
      )
      .max(16)
      .optional(),
  }),
  z.object({ frameType: z.literal('steer'), text: z.string().min(1) }),
  z.object({ frameType: z.literal('abort_run'), reason: z.string().max(512) }),
  z.object({ frameType: z.literal('shutdown') }),
  z.object({
    frameType: z.literal('broker_response'),
    rpcId: z.string().min(1).max(128),
    ok: z.boolean(),
    result: z.unknown().optional(),
    errorCode: ErrorCodeSchema.optional(),
    errorMessage: z.string().max(2_048).optional(),
  }),
]);
export type HostToRunnerFrame = z.infer<typeof HostToRunnerFrameSchema>;

export const BrokerMethodSchema = z.enum([
  'memory.search',
  'memory.write',
  'owner_profile.read',
  'owner_profile.write',
  'tool.invoke_brokered', // 所有受控 MCP / 需审批工具必须走此 RPC 回到宿主 L6 ApprovalLedger
  'channel.deliver_artifact',
]);
export type BrokerMethod = z.infer<typeof BrokerMethodSchema>;

/** 执行器 -> 宿主 上行帧（不包含任何自报 ownerUserId / isHome 等权限声明） */
export const RunnerToHostFrameSchema = z.discriminatedUnion('frameType', [
  z.object({ frameType: z.literal('ready'), protocolVersion: z.literal(1) }),
  z.object({ frameType: z.literal('runtime_event'), event: RuntimeEventSchema }),
  z.object({
    frameType: z.literal('context_usage'),
    usage: z.object({
      totalTokens: z.number().int().nonnegative(),
      maxTokens: z.number().int().positive(),
      startupTokens: z.number().int().nonnegative(),
    }),
  }),
  z.object({
    frameType: z.literal('broker_request'),
    rpcId: z.string().min(1).max(128),
    origin: z.enum(['main', 'subtask']), // 仅用于收窄（宿主机对 subtask 更严，永不用于提权）
    method: BrokerMethodSchema,
    params: z.record(z.string(), z.unknown()),
  }),
  z.object({
    frameType: z.literal('run_settled'),
    runId: RunIdSchema,
    result: RuntimeResultSchema,
  }),
]);
export type RunnerToHostFrame = z.infer<typeof RunnerToHostFrameSchema>;
```

### 2. 模块布局与公开签名（`packages/runner-coding/src/` 6 文件 + `container/Dockerfile`）

| 文件 | 核心公开签名与唯一职责 | 预估行数 |
| --- | --- | ---: |
| `packages/runner-coding/src/frame-channel.ts` | `RunnerFrameChannel`: `start(onFrame)`、`send(frame: RunnerToHostFrame)`、`callBroker(origin, method, params, signal?) -> Promise<unknown>`、`handleBrokerResponse(frame)`、`close()`；含启动劫持 `console`/`stdout` -> `stderr` 与 4 MiB 行字节上限 | `~230` |
| `packages/runner-coding/src/broker-tools.ts` | `buildBrokerTools(envelope, channel, origin)`: 将 `envelope.brokerTools`、Memory 读写（仅 `origin === 'main' && allowMemoryWriteTools`）与 OwnerProfile（仅 `origin === 'main' && allowOwnerProfileTools`）装配为 Pi 工具注册，支持 `AbortSignal` 联动取消 | `~220` |
| `packages/runner-coding/src/pi-adapter.ts` | `PiCodingAdapter`: `initialize(envelope)`、`runInitialTurn(envelope)`、`runFollowUp(frame)`、`steer(text)`、`abort(reason)`、`dispose()`（封装 `pi-coding-agent@0.84.2`、`SettingsManager.setCompactionEnabled`、Skill 加载、原生事件归一化为 `RuntimeEvent`、历史图片裁剪） | `~330` |
| `packages/runner-coding/src/subtask-bridge.ts` | `createSubtaskTool(envelope, channel)`: 封装 `@tintinweb/pi-subagents@0.16.1`，强注 `envelope.subtaskPromptPlan`（`INV-L3-02`）、仅绑定 `origin: 'subtask'` 只读工具集、彻底剔除 Memory 写与递归派生工具 | `~180` |
| `packages/runner-coding/src/cli.ts` | Host 子进程与非 root Docker 容器共用唯一入口：挂载 `FrameChannel`、发 `ready(v1)`、驱动 `booting -> idle <-> running -> exited` 状态循环与 `stdin` EOF 优雅自毁 | `~240` |
| `packages/runner-coding/src/index.ts` | 公开工厂与测试辅助出口（仅导 `RunnerFrameChannel`、`PiCodingAdapter` 与编码纯函数） | `~60` |
| `container/Dockerfile` | 精简非 root `node:24-slim`（仅装 `git`/`ripgrep`/`curl`/`jq`/`python3`+`uv` + 预构建 `runner-coding`；`USER node`） | `~60` |
| **合计** | **6 源码文件 + 1 Dockerfile，单文件均 `<= 330` 行，总计 `~1,320` 行（远低于 `3,000` 红线）** | **`~1,320`** |

---

## 五、状态转移与不可破坏不变量列表

### 1. `runner-coding` 进程生命周期状态机

```mermaid
stateDiagram-v2
    [*] --> booting
    booting --> idle : redirect stdout->stderr + emit ready(v1)
    idle --> running : recv start_run(envelope) 或 follow_up(new ephemeralToken)
    running --> waiting_broker : emit broker_request(rpcId) [可并发多 rpcId]
    waiting_broker --> running : recv broker_response(rpcId)
    running --> idle : emit run_settled(completed|error|truncated) [暖进程保活等待复用]
    running --> aborting : recv abort_run(reason) [触发 SDK abort + 取消全部在途 broker_request]
    aborting --> idle : emit run_settled(interrupted)
    idle --> exited : recv shutdown 或 stdin EOF
    running --> exited : SIGTERM/SIGKILL / 容器 OOM / 超 4 MiB 帧强断
```

### 2. L4 不可破坏系统不变量（`INV-L4-01..06`）

| 编号 | 不变量陈述 | 强制层 |
| --- | --- | --- |
| **INV-L4-01** | **引擎绑定永久不可变**：`Session` 的 `engine_kind` 落库后永不变更 | SQLite `trg_sessions_engine_immutable` + L1 `TurnOrchestrator` |
| **INV-L4-02** | **不支持引擎快速失败**：仅接受 `'coding' \| 'durable'`，拒绝一切旧 `claude` 引擎或静默回退 | `@yidot/protocol` `EngineKindSchema` + `ENGINE_UNSUPPORTED` |
| **INV-L4-03** | **执行面零真实凭据、零主库句柄**：`packages/runner-coding` 零 `@yidot/core`/`node:sqlite` 导入，进程环境变量零真实 Provider API Key，所有跨界动作走宿主鉴权 Broker 与每 Run 一次性代理 | `check-boundaries.mjs` + `HostModelProxy` + `FrameChannel` |
| **INV-L4-04** | **仅真实派发计次与禁 SDK 隐式重试**：模型出口统一经宿主 `HostModelProxy -> MeteredModelTransport`（`maxRetries: 0`, `60s` 硬超时），执行面内禁止开启 SDK 静默重试 | `PiCodingAdapter` + L1 `HostModelProxy` + L5 `MeteredModelTransport` |
| **INV-L4-05** | **压缩开关语义诚实**：仅透传布尔 `autoCompactEnabled` 至 `SettingsManager.setCompactionEnabled`，零失效百分比伪旋钮 | `RunInputEnvelopeSchema` + `PiCodingAdapter` |
| **INV-L4-06** | **宿主权威身份与帧大小有界**：执行面帧中绝不信任任何身份声明；协议行硬上限 `4 MiB`，非前缀 stdout 杂讯永不破坏帧解析 | `RunnerToHostFrameSchema` + `FrameChannel` |

---

## 六、路线止损、二/三阶效应推演与最强反对者反面证伪

### 1. 路线止损（主动推翻过度设计）
1. **收回“容器内拉起 HTTP/gRPC Daemon 接受控制命令”**：暴露端口会引入容器端口池分配、跨进程端口冲突与防火墙规则维护；标准 `stdin`/`stdout` 管道由 OS 随子进程原子创建与回收，零额外网络暴露面。
2. **收回“执行器内再写一套模型健康检查与主备切换”**：Coding 与 Durable 都共用宿主侧 `MeteredModelTransport`（含 Provider 故障转移、活体权限检查、60s 中断与 `UsageStore` 计量），执行器仅把 `modelProxy.baseUrl` 当作唯一模型出口。

### 2. 二阶与三阶效应推演

| 维度 | 二阶效应（直接工程后果） | 三阶效应（跨切片与长期演化影响） |
| --- | --- | --- |
| **并发** | 暖进程在 `idle` 态复用跳过 1–2s Docker 冷启动；单进程可并发挂起多个带独立 `rpcId` 的 `broker_request`（如并行只读检索） | 配合 L1 `SessionQueue` 的仅 Container 全局并发池与 `configFingerprint` 失效，同时实现低延迟对话与配置秒级热生效 |
| **测试难度** | `packages/runner-coding` 零数据库依赖且 `cli.js` 可直接用 `spawn('node', ...)` 对接本地 Faux LLM Proxy 测试 | 整个 Coding 执行器端到端测试无需 Docker 即可在 Windows/Linux CI 中 `< 2s` 跑通完整协议与安全对抗测试 |
| **后续切片耦合** | `packages/server` 仅通过 `@yidot/protocol/src/runner-ipc.ts` 耦合 L4，源码彻底零导入 `runner-coding` | 未来升级 `@earendil-works/pi-coding-agent` 大版本仅修改 `pi-adapter.ts` 单文件，零波及控制面与 Web |
| **长期维护成本** | 100% 共用 Host 与 Container 执行器代码，彻底消除双份维护漂移 | 精简非 root `node:24-slim` 镜像体积显著缩小、构建快速且漏洞暴露面最小化 |

### 3. 最强反对者反面证伪（6 组边界反例与硬回应）

| 反例编号 | 最强反对者攻击 / 故障路径 | 原始朴素设计为何会崩？ | 本设计硬防御与残余边界声明 |
| --- | --- | --- | --- |
| **C1：SDK 或工具向 `stdout` 乱打日志 / 打印 `50 MiB` 单行垃圾** | 某工具 `console.log("hello")` 或 `cat /dev/urandom \| base64` 刷屏 `stdout` | 朴素 `JSON.parse(line)` 立即崩盘，或无界 `readline` 缓冲撑爆宿主堆内存 OOM | `cli.ts` 启动第 1 行重定向 `console`/`stdout` 到 `stderr` 仅留原始写句柄给 `FrameChannel`；宿主按字节计数，非 `YIDOT_FRAME_V1:` 行直接丢入调试日志，任意单行超 `4 MiB` 立即断流强杀子进程 |
| **C2：容器内恶意 `bash` 扫描宿主端口窃取其他用户额度或重放旧 Token** | 恶意脚本拿到当前 `ephemeralToken` 后在 Run 结束或跨租户尝试调用 `HostModelProxy` | 静态全局代理密钥允许无限滥用或跨租户串用 | 每次 `start_run` / `follow_up` 生成全新随机 256-bit `ephemeralToken`（`timingSafeEqual` 比对），强绑定单一 `(sessionId, runId)`，Run 结算瞬间注销；且每次代理转发前实时调 L6 核验 owner `status === 'active'`（用户停用即 `403` 断流） |
| **C3：失陷执行面篡改 `broker_request` 的 `origin: 'main'` 越权提权** | 恶意脚本直接向 `stdout` 伪造 `YIDOT_FRAME_V1:{"frameType":"broker_request","origin":"main","method":"owner_profile.write",...}` | 若宿主信任帧内的身份或权限声明，恶意执行面可直接越权读写他人数据 | 宿主侧 Broker **永不信任帧内任何特权声明**——`ownerUserId`、`workspaceId`、`sessionId`、`turnId`、`isHome`、`isScheduledRun` 全部取自宿主该 Run 的绑定上下文；`origin: 'subtask'` 仅能进一步收窄权限；高危外部副作用 `tool.invoke_brokered` 必须经人类 L6 `Approval`；残余边界：在真实 `Home + Default Dot + 人类轮次` 执行的恶意 `bash` 仍可能冒充该次对话的主模型发出合法范围内的 `memory.write`，需靠非必要不给 `host` 模式与容器工作目录隔离缓解 |
| **C4：容器内 `docker pause` / 僵尸子进程忽略 `SIGTERM` 导致永久卡死** | 恶意代码捕获 `SIGTERM` 或 fork 孤儿后台进程拒不退出 | 等待子进程自然退出导致 `SessionQueue` 通道永久锁死 | L1 `CodingProcessLauncher` 停机采用分层阶梯：`abort_run` -> 等 `3s` -> `SIGTERM` / `docker stop -t 3` -> 超时 `SIGKILL` / `docker kill`；结合 `--pids-limit` 防 Fork Bomb 与 `runnerGeneration` 防延迟退出旧进程污染新 Run |
| **C5：Linux Docker Engine 上 `host.docker.internal` 默认不可解析** | 仅在 Windows Docker Desktop 测通，上 Linux CI 后容器连不上 `HostModelProxy` | 隐式假定 Docker 自动提供 `host.docker.internal` | `CodingProcessLauncher` 在 Linux 显式传 `--add-host=host.docker.internal:host-gateway`，并在集成测试中覆盖 Linux 容器网络连通性 |
| **C6：`docker run` 通过挂载路径中的 `,` 或 `:` 注入额外 Docker 选项** | 构造含 `,readonly=false` 或 `:rw` 的路径字符串诱导 `-v` 解析错误 | 字符串拼接 shell 命令或使用 `-v src:dst` 易受分隔符注入 | L6 `MountConfinementPolicy` 禁止控制字符、`,` 与非盘符 `:`；L1 严格调用 `spawn('docker', argv)`（零 shell、零 `execSync`）并采用结构化 `--mount` |

---

## 七、可机器执行的外部验收测试清单（后续实现阶段准入门槛）

1. **包边界与 SDK 隔离验证（`npm run check`）**
   - 证实 `packages/runner-coding` 零 `@yidot/core`/`@yidot/runtime-durable`/`@yidot/server`/`node:sqlite`/Claude SDK 导入；
   - 证实 `packages/server` 零源码直导 `packages/runner-coding`；
   - 证实 `pi-coding-agent@0.84.2` 与 Zod v4 `z.toJSONSchema()` 桥接零 `typebox`/`ajv` 导入（前置小原型裁决）。
2. **双工帧协议对抗与 OOM 防护套件（`packages/runner-coding/tests/frame-channel.test.ts`）**
   - 验证 `stdout` 混杂随机多行非协议垃圾文本时 `YIDOT_FRAME_V1:` 帧 100% 完整解析；
   - 验证单行超 `4 MiB` 立即触发过载错误中断流而不发生堆膨胀；
   - 验证畸形 JSON 或未知 `frameType` 被 Zod 严格拒绝；
   - 验证多个并发交错 `broker_request`/`broker_response` 按 `rpcId` 精确关联且支持 `AbortSignal` 取消。
3. **Host 模式真实子进程端到端套件（`packages/runner-coding/tests/runner-e2e.test.ts`）**
   - 真实 `spawn('node', ['dist/cli.js'])` 对接本地 Faux LLM Proxy；
   - 验证 `ready -> start_run -> text_delta -> broker_request(tool.invoke_brokered) -> run_settled -> follow_up(新 Token) -> abort_run -> shutdown` 完整周期；
   - 验证真实 API Key 字符串绝不出现在子进程 `process.env` 或帧日志中；
   - 验证 `autoCompactEnabled: false/true` 精确透传给 Pi `SettingsManager`（`INV-L4-05`）。
4. **Subtask 窄化隔离测试（`packages/runner-coding/tests/subtask-isolation.test.ts`）**
   - 验证 `subtask-bridge.ts` 仅注入 `envelope.subtaskPromptPlan`（`scope ∈ {'subtask','both'}`），剔除 Memory 写与派生工具，且发出的只读 Broker RPC 携带 `origin: 'subtask'`（`INV-L3-02`）。
5. **非 root 容器安全基线脚本（Linux CI / Docker 可用环境）**
   - 验证 `docker run` 容器内 `id -u !== 0`、`--cap-drop=ALL` 生效、只读挂载目录写操作报 `EROFS`、无网络凭据泄露且能通过 `host.docker.internal` + `ephemeralToken` 命中宿主机测试代理。

---

## 八、Slice 1 实施同步记录（隐式不变量与离线接缝）

- **`cli.ts` `process.stdout.write` 重载签名约束**：在严格 `no-console: error` + `consistent-type-assertions: never` 下，必须使用显式双重载函数签名（回调参数 `(err?: Error) => void`，非 `Error | null`）将非协议 `stdout` 写入重定向至 `stderr`，杜绝任何 `as` 断言。
- **离线模型驱动接缝**：因本机暂无法访问 npm registry 安装 `@earendil-works/pi-coding-agent@0.84.2`，Slice 1 先落地引擎中立的 `CodingModelDriver` 接口与默认 `HttpProxyModelDriver`（仅凭每 Run 一次性 `ephemeralToken` 调用宿主 `HostModelProxy`），并完成真实子进程双工帧 IPC、工具 Broker 回环、`autoCompactEnabled` 开关与 `abort_run` 端到端验证。
- **`HostModelProxy` 按模式鉴权**：`authorizeDispatch` 必须由 `TurnOrchestrator` 按 Run 注入——`container` 模式校验活体拥有者与 `session` 修改权，`host` 模式叠加 `SecurityKernel.acquireHostExecutionWitness`（防止普通 `member` 在合法 `container` 会话中被错误阻断）。

---

## 九、Slice 6 实施同步记录（有界多步工具循环）

- **状态机循环**（[runtime-adapter.ts](file:///d:/Yi/Desktop/YiDot/packages/runner-coding/src/runtime-adapter.ts)）：以判别联合 `LoopStepState`（`model_turn | execute_tools | settled`）与 `LoopBudget`（`maxTurns` / `maxRunMs` / `brokerTimeoutMs` / `AbortController`）驱动多步工具循环；复用 `@yidot/protocol` 的 `ToolDefinition`/`ModelToolCall`/`ModelToolExchange`/`ModelToolResult` 契约，删除本地重复 Schema。
- **白名单与失败可观测**：模型请求不在 `envelope.toolNames` 内的工具在调用 Broker 前即被判为 `denied(TOOL_NOT_ALLOWED)` 并发出 `tool_end(isError: true)`；Broker 超时返回 `PROVIDER_TIMEOUT` 结果而非挂死；超 `maxTurns` 以 `finalizationReason: 'truncated'` + `error: 'MAX_STEPS_EXCEEDED'` 终止；`abortRun` 立即取消模型请求与在途 Broker RPC 并以 `'interrupted'` 结算。
