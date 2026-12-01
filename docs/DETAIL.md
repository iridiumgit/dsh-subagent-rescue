# 子代理自救（dsh-subagent-model-rescue）

## 它解决什么

DSH 的子代理在召唤瞬间把 provider/model 冻结到自己的会话日志里。一旦那个模型后来失效（供应商下线、模型改名、路由被移除），这个子代理就再也不能被复用：恢复会话后第一次请求必然失败。官方界面没有修改入口，而子代理数量有上限，不能靠重新召唤绕过。

本插件只做一件事：**把已经失效的子代理会话改写到可用模型**，并在运行中持续失败时自动切换。

## 综合版新增：复用督促

子代理不会被自动回收，模型也看不到「还有谁可以继续用」，于是每次任务都新建一个。综合版为此加了复用督促：

- **每步提示**：把当前树里可继续的子代理清单（名字、深度、是否有下级）注入运行时上下文，提示模型优先 `send_message`。
- **可选硬拦**：`reusePolicy=deny` 时，只要清单非空就拒绝 `subagent` / `subagent_fork`，除非调用方显式传 `force_new:true`。
- **清单缓存**：默认 60 秒有效；过期后隐藏而不是展示过期数据。刷新点：打开会话、子代理 start/end、定时器。
- 配置：`reuseHint`（开关）、`reusePolicy`（hint/deny）、`reuseMaxListed`（最多列几个）、`reuseCacheSeconds`（缓存时长）。

## 清理、容量与监控

插件管理页/设置页之外，还有一组工具可以直接调：

| 工具 | 作用 |
|---|---|
| `subagent_inventory` | 只读列出 live + 冷存储子代理（名字、id、父、深度、live/cold，可选模型路由） |
| `subagent_close` | 释放一个驻留子代理（`drainChildren`），不删数据，之后仍可恢复 |
| `subagent_archive` / `subagent_unarchive` | 归档/取消归档（归档会停止活动并隐藏，数据保留） |
| `subagent_delete` | **永久删除**会话目录；要求 `confirm:true`，且目标非 root、非运行、无下级 |
| `subagent_capacity` | 读/写官方 `subagent.maxActiveSubagents`（1–256，默认 8） |

设置面板里也能直接改「并发上限」并保存（写的是同一个官方配置）。

## 三种触发

1. **打开主会话时自动修复**：主会话 resume 后，插件在后台扫描它的全部后代子会话，把路由已失效的会话改写到可用模型。
2. **启动时全量修复**：插件启动 8 秒后（可配）跑一次全局扫描。
3. **失败自动切换**：某个子代理的模型请求连续失败 5 次（可配）后，自动切到 fallback 列表中的下一个可用模型。
   - **例外（额度耗尽 / 凭证失效）**：错误文本里出现 `insufficient_balance`、`quota exceeded`、`out of credits` 等字样，或 code 为 `QUOTA` / `ACCOUNT_QUOTA` / `INVALID_CREDENTIAL`，或 HTTP 402 —— 这类失败重试同一个模型永远失败，所以**不计数、不等阈值、也不探测**，第一次出现就立即切走。
   - 主会话同样受此例外保护：**只有**额度/凭证这类 fatal 失败会被换模型，限流、超时、5xx 一律不动主会话（避免网络抖动时偷换用户选的模型）。

## 它怎么写

只追加一条 `model/selection` 事件：

- 会话还活着（正被 agent 持有）：`session.append("model/selection", ...)`；
- 历史（冷）会话：`ctx.sessionPersistence.open(id, "write")` → `read()` → `append()` → `flush()` → `close()`。

后端负责帧结构、压缩、空行与 fsync，插件**不手写 zstd**，也**不改写任何历史 `request/header`**。这两条是硬约束——历史上一旦违反，会话会直接加载不出来。

## Agent 预设自救

会话把预设记录在创建头的 `agentPreset` 字段，并在空白期变更时追加
`agent-preset/selected` 事件。声明该预设的插件被停用或删除后，这个 id
仍留在日志里但注册表无法解析它，会话就再也起不来 —— 主会话与子代理同样致命。

- **判定**：把每个会话的有效预设与 `agentPresets.remoteExportList()` 的名册对照。
  名册里带 `broken` 的行（已声明但激活失败）与「不存在」同等对待。
- **修复**：追加 `agent-preset/selected`，与模型修复共用同一条写通道。
- **范围**：默认含主会话（`presetRepairRoots`）；关闭后只处理子代理。
- **回退预设**：`presetTarget`，留空则只报告不修复。

工具：`subagent_preset_status`（`repair:true` 才写）。
路由：`GET /api/subagent-rescue/preset-status`、`POST /api/subagent-rescue/preset-repair`。

## 设置界面（7 个 Tab）

设置 →「子代理自救」现在是 6 个 Tab，每个功能有独立开关：

| Tab | 独立开关 | 关闭后 |
|---|---|---|
| 概览 | 插件总开关 | 所有自动行为停止；监控只读仍可用 |
| 模型自救 | `rescueEnabled` | 自动修复/失败切换停止；手动工具仍可用 |
| 预设自救 | `presetRescueEnabled` | 不扫描、不修复预设失效 |
| 复用督促 | `reuseEnabled` | 不注入清单、不拦截新建 |
| 清理与容量 | `cleanupEnabled` + `allowClose/allowArchive/allowDelete` | 对应工具拒绝 |
| 监控 | 无（只读） | 始终可用 |
| 高级 | — | 修复范围/白名单/审计等 |

联动：
- `reusePolicy=deny` 依赖 `reuseEnabled`；关闭复用后 deny 保留值但失效。
- `subagent_delete` 需要 `cleanupEnabled` + `allowDelete` + `confirm:true` 三者同时满足。
- `capacityEnabled=false` 时容量只读，读仍然可用。
- `repairRootSessions` 独立生效（默认开），不再依赖 `scope`；关闭后主会话不参与事后修复，子代理不受影响。
- 插件总开关关闭时，所有工具（除 `subagent_inventory`）拒绝。

## 配置

设置页左侧 →「子代理模型自救」（本插件自有的 `settings.section` 分区），可查看当前生效目标、编辑切换列表并保存。也可以让代理调用 `subagent_model_config` 工具读写配置（无参数 = 读当前值）。

插件管理页里该插件的行内配置区**可能为空**：自动表单依赖 DSH 的设置投影，而投影只渲染可生成 volatile form 的 entry；本插件改用自有设置分区，不再依赖它。

DSH 的设置页只渲染 **`.volatile()` 标记的配置字段**（`dsh-settings/lib/index.js` 的 `volatileForm()`；没有 volatile 字段的 entry 会被 `settings.describe()` 整体跳过，表现为「插件已装但设置里看不到」）。本插件因此把整个 `Config` 声明为 volatile，并在每次判定/扫描/修复时通过 getter 读取最新值，所以在设置页保存后立即生效，不需要重启插件。

| 字段 | 默认 | 含义 |
|---|---|---|
| 启用 | 开 | 总开关 |
| 切换列表 | 空 | 有序 fallback。生效时取第一个「可用且与当前不同」的条目 |
| 空列表策略 | 跟随主会话 | 列表为空时，用主会话当前可用的模型作为目标；`diagnose-only` 则只报告 |
| 失败自动切换 | 开 | 开关 |
| 失败阈值 | 5 | 连续失败多少次后切换（额度耗尽/凭证失效不受此限制，立即切换） |
| 失败窗口 | 30 分钟 | 计数窗口；成功即清零 |
| 打开会话自动修复 | 开 | 主会话 resume 时扫描后代 |
| 启动时修复 | 开 | 启动后全量扫描一次 |
| 启动延迟 | 8 秒 | 等 provider 目录就绪 |
| 作用范围 | 仅子代理 | 也可选「所有会话」 |
| 修复无选择子代理 | 开 | 继承父路由且父路由失效时，给子会话写显式选择 |
| 修复白名单 | 关 | 可选：同时替换 `subagent/model-selection-policy` 中失效的允许项 |
| 单次上限 | 50 | 一次扫描最多改写多少个会话 |
| 演练模式 | 关 | 只报告不写盘 |
| 审计日志 | 开 | JSONL，默认 `~/.dsh/logs/subagent-model-rescue/audit.jsonl` |

## 工具

- `subagent_model_status`：只读列出子会话、当前路由、可用性与判定原因。
- `subagent_model_repair`：执行修复；默认 `dryRun: true`，可指定 `sessionIds` 与 `target` 手动切换。

## 边界

- 不新建子代理。
- 主会话自身模型默认参与事后修复（`repairRootSessions` 默认开）；不想改主会话时把该开关关掉。子代理始终参与。
- 不删任何事件；回滚方式是再追加一条旧路由的 `model/selection`。
- 能力探测超时一律视为「未知」，不触发改写。
- 当前 step 内的重试沿用已捕获的模型（官方语义）；切换在**下一次 step/turn** 生效，DSH 会自动插入「model changed」提示。

## 首次运行会发生什么

安装并启用后，第一次启动扫描（默认延迟 8 秒）会立刻按当前配置修复历史子会话。默认 `fallbackChain` 为空，因此目标是**主会话当前选中的模型**（`follow-root`）。2026-11-22 的实机首次运行修复了 50 个历史子会话，全部为 `mode=persisted`，帧级复验 50/50 通过：

- 42 个 `aifurryvg/deepseek-v4.1-flash-1017`（无效的 `-1017` 后缀）
- 6 个 `model-router/deepseek-v4.1-flash`（该 provider 在当时被禁用）
- 1 个 `llmhub/kimi-k3`
- 1 个 `deepinfra/deepseek-ai/DeepSeek-V4-Flash-0731`

单次扫描按 `maxRepairsPerRun` 分批（默认每批 50），同一次扫描内会连续处理后续批次，总上限为 `maxRepairsPerRun × 10`。审计日志逐条记录 `from → to`、原因、通道与 seq。

**注意**：只要某个 provider 当时未注册（例如你临时禁用 `model-router`），它的历史子会话就会被判为失效并改写到目标模型。重新启用那个 provider 后，这些会话不会自动切回；需要时用 `subagent_model_repair { sessionIds, target }` 手动切回。

## 安装

```bash
# 在 DSH 里用 plugin_manager install_bundle 安装本目录，然后重启 dsh web
```

本机是 **link 安装**（profile 的 `package.json` 里是 `link:/Volumes/Sync/Task/dsh-subagent-model-rescue`）。link 安装时 Node 从插件的真实路径解析裸模块，因此必须在插件目录里为 `@deepseek-ai/schemastery` 建 symlink（`dsh-seedream` 用同一做法）：

```bash
mkdir -p node_modules/@deepseek-ai
ln -sfn /Users/iridium/.dsh/profiles/web/node_modules/@deepseek-ai/schemastery \
        node_modules/@deepseek-ai/schemastery
```

Host 插件的代码改动需要重启 `dsh web`；`pnpm` 的 HMR 不监听这个 link 目录。重启后第一次启动扫描会继续处理上一轮 `maxRepairsPerRun` 之外的候选。

卸载或禁用后，所有自动行为立即停止；已追加的事件保留。