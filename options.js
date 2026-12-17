const DEFAULTS = {
  baseUrl: "http://localhost:8000",
  apiKey: "",
  model: "hf.co/distil-labs/ai-slop-detector_gguf:latest",
  autoScan: true,
  maxBlocks: 25,
  minChars: 200,
  highlightStyle: "line",
  aiOnly: false
};

// Normalize a base URL: strip trailing slashes and any accidental
// /v1 or /v1/chat/completions suffix, since the extension adds the
// full chat completions path itself.
function normalizeUrl(url) {
  url = url.trim().replace(/\/+$/, "");
  url = url.replace(/\/chat\/completions$/, "");
  url = url.replace(/\/v1$/, "");
  return url;
}

// Fall back to in-memory defaults if chrome.storage is unavailable
// (e.g. an outdated manifest without the "storage" permission).
let memoryCfg = { ...DEFAULTS };

function storageGet(cb) {
  if (typeof chrome.storage === "undefined" || !chrome.storage.local) {
    cb({ ...memoryCfg });
    return;
  }
  chrome.storage.local.get(DEFAULTS, (cfg) => {
    if (chrome.runtime.lastError) cb({ ...memoryCfg });
    else cb({ ...DEFAULTS, ...cfg });
  });
}

function storageSet(cfg, cb) {
  Object.assign(memoryCfg, cfg);
  if (typeof chrome.storage === "undefined" || !chrome.storage.local) {
    cb();
    return;
  }
  chrome.storage.local.set(cfg, () => {
    cb();
  });
}

function load() {
  storageGet((cfg) => {
    document.getElementById("baseUrl").value = cfg.baseUrl;
    document.getElementById("apiKey").value = cfg.apiKey;
    document.getElementById("model").value = cfg.model;
    document.getElementById("autoScan").checked = !!cfg.autoScan;
    document.getElementById("maxBlocks").value = cfg.maxBlocks;
    document.getElementById("minChars").value = cfg.minChars;
    document.getElementById("highlightStyle").value = cfg.highlightStyle || "line";
    document.getElementById("aiOnly").checked = !!cfg.aiOnly;
  });
}

function save() {
  const cfg = {
    baseUrl: normalizeUrl(document.getElementById("baseUrl").value),
    apiKey: document.getElementById("apiKey").value.trim(),
    model: document.getElementById("model").value.trim(),
    autoScan: document.getElementById("autoScan").checked,
    maxBlocks: Math.min(100, Math.max(1, Number(document.getElementById("maxBlocks").value) || 25)),
    minChars: Math.min(1000, Math.max(10, Number(document.getElementById("minChars").value) || 200)),
    highlightStyle: document.getElementById("highlightStyle").value,
    aiOnly: document.getElementById("aiOnly").checked
  };
  storageSet(cfg, () => {
    document.getElementById("status").textContent = "Saved.";
  });
}

// Open WebUI uses /api/... paths instead of /v1/...
function modelsUrl(base) {
  return base.endsWith("/api") ? base + "/models"
                               : base + "/v1/models";
}
function completionsUrl(base) {
  return base.endsWith("/api") ? base + "/chat/completions"
                               : base + "/v1/chat/completions";
}

async function test() {
  const cfg = {
    baseUrl: normalizeUrl(document.getElementById("baseUrl").value),
    apiKey: document.getElementById("apiKey").value.trim(),
    model: document.getElementById("model").value.trim()
  };
  const statusEl = document.getElementById("status");
  statusEl.textContent = "Testing " + modelsUrl(cfg.baseUrl) + " ...";

  const headers = {
    ...(cfg.apiKey ? { Authorization: "Bearer " + cfg.apiKey } : {})
  };

  try {
    // First check /v1/models — a cheap GET that verifies the server
    // and tells us the exact model names it exposes.
    const modelsResp = await fetch(modelsUrl(cfg.baseUrl), { headers });
    if (modelsResp.ok) {
      const modelsData = await modelsResp.json();
      const ids = (modelsData.data || modelsData.models || []).map((m) => m.id || m.name || m);
      statusEl.textContent = "Server reachable. Models exposed: " +
        (ids.length ? ids.join(", ") : "(none listed)");
      if (ids.length && !ids.includes(cfg.model)) {
        statusEl.textContent +=
          " — ⚠️ your model name \"" + cfg.model +
          "\" is not in that list; copy it exactly.";
      }
      return;
    }
    if (modelsResp.status === 405) {
      statusEl.textContent =
        "HTTP 405 on GET /v1/models — this usually means the URL points at " +
        "the wrong path or server (e.g. a web UI instead of the API). " +
        "Check the port and full URL.";
      return;
    }

    // Server exists but has no /v1/models? Fall back to a chat probe.
    const chatResp = await fetch(completionsUrl(cfg.baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({
        model: cfg.model,
        messages: [{ role: "user", content: "Reply with exactly: ok" }],
        max_tokens: 8,
        temperature: 0
      })
    });
    const body = await chatResp.text();
    if (chatResp.ok) {
      statusEl.textContent = "Connection OK.";
    } else {
      statusEl.textContent =
        "HTTP " + chatResp.status + " on chat completions. Server said: " +
        body.slice(0, 300);
    }
  } catch (e) {
    statusEl.textContent =
      "Error: " + e.message +
      " — check the server is running and reachable at " + cfg.baseUrl;
  }
}

document.getElementById("save").addEventListener("click", save);
document.getElementById("test").addEventListener("click", test);
load();
