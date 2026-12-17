// Popup: toggle automatic page scanning. Green when ON,
// red when OFF. Also swaps the toolbar icon badge color live.

const DEFAULTS = { autoScan: true };

function render(on) {
  const page = document.getElementById("page");
  const status = document.getElementById("status");
  const btn = document.getElementById("toggle");
  page.className = on ? "on" : "off";
  status.textContent = on ? "🟢 Auto-scan: ON" : "🔴 Auto-scan: OFF";
  btn.textContent = on ? "Turn OFF" : "Turn ON";
  chrome.action.setBadgeBackgroundColor({ color: on ? "#388e3c" : "#d32f2f" });
  chrome.action.setBadgeText({ text: on ? "ON" : "OFF" });
}

function setState(on) {
  chrome.storage.local.set({ autoScan: on }, () => {
    render(on);
    // Tell any open tabs to apply the change right away.
    chrome.tabs.query({}, (tabs) => {
      for (const tab of tabs) {
        chrome.tabs.sendMessage(tab.id, { type: "toggleScan", on }, () => {
          if (chrome.runtime.lastError) { /* tab without content script; ignore */ }
        });
      }
    });
  });
}

chrome.storage.local.get(DEFAULTS, (cfg) => {
  render(!!cfg.autoScan);
});

document.getElementById("toggle").addEventListener("click", () => {
  chrome.storage.local.get(DEFAULTS, (cfg) => {
    setState(!cfg.autoScan);
  });
});
