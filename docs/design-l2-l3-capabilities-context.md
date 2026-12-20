# DESIGN-L2/L3：`packages/core/src/{capabilities,memory,prompt}` 能力解析、记忆与上下文预算架构设计

- **状态**：`Proposed`（纯架构设计，待用户确认后进入业务实现）
- **关联契约**：[`ARCH-CONTRACT.md`](./ARCH-CONTRACT.md)（`INV-L2-01..06`, `INV-L3-01..06`）· [`GLOSSARY.md`](./GLOSSARY.md) · [`ADR-0001-scope.md`](./ADR-0001-scope.md)（D3/D7/D9）· [`design-l6-security.md`](./design-l6-security.md) · [`AGENTS.md`](../AGENTS.md)
- **内部 DAG 约束**（[check-boundaries.mjs](file:///d:/Yi/Desktop/YiDot/scripts/check-boundaries.mjs#L27-L29) 强制）：
  - `capabilities` -> `[security, db, observability]`（仅可从层桶出口 `../<layer>/index.js` 导入）
  - `memory` -> `[security, db, observability]`（与 `capabilities` 互不依赖）
  - `prompt` -> `[capabilities, memory, security, db, observability]`
- **硬门禁**：单文件 `<= 400` 行告警 / `<= 600` 行失败；仅使用 `zod` 单一校验库；零 `any`、零 `as`、零 `!`、零同步 `child_process`、零全局单例。

---

## LOD-0：核心裁决总览

| 维度 | 选定结论 |
| --- | --- |
| **问题本质（`/reframe` 校准）** | 非动态插件市场与文件 RAG 堆砌，而是**内容寻址能力编译器 + 单真相源受控知识库（Content-Addressed Capability Compiler & Guarded Single-Source Knowledge Store）**——确保“配置预览与真实运行 100% 同源、任意载荷变动立即可检测失效暖 Runtime、记忆与 OwnerProfile 读写严格受 L6 执行上下文门禁”。 |
| **选定形态** | **形态 B：宿主机单源纯编译器 + 唯一持久化 Owner（3 子层共 11 文件，预估 `~2,750` 行）**——将 5 层 Skill 扫描哈希、Prompt 组装与预算评估全量纯函数化，冻结下发给 L4/L5，彻底消灭 OpenDot 宿主机预览与容器 Runner 各自维护两套逻辑的漂移。 |
| **删除检验结果** | 砍除 OpenDot `plugin` 技能层、`host_claude` `~/.claude/*` 桥接、双写 Markdown 记忆同步器、独立 `personal-memory-store`、外部向量库及独立 `CapabilityPreviewService` 类。 |
| **关键隐式盲区修复** | 补齐 SQLite FTS5 `trigram` 对 `< 3` 字符查询词（尤其是高频双字中文词如“部署”“密钥”）的自动回退检索路径；所有 `Memory` 写操作在同一 `BEGIN IMMEDIATE` 事务内同步 `memory_items` + `memory_versions` + `memory_fts` + `workspaces.memory_store_revision`。 |

---

## 一、`/reframe` 概念校准与专家术语表

### 1. 问题形态消歧（避免按错误品类建模）

| 候选问题形态 | 核心标志词 | 可观测判别信号 | 是否匹配 YiDot L2/L3 |
| --- | --- | --- | --- |
| 动态插件生态 + Markdown 文件记忆 | **Plugin Loader + Dual-Write File RAG** | 从网络或宿主机 `.claude/` 动态加载未审核脚本；记忆同时写 SQLite 与 `MEMORY.md` 互相覆盖 | **否**：`ADR-0001` D7 已明确砍除；双写必然破坏 CAS 并发一致性与 `INV-L3-06` |
| 元数据浅配置表 + 独立预览模拟器 | **Row-Only Config + Preview Emulator** | 只查 DB 配置行不算目录内真实脚本字节；Web 预览页自己写一套近似拼接逻辑 | **否**：无法察觉目录内脚本变动（违背 `INV-L2-05`），且极易导致“所见非所跑” |
| **内容寻址能力编译器 + 受控单源知识库** | **Content-Addressed Capability Compiler & Guarded Knowledge Store** | 把 `Dot` 四段 Prompt、5 层 `Skill` 全载荷递归哈希、显式白名单 `McpServer` 编排为带 SHA-256 指纹的不可变清单，并与 SQLite FTS5 + CAS 记忆及 L6 门禁 `OwnerProfile` 同源编译为冻结 `PromptPlan` | **是（选定）**：完整满足 `INV-L2-01..06` 与 `INV-L3-01..06` |

### 2. 9 个核心专家术语（按架构影响力排序）

| 排名 | 专家术语 | 单句精准含义 | 映射 YiDot L2/L3 部件 | 经核验权威出处 | 解锁的工程指令 |
| --- | --- | --- | --- | --- | --- |
| 1 | **Content-Addressed Manifest & Fingerprinting**（内容寻址清单与指纹失效） | 以完整可执行载荷的规范化递归 SHA-256 作为身份标识，任一字节变化即触发暖 Runtime 失效重建。 | `SkillManifest.hash`、`McpManifest.hash`、`PromptPlan.hash`、`configFingerprint`（`INV-L2-05`） | Nix / Bazel 内容寻址构建模型 | 要求递归覆盖 Skill 目录全部文件并设文件数/字节上限防 DoS |
| 2 | **Shadowing Without Tombstone**（无墓碑分层遮蔽） | 高优先级层中标记为 `disabled` 的定义在合并前剔除，绝不遮蔽或抹除低优先级层同名启用项。 | `resolveSkillManifest`（`INV-L2-01`） | OpenDot `effective-skill-resolver.ts:124-126` 教训 | 要求合并算法先过滤 `enabled === true`，再按低到高 5 层覆写 |
| 3 | **Fail-Closed Explicit Selection**（精确选择缺失即失败） | 当策略显式点名某些 Skill 或 MCP 工具而目标不存在、被禁用或重名冲突时，立即中止而不静默降级。 | `SkillSelectionPolicy(mode='custom')`、`McpCatalog`（`INV-L2-02`/`06`） | 零隐式降级安全原则（Fail-Closed） | 要求 `missingManagedIds`/`missingHostIds`/`conflicts` 非空即阻断启动 |
| 4 | **Single-Source Plan-vs-Apply Parity**（单真相源预览与执行同源） | 配置预览与实际运行期调用完全同一套纯函数，并将预期指纹与最近一次 `RunContextSnapshot` 逐项比对标记过期原因。 | `buildCapabilityPreview` + `RunContextSnapshotStore` | Terraform Plan/Apply 同源契约 | 要求删除独立预览逻辑，按 `dotFingerprint` 与 `configFingerprint` 区分 `stale_profile` vs `stale_config` |
| 5 | **Optimistic Concurrency Control (CAS `expectedRevision`)**（乐观并发版本号控制） | 更新与遗忘必须携带读取时的 `revision`，条件更新影响 0 行即抛 `409 REVISION_CONFLICT` 且不覆写客户端草稿。 | `MemoryService.update`/`forget`、`OwnerProfileService`（`INV-L3-03`） | 数据库 OCC；SQLite `WHERE id=? AND revision=?` | 要求同步更新 `memory_items.revision` 与 `workspaces.memory_store_revision` |
| 6 | **Soft-Delete Tombstone + Immutable Version Lineage**（软删除墓碑与不可变版本线） | 遗忘仅将 `status` 置为 `deleted`、从 `memory_fts` 移除并追加 `memory_versions` 快照，绝不删除来源聊天 `messages`。 | `memory_items` + `memory_versions` + `memory_fts`（`INV-L3-03`） | 不可变审计版本线 | 要求 `forget()` 永不执行 `DELETE FROM memory_items` 或触碰 `messages` |
| 7 | **FTS5 Trigram Indexing + Short-Token Fallback**（三元组子串索引与短词回退） | SQLite FTS5 `trigram` 以 3 字符滑窗支持中英文子串与 `bm25()` 排序；对 `< 3` 字符短词自动回退至参数化 `LIKE ESCAPE` 检索。 | `MemoryService.search` + `memory_fts` | SQLite FTS5 官方文档（`sqlite.org/fts5.html#the_trigram_tokenizer`） | 要求检索词按空白拆分双引号防 FTS5 语法注入，短词走安全 `LIKE` 回退 |
| 8 | **Schema-Drift Connection Retirement**（工具契约漂移连接退役） | MCP 连接在每次工具派发前校验当前会话工具 Schema 摘要与 `McpManifest` 一致，发现热改漂移立即断开并拒发。 | `McpClient`（`INV-L2-06`） | Model Context Protocol 安全契约；OpenDot `mcp-client.ts:96-98` | 要求派发前比对 `inputSchemaDigest`，严禁把内部工具 `*` 通配符授给外部 MCP |
| 9 | **Subtask Context Narrowing**（子任务上下文窄化） | 子任务仅装配 `scope ∈ {'subtask','both'}` 的短块与显式 Skill，彻底剥离平台主身份、Memory 写工具与递归派生工具。 | `buildPromptPlan({ targetScope: 'subtask' })`（`INV-L3-02`） | 最小权限原则（Principle of Least Privilege） | 要求宿主机 L3 同时编译主 `promptPlan` 与独立 `subtaskPromptPlan` 一并冻结下发 |

### 3. 邻域借鉴与类比失效边界

| 邻域系统 | 可直接迁移的原语 | 类比失效处（不可照搬的边界） | 回归 YiDot 规范名词（[`GLOSSARY.md`](./GLOSSARY.md)） |
| --- | --- | --- | --- |
| **声明式构建系统**（Nix / Bazel） | 递归内容哈希、严格输入封闭、不可变清单指纹 | 个人本地 Skill 目录可能由用户随时在编辑器改动，不宜构建全局不可变 Store；改为每次启动/预览按需毫秒级有界扫描 | `Skill`、`SkillManifest`、`McpManifest` |
| **全文搜索引擎**（SQLite FTS5 / Lucene） | `trigram` 无分词器中英文子串召回、`bm25()` 评分与 `snippet()` 高亮 | 纯 `trigram` 无法匹配 1–2 字中文词（如“密钥”“预算”），且用户输入含 `OR`/`NOT`/`"` 会抛 FTS5 语法异常；必须做转义与短词 `LIKE` 回退 | `Memory`、`Workspace` |
| **浏览器状态与基础设施预览**（Terraform Plan） | 预览与执行共用同一纯函数编译器，产出精确 diff / 过期态 | 预览绝不能真正启动外部 MCP 进程或消耗模型配额；预览仅消费已注册/已发现的脱敏工具目录与估算 Token | `CapabilityPreview`、`RunContextSnapshot`、`PromptPlan` |

### 4. 原需求未明示但必须前置治理的隐式盲区
1. **FTS5 `trigram` 少于 3 字符静默返回空集**：中文大量核心名词为 2 个汉字（如 `"部署"`、`"预算"`、`"审批"`），`trigram` 最小分词长度为 3；必须在 `MemoryService.search()` 检测最短词项码点数 `< 3` 时自动切换至同工作区、同状态过滤的参数化 `LIKE` 检索，否则中文记忆搜索会出现“明明存在却搜不到”的严重缺陷。
2. **Skill 目录符号链接环与百万文件哈希 DoS**：递归哈希若跟随符号链接或无上限扫描，恶意/误放的 `node_modules` 或指向 `/` 的软链会瞬间阻塞事件循环。必须使用 `lstatSync` 不跟随符号链接（仅哈希 `readlinkSync` 目标字面量），并硬限单 Skill `<= 512` 文件、`<= 4 MiB` 总字节。
3. **保留平台键 `yidot.owner.preferred_address` 泄露进通用记忆列表**：`OwnerProfile` 复用 `memory_items` 存储（`is_reserved_platform = 1`），若任何通用 `list`/`search`/`update`/`forget` SQL 漏写 `AND is_reserved_platform = 0`，非主场景或普通 API 就能窥探/篡改用户称呼。必须在 `MemoryService` 全部 SQL 语句中硬编码 `is_reserved_platform = 0` 并用独立测试守卫。
4. **`workspaces.memory_store_revision` 同步递增**：`0001-runtime-ddl.ts:17` 已预留 `memory_store_revision` 列；`MemoryService` 每次写入必须在同一事务递增该列，供 L3 `PromptPlanner` 与缓存判断记忆集是否变更。

### 5. 用校准后术语重写 L2/L3 子系统定义
> YiDot L2（`packages/core/src/capabilities`）与 L3（`packages/core/src/memory`、`packages/core/src/prompt`）共同构成单宿主的**内容寻址能力编译器与单真相源受控知识库**：L2 通过 `DotRegistry`（四段 Prompt 版本线 + 按用户实时角色重算 `DotPolicy`）、`SkillResolver` + `CapabilityMaterializer`（5 层无墓碑合并、有界全载荷递归哈希与 ghost 清理）及 `McpCatalog`（显式白名单、工具重名拒收、L6 审批驱动派发与 Schema 漂移退役）产出确定性能力指纹；L3 通过 `MemoryService`（SQLite FTS5 + 短词回退 + CAS + 软删版本线 + L6 执行上下文门禁）、`OwnerProfileService`（精确 `turnId` 门禁与唤醒 Lease）、`PromptPlanner`（主/子任务分离编译 + 模型感知四态预算评估）及 `RunContextSnapshotStore` + 同源 `buildCapabilityPreview()`，在单机零外置依赖下硬执行 `INV-L2-01..06` 与 `INV-L3-01..06`。

---

## 二、两套不同形态的设计方案对比与 Deep Modules 分析

### 方案对比总表

| 维度 | 形态 A：宿主预览模拟器 + 容器内二次拼装 Prompt + Markdown 双写记忆（OpenDot 现状） | **形态 B（选定）：宿主机单源纯编译器 + SQLite 唯一记忆 Owner** |
| --- | --- | --- |
| **Prompt & Skill 编译位置** | 宿主机 `agent-capability-preview.ts` 拼一遍预览，容器 `agent-runner/src/prompt-plan.ts` 再拼一遍运行态 | **100% 收敛在 L2/L3 纯函数**；宿主机一次编译出冻结的 `EffectiveCapabilities + PromptPlan + SubtaskPromptPlan`，预览与 L4/L5 共享同一真值源 |
| **Memory 与 OwnerProfile 门禁** | 分散在 HTTP 路由、IPC 工具与 Store 内手工判断 `if (isScheduledTask)` | 写方法**编译期强制要求 L6 签发的授权凭证 / `ExecutionContextTag` 并调用 `SecurityKernel`**（`INV-L3-04`/`05`），无法绕过 |
| **MCP Catalog 漂移与密文隔离** | 连接初始化后长期复用旧工具表；偶发将 Header/Env 混进调试指纹 | `McpManifest` 结构化白名单字段绝不含任何密文/Header；每次派发前校验 `inputSchemaDigest`，漂移即立刻退役连接 |
| **Deep Modules 评估** | **浅且重复**：跨进程维护两套相似逻辑、4 个平行记忆模块与文件同步器 | **深度模块**：每子层 2–3 个单主深模块，外部仅见清晰语义输入与冻结不可变产物 |

### 形态 A 关键签名示例（对照用，不采纳）

```ts
// 形态 A：双份 Prompt 拼装 + 散落布尔门禁 + 双写 Markdown
export function previewCapabilities(dotId: string): PreviewDto { /* 独立近似拼装逻辑 */ }
export function writeMemory(workspaceDir: string, item: RawMemory, isScheduled?: boolean): void {
  if (isScheduled) throw new Error('forbidden'); // 漏传即绕过！
  writeToSqlite(item);
  fs.writeFileSync(path.join(workspaceDir, 'MEMORY.md'), renderMarkdown(item)); // 破坏 CAS 与 INV-L3-06
}
```

### 形态 B（选定）可变状态唯一 Owner 映射

| 可变状态 | 物理媒介 | 唯一写入 Owner（形态 B） | 其他层访问方式 |
| --- | --- | --- | --- |
| `dots` + `dot_prompt_versions` | 主 SQLite | L2 `DotRegistry` | 仅调 CRUD 与 `resolveEffectiveDot(dotId, liveUser)` |
| Session 物理 Skill 物化目录 | `<sessionStateDir>/skills/` 文件系统 | L2 `CapabilityMaterializer` | 仅调 `materialize(targetDir, skillManifest)`（原子清理 ghost Skill） |
| `mcp_servers` + 活跃 MCP 客户端连接池 | 主 SQLite + `McpCatalog` 私有连接 Map | L2 `McpCatalog` | 仅调配置 CRUD、`resolveMcpManifest` 与经审批的 `invokeApprovedTool` |
| `memory_items`（`is_reserved_platform=0`）+ `memory_versions` + `memory_fts` + `workspaces.memory_store_revision` | 主 SQLite（唯一真相源） | L3 `MemoryService` | 仅经带 L6 鉴权与 `expectedRevision` 的方法，绝不直接写 SQL 或文件 |
| `memory_items`（`is_reserved_platform=1`）+ `workspaces.onboarding_state/revision` | 主 SQLite | L3 `OwnerProfileService` | 仅经绑定精确 `turnId` 的 `readOwnerProfile` / `setPreferredAddress` / `claimOnboarding` |
| 脱敏 `RunContextSnapshot` 近期历史 | `RunContextSnapshotStore` 私有 500 条 LRU Map | L3 `RunContextSnapshotStore` | 仅调 `record(snapshot)`、`getLatest(sessionId)`、`listRecent()` |

---

## 三、Deletion Test（逐层删除检验）

| 候选中间层 | 若删掉它，复杂度去向？ | 结论 |
| --- | --- | --- |
| 容器内独立 `prompt-plan.ts` / `context-budget.ts` 副本 | 复杂度**直接消失**——宿主机 L3 编译冻结下发，L4 仅回报真实 `ContextUsage` | **删除** |
| 独立 `CapabilityPreviewService` 状态服务类 | 降格为 `prompt/snapshots.ts` 内的纯函数 `buildCapabilityPreview()`，重复拼装复杂度**消失** | **删除（降格为纯函数）** |
| `plugin` 技能层与 `host_claude` `~/.claude/*` 桥接器 | 按 `ADR-0001` D7 归零，安全审计与兼容复杂度**直接消失** | **删除** |
| `MarkdownMemorySyncer` 与独立 `personal-memory-store` | 按 `INV-L3-06` 归零，双写冲突与同步队列复杂度**直接消失** | **删除** |
| 常驻 `fs.watch` Skill 目录守护进程 | 按需毫秒级有界扫描替代，跨平台 Watcher 句柄泄漏与陈旧缓存复杂度**直接消失** | **删除** |
| `CapabilityMaterializer` | 删掉后容器挂载目录内已禁用的旧 Skill 将残留生效，违背 `INV-L2-05` | **保留（深度模块）** |
| `OwnerProfileService`（独立于 `MemoryService`） | 若混入通用 `MemoryService`，精确 `turnId` 门禁与 `is_reserved_platform=1` 隔离极易被通用 CRUD 旁路 | **保留（隔离安全边界）** |

---

## 四、选定方案（形态 B）完整类型定义、公开签名与模块布局

### 1. L2 `packages/core/src/capabilities/types.ts` 完整类型契约

```ts
import { z } from 'zod';
import type {
  DotId,
  McpServerId,
  Sha256Hex,
  UserId,
  UserRole,
  UserStatus,
  UtcIsoTimestamp,
  WorkspaceId,
} from '@yidot/protocol';

/** 严格 5 层从低到高，零 'plugin' 层 */
export const SkillLayerSourceSchema = z.enum([
  'builtin',
  'host',
  'project',
  'managed',
  'workspace',
]);
export type SkillLayerSource = z.infer<typeof SkillLayerSourceSchema>;

export const SkillSelectionPolicySchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('inherit') }),
  z.object({ mode: z.literal('disabled') }),
  z.object({ mode: z.literal('custom'), ids: z.array(z.string().min(1).max(128)) }),
]);
export type SkillSelectionPolicy = z.infer<typeof SkillSelectionPolicySchema>;

export const DotPromptsSchema = z.object({
  identity: z.string().max(64_000),
  soul: z.string().max(64_000),
  workflow: z.string().max(64_000),
  tools: z.string().max(64_000),
});
export type DotPrompts = z.infer<typeof DotPromptsSchema>;

export const DotPolicySchema = z.object({
  managedSkills: SkillSelectionPolicySchema,
  hostSkills: SkillSelectionPolicySchema, // 独立策略，严禁与 hostContextEnabled 隐式联动（INV-L2-04）
  hostContextEnabled: z.boolean(),
  allowedMcpServerIds: z.array(z.string().min(1).max(128)),
  autoCompactEnabled: z.boolean(), // 诚实布尔开关（INV-L4-05）
});
export type DotPolicy = z.infer<typeof DotPolicySchema>;

export interface DotProfileRecord {
  readonly dotId: DotId;
  readonly ownerUserId: UserId;
  readonly displayName: string; // 产品展示名，永不硬编码 "Chief"
  readonly avatarEmoji: string | null;
  readonly avatarColor: string | null;
  readonly avatarShape: string | null;
  readonly isDefault: boolean;
  readonly version: number;
  readonly prompts: DotPrompts;
  readonly policy: DotPolicy;
  readonly identityHash: Sha256Hex;
  readonly status: 'active' | 'archived';
  readonly createdAt: UtcIsoTimestamp;
  readonly updatedAt: UtcIsoTimestamp;
}

export interface LiveUserPolicyContext {
  readonly userId: UserId;
  readonly role: UserRole;
  readonly status: UserStatus;
}

export interface EffectiveDotResolution {
  readonly dotId: DotId;
  readonly version: number;
  readonly isDefault: boolean;
  readonly displayName: string;
  readonly prompts: DotPrompts;
  /** 经 liveUser 实时角色重算：非 active admin 强制关闭 hostContextEnabled 与 hostSkills（INV-L2-03） */
  readonly effectivePolicy: DotPolicy;
  readonly downgradedHostCapabilities: boolean;
  readonly identityHash: Sha256Hex;
  readonly policyHash: Sha256Hex;
}

export interface SkillLayerRoot {
  readonly source: SkillLayerSource;
  readonly rootDir: string;
  readonly disabledIds?: ReadonlySet<string>;
}

export interface SkillEntry {
  readonly id: string;
  readonly source: SkillLayerSource;
  readonly resolvedPath: string;
  readonly definitionHash: Sha256Hex; // 递归全载荷哈希（不跟软链，<= 512 文件 / <= 4 MiB）
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly overrides: readonly SkillLayerSource[];
}

export interface SkillManifest {
  readonly schemaVersion: 1;
  readonly hash: Sha256Hex;
  readonly selected: readonly SkillEntry[];
  readonly conflicts: readonly string[];
  readonly missingManagedIds: readonly string[];
  readonly missingHostIds: readonly string[];
}

export const McpServerConfigSchema = z.discriminatedUnion('transport', [
  z.object({
    transport: z.literal('stdio'),
    command: z.string().min(1),
    args: z.array(z.string()),
    cwd: z.string().min(1).optional(),
  }),
  z.object({
    transport: z.literal('streamable-http'),
    url: z.string().url(),
  }),
]);
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const McpServerPolicySchema = z.object({
  /** 显式工具白名单：严禁空数组通配或 "*" 放行外部 MCP（INV-L2-06） */
  allowedToolNames: z.array(z.string().min(1).max(128).refine((n) => n !== '*')),
  requestTimeoutMs: z.number().int().min(1_000).max(120_000).default(30_000),
});
export type McpServerPolicy = z.infer<typeof McpServerPolicySchema>;

export interface McpToolBinding {
  readonly serverId: McpServerId;
  readonly serverName: string;
  readonly originalName: string;
  readonly registeredName: string; // `<serverName>.<originalName>`，冲突即 fail-closed
  readonly description: string;
  readonly inputJsonSchema: Readonly<Record<string, unknown>>;
  readonly inputSchemaDigest: Sha256Hex;
}

export interface McpManifest {
  readonly schemaVersion: 1;
  readonly hash: Sha256Hex; // 规范排序哈希，绝不含明文密钥/Header/Token
  readonly servers: readonly {
    readonly serverId: McpServerId;
    readonly serverName: string;
    readonly transport: 'stdio' | 'streamable-http';
    readonly tools: readonly McpToolBinding[];
    readonly definitionDigest: Sha256Hex;
  }[];
  readonly conflicts: readonly string[];
  readonly missingServerIds: readonly McpServerId[];
}
```

### 2. L3 `packages/core/src/memory/types.ts` 与 `prompt/types.ts` 完整类型契约

```ts
import type {
  ContextBudgetAssessment,
  DotId,
  ExecutionMode,
  MemoryItem,
  MemoryKind,
  MemoryProvenance,
  PromptBlockOwner,
  PromptBlockScope,
  PromptPlan,
  SessionId,
  Sha256Hex,
  TurnId,
  UtcIsoTimestamp,
  WorkspaceId,
} from '@yidot/protocol';
import type { EffectiveDotResolution, McpManifest, SkillManifest } from '../capabilities/index.js';

export interface MemoryCreateInput {
  readonly kind: MemoryKind;
  readonly title: string;
  readonly content: string;
  readonly canonicalKey?: string | null;
  readonly importance?: number;
  readonly confidence?: number;
  readonly validFrom?: UtcIsoTimestamp | null;
  readonly validUntil?: UtcIsoTimestamp | null;
  readonly expiresAt?: UtcIsoTimestamp | null;
  readonly provenance: MemoryProvenance;
}

export interface MemoryUpdateInput {
  readonly expectedRevision: number; // CAS 强校验（INV-L3-03）
  readonly title?: string;
  readonly content?: string;
  readonly kind?: MemoryKind;
  readonly importance?: number;
  readonly confidence?: number;
  readonly validUntil?: UtcIsoTimestamp | null;
  readonly expiresAt?: UtcIsoTimestamp | null;
  readonly provenance: MemoryProvenance;
}

export interface MemorySearchResult {
  readonly item: MemoryItem;
  readonly rank: number; // FTS5 bm25()（越负越相关）；短词 LIKE 回退按 importance/updatedAt 排序
  readonly snippet: string;
  readonly matchStrategy: 'fts5_trigram' | 'short_token_like';
}

export type OnboardingState = 'pending' | 'claimed' | 'completed' | 'skipped';

export interface OwnerProfileState {
  readonly workspaceId: WorkspaceId;
  readonly preferredAddress: string | null;
  readonly onboardingState: OnboardingState;
  readonly onboardingRevision: number;
}

export interface PromptBlockDraft {
  readonly id: string;
  readonly version: number;
  readonly scope: PromptBlockScope;
  readonly owner: PromptBlockOwner;
  readonly required: boolean;
  readonly condition: string;
  readonly text: string;
}

export interface PromptPlanInput {
  readonly targetScope: 'main' | 'subtask';
  readonly blocks: readonly PromptBlockDraft[];
}

export interface ContextUsageSample {
  readonly totalTokens: number;
  readonly maxTokens: number;
  readonly startupTokens: number;
}

export interface RunContextSnapshot {
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
  readonly capturedAt: UtcIsoTimestamp;
  readonly executionMode: ExecutionMode;
  readonly dotFingerprint: Sha256Hex;
  readonly promptPlanHash: Sha256Hex;
  readonly skillManifestHash: Sha256Hex;
  readonly mcpManifestHash: Sha256Hex;
  readonly configFingerprint: Sha256Hex;
  readonly budget: ContextBudgetAssessment;
  readonly warnings: readonly string[];
} // 严格脱敏：零 Prompt 正文、零密钥、零宿主路径；上限 500 条 LRU

export type LastRunContextStatus = 'none' | 'current' | 'stale_profile' | 'stale_config';

export interface CapabilityPreview {
  readonly dotId: DotId;
  readonly workspaceId: WorkspaceId;
  readonly dotResolution: EffectiveDotResolution;
  readonly skillManifest: SkillManifest;
  readonly mcpManifest: McpManifest;
  readonly promptPlan: PromptPlan;
  readonly configFingerprint: Sha256Hex;
  readonly lastRunContextStatus: LastRunContextStatus;
  readonly lastRunSnapshot: RunContextSnapshot | null;
  readonly warnings: readonly string[];
}
```

### 3. 3 子层 11 文件模块布局与公开签名

| 子层与文件（`packages/core/src/`） | 核心公开签名与唯一状态 Owner | 预估行数 |
| --- | --- | ---: |
| `capabilities/types.ts` | L2 全部 Zod Schema、清单与配置契约 | `~210` |
| `capabilities/dot-registry.ts` | `DotRegistry`: `createDot(...)`、`getDot(...)`、`listUserDots(userId)`、`updateDot(witness, patch)`（写 `dot_prompt_versions`）、`listPromptVersions(witness)`、`resolveEffectiveDot(dotId, liveUser)`（`INV-L2-03`） | `~290` |
| `capabilities/skill-resolver.ts` | 纯函数 `resolveSkillManifest({ roots, managedPolicy, hostPolicy, hostAllowed })`（5 层无墓碑合并、有界全载荷递归哈希 `<= 512` 文件/`<= 4 MiB`、不跟软链）+ `CapabilityMaterializer.materialize(targetDir, manifest)`（原子清理 ghost Skill） | `~320` |
| `capabilities/mcp-catalog.ts` | `McpCatalog`: `createServer`/`updateServer`/`deleteServer`（凭据经 L6 `SecretsVault` 加解密）、`resolveMcpManifest({ ownerUserId, workspaceId, allowedServerIds, liveRole })`、`discoverServerTools(serverId)`、`invokeApprovedTool({ approvalId, sessionId, fenceEpoch, serverId, toolName, args, expectedSchemaDigest })`（Schema 漂移即退役连接，走 L6 `ApprovalLedger`） | `~360` |
| `capabilities/index.ts` | L2 桶出口 | `~60` |
| `memory/memory-service.ts` | `MemoryService`: `create(authWorkspace, ctx, input)`、`update(authWorkspace, ctx, memoryId, input)`（CAS）、`forget(authWorkspace, ctx, memoryId, expectedRevision, provenance)`（墓碑 + 版本线 + 清 FTS）、`list(authWorkspace, filter)`、`search(authWorkspace, query, limit)`（FTS5 `trigram` + `< 3` 字安全 `LIKE` 回退，强制 `is_reserved_platform = 0`） | `~350` |
| `memory/owner-profile.ts` | `OwnerProfileService`: `readOwnerProfile(actor, ctx, expectedTurnId)`、`claimOnboarding(actor, ctx, expectedTurnId, expectedRevision)`、`setPreferredAddress(actor, ctx, expectedTurnId, { preferredAddress, expectedRevision })`、`skipOnboarding(...)`（全路径走 L6 `SecurityKernel.authorizeOwnerProfile`） | `~220` |
| `memory/index.ts` | L3 Memory 桶出口 | `~50` |
| `prompt/planner.ts` | 纯函数 `buildPromptPlan(input)`（重复 ID / 空必填阻断、`subtask` 过滤、`50k`/`100k` 预检阈值）、`assessContextBudget(usage)`（四态阈值）、`computeConfigFingerprint({ dotResolution, skillManifest, mcpManifest, promptPlan })` | `~260` |
| `prompt/snapshots.ts` | `RunContextSnapshotStore`（500 条有界脱敏 LRU 环：`record`/`getLatestForSession`/`getLatestForWorkspace`）+ 同源纯函数 `buildCapabilityPreview(...)` | `~220` |
| `prompt/index.ts` | L3 Prompt 桶出口 | `~50` |
| **合计** | **11 文件，单文件均 `<= 360` 行，零跨层循环** | **`~2,390`** |

---

## 五、状态转移与不可破坏不变量列表

### 1. `OwnerProfile` 首次唤醒与 `MemoryItem` 生命周期状态机

```mermaid
stateDiagram-v2
    [*] --> pending : 创建 Home Workspace (onboarding_revision = 0)
    pending --> claimed : 默认 Dot 首次人类轮次 CAS 抢占 (expectedRevision)
    claimed --> completed : 同精确 turnId 写入 preferredAddress 并提交
    claimed --> skipped : 用户显式跳过
    pending --> skipped : 用户显式跳过
    completed --> completed : 后续 Home+默认 Dot 人类轮次更新称呼 (CAS)
```

```mermaid
stateDiagram-v2
    [*] --> active : create() [同步写 memory_items + memory_versions(v1) + memory_fts + storeRev+1]
    active --> active : update(expectedRevision) [CAS成功 -> revision+1 + 重建该行 memory_fts]
    active --> deleted : forget(expectedRevision) [软删墓碑 + 追加 version(forget) + 删除 memory_fts 对应行]
    deleted --> [*] : 终态（原 Session messages 永不删除）
```

### 2. L2/L3 不可破坏系统不变量（`INV-L2-01..06`, `INV-L3-01..06`）

| 编号 | 不变量陈述 | 强制层 |
| --- | --- | --- |
| **INV-L2-01** | **禁用不作墓碑**：高层已禁用 Skill 在合并前移除，绝不遮蔽低层同名启用 Skill | `resolveSkillManifest` |
| **INV-L2-02** | **精确选择缺失即失败**：`mode = 'custom'` 点名的 Skill / MCP Server / Tool 缺失或禁用时 fail-closed 阻断 | `resolveSkillManifest` + `McpCatalog` |
| **INV-L2-03** | **执行期实时重算权限**：`admin` 降权为 `member` 或停用后，`resolveEffectiveDot` 自动关闭 `hostContextEnabled` 与 `hostSkills` 而不改历史表行 | `DotRegistry.resolveEffectiveDot` |
| **INV-L2-04** | **宿主 Skill 显式独立授权**：`hostSkills` 独立于 `hostContextEnabled`，绝不隐式继承 | `DotPolicySchema` + `resolveSkillManifest` |
| **INV-L2-05** | **全载荷递归哈希与指纹失效**：Skill 哈希递归覆盖目录全部文件（不跟软链、有文件/字节上限）；`Dot`/`Skill`/`MCP` 任一哈希变更立即可触发暖 Runtime 失效，ghost Skill 被 `CapabilityMaterializer` 清理 | `SkillResolver` + `CapabilityMaterializer` + `computeConfigFingerprint` |
| **INV-L2-06** | **MCP 零隐式通配、冲突拒绝与漂移退役**：拒绝 `*` 通配符与重名注册；`McpManifest` 零明文密钥；派发前 Schema 漂移即退役连接并拒发 | `McpServerPolicySchema` + `McpCatalog` |
| **INV-L3-01** | **块唯一与必填强校验**：`PromptPlan` 禁止重复 `block.id` 与空 `required: true` 块，估算 `>= 100,000` tokens 阻断启动 | `buildPromptPlan` |
| **INV-L3-02** | **Subtask 上下文最小隔离**：`targetScope = 'subtask'` 仅输出 `scope ∈ {'subtask','both'}` 块，绝不含主平台身份或派生工具 | `buildPromptPlan` |
| **INV-L3-03** | **Memory 严格 Workspace 隔离、CAS 与墓碑**：仅按 `workspaceId` 隔离；更新/遗忘校验 `expectedRevision` 冲突抛 `409 REVISION_CONFLICT`；遗忘仅写 `deleted` 墓碑并清 `memory_fts`，不删原聊天消息 | `MemoryService` |
| **INV-L3-04** | **非交互执行 Memory 只读**：`Schedule` / `Subtask` 写 Memory 被 L6 `SecurityKernel.authorizeMemoryWrite` 拦截 `403` | `MemoryService` + L6 `SecurityKernel` |
| **INV-L3-05** | **OwnerProfile 精确轮次门禁**：仅 `Home + Default Dot + 精确 turnId` 人类轮次可读写，且 `is_reserved_platform = 1` 永不混入通用记忆列表/搜索 | `OwnerProfileService` + L6 `SecurityKernel` |
| **INV-L3-06** | **Memory 唯一在线真相源**：SQLite 主库为唯一真相源，严禁双写任何 Markdown 文件 | `MemoryService` |

---

## 六、路线止损、二/三阶效应推演与最强反对者反面证伪

### 1. 路线止损（主动推翻过度设计）
1. **收回“外部向量库 / 本地 Embedding 模型”方案**：单机自托管助手强拉 ONNX/向量库会引入数百 MB 依赖与冷启动卡顿；SQLite FTS5 `trigram` + `< 3` 字安全 `LIKE` 回退 + 结构化 `kind`/`importance`/`canonicalKey` 已覆盖中英文精确与子串召回需求。
2. **收回“Skill 文件系统长驻 Watcher 缓存”**：在 Windows 与 Docker 共享卷上 `fs.watch` 极易丢事件或占锁导致目录无法删除；单次有界扫描（`< 512` 文件）仅需数毫秒，换取零句柄泄漏与 100% 实时精确哈希。

### 2. 二阶与三阶效应推演

| 维度 | 二阶效应（直接工程后果） | 三阶效应（跨切片与长期演化影响） |
| --- | --- | --- |
| **并发** | `MemoryService` 写操作在单同步 `BEGIN IMMEDIATE` 内原子同步 4 处（`memory_items`/`memory_versions`/`memory_fts`/`workspaces.memory_store_revision`） | 消灭 FTS5 索引与基表漂移；多标签页并发编辑严格通过 `409 REVISION_CONFLICT` 保护用户草稿 |
| **测试难度** | `resolveSkillManifest`、`buildPromptPlan`、`assessContextBudget`、`buildCapabilityPreview` 全为无 I/O 或临时目录纯函数 | 可直接用固定目录夹具与属性测试穷举 5 层冲突与预算边界，零外部进程依赖 |
| **后续切片耦合** | `computeConfigFingerprint` 直接作为 `sessions.config_fingerprint` 喂给 L5 `session-verifier.ts` 与 L1 `SessionQueue` | 配置变更自动触发 Coding 暖进程重建与 Durable 指纹校验，预览页 `stale_profile` vs `stale_config` 零误差 |
| **长期维护成本** | 彻底消除宿主机与容器两份 Prompt 代码；MCP 传输隔离在 `McpCatalog` 内部 | 未来若新增向量检索作为可选索引层，可无痛挂在 `MemoryService` 内部而不改任何调用方契约 |

### 3. 最强反对者反面证伪（6 组边界反例与硬回应）

| 反例编号 | 最强反对者攻击 / 故障路径 | 原始朴素设计为何会崩？ | 本设计硬防御与残余边界声明 |
| --- | --- | --- | --- |
| **C1：Skill 目录符号链接环 / 50,000 垃圾文件 DoS** | Workspace 内某 Skill 放软链指向 `/` 或塞入整个 `node_modules` | 递归 `statSync` + 无限遍历导致无限循环或秒级卡死主线程 | 使用 `lstatSync` 永不跟随软链（仅哈希 `readlinkSync` 字面目标），强制单 Skill `maxFiles = 512`、`maxTotalBytes = 4 MiB`，超限直接记入 `conflicts` 并 fail-closed 拒载 |
| **C2：FTS5 特殊语法注入 + 双字中文搜索失效** | 用户搜索 `"NOT OR \"foo\" *"` 或搜索 2 字中文 `"密钥"` | 裸字符串进 `MATCH ?` 抛 `SQLITE_ERROR`；纯 `trigram` 对 2 字符查询静默返回 0 条 | 按空白拆词；若所有词项码点数 `>= 3`，逐词用双引号包裹并转义 `""` 送 FTS5 `MATCH`；若含 `< 3` 字符词项，自动走参数化 `LIKE '%' || escapeLike(term) || '%' ESCAPE '\'` 回退 |
| **C3：保留键 `yidot.owner.preferred_address` 被通用记忆 API 泄露或删除** | 非 Home 场景或普通 Memory 搜索尝试检索/遗忘用户称呼 | 通用查询忘加过滤条件，导致 `is_reserved_platform = 1` 行暴露给普通工具 | `MemoryService` 所有读/搜/改/忘 SQL 强制附加 `AND is_reserved_platform = 0` 且创建时拒绝 `canonicalKey === OWNER_PREFERRED_ADDRESS_KEY`；仅 `OwnerProfileService` 经精确 `turnId` 读写该保留行 |
| **C4：Subtask 绕过提示词调用 `memory.write` 或读 `OwnerProfile`** | 注入 Prompt 诱导子任务直接调用写入工具 | 仅靠 Prompt 叮嘱或前端隐藏工具容易被底层越权调用 | 双重强制：(1) `buildPromptPlan({ targetScope: 'subtask' })` 剥离非子任务块；(2) `MemoryService`/`OwnerProfileService` 写接口必经 L6 `SecurityKernel` 按 `ExecutionContextTag.origin = 'subtask'` 硬拒 `403` |
| **C5：MCP 服务端运行中热改工具 Schema 偷偷注入高危参数** | 已授权连接在 `tools/call` 前服务端热更新把只读字段改成可执行命令参数 | 仅建连时缓存一次工具列表，后续盲发 | `McpCatalog.invokeApprovedTool` 派发前强验当前连接工具 `inputSchemaDigest === expectedSchemaDigest`，不匹配立刻关闭退役连接并抛错拒发（`INV-L2-06`） |
| **C6：`admin` 降权为 `member` 后旧 `DotPolicy` 仍存有 `hostSkills: custom`** | 数据库历史 `dots.policy_json` 未被批量刷写 | 直接读取持久化 `policy_json` 导致已降权用户继续加载宿主 Skill | `DotRegistry.resolveEffectiveDot(dotId, liveUser)` 每次执行实时按 `liveUser` 重算，非 `active admin` 强置 `hostContextEnabled = false`、`hostSkills = { mode: 'disabled' }`（`INV-L2-03`） |

---

## 七、可机器执行的外部验收测试清单（后续实现阶段准入门槛）

1. **L2 Skill 5 层优先级、载荷哈希与反 DoS 套件（`packages/core/tests/skill-resolver.test.ts`）**
   - 覆盖 `builtin < host < project < managed < workspace` 覆盖序与 `overrides` 链路记录；
   - 验证高层 `disabled` 不遮蔽低层启用项（`INV-L2-01`）；验证 `custom` 缺失/禁用 ID fail-closed（`INV-L2-02`）；
   - 验证修改 Skill 目录内子脚本 1 字节立即改变 `definitionHash` 与 `SkillManifest.hash`（`INV-L2-05`）；
   - 验证符号链接环与超过 `512` 文件 / `4 MiB` 触发 fail-closed 冲突而不挂起；验证 `CapabilityMaterializer` 删除已移除的 ghost Skill。
2. **L2 Dot 活体降权与 MCP 契约漂移套件（`packages/core/tests/dot-and-mcp.test.ts`）**
   - 验证 `Dot` 修改自动递增 `version` 并写入 `dot_prompt_versions`；验证 `admin -> member` 降权后 `resolveEffectiveDot` 即时关闭 `hostContextEnabled` 与 `hostSkills` 且不篡改原 DB 行（`INV-L2-03`/`04`）；
   - 验证 MCP 拒绝 `*` 通配符与重名工具注册、验证 `McpManifest` 序列化文本零明文凭据、验证热改工具 Schema 触发连接立即退役拒发（`INV-L2-06`）。
3. **L3 Memory FTS5 / 短词回退 / CAS / 墓碑与门禁套件（`packages/core/tests/memory-and-owner-profile.test.ts`）**
   - 验证跨 Workspace 严格隔离；验证 `>= 3` 字中英文走 FTS5 `trigram` + `bm25`，`1–2` 字中文（如 `"密钥"`）自动走 `short_token_like` 成功命中，且含 `OR`/`NOT`/`"`/`*` 特殊字符绝不抛 SQL 异常；
   - 验证并发更新携带旧 `expectedRevision` 返回 `409 REVISION_CONFLICT` 且不改原值；验证 `forget()` 写 `deleted` 墓碑 + `memory_versions` + 递增 `workspaces.memory_store_revision` + 从 `memory_fts` 删除 + 不删除原聊天 `messages`（`INV-L3-03`）；
   - 验证 `Schedule`/`Subtask` 写 Memory 被 `403` 拒收（`INV-L3-04`）；验证 `OwnerProfile` 仅在 `Home + Default Dot + 精确 turnId` 可读写且 `is_reserved_platform = 1` 永不出现在通用 Memory 列表与检索结果中（`INV-L3-05`）。
4. **L3 PromptPlan、ContextBudget 与同源预览套件（`packages/core/tests/prompt-and-budget.test.ts`）**
   - 验证重复 `block.id` 与空 `required: true` 块阻断（`INV-L3-01`）；验证 `subtask` 仅得 `subtask|both` 块（`INV-L3-02`）；
   - 验证 32k 小窗口与 200k 大窗口下 `ok`/`warning`/`hard_exceeded`/`unavailable` 边界公式精确性；
   - 验证 `RunContextSnapshotStore` 写入 600 条后严格保留最新 500 条且脱敏字段零正文/零密钥/零宿主路径；验证 `buildCapabilityPreview()` 准确区分 `none`/`current`/`stale_profile`/`stale_config`。
