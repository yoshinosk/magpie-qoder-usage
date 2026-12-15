#!/usr/bin/env node
/**
 * 不经过 agent，直接把 Qoder 的本地产量写进 Magpie 的 usage.jsonl。
 *
 * 默认复用现有 Qoder 插件的登录（plugin-auth.json）；也可以给可选 Cookie 或离线文件。
 *
 * 用法：
 *   node refresh.mjs --days 7 --config-dir ~/.config/magpie
 *   node refresh.mjs --days 7 --cookie-file ./cookie.txt
 *   node refresh.mjs --input ./data.json
 *   node refresh.mjs --no-local
 *
 * 它会调用和 magpie-qoder-usage_usage 相同的逻辑，把记录写进 --config-dir 下的
 * usage.jsonl；因为不经过任何模型，所以不会增加 Magpie 的请求 / 会话 / token 用量。
 */

import os from 'node:os';
import path from 'node:path';
import { QoderUsagePlugin } from './index.mjs';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v == null) throw new Error(`${a} 缺少取值`);
      return v;
    };
    switch (a) {
      case '--days':
        out.days = Number(next()) || 30;
        break;
      case '--input':
        out.input = next();
        break;
      case '--cookie-file':
        out.cookieFile = next();
        break;
      case '--config-dir':
        out.configDir = next();
        break;
      case '--log':
        out.log = next();
        break;
      case '--no-local':
        out.noLocal = true;
        break;
      case '--json':
        out.json = true;
        break;
      case '-h':
      case '--help':
        out.help = true;
        break;
      default:
        if (a.startsWith('--')) throw new Error(`未知参数 ${a}`);
        if (!out.input) out.input = a;
        else throw new Error(`多余参数 ${a}`);
    }
  }
  return out;
}

function fmtYi(n) {
  const v = Number(n) || 0;
  if (Math.abs(v) >= 1e8) return `${(v / 1e8).toFixed(2)} 亿`;
  if (Math.abs(v) >= 1e4) return `${(v / 1e4).toFixed(1)} 万`;
  return String(Math.round(v));
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`Qoder 用量导入

  node refresh.mjs [选项]

  --days <N>          最近 N 天（默认 30）
  --input <file>      离线读取接口 JSON（不需要登录/Cookie）
  --cookie-file <p>   可选的网页 Cookie（详细历史回退）
  --config-dir <p>    Magpie 配置目录：读取 plugin-auth.json，并把记录写进 usage.jsonl
  --log <file>        直接指定 usage.jsonl（默认在 --config-dir 下）
  --no-local          不扫描本地 ~/.qoder / ~/.qoder-cn
  --json              输出完整 JSON
`);
  process.exit(0);
}

const configDir =
  args.configDir || process.env.MAGPIE_CONFIG_DIR || path.join(os.homedir(), '.config', 'magpie');

const hooks = await QoderUsagePlugin(
  { directory: configDir },
  {
    cookieFile: args.cookieFile,
    days: args.days,
    noLocal: args.noLocal,
    usageLog: args.log,
  },
);

const raw = await hooks.tool.usage.execute(
  {
    days: args.days,
    inputFile: args.input,
    includeLocal: !args.noLocal,
    format: 'json',
  },
  {},
);

const data = JSON.parse(raw);
if (args.json) {
  console.log(raw);
} else {
  const t = data.tokens || {};
  console.log(
    [
      data.imported?.error
        ? `写入 Magpie 用量失败：${data.imported.error}`
        : data.imported?.imported || data.imported?.updated || data.imported?.relabeled
          ? `已写入 ${data.imported.imported} 条、修正 ${data.imported.updated || 0} 条、改模型名 ${data.imported.relabeled || 0} 条到 ${data.imported.log}`
          : `Magpie 用量已是最新（跳过 ${data.imported?.skipped || 0} 条）`,
      data.imported?.migrated ? `已把 ${data.imported.migrated} 条旧的 reported 记录改为普通本地记录` : '',
      `时间范围：${data.overview?.开始时间 || '-'} ~ ${data.overview?.结束时间 || '-'}`,
      `记录数：${data.overview?.记录数 || 0}`,
      `h：${t.命中率}（${t.命中率区间?.[0]} ~ ${t.命中率区间?.[1]}）`,
      `prompt token：${fmtYi(t.promptToken)}（${t.promptToken}）`,
      `总 token：${fmtYi(t.总token)}（${t.总token}）`,
      `实付积分：${data.fees?.实付积分 ?? '-'}（计划内 ${data.fees?.计划内积分 ?? 0}）`,
    ]
      .filter(Boolean)
      .join('\n'),
  );
}
