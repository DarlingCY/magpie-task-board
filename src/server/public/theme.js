(function applyWindowLook() {
  var root = document.documentElement;
  var params = new URLSearchParams(location.search);
  var theme = (params.get("theme") || "").toLowerCase();
  if (theme === "dark" || theme === "light") root.dataset.theme = theme;

  function applyTokens(tokens) {
    if (!tokens || typeof tokens !== "object") return;
    var seen = Object.create(null);
    Object.keys(tokens).forEach(function (key) {
      var value = tokens[key];
      if (typeof value !== "string" || !value.trim()) return;
      var name = String(key).replace(/^--/, "").trim();
      if (!/^[A-Za-z0-9-]+$/.test(name)) return;
      seen[name] = true;
      try {
        root.style.setProperty("--" + name, value.trim());
      } catch {
        /* one bad value must not stop the others */
      }
    });

    // Magpie does not send every derived shade; keep the few the board uses.
    try {
      if (!seen["sel"] && seen["accent-soft"]) {
        root.style.setProperty("--sel", "var(--accent-soft)");
      }
      if (!seen["pop-bg"]) {
        root.style.setProperty(
          "--pop-bg",
          "color-mix(in srgb, var(--card) 94%, transparent)",
        );
      }
      if (!seen["card-2"]) {
        root.style.setProperty(
          "--card-2",
          "color-mix(in srgb, var(--card) 92%, var(--bg))",
        );
      }
      if (!seen["pill"]) {
        root.style.setProperty(
          "--pill",
          "color-mix(in srgb, var(--fg) 6%, var(--bg))",
        );
      }
      if (!seen["pill-hover"]) {
        root.style.setProperty(
          "--pill-hover",
          "color-mix(in srgb, var(--fg) 10%, var(--bg))",
        );
      }
      if (!seen["line-2"]) {
        root.style.setProperty(
          "--line-2",
          "color-mix(in srgb, var(--line) 60%, var(--bg))",
        );
      }
    } catch {
      /* color-mix unsupported: the stylesheet fallbacks stay */
    }
  }

  var raw = params.get("tokens") || "";
  if (raw) {
    try {
      applyTokens(JSON.parse(decodeURIComponent(escape(atob(raw)))));
    } catch {
      /* fall back to the palette in styles.css */
    }
  }

  function apply(data) {
    if (!data || typeof data !== "object") return;
    if (typeof data.dark === "boolean") {
      root.dataset.theme = data.dark ? "dark" : "light";
    }
    applyTokens(data.tokens);
    if (typeof data.lang === "string" && data.lang) root.lang = data.lang;
  }

  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var message = event.data;
    if (!message || message.magpie !== 1) return;
    if (message.event === "theme") apply(message.data);
    else if (message.method === "theme" && message.result) apply(message.result);
  });

  try {
    window.parent.postMessage({ magpie: 1, id: 0, method: "theme" }, "*");
  } catch {
    /* not inside Magpie's window */
  }
})();
