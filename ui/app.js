// The page Magpie shows under Plugins → Qoder Usage.
//
// It is served by the plugin's own local service (page-server.mjs), not by
// Magpie, so it can call that service and show what it really knows: whether
// the saved Qoder web cookie still works, and how much usage reached the ledger.
//
// The one button signs in again: the service opens the browser, waits for the
// user, saves the cookie and backfills the web credits history. This page only
// follows the phases the service reports.

const KEY = (document.querySelector('meta[name="qoder-usage-key"]') || {}).content || "";

const params = new URLSearchParams(location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const lang = String(params.get("lang") || "zh").toLowerCase().startsWith("zh") ? "zh" : "en";
document.documentElement.dataset.theme = theme;
document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";

const words = {
  zh: {
    title: "Qoder 用量",
    checking: "检查中…",
    ok: "已登录 · Cookie 可用",
    invalid: "登录已失效，需要重新登录",
    missing: "还没有登录过 Qoder 网页",
    unknown: "无法确认 Cookie 状态",
    checked: (t) => `上次检查：${t}`,
    never: "还没检查过",
    checkedNow: "刚刚检查",
    signIn: "登录 Qoder 网页",
    signAgain: "重新登录",
    bannerTitle: "Qoder 网页登录已失效",
    bannerText: "需要重新登录后，用量才会继续导入 Magpie。",
    bannerMissing: "还没有登录 Qoder 网页，网页 credits 历史读不到。",
    kToday: "今天导入",
    kWeek: "近 7 天",
    kRows: "账本里的 Qoder 记录",
    kLast: "最近一条",
    never2: "—",
    records: (n) => `${n} 条`,
    footer: (file) => `Cookie 只保存在本机：${file}（0600，不会上传）`,
    footerNoFile: "Cookie 只保存在本机。",
    phase: {
      "browser-starting": "正在打开浏览器…",
      "waiting-login": "等待你在浏览器里登录 qoder.com…",
      "cookie-found": "已拿到会话，正在验证…",
      verified: "登录成功",
      backfilling: "正在回填网页用量…",
      failed: "登录没有完成",
    },
    waitingHint: "登录窗口关掉就会停下；超时后可以再点一次。",
    failedHint: (e) => `上次失败：${e}`,
    imported: (n) => `已回填 ${n} 条记录`,
  },
  en: {
    title: "Qoder Usage",
    checking: "Checking…",
    ok: "Signed in · cookie works",
    invalid: "Signed out — sign in again",
    missing: "Qoder's web page has not been signed in yet",
    unknown: "Cannot tell whether the cookie works",
    checked: (t) => `Checked ${t}`,
    never: "never checked",
    checkedNow: "just now",
    signIn: "Sign in to qoder.com",
    signAgain: "Sign in again",
    bannerTitle: "Qoder's web sign-in has expired",
    bannerText: "Sign in again and usage keeps flowing into Magpie.",
    bannerMissing: "No Qoder web sign-in yet, so the web credits history cannot be read.",
    kToday: "Imported today",
    kWeek: "Last 7 days",
    kRows: "Qoder rows in the ledger",
    kLast: "Latest row",
    never2: "—",
    records: (n) => `${n} rows`,
    footer: (file) => `The cookie stays on this machine: ${file} (0600, never uploaded)`,
    footerNoFile: "The cookie stays on this machine.",
    phase: {
      "browser-starting": "Opening the browser…",
      "waiting-login": "Waiting for you to sign in at qoder.com…",
      "cookie-found": "Got a session, verifying it…",
      verified: "Signed in",
      backfilling: "Backfilling the web usage…",
      failed: "Sign-in did not finish",
    },
    waitingHint: "Closing the window stops it; retry when it times out.",
    failedHint: (e) => `Last attempt failed: ${e}`,
    imported: (n) => `Backfilled ${n} rows`,
  },
};

const t = words[lang];
const $ = (id) => document.getElementById(id);

let timer = null;
let busy = false;

function setText(id, text) {
  const node = $(id);
  if (node) node.textContent = text;
}

function timeText(iso) {
  if (!iso) return t.never2;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return t.never2;
  const d = new Date(ms);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return sameDay ? `${hh}:${mm}` : `${d.getMonth() + 1}-${d.getDate()} ${hh}:${mm}`;
}

function renderLabels() {
  document.title = t.title;
  setText("title", t.title);
  setText("kToday", t.kToday);
  setText("kWeek", t.kWeek);
  setText("kRows", t.kRows);
  setText("kLast", t.kLast);
  setText("bannerText", t.bannerText);
}

function renderStatus(data) {
  const cookie = data?.cookie || { state: "unknown" };
  const signIn = data?.signIn || {};
  const ledger = data?.ledger || {};
  const state = cookie.state;

  const dot = $("dot");
  dot.className = "dot";
  if (signIn.running) dot.classList.add("busy");
  else if (state === "ok") dot.classList.add("ok");
  else if (state === "invalid" || state === "missing") dot.classList.add("warn");
  else dot.classList.add("unknown");

  const button = $("signIn");
  button.textContent = state === "ok" ? t.signAgain : t.signIn;
  button.disabled = Boolean(signIn.running);

  if (signIn.running) {
    setText("state", t.phase[signIn.phase] || t.phase["browser-starting"]);
    setText("hint", t.waitingHint);
    $("banner").hidden = true;
  } else {
    const label = state === "ok" ? t.ok : state === "invalid" ? t.invalid : state === "missing" ? t.missing : t.unknown;
    setText("state", label);
    const checked = cookie.checkedAt ? t.checked(new Date(cookie.checkedAt).toLocaleTimeString(lang === "zh" ? "zh-CN" : "en-US", { hour: "2-digit", minute: "2-digit" })) : t.never;
    let hint = checked;
    if (signIn.error) hint = t.failedHint(signIn.error.split("\n")[0]);
    else if (signIn.ok && signIn.records) hint = `${checked} · ${t.imported(signIn.records)}`;
    setText("hint", hint);

    const banner = $("banner");
    if (state === "invalid" || state === "missing") {
      banner.hidden = false;
      setText("bannerTitle", state === "missing" ? t.bannerMissing : t.bannerTitle);
    } else {
      banner.hidden = true;
    }
  }

  setText("today", Number.isFinite(ledger.today) ? t.records(ledger.today) : t.never2);
  setText("week", Number.isFinite(ledger.week) ? t.records(ledger.week) : t.never2);
  setText("rows", Number.isFinite(ledger.rows) ? t.records(ledger.rows) : t.never2);
  setText("last", timeText(ledger.lastAt));
  setText("version", data?.version ? `v${data.version}` : "");
  setText("footer", data?.cookieFile ? t.footer(data.cookieFile) : t.footerNoFile);

  schedule(signIn.running ? 1200 : 5000);
}

async function call(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { "x-qoder-usage-key": KEY, "content-type": "application/json" },
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function refresh({ force = false } = {}) {
  try {
    const data = await call("/api/status" + (force ? "?force=1" : ""));
    renderStatus(data);
  } catch (err) {
    setText("state", t.unknown);
    setText("hint", String(err?.message || err));
    schedule(5000);
  }
}

function schedule(ms) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    refresh();
  }, ms);
}

async function signIn() {
  if (busy) return;
  busy = true;
  try {
    const data = await call("/api/sign-in", { method: "POST", body: "{}" });
    renderStatus({ ...(await call("/api/status")), signIn: data.signIn, cookie: data.cookie });
  } catch (err) {
    setText("hint", String(err?.message || err));
  } finally {
    busy = false;
  }
}

renderLabels();
$("signIn").addEventListener("click", signIn);
refresh({ force: true });
