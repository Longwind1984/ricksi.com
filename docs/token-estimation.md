# Token 累计用量：估算口径 v7

> 写给三个月后没有上下文的 Rick。站点工作台「累计 tokens」数字的全部来源、公式、多端去重与本地负载策略都在这里。
> 实现：`scripts/collect-usage.mjs` + `scripts/lib/token-monitor.mjs`（主通道）+ `scripts/lib/bailian-usage.mjs`（百炼/API 账本）+ `scripts/lib/fleet-usage.mjs`（多端增量）+ `scripts/lib/codex-logs.mjs` / `scripts/lib/antigravity-logs.mjs` / `scripts/lib/agent-usage.mjs`（降级直扫）。

## 一句话版本

**累计 = 全设备全 harness 合计**：Air 本机（Antigravity / Codex / Claude Code / Kimi / Hermes / ZCode / OpenClaw / 其他 Agent）+ **多端节点（Win11 / Win11-WSL / MBP）** + **阿里云百炼 API 与本地追加账本** + claude.ai 网页端冻结粗估。真实日数据一旦入库永不回退；Air 端优先复用已运行的 `Token Monitor.app` 日级聚合缓存（288 KB，`<1ms` 读取），避免每晚重复全盘扫描数十 GB 原始日志。

> v6→v7（2026-12-20）：① 接入主力工具 **Antigravity**（~10.3B）、**阿里云百炼 API**（80Life 标注库 + `~/.local/share/llm-usage/api-ledger.jsonl`）与 **Win11 / MBP 多端节点**；② 修复 Codex 7–8 月 fork 同毫秒拷贝父 `turn_context` 造成的 20x 虚高（v6 Codex 36.1B → v7 重算校准至 10.8B，v6 旧累计 42.7B 留档于 `method.v6_archive`），并补齐 `.jsonl.zst` 解压与新版 `item_completed` 热力图消息解析；③ Air 端主通道改为直读本机 `Token Monitor` 缓存（过期 >36h 自动降级游标直扫），单次本地采集降至 `<0.1s`；④ 14 日趋势图改为按 `usage.today_key`（北京时间）锚定，根治 UTC 构建机白天重建时「今天」掉 0。

迁移校准快照（2026-07-21，口径 v5 首跑）：累计约 14B，其中 Codex rollout 实测约 152M；该值会随当天正在进行的 Codex 任务继续增长，以 `data/usage.json` 为准。

> v4→v5（2026-07-21）：从 Claude Code 迁移到 Codex。新增 Codex rollout 实测源；网页端确认不再使用，因此 claude.ai 粗估截至迁移日冻结，不再随日期自动增加。Claude Code 历史仍保留，不把历史归到 Codex。

> v3→v4（2026-07-17）：并入 **Kimi 订阅**。Kimi 订阅被三个 harness 同时消耗——Kimi Code CLI、OpenClaw（跑 k2p6）、Hermes（调 api.kimi.com 的 k3，此前已计入 Hermes 但模型家族被归进「其他」）。v4 新增前两个源、并让 `modelFamily` 认识 Kimi（三者一并正名）。**Kimi 订阅总消耗**看模型条的 Kimi 家族（跨 harness 加总），**各工具消耗**看分源注脚。
>
> v2→v3（2026-07-11）：v2 只统计 Claude Code 一个 harness；v3 把用量按 **harness 分源汇总**，主数改为全 harness 合计，模型分布条纳入 GLM/DeepSeek。

## A 段 · Claude Code 实测（硬数据）

- **来源**：`~/.claude/projects/**/*.jsonl` 本地会话日志，按 `message.id + requestId` 去重。
- **窗口**：日志保留期约两周起（首跑时为 2026-05-27 起）；每次 `npm run sync` 把当期真实日固化进 `data/usage.json` 的 `series`，仓库即存档——日志被清理也不丢。
- **口径**：input + output + cache_creation + cache_read **全口径**。缓存读写占大头（重度 agent 工作流的常态，典型日 cache read 占 85-95%），所以页面同时展示「模型输出」和「缓存读占比」两个注脚，防止全口径大数被误读。

## B 段 · Claude Code 起用期估算（2026-05-01 ~ 实测窗口前一天）

- **依据**：用户口述 Claude Code 重度使用始于 2026 年 5 月（更早没有使用，不回填）。
- **公式**：当日估算 = 实测窗口日中位 token ×（当日活跃度 ÷ 实测窗口日中位活跃度），封顶 1.2× 中位日。
  - 活跃度 = git 提交 ×30 + 笔记新增 ×10 + AI 会话消息 ×1（与热力图同源，`data/activity.json`）。
  - 取中位数而非均值：实测窗口里有 809M 的极端日（批量生成知识库），均值会被拉爆。
- **标记**：这些日子在 `series` 里带 `estimated: true`，趋势图上画虚线/空心。

## C 段 · claude.ai 网页端冻结粗估（无日志，纯参数模型）

网页端没有任何本地日志，只能参数化估算，**不进日序列**，单独一个聚合数字：

| 参数 | 当前取值 | 依据 |
|---|---|---|
| 起点 | 2025-07-01 | 用户口述「2025 下半年开始重度使用」 |
| 爬坡期（2025H2）日均对话 | 8 次 | 可调假设 |
| 爬坡期单对话均量 | 15K tokens | 可调假设（多轮对话含上下文重发） |
| 常态期（2026-01-01 ~ 2026-07-21）日均对话 | 15 次 | 用户口述「中档：日十几次对话」；迁移后冻结 |
| 常态期单对话均量 | 22K tokens | 可调假设 |
| 长文共创 | 每周 2 次 × 500K | 锚点：8 本 AI 共创 ePub、深度研究是间歇性日常 |

**公式**：Σ各期（天数 × 日均对话 × 单对话均量）+ 常态期（周数 × 每周长文次数 × 单次量）。
迁移日冻结结果约 118M。`EST.web.phases` 的末段明确写死 `to: '2026-07-21'`；以后重跑同步也不会继续增长。

**不确定区间**：单对话均量是最大的不确定源（5K~50K 都说得通），整段 C 的合理区间约 40M ~ 250M。它对累计值的影响 <10%，结论：**网页端是叙事意义大于数量意义的一段**——它解释「我从什么时候开始活在 Claude 里」，不显著改变总量。

## D 段 · 其他 harness 分源实测与覆盖监测

Claude Code 之外，各 Agent harness 都按自己的本地用量记录直读（缺源静默跳过，CI 用已提交的历史分源数据）：

| 源 | 位置 | 形态 | 时间单位 | 全口径 total | 内容 |
|---|---|---|---|---|---|
| **Codex** | `~/.codex/sessions/**/*.jsonl` | rollout JSONL `event_msg/token_count` | ISO | 相邻累计 `total_tokens` 的增量 | Codex Desktop / CLI；模型来自 `turn_context` |
| **ZCode** | `~/.zcode/cli/db/db.sqlite` | sqlite `model_usage` | 毫秒 | `computed_total_tokens`（provider 权威） | 全是 z.ai GLM-5.2（coding-plan + start-plan） |
| **Hermes** | `~/.hermes/state.db` | sqlite `sessions` | 秒 | in+out+cache_write+cache_read+reasoning | 跨网关（feishu/weixin/desktop/cron），GLM / Claude / DeepSeek / **Kimi(k3)** 混合 |
| **Kimi Code** | `~/.kimi-code/sessions/**/agents/*/wire.jsonl` | JSONL `usage.record` | 毫秒 | inputOther+output+inputCacheRead+inputCacheCreation | Kimi 订阅（`kimi-code/k3`、`kimi-code/kimi-for-coding`） |
| **OpenClaw** | `~/.kimi_openclaw/agents/main/sessions/*.jsonl` | JSONL `message.usage` | ISO | input+output+cacheRead+cacheWrite | 跑 Kimi 模型（`k2p6`） |
| **Trae** | `~/Library/Application Support/Trae/logs/**/renderer.log` | 明文 `token_usage` 事件 | ISO | **不可计量，不进累计** | 事件不含 token 数值；只记录覆盖范围与事件数 |
| **Trae Work CN** | `~/Library/Application Support/TRAE SOLO CN/logs/**/ai-agent_*_stdout.log` | 明文 `token_usage` 事件 | ISO | **不可计量，不进累计** | 站点沿用用户称谓；本机产品/目录名为 TRAE SOLO CN |

**Trae 计量边界（关键）**：两个客户端都能在明文日志中确认 `token_usage` 事件发生，但事件没有 input / output / cache / total 数值。TRAE SOLO CN 的聊天主库是加密页格式，不能按 SQLite 读取。采集器因此只输出 `measurable:false`、事件覆盖范围和“不可计量”，不把事件数换算成 token，也不显示成 0。

**方舟 Coding Plan 的账户边界**：`arkcli usage plan` 只返回会话、周、月额度占比，不返回绝对 token；`usage stats` 排除 Coding Plan 套餐抵扣行；当前账号的拆分账单能力未开通。三者都无法把同一 Plan 在 Trae、Hermes、Codex 之间做绝对 token 归因。客户端有可验证 usage 时仍按客户端日志计量；没有数值的 Trae 只做覆盖监测。
**Codex 计量语义（关键）**：`token_count.total_token_usage` 是累计快照，不能逐条直接相加；采集器取相邻快照增量，计数器回退时视为新累计段。`cached_input_tokens` 是 `input_tokens` 的子集，`reasoning_output_tokens` 是输出诊断子集，二者只用于缓存/推理注脚，**不再加进 `total_tokens`**。普通 rollout 从零计算；fork / subagent rollout 会在首个自身 `turn_context` 前回放父任务历史，这段累计值只用于建立继承基线，不计入子 rollout。首个自身 `turn_context` 后的增量才归该子 rollout，避免父历史重复计数。

**另外两处去重（关键，都踩过）**：
1. **Hermes ↔ Claude Code**：Hermes 的 `custom:claude-sub` 走 `claude-proxy`（localhost:8085），本质是本地跑 `claude -p`——那些会话**已写进 Claude JSONL、计入 A 段**。故 Hermes 侧按 `billing_base_url LIKE '%localhost%'` 排除（`config.mjs → agentUsage.hermesExcludeUrlLike`）。
2. **Kimi Code 自身**：同一次调用被记两遍——`usage.record`（带 model）与 `context.append_loop_event/step.end`（带 messageId），**数值完全相同**（2026-07-17 实测两边均为 10,566,716）。**只读 `usage.record`**，两个都读直接翻倍。

**无交叉的**：ZCode 只写自己 sqlite；Hermes 调 `api.kimi.com` 的 k3 是**远程直连**、不经本机 Kimi CLI，故归 Hermes，与 Kimi Code 不重复。

**Kimi 订阅的两种看法**：订阅总消耗 = 模型条的 **Kimi 家族**（Kimi Code + OpenClaw + Hermes 的 k3 跨 harness 加总，2026-07-17 为 17.8M）；各工具消耗 = 分源注脚。注意 Kimi 占全量仅 0.16%，模型条会四舍五入成 0% 而不显示——这是预期，不是 bug（与 DeepSeek 同理）。

**CodexBar 为什么没用上**：CodexBar（菜单栏应用）能显示 Kimi 的**订阅额度百分比**，但它的 `widget-snapshot.json` 里 Kimi 的 `tokenUsage` 与 `dailyUsage` 都是空的——它的 Claude token 是自己解析 `~/.claude` JSONL 得来，没给 Kimi 写解析器。**百分比换算不出 token**，故直读 Kimi 本地日志（更准且不依赖别人 App 的版本）。若future 想要「额度还剩多少」，那是另一个功能。

**持久化**：与 A 段一样「真实日永不回退」——分源日序列存进 `usage.json → sources.{codex,zcode,hermes,...}.series`，本机日志或 DB 被清也不丢。

**口径一致性**：三源都用「全口径含缓存读写」。Hermes/ZCode 同样 cache read 占大头（典型日 90%+），与 Claude Code 一致；页面的「今日缓存读 %」「模型输出」两个注脚是三源合并后的诚实分解。

## v1 口径为什么失真（2026-06-12 废止，数字留档）

v1 累计 2.0B（留档于 `usage.json → method.v1_cumulative`），错误有三：

1. **把不该算的算了**：用「git 提交 + 笔记」活跃度把估算回填到 2023-03——那三年根本没用 Claude Code，是普通开发/写作活动被换算成了 AI 用量（约 0.6B 噪声）。
2. **该算的漏了**：claude.ai 网页端一个字没算。
3. **比例失真**：v1 的 ratio 用均值，被实测窗口的 809M 极端日污染。

v1 和 v2 的累计值碰巧接近（都是 ~2.0B），属于两个方向的错误互相抵消——这正是要写方法档案的原因：数字相同，可辩护性完全不同。

## E 段 · v7 架构：Token Monitor 复用、百炼 API 与多端增量

### 1. 主通道复用 + 降级护栏（零重复全盘扫描）

- **主通道**：读取 `~/Library/Application Support/Token Monitor/daily-history-calendars.json`（仅 ~290 KB，解析 <1 ms），一次性覆盖 Air 本机的 Antigravity、Codex（含 `.jsonl.zst` 与 fork 去重）、Kimi（含 Kimi Desktop）、Hermes、ZCode、WorkBuddy 等客户端，同时提供每日 `messages` 计数喂给热力图。
- **去重与底仓**：
  - `claude_code`：Token Monitor 安装于 2026-11-17，5–8 月本地日志已清理；因此以 `usage.json` 既有 `series`（5.5B）作底仓单调合并（只增不覆盖历史大值）。
  - `hermes`：过滤 `claude-*` 模型（旧代理期已进 Claude Code，避免重复）。
- **降级护栏**：若缓存缺失或 `mtime` 超过 36 小时，自动降级为游标直扫（`codex-logs.mjs` 支持 `.jsonl.zst` 与 fork 2s 拷贝突发窗口去重 + `antigravity-logs.mjs` 一层直拼 `transcript.jsonl`，均按近 72h `mtime` 过滤控负载）。

### 2. 多端节点（Win11 / Win11-WSL / MBP）

- 优先读取本机 `Token Monitor` 的 `hub-devices.sqlite` 中除 Air 外的远端设备记录（设备接入 Hub 后零 SSH）。
- 未接入 Hub 的节点通过 `~/.local/bin/fleet` 非阻塞探测：单节点硬超时 8–10s，仅在 Win11 在线且未触发 Gaming Guard 时拉取，且仅在 `vmmemWSL` 运行时才探测 `win11-wsl`；远端均采用 `(path, mtime, size)` 游标缓存，二次同步只读变更文件、回传 `<5 KB` JSON。节点离线时静默跳过并沿用 `usage.json` 历史存档。
- 对外 `usage.json` 严禁写入 IP、主机名、用户名或本机路径；仅以 `remote_win11` / `remote_mbp` / `remote_hub` 分列。

### 3. 阿里云百炼（DashScope）与本地 API 追加账本

- 百炼 `sk-...` API Key 无汇总用量查询接口，因此汇总两类本地确定性来源：
  1. `80Life` MediaBrain SQLite（`annotations` 表，只取 `source='qwen'`，排除经本机 `agy` CLI 补标的 `source='gemini'` 防与 Antigravity 重复；OpenAI/DashScope 风格的 `prompt_tokens` 已包含 `cached_tokens`，全口径 `total = prompt_tokens + completion_tokens`）。
  2. 统一本地追加账本 `~/.local/share/llm-usage/api-ledger.jsonl`：每行一条 JSON（如 `{"id":"...","ts":"2026-12-20T14:00:00Z","provider":"bailian","model":"qwen4-35b-a3b","prompt_tokens":4000,"cached_tokens":2800,"completion_tokens":300}`），供后续百炼 / DeepSeek / 方舟 / Win11 本地 Qwen 批处理脚本统一记账。

## 页面展示约定

- 「累计」展示合成值，旁注 Antigravity、Codex、Claude Code、多端节点、百炼 API 等分列。
- 估算/粗估永远带标注；数据缺失回退样例值时渲染「样例数据」徽章。
- 口径升级时旧值不删除：`method.v1_cumulative` 与 `method.v6_archive` 永久保留，页面标当前口径 v7。

## 面试官追问的标准答案（自用备忘）

- *「累计怎么来的？」*——各 harness 分列如上；Claude 与 Codex 都来自本地日志硬数据，可现场打开 `usage.json` 对账。
- *「缓存读也算？」*——全口径反映的是调用规模和成本结构；单看产出，页面同时给了「模型输出」注脚。我清楚这两个数差两个数量级，所以两个都展示。
- *「用得多证明什么？」*——证明不了「用得好」。所以站点同时给了：审计如何抓我假完成（MuseumCollect）、估算如何标注（本档案）、模型分层占比。用量是上下文，判断要看那些。
