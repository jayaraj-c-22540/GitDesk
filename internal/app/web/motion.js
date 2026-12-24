(() => {
  "use strict";
  const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
  const active = new Map();
  const exits = new Map();
  const easing = "cubic-bezier(.2,.8,.2,1)";

  function cancel(node, complete = false) {
    const entry = active.get(node);
    if (!entry) return;
    active.delete(node);
    entry.animation.onfinish = null;
    entry.animation.oncancel = null;
    entry.animation.cancel();
    if (complete) entry.finish();
  }

  function run(node, frames, finish = () => {}, duration = 160, timing = easing) {
    cancel(node);
    if (preference.matches || !node.animate) {
      finish();
      return;
    }
    const animation = node.animate(frames, { duration, easing: timing, fill: "both" });
    const entry = { animation, finish };
    active.set(node, entry);
    animation.onfinish = () => {
      if (active.get(node) !== entry) return;
      active.delete(node);
      try { finish(); } finally { animation.cancel(); }
    };
    animation.oncancel = () => {
      if (active.get(node) === entry) active.delete(node);
    };
  }

  function enter(node, { opacity = 0.6, duration, timing } = {}) {
    if (!node || node.classList.contains("hidden") || !node.getClientRects().length) return;
    run(node, [{ opacity }, { opacity: 1 }], undefined, duration, timing);
  }

  function beginContentChange(node) {
    if (!node?.firstElementChild || node.closest(".hidden") ||
        node.classList.contains("content-outgoing")) return;
    const opacity = active.has(node) ? getComputedStyle(node).opacity : 1;
    node.classList.add("content-outgoing");
    node.inert = true;
    run(node, [{ opacity }, { opacity: 0.68 }], undefined, 95);
  }

  function finishContentChange(node, replaced = false) {
    if (!node) return;
    const outgoing = node.classList.contains("content-outgoing");
    if (!outgoing && !replaced) return;
    const opacity = !replaced && active.has(node) ? getComputedStyle(node).opacity : 0.68;
    node.classList.remove("content-outgoing");
    node.inert = false;
    if (node.isConnected && !node.closest(".hidden"))
      run(node, [{ opacity }, { opacity: 1 }], undefined, 145);
    else cancel(node);
  }

  function setVisible(node, visible, collapse = false) {
    const shown = !node.classList.contains("hidden") && node.getAttribute("aria-hidden") !== "true";
    if (shown === visible) return;
    const opacity = active.has(node) ? getComputedStyle(node).opacity : visible ? 0.6 : 1;
    const previousHeight = active.has(node) ? node.getBoundingClientRect().height : null;
    cancel(node);
    node.classList.remove("hidden");
    node.setAttribute("aria-hidden", String(!visible));
    node.inert = !visible;
    const finish = () => node.classList.toggle("hidden", !visible);
    if (collapse) {
      const height = node.getBoundingClientRect().height;
      run(node, [
        { opacity, height: `${previousHeight ?? (visible ? 0 : height)}px`, minHeight: "0px", overflow: "hidden" },
        { opacity: visible ? 1 : 0, height: visible ? `${height}px` : "0px", minHeight: "0px", overflow: "hidden" },
      ], finish);
    } else {
      run(node, [{ opacity }, { opacity: visible ? 1 : 0 }], finish);
    }
  }

  function remove(node) {
    if (!node?.isConnected) return;
    node.inert = true;
    node.setAttribute("aria-hidden", "true");
    const height = node.getBoundingClientRect().height;
    run(node, [
      { opacity: 1, height: `${height}px`, transform: "translateY(0)", overflow: "hidden" },
      { opacity: 0, height: "0px", minHeight: "0px", paddingTop: "0px", paddingBottom: "0px",
        marginTop: "0px", marginBottom: "0px", borderTopWidth: "0px", borderBottomWidth: "0px",
        transform: "translateY(-3px)", overflow: "hidden" },
    ], () => node.remove(), 140);
  }

  function removeRow(row, viewport, box = row.getBoundingClientRect()) {
    if (preference.matches || box.bottom <= viewport.top || box.top >= viewport.bottom) {
      row.remove();
      return;
    }
    const ghost = row.cloneNode(true);
    const style = getComputedStyle(row);
    ghost.classList.replace("file-row", "file-row-ghost");
    ghost.removeAttribute("data-file");
    ghost.inert = true;
    ghost.setAttribute("aria-hidden", "true");
    ghost.querySelectorAll("[id]").forEach((node) => node.removeAttribute("id"));
    ghost.querySelectorAll("button").forEach((button) => { button.disabled = true; });
    for (const property of ["display", "gridTemplateColumns", "alignItems", "gap", "padding",
      "margin", "borderRadius", "borderWidth", "borderStyle", "borderColor", "backgroundColor", "color", "boxShadow"])
      ghost.style[property] = style[property];
    ghost.style.width = `${box.width}px`;
    ghost.style.maxWidth = "calc(100% - 12px)";
    ghost.style.pointerEvents = "none";
    row.before(ghost);
    row.remove();
    remove(ghost);
  }

  function openOverlay(node) {
    const pending = exits.get(node);
    if (pending) {
      clearTimeout(pending.timer);
      exits.delete(node);
    }
    const replacing = !node.classList.contains("hidden") && !node.classList.contains("motion-closing");
    const panel = node.querySelector(".modal, .drawer") || node;
    cancel(node);
    if (panel !== node) cancel(panel);
    node.classList.remove("hidden", "motion-closing");
    node.setAttribute("aria-hidden", "false");
    node.inert = false;
    if (replacing) enter(panel);
  }

  function closeOverlay(node, duration, cleanup = () => {}) {
    if (!node || node.classList.contains("hidden") || exits.has(node)) return;
    cancel(node);
    node.inert = true;
    node.setAttribute("aria-hidden", "true");
    node.classList.add("motion-closing");
    const finish = () => {
      node.classList.add("hidden");
      node.classList.remove("motion-closing");
      cleanup();
    };
    if (preference.matches) {
      finish();
      return;
    }
    const entry = { finish, timer: setTimeout(() => {
      if (exits.get(node) !== entry) return;
      exits.delete(node);
      finish();
    }, duration) };
    exits.set(node, entry);
  }

  preference.addEventListener("change", () => {
    if (preference.matches) {
      for (const node of [...active.keys()]) cancel(node, true);
      for (const [node, entry] of [...exits]) {
        clearTimeout(entry.timer);
        exits.delete(node);
        entry.finish();
      }
    }
  });
  window.gitdeskMotion = { run, enter, beginContentChange, finishContentChange, setVisible, remove, removeRow, cancel, openOverlay, closeOverlay,
    get reduced() { return preference.matches; } };
})();
