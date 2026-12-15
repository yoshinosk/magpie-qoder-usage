# Qoder Usage for Magpie

[简体中文](README.md) | [English](README.en.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18-339933.svg)](https://nodejs.org/)
[![GitHub](https://img.shields.io/badge/GitHub-magpie--qoder--usage-181717.svg)](https://github.com/yoshinosk/magpie-qoder-usage)

This plugin handles Qoder usage for Magpie: it turns Qoder's credit spend and token usage into Magpie usage records, and ships usage, estimation and calibration tools for checking what Qoder actually consumed and how the spend breaks down.

- **Signs in to the web once** — the `login` tool opens its own browser window, saves the web session cookie, and uses it to read account-level credit history;
- **Imports usage automatically** — a gateway hook writes the web credit history (or local per-request records) into Magpie's `usage.jsonl`;
- **Groups by real sessions** — records carry no `source: "reported"` and reuse Qoder's own `session_id`, so they appear in Usage → Overview / Requests / Sessions just like gateway calls;
- **Ships token-inference tools** — reads prompt tokens directly from local `context_usage_ratio`, and falls back to credits only for API-only data; supports per-model multipliers and time-limited pricing;
- **Local-first** — works without signing in and never uploads your data to a third party.

> **Since Qoder 1.1.86 local sessions no longer record `message.usage`**, and `token` stays 0. That usage can only be reconstructed from the web credit history, which is why this plugin added a web sign-in. See [Web sign-in](#web-sign-in).

> This is an unofficial community plugin. It is not affiliated with Qoder or Magpie. Qoder's APIs and local data formats may change at any time; please open an issue if something breaks.

**Contents**: [How it works](#how-it-works) · [Requirements](#requirements) · [Installation](#installation) · [Quick start](#quick-start) · [Web sign-in](#web-sign-in) · [MCP tools](#mcp-tools) · [CLI](#cli) · [Plugin options](#plugin-options) · [Credits ↔ token model](#credits--token-model) · [Data, deduplication and migration](#data-deduplication-and-migration) · [FAQ](#faq) · [Privacy and security](#privacy-and-security) · [Development and contributing](#development-and-contributing)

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
2. appends Qoder usage to Magpie's `usage.jsonl` — local per-request rows first, web credits history only when local usage is unavailable.

**Only one source is imported per run.** Local sessions are per-request and take priority; the web history is a per-operation summary used when Qoder 1.1.86+ no longer writes `message.usage`. Web rows are additionally checked against the ledger by `session + timestamp + model`, so a call already recorded by the gateway is never appended twice.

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

## Web sign-in

Since Qoder 1.1.86, local session jsonl files no longer record `message.usage` (every `token` field is 0), and the credit-history endpoint rejects the plugin's existing `dt-` / `jt-` tokens with a plain 401 `Unauthorized`. The only remaining source for that usage is the **web session**.

`magpie-qoder-usage_login`:

1. launches Edge / Chrome with its own profile directory (`~/.qoder-usage/browser`) and opens `https://qoder.com/account/usage` (a `qoder-cn` login, or a `base` pointing at the China site, opens `https://qoder.com.cn/account/usage`);
2. you sign in normally in that window (the plugin never sees your password);
3. it reads that session's cookies (including HttpOnly) over the DevTools protocol and saves them to `~/.qoder-usage/cookie.txt` (mode `0600`);
4. it verifies the cookie against the real endpoint, backfills the last N days, and closes the window.

```text
Call magpie-qoder-usage_login with days=30
```

| Param | Type | Default | Meaning |
|---|---|---|---|
| `days` | number | plugin option (30) | how many days to backfill |
| `timeoutSeconds` | number | `240` | how long to wait; the window stays open on timeout, rerun after signing in |
| `browser` | `auto` \| `edge` \| `chrome` | `auto` | which browser to open |
| `clear` | boolean | `false` | drop the saved cookie first |
| `report` | boolean | `true` | write the backfill into `usage.jsonl` |

Notes:

- **No window when already signed in** — a working cookie is reused and only the backfill runs;
- **Expired cookie** — the plugin's page says “Signed out — sign in again”, and its button repeats the sign-in; the `login` tool does the same;
- **Your daily browser is never touched** — Chromium cookie databases are locked by the running browser and, since Chrome / Edge 127, app-bound encrypted. The dedicated profile exists only for this sign-in;
- **Anonymous cookies do not count** — Qoder hands out cookies before sign-in too; the plugin only accepts a cookie that actually reads the history.

### The plugin page: sign-in state, and signing in again

The plugin adds a page to Magpie's sidebar, **Qoder Usage** (`magpie.page`, local port `3498`). It shows:

| What | Meaning |
|---|---|
| status dot and one line | signed in · cookie works / **signed out — sign in again** / not signed in yet / cannot tell (network problem) |
| account line | the site being read (`qoder.com.cn` / `qoder.com`), which `plugin-auth.json` entry it uses, and how many accounts exist |
| Imported today, Last 7 days | rows whose `agent` starts with `qoder` (`qoder` + `qoder-cn`) in `usage.jsonl`, cut at +08:00 days |
| Qoder rows in the ledger | every row of both Qoder editions in this ledger, plus the latest one's time |
| the sign-in button | while signed out or never signed in, runs the same flow as the `login` tool: open the browser → wait → verify → save the cookie → backfill the last 30 days |

The status line follows the phases (opening the browser → waiting for you to sign in → verifying → backfilling). Closing the window stops it; retry after it times out.

One implementation note: a Magpie plugin page runs in a scripts-only sandbox (`connect-src 'none'`), so it can neither fetch nor start a process — it cannot sign in by itself. The plugin therefore runs a small service in its host, listening on `127.0.0.1:3498` only (`page-server.mjs`), and the page talks to that. Every `/api` call carries a key injected into the page's HTML (fresh per start, never written to disk), so another page on this machine can neither read the status nor start a sign-in. If the port is taken, change the `port` option; a service that cannot start only costs you the page — hooks and tools keep working.


### Shape of the web history

| Behaviour | How the plugin handles it |
|---|---|
| `date_range` is ignored (`2d` / `7d` / `30d` return the same full history) | filters client-side on `time`; `dropped` reports how many rows were cut |
| `time` is a **millisecond integer**, not a string | everything goes through `toMs`, which accepts both |
| every row carries `session_id` | the ledger `session` uses it, so Qoder sessions line up with the native ones in Usage → Sessions |
| most rows are `kind: "Not Charged"` (`credits: 0`, `original_credits` holds the reference value) | tokens are derived on the **original** basis, otherwise those rows have `basis = 0` and would be dropped entirely |
| `cost` is the charged USD, `original_cost` the reference price | the ledger prefers `cost` and only falls back when it is missing, so free calls are not booked as spend |

## MCP tools

Magpie exposes these on its MCP server at `/mcp/magpie/tools`, named `<plugin-short-name>_<tool>`:

| Tool | Purpose |
|---|---|
| `magpie-qoder-usage_login` | Open a dedicated browser, sign in to qoder.com, save the web session cookie, and backfill the last N days of credit history |
| `magpie-qoder-usage_usage` | Fetch Qoder usage (or read an offline JSON file), infer prompt / output tokens, and append per-request records to `usage.jsonl` |
| `magpie-qoder-usage_estimate` | Estimate prompt / output tokens from credits, h and output tokens; applies the historical multiplier when `model` is given |
| `magpie-qoder-usage_calibrate` | Re-calibrate A/B/C from 3+ SSE probes; if probes used another model, pass `model` to normalize back to the Flash baseline |

All four accept `format: markdown | json` (default `markdown`).

### `magpie-qoder-usage_login`

Arguments are listed under [Web sign-in](#web-sign-in). Once signed in, the cookie lives in `~/.qoder-usage/cookie.txt` and the `usage` tool plus the gateway hook pick it up automatically.

### `magpie-qoder-usage_usage`

| Argument | Type | Default | Description |
|---|---|---|---|
| `days` | number | plugin option (30) | Number of calendar days to include; `days=1` starts at today 00:00, `days=7` at 00:00 six days ago; `inputFile` is filtered by this window too |
| `basis` | `original` \| `credits` | `credits` | Credits basis; token inference always uses paid credits, `original` only changes the list-price columns |
| `includeLocal` | boolean | `true` | Scan local Qoder sessions to calibrate h |
| `inputFile` | string | none | Offline mode: read a saved API JSON file |
| `report` | boolean | `true` | Write to Magpie's `usage.jsonl` |
| `modelFactors` | object | none | Override multipliers relative to Qwen3.8-Flash, e.g. `{"Qwen4-Max-Preview":4}` |

### `magpie-qoder-usage_estimate`

| Argument | Type | Default | Description |
|---|---|---|---|
| `credits` | number | required | Credits amount |
| `hitRate` | number | `0.98` | Cache hit rate h |
| `outputTokens` | number | `0` | Total output tokens |
| `model` | string | none | Model name, e.g. `Qwen4-Max-Preview`; applies the multiplier for `at` |
| `at` | ISO / millis | now | Request time, used to pick the multiplier during a limited-time discount |
| `modelFactor` | number | none | Explicit multiplier relative to Flash; takes precedence over `model` |
| `factor` | number | none | Alias of `modelFactor` |

### `magpie-qoder-usage_calibrate`

| Argument | Type | Default | Description |
|---|---|---|---|
| `probes` | array | required | Probes: `{case?, prompt, cached?, completion, credits}` |
| `model` | string | `Qwen3.8-Flash` | Model used for probes; credits are normalized back to Flash |
| `at` | ISO / millis | now | Probe timestamp used to pick the multiplier in effect at that time |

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

## CLI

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
| `base` | `https://qoder.com` | API base URL; `https://qoder.com.cn` pins the China site |
| `site` | `auto` | `auto` / `cn` / `intl`: which site to read first. `auto` starts from the site of the saved web session, then the China one |
| `authKey` | none | Pin one entry of `plugin-auth.json` (e.g. `qoder`, `qoder-cn`) |
| `days` | `30` | Default window in days |
| `pageSize` | `200` | Page size |
| `maxPages` | `50` | Maximum pages to fetch |
| `basis` | `credits` | `credits` (paid) or `original` (list price) |
| `localDir` | auto | Read a single local dir; by default both `~/.qoder/projects` and `~/.qoder-cn/projects` |
| `localDirs` | `[]` | Multiple dirs, see the example below |
| `noLocal` | `false` | Set to `true` to skip local scanning |
| `defaultHitRate` | `0.98` | h when no local data is available |
| `outputPerMessage` | `[150, 1300]` | Empirical per-message output token range |
| `modelFactors` | `{}` | Override multipliers relative to Flash, e.g. `{"Qwen4-Max-Preview":4}` |
| `reportToUsage` | `true` | Write Qoder usage into `usage.jsonl` |
| `autoImport` | `true` | Let the gateway hook import periodically |
| `intervalMinutes` | `5` | Auto-import interval in minutes |
| `port` | `3498` | Port of the plugin page's local service (loopback only; change it when taken) |
| `usageLog` | auto | Explicit `usage.jsonl` path (default `<config dir>/usage.jsonl`) |

`localDirs` example:

```json
[
  "D:/qoder/projects",
  { "dir": "D:/qoder-cn/projects", "agent": "qoder-cn", "provider": "qoder-cn" }
]
```

> With the existing Qoder plugin signed in, `cookieFile` is unnecessary. Use it (or `inputFile`) only when detailed history is unreadable and you need token inference.
>
> **A web session belongs to one site**: `~/.qoder-usage/cookie.txt` holds a session from either `qoder.com` or `qoder.com.cn`. After signing in, the plugin records which one in `cookie-site.txt` and reads that site first next time. To cover the other edition you have to sign in there too (which overwrites `cookie.txt`).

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
- **prompt tokens come directly from local `context_usage_ratio × 1M`**; only API-only rows are inferred from paid credits;
- `credits` is the discounted/paid amount and `original_credits` is the pre-discount list price. When inferring from `original_credits`, `factor` must be scaled by `original_credits / credits`; otherwise promo rows are overstated (e.g. Qwen4's 5× discount);
- output tokens cannot be uniquely derived from credits. When local prompt is available, they are solved from the residual `credits − input cost` at that model's price; without a reliable price they are set to 0;
- `h` is derived from the measured input price of small-output samples, falling back to `0.98`;
- `factor` priority: explicit `modelFactors` > local measurement > built-in measured table (`Sonus: 200`) > official multiplier ÷ 0.1;
- models with neither an official multiplier nor measured samples are marked uncalibrated; their output is excluded from token totals instead of being treated as Flash.

### billable and cost

Per Qoder's docs, `billable` tells whether a request counts toward the user's Credits usage; `credits` is the discounted amount and `original_credits` the list price.

- Only `billable: true` requests count toward paid credits / cost;
- `billable: false` rows are usually plan-included/free models; their credits are reference only, reported separately as plan-included credits and never written to the ledger's `cost`;
- token stats still include those requests (they did consume model resources), but they incur no cost.

### Official reference multipliers

Qoder's "Credits usage reference coefficient" uses 1× as its baseline, while this project calibrates against Qwen3.8-Flash at `0.1×`:

```text
factor(model vs. Flash) = official multiplier ÷ 0.1
Flash-equivalent credits = credits ÷ factor
```

The plugin ships the official table and picks the multiplier **as of each request's timestamp**, so limited-time discounts and price changes are reproduced correctly:

| Model | Multiplier | Notes |
|---|---:|---|
| Qwen4-Max-Preview (formerly QoDuck) | `0.5×` → `0.1×` | the 20% promo `0.1×` from 11-11, still `0.1×` today; a different model from Qwen4-Max |
| Qwen4-Max | `0.5×` → `0.1×` → `0.4×` | `0.1×` from 11-11; `0.4×` from 11-16 |
| Qwen3.8-Max / DeepSeek-V4-Pro / Auto | `0.5×` | |
| Qwen3.8-Flash / DeepSeek-Flash / GLM-5.3-Flash etc. | `0.1×` | Calibration baseline |
| GLM-5.3 / Kimi-K2.8-Preview | `0.8×` | |
| Kimi-K3.1-Pro | `1.0×` | |
| Step-5-Preview | `0.3×` | |
| Sonus | `8×` | Raised from `3.2×` on 2026-09-21; `80×` relative to Flash. Measured per-token ratio is `200×` — see below |

> To override a built-in multiplier, use `modelFactors` with values **relative to Flash**; e.g. `{"Qwen4-Max-Preview":4}` equals `0.4×`.

### ⚠️ Official multipliers ≠ actual per-token price

Qoder's docs state that the reference coefficient "compares Credits consumption across models for the same kind of task and **does not represent a fixed Credits deduction per message**."

Measured on ~23k real local sessions (using only requests with tiny outputs, where credits are almost entirely input cost):

| Model | Official | Measured vs. Flash | Difference |
|---|---:|---:|---|
| Qwen4-Max-Preview | `0.1×` | `0.56×` | nominal `1×`, actually 56% more expensive |
| Qwen4-Max | `0.4×` | `1.15×` | nominal `4×`, actually only 15% more |
| DeepSeek-Flash | `0.1×` | `0.72×` | actually 28% cheaper |
| Qwen3.8-Max | `0.5×` | `13.0×` | nominal `5×`, actually 13× more |
| Sonus | `8×` | `200×` | nominal `80×`, actually ~`200×` — off by 2.5× |

Sonus has a sample that can be cross-checked: in the 11-13 Sonus session, local `context_usage_ratio × 1M` measured **5.136M** prompt and **807.7** credits, while the web recorded **847.7** credits for the same session. Inverting at `80×` gives **12.98M** prompt (+153%); at `200×` it gives **5.17M** (+0.7%). So Sonus tokens are converted at `200×`, while the official `8×` is kept for display.

So the plugin uses a **two-track** approach:

1. **With local session data (default):** group by `model + multiplier at the time`, measure each model's median unit price relative to Flash on small-output requests, then convert. Overall deviation in the measured window is **0.0%**, versus **+126%** using official multipliers alone.
2. **Web/API-only data:** use the built-in measured table `MODEL_TOKEN_FACTOR` (currently only `Sonus: 200`), and fall back to the official table for the rest, labelling the result as approximate.

Effects:

- the per-model table gains a **Multiplier** column, showing `0.1× → 0.4×` across price changes;
- each row's prompt tokens are converted with its own multiplier instead of a single Flash coefficient;
- `h` is derived from **Flash-equivalent credits**, or directly from the observed unit price when available;
- `magpie-qoder-usage_estimate` accepts `model` (and optional `at`) to apply the multiplier in effect at that time.

## Data, deduplication and migration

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
| `model` | `qfmodel` → `Qwen3.8-Flash`, `dfmodel` → `DeepSeek-Flash`, `smodel` → `Sonus`, etc.; `qmodel_latest` is the "current default model" alias and resolves by request time: `Qwen4-Max-Preview` before 2026-11-16, `Qwen4-Max` after |
| `in` / `cache_read` / `out` | Inferred from `credits` + `context_usage_ratio` (local) or a per-operation output prior (web), plus the model multiplier |
| `cost` | The API's charged `cost` for web rows, otherwise `credits × $0.009523` |
| `session` | Qoder's own `sessionId` for local rows; web rows use the API's `session_id`, or `qoder-api-<cli\|ide>-<date>` when it is missing |

Local data is per-request, the web history is per-operation. The hook prefers local rows; only when no local usage is available does it fall back to the web history. Web rows are matched against the ledger by `session + t + model` and skipped when that call already exists.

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

Reading the **credit history** does need one [web sign-in](#web-sign-in): those `dt-` / `jt-` tokens can only read quota, and the history endpoint answers 401.

**Q: Credits history is unreadable. What now?**

Run `magpie-qoder-usage_login` first. Without a web session the tool falls back to the quota endpoint; `inputFile` still works for offline token inference.

**Q: Why are Qoder prompt tokens in the hundreds of millions?**

Because every agent turn re-sends the whole context, and 98% of it hits cache. The web history has one row per *operation*, and one operation may contain dozens of turns, so `cache_read` accumulates to very large numbers — that replay really happened, it is not double counting. Output has no per-turn data, so it gets a per-operation prior and comes out low.

**Q: Why don't Qoder calls show up in Usage → Context?**

That tab only shows request bodies that passed through the Magpie gateway. Direct Qoder client calls have no body to reconstruct. Route Qoder through Magpie's Qoder provider if you need context data.

**Q: Will records be double counted?**

Not by default: records are deduplicated by `rid` before writing, and web rows are also matched by `session + t + model` against existing ledger rows. Older versions may have already written both sources once; that needs a one-time manual cleanup, after which no duplicate is appended.

**Q: Does it support both Qoder international and China editions?**

Yes. Both `~/.qoder/projects` and `~/.qoder-cn/projects` are scanned by default, recorded as `agent` `qoder` and `qoder-cn` respectively.

`plugin-auth.json` may hold both entries at once (both editions signed in). The plugin keeps **both** and tries each site: the one with a saved web session first, then the China site; `base` / `site` / `authKey` pin it. Rows take the `agent` / `provider` of the site that actually answered, so Qoder CN is never filed as the international build.

> Known limit: the credits-history endpoint rejects the plugin's `dt-` / `jt-` tokens (always 401), so **detailed history needs a web session**; quota reads fine through opencode-qoder-auth.

## Privacy and security

- **Cookies stay on this machine.** Web sign-in saves the session cookie to `~/.qoder-usage/cookie.txt` (mode `0600`), used only for local calls to Qoder. It is never logged, never returned from a tool, never uploaded. `cookie.txt` is git-ignored — **never commit it or paste it into an issue**.
- **No cookies by default.** Without a sign-in the plugin only uses the login in `plugin-auth.json` for quota, and parses local sessions on disk.
- **Your daily browser is never touched.** Sign-in uses a dedicated profile at `~/.qoder-usage/browser`; the main browser profile is not read.
- **No local data uploaded.** Local sessions are parsed on disk only and are never sent to a third party.
- **Host privileges.** The plugin runs inside Magpie's host with host privileges. Only install code you trust.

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
