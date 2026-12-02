(() => {
  const entries = [];
  const audioNames = new WeakMap();
  const requests = new WeakMap();
  let boardEntry;
  let list;
  let counter;

  function start(label) {
    const entry = { label, start: performance.now(), end: null, result: "waiting" };
    entries.push(entry);
    if (entries.length > 100) entries.shift();
    render();
    return entry;
  }

  function finish(entry, result) {
    if (entry.end !== null) return;
    entry.end = performance.now();
    entry.result = result;
    render();
  }

  function render() {
    if (!list) return;
    const now = performance.now();
    counter.textContent = `${entries.filter((entry) => entry.end === null).length} waiting`;
    list.replaceChildren(...entries.slice(-30).map((entry) => {
      const item = document.createElement("li");
      const seconds = ((entry.end === null ? now : entry.end) - entry.start) / 1000;
      item.textContent = `${entry.label}: ${entry.result} (${seconds.toFixed(1)}s)`;
      return item;
    }));
  }

  function fileName(value) {
    try {
      return new URL(String(value), window.location.href).pathname.split("/").pop() || "file";
    } catch {
      return "file";
    }
  }

  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...args) {
    requests.set(this, fileName(url));
    const result = originalOpen.call(this, method, url, ...args);
    this.addEventListener("load", () => {
      if (this.response instanceof ArrayBuffer) audioNames.set(this.response, fileName(url));
    }, { once: true });
    return result;
  };
  XMLHttpRequest.prototype.send = function (...args) {
    const name = requests.get(this) || "file";
    if (/^trial-\d+\.json$/.test(name)) {
      boardEntry = start(`Trial board ${name}`);
    }
    const entry = start(`Read ${name}`);
    this.addEventListener("loadend", () => {
      finish(entry, this.status === 0 || this.status === 200 ? "finished" : `HTTP ${this.status}`);
    }, { once: true });
    this.addEventListener("error", () => finish(entry, "error"), { once: true });
    this.addEventListener("abort", () => finish(entry, "aborted"), { once: true });
    this.addEventListener("timeout", () => finish(entry, "timed out"), { once: true });
    try {
      return originalSend.apply(this, args);
    } catch (error) {
      finish(entry, "error");
      throw error;
    }
  };

  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  const audioPrototype = AudioContextClass && AudioContextClass.prototype;
  if (audioPrototype) {
    const originalDecode = audioPrototype.decodeAudioData;
    audioPrototype.decodeAudioData = function (data, ...args) {
      const entry = start(`Decode ${audioNames.get(data) || "audio"}`);
      try {
        const result = originalDecode.call(this, data, ...args);
        result.then(() => finish(entry, "finished"), () => finish(entry, "error"));
        return result;
      } catch (error) {
        finish(entry, "error");
        throw error;
      }
    };
  } else {
    const entry = start("AudioContext");
    finish(entry, "unavailable");
  }

  if (document.fonts) {
    const originalFontLoad = document.fonts.load.bind(document.fonts);
    document.fonts.load = function (...args) {
      const entry = start("Load board font");
      try {
        const result = originalFontLoad(...args);
        result.then(() => finish(entry, "finished"), () => finish(entry, "error"));
        return result;
      } catch (error) {
        finish(entry, "error");
        throw error;
      }
    };
  }

  const panel = document.createElement("section");
  panel.setAttribute("aria-label", "Trial loading diagnostics");
  // Clear the 42px footer buttons, up to 24px of shell padding, and an 8px gap.
  panel.style.cssText = "position:fixed;z-index:2147483647;left:8px;right:8px;bottom:74px;max-height:45vh;overflow:auto;background:#fff;color:#111;border:2px solid #111;padding:8px;font:14px/1.35 sans-serif;box-shadow:0 2px 8px #0006";
  const header = document.createElement("div");
  header.style.cssText = "display:flex;align-items:center;gap:8px;flex-wrap:wrap";
  const title = document.createElement("strong");
  title.textContent = "Loading diagnostics";
  counter = document.createElement("span");
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.textContent = "Hide details";
  toggle.onclick = () => {
    list.hidden = !list.hidden;
    toggle.textContent = list.hidden ? "Show details" : "Hide details";
  };
  list = document.createElement("ol");
  list.style.cssText = "margin:6px 0 0;padding-left:22px;overflow-wrap:anywhere";
  header.append(title, counter, toggle);
  panel.append(header, list);
  document.body.append(panel);
  const root = document.getElementById("root");
  if (root) {
    new MutationObserver(() => {
      if (boardEntry && root.querySelector(".board")) {
        finish(boardEntry, "rendered");
        boardEntry = undefined;
      } else if (boardEntry && root.querySelector(".error-mark")) {
        finish(boardEntry, "error");
        boardEntry = undefined;
      }
    }).observe(root, { childList: true, subtree: true });
  }
  render();
  setInterval(render, 1000);
})();
