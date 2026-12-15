// Gateway hook: keeps Qoder's usage merged into magpie's own ledger
// (usage.jsonl), so the Usage page's Overview, Requests and Sessions count
// it beside the gateway's calls. It adds no page and no panel.
//
// Two sources, in this order:
//   1. the local session files under ~/.qoder/projects and ~/.qoder-cn/projects,
//      one row per request; this is the most precise source and also carries
//      the real session id;
//   2. the web credits history (needs a Cookie saved by the `login` tool), for
//      Qoder 1.1.86+ sessions that no longer write message.usage.
// Only one of them is imported per run. The web history is an operation-level
// summary of the same calls the local scan sees request by request, so
// importing both would count the same usage twice.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { _qoderUsage } from './index.mjs';

const here = dirname(fileURLToPath(import.meta.url));

// The web history is a rolling account summary; 2 days covers the gap
// between runs (and a run that failed) without re-walking 30 days every 5
// minutes. The `login` tool does the full backfill once.
const WEB_DAYS = 2;

let packageName = '';
let packageOptions = {};
try {
  const own = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'));
  packageName = own.name || '';
  packageOptions = own.magpie?.options || {};
} catch {}

// matchSpec is this package's name, or the short names the Plugins page and
// a folder install write.
function matchSpec(spec) {
  const raw = String(spec || '').trim();
  if (!raw) return false;
  const pathLike =
    raw.startsWith('/') ||
    raw.startsWith('.') ||
    raw.startsWith('~') ||
    raw.startsWith('file:') ||
    /^[a-zA-Z]:[\\/]/.test(raw);
  if (pathLike) {
    let p = raw.replace(/^file:\/\//, '').replace(/^file:/, '');
    if (p === '~' || p.startsWith('~/')) p = join(homedir(), p === '~' ? '' : p.slice(2));
    try {
      return resolve(p).toLowerCase() === here.toLowerCase();
    } catch {
      return false;
    }
  }
  let clean = raw.split('#')[0];
  if (!clean.includes('://')) {
    const at = clean.lastIndexOf('@');
    if (at > 0) clean = clean.slice(0, at);
  }
  const names = new Set([packageName, packageName.replace(/^@[^/]+\//, ''), 'qoder-usage'].filter(Boolean));
  return names.has(clean) || names.has(clean.split(/[/:]/).filter(Boolean).pop() || '');
}

// readOptions reads this plugin's options from magpie's plugins.json, as the
// host writes them, before the first request arrives.
function readOptions() {
  const cfg = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  const candidates = [join(process.cwd(), 'plugins.json'), join(cfg, 'magpie', 'plugins.json')];
  for (const file of candidates) {
    let list;
    try {
      list = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    const me = (list.plugins || []).find((p) => matchSpec(p?.spec));
    if (me) return me.options || {};
  }
  return null;
}

let options = { ...packageOptions, ...(readOptions() || {}) };
let running = false;
let lastWebError = '';

// webRecords returns the credits-history records, or null when there is no
// Cookie or the request fails. A failure here is not fatal: the local scan
// below still covers older sessions.
async function webRecords(config) {
  // 两个站点（国际 / 国内）都试：网页 Cookie 只在自己那个站点上有效，
  // 只读首选站点会把另一个账号的历史整个漏掉。
  let lastErr = null;
  for (const site of _qoderUsage.qoderAccountSites(config, process.cwd())) {
    if (!_qoderUsage.tryResolveCookie({ ...config, base: site.base })) continue;
    try {
      // 接口的 date_range 不生效，只能靠客户端按时间过滤；把 page_size 提到 1000
      // （接口接受）后一次只要 2 个请求，5 分钟一轮也不心疼。
      const web = await _qoderUsage.webHistoryRecords(
        { ...config, base: site.base, pageSize: 1000 },
        { days: WEB_DAYS, agent: site.agent, provider: site.agent },
      );
      if (web?.records?.length) {
        lastWebError = '';
        return web.records;
      }
    } catch (err) {
      lastErr = lastErr || err;
    }
  }
  if (lastErr) {
    const message = lastErr?.message || String(lastErr);
    // An expired Cookie would otherwise print the same line every cycle.
    if (message !== lastWebError) {
      lastWebError = message;
      console.error(`magpie-qoder-usage: web history unavailable, using local scan: ${message}`);
    }
  }
  return null;
}

async function run() {
  if (running) return;
  running = true;
  try {
    const config = _qoderUsage.normalizeConfig(options);
    if (!config.autoImport || !config.reportToUsage || config.noLocal) return;

    let via = 'local';
    // Local rows are per request and carry the exact context ratio; use them
    // first. Only when the current Qoder version has no local usage left do
    // we fall back to the account-level web history.
    const scan = _qoderUsage.scanAllLocalUsage(config, 0, Date.now(), null, {
      hitRate: config.defaultHitRate,
    });
    let records = scan.rows.length
      ? _qoderUsage.localUsageRecords(scan.rows, {
          hitRate: _qoderUsage.scanHitRate(scan, config),
          modelFactors: config.modelFactors,
          observed: scan.observed,
        })
      : [];
    if (!records.length) {
      records = (await webRecords(config)) || [];
      via = 'web';
    }

    const result = await _qoderUsage.importUsageRecords(records, {
      directory: process.cwd(),
      logPath: config.usageLog || '',
      refresh: true,
      sourceKind: via,
    });
    if (result.imported || result.updated || result.relabeled || result.migrated) {
      const bits = [];
      if (result.imported) bits.push(`added ${result.imported} Qoder usage records from ${via}`);
      if (result.updated) bits.push(`corrected ${result.updated} Qoder usage records`);
      if (result.relabeled) bits.push(`relabelled ${result.relabeled} older Qoder model names`);
      if (result.migrated) bits.push(`made ${result.migrated} older reported records local`);
      console.log(`magpie-qoder-usage: ${bits.join('; ')} (${result.log})`);
    }
  } catch (err) {
    console.error(`magpie-qoder-usage: import failed: ${err?.message || err}`);
  } finally {
    running = false;
  }
}

let timer = null;
function schedule() {
  if (timer) clearInterval(timer);
  const config = _qoderUsage.normalizeConfig(options);
  const every = Math.max(1, config.intervalMinutes) * 60_000;
  timer = setInterval(run, every);
  timer.unref?.();
}

// A few seconds after magpie's start, as the other importers do, so the
// Usage page can be opened before the first scan finishes.
const first = setTimeout(run, 4000);
first.unref?.();
schedule();

// Gateway hooks run on requests; this one changes no request. An options
// save usually restarts the host, but when it doesn't, the next request's
// options keep the importer current.
export async function onRequest(_body, ctx) {
  if (ctx?.options) {
    const before = _qoderUsage.normalizeConfig(options).intervalMinutes;
    options = { ...options, ...ctx.options };
    if (_qoderUsage.normalizeConfig(options).intervalMinutes !== before) schedule();
  }
  return undefined;
}

export async function onResponse() {}
