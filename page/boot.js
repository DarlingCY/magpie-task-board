(async () => {
  const DEFAULT_PORT = 3478;
  let port = DEFAULT_PORT;
  let theme = "";
  let tokens = null;
  let service = "";

  try {
    const ready = await window.magpie?.ready;
    if (ready) {
      if (typeof ready.dark === "boolean") theme = ready.dark ? "dark" : "light";
      if (ready.tokens && typeof ready.tokens === "object") tokens = ready.tokens;
    }
  } catch {
    /* no bridge: use the fallback palette */
  }
  try {
    const fromBridge = window.magpie?.service;
    if (typeof fromBridge === "string" && /^https?:\/\//.test(fromBridge)) {
      service = fromBridge;
    }
  } catch {
    /* older Magpie has no service URL */
  }
  try {
    const options = await window.magpie?.options?.get?.();
    if (options && Number(options.port) > 0) port = Number(options.port);
  } catch {
    /* keep the default port */
  }

  const query = new URLSearchParams();
  if (theme) query.set("theme", theme);
  if (tokens) {
    const slim = {};
    for (const [key, value] of Object.entries(tokens)) {
      const text = String(value ?? "").trim();
      if (text) slim[key] = text;
    }
    if (Object.keys(slim).length) {
      try {
        query.set(
          "tokens",
          btoa(unescape(encodeURIComponent(JSON.stringify(slim)))),
        );
      } catch {
        /* a token Magpie cannot encode is better left out than breaking the page */
      }
    }
  }

  const target = `${service || `http://127.0.0.1:${port}`}/?${query.toString()}`;
  const link = document.getElementById("open");
  if (link) link.href = target;

  const host = location.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const loopback =
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    /^127\./.test(host);
  if (!service && !loopback) {
    document.getElementById("status").textContent =
      `The board service listens on 127.0.0.1:${port} on the computer running Magpie; this browser is on another machine.`;
    return;
  }

  setTimeout(() => {
    const status = document.getElementById("status");
    if (status) {
      status.textContent = `The local board service is not running on 127.0.0.1:${port}.`;
    }
  }, 5000);
  location.replace(target);
})();
