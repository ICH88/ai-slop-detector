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
let unclear = 0;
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
    // Thin underline: 1px instead of 3px, less intrusive on the text.
    el.style.textDecorationThickness = "1px";
  },
  background: (el, rgb) => {
    el.style.backgroundColor = "rgba(" + rgb + ",0.15)";
    el.style.borderRadius = "3px";
  },
  outline: (el, rgb) => {
    el.style.outline = "2px solid rgba(" + rgb + ",0.8)";
    el.style.borderRadius = "3px";
  },
  // Least intrusive: a tiny marker icon rendered as an absolutely
  // positioned ::before pseudo-element — the text itself is NEVER
  // touched, moved, or wrapped. For list items the icon is anchored
  // to the parent <ul>/<ol> (which is position:relative) and placed
  // just left of the bullet, measured from the list's own geometry.
  icon: (el, rgb, ai) => {
    ensureIconStyles();
    el.setAttribute("data-slop-icon", rgb);
    const tag = el.tagName.toLowerCase();
    const isList = tag === "li" || el.closest("ul, ol");
    if (isList) {
      // Place the icon just OUTSIDE the list, to the left of the
      // bullet, vertically aligned with the item's text. The ::before
      // is attached to the <li>; we anchor it to the relative <ul> and
      // set both x and y from measured geometry so it lands beside the
      // bullet, not above it. No DOM nodes are added; text never moves.
      // Make the <li> itself the positioning context (position:relative)
      // so the ::before icon is positioned relative to the <li>, not
      // the <ul>. This is simpler and more reliable: the icon's left
      // offset is directly from the <li>'s left edge, where the bullet
      // renders. A negative left places the icon outside the li, to
      // the left of the bullet.
      const liPos = window.getComputedStyle(el).position;
      if (liPos === "static") el.style.position = "relative";
      const liRect = el.getBoundingClientRect();
      // Measure the marker's actual rendered width — the bullet glyph
      // occupies this much space at the li's left edge.
      const markerW = parseFloat(getComputedStyle(el, "::marker").width) || 10;
      // Icon right edge should be a clear gap left of the bullet glyph.
      // Bullet glyph starts at li's left edge (0 in li-relative coords)
      // and extends markerW to the right. Icon right edge = -gap.
      const gap = 6; // clear space between icon and bullet glyph
      // Icon left edge = -(markerW + gap + iconWidth). Estimate icon
      // width at ~12px; even if off by a few px, the icon stays clear.
      const iconWidth = 12;
      const iconLeft = -(markerW + gap + iconWidth);
      // Icon y: align with the first line of the item's text. Find the
      // text's top via a range on the first text node.
      let iconY = 0;
      if (el.firstChild && el.firstChild.nodeType === Node.TEXT_NODE) {
        const r = document.createRange();
        r.setStart(el.firstChild, 0);
        r.setEnd(el.firstChild, 1);
        iconY = r.getBoundingClientRect().top - liRect.top;
      }
      // No viewport clamping needed: the icon is just left of the li,
      // and the li is already on-screen. If the li is at the very left
      // edge of the viewport, the icon may clip slightly, but that's
      // acceptable and rare.
      el.style.setProperty("--slop-left", String(Math.round(iconLeft * 10) / 10));
      el.style.setProperty("--slop-y", String(Math.round(iconY * 10) / 10));
      // The icon is positioned relative to the LI itself, so mark it.
      el.setAttribute("data-slop-icon-anchor", "li");
    } else {
      // Non-list blocks: pseudo-element in the left margin. Only make
      // the element relative if it isn't already positioned.
      const pos = window.getComputedStyle(el).position;
      if (pos === "static") el.style.position = "relative";
    }
  }
};

function highlight(el, verdict, style, aiOnly, raw) {
  const ai = verdict.includes("AI");
  const unclear = verdict.includes("Unclear") || verdict.includes("❓");
  // "AI only" mode: skip highlighting human-written blocks entirely.
  // Unclear blocks are also skipped in AI-only mode (they aren't AI).
  if (aiOnly && !ai) return;
  // Three states: red = AI, green = human, grey = unclear/undetermined.
  const rgb = ai ? "229,83,61" : unclear ? "158,158,158" : "61,165,74";
  const apply = STYLES[style] || STYLES.line;
  apply(el, rgb, ai);
  el.setAttribute("data-slop-verdict", verdict.split("\n")[0]);
  el.setAttribute("data-slop-style", style || "line");
  // Tooltip shows the verdict AND the model's raw response, so the
  // user can see exactly what the model said (useful for debugging
  // unexpected verdicts from different models).
  const base = ai
    ? "Flagged: likely AI-generated"
    : unclear
      ? "Unclear: model could not determine"
      : "Checked: likely human";
  el.title = raw ? base + "\n\nModel said: " + raw : base;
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
    // Non-list blocks: pseudo-element icon in the left margin.
    "[data-slop-icon]:not([data-slop-icon-anchor])::before {" +
    "  position: absolute;" +
    "  left: -1.2em;" +
    "  font-size: 0.85em;" +
    "  opacity: 0.8;" +
    "  pointer-events: none;" +
    "}" +
    "[data-slop-icon]:not([data-slop-icon-anchor])::before {" +
    "  content: '\u2713';" + /* default: check (human) */
    "  color: rgb(61,165,74);" +
    "}" +
    // AI: prominent exclamation mark (❗) — bold, attention-grabbing.
    "[data-slop-icon='229,83,61']:not([data-slop-icon-anchor])::before {" +
    "  content: '\u2757';" + /* bold exclamation mark for AI */
    "  color: rgb(229,83,61);" +
    "  font-size: 1em;" + /* slightly larger to be prominent */
    "  opacity: 1;" + /* full opacity, not faded */
    "}" +
    // Unclear: subtle grey dot (●) — small, unobtrusive, doesn't read
    // as a question or demand attention.
    "[data-slop-icon='158,158,158']:not([data-slop-icon-anchor])::before {" +
    "  content: '\u25CF';" + /* black circle (dot) for unclear */
    "  color: rgb(158,158,158);" +
    "  font-size: 0.7em;" + /* smaller to be subtle */
    "  opacity: 0.5;" + /* faded, low prominence */
    "}" +
    // List items: icon anchored to the <li> itself (position:relative),
    // positioned by its LEFT edge at a negative offset (outside the li,
    // fully clear of the bullet glyph), and vertically aligned with the
    // item's text. Uses --slop-left / --slop-y custom properties.
    "[data-slop-icon-anchor]::before {" +
    "  position: absolute;" +
    "  left: calc(1px * var(--slop-left, 0));" +
    "  top: calc(1px * var(--slop-y, 0));" +
    "  font-size: 0.85em;" +
    "  opacity: 0.8;" +
    "  pointer-events: none;" +
    "}" +
    "[data-slop-icon-anchor]::before {" +
    "  content: '\u2713';" + /* default: check (human) */
    "  color: rgb(61,165,74);" +
    "}" +
    // List items: match on data-slop-icon (the rgb value) AND the
    // anchor attribute, so the icon glyph + color vary by verdict.
    // AI: prominent exclamation mark (❗) — bold, attention-grabbing.
    "[data-slop-icon-anchor][data-slop-icon='229,83,61']::before {" +
    "  content: '\u2757';" + /* bold exclamation mark for AI */
    "  color: rgb(229,83,61);" +
    "  font-size: 1em;" + /* slightly larger to be prominent */
    "  opacity: 1;" + /* full opacity, not faded */
    "}" +
    // Unclear: subtle grey dot (●) — small, unobtrusive, doesn't read
    // as a question or demand attention.
    "[data-slop-icon-anchor][data-slop-icon='158,158,158']::before {" +
    "  content: '\u25CF';" + /* black circle (dot) for unclear */
    "  color: rgb(158,158,158);" +
    "  font-size: 0.7em;" + /* smaller to be subtle */
    "  opacity: 0.5;" + /* faded, low prominence */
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
    el.removeAttribute("data-slop-icon-anchor");
    el.style.removeProperty("--slop-left");
    el.style.removeProperty("--slop-y");
    // If we made the <li> relative for icon anchoring, undo it.
    if (el.style.position === "relative") el.style.position = "";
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
    // Sit above full-screen videos (e.g. YouTube) without covering the
    // player controls: keep it small and let it auto-hide while the
    // video is in fullscreen (see the fullscreen observer below).
    "background:#222;color:#eee;font:12px system-ui,sans-serif;" +
    "padding:6px 12px;border-radius:16px;cursor:pointer;" +
    "box-shadow:0 2px 8px rgba(0,0,0,.4);" +
    "transition:opacity .2s;";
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
  // Only show AI-flagged items in the badge — the user cares about
  // what's flagged as AI, not the full scan statistics.
  if (flagged > 0) {
    b.textContent = "Slop Detector: " + flagged + " AI flagged \u2757";
  } else if (checked > 0) {
    b.textContent = "Slop Detector: " + checked + " checked, 0 flagged \u2714";
  }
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
        else if (resp.verdict.includes("Unclear")) unclear++;
        highlight(el, resp.verdict, cfg.highlightStyle, cfg.aiOnly, resp.raw);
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

// Fullscreen videos (e.g. YouTube): keep the badge out of the way.
// While any element is in fullscreen, fade the badge out so it doesn't
// cover player controls; bring it back when fullscreen ends.
function setupFullscreenBadgeHandler() {
  const fsEl = () => document.fullscreenElement || document.webkitFullscreenElement;
  const update = () => {
    if (!badgeEl) return;
    const inFs = !!fsEl();
    badgeEl.style.opacity = inFs ? "0" : "1";
    badgeEl.style.pointerEvents = inFs ? "none" : "auto";
  };
  document.addEventListener("fullscreenchange", update);
  document.addEventListener("webkitfullscreenchange", update);
  // Also catch the common case where a <video> goes fullscreen via
  // its own container (some sites wrap the player in a fullscreen div).
  const mo = new MutationObserver(() => update());
  mo.observe(document.documentElement, { attributes: true, subtree: false });
}
setupFullscreenBadgeHandler();
