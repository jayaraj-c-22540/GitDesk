(() => {
  "use strict";

  const panel = document.querySelector("#diffSearch");
  const open = document.querySelector("#openDiffSearch");
  const workspace = panel.parentElement;
  const input = panel.querySelector("input");
  const count = panel.querySelector("output");
  const previous = panel.querySelector("[data-find-previous]");
  const next = panel.querySelector("[data-find-next]");
  const codeSelector = ".diff-line:not(.hunk):not(.meta) .line-code-text, .diff-line:not(.hunk):not(.meta) > .line-code:not(:has(.line-code-text)), .split-code:not(.blank)";
  const matchLimit = 10000;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let matches = [];
  let active = -1;
  let target;
  let diffKey;
  let frame = 0;
  let pendingReset = false;

  function currentDiff() {
    return [...workspace.querySelectorAll(".diff-view, #reviewDiff")].find((view) =>
      !view.closest(".hidden, [aria-hidden='true']") && !view.inert,
    );
  }

  function clearHighlights() {
    const parents = new Set();
    for (const match of matches) {
      for (const mark of match.marks) {
        if (!mark.isConnected) continue;
        parents.add(mark.parentNode);
        mark.replaceWith(...mark.childNodes);
      }
    }
    for (const parent of parents) parent.normalize();
    matches = [];
  }

  function findInLine(line, pattern, segmentsByNode) {
    const nodes = [];
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    let text = "";
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.length) continue;
      const start = text.length;
      text += node.data;
      nodes.push({ node, start, end: text.length });
    }
    let index = 0;
    for (const result of text.matchAll(pattern)) {
      if (matches.length >= matchLimit) break;
      const start = result.index;
      const end = start + result[0].length;
      const match = { marks: [] };
      matches.push(match);
      while (nodes[index].end <= start) index++;
      for (; index < nodes.length && nodes[index].start < end; index++) {
        const entry = nodes[index];
        if (!segmentsByNode.has(entry.node)) segmentsByNode.set(entry.node, []);
        segmentsByNode.get(entry.node).push({
          start: Math.max(start, entry.start) - entry.start,
          end: Math.min(end, entry.end) - entry.start,
          match,
        });
        if (entry.end >= end) break;
      }
    }
  }

  function markMatches(segmentsByNode) {
    for (const [node, segments] of segmentsByNode) {
      const fragment = document.createDocumentFragment();
      let offset = 0;
      for (const { start, end, match } of segments) {
        if (offset < start) fragment.append(node.data.slice(offset, start));
        const mark = document.createElement("mark");
        mark.className = "diff-find-match";
        mark.textContent = node.data.slice(start, end);
        match.marks.push(mark);
        fragment.append(mark);
        offset = end;
      }
      if (offset < node.length) fragment.append(node.data.slice(offset));
      node.replaceWith(fragment);
    }
  }

  function showActive(scroll, navigate = false) {
    const match = matches[active];
    count.textContent = !input.value ? "" : match
      ? `${active + 1} / ${matches.length}${matches.length === matchLimit ? "+" : ""}`
      : "No matches";
    previous.disabled = next.disabled = !match;
    if (!match) return;
    for (const mark of match.marks) mark.classList.add("diff-find-active");
    if (!scroll) return;
    const rect = match.marks[0].getBoundingClientRect();
    const viewport = target.getBoundingClientRect();
    let top = target.scrollTop;
    let left = target.scrollLeft;
    if (rect.top < viewport.top || rect.bottom > viewport.bottom) {
      top += rect.top - viewport.top - (target.clientHeight - rect.height) / 2;
    }
    if (rect.left < viewport.left || rect.right > viewport.right) {
      left += rect.left - viewport.left - (target.clientWidth - rect.width) / 2;
    }
    const moved = top !== target.scrollTop || left !== target.scrollLeft;
    if (moved || navigate)
      target.scrollTo({ top, left, behavior: moved && navigate && !reducedMotion.matches ? "smooth" : "instant" });
  }

  function search() {
    frame = 0;
    const reset = pendingReset;
    pendingReset = false;
    if (panel.hidden) return;
    clearHighlights();
    const nextTarget = currentDiff();
    const nextKey = nextTarget?.dataset.diffKey ?? nextTarget?.dataset.path;
    const changedFile = nextTarget !== target || nextKey !== diffKey;
    if (reset || changedFile) active = 0;
    target = nextTarget;
    diffKey = nextKey;
    if (target && input.value) {
      const pattern = new RegExp(input.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
      const segmentsByNode = new Map();
      for (const line of target.querySelectorAll(codeSelector)) {
        findInLine(line, pattern, segmentsByNode);
        if (matches.length >= matchLimit) break;
      }
      markMatches(segmentsByNode);
    }
    active = matches.length ? Math.max(0, Math.min(active, matches.length - 1)) : -1;
    showActive(reset || changedFile);
  }

  function schedule(reset = false) {
    pendingReset ||= reset;
    if (!frame) frame = requestAnimationFrame(search);
  }

  function move(direction) {
    if (frame) {
      cancelAnimationFrame(frame);
      search();
    }
    if (!matches.length) return;
    for (const mark of matches[active].marks) mark.classList.remove("diff-find-active");
    active = (active + direction + matches.length) % matches.length;
    showActive(true, true);
  }

  function show() {
    if (workspace.closest(".hidden, [aria-hidden='true']")) return;
    panel.hidden = false;
    open.setAttribute("aria-expanded", "true");
    input.focus();
    input.select();
    schedule(true);
  }

  function hide() {
    panel.hidden = true;
    open.setAttribute("aria-expanded", "false");
    clearHighlights();
    active = -1;
    open.focus();
  }

  open.addEventListener("click", show);
  panel.querySelector("[data-find-close]").addEventListener("click", hide);
  previous.addEventListener("click", () => move(-1));
  next.addEventListener("click", () => move(1));
  input.addEventListener("input", () => {
    clearHighlights();
    active = -1;
    showActive(false);
    schedule(true);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    move(event.shiftKey ? -1 : 1);
  });
  document.addEventListener("keydown", (event) => {
    const overlay = document.querySelector(".modal-layer:not(.hidden):not(.motion-closing), .drawer-layer:not(.hidden):not(.motion-closing)");
    if (overlay) return;
    const findKey = (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "f";
    if (findKey && !workspace.closest(".hidden, [aria-hidden='true']")) {
      event.preventDefault();
      event.stopImmediatePropagation();
      show();
    } else if (event.key === "Escape" && !panel.hidden) {
      event.preventDefault();
      event.stopImmediatePropagation();
      hide();
    }
  }, true);

  new MutationObserver((records) => {
    if (panel.hidden) return;
    if (records.some(({ target: node }) =>
      node instanceof Element && node.matches(".diff-view, #reviewDiff, #commitDetail, #reviewFileCard, #filesView, #mainView"))) {
      schedule();
    }
  }).observe(workspace, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "inert", "aria-hidden"] });
})();
