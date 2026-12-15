// The local service behind the plugin's page: sign-in state, and one button
// that signs in again.
//
// Magpie runs a plugin page in a sandbox that allows scripts only: no fetch to
// the outside, no way to start a process. So the page cannot sign in by itself
// and cannot read the cookie file either. It talks to this service over
// 127.0.0.1 instead:
//
//   GET  /api/status    the saved cookie's state, and what the ledger holds
//   POST /api/sign-in   open the browser, wait for the user, save the cookie,
//                       then backfill the web credits history
//   POST /api/check     verify the saved cookie again, now
//
// The service listens on 127.0.0.1 only, and every /api call carries the key
// the page got in its HTML, so another page on this machine can neither read
// the status nor start a sign-in.

import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { existsSync, openSync, readSync, closeSync, statSync } from 'node:fs';
import { join, extname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureWebCookie, readWebCookie, readWebSite, saveWebCookie, siteOfUrl, WEB_COOKIE_FILE } from './web-login.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const UI_ROOT = join(here, 'ui');
const DEFAULT_PORT = 3498;
const CHECK_TTL = 45_000;
const SIGN_IN_TIMEOUT = 6 * 60_000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

const VERSION = (() => {
  try {
    return JSON.parse(readText(join(here, 'package.json'))).version || '';
  } catch {
    return '';
  }
})();

// Small helper so VERSION can be read at module load without pulling in more.
function readText(file, encoding) {
  const fd = openSync(file, 'r');
  try {
    const size = statSync(file).size;
    const buf = Buffer.alloc(size);
    readSync(fd, buf, 0, size, 0);
    return buf.toString(encoding || 'utf8');
  } finally {
    closeSync(fd);
  }
}

/* -------------------------------- ledger -------------------------------- */

// usage.jsonl is 16 MB and grows; read it once and then only the bytes that
// appear after the last complete line.
const LEDGER = { file: '', offset: 0, rows: 0, byDay: new Map(), lastAt: 0 };

// The page shows days as the user's own: Qoder is billed in +08:00.
function dayKey(ms) {
  if (!Number.isFinite(ms)) return '';
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
}

function ingestLedger(file) {
  if (!file || !existsSync(file)) return;
  const size = statSync(file).size;
  if (LEDGER.file !== file || size < LEDGER.offset) {
    LEDGER.file = file;
    LEDGER.offset = 0;
    LEDGER.rows = 0;
    LEDGER.byDay = new Map();
    LEDGER.lastAt = 0;
  }
  if (size <= LEDGER.offset) return;

  const fd = openSync(file, 'r');
  try {
    const len = size - LEDGER.offset;
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, LEDGER.offset);
    const text = buf.toString('utf8');
    const lastNewline = text.lastIndexOf('\n');
    // Only complete lines: a request being appended right now is read next time.
    const usable = lastNewline >= 0 ? text.slice(0, lastNewline) : '';
    if (!usable) return;
    for (const line of usable.split('\n')) {
      // Most lines belong to other agents; skip them without parsing.
      // Both Qoder builds count: "qoder" and "qoder-cn".
      if (!line.trim() || !line.includes('"qoder')) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (!String(row?.agent || '').startsWith('qoder')) continue;
      LEDGER.rows += 1;
      const t = Date.parse(row.t || '');
      const day = dayKey(t);
      if (day) LEDGER.byDay.set(day, (LEDGER.byDay.get(day) || 0) + 1);
      if (t > LEDGER.lastAt) LEDGER.lastAt = t;
    }
    LEDGER.offset += Buffer.byteLength(usable, 'utf8') + 1;
  } finally {
    closeSync(fd);
  }
}

/* -------------------------------- service -------------------------------- */

let started = null;

/**
 * Start the page's service once per host process.
 *
 * @param {object} opts
 * @param {number} [opts.port]        the port the page declares (3498)
 * @param {string} [opts.directory]   Magpie's config directory (usage.jsonl)
 * @param {object} opts.api           what the plugin gives this service:
 *   { verifyCookie, webHistoryRecords, importUsageRecords, config }
 */
export function startPageService(opts = {}) {
  if (!started) {
    started = runService(opts).catch((err) => {
      started = null;
      throw err;
    });
  }
  return started;
}

async function runService({ port, directory, api = {} } = {}) {
  const ledgerFile = directory && isAbsolute(directory) ? join(directory, 'usage.jsonl') : '';
  const KEY = randomBytes(24).toString('base64url');
  let actualPort = 0;
  let OWN = new Set();
  let HOSTS = new Set();

  const own = (p) => {
    actualPort = p;
    OWN = new Set([`http://127.0.0.1:${p}`, `http://localhost:${p}`]);
    HOSTS = new Set([`127.0.0.1:${p}`, `localhost:${p}`]);
  };

  let cookieState = { state: 'unknown', checkedAt: 0, detail: '' };
  let signIn = { running: false, phase: null, startedAt: 0, finishedAt: 0, ok: null, error: null, records: 0, imported: null };

  // Which site the saved cookie came from; blank when it was never recorded.
  const savedSite = () => readWebSite();
  const siteFromPage = () => siteOfUrl(api.webUrl?.() || '') || savedSite();

  async function checkCookie() {
    const cookie = readWebCookie();
    if (!cookie) {
      cookieState = { state: 'missing', checkedAt: Date.now(), detail: '' };
      return cookieState;
    }
    try {
      const ok = await api.verifyCookie?.(cookie);
      cookieState = ok
        ? { state: 'ok', checkedAt: Date.now(), detail: '' }
        : { state: 'invalid', checkedAt: Date.now(), detail: 'HTTP 401' };
    } catch (err) {
      // A network problem is not an expired cookie: say so instead of alarming.
      cookieState = { state: 'unknown', checkedAt: Date.now(), detail: err?.message || String(err) };
    }
    return cookieState;
  }

  async function buildStatus({ force = false } = {}) {
    ingestLedger(ledgerFile);
    const now = Date.now();
    if (force || now - cookieState.checkedAt > CHECK_TTL) await checkCookie();

    const days = [];
    for (let i = 0; i < 7; i += 1) days.push(dayKey(now - i * 86400_000));
    const week = days.reduce((sum, day) => sum + (LEDGER.byDay.get(day) || 0), 0);

    return {
      ok: true,
      service: 'magpie-qoder-usage',
      version: VERSION,
      cookie: { ...cookieState, site: savedSite() },
      signIn: { ...signIn },
      // Which sites the plugin will read, preferred first. The page shows this
      // so "which account am I looking at" is never a guess.
      sites: typeof api.sites === 'function' ? api.sites() : [],
      webUrl: typeof api.webUrl === 'function' ? api.webUrl() : '',
      ledger: {
        today: LEDGER.byDay.get(dayKey(now)) || 0,
        week,
        rows: LEDGER.rows,
        lastAt: LEDGER.lastAt ? new Date(LEDGER.lastAt).toISOString() : null,
        file: ledgerFile,
      },
      cookieFile: WEB_COOKIE_FILE,
      days: Number.isFinite(api.config?.days) ? api.config.days : 30,
    };
  }

  function startSignIn() {
    if (signIn.running) return signIn;
    signIn = { running: true, phase: 'browser-starting', startedAt: Date.now(), finishedAt: 0, ok: null, error: null, records: 0, imported: null };
    (async () => {
      try {
        const captured = await captureWebCookie({
          // The plugin hands over the account's own site (qoder.com or qoder.com.cn).
          url: api.webUrl?.() || undefined,
          browser: 'auto',
          timeoutMs: SIGN_IN_TIMEOUT,
          verify: (cookie) => api.verifyCookie?.(cookie) ?? Promise.resolve(true),
          onPhase: (phase) => {
            signIn.phase = phase;
          },
        });
        saveWebCookie(captured.cookie, siteFromPage());
        cookieState = { state: 'ok', checkedAt: Date.now(), detail: '' };
        signIn.phase = 'backfilling';
        const web = await api.webHistoryRecords?.({ days: Number.isFinite(api.config?.days) ? api.config.days : 30 });
        const records = web?.records || [];
        signIn.records = records.length;
        if (records.length && api.importUsageRecords) {
          signIn.imported = await api.importUsageRecords(records, {
            directory: directory || '',
            logPath: api.config?.usageLog || '',
            refresh: true,
            sourceKind: 'web',
          });
        }
        signIn.ok = true;
        signIn.phase = 'verified';
      } catch (err) {
        signIn.ok = false;
        signIn.error = err?.message || String(err);
        signIn.phase = 'failed';
      } finally {
        signIn.running = false;
        signIn.finishedAt = Date.now();
        ingestLedger(ledgerFile);
      }
    })();
    return signIn;
  }

  const hostAllowed = (req) => HOSTS.has(String(req.headers.host || '').toLowerCase());
  const originAllowed = (req) => {
    const origin = req.headers.origin;
    return origin === undefined || origin === 'null' || OWN.has(origin);
  };
  const corsHeaders = (req) => {
    const origin = req.headers.origin;
    const headers = { vary: 'Origin' };
    if (origin === 'null') headers['access-control-allow-origin'] = 'null';
    else if (origin && OWN.has(origin)) headers['access-control-allow-origin'] = origin;
    return headers;
  };
  const send = (res, status, body, type = 'application/json; charset=utf-8', withCors = true) => {
    const data = typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body);
    res.writeHead(status, {
      'content-type': type,
      'cache-control': 'no-store',
      ...(withCors ? corsHeaders(res.req) : {}),
      'x-content-type-options': 'nosniff',
    });
    res.end(data);
  };
  const keyOK = (req) => {
    const got = Buffer.from(String(req.headers['x-qoder-usage-key'] || ''));
    const want = Buffer.from(KEY);
    return got.length === want.length && timingSafeEqual(got, want);
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${actualPort || DEFAULT_PORT}`);
    const pathname = url.pathname;
    if (!hostAllowed(req)) return send(res, 403, { error: 'invalid host' }, undefined, false);
    if (!originAllowed(req)) return send(res, 403, { error: 'cross-origin reads are not allowed' });
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...corsHeaders(req),
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': 'content-type, x-qoder-usage-key',
        'access-control-max-age': '86400',
      });
      return res.end();
    }

    try {
      if (pathname === '/api/ping') {
        return send(res, 200, { ok: true, service: 'magpie-qoder-usage', build: VERSION, port: actualPort });
      }
      if (pathname.startsWith('/api/')) {
        if (!keyOK(req)) return send(res, 401, { error: 'unauthorized: send the x-qoder-usage-key header' });
        if (pathname === '/api/status') return send(res, 200, await buildStatus({ force: url.searchParams.get('force') === '1' }));
        if (pathname === '/api/check' && req.method === 'POST') {
          await checkCookie();
          return send(res, 200, await buildStatus());
        }
        if (pathname === '/api/sign-in' && req.method === 'POST') {
          const state = startSignIn();
          return send(res, 202, { ok: true, signIn: { ...state }, cookie: { ...cookieState } });
        }
        return send(res, 404, { error: 'not found' });
      }

      // Static files: ui/ holds the page this service serves.
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\//, '');
      const file = join(UI_ROOT, rel);
      if (!file.startsWith(UI_ROOT)) return send(res, 403, { error: 'forbidden' }, undefined, false);
      const data = await readFile(file).catch(() => null);
      if (!data) return send(res, 404, 'not found', 'text/plain; charset=utf-8', false);
      const type = MIME[extname(file).toLowerCase()] || 'application/octet-stream';
      if (rel === 'index.html') {
        // Only a navigation gets the key; a cross-origin fetch of the HTML does not.
        const mode = String(req.headers['sec-fetch-mode'] || '');
        if (mode && mode !== 'navigate') return send(res, 403, { error: 'cross-origin page read not allowed' }, undefined, false);
        const html = data.toString('utf8').replace('<head>', `<head>\n<meta name="qoder-usage-key" content="${KEY}">`);
        return send(res, 200, html, type, false);
      }
      return send(res, 200, data, type, false);
    } catch (err) {
      if (res.headersSent) {
        try {
          res.end();
        } catch {
          // nothing left to say
        }
        return;
      }
      return send(res, 500, { error: String(err?.message || err) });
    }
  });

  // Port: what the page declares, else the default. A port that is taken by
  // another program is reported, not taken over.
  const wanted = Number.isFinite(Number(port)) && Number(port) > 0 && Number(port) < 65536 ? Number(port) : DEFAULT_PORT;
  const probe = async (p) => {
    try {
      const r = await fetch(`http://127.0.0.1:${p}/api/ping`, { signal: AbortSignal.timeout(800) });
      if (!r.ok) return null;
      const j = await r.json();
      return j && j.service === 'magpie-qoder-usage' ? j : null;
    } catch {
      return null;
    }
  };
  const bind = (p) =>
    new Promise((resolve, reject) => {
      const onOk = () => {
        cleanup();
        resolve(true);
      };
      const onErr = (err) => {
        cleanup();
        if (err.code === 'EADDRINUSE' || err.code === 'EACCES') resolve(false);
        else reject(err);
      };
      const cleanup = () => {
        server.removeListener('listening', onOk);
        server.removeListener('error', onErr);
      };
      server.once('listening', onOk);
      server.once('error', onErr);
      server.listen(p, '127.0.0.1');
    });

  const deadline = Date.now() + 20_000;
  for (;;) {
    if (await bind(wanted)) {
      own(server.address().port);
      break;
    }
    const state = await probe(wanted);
    if (state) {
      // Another host process (or an older build) already answers on this port:
      // reuse it and let the page talk to that one.
      own(wanted);
      return { port: wanted, listening: false, reused: true, server };
    }
    if (Date.now() >= deadline) {
      throw new Error(`port ${wanted} is in use by another program — free it or set the plugin's port option`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  return { port: actualPort, listening: true, reused: false, server };
}
