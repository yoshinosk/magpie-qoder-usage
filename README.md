# Qoder Usage for Magpie

[简体中文](README.md) | [English](README.en.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18-339933.svg)](https://nodejs.org/)
[![GitHub](https://img.shields.io/badge/GitHub-magpie--qoder--usage-181717.svg)](https://github.com/yoshinosk/magpie-qoder-usage)

本插件是 Magpie 的 Qoder 用量插件：把 Qoder 的 Credits 花销与 token 用量折算成 Magpie 的用量记录，并提供用量查询、token 估算与系数标定三组工具，用来核对 Qoder 的实际消耗与花销构成。

- **复用现有 Qoder 登录**：不重复登录、不手填 Cookie；
- **自动导入本地用量**：网关钩子定时读取 `~/.qoder/projects`、`~/.qoder-cn/projects` 的逐请求记录，写进 Magpie 的 `usage.jsonl`；
- **按真实会话合计**：记录不带 `source: "reported"`，与网关调用一起出现在「用量 → 概况 / 请求 / 会话」，按 Qoder 的 session id 分组；
- **带 token 推断工具**：prompt 优先取自本地 `context_usage_ratio`，接口数据才由实付 credits 反推；支持模型倍率与限时调价；
- **纯本地、可选联网**：不配 Cookie 也能工作，数据不上传任何第三方服务。

> 非官方社区插件，与 Qoder、Magpie 官方无隶属关系。Qoder 的接口和本地数据格式可能随时变化，遇到问题请提 Issue。

**目录**：[工作原理](#工作原理) · [前置条件](#前置条件) · [安装](#安装) · [快速开始](#快速开始) · [MCP 工具](#mcp-工具) · [命令行](#命令行) · [插件选项](#插件选项) · [Token 与 credits 换算](#token-与-credits-换算) · [数据、去重与迁移](#数据去重与迁移) · [常见问题](#常见问题) · [隐私与安全](#隐私与安全) · [开发与贡献](#开发与贡献)

## 工作原理

```text
Qoder CLI / IDE
      │  写入逐请求记录（credits、上下文占比、模型、sessionId）
      ▼
~/.qoder/projects/**/*.jsonl
~/.qoder-cn/projects/**/*.jsonl
      │  本插件的网关钩子定期扫描（默认每 5 分钟）
      ▼
<Magpie 配置目录>/usage.jsonl        ← Magpie 自己的用量账本
      │
      ▼
用量 → 概况 / 请求 / 会话
```

插件**不注册 provider、不做登录、不加页面**。它只做两件事：

1. 读取 Magpie 的 `plugin-auth.json`，复用现有 Qoder 插件保存的登录去查 credits 历史或额度；
2. 把 Qoder 本地的逐请求用量追加到 Magpie 的 `usage.jsonl`。

> 「用量 → 上下文」读的是经过 Magpie 网关的请求正文。Qoder 客户端直连 Qoder 的调用没有经过网关，因此只能在概况 / 请求 / 会话中合计 token，无法还原上下文构成。若要让 Qoder 调用进入「上下文」，需要让它走 Magpie 的 Qoder provider。

## 前置条件

| 依赖 | 说明 |
|---|---|
| Magpie | 宿主程序，提供插件系统与用量页 |
| `@magpie-community/opencode-qoder-auth` | 负责 Qoder 登录、模型与额度卡；本插件复用它的登录 |
| Node.js ≥ 18 | 仅在直接运行 CLI 脚本时需要 |

如果只在本插件内部使用，Magpie 自带运行时即可，无需单独安装 Node。

## 安装

### 1. 安装并登录 Qoder 插件

```bash
magpie plugin add @magpie-community/opencode-qoder-auth
```

然后在 Magpie 的「供应商」里登录 Qoder（浏览器或 PAT，由该插件决定）。

如果已经用本地文件夹安装并登录过，可跳过此步——本插件读取的是同一个 `plugin-auth.json`。

### 2. 安装本插件

直接从 GitHub 安装：

```bash
magpie plugin add https://github.com/yoshinosk/magpie-qoder-usage.git
```

或克隆后从文件夹安装（适合跟进源码改动）：

```bash
git clone https://github.com/yoshinosk/magpie-qoder-usage.git
cd magpie-qoder-usage
magpie plugin add .
```

安装后检查：

```bash
magpie plugin
```

## 快速开始

1. 启动 Magpie，等待约 5 秒（首次导入在启动后 4 秒触发）；
2. 打开「用量 → 概况」，应能看到 Qoder 的请求与 token；
3. 在 agent 中调用工具查看详细结果：

```text
调用 magpie-qoder-usage_usage，查看最近 7 天的 Qoder 用量和 token 推断。
```

也可以在本地直接验证数据是否可读：

```bash
node refresh.mjs --days 7 --config-dir <Magpie 配置目录>
```

## MCP 工具

Magpie 会把工具挂到自己的 MCP 服务器 `/mcp/magpie/tools`，实际名字是 `<插件短名>_<工具>`：

| 工具 | 作用 |
|---|---|
| `magpie-qoder-usage_usage` | 拉取 Qoder 用量（或读取离线 JSON），推断 prompt / 输出 token，并把逐请求记录写进 `usage.jsonl` |
| `magpie-qoder-usage_estimate` | 给定 credits、h、输出 token，估算 prompt / 输出 token；给 `model` 时自动套当时倍率 |
| `magpie-qoder-usage_calibrate` | 用 3 组以上 SSE 探针重新标定 A/B/C；探针用的是其他模型时给 `model` 会自动折算回 Flash 基准 |

三个工具都支持 `format: markdown | json`（默认 `markdown`）。

### `magpie-qoder-usage_usage`

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `days` | number | 插件选项（30） | 统计最近多少天；`inputFile` 也按这个窗口过滤 |
| `basis` | `original` \| `credits` | `credits` | 积分口径；token 推断固定按实付 credits，`original` 只影响原价列（内部会按折扣比折算） |
| `includeLocal` | boolean | `true` | 是否扫描本地 Qoder 会话校准 h |
| `inputFile` | string | 无 | 离线模式：读取已保存的接口 JSON |
| `report` | boolean | `true` | 是否把本次结果写入 Magpie 的 `usage.jsonl` |
| `modelFactors` | object | 无 | 覆盖模型倍数（相对 Qwen3.8-Flash），如 `{"Qwen4-Max-Preview":4}` |

### `magpie-qoder-usage_estimate`

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `credits` | number | 必填 | credits 数量 |
| `hitRate` | number | `0.98` | 缓存命中率 h |
| `outputTokens` | number | `0` | 输出 token 总量 |
| `model` | string | 无 | 模型名，如 `Qwen4-Max-Preview`；给定时按当时倍率折算 |
| `at` | ISO / 毫秒 | 现在 | 请求时间，用于取限时折扣期间的倍率 |
| `modelFactor` | number | 无 | 直接指定相对 Flash 的倍数，优先于 `model` |
| `factor` | number | 无 | `modelFactor` 的别名 |

### `magpie-qoder-usage_calibrate`

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `probes` | array | 必填 | 探针数组：`{case?, prompt, cached?, completion, credits}` |
| `model` | string | `Qwen3.8-Flash` | 探针使用的模型；会按倍率折算回 Flash 基准 |
| `at` | ISO / 毫秒 | 现在 | 探针请求时间，用于取当时的限时倍率 |

### 在 agent 里使用

```text
调用 magpie-qoder-usage_usage，format=json，includeLocal=false，给我结构化结果。
```

```text
调用 magpie-qoder-usage_estimate，credits=1000，hitRate=0.9843，outputTokens=3750000。
```

```text
调用 magpie-qoder-usage_estimate，credits=1000，model=Qwen4-Max-Preview，at=2026-11-13T12:00:00+08:00。
```

```text
调用 magpie-qoder-usage_calibrate，用这 4 组探针重新标定：...
```

> 在 agent 里调用工具会让结果进入该 agent 的上下文，下一轮请求的 prompt token 会略有增加。若只想导入数据，请用下面的 CLI。

## 命令行

`refresh.mjs` 调用与 `magpie-qoder-usage_usage` 相同的逻辑，把记录写进 `usage.jsonl`；因为不经过任何模型，所以不会增加 Magpie 的请求 / 会话 / token 用量。

```bash
# 使用 Magpie 中已登录的 Qoder 账号
node refresh.mjs --days 30 --config-dir ~/.config/magpie

# 显式指定网页 Cookie（详细历史回退）
node refresh.mjs --days 7 --cookie-file ./cookie.txt

# 离线文件，不需要登录
node refresh.mjs --input ./data.json

# 离线文件 + 不扫描本地会话
node refresh.mjs --input ./data.json --no-local

# 查看全部参数
node refresh.mjs --help
```

| 参数 | 说明 |
|---|---|
| `--days <N>` | 最近 N 天，默认 30 |
| `--input <file>` | 离线读取接口 JSON（不需要登录 / Cookie） |
| `--cookie-file <p>` | 可选的网页 Cookie（详细历史回退） |
| `--config-dir <p>` | Magpie 配置目录：读取 `plugin-auth.json`，写入 `usage.jsonl` |
| `--log <file>` | 直接指定 `usage.jsonl` 路径 |
| `--no-local` | 不扫描 `~/.qoder` / `~/.qoder-cn` |
| `--json` | 输出完整 JSON |

### 找到 Magpie 配置目录

`--config-dir` 指向 `plugin-auth.json` 和 `usage.jsonl` 所在的目录：

| 平台 / 安装方式 | 常见位置 |
|---|---|
| Windows 便携版 | exe 旁边的 `data` 文件夹 |
| Windows | `%APPDATA%\magpie` 或 `%LOCALAPPDATA%\magpie` |
| macOS / Linux | `~/.config/magpie` 或 `$XDG_CONFIG_HOME/magpie` |

也可以用环境变量 `MAGPIE_CONFIG_DIR` 指定。插件在 Magpie 内部运行时会自动使用 `input.directory`，无需手动配置。

## 插件选项

通过 Magpie 的插件选项设置：

```bash
magpie plugin options magpie-qoder-usage '{"autoImport": true, "intervalMinutes": 5}'
```

| 选项 | 默认 | 说明 |
|---|---|---|
| `cookieFile` | 无 | **可选**：详细 token 推断的回退网页 Cookie；额度查询不需要 |
| `cookie` | 无 | 可选：直接传 Cookie 串（不推荐，容易进日志） |
| `base` | `https://qoder.com` | 接口域名 |
| `days` | `30` | 默认统计天数 |
| `pageSize` | `200` | 分页大小 |
| `maxPages` | `50` | 最多翻页数 |
| `basis` | `credits` | `credits`（实付）或 `original`（原价） |
| `localDir` | 自动 | 只读一个本地目录；默认同时读 `~/.qoder/projects` 与 `~/.qoder-cn/projects` |
| `localDirs` | `[]` | 多个目录，见下方示例 |
| `noLocal` | `false` | 设为 `true` 时不扫本地 |
| `defaultHitRate` | `0.98` | 没有本地数据时的 h |
| `outputPerMessage` | `[150, 1300]` | 单条输出 token 经验区间 |
| `modelFactors` | `{}` | 手动覆盖模型倍率（相对 Flash），如 `{"Qwen4-Max-Preview":4}` |
| `reportToUsage` | `true` | 是否把 Qoder 用量写进 `usage.jsonl` |
| `autoImport` | `true` | 网关钩子是否定时自动导入 |
| `intervalMinutes` | `5` | 自动导入间隔（分钟） |
| `usageLog` | 自动 | 直接指定 `usage.jsonl` 路径（默认 `<配置目录>/usage.jsonl`） |

`localDirs` 示例：

```json
[
  "D:/qoder/projects",
  { "dir": "D:/qoder-cn/projects", "agent": "qoder-cn", "provider": "qoder-cn" }
]
```

> 现有 Qoder 插件登录后不需要 `cookieFile`。只有详细历史读不了、又必须做 token 推断时才需要它，或者改用 `inputFile`。

## Token 与 credits 换算

### 标定公式

默认系数来自对 Qwen3.8-Flash 的 SSE 探针标定结果，在“completion 已含 reasoning”口径下的精确解：

```text
A = 1/175000   = 5.7143e-6 credits/token   未命中输入（Qwen3.8-Flash 0.1×）
B = 1/1400000  = 7.1429e-7 credits/token   缓存命中输入（= A/8）
C = 27/1400000 = 1.9286e-5 credits/token   输出（= A×3.375）
```

推断公式（`factor` 为该模型相对 Flash 的倍数，Flash 自身为 1）：

```text
credits = factor × [A·(prompt − cached) + B·cached + C·completion]

prompt = (credits / factor − C×out) / [A(1−h) + B·h]
```

- `completion_tokens` 已包含 `reasoning_tokens`，回归时只使用 completion，不能再加 reasoning；
- **prompt 优先用本地 `context_usage_ratio × 1M` 直接取**；只有接口数据、本地没有对应请求时才从实付 credits 反推；
- `credits` 是折扣后实付，`original_credits` 是折扣前原价。用 `original_credits` 反推时，`factor` 必须同步乘 `original_credits / credits`，否则促销行会被放大（例如 Qwen4 的 5 倍折扣）；
- 输出 token 无法由 credits 唯一反解；本地有 prompt 时，用「credits − 输入成本」的残差按该模型单价反解，没有可靠单价时置 0；
- `h` 由本地小输出样本的实测输入单价反解；没有本地数据时使用 `0.98`；
- 没有官方倍率、也没有实测样本的模型标记为「未标定」，输出不计入 token 合计，不再按 Flash 处理。

### billable 与费用

Qoder 官方定义：`billable` 表示该请求是否计入用户的 Credits 用量；`credits` 是折扣后值，`original_credits` 是折扣前值。

- `billable: true` 的请求才计入「实付积分 / 实付金额」；
- `billable: false` 通常是计划内 / 免费模型，`credits` 只作参考，单独列为「计划内积分」，不写入账本 `cost`；
- token 统计仍包含这些请求（它们确实消耗了模型资源），只是不产生费用。

### 官方参考系数

Qoder 的「Credits 用量参考系数」以 1× 为基准，而本项目的标定基准 Qwen3.8-Flash 是 `0.1×`，所以：

```text
某模型相对 Flash 的倍数 factor = 该模型倍率 ÷ 0.1
Flash 等效 credits = credits ÷ factor
```

插件内置官方倍率表，并**按每条请求的时间**取当时的倍率，因此限时折扣 / 调价能被正确还原：

| 模型 | 倍率 | 说明 |
|---|---:|---|
| Qwen4-Max-Preview（原 QoDuck） | `0.5×` → `0.1×` → `0.4×` | 11-11 上架限时 2 折 `0.1×`；11-16 10:00 起调回 `0.4×` |
| Qwen4-Max | `0.5×` → `0.1×` → `0.4×` | 同上 |
| Qwen3.8-Max / DeepSeek-V4-Pro / Auto | `0.5×` | |
| Qwen3.8-Flash / DeepSeek-Flash / GLM-5.3-Flash 等 | `0.1×` | 标定基准 |
| GLM-5.3 / Kimi-K2.8-Preview | `0.8×` | |
| Kimi-K3.1-Pro | `1.0×` | |
| Step-5-Preview | `0.3×` | |

> 想覆盖内置倍率，用 `modelFactors`，值是**相对 Flash 的倍数**，例如 `{"Qwen4-Max-Preview":4}` 等于 `0.4×`。

### ⚠️ 官方倍率 ≠ 逐 token 的实际单价

Qoder 文档明确说明：参考系数「用于比较同类型任务下不同模型的 Credits 用量，**不代表每条消息固定扣除的 Credits**」。

用本地约 2.3 万条真实会话实测（只取输出很小的请求，此时 credits 基本全是输入成本）：

| 模型 | 官方倍率 | 实测相对 Flash | 差多少 |
|---|---:|---:|---|
| Qwen4-Max-Preview | `0.1×` | `0.56×` | 名义 `1×`，实际贵 56% |
| Qwen4-Max-Preview | `0.4×` | `1.15×` | 名义 `4×`，实际只贵 15% |
| DeepSeek-Flash | `0.1×` | `0.72×` | 实际便宜 28% |
| Qwen3.8-Max | `0.5×` | `13.0×` | 名义 `5×`，实际贵 13 倍 |

因此插件采用**双轨**策略：

1. **有本地会话数据时（默认）**：按 `模型 + 当时倍率` 分组，用「小输出请求」的中位单价实测每个模型相对 Flash 的真实倍数，再做折算。实测窗口内整体偏差 **0.0%**，而纯用官方倍率会偏差 **+126%**；
2. **没有本地数据时**：退回官方倍率表兜底，并在输出里标注「仅供参考」。

影响范围：

- 「按模型」表多一列「倍率」，跨调价时显示 `0.1× → 0.4×`；
- 每行 prompt token 按各自倍数折算，不再所有模型都套 Flash 系数；
- 反解 `h` 时使用 **Flash 等效 credits**；有实测单价时直接由单价反解；
- `magpie-qoder-usage_estimate` 支持直接给 `model` 和可选的 `at`，自动使用当时的倍率。

## 数据、去重与迁移

### 写入的记录

插件直接追加到 Magpie 自己的用量账本：

```text
<Magpie 配置目录>/usage.jsonl
```

记录不带 `source`，所以按 Magpie 的规则算一条本地调用：

| 字段 | 值 |
|---|---|
| `agent` | `qoder` / `qoder-cn` |
| `provider` | `qoder` / `qoder-cn` |
| `model` | `qfmodel` → `Qwen3.8-Flash`、`qmodel_latest` → `Qwen4-Max-Preview`、`dfmodel` → `DeepSeek-Flash` 等 |
| `in` / `cache_read` / `out` | 由本地 `credits` + `context_usage_ratio` + 模型倍率推断 |
| `cost` | `credits × $0.009523` |
| `session` | Qoder 自己的 `sessionId`，与「用量 → 会话」对齐 |

本地 Qoder 数据是逐请求的，Qoder API 历史是操作级聚合。本插件优先使用本地数据，所以「请求」里看到的是逐请求行；没有本地数据时才用操作级回退（`session` 用日期合成）。

### 去重与迁移

- 已写入的 `rid` 保存在 `<Magpie 配置目录>/qoder-usage-imported.json`，重复扫描不会重复写；
- 旧版本用 `source: "reported"` 写入的记录，首次运行会自动迁移：去掉 `reported` 标记，把 `agent` 改成 `qoder`、`session` 还原为 Qoder 会话 id，token 和费用不变；
- 迁移前会在同目录留一份 `usage.jsonl.qoder-usage.bak-<时间>` 备份；
- 若 `usage.jsonl` 正在被 Magpie 追加写入，迁移会跳过并在下次重试；
- 想重新导入：删除 `qoder-usage-imported.json`（迁移过的记录仍按 `rid` 去重）。

### 与 Magpie 的 Qoder provider 重复计数

如果同时让 agent 通过 Magpie 的 Qoder provider 使用 `qoder/...` 模型，同一批调用可能既在网关账本里，又由本插件从本地会话导入一次。想避免重复，二选一：

- 设置 `{"reportToUsage": false}` 或 `{"autoImport": false}`；
- 或不要用 Qoder provider 路由这些 agent。

## 常见问题

**Q：安装后「用量」页没有数据？**

1. 确认 `~/.qoder/projects` 或 `~/.qoder-cn/projects` 下存在 `*.jsonl`；
2. 启动 Magpie 后等待约 5 秒，或把 `intervalMinutes` 调小；
3. 用 CLI 排查：`node refresh.mjs --days 7 --config-dir <配置目录>`；
4. 检查 Magpie 日志中是否有 `magpie-qoder-usage: import failed`。

**Q：需要登录两次吗？**

不需要。本插件不注册 provider，只读取现有 Qoder 插件保存的 `plugin-auth.json`。若登录失效，先在「供应商」里重新登录，本插件会自动读到新账号。

**Q：读不到 credits 历史怎么办？**

工具会自动回退到额度接口。需要详细 token 推断时，使用 `inputFile`，或配置可选的 `cookieFile`。

**Q：为什么「用量 → 上下文」里没有 Qoder 的请求？**

该页只展示经过 Magpie 网关的请求正文。Qoder 客户端直连 Qoder 的调用没有正文可还原。若需要上下文，请让 Qoder 走 Magpie 的 Qoder provider。

**Q：会重复计数吗？**

默认不会：写入前按 `rid` 去重。只有同时路由到 Magpie Qoder provider 时才可能出现两套记录，见上一节。

**Q：支持 Qoder 国际版和国内版吗？**

支持。默认同时扫描 `~/.qoder/projects` 与 `~/.qoder-cn/projects`，`agent` 分别记为 `qoder` 和 `qoder-cn`。

## 隐私与安全

- **默认不读 Cookie**：登录态由现有 Qoder 插件保存在 Magpie 的 `plugin-auth.json`；本插件只读取，不复制、不写日志、不放进工具返回值。
- **不发送本地数据**：本地会话只在磁盘上解析，不会上传到任何第三方服务。
- **可选 Cookie**：只有配置 `cookieFile` / `cookie` 时才会读取网页 Cookie；`cookie.txt` 已在 `.gitignore` 中，**不要把 Cookie 提交到仓库或贴到 Issue 里**。
- **宿主权限**：插件运行在 Magpie 的 Bun 宿主中，拥有宿主权限，只安装可信代码。

## 开发与贡献

```bash
git clone https://github.com/yoshinosk/magpie-qoder-usage.git
cd magpie-qoder-usage
node --version        # 需要 >= 18

# 离线验证（不请求 Qoder、不需要登录）
node refresh.mjs --input ./data.json --no-local --days 7

# 查看参数
node refresh.mjs --help
```

提交 Issue / PR 前请：

- 不要附带 `plugin-auth.json`、Cookie、`usage.jsonl` 原文或其他凭据；
- 复现数据请先脱敏（删除 session id、账号信息）；
- 说明 Magpie 版本、操作系统、Node 版本和复现步骤。

欢迎提交改进：新的模型倍率、接口变化适配、文档修正都很有价值。

## 许可证

本项目以 [MIT](LICENSE) 许可证发布。
