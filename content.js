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
  minChars: 200,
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

// Collect candidate text blocks from the page. NO minimum-length
// filter here anymore — that threshold now applies to the WHOLE
// passage (see scan()), so short blocks like list items can still be
// scanned when they group with neighbors into a long enough passage.
// Only trivially tiny fragments (< 20 chars) and absurdly long blocks
// (> 6000) are skipped at collection time.
//
// Each block also records its "root": the container that owns it.
// The passage grouper cuts when two blocks have different roots, so
// content from different comments / posts / articles never bleeds
// into one passage. Root resolution, in order:
//   1. Nearest semantic separator ancestor (article/section/aside/
//      nav/header/footer/main) — generic pages.
//   2. Nearest discussion-post container (GitHub/Stack-Overflow/
//      Discord-style comment bodies) — discussion pages where every
//      post is a separate author's text that must stay separate.
//   3. <body> as the fallback.
function collectBlocks() {
  const blocks = [];
  const seen = new Set();
  const selector = "p, li, h1, h2, h3, h4, td, blockquote";
  // Generic semantic separators.
  const SEPARATORS = "article, section, aside, nav, header, footer, main";
  // Discussion-post containers: one per comment/post. The class
  // fragments are chosen to match GitHub (markdown-body, react-issue-
  // comment), Stack Overflow (answer, question-summary), and common
  // chat UIs (message, post, comment) without being so generic that
  // they match navigation chrome.
  const POST_CONTAINERS =
    ".markdown-body, [class*='react-issue-comment'], [class*='IssueCommentContent'], " +
    "[class*='timelineElement'], [class*='comment'], [class*='post'], " +
    "[class*='message'], [class*='answer'], [class*='question-summary']";
  const nodes = document.querySelectorAll(selector);
  for (const el of nodes) {
    // Skip our own badge/tooltips and hidden elements.
    if (el.closest("#slop-badge") || el.closest("#slop-detector-ui")) continue;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") continue;
    const text = (el.innerText || "").trim();
    if (text.length < 20 || text.length > 6000) continue;
    const key = text.toLowerCase().replace(/\s+/g, " ").slice(0, 200);
    if (seen.has(key)) continue;
    seen.add(key);
    // Root = nearest post container > nearest semantic separator > body.
    // Use the POST container as the root when present so each comment
    // forms its own passage; otherwise fall back to separators/body.
    const post = el.closest(POST_CONTAINERS);
    const root = post || el.closest(SEPARATORS) || document.body;
    blocks.push({ el, text, root });
  }
  return blocks;
}

// Combine consecutive blocks into larger passages so the model gets
// more context per request — better accuracy, fewer round-trips.
//
// Strategy: walk the blocks in DOM order and group neighbors that
// are vertically close together AND live in the same root container.
// A group is cut when:
//   - the combined text would exceed maxChars (the passage budget), OR
//   - the vertical gap between two blocks is large (different section /
//     sidebar / column), OR
//   - the two blocks belong to DIFFERENT root containers (e.g. two
//     separate comments on a GitHub issue, an article vs. a sidebar).
//     This is the key fix for discussion pages: each comment body is
//     its own container, so comments never bleed into one passage.
//
// We do NOT require identical parentElement (real pages wrap text in
// nested divs/lists, which would prevent all grouping) — the root
// container check is the right granularity.
//
// Each chunk keeps its member blocks so the verdict can be applied
// to every element in the group. Single blocks that can't be grouped
// (e.g. isolated headings) still form their own chunk.
function groupIntoPassages(blocks, maxChars = 4000) {
  const chunks = [];
  let current = null;

  // Vertical gap (px) between two blocks beyond which we treat them
  // as separate passages. Two paragraphs in the same article are
  // usually within ~120px; a new section or sidebar can be far away.
  const MAX_GAP = 250;

  function flush() {
    if (current && current.blocks.length) {
      chunks.push(current);
      current = null;
    }
  }

  for (const b of blocks) {
    const rect = b.el.getBoundingClientRect();

    if (!current) {
      // Start a new chunk with this block.
      current = { blocks: [b], chars: b.text.length, root: b.root, lastBottom: rect.bottom };
      continue;
    }

    const prev = current.blocks[current.blocks.length - 1];
    const prevRect = prev.el.getBoundingClientRect();
    const gap = rect.top - prevRect.bottom;

    // Cut if: adding this block would blow the passage budget, the
    // vertical gap is too large, or the blocks live in different root
    // containers (different comments / sections / sidebars).
    const wouldExceed = current.chars + b.text.length > maxChars;
    const bigGap = gap > MAX_GAP;
    const differentSection = b.root !== current.root;

    if (wouldExceed || bigGap || differentSection) {
      flush();
      current = { blocks: [b], chars: b.text.length, root: b.root, lastBottom: rect.bottom };
    } else {
      current.blocks.push(b);
      current.chars += b.text.length;
      current.lastBottom = rect.bottom;
    }
  }
  flush();
  return chunks;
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

function highlight(el, verdict, style, aiOnly, reasoning) {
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
  // Tooltip shows the verdict PLUS the model's reasoning (the "why"
  // behind the decision). Reasoning models (e.g. Qwen) expose a
  // thinking trace; when present we append it so the user can see
  // exactly how the model reached this conclusion on hover.
  const base = ai
    ? "Flagged: likely AI-generated"
    : unclear
      ? "Unclear: model could not determine"
      : "Checked: likely human";
  if (reasoning && reasoning.trim()) {
    // Collapse whitespace so the tooltip stays readable, and cap the
    // length so very long traces don't create huge tooltips.
    const why = reasoning.trim().replace(/\s+/g, " ").slice(0, 600);
    el.title = base + "\n\nWhy: " + why;
  } else {
    el.title = base;
  }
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
  // Always show the total checked count, plus the AI-flagged count
  // when there are any. This way the badge is informative in both
  // cases: "N checked, M AI flagged" or "N checked, 0 flagged".
  if (flagged > 0) {
    b.textContent = "Slop Detector: " + checked + " checked, " + flagged + " AI flagged \u2757";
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
  const blocks = collectBlocks();
  const limit = Math.max(1, Math.min(cfg.maxBlocks || 100, 100));
  // Take only blocks that haven't been checked yet, so follow-up passes
  // advance past already-done blocks instead of re-skipping the same first N.
  const fresh = blocks
    .filter((b) => !doneTexts.has(b.text.toLowerCase().replace(/\s+/g, " ").slice(0, 200)));

  // Group fresh blocks into passages (multiple blocks -> one request).
  // The per-pass limit counts PASSAGES (model requests), not blocks, so
  // one passage of 10 blocks costs 1 against the limit — a grouped
  // passage is sent as one unit and never split by the limit.
  const passages = groupIntoPassages(fresh);
  // The minimum-length setting (minChars) applies to the WHOLE passage,
  // not to individual blocks: a passage is only worth classifying if
  // its combined text is long enough. Short blocks (list items, small
  // paragraphs) that group into a long passage now get scanned, while
  // an isolated short block on its own is skipped.
  const minPassage = cfg.minChars || DEFAULTS.minChars;
  const todo = passages
    .filter((p) => p.chars >= minPassage)
    .slice(0, limit);
  // Each passage may contain already-checked blocks (mixed chunk); we
  // only send the passage if it has at least one fresh block, and we
  // mark ALL its blocks done after sending so we don't resend.
  if (todo.length === 0) return;

  const b = ensureBadge();
  // Progress counts PASSAGES (requests), not blocks — the badge shows
  // "scanning X/Y passages" where Y is the number of model requests
  // in this pass, and X increments once per completed request.
  b.textContent = "Slop Detector: scanning 0/" + todo.length + " passages ...";
  let passDone = 0; // passages completed within THIS pass only
  let blocksScanned = 0; // total blocks checked so far (across passes)

  for (const chunk of todo) {
    // Combine the member blocks' text into one passage for the model.
    // Blocks are separated by a blank line so the model can see the
    // paragraph structure.
    const passage = chunk.blocks.map((bl) => bl.text).join("\n\n");

    // Mark every member block as done (dedupe key per block) so
    // follow-up passes don't re-send this passage.
    const keys = chunk.blocks.map((bl) => bl.text.toLowerCase().replace(/\s+/g, " ").slice(0, 200));
    if (keys.every((k) => doneTexts.has(k))) continue; // already fully done
    keys.forEach((k) => doneTexts.add(k));

    try {
      const resp = await chrome.runtime.sendMessage({ type: "detect", text: passage });
      if (resp && resp.ok) {
        // Apply the verdict to EVERY block in the passage — the model
        // classified the whole passage as one unit. Pass the model's
        // reasoning through so each block's tooltip can show the "why".
        for (const bl of chunk.blocks) {
          blocksScanned++;
          if (resp.verdict.includes("AI-generated")) flagged++;
          else if (resp.verdict.includes("Unclear")) unclear++;
          highlight(bl.el, resp.verdict, cfg.highlightStyle, cfg.aiOnly, resp.reasoning);
        }
        passDone++;
        // Per-pass progress: shows passages completed out of total.
        b.textContent = "Slop Detector: scanning " + passDone + "/" + todo.length + " passages ...";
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
  // Fold this pass's blocks into the running total before updating
  // the badge, so the final message shows the true cumulative count.
  checked += blocksScanned;
  updateBadge();
}

// Long pages: after a pass, if blocks remain unchecked (per-pass limit
// was reached), keep going with follow-up passes. This runs from the
// scheduler itself — not inside scan() — so the chain cannot be broken
// by an early return inside scan().
async function continueIfRemaining() {
  const cfg = await getSettings();
  if (!cfg.autoScan || !contextAlive) return;
  // Count remaining FRESH passages that meet the minimum length, so
  // the follow-up chain matches the passage-based scan loop (including
  // the passage-level minChars filter).
  const fresh = collectBlocks().filter((b) => !doneTexts.has(b.text.toLowerCase().replace(/\s+/g, " ").slice(0, 200)));
  const minPassage = cfg.minChars || DEFAULTS.minChars;
  const remaining = groupIntoPassages(fresh).filter((p) => p.chars >= minPassage);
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
