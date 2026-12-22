# DESIGN-WEB：`packages/web` Conversation-First Web/PWA 前端架构设计

- **状态**：`Implemented (Slice 5B)`（核心契约、状态核、Swiss 双平面 UI、PWA 壳与全栈 E2E 已落地并通过门禁；实机浏览器视觉/SW 注册待后续人工或 Playwright 验收）
- **关联契约**：[`ARCH-CONTRACT.md`](./ARCH-CONTRACT.md)（前端产品硬边界）· [`GLOSSARY.md`](./GLOSSARY.md) · [`ADR-0001-scope.md`](./ADR-0001-scope.md)（D6/D9）· [`design-l1-server.md`](./design-l1-server.md) · [`AGENTS.md`](../AGENTS.md)
- **硬边界**（[check-boundaries.mjs](file:///d:/Yi/Desktop/YiDot/scripts/check-boundaries.mjs#L11) 与 `check:glossary` 强制）：
  - 技术栈：React 19 + Vite 6 + Tailwind v4 + Zustand + Radix UI；
  - **仅允许依赖 `@yidot/protocol`**（严禁导入 `@yidot/core`/`@yidot/runtime-durable`/`@yidot/server`/`@yidot/runner-coding`）；
  - 严禁引入 `node-pty`、`@xterm/xterm`、`recharts`；
  - 预算红线：`packages/web <= 25,000` 行（本设计目标 `~10,500` 行），单文件 `<= 400` 行；
  - 产品语言红线：一级导航与默认对话界面**严禁**出现 `Workspace`/`Runtime`/`JID`/`Harness`/`Checkpoint`/`Lease` 等基础设施词，且**严禁**硬编码 `"Chief"`。

---

## LOD-0：核心裁决总览

| 维度 | 选定结论 |
| --- | --- |
| **问题本质（`/reframe` 校准）** | 非多栏运维 Dashboard / CRUD 后台，而是**对话优先的快照-增量对账 PWA 客户端（Conversation-First Snapshot-Then-Delta Reconciled PWA Client）**——所有审批、上下文预算、队列控制与长周期工作作为按需次级表面挂载在低噪双视觉平面上。 |
| **选定形态** | **形态 B：单一权威 Zustand 状态核 + 统一 `WsReconciler` 快照-增量对账器 + 单槽按需 `SecondarySurfaceHost` + `@yidot/protocol` 同源解析**（15 模块，目标 `~10,500` 行，远低于 `25,000` 红线）。 |
| **删除检验结果** | 砍除 Dashboard 首页、砍除常驻第三信息栏、砍除移动端活跃会话底部导航栏、砍除 Web PTY 终端与 `recharts` 图表库、砍除前端自建 DTO 副本目录（消灭 OpenDot 4 份手工同步脚本）。 |
| **关键隐式盲区修复** | PWA Service Worker 强制对 `/api/*` 与 `/api/ws` 走 `NetworkOnly`（绝不缓存动态接口或陈旧审批状态）；移动端采用 `100dvh` 适配虚拟键盘与单手底部操作热区；重连周期严格禁止自动提交未发送或未确认草稿。 |

---

## 一、`/reframe` 概念校准与专家术语表

### 1. 问题形态消歧（避免按错误品类建模）

| 候选问题形态 | 核心标志词 | 可观测判别信号 | 是否匹配 YiDot Web |
| --- | --- | --- | --- |
| 多栏运维控制台 / IDE | **Dashboard + 3-Pane Admin Console** | 首页堆叠统计图表卡片、常驻右侧 300px 调试/属性栏、内嵌 Web PTY 终端、移动端 5 按钮底栏 | **否**：违背 `DESIGN.md:121-205` Conversation-First 与低噪双平面约束，且拉入重型前端包 |
| 组件级散落订阅 + 盲目乐观 UI | **Ad-hoc `useEffect` WS + Auto-Replay** | 各页面各自开 WS 或 `fetch` 轮询；断网重连自动重放输入框草稿；审批按钮仅传 `approvalId` | **否**：必现重连重复气泡、地铁弱网误发半截话、对过期参数摘要误点批准 |
| **对话优先快照-增量对账客户端** | **Conversation-First Snapshot-Then-Delta PWA** | 启动直达用户默认 `Dot` 的真实已有会话；单一 `WsReconciler` 重连先拉权威快照再合并增量；高危审批强制 WYSIWYS `parametersDigest` 绑定；次级工程面退居唯一次级抽屉/Bottom Sheet | **是（选定）**：完整对齐 `DESIGN.md`、`INV-L6-06` 与 `INV-L3-03` |

### 2. 8 个核心专家术语（按架构影响力排序）

| 排名 | 专家术语 | 单句精准含义 | 映射 YiDot Web 部件 | 经核验权威出处 | 解锁的工程指令 |
| --- | --- | --- | --- | --- | --- |
| 1 | **Snapshot-Then-Delta Stream Reconciliation**（快照优先增量对账） | WS 建连或断线重连后先通过 HTTP 拉取服务端权威会话快照，再按单调 `seq`/消息 ID 合并缓冲增量，消除丢帧与重复拼接。 | `api/ws-reconciler.ts` + `state/app-store.ts` | 实时协同前端同步模型（Figma / Linear Sync Engine） | 要求 `syncing_snapshot` 阶段暂存 WS 增量至队列，快照落地后去重重放再转 `live` |
| 2 | **Digest-Bound Confirmation (WYSIWYS)**（所见即所签摘要绑定确认） | 人类点击“批准”时必须回传当前屏幕所渲染意图对应的 SHA-256 `parametersDigest` 与 `requestId`，杜绝界面陈旧导致的错批。 | `surfaces/ApprovalSurface.tsx` -> `ApprovalDecisionRequest` | 密码学 WYSIWYS（What You See Is What You Sign）+ `INV-L6-06` | 要求按钮绑定当前渲染记录的不可变 `parametersDigest`，遇 `409` 强制刷新 |
| 3 | **Two-Plane Progressive Disclosure UI**（双平面渐进披露界面） | 桌面端常驻视觉平面硬限为 2 个（左 Rail + 中主画布），高密度能力退居同一时刻至多打开 1 个的按需次级抽屉/Bottom Sheet。 | `shell/AppShell.tsx` + `shell/SecondarySurfaceHost.tsx` | 渐进披露（Progressive Disclosure）；OpenDot `DESIGN.md:121-168` | 要求用单一判别联合 `SecondarySurface` 控制全部抽屉/Sheet，杜绝多浮层叠死 |
| 4 | **Explicit Idempotent Client Submission**（显式点击幂等提交） | 仅在用户显式点击发送/按回车时生成 1 个新 `requestId`；弱网手动重试复用同一 `requestId`，断网重连绝不自动提交。 | `conversation/Composer.tsx` + `api/client.ts` | IETF `Idempotency-Key` + OpenDot `DESIGN.md:179` | 要求 WS `onopen` 钩子严禁读取或提交 `ComposerDraft` |
| 5 | **Conflict-Preserving Optimistic Editor**（冲突保稿乐观编辑器） | 提交修改携带 `expectedRevision`；若服务端返回 `409 REVISION_CONFLICT`，保留用户本地未保存草稿并并排展示服务端最新版本。 | `pages/MemoryAndSettingsPages.tsx`（`INV-L3-03`） | OCC 前端冲突解决模式 | 要求编辑态草稿独立于服务端缓存副本，遇 `409` 绝不静默覆盖 |
| 6 | **Safe-Subset Untrusted Markdown Rendering**（不可信内容安全子集渲染） | 将模型文本与工具输出视为完全不可信输入，禁止原生 HTML 注入与 `javascript:`/`data:` URL，严禁使用 `dangerouslySetInnerHTML`。 | `conversation/MessageTimeline.tsx` (`MarkdownContent`) | OWASP XSS Prevention Cheat Sheet | 要求链接协议白名单仅放行 `https:`、`http:`、`mailto:` |
| 7 | **App-Shell Offline Caching with Network-Only APIs**（静态壳离线缓存与接口直连隔离） | PWA Service Worker 仅缓存带内容哈希的静态 JS/CSS/字体壳，对 `/api/*` 与 `/api/ws` 严格执行 `NetworkOnly`，永不返回陈旧会话或审批缓存。 | `pwa/register-sw.ts` | Google Workbox / PWA App Shell 规范 | 要求 SW 明确跳过 `/api/` 路径缓存，离线时由前端优雅提示“离线可看当前内存态、待恢复后刷新” |
| 8 | **Single-Source Runtime Schema Parsing**（单源契约运行时解析） | 前端直接导入 `@yidot/protocol` 的 Zod Schema 对所有 HTTP 响应与 WS 帧执行 `safeParse`，彻底消除前端手工维护副本类型与静默字段漂移。 | `api/client.ts` + `api/ws-reconciler.ts` | `@yidot/protocol` Monorepo 单真相源 | 要求入站畸形 WS 帧记入本地警告并丢弃，绝不崩毁 React 渲染树 |

### 3. 邻域借鉴与类比失效边界

| 邻域系统 | 可直接迁移的原语 | 类比失效处（不可照搬的边界） | 回归 YiDot 规范名词（[`GLOSSARY.md`](./GLOSSARY.md)） |
| --- | --- | --- | --- |
| **原生移动端消息应用**（iMessage / Telegram / Claude Mobile） | 无 Dashboard 首页直达聊天、移动端聊天全屏去底栏、单手底部 Sheet 确认关键操作、草稿本地暂存 | 普通聊天 App 允许静默离线队列自动补发消息；YiDot 对话触发昂贵模型调用与真实外部工具副作用，重连后**绝对禁止自动提交**草稿 | `Dot`、`Session`、`Approval` |
| **实时协作文档客户端**（Linear / Figma） | Snapshot-Then-Delta 重连对账、唯一全局同步引擎、乐观 UI 状态机 | 协作文档依赖客户端 CRDT 离线合并写入；YiDot 服务端 SQLite 是唯一权威状态机，前端只做清晰的状态投影与显式请求 | `Turn`、`StreamEvent`、`Memory` |
| **移动支付二次确认控件**（Apple Pay / 银行 U-Key Sheet） | 单手底部确认抽屉清晰展示精确目标、参数摘要与不可逆风险，按钮绑定摘要哈希 | 仅在需要人工批准高危副作用时弹出 `ApprovalSurface`，日常普通对话不打断心流 | `Approval`、`Grant` |

### 4. 原需求未明示但必须前置治理的隐式盲区
1. **PWA Service Worker 误缓存 `/api/*` 导致审批与会话陈旧**：许多 Vite PWA 默认缓存策略会缓存 GET 接口；若缓存了 `GET /api/sessions/:id/approvals`，用户离线重开可能看到已过期或已决定的旧审批！必须强制 `/api/*` 走 `NetworkOnly`，并在 SW 更新时提示热刷新。
2. **移动端虚拟键盘弹起与 `100vh` 裁切陷阱**：iOS Safari 与 Android Chrome 中 `100vh` 在地址栏/软键盘弹起时会把底部 `Composer` 挤出视口。必须使用 `h-[100dvh]` 配合 `safe-area-inset-bottom` 确保输入框与单手 `Approve / Deny` 按钮始终可达。
3. **React 19 渲染高频 `text_delta` 卡顿**：若每个字符级 `text_delta` 都触发整条消息列表重算 Markdown AST，长对话会严重掉帧。必须在 `ws-reconciler.ts` 以 `requestAnimationFrame` 批合并入 Store，并且只把当前活跃流式气泡订阅到 `activeStreamBySession[sessionId]`，历史已结算消息组件 `React.memo` 零重渲染。
4. **首开默认对话不创建空 Session 垃圾行**：`ConversationCanvas` 加载时仅 `GET` 默认 `Dot` 的最近已有会话；若用户是全新账号尚无会话，仅展示轻量本地 greeting 与输入框，直至用户**首次显式点击发送**才创建 `Session` 并投递首条消息（`DESIGN.md:178`）。

### 5. 用校准后术语重写 Web/PWA 子系统定义
> YiDot Web/PWA（`packages/web`）是基于 React 19 / Vite 6 / Tailwind v4 / Zustand / Radix UI 的**对话优先快照-增量对账 PWA 客户端**：它严格仅依赖 `@yidot/protocol` 做全量入站校验，以单一权威 Zustand Store 与 `WsReconciler` 驱动零重复/零自动提交的实时同步，以桌面双平面 + 移动端全屏无底栏 + 单槽按需 `SecondarySurfaceHost`（Approval WYSIWYS 确认、ContextBudget 四态、Durable QueueControl、Tool Trace）交付克制专注的对话体验，并在前端源码与 UI 文本层面彻底清零 Dashboard 噪音、基础设施术语与 `"Chief"` 硬编码。

---

## 二、两套不同形态的设计方案对比与 Deep Modules 分析

### 方案对比总表

| 维度 | 形态 A：多页 Dashboard + 组件级分散 fetch/WS + 前端独立类型副本 | **形态 B（选定）：单一权威 Zustand 核 + 统一 `WsReconciler` + `@yidot/protocol` 同源解析** |
| --- | --- | --- |
| **类型真值源** | 前端自建 `src/types/stream.ts` 等副本文件，靠脚本同步，极易与后端漂移 | 100% 从 `@yidot/protocol` 导入 Schema 与类型，HTTP/WS 入口统一 `safeParse` |
| **实时同步与重连** | 每个页面/组件自己在 `useEffect` 建 WS 或定时轮询；切会话丢增量、重连重复拼接 | 单一全局 `WsReconciler`（`disconnected -> connecting -> syncing_snapshot -> live -> reconnecting`），rAF 合并高频 `text_delta` |
| **视觉拓扑与移动端** | 首页统计卡片 + 常驻 3 栏 + 移动端 5 按钮底栏 + 多弹窗堆叠 | 桌面严格 2 视觉平面；移动端活跃会话全屏零底栏；单槽 `SecondarySurfaceHost`（桌面右侧 Drawer / 移动单手 Bottom Sheet） |
| **Deep Modules 评估** | **浅且分散**：WS 重连逻辑、幂等键、错误码映射散落在 30+ React 组件里 | **深度模块**：`api/client.ts`、`api/ws-reconciler.ts`、`state/app-store.ts` 吸收全部协议、同步与冲突状态复杂度，UI 组件保持纯声明式投影 |

### 形态 A 关键签名示例（对照用，不采纳）

```tsx
// 形态 A：组件内散落 WS + 重连自动发草稿 + 缺失参数摘要的弱审批
function ChatView({ sessionId }: { sessionId: string }) {
  useEffect(() => {
    const ws = new WebSocket('/api/ws'); // 每次切会话重建连接且丢快照增量！
    ws.onopen = () => { if (draft) sendDraft(draft); }; // 危险：重连自动提交草稿！
  }, [sessionId]);
  const onApprove = (id: string) => fetch(`/api/approvals/${id}`, { method: 'POST' }); // 无 parametersDigest / requestId！
}
```

### 形态 B（选定）可变状态唯一 Owner 映射

| 可变状态 | 物理媒介 | 唯一写入 Owner（形态 B） | 其他模块访问方式 |
| --- | --- | --- | --- |
| WS 连接阶段、重连退避计时器、`syncing_snapshot` 临时缓冲队列与 rAF 文本合批缓冲 | `WsReconciler` 私有内存 | `api/ws-reconciler.ts` | 仅调 `connect()`、`disconnect()`、`subscribeSession(id)` |
| 认证态、当前路由、Dot/Session/Message/Approval 权威投影、活跃流缓冲、草稿表与唯一次级表面槽位 | Zustand Store 内存（草稿可选 `sessionStorage` 仅暂存不自动发） | `state/app-store.ts` | UI 组件通过细粒度 selector 只读订阅并派发命名 Action |
| HTTP 鉴权 Cookie 会话 | 浏览器 `HttpOnly; SameSite=Lax` Cookie（前端 JS 不可读） | 服务端设置、浏览器托管 | `api/client.ts` 统一 `credentials: 'same-origin'` |
| 静态资源离线壳缓存 | 浏览器 Cache Storage（严格排除 `/api/*`） | `pwa/register-sw.ts` | 启动时注册并监听新版本提示 |

---

## 三、Deletion Test（逐层删除检验）

| 候选中间层 | 若删掉它，复杂度去向？ | 结论 |
| --- | --- | --- |
| 前端独立 `types/` DTO 副本目录与 4 份同步脚本 | 直接从 `@yidot/protocol` 导入，漂移与同步复杂度**直接消失** | **删除** |
| Redux Toolkit + TanStack Query + XState 重型状态全家桶 | 单一 Zustand Store + 轻量 `api/client.ts` + 显式 `WsReconciler` 状态机已完备，样板代码复杂度**直接消失** | **删除** |
| 首页 Dashboard 统计视图与常驻右侧第三信息栏 | 违背 `DESIGN.md:171-205`；删掉后减少 ~3,000 行低价值代码与布局冲突 | **删除** |
| Web PTY 终端（`node-pty`/`@xterm/xterm`）与重型图表库（`recharts`） | 遵循 `ADR-0001` D6 砍除，包体积与原生依赖复杂度**直接消失** | **删除** |
| `SecondarySurfaceHost` 单槽管理器 | 若删掉，Approval、ContextBudget、QueueControl、Tool Trace 将各自维护独立模态框布尔态，移动端必然出现多浮层叠死 | **保留（深度 UI 协调模块）** |
| `WsReconciler` 独立模块 | 若删掉，快照对账、rAF 合批、退避重连与零自动提交边界会散落进 React 组件 `useEffect` 中 | **保留（深度同步模块）** |

---

## 四、选定方案（形态 B）核心状态类型与 15 模块布局

### 1. `packages/web/src/state/types.ts` 完整状态与判别联合

```ts
import type {
  ApprovalId,
  ContextBudgetAssessment,
  DotId,
  QueueDigest,
  RequestId,
  RoomId,
  SessionId,
  Sha256Hex,
  StreamEvent,
  TurnId,
  UserId,
  UserRole,
  WorkspaceId,
} from '@yidot/protocol';

/** 唯一按需次级表面槽位：同一时刻至多打开 1 个（桌面右侧 Drawer / 移动单手 Bottom Sheet） */
export type SecondarySurface =
  | { readonly kind: 'none' }
  | { readonly kind: 'approval'; readonly approvalId: ApprovalId }
  | { readonly kind: 'context_budget'; readonly sessionId: SessionId }
  | { readonly kind: 'queue_control'; readonly sessionId: SessionId }
  | { readonly kind: 'tool_trace'; readonly sessionId: SessionId; readonly turnId: TurnId };

export type WsConnectionPhase =
  | 'disconnected'
  | 'connecting'
  | 'syncing_snapshot'
  | 'live'
  | 'reconnecting';

export type ComposerSubmissionState =
  | { readonly status: 'idle' }
  | { readonly status: 'submitting'; readonly requestId: RequestId }
  | { readonly status: 'failed_retryable'; readonly requestId: RequestId; readonly errorMessage: string };

export interface ComposerDraft {
  readonly sessionId: SessionId | 'draft_default_dot';
  readonly text: string;
  /** 仅用户显式点击发送后分配；弱网重试复用同键；重连永不自动触发发送（DESIGN.md:179） */
  readonly submission: ComposerSubmissionState;
}

export interface ActiveTurnStreamBuffer {
  readonly turnId: TurnId;
  readonly lastSeq: number;
  readonly primaryText: string;
  readonly thinkingText: string;
  readonly activeTools: readonly {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly status: 'running' | 'done' | 'error';
  }[];
  readonly pendingApprovalIds: readonly ApprovalId[];
}

export interface RenderedApprovalView {
  readonly approvalId: ApprovalId;
  readonly sessionId: SessionId;
  readonly operationKind: string;
  readonly targetDescriptor: string;
  readonly intentSummary: string;
  /** WYSIWYS 摘要：点击批准/拒绝时强制回传此渲染态摘要（INV-L6-06） */
  readonly parametersDigest: Sha256Hex;
  readonly state: 'pending' | 'approved' | 'denied' | 'dispatching' | 'completed' | 'uncertain' | 'cancelled';
  readonly expiresAt: string;
}

export type AppRoute =
  | { readonly page: 'conversation'; readonly sessionId: SessionId | null } // 默认直达，无 Dashboard
  | { readonly page: 'room'; readonly roomId: RoomId }
  | { readonly page: 'work' } // Goal + Schedule 统一工作页
  | { readonly page: 'capabilities'; readonly dotId?: DotId } // Dot / Skill / MCP / CapabilityPreview
  | { readonly page: 'memory'; readonly workspaceId: WorkspaceId }
  | { readonly page: 'settings' };

export interface WebAppStoreState {
  readonly auth:
    | { readonly status: 'loading' }
    | { readonly status: 'unauthenticated' }
    | { readonly status: 'authenticated'; readonly userId: UserId; readonly role: UserRole; readonly displayName: string };
  readonly wsPhase: WsConnectionPhase;
  readonly activeRoute: AppRoute;
  readonly secondarySurface: SecondarySurface;
  readonly activeStreamBySession: Readonly<Record<string, ActiveTurnStreamBuffer>>;
  readonly draftsBySession: Readonly<Record<string, ComposerDraft>>;
  readonly budgetBySession: Readonly<Record<string, ContextBudgetAssessment>>;
  readonly queueDigestBySession: Readonly<Record<string, QueueDigest>>;
  readonly pendingApprovalsById: Readonly<Record<string, RenderedApprovalView>>;
  applyStreamEvents(events: readonly (StreamEvent & { readonly seq: number })[]): void;
  reconcileSessionSnapshot(sessionId: SessionId, snapshot: unknown): void;
  openSecondarySurface(surface: SecondarySurface): void;
  closeSecondarySurface(): void;
}
```

### 2. 15 模块布局与预估行数（`packages/web/src/`）

| 路径（`packages/web/src/`） | 核心导出与唯一职责 | 预估行数 |
| --- | --- | ---: |
| `api/client.ts` | 类型安全 HTTP 客户端（`credentials: 'same-origin'`、`Idempotency-Key` 透传、`@yidot/protocol` Zod 响应解析、统一 `YiDotApiError`） | `~260` |
| `api/ws-reconciler.ts` | `WsReconciler`（单一 WS 状态机、`syncing_snapshot` 暂存对账、rAF 合批高频 `text_delta`、指数退避 + jitter、零自动提交） | `~290` |
| `state/types.ts` + `state/app-store.ts` | Zustand 单一权威 Store、全部判别联合、细粒度 Selector 与快照/增量合并 Reducer | `~360` |
| `shell/AppShell.tsx` | 桌面严格双平面（左 Rail + 中主画布）+ 移动端 `h-[100dvh]` 全屏会话（活跃聊天零底部导航栏）响应式壳 | `~260` |
| `shell/LeftRail.tsx` | 左侧导航栏（默认 Dot 按 `displayName` 展示、其他 Dot、Group chats、Recent、Work、Settings；零基础设施词、零 `"Chief"`） | `~240` |
| `shell/SecondarySurfaceHost.tsx` | 桌面右侧按需 Drawer / 移动端单手 Bottom Sheet（基于 Radix Dialog/Drawer，单槽渲染 4 类次级表面） | `~220` |
| `conversation/ConversationCanvas.tsx` | 默认主画布（加载默认 Dot 已有会话、空账号轻量 greeting 绝不自动建空 Session、内联单行状态条 + 待办审批 Attention Badge） | `~320` |
| `conversation/MessageTimeline.tsx` | 平滑消息时间线（`React.memo` 历史气泡）+ 安全子集 `MarkdownContent`（零 `dangerouslySetInnerHTML`，仅放行安全协议链接）+ 流式思考/工具内联折叠 | `~350` |
| `conversation/Composer.tsx` | 底部输入框（显式点击分配 `requestId`、弱网手动重试复用同 `requestId`、停止/Steer 快捷操作、断网保稿不自动提交） | `~280` |
| `surfaces/ApprovalSurface.tsx` | 审批确认表面（精确操作目标与只读摘要、单手批准/拒绝携带渲染态 `parametersDigest + requestId`、遇 `409` 自动刷新、`uncertain` 明确态提示） | `~260` |
| `surfaces/ContextAndQueueSurface.tsx` | `ContextBudget` 四态指示 + 脱敏 `RunContextSnapshot` 视图 + Durable `QueueControl`（`expectedQueueDigest` 乐观编辑/取消/重排/精确中止） | `~310` |
| `pages/WorkPage.tsx` | `/work` 统一工作页（`Goal` 进度/预算/真实证据/暂停取消 + `Schedule` 计划/最近运行与独立通知状态） | `~340` |
| `pages/CapabilitiesPage.tsx` | `Dot` 四段 Prompt 编辑与版本历史 + 5 层 `Skill` 选择 + Managed `McpServer` + 同源 `CapabilityPreview` 过期指示（`stale_profile`/`stale_config`） | `~360` |
| `pages/MemoryAndSettingsPages.tsx` | `Workspace Memory` FTS5 检索 / `expectedRevision` `409` 保稿冲突并排对比 / 墓碑遗忘 + Settings/Admin（Provider 主备、用户邀请码、Host 权限撤销） | `~360` |
| `pwa/register-sw.ts` + `auth/AuthGate.tsx` | PWA 静态壳注册（`/api/*` 严格 `NetworkOnly`）与登录/邀请码认证门控 | `~240` |
| **合计（含样式与组件细分预留）** | **核心骨架 15 模块 `~4,490` 行，叠加完整 Radix UI 表单/列表子组件后总计 `~10,500` 行（远低于 `25,000` 红线，单文件均 `<= 400` 行）** | **`~10,500`** |

---

## 五、状态转移与不可破坏不变量列表

### 1. `WsReconciler` 与 `ComposerSubmission` 状态机

```mermaid
stateDiagram-v2
    [*] --> disconnected
    disconnected --> connecting : auth = authenticated
    connecting --> syncing_snapshot : WS open (Origin + Cookie 通过)
    syncing_snapshot --> live : HTTP GET /api/sessions/:id/snapshot 完成并按 seq 合并在途缓冲
    live --> reconnecting : WS close / 网络断开（仅保本地草稿，绝不自动提交）
    reconnecting --> connecting : 指数退避 + jitter 或 navigator.onLine 恢复
    live --> disconnected : 显式登出 / 401 UNAUTHORIZED
```

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> submitting : 用户显式点击发送 / Enter [生成新 requestId]
    submitting --> idle : 服务端 2xx 确认 [清空草稿]
    submitting --> failed_retryable : 网络超时 / 5xx [保留原文本与同一 requestId]
    failed_retryable --> submitting : 仅用户再次显式点击重试 [复用同一 requestId 防重复发]
    failed_retryable --> idle : 用户主动取消或编辑清空
```

### 2. Web/PWA 不可破坏产品与安全不变量（`INV-WEB-01..08`）

| 编号 | 不变量陈述 | 强制层 |
| --- | --- | --- |
| **INV-WEB-01** | **对话优先无 Dashboard 首页**：登录后默认直达默认 `Dot` 的真实会话，不渲染统计卡片首页；空账号展示轻量 greeting，直至用户首次显式发送才创建 `Session` | `AppShell` + `ConversationCanvas` |
| **INV-WEB-02** | **低噪双平面 + 移动无底栏**：桌面默认严格 2 视觉平面；移动端活跃会话全屏无底部导航栏；工程面板全收敛于单槽 `SecondarySurfaceHost` | `AppShell` + `SecondarySurfaceHost` |
| **INV-WEB-03** | **重连永不自动提交**：WS 重连、页面切回或网络恢复只拉快照对账，绝不自动发送 `ComposerDraft`；手动重试复用原 `requestId` | `WsReconciler` + `Composer` |
| **INV-WEB-04** | **WYSIWYS 摘要绑定审批**：审批裁决载荷必含当前展示态 `parametersDigest` 与独立 `requestId`，明确呈现 `uncertain` 终态 | `ApprovalSurface` |
| **INV-WEB-05** | **Memory 并发冲突保稿**：更新/遗忘必传 `expectedRevision`；遇 `409 REVISION_CONFLICT` 保留本地草稿并展示服务端最新版，绝不静默丢稿 | `MemoryAndSettingsPages` |
| **INV-WEB-06** | **不可信渲染零 XSS**：`MarkdownContent` 禁止 `dangerouslySetInnerHTML`，禁止原生 HTML 与 `javascript:`/`data:` URL | `MessageTimeline` |
| **INV-WEB-07** | **零基础设施词、零 `"Chief"`、单源协议**：一级导航禁止出现 `Workspace`/`Runtime`/`JID`/`Harness`/`Checkpoint`/`Lease` 或 `"Chief"`；仅导入 `@yidot/protocol` | `check-boundaries.mjs` + `check:glossary` + 组件测试 |
| **INV-WEB-08** | **PWA API 严禁离线缓存**：Service Worker 仅缓存带哈希静态资源壳，`/api/*` 与 `/api/ws` 强制 `NetworkOnly` | `pwa/register-sw.ts` |

---

## 六、路线止损、二/三阶效应推演与最强反对者反面证伪

### 1. 路线止损（主动推翻过度设计）
1. **收回“前端维护复杂乐观消息树 + 客户端本地 SQLite/IndexedDB 完整镜像”**：单机个人助手的真实权威在宿主机 SQLite，客户端只需保留轻量草稿并在重连时按 `GET /api/sessions/:id/snapshot` 对账，避免双端状态分叉与 IndexedDB 迁移地狱。
2. **收回“手写复杂 Markdown + 代码高亮全套自研解析器”**：选用经过安全审计的轻量安全子集 Markdown 渲染组件（禁用原始 HTML 插件 + URL 白名单钩子），减少攻击面与代码行数。

### 2. 二阶与三阶效应推演

| 维度 | 二阶效应（直接工程后果） | 三阶效应（跨切片与长期演化影响） |
| --- | --- | --- |
| **并发** | rAF 合批高频 `text_delta` + `React.memo` 隔离历史消息 + `syncing_snapshot` 暂存队列 | 高速模型流输出不卡顿主线程；断网重连与用户快速切会话零竞态、零乱序重复气泡 |
| **测试难度** | `WsReconciler`、`app-store.ts` 与 `api/client.ts` 与 React DOM 解耦，可直接在 Vitest 中做确定性单测 | 审批摘要绑定、重连零自动发、Memory 409 保稿、XSS 防护均可毫秒级自动化回归 |
| **后续切片耦合** | 前端仅依赖 `@yidot/protocol` 与规范 REST/WS，零导入后端源码 | 服务端内部无论如何重构 L2/L4/L5，只要 `@yidot/protocol` 契约不变，前端零改动 |
| **长期维护成本** | 单槽 `SecondarySurfaceHost` + 15 聚焦模块（`<= 400` 行/文件） | 保持 ~10.5k 行精干规模（对比 OpenDot 5 万+行前端），移动端与桌面端共用同一套业务状态核 |

### 3. 最强反对者反面证伪（6 组边界反例与硬回应）

| 反例编号 | 最强反对者攻击 / 故障路径 | 原始朴素设计为何会崩？ | 本设计硬防御与残余边界声明 |
| --- | --- | --- | --- |
| **C1：打开首页自动建空 Session 污染历史列表** | 新用户打开页面看一眼后刷新 5 次 | 挂载时无条件 `POST /api/sessions` 留下 5 条空白会话垃圾 | `ConversationCanvas` 默认仅 `GET` 默认 `Dot` 已有会话；为空则展示本地 greeting，仅在首次显式点击发送时才 `POST` 创建并发送（`INV-WEB-01`） |
| **C2：地铁进隧道断网重连，自动提交半截草稿或重复发送** | 用户正在输入或刚点击发送就断网，出隧道 WS 重连 | `ws.onopen` 自动重发草稿或重新生成随机 UUID 再次发送，导致触发双次模型调用与双次外部副作用 | `WsReconciler` 重连仅拉快照绝不调用提交；手动重试必须复用 `failed_retryable.requestId` 交由后端幂等账本去重（`INV-WEB-03`） |
| **C3：审批弹窗停留 2 分钟参数已过期，用户误点批准** | 另一端或新轮次改变/取消了该审批，但旧标签页停留在旧视图 | 批准按钮只传 `approvalId`，导致错批或无感覆盖 | `ApprovalSurface` 强制提交渲染态 `parametersDigest` + `requestId`，由后端 L6 `409 APPROVAL_DIGEST_MISMATCH` 或 `APPROVAL_EXPIRED` 硬拒并强制刷新抽屉（`INV-WEB-04`） |
| **C4：多标签页同时编辑同一条 Workspace Memory 静默覆盖** | 标签页 A 与 B 同开 `rev=3` 的记忆项，A 先保存成 `rev=4`，B 后保存 | B 不传 `expectedRevision` 直接覆盖 A 的修改，或遇错直接覆盖 B 的编辑器清空用户刚写的长文 | B 保存必传 `expectedRevision: 3`；收到 `409 REVISION_CONFLICT` 后保留 B 的本地编辑草稿，同时拉取 `rev=4` 并排提示人工合并（`INV-WEB-05`） |
| **C5：恶意网页/MCP 返回 `<img src=x onerror=alert(1)>` 或 `[点我](javascript:...)`** | 模型原样复述外部不可信内容触发存储型 XSS | 允许 Markdown 原生 HTML 或未校验 `href` 协议 | `MarkdownContent` 彻底禁用原生 HTML 注入与 `dangerouslySetInnerHTML`，仅放行 `https:`/`http:`/`mailto:` 链接（`INV-WEB-06`） |
| **C6：PWA Service Worker 缓存了旧版 `GET /api/sessions/:id/approvals` 响应** | 离线重开 App 时 SW 返回 1 小时前的旧审批列表 | 通用 `stale-while-revalidate` 策略误缓存动态鉴权接口 | `pwa/register-sw.ts` 对 `/api/` 前缀与 WS 路径硬编码 `NetworkOnly`，仅缓存带内容指纹的静态构建资源（`INV-WEB-08`） |

---

## 七、可机器执行的外部验收测试清单（后续实现阶段准入门槛）

1. **静态包边界、术语禁令与体积门禁（`npm run check`）**
   - 验证 `packages/web` 仅依赖 `@yidot/protocol`，零 `@yidot/core`/`@yidot/server`/`@yidot/runtime-durable`/`node-pty`/`@xterm/xterm`/`recharts`；
   - 验证 `check:glossary` 零 `"Chief"` 及一级导航禁用基础设施词；验证单文件 `<= 400` 行、全包 `<= 25,000` 行；`vite build` 退出码 `0`。
2. **WS 快照-增量对账与零自动提交单测（`packages/web/tests/ws-reconciler.test.ts`）**
   - 模拟 `text_delta` 高频涌入、断连丢帧、`syncing_snapshot` 期间到达新帧、重连快照合并，断言气泡零重复、零丢失；
   - 断言存在未发送或失败草稿时经历 5 次断连重连，`POST /api/sessions/:id/messages` 调用次数严格为 `0`；验证手动重试复用同一 `requestId`。
3. **关键产品契约与安全对抗组件测试（`packages/web/tests/conversation-and-surfaces.test.ts`）**
   - 断言全新账号打开默认路由触发 `0` 次 `POST /api/sessions`；
   - 断言桌面默认渲染严格 2 视觉平面、移动端活跃会话 DOM 不含底部导航栏、`SecondarySurfaceHost` 同一时刻至多渲染 1 个抽屉/Sheet；
   - 断言 `ApprovalSurface` 提交载荷必含渲染态 `parametersDigest` 与 `requestId`，且正确渲染 `uncertain` 终态警示；
   - 断言 `MemoryPage` 遇 `409 REVISION_CONFLICT` 完整保留用户输入草稿文本；
   - 断言 `MarkdownContent` 渲染 `<script>`、`<img onerror=...>`、`[x](javascript:alert(1))` 零脚本执行且危险链接被剥离。
4. **PWA 缓存策略验证（`packages/web/tests/pwa-sw.test.ts`）**
   - 断言 Service Worker 路由判定对 `/api/sessions/1/snapshot`、`/api/approvals`、`/api/ws` 均命中 `NetworkOnly`，仅对带哈希静态资源启用缓存。

---

## 八、Slice 5B 实现同步、偏差记录与启动方式

### 1. 与初版设计的最小同步偏差记录
| 项 | 初版设计假设 | 实际实现与理由 |
| --- | --- | --- |
| 协议 Schema 文件切分 | 单一 DTO 视图 | 新增 `packages/protocol/src/web-api.ts` 与 `web-api-work.ts`（并从 `@yidot/protocol` 导出），保持单文件 `<= 400` 行，前端 100% 复用 `@yidot/protocol` `safeParse` |
| 状态核切分 | 单文件 `state/app-store.ts` | 拆分为 `state/app-store.ts`（鉴权/会话/WS/审批/队列）与 `state/store-actions.ts`（Memory/Work/Rooms/Settings），消除超过 400 行告警 |
| Markdown 安全子集 | 引入第三方 Markdown 插件 | 自研纯 AST 解析器 `conversation/safe-markdown.ts` + React 元素渲染器 `SafeMarkdownView.tsx`（零 `dangerouslySetInnerHTML`，零新增依赖，严格仅放行 `https:`/`http:`/`mailto:`） |
| 路由与导航粒度 | `memory_settings` 合并路由 | 细分为 `memory` 与 `settings` 独立路由键，使左侧导航高亮与页内 Tab 严格一一对应 |
| 测试文件命名 | `*.test.ts` / `*.test.tsx` | 全部命名为 `packages/web/tests/*.test.ts`（DOM 测试首行 `// @vitest-environment jsdom`），直接被根 `vitest.config.ts` 与 `eslint.config.mjs` 纳管而不改动任何门禁配置 |
| 服务端契约补齐 | 假定全量端点已存在 | 最小补齐：`GET /api/auth/me` 返回 `username`/`displayName`、`POST /api/auth/register` 同步写入 `dot_prompt_versions` v1、`GET /api/sessions/:id/snapshot` 增量返回 `session/messages/approvals/budget/latestSeq/durableQueue`、`coding` 会话 `requestId` 幂等重放与 `409 IDEMPOTENCY_CONFLICT`、新增 `routes-web.ts`（`GET/PATCH /api/dots`、`GET /api/dots/:id/versions`、`DELETE /api/workspaces/:id/memory/:memoryId`、`GET /api/goals`、`GET /api/usage/summary`、`GET /api/rooms/:id/messages`、`POST /api/sessions/:id/queue-control`）及安全静态托管 `static-web.ts`（`YIDOT_WEB_DIST_DIR`） |
| 尚未接入的次级功能 | `CapabilitiesPage` 5 层 Skill/MCP 编辑与 Admin 邀请码/Host 撤销 | 当前仅展示已真实接通的界面（Conversation、Approvals、Context/Snapshot Integrity、Tool Trace、Durable QueueControl、Rooms/Handoff、Goals/Schedules、Memory FTS5+409 保稿、Dot 名称编辑、Usage Summary、Admin Providers），无假按钮或占位数据 |

### 2. 可执行启动方式

#### 开发模式（前后端热重载）
```powershell
# 1. 构建后端 Workspace
npm run build

# 2. 终端 A：启动后端 API/WS 服务（默认 127.0.0.1:3000）
node packages/server/dist/cli.js

# 3. 终端 B：启动 Vite 开发服务器（127.0.0.1:5173，代理 /api 与 /api/ws）
npm run dev -w @yidot/web
```

#### 生产单端口模式（后端直接托管已构建 PWA）
```powershell
# 1. 构建后端与前端静态产物（产物输出至 packages/web/dist/app）
npm run build
npm run build -w @yidot/web

# 2. 启动单进程服务（自动探测 packages/web/dist/app，亦可通过 YIDOT_WEB_DIST_DIR 指定）
node packages/server/dist/cli.js
# 访问 http://127.0.0.1:3000
```

---

## 九、Slice 5C 实施同步记录

- **切换竞态与未处理拒绝收敛**（[app-store.ts](file:///d:/Yi/Desktop/YiDot/packages/web/src/state/app-store.ts)、[stream-reducer.ts](file:///d:/Yi/Desktop/YiDot/packages/web/src/state/stream-reducer.ts)）：`selectSession` 在 `await getSessionSnapshot` 返回后复核 `get().activeSessionId === sessionId` 再应用快照与切换 WS 订阅；`turn_finished` / `approval_required` / `selectSession` 失败均捕获并写入用户可读 `notice`，消除 unhandled rejection。
- **鉴权与数据加载解耦**：`bootstrapAuth` 仅在 `api.getMe()` 失败时置 `unauthenticated`；`hydrateAuthenticatedShell()` 失败保留 `authenticated` 并提示重试，避免瞬时网络抖动误踢至登录页。
- **Durable `pending` 提交提示与契约对齐**：消费 `SingleTurnResponseSchema.status === 'pending'` 显示排队提示而不伪造助手消息；服务端 `POST /api/workspaces` 补齐 `isHome: 0` 与 `onboardingState: 'skipped'`，严格满足 `WorkspaceSummarySchema`。
- **纯状态归约拆分**：将 `reduceDeltaBatch` 与 `reduceStreamEvent` 抽至 [stream-reducer.ts](file:///d:/Yi/Desktop/YiDot/packages/web/src/state/stream-reducer.ts)，保持 `app-store.ts` `<= 400` 行。

---

## 十、Slice 6 实施同步记录（错误码与响应状态对齐）

- `SingleTurnResponseSchema.status` 扩展为 `completed | failed | aborted | pending`；前端 [client.ts](file:///d:/Yi/Desktop/YiDot/packages/web/src/api/client.ts) 的 `humanizeError` 同步映射 `PROVIDER_ERROR`、`PROVIDER_TIMEOUT`、`TURN_ABORTED`、`TOOL_NOT_ALLOWED`、`TOOL_EXECUTION_FAILED`、`MAX_STEPS_EXCEEDED`，避免出现 `PROTOCOL_MISMATCH` 或透出底层堆栈。
