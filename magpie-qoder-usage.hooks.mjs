// Gateway hook: keeps Qoder's local usage merged into magpie's own ledger
// (usage.jsonl), so the Usage page's Overview, Requests and Sessions count
// it beside the gateway's calls. It adds no page and no panel.
//
// The importer reads only the token/credit fields the Qoder CLI and IDE
// already write under ~/.qoder/projects and ~/.qoder-cn/projects. It never
// sends anything, and it needs no sign-in: the tool's quota reads still use
// the existing Qoder plugin's login.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { _qoderUsage } from './index.mjs';

const here = dirname(fileURLToPath(import.meta.url));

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

async function run() {
  if (running) return;
  running = true;
  try {
    const config = _qoderUsage.normalizeConfig(options);
    if (!config.autoImport || !config.reportToUsage || config.noLocal) return;
    const scan = _qoderUsage.scanAllLocalUsage(config, 0, Date.now(), null, {
      hitRate: config.defaultHitRate,
    });
    const records = scan.rows.length
      ? _qoderUsage.localUsageRecords(scan.rows, {
          hitRate: _qoderUsage.scanHitRate(scan, config),
          modelFactors: config.modelFactors,
          observed: scan.observed,
        })
      : [];
    const result = await _qoderUsage.importUsageRecords(records, {
      directory: process.cwd(),
      logPath: config.usageLog || '',
    });
    if (result.imported || result.migrated) {
      const bits = [];
      if (result.imported) bits.push(`added ${result.imported} Qoder usage records`);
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
