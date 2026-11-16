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
  const file = path.join(directory || os.homedir(), 'plugin-auth.json');
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  const keys = Object.keys(data);
  const key =
    keys.find((k) => k === 'qoder') ||
    keys.find((k) => k.startsWith('qoder#')) ||
    keys.find((k) => k === 'qoder-cn') ||
    keys.find((k) => k.startsWith('qoder-cn#'));
  if (!key) return null;
  return { key, auth: data[key], file };
}

export function resolveQoderAuth(directory) {
  const stored = readStoredAuth(directory);
  if (!stored) return { key: '', auth: null, tokens: [], apiBase: 'https://qoder.com', openapi: 'https://openapi.qoder.sh' };
  const auth = stored.auth || {};
  const tokens = [];
  if (auth.type === 'api' && auth.key) tokens.push(auth.key);
  if (auth.deviceToken) tokens.push(auth.deviceToken);
  if (auth.access) tokens.push(auth.access);
  if (auth.key) tokens.push(auth.key);
  const cn = String(stored.key).startsWith('qoder-cn');
  return {
    key: stored.key,
    auth,
    tokens: [...new Set(tokens.filter(Boolean))],
    apiBase: cn ? 'https://qoder.com.cn' : 'https://qoder.com',
    openapi: cn ? 'https://openapi.qoder.com.cn' : 'https://openapi.qoder.sh',
  };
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

function when(v) {
  if (typeof v === 'string' && v.trim()) {
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return new Date(t).toISOString();
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return new Date(n < 1e12 ? n * 1000 : n).toISOString();
  }
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  }
  return undefined;
}

function fmt(n) {
  return Number.isInteger(n) ? String(n) : Number(n).toFixed(2).replace(/\.?0+$/, '');
}

/** 解析 /sash/api/v2/me/usage 的 qoderUsage 额度。 */
export function parseQoderUsage(env) {
  if (env?.displayMode === 'enterprise') return { plan: 'Enterprise', windows: [] };
  const u = env?.qoderUsage;
  if (!u || typeof u !== 'object' || Array.isArray(u)) {
    return { error: 'Qoder 没有返回额度数据', windows: [] };
  }
  const field = (a, b) => (u[a] !== undefined ? u[a] : u[b]);
  const until = when(field('expiresAt', 'expires_at'));
  const windows = [];
  const add = (b, name) => {
    if (!b || typeof b !== 'object' || Array.isArray(b)) return;
    const total = Number(b.total ?? b.cap ?? 0);
    const usedRaw = b.used != null ? Number(b.used) : b.remaining != null ? total - Number(b.remaining) : NaN;
    if (!(total > 0) || !Number.isFinite(usedRaw) || usedRaw < 0) return;
    const used = Math.min(usedRaw, total);
    const unit = String(b.unit || 'credits');
    windows.push({
      name: b.name || name,
      used: Math.min(100, (100 * used) / total),
      display: `${fmt(used)} / ${fmt(total)} ${unit}`,
      amount: used,
      limit: total,
      unit,
      ...(until ? { resetsAt: until } : {}),
    });
  };
  add(field('userQuota', 'user_quota'), 'Credits');
  add(field('addOnQuota', 'add_on_quota'), 'Add-on credits');
  add(field('orgResourcePackage', 'org_resource_package'), 'Shared credits');
  if (windows.length === 0) {
    const zero = (b) => b && typeof b === 'object' && !Array.isArray(b) && (b.total ?? b.cap) === 0;
    const pools = [
      field('userQuota', 'user_quota'),
      field('addOnQuota', 'add_on_quota'),
      field('orgResourcePackage', 'org_resource_package'),
    ];
    if (pools.some(zero)) {
      windows.push({ name: 'Credits', used: 100, display: '0 credits left', amount: 0, limit: 0, unit: 'credits' });
    }
  }
  const plan = field('userType', 'user_type');
  return {
    ...(typeof plan === 'string' ? { plan } : {}),
    ...(until ? { until } : {}),
    windows,
  };
}

export const _qoderAuth = { readStoredAuth, resolveQoderAuth, authApiHeaders, fetchQoderUsage, parseQoderUsage };
