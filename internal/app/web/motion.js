(() => {
  "use strict";
  const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
  const active = new Map();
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

  function runSpring(node, frame, finish, duration) {
    // Sample a critically damped spring with no overshoot.
    const spring = (time) => 1 - (1 + time) * Math.exp(-time);
    const frames = Array.from({ length: 25 }, (_, index) => frame(spring(index / 3) / spring(8), index / 24));
    run(node, frames, finish, duration, "linear");
  }

  function enterDiffLayout(view, layout) {
    const content = view.firstElementChild;
    if (preference.matches || !content?.matches(".split-diff, .diff-table") || !view.getClientRects().length) return;
    const split = layout === "split";
    runSpring(content, (progress) => {
      const remaining = 1 - progress;
      return {
        transformOrigin: split ? "center top" : "left top",
        transform: split
          ? `scaleX(${1 - 0.10 * remaining})`
          : `translateX(${20 * remaining}px) scaleX(${1 - 0.04 * remaining})`,
      };
    }, undefined, 340);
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

  function overlayTransform(panel) {
    if (panel.classList.contains("drawer")) return [Math.min(panel.offsetWidth * 0.24, 144), 0, 1, 0.86];
    if (panel.classList.contains("modal")) return [0, 12, 0.97, 0.7];
    return [0, -4, 0.98, 0.82];
  }

  function currentOverlayTransform(panel) {
    const style = getComputedStyle(panel);
    const matrix = new DOMMatrixReadOnly(style.transform === "none" ? undefined : style.transform);
    return [matrix.e, matrix.f, matrix.a, Number(style.opacity)];
  }

  function moveOverlay(panel, from, to, finish, duration) {
    runSpring(panel, (progress, time) => {
      const [x, y, scale] = from.map((value, index) => value + (to[index] - value) * progress);
      const fade = to[3] === 0 ? time * time : progress;
      const opacity = from[3] + (to[3] - from[3]) * fade;
      return { transform: `translate(${x}px, ${y}px) scale(${scale})`, opacity };
    }, finish, duration);
  }

  function openOverlay(node, { fresh = false } = {}) {
    const panel = node.querySelector(".modal, .drawer") || node;
    const backdrop = node.querySelector(".modal-backdrop, .drawer-backdrop");
    const hidden = node.classList.contains("hidden");
    const current = hidden || fresh ? null : currentOverlayTransform(panel);
    const backdropOpacity = backdrop && !hidden ? Number(getComputedStyle(backdrop).opacity) : 0;
    node.classList.remove("hidden", "motion-closing");
    node.setAttribute("aria-hidden", "false");
    node.inert = false;
    if (backdrop) run(backdrop, [{ opacity: backdropOpacity }, { opacity: 1 }], undefined, 240);
    const duration = panel.classList.contains("drawer") ? 380 : panel === node ? 220 : 340;
    moveOverlay(panel, current ?? overlayTransform(panel), [0, 0, 1, 1], undefined, duration);
  }

  function closeOverlay(node, duration, cleanup = () => {}) {
    if (!node || node.classList.contains("hidden") || node.classList.contains("motion-closing")) return;
    const panel = node.querySelector(".modal, .drawer") || node;
    const backdrop = node.querySelector(".modal-backdrop, .drawer-backdrop");
    const from = currentOverlayTransform(panel);
    const backdropOpacity = backdrop ? Number(getComputedStyle(backdrop).opacity) : 0;
    node.inert = true;
    node.setAttribute("aria-hidden", "true");
    node.classList.add("motion-closing");
    const finish = () => {
      node.classList.add("hidden");
      node.classList.remove("motion-closing");
      cleanup();
    };
    const to = overlayTransform(panel);
    to[3] = 0;
    if (backdrop) {
      run(backdrop, [{ opacity: backdropOpacity }, { opacity: 0 }],
        undefined, duration, "ease-in-out");
    }
    moveOverlay(panel, from, to, finish, duration);
  }

  function retireOverlay(node, duration) {
    if (node.classList.contains("hidden")) return false;
    if (preference.matches) return true;
    const outgoing = node.cloneNode(true);
    outgoing.removeAttribute("id");
    outgoing.querySelectorAll("[id]").forEach((element) => element.removeAttribute("id"));
    outgoing.querySelector(".modal-backdrop, .drawer-backdrop")?.remove();
    outgoing.classList.remove("motion-closing");
    outgoing.classList.add("overlay-outgoing");
    outgoing.inert = true;
    outgoing.setAttribute("aria-hidden", "true");
    outgoing.style.zIndex = String(Number(getComputedStyle(node).zIndex) - 1);
    const panel = node.querySelector(".modal, .drawer") || node;
    const outgoingPanel = outgoing.querySelector(".modal, .drawer") || outgoing;
    const style = getComputedStyle(panel);
    outgoingPanel.style.transform = style.transform;
    outgoingPanel.style.opacity = style.opacity;
    node.after(outgoing);
    closeOverlay(outgoing, duration, () => outgoing.remove());
    return true;
  }

  preference.addEventListener("change", () => {
    if (preference.matches) {
      for (const node of [...active.keys()]) cancel(node, true);
    }
  });
  window.gitdeskMotion = { run, runSpring, enter, enterDiffLayout, beginContentChange, finishContentChange, setVisible, remove, removeRow, cancel, openOverlay, closeOverlay, retireOverlay,
    get reduced() { return preference.matches; } };
})();
