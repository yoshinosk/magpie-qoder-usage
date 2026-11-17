// Lead-in page: hand magpie's frame over to the plugin's own page service.
// The page sandbox is connect-src 'none', so it cannot probe the service first
// — it can only navigate to it. The service serves the real page.
(async () => {
  const DEFAULT_PORT = 3498;
  const words = {
    en: {
      title: "Qoder Usage",
      connecting: "Connecting to the local service…",
      stopped: (port) => `The local service is not running (127.0.0.1:${port}).`,
      remote: (port) => `The service listens on 127.0.0.1:${port} on the machine running magpie. Open the page there, or forward that port.`,
      retry: "Retry",
    },
    zh: {
      title: "Qoder 用量",
      connecting: "正在连接本地服务…",
      stopped: (port) => `本地服务没有在运行（127.0.0.1:${port}）。`,
      remote: (port) => `服务只在运行 magpie 的那台机器上监听 127.0.0.1:${port}，请在本机打开或做端口转发。`,
      retry: "重试",
    },
  };

  let port = DEFAULT_PORT;
  let theme = "light";
  let lang = "zh";
  let tokens = null;
  let service = "";

  function followLanguage(value) {
    lang = String(value || "").toLowerCase().startsWith("zh") ? "zh" : "en";
    const text = words[lang];
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
    document.title = text.title;
    document.getElementById("title").textContent = text.title;
    document.getElementById("said").textContent = text.connecting;
    document.getElementById("retry").textContent = text.retry;
  }

  try {
    const current = await window.magpie?.ready;
    if (current) {
      theme = current.dark ? "dark" : "light";
      lang = String(current.lang || lang).toLowerCase().startsWith("zh") ? "zh" : "en";
      tokens = current.tokens || null;
    }
  } catch {
    // Without the bridge the page still works.
  }

  try {
    const options = await window.magpie?.options?.get?.();
    const value = Number(options?.port);
    if (Number.isInteger(value) && value > 0 && value < 65536) port = value;
  } catch {
    // Keep the declared default.
  }

  try {
    const value = window.magpie?.service;
    if (typeof value === "string" && /^https?:\/\//.test(value)) service = value;
  } catch {
    // The desktop window navigates to the loopback address directly.
  }

  followLanguage(lang);
  window.magpie?.onTheme?.((next) => {
    if (!next) return;
    if (typeof next.dark === "boolean") theme = next.dark ? "dark" : "light";
    if (typeof next.lang === "string") {
      const before = lang;
      followLanguage(next.lang);
      if (before !== lang) {
        const retry = document.getElementById("retry");
        if (retry && !retry.hidden) retry.textContent = words[lang].retry;
      }
    }
  });

  const query = new URLSearchParams();
  query.set("theme", theme);
  query.set("lang", lang);
  // A fresh address each time: no cached document with a stale key.
  query.set("_", String(Date.now()));
  if (tokens && typeof tokens === "object") {
    try {
      const slim = {};
      for (const [key, value] of Object.entries(tokens)) {
        const text = String(value ?? "").trim();
        if (text) slim[key] = text;
      }
      if (Object.keys(slim).length) {
        query.set("tokens", btoa(unescape(encodeURIComponent(JSON.stringify(slim)))));
      }
    } catch {
      // Without the theme tokens the page falls back to its own.
    }
  }

  const retry = document.getElementById("retry");
  retry.hidden = false;
  retry.addEventListener("click", () => location.reload());

  if (service) {
    location.replace(service + "?" + query.toString());
    return;
  }

  const host = String(location.hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  const local = !host || host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host);
  if (!local) {
    document.getElementById("said").textContent = words[lang].remote(port);
    return;
  }

  // A stopped service leaves the frame blank; say why after five seconds.
  setTimeout(() => {
    const said = document.getElementById("said");
    if (said) said.textContent = words[lang].stopped(port);
  }, 5000);
  location.replace("http://127.0.0.1:" + port + "/?" + query.toString());
})();
