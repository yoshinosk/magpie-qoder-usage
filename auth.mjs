/**
 * 复用已有的 Qoder 插件登录（@magpie-community/opencode-qoder-auth）。
 *
 * 本文件不注册 provider、不做登录。它只读取 Magpie 的 plugin-auth.json 里
 * 现有 Qoder 插件保存的账号（provider id: qoder / qoder#xxxxxx），用其中的
 * deviceToken / access 去读 Qoder 用量。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const UA = 'magpie-qoder-usage';

export function readStoredAuth(directory) {
  return readStoredAuths(directory)[0] || null;
}

// readStoredAuths lists every Qoder account in plugin-auth.json. Both builds
// keep their own entry ("qoder" and "qoder-cn"), and a user may be signed in to
// both — picking only the first one hid the China account entirely.
export function readStoredAuths(directory) {
  const file = path.join(directory || os.homedir(), 'plugin-auth.json');
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  const out = [];
  for (const key of Object.keys(data)) {
    const isQoder = key === 'qoder' || key.startsWith('qoder#');
    const isCn = key === 'qoder-cn' || key.startsWith('qoder-cn#');
    if (!isQoder && !isCn) continue;
    out.push({ key, auth: data[key], file, site: isCn ? 'cn' : 'intl' });
  }
  // qoder first, then qoder-cn: the order the entries were always read in.
  return out.sort((a, b) => (a.site === b.site ? a.key.localeCompare(b.key) : a.site === 'intl' ? -1 : 1));
}

function authOf(stored) {
  const auth = stored.auth || {};
  const tokens = [];
  if (auth.type === 'api' && auth.key) tokens.push(auth.key);
  if (auth.deviceToken) tokens.push(auth.deviceToken);
  if (auth.access) tokens.push(auth.access);
  if (auth.key) tokens.push(auth.key);
  const cn = stored.site ? stored.site === 'cn' : String(stored.key).startsWith('qoder-cn');
  return {
    key: stored.key,
    auth,
    tokens: [...new Set(tokens.filter(Boolean))],
    apiBase: cn ? 'https://qoder.com.cn' : 'https://qoder.com',
    openapi: cn ? 'https://openapi.qoder.com.cn' : 'https://openapi.qoder.sh',
    site: cn ? 'cn' : 'intl',
  };
}

// resolveQoderAuths returns every signed-in account, preferred one first.
// `prefer` is 'cn' | 'intl' | 'auto'; `authKey` pins an explicit entry.
export function resolveQoderAuths(directory, { prefer = 'auto', authKey = '' } = {}) {
  const all = readStoredAuths(directory).map(authOf);
  if (!all.length) return [];
  const pinned = authKey ? all.filter((a) => a.key === authKey) : [];
  if (pinned.length) return [...pinned, ...all.filter((a) => a.key !== authKey)];
  const want = prefer === 'cn' || prefer === 'intl' ? prefer : all.some((a) => a.site === 'cn') ? 'cn' : 'intl';
  return [...all.filter((a) => a.site === want), ...all.filter((a) => a.site !== want)];
}

export function resolveQoderAuth(directory, opts) {
  const first = resolveQoderAuths(directory, opts)[0];
  if (!first) return { key: '', auth: null, tokens: [], apiBase: 'https://qoder.com', openapi: 'https://openapi.qoder.sh' };
  return first;
}

export function authApiHeaders(token, base = 'https://qoder.com') {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'User-Agent': UA,
    Referer: `${base}/account/usage`,
    'x-requested-with': 'XMLHttpRequest',
  };
}

export async function fetchQoderUsage(token, openapi = 'https://openapi.qoder.sh') {
  const res = await fetch(`${openapi}/sash/api/v2/me/usage`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'Cosy-ClientType': '10',
      'User-Agent': 'Qoder',
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw Object.assign(new Error(`Qoder 用量接口 HTTP ${res.status}`), { status: res.status });
  return await res.json();
}

// RFC3339 是 Qoder 把时间写成文本时的格式；别的写法按秒/毫秒的 epoch 读，
// 与 packages/qoder 的 when 一致。
const RFC3339 = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/i;

function when(v) {
  if (typeof v === 'string' && RFC3339.test(v) && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString();
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v.trim()) : NaN;
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return new Date(Math.trunc(n < 1e12 ? n * 1000 : n)).toISOString();
}

// gfmt 取自 packages/qoder（它的 index.mjs）：平常就是数字本身，只在两端
// 极端值上用指数，这样同一个池在这里和账号卡上读出来一样。
function gfmt(n) {
  const [m, e] = Number(n).toExponential().split('e');
  const x = Number(e);
  if (x < -4 || x >= 6) return `${m}e${x < 0 ? '-' : '+'}${String(Math.abs(x)).padStart(2, '0')}`;
  return String(n);
}

// SPENT_IN_TURN 是 Qoder「依次消耗」的三个池：套餐 credits、账号自己的
// 加购 credits、团队共享的 credits（先到期先用）。packages/qoder 也把它们
// 算成一个数，所以套餐用光但还有加购，不算账号用光。
const SPENT_IN_TURN = new Set(['Credits', 'Add-on credits', 'Shared credits']);

/**
 * 解析 /sash/api/v2/me/usage 的 qoderUsage 额度。
 *
 * 逐字段对齐 @magpie-community/opencode-qoder-auth 的 parseUsage
 * （packages/qoder/index.mjs）：同样的池、同样的合计、同样的 resetsAt 规则，
 * 所以这里显示的额度与「供应商」页的 Qoder 账号卡一致。
 * 唯一差别：notModels（哪些模型不占额度）要用线上模型列表才算得出，这里
 * 不读列表，所以不标注。
 */
export function parseQoderUsage(env) {
  if (env?.displayMode === 'enterprise') return { plan: 'Enterprise', windows: [] };
  const u = env?.qoderUsage;
  // 只有 displayMode "qoder" 才带 qoderUsage；别的模式是「没读到额度」，不是 0
  if (env?.displayMode !== 'qoder' || !u || typeof u !== 'object' || Array.isArray(u)) {
    return { error: 'Qoder 没有返回额度数据', windows: [] };
  }
  const field = (a, b) => (u[a] !== undefined ? u[a] : u[b]);
  const num = (v) => v === undefined || v === null || typeof v === 'number';
  const str = (v) => v === undefined || v === null || typeof v === 'string';
  const out = { windows: [] };
  const plan = field('userType', 'user_type');
  if (typeof plan === 'string') out.plan = plan;
  const until = when(field('expiresAt', 'expires_at'));
  if (until) out.until = until;
  const turn = [];
  const add = (b, name) => {
    if (b === null || typeof b !== 'object' || Array.isArray(b)) return;
    if (![b.total, b.cap, b.used, b.remaining].every(num) || !str(b.name) || !str(b.unit)) return;
    const total = b.total ?? b.cap;
    if (total == null || total <= 0 || (b.used == null && b.remaining == null)) return;
    const used = b.used != null ? b.used : total - b.remaining;
    if (used < 0) return;
    const unit = b.unit || 'credits';
    const w = {
      name: b.name || name,
      used: Math.min(100, (100 * used) / total),
      display: `${gfmt(used)} / ${gfmt(total)} ${unit}`,
      amount: used,
      limit: total,
      unit,
    };
    // 套餐的 credits 随套餐重置；加购/共享包不随它重置，所以只有这一池挂 resetsAt
    if (name === 'Credits' && until) w.resetsAt = until;
    out.windows.push(w);
    if (SPENT_IN_TURN.has(name)) turn.push({ w, used: Math.min(used, total), total, unit });
  };
  add(field('userQuota', 'user_quota'), 'Credits');
  add(field('addOnQuota', 'add_on_quota'), 'Add-on credits');
  add(field('orgResourcePackage', 'org_resource_package'), 'Shared credits');
  // 一个合计：只在三池同单位时给，各池标 aside 留在旁边
  if (turn.length > 1 && turn.every((p) => p.unit === turn[0].unit)) {
    const used = turn.reduce((a, p) => a + p.used, 0);
    const total = turn.reduce((a, p) => a + p.total, 0);
    for (const p of turn) p.w.aside = true;
    const sum = {
      name: 'Total credits',
      used: Math.min(100, (100 * used) / total),
      display: `${gfmt(used)} / ${gfmt(total)} ${turn[0].unit}`,
      amount: used,
      limit: total,
      unit: turn[0].unit,
    };
    if (until && turn.some((p) => p.w.resetsAt)) sum.resetsAt = until;
    out.windows.unshift(sum);
  }
  const dedicated = field('dedicatedResourcePackages', 'dedicated_resource_packages');
  for (const b of Array.isArray(dedicated) ? dedicated : []) add(b, 'Dedicated credits');
  // 0/0 的池：Qoder 客户端把它算成「没有额度了」，不写就是一条额度都不显示
  if (out.windows.length === 0) {
    const zero = (b) => b !== null && typeof b === 'object' && !Array.isArray(b) && (b.total ?? b.cap) === 0;
    const pools = [
      field('userQuota', 'user_quota'),
      field('addOnQuota', 'add_on_quota'),
      field('orgResourcePackage', 'org_resource_package'),
    ];
    if (pools.some(zero)) out.windows.push({ name: 'Credits', used: 100, display: '0 credits left' });
  }
  return out;
}

export const _qoderAuth = { readStoredAuth, readStoredAuths, resolveQoderAuth, resolveQoderAuths, authApiHeaders, fetchQoderUsage, parseQoderUsage };
