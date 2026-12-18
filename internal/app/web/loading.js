(() => {
  "use strict";
  const scopes = new Map();
  const delay = 120;
  let sequence = 0;

  function indicator(global) {
    const node = document.createElement("div");
    node.className = `loading-indicator${global ? " application-loading" : ""}`;
    node.setAttribute("role", "progressbar");
    node.setAttribute("aria-valuetext", "In progress");
    const track = document.createElement("span");
    track.className = "loading-indicator-track";
    track.setAttribute("aria-hidden", "true");
    const label = document.createElement("span");
    label.className = "loading-indicator-label";
    node.append(track, label);
    return node;
  }

  function update(scope) {
    const current = [...scope.pending.values()].at(-1);
    scope.node.setAttribute("aria-label", current.label);
    scope.node.lastElementChild.textContent = current.label;
  }

  function start(target, key, label, global) {
    let scope = scopes.get(target);
    if (!scope) {
      scope = {
        target, pending: new Map(), node: indicator(global),
        previousBusy: target.getAttribute("aria-busy"),
        hadHost: target.classList.contains("loading-host"),
      };
      scopes.set(target, scope);
      target.setAttribute("aria-busy", "true");
      if (!global) target.classList.add("loading-host");
      scope.timer = setTimeout(() => {
        if (scope.pending.size && target.isConnected) {
          target.append(scope.node);
          scope.node.setAttribute("aria-live", "polite");
        }
      }, delay);
    }
    const id = ++sequence;
    scope.pending.delete(key);
    scope.pending.set(key, { id, label });
    update(scope);
    return () => {
      if (scope.pending.get(key)?.id !== id) return;
      scope.pending.delete(key);
      if (scope.pending.size) {
        update(scope);
        return;
      }
      clearTimeout(scope.timer);
      scope.node.remove();
      if (scope.previousBusy === null) target.removeAttribute("aria-busy");
      else target.setAttribute("aria-busy", scope.previousBusy);
      if (!scope.hadHost) target.classList.remove("loading-host");
      scopes.delete(target);
    };
  }

  function begin({ target = null, key = "request", label = "Working…" } = {}) {
    const finishGlobal = start(document.body, key, label, true);
    const finishLocal = target && target !== document.body ? start(target, key, label, false) : () => {};
    return () => {
      finishLocal();
      finishGlobal();
    };
  }

  window.gitdeskLoading = { begin };
})();
