// AI Slop Detector — content script.
// Automatically scans text blocks on every page, checks each block
// against the configured LLM server (via the background worker), and
// highlights blocks flagged as AI-generated. Shows a badge with counts.

const DEFAULTS = {
  baseUrl: "http://localhost:8000",
  apiKey: "",
  model: "hf.co/distil-labs/ai-slop-detector_gguf:latest",
  autoScan: true,
  maxBlocks: 25,
  minChars: 50,
  highlightStyle: "line",
  aiOnly: false
};

let checked = 0;
let flagged = 0;
let badgeEl = null;
const doneTexts = new Set(); // dedupe identical blocks

// After an extension reload, old pages keep running this script but
// its chrome.* connections are dead. Detect that and go quiet.
let contextAlive = true;

function getSettings() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(DEFAULTS, (cfg) => {
        resolve(cfg && !chrome.runtime.lastError ? cfg : DEFAULTS);
      });
    } catch (e) {
      contextAlive = false;
      resolve(DEFAULTS);
    }
  });
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Collect candidate text blocks from the page. The minimum length is
// taken from the user's saved setting (minChars), not the hardcoded
// default, so smaller values in Options actually take effect.
function collectBlocks(minChars) {
  const blocks = [];
  const seen = new Set();
  const selector = "p, li, h1, h2, h3, h4, td, blockquote";
  const nodes = document.querySelectorAll(selector);
  for (const el of nodes) {
    // Skip our own badge/tooltips and hidden elements.
    if (el.closest("#slop-badge") || el.closest("#slop-detector-ui")) continue;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") continue;
    const text = (el.innerText || "").trim();
    if (text.length < (minChars || DEFAULTS.minChars) || text.length > 6000) continue;
    const key = text.toLowerCase().replace(/\s+/g, " ").slice(0, 200);
    if (seen.has(key)) continue;
    seen.add(key);
    blocks.push({ el, text });
  }
  return blocks;
}

// Visual styles for verdicts. Each entry applies the given CSS to the
// element; red = likely AI, green = likely human in every style.
const STYLES = {
  line: (el, rgb) => {
    el.style.borderLeft = "3px solid rgba(" + rgb + ",0.8)";
  },
  underline: (el, rgb) => {
    el.style.textDecoration = "underline";
    el.style.textDecorationColor = "rgba(" + rgb + ",0.9)";
    el.style.textDecorationStyle = "solid";
    el.style.textDecorationThickness = "3px";
  },
  background: (el, rgb) => {
    el.style.backgroundColor = "rgba(" + rgb + ",0.15)";
    el.style.borderRadius = "3px";
  },
  outline: (el, rgb) => {
    el.style.outline = "2px solid rgba(" + rgb + ",0.8)";
    el.style.borderRadius = "3px";
  },
  // Least intrusive: a tiny marker icon placed OUTSIDE the element,
  // to the left of its content. Text is never moved or restyled.
  // Uses a data attribute + CSS ::before pseudo-element so no extra
  // DOM nodes are inserted into the page.
  icon: (el, rgb, ai) => {
    ensureIconStyles();
    el.setAttribute("data-slop-icon", rgb);
    // Icons need a positioning context; make the element relative only
    // if it isn't already positioned (safe, non-destructive, doesn't
    // move the text).
    const pos = window.getComputedStyle(el).position;
    if (pos === "static") el.style.position = "relative";
    // List items: the bullet marker sits to the left of the content,
    // so the icon needs to clear it. Measure how far the bullet
    // extends and place the icon just outside that — without moving
    // any text.
    const tag = el.tagName.toLowerCase();
    const isList = tag === "li" || el.closest("ul, ol");
    if (isList) {
      // The ::marker pseudo-element carries the bullet; its width plus
      // the element's left padding/border tells us where content starts.
      // The icon is positioned relative to the element's padding box,
      // so the offset from the content box is marker + border + padding.
      const cs = window.getComputedStyle(el);
      const markerW = getComputedStyle(el, "::marker").width;
      // Parse lengths in px; fall back to a safe default.
      const markerPx = parseFloat(markerW) || 0;
      const pad = parseFloat(cs.paddingLeft) || 0;
      const border = parseFloat(cs.borderLeftWidth) || 0;
      const offset = markerPx + pad + border + 14; // +14px icon width + gap
      el.setAttribute("data-slop-icon-offset", String(Math.round(offset * 10) / 10));
      // The ::before rule reads this custom property for its offset.
      el.style.setProperty("--slop-offset", String(Math.round(offset * 10) / 10));
    }
  }
};

function highlight(el, verdict, style, aiOnly) {
  const ai = verdict.includes("AI");
  // "AI only" mode: skip highlighting human-written blocks entirely.
  if (aiOnly && !ai) return;
  const rgb = ai ? "229,83,61" : "61,165,74"; // red for AI, green for human
  const apply = STYLES[style] || STYLES.line;
  apply(el, rgb, ai);
  el.setAttribute("data-slop-verdict", verdict.split("\n")[0]);
  el.setAttribute("data-slop-style", style || "line");
  el.title = ai ? "Flagged: likely AI-generated" : "Checked: likely human";
}

// Inject the stylesheet that renders the margin-icon style. Added once,
// lazily, only when that style is first used.
function ensureIconStyles() {
  if (document.getElementById("slop-icon-styles")) return;
  const st = document.createElement("style");
  st.id = "slop-icon-styles";
  // Use actual Unicode characters directly (no CSS escapes, which are
  // error-prone in generated strings).
  st.textContent =
    "[data-slop-icon]::before {" +
    "  position: absolute;" +
    // Place the icon outside the element's content box, to the left.
    "  left: -1.2em;" +
    "  font-size: 0.85em;" +
    "  opacity: 0.8;" +
    "  pointer-events: none;" +
    "}" +
    // List items: the JS sets data-slop-icon-offset (px) to clear the
    // bullet marker; the icon lands just outside it without moving text.
    // The offset is read from the attribute via a CSS custom property
    // set inline on the element (see icon() below).
    "[data-slop-icon][data-slop-icon-offset]::before {" +
    "  left: calc(-1px * var(--slop-offset, 0));" +
    "}" +
    "[data-slop-icon='61,165,74']::before {" +
    "  content: '\u2713';" + /* check mark for human */
    "  color: rgb(61,165,74);" +
    "}" +
    "[data-slop-icon='229,83,61']::before {" +
    "  content: '\u26A0';" + /* warning sign for AI */
    "  color: rgb(229,83,61);" +
    "}";
  document.documentElement.appendChild(st);
}

// Remove any highlighting we applied, regardless of style.
function clearHighlights() {
  document.querySelectorAll("[data-slop-verdict]").forEach((el) => {
    const style = el.getAttribute("data-slop-style") || "line";
    el.style.borderLeft = "";
    el.style.textDecoration = "";
    el.style.textDecorationColor = "";
    el.style.textDecorationStyle = "";
    el.style.textDecorationThickness = "";
    el.style.backgroundColor = "";
    el.style.outline = "";
    el.style.borderRadius = "";
    el.removeAttribute("data-slop-icon");
    el.removeAttribute("data-slop-icon-offset");
    el.style.removeProperty("--slop-offset");
    el.removeAttribute("data-slop-verdict");
    el.removeAttribute("data-slop-style");
    el.removeAttribute("title");
  });
}

function ensureBadge() {
  if (badgeEl) return badgeEl;
  badgeEl = document.createElement("div");
  badgeEl.id = "slop-badge";
  badgeEl.style.cssText =
    "position:fixed;bottom:12px;right:12px;z-index:2147483647;" +
    "background:#222;color:#eee;font:13px system-ui,sans-serif;" +
    "padding:8px 14px;border-radius:20px;cursor:pointer;" +
    "box-shadow:0 2px 8px rgba(0,0,0,.4);";
  badgeEl.title = "Click to clear highlights";
  document.documentElement.appendChild(badgeEl);
  badgeEl.addEventListener("click", () => {
    clearHighlights();
    badgeEl.textContent = "Slop Detector: highlights cleared";
    setTimeout(() => { badgeEl.remove(); badgeEl = null; }, 3000);
  });
  return badgeEl;
}

function updateBadge() {
  const b = ensureBadge();
  b.textContent = flagged === 0 && checked > 0
    ? "Slop Detector: " + checked + " checked, 0 flagged ✔"
    : "Slop Detector: " + checked + " checked, " + flagged + " flagged ⚠";
}

// Toolbar popup toggle: apply immediately and update the page badge.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === "toggleScan") {
    const b = ensureBadge();
    if (msg.on) {
      b.style.display = "";
      scheduleScan(300);
      sendResponse({ ok: true });
    } else {
      // Clear existing highlights and hide the badge.
      clearHighlights();
      b.style.display = "none";
      sendResponse({ ok: true });
    }
  }
  return false;
});

async function scan() {
  if (!contextAlive) return;
  const cfg = await getSettings();
  if (!contextAlive) return;
  if (!cfg.autoScan) return;
  if (badgeEl && badgeEl.style.display === "none") return; // toggled off
  // Don't scan while an alert dialog from the manual detector is up.
  const blocks = collectBlocks(cfg.minChars);
  const limit = Math.max(1, Math.min(cfg.maxBlocks || 100, 100));
  // Take only blocks that haven't been checked yet, so follow-up passes
  // advance past already-done blocks instead of re-skipping the same first N.
  const todo = blocks
    .filter((b) => !doneTexts.has(b.text.toLowerCase().replace(/\s+/g, " ").slice(0, 200)))
    .slice(0, limit);
  if (todo.length === 0) return;

  const b = ensureBadge();
  b.textContent = "Slop Detector: scanning 0/" + todo.length + " ...";
  let passDone = 0; // progress within THIS pass only

  for (const { el, text } of todo) {
    // Same normalization as collectBlocks, so follow-up passes can
    // reliably tell which blocks are already done.
    const key = text.toLowerCase().replace(/\s+/g, " ").slice(0, 200);
    if (doneTexts.has(key)) continue;
    doneTexts.add(key);

    try {
      const resp = await chrome.runtime.sendMessage({ type: "detect", text });
      if (resp && resp.ok) {
        checked++;
        passDone++;
        if (resp.verdict.includes("AI-generated")) flagged++;
        highlight(el, resp.verdict, cfg.highlightStyle, cfg.aiOnly);
        // Per-pass progress: never shows checked > total.
        b.textContent = "Slop Detector: scanning " + passDone + "/" + todo.length + " ...";
      }
    } catch (e) {
      // "Extension context invalidated" = extension was reloaded while
      // this page was open. Stop quietly; a page reload will restore.
      if (/invalidated/i.test(String(e))) {
        contextAlive = false;
        if (badgeEl) badgeEl.remove();
        break;
      }
      // Other errors (server unreachable etc.) — show once and stop.
      b.textContent = "Slop Detector: error — " + String(e).slice(0, 80);
      break;
    }
    await delay(150); // gentle rate limit
  }
  updateBadge();
}

// Long pages: after a pass, if blocks remain unchecked (per-pass limit
// was reached), keep going with follow-up passes. This runs from the
// scheduler itself — not inside scan() — so the chain cannot be broken
// by an early return inside scan().
async function continueIfRemaining() {
  const cfg = await getSettings();
  if (!cfg.autoScan || !contextAlive) return;
  const remaining = collectBlocks(cfg.minChars).filter((b) => !doneTexts.has(b.text.toLowerCase().replace(/\s+/g, " ").slice(0, 200)));
  if (remaining.length > 0 && scans < MAX_SCANS) {
    scheduleScan(800);
  }
}

// Initial scan shortly after load, debounced rescans when the page
// content changes, and follow-up passes when long pages have blocks
// left over from the per-pass limit.
const MAX_SCANS = 30;
let scans = 0;
let rescanTimer = null;
let scanPending = false;

function scheduleScan(waitMs) {
  if (scans >= MAX_SCANS) return;
  if (scanPending) return;
  scanPending = true;
  setTimeout(async () => {
    scans++;
    scanPending = false;
    await scan();
    await continueIfRemaining(); // chain follow-up passes for long pages
  }, waitMs);
}

window.addEventListener("load", () => scheduleScan(1500));

const observer = new MutationObserver(() => {
  if (rescanTimer) clearTimeout(rescanTimer);
  rescanTimer = setTimeout(() => scheduleScan(500), 4000);
});
observer.observe(document.documentElement, {
  childList: true,
  subtree: true
});

// Respect setting changes live: if autoScan is off, hide badge.
getSettings().then((cfg) => {
  if (contextAlive && !cfg.autoScan && badgeEl) {
    badgeEl.style.display = "none";
  }
});
