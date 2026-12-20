# YiDot 历史包袱与减法清单（Cut List & Onboarding Audit）

> **定位**：基于对 `d:\Yi\Desktop\OpenDot` 文档（`DESIGN.md`、`CLAUDE.md`、`docs/`）、源码结构与 Git 历史（`e7be641..HEAD`）的只读 `/why` 溯源，区分**有意为之的核心设计**与**历史演化包袱**，量化新工程师理解主链路的认知跨越成本，并明确 YiDot 从零开发时直接消灭的复杂度。  
> **认识论约束**：严格标注 `[Fact]`（文档/代码/Git 物理实测）、`[Inference]`（基于实测事实的工程推断）与 `[Gap]`（历史记录缺失之处，不臆测补全）。零实现代码拷贝。

---

## LOD-0：OpenDot 物理规模基线与 Git 历史实证

### 1. 代码与存储规模实测（`[Fact]`）

对 `d:\Yi\Desktop\OpenDot`（不含 `node_modules/`、`dist/`、`.git/`、`career-artifacts/`、`data/`）的物理文件扫描结果如下：

| 目录范围 | 文件数 | 行数（LOC） | 备注 |
| --- | ---: | ---: | --- |
| `src/`（主服务全部 TS） | 411 | 213,679 | 其中平铺在 `src/` 根目录的散文件达 **192 个 / 122,645 行** |
| `web/src/`（前端生产代码） | 335 | 84,183 | 含 `web/tests/` 与配置后 `web/` 整体规模更大 |
| `container/agent-runner/src/` | 46 | 17,683 | 含 4 个未编译的 Claude 回滚死代码文件（5,306 行） |
| `apps/cloud-agent/src/` | 27 | 7,145 | 未部署的 Cloudflare DO 独立 Worker 工程 |
| `shared/` | 3 | 532 | 手工拷贝同步到 3–4 处副本 |
| `electron/`（源码） | 2 | 405 | 桌面薄壳 |
| `apps/smart-home-mcp/src/` | 1 | 376 | 独立智能家居 MCP |
| **生产源码合计（TS/TSX/JS，物理行）** | **825** | **324,003** | 与约 32.4 万行基线一致（另含 `scripts/` 90 文件 / 13,419 行） |
| `tests/`（根测试套件） | 692 | 179,740 | 另有 `web/tests/` 独立 E2E/单测套件 |

**核心膨胀热点（`[Fact]`，均为物理行数）**：
- **巨型上帝文件**：`src/index.ts`（22,419 行）、`src/db.ts`（15,037 行）、`src/personal-agent/product-runtime.ts`（6,263 行）、`container/agent-runner/src/index.ts`（4,895 行，死代码）、`src/routes/config.ts`（4,773 行）、`src/runtime-config.ts`（4,685 行）、`src/feishu.ts`（3,844 行）、`src/task-scheduler.ts`（3,750 行）、`src/web.ts`（3,749 行）、`src/feishu-streaming-card.ts`（3,697 行）、`src/container-runner.ts`（3,370 行）、`src/group-queue.ts`（3,341 行）。仅前 12 个文件就达 **79,823 行**。
- **表数量爆炸**：`src/db.ts:193` 显示 `CURRENT_SCHEMA_VERSION = 123`；主数据库跨 30+ 文件共计创建 **197 张唯一 SQLite 表**，另有 `apps/cloud-agent` 13 张 `mc_*` 表与 `device-local.ts` 3 张设备端私有表。

### 2. Git 历史溯源：`git log e7be641..HEAD`（`[Fact]` + `[Gap]`）

- `[Fact]` 仓库总提交数为 **16 个**：基准提交 `e7be641`（`chore: import OpenDot baseline snapshot`，一次性导入 2,822 文件 / 899,606 行），`e7be641..HEAD` 共 **15 个提交**。
- `[Gap]` 由于 `e7be641` 是压缩基线快照导入，早期从 `HappyClaw` -> `Miniclaw` -> `OpenDot` 各阶段 PR 的逐提交历史不在本地 `.git` 对象库中；基线之前的设计动机只能严格依据仓库内 written records（`DESIGN.md`、`CLAUDE.md`、`docs/*.md` 及源码注释）判定，不作无依据脑补。
- `[Fact]` `e7be641..HEAD` 的 15 个提交本身构成强有力的**架构负债诊断书**——全部聚焦在给基线历史膨胀“止血”：

| 提交 SHA | 变更类型 | 暴露的 OpenDot 结构性痛点 | 对 YiDot 的直接启示 |
| --- | --- | --- | --- |
| `dacfc64`、`0db7a0d`、`69e4444` | `src/db.ts` 性能与完整性修复 | 15,037 行 `db.ts` 热点查询未缓存 prepared statement、重初始化漏清缓存、upsert 覆写 `cost_usd`、`getNewMessages` 展开栈溢出 | YiDot 必须由 `DatabaseContext` 统一管理语句缓存与事务边界，禁止手工散落 SQL |
| `f283ee8`、`d29f48c` | 从 `src/index.ts` 拆出调度器与媒体发送辅助 | 22,419 行 `index.ts` 职责过载、维护定时器缺优雅清理、IPC 多次扫描 | 从第一天禁止“上帝入口文件”，按 L1 子模块解耦 |
| `3d77045`、`45970d9` | 合并 5 处重复辅助、删 4 个无用 Web 文件、挪出误放进 `routes/` 的工具 | 路由层与多渠道模块大面积复制粘贴；`docs:check` 对 `src/routes/` 强约束导致文件回迁 | 严格单一职责目录边界，消灭重复路由/渠道样板代码 |
| `d69b609`、`a7e276c` | 移除 `container-runner.ts` 与 `plugin-dependency-check.ts` 中的同步子进程阻塞，缓存 PATH 扫描 | 启动/运行主线程被同步 `execSync`/反复 `stat` 拖死 | L2/L4 严禁同步子进程阻塞事件循环 |
| `cd24dfb` | `src/web.ts` WS Upgrade 错误/畸形 URL/Host 大小写/拒绝集合有界化 | 3,749 行 `web.ts` 混合路由、鉴权、WS 与广播，边界防护易遗漏 | L6 独立封装 WS Origin 与鉴权守卫 |
| `545506f` | `container/agent-runner/package.json` 补全 `@earendil-works/pi-mcp@1.3.0` | 根工程与 `container/agent-runner` 分离 lockfile 导致隔离构建依赖漂移 | 统一 Monorepo 依赖锁定与共享协议包 |
| `35c4c7c`、`688c985`、`5d6b398`、`4b64ebe` | Docker CI 校验、Vite 分包、Windows Prettier 兼容 | 跨平台构建脚本与重型前端包耦合 | 首日纳入跨平台工具链与单页轻量化约束 |

---

## LOD-1：有意为之的核心设计 vs 历史包袱减法清单

### A. 必须保留的有意设计（Deliberate Designs — KEEP Contract）

以下 10 项机制在 OpenDot 中看似繁琐，但均在文档与代码中留有明确的事故/安全/一致性动因（`[Fact]`），YiDot 必须保留其契约（详见 [`ARCH-CONTRACT.md`](./ARCH-CONTRACT.md)）：

1. **无 Admin 跨 Owner 旁路 + 404 防枚举**：`docs/ACL-MATRIX.md:32-37,316-326` 与 `src/task-acl.ts:12-17` 明确给出攻击场景——Admin Home Agent 会接触不可信外部内容，若保留全局旁路，Prompt 注入即可在他人工作区植入定时任务并代其发言计费。
2. **Host 权限实时校验 + 撤销中内存栅栏**：`src/host-execution-policy.ts:3-26`、`src/owner-gate.ts:5-17` 证明仅靠启动过滤或静态表字段无法拦住在途消息与降权窗口。
3. **Durable 排他协调锁（`BEGIN IMMEDIATE` + 强引用防 GC）与“打开 ≠ 激活”**：`src/personal-agent/durable-ownership.ts:5-8,88-91`、`docs/personal-agent/durable-runtime.md:6-7,40-41,60-62` 证明上游 Pi Durable 不阻止双进程写同一 SQLite，且 JS GC 丢弃对象不能释放持锁连接。
4. **Input 负载摘要绑定（弥补上游 `requestId` 不校验内容）**：`docs/personal-agent/durable-runtime.md:35-36`、`src/personal-agent/durable-input-ledger.ts:82-110` 指出上游 Pi Durable 复重 `requestId` 时不比对负载内容，必须由宿主绑定 SHA-256 摘要并在冲突时返回 `409`。
5. **外部副作用“先落标后外发，崩后入 `uncertain` 禁自动重放”**：`docs/mcp-approvals.md:31-45`、`src/personal-agent/mcp-approval-store.ts:85-114`、`src/mcp-client.ts:44-45` 用 SQL 触发器与单次派发条件更新守住不可逆外部调用的底线。
6. **Stop-Only 权限独立于执行权限**：`docs/personal-agent/security.md:196-213`、`src/personal-agent/durable-runtime.ts:140-166` 确保被降权或失去 Provider 凭据的 owner 仍能终止在途任务，且不借停机重新获得执行权。
7. **模型感知 `PromptPlan` / `ContextBudget` 与递归全量 Skill/MCP 哈希**：`container/agent-runner/src/context-budget.ts:49-68` 使用 `min(50k, 25%)` / `min(100k, 40%)` 避免硬假设 200K 上下文；`src/effective-skill-resolver.ts:76-119` 递归哈希防止只改脚本不改 `SKILL.md` 绕过缓存失效。
8. **宿主 `TurnOutputCoordinator` 与双游标 `(timestamp, id)`**：`src/turn-output-coordinator.ts:58-66` 解决工具调用前模型旁白污染主答案与 `proactive` 刷屏风险；`src/web-context.ts:44-84` 解决同毫秒多消息重启重放与游标回退。
9. **预迁移 `0600` 完整备份 + 拒绝降级**：`src/db.ts:526-596` 防止半迁移损库或旧二进制破坏新 Schema。
10. **Conversation-First 产品模型与禁硬编码 `Chief`**：`DESIGN.md:10,87-113,171-205` 确保产品形态为个人对话助手而非运维控制台，遥测保持元数据白名单与有界 fail-open（`src/personal-agent/host-observability.ts:44-120`）。

---

### B. 历史包袱与减法清单（Subtraction Ledger — CUT / COLLAPSE / DEFER）

#### 1. 帕累托取舍矩阵（Pareto Trade-off Matrix）

| 复杂度来源 | 留存收益（OpenDot 为什么留下它） | 维护/认知代价（实测证据） | YiDot 决策 |
| --- | --- | --- | --- |
| 三代品牌与兼容双写层（`HappyClaw` -> `Miniclaw` -> `OpenDot`） | 保护既有老部署在线平滑升级，不破老数据与老客户端（`docs/opendot-brand-compatibility.md:17-23`、`docs/agent-first-architecture-plan.md:52-53`） | YiDot 为**从零新建项目，零老用户包袱**；继续保留会导致 `groups`/`workspaces`、`agents`/`sessions`、`user-im`/`channel-accounts` 长期双写与认知分裂 | **100% 消灭（DELETE）** |
| 四套平行执行/多 Agent 栈（Dead Claude + Coding + Node Durable + Cloud DO；BotGroups + Collaboration + Subagents） | OpenDot 通过增量叠加 PR 避免改动已上线路径（`docs/runtime-migration.md:20`、`docs/personal-agent/architecture.md:5-28`） | 仅 Cloud DO（未部署，10,634 行）+ Dead Claude（未编译，5,306 行）+ Collaboration（7,013 行）+ BotGroups（11,475 行）即占 **34,428 行**与 60+ 表 | **收敛为单一接缝 + 按需分期（DELETE + COLLAPSE）** |
| 三套 Schema 校验库（`zod` + `ajv` + `typebox`）+ 两套 SQLite 引擎 + 两版 `pi-ai` | 拼装历史代码与不同代次 Pi SDK（`package.json:47-74`、`container/agent-runner/package.json:12-19`） | `ajv` 仅 1 处导入（`src/mcp-client.ts:2`），`typebox` 仅做 `Zod -> JSONSchema -> Type.Unsafe` 透传（`pi-tools.ts:12-19`）；双 SQLite 引擎 + 废弃 Bun 兼容层（`sqlite-compat.ts`） | **统一工具链（COLLAPSE）** |
| 7 个重型 IM 渠道硬编码胶水 + 卡片/CLI 耦合 | `HappyClaw`/`Miniclaw` 最初定位是多渠道 IM 机器人网关（`CLAUDE.md:23-24`） | 仅 7 渠道实现+卡片+CLI 达 **26 文件 / 23,327 行**（全渠道层 **57 文件 / 34,743 行**），且 `feishu` 符号反向渗透进 `web.ts:738`、`group-queue.ts:11`、`channel-turn-runtime.ts:31` | **抽离为窄接口插件，核心零内置 IM（DEFER_TO_PLUGIN）** |
| 垂直外围产品线（Kimi 桌面控制、Smart Home、Mem0 云记忆、SaaS 计费/兑换码、Claude 插件市场） | OpenDot 后期叠加多个实验分支验证不同垂直场景（`docs/smart-home.md`、`docs/mem0-owner-private.md`、`docs/mcp-integration.md:57-65`） | 合计 **74 文件 / 25,969 行** + 50+ SQLite 表，其中多项文档自述仍处于 `in progress` / `Pending` / 未经生产验收；且造成 `db.ts:15008-15037` 漏解绑 `SmartHome` | **从核心剥离，仅保留 MCP/Tool 扩展点（DEFER_TO_PLUGIN / DELETE）** |

#### 2. 逐项减法明细表（Evidence-Backed Cut Table）

| # | 减法项 | OpenDot 物理证据（`file:line` / 文档 / 规模） | 历史成因（`/why`） | YiDot 处理策略 |
| --- | --- | --- | --- | --- |
| **C01** | **未编译的 Claude SDK 回滚死代码** | `container/agent-runner/src/index.ts`（4,895 行）、`runtime/claude/claude-runtime.ts`（242 行）、`sdk-compat.ts`、`sdk-control.ts` — 共 **4 文件 / 5,306 行**；`tsconfig.json:14` 仅编译 `pi-index.ts`；`@anthropic-ai/claude-agent-sdk` 未在 `package.json` 声明；`docs/runtime-migration.md:20,164-167` 明言“待回滚窗口关闭后删除” | `[Fact]` 迁移至 Pi Runtime 期间为保留旧 JSONL 会话回滚窗口而滞留 | **DELETE**：YiDot 从首日只面向 Pi 运行时契约，不写任何 Claude Agent SDK 代码 |
| **C02** | **三代品牌兼容层与命名残留** | `docs/miniclaw-migration-cleanup.md`、`docs/opendot-brand-compatibility.md:17-23`；自动化替换遗留如 `pi-index.ts:49-50`（重复判断 `MINICLAW_WORKSPACE_IPC \|\| MINICLAW_WORKSPACE_IPC`）、`docs/runtime-migration.md:85`（"from Miniclaw to Miniclaw"）；`/api/config/claude/*`（`src/routes/config.ts:913-1694`）；`mcp__miniclaw__*`、`Miniclaw版本` JSON 键 | `[Fact]` 经历 `HappyClaw -> Miniclaw -> OpenDot` 两次更名且须兼容存量部署 | **DELETE**：全仓一次性启用 `YiDot` / `YIDOT_*` 统一命名空间（见 `GLOSSARY.md`） |
| **C03** | **双写兼容表与镜像路由别名** | 表级：`registered_groups` vs `workspaces`、`agents` vs `workspace_runtime_sessions`、`channel_mounts` vs `agent_channel_mounts`（`src/db.ts:825-920,1045`、`docs/agent-first-architecture-plan.md:50-55,218-245`）；路由级：`src/routes/agents.ts:352-490,1172-1580` 完整并存 `/agents` 与 `/sessions`；`src/routes/config.ts:1855-2006,2711-4302` 保留约 1,600 行旧 `/user-im/*`、`/feishu`、`/telegram`；`src/routes/groups.ts:2666-2683` 旧 `/:jid/mcp`；`src/routes/memory.ts:219-222` 4 个 410 桩路由；`web/src/App.tsx:185` 与 `CLAUDE.md:97` 旧前端重定向 | `[Fact]` Agent-first 渐进迁移尚未完成读路径切换，只能双写保兼容 | **DELETE**：一概念一表一路由（`workspaces`、`sessions`、`channel_bindings`、`channel_accounts`、`providers`），零双写与兼容别名 |
| **C04** | **多套 Schema 校验库（`zod` + `ajv` + `typebox`）** | `package.json:72,74`、`container/agent-runner/package.json:18-19`：`zod` 88 处导入；`ajv`（`Ajv2020`）仅 1 处导入（`src/mcp-client.ts:2`）；`typebox` 3 处导入，其中 `pi-tools.ts:12-19` 将 Zod 转 JSON Schema 再包 `Type.Unsafe()` 喂给 Pi | `[Fact]` 主业务用 Zod v4；Pi SDK 暴露 TypeBox 类型；外部 MCP 动态 JSON Schema 校验额外引入 Ajv | **COLLAPSE**：YiDot 全仓以 **Zod v4**（自带原生 `z.toJSONSchema()`）作为唯一业务/API 契约库；外部动态 MCP JSON Schema 校验仅作为极薄隔离叶（如无必须不引入重型 `ajv` 全量运行时，或限定单一轻量校验函数）；与 Pi SDK 的类型适配收敛在 L4 唯一适配文件内，不向外泄漏 `typebox` |
| **C05** | **未部署的 Cloudflare Workers / DO 并行运行时** | `apps/cloud-agent/src/`（27 文件 / 7,145 行）+ `src/routes/cloud-runtime.ts`（83 行）+ `src/personal-agent/*cloud*`（14 文件 / 3,406 行）= **42 文件 / 10,634 行** + 13 张 `mc_*` 表 + 5 张主库 `product_cloud_*` 表；`docs/personal-agent/cloud-runtime-decision.md:3` 与 `product-convergence.md:155-169` 明确标注 **not deployed / real Cloudflare acceptance Pending** | `[Fact]` 探索无服务器 Durable Object 托管的可行性 PoC，被同步合入主仓但长期默认关闭 | **DELETE（当前阶段）/ DEFER**：YiDot 先做透本地单机自托管（Container + Host + Node Durable），只保留 L4/L5 的引擎无关契约，不背 1 万行未部署云端同步/修复/HMAC 代理包袱 |
| **C06** | **三套并行多 Agent 协作系统** | ① `src/bot-groups/` + `routes/bot-groups.ts`（**27 文件 / 11,475 行**，27 张表：群讨论 + Handoff + member-inbox + member-model）；② `src/personal-agent/collaboration/` + 2 路由（**24 文件 / 7,013 行**，24 张表：父子线程树 + mailbox + bridges）；③ `pi-subagents` 扩展（`container/agent-runner/src/runtime/pi/pi-subagents.ts`） | `[Fact]` 不同迭代分支分别针对“私聊助手派子任务”“多 Dot 群聊讨论”“群委派 Handoff”独立建表建协议，未统一抽象（见 `docs/collaboration-migration.md:23-25`） | **COLLAPSE**：仅保留两层清晰模型——Run 内临时 `Subtask`（L4 原生）+ 跨 Session 持久化 `Handoff`（L5 统一状态机，可选挂接 `Room`），砍掉独立 `collaboration` 24 表体系与重复 `member-inbox` 轮子 |
| **C07** | **7 个硬编码 IM 渠道胶水与跨层泄漏** | `src/{feishu,dingtalk,qq,telegram,wechat,whatsapp,discord}*`（**26 文件 / 23,327 行**），加通用渠道基础设施共 **57 文件 / 34,743 行**；更严重的是 `feishu` 符号直接泄漏进 `src/web.ts:738`、`src/group-queue.ts:11,58,82`、`src/channel-turn-runtime.ts:31`、`src/index.ts:20783`、`src/web-context.ts:85-150` | `[Fact]` 源自 IM 机器人平台 `HappyClaw`，随需求不断把各平台流式卡片、登录加密、CLI 凭据注入塞进主进程 | **DEFER_TO_PLUGIN**：YiDot 核心只定义窄 `ChannelAdapter` 接口与通用 Inbox/Outbox 契约（Web 优先）；具体 IM（如先只做 1 个目标渠道）作为独立外部插件包按需接入，严禁反向污染核心层 |
| **C08** | **四套分裂的审批/授权账本** | ① `product_approvals`（`approval-store.ts`，仅限 `create_private_artifact` SQL CHECK）；② `product_mcp_calls` + `computer_task_allowances`（`mcp-approval-store.ts`）；③ `device_capability_grants` + `cloud_device_requests`（`device-store.ts`）；④ `smart_home_commands`（`smart-home/store.ts`）；⑤ `computer_task_image_consents`（`computer-tasks/request-store.ts`） | `[Fact]` `docs/mcp-approvals.md:11-15` 说明因保留 v72 `create_private_artifact` SQL CHECK 约束，只能旁路再建 `product_mcp_calls` 等新表 | **COLLAPSE**：YiDot 首日建立唯一泛化 `ApprovalLedger`（`operationKind` 判别联合 + `parametersDigest` + 统一状态机触发器），一处实现覆盖文件、MCP、设备等所有高风险副作用 |
| **C09** | **四套平行记忆系统** | ① Workspace Memory v2（`memory-store.ts` 1,906 行 + `memory-service.ts` 684 行）；② OwnerProfile（`owner-profile-store.ts` 729 行）；③ Personal Memory 跨区共享（`personal-memory-store.ts` 443 行）；④ Mem0 云端私有记忆（`src/mem0-*.ts` + route，**9 文件 / 2,633 行**，10 张表，且多处测试未完成 `docs/mem0-owner-private.md:56-60,101-107`） | `[Fact]` 在 Workspace Memory v2 之上叠加跨区共享与外部 Mem0 SaaS 试点 | **COLLAPSE + DEFER**：核心只保留 **Workspace Memory**（精简为单一高效表族）与轻量 **OwnerProfile**；删除 `PersonalMemory` 跨区复制与内置 `Mem0`（未来需要外部记忆直接通过标准 MCP 接入） |
| **C10** | **非核心垂直业务模块侵入主库与主进程** | ① Kimi Computer Use + Computer Homes/Resources/Tasks/Screen Leases（**38 文件 / 12,536 行**，18+ 表）；② Device Nodes（**20 文件 / 6,299 行**，10+ 表）；③ Smart Home + Xiaomi QR 登录 + MCP（**9 文件 / 3,602 行**，6 表，且 `db.ts:15008-15037` 漏掉 `bindSmartHomeDatabase(null)`）；④ Claude Plugin 市场扫描/导入/内联 Bash 展开（**13 文件 / 4,524 行**）；⑤ SaaS 计费 + Kaboo 价格表 + 兑换码（**5 文件 / 2,674 行**，10+ 表） | `[Fact]` 个人桌面、智能家居、商业化多租户计费与第三方插件生态全部堆进单一单体仓库 | **DEFER_TO_PLUGIN / DELETE**：YiDot 核心完全剥离 Smart Home、Kimi CU、SaaS Billing/Kaboo、Claude Plugin 市场导入器；设备控制仅在未来作为独立受控 MCP/Tool 扩展引入 |
| **C11** | **手工拷贝共享类型 + 废弃 Bun 兼容层 + 双 SQLite 引擎 + 双版本 `pi-ai`** | `shared/{stream-event,channel-prefixes,image-detector}.ts` 通过 `scripts/sync-stream-event.sh` 复制成 3–4 份；`src/sqlite-compat.ts:1-22` 保留已禁用的 `bun:sqlite` 分支（`CLAUDE.md:316` 禁 Bun）；主库用 `better-sqlite3`（`package.json:56`）而 Durable 用 `node:sqlite`（`durable-ownership.ts:3`）；根 `package.json:47` 用 `pi-ai@1.3.0` 而 Runner `package.json:12` 用 `pi-ai@0.84.2` | `[Fact]` 多独立 `package.json` 历史遗留，未启用 Monorepo Workspaces；升级 Durable 时未同步升级 Coding Agent | **COLLAPSE**：采用 npm/pnpm Workspace Monorepo（`packages/protocol` 单源导出零拷贝），全仓统一单一 Node SQLite 驱动与统一 Pi 依赖版本 |
| **C12** | **上帝文件 + 24 个全局 DB 单例绑定 + 160 行 `WebDeps` 回调袋 + 双套 Follow-up 队列** | `src/index.ts`（22,419 行）、`src/db.ts`（15,037 行，含 123 版内联迁移与 24 处 `bind*Database`）、`product-runtime.ts`（6,263 行）、`src/web-context.ts:32-160`（巨型 `WebDeps` 回调包，含 7 个 `isUser*Connected`）；Coding `QueuedFollowUp`（`src/index.ts:1528-2015`）与 Durable `queue-control`（`src/personal-agent/queue-control*.ts`）并存 | `[Fact]` 缺乏容器化依赖注入与模块化边界，新功能不断向 `index.ts` / `db.ts` / `product-runtime.ts` 追加函数 | **COLLAPSE**：按 L1–L7 模块拆分为小文件（目标单文件 <= 400 行），统一构造函数 DI（`AppContext` / `DatabaseContext`），单套队列控制协议，版本化独立 SQL 迁移文件 |

---

## LOD-2：新工程师接手主链路认知成本评估（Onboarding Hop Audit）

假设明天有一位工程能力很强、但完全不了解 OpenDot 的资深工程师接手代码库，需要**彻底读懂“一条用户消息从发送到达最终回复落地”的完整主链路**。以下基于实际源码调用链（`[Fact]`）统计其必须跨越的文件数与抽象层数。

### 路径 A：Web 普通消息 -> Pi Coding Agent Runner -> 回复投递（OpenDot 现状）

| 跳数 | 抽象层 | 跨越文件（OpenDot 实际路径） | 关键入口与心智负担来源 |
| ---: | --- | --- | --- |
| 1 | HTTP 接入与校验 | `src/web.ts:343-588`、`src/schemas.ts`、`src/web-context.ts:32-160` | `POST /api/messages` 内联 4 条分支：Durable Session -> Durable Main -> `/clear` -> Coding Session/Main；需同时理解 `WebDeps` 160 行回调注入袋 |
| 2 | 消息落盘与入队 | `src/web.ts:703-810`、`src/db.ts`、`src/feishu-cli-runtime.ts`、`src/billing.ts`、`src/im-utils.ts` | 纯 Web 消息竟需读懂 `resolveFeishuCliBoundAccountId`（`web.ts:738`）、`checkBillingAccess`（`805`）以及 Follow-up 双态判定 |
| 3 | Session 并发与重试队列 | `src/group-queue.ts:1-3341`、`src/run-health.ts`、`src/stuck-runner-recovery.ts` | 3,341 行状态机混合容器并发、Host 放行、Feishu CLI 身份校验（`group-queue.ts:58-86`）、IPC 游标、看门狗与 `_close` 退避 |
| 4 | 主进程消息编排 | `src/index.ts:5621-5730,9528-9751`、`src/channel-session-owner.ts`、`src/plugin-expander-core.ts` | 22,419 行巨型文件中的 `processGroupMessages` -> 跳过终态定时提示 -> 二次检查 `durable-main` -> 锁定 Sticky IM Owner -> Plugin 命令展开 -> `runAgent`（又掺杂 `mainComputerSession`、`agentBuilderTurnScope`、`OwnerProfile` 门禁） |
| 5 | 能力、上下文与安全预检 | `src/agent-profile-runtime.ts`、`src/claude-context-resolver.ts`、`src/effective-skill-resolver.ts`、`src/effective-mcp-manifest.ts`、`src/mount-security.ts`、`src/runtime-config.ts`、`src/provider-pool.ts` | 跨 7 个文件组装最终 Profile、6 层 Skill 树、MCP 清单、Docker Allowlist 挂载、多 Provider 负载均衡池 |
| 6 | 进程/容器启动与协议封帧 | `src/container-runner.ts:1832,2473,2898,3275` | 3,370 行同时处理自动重编译 `agent-runner`、Host/Docker 双分支启动、stdin JSON 与 stdout `---MINICLAW_OUTPUT_START---` 帧解析 |
| 7 | Runner 进程内组装（跨进程边界） | `container/agent-runner/src/pi-index.ts`、`prompt-plan.ts`、`context-budget.ts`、`ipc-delivery.ts`、`mcp-tools.ts`（3,090 行） | 新工程师还必须先避开 4,895 行的死代码 `src/index.ts` 陷阱，才知道真入口是 `pi-index.ts`；同时需理解文件目录轮询 IPC（`INPUT_DIR` + `_close`/`_interrupt`/`_drain` 哨兵） |
| 8 | Pi SDK 适配层 | `container/agent-runner/src/runtime/types.ts`、`runtime/pi/pi-runtime.ts`、`pi-session.ts`、`pi-runner.ts`、`pi-tools.ts`、`external-mcp.ts` | Zod -> JSONSchema -> TypeBox `Type.Unsafe` 桥接，再将 Pi 事件转成 `RuntimeEvent` 再转成 `StreamEvent` 再包成 `ContainerOutput` |
| 9 | 宿主输出路由与可靠性状态机 | `src/index.ts:10246,10450`、`src/host-ipc-output-router.ts`、`src/turn-output-coordinator.ts`、`src/channel-reliability-store.ts`（2,491 行）、`src/reply-delivery.ts`、`src/web.ts:2549,3180` | 文件 IPC 监听器 -> 逻辑 JID 折叠 -> 旁白/最终答案归约 -> Inbox/Turn/Outbox/Card 持久表 -> WS 广播与游标提交 |

- **路径 A 实测总跨越（`[Fact]`）**：至少 **28 个核心源文件**、**9 个抽象层**、**2 次进程/文件系统 IPC 穿越**，涉及超过 **6.5 万行**热点文件上下文（且核心文件内部夹杂大量非主链路特判）。

---

### 路径 B：Durable Session 消息 + 受控工具审批 -> Pi Durable Harness -> 结果投影（OpenDot 现状）

| 跳数 | 抽象层 | 跨越文件（OpenDot 实际路径） | 关键入口与心智负担来源 |
| ---: | --- | --- | --- |
| 1 | HTTP 接入与路由分叉 | `src/web.ts:383-442`、`src/personal-agent/durable-main.ts` | 动态 `await import('./personal-agent/product-runtime.js')` 从普通消息路由旁路切出 |
| 2 | 产品 Durable 总控 | `src/personal-agent/product-runtime.ts:3574-3704`（6,263 行） | 单一 `submit()` 方法内显式耦合 **6 个正交子系统**：`collaboration` 拦截（3582）、`memberSessionLease` 拦截（3584）、`botHandoff` 校验（3586）、`cloudPlacement` 路由（3588,3602）、`goalRun` 注入（3592）、`ensureComputerForSession`（3619）、`armMem0PrivateCapture`（3649） |
| 3 | 产品账本与主库存储 | `src/personal-agent/product-runtime-store.ts`（1,365 行）、`src/db.ts`（15,037 行） | 事务内落盘 `product_session_inputs` + 投影 `messages` 表；模块单例连接绑定 |
| 4 | Durable 引擎适配与排他锁 | `src/personal-agent/durable-runtime.ts`（1,356 行）、`durable-ownership.ts`、`durable-input-ledger.ts`、`queue-control.ts` | 打开每 Session 私有 SQLite（`node:sqlite`）+ `.owner.sqlite` 协调锁 + `miniclaw.input-request` 摘要文档绑定 |
| 5 | 模型计量与可观测包装 | `src/personal-agent/product-model.ts`、`metered-model-api.ts`、`host-observability.ts` | 实时查 `canExecuteOnHost`（带 3 种特例模式 `allowContainerWorkspace` / `allowPrivateContainerHome`），包一层 `meteredModelApi` + OTel/Langfuse 采样 |
| 6 | 受控工具审批与派发 | `src/personal-agent/durable-mcp-tools.ts`、`mcp-approval-store.ts`（846 行）或 `approval-store.ts`（413 行）、`src/mcp-contract.ts`（Zod）、`src/mcp-client.ts`（Ajv） | 需先分辨是走私有产物审批表还是 MCP 审批表；跨 Zod + TypeBox + Ajv 三套校验；再经过 `pending -> approved -> dispatching -> completed/uncertain` |
| 7 | 原生结果投影与推送 | `src/personal-agent/product-runtime.ts:4292`、`src/web.ts:3362` | Watch 监听回写 `product_input_results` 与 `messages`，WS 仅推 `epoch/revision/progress` 提示前端重拉快照 |

- **路径 B 实测总跨越（`[Fact]`）**：至少 **19 个核心源文件**、**7–8 个抽象层**、**2 个不同 SQLite 引擎**、**3 个 Schema 校验库**，且核心入口 `product-runtime.ts:submit()` 强制要求读者具备 6 个外围子系统的背景知识才能判断哪条分支会触发。

---

### YiDot 可直接消灭的复杂度目标对比

| 维度 | OpenDot 现状（`[Fact]`） | YiDot 契约目标（`[Inference]` 目标上限） | 消灭的核心根因 |
| --- | --- | --- | --- |
| 生产源码规模 | 825 文件 / 324,003 物理行（仅 `src/` 213,679 行） | **核心后端控制在 2.5–4.5 万行内**（约缩减 **79%–88%**） | 砍除 11.7 万+ 行死代码、未部署云端栈、多套并行协作/记忆/审批、7 IM 胶水与垂直域模块 |
| 主库 SQLite 表数 | **197 张**（`schema v123`） | **20–30 张**（`schema v1` 起步） | 一概念一表，消灭双写镜像表、Collaboration 24 表、BotGroups 27 表、Computer/Kimi 18 表、Mem0/Billing/SmartHome 26+ 表 |
| 单条消息主链路跨越 | 路径 A：**28 文件 / 9 层**；路径 B：**19 文件 / 8 层** | **7–8 文件 / 5 线性层**（Web Gateway -> TurnOrchestrator -> Capability/Prompt -> RuntimeAdapter -> ApprovalBroker -> Storage/EventBus） | 消灭上帝文件、消灭外围子系统对 `submit()`/`web.ts`/`group-queue.ts` 的横向侵入、统一 Coding/Durable 编排接缝 |
| Schema 校验 / SQLite / 协议副本 | **3 校验库**（zod+ajv+typebox）+ **2 SQLite 引擎** + **4 份手工拷贝**协议 | **1 主校验库**（Zod v4）+ **1 SQLite 引擎** + **1 共享协议包** | Monorepo Workspace + 单一依赖树 |
| 上帝文件最大体积 | 22,419 行（`src/index.ts`）、15,037 行（`src/db.ts`） | 单模块严格拆分为内聚小文件（推荐 **<= 400 行/文件**） | 按 L1–L7 边界强隔离 + 显式 DI |

---

## 实施顺序建议（仅架构边界参考，不含业务代码）

1. **Phase 0（契约与存储底座）**：建立 Monorepo 共享协议包（`GLOSSARY.md` 类型 + `StreamEvent`）、L7 `DatabaseContext`（v1 精简 Schema + 备份/禁降级）与 L6 `Auth/ACL/Secrets/ApprovalLedger`。
2. **Phase 1（单机核心对话闭环）**：实现 L2 `CapabilityResolver`、L3 `PromptPlan/ContextBudget/Memory`、L4 `RuntimeAdapter`（Pi Coding + Pi Durable 统一接缝）与 L1 Web-first `TurnOrchestrator` + `SessionQueue`。
3. **Phase 2（Durable 长任务与安全可观测）**：接入 L5 `DurableOwnership` + `InputLedger` + `QueueControl` + `Goal` + `Handoff`，以及 L7 元数据白名单有界 OTel 导出。
4. **Phase 3（可选外部扩展插件）**：仅在核心闭环通过完整安全/恢复验收后，按窄接口以独立插件形态按需挂载单个 IM 渠道或外部 MCP 能力，绝不回流污染核心层。
