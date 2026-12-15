/**
 * 网页登录：打开一个**独立**的浏览器配置，让用户在 qoder.com 上登录，
 * 登录完成后通过 DevTools 协议读取这次会话的 Cookie，交给插件去读
 * credits 历史。
 *
 * 为什么不直接读日常浏览器的 Cookie：
 *   - Chromium 的 Cookies 库被浏览器进程独占锁定，读不到；
 *   - Chrome/Edge 127+ 起用 app-bound 加密，换一个进程解不开。
 * 自己启动的浏览器没有这两个问题：Cookie 是它自己刚写进内存的，
 * 通过 Network.getAllCookies 读出来就是当前真实的会话（含 HttpOnly）。
 *
 * 这里只用专用配置目录 ~/.qoder-usage/browser，不碰用户的日常配置。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

export const WEB_DIR = path.join(os.homedir(), '.qoder-usage');
export const WEB_COOKIE_FILE = path.join(WEB_DIR, 'cookie.txt');
export const WEB_PROFILE_DIR = path.join(WEB_DIR, 'browser');

const QODER_HOST = /(^|\.)qoder\.com(\.cn)?$/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ 浏览器 ------------------------------ */

function browserCandidates(pref) {
  const win = [
    ['chrome', path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe')],
    ['chrome', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'],
    ['chrome', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'],
    ['edge', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'],
    ['edge', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'],
  ];
  const mac = [
    ['chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
    ['edge', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
  ];
  const linux = [
    ['chrome', '/usr/bin/google-chrome'],
    ['chrome', '/usr/bin/google-chrome-stable'],
    ['edge', '/usr/bin/microsoft-edge'],
  ];
  const list = process.platform === 'win32' ? win : process.platform === 'darwin' ? mac : linux;
  return list.filter(([name]) => pref === 'auto' || pref === name);
}

/** 找到用来登录的 Chromium 浏览器；找不到就返回 null。 */
export function findBrowser(pref = 'auto') {
  for (const [name, file] of browserCandidates(pref)) {
    try {
      if (fs.existsSync(file)) return { name, file };
    } catch {
      // 路径不存在就当没有
    }
  }
  return null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function killBrowser(proc) {
  if (!proc) return;
  try {
    if (process.platform === 'win32') {
      // taskkill 不在 PATH 里时（例如在受限宿主中运行）spawn 会抛 ENOENT，
      // 必须挂 error 事件，否则它是一个未捕获的 'error'，会把整个进程打掉。
      const root = process.env.SystemRoot || 'C:\\Windows';
      const exe = path.join(root, 'System32', 'taskkill.exe');
      const child = spawn(fs.existsSync(exe) ? exe : 'taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore',
      });
      child.on('error', () => {
        try {
          proc.kill();
        } catch {
          // 已经退出
        }
      });
    } else {
      process.kill(-proc.pid, 'SIGTERM');
    }
  } catch {
    try {
      proc.kill();
    } catch {
      // 已经退出
    }
  }
}

/* --------------------------- DevTools 协议 --------------------------- */

/**
 * 极简 WebSocket 客户端，只够跟本机的 CDP 端点说话：
 * 握手 + 文本帧收发（支持分片），不引第三方依赖。
 */
function wsConnect(url) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const sock = net.connect(Number(u.port || 80), u.hostname);
    sock.setNoDelay(true);
    const key = crypto.randomBytes(16).toString('base64');
    let buf = Buffer.alloc(0);
    let open = false;
    let acc = '';
    let nextId = 0;
    const pending = new Map();

    const dispatch = (text) => {
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        waiter(msg);
      }
    };

    const parse = () => {
      while (true) {
        if (buf.length < 2) return;
        const op = buf[0] & 0xf;
        const fin = buf[0] & 0x80;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (op === 1 || op === 0) {
          acc += payload.toString('utf8');
          if (fin) {
            const text = acc;
            acc = '';
            dispatch(text);
          }
        }
        // 其余 opcode（ping/pong/binary）用不到，直接忽略
      }
    };

    sock.on('connect', () => {
      sock.write(
        `GET ${u.pathname} HTTP/1.1\r\n` +
          `Host: ${u.host}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${key}\r\n` +
          'Sec-WebSocket-Version: 13\r\n\r\n',
      );
    });

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!open) {
        const head = buf.toString('utf8');
        const end = head.indexOf('\r\n\r\n');
        if (end < 0) return;
        if (!/HTTP\/1\.1 101/.test(head.slice(0, 40))) {
          reject(new Error(`CDP 握手失败：${head.split('\r\n')[0]}`));
          sock.destroy();
          return;
        }
        open = true;
        buf = buf.subarray(end + 4);
      }
      parse();
    });

    sock.on('error', reject);
    sock.on('close', () => {
      for (const [, waiter] of pending) waiter({ error: { message: 'socket closed' } });
      pending.clear();
    });

    const cdp = {
      call(method, params = {}, timeoutMs = 15000) {
        const id = ++nextId;
        const text = JSON.stringify({ id, method, params });
        const payload = Buffer.from(text, 'utf8');
        const mask = crypto.randomBytes(4);
        let head;
        if (payload.length < 126) head = Buffer.from([0x81, 0x80 | payload.length]);
        else if (payload.length < 65536) {
          head = Buffer.alloc(4);
          head[0] = 0x81;
          head[1] = 0x80 | 126;
          head.writeUInt16BE(payload.length, 2);
        } else {
          head = Buffer.alloc(10);
          head[0] = 0x81;
          head[1] = 0x80 | 127;
          head.writeBigUInt64BE(BigInt(payload.length), 2);
        }
        const masked = Buffer.alloc(payload.length);
        for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
        sock.write(Buffer.concat([head, mask, masked]));
        return new Promise((res) => {
          const timer = setTimeout(() => {
            pending.delete(id);
            res({ error: { message: `CDP ${method} 超时` } });
          }, timeoutMs);
          pending.set(id, (msg) => {
            clearTimeout(timer);
            res(msg);
          });
        });
      },
      close() {
        try {
          sock.destroy();
        } catch {
          // 已经关了
        }
      },
    };

    // 用 open 之后才 resolve，避免调用方在握手完成前就发指令
    const wait = () => (open ? resolve(cdp) : setTimeout(wait, 40));
    wait();
    setTimeout(() => {
      if (!open) {
        reject(new Error('CDP 连接超时'));
        sock.destroy();
      }
    }, 15000).unref?.();
  });
}

async function devtoolsPages(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error(`DevTools HTTP ${res.status}`);
  return await res.json();
}

function cookieHeaderOf(cookies) {
  const byName = new Map();
  for (const c of Array.isArray(cookies) ? cookies : []) {
    const domain = String(c?.domain || '').replace(/^\./, '');
    if (!QODER_HOST.test(domain)) continue;
    // expires 是秒；-1 表示会话 Cookie，保留
    if (typeof c.expires === 'number' && c.expires > 0 && c.expires * 1000 < Date.now()) continue;
    if (!c?.name) continue;
    byName.set(c.name, c.value ?? '');
  }
  return [...byName].map(([k, v]) => `${k}=${v}`).join('; ');
}

/* ------------------------------ 登录主流程 ------------------------------ */

/**
 * 打开浏览器让用户登录，等到 Cookie 能用为止。
 *
 * @param {object} opts
 * @param {string} [opts.url]          打开的页面，默认 Qoder 用量页
 * @param {number} [opts.timeoutMs]    等多久，默认 240 秒
 * @param {number} [opts.pollMs]       每轮间隔，默认 2 秒
 * @param {string} [opts.browser]      auto / edge / chrome
 * @param {(cookie:string)=>Promise<boolean>} [opts.verify] 拿 Cookie 去试一次接口
 * @param {(phase:string, info?:object)=>void} [opts.onPhase] 进度回调
 * @returns {Promise<{cookie:string, browser:string, saved:string}>}
 */
export async function captureWebCookie({
  url = 'https://qoder.com/account/usage',
  timeoutMs = 240_000,
  pollMs = 2000,
  browser = 'auto',
  verify = null,
  onPhase = null,
} = {}) {
  const found = findBrowser(browser);
  if (!found) throw new Error('没有找到 Edge 或 Chrome，无法打开登录页');

  fs.mkdirSync(WEB_DIR, { recursive: true, mode: 0o700 });
  const port = await freePort();
  const args = [
    `--user-data-dir=${WEB_PROFILE_DIR}`,
    `--remote-debugging-port=${port}`,
    '--remote-allow-origins=*',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-background-networking',
    url,
  ];
  onPhase?.('browser-starting', { browser: found.name });
  const proc = spawn(found.file, args, { detached: true, stdio: 'ignore' });
  proc.unref();
  // Chrome 把 URL 交给同配置的已有实例时会立刻退出：此时新进程不会持有调试端口，
  // 继续等下去只会等到超时，所以要单独判断。
  let browserGone = false;
  proc.once('exit', () => {
    browserGone = true;
  });

  let lastError = null;
  let lastCookie = '';
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    await sleep(pollMs);
    if (browserGone) {
      throw new Error(
        [
          '登录用的浏览器已经退出，拿不到调试端口。',
          `配置目录：${WEB_PROFILE_DIR}`,
          '如果这个配置还开着别的窗口，先全部关掉再重试。',
        ].join('\n'),
      );
    }
    let pages;
    try {
      pages = await devtoolsPages(port);
    } catch (err) {
      lastError = err;
      continue;
    }
    const page =
      pages.find((p) => p.type === 'page' && /qoder/i.test(p.url || '')) ||
      pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl);
    if (!page) continue;

    let cdp;
    try {
      cdp = await wsConnect(page.webSocketDebuggerUrl);
      const res = await cdp.call('Network.getAllCookies');
      if (res.error) throw new Error(res.error.message);
      const cookie = cookieHeaderOf(res.result?.cookies || []);
      if (!cookie) {
        onPhase?.('waiting-login');
        continue;
      }
      if (cookie !== lastCookie) {
        lastCookie = cookie;
        onPhase?.('cookie-found');
      }
      if (verify) {
        const ok = await verify(cookie);
        if (!ok) continue;
      }
      saveWebCookie(cookie, siteOfUrl(url));
      killBrowser(proc);
      onPhase?.('verified');
      return { cookie, browser: found.name, saved: WEB_COOKIE_FILE };
    } catch (err) {
      lastError = err;
    } finally {
      cdp?.close();
    }
  }

  // 超时：浏览器留着，用户可以把登录做完再跑一次
  throw new Error(
    [
      `等了 ${Math.round(timeoutMs / 1000)} 秒还没有拿到可用的 Qoder 网页会话。`,
      '登录窗口应该还开着：在窗口里完成 qoder.com 的登录后，再执行一次本命令即可。',
      lastError ? `最后一次错误：${lastError.message}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  );
}

// The saved cookie belongs to exactly one site: a qoder.com session reads
// nothing on qoder.com.cn and the other way round. Remembering which one it
// was keeps the next run from chasing the wrong host first.
export const WEB_SITE_FILE = path.join(WEB_DIR, 'cookie-site.txt');
const SITES = {
  'https://qoder.com.cn': 'cn',
  'https://qoder.com': 'intl',
};

export function siteOfUrl(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host.endsWith('qoder.com.cn')) return 'cn';
    if (host.endsWith('qoder.com')) return 'intl';
  } catch {
    // fall through: unknown site stays unset
  }
  return '';
}

export function saveWebCookie(cookie, site = '') {
  fs.mkdirSync(WEB_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(WEB_COOKIE_FILE, cookie.trim() + '\n', { mode: 0o600 });
  try {
    if (SITES[`https://${site}`] || Object.values(SITES).includes(site)) {
      fs.writeFileSync(WEB_SITE_FILE, `${SITES[`https://${site}`] || site}\n`, { mode: 0o600 });
    } else if (site) {
      fs.writeFileSync(WEB_SITE_FILE, `${site}\n`, { mode: 0o600 });
    } else {
      fs.rmSync(WEB_SITE_FILE, { force: true });
    }
  } catch {
    // A missing site file only costs one probe against the other host.
  }
  return WEB_COOKIE_FILE;
}

export function readWebSite() {
  try {
    const site = fs.readFileSync(WEB_SITE_FILE, 'utf8').trim();
    return site === 'cn' || site === 'intl' ? site : '';
  } catch {
    return '';
  }
}

export function readWebCookie() {
  try {
    const text = fs.readFileSync(WEB_COOKIE_FILE, 'utf8').trim();
    return text || null;
  } catch {
    return null;
  }
}

export function clearWebCookie() {
  try {
    fs.rmSync(WEB_SITE_FILE, { force: true });
    fs.unlinkSync(WEB_COOKIE_FILE);
    return true;
  } catch {
    return false;
  }
}

export const _webLogin = {
  findBrowser,
  captureWebCookie,
  saveWebCookie,
  readWebCookie,
  readWebSite,
  siteOfUrl,
  clearWebCookie,
};
