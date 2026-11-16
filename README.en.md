# Qoder Usage for Magpie

[简体中文](README.md) | [English](README.en.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18-339933.svg)](https://nodejs.org/)
[![GitHub](https://img.shields.io/badge/GitHub-magpie--qoder--usage-181717.svg)](https://github.com/yoshinosk/magpie-qoder-usage)

Merge your Qoder usage **into Magpie's built-in Usage page** instead of adding yet another panel.

- **Reuses your existing Qoder login** — no second sign-in, no manual cookies;
- **Imports local usage automatically** — a gateway hook reads `~/.qoder/projects` and `~/.qoder-cn/projects` and appends per-request records to Magpie's `usage.jsonl`;
- **Groups by real sessions** — records carry no `source: "reported"`, so they appear in Usage → Overview / Requests / Sessions just like gateway calls, grouped by the actual Qoder session id;
- **Ships token-inference tools** — derives prompt / output tokens from credits, with per-model multipliers and time-limited pricing;
- **Local-first** — works without cookies and never uploads your data to a third party.

> This is an unofficial community plugin. It is not affiliated with Qoder or Magpie. Qoder's APIs and local data formats may change at any time; please open an issue if something breaks.

## Table of contents

- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Installation](#installation)
- [Quick start](#quick-start)
- [MCP tools](#mcp-tools)
- [CLI (no agent involved)](#cli-no-agent-involved)
- [Plugin options](#plugin-options)
- [Credits ↔ token model](#credits--token-model)
- [Data files, deduplication and migration](#data-files-deduplication-and-migration)
- [FAQ](#faq)
- [Privacy and security](#privacy-and-security)
- [Development and contributing](#development-and-contributing)
- [License](#license)

## How it works

```text
Qoder CLI / IDE
      │  writes per-request records (credits, context ratio, model, sessionId)
      ▼
~/.qoder/projects/**/*.jsonl
~/.qoder-cn/projects/**/*.jsonl
      │  this plugin's gateway hook scans periodically (default: every 5 min)
      ▼
<Magpie config dir>/usage.jsonl        ← Magpie's own usage ledger
      │
      ▼
Usage → Overview / Requests / Sessions
```

The plugin **registers no provider, performs no login, and adds no page**. It only:

1. reads Magpie's `plugin-auth.json` and reuses the login stored by the existing Qoder plugin to query credits history or quota;
2. appends Qoder's local per-request usage to Magpie's `usage.jsonl`.

> Usage → Context only reads request bodies that pass through the Magpie gateway. Calls made directly by the Qoder client never reach the gateway, so their tokens can be counted in Overview / Requests / Sessions but their context composition cannot be reconstructed. To see Qoder calls in Context, route them through Magpie's Qoder provider.

## Requirements

| Dependency | Notes |
|---|---|
| Magpie | Host application providing the plugin system and Usage page |
| `@magpie-community/opencode-qoder-auth` | Handles Qoder login, models and the quota card; this plugin reuses its login |
| Node.js ≥ 18 | Only needed to run the CLI scripts directly |

If you only use the plugin inside Magpie, Magpie's bundled runtime is enough — no separate Node install required.

## Installation

### 1. Install and sign in to the Qoder plugin

```bash
magpie plugin add @magpie-community/opencode-qoder-auth
```

Then sign in to Qoder under Magpie → Providers (browser or PAT, as that plugin decides).

If you already installed it from a local folder and signed in, skip this step — this plugin reads the same `plugin-auth.json`.

### 2. Install this plugin

Install directly from GitHub:

```bash
magpie plugin add https://github.com/yoshinosk/magpie-qoder-usage.git
```

Or clone and install from the folder (handy for following source changes):

```bash
git clone https://github.com/yoshinosk/magpie-qoder-usage.git
cd magpie-qoder-usage
magpie plugin add .
```

If this repository is later published to npm, you can install it by package name instead.

Verify the installation:

```bash
magpie plugin
```

## Quick start

1. Start Magpie and wait about 5 seconds (the first import runs 4 seconds after startup);
2. Open Usage → Overview — Qoder requests and tokens should appear;
3. Ask an agent to inspect the details:

```text
Call magpie-qoder-usage_usage to show my Qoder usage and token estimates for the last 7 days.
```

You can also verify locally:

```bash
node refresh.mjs --days 7 --config-dir <Magpie config dir>
```

## MCP tools

Magpie exposes these on its MCP server at `/mcp/magpie/tools`, named `<plugin-short-name>_<tool>`:

| Tool | Purpose |
|---|---|
| `magpie-qoder-usage_usage` | Fetch Qoder usage (or read an offline JSON file), infer prompt / output tokens, and append per-request records to `usage.jsonl` |
| `magpie-qoder-usage_estimate` | Estimate prompt / output tokens from credits, h and output tokens; applies the historical multiplier when `model` is given |
| `magpie-qoder-usage_calibrate` | Re-calibrate A/B/C from 3+ SSE probes; if probes used another model, pass `model` to normalize back to the Flash baseline |

### `magpie-qoder-usage_usage`

| Argument | Type | Default | Description |
|---|---|---|---|
| `days` | number | plugin option (30) | Window in days |
| `basis` | `original` \| `credits` | `original` | Credits basis |
| `includeLocal` | boolean | `true` | Scan local Qoder sessions to calibrate h |
| `inputFile` | string | none | Offline mode: read a saved API JSON file |
| `report` | boolean | `true` | Write to Magpie's `usage.jsonl` |
| `modelFactors` | object | none | Override multipliers relative to Qwen3.8-Flash, e.g. `{"Qwen4-Max-Preview":4}` |
| `format` | `markdown` \| `json` | `markdown` | Output format |

### `magpie-qoder-usage_estimate`

| Argument | Type | Default | Description |
|---|---|---|---|
| `credits` | number | required | Credits amount |
| `hitRate` | number | `0.98` | Cache hit rate h |
| `outputTokens` | number | `0` | Total output tokens |
| `model` | string | none | Model name, e.g. `Qwen4-Max-Preview`; applies the multiplier for `at` |
| `at` | ISO / millis | now | Request time, used to pick the multiplier during a limited-time discount |
| `factor` | number | none | Explicit multiplier relative to Flash; takes precedence over `model` |
| `format` | `markdown` \| `json` | `markdown` | Output format |

### `magpie-qoder-usage_calibrate`

| Argument | Type | Default | Description |
|---|---|---|---|
| `probes` | array | required | Probes: `{case?, prompt, cached?, completion, credits}` |
| `model` | string | `Qwen3.8-Flash` | Model used for probes; credits are normalized back to Flash |
| `format` | `markdown` \| `json` | `markdown` | Output format |

### Using it from an agent

```text
Call magpie-qoder-usage_usage with format=json and includeLocal=false.
```

```text
Call magpie-qoder-usage_estimate with credits=1000, hitRate=0.9843, outputTokens=3750000.
```

```text
Call magpie-qoder-usage_estimate with credits=1000, model=Qwen4-Max-Preview, at=2026-11-13T12:00:00+08:00.
```

```text
Call magpie-qoder-usage_calibrate with these 4 probes: ...
```

> Calling a tool from an agent feeds the result into that agent's context, slightly increasing the next request's prompt tokens. To import data without touching agent usage, use the CLI below.

## CLI (no agent involved)

`refresh.mjs` runs the same logic as `magpie-qoder-usage_usage` and writes records to `usage.jsonl`. Because it goes through no model, it adds no requests, sessions or tokens to Magpie's usage.

```bash
# Use the Qoder account already signed in to Magpie
node refresh.mjs --days 30 --config-dir ~/.config/magpie

# Explicit web cookie (fallback for detailed history)
node refresh.mjs --days 7 --cookie-file ./cookie.txt

# Offline file, no login needed
node refresh.mjs --input ./data.json

# Offline file, skip local sessions
node refresh.mjs --input ./data.json --no-local

# Show all options
node refresh.mjs --help
```

| Flag | Description |
|---|---|
| `--days <N>` | Window in days, default 30 |
| `--input <file>` | Read a saved API JSON file (no login / cookie) |
| `--cookie-file <p>` | Optional web cookie (fallback for detailed history) |
| `--config-dir <p>` | Magpie config dir: reads `plugin-auth.json`, writes `usage.jsonl` |
| `--log <file>` | Explicit `usage.jsonl` path |
| `--no-local` | Do not scan `~/.qoder` / `~/.qoder-cn` |
| `--json` | Print full JSON |

### Locating the Magpie config directory

`--config-dir` must point at the directory containing `plugin-auth.json` and `usage.jsonl`:

| Platform / install | Typical location |
|---|---|
| Windows portable | `data` folder next to the executable |
| Windows | `%APPDATA%\magpie` or `%LOCALAPPDATA%\magpie` |
| macOS / Linux | `~/.config/magpie` or `$XDG_CONFIG_HOME/magpie` |

You can also set the `MAGPIE_CONFIG_DIR` environment variable. When running inside Magpie, the plugin uses `input.directory` automatically.

## Plugin options

Set options through Magpie:

```bash
magpie plugin options magpie-qoder-usage '{"autoImport": true, "intervalMinutes": 5}'
```

| Option | Default | Description |
|---|---|---|
| `cookieFile` | none | **Optional** web cookie fallback for detailed token inference; not needed for quota |
| `cookie` | none | Optional raw cookie string (not recommended — it leaks into logs easily) |
| `base` | `https://qoder.com` | API base URL |
| `days` | `30` | Default window in days |
| `pageSize` | `200` | Page size |
| `maxPages` | `50` | Maximum pages to fetch |
| `basis` | `original` | `original` or `credits` |
| `localDir` | auto | Read a single local dir; by default both `~/.qoder/projects` and `~/.qoder-cn/projects` |
| `localDirs` | `[]` | Multiple dirs, see the example below |
| `noLocal` | `false` | Set to `true` to skip local scanning |
| `defaultHitRate` | `0.98` | h when no local data is available |
| `outputPerMessage` | `[150, 1300]` | Empirical per-message output token range |
| `modelFactors` | `{}` | Override multipliers relative to Flash, e.g. `{"Qwen4-Max-Preview":4}` |
| `reportToUsage` | `true` | Write Qoder usage into `usage.jsonl` |
| `autoImport` | `true` | Let the gateway hook import periodically |
| `intervalMinutes` | `5` | Auto-import interval in minutes |
| `usageLog` | auto | Explicit `usage.jsonl` path (default `<config dir>/usage.jsonl`) |

`localDirs` example:

```json
[
  "D:/qoder/projects",
  { "dir": "D:/qoder-cn/projects", "agent": "qoder-cn", "provider": "qoder-cn" }
]
```

Full example:

```bash
magpie plugin options magpie-qoder-usage '{
  "autoImport": true,
  "intervalMinutes": 5,
  "defaultHitRate": 0.98
}'
```

> With the existing Qoder plugin signed in, `cookieFile` is unnecessary. Use it (or `inputFile`) only when detailed history is unreadable and you need token inference.

## Credits ↔ token model

### Calibration constants

The defaults come from SSE-probe calibration against Qwen3.8-Flash, solved exactly under the "completion already includes reasoning" convention:

```text
A = 1/175000   = 5.7143e-6 credits/token   uncached input (Qwen3.8-Flash at 0.1×)
B = 1/1400000  = 7.1429e-7 credits/token   cached input (= A/8)
C = 27/1400000 = 1.9286e-5 credits/token   output (= A×3.375)
```

Inference formulas (`factor` is the model's multiplier relative to Flash; Flash itself is 1):

```text
credits = factor × [A·(prompt − cached) + B·cached + C·completion]

prompt = (credits / factor − C×out) / [A(1−h) + B·h]
```

- `completion_tokens` already includes `reasoning_tokens`; do not add reasoning again;
- output tokens cannot be uniquely derived from credits — only an empirical range is reported;
- `h` is derived from local `context_usage_ratio`, falling back to `0.98`;
- when small-output samples exist, `h` is derived directly from the observed input price;
- models without a multiplier are treated as Flash (`factor=1`) and marked as approximate.

### Official reference multipliers

Qoder's "Credits usage reference coefficient" uses 1× as its baseline, while this project calibrates against Qwen3.8-Flash at `0.1×`:

```text
factor(model vs. Flash) = official multiplier ÷ 0.1
Flash-equivalent credits = credits ÷ factor
```

The plugin ships the official table and picks the multiplier **as of each request's timestamp**, so limited-time discounts and price changes are reproduced correctly:

| Model | Multiplier | Notes |
|---|---:|---|
| Qwen4-Max-Preview (formerly QoDuck) | `0.5×` → `0.1×` → `0.4×` | 20% promo `0.1×` from 11-11; back to `0.4×` from 11-16 10:00 |
| Qwen4-Max | `0.5×` → `0.1×` → `0.4×` | Same as above |
| Qwen3.8-Max / DeepSeek-V4-Pro / Auto | `0.5×` | |
| Qwen3.8-Flash / DeepSeek-Flash / GLM-5.3-Flash etc. | `0.1×` | Calibration baseline |
| GLM-5.3 / Kimi-K2.8-Preview | `0.8×` | |
| Kimi-K3.1-Pro | `1.0×` | |
| Step-5-Preview | `0.3×` | |

> To override a built-in multiplier, use `modelFactors` with values **relative to Flash**; e.g. `{"Qwen4-Max-Preview":4}` equals `0.4×`.

### ⚠️ Official multipliers ≠ actual per-token price

Qoder's docs state that the reference coefficient "compares Credits consumption across models for the same kind of task and **does not represent a fixed Credits deduction per message**."

Measured on ~23k real local sessions (using only requests with tiny outputs, where credits are almost entirely input cost):

| Model | Official | Measured vs. Flash | Difference |
|---|---:|---:|---|
| Qwen4-Max-Preview | `0.1×` | `0.56×` | nominal `1×`, actually 56% more expensive |
| Qwen4-Max-Preview | `0.4×` | `1.15×` | nominal `4×`, actually only 15% more |
| DeepSeek-Flash | `0.1×` | `0.72×` | actually 28% cheaper |
| Qwen3.8-Max | `0.5×` | `13.0×` | nominal `5×`, actually 13× more |

So the plugin uses a **two-track** approach:

1. **With local session data (default):** group by `model + multiplier at the time`, measure each model's median unit price relative to Flash on small-output requests, then convert. Overall deviation in the measured window is **0.0%**, versus **+126%** using official multipliers alone.
2. **Without local data:** fall back to the official table and label the result as approximate.

Effects:

- the per-model table gains a **Multiplier** column, showing `0.1× → 0.4×` across price changes;
- each row's prompt tokens are converted with its own multiplier instead of a single Flash coefficient;
- `h` is derived from **Flash-equivalent credits**, or directly from the observed unit price when available;
- `magpie-qoder-usage_estimate` accepts `model` (and optional `at`) to apply the multiplier in effect at that time.

## Data files, deduplication and migration

### What gets written

Records are appended to Magpie's own usage ledger:

```text
<Magpie config dir>/usage.jsonl
```

Records carry no `source`, so Magpie treats them as local calls:

| Field | Value |
|---|---|
| `agent` | `qoder` / `qoder-cn` |
| `provider` | `qoder` / `qoder-cn` |
| `model` | `qfmodel` → `Qwen3.8-Flash`, `qmodel_latest` → `Qwen4-Max-Preview`, `dfmodel` → `DeepSeek-Flash`, etc. |
| `in` / `cache_read` / `out` | Inferred from local `credits` + `context_usage_ratio` + model multiplier |
| `cost` | `credits × $0.009523` |
| `session` | Qoder's own `sessionId`, aligned with Usage → Sessions |

Local Qoder data is per-request; Qoder's API history is aggregated per operation. The plugin prefers local data, so Requests shows one row per request. Only when no local data exists does it fall back to operation-level records (with a synthesized date-based `session`).

### Deduplication and migration

- Imported `rid`s are stored in `<Magpie config dir>/qoder-usage-imported.json`; repeated scans do not duplicate records;
- Records written by older versions with `source: "reported"` are migrated on first run: the `reported` flag is removed, `agent` becomes `qoder`, and `session` is restored to the Qoder session id; tokens and cost are unchanged;
- A backup is written next to it as `usage.jsonl.qoder-usage.bak-<timestamp>`;
- If `usage.jsonl` is being appended to by Magpie, migration is skipped and retried next time;
- To re-import, delete `qoder-usage-imported.json` (migrated records are still deduplicated by `rid`).

### Double counting with Magpie's Qoder provider

If you also route agents through Magpie's Qoder provider using `qoder/...` models, the same calls may land in both the gateway ledger and this plugin's import. To avoid duplicates, either:

- set `{"reportToUsage": false}` or `{"autoImport": false}`;
- or stop routing those agents through the Qoder provider.

## FAQ

**Q: The Usage page stays empty after installing.**

1. Confirm `*.jsonl` files exist under `~/.qoder/projects` or `~/.qoder-cn/projects`;
2. Wait ~5 seconds after Magpie starts, or lower `intervalMinutes`;
3. Debug with the CLI: `node refresh.mjs --days 7 --config-dir <config dir>`;
4. Look for `magpie-qoder-usage: import failed` in Magpie's logs.

**Q: Do I need to sign in twice?**

No. The plugin registers no provider and only reads `plugin-auth.json` written by the existing Qoder plugin. If the login expires, sign in again under Providers; the plugin picks up the new account automatically.

**Q: Credits history is unreadable. What now?**

The tool falls back to the quota endpoint automatically. For detailed token inference, use `inputFile` or configure the optional `cookieFile`.

**Q: Why don't Qoder calls show up in Usage → Context?**

That tab only shows request bodies that passed through the Magpie gateway. Direct Qoder client calls have no body to reconstruct. Route Qoder through Magpie's Qoder provider if you need context data.

**Q: Will records be double counted?**

Not by default: records are deduplicated by `rid` before writing. Only routing through Magpie's Qoder provider can produce two sets of records — see the previous section.

**Q: Does it support both Qoder international and China editions?**

Yes. Both `~/.qoder/projects` and `~/.qoder-cn/projects` are scanned by default, recorded as `agent` `qoder` and `qoder-cn` respectively.

## Privacy and security

- **No cookies by default.** The login lives in Magpie's `plugin-auth.json`, managed by the existing Qoder plugin. This plugin only reads it — it never copies it, logs it, or returns it from a tool.
- **No local data uploaded.** Local sessions are parsed on disk only and are never sent to a third party.
- **Optional cookies.** Web cookies are read only when `cookieFile` / `cookie` is configured. `cookie.txt` is git-ignored — **never commit cookies or paste them into an issue**.
- **Host privileges.** The plugin runs inside Magpie's Bun host with host privileges. Only install code you trust.

## Development and contributing

```bash
git clone https://github.com/yoshinosk/magpie-qoder-usage.git
cd magpie-qoder-usage
node --version        # must be >= 18

# Offline check (no Qoder request, no login)
node refresh.mjs --input ./data.json --no-local --days 7

# List flags
node refresh.mjs --help
```

Before opening an issue or PR:

- do not include `plugin-auth.json`, cookies, raw `usage.jsonl` contents, or other credentials;
- redact reproduction data first (remove session ids and account details);
- include your Magpie version, OS, Node version and steps to reproduce.

Contributions are welcome — new model multipliers, API compatibility fixes and documentation corrections are all valuable.

## License

Released under the [MIT](LICENSE) license.
