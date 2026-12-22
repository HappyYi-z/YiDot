# DESIGN-L5：`packages/runtime-durable` 架构设计与实证选型报告

- **状态**：`Accepted`（2026-12-20 经用户确认 P1-B / P2-A / P3-A / P4-A 及整体架构方案）
- **关联契约**：[`ARCH-CONTRACT.md`](./ARCH-CONTRACT.md) · [`GLOSSARY.md`](./GLOSSARY.md) · [`ADR-0001-scope.md`](./ADR-0001-scope.md) · [`AGENTS.md`](../AGENTS.md)
- **约束红线**：单文件目标 `<= 400` 行 / 硬上限 `600` 行；`packages/runtime-durable` 总计 `<= 8,000` 行；单一运行时校验库 `zod`（零 `typebox`/`ajv` 导入）；零 `any`、零 `as` 类型断言、零 `!` 非空断言；零 OpenDot 函数实现代码拷贝。

---

## 一、已锁定产品与运维决策（P1–P4）

| 编号 | 决策主题 | 锁定结论 | 依据与边界 |
| --- | --- | --- | --- |
| **P1** | SQLite `synchronous` 持久性等级 | **B：分级持久性** — 主业务库默认 `PRAGMA synchronous = FULL`（文件库），每 Session Durable 库 `PRAGMA synchronous = NORMAL` | 实测 WAL `NORMAL = 0.017 ms/commit`、`FULL = 0.925 ms/commit`（7 轮交替 × 200 提交）。主库关键写（`InputReceipt`/`Approval`/`Fence`）抗断电且对单轮耗时增量 `< 0.5%`；会话库避免流式进度 `fsync` 抖动 |
| **P2** | 单 Session `blocked` 运维恢复策略 | **A：默认只读归档 + 导出历史**，用户新建替代 Session | 严守 `INV-L5-05`，绝不自动修补或覆写跨库偏移记录 |
| **P3** | `Goal` 停机等待超时预算 | **A：`5,000 ms` 同步等待预算**，超时保持持久化 `paused` 栅栏并返回 `409 GOAL_STOP_PENDING` | 严守 `INV-L5-07` 先写栅栏再停机；HTTP 不挂死，后台与 `MeteredModelTransport` 60s 硬超时兜底收尾 |
| **P4** | Schema v2 数据库级栅栏与终态触发器 | **A：新增 `0002-durable-fencing.ts` 迁移** | 仍保持 30 张物理基表；为 `input_receipts`/`queue_controls` 增 `fence_epoch` 列并落地 5 个 SQLite 触发器（`sessions.fence_epoch` 单调递增、`input_receipts`/`queue_controls` 栅栏校验、`goals`/`handoffs` 终态不可重开） |

---

## 二、实证原型裁决摘要（2026-12-20 实测记录）

**测试环境**：`win32 x64` · `Intel Core Ultra 7 255HX`（20 逻辑核，测量期综合负载 `68%`，采用交替轮次）· `Node v24.15.0` · `npm 11.12.1` · `zod@4.3.6` · `@earendil-works/pi-durable@1.3.0` · `@earendil-works/pi-ai@1.3.0` · `@earendil-works/chord@1.3.0`。

1. **原型 A（存储拓扑）**：锁定 **A1（每 Session 独立 `node:sqlite` + 旁路锁 + 主库对账）+ 有界暖句柄 LRU 池**。
   - `createStorageConformance`：`A1` 与 `A2` 均 `24/24 PASS`。
   - `A2` 双连接共享主库触发单线程事件循环自死锁（`busy_timeout=200ms` 冻结主线程 `287.2 ms` 报 `SQLITE_BUSY`；生产 `5000ms` 每次交错冻结全服 5 秒）。
   - `A2` 单 `Harness` 复用多 `Conversation` 实测越权执行未授权会话任务（违背 `INV-L5-02/03/04`）。
   - `A2` 每会话表前缀在 `M = 200` 空会话时膨胀 `sqlite_master` 至 `5,205` 对象（`22,024 KiB`），首查 `20.82 ms` 击穿 `20 ms` 红线。
   - 7 轮交替并发基准（`20 Sessions × 40 commits = 800` Durable + `800` 主库提交，`0` 错误）：`A1` 中位数 **`90.9 ms`**（`83.6–110.1 ms`），快于 `A2q` 单连接串行队列 **`127.9 ms`**（`113.4–152.3 ms`）`28.9%`；坏文件探针证实 `A1` 仅阻塞损坏会话、`4/4` 健康会话零影响（`INV-L5-03`）。
2. **原型 B（排他锁与栅栏）**：
   - `.owner.sqlite` `BEGIN IMMEDIATE` 跨进程争抢 `5/5` 拒绝（`errcode = 5`，`0.87 ms`），真 `SIGKILL` 后接管中位数 **`5.53 ms`**（`4.36–8.51 ms`，零 TTL）。
   - `--expose-gc` 实证未强引用连接 `100%` 丢锁，必须由 DI 实例 `DurableOwnershipRegistry` 强引用锚定（消灭 `INV-L7-02` 全局单例）。
   - 跨平台差异：Windows 无 `O_NOFOLLOW` 且 `chmod(0o600)` 呈 `0666`，须以 `realpathSync` + `lstatSync` + `nlink === 1` + 打开后 `ino/dev` 复验减小 TOCTOU，并由主库 `sessions.fence_epoch` 触发器提供真实写入安全（过期写入者触发 `STALE_FENCE_EPOCH` / `changes = 0`）。
3. **原型 C（单 `zod` 桥接 `pi-durable` 工具）**：
   - `TSchema`（`@earendil-works/pi-ai` 重导出）底层为空接口 `{}`；`z.toJSONSchema(schema, { target: 'draft-07', io: 'input' })` 剥离 `$schema` 后通过 `tsc` (`0`)、YiDot 严格 `eslint` (`0`)、`12/12` `typebox/compile`、`11/11` `validateToolArguments` 与真实 `Harness + ToolTask` 端到端验证。

---

## 三、四层同构防线与不变量映射

| 层级 | 防线机制 | 守卫不变量 |
| --- | --- | --- |
| **L-A 编译期 Typestate** | `UnverifiedDurableSession` / `ActivatedDurableSession` / `StopOnlyDurableSession` / `BlockedDurableSession` 互斥句柄；私有封装 `Harness`（封死含 `Conversation.reset()` 在内的全部 9 个隐式自动激活方法） | `INV-L5-02`, `INV-L6-08` |
| **L-B 边界 Zod 解析** | 所有 SQLite 行与工具参数经 `zod` Schema 校验为品牌类型（`FenceEpoch`、`RequestId`、`QueueDigest`、`DurableTaskToken` 等），零 `as`/`any` | L1/L2 单源契约 |
| **L-C SQLite 触发器与 CAS** | Schema v2 5 个栅栏与终态触发器 + `approvals` 既有 4 个触发器 + `WHERE fence_epoch = ?` 原子更新 | `INV-L4-01`, `INV-L5-01/05/07`, `INV-L6-05/06` |
| **L-D 激活前全量对账** | 依次校验 Owner/ACL、`config_fingerprint`、`Goal` 活体 Lease、`input_receipts`/`queue_controls` 摘要与旧 `epoch` 残留 `dispatching` 审批转 `uncertain` | `INV-L5-02/03/04/05`, `INV-L6-05` |

---

## 四、模块拓扑与单一职责切分（14 文件）

| 文件（`packages/runtime-durable/src/`） | 唯一职责与状态 Owner |
| --- | --- |
| `types.ts` | L5 品牌类型、Zod 行解析 Schema、4 态 Typestate 接口、配置与快照契约 |
| `ownership.ts` | `DurableOwnershipRegistry`（DI 强引用锚定、路径与链接检验、`.owner.sqlite` 排他锁、`sessions.fence_epoch` 原子递增） |
| `session-pool.ts` | `DurableSessionManager`（有界 LRU 暖句柄池、单会话串行开闭门禁、故障隔离 `blocked`） |
| `session-handles.ts` | 4 态 Typestate 句柄实现（独占封装 `Harness`/`Conversation`） |
| `input-ledger.ts` | `InputLedgerStore`（主库 `input_receipts` 负载 SHA-256 绑定、`409 INPUT_CONFLICT`、带栅栏提交） |
| `reconciler.ts` | `DurableReconciler`（激活前全量对账、跨库偏移阻断、旧 `epoch` `dispatching` 审批转 `uncertain`） |
| `queue-control.ts` | `QueueControlEngine`（确定性 `QueueDigest`、乐观 CAS、`edit`/`cancel`/`steer`/`reorder`/精确 `abort_task(taskId)`） |
| `zod-tool-bridge.ts` | `defineZodTool()` 与审批驱动 `replay: 'unsafe'` 工具执行桥（对接 L6 `ApprovalLedger`） |
| `metered-transport.ts` | `MeteredModelTransport`（60s 单次流硬超时、禁用 SDK 重试、排队/传输分离观测、派发前活体鉴权） |
| `event-projector.ts` | `pi-durable` 事件/视图 -> `@yidot/protocol` `RuntimeEvent` 归一化投影器 |
| `goal-store.ts` | `GoalStore`（主库 `goals` 持久化、CAS `revision`、`budget_max_runs` 计量） |
| `goal-engine.ts` | `GoalEngine`（活体 `Scheduler` Lease 校验、先写栅栏后停机与 `409 GOAL_STOP_PENDING`、产物证据哈希核验） |
| `handoff-service.ts` | `HandoffService`（`Room`/`Goal` Handoff 创建、独立受限 `Grant` 校验、不可变来源标记） |
| `index.ts` | `@yidot/runtime-durable` 唯一公开出口 |

---

## 五、外部客观验证门禁（5 类外部裁决测试）

1. **`npm run check` 全门禁**：`tsc -b` + `eslint` + `check:boundaries` + `check:glossary` + `check:size` + `vitest` 退出码 `0`。
2. **编译期负向类型测试**（`tests/typestate.typecheck.test.ts`）：`expectTypeOf` + `@ts-expect-error` 覆盖全部非法状态调用与跨品牌混用。
3. **有限状态机 BFS 穷举检查器**（`tests/state-machine-exhaustive.test.ts`）：全可达状态零不变量违例、零无解死锁。
4. **固定种子 `fast-check` 属性测试**（`tests/properties.test.ts`）：`numRuns >= 500` 随机交错轨迹比对 Reference Oracle，违例 `= 0`。
5. **真多进程 `SIGKILL` 故障注入 + `--expose-gc` + 上游 `createStorageConformance`**（`tests/fault-injection.test.ts` & `tests/storage-conformance.test.ts`）：覆盖 F01–F12 全断点，验证零重复副作用、零静默重放、零已确认输入丢失与 LRU FD 上界。

---

## 九、Slice 5C 实施同步记录

- **先验引擎门禁再触碰文件系统**（[ownership.ts](file:///d:/Yi/Desktop/YiDot/packages/runtime-durable/src/ownership.ts)）：`acquire()` 在 `prepareCoordinatorFile` 前调用 `assertDurableSessionExists`，对 `coding` 会话或不存在会话直接抛 `409 ENGINE_UNSUPPORTED` / `404 NOT_FOUND`，保证零 `.owner.sqlite` 或会话存储文件副作用；`POST /api/sessions/:id/queue-control` 同样经 `requireOwnedSessionWithEngine(..., 'durable')` 前置拦截。
- **Workspace 删除资源清理**（[session-pool.ts](file:///d:/Yi/Desktop/YiDot/packages/runtime-durable/src/session-pool.ts)）：新增 `destroySession(sessionId)` 关闭热缓存句柄并物理删除 `.sqlite`/`-wal`/`-shm`/`.owner.sqlite*`。
- **诚实 `pending` 提交契约（P1-8）**：[durable-bridge.ts](file:///d:/Yi/Desktop/YiDot/packages/server/src/orchestration/durable-bridge.ts) 与 `SingleTurnResponseSchema` 新增 `status: 'pending'` 与空 `replyText: ''`，严禁把 `"durable accepted (...)"` 或 `"durable replayed (...)"` 伪装为 `dot` 助手消息落库；仅先完成 L5 `durableSubmit` 接纳（冲突 `409 INPUT_CONFLICT` 零消息污染），再幂等持久化唯一 `user` 消息。
- **合法配置变更指纹同步**：`syncWorkspaceFingerprints` / `syncDotFingerprints` 在合法 `PATCH` 后更新受影响会话 `config_fingerprint` 并驱逐 L5 暖句柄，避免将合法配置变更误判为 `CONFIG_FINGERPRINT_DRIFT` 永久 `blocked`。
- **Goal 关联会话归属校验**（[goal-store.ts](file:///d:/Yi/Desktop/YiDot/packages/runtime-durable/src/goal-store.ts)）：创建 Goal 时在同一事务内校验可选 `sessionId` 存在、属于 `ownerUserId` 且匹配 `workspaceId`。

---

## 十、Slice 6 实施同步记录（真实 Harness 模型桥接、事件投影与结算）

- **动态模型适配器**（[durable-model-adapter.ts](file:///d:/Yi/Desktop/YiDot/packages/runtime-durable/src/durable-model-adapter.ts)）：通过 `encodeDurableModelId`/`decodeDurableModelId` 与 `createDurableModels(delegate)` 接入 `@earendil-works/pi-durable` `Harness`，使冷重启会话直接恢复 `AgentDoc.model`；将 `TranscriptContext` 无损转换为 `DurableModelInvokeInput`（含 `tools` 与多轮 `exchanges`），内部禁用 SDK 重试（`retry.enabled = false`）。
- **工具工厂与提交结算**（[durable-submission.ts](file:///d:/Yi/Desktop/YiDot/packages/runtime-durable/src/durable-submission.ts)、[session-handles.ts](file:///d:/Yi/Desktop/YiDot/packages/runtime-durable/src/session-handles.ts)、[session-pool.ts](file:///d:/Yi/Desktop/YiDot/packages/runtime-durable/src/session-pool.ts)）：`createDefaultDurableSessionManager` 支持 `modelDelegate` 与按会话隔离的 `toolSpecsFactory`（经 `defineZodTool` 注册，零 `typebox`/`ajv` 导入）；`ActivatedDurableSession` 新增 `configureAgent`、`awaitSubmission`、`readSubmissionAnswer`，返回穷尽 `DurableSubmissionSettlement`（`completed | aborted | failed`）。
- **事件投影修复与降级说明**（[event-projector.ts](file:///d:/Yi/Desktop/YiDot/packages/runtime-durable/src/event-projector.ts)）：`tool_execution_end` 通过解析 `entry.model[0].isError` 准确透传工具错误状态；因当前 Provider 客户端未启用 SSE 分块流，在 `message_end` 补发未流式输出的文本后缀与 `usage` 事件，保证事件流与最终落库文本一致。
