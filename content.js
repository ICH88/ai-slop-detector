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
      const list = el.closest("ul, ol") || el;
      const listPos = window.getComputedStyle(list).position;
      if (listPos === "static") list.style.position = "relative";
      const listRect = list.getBoundingClientRect();
      const liRect = el.getBoundingClientRect();
      // The bullet glyph (::marker) renders inside the <li> box, at
      // its left edge. We anchor the icon to the relative <ul> and
      // place it using LEFT positioning at a negative offset relative
      // to the <ul>'s left edge, so it sits OUTSIDE the list, to the
      // left of the bullet. Using left (not right) avoids the glyph
      // width problem entirely: the icon's left edge is fixed, and
      // only its width varies — which doesn't affect the gap to the
      // bullet as long as the icon is fully left of it.
      const bulletOffset = Math.max(0, liRect.left - listRect.left);
      // Icon left edge = bullet left - icon width - gap. Estimate the
      // icon glyph width at ~12px (0.85em of ~14px base ≈ 12px) and
      // leave an 8px gap so the icon clearly sits left of the bullet
      // on any site/font. If the list is tight (small bulletOffset),
      // the icon may end up at a negative offset relative to the list,
      // which is fine — it just means it sits outside the list box.
      const iconLeft = bulletOffset - 12 - 8; // -12px est width, -8px gap
      // Icon y: align with the first line of the item's text. Find the
      // text's top via a range on the first text node.
      let iconY = 0;
      if (el.firstChild && el.firstChild.nodeType === Node.TEXT_NODE) {
        const r = document.createRange();
        r.setStart(el.firstChild, 0);
        r.setEnd(el.firstChild, 1);
        iconY = r.getBoundingClientRect().top - listRect.top;
      }
      // Clamp so the icon never leaves the viewport on the left.
      const clampedLeft = Math.max(2 - (listRect.left - window.scrollX), iconLeft);
      el.style.setProperty("--slop-left", String(Math.round(clampedLeft * 10) / 10));
      el.style.setProperty("--slop-y", String(Math.round(iconY * 10) / 10));
      // The icon is positioned relative to the LIST, so mark it.
      el.setAttribute("data-slop-icon-anchor", "list");
    } else {
      // Non-list blocks: pseudo-element in the left margin. Only make
      // the element relative if it isn't already positioned.
      const pos = window.getComputedStyle(el).position;
      if (pos === "static") el.style.position = "relative";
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
    "[data-slop-icon='229,83,61']:not([data-slop-icon-anchor])::before {" +
    "  content: '\u26A0';" + /* warning sign for AI */
    "  color: rgb(229,83,61);" +
    "}" +
    // List items: icon anchored to the list, positioned by its LEFT
    // edge at a negative offset (outside the list, left of the bullet),
    // and vertically aligned with the item's text. Uses --slop-left /
    // --slop-y custom properties. The ::before is attached to the <li>
    // but positioned against the relative <ul>.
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
    "[data-slop-icon-anchor='229,83,61']::before {" +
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
    el.removeAttribute("data-slop-icon-anchor");
    el.style.removeProperty("--slop-left");
    el.style.removeProperty("--slop-y");
    // If we made the parent list relative for icon anchoring, undo it.
    const list = el.closest("ul, ol");
    if (list && list.style.position === "relative" && !list.getAttribute("data-slop-icon-anchor")) {
      // Only reset if no other anchored item still needs it; simplest:
      // leave position as-is if it was already relative, else clear.
      const stillNeeded = list.querySelector("[data-slop-icon-anchor]");
      if (!stillNeeded) list.style.position = "";
    }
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
