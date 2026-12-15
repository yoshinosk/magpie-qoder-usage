#!/usr/bin/env bun
/**
 * Magpie tool plugin: Qoder usage + token inference
 * ------------------------------------------------------------------
 * 把原来的 stats.js 做成 Magpie 插件：
 *   - magpie-qoder-usage_usage       拉 Qoder 用量接口 / 离线 JSON，推断 token
 *   - magpie-qoder-usage_estimate    给定 credits，估算 prompt / 输出 token
 *   - magpie-qoder-usage_calibrate   用 SSE 探针重新标定 A/B/C
 *   - 把 Qoder 的本地用量写进 Magpie 的 usage.jsonl，而不是另加面板
 *
 * 登录：复用 @magpie-community/opencode-qoder-auth 保存在
 * plugin-auth.json 里的账号；本插件不注册 provider，也不会再弹一次登录。
 *
 * 安装：
 *   magpie plugin add ./magpie-qoder-usage
 *   magpie plugin options magpie-qoder-usage '{"cookieFile":"./cookie.txt"}'
 *
 * 说明：这是一个 tool 插件，不是 provider 插件。当前 stats.js 只有 Qoder 的
 * 网页用量接口，没有 Qoder 模型推理 API 的 base URL / 签名细节，所以不能
 * 直接变成 Magpie 的供应商；工具插件可以把同样的统计能力提供给 agent。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolveQoderAuth, resolveQoderAuths, authApiHeaders, fetchQoderUsage, parseQoderUsage } from './auth.mjs';
import { captureWebCookie, clearWebCookie, readWebSite, WEB_COOKIE_FILE } from './web-login.mjs';
import { startPageService } from './page-server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/* ============================ 1. 标定常数 ============================ */

const PRICE = {
  // 三组探针在“completion 已含 reasoning”的口径下精确解，残差 0
  uncachedInput: 1 / 175000, // 5.714285714285714e-6
  cachedInput: 1 / 1400000, // 7.142857142857143e-7 = uncachedInput / 8
  output: 27 / 1400000, // 1.9285714285714285e-5 = uncachedInput × 3.375
};

const CONTEXT_WINDOW = 1e6;
const DEFAULT_HIT_RATE = 0.98;
const HIT_RATE_BAND = [0.95, 0.995];
const OUTPUT_PER_MESSAGE = [150, 1300];
const API_PATH = '/api/v1/me/usages/big_model_credits/histories';
const DEFAULT_PRICE_PER_CREDIT = 0.009523;
const USAGE_RID_PREFIX = 'qoder:';

/**
 * 标定基准倍率：A/B/C 是拿 Qwen3.8-Flash 的探针解出来的，而官方给
 * Qwen3.8-Flash 的「Credits 用量参考系数」是 0.1×。
 * 所以某个模型相对 Flash 的价格倍数 = 该模型倍率 ÷ 0.1。
 */
const BASE_MULTIPLIER = 0.1;

/**
 * 实测的「每 token 溢价」（相对 Flash），只在没有本地实测样本时兜底用。
 *
 * Sonus：官方系数 8×（= 80× Flash），但拿 11-13 那个 Sonus 会话交叉验证
 * （本地 ratio×1M 量出 5.136M prompt、807.7 credits；网页同一会话 847.7
 * credits），反推得的倍数约 193–201× Flash。用 80× 会把 prompt 放大 2.5 倍
 * （12.98M vs 5.14M）。这里取 200×，和本地实测口径对齐。
 *
 * 官方系数是「同类型任务的 credits 对比」，不是逐 token 单价（见 README），
 * 所以这两套数字并存：MODEL_MULTIPLIER 管展示与 credits 口径，
 * 本表只影响 credits → token 的折算。
 */
const MODEL_TOKEN_FACTOR = {
  Sonus: 200,
};

/**
 * Qoder 官方「Credits 用量参考系数」（相对 1× 基准）。
 * 只影响 credits ↔ token 的换算，不影响 credits 本身的统计。
 */
const MODEL_MULTIPLIER = {
  Auto: 0.5,
  'Qwen4-Max-Preview': 0.5,
  'Qwen4-Max': 0.5,
  QoDuck: 0.5,
  'Qwen3.8-Max': 0.5,
  'Qwen3.8-Flash': 0.1,
  'Qwen3.7-Max': 0.5,
  'Qwen3.7-Plus': 0.1,
  'Qwen3.6-Flash': 0.1,
  'DeepSeek-V4-Pro': 0.5,
  'DeepSeek-V4-Flash': 0.1,
  'DeepSeek-Flash': 0.1,
  'GLM-5.3': 0.8,
  'GLM-5.3-Flash': 0.1,
  // 接口里写的是没有连字符的 GLM5.3-Flash，两种拼法都要认
  'GLM5.3': 0.8,
  'GLM5.3-Flash': 0.1,
  'Kimi-K3.1-Pro': 1,
  'Kimi-K2.8-Preview': 0.8,
  'Step-5-Preview': 0.3,
  'MiniMax-M3.1-Flash': 0.1,
  // 官方 2026-09-21 起由 3.2× 调到 8×，相对 Flash 是 80×。
  // 但实测的逐 token 倍数约 200×，token 折算走 MODEL_TOKEN_FACTOR。
  Sonus: 8,
};

/**
 * 限时折扣 / 调价：按请求时间取当时的倍率（时间用 +08:00）。
 * Qwen4-Max-Preview 和 Qwen4-Max 是两个不同的模型：
 *   - Qwen4-Max-Preview（原匿名 QoDuck）：11-11 起限时 0.1×，之后不再作为默认模型；
 *   - Qwen4-Max：11-11 起 0.1×，11-16 起 0.4×。
 * Qwen4-Max 的 0.4× 按 11-16 00:00 起算（本项目口径：从 11 月 16 号开始的
 * 调用都算 Qwen4-Max、倍率 0.4；官方参考表把生效点写在 11-16 10:00，
 * 两者只差 11-16 当天 00:00–09:59 这一段）。
 * 命中不到 schedule 时回落到 MODEL_MULTIPLIER。
 */
const MULTIPLIER_SCHEDULE = {
  'Qwen4-Max-Preview': [
    { from: 0, multiplier: 0.5 },
    { from: Date.parse('2026-11-11T00:00:00+08:00'), multiplier: 0.1 },
  ],
  'Qwen4-Max': [
    { from: 0, multiplier: 0.5 },
    { from: Date.parse('2026-11-11T00:00:00+08:00'), multiplier: 0.1 },
    { from: Date.parse('2026-11-16T00:00:00+08:00'), multiplier: 0.4 },
  ],
  QoDuck: [
    { from: 0, multiplier: 0.5 },
    { from: Date.parse('2026-11-07T00:00:00+08:00'), multiplier: 0.1 },
  ],
};

/**
 * 网页 credits 历史里的 discount_factor 只用于展示折扣信息，不能当成「恢复原价」。
 * Qwen4-Max-Preview 当前实际倍率仍是 0.1×；之前把它按 0.5× 反推是错的。
 */

/** 本地会话里的模型 key → 官方显示名。 */
const MODEL_LABEL = {
  qfmodel: 'Qwen3.8-Flash',
  qmodel_38max: 'Qwen3.8-Max',
  qmodel_preview: 'Qwen3.8-Max',
  // qmodel_latest 是「当前默认模型」的别名，背后换过型号，见 MODEL_LABEL_SCHEDULE
  qmodel_latest: 'Qwen4-Max-Preview',
  qmodel_latest_preview: 'Qwen4-Max-Preview',
  qmodel_4max: 'Qwen4-Max',
  lmodel: 'QoDuck',
  dfmodel: 'DeepSeek-Flash',
  dmodel: 'DeepSeek-V4-Pro',
  gfmodel: 'GLM-5.3-Flash',
  gmodel: 'GLM-5.3',
  smodel: 'Sonus',
};

/**
 * 模型别名也会随时间变。Qoder 客户端从 11 月中旬起把请求的 model 写成
 * `qmodel_latest`（不再写具体型号），它背后的默认模型在 2026-11-16 从
 * Qwen4-Max-Preview 换成了 Qwen4-Max。固定映射会把 11-16 之后的所有调用
 * 都算成 Preview（倍率 0.1×），所以别名要按请求时间解析。
 */
const MODEL_LABEL_SCHEDULE = {
  qmodel_latest: [
    { from: 0, label: 'Qwen4-Max-Preview' },
    { from: Date.parse('2026-11-16T00:00:00+08:00'), label: 'Qwen4-Max' },
  ],
};

/* ============================ 2. 通用工具 ============================ */

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const round = (n, d = 4) => Math.round(n * 10 ** d) / 10 ** d;
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

function toMs(v) {
  if (v == null) return 0;
  if (typeof v === 'number') return v > 1e12 ? v : v * 1000;
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n * 1000;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : 0;
}

function dayKeyOf(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function timeText(ts) {
  if (!ts) return '-';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 统计窗口按「自然日」切，而不是滚动 24 小时。
 * days=1 从今天 00:00 起算，days=7 从 6 天前 00:00 起算。
 * 滚动窗口会把第 8 天的白天算进「7 天」，同一个筛选在一天里越晚查数字越小，
 * 这正是之前 7 天/30 天看起来对不上的原因之一。
 */
function windowStartOf(days, now = Date.now()) {
  const n = Math.max(1, Number(days) || 1);
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime() - (n - 1) * 864e5;
}

function fmtInt(n) {
  return Math.round(Number(n) || 0).toLocaleString('en-US');
}

function fmtYi(n) {
  const v = Number(n) || 0;
  if (Math.abs(v) >= 1e8) return `${(v / 1e8).toFixed(2)} 亿`;
  if (Math.abs(v) >= 1e4) return `${(v / 1e4).toFixed(1)} 万`;
  return String(Math.round(v));
}

const width = (s) => [...String(s)].reduce((w, c) => w + (/[\u4e00-\u9fff\uff00-\uffef]/.test(c) ? 2 : 1), 0);
const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - width(s)));
const lpad = (s, n) => ' '.repeat(Math.max(0, n - String(s).length)) + String(s);

/* ============================ 3. Cookie ============================ */

const INVISIBLE = /[\u00A0\u200B-\u200D\u2060\uFEFF]/g;

function stripQuotes(v) {
  return String(v)
    .replace(/\\?["']+\s*$/g, '')
    .replace(/^\\?["']+/g, '')
    .trim();
}

/**
 * 从纯 Cookie、`Cookie: ...` 头、Copy as cURL 等形态里抠出 Cookie 值。
 * 和 stats.js 的逻辑一致，但剥离了 CLI 的提示输出。
 */
function extractCookieString(raw) {
  let s = String(raw).replace(/\r/g, '\n');
  s = s.replace(/\^\s*\n/g, ' ').replace(/[`\\]\s*\n/g, ' ');
  s = s
    .split('\n')
    .map((t) => t.trim().replace(/\^$/, '').trim())
    .filter(Boolean)
    .join(' ');
  if (/\^["&$|<>]/.test(s)) s = s.replace(/\^(.)/g, '$1');

  const headerMatch = /(?:^|[\s"'])cookie\s*:\s*([^]*?)(?=\s+-h\s|\s+--[a-z]|\s+-b\s|\s+-u\s|$)/i.exec(s);
  if (headerMatch && /[=;]/.test(headerMatch[1])) return stripQuotes(headerMatch[1]);

  const flagMatch = /(?:^|\s)(?:-b|--cookie)\s+"?([^"]+)"?/i.exec(s);
  if (flagMatch && /[=;]/.test(flagMatch[1])) return stripQuotes(flagMatch[1]);

  return stripQuotes(s);
}

function normalizeCookie(text) {
  const cookieText = extractCookieString(text);
  const kept = [];
  const seen = new Set();

  for (const seg of cookieText.split(';')) {
    const item = stripQuotes(seg.replace(INVISIBLE, '').replace(/\s+/g, ' ').trim());
    if (!item || !item.includes('=')) continue;
    let bad = false;
    for (let i = 0; i < item.length; i++) {
      if (item.charCodeAt(i) > 255) {
        bad = true;
        break;
      }
    }
    if (bad) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    kept.push(item);
  }

  const cookie = kept.join('; ');
  if (!cookie) throw new Error('未能从 cookieFile / QODER_COOKIE 中解析出 Cookie（没有 k=v 片段）');
  return cookie;
}

function resolveCookie(config) {
  if (config.cookie) return normalizeCookie(config.cookie);
  if (process.env.QODER_COOKIE) return normalizeCookie(process.env.QODER_COOKIE);

  if (config.cookieFile) {
    try {
      return normalizeCookie(fs.readFileSync(config.cookieFile, 'utf8'));
    } catch (err) {
      throw new Error(`读取 Cookie 文件失败：${config.cookieFile}\n${err.message}`);
    }
  }

  const candidates = [
    // 网页登录（login 工具 / hooks）保存的会话，比手动 cookie.txt 更新更及时
    WEB_COOKIE_FILE,
    path.join(__dirname, 'cookie.txt'),
    path.join(__dirname, '..', 'cookie.txt'),
    path.join(process.cwd(), 'cookie.txt'),
    path.join(os.homedir(), '.qoder', 'cookie.txt'),
  ].filter(Boolean);

  for (const f of candidates) {
    try {
      const text = fs.readFileSync(f, 'utf8');
      return normalizeCookie(text);
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw new Error(`读取 Cookie 文件失败：${f}\n${err.message}`);
    }
  }

  throw new Error(
    [
      '缺少 Qoder Cookie。',
      '设置插件选项 cookieFile，或环境变量 QODER_COOKIE：',
      '  magpie plugin options magpie-qoder-usage \'{"cookieFile":"./cookie.txt"}\'',
      'Cookie 是高敏凭据：不要把它写进日志或提交到仓库。',
    ].join('\n'),
  );
}

/* ============================ 4. 取数 ============================ */

function apiHeaders(cookie, base = 'https://qoder.com') {
  return {
    Cookie: cookie,
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Referer: `${base}/account/usage`,
    'x-requested-with': 'XMLHttpRequest',
  };
}

async function fetchHistories(config, headers, days, signal) {
  const rows = [];
  const seen = new Set();
  const startedAt = Date.now();
  let meta = {};
  let page = 1;
  let pagesRead = 0;

  for (let i = 0; i < config.maxPages; i++) {
    pagesRead += 1;
    const url = new URL(API_PATH, config.base);
    url.searchParams.set('page', String(page));
    url.searchParams.set('page_size', String(config.pageSize));
    if (days > 0) url.searchParams.set('date_range', `${days}d`);

    let res;
    try {
      res = await fetch(url, { headers, signal });
    } catch (err) {
      throw new Error(`请求 Qoder 接口失败：${url.href}\n${err.message}`);
    }

    if (res.status === 401 || res.status === 403) {
      throw new Error(
        [
          `Qoder 接口返回 HTTP ${res.status}：登录或 Cookie 无效/已过期。`,
          '如果刚在 Magpie 里登录过，这是正常的：job token 只能读额度，网页 credits 历史仍需要网页会话。',
          '重新登录 https://qoder.com/account/usage ，F12 → Network → 任选 /api/v1/ 请求 → Copy as cURL，',
          '把 Cookie 行保存到 cookie.txt，然后重载插件。',
        ].join('\n'),
      );
    }
    if (!res.ok) throw new Error(`Qoder 接口返回 HTTP ${res.status}：${url.href}`);

    let json;
    try {
      json = await res.json();
    } catch (err) {
      throw new Error(`Qoder 接口返回不是合法 JSON：${url.href}\n${err.message}`);
    }
    if (!Array.isArray(json.data)) throw new Error('Qoder 接口返回格式异常：缺少 data 数组');

    for (const row of json.data) {
      const key = [row.time, row.begin_at, row.credits, row.original_credits, row.model_category, row.operation].join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(row);
    }

    meta = json.page_result || meta;
    const total = Number(meta.total_size) || 0;
    if (total && rows.length >= total) break;
    if (!meta.next_page || Number(meta.next_page) <= page) break;
    if (meta.last_page && page >= Number(meta.last_page)) break;

    page = Number(meta.next_page);
    await new Promise((r) => setTimeout(r, 120));
  }

  const total = Number(meta.total_size) || 0;
  // 分页到上限但还有下一页 / 总数没收齐，必须在结果里提示，不能静默截断
  const truncated = Boolean((total && rows.length < total) || (pagesRead >= config.maxPages && meta.next_page));

  // 接口的 date_range 参数实际不生效（实测 2d / 7d / 30d 返回同一批全量历史），
  // 时间窗只能在客户端过滤。时间缺失的行保留，宁可多算也不静默丢数据。
  let picked = rows;
  let dropped = 0;
  const windowStart = days > 0 ? windowStartOf(days, startedAt) : 0;
  if (days > 0) {
    picked = rows.filter((r) => {
      const t = toMs(r.time);
      return !t || t >= windowStart;
    });
    dropped = rows.length - picked.length;
  }

  return {
    rows: picked,
    meta,
    elapsedMs: Date.now() - startedAt,
    source: 'api',
    truncated,
    total: total || rows.length,
    dropped,
    windowStart,
    windowEnd: Date.now(),
  };
}

// qoderAccountSites lists the web sites to try, preferred first. Both builds
// keep their own login in plugin-auth.json (qoder / qoder-cn) and a user may
// hold both, so the plugin must not stop at the first one: a qoder-cn account
// can only read qoder.com.cn, and filing its rows under the international
// agent is exactly how Qoder CN went missing.
//
// Precedence: an explicit `base` option (anything but the default) → the
// `authKey` option → the `site` option ('cn' / 'intl') → whichever build is
// signed in, China first. With no login at all, the option's own base is the
// only candidate.
function qoderAccountSites(config = {}, directory = '') {
  const explicitBase = config.base && config.base !== 'https://qoder.com' ? config.base : '';
  // 'auto' starts from the build whose web session is saved (a qoder.com.cn
  // cookie reads nothing on qoder.com), then China. An explicit `site` wins.
  const configured = config.site === 'cn' || config.site === 'intl' ? config.site : '';
  const accounts = resolveQoderAuths(directory, {
    prefer: configured || readWebSite() || 'auto',
    authKey: config.authKey,
  });
  // An explicit base pins one site: offering the other account under the same
  // base would file its rows under the wrong agent.
  const picked = explicitBase ? accounts.slice(0, 1) : accounts;
  const out = picked.map((a) => {
    const base = explicitBase || a.apiBase;
    return {
      key: a.key,
      auth: a.auth,
      tokens: a.tokens,
      base,
      openapi: a.openapi,
      agent: /qoder\.com\.cn/i.test(base) ? 'qoder-cn' : 'qoder',
    };
  });
  if (!out.length) {
    const base = explicitBase || config.base || 'https://qoder.com';
    const cn = /qoder\.com\.cn/i.test(base);
    out.push({
      key: '',
      auth: null,
      tokens: [],
      base,
      openapi: cn ? 'https://openapi.qoder.com.cn' : 'https://openapi.qoder.sh',
      agent: cn ? 'qoder-cn' : 'qoder',
    });
  }
  return out;
}

function qoderSiteOf(config = {}, directory = '') {
  return qoderAccountSites(config, directory)[0];
}

async function fetchForTool(config, directory, days, signal) {
  const sites = qoderAccountSites(config, directory);
  let lastErr = null;
  let sawToken401 = false;
  for (const site of sites) {
    // 现有 Qoder 插件的 deviceToken / access 先试 credits 历史
    for (const token of site.tokens) {
      try {
        const data = await fetchHistories(
          { ...config, base: site.base },
          authApiHeaders(token, site.base),
          days,
          signal,
        );
        return { ...data, agent: site.agent, provider: site.agent, authKey: site.key };
      } catch (err) {
        lastErr = err;
        if (err?.status === 401 || err?.status === 403) sawToken401 = true;
      }
    }
    // 历史接口不接受现有登录时，再试该站点的网页 Cookie。
    // cookie 属于哪个站点，就用哪个 base——否则同一份会话读另一方会 401。
    try {
      const cookieConfig = { ...config, base: site.base };
      const cookie = tryResolveCookie(cookieConfig);
      if (!cookie) throw new Error(`没有 ${site.base} 的网页 Cookie`);
      const data = await fetchHistories(cookieConfig, apiHeaders(cookie, site.base), days, signal);
      return { ...data, agent: site.agent, provider: site.agent, authKey: site.key, viaWeb: true };
    } catch (err) {
      lastErr = err;
    }
  }
  // 最后退到额度接口：哪个账号能读就用哪个
  for (const site of sites) {
    for (const token of site.tokens) {
      try {
        const env = await fetchQoderUsage(token, site.openapi);
        return {
          quotaOnly: true,
          quota: parseQoderUsage(env),
          authKey: site.key,
          elapsedMs: 0,
          agent: site.agent,
          provider: site.agent,
        };
      } catch (err) {
        lastErr = err;
      }
    }
  }
  const accounts = sites.filter((s) => s.tokens.length).map((s) => `${s.key} → ${s.base}`);
  throw new Error(
    [
      accounts.length
        ? `已读取现有 Qoder 插件登录（${accounts.join('，')}），但它的 token 读不了 credits 历史。`
        : '没有找到现有 Qoder 插件的登录，也没有可用的 Cookie。',
      '额度已由现有 Qoder 插件显示在「用量」页；本插件会把额度作为回退显示。',
      sawToken401
        ? '详细历史（逐条 credits / prompt / 输出）只认网页会话：在下面的站点用同一账号登录一次即可。'
        : '要看详细 token 推断，请使用 inputFile，或保留可选的 cookieFile。',
      `原始错误：${lastErr?.message || 'unknown'}`,
    ].join('\n'),
  );
}

/** 探测可用 Cookie：完全没有时返回 null，不抛错（hook 每轮都要跑，不能因为没登录就报错）。 */
function tryResolveCookie(config) {
  try {
    return resolveCookie(config);
  } catch {
    return null;
  }
}

/**
 * 用接口验一次 Cookie 是否还能读 credits 历史：只有它认这个会话才算登录成功。
 * 只取一行（pageSize=1、不限时间窗），成本可以忽略；401/403 会抛错，这里一律算失败。
 */
async function verifyWebCookie(config, cookie, { signal } = {}) {
  try {
    const probe = await fetchHistories({ ...config, maxPages: 1, pageSize: 1 }, apiHeaders(cookie, config.base), 0, signal);
    return Array.isArray(probe.rows);
  } catch {
    return false;
  }
}

/**
 * 用网页会话读账号级 credits 历史，再按和 usage 工具同一套口径折成 token。
 *
 * 这是 Qoder 1.1.86 之后唯一可行的路径：本地会话 jsonl 已经不写 usage，
 * credits 历史接口又不认插件现有的 dt-/jt- token，只剩网页 Cookie。
 * 没有 Cookie 时返回空结果而不是抛错，调用方（hook）据此回落到本地扫描。
 */
async function webHistoryRecords(
  config,
  { days = config.days, hitRate = config.defaultHitRate, modelFactors = config.modelFactors, signal, agent = 'qoder', provider = 'qoder' } = {},
) {
  const cookie = tryResolveCookie(config);
  if (!cookie) return { rows: [], records: [], stats: null, source: 'web', reason: 'no-cookie' };

  const fetched = await fetchHistories(config, apiHeaders(cookie, config.base), days, signal);
  const rows = fetched.rows || [];
  if (!rows.length) return { rows: [], records: [], stats: null, source: 'web', fetched };

  // 接口只有操作级汇总，没有逐条的 prompt/输出实测值：输出按条数给经验先验，
  // prompt 由 credits 反推——和 usage 工具走接口时完全一样的口径。
  //
  // 口径必须用 original：网页历史里绝大部分操作是「计划内未扣费」（credits=0、
  // original_credits 才是参考值），按实付算这些行 basis=0 会被整批丢掉，
  // 「用量 → 会话」就看不到 Qoder 的 token 了。buildStats 会按折扣比同步折算
  // factor，所以原始口径反推出的 token 与实付口径一致。
  const outputTokens = [
    rows.length * config.outputPerMessage[0],
    rows.length * config.outputPerMessage[1],
  ];
  const stats = buildStats(rows, { basis: 'original', hitRate, outputTokens, modelFactors });
  const records = stats.rows.map((r) => apiUsageRecordOf(r, { agent, provider })).filter(Boolean);
  return { rows, records, stats, fetched, source: 'web' };
}

function loadFromFile(file) {
  let raw;
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`读取或解析失败：${path.resolve(file)}\n${err.message}`);
  }
  const rows = Array.isArray(raw) ? raw : raw.data || [];
  return {
    rows,
    meta: Array.isArray(raw) ? { total_size: rows.length } : raw.page_result || {},
    elapsedMs: 0,
    source: 'file',
    file: path.resolve(file),
  };
}

/* ============================ 5. 本地 ratio 扫描 ============================ */

function walkJsonl(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkJsonl(p, out);
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}

function scanLocalUsage(dir, windowStart, windowEnd, signal, { hitRate = DEFAULT_HIT_RATE } = {}) {
  const files = walkJsonl(dir, []);
  const result = {
    dir,
    files: files.length,
    messages: 0,
    badLines: 0,
    ratioSum: 0,
    creditsSum: 0,
    flashCreditsSum: 0,
    promptTokens: 0,
    rows: [],
    byModel: new Map(),
  };
  if (!files.length) return result;

  for (const f of files) {
    if (signal?.aborted) break;
    let text;
    try {
      text = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (signal?.aborted) break;
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        result.badLines += 1;
        continue;
      }
      const usage = row && ((row.message && row.message.usage) || row.usage);
      if (!usage || typeof usage !== 'object') continue;

      const ratio = Number(usage.context_usage_ratio);
      if (!(ratio > 0)) continue;

      const ts = toMs(row.timestamp || row.time || (row.message && row.message.timestamp));
      if (!ts || ts < windowStart || ts > windowEnd) continue;

      const rawModel = row.model || (row.message && row.message.model) || '';
      const model = rawModel || '(未知)';
      const prompt = ratio * CONTEXT_WINDOW;
      const credits = Number(usage.credits) || 0;
      const original = Number(usage.original_credits) > 0 ? Number(usage.original_credits) : credits;
      const entrypoint = row.entrypoint || (row.message && row.message.entrypoint) || '';
      const sessionId = row.sessionId || (row.message && row.message.sessionId) || '';
      const requestId = usage.request_id || '';
      // 输出长度只用来挑「小输出」样本做单价实测，不参与 credits 计算
      const content = row.message && row.message.content;
      const outputChars = Array.isArray(content) ? JSON.stringify(content).length : 0;
      const billable = usage.billable === false ? false : usage.billable === true ? true : null;

      result.messages += 1;
      result.ratioSum += ratio;
      result.creditsSum += credits;
      result.promptTokens += prompt;
      result.rows.push({
        ts,
        sessionId,
        requestId,
        model: rawModel,
        entrypoint,
        credits,
        original,
        billable,
        ratio,
        prompt,
        outputChars,
      });

      const label = modelLabel(rawModel, ts) || model;
      if (!result.byModel.has(label)) result.byModel.set(label, { count: 0, prompt: 0, credits: 0 });
      const m = result.byModel.get(label);
      m.count += 1;
      m.prompt += prompt;
      m.credits += credits;
    }
  }

  // 用本地样本实测各模型的输入单价，再折算 Flash 等效 credits
  result.observed = estimateObservedRates(result.rows, { hitRate });
  const factorOf = makeFactorResolver({ observed: result.observed });
  for (const row of result.rows) {
    row.factor = factorOf(row.model, row.ts);
    row.flashCredits = row.factor > 0 ? row.credits / row.factor : row.credits;
    result.flashCreditsSum += row.flashCredits;
  }
  return result;
}

// localDirsOf lists the local Qoder stores to read: the user's localDir /
// localDirs when set, else both Qoder builds, as magpie itself names them
// (qoder and qoder-cn). A row imported from a store carries its agent and
// provider so that the Usage page groups it under the Qoder agent and its
// native sessions.
function localDirsOf(config = {}) {
  const out = [];
  const add = (dir, agent, provider) => {
    if (!dir) return;
    const homeDir = os.homedir();
    const expanded =
      dir === '~' ? homeDir : String(dir).startsWith('~/') ? path.join(homeDir, String(dir).slice(2)) : dir;
    out.push({ dir: expanded, agent: agent || 'qoder', provider: provider || agent || 'qoder' });
  };
  if (config.localDir) add(config.localDir, 'qoder', 'qoder');
  for (const item of Array.isArray(config.localDirs) ? config.localDirs : []) {
    if (typeof item === 'string') add(item, 'qoder', 'qoder');
    else if (item && typeof item === 'object' && item.dir) {
      add(item.dir, item.agent || 'qoder', item.provider || item.agent || 'qoder');
    }
  }
  if (!out.length) {
    const home = os.homedir();
    add(process.env.QODER_CONFIG_DIR || path.join(home, '.qoder'), 'qoder', 'qoder');
    add(process.env.QODERCN_CONFIG_DIR || path.join(home, '.qoder-cn'), 'qoder-cn', 'qoder-cn');
  }
  const projects = (dir) => (path.basename(path.normalize(dir)) === 'projects' ? dir : path.join(dir, 'projects'));
  return out.map((x) => ({ ...x, dir: projects(x.dir) }));
}

// scanAllLocalUsage reads every local store as one set of rows, so token
// inference and the import both see Qoder and Qoder CN together.
function scanAllLocalUsage(config, windowStart, windowEnd, signal, { hitRate = DEFAULT_HIT_RATE } = {}) {
  const sources = localDirsOf(config);
  const result = {
    dir: sources.map((s) => s.dir).join(';'),
    files: 0,
    messages: 0,
    badLines: 0,
    ratioSum: 0,
    creditsSum: 0,
    flashCreditsSum: 0,
    promptTokens: 0,
    rows: [],
    byModel: new Map(),
    sources: sources.map(({ dir, agent, provider }) => ({ dir, agent, provider })),
  };
  for (const src of sources) {
    if (signal?.aborted) break;
    const one = scanLocalUsage(src.dir, windowStart, windowEnd, signal, { hitRate });
    result.files += one.files;
    result.messages += one.messages;
    result.badLines += one.badLines;
    result.ratioSum += one.ratioSum;
    result.creditsSum += one.creditsSum;
    result.promptTokens += one.promptTokens;
    for (const row of one.rows) result.rows.push({ ...row, agent: src.agent, provider: src.provider });
    for (const [key, group] of one.byModel) {
      if (!result.byModel.has(key)) result.byModel.set(key, { count: 0, prompt: 0, credits: 0 });
      const m = result.byModel.get(key);
      m.count += group.count;
      m.prompt += group.prompt;
      m.credits += group.credits;
    }
  }
  result.observed = estimateObservedRates(result.rows, { hitRate });
  const factorOf = makeFactorResolver({ observed: result.observed });
  for (const row of result.rows) {
    row.factor = factorOf(row.model, row.ts);
    row.flashCredits = row.factor > 0 ? row.credits / row.factor : row.credits;
    result.flashCreditsSum += row.flashCredits;
  }
  return result;
}

/* ============================ 6. 探针拟合 ============================ */

function solve3(rows, rhs) {
  const M = rows.map((r, i) => [...r.map(Number), Number(rhs[i])]);
  for (let i = 0; i < 3; i++) {
    let piv = i;
    for (let r = i + 1; r < 3; r++) if (Math.abs(M[r][i]) > Math.abs(M[piv][i])) piv = r;
    if (Math.abs(M[piv][i]) < 1e-12) return null;
    [M[i], M[piv]] = [M[piv], M[i]];
    const pv = M[i][i];
    for (let j = i; j < 4; j++) M[i][j] /= pv;
    for (let r = 0; r < 3; r++) {
      if (r === i) continue;
      const f = M[r][i];
      if (!f) continue;
      for (let j = i; j < 4; j++) M[r][j] -= f * M[i][j];
    }
  }
  return [M[0][3], M[1][3], M[2][3]];
}

/**
 * credits = a·未命中 + b·缓存命中 + c·completion。
 * 3 组探针：精确解；>3 组：相对误差最小二乘（w=1/y²）。
 * completion 已含 reasoning，不要再加 reasoning。
 */
function fitPrices(probes) {
  const valid = (Array.isArray(probes) ? probes : []).filter(
    (p) => Number(p.prompt) > 0 && Number(p.credits) > 0,
  );
  if (valid.length < 3) throw new Error('至少需要 3 组探针');

  const rows = valid.map((p) => {
    const cached = Number(p.cached) || 0;
    return [Number(p.prompt) - cached, cached, Number(p.completion) || 0];
  });
  const rhs = valid.map((p) => Number(p.credits));

  const ata = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const aty = [0, 0, 0];
  for (let i = 0; i < rows.length; i++) {
    const y = rhs[i];
    const w = y !== 0 ? 1 / (y * y) : 1;
    for (let j = 0; j < 3; j++) {
      aty[j] += rows[i][j] * y * w;
      for (let k = 0; k < 3; k++) ata[j][k] += rows[i][j] * rows[i][k] * w;
    }
  }

  const sol = solve3(ata, aty);
  if (!sol) throw new Error('探针线性相关，无法解出系数');
  const [a, b, c] = sol;

  const residuals = valid.map((p, i) => {
    const pred = rows[i][0] * a + rows[i][1] * b + rows[i][2] * c;
    const y = Number(p.credits);
    return {
      探针: p.case || `#${i + 1}`,
      实测credits: y,
      拟合credits: Number(pred.toFixed(10)),
      相对误差百分比: y !== 0 ? Number((((pred - y) / y) * 100).toFixed(3)) : null,
    };
  });

  return {
    a,
    b,
    c,
    residuals,
    count: valid.length,
    方法: valid.length === 3 ? '3 组精确解' : `${valid.length} 组相对误差最小二乘`,
  };
}

/* ============================ 7. token 推断 ============================ */

function inputPricePerToken(hitRate, factor = 1) {
  return (PRICE.uncachedInput * (1 - hitRate) + PRICE.cachedInput * hitRate) * factor;
}

function promptPerCredit(hitRate, factor = 1) {
  return 1 / inputPricePerToken(hitRate, factor);
}

function promptFromCredits(credits, hitRate, outputCost = 0, factor = 1) {
  const price = inputPricePerToken(hitRate, factor);
  if (!(price > 0)) return 0;
  return Math.max(0, (credits - outputCost) / price);
}

function deriveHitRate(promptTokens, credits, outputTokens) {
  if (!(promptTokens > 0)) return null;
  const h =
    (PRICE.uncachedInput * promptTokens - credits + PRICE.output * outputTokens) /
    ((PRICE.uncachedInput - PRICE.cachedInput) * promptTokens);
  if (!Number.isFinite(h)) return null;
  return clamp(h, 0, 0.999);
}

function findModelKey(map, name) {
  if (!name || !map) return null;
  if (Object.prototype.hasOwnProperty.call(map, name)) return name;
  const lower = String(name).trim().toLowerCase();
  return Object.keys(map).find((k) => k.toLowerCase() === lower) || null;
}

/**
 * 把本地会话里的 model key 解析成当时的官方显示名。
 * 别名（如 qmodel_latest）背后换过型号，必须带请求时间；其余走静态表。
 */
function modelLabel(model, ts = 0) {
  const raw = String(model ?? '').trim();
  if (!raw) return '';
  const scheduleKey = findModelKey(MODEL_LABEL_SCHEDULE, raw);
  if (scheduleKey) {
    const points = MODEL_LABEL_SCHEDULE[scheduleKey];
    let label = points[0].label;
    for (const p of points) if (ts >= p.from) label = p.label;
    return label;
  }
  return MODEL_LABEL[raw] || raw;
}

// 旧版本写进账本的网页历史行：rid 由网页字段算出，本地扫描永远对不上，
// 因此 refresh 没法整行重算。这里只把过期的模型标签改对，token 与 cost
// 保持原样（cost 来自账号真实 credits，与标签无关）。
// 账本里存的是显示名，不是别名，所以先反查：某个别名在该时间点曾显示为
// 这个名字、而同一别名现在已改叫别的名字，就说明标签过期了。
function relabelLegacyQoderRow(row) {
  if (!row || typeof row !== 'object') return false;
  if (!String(row.agent ?? '').startsWith('qoder')) return false;
  const label = String(row.model ?? '');
  if (!label) return false;
  const t = toMs(row.t);
  if (!t) return false;
  for (const alias of Object.keys(MODEL_LABEL_SCHEDULE)) {
    const points = MODEL_LABEL_SCHEDULE[alias];
    if (!points.some((p) => p.label === label)) continue;
    const now = modelLabel(alias, t);
    if (now && now !== label) {
      row.model = now;
      return true;
    }
  }
  return false;
}

/**
 * 官方「Credits 用量参考系数」（相对 1× 基准）。
 * 支持按请求时间取当时的倍率，这样限时折扣/调价能被正确还原。
 * 返回 null 表示这个模型没有已知倍率。
 *
 * 注意：官方说明里明确「参考系数用于比较同类型任务的 Credits 用量，
 * 不代表每条消息固定扣除的 Credits」。实测 Qwen4 在 0.4× 下的
 * credits/token 只有 Flash 的 ~1.15 倍，而不是名义上的 4 倍。
 * 所以这个倍率主要用于展示和兜底，能用本地数据时优先用实测折算。
 */
function modelMultiplier(model, ts = 0) {
  const name = modelLabel(model, ts);

  const scheduleKey = findModelKey(MULTIPLIER_SCHEDULE, name);
  if (scheduleKey) {
    const points = MULTIPLIER_SCHEDULE[scheduleKey];
    let value = points[0].multiplier;
    for (const p of points) if (ts >= p.from) value = p.multiplier;
    return value;
  }

  const key = findModelKey(MODEL_MULTIPLIER, name);
  if (key) return MODEL_MULTIPLIER[key];
  return null;
}

/** 倍率分段的 key：同一模型调价前后要分开统计。 */
function multiplierKey(model, ts = 0) {
  const label = modelLabel(model, ts);
  const multiplier = modelMultiplier(model, ts);
  return `${label}|${multiplier == null ? '?' : round(multiplier, 3)}`;
}

/**
 * 相对 Qwen3.8-Flash 的价格倍数。A/B/C 是拿 Flash 的探针标定的，
 * 所以别的模型要把 credits 先折算回「Flash 等效 credits」再套公式。
 *
 * 优先级：
 *   1. 调用方/插件显式给的 modelFactors（相对 Flash 的倍数）
 *   2. 本地会话实测的倍数（observed：model 每 1M prompt token 的 credits ÷ Flash 的）
 *   3. 内置实测表 MODEL_TOKEN_FACTOR（官方系数与实测差太远的模型）
 *   4. 官方参考系数 ÷ 0.1
 *   5. 1（未知模型按 Flash 算）
 */
function makeFactorResolver({ modelFactors = {}, observed = null } = {}) {
  const flashRate = observed?.flashRate > 0 ? observed.flashRate : null;

  return function factorOf(model, ts = 0) {
    const label = modelLabel(model, ts);

    const overrideKey = findModelKey(modelFactors, label) || findModelKey(modelFactors, model);
    if (overrideKey) return Number(modelFactors[overrideKey]) || 1;

    if (flashRate && observed?.rates) {
      const key = multiplierKey(model, ts);
      const rate = observed.rates.get(key)?.rate;
      if (rate > 0) {
        // 实测可能因为样本噪声偏离很多，夹一下避免离谱值污染整体
        return clamp(rate / flashRate, 0.02, 400);
      }
    }

    const measuredKey = findModelKey(MODEL_TOKEN_FACTOR, label) || findModelKey(MODEL_TOKEN_FACTOR, model);
    if (measuredKey && MODEL_TOKEN_FACTOR[measuredKey] > 0) return MODEL_TOKEN_FACTOR[measuredKey];

    const multiplier = modelMultiplier(model, ts);
    // 没有官方倍率、也没有实测样本：返回 null，调用方把它当「未标定」处理，
    // 不再假装它是 Flash（否则 Sonus 这类 157× Flash 的模型会被低估两个数量级）。
    return multiplier == null ? null : multiplier / BASE_MULTIPLIER;
  };
}

/** Flash 在给定命中率下，每 1M prompt token 的 credits（纯输入、忽略输出）。 */
function theoreticalInputRate(hitRate) {
  return 1e6 * inputPricePerToken(hitRate);
}

/**
 * 由实测的「每 1M prompt token 的 credits」反解缓存命中率 h。
 * 比 deriveHitRate 更稳：不依赖输出 token 假设，也不用先把多模型混在一起。
 *
 *   rate/1e6 = A(1−h) + B·h  ⇒  h = (A − rate/1e6) / (A − B)
 */
function hitRateFromInputRate(rate) {
  if (!(rate > 0)) return null;
  const h = (PRICE.uncachedInput - rate / 1e6) / (PRICE.uncachedInput - PRICE.cachedInput);
  if (!Number.isFinite(h)) return null;
  return clamp(h, 0, 0.999);
}

/**
 * 从本地会话数据里估「每个模型每 1M prompt token 的 credits」。
 *
 * 做法：只取输出很小（content 短）的请求，这时 credits 几乎全是输入成本，
 * `credits / ratio` 就接近该模型的输入单价（credits / 1M prompt token）。
 * 取中位数抗离群。返回的 rates 以「模型 + 当时的倍率」为 key，
 * 所以 Qwen4 调价前后能分开。
 *
 * 为什么需要实测：Qoder 官方明确「参考系数只用于比较同类型任务的消耗，
 * 不代表每条消息固定扣除的 Credits」。实测 Qwen4 在 0.4× 下每 token 只比
 * Flash 贵 ~40%，而名义倍率是 4×。所以官方倍率只用于展示/兜底。
 */
function estimateObservedRates(rows, { minSamples = 8, minWideSamples = 3, hitRate = DEFAULT_HIT_RATE } = {}) {
  const small = new Map();
  const wide = new Map();
  for (const row of rows) {
    if (!(row.ratio > 0) || !(row.credits > 0)) continue;
    const key = multiplierKey(row.model, row.ts);
    // credits / ratio = credits per 1M prompt tokens（和 theoreticalInputRate 同单位）
    if (!wide.has(key)) wide.set(key, []);
    wide.get(key).push(row.credits / row.ratio);
    // 小输出样本里几乎全是输入成本；样本不够时退回该模型的全量中位数
    if (row.outputChars > 400) continue;
    if (row.ratio > 0.95) continue;
    if (!small.has(key)) small.set(key, []);
    small.get(key).push(row.credits / row.ratio);
  }

  const rates = new Map();
  for (const [key, wideSamples] of wide) {
    const smallSamples = small.get(key) || [];
    const useSmall = smallSamples.length >= minSamples;
    const samples = useSmall ? smallSamples : wideSamples;
    if (samples.length < (useSmall ? minSamples : minWideSamples)) continue;
    samples.sort((a, b) => a - b);
    // 去掉两端各 10%，再取中位数与区间
    const lo = Math.floor(samples.length * 0.1);
    const hi = Math.ceil(samples.length * 0.9);
    const trimmed = samples.slice(lo, hi);
    const mid = trimmed[Math.floor(trimmed.length / 2)];
    rates.set(key, {
      rate: mid,
      low: trimmed[0],
      high: trimmed[trimmed.length - 1],
      samples: samples.length,
      smallSamples: smallSamples.length,
      // small：小输出样本实测；wide：样本不足时用该模型全部请求兜底
      source: useSmall ? 'small' : 'wide',
    });
  }

  // 基准优先用本地 Flash 实测，没有就用理论值（h 处的纯输入单价）
  let sum = 0;
  let sumLow = 0;
  let sumHigh = 0;
  let flashSamples = 0;
  for (const [key, value] of rates) {
    if (!key.startsWith('Qwen3.8-Flash|')) continue;
    sum += value.rate * value.samples;
    sumLow += value.low * value.samples;
    sumHigh += value.high * value.samples;
    flashSamples += value.samples;
  }
  const observedFlashRate = flashSamples ? sum / flashSamples : null;
  const baseline = observedFlashRate || theoreticalInputRate(hitRate);

  return {
    rates,
    flashRate: baseline,
    observedFlashRate,
    observedFlashRateLow: flashSamples ? sumLow / flashSamples : null,
    observedFlashRateHigh: flashSamples ? sumHigh / flashSamples : null,
    minSamples,
    minWideSamples,
  };
}

/** 把实测倍数整理成可读说明。 */
function observedNotes(observed) {
  if (!observed?.rates?.size) return [];
  const lines = [];
  const flash = observed.flashRate;
  for (const [key, value] of observed.rates) {
    const [label, multiplier] = key.split('|');
    if (label === 'Qwen3.8-Flash') continue;
    const factor = value.rate / flash;
    const how = value.source === 'wide' ? `，${value.samples} 条全量兜底` : `，${value.samples} 条小输出样本`;
    lines.push(`${label}（${multiplier}）实测 ${round(factor, 2)}× Flash${how}`);
  }
  return lines;
}

/**
 * 生成一段说明：哪些模型用了官方倍率、哪些被手动覆盖、哪些没有倍率。
 * 这样面板里能一眼看出 Qwen4 这类「限时折扣 / 调价」有没有被算进去。
 */
function multiplierNotes(rows, modelFactors = {}, observed = null) {
  const notes = [];
  const byModel = new Map();

  for (const row of rows) {
    const raw = row.model_category || row.model;
    if (!raw) continue;
    const label = modelLabel(raw, row._ts || toMs(row.time) || 0);
    if (!byModel.has(label)) byModel.set(label, { raw, points: [], override: null });
    const entry = byModel.get(label);
    if (row._multiplier != null) entry.points.push({ ts: row._ts || 0, multiplier: row._multiplier });
    const overrideKey = findModelKey(modelFactors, label) || findModelKey(modelFactors, raw);
    if (overrideKey) entry.override = Number(modelFactors[overrideKey]) || null;
  }

  const used = [];
  const overridden = [];
  const unknown = [];
  const measuredLabels = new Set(
    [...(observed?.rates instanceof Map ? observed.rates.keys() : [])].map((key) => String(key).split('|')[0]),
  );

  for (const [label, entry] of byModel) {
    if (entry.override != null) {
      overridden.push(`${label}=${round(entry.override, 3)}×（手动）`);
      continue;
    }
    if (!entry.points.length) {
      // 有本地实测单价、只是没有官方倍率的模型，不算「无倍率」
      if (!measuredLabels.has(label)) unknown.push(label);
      continue;
    }
    // 按时间先后取首尾倍率，调价区间才能按「旧 → 新」显示
    const sorted = entry.points.slice().sort((a, b) => a.ts - b.ts);
    const first = sorted[0].multiplier;
    const last = sorted[sorted.length - 1].multiplier;
    used.push(
      round(first, 3) === round(last, 3)
        ? `${label} ${round(first, 3)}×`
        : `${label} ${round(first, 3)}× → ${round(last, 3)}×`,
    );
  }

  if (used.length) notes.push(`官方倍率：${used.join('、')}（以 Qwen3.8-Flash 0.1× 为标定基准）`);
  if (overridden.length) notes.push(`手动覆盖：${overridden.join('、')}`);
  if (unknown.length) notes.push(`无倍率记录：${unknown.join('、')}，未标定，输出不计入 token`);

  const measured = observedNotes(observed);
  if (measured.length) {
    notes.push(`本地实测：${measured.join('、')}（官方倍率只作展示，实际折算用实测值）`);
  }

  // 只有数据里真的出现 Qwen4 时，才提示调价时间线；两个模型各说各的
  const hasQwen4 = [...byModel.values()].some((entry) => findModelKey(MULTIPLIER_SCHEDULE, modelLabel(entry.raw, 0)));
  if (hasQwen4) {
    for (const key of ['Qwen4-Max-Preview', 'Qwen4-Max']) {
      const points = MULTIPLIER_SCHEDULE[key] || [];
      if (points.length < 2) continue;
      const parts = points.slice(1).map((p) => `${timeText(p.from)} 起 ${round(p.multiplier, 3)}×`);
      notes.push(`${key} 按请求时间取当时倍率：${parts.join('，')}`);
    }
  }
  return notes;
}

function pricePerCredit(rows, basis = 'credits') {
  // billable=false 的行 cost 为 0，不能拿来平均单价
  const billed = rows.filter((r) => r.billable !== false);
  const paid = billed.filter((r) => num(r.cost) > 0 && num(r.credits) > 0);
  const original = billed.filter((r) => num(r.original_cost) > 0 && num(r.original_credits) > 0);
  if (basis === 'credits') {
    if (paid.length) return round(paid.reduce((s, r) => s + num(r.cost), 0) / paid.reduce((s, r) => s + num(r.credits), 0), 6);
    if (original.length)
      return round(
        original.reduce((s, r) => s + num(r.original_cost), 0) / original.reduce((s, r) => s + num(r.original_credits), 0),
        6,
      );
  } else {
    if (original.length)
      return round(
        original.reduce((s, r) => s + num(r.original_cost), 0) / original.reduce((s, r) => s + num(r.original_credits), 0),
        6,
      );
    if (paid.length) return round(paid.reduce((s, r) => s + num(r.cost), 0) / paid.reduce((s, r) => s + num(r.credits), 0), 6);
  }
  return null;
}

function groupBy(list, keyFn) {
  const map = new Map();
  for (const row of list) {
    const key = keyFn(row);
    if (!map.has(key)) {
      map.set(key, {
        key,
        count: 0,
        credits: 0,
        originalCredits: 0,
        cost: 0,
        originalCost: 0,
        basis: 0,
        prompt: 0,
        cached: 0,
        uncached: 0,
        out: 0,
        eff: 0,
        multiplier: null,
        multiplierText: null,
        factor: null,
      });
    }
    const g = map.get(key);
    g.count += 1;
    g.credits += num(row.credits);
    g.originalCredits += num(row.original_credits);
    g.cost += num(row.cost);
    g.originalCost += num(row.original_cost);
    g.basis += row._basis;
    g.prompt += row._prompt;
    g.cached += row._cached;
    g.uncached += row._uncached;
    g.out += row._outTokens;
    g.eff += row._eff;
    if (row._multiplier != null) {
      if (g.multiplier == null) g.multiplier = { min: row._multiplier, max: row._multiplier };
      else {
        g.multiplier.min = Math.min(g.multiplier.min, row._multiplier);
        g.multiplier.max = Math.max(g.multiplier.max, row._multiplier);
      }
    }
    if (row._factor != null) {
      if (g.factor == null) g.factor = { min: row._factor, max: row._factor };
      else {
        g.factor.min = Math.min(g.factor.min, row._factor);
        g.factor.max = Math.max(g.factor.max, row._factor);
      }
    }
  }

  for (const g of map.values()) {
    if (!g.multiplier) continue;
    const { min, max } = g.multiplier;
    g.multiplierText =
      round(min, 3) === round(max, 3) ? `${round(min, 3)}×` : `${round(min, 3)}× → ${round(max, 3)}×`;
  }
  return [...map.values()];
}

function basisOf(row, basis) {
  return basis === 'credits' ? num(row.credits) : num(row.original_credits) || num(row.credits);
}

/** 实付 credits：没有 credits 字段时才回退到 original_credits。 */
function paidCreditsOf(row) {
  if (row && row.credits != null && Number.isFinite(Number(row.credits))) return num(row.credits);
  return num(row?.original_credits);
}

function buildStats(rows, { basis, hitRate, outputTokens, modelFactors, observed = null }) {
  const outLow = Array.isArray(outputTokens) ? Number(outputTokens[0]) || 0 : Number(outputTokens) || 0;
  const outHigh = Array.isArray(outputTokens) ? Number(outputTokens[1]) || 0 : outLow;
  const outputMid = (outLow + outHigh) / 2;
  const factorOf = makeFactorResolver({ modelFactors, observed, hitRate });
  const n = rows.length || 1;

  const enriched = rows.map((row) => {
    const paid = paidCreditsOf(row);
    const original = num(row.original_credits) || paid;
    const basisRaw = basis === 'credits' ? paid : original;
    // 折扣行的 original_credits 是原价，而 factor 是按实付 credits 标定的。
    // 用原价反推时，factor 必须同步乘上 original/paid 的折扣比，否则会放大 5 倍。
    const discount = paid > 0 && original > 0 ? original / paid : 1;
    const ts = toMs(row.time) || 0;
    const paidFactor = factorOf(row.model_category, ts);
    const factor = paidFactor == null ? null : basis === 'original' ? paidFactor * discount : paidFactor;

    const promptExact =
      row._promptExact != null && Number(row._promptExact) > 0 ? Number(row._promptExact) : null;

    let prompt = 0;
    let outTokens = 0;

    if (factor == null) {
      // 未标定模型：本地有 ratio 时 prompt 仍然精确；输出没有可靠单价，置 0。
      prompt = promptExact || 0;
      outTokens = 0;
    } else if (promptExact != null) {
      // 本地会话的 prompt 是直接量出来的（context_usage_ratio × 1M），不要再反推；
      // 输出用「credits − 输入成本」的残差按该模型单价反解。
      const inputCost = inputPricePerToken(hitRate, factor) * promptExact;
      prompt = promptExact;
      outTokens = Math.max(0, Math.round((basisRaw - inputCost) / (PRICE.output * factor)));
    } else {
      // 只有接口数据时，输出按条数平均给一个经验先验，再从 credits 反推 prompt。
      outTokens = Math.round(outputMid / n);
      const outputCost = PRICE.output * factor * outTokens;
      prompt = promptFromCredits(basisRaw, hitRate, outputCost, factor);
    }

    return {
      ...row,
      _ts: ts,
      _basis: basisRaw,
      _paid: paid,
      _original: original,
      _factor: factor,
      _paidFactor: paidFactor,
      _multiplier: modelMultiplier(row.model_category, ts),
      _promptExact: promptExact,
      _outTokens: outTokens,
      _prompt: prompt,
      _cached: prompt * hitRate,
      _uncached: prompt * (1 - hitRate),
      _eff: factor && factor > 0 ? basisRaw / (PRICE.uncachedInput * factor) : 0,
    };
  });

  const times = enriched.map((r) => r._ts).filter(Boolean);
  const durations = enriched
    .map((r) => Math.max(0, toMs(r.finish_at) - toMs(r.begin_at)))
    .filter((d) => d > 0);

  const daily = groupBy(enriched, (r) => (r._ts ? dayKeyOf(r._ts) : '(未知时间)')).sort((a, b) =>
    a.key.localeCompare(b.key),
  );
  const totalOriginalCredits = daily.reduce((s, d) => s + d.originalCredits, 0);
  for (const d of daily) {
    d.originalCreditsShare = totalOriginalCredits ? round((d.originalCredits / totalOriginalCredits) * 100, 2) : 0;
  }

  const totalPrompt = enriched.reduce((s, r) => s + r._prompt, 0);
  const totalOut = enriched.reduce((s, r) => s + r._outTokens, 0);
  const totalEff = enriched.reduce((s, r) => s + r._eff, 0);

  const hMin = Math.min(HIT_RATE_BAND[0], hitRate);
  const hMax = Math.max(HIT_RATE_BAND[1], hitRate);

  const promptAt = (h, outTotal) =>
    enriched.reduce((s, r) => {
      if (r._promptExact != null) return s + r._promptExact;
      if (r._factor == null) return s;
      const outTokens = outTotal / n;
      const outputCost = PRICE.output * r._factor * outTokens;
      return s + promptFromCredits(r._basis, h, outputCost, r._factor);
    }, 0);

  const samples = [];
  for (const h of [hMin, hMax]) for (const out of [outLow, outHigh]) samples.push(promptAt(h, out));
  const promptMin = samples.length ? Math.min(...samples) : 0;
  const promptMax = samples.length ? Math.max(...samples) : 0;

  // 未标定 = 既没有实测倍率，也没有官方倍率；这些模型不参与 token 合计。
  const uncalibrated = [
    ...new Set(enriched.filter((r) => r._factor == null).map((r) => r.model_category || '(空)')),
  ];

  // 用本地实测单价的模型，输出里标出来，免得用户以为是套了官方倍率
  const measuredModels = new Set(
    [...(observed?.rates instanceof Map ? observed.rates.keys() : [])]
      .map((key) => String(key).split('|')[0])
      .filter((label) => label && label !== 'Qwen3.8-Flash'),
  );

  const billed = enriched.filter((r) => r.billable !== false);
  const plan = enriched.filter((r) => r.billable === false);
  const sumOf = (list, key) => round(list.reduce((s, r) => s + num(r[key]), 0), 6);

  return {
    rows: enriched,
    overview: {
      记录数: enriched.length,
      开始时间: times.length ? timeText(Math.min(...times)) : null,
      结束时间: times.length ? timeText(Math.max(...times)) : null,
      覆盖天数: new Set(times.map(dayKeyOf)).size,
      耗时毫秒: durations.length
        ? {
            总耗时: durations.reduce((a, b) => a + b, 0),
            平均: Math.round(durations.reduce((a, b) => a + b, 0) / durations.length),
            最长: Math.max(...durations),
            最短: Math.min(...durations),
          }
        : null,
    },
    fees: {
      // 实付只算 billable=true；billable=false 是计划内/免费模型，credits 只是参考值
      实付积分: sumOf(billed, 'credits'),
      原始积分: sumOf(billed, 'original_credits'),
      实付金额: sumOf(billed, 'cost'),
      原始金额: sumOf(billed, 'original_cost'),
      计划内积分: sumOf(plan, 'credits'),
      计划内金额: sumOf(plan, 'original_cost'),
      计费记录数: billed.filter((r) => num(r.credits) > 0).length,
      免费记录数: plan.length + billed.filter((r) => num(r.credits) <= 0).length,
    },
    tokens: {
      口径: basis === 'credits' ? '实付积分' : '原始积分',
      命中率: round(hitRate, 4),
      命中率区间: [round(hMin, 4), round(hMax, 4)],
      等效未命中token: Math.round(totalEff),
      promptToken: Math.round(totalPrompt),
      promptToken区间: [Math.round(promptMin), Math.round(promptMax)],
      缓存命中token: Math.round(totalPrompt * hitRate),
      输出token: Math.round(totalOut),
      输出token区间: [Math.round(outLow), Math.round(outHigh)],
      总token: Math.round(totalPrompt + totalOut),
      未标定模型: uncalibrated,
      实测折算模型: [...measuredModels],
      单价每积分美元: pricePerCredit(enriched, basis),
    },
    按来源: groupBy(enriched, (r) => r.source || '(空)'),
    按类型: groupBy(enriched, (r) => r.kind || '(空)'),
    按模型: groupBy(enriched, (r) => r.model_category || '(空)'),
    每日总消耗: daily,
  };
}

/* ============================ 8. 文本输出 ============================ */

// usageLogPath is the ledger the Usage page reads: usage.jsonl beside
// plugin-auth.json (input.directory in the plugin host, the process's
// folder for the gateway hook). MAGPIE_USAGE_LOG overrides it, for tests
// and a portable install.
function usageLogPath(directory, env = process.env) {
  if (env.MAGPIE_USAGE_LOG) return env.MAGPIE_USAGE_LOG;
  return path.join(directory || process.cwd(), 'usage.jsonl');
}

function importedStatePath(directory) {
  return path.join(directory || process.cwd(), 'qoder-usage-imported.json');
}

function legacyStatePath(directory) {
  return path.join(directory || process.cwd(), 'qoder-usage-reported.json');
}

function readStateFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readRids(file) {
  const state = readStateFile(file);
  return Array.isArray(state?.rids) ? state.rids.filter((r) => typeof r === 'string') : [];
}

function saveRids(file, rids, migrated) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ rids, ...(migrated ? { migrated: true } : {}) }, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
}

// scanLedgerRids reads the ids this plugin already wrote, so a log that
// predates the state file (or a state file that was lost) does not get its
// calls appended twice. Only lines with our rid prefix are looked at.
function scanLedgerRids(logPath, prefix = USAGE_RID_PREFIX) {
  return new Promise((resolve) => {
    const rids = new Set();
    if (!fs.existsSync(logPath)) return resolve(rids);
    const needle = `"rid":"${prefix}`;
    let buf = '';
    const stream = fs.createReadStream(logPath, { encoding: 'utf8', highWaterMark: 1 << 20 });
    const look = (line) => {
      if (!line.includes(needle)) return;
      const m = line.match(/"rid":"([^"]+)"/);
      if (m && m[1].startsWith(prefix)) rids.add(m[1]);
    };
    stream.on('data', (chunk) => {
      buf += chunk;
      let at;
      while ((at = buf.indexOf('\n')) >= 0) {
        look(buf.slice(0, at));
        buf = buf.slice(at + 1);
      }
    });
    stream.on('end', () => {
      if (buf) look(buf);
      resolve(rids);
    });
    stream.on('error', () => resolve(rids));
  });
}

function qoderAgentOf(record) {
  return record?.provider === 'qoder-cn' ? 'qoder-cn' : 'qoder';
}

// usageKeyOf identifies the same Qoder call seen from two sources: the local
// scan (one row per request) and the web credits history (one row per agent
// operation). Both carry Qoder's own session id and timestamp, so this key is
// stable across a re-import; tokens and rid intentionally are not part of it.
function usageKeyOf(record) {
  return [record?.session || '', record?.model || '', record?.t || ''].join('|');
}

function scanLedgerKeys(logPath, prefix = USAGE_RID_PREFIX) {
  const keys = new Set();
  let raw;
  try {
    raw = fs.readFileSync(logPath, 'utf8');
  } catch {
    return keys;
  }
  for (const line of raw.split('\n')) {
    if (!line.includes(`"rid":"${prefix}`)) continue;
    try {
      const rec = JSON.parse(line);
      if (typeof rec?.rid === 'string' && rec.rid.startsWith(prefix)) keys.add(usageKeyOf(rec));
    } catch {
      // A line being written by magpie is skipped; the next run sees it whole.
    }
  }
  return keys;
}

const QODER_SESSION_UUID = /^qoder-(?:cli|ide)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

// migrateQoderRows turns the rows older versions reported
// (POST /v1/magpie/usage/requests, source "reported") into ordinary ledger
// rows: without the reported mark they count in the Sessions tab and attach
// to the native Qoder session by its own id. The tokens and cost are left
// exactly as they were. A log that changed while it was being read is left
// alone and tried again on the next run.
function migrateQoderRows(logPath) {
  let raw;
  let before;
  try {
    before = fs.statSync(logPath);
    raw = fs.readFileSync(logPath, 'utf8');
  } catch {
    return { migrated: 0, backup: '', changed: false };
  }
  const needle = `"rid":"${USAGE_RID_PREFIX}`;
  const out = [];
  let migrated = 0;
  for (const line of raw.split('\n')) {
    if (!line.includes(needle)) {
      out.push(line);
      continue;
    }
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      out.push(line);
      continue;
    }
    if (!rec || typeof rec.rid !== 'string' || !rec.rid.startsWith(USAGE_RID_PREFIX)) {
      out.push(line);
      continue;
    }
    let changed = false;
    if (rec.source === 'reported') {
      delete rec.source;
      changed = true;
    }
    const agent = qoderAgentOf(rec);
    if (rec.agent !== agent) {
      rec.agent = agent;
      changed = true;
    }
    if (typeof rec.session === 'string') {
      const m = QODER_SESSION_UUID.exec(rec.session);
      if (m) {
        rec.session = m[1];
        changed = true;
      }
    }
    if (!changed) {
      out.push(line);
      continue;
    }
    out.push(JSON.stringify(rec));
    migrated += 1;
  }
  if (!migrated) return { migrated: 0, backup: '', changed: false };
  const after = fs.statSync(logPath);
  if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
    return { migrated: 0, backup: '', changed: true };
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = `${logPath}.qoder-usage.bak-${stamp}`;
  const tmp = `${logPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(backup, raw, { mode: 0o600 });
  fs.writeFileSync(tmp, out.join('\n'), { mode: 0o600 });
  try {
    try {
      fs.renameSync(tmp, logPath);
    } catch {
      try {
        fs.unlinkSync(logPath);
      } catch {}
      fs.renameSync(tmp, logPath);
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    try {
      // The log was removed before the second rename and that failed: put
      // the backup back rather than leave the user without a ledger.
      if (!fs.existsSync(logPath)) fs.copyFileSync(backup, logPath);
    } catch {}
    throw err;
  }
  return { migrated, backup, changed: false };
}

// appendUsageRecords writes one line per call, as magpie's own Append does.
// A record without source is a local call: the Requests tab lists it and
// the Sessions tab groups it by its session, exactly as a gateway call.
function appendUsageRecords(logPath, records) {
  if (!records.length) return 0;
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const fd = fs.openSync(logPath, 'a', 0o600);
  try {
    for (const rec of records) fs.writeSync(fd, Buffer.from(JSON.stringify(rec) + '\n'));
  } finally {
    fs.closeSync(fd);
  }
  return records.length;
}

async function importUsageRecordsNow(
  records,
  { directory, logPath, stateFile, refresh = false, sourceKind = 'local' } = {},
) {
  const dir = directory || process.cwd();
  const log = logPath || usageLogPath(dir);
  const state = stateFile || importedStatePath(dir);
  const existing = fs.existsSync(state) ? readStateFile(state) : null;
  const migrated = existing?.migrated === true
    ? { migrated: 0, backup: '', changed: false }
    : migrateQoderRows(log);
  const seen = new Set();
  if (existing) {
    for (const rid of readRids(state)) seen.add(rid);
  } else {
    for (const rid of readRids(legacyStatePath(dir))) seen.add(rid);
    for (const rid of await scanLedgerRids(log)) if (rid.startsWith(USAGE_RID_PREFIX)) seen.add(rid);
  }
  // 上一轮可能 append 成功但 state 保存失败：state 的 mtime 会落在账本之后。
  // 这时补扫一次账本，否则下一轮会把同一批 rid 再写进去（重复导入）。
  if (existing && fs.existsSync(log)) {
    try {
      const logTime = fs.statSync(log).mtimeMs;
      const stateTime = fs.statSync(state).mtimeMs;
      if (logTime > stateTime) {
        for (const rid of await scanLedgerRids(log)) if (rid.startsWith(USAGE_RID_PREFIX)) seen.add(rid);
      }
    } catch {
      // 读不到 mtime 时保持原行为，不阻塞导入
    }
  }
  // 网页历史是操作级汇总，账本里已有同一 session/timestamp/model 的记录时
  // 不再追加：那一条已经覆盖了这次调用，重复写会把用量算两遍。
  const existingKeys = sourceKind === 'web' ? scanLedgerKeys(log) : null;
  const pending = [];
  const refreshable = [];
  for (const rec of records) {
    if (!rec || typeof rec.rid !== 'string' || !rec.rid.startsWith(USAGE_RID_PREFIX)) continue;
    if (existingKeys?.has(usageKeyOf(rec))) {
      if (seen.has(rec.rid) && refresh) refreshable.push(rec);
      continue;
    }
    if (seen.has(rec.rid)) {
      // 同一 rid 已经写过：统计口径修正后不能当作「已导入」直接跳过，
      // 否则页面永远停留在旧口径。记下来，稍后原地重写。
      if (refresh) refreshable.push(rec);
      continue;
    }
    seen.add(rec.rid);
    existingKeys?.add(usageKeyOf(rec));
    pending.push(rec);
  }
  const imported = appendUsageRecords(log, pending);
  let updated = 0;
  let relabeled = 0;
  // 即使这一轮没有可重算的记录（例如账本里只有网页历史行），也要过一遍，
  // 把过期的模型标签改对；relabelLegacyQoderRow 自己判断该不该改。
  if (refresh && fs.existsSync(log)) {
    try {
      const text = fs.readFileSync(log, 'utf8');
      const lines = text.split('\n');
      const byRid = new Map(refreshable.map((rec) => [rec.rid, rec]));
      for (let i = 0; i < lines.length; i += 1) {
        if (!lines[i].includes(USAGE_RID_PREFIX)) continue;
        let old;
        try {
          old = JSON.parse(lines[i]);
        } catch {
          continue;
        }
        const rec = byRid.get(old.rid);
        if (!rec) {
          // 网页历史行（rid 由另一套字段算出，本地扫描永远对不上）没有可
          // 重算的原始记录；它们只有模型标签过期了，就地把标签改对。
          if (relabelLegacyQoderRow(old)) {
            lines[i] = JSON.stringify(old);
            relabeled += 1;
          }
          continue;
        }
        const changed = ['t', 'model', 'in', 'out', 'cache_read', 'cost', 'session'].some(
          (key) => String(old[key] ?? '') !== String(rec[key] ?? ''),
        );
        if (!changed) continue;
        lines[i] = JSON.stringify(rec);
        updated += 1;
      }
      if (updated || relabeled) {
        const tmp = `${log}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, lines.join('\n'), { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmp, log);
      }
    } catch {
      // 账本正被别的进程写时重写会失败；报告本身仍用新口径，
      // 下一次 refresh 会再试，不能因此让整次统计失败。
    }
  }
  if (imported || updated || !existing || existing.migrated !== true) {
    try {
      saveRids(state, [...seen], existing?.migrated === true || !migrated.changed);
    } catch {
      // The rows are written; a state file that can't be saved only costs
      // a log scan on the next run.
    }
  }
  return {
    imported,
    updated,
    relabeled,
    skipped: records.length - imported - updated,
    log,
    migrated: migrated.migrated,
    backup: migrated.backup,
  };
}

// In one plugin host, the background hook and a tool call can ask at the
// same moment: run one import at a time so both see the same written ids.
let importQueue = Promise.resolve();
function importUsageRecords(records, options) {
  const run = importQueue.then(() => importUsageRecordsNow(records, options));
  importQueue = run.catch(() => {});
  return run;
}

function apiUsageRecordOf(row, { agent = 'qoder', provider = 'qoder' } = {}) {
  const t = toMs(row.time);
  if (!t || !(Number(row._basis) > 0)) return null;
  const source = row.source || 'Qoder';
  const day = dayKeyOf(t);
  const sourceTag = String(source).toLowerCase() === 'cli' ? 'cli' : 'ide';
  const model = row.model_category || 'Qoder';
  const operation = row.operation || 'Agent';
  const rid = `qoder:${crypto
    .createHash('sha1')
    .update(
      [
        row.time,
        row.begin_at,
        row.finish_at,
        source,
        operation,
        model,
        row.credits,
        row.original_credits,
        row.original_cost,
      ].join('|'),
    )
    .digest('hex')}`;
  const input = Math.max(0, Math.round(row._uncached || 0));
  const cached = Math.max(0, Math.round(row._cached || 0));
  const out = Math.max(0, Math.round(row._outTokens || 0));
  // cost 用接口自己的实付金额；只有接口没给 cost 时才退回 original_cost，
  // 否则「计划内未扣费」的行（cost=0、original_cost=0.1）会被记成一笔支出。
  const rawCost = row.cost != null ? Number(row.cost) : Number(row.original_cost);
  const cost = Number.isFinite(rawCost) ? rawCost : 0;
  return {
    t: new Date(t).toISOString(),
    agent,
    provider,
    model,
    rid,
    in: input,
    out,
    cache_read: cached,
    cache_write: 0,
    reasoning: 0,
    status: 200,
    ...(cost > 0 && row.billable !== false ? { cost } : {}),
    // 接口给了 session_id 就用它，这样「用量 → 会话」里 qoder 的会话能直接对上；
    // 没有的话退回按天分组。
    session: row.session_id ? String(row.session_id) : `qoder-api-${sourceTag}-${day}`,
  };
}

// scanHitRate is the h a local scan implies: the measured small-output
// input price when there is one, else the credits of the scan with the
// configured output range.
function scanHitRate(scan, config) {
  const outMid = (config.outputPerMessage[0] + config.outputPerMessage[1]) / 2;
  return (
    hitRateFromInputRate(scan?.observed?.observedFlashRate) ??
    deriveHitRate(scan?.promptTokens || 0, scan?.flashCreditsSum || 0, outMid * (scan?.messages || 0)) ??
    config.defaultHitRate
  );
}

function localUsageRecords(
  rows,
  { hitRate, pricePerCredit = DEFAULT_PRICE_PER_CREDIT, modelFactors, observed = null, agent, provider } = {},
) {
  const out = [];
  const factorOf = makeFactorResolver({ modelFactors, observed });
  for (const r of rows) {
    const t = toMs(r.ts);
    if (!t || !(r.prompt > 0) || !(r.credits >= 0)) continue;
    const label = modelLabel(r.model, t) || 'Qoder';
    const factor = factorOf(r.model || label, t);
    // 未标定模型没有可靠单价，输出宁可不写，也不要用 Flash 的单价硬算
    const output =
      factor != null && factor > 0
        ? Math.max(0, (r.credits - inputPricePerToken(hitRate, factor) * r.prompt) / (PRICE.output * factor))
        : 0;
    const rid = `qoder:${
      r.requestId ||
      crypto.createHash('sha1').update([r.ts, r.sessionId, r.model, r.credits].join('|')).digest('hex')
    }`;
    // The session id is Qoder's own, as magpie's native session list names
    // it, so the tokens attach to that session instead of a copy.
    const session = r.sessionId || `qoder-local-${dayKeyOf(t)}`;
    out.push({
      t: new Date(t).toISOString(),
      agent: r.agent || agent || 'qoder',
      provider: r.provider || provider || 'qoder',
      model: label,
      rid,
      in: Math.max(0, Math.round(r.prompt * (1 - hitRate))),
      out: Math.max(0, Math.round(output)),
      cache_read: Math.max(0, Math.round(r.prompt * hitRate)),
      cache_write: 0,
      reasoning: 0,
      status: 200,
      ...(r.billable !== false && r.credits > 0
        ? { cost: Number((r.credits * pricePerCredit).toFixed(6)) }
        : {}),
      session,
    });
  }
  return out;
}

function localRowsToApiRows(rows, price = DEFAULT_PRICE_PER_CREDIT) {
  // 报告可能按原价口径展示，但账本里的 cost 永远是实付；两个单价要分开传，
  // 否则 basis=original 时「实付金额」会被原价单价抬高。
  const paidPrice =
    typeof price === 'object'
      ? Number(price.paidPrice) || DEFAULT_PRICE_PER_CREDIT
      : Number(price) || DEFAULT_PRICE_PER_CREDIT;
  const originalPrice =
    typeof price === 'object' ? Number(price.originalPrice) || paidPrice : paidPrice;
  return rows.map((r) => {
    const t = toMs(r.ts);
    const paid = num(r.credits);
    const original = num(r.original) || paid;
    return {
      time: t,
      begin_at: t,
      finish_at: t,
      source: r.entrypoint === 'cli' ? 'CLI' : 'Qoder',
      operation: 'Agent',
      kind: r.billable === false ? 'Not Charged' : paid > 0 ? 'Charged' : 'Not Charged',
      // 本地行也要保留实付/原价两列，否则报告、账本、接口三套口径对不上
      credits: paid,
      original_credits: original,
      billable: r.billable,
      model_category: modelLabel(r.model, t) || 'Qoder',
      // billable=false 是计划内/免费模型，credits 只是参考值，不写入费用
      cost: r.billable === false ? 0 : paid * paidPrice,
      original_cost: original * originalPrice,
      // 本地会话的 prompt 是直接量出来的，buildStats 优先用它，不再从 credits 反推
      _promptExact: r.prompt,
    };
  });
}

function formatUsageMarkdown(result) {
  const o = result.overview;
  const f = result.fees;
  const t = result.tokens;

  const lines = [];
  const win = result.window;
  lines.push(`# Qoder 用量（${win?.label || `最近 ${result.days} 天`}）`);
  lines.push('');
  const sourceText =
    result.source === 'api'
      ? result.tokenSource === 'local'
        ? 'Qoder 接口（token 取本地会话）'
        : 'Qoder 接口'
      : result.source === 'local'
        ? '本地 Qoder 会话'
        : `本地文件 ${result.file || ''}`;
  lines.push(`- 数据源：${sourceText}`);
  if (win?.start && win?.end) lines.push(`- 统计窗口：${win.start} ~ ${win.end}（${win.label}）`);
  lines.push(`- 数据范围：${o.开始时间 || '-'} ~ ${o.结束时间 || '-'}，共 ${o.覆盖天数} 天`);
  lines.push(`- 记录数：${o.记录数}`);
  if (result.truncated) lines.push('- 注意：接口分页已到上限，结果被截断，实际记录可能更多。');
  if (result.localOnly) {
    lines.push('- 说明：Qoder API 历史不可读，使用本地 Qoder 会话数据；额度见 Qoder 账号卡。');
  }
  lines.push(`- 原始：${round(f.原始积分, 3)} 积分 / $${round(f.原始金额, 4)}（仅计费请求）`);
  lines.push(`- 实付：${round(f.实付积分, 3)} 积分 / $${round(f.实付金额, 4)}（计费 ${f.计费记录数} 条，免费 ${f.免费记录数} 条）`);
  if (f.计划内积分 > 0) {
    lines.push(`- 计划内：${round(f.计划内积分, 3)} 积分 / $${round(f.计划内金额, 4)}（billable=false，未计入实付）`);
  }
  lines.push('');

  lines.push('## token 推断');
  lines.push('');
  lines.push(`- 口径：${t.口径}`);
  lines.push(`- 缓存命中率 h：${t.命中率}（区间 ${t.命中率区间[0]} ~ ${t.命中率区间[1]}）`);
  const out = fmtYi(t.输出token);
  const hasRange = t.输出token区间 && t.输出token区间[0] !== t.输出token区间[1];
  const outRange = hasRange
    ? `（经验区间 ${fmtYi(t.输出token区间[0])} ~ ${fmtYi(t.输出token区间[1])}${
        t.输出token > t.输出token区间[1] ? '；按 credits 残差反解，高于经验区间' : ''
      }）`
    : '';
  lines.push(`- 等效未命中 token：${fmtYi(t.等效未命中token)}（${fmtInt(t.等效未命中token)}）`);
  lines.push(
    `- prompt token：${fmtYi(t.promptToken)}（${fmtInt(t.promptToken)}）；区间 ${fmtYi(t.promptToken区间[0])} ~ ${fmtYi(t.promptToken区间[1])}`,
  );
  lines.push(`- 缓存命中 token：${fmtYi(t.缓存命中token)}`);
  lines.push(`- 输出 token：${out}${outRange}`);
  lines.push(`- 总 token：约 ${fmtYi(t.总token)}（prompt + 输出）`);
  if (t.单价每积分美元 != null) lines.push(`- 单价：1 积分 ≈ $${t.单价每积分美元}`);
  if (t.实测折算模型?.length) lines.push(`- 实测折算：${t.实测折算模型.join('、')}（用本地样本的真实单价，不是官方倍率）`);
  if (t.未标定模型.length) lines.push(`- 注意：未标定模型 ${t.未标定模型.join('、')}，没有可靠单价，输出未计入 token 合计`);
  lines.push('');

  if (result.calibration) {
    const c = result.calibration;
    lines.push('## 本地校准');
    lines.push('');
    lines.push(`- 方法：${c.方法 || '-'}`);
    if (c.本地消息数 != null) lines.push(`- 本地 usage 请求：${c.本地消息数}`);
    if (c.本地promptToken != null) lines.push(`- 本地 prompt：${fmtYi(c.本地promptToken)}`);
    if (c.本地credits != null) {
      const localPaid =
        c.本地实付credits != null ? `（实付 ${round(c.本地实付credits, 4)}）` : '';
      const flash =
        c.本地Flash等效credits != null ? `；Flash 等效 ${round(c.本地Flash等效credits, 4)}` : '';
      const api = c.接口credits != null ? `；接口 ${round(c.接口credits, 4)}` : '';
      const apiPaid =
        c.接口实付credits != null ? `（实付 ${round(c.接口实付credits, 4)}）` : '';
      const apiOrig = c.接口原始credits != null ? `（原价 ${round(c.接口原始credits, 4)}）` : '';
      lines.push(`- 本地 credits：${round(c.本地credits, 4)}${localPaid}${flash}${api}${apiPaid}${apiOrig}`);
    }
    if (c.覆盖率 != null) {
      lines.push(`- 覆盖率：${c.覆盖率}` + (c.覆盖率FlashOnly != null ? `；Flash 等效：${c.覆盖率FlashOnly}` : ''));
    }
    if (c.反解命中率 != null) {
      lines.push(
        `- 反解 h：${c.反解命中率}` +
          (c.反解命中率区间 ? `（${c.反解命中率区间[0]} ~ ${c.反解命中率区间[1]}）` : ''),
      );
    }
    lines.push('');
  }

  lines.push('## 按模型');
  lines.push('');
  lines.push('| 模型 | 倍率 | 记录数 | 原始积分 | prompt token |');
  lines.push('|---|---|---:|---:|---:|');
  for (const g of result.按模型) {
    const mul = g.multiplierText || '-';
    lines.push(`| ${g.key} | ${mul} | ${g.count} | ${round(g.originalCredits, 2)} | ${fmtYi(g.prompt)} |`);
  }
  lines.push('');
  if (result.倍率说明?.length) {
    for (const note of result.倍率说明) lines.push(`> ${note}`);
    lines.push('');
  }

  if (result.按来源?.length) {
    lines.push('## 按来源');
    lines.push('');
    lines.push('| 来源 | 记录数 | 原始积分 | prompt token |');
    lines.push('|---|---:|---:|---:|');
    for (const g of result.按来源) {
      lines.push(`| ${g.key} | ${g.count} | ${round(g.originalCredits, 2)} | ${fmtYi(g.prompt)} |`);
    }
    lines.push('');
  }

  lines.push('## 每日');
  lines.push('');
  lines.push('| 日期 | 记录数 | 原始积分 | prompt token |');
  lines.push('|---|---:|---:|---:|');
  for (const d of result.每日总消耗) {
    lines.push(`| ${d.key} | ${d.count} | ${round(d.originalCredits, 2)} | ${fmtYi(d.prompt)} |`);
  }
  lines.push('');

  if (result.imported) {
    if (result.imported.error) lines.push(`- 写入 Magpie 用量失败：${result.imported.error}`);
    else if (result.imported.imported) {
      lines.push(`- 已写入 ${result.imported.imported} 条到 ${result.imported.log}（用量 → 概况/请求/会话）`);
    } else lines.push(`- Magpie 用量已是最新（跳过 ${result.imported.skipped || 0} 条）`);
    if (result.imported.migrated) lines.push(`- 已把 ${result.imported.migrated} 条旧的 reported 记录改为普通本地记录`);
    lines.push('');
  }

  lines.push('> prompt token 已扣除 `C×out`；输出 token 由「credits − 输入成本」逐请求反解，不是经验区间；未标定模型输出为 0。');
  return lines.join('\n');
}

function formatQuotaMarkdown(result) {
  const q = result.quota || {};
  const lines = [];
  lines.push('# Qoder 用量（额度）');
  lines.push('');
  lines.push(`- 登录来源：现有 Qoder 插件（${result.authKey || 'qoder'}）`);
  lines.push(`- 统计窗口：最近 ${result.days} 天`);
  if (q.plan) lines.push(`- 套餐：${q.plan}`);
  if (q.until) lines.push(`- 到期：${q.until}`);
  if (q.error) lines.push(`- 错误：${q.error}`);
  if (q.windows?.length) {
    lines.push('');
    lines.push('| 额度 | 已用 | 重置 |');
    lines.push('|---|---:|---|');
    for (const w of q.windows) {
      // display 与 Qoder 账号卡同一口径（used / total unit），比只给百分比好核对；
      // 「0 credits left」这种没有 total 的窗口不补百分比，免得写成「0 credits left（100%）」
      const pct = w.used != null && w.limit != null ? `${round(w.used, 1)}%` : '';
      const usedCell = w.display ? (pct ? `${w.display}（${pct}）` : w.display) : pct || '-';
      lines.push(`| ${w.aside ? `${w.name}（分池）` : w.name} | ${usedCell} | ${w.resetsAt || '-'} |`);
    }
    if (q.windows.some((w) => w.aside)) {
      lines.push('');
      lines.push('> 「Total credits」是套餐、加购与共享包依次消耗后的合计，与 Qoder 账号卡一致；标「分池」的是同一批额度的明细。');
    }
  }
  lines.push('');
  lines.push('> 现有 Qoder 登录的 token 读不了 credits 历史，所以这里只显示额度。详细 token 推断需要 inputFile 或 cookieFile。');
  return lines.join('\n');
}

function formatCalibrationMarkdown(fit) {
  const lines = [];
  lines.push('# Qoder 探针标定');
  lines.push('');
  lines.push(`- 探针数：${fit.count}`);
  lines.push(`- 方式：${fit.方法}`);
  if (fit.模型) lines.push(`- 模型：${fit.模型}（相对 Flash ${round(fit.相对Flash倍数, 4)}×）`);
  if (fit.说明) lines.push(`- 折算：${fit.说明}`);
  lines.push(`- A（未命中输入）：${fit.a.toExponential(4)} credits/token`);
  lines.push(`- B（缓存命中输入）：${fit.b.toExponential(4)} credits/token`);
  lines.push(`- C（输出）：${fit.c.toExponential(4)} credits/token`);
  lines.push(`- B/A = ${round(fit.b / fit.a, 4)}，C/A = ${round(fit.c / fit.a, 4)}`);
  lines.push('');
  const creditHeader = fit.说明 ? '实测 credits（Flash 等效）' : '实测 credits';
  lines.push(`| 探针 | ${creditHeader} | 拟合 credits | 误差 |`);
  lines.push('|---|---:|---:|---:|');
  for (const r of fit.residuals) {
    lines.push(`| ${r.探针} | ${r.实测credits} | ${r.拟合credits} | ${r.相对误差百分比}% |`);
  }
  lines.push('');
  lines.push('> 3 组探针是精确解，残差 0 是预期结果；≥4 组才是相对误差最小二乘。');
  return lines.join('\n');
}

/* ============================ 9. 插件 ============================ */

function normalizeConfig(options = {}) {
  return {
    cookie: options.cookie || null,
    cookieFile: options.cookieFile || null,
    base: options.base || 'https://qoder.com',
    days: Number(options.days) || 30,
    pageSize: Math.max(1, Math.min(1000, Number(options.pageSize) || 200)),
    maxPages: Math.max(1, Number(options.maxPages) || 50),
    basis: options.basis === 'original' ? 'original' : 'credits',
    // Empty: both ~/.qoder/projects and ~/.qoder-cn/projects are read.
    localDir: options.localDir || '',
    localDirs: Array.isArray(options.localDirs) ? options.localDirs : [],
    noLocal: options.noLocal === true,
    defaultHitRate: clamp(Number(options.defaultHitRate ?? DEFAULT_HIT_RATE), 0, 0.999),
    outputPerMessage:
      Array.isArray(options.outputPerMessage) && options.outputPerMessage.length === 2
        ? options.outputPerMessage.map(Number)
        : OUTPUT_PER_MESSAGE,
    modelFactors:
      options.modelFactors && typeof options.modelFactors === 'object' ? options.modelFactors : {},
    reportToUsage: options.reportToUsage !== false,
    autoImport: options.autoImport !== false,
    intervalMinutes: Math.max(1, Number(options.intervalMinutes) || 5),
    usageLog: options.usageLog || '',
    // Which Qoder web site to read: 'auto' (both, China first), 'cn' or 'intl'.
    site: options.site === 'cn' || options.site === 'intl' ? options.site : 'auto',
    // Pin one entry of plugin-auth.json when several accounts are signed in.
    authKey: options.authKey || '',
    // The page's local service (Plugins → Qoder Usage). 0 = the default port.
    port: Number(options.port) > 0 && Number(options.port) < 65536 ? Number(options.port) : 0,
  };
}

export const QoderUsagePlugin = async (input, options = {}) => {
  const config = normalizeConfig(options);
  const directory = input?.directory || os.homedir();

  // 插件页面（插件 → Qoder 用量）由这个宿主里的本地服务提供：它读 cookie 与
  // 账本，并替页面完成重新登录。端口被别的程序占掉只影响页面，不能因此让
  // 工具和钩子加载失败，所以这里只记日志、不抛出。
  // The page signs in and backfills through the same sites the tool reads:
  // whichever build is signed in, China first. A cookie only verifies on the
  // site it came from, so every candidate gets tried before giving up.
  const pageSites = () => qoderAccountSites(config, directory);

  startPageService({
    port: config.port || undefined,
    directory,
    api: {
      config,
      webUrl: () => `${pageSites()[0].base}/account/usage`,
      sites: () =>
        pageSites().map((s) => ({
          base: s.base,
          agent: s.agent,
          authKey: s.key,
          hasTokens: s.tokens.length > 0,
        })),
      verifyCookie: async (cookie) => {
        for (const s of pageSites()) {
          if (await verifyWebCookie({ ...config, base: s.base }, cookie)) return true;
        }
        return false;
      },
      webHistoryRecords: async (opts = {}) => {
        let last = null;
        for (const s of pageSites()) {
          const web = await webHistoryRecords(
            { ...config, base: s.base },
            { ...opts, agent: s.agent, provider: s.agent },
          );
          if (web.records?.length) return { ...web, site: { base: s.base, agent: s.agent, authKey: s.key } };
          last = web;
        }
        return last || { rows: [], records: [], stats: null, source: 'web', reason: 'no-cookie' };
      },
      importUsageRecords,
    },
  }).catch((err) => {
    try {
      console.error(`[qoder-usage] page service did not start: ${err?.message || err}`);
    } catch {
      // 日志写不出去也不影响插件本身
    }
  });

  return {
    tool: {
      usage: {
        description:
          '查询 Qoder 最近 N 天的 credits 用量，并按标定模型推断 prompt / 输出 token。支持联网拉取或读取已保存的接口 JSON。',
        args: {
          type: 'object',
          properties: {
            days: {
              type: 'number',
              description: '统计最近多少个自然日：1=今天 00:00 起，7=6 天前 00:00 起；默认使用插件选项（30）',
            },
            basis: {
              type: 'string',
              enum: ['original', 'credits'],
              description: '积分口径，默认 credits（实付）；original 用原价反推，内部会按折扣比折算，token 结果应与实付一致',
            },
            includeLocal: {
              type: 'boolean',
              description: '是否扫描本地 ~/.qoder/projects 和 ~/.qoder-cn/projects 校准 h，默认 true',
            },
            inputFile: { type: 'string', description: '离线模式：读取已保存的接口 JSON（接口返回体或 data 数组）' },
            format: { type: 'string', enum: ['markdown', 'json'], description: '返回格式，默认 markdown' },
            report: {
              type: 'boolean',
              description: '是否把本次结果写入 Magpie 的 usage.jsonl（用量 → 概况/请求/会话），默认 true',
            },
            modelFactors: {
              type: 'object',
              additionalProperties: { type: 'number' },
              description: '手动覆盖模型倍数（相对 Qwen3.8-Flash），例如 {"Qwen4-Max-Preview":4}',
            },
          },
          additionalProperties: false,
        },
        async execute(args = {}, ctx = {}) {
          const days = Number(args.days) || config.days;
          const includeLocal = args.includeLocal !== false && !config.noLocal;
          const report = args.report !== false && config.reportToUsage;
          const modelFactors = { ...config.modelFactors, ...(args.modelFactors || {}) };

          const fetched = args.inputFile
            ? loadFromFile(args.inputFile)
            : await fetchForTool(config, directory, days, ctx.abort);

          // 网页历史里大部分操作是「计划内未扣费」（credits=0，original_credits 才是参考值）。
          // 按实付口径会把它们整批丢掉，「用量 → 会话」就看不到 Qoder 的 token 了，
          // 所以网页数据默认用原始口径——这也和网关钩子写进 usage.jsonl 的口径一致。
          // 显式传 basis 时仍按用户的选择。
          const basis =
            args.basis === 'credits' || args.basis === 'original'
              ? args.basis
              : fetched.viaWeb
                ? 'original'
                : config.basis;

          if (fetched.quotaOnly) {
            const localOnly = includeLocal
              ? scanAllLocalUsage(config, windowStartOf(days), Date.now(), ctx.abort, {
                  hitRate: config.defaultHitRate,
                })
              : null;

            if (localOnly?.rows?.length) {
              const outLow = config.outputPerMessage[0] * localOnly.messages;
              const outHigh = config.outputPerMessage[1] * localOnly.messages;
              const outputMid = (outLow + outHigh) / 2;
              const observedH = hitRateFromInputRate(localOnly.observed?.observedFlashRate);
              const hitRate =
                observedH ??
                deriveHitRate(localOnly.promptTokens, localOnly.flashCreditsSum, outputMid) ??
                config.defaultHitRate;
              const derivedLow =
                hitRateFromInputRate(localOnly.observed?.observedFlashRateHigh) ??
                deriveHitRate(localOnly.promptTokens, localOnly.flashCreditsSum, outLow);
              const derivedHigh =
                hitRateFromInputRate(localOnly.observed?.observedFlashRateLow) ??
                deriveHitRate(localOnly.promptTokens, localOnly.flashCreditsSum, outHigh);
              const price = DEFAULT_PRICE_PER_CREDIT;
              const localApiRows = localRowsToApiRows(localOnly.rows, price);
              const stats = buildStats(localApiRows, {
                basis,
                hitRate,
                outputTokens: [outLow, outHigh],
                modelFactors,
                observed: localOnly.observed,
              });
              const records = localUsageRecords(localOnly.rows, {
                hitRate,
                pricePerCredit: price,
                modelFactors,
                observed: localOnly.observed,
              });

              let imported = null;
              if (report && records.length) {
                try {
                  imported = await importUsageRecords(records, {
                    directory,
                    logPath: config.usageLog || '',
                    refresh: true,
                    sourceKind: 'local',
                  });
                } catch (err) {
                  imported = { error: err?.message || String(err) };
                }
              }

              const result = {
                source: 'local',
                localOnly: true,
                days,
                basis,
                overview: stats.overview,
                fees: stats.fees,
                tokens: stats.tokens,
                按来源: stats.按来源,
                按类型: stats.按类型,
                按模型: stats.按模型,
                每日总消耗: stats.每日总消耗,
                倍率说明: multiplierNotes(stats.rows, modelFactors, localOnly.observed),
                calibration: {
                  方法: localOnly.observed?.observedFlashRate
                    ? '本地小输出样本实测输入单价（反解 h）'
                    : '本地 Qoder 会话（API 历史不可读）',
                  本地消息数: localOnly.messages,
                  本地promptToken: Math.round(localOnly.promptTokens),
                  本地credits: round(localOnly.creditsSum, 4),
                  本地实付credits: round(
                    localOnly.rows.reduce((s, r) => s + (r.billable === false ? 0 : r.credits), 0),
                    4,
                  ),
                  本地Flash等效credits: round(localOnly.flashCreditsSum, 4),
                  反解命中率: round(hitRate, 4),
                  反解命中率区间:
                    derivedLow != null && derivedHigh != null
                      ? [round(derivedLow, 4), round(derivedHigh, 4)]
                      : null,
                },
                quota: fetched.quota,
                imported,
                说明: [
                  'Qoder 的 credits 历史接口不接受现有登录 token；这里使用本地 Qoder 会话数据。',
                  '每条本地 usage 请求有 request_id / sessionId，写入 usage.jsonl 后会按真实 Qoder 会话合计到用量页。',
                  '额度仍可通过 Qoder 账号卡查看。',
                ],
              };
              return args.format === 'json' ? JSON.stringify(result, null, 2) : formatUsageMarkdown(result);
            }

            const result = {
              source: 'quota',
              days,
              basis,
              authKey: fetched.authKey || 'qoder',
              quota: fetched.quota || {},
              notes: [
                '现有 Qoder 插件的登录 token 读不了 credits 历史，这里显示的是额度回退。',
                '详细 token 推断需要 inputFile 或 cookieFile。',
              ],
            };
            return args.format === 'json' ? JSON.stringify(result, null, 2) : formatQuotaMarkdown(result);
          }

          let rows = fetched.rows || [];
          // inputFile 也要遵守 days：离线 JSON 里可能装了几十天，不能原样全算
          const requestedStart = days > 0 ? fetched.windowStart || windowStartOf(days) : 0;
          if (args.inputFile && days > 0) {
            rows = rows.filter((r) => {
              const t = toMs(r.time);
              return t ? t >= requestedStart : true;
            });
          }
          if (!rows.length) throw new Error(`最近 ${days} 天没有可统计的记录`);

          const times = rows.map((r) => toMs(r.time)).filter(Boolean);
          const windowStart = requestedStart || (times.length ? Math.min(...times) : Date.now() - days * 864e5);
          const windowEnd = Date.now();

          const local = includeLocal
            ? scanAllLocalUsage(config, windowStart, windowEnd, ctx.abort, {
                hitRate: config.defaultHitRate,
              })
            : null;

          // 覆盖率看「全部 credits」（含免费模型的参考值），它衡量的是本地数据是否完整；
          // 实付只算 billable=true，两者不要混在同一个字段里。
          const apiAllCredits = rows.reduce((s, r) => s + paidCreditsOf(r), 0);
          const apiBilledCredits = rows.reduce(
            (s, r) => s + (r.billable === false ? 0 : paidCreditsOf(r)),
            0,
          );
          const apiOriginalBasis = rows.reduce((s, r) => s + num(r.original_credits), 0);
          // 接口记录的 credits 已按各模型倍率计价；折算成 Flash 等效才能和 A/B/C 对齐
          // 网页历史是按官方倍率推算的稳定口径：本地样本（尤其 Sonus 只有几块）
          // 测出来的倍率噪声很大，不要让它覆盖官方系数，否则同一批数据在报告和
          // 账本里会算出两套 token。
          const observedForFactor = fetched.viaWeb ? null : local?.observed;
          const apiFactorOf = makeFactorResolver({
            modelFactors,
            observed: observedForFactor,
            hitRate: config.defaultHitRate,
          });
          const apiFlashPaid = rows.reduce((s, r) => {
            const f = apiFactorOf(r.model_category, toMs(r.time));
            const paid = paidCreditsOf(r);
            return s + (f && f > 0 ? paid / f : paid);
          }, 0);

          let hitRate = config.defaultHitRate;
          let calibration = null;
          let coverage = null;
          let coverageOk = false;
          let derivedLow = null;
          let derivedHigh = null;

          if (local && local.messages > 0) {
            const localFlashCredits = local.flashCreditsSum;
            coverage = apiAllCredits > 0 ? local.creditsSum / apiAllCredits : 1;
            coverageOk = coverage >= 0.5 && coverage <= 1.6;

            const outLow = config.outputPerMessage[0] * local.messages;
            const outHigh = config.outputPerMessage[1] * local.messages;
            const outMid = (outLow + outHigh) / 2;
            const observedH = hitRateFromInputRate(local.observed?.observedFlashRate);
            const derived = observedH ?? deriveHitRate(local.promptTokens, localFlashCredits, outMid);
            // 单价越高 → h 越低，所以区间的上下界要反着取
            derivedLow =
              hitRateFromInputRate(local.observed?.observedFlashRateHigh) ??
              deriveHitRate(local.promptTokens, localFlashCredits, outLow);
            derivedHigh =
              hitRateFromInputRate(local.observed?.observedFlashRateLow) ??
              deriveHitRate(local.promptTokens, localFlashCredits, outHigh);

            if (coverageOk && derived != null) hitRate = derived;

            const method = !coverageOk
              ? '跳过（本地/接口实付 credits 覆盖率不符）'
              : local.observed?.observedFlashRate
                ? '本地小输出样本实测输入单价（反解 h）'
                : '本地 ratio 反解（窗口内无 Flash 样本，基准用理论单价）';

            calibration = {
              方法: method,
              本地消息数: local.messages,
              本地promptToken: Math.round(local.promptTokens),
              本地credits: round(local.creditsSum, 4),
              本地实付credits: round(
                local.rows.reduce((s, r) => s + (r.billable === false ? 0 : r.credits), 0),
                4,
              ),
              本地Flash等效credits: round(localFlashCredits, 4),
              接口credits: round(apiAllCredits, 4),
              接口实付credits: round(apiBilledCredits, 4),
              接口原始credits: round(apiOriginalBasis, 4),
              覆盖率: round(coverage, 3),
              接口FlashCredits: round(apiFlashPaid, 4),
              覆盖率FlashOnly: apiFlashPaid > 0 ? round(localFlashCredits / apiFlashPaid, 3) : null,
              ...(coverageOk && derived != null
                ? {
                    反解命中率: round(derived, 4),
                    反解命中率区间:
                      derivedLow != null && derivedHigh != null
                        ? [round(derivedLow, 4), round(derivedHigh, 4)]
                        : null,
                  }
                : {}),
            };
          }

          // 账本 cost 始终用实付单价；basis=original 只影响展示列。
          const paidPrice = pricePerCredit(rows, 'credits') || DEFAULT_PRICE_PER_CREDIT;
          const originalPrice = pricePerCredit(rows, 'original') || paidPrice;
          // 本地覆盖率正常时，报告与账本都用本地逐请求数据：prompt 是量出来的，
          // 不再从 credits 反推，这样报告和 usage.jsonl 才是同一套数。
          const localStats =
            local && local.rows?.length && coverageOk
              ? localRowsToApiRows(local.rows, { paidPrice, originalPrice })
              : null;
          const statsRows = localStats || rows;

          let outputTokens;
          if (localStats) {
            outputTokens = [
              localStats.length * config.outputPerMessage[0],
              localStats.length * config.outputPerMessage[1],
            ];
          } else if (fetched.viaWeb) {
            // 和 webHistoryRecords / 网关钩子同一套先验：按操作条数给输出区间，
            // 这样报告和写进 usage.jsonl 的记录才是同一套数。
            outputTokens = [
              statsRows.length * config.outputPerMessage[0],
              statsRows.length * config.outputPerMessage[1],
            ];
          } else {
            // 没有可用的本地数据时，用 Flash 等效 credits 估输出区间，避免高倍率模型把输出放大
            const basePrompt = apiFlashPaid * promptPerCredit(hitRate, 1);
            outputTokens = [basePrompt * 0.0007, basePrompt * 0.006];
          }

          const stats = buildStats(statsRows, {
            basis,
            hitRate,
            outputTokens,
            modelFactors,
            observed: observedForFactor,
          });

          let imported = null;
          if (report) {
            // 账本必须和报告同源：报告用本地就写本地逐请求，报告用接口就写接口操作级，
            // 不再出现「报告算一套、账本写另一套」。
            const records = localStats
              ? localUsageRecords(local.rows, {
                  hitRate,
                  pricePerCredit: paidPrice,
                  modelFactors,
                  observed: local.observed,
                })
              : stats.rows
                  .map((r) => apiUsageRecordOf(r, { agent: fetched.agent, provider: fetched.provider }))
                  .filter(Boolean);
            if (records.length) {
              try {
                imported = await importUsageRecords(records, {
                  directory,
                  logPath: config.usageLog || '',
                  refresh: true,
                  sourceKind: localStats ? 'local' : 'web',
                });
              } catch (err) {
                imported = { error: err?.message || String(err) };
              }
            }
          }

          const result = {
            source: fetched.source,
            viaWeb: fetched.viaWeb === true,
            tokenSource: localStats ? 'local' : 'api',
            apiCoverage: coverage,
            truncated: fetched.truncated === true,
            file: fetched.file || null,
            elapsedMs: fetched.elapsedMs,
            days,
            window: {
              days,
              start: timeText(windowStart),
              end: timeText(windowEnd),
              label: days === 1 ? '今天' : `最近 ${days} 个自然日`,
            },
            basis,
            overview: stats.overview,
            fees: stats.fees,
            tokens: stats.tokens,
            按来源: stats.按来源,
            按类型: stats.按类型,
            按模型: stats.按模型,
            每日总消耗: stats.每日总消耗,
            倍率说明: multiplierNotes(stats.rows, modelFactors, observedForFactor),
            calibration,
            imported,
            说明: [
              localStats
                ? '本报告和 usage.jsonl 都用本地逐请求数据：prompt 来自 context_usage_ratio × 1M，不再从 credits 反推。'
                : fetched.viaWeb
                  ? '数据来自网页 credits 历史（账号级、操作级）。计划内未扣费的操作用 original_credits 反推 token，实付积分仍只算真正扣掉的 credits。'
                  : '本地数据不足，prompt 由实付 credits 反推；这是估算值，不是会话实测值。',
              '等效未命中 token = 积分 / A，不依赖 h，但仍依赖 A 的标定。',
              '输出 token 按该模型单价从「credits − 输入成本」反解；未标定模型输出置 0，不假装是 Flash。',
              'imported 表示已写入 Magpie 的 usage.jsonl，会合计到用量页的概况、请求和会话。',
            ],
          };

          return args.format === 'json' ? JSON.stringify(result, null, 2) : formatUsageMarkdown(result);
        },
      },

      estimate: {
        description:
          '根据 credits、缓存命中率和输出 token 估算 Qoder 的 prompt / 输出 token。不请求接口，适合做预算或单位换算。',
        args: {
          type: 'object',
          properties: {
            credits: { type: 'number', description: 'credits（原始或实付，取决于你要估算的口径）' },
            hitRate: { type: 'number', description: '缓存命中率 h，默认 0.98' },
            outputTokens: { type: 'number', description: '输出 token 总量，默认 0' },
            model: {
              type: 'string',
              description: '模型名，例如 Qwen4-Max-Preview / Qwen3.8-Flash；给定时按官方倍率自动折算',
            },
            at: {
              type: 'string',
              description: '请求时间（ISO 或毫秒），用于取限时折扣当时的倍率，默认现在',
            },
            modelFactor: {
              type: 'number',
              description: '直接指定相对 Qwen3.8-Flash 的价格倍数，优先于 model',
            },
            factor: {
              type: 'number',
              description: 'modelFactor 的别名（兼容 README 里的 factor）',
            },
            format: { type: 'string', enum: ['markdown', 'json'], description: '返回格式，默认 markdown' },
          },
          required: ['credits'],
          additionalProperties: false,
        },
        async execute(args = {}) {
          const credits = Number(args.credits);
          if (!Number.isFinite(credits) || credits < 0) throw new Error('credits 必须是非负数');
          const hitRate = clamp(Number(args.hitRate ?? config.defaultHitRate), 0, 0.999);
          const outputTokens = Math.max(0, Number(args.outputTokens) || 0);
          const at = args.at ? toMs(args.at) || Date.now() : Date.now();
          const multiplier = args.model ? modelMultiplier(args.model, at) : null;
          const factorInput = Number(args.modelFactor ?? args.factor);
          const factor =
            factorInput > 0
              ? factorInput
              : multiplier != null
                ? multiplier / BASE_MULTIPLIER
                : 1;

          const outputCost = PRICE.output * factor * outputTokens;
          const prompt = promptFromCredits(credits, hitRate, outputCost, factor);
          const result = {
            credits,
            hitRate,
            outputTokens,
            model: args.model || null,
            multiplier,
            modelFactor: factor,
            等效未命中token: Math.round((credits / (PRICE.uncachedInput * factor)) || 0),
            promptToken: Math.round(prompt),
            缓存命中token: Math.round(prompt * hitRate),
            未命中token: Math.round(prompt * (1 - hitRate)),
            输出token: Math.round(outputTokens),
            输出折算积分: round(outputCost, 6),
            总token: Math.round(prompt + outputTokens),
          };

          if (args.format === 'json') return JSON.stringify(result, null, 2);
          return [
            `# Qoder credits → token 估算`,
            '',
            `- credits：${credits}`,
            `- h：${hitRate}`,
            `- 输出 token：${fmtInt(outputTokens)}`,
            ...(args.model ? [`- 模型：${args.model}（${multiplier != null ? `${round(multiplier, 3)}×` : '无倍率记录'}）`] : []),
            `- 相对 Flash 倍数：${round(factor, 4)}`,
            '',
            `- 等效未命中 token：${fmtYi(result.等效未命中token)}`,
            `- prompt token：${fmtYi(result.promptToken)}`,
            `- 缓存命中 token：${fmtYi(result.缓存命中token)}`,
            `- 未命中 token：${fmtYi(result.未命中token)}`,
            `- 输出折算积分：${result.输出折算积分}`,
            `- 总 token：约 ${fmtYi(result.总token)}`,
            ...(args.model && !(factorInput > 0)
              ? [
                  '',
                  '> 这里用的是官方「Credits 用量参考系数」，它只用于横向比较，不代表逐 token 的严格倍数。',
                  '> 想要更准，跑一次 magpie-qoder-usage_usage（会扫本地会话实测折算），或直接给 modelFactor。',
                ]
              : []),
          ].join('\n');
        },
      },

      calibrate: {
        description:
          '用 3 组以上 SSE 探针重新标定 Qoder 的 A/B/C 价格系数。completion 必须是已包含 reasoning 的 completion_tokens。默认按 Qwen3.8-Flash（0.1×）基准；探针用的是别的模型时给 model，会先把 credits 折算成 Flash 等效。',
        args: {
          type: 'object',
          properties: {
            probes: {
              type: 'array',
              minItems: 3,
              description: '探针数组：{case?, prompt, cached?, completion, credits}',
              items: {
                type: 'object',
                properties: {
                  case: { type: 'string' },
                  prompt: { type: 'number' },
                  cached: { type: 'number' },
                  completion: { type: 'number' },
                  credits: { type: 'number' },
                },
                required: ['prompt', 'completion', 'credits'],
                additionalProperties: false,
              },
            },
            model: {
              type: 'string',
              description: '探针使用的模型，默认 Qwen3.8-Flash；给了会按倍率把 credits 折算成 Flash 等效',
            },
            at: {
              type: 'string',
              description: '探针请求时间（ISO 或毫秒），用于取当时的限时倍率；默认现在',
            },
            format: { type: 'string', enum: ['markdown', 'json'], description: '返回格式，默认 markdown' },
          },
          required: ['probes'],
          additionalProperties: false,
        },
        async execute(args = {}) {
          const model = args.model || 'Qwen3.8-Flash';
          const at = args.at ? toMs(args.at) || Date.now() : Date.now();
          // 探针可能是在促销期跑的：按探针当时的倍率折算，而不是按调用这一刻
          const factor = makeFactorResolver({ modelFactors: config.modelFactors })(model, at) ?? 1;
          const probes = (args.probes || []).map((p) => ({
            ...p,
            credits: factor > 0 ? Number(p.credits) / factor : Number(p.credits),
          }));
          const fit = fitPrices(probes);
          fit.模型 = model;
          fit.相对Flash倍数 = factor;
          if (factor !== 1) fit.说明 = `已把 ${model} 的 credits 除以 ${round(factor, 4)} 折算为 Flash 等效`;
          return args.format === 'json' ? JSON.stringify(fit, null, 2) : formatCalibrationMarkdown(fit);
        },
      },

      login: {
        description:
          '登录 Qoder 网页。会打开一个独立的浏览器窗口，你在里面登录 qoder.com（qoder-cn 账号打开 qoder.com.cn）；登录成功后本插件保存网页会话 Cookie（~/.qoder-usage/cookie.txt），并用网页 credits 历史回填最近 N 天的用量。Qoder 1.1.86 起本地会话不再写 usage，这类用量只能靠网页 credits 记录推算。',
        args: {
          type: 'object',
          properties: {
            days: { type: 'number', description: '回填最近多少天，默认使用插件选项（30）' },
            timeoutSeconds: { type: 'number', description: '等待登录的秒数，默认 240' },
            browser: {
              type: 'string',
              enum: ['auto', 'edge', 'chrome'],
              description: '用哪个浏览器打开登录页，默认 auto',
            },
            clear: {
              type: 'boolean',
              description: '先丢弃已保存的 Cookie 再登录，默认 false；已保存且仍有效时直接复用，不弹窗口',
            },
            report: {
              type: 'boolean',
              description: '是否把回填结果写入 Magpie 的 usage.jsonl，默认 true',
            },
            format: { type: 'string', enum: ['markdown', 'json'], description: '返回格式，默认 markdown' },
          },
          additionalProperties: false,
        },
        async execute(args = {}, ctx = {}) {
          const days = Math.max(1, Number(args.days) || config.days);
          const timeoutMs = Math.max(30, Number(args.timeoutSeconds) || 240) * 1000;
          const report = args.report !== false && config.reportToUsage;
          if (args.clear === true) clearWebCookie();

          // 网页接口跟着现有登录的站点走：qoder-cn 账号只能读 qoder.com.cn，
          // 否则 Cookie 抓到了也验不过、回填还会被记到国际版名下。
          const loginSites = qoderAccountSites(config, directory);
          const site = loginSites[0];
          const webConfig = { ...config, base: site.base };

          // 用接口验一次：只有它认这个 Cookie，才算登录成功。已保存的会话可能
          // 属于另一个站点，所以每个候选站点都试一遍，别把有效 Cookie 当过期。
          const verify = async (cookie) => {
            for (const s of loginSites) {
              if (await verifyWebCookie({ ...config, base: s.base }, cookie, { signal: ctx.abort })) return true;
            }
            return false;
          };

          const phases = [];
          let cookie = args.clear === true ? null : tryResolveCookie(webConfig);
          let reused = false;
          if (cookie) {
            reused = await verify(cookie);
            if (!reused) cookie = null;
          }

          let captured = null;
          if (!cookie) {
            captured = await captureWebCookie({
              url: `${site.base}/account/usage`,
              browser: args.browser || 'auto',
              timeoutMs,
              verify,
              onPhase: (phase) => phases.push(phase),
            });
            cookie = captured.cookie;
          }

          // 会话属于哪个站点就用哪个站点取数：优先有记录的那个。
          let web = null;
          let usedSite = site;
          for (const s of loginSites) {
            const got = await webHistoryRecords(
              { ...config, base: s.base, cookie },
              { days, signal: ctx.abort, agent: s.agent, provider: s.agent },
            );
            if (!web || (got.records?.length || 0) > (web.records?.length || 0)) {
              web = got;
              usedSite = s;
            }
          }
          if (!web) web = { rows: [], records: [], stats: null, fetched: null };

          let imported = null;
          if (report && web.records.length) {
            try {
              imported = await importUsageRecords(web.records, {
                directory,
                logPath: config.usageLog || '',
                refresh: true,
                sourceKind: 'web',
              });
            } catch (err) {
              imported = { error: err?.message || String(err) };
            }
          }

          const result = {
            loggedIn: true,
            cookieSource: reused ? 'stored' : 'new',
            cookieFile: WEB_COOKIE_FILE,
            site: { base: usedSite.base, agent: usedSite.agent, authKey: usedSite.key },
            browser: captured?.browser || null,
            phases,
            days,
            apiTotal: web.fetched?.total ?? web.rows.length,
            truncated: web.fetched?.truncated === true,
            记录数: web.records.length,
            fees: web.stats?.fees || null,
            tokens: web.stats?.tokens || null,
            按模型: web.stats?.按模型 || [],
            imported,
            说明: [
              'Cookie 只保存在本机 ~/.qoder-usage/cookie.txt（0600），不要提交到仓库或发到聊天里。',
              'Cookie 过期后重跑本命令即可；已失效时 verify 会自动判定，不会拿旧 Cookie 蒙混过关。',
              '网页历史是操作级汇总，没有逐请求的时间和会话，账本里按 qoder-api-<cli|ide>-<日期> 归组。',
            ],
          };

          if (args.format === 'json') return JSON.stringify(result, null, 2);
          const lines = [
            '# Qoder 网页登录',
            '',
            `- 结果：已登录（Cookie ${reused ? '复用已保存的会话' : `由 ${result.browser || '浏览器'} 抓取`}）`,
            `- 站点：${result.site?.base || ''}（记账为 ${result.site?.agent || 'qoder'}）`,
            `- 保存位置：${WEB_COOKIE_FILE}`,
            `- 回填窗口：最近 ${days} 天`,
            `- 历史记录：${result.记录数} 条${result.apiTotal ? `（接口总数 ${result.apiTotal}${result.truncated ? '，本次被分页上限截断' : ''}）` : ''}`,
          ];
          if (result.fees) {
            lines.push(`- 实付积分：${result.fees.实付积分}（原始 ${result.fees.原始积分}）`);
            lines.push(`- 实付金额：$${result.fees.实付金额}`);
          }
          if (result.tokens) {
            lines.push(
              `- 估算 token：prompt ${fmtYi(result.tokens.promptToken)} / 输出 ${fmtYi(result.tokens.输出token)}（h=${result.tokens.命中率}）`,
            );
          }
          if (result.按模型?.length) {
            lines.push('');
            lines.push('| 模型 | 记录 | credits | prompt | 输出 |');
            lines.push('| --- | --- | --- | --- | --- |');
            for (const m of result.按模型) {
              lines.push(`| ${m.key} | ${m.count} | ${round(m.credits, 4)} | ${fmtYi(m.prompt)} | ${fmtYi(m.out)} |`);
            }
          }
          if (imported) {
            lines.push('');
            lines.push(
              imported.error
                ? `> 写入 usage.jsonl 失败：${imported.error}`
                : `> 已写入 usage.jsonl ${imported.imported} 条，修正 ${imported.updated || 0} 条（跳过 ${imported.skipped} 条未变化/已导入的）`,
            );
          }
          return lines.join('\n');
        },
      },
    },
  };
};

// The gateway hook imports the local scan and the ledger writer from here,
// so the tool and the background import share one record shape.
export const _qoderUsage = {
  DEFAULT_PRICE_PER_CREDIT,
  MODEL_LABEL,
  MODEL_LABEL_SCHEDULE,
  modelLabel,
  normalizeConfig,
  localDirsOf,
  scanLocalUsage,
  scanAllLocalUsage,
  scanHitRate,
  localUsageRecords,
  apiUsageRecordOf,
  importUsageRecords,
  usageLogPath,
  importedStatePath,
  formatQuotaMarkdown,
  webHistoryRecords,
  tryResolveCookie,
  verifyWebCookie,
  qoderSiteOf,
  qoderAccountSites,
  modelMultiplier,
  MULTIPLIER_SCHEDULE,
  WEB_COOKIE_FILE,
};

// OpenCode v1 entry: with a default export of { id, server } the host takes
// `server` as the plugin, so this module stays one plugin — the one above —
// and the page service it starts is not registered a second time.
export default { id: 'magpie-qoder-usage', server: QoderUsagePlugin };

