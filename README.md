# Qoder Usage for Magpie

[简体中文](README.md) | [English](README.en.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18-339933.svg)](https://nodejs.org/)
[![GitHub](https://img.shields.io/badge/GitHub-magpie--qoder--usage-181717.svg)](https://github.com/yoshinosk/magpie-qoder-usage)

本插件是 Magpie 的 Qoder 用量插件：把 Qoder 的 Credits 花销与 token 用量折算成 Magpie 的用量记录，并提供用量查询、token 估算与系数标定三组工具，用来核对 Qoder 的实际消耗与花销构成。

- **网页登录一次**：`login` 工具弹出独立浏览器窗口，登录后自动保存网页会话 Cookie，之后用它读账号级 credits 历史；
- **自动导入用量**：网关钩子定时把网页 credits 历史（或本地逐请求记录）写进 Magpie 的 `usage.jsonl`；
- **按真实会话合计**：记录不带 `source: "reported"`，与网关调用一起出现在「用量 → 概况 / 请求 / 会话」；
- **带 token 推断工具**：prompt 优先取自本地 `context_usage_ratio`，接口数据才由实付 credits 反推；支持模型倍率与限时调价；
- **纯本地、可选联网**：不登录也能工作，数据不上传任何第三方服务。

> **Qoder 1.1.86 起本地会话不再写 `message.usage`**，`token` 字段恒为 0。这类用量只能靠网页的 credits 历史推算，所以本插件加了「网页登录」。详见[网页登录](#网页登录)。

> 非官方社区插件，与 Qoder、Magpie 官方无隶属关系。Qoder 的接口和本地数据格式可能随时变化，遇到问题请提 Issue。

**目录**：[工作原理](#工作原理) · [前置条件](#前置条件) · [安装](#安装) · [快速开始](#快速开始) · [网页登录](#网页登录) · [MCP 工具](#mcp-工具) · [命令行](#命令行) · [插件选项](#插件选项) · [Token 与 credits 换算](#token-与-credits-换算) · [数据、去重与迁移](#数据去重与迁移) · [常见问题](#常见问题) · [隐私与安全](#隐私与安全) · [开发与贡献](#开发与贡献)

## 工作原理

```text
Qoder CLI / IDE                       Qoder 网页（账号级）
      │  逐请求记录（1.1.86 起只剩 credits）      │  credits 历史接口
      ▼                                        ▼
~/.qoder/projects/**/*.jsonl        ~/.qoder-usage/cookie.txt
      │                                        │
      └──────────────┬─────────────────────────┘
                     │  网关钩子定期导入（默认每 5 分钟）
                     ▼
       <Magpie 配置目录>/usage.jsonl        ← Magpie 自己的用量账本
                     │
                     ▼
       用量 → 概况 / 请求 / 会话
```

插件**不注册 provider、不做 provider 登录、不加页面**。它做三件事：

1. 读取 Magpie 的 `plugin-auth.json`，复用现有 Qoder 插件保存的登录去查额度；
2. 用 `login` 工具拿到**网页**会话 Cookie（`~/.qoder-usage/cookie.txt`），读 credits 历史；
3. 把用量追加到 Magpie 的 `usage.jsonl`。

**两个数据源只取一个**：本地会话是逐请求明细，优先使用；本地没有 `message.usage`（Qoder 1.1.86+）时才回退到网页 credits 汇总。网页导入前还会按 `session + 时间 + 模型` 查账本，已存在同一调用就跳过，避免把网关已经记录的请求再写一遍。

> 「用量 → 上下文」读的是经过 Magpie 网关的请求正文。Qoder 客户端直连 Qoder 的调用没有经过网关，因此只能在概况 / 请求 / 会话中合计 token，无法还原上下文构成。若要让 Qoder 调用进入「上下文」，需要让它走 Magpie 的 Qoder provider。

## 前置条件

| 依赖 | 说明 |
|---|---|
| Magpie | 宿主程序，提供插件系统与用量页 |
| `@magpie-community/opencode-qoder-auth` | 负责 Qoder 登录、模型与额度卡；本插件复用它的登录 |
| Edge 或 Chrome | 仅「网页登录」需要：用它打开登录页并抓取会话 Cookie |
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

## 网页登录

Qoder 1.1.86 起，本地会话 jsonl 不再写 `message.usage`，`token` 字段恒为 0；credits 历史接口也不接受插件现有的 `dt-` / `jt-` 登录令牌（一律 401 `Unauthorized`）。这类用量只有一个来源：**网页会话**。

`magpie-qoder-usage_login` 会：

1. 用专用浏览器配置（`~/.qoder-usage/browser`）启动 Edge / Chrome，打开 `https://qoder.com/account/usage`（`qoder-cn` 账号或 `base` 设为国内站时打开 `https://qoder.com.cn/account/usage`）；
2. 你在窗口里正常登录（账号密码、扫码都行，插件不接触你的密码）；
3. 登录后插件通过 DevTools 协议读取这次会话的 Cookie（含 HttpOnly），保存到 `~/.qoder-usage/cookie.txt`（权限 `0600`）；
4. 拿这份 Cookie 真调一次接口验证，通过后回填最近 N 天的 credits 历史，并关掉登录窗口。

```text
调用 magpie-qoder-usage_login，days=30
```

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `days` | number | 插件选项（30） | 回填最近多少天 |
| `timeoutSeconds` | number | `240` | 等登录的秒数；超时会保留窗口，登录完再跑一次即可 |
| `browser` | `auto` \| `edge` \| `chrome` | `auto` | 用哪个浏览器打开登录页 |
| `clear` | boolean | `false` | 先丢弃已保存的 Cookie 再登录 |
| `report` | boolean | `true` | 是否把回填结果写进 `usage.jsonl` |

几点说明：

- **登录过就不弹窗**：Cookie 仍有效时直接复用，只做回填；
- **Cookie 过期**：插件页面会显示「登录已失效，需要重新登录」，点页面上的按钮即可；也可以调 `login` 工具重跑；
- **不读你日常浏览器的 Cookie**：Chromium 的 Cookie 库被浏览器进程独占锁定，且 Chrome / Edge 127+ 起改用 app-bound 加密，外部解不开。专用配置目录只为这一次登录服务，不碰你的主配置；
- **验证不过就一直等**：登录前站点也会给匿名 Cookie，插件必须拿到能读历史的会话才算成功，不会拿匿名 Cookie 蒙混过关。

### 插件页面：登录状态与重新登录

插件在 Magpie 侧栏的「插件」分组里带一个页面 **Qoder 用量**（`magpie.page`，本地端口 `3498`）。打开它就能看到：

| 显示 | 含义 |
|---|---|
| 状态点 + 一句话 | 已登录 · Cookie 可用 / **登录已失效，需要重新登录** / 还没有登录过 / 无法确认（网络问题） |
| 账号行 | 当前读的站点（`qoder.com.cn` / `qoder.com`）、`plugin-auth.json` 里对应哪条登录、共有几个账号 |
| 今天导入、近 7 天 | 账本 `usage.jsonl` 里 `agent` 以 `qoder` 开头的条数（`qoder` + `qoder-cn`，按 +08:00 的日期切分） |
| 账本里的 Qoder 记录 | 这个账本里 Qoder 两个版本的全部行数与最近一条的时间 |
| 登录 / 重新登录按钮 | 失效或没登录时点它，走和 `login` 工具同一套流程：开浏览器 → 等待登录 → 验证 → 保存 Cookie → 回填最近 30 天 |

点按钮后的进度会写在状态行里（正在打开浏览器 → 等待你在浏览器里登录 → 已拿到会话，正在验证 → 正在回填网页用量），登录窗口关掉就停下，超时后再点一次即可。

实现上有一点值得说明：Magpie 的插件页面跑在只允许脚本的沙盒里（`connect-src 'none'`），既不能发请求也不能起进程，所以页面自己没法登录。插件因此在宿主里跑一个只监听 `127.0.0.1:3498` 的小服务（`page-server.mjs`），页面只和它说话；每个 `/api` 调用都要带页面 HTML 里注入的口令（每次启动重新生成，不落盘），别的网页既读不到状态也起不了登录。端口被别的程序占用时改 `port` 选项；页面服务起不来只影响这个页面，钩子和工具照常工作。


### 网页历史的结构

实测这条接口的几个特点，插件都做了对应处理：

| 现象 | 处理 |
|---|---|
| `date_range` 参数不生效（`2d` / `7d` / `30d` 返回同一批全量历史） | 在客户端按 `time` 过滤，`dropped` 记录被剔除的条数 |
| `time` 是**毫秒整数**而不是字符串 | 统一走 `toMs`，字符串和数字都认 |
| 每行都有 `session_id` | 账本 `session` 直接用它，Qoder 的会话能在「用量 → 会话」里对上原生会话 |
| 绝大多数行是 `kind: "Not Charged"`（`credits: 0`，`original_credits` 才是参考值） | 按**原始口径**折算 token，否则这些行 `basis=0` 会被整批丢掉，会话页就没有 token |
| `cost` 是接口给的实付美元（`original_cost` 是参考价） | 账本 `cost` 优先用 `cost`；只有它缺失才退回 `original_cost`，避免把免费操作记成支出 |

## MCP 工具

Magpie 会把工具挂到自己的 MCP 服务器 `/mcp/magpie/tools`，实际名字是 `<插件短名>_<工具>`：

| 工具 | 作用 |
|---|---|
| `magpie-qoder-usage_login` | 打开独立浏览器登录 qoder.com，保存网页会话 Cookie，并回填最近 N 天的 credits 历史 |
| `magpie-qoder-usage_usage` | 拉取 Qoder 用量（或读取离线 JSON），推断 prompt / 输出 token，并把逐请求记录写进 `usage.jsonl` |
| `magpie-qoder-usage_estimate` | 给定 credits、h、输出 token，估算 prompt / 输出 token；给 `model` 时自动套当时倍率 |
| `magpie-qoder-usage_calibrate` | 用 3 组以上 SSE 探针重新标定 A/B/C；探针用的是其他模型时给 `model` 会自动折算回 Flash 基准 |

四个工具都支持 `format: markdown | json`（默认 `markdown`）。

### `magpie-qoder-usage_login`

参数见[网页登录](#网页登录)。登录成功后 Cookie 落在 `~/.qoder-usage/cookie.txt`，后续 `usage` 工具与网关钩子会自动使用它。

### `magpie-qoder-usage_usage`

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `days` | number | 插件选项（30） | 统计最近多少个自然日；`days=1` 从今天 00:00 起算，`days=7` 从 6 天前 00:00 起算；`inputFile` 也按这个窗口过滤 |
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
| `base` | `https://qoder.com` | 接口域名；设成 `https://qoder.com.cn` 时固定只读国内站 |
| `site` | `auto` | `auto` / `cn` / `intl`：优先读哪个站点。`auto` 先按已保存的网页会话所属站点，其次国内站 |
| `authKey` | 无 | 固定用 `plugin-auth.json` 里的哪一条登录（如 `qoder`、`qoder-cn`） |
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
| `port` | `3498` | 插件页面的本地服务端口（只监听 `127.0.0.1`；被占用时改这里） |
| `usageLog` | 自动 | 直接指定 `usage.jsonl` 路径（默认 `<配置目录>/usage.jsonl`） |

`localDirs` 示例：

```json
[
  "D:/qoder/projects",
  { "dir": "D:/qoder-cn/projects", "agent": "qoder-cn", "provider": "qoder-cn" }
]
```

> 现有 Qoder 插件登录后不需要 `cookieFile`。只有详细历史读不了、又必须做 token 推断时才需要它，或者改用 `inputFile`。
>
> **网页会话只属于一个站点**：`~/.qoder-usage/cookie.txt` 存的是某一个站点（`qoder.com` 或 `qoder.com.cn`）的会话，登录后插件会把所属站点记在 `cookie-site.txt`，下轮优先读那一站。想让另一个版本也走网页历史，需要在对应站点再登录一次（会覆盖 `cookie.txt`）。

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
- `factor` 的优先顺序：显式 `modelFactors` > 本地实测 > 内置实测表（`Sonus: 200`）> 官方系数 ÷ 0.1；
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
| Qwen4-Max-Preview（原 QoDuck） | `0.5×` → `0.1×` | 11-11 起限时 2 折 `0.1×`；和 Qwen4-Max 是两个不同的模型 |
| Qwen4-Max | `0.5×` → `0.1×` → `0.4×` | 11-11 起 `0.1×`；11-16 起 `0.4×` |
| Qwen3.8-Max / DeepSeek-V4-Pro / Auto | `0.5×` | |
| Qwen3.8-Flash / DeepSeek-Flash / GLM-5.3-Flash 等 | `0.1×` | 标定基准 |
| GLM-5.3 / Kimi-K2.8-Preview | `0.8×` | | |
| Kimi-K3.1-Pro | `1.0×` | | |
| Sonus | `8×` | 2026-09-21 由 `3.2×` 调到 `8×`；折算到 Flash 是 `80×`。逐 token 实测约 `200×`，见下节 |
| Step-5-Preview | `0.3×` | |

> 想覆盖内置倍率，用 `modelFactors`，值是**相对 Flash 的倍数**，例如 `{"Qwen4-Max-Preview":4}` 等于 `0.4×`。

### ⚠️ 官方倍率 ≠ 逐 token 的实际单价

Qoder 文档明确说明：参考系数「用于比较同类型任务下不同模型的 Credits 用量，**不代表每条消息固定扣除的 Credits**」。

用本地约 2.3 万条真实会话实测（只取输出很小的请求，此时 credits 基本全是输入成本）：

| 模型 | 官方倍率 | 实测相对 Flash | 差多少 |
|---|---:|---:|---|
| Qwen4-Max-Preview | `0.1×` | `0.56×` | 名义 `1×`，实际贵 56% |
| Qwen4-Max | `0.4×` | `1.15×` | 名义 `4×`，实际只贵 15% |
| DeepSeek-Flash | `0.1×` | `0.72×` | 实际便宜 28% |
| Qwen3.8-Max | `0.5×` | `13.0×` | 名义 `5×`，实际贵 13 倍 |
| Sonus | `8×` | `200×` | 名义 `80×`，实际约 `200×`，差 2.5 倍 |

Sonus 的实测有个可交叉验证的样本：11-13 那个 Sonus 会话里，本地 `context_usage_ratio × 1M` 量出 **5.136M** prompt、**807.7** credits；网页同一会话记 **847.7** credits。按 `80×` 反推会得到 **12.98M** prompt（+153%），按 `200×` 得到 **5.17M**（+0.7%）。所以 Sonus 的 token 折算用 `200×`，官方 `8×` 只用于展示。

因此插件采用**双轨**策略：

1. **有本地会话数据时（默认）**：按 `模型 + 当时倍率` 分组，用「小输出请求」的中位单价实测每个模型相对 Flash 的真实倍数，再做折算。实测窗口内整体偏差 **0.0%**，而纯用官方倍率会偏差 **+126%**；
2. **只有接口 / 网页数据时**：先用内置实测表 `MODEL_TOKEN_FACTOR`（目前只有 `Sonus: 200`），其余模型退回官方倍率表兜底，并在输出里标注「仅供参考」。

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
| `model` | `qfmodel` → `Qwen3.8-Flash`、`dfmodel` → `DeepSeek-Flash`、`smodel` → `Sonus` 等；`qmodel_latest` 是「当前默认模型」的别名，按请求时间解析：2026-11-16 之前是 `Qwen4-Max-Preview`，之后是 `Qwen4-Max` |
| `in` / `cache_read` / `out` | 由 `credits` + `context_usage_ratio`（本地）或按条数先验（网页）+ 模型倍率推断 |
| `cost` | `credits × $0.009523` |
| `session` | 本地行是 Qoder 自己的 `sessionId`；网页行用接口的 `session_id`，缺失时按 `qoder-api-<cli\|ide>-<日期>` 分组 |

**本地数据是逐请求的，网页历史是操作级聚合**。钩子优先用本地逐请求数据；只有本地没有可用记录时才回退到网页历史，而且网页记录在写入前会按 `session + t + model` 与账本比对，已有同一调用就跳过。

### 去重与迁移

- 已写入的 `rid` 保存在 `<Magpie 配置目录>/qoder-usage-imported.json`，重复扫描不会重复写；
- 网页导入还会按 `session + t + model` 去重：账本里已有同一调用（无论是网关、本地还是旧网页记录）时不追加；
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

但要读 **credits 历史**还必须做一次[网页登录](#网页登录)：那份 `dt-` / `jt-` 令牌只能读额度，读历史一律 401。

**Q：读不到 credits 历史怎么办？**

先跑 `magpie-qoder-usage_login`。工具会在没有网页会话时自动回退到额度接口；需要详细 token 推断时也可以用 `inputFile`。

**Q：为什么 Qoder 的 prompt token 动辄上亿？**

因为 agent 每一轮都会把整段上下文重新发一遍，其中 98% 命中缓存。网页历史是「一次操作」一行，一次操作里可能几十轮，所以 `cache_read` 会累加到很大的量——这是真实发生的重放量，不是重复计数。输出 token 没有逐轮数据，只能按操作条数给经验先验，所以偏小。

**Q：为什么「用量 → 上下文」里没有 Qoder 的请求？**

该页只展示经过 Magpie 网关的请求正文。Qoder 客户端直连 Qoder 的调用没有正文可还原。若需要上下文，请让 Qoder 走 Magpie 的 Qoder provider。

**Q：会重复计数吗？**

默认不会：写入前按 `rid` 去重，网页记录还会按 `session + t + model` 与账本已有行比对。若历史上已经同时导入过本地和网页两套数据，旧版本不会自动删，需要手动清理一次；新版本不会再追加重复行。

**Q：支持 Qoder 国际版和国内版吗？**

支持。默认同时扫描 `~/.qoder/projects` 与 `~/.qoder-cn/projects`，`agent` 分别记为 `qoder` 和 `qoder-cn`。

`plugin-auth.json` 里 `qoder` 和 `qoder-cn` 两个条目可以同时存在（两个版本都授权过），插件会**两条都保留**并逐个站点试：优先已保存网页会话的那一站，其次是国内站；`base` / `site` / `authKey` 可以固定。行的 `agent`、`provider` 跟着实际取数站点走，不会把国内版记成国际版。

> 已知限制：credits 历史接口不认插件现有的 `dt-` / `jt-` 令牌（一律 401），所以**详细历史只能靠网页会话**；额度（quota）走 opencode-qoder-auth 的登录是通的。

## 隐私与安全

- **Cookie 只在本机**：网页登录会把会话 Cookie 存到 `~/.qoder-usage/cookie.txt`（`0600`），只用于本机请求 Qoder 接口，不进日志、不进工具返回值、不上传。`cookie.txt` 已在 `.gitignore` 中，**不要提交到仓库或贴到 Issue 里**。
- **默认不读 Cookie**：没有登录过时插件只用 `plugin-auth.json` 里的登录去读额度；本地会话只在磁盘上解析。
- **不读你日常浏览器的 Cookie**：登录用的是专用配置目录 `~/.qoder-usage/browser`，不解析你的主浏览器配置。
- **不发送本地数据**：本地会话只在磁盘上解析，不会上传到任何第三方服务。
- **宿主权限**：插件运行在 Magpie 的宿主中，拥有宿主权限，只安装可信代码。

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
