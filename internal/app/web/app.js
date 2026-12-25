"use strict";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const token = $('meta[name="gitdesk-token"]').content;
const state = {
  app: null,
  tab: "changes",
  selectedFile: null,
  selectedCommit: null,
  selectedCommits: [],
  historyAnchor: null,
  selectedRange: null,
  selectedCommitFile: null,
  branchStashListOpen: false,
  repositoryManagerOpen: false,
  selectedBranchStash: null,
  selectedBranchStashFile: null,
  currentDiff: "",
  currentDiffTarget: "diffView",
  diffContext: "3",
  currentParsedDiff: null,
  workingReview: null,
  diffStagingWarning: "",
  selectedDiffLines: new Set(),
  diffSelectionReady: false,
  diffSelectionDOM: null,
  diffSelectionPendingLines: new Set(),
  diffSelectionPendingHunks: new Set(),
  diffSelectionFrame: 0,
  diffDragSelection: null,
  diffDragLastIndex: null,
  diffLoadSequence: 0,
  historyLoadSequence: 0,
  contentRequestBusy: false,
  history: [],
  historySkip: 0,
  historyQuery: "",
  fileFilter: "",
  fileScope: "all",
  drawer: "branches",
  busy: false,
  pollingFingerprint: false,
  pickerResolve: null,
  commitPaneCollapsed: false,
  activeResize: null,
  popoverAnchor: null,
};

// The native WebKit view intentionally disables persistent HTML storage.
// Keep optional UI preferences best-effort so a disabled or opaque storage
// origin can never prevent the application from starting.
const storageGet = (key) => {
  try {
    return window.localStorage?.getItem(key) || "";
  } catch {
    return "";
  }
};
const storageSet = (key, value) => {
  try {
    window.localStorage?.setItem(key, value);
  } catch {
    // The server-backed preferences remain the source of truth.
  }
};

const html = (value = "") =>
  String(value).replace(
    /[&<>'"]/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[
        c
      ],
  );
const icon = (name, extra = "") =>
  `<svg class="icon ${extra}" aria-hidden="true"><use href="/assets/icons.svg#icon-${name}"></use></svg>`;
const shortOID = (oid) => (oid || "").slice(0, 8);
const initials = (name = "") =>
  name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0] || "")
    .join("")
    .toUpperCase() || "G";
const avatarHue = (name = "") =>
  [...name].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 360;
const avatar = (name, extra = "") =>
  `<span class="avatar ${extra}" style="background:hsl(${avatarHue(name)} 32% 43%)">${html(initials(name))}</span>`;
const basename = (path) =>
  (path || "").split("/").filter(Boolean).pop() || path;
const dirname = (path) => {
  const pieces = (path || "").split("/");
  pieces.pop();
  return pieces.join("/");
};
const fileLocation = (file) =>
  [dirname(file.path), file.oldPath ? `from ${file.oldPath}` : ""].filter(Boolean).join(" · ");
const relativeDate = (value) => {
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return value || "";
  const seconds = Math.max(1, Math.floor((Date.now() - time) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 86400 * 30) return `${Math.floor(seconds / 86400)}d ago`;
  return new Date(value).toLocaleDateString();
};
const historyDay = (value) => {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Earlier";
  const today = new Date();
  const start = new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate(),
  );
  const target = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const days = Math.round((start - target) / 86400000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return date.toLocaleDateString(undefined, { weekday: "long" });
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: date.getFullYear() === today.getFullYear() ? undefined : "numeric",
  });
};
const refLabels = (refs = "") =>
  refs
    .split(",")
    .map((ref) => ref.trim().replace(/^HEAD -> /, ""))
    .filter(Boolean);
const statusCode = (kind = "modified") =>
  ({
    added: "A",
    deleted: "D",
    renamed: "R",
    copied: "C",
    typechange: "T",
    untracked: "U",
    conflicted: "!",
  })[kind] || "M";

function isIndexChanged(file) {
  return !!file?.index && ![".", " ", "?"].includes(file.index);
}

function isWorktreeChanged(file) {
  return !!file?.worktree && ![".", " "].includes(file.worktree);
}

// A file may have both index and working-tree changes after line or hunk
// staging. Keep that mixed state explicit so the list can show the same
// three-state control as GitHub Desktop: empty, minus, or check mark.
function fileStageState(file) {
  const staged = isIndexChanged(file);
  const working = isWorktreeChanged(file);
  if (staged && working) return "partial";
  if (staged) return "full";
  return "none";
}

function bulkStageState(files) {
  if (!files.length) return "none";
  if (files.every((file) => fileStageState(file) === "full")) return "full";
  return files.some(isIndexChanged) ? "partial" : "none";
}

function stageStateAria(stageState) {
  if (stageState === "partial") return "mixed";
  return stageState === "full" ? "true" : "false";
}

function stageToggleGlyph(stageState, pending = false) {
  if (pending) return icon("loader", "spin");
  if (stageState === "full") return icon("check");
  if (stageState === "partial") return icon("minus");
  return "";
}

function stageToggleTitle(stageState, path = "") {
  const target = path ? ` ${path}` : " visible files";
  if (stageState === "full") return `Unstage${target}`;
  if (stageState === "partial")
    return `Partially staged — stage the remaining changes in${target}`;
  return `Stage${target}`;
}

function stageToggleButton(file) {
  const stageState = fileStageState(file);
  const title = stageToggleTitle(stageState, file.path);
  return `<button type="button" class="stage-toggle file-stage-toggle stage-${stageState}" data-stage-path="${html(file.path)}" data-stage-state="${stageState}" role="checkbox" aria-checked="${stageStateAria(stageState)}" aria-label="${html(title)}" title="${html(title)}"><span class="stage-toggle-box" aria-hidden="true">${stageToggleGlyph(stageState)}</span></button>`;
}

function syncStageToggle(button, stageState, options = {}) {
  if (!button) return;
  const pending = !!options.pending;
  button.dataset.stageState = stageState;
  button.classList.remove("stage-none", "stage-partial", "stage-full", "pending");
  button.classList.add(`stage-${stageState}`);
  button.classList.toggle("pending", pending);
  button.setAttribute("aria-checked", stageStateAria(stageState));
  const title = options.title || stageToggleTitle(stageState, options.path || "");
  button.title = title;
  button.setAttribute("aria-label", title);
  button.disabled = !!options.disabled || pending;
  const box = $(".stage-toggle-box", button);
  if (box) box.innerHTML = stageToggleGlyph(stageState, pending);
}

const hostLabel = (provider = "") =>
  ({ github: "GitHub", gitlab: "GitLab", bitbucket: "Bitbucket" })[
    provider.toLowerCase()
  ] || "remote";
function pinnedFilePath(file) {
  const pinned = state.app?.pinnedPaths || [];
  return [file.path, file.oldPath].find((path) => pinned.includes(path));
}

const visibleChangedFiles = (files = state.app?.repository?.files || []) => {
  const query = state.fileFilter.trim().toLowerCase();
  return files.filter((file) => {
    const matchesQuery =
      !query ||
      file.path.toLowerCase().includes(query) ||
      (file.oldPath || "").toLowerCase().includes(query);
    if (!matchesQuery) return false;
    if (state.fileScope === "staged") return isIndexChanged(file);
    if (state.fileScope === "unstaged") return isWorktreeChanged(file);
    if (state.fileScope === "conflicted") return !!file.conflicted;
    if (state.fileScope === "kept") return !!pinnedFilePath(file);
    return true;
  }).sort((a, b) => a.path === b.path ? 0 : a.path < b.path ? -1 : 1);
};

async function copyText(value) {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    const input = document.createElement("textarea");
    input.value = value;
    input.setAttribute("readonly", "");
    input.style.position = "fixed";
    input.style.opacity = "0";
    document.body.append(input);
    input.select();
    document.execCommand("copy");
    input.remove();
  }
}

function requestLoading(path, options) {
  const endpoint = path.split("?")[0];
  if (options.loading === false || endpoint === "/api/fingerprint") return () => {};
  const modal = !$("#modalLayer").classList.contains("hidden") ? $(".modal") : null;
  const drawer = !$("#drawerLayer").classList.contains("hidden") ? $(".drawer") : null;
  let target = modal || drawer;
  let label = state.busy ? $("#statusMessage").textContent : "Loading…";
  let key = endpoint;
  if (endpoint === "/api/diff" || endpoint === "/api/commit" || endpoint === "/api/commit-range") {
    target = $(".content-pane");
    key = "content";
    label = endpoint === "/api/diff" ? "Loading diff…" : "Loading commit…";
  } else if (endpoint === "/api/history") {
    target = $("#historyPanel");
    label = "Loading commit history…";
  } else if (endpoint === "/api/commit-draft") {
    label = "Drafting with Copilot…";
  } else if (endpoint === "/api/state") {
    label = state.busy ? $("#statusMessage").textContent : "Loading repository…";
  } else if (endpoint === "/api/compare") {
    label = "Comparing branches…";
  } else if (endpoint === "/api/repository/index-lock") {
    label = options.method === "DELETE" ? "Recovering repository lock…" : "Inspecting repository lock…";
  } else if (endpoint === "/api/preferences") {
    label = "Saving preferences…";
  } else if (endpoint === "/api/repositories/clone") {
    label = "Cloning repository…";
  } else if (endpoint === "/api/repositories/create") {
    label = "Creating repository…";
  } else if (endpoint === "/api/repositories/open") {
    label = "Opening repository…";
  } else if (endpoint === "/api/action") {
    const name = typeof options.body === "object" ? options.body.name : "";
    label = name ? `Running ${name.replaceAll("-", " ")}…` : "Running Git operation…";
    if (name?.includes("file-preview")) {
      target = $(".content-pane");
      key = "content";
      label = "Loading saved diff…";
    }
  }
  return window.gitdeskLoading.begin({ target, key, label });
}

async function api(path, options = {}) {
  const finishLoading = requestLoading(path, options);
  const { loading, ...request } = options;
  try {
    const headers = { Accept: "application/json", ...(request.headers || {}) };
    if (request.body && typeof request.body !== "string") {
      headers["Content-Type"] = "application/json";
      request.body = JSON.stringify(request.body);
    }
    if ((request.method || "GET") !== "GET") headers["X-GitDesk-Token"] = token;
    const workspace = window.location.pathname.match(/^\/windows\/\d+/)?.[0] || "";
    const response = await fetch(workspace + path, { ...request, headers });
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new Error(`Unexpected server response (${response.status})`);
    }
    if (!response.ok || !payload.ok) {
      const error = new Error(
        payload.error || `Request failed (${response.status})`,
      );
      error.code = payload.code;
      error.status = response.status;
      error.details = payload.details;
      throw error;
    }
    return payload.data;
  } finally {
    finishLoading();
  }
}

const syncProgressActions = new Set([
  "fetch", "fetch-replace-tags", "pull", "push", "branch-publish", "resolve-divergence", "update-from-default",
]);

// Git reports progress per phase. Reserve the final percent for a successful exit.
const syncProgressPhases = {
  "Counting objects": [0, 8],
  "Compressing objects": [8, 20],
  "Receiving objects": [20, 85],
  "Writing objects": [20, 85],
  "Resolving deltas": [85, 94],
  "Updating files": [94, 99],
  "Checking out files": [94, 99],
  "Filtering content": [94, 99],
};

let syncProgressReset;

function beginSyncProgress() {
  const button = $("#syncButton");
  const icon = button.querySelector(".selector-icon");
  const motion = window.gitdeskMotion;
  let displayed = 0;
  const stopSpin = () => {
    const transform = motion.reduced ? "none" : getComputedStyle(icon).transform;
    button.removeAttribute("aria-busy");
    if (transform === "none") return;
    const matrix = new DOMMatrixReadOnly(transform);
    const angle = Math.atan2(matrix.b, matrix.a) * 180 / Math.PI;
    if (Math.abs(angle) < 1) return;
    const upright = angle > 0 ? 360 : 0;
    const duration = Math.max(180, (upright - angle) * 1.8);
    button.dataset.syncSettling = "";
    motion.run(icon, [
      { transform: `rotate(${angle}deg)` },
      { transform: `rotate(${upright}deg)` },
    ], () => { delete button.dataset.syncSettling; }, duration, "cubic-bezier(.35,.35,.55,1)");
  };
  const reset = (immediate = false) => {
    if (!immediate && button.dataset.syncProgress !== "resetting") {
      button.dataset.syncProgress = "resetting";
      syncProgressReset = setTimeout(reset, 220);
      return;
    }
    delete button.dataset.syncProgress;
    button.removeAttribute("aria-busy");
    button.style.removeProperty("--sync-progress");
  };

  clearTimeout(syncProgressReset);
  motion.cancel(icon, true);
  reset(true);
  button.dataset.syncProgress = "indeterminate";
  button.setAttribute("aria-busy", "true");
  const started = performance.now();

  return {
    update(message) {
      const match = /^(?:remote: )?([^:]+):\s*(\d{1,3})%/.exec(message);
      const range = match && syncProgressPhases[match[1]];
      if (!range) return;
      const [start, end] = range;
      const percent = Math.min(100, Number(match[2]));
      displayed = Math.max(displayed, start + (end - start) * percent / 100);
      button.dataset.syncProgress = "determinate";
      button.style.setProperty("--sync-progress", `${displayed}%`);
    },
    finish(succeeded) {
      if (!succeeded) {
        stopSpin();
        reset();
        return;
      }
      const complete = () => {
        stopSpin();
        button.dataset.syncProgress = "complete";
        syncProgressReset = setTimeout(reset, 320);
      };
      button.dataset.syncProgress = "finishing";
      button.style.setProperty("--sync-progress", "100%");
      if (motion.reduced) complete();
      else {
        const duration = parseFloat(getComputedStyle(button).getPropertyValue("--sync-fill-duration"));
        const elapsed = performance.now() - started;
        const minimumVisible = 650;
        const remaining = Math.max(duration, minimumVisible - elapsed);
        syncProgressReset = setTimeout(complete, remaining);
      }
    },
  };
}

async function remoteOperation(path, options) {
  const syncProgress = path === "/api/action" && syncProgressActions.has(options.body?.name)
    ? beginSyncProgress() : null;
  let succeeded = false;
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const drafting = path === "/api/commit-draft";
  const display = document.createElement(drafting ? "pre" : "div");
  display.setAttribute("role", "status");
  display.className = drafting ? "operation-progress commit-draft-live" : "operation-progress";
  display.textContent = drafting ? "Waiting for Copilot…" : "Starting Git…";
  // Screen readers would otherwise announce every streamed update.
  if (drafting) display.setAttribute("aria-live", "off");
  const modalBody = $("#modalBody");
  const modalOpen = !$("#modalLayer").classList.contains("hidden");
  if (modalOpen) modalBody.append(display);
  if (drafting) display.scrollIntoView({ block: "nearest" });
  let active = true;
  let timer;
  let message = "";
  const controller = new AbortController();
  const poll = async () => {
    try {
      const response = await api(`/api/progress?id=${id}`, {
        signal: controller.signal,
        loading: false,
      });
      if (active && response.message && response.message !== message) {
        message = response.message;
        syncProgress?.update(message);
        display.textContent = message;
        if (drafting) display.scrollTop = display.scrollHeight;
        else $("#statusMessage").textContent = message;
      }
    } catch {
      // The operation request reports Git failures.
    } finally {
      if (active) timer = setTimeout(poll, 250);
    }
  };
  timer = setTimeout(poll, 120);
  try {
    const result = await api(path, { ...options, headers: { "X-GitDesk-Progress": id } });
    succeeded = true;
    return result;
  } finally {
    syncProgress?.finish(succeeded);
    active = false;
    clearTimeout(timer);
    controller.abort();
    display.remove();
  }
}

function setBusy(value, message = "") {
  state.busy = value;
  $("#syncButton").disabled = value || !state.app?.repository;
  $("#statusMessage").textContent = message || (value ? "Working…" : "Ready");
  $("#statusIndicator")?.classList.toggle("active", value);
  document.body.classList.toggle("is-busy", value);
}

function restartMotion(node) {
  window.gitdeskMotion.enter(node);
}

function toast(title, message = "", type = "success") {
  const node = document.createElement("div");
  node.className = `toast ${type}`;
  node.innerHTML = `<strong>${html(title)}</strong>${message ? `<p>${html(message)}</p>` : ""}`;
  $("#toastStack").append(node);
  const removeToast = () => {
    window.gitdeskMotion.remove(node);
  };
  setTimeout(removeToast, type === "error" ? 8000 : 3600);
}

const durationLabel = (seconds = 0) => {
  const value = Math.max(0, Number(seconds) || 0);
  if (value < 60) return `${value} second${value === 1 ? "" : "s"}`;
  if (value < 3600) {
    const minutes = Math.floor(value / 60);
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  return `${hours} hour${hours === 1 ? "" : "s"}${minutes ? ` ${minutes} min` : ""}`;
};

async function showIndexLockRecovery({ retry = null, manual = false } = {}) {
  let lock;
  try {
    lock = await api("/api/repository/index-lock");
  } catch (error) {
    toast("Unable to inspect repository lock", error.message, "error");
    return false;
  }

  if (!lock.exists) {
    closeModal();
    if (manual) {
      toast("Repository is unlocked", "No Git index lock is present.");
    } else {
      toast("Repository unlocked", "The lock cleared before recovery was needed. Retrying now.");
      if (retry) setTimeout(() => retry(), 0);
    }
    return true;
  }

  const processes = lock.processes || [];
  const processList = processes.length
    ? `<section class="lock-processes"><h3>Processes to finish or close</h3>${processes
        .map(
          (process) =>
            `<div class="lock-process"><div class="lock-process-heading"><strong>PID ${html(process.pid)}</strong>${process.holdsLock ? '<span class="lock-owner-badge">holds lock</span>' : '<span class="lock-owner-badge possible">same repository</span>'}</div><code>${html(process.command || "Git process")}</code>${process.workingDirectory ? `<small>${html(process.workingDirectory)}</small>` : ""}</div>`,
        )
        .join("")}</section>`
    : "";
  const inspectionNote = !lock.processInspectionAvailable
    ? '<div class="notice warning">Process inspection is unavailable, so GitDesk will not remove this lock automatically. Close any Git command or commit editor and check again.</div>'
    : "";
  const safe = !!lock.safeToRemove;
  const title = safe
    ? "A stale Git lock is blocking changes"
    : processes.length
      ? "Another Git process is using this repository"
      : "Git is still holding the repository index";
  const submit = safe
    ? retry
      ? "Remove stale lock and retry"
      : "Remove stale lock"
    : "Check again";
  const safetyText = safe
    ? "GitDesk found no active Git process, waited for the lock to age, and will perform a second safety check before removing it."
    : "Do not delete index.lock while a Git command or commit editor is still running. GitDesk will enable removal only after the safety checks pass.";

  showModal({
    eyebrow: "REPOSITORY RECOVERY",
    title,
    submit,
    danger: safe,
    wide: true,
    body: `<div class="notice ${safe ? "warning" : ""}"><strong>${html(lock.reason || "Git cannot update the repository while index.lock exists.")}</strong></div><div class="lock-facts"><div><span>Lock file</span><code>${html(lock.path || ".git/index.lock")}</code></div><div><span>Age</span><strong>${html(durationLabel(lock.ageSeconds))}</strong></div><div><span>Last modified</span><strong>${html(lock.modified ? new Date(lock.modified).toLocaleString() : "Unknown")}</strong></div><div><span>Safety status</span><strong>${safe ? "Stale and removable" : "Removal blocked"}</strong></div></div>${processList}${inspectionNote}<div class="lock-safety-note">${html(safetyText)}</div>`,
    onSubmit: async () => {
      if (!safe) {
        await showIndexLockRecovery({ retry, manual });
        return false;
      }
      try {
        await api("/api/repository/index-lock", { method: "DELETE" });
        closeModal();
        toast("Stale Git lock removed", "The repository is ready for Git operations again.");
        if (retry) await retry();
        else await refresh({ quiet: true });
      } catch (error) {
        if (
          error.code === "GIT_INDEX_LOCK_ACTIVE" ||
          error.code === "GIT_OPERATION_BUSY"
        ) {
          await showIndexLockRecovery({ retry, manual });
        } else {
          toast("Could not remove Git lock", error.message, "error");
        }
      }
      return false;
    },
  });
  return true;
}

async function reviewForcePush(values = {}, error) {
  const repo = state.app?.repository;
  if (!repo) return false;
  try {
    const source = values.ref || (values.remote ? repo.branch : "");
    const pushRemote = values.remote || (source ? repo.remoteName : "");
    const query = new URLSearchParams({ source, pushRemote });
    const preview = await api(`/api/divergence?${query}`);
    if (preview.repository !== repo.path || state.app?.repository?.path !== repo.path) return false;
    if (!preview.canForce) throw new Error("The destination is not a remote branch.");
    const forcePreview = { ...preview, source, pushRemote, rejected: error?.message };
    if (state.app.preferences.confirmForcePush === false)
      return resolveReviewedDivergence(forcePreview, "force");
    confirmDivergedForcePush(forcePreview);
  } catch (failure) {
    toast("Unable to review force push", failure.message, "error");
  }
  return false;
}

function divergenceCommitList(side, count, label) {
  return `<details class="divergence-commits" data-divergence-side="${side}">
    <summary>${count} ${label}</summary>
    <ol></ol><button class="secondary-button hidden" type="button">Load more commits</button>
    <p class="divergence-list-message" role="status"></p>
  </details>`;
}

function installDivergenceLists(preview) {
  for (const details of $$("[data-divergence-side]", $("#modalBody"))) {
    const side = details.dataset.divergenceSide;
    const count = side === "local" ? preview.ahead : preview.behind;
    const list = $("ol", details);
    const more = $("button", details);
    const message = $(".divergence-list-message", details);
    let loaded = false;
    async function load() {
      if (more.disabled) return;
      more.disabled = true;
      message.textContent = "Loading commits…";
      try {
        const { repository, branch, remote, destination, localOid, remoteOid, source = "", pushRemote = "" } = preview;
        const query = new URLSearchParams({
          repository, branch, remote, destination, localOid, remoteOid, source, pushRemote,
          side, skip: list.children.length,
        });
        const result = await api(`/api/divergence?${query}`, { loading: false });
        list.insertAdjacentHTML("beforeend", result.commits.map((commit) =>
          `<li><code>${html(shortOID(commit.oid))}</code> ${html(commit.subject)} <small>${html(commit.author)}</small></li>`,
        ).join(""));
        loaded = true;
        if (details.isConnected && details.hasAttribute("data-force-preview")) {
          const submit = $("#modalSubmit");
          submit.disabled = false;
        }
        if (result.more) more.textContent = `Load more commits (${count - list.children.length} remaining)`;
        more.classList.toggle("hidden", !result.more);
        message.textContent = list.children.length ? "" : "No commits";
      } catch (error) {
        message.textContent = error.message;
        more.classList.remove("hidden");
        more.textContent = "Retry";
      } finally {
        more.disabled = false;
      }
    }
    details.addEventListener("toggle", () => {
      if (details.open && !loaded) load();
    });
    more.addEventListener("click", load);
    if (details.open) load();
  }
}

function resolveReviewedDivergence(preview, mode) {
  return perform("resolve-divergence", {
    mode,
    remote: preview.remote,
    target: preview.destination,
    options: {
      repository: preview.repository,
      branch: preview.branch,
      localOid: preview.localOid,
      remoteOid: preview.remoteOid,
      source: preview.source || "",
    },
  }, mode === "force" ? "Rewritten history pushed" : "Branch updated", { refreshHistory: true });
}

function confirmDivergedForcePush(preview) {
  showModal({
    eyebrow: "DIVERGED HISTORY",
    title: "Replace remote branch history?",
    submit: "Force push with lease",
    danger: true,
    wide: true,
    body: `<div class="notice warning">Pushing to <strong>${html(preview.remote)}</strong> will replace <code>${html(preview.destination)}</code>. The commits below will leave that branch’s history. Git will refuse the push if the remote branch has moved since this preview.</div>
      ${divergenceCommitList("remote", preview.behind, "remote-only commits")}
      ${preview.rejected ? `<p class="notice">${html(preview.rejected)}</p>` : ""}
    `,
    onSubmit: () => resolveReviewedDivergence(preview, "force"),
  });
  $("#modalSubmit").disabled = true;
  const details = $("#modalBody details");
  details.setAttribute("data-force-preview", "");
  details.open = true;
  installDivergenceLists(preview);
}

async function showDivergedBranchRecovery(repo) {
  if (!repo) return false;
  setBusy(true, "Inspecting branch history…");
  try {
    const preview = await api("/api/divergence", { loading: false });
    if (preview.repository !== repo.path || state.app?.repository?.path !== repo.path) return false;
    const choices = [
      { mode: "merge", title: "Merge upstream", description: "Keep both sets of commits and join them with a merge commit.", submit: "Merge upstream" },
      { mode: "rebase", title: "Rebase onto upstream", description: "Replay your local commits on top of upstream, changing their commit IDs.", submit: "Rebase onto upstream" },
    ];
    if (preview.canForce) {
      choices.push({
        mode: "force",
        title: "Force push with lease",
        description: "Replace the remote branch history with yours. Review which commits would leave the branch before confirming.",
        submit: "Review force push with lease",
      });
    }
    showModal({
      eyebrow: "DIVERGED HISTORY",
      title: "Local and upstream histories differ",
      submit: "Continue",
      wide: true,
      body: `<p><code>${html(preview.branch.replace(/^refs\/heads\//, ""))}</code> and <code>${html(preview.remote)} · ${html(preview.destination)}</code> have different histories.</p>
        ${divergenceCommitList("local", preview.ahead, "local-only commits")}
        ${divergenceCommitList("remote", preview.behind, "upstream-only commits")}
        <form><fieldset class="divergence-choices" id="divergenceMode"><legend>Choose a resolution</legend>
          ${choices.map(({ mode, title, description }) => `
            <label class="divergence-choice" data-mode="${mode}">
              <input type="radio" name="mode" value="${mode}" required ${mode === "force" ? "checked" : ""}
                aria-labelledby="divergence-${mode}-title" aria-describedby="divergence-${mode}-description">
              <span>
                <strong id="divergence-${mode}-title">${html(title)}</strong>
                <small id="divergence-${mode}-description">${html(description)}</small>
              </span>
            </label>`).join("")}
        </fieldset></form>`,
      onSubmit: ({ mode }) => {
        if (mode !== "force") return resolveReviewedDivergence(preview, mode);
        confirmDivergedForcePush(preview);
        return false;
      },
    });
    const group = $("#divergenceMode");
    const submit = $("#modalSubmit");
    const updateSubmit = () => {
      const selected = $("input:checked", group)?.value;
      const choice = choices.find(({ mode }) => mode === selected);
      submit.disabled = !choice;
      submit.textContent = choice?.submit || "Continue";
    };
    group.addEventListener("change", updateSubmit);
    updateSubmit();
    installDivergenceLists(preview);
    return true;
  } catch (error) {
    toast("Unable to inspect divergence", error.message, "error");
    return false;
  } finally {
    setBusy(false);
  }
}

async function handleGitOperationError(error, retry) {
  if (error.code === "GIT_INDEX_LOCK") {
    await showIndexLockRecovery({ retry });
    return true;
  }
  if (error.code === "GIT_OPERATION_BUSY") {
    toast("GitDesk is busy", error.message, "error");
    return true;
  }
  if (error.code === "GIT_FETCH_TAG_CONFLICT") {
    showFetchTagConflictDialog(error);
    return true;
  }
  if (error.code === "GIT_FETCH_AUTH" || error.code === "GIT_REMOTE_AUTH") {
    showModal({
      title: "Check your Git account",
      body: "<p>Check the account assigned to this repository. Use Test connection to update an HTTPS token or check SSH access, then retry the operation.</p>",
      submit: "Manage accounts",
      onSubmit: () => accountPage(true),
    });
    return true;
  }
  if (error.code === "GIT_FETCH_REMOTE" ||
      error.code === "GIT_FETCH_NETWORK" || error.code === "GIT_FETCH_REF_LOCK" ||
      error.code === "GIT_FETCH_FAILED") {
    showFetchRecoveryDialog(error, retry);
    return true;
  }
  return false;
}

function showFetchRecoveryDialog(error, retry) {
  const copy = {
    GIT_FETCH_REMOTE: ["Remote is unavailable", "GitDesk could not find the configured remote repository. Verify the remote URL and access permissions."],
    GIT_FETCH_NETWORK: ["Remote could not be reached", "GitDesk could not connect to the remote. Check your network or VPN connection, then retry."],
    GIT_FETCH_REF_LOCK: ["A local ref is blocked", "Git could not update a local reference. Close other Git clients, refresh the repository, and retry."],
    GIT_FETCH_FAILED: ["Fetch could not complete", "Git could not complete this fetch. Refresh the repository and retry. If it keeps failing, inspect the remote configuration."],
  }[error.code] || ["Fetch could not complete", error.message];
  showModal({
    eyebrow: "FETCH RECOVERY",
    title: copy[0],
    body: `<p>${html(copy[1])}</p><div class="notice">No working-tree changes were made by this failed fetch.</div>`,
    submit: "Retry fetch",
    onSubmit: async () => retry ? retry() : false,
  });
}

function showFetchTagConflictDialog(error) {
  const details = error.details || {};
  const remote = details.remote || state.app?.repository?.remoteName || "origin";
  const tags = Array.isArray(details.tags) ? details.tags : [];
  if (!tags.length) {
    toast("Fetch stopped", "A local tag differs from the remote tag. Refresh the repository and try again.", "error");
    return;
  }
  showModal({
    eyebrow: "FETCH RECOVERY",
    title: "Remote tags have changed",
    wide: true,
    body: `<p>Git stopped because these local tags point to different commits than the remote. Tags are normally protected from being overwritten.</p>
      <div class="notice warning"><strong>${html(tags.length === 1 ? "One tag will be replaced." : `${tags.length} tags will be replaced.`)}</strong> The working tree and branches are not changed by this action.</div>
      <ul class="stash-issue-files" aria-label="Tags to replace">${tags.map((tag) => `<li><code>${html(tag)}</code></li>`).join("")}</ul>
      <p class="muted">Replace only these tags from <code>${html(remote)}</code> and complete the fetch?</p>`,
    submit: "Replace tags and fetch",
    onSubmit: async () => {
      return perform("fetch-replace-tags", { remote, refs: tags }, "Fetch completed");
    },
  });
}

async function mergeWorkingTreeStatus(status, preserveSelection = true) {
  const current = state.app?.repository;
  if (!current || !status || status.path !== current.path) return false;
  const headChanged = current.head !== status.head;
  const branchChanged = current.branch !== status.branch;
  if (branchChanged && state.branchStashListOpen) setBranchStashListVisible(false);
  state.app = {
    ...state.app,
    repository: {
      ...current,
      path: status.path,
      name: status.name || current.name,
      branch: status.branch,
      head: status.head,
      upstream: status.upstream || "",
      ahead: Number(status.ahead) || 0,
      behind: Number(status.behind) || 0,
      operation: status.operation || "",
      fingerprint: status.fingerprint || current.fingerprint,
      files: status.files || [],
      stagedCount: Number(status.stagedCount) || 0,
      unstagedCount: Number(status.unstagedCount) || 0,
      untrackedCount: Number(status.untrackedCount) || 0,
      conflictCount: Number(status.conflictCount) || 0,
      hasChanges: !!status.hasChanges,
    },
  };
  if (headChanged || branchChanged) {
    setCommitAmend(false);
    state.history = [];
    state.historySkip = 0;
    state.selectedCommit = null;
    state.selectedCommits = [];
    state.historyAnchor = null;
    state.selectedRange = null;
    state.selectedCommitFile = null;
  }
  renderApp(preserveSelection, false);
  if (state.tab === "changes" && !state.branchStashListOpen && state.selectedFile && preserveSelection)
    await loadDiff(state.selectedFile, true, false);
  return true;
}

async function refresh({ quiet = false, preserveSelection = true } = {}) {
  if (!quiet) setBusy(true, "Refreshing repository…");
  try {
    const previous = state.app?.repository;
    const next = await api("/api/state", { loading: !quiet || !state.app });
    const repository = next?.repository;
    const pathChanged = previous?.path !== repository?.path;
    const branchChanged = previous?.branch !== repository?.branch;
    const headChanged = previous?.head !== repository?.head;
    if ((pathChanged || branchChanged) && state.branchStashListOpen) setBranchStashListVisible(false);
    if (!state.app) state.diffContext = String(next?.preferences?.diffContext ?? 3);
    state.app = next;
    if (pathChanged) {
      state.selectedFile = null;
      clearWorkingTreeContent();
      state.fileFilter = "";
      state.fileScope = "all";
      $("#fileFilter").value = "";
      state.historyQuery = "";
      $("#historySearch").value = "";
    }
    if (pathChanged || branchChanged || headChanged) {
      setCommitAmend(false);
      cancelContentRequest();
      state.historyLoadSequence += 1;
      window.gitdeskMotion.finishContentChange($("#historyList"));
      state.history = [];
      state.historySkip = 0;
      state.selectedCommit = null;
      state.selectedCommits = [];
      state.historyAnchor = null;
      state.selectedRange = null;
      state.selectedCommitFile = null;
    }
    applyTheme();
    renderApp(preserveSelection);
  } catch (error) {
    toast("Unable to refresh", error.message, "error");
  } finally {
    if (!quiet) setBusy(false);
  }
}

function applyTheme() {
  document.body.dataset.theme = state.app?.preferences?.theme || "dark";
  const mode = state.app?.preferences?.diffMode || "unified";
  $("#unifiedMode")?.classList.toggle("active", mode === "unified");
  $("#splitMode")?.classList.toggle("active", mode === "split");
  const wraps = state.app?.preferences?.wrapDiff !== false;
  const wrapButton = $("#wrapDiffButton");
  wrapButton?.classList.toggle("active", wraps);
  wrapButton?.setAttribute("aria-pressed", String(wraps));
  if (wrapButton) {
    const label = wraps ? "Stop wrapping long diff lines" : "Wrap long diff lines";
    wrapButton.title = label;
    wrapButton.setAttribute("aria-label", label);
  }
  renderDiffContext();
}

function renderApp(preserveSelection = true, reloadDiff = true) {
  const app = state.app;
  const repo = app?.repository;
  $("#appVersion").textContent = `GitDesk ${app?.version || ""}`;
  renderWorkspace();
  $(".branch-selector").disabled = !repo;
  $("#syncButton").disabled = !repo || state.busy;
  updateAvatar();
  refreshMetadata();
  renderRecent(app?.recent || []);
  if (state.repositoryManagerOpen) renderRepositoryManager();
  $("#commitAmend").disabled = !repo?.head;
  if (!repo) {
    $("#repositoryName").textContent = "Choose a repository";
    $("#repositoryName").removeAttribute("title");
    $(".branch-selector").removeAttribute("title");
    $("#worktreeSelector").classList.add("hidden");
    $("#branchName").textContent = "—";
    $("#windowTitle").textContent = "No repository selected";
    $("#openRemoteButton").classList.add("hidden");
    $("#updateDefaultButton").classList.add("hidden");
    $("#statusRepository").classList.add("hidden");
    return;
  }
  $("#repositoryName").textContent = repo.name;
  $("#repositoryName").title = repo.path;
  const branchLabel =
    repo.branch === "(detached)"
      ? `Detached at ${shortOID(repo.head)}`
      : repo.branch;
  $("#branchName").textContent = branchLabel;
  $(".branch-selector").title = branchLabel;
  $("#commitBranch").textContent = repo.branch || "HEAD";
  $("#windowTitle").textContent = `${repo.name} — ${repo.branch}`;
  $("#openRemoteButton").classList.toggle("hidden", !repo.remoteWebUrl);
  $("#openRemoteLabel").textContent = `View on ${hostLabel(repo.provider)}`;
  const canUpdateDefault =
    !!repo.defaultBranch &&
    repo.branch !== "(detached)" &&
    repo.branch !== repo.defaultBranch;
  $("#updateDefaultButton").classList.toggle("hidden", !canUpdateDefault);
  $("#updateDefaultLabel").textContent = repo.defaultBranch
    ? `Update from ${repo.defaultBranch}`
    : "Update from default";
  const worktrees = repo.worktrees || [];
  $("#worktreeSelector").classList.toggle("hidden", worktrees.length < 2);
  const currentTree = worktrees.find((w) => w.path === repo.path);
  $("#worktreeName").textContent = currentTree?.branch || basename(repo.path);
  $("#changeCount").textContent = repo.files.length;
  $("#stashChangesButton").disabled = !repo.hasChanges;
  $("#syncSummary").classList.toggle("hidden", !repo.ahead && !repo.behind);
  $("#aheadCount").textContent = repo.ahead ? `↑ ${repo.ahead}` : "";
  $("#behindCount").textContent = repo.behind ? `↓ ${repo.behind}` : "";
  $("#undoCommitButton").classList.toggle("hidden", !repo.canUndoCommit);
  $("#historyBranchLabel").textContent = branchLabel;
  $("#historyBranchLabel").title = branchLabel;
  $("#statusRepository").classList.remove("hidden");
  $("#statusBranch").textContent = repo.branch || "HEAD";
  const statusBits = [];
  if (repo.stagedCount) statusBits.push(`${repo.stagedCount} staged`);
  if (repo.unstagedCount) statusBits.push(`${repo.unstagedCount} working`);
  if (repo.conflictCount) statusBits.push(`${repo.conflictCount} conflict${repo.conflictCount === 1 ? "" : "s"}`);
  if (!statusBits.length) statusBits.push("Clean");
  $("#statusCounts").textContent = statusBits.join(" · ");
  updateSyncButton(repo);
  renderFiles(repo.files, preserveSelection);
  renderOperation(repo.operation, repo.conflictCount || 0);
  renderBranchStashBanner(repo);
  if (state.tab === "history" && !state.history.length) loadHistory(true);
  if (reloadDiff && state.tab === "changes" && !state.branchStashListOpen && state.selectedFile && preserveSelection)
    loadDiff(state.selectedFile, true, false);
}

function syncActionForRepository(repo) {
  if (!repo?.remotes?.length) return "publish-repository";
  if (!repo.upstream || repo.upstreamGone) return "publish-branch";
  if (repo.ahead > 0 && repo.behind > 0) return "diverged";
  if (repo.behind > 0) return "pull";
  if (repo.ahead > 0) return "push";
  return "fetch";
}

function updateSyncButton(repo) {
  let label = "Fetch origin";
  let meta = "Check for remote commits";
  const action = syncActionForRepository(repo);
  if (action === "publish-repository") {
    label = "Publish repository";
  } else if (action === "publish-branch") {
    label = "Publish branch";
    meta = repo.upstreamGone
      ? `Recreate ${repo.upstream}`
      : `Create ${repo.branch} on ${repo.remotes[0]?.name || "remote"}`;
  } else if (action === "diverged") {
    label = "Resolve divergence";
    meta = `Local ↑${repo.ahead} · Remote ↓${repo.behind}`;
  } else if (action === "pull") {
    label = `Pull ${repo.behind} commit${repo.behind === 1 ? "" : "s"}`;
    meta = `Update from ${repo.upstream}`;
  } else if (action === "push") {
    label = `Push ${repo.ahead} commit${repo.ahead === 1 ? "" : "s"}`;
    meta = `Send commits to ${repo.upstream}`;
  } else if (repo.upstream) {
    meta = `Up to date with ${repo.upstream}`;
  }
  $("#syncLabel").textContent = label;
  $("#syncMeta").textContent = meta;
  $("#syncButton").title = `${label} — ${meta}`;
}

function workspaceRepository() {
  return state.repositoryManagerOpen ? null : state.app?.repository;
}

function renderWorkspace() {
  const hasRepository = !!state.app?.repository;
  const showManager = state.repositoryManagerOpen;
  $("#app").classList.toggle("managing",showManager);
  for (const control of $$("#repositoryBar > :not(.repository-selector), #openRemoteButton, .status-bar > [data-command]")) {
    control.inert = showManager;
  }
  window.gitdeskMotion.setVisible($("#welcome"), !showManager && !hasRepository);
  window.gitdeskMotion.setVisible($("#mainView"), !showManager && hasRepository);
  window.gitdeskMotion.setVisible($("#repositoryManager"), showManager);
}

function setRepositoryManagerVisible(visible) {
  if (state.repositoryManagerOpen === visible) return;
  state.repositoryManagerOpen = visible;
  if (!visible) {
    state.settingsOpen = false;
    $("#settingsPage").replaceChildren();
  }
  renderWorkspace();
  if (visible) {
    closeDrawer();
    $("#repositoryManagerFilter").value = "";
    renderRepositoryManager();
    $("#repositoryManagerTitle").focus();
  }
}

let repoDetails = {};
let metadataKey;
function profileLabel(path) {
  const account = state.app.Accounts?.find(p => p.ID === state.app.Assignments?.[path]);
  if (account) return account.Name;
  return systemLabel(repoDetails[path]?.host);
}
function accountBadge(path) {
  return `<span class="profile-tag" data-profile-path="${html(path)}">${html(profileLabel(path))}</span>`;
}
function updateAvatar() {
  const path=state.app.repository?.path;
  const label=path ? profileLabel(path) : "Accounts";
  const avatar=$("#accountAvatar");
  avatar.textContent=path ? label.replace("System · ","").slice(0,2).toUpperCase() : "+";
  avatar.title="Accounts · "+label;
}
async function refreshMetadata(force=false) {
  const repo=state.app.repository;
  const key=JSON.stringify([state.repositoryManagerOpen,state.app.recent,repo?.branch,repo?.remoteUrl]);
  if (!force && key===metadataKey) return;
  metadataKey=key;
  try {
    const details=await api("/api/accounts/hosts"+(state.repositoryManagerOpen?"?status=1":""),{loading:false});
    if(metadataKey!==key)return;
    repoDetails=details;
    for(const tag of $$("[data-profile-path]"))tag.textContent=profileLabel(tag.dataset.profilePath);
    updateAvatar();
    if(state.repositoryManagerOpen)renderRepositoryManager();
  } catch { metadataKey=null; }
}

function renderRepositoryManager() {
  const accounts=!!state.accountsOpen;
  const settings=!!state.settingsOpen;
  $("#repositoryManager").classList.toggle("settings-page",settings);
  if(!settings)$("#settingsPage").replaceChildren();
  $("#repositoryManager").classList.toggle("accounts-page",accounts);
  $("#repositoryManagerTitle").textContent=settings?"Settings":accounts?"Accounts":"Manage repositories";
  for(const button of $$(".manager-nav [data-command]"))button.classList.toggle("active",button.dataset.command===(settings?"settings":accounts?"accounts":"manage-repositories"));
  $("#repositoryManagerBackLabel").textContent=state.app.repository?"Back to workspace":"Back to welcome";
  if(settings)return;
  if(accounts)return renderAccounts();
  const recent = state.app?.recent || [];
  const current = state.app?.repository?.path;
  const query = $("#repositoryManagerFilter").value.trim().toLowerCase();
  const filter=$("#accountFilter");
  const selected=filter.value;
  const labels=[...new Set(recent.map(profileLabel))];
  filter.innerHTML='<option value="">All accounts</option>'+labels.map(label=>`<option>${html(label)}</option>`).join("");
  if(labels.includes(selected))filter.value=selected;
  filter.onchange=renderRepositoryManager;
  const scope=$("#repoScope"), order=$("#repoOrder");
  scope.onchange=order.onchange=renderRepositoryManager;
  const paths=recent.filter(path=>(!scope.value || (scope.value==="favorite" ? repoDetails[path]?.favorite==="true" : repoDetails[path]?.host==="")) &&
    (!filter.value||profileLabel(path)===filter.value)&&
    [path,profileLabel(path),repoDetails[path]?.branch].join(" ").toLowerCase().includes(query));
  if(order.value==="name")paths.sort((a,b)=>basename(a).localeCompare(basename(b)));
  if(order.value==="status")paths.sort((a,b)=>(repoDetails[a]?.status||"").localeCompare(repoDetails[b]?.status||""));
  $("#repositoryManagerBackLabel").textContent =
    current ? "Back to workspace" : "Back to welcome";
  $("#repositoryManagerList").innerHTML = paths.map((path) => {
    const name = html(basename(path));
    const escapedPath = html(path);
    const openLabel = path === current ? "Go to workspace" : "Open";
    const info=repoDetails[path]||{};
    return `<li class="tool-card repository-manager-row">
      <button class="star" aria-label="Favorite ${name}" aria-pressed="${info.favorite==='true'}" data-star="${escapedPath}">${info.favorite==="true"?"★":"☆"}</button>
      <div class="tool-card-main"><strong>${name} ${path === current ? ' <span class="repository-manager-current">Current</span>' : ""}</strong><small title="${escapedPath}">${escapedPath}</small></div>
      <button class="repo-profile" data-change-profile="${escapedPath}" title="Change account">${accountBadge(path)}</button>
      <span class="repo-branch">${html(info.branch||"—")}</span>
      <div class="repo-health">${html(info.status||"Checking…")}<small>${Number(info.opened)?relativeDate(new Date(info.opened*1000).toISOString()):""}</small></div>
      <div class="tool-card-actions">
        <button type="button" class="secondary-button" ${info.status==="Missing"?"disabled":""} data-open-path="${escapedPath}" aria-label="${openLabel} (${name})">${openLabel}</button>
<details class="repo-more"><summary aria-label="Repository actions">•••</summary><button type="button" class="secondary-button" data-remove-path="${escapedPath}" aria-label="Remove ${name} from list">Remove from list</button></details>
      </div>
    </li>`;
  }).join("");
  for(const button of $$("[data-star]"))button.onclick=async()=>{
    try{await api("/api/accounts",{method:"POST",body:{Action:"favorite",Path:button.dataset.star}});await refreshMetadata(true);}
    catch(e){toast("Cannot update favorites",e.message,"error");}
  };
  for(const button of $$("[data-change-profile]"))button.onclick=()=>{
    const path=button.dataset.changeProfile;
    showModal({title:"Change account",eyebrow:basename(path),submit:"Apply account",
      body:`<form class="form-grid"><select class="settings-select" name="profile" aria-label="Account"><option value="">${html(systemLabel(repoDetails[path]?.host))}</option>${profileOptions(state.app.Assignments?.[path])}</select><small>Remote addresses and commit author details stay unchanged.</small></form>`,
      onSubmit:async v=>{try{await accountAction({Action:"assign",Path:path,Profile:{ID:v.profile}});}catch(e){toast("Cannot assign account",e.message,"error");return false;}}
    });
  };
  $("#repositoryManagerEmpty").textContent = paths.length ? "" :
    recent.length ? "No repositories match your search." : "Open, clone, or create a repository to add it here.";
}

function renderRecent(items) {
  $("#recentBlock").classList.toggle("hidden", !items.length);
  $("#recentList").innerHTML = items
    .map(
      (path) =>
        `<div class="recent-item" data-open-path="${html(path)}">${icon("repository", "selector-icon")}<button class="recent-item-text" data-open-path="${html(path)}"><strong>${html(basename(path))} ${accountBadge(path)}</strong><small>${html(path)}</small></button><button class="recent-remove icon-button" data-remove-path="${html(path)}" title="Remove from list" aria-label="Remove ${html(basename(path))} from recent repositories">${icon("x")}</button></div>`,
    )
    .join("");
}

function renderOperation(operation, conflicts = 0) {
  $("#operationBanner").classList.toggle("hidden", !operation);
  $("#operationName").textContent = operation || "";
  const continueButton = $('[data-command="operation-continue"]');
  if (continueButton) continueButton.classList.toggle("hidden", operation === "bisect");
  $("#operationMeta").textContent = conflicts
    ? `· ${conflicts} unresolved file${conflicts === 1 ? "" : "s"}`
    : operation === "bisect"
      ? "· mark the current commit good or bad in the terminal"
    : operation
      ? "· ready to continue"
      : "";
}

function renderBranchStashBanner(repo) {
  const stashes = repo.branch === "(detached)" ? [] :
    (repo.stashes || []).filter((stash) => stash.branch === repo.branch);
  $("#branchStashBanner").classList.toggle("hidden", !stashes.length);
  $("#branchStashTitle").textContent =
    `This branch has ${stashes.length} ${stashes.length === 1 ? "stash" : "stashes"}`;
  if (state.branchStashListOpen) renderBranchStashList(repo, stashes);
}

const stashNavigationMotion = { opacity: 0.78, duration: 320, timing: "ease-in-out" };

function setBranchStashListVisible(visible, keepContent = false) {
  state.branchStashListOpen = visible;
  $("#branchStashPanel").classList.toggle("hidden", !visible);
  $(".sidebar").classList.toggle("show-branch-stashes", visible);
  state.selectedBranchStash = null;
  state.selectedBranchStashFile = null;
  delete $("#branchStashList").dataset.stashes;
  if (!keepContent) clearWorkingTreeContent();
  if (visible) {
    renderBranchStashBanner(state.app.repository);
    $("#backFromBranchStashes").focus({ preventScroll: true });
    window.gitdeskMotion.enter($("#branchStashList"), stashNavigationMotion);
  }
}

function renderBranchStashList(repo, stashes) {
  const list = $("#branchStashList");
  const key = JSON.stringify([repo.path, repo.branch, stashes.map(({ ref, oid }) => [ref, oid])]);
  if (list.dataset.stashes === key) return;
  list.dataset.stashes = key;

  const selected = state.selectedBranchStash;
  if (selected && !stashes.some(({ ref, oid }) => ref === selected.ref && oid === selected.oid)) {
    state.selectedBranchStash = null;
    state.selectedBranchStashFile = null;
    clearWorkingTreeContent();
  }
  list.innerHTML = stashes.length ? stashes.map((stash) =>
    `<button type="button" class="tool-card branch-stash-card" data-${stash.auto ? "view-branch" : "view-manual"}-stash
      data-ref="${html(stash.ref)}" data-stash-oid="${html(stash.oid)}" aria-pressed="${stash.ref === state.selectedBranchStash?.ref}">
      ${icon("archive", "selector-icon")}
      <span class="tool-card-main">
        <strong>${html(stash.auto ? stash.ref : stash.subject)}</strong>
        <small>${html(new Date(stash.date).toLocaleString())}<span data-stash-count></span></small>
      </span>
      ${icon("chevron-right")}
    </button>`,
  ).join("") : '<div class="tool-empty">This branch has no saved changes.</div>';

  if (stashes.length) {
    api("/api/action", {
      method: "POST", body: { name: "branch-stash-counts" }, loading: false,
    }).then(({ output }) => {
      if (!state.branchStashListOpen || list.dataset.stashes !== key) return;
      const counts = JSON.parse(output);
      $$(".branch-stash-card", list).forEach((card) => {
        const count = counts[card.dataset.stashOid];
        if (Number.isInteger(count)) {
          $("[data-stash-count]", card).textContent = ` · ${count} ${count === 1 ? "file" : "files"}`;
        }
      });
    }).catch(() => {
      // A file count is optional. Opening the stash still shows its files.
    });
  }
}

function parseStashFiles(output = "") {
  const fields = output.split("\0");
  const files = [];
  for (let index = 0; index < fields.length; ) {
    const status = fields[index++];
    if (!status || index >= fields.length) continue;
    const code = status[0];
    if ((code === "R" || code === "C") && index + 1 < fields.length) {
      const oldPath = fields[index++];
      const path = fields[index++];
      files.push({ path, oldPath, kind: code === "R" ? "renamed" : "copied" });
      continue;
    }
    const path = fields[index++];
    const kind = ({ A: "added", D: "deleted", R: "renamed", C: "copied", T: "typechange" })[code] || "modified";
    files.push({ path, kind });
  }
  return files;
}

async function showBranchStashFile(ref, path) {
  if (!ref || !path) return;
  const target = $("#stashDiffView");
  const request = beginContentRequest(`Loading ${path}…`, target);
  try {
    const data = await readStashDiff(ref, path, state.selectedBranchStash);
    if (request !== state.diffLoadSequence || target !== $("#stashDiffView")) return;
    renderBranchStashFile(path, data, target);
    finishContentMotion(target, true);
  } catch (error) {
    if (request !== state.diffLoadSequence) return;
    renderBranchStashFile(path, { output: "", notice: error.message }, target);
    finishContentMotion(target, true);
    toast("Unable to show saved file", error.message, "error");
  } finally {
    finishContentRequest(request);
  }
}

function readStashDiff(ref, path, stash) {
  return api("/api/action", {
    method: "POST",
    body: {
      name: stash?.auto ? "branch-stash-file-preview" : "stash-file-preview",
      ref, path, options: { context: state.diffContext, stashOID: stash?.oid },
    },
  });
}

function renderBranchStashFile(path, data, target) {
  state.selectedBranchStashFile = path;
  $$('[data-branch-stash-file]', $("#commitDetail")).forEach((item) =>
    item.classList.toggle("selected", item.dataset.branchStashFile === path),
  );
  const stash = state.selectedBranchStash;
  $("#contentTitle").textContent = path;
  $("#contentSubtitle").textContent = stash
    ? `Saved on ${stash.branch} · ${relativeDate(stash.date)}`
    : "Saved branch changes";
  renderInspectedDiff(target, data.output, data.notice, [stash?.ref, path]);
}

async function showBranchStashPreview(ref) {
  if (!ref) return false;
  const repo = state.app?.repository;
  const stash = (repo?.stashes || []).find((item) => item.ref === ref);
  if (!stash) return false;
  const request = beginContentRequest("Loading saved changes…", visibleDiff()?.node || visibleContent());
  try {
    const data = await api("/api/action", {
      method: "POST",
      body: { name: stash.auto ? "branch-stash-files" : "stash-files", ref, options: { stashOID: stash.oid } },
    });
    if (request !== state.diffLoadSequence ||
        repo.path !== state.app?.repository?.path ||
        !state.app.repository.stashes.some((item) => item.ref === ref && item.oid === stash.oid)) return false;
    const files = parseStashFiles(data.output || "");
    const firstPath = files[0]?.path;
    const previousDiff = visibleDiff();
    state.selectedBranchStash = {
      ref,
      oid: stash.oid,
      branch: stash?.branch || repo?.branch || "branch",
      date: stash?.date || "",
      subject: stash?.subject || "",
      auto: !!stash?.auto,
      files,
    };
    state.selectedBranchStashFile = null;
    $$(".branch-stash-card").forEach((card) =>
      card.setAttribute("aria-pressed", String(card.dataset.ref === ref)),
    );
    closeDrawer();
    closeModal();
    $("#emptyContent").classList.add("hidden");
    $("#diffView").classList.add("hidden");
    $("#commitDetail").classList.remove("hidden");
    $("#conflictToolbar").classList.add("hidden");
    $("#openFileButton").classList.add("hidden");
    $("#revealFileButton").classList.add("hidden");
    $("#partialStageButton").classList.add("hidden");
    $("#lineStageBar")?.classList.add("hidden");
    $("#stageModeButton").classList.add("hidden");
    $("#toggleCommitPaneButton").classList.add("hidden");
    $("#contentTitle").textContent = "Saved changes";
    $("#contentSubtitle").textContent = `${state.selectedBranchStash.branch} · ${files.length} changed ${files.length === 1 ? "file" : "files"}`;
    $("#contentKind").className = "status-dot modified";
    replaceCommitInspector(`<div class="commit-inspector stash-inspector">
      <aside class="commit-file-pane">
        <div class="commit-summary stash-summary">
          <div class="commit-summary-kicker"><span>Saved changes</span><code>${html(ref)}</code></div>
          <h3 class="commit-summary-title">${html(state.selectedBranchStash.auto ? state.selectedBranchStash.branch : (state.selectedBranchStash.subject || "Manual stash"))}</h3>
          <p class="commit-body">Saved ${html(relativeDate(state.selectedBranchStash.date))}. Review every file here before restoring or discarding.</p>
          <div class="commit-action-row stash-action-row">
            ${state.selectedBranchStash.auto
              ? `<button class="primary-button" data-branch-stash-action="restore" data-ref="${html(ref)}">Restore changes</button><button class="danger-button" data-branch-stash-action="discard" data-ref="${html(ref)}">Discard stash</button>`
              : `<button class="primary-button" data-manual-stash-action="restore" data-ref="${html(ref)}">Restore changes</button><button class="danger-button" data-manual-stash-action="discard" data-ref="${html(ref)}">Discard stash</button>`}
          </div>
        </div>
        <div class="commit-file-heading"><span>${files.length} changed ${files.length === 1 ? "file" : "files"}</span><code>stash</code></div>
        <div class="commit-files">${files
          .map((file) => `<button class="commit-file" data-branch-stash-file="${html(file.path)}" data-ref="${html(ref)}" title="${html(file.path)}">
              <span class="badge ${html(file.kind)}">${html(statusCode(file.kind))}</span>
              <span class="commit-file-copy"><strong>${html(basename(file.path))}</strong><small>${html(fileLocation(file))}</small></span>
            </button>`)
          .join("")}</div>
      </aside>
      <div class="pane-resizer commit-resizer" data-resizer="commit" role="separator" aria-label="Resize saved changes details" aria-orientation="vertical" tabindex="0"></div>
      <section class="commit-diff-pane"><div class="diff-view" id="stashDiffView"><div class="commit-empty">Select a changed file</div></div></section>
    </div>`, !!firstPath, previousDiff);
    if (firstPath) await showBranchStashFile(ref, firstPath);
    else $("#diffStats").innerHTML = "";
    return true;
  } catch (error) {
    if (request === state.diffLoadSequence) toast("Unable to preview saved changes", error.message, "error");
    return false;
  } finally {
    finishContentRequest(request);
  }
}

function showBranchSwitchChoice(target) {
  const repo = state.app?.repository;
  if (!repo) return;
  const layer = $("#modalLayer");
  const fresh = window.gitdeskMotion.retireOverlay(layer, 300);
  $("#modalEyebrow").textContent = "SWITCH BRANCH";
  $("#modalTitle").textContent = `Switch to ${target}?`;
  const hasPinnedChanges = repo.files.some(pinnedFilePath);
  $("#modalBody").innerHTML = `<p class="branch-switch-copy"><b>${html(repo.branch)}</b> has uncommitted changes.${hasPinnedChanges ? " Pinned files come with you when you choose Leave here." : ""}</p>`;
  $(".modal").style.width = "";
  $("#modalFooter").innerHTML = `<button class="secondary-button" data-command="close-modal">Cancel</button><button class="secondary-button" id="bringBranchChanges" title="Carry the current uncommitted changes to ${html(target)}">Bring changes</button><button class="primary-button" id="leaveBranchChanges" title="Save unpinned changes on ${html(repo.branch)} and switch branches">Leave here</button>`;
  window.gitdeskMotion.openOverlay(layer, { fresh });

  const run = async (mode, button) => {
    button.disabled = true;
    button.classList.add("busy");
    const ok = await perform(
      "branch-switch",
      { ref: target, mode },
      mode === "leave" ? "Branch switched" : "Changes brought to branch",
    );
    if (ok && button.isConnected) closeModal();
    else if (button.isConnected) {
      button.disabled = false;
      button.classList.remove("busy");
    }
  };
  $("#bringBranchChanges").onclick = (event) => run("bring", event.currentTarget);
  $("#leaveBranchChanges").onclick = (event) => run("leave", event.currentTarget);
}

function clearWorkingTreeContent() {
  cancelContentRequest();
  $("#emptyContent").classList.remove("hidden");
  $("#diffView").classList.add("hidden");
  $("#commitDetail").classList.add("hidden");
  $("#diffView").replaceChildren();
  $("#commitDetail").replaceChildren();
  $("#conflictToolbar").classList.add("hidden");
  $("#openFileButton").classList.add("hidden");
  $("#revealFileButton").classList.add("hidden");
  $("#partialStageButton").classList.add("hidden");
  $("#lineStageBar")?.classList.add("hidden");
  $("#stageModeButton").classList.add("hidden");
  $("#toggleCommitPaneButton").classList.add("hidden");
  $("#contentTitle").textContent = state.branchStashListOpen ? "Saved changes" : "Select a file";
  $("#emptyContent h2").textContent = state.branchStashListOpen ? "Select a stash to review" : "Select a file to review";
  $("#emptyContent p").classList.toggle("hidden", state.branchStashListOpen);
  $("#contentSubtitle").textContent = "";
  $("#contentKind").className = "status-dot modified";
  $("#diffStats").textContent = "";
  state.currentDiff = "";
  state.currentParsedDiff = null;
  state.workingReview = null;
  state.diffStagingWarning = "";
  state.selectedDiffLines = new Set();
  resetDiffSelectionDOM();
}

const fileRowMarkup = new WeakMap();
const fileListContexts = new WeakMap();

function updateFileRows(list, entries, files, emptyMarkup) {
  const context = {
    repository: state.app?.repository?.path || "",
    scope: state.fileScope,
    query: state.fileFilter,
  };
  const previous = fileListContexts.get(list);
  const changedRepository = previous?.repository !== context.repository;
  const changedScope = !!previous && previous.scope !== context.scope;
  const changedFilter = changedScope || previous?.query !== context.query;
  fileListContexts.set(list, context);
  if (changedRepository) {
    window.gitdeskMotion.cancel(list);
    for (const child of list.children) window.gitdeskMotion.cancel(child);
    list.replaceChildren();
  }
  const existing = new Map([...list.children].filter((node) => node.classList.contains("file-row")).map((row) => [row.dataset.rowKey, row]));
  const counts = new Map();
  const desired = entries.map(({ path, markup }) => {
    const occurrence = counts.get(path) || 0;
    counts.set(path, occurrence + 1);
    return { key: JSON.stringify([path, occurrence]), markup };
  });
  const keys = new Set(desired.map((entry) => entry.key));
  const knownPaths = new Set(files.map((file) => file.path));
  const viewport = list.getBoundingClientRect();
  const removed = [...existing].filter(([key]) => !keys.has(key)).map(([, row]) => ({ row, box: row.getBoundingClientRect() }));
  for (const { row, box } of removed) {
    if (!changedFilter && !knownPaths.has(row.dataset.file)) window.gitdeskMotion.removeRow(row, viewport, box);
    else row.remove();
  }
  for (const ghost of list.querySelectorAll(":scope > .file-row-ghost")) {
    if (keys.has(ghost.dataset.rowKey)) {
      window.gitdeskMotion.cancel(ghost);
      ghost.remove();
    }
  }
  const changed = desired.filter(({ key, markup }) => !existing.has(key) || fileRowMarkup.get(existing.get(key)) !== markup);
  const template = document.createElement("template");
  template.innerHTML = changed.map((entry) => entry.markup).join("");
  const fresh = new Map(changed.map((entry, index) => [entry.key, template.content.children[index]]));
  const added = [];
  let cursor = list.firstElementChild;
  for (const { key, markup } of desired) {
    let row = existing.get(key);
    const next = fresh.get(key);
    if (!row) {
      row = next;
      added.push(row);
    } else if (next) {
      row.className = next.className;
      row.dataset.stageState = next.dataset.stageState;
      if (row.innerHTML !== next.innerHTML) row.replaceChildren(...next.childNodes);
    }
    row.dataset.rowKey = key;
    fileRowMarkup.set(row, markup);
    while (cursor?.classList.contains("file-row-ghost")) cursor = cursor.nextElementSibling;
    if (cursor !== row) list.insertBefore(row, cursor);
    cursor = row.nextElementSibling;
  }
  const empty = list.querySelector(":scope > .tool-empty");
  if (desired.length) empty?.remove();
  else {
    const kind = files.length ? "filter" : "clean";
    if (empty?.dataset.emptyKind !== kind) {
      empty?.remove();
      template.innerHTML = emptyMarkup;
      const notice = template.content.firstElementChild;
      notice.dataset.emptyKind = kind;
      list.append(notice);
      if (!changedScope) window.gitdeskMotion.enter(notice);
    }
  }
  if (changedRepository && added.length) {
    window.gitdeskMotion.enter(list);
  } else if (added.length && !changedFilter) {
    window.gitdeskMotion.enter(added.length === 1 ? added[0] : list);
  }
}

const fileScopes = {
  all: { label: "All", next: "staged" },
  staged: { label: "Staged", next: "unstaged" },
  unstaged: { label: "Working", next: "kept" },
  kept: { label: "Kept", next: "all" },
  conflicted: { label: "Conflicted", next: "staged" },
};

let pendingFileScope;

function changeFileScope(scope, notify = false) {
  const list = $("#fileList");
  const { path, branch } = state.app.repository;
  const motion = window.gitdeskMotion;
  const pending = pendingFileScope;

  if (pending?.path === path && pending.branch === branch) {
    pending.scope = scope;
    pending.notify = notify;
    return;
  }

  const transition = { path, branch, scope, notify };
  const replace = () => {
    if (pendingFileScope !== transition) return;
    pendingFileScope = null;
    const repo = state.app?.repository;
    if (repo?.path !== path || repo.branch !== branch || state.fileScope === transition.scope) {
      motion.finishContentChange(list);
      return;
    }
    state.fileScope = transition.scope;
    renderFiles(repo.files, true);
    motion.finishContentChange(list, true);
    if (transition.notify) toast(`Showing ${fileScopes[state.fileScope].label.toLowerCase()} changes`);
  };

  pendingFileScope = transition;
  if (motion.reduced) {
    replace();
  } else {
    motion.beginContentChange(list);
    setTimeout(replace, 85);
  }
}

function renderFileScope() {
  const { label, next } = fileScopes[state.fileScope];
  const button = $("#cycleFileScope");
  button.dataset.scope = state.fileScope;
  button.setAttribute("aria-label",
    `Showing ${label.toLowerCase()} changes. Show ${fileScopes[next].label.toLowerCase()} changes`);

  const conflictButton = $("#overviewConflictChip");
  const conflictsOnly = state.fileScope === "conflicted";
  conflictButton.classList.toggle("active", conflictsOnly);
  conflictButton.setAttribute("aria-pressed", String(conflictsOnly));
}

async function toggleFilePin(path, button) {
  const file = state.app?.repository?.files.find((item) => item.path === path);
  if (!file) return;
  const pinned = pinnedFilePath(file);
  const restoreFocus = button === document.activeElement;
  const changed = await perform(pinned ? "unpin-file" : "pin-file", { path: pinned || path },
    pinned ? "File unpinned" : "File kept across branch switches");
  if (changed && restoreFocus) {
    const replacement = $$("[data-file-pin]").find((pin) => pin.dataset.filePin === path);
    (replacement || $("#cycleFileScope")).focus();
  }
}

function renderFiles(files, preserveSelection) {
  const clean = files.length === 0;
  $("#changesSearch").classList.toggle("hidden", clean);
  $("#changesToolbar").classList.toggle("hidden", clean);
  if (clean) setCommitAmend(false);
  const conflictCount = files.filter((file) => file.conflicted).length;
  $("#overviewConflicts").textContent = conflictCount;
  $("#changesOverview").classList.toggle("hidden", !conflictCount);
  if (!conflictCount && state.fileScope === "conflicted") state.fileScope = "all";
  renderFileScope();

  const query = state.fileFilter.trim().toLowerCase();
  const filtered = visibleChangedFiles(files);
  const list = $("#fileList");
  const previousScrollTop = list?.scrollTop || 0;
  const selectedPath = state.selectedFile?.path || "";
  const selectedMode = state.selectedFile?.staged;
  const selectedView = state.selectedFile?.view;
  const currentSelected = selectedPath
    ? files.find((file) => file.path === selectedPath)
    : null;
  const selectionRemoved = !!selectedPath && !currentSelected;

  if (!preserveSelection || selectionRemoved) {
    state.selectedFile = null;
  } else if (currentSelected) {
    // Keep the selected file tied to the latest porcelain status while
    // preserving whether the user is viewing its staged or working diff.
    state.selectedFile = {
      ...currentSelected,
      ...(typeof selectedMode === "boolean" ? { staged: selectedMode } : {}),
      ...(selectedView ? { view: selectedView } : {}),
    };
  }
  if ((selectionRemoved || !preserveSelection) && state.tab === "changes" && !state.branchStashListOpen) clearWorkingTreeContent();

  $("#fileSummary").textContent = query || state.fileScope !== "all"
    ? `${filtered.length} of ${files.length} changed ${files.length === 1 ? "file" : "files"}`
    : `${files.length} changed ${files.length === 1 ? "file" : "files"}`;
  $("#clearFileFilter").classList.toggle("hidden", !state.fileFilter);

  if (list) {
    const entries = filtered.map((file) => {
            const indexChanged = isIndexChanged(file);
            const workChanged = isWorktreeChanged(file);
            const stageState = fileStageState(file);
            const selected = state.selectedFile?.path === file.path ? "selected" : "";
            const code = statusCode(file.conflicted ? "conflicted" : file.kind);
            const pinned = !!pinnedFilePath(file);
            const pinLabel = pinned ? "Kept across branch switches. Click to unpin" : "Keep across branch switches";
            return { path: file.path, markup: `<div class="file-row ${selected} stage-${stageState} ${file.conflicted ? "conflicted" : ""}" data-file="${html(file.path)}" data-stage-state="${stageState}">
      ${stageToggleButton(file)}
      <button class="file-path" data-file="${html(file.path)}"><strong>${html(basename(file.path))}</strong><small>${html(fileLocation(file))}</small></button>
      <div class="status-badges"><button type="button" class="tiny-button icon-only file-pin" data-file-pin="${html(file.path)}" aria-pressed="${pinned}" aria-label="${pinLabel}" title="${pinLabel}">${icon("pin")}</button>${indexChanged ? `<span class="badge staged ${html(file.kind)}" title="Staged changes">${code}</span>` : ""}${workChanged ? `<span class="badge ${html(file.kind)}" title="Working tree changes">${code}</span>` : ""}<button class="tiny-button icon-only" data-file-menu="${html(file.path)}" aria-label="File actions" title="File actions">${icon("more-horizontal")}</button></div>
    </div>` };
          });
    updateFileRows(list, entries, files, !clean
        ? '<div class="tool-empty"><strong>No matching files</strong><p>Adjust the filter or change scope.</p></div>'
        : '<div class="tool-empty"><strong>Working tree is clean</strong><p>There are no local file changes.</p></div>');
    list.scrollTop = Math.min(previousScrollTop, Math.max(0, list.scrollHeight - list.clientHeight));
  }

  const staged = files.filter(isIndexChanged).length;
  if (!staged) setCommitEditorExpanded(false, false);
  window.gitdeskMotion.setVisible($("#commitPanel"), staged > 0, true);
  const partial = files.filter((file) => fileStageState(file) === "partial").length;
  $("#commitStageCount").textContent = staged
    ? `${staged} staged ${staged === 1 ? "file" : "files"}${partial ? ` · ${partial} partial` : ""}`
    : "Nothing staged";
  $("#commitStageCount").title = partial
    ? `${partial} ${partial === 1 ? "file has" : "files have"} both staged and working-tree changes`
    : "";

  const bulkFiles = filtered.filter((file) => !pinnedFilePath(file));
  const bulkState = bulkStageState(bulkFiles);
  const bulkTarget = bulkFiles.length === filtered.length ? "visible files" : "visible unpinned files";
  const bulkTitle = !bulkFiles.length
    ? "No visible files to stage"
    : bulkState === "full"
      ? `Unstage all ${bulkTarget}`
      : bulkState === "partial"
        ? `Stage all remaining changes in the ${bulkTarget}`
        : `Stage all ${bulkTarget}`;
  syncStageToggle($("#toggleAll"), bulkState, {
    disabled: !bulkFiles.length,
    title: bulkTitle,
  });
  $("#commitButton").disabled = staged === 0;
  $("#draftCommit").disabled = staged === 0;
}

async function loadDiff(file, quiet = false, renderFileList = true) {
  if (!file || !state.app?.repository) return;
  const current = state.app.repository.files.find((candidate) => candidate.path === file.path);
  if (!current) {
    if (state.selectedFile?.path === file.path) clearWorkingTreeContent();
    return;
  }
  const hasWorking = isWorktreeChanged(current);
  const hasStaged = isIndexChanged(current);
  let view = file.view || "all";
  if (current.conflicted) view = "working";
  if (view === "staged" && !hasStaged) view = "all";
  if (view === "working" && !hasWorking) view = "all";
  const selected = { ...current, view, staged: view === "staged" };
  const scrollTop = state.selectedFile?.path === selected.path ? $("#diffView").scrollTop : 0;
  state.selectedFile = selected;
  if (renderFileList) renderFiles(state.app.repository.files, true);
  const target = $("#diffView");
  const key = JSON.stringify([state.app.repository.path, selected.path, view, state.diffContext]);
  const switching = target.dataset.diffKey !== key || target.classList.contains("hidden");
  const requestID = beginContentRequest(quiet ? "" : `Loading ${file.path}…`, switching ? visibleContent() : null);
  try {
    const qs = new URLSearchParams({
      path: selected.path,
      staged: String(selected.staged),
      whitespace: String(!!state.app.preferences.hideWhitespace),
      review: String(view === "all" && !current.conflicted),
      context: state.diffContext,
    });
    const data = await api(`/api/diff?${qs}`);
    if (
      requestID !== state.diffLoadSequence ||
      state.tab !== "changes" ||
      state.selectedFile?.path !== selected.path ||
      state.selectedFile?.staged !== selected.staged
    )
      return;
    $("#emptyContent").classList.add("hidden");
    $("#commitDetail").classList.add("hidden");
    $("#toggleCommitPaneButton").classList.add("hidden");
    $("#diffView").classList.remove("hidden");
    $("#contentTitle").textContent = selected.path;
    $("#contentSubtitle").textContent = current.conflicted
      ? "Unresolved merge conflict"
      : view === "all"
        ? "All changes"
        : selected.staged
        ? "Staged changes"
        : "Working tree changes";
    $("#contentKind").className = `status-dot ${current.conflicted ? "conflicted" : current.kind}`;
    $("#openFileButton").classList.remove("hidden");
    $("#revealFileButton").classList.remove("hidden");
    $("#conflictToolbar").classList.toggle("hidden", !current.conflicted);
    $("#stageModeButton").classList.remove("hidden");
    const stageModeLabel = $("span", $("#stageModeButton"));
    const viewLabel = view === "all" ? "All changes" : selected.staged ? "Staged" : "Working tree";
    if (stageModeLabel) stageModeLabel.textContent = viewLabel;
    $("#stageModeButton").disabled = !(hasStaged && hasWorking);
    $("#stageModeButton").title = hasStaged && hasWorking
      ? `Showing ${viewLabel}. Click to cycle All changes, Staged, and Working tree.`
      : `Showing ${viewLabel}.`;
    $("#stageModeButton").setAttribute("aria-label", `Diff view: ${viewLabel}`);
    state.selectedDiffLines = new Set();
    state.diffSelectionReady = false;
    const review = view === "all" && !data.notice ? { ...prepareWorkingReview(data), path: selected.path } : null;
    state.diffStagingWarning = review?.warning || (diffRequiresFileStaging(data.diff)
      ? "This nested or type-changing diff uses file-level staging. Use the file checkbox." : "");
    const reusable = review && target.firstElementChild && state.workingReview?.path === selected.path
      && state.currentDiffTarget === "diffView" && state.currentDiff === review.text
      && state.currentParsedDiff?.lines.length === review.parsed.lines.length
      && state.currentParsedDiff.lines.every((line, index) => {
        const next = review.parsed.lines[index];
        return line.raw === next.raw && line.kind === next.kind && line.left === next.left
          && line.right === next.right && line.hunkIndex === next.hunkIndex && line.stageable === next.stageable;
      });
    state.workingReview = review;
    if (reusable) {
      state.currentParsedDiff = review.parsed;
      syncDiffSelectionUI();
    } else {
      renderDiff(review?.text ?? data.diff, target, data.notice);
      target.scrollTop = scrollTop;
    }
    target.dataset.diffKey = key;
    if (switching) finishContentMotion(target, !reusable);
  } catch (error) {
    if (requestID !== state.diffLoadSequence) return;
    $("#conflictToolbar").classList.add("hidden");
    if (switching) {
      $("#emptyContent").classList.add("hidden");
      $("#commitDetail").classList.add("hidden");
      target.classList.remove("hidden");
      $("#contentTitle").textContent = selected.path;
      $("#contentSubtitle").textContent = "Unable to load diff";
      state.workingReview = null;
      state.selectedDiffLines = new Set();
      state.diffSelectionReady = false;
      renderDiff("", target, error.message);
      target.dataset.diffKey = key;
      finishContentMotion(target, true);
    }
    toast("Unable to show diff", error.message, "error");
  } finally {
    finishContentRequest(requestID);
  }
}

let outgoingContent;

function visibleContent() {
  return $("#commitDetail:not(.hidden), #diffView:not(.hidden), #emptyContent:not(.hidden)");
}

function finishContentMotion(incoming, replaced = false) {
  const previous = outgoingContent;
  outgoingContent = null;
  if (previous && previous !== incoming) window.gitdeskMotion.finishContentChange(previous);
  window.gitdeskMotion.finishContentChange(incoming, replaced);
}

function beginContentRequest(message, outgoing = null) {
  const request = ++state.diffLoadSequence;
  if (outgoingContent !== outgoing) finishContentMotion();
  if (outgoing) {
    outgoingContent = outgoing;
    window.gitdeskMotion.beginContentChange(outgoing);
  }
  if (message) {
    state.contentRequestBusy = true;
    setBusy(true, message);
  }
  return request;
}

function finishContentRequest(request) {
  if (request !== state.diffLoadSequence) return;
  finishContentMotion();
  if (state.contentRequestBusy) {
    state.contentRequestBusy = false;
    setBusy(false);
  }
}

function cancelContentRequest() {
  finishContentRequest(state.diffLoadSequence);
  state.diffLoadSequence += 1;
}

function isTechnicalDiffMeta(raw) {
  return (
    raw.startsWith("diff --git ") ||
    raw.startsWith("index ") ||
    raw.startsWith("--- ") ||
    raw.startsWith("+++ ") ||
    raw.startsWith("new file mode ") ||
    raw.startsWith("deleted file mode ") ||
    raw.startsWith("old mode ") ||
    raw.startsWith("new mode ")
  );
}

function parseDiff(text) {
  let oldNo = 0;
  let newNo = 0;
  let additions = 0;
  let deletions = 0;
  let currentHunk = -1;
  const lines = [];
  const rawLines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
  for (const raw of rawLines) {
    if (raw.startsWith("diff ")) currentHunk = -1;
    const oldPos = oldNo;
    const newPos = newNo;
    let kind = "context";
    let left = "";
    let right = "";
    let visible = true;
    const hunk = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      kind = "hunk";
      currentHunk = lines.length;
    } else if (
      (currentHunk < 0 && (raw.startsWith("+++ ") || raw.startsWith("--- "))) ||
      raw.startsWith("diff ") ||
      raw.startsWith("index ") ||
      raw.startsWith("new file") ||
      raw.startsWith("deleted file") ||
      raw.startsWith("old mode") ||
      raw.startsWith("new mode") ||
      raw.startsWith("similarity ") ||
      raw.startsWith("rename ") ||
      raw.startsWith("Binary files")
    ) {
      kind = "meta";
      visible = !isTechnicalDiffMeta(raw);
    } else if (raw.startsWith("+")) {
      kind = "add";
      right = newNo++;
      additions += 1;
    } else if (raw.startsWith("-")) {
      kind = "del";
      left = oldNo++;
      deletions += 1;
    } else if (!raw.startsWith("\\")) {
      left = oldNo++;
      right = newNo++;
    }
    lines.push({
      raw,
      kind,
      left,
      right,
      oldPos,
      newPos,
      visible,
      index: lines.length,
      hunkIndex: kind === "hunk" ? lines.length : currentHunk,
    });
  }
  return { lines, additions, deletions };
}

function highlightCode(raw, ranges, kind, prefixLength = 0) {
  const paint = window.gitdeskInlineDiff.painter(raw, ranges, kind, html, prefixLength);
  const pattern =
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/.*$|\/\*.*?\*\/|\b(?:break|case|catch|class|const|continue|default|defer|do|else|enum|export|extends|false|finally|for|func|function|go|if|import|in|interface|let|map|new|null|package|private|public|range|return|select|static|struct|switch|this|throw|true|try|type|var|while)\b|\b\d+(?:\.\d+)?\b)/gm;
  let result = "";
  let offset = 0;
  for (const match of raw.matchAll(pattern)) {
    result += paint(offset, match.index);
    const tokenValue = match[0];
    const tokenClass =
      tokenValue.startsWith("//") || tokenValue.startsWith("/*")
        ? "syntax-comment"
        : /^["'`]/.test(tokenValue)
          ? "syntax-string"
          : /^\d/.test(tokenValue)
            ? "syntax-number"
            : "syntax-keyword";
    result += `<span class="${tokenClass}">${paint(match.index, match.index + tokenValue.length)}</span>`;
    offset = match.index + tokenValue.length;
  }
  return result + paint(offset, raw.length);
}

const isSelectableDiffLine = (line) =>
  !!line && line.stageable !== false && ["add", "del"].includes(line.kind);

function lineIsStaged(line) {
  return typeof line?.staged === "boolean" ? line.staged : !!state.selectedFile?.staged;
}

function diffSelectionAction(lines = []) {
  if (lines.length) return lines.every(lineIsStaged) ? "Unstage" : "Stage";
  return state.selectedFile?.staged ? "Unstage" : "Stage";
}

function selectableLinesForHunk(hunkIndex) {
  return state.currentParsedDiff?.lines.filter(
    (line) => line.hunkIndex === hunkIndex && isSelectableDiffLine(line),
  ) || [];
}

function hunkSelectionState(hunkIndex) {
  const indexes = selectableLinesForHunk(hunkIndex).map((line) => line.index);
  const selected = indexes.filter((index) => state.selectedDiffLines.has(index)).length;
  return {
    indexes,
    selected,
    all: indexes.length > 0 && selected === indexes.length,
    some: selected > 0 && selected < indexes.length,
  };
}

function lineSelectionButton(line) {
  if (!isSelectableDiffLine(line))
    return '<span class="line-select-spacer" aria-hidden="true"></span>';
  const selected = lineIsStaged(line);
  const action = selected ? "Unstage" : "Stage";
  return `<button type="button" class="line-select-button ${selected ? "selected" : ""}" data-diff-select="${line.index}" role="checkbox" aria-checked="${selected}" aria-pressed="${selected}" title="${action} this changed line" aria-label="${action} line ${line.left || line.right}"></button>`;
}

function hunkSelectionButton(hunkIndex) {
  const selection = hunkSelectionState(hunkIndex);
  if (!selection.indexes.length) return "";
  const action = diffSelectionAction(selectableLinesForHunk(hunkIndex));
  const label = `${action} hunk`;
  return `<button type="button" class="hunk-select-button ${selection.all ? "selected" : ""} ${selection.some ? "indeterminate" : ""}" data-diff-hunk="${hunkIndex}" title="${label}"><span>${label}</span></button>`;
}

function renderUnified(parsed, selectable) {
  const { ranges } = window.gitdeskInlineDiff.prepare(parsed.lines);
  return `<div class="diff-table ${selectable ? "diff-selectable" : ""}">${parsed.lines
    .filter((line) => line.visible !== false)
    .map((line) => {
      const selectableAttr =
        selectable && isSelectableDiffLine(line)
          ? `data-diff-line="${line.index}" title="Use the checkbox to select this line; drag line numbers to select a range"`
          : "";
      const hunkControl =
        selectable && line.kind === "hunk"
          ? hunkSelectionButton(line.index)
          : "";
      const selected = selectable && isSelectableDiffLine(line)
        && (lineIsStaged(line) || state.selectedDiffLines.has(line.index));
      return `<div class="diff-line ${line.kind}" ${selectableAttr}>${selectable ? `<span class="line-select-cell">${lineSelectionButton(line)}</span>` : ""}<span class="line-no">${line.left}</span><span class="line-no">${line.right}</span><span class="line-code ${selected ? "line-selected" : ""}"><span class="line-code-text">${highlightCode(line.raw, ranges.get(line), line.kind, 1)}</span>${hunkControl}</span></div>`;
    })
    .join("")}</div>`;
}

function splitCell(line, side, selectable, ranges) {
  if (!line)
    return `${selectable ? '<span class="split-select blank" aria-hidden="true"></span>' : ""}<span class="split-no blank"></span><span class="split-code blank"></span>`;
  const number = side === "left" ? line.left : line.right;
  const source = ["add", "del"].includes(line.kind)
    ? line.raw.slice(1)
    : line.raw.startsWith(" ")
      ? line.raw.slice(1)
      : line.raw;
  const selectableAttr =
    selectable && isSelectableDiffLine(line)
      ? `data-diff-line="${line.index}" title="Use the checkbox to select this line; drag line numbers to select a range"`
      : "";
  const selected = selectable && isSelectableDiffLine(line)
    && (lineIsStaged(line) || state.selectedDiffLines.has(line.index));
  return `${selectable ? `<span class="split-select ${line.kind}">${lineSelectionButton(line)}</span>` : ""}<span class="split-no ${line.kind}" ${selectableAttr}>${number}</span><span class="split-code ${line.kind} ${selected ? "line-selected" : ""}" ${selectableAttr}>${highlightCode(source, ranges, line.kind)}</span>`;
}

function renderSplit(parsed, selectable) {
  const { ranges, blocks } = window.gitdeskInlineDiff.prepare(parsed.lines);
  const rows = [];
  for (let index = 0; index < parsed.lines.length; ) {
    const line = parsed.lines[index];
    if (line.kind === "meta" || line.kind === "hunk") {
      if (line.visible !== false) {
        const hunkControl =
          selectable && line.kind === "hunk"
            ? hunkSelectionButton(line.index)
            : "";
        rows.push(
          `<div class="split-row"><div class="split-meta ${line.kind}"><span>${html(line.raw)}</span>${hunkControl}</div></div>`,
        );
      }
      index += 1;
      continue;
    }
    const block = blocks.get(line);
    if (block) {
      for (const [before, after] of block.rows) {
        rows.push(
          `<div class="split-row">${splitCell(before, "left", selectable, ranges.get(before))}${splitCell(after, "right", selectable, ranges.get(after))}</div>`,
        );
      }
      for (const marker of block.markers)
        rows.push(`<div class="split-row"><div class="split-meta meta">${html(marker.raw)}</div></div>`);
      index = block.next;
      continue;
    }
    if (line.kind === "del") {
      rows.push(`<div class="split-row">${splitCell(line, "left", selectable)}${splitCell(null, "right", selectable)}</div>`);
      index++;
      continue;
    }
    if (line.kind === "add") {
      rows.push(
        `<div class="split-row">${splitCell(null, "left", selectable)}${splitCell(line, "right", selectable)}</div>`,
      );
      index += 1;
      continue;
    }
    rows.push(
      `<div class="split-row">${splitCell(line, "left", selectable)}${splitCell(line, "right", selectable)}</div>`,
    );
    index += 1;
  }
  return `<div class="split-diff ${selectable ? "diff-selectable" : ""}"><div class="split-column-header"><span>Before</span><span>After</span></div>${rows.join("")}</div>`;
}

function updatePartialStageButton() {
  const button = $("#partialStageButton");
  const bar = $("#lineStageBar");
  const hint = $("#lineStageHint");
  const parsed = state.currentParsedDiff;
  const workingDiff = state.currentDiffTarget === "diffView";
  const hasSelectableLines = !!parsed && parsed.lines.some((line) => isSelectableDiffLine(line));
  const warning = workingDiff ? state.diffStagingWarning : "";
  const visible = workingDiff && (hasSelectableLines || warning);
  if (bar) bar.classList.toggle("hidden", !visible);
  // A line checkbox is the staging action now. Keep the old button in the DOM
  // for compatibility with older shortcuts/tests, but never expose it in UI.
  if (button) {
    button.disabled = true;
    button.classList.add("hidden");
  }
  if (hint) {
    hint.textContent = warning || (state.selectedFile?.view === "all"
      ? "Checkboxes stage or unstage a line. All changes stay visible."
      : state.selectedFile?.staged
      ? "Click a checked box to unstage a line."
      : "Click a box to stage a line. Drag line numbers to select.");
  }
}

function renderDiff(text, target = $("#diffView"), notice = "") {
  if (!target) return;
  state.currentDiff = text || "";
  state.currentDiffTarget = target.id || "diffView";
  target.dataset.diffNotice = notice;
  const selectable = state.currentDiffTarget === "diffView";
  target.classList.toggle(
    "wrap-lines",
    state.app?.preferences?.wrapDiff !== false,
  );
  target.classList.toggle("has-line-selection", selectable);
  if (!text) {
    state.currentParsedDiff = null;
    resetDiffSelectionDOM();
    target.innerHTML =
      notice ? `<div class="tool-empty"><strong>Diff preview unavailable</strong><p>${html(notice)}</p></div>` :
      '<div class="tool-empty"><strong>No textual diff</strong><p>The file may be binary, empty, or unchanged in this area.</p></div>';
    $("#diffStats").innerHTML = "";
    updatePartialStageButton();
    return;
  }
  const parsed = selectable && state.selectedFile?.view === "all" && state.workingReview?.path === state.selectedFile.path
    ? state.workingReview.parsed : parseDiff(text);
  if (selectable && state.diffStagingWarning)
    parsed.lines.forEach((line) => { line.stageable = false; });
  state.currentParsedDiff = parsed;
  state.diffSelectionReady = true;
  $("#diffStats").innerHTML =
    `<span class="diff-stat-add">+${parsed.additions}</span><span class="diff-stat-del">-${parsed.deletions}</span>`;
  const mode = state.app?.preferences?.diffMode === "split" ? "split" : "unified";
  target.dataset.layout = mode;
  target.innerHTML = mode === "split" ? renderSplit(parsed, selectable) : renderUnified(parsed, selectable);
  if (selectable) cacheDiffSelectionDOM(target);
  else resetDiffSelectionDOM();
  updatePartialStageButton();
}

function renderInspectedDiff(target, text, notice, identity) {
  const key = JSON.stringify(identity);
  if (target.dataset.diffKey !== key) {
    target.scrollTop = 0;
    target.scrollLeft = 0;
  }
  renderDiff(text, target, notice);
  target.dataset.diffKey = key;
}

function mapDiffNumbers(parsed, numbers, reverse = false) {
  const explicit = new Map();
  const hunks = [];
  for (const line of parsed.lines) {
    if (line.kind === "hunk") {
      const match = line.raw.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (!match) continue;
      const oldStart = Number(match[1]), oldCount = Number(match[2] ?? 1);
      const newStart = Number(match[3]), newCount = Number(match[4] ?? 1);
      const start = reverse ? newStart : oldStart;
      const count = reverse ? newCount : oldCount;
      const otherStart = reverse ? oldStart : newStart;
      const otherCount = reverse ? oldCount : newCount;
      hunks.push({ start, count, end: start + (count ? count - 1 : 0), otherEnd: otherStart + (otherCount ? otherCount - 1 : 0) });
    } else {
      const from = reverse ? line.right : line.left;
      const to = reverse ? line.left : line.right;
      if (Number.isInteger(from)) explicit.set(from, Number.isInteger(to) ? to : null);
    }
  }
  const mapped = new Map();
  let hunk = 0, offset = 0;
  for (const number of [...new Set(numbers)].sort((a, b) => a - b)) {
    while (hunk < hunks.length && hunks[hunk].end < number) {
      offset = hunks[hunk].otherEnd - hunks[hunk].end;
      hunk++;
    }
    mapped.set(number, explicit.has(number) ? explicit.get(number) : number + offset);
  }
  return mapped;
}

function diffRequiresFileStaging(text) {
  return (text.match(/^diff --git /gm) || []).length > 1 || /^Submodule /m.test(text);
}

// Git can place an inserted or deleted line anywhere in a consecutive run
// of identical lines. Match only within that run, never across an anchor.
function matchRepeatedReviewLines(combined, kind, unmatched, candidates, assign) {
  if (!unmatched.length) return true;
  if (combined.lines.some((line) => line.raw.startsWith("\\ No newline"))) return false;
  const side = kind === "add" ? "right" : "left";
  const runs = new Map();
  let previous;
  let run;
  for (const line of combined.lines) {
    if (!Number.isInteger(line[side])) continue;
    const text = line.raw.slice(1);
    if (!previous || line[side] !== previous[side] + 1 || text !== run.text || line.hunkIndex !== previous.hunkIndex) {
      run = { text, missing: [], candidates: [] };
    }
    runs.set(line[side], run);
    previous = line;
  }
  const missingRuns = new Set();
  for (const line of unmatched) {
    const group = runs.get(line[side]);
    if (!group) return false;
    group.missing.push(line);
    missingRuns.add(group);
  }
  for (const candidate of candidates) {
    const group = runs.get(candidate.number);
    if (missingRuns.has(group) && candidate.line.raw.slice(1) === group.text)
      group.candidates.push(candidate);
  }
  for (const group of missingRuns) {
    if (group.missing.length !== group.candidates.length) return false;
    group.candidates.sort((a, b) => a.number - b.number);
    if (group.candidates.some((candidate, i) => i && candidate.number === group.candidates[i - 1].number))
      return false;
    group.missing.forEach((line, i) => assign(line, group.candidates[i].source, group.candidates[i].line));
  }
  return true;
}

function prepareWorkingReview(data) {
  const parseSnapshot = (text) => text ? parseDiff(text) : { lines: [], additions: 0, deletions: 0 };
  const parsed = parseSnapshot(data.diff);
  const staged = parseSnapshot(data.stagedDiff);
  const working = parseSnapshot(data.workingDiff);
  const fileLevelOnly = [data.diff, data.stagedDiff, data.workingDiff].some(diffRequiresFileStaging);
  const separateSnapshots = () => {
    const lines = [];
    for (const [source, snapshot] of [["staged", staged], ["working", working]]) {
      if (!snapshot.lines.length) continue;
      const label = source === "staged" ? "Staged changes" : "Working changes";
      lines.push({ raw: label, kind: "meta", visible: true, left: "", right: "", index: lines.length });
      const offset = lines.length;
      for (const line of snapshot.lines) {
        lines.push({
          ...line,
          index: lines.length,
          hunkIndex: line.hunkIndex >= 0 ? line.hunkIndex + offset : -1,
          stageable: !fileLevelOnly && isSelectableDiffLine(line),
          staged: source === "staged",
          reviewSource: source,
          reviewIndex: line.index,
        });
      }
    }
    return {
      parsed: { lines, additions: staged.additions + working.additions, deletions: staged.deletions + working.deletions },
      text: data.diff || data.stagedDiff || data.workingDiff, staged, working, fingerprint: data.fingerprint,
      warning: fileLevelOnly ? "This nested or type-changing diff uses file-level staging. Use the file checkbox." : "",
    };
  };
  if (fileLevelOnly) return separateSnapshots();
  const changed = (diff, kind, key) => new Map(diff.lines.filter((line) => line.kind === kind).map((line) => [line[key], line]));
  const stagedAdded = changed(staged, "add", "right"), stagedDeleted = changed(staged, "del", "left");
  const workingAdded = changed(working, "add", "right"), workingDeleted = changed(working, "del", "left");
  const toIndex = mapDiffNumbers(staged, parsed.lines.filter((line) => line.kind === "del").map((line) => line.left));
  const fromWorking = mapDiffNumbers(working, parsed.lines.filter((line) => line.kind === "add").map((line) => line.right), true);
  const represented = { staged: new Set(), working: new Set() };
  const unmatched = { add: [], del: [] };
  const assign = (line, source, original) => {
    Object.assign(line, { staged: source === "staged", reviewSource: source, reviewIndex: original.index });
    represented[source].add(original.index);
  };
  const same = (a, b) => a && b && (a.raw === b.raw || data.whitespace && a.raw.replace(/\s/g, "") === b.raw.replace(/\s/g, ""));
  for (const line of parsed.lines) {
    if (!isSelectableDiffLine(line)) continue;
    let source, original;
    if (line.kind === "add") {
      if (same(line, workingAdded.get(line.right))) {
        source = "working"; original = workingAdded.get(line.right);
      } else {
        source = "staged"; original = stagedAdded.get(fromWorking.get(line.right));
      }
    } else if (same(line, stagedDeleted.get(line.left))) {
      source = "staged"; original = stagedDeleted.get(line.left);
    } else {
      source = "working"; original = workingDeleted.get(toIndex.get(line.left));
    }
    if (same(line, original) && !represented[source].has(original.index)) assign(line, source, original);
    else unmatched[line.kind].push(line);
  }

  if (unmatched.add.length || unmatched.del.length) {
    const candidates = (diff, source, positions) => [...diff].flatMap(([number, line]) =>
      represented[source].has(line.index) ? [] : [{ line, source, number: positions ? positions.get(number) : number }]);
    if (unmatched.add.length && !matchRepeatedReviewLines(parsed, "add", unmatched.add, [
      ...candidates(workingAdded, "working"),
      ...candidates(stagedAdded, "staged", mapDiffNumbers(working, [...stagedAdded.keys()])),
    ], assign)) return separateSnapshots();
    if (unmatched.del.length && !matchRepeatedReviewLines(parsed, "del", unmatched.del, [
      ...candidates(stagedDeleted, "staged"),
      ...candidates(workingDeleted, "working", mapDiffNumbers(staged, [...workingDeleted.keys()], true)),
    ], assign)) return separateSnapshots();
  }
  for (const [source, diff, label] of [
    ["staged", staged, "Staged changes not present in the working version"],
    ["working", working, "Working changes relative to the index"],
  ]) {
    const missing = diff.lines.filter((line) => isSelectableDiffLine(line) && !represented[source].has(line.index));
    if (!missing.length) {
      if (!data.diff && !diff.lines.some(isSelectableDiffLine) && (source === "staged" ? data.stagedDiff : data.workingDiff))
        parsed.lines.push({ raw: `${label} (binary or metadata changes)`, kind: "meta", visible: true, index: parsed.lines.length, left: "", right: "" });
      continue;
    }
    const hunkIndex = parsed.lines.length;
    parsed.lines.push({ raw: label, kind: "hunk", visible: true, index: hunkIndex, hunkIndex, left: "", right: "" });
    for (const line of missing)
      parsed.lines.push({ ...line, index: parsed.lines.length, hunkIndex, staged: source === "staged", reviewSource: source, reviewIndex: line.index });
  }
  parsed.additions = parsed.lines.filter((line) => line.kind === "add").length;
  parsed.deletions = parsed.lines.filter((line) => line.kind === "del").length;
  return { parsed, staged, working, text: data.diff || data.stagedDiff || data.workingDiff, fingerprint: data.fingerprint };
}

function reviewSelection(wholeHunks = false) {
  const selected = state.currentParsedDiff.lines.filter((line) => state.selectedDiffLines.has(line.index) && isSelectableDiffLine(line));
  const unstage = selected.length > 0 && selected.every(lineIsStaged);
  const source = unstage ? "staged" : "working";
  const parsed = state.workingReview[source];
  const indexes = new Set(selected.filter((line) => line.reviewSource === source).map((line) => line.reviewIndex));
  if (wholeHunks) {
    const hunks = new Set([...indexes].map((index) => parsed.lines[index].hunkIndex));
    for (const line of parsed.lines)
      if (hunks.has(line.hunkIndex) && isSelectableDiffLine(line)) indexes.add(line.index);
  }
  return { patch: patchForLines(parsed, indexes, unstage), unstage };
}

function patchForLines(parsed, selectedIndexes, unstage) {
  if (!parsed) return "";
  const firstHunk = parsed.lines.findIndex((line) => line.kind === "hunk");
  if (firstHunk < 0) return "";
  const header = parsed.lines
    .slice(0, firstHunk)
    .map((line) => line.raw)
    .join("\n");
  const hunks = [];
  for (let index = firstHunk; index < parsed.lines.length; index += 1) {
    if (parsed.lines[index].kind !== "hunk") continue;
    const body = [];
    let cursor = index + 1;
    while (cursor < parsed.lines.length && parsed.lines[cursor].kind !== "hunk")
      body.push(parsed.lines[cursor++]);
    if (
      !body.some(
        (line) =>
          selectedIndexes.has(line.index) && isSelectableDiffLine(line),
      )
    ) {
      index = cursor - 1;
      continue;
    }
    const transformed = [];
    let previousIncluded = false;
    for (const line of body) {
      const selected = selectedIndexes.has(line.index);
      if (line.kind === "add") {
        if (selected) {
          transformed.push(line.raw);
          previousIncluded = true;
        } else if (unstage) {
          transformed.push(` ${line.raw.slice(1)}`);
          previousIncluded = true;
        } else {
          previousIncluded = false;
        }
        continue;
      }
      if (line.kind === "del") {
        if (selected) {
          transformed.push(line.raw);
          previousIncluded = true;
        } else if (!unstage) {
          transformed.push(` ${line.raw.slice(1)}`);
          previousIncluded = true;
        } else {
          previousIncluded = false;
        }
        continue;
      }
      if (line.raw.startsWith("\\ No newline")) {
        if (previousIncluded) transformed.push(line.raw);
        continue;
      }
      transformed.push(line.raw);
      previousIncluded = true;
    }
    hunks.push(`${parsed.lines[index].raw}\n${transformed.join("\n")}`);
    index = cursor - 1;
  }
  const patchBody = hunks.join("\n");
  return header && patchBody ? `${header}\n${patchBody}\n` : "";
}

function selectedLinesPatch() {
  if (state.selectedFile?.view === "all" && state.workingReview) return reviewSelection().patch;
  return patchForLines(state.currentParsedDiff, state.selectedDiffLines, !!state.selectedFile?.staged);
}

function requestSelectionFrame(callback) {
  if (typeof window.requestAnimationFrame === "function")
    return window.requestAnimationFrame(callback);
  return window.setTimeout(callback, 0);
}

function cancelSelectionFrame(handle) {
  if (!handle) return;
  if (typeof window.cancelAnimationFrame === "function")
    window.cancelAnimationFrame(handle);
  else window.clearTimeout(handle);
}

function resetDiffSelectionDOM() {
  cancelSelectionFrame(state.diffSelectionFrame);
  state.diffSelectionFrame = 0;
  state.diffSelectionPendingLines.clear();
  state.diffSelectionPendingHunks.clear();
  state.diffSelectionDOM = null;
  state.diffDragLastIndex = null;
}

function pushDOMMap(map, key, node) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(node);
}

function cacheDiffSelectionDOM(target) {
  // A layout switch can replace the diff while a batched selection paint is
  // still queued. Cancel that old frame before indexing the new DOM.
  resetDiffSelectionDOM();
  const cache = {
    target,
    lineButtons: new Map(),
    lineNodes: new Map(),
    hunkButtons: new Map(),
  };
  for (const button of $$('[data-diff-select]', target))
    pushDOMMap(cache.lineButtons, Number(button.dataset.diffSelect), button);
  for (const node of $$('[data-diff-line]', target)) {
    const highlight = node.classList.contains("diff-line")
      ? node.lastElementChild
      : node.classList.contains("split-code") ? node : null;
    if (highlight) pushDOMMap(cache.lineNodes, Number(node.dataset.diffLine), highlight);
  }
  for (const button of $$('[data-diff-hunk]', target))
    cache.hunkButtons.set(Number(button.dataset.diffHunk), button);
  state.diffSelectionDOM = cache;
}

function updateLineSelectionDOM(index) {
  const cache = state.diffSelectionDOM;
  if (!cache) return;
  const staged = lineIsStaged(state.currentParsedDiff?.lines[index]);
  for (const button of cache.lineButtons.get(index) || []) {
    if (button.classList.contains("selected") === staged) continue;
    button.classList.toggle("selected", staged);
    button.setAttribute("aria-pressed", String(staged));
    button.setAttribute("aria-checked", String(staged));
    const action = staged ? "Unstage" : "Stage";
    const line = state.currentParsedDiff.lines[index];
    button.title = `${action} this changed line`;
    button.setAttribute("aria-label", `${action} line ${line.left || line.right}`);
  }
  for (const node of cache.lineNodes.get(index) || [])
    node.classList.toggle("line-selected", staged || state.selectedDiffLines.has(index));
}

function updateHunkSelectionDOM(hunkIndex) {
  const button = state.diffSelectionDOM?.hunkButtons.get(hunkIndex);
  if (!button) return;
  const selection = hunkSelectionState(hunkIndex);
  const action = diffSelectionAction(selectableLinesForHunk(hunkIndex));
  const label = `${action} hunk`;
  button.classList.toggle("selected", selection.all);
  button.classList.toggle("indeterminate", selection.some);
  button.title = label;
  const labelNode = $("span", button);
  if (labelNode) labelNode.textContent = label;
}

function flushDiffSelectionUI() {
  state.diffSelectionFrame = 0;
  const lines = [...state.diffSelectionPendingLines];
  const hunks = [...state.diffSelectionPendingHunks];
  state.diffSelectionPendingLines.clear();
  state.diffSelectionPendingHunks.clear();
  for (const index of lines) updateLineSelectionDOM(index);
  for (const hunkIndex of hunks) updateHunkSelectionDOM(hunkIndex);
  updatePartialStageButton();
}

function flushPendingDiffSelectionUI() {
  if (!state.diffSelectionFrame) return;
  cancelSelectionFrame(state.diffSelectionFrame);
  state.diffSelectionFrame = 0;
  flushDiffSelectionUI();
}

function queueDiffSelectionUI(index) {
  state.diffSelectionPendingLines.add(index);
  const hunkIndex = state.currentParsedDiff?.lines[index]?.hunkIndex;
  if (Number.isInteger(hunkIndex) && hunkIndex >= 0)
    state.diffSelectionPendingHunks.add(hunkIndex);
  if (!state.diffSelectionFrame)
    state.diffSelectionFrame = requestSelectionFrame(flushDiffSelectionUI);
}

function syncDiffSelectionUI() {
  cancelSelectionFrame(state.diffSelectionFrame);
  state.diffSelectionFrame = 0;
  state.diffSelectionPendingLines.clear();
  state.diffSelectionPendingHunks.clear();
  const cache = state.diffSelectionDOM;
  if (!cache) {
    updatePartialStageButton();
    return;
  }
  for (const index of cache.lineButtons.keys()) updateLineSelectionDOM(index);
  for (const hunkIndex of cache.hunkButtons.keys())
    updateHunkSelectionDOM(hunkIndex);
  updatePartialStageButton();
}

function setDiffLineSelection(index, selected, sync = true) {
  const line = state.currentParsedDiff?.lines[index];
  if (!isSelectableDiffLine(line)) return false;
  const alreadySelected = state.selectedDiffLines.has(index);
  if (alreadySelected === selected) return false;
  if (selected) state.selectedDiffLines.add(index);
  else state.selectedDiffLines.delete(index);
  if (sync) queueDiffSelectionUI(index);
  return true;
}

function setHunkSelection(hunkIndex) {
  const selection = hunkSelectionState(hunkIndex);
  const shouldSelect = !selection.all;
  for (const index of selection.indexes) {
    if (shouldSelect) state.selectedDiffLines.add(index);
    else state.selectedDiffLines.delete(index);
    state.diffSelectionPendingLines.add(index);
  }
  state.diffSelectionPendingHunks.add(hunkIndex);
  if (!state.diffSelectionFrame)
    state.diffSelectionFrame = requestSelectionFrame(flushDiffSelectionUI);
}

function selectAllDiffLines() {
  const parsed = state.currentParsedDiff;
  if (!parsed) return;
  for (const line of parsed.lines)
    if (isSelectableDiffLine(line)) state.selectedDiffLines.add(line.index);
  syncDiffSelectionUI();
}

function clearSelectedDiffLines() {
  state.selectedDiffLines.clear();
  syncDiffSelectionUI();
}

async function loadHistory(reset = false) {
  if (!state.app?.repository) return;
  const list = $("#historyList");
  const more = $("#historyMore");
  if (!reset && (more.disabled || more.classList.contains("hidden"))) return;
  const request = ++state.historyLoadSequence;
  const pageSize = 100;
  more.disabled = true;
  if (reset) {
    more.classList.add("hidden");
    window.gitdeskMotion.beginContentChange(list);
  }
  setBusy(true, "Loading history…");
  try {
    const qs = new URLSearchParams({
      limit: String(pageSize + 1),
      skip: String(reset ? 0 : state.historySkip),
      query: state.historyQuery,
    });
    const page = await api(`/api/history?${qs}`);
    if (request !== state.historyLoadSequence) return;
    const items = page.slice(0, pageSize);
    const previousLength = reset ? 0 : state.history.length;
    if (reset) state.history = [];
    state.history.push(...items);
    state.historySkip = state.history.length;
    renderHistory(previousLength);
    const hasOlderCommits = page.length > pageSize;
    more.classList.toggle("hidden", !hasOlderCommits);
    more.disabled = !hasOlderCommits;
    if (reset && !items.length && state.tab === "history" && outgoingContent?.id === "diffView") {
      clearWorkingTreeContent();
      $("#contentTitle").textContent = "No commits found";
    }
    if (
      reset &&
      state.tab === "history" &&
      items.length &&
      !state.history.some((commit) => commit.oid === state.selectedCommit)
    ) {
      const contentRequest = state.diffLoadSequence;
      // Give the list a frame before requesting the first commit.
      await new Promise((resolve) => requestAnimationFrame(resolve));
      if (request === state.historyLoadSequence && state.tab === "history"
        && contentRequest === state.diffLoadSequence
        && !state.history.some((commit) => commit.oid === state.selectedCommit))
        await showCommit(items[0].oid, { openingHistory: true });
    }
  } catch (error) {
    if (request !== state.historyLoadSequence) return;
    more.disabled = more.classList.contains("hidden");
    if (state.tab === "history" && outgoingContent?.id === "diffView") {
      clearWorkingTreeContent();
      $("#contentTitle").textContent = "Unable to load history";
    }
    toast("Unable to load history", error.message, "error");
  } finally {
    if (request === state.historyLoadSequence) {
      window.gitdeskMotion.finishContentChange(list);
      if (!state.contentRequestBusy) setBusy(false);
    }
  }
}

function renderHistory(previousLength) {
  const list = $("#historyList");
  if (!state.history.length) {
    list.innerHTML = '<div class="tool-empty">No commits found.</div>';
    window.gitdeskMotion.finishContentChange(list, true);
    return;
  }
  let day = previousLength ? historyDay(state.history[previousLength - 1].date) : "";
  const rows = [];
  for (const commit of state.history.slice(previousLength)) {
    const commitDay = historyDay(commit.date);
    if (commitDay !== day) {
      day = commitDay;
      rows.push(`<div class="history-day">${html(day)}</div>`);
    }
    const refs = refLabels(commit.refs);
    const selected = state.selectedCommits.includes(commit.oid);
    const active = state.selectedCommit === commit.oid;
    rows.push(`<button class="history-item ${selected ? "selected" : ""} ${active ? "active" : ""}" data-commit="${html(commit.oid)}">
      ${avatar(commit.author, "history-avatar")}
      <span class="history-copy">
        <span class="history-subject">${html(commit.subject)}</span>
        <span class="history-meta"><span class="history-author">${html(commit.author)}</span><span>·</span><span>${html(relativeDate(commit.date))}</span></span>
        ${
          refs.length
            ? `<span class="history-refs">${refs
                .slice(0, 2)
                .map((ref) => `<span class="history-ref">${html(ref)}</span>`)
                .join("")}</span>`
            : ""
        }
      </span>
      <span class="history-tail"><code class="history-sha">${html(shortOID(commit.oid))}</code>${commit.unpushed ? `<span class="unpushed-marker" title="This commit has not been pushed" aria-label="Unpushed commit">${icon("arrow-up")}</span>` : ""}</span>
    </button>`);
  }
  if (previousLength) {
    const lastRow = list.lastElementChild;
    list.insertAdjacentHTML("beforeend", rows.join(""));
    const bottom = list.getBoundingClientRect().bottom;
    for (let row = lastRow?.nextElementSibling; row && row.getBoundingClientRect().top < bottom; row = row.nextElementSibling) {
      window.gitdeskMotion.enter(row);
    }
  } else {
    list.innerHTML = rows.join("");
    window.gitdeskMotion.finishContentChange(list, true);
  }
}

function syncHistorySelection() {
  const selected = new Set(state.selectedCommits);
  $$("[data-commit]", $("#historyList")).forEach((row) => {
    row.classList.toggle("selected", selected.has(row.dataset.commit));
    row.classList.toggle("active", row.dataset.commit === state.selectedCommit);
  });
}

function applyCommitPaneState() {
  const inspector = $(".commit-inspector", $("#commitDetail"));
  const button = $("#toggleCommitPaneButton");
  if (!inspector) {
    button?.classList.add("hidden");
    return;
  }
  inspector.classList.toggle("commit-pane-collapsed", state.commitPaneCollapsed);
  button?.classList.remove("hidden");
  button?.classList.toggle("active", state.commitPaneCollapsed);
  button?.setAttribute("aria-pressed", String(state.commitPaneCollapsed));
  if (button) {
    const label = state.commitPaneCollapsed
      ? "Show commit details"
      : "Hide commit details";
    button.title = label;
    button.setAttribute("aria-label", label);
  }
}

function replaceCommitInspector(markup, hasFiles, previousDiff) {
  const detail = $("#commitDetail");
  const current = $(".commit-inspector", detail);
  if (hasFiles && previousDiff && current?.contains(previousDiff.node)) {
    const template = document.createElement("template");
    template.innerHTML = markup;
    const incoming = template.content.firstElementChild;
    const previousAside = $(".commit-file-pane", current);
    const nextAside = $(".commit-file-pane", incoming);
    previousAside.replaceWith(nextAside);
    current.className = incoming.className;
    previousDiff.node.id = $(".commit-diff-pane .diff-view", incoming).id;
    $(".commit-resizer", current).setAttribute("aria-label",
      $(".commit-resizer", incoming).getAttribute("aria-label"));
    applyCommitPaneState();
    window.gitdeskMotion.finishContentChange(nextAside, true);
    return;
  }

  const oldRows = document.createDocumentFragment();
  if (hasFiles && previousDiff) oldRows.append(...previousDiff.node.childNodes);
  detail.innerHTML = markup;
  const next = $(".commit-diff-pane .diff-view", detail);
  if (hasFiles) {
    next.replaceChildren(oldRows);
    if (previousDiff) {
      next.classList.toggle("wrap-lines", previousDiff.node.classList.contains("wrap-lines"));
      next.scrollTop = previousDiff.top;
      next.scrollLeft = previousDiff.left;
      window.gitdeskMotion.beginContentChange(next);
    }
  }
  applyCommitPaneState();
  finishContentMotion(detail, true);
}

function visibleDiff() {
  const pane = visibleContent();
  const node = pane?.id === "commitDetail" ? $(".commit-diff-pane .diff-view", pane)
    : pane?.id === "diffView" ? pane : null;
  return node ? { node, top: node.scrollTop, left: node.scrollLeft } : null;
}

async function showCommit(id, { preserveSelection = false, openingHistory = false } = {}) {
  const request = beginContentRequest("Loading commit…", visibleDiff()?.node || visibleContent());
  try {
    const data = await api(`/api/commit?id=${encodeURIComponent(id)}`);
    if (request !== state.diffLoadSequence || state.tab !== "history") return;
    const firstPath = data.files[0]?.path;
    const previousDiff = visibleDiff();
    state.selectedCommit = id;
    if (!preserveSelection) {
      state.selectedCommits = [id];
      state.historyAnchor = id;
      state.selectedRange = null;
    }
    state.selectedCommitFile = null;
    syncHistorySelection();
    const c = data.commit;
    $("#emptyContent").classList.add("hidden");
    $("#diffView").classList.add("hidden");
    $("#commitDetail").classList.remove("hidden");
    $("#conflictToolbar").classList.add("hidden");
    $("#openFileButton").classList.add("hidden");
    $("#revealFileButton").classList.add("hidden");
    $("#partialStageButton").classList.add("hidden");
  $("#lineStageBar")?.classList.add("hidden");
    $("#contentTitle").textContent = c.subject;
    $("#contentSubtitle").textContent =
      `${c.author} · ${relativeDate(c.date)} · ${shortOID(c.oid)} · ${data.files.length} changed ${data.files.length === 1 ? "file" : "files"}`;
    $("#contentKind").className = "status-dot added";
    $("#stageModeButton").classList.add("hidden");
    const refs = refLabels(c.refs);
    replaceCommitInspector(`<div class="commit-inspector">
      <aside class="commit-file-pane">
        <div class="commit-summary history-commit-summary" data-commit-oid="${html(c.oid)}">
          <div class="commit-summary-kicker"><span>Commit</span><code>${html(shortOID(c.oid))}</code></div>
          <h3 class="commit-summary-title"><button type="button" class="commit-message-trigger" data-expand-commit-message>${html(c.subject)}</button></h3>
          <div class="commit-summary-author">${avatar(c.author)}<div><strong>${html(c.author)}</strong><small>${html(c.email)} · ${html(new Date(c.date).toLocaleString())}</small></div></div>
          ${c.body ? `<p class="commit-body">${html(c.body)}</p>` : ""}
          ${refs.length ? `<div class="commit-refs">${refs.map((ref) => `<span class="history-ref" title="${html(ref)}">${html(ref)}</span>`).join("")}</div>` : ""}
          <div class="commit-action-row">
            <button data-history-action="copy-sha" data-ref="${html(c.oid)}">Copy SHA</button>
            <button data-history-action="revert-commit" data-ref="${html(c.oid)}">Revert</button>
            <button data-history-action="reset" data-ref="${html(c.oid)}">Reset…</button>
          </div>
        </div>
        <div class="commit-file-heading"><span>${data.files.length} changed ${data.files.length === 1 ? "file" : "files"}</span><code>${html(shortOID(c.oid))}</code></div>
        <div class="commit-files">${data.files
          .map(
            (
              f,
            ) => `<button class="commit-file" data-commit-file="${html(f.path)}" data-ref="${html(c.oid)}" title="${html(f.path)}">
              <span class="badge ${html(f.kind)}">${html(statusCode(f.kind))}</span>
              <span class="commit-file-copy"><strong>${html(basename(f.path))}</strong><small>${html(fileLocation(f))}</small></span>
            </button>`,
          )
          .join("")}</div>
      </aside>
      <div class="pane-resizer commit-resizer" data-resizer="commit" role="separator" aria-label="Resize commit details" aria-orientation="vertical" tabindex="0"></div>
      <section class="commit-diff-pane"><div class="diff-view" id="commitDiffView"><div class="commit-empty">Select a changed file</div></div></section>
    </div>`, !!firstPath, previousDiff);
    if (openingHistory && firstPath) {
      // Paint the inspector before the first patch can take over the frame.
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (request !== state.diffLoadSequence || state.tab !== "history") return;
    }
    if (firstPath) await showCommitFile(c.oid, firstPath, c);
    else $("#diffStats").innerHTML = "";
  } catch (error) {
    if (request !== state.diffLoadSequence) return;
    toast("Unable to show commit", error.message, "error");
  } finally {
    finishContentRequest(request);
  }
}

async function showCommitRange(commitIDs) {
  const commits = state.history.filter((commit) => commitIDs.includes(commit.oid));
  if (commits.length < 2) {
    if (commits[0]) await showCommit(commits[0].oid);
    return;
  }
  const newest = commits[0];
  const oldest = commits[commits.length - 1];
  const request = beginContentRequest(`Loading ${commits.length} commits…`, visibleDiff()?.node || visibleContent());
  try {
    const qs = new URLSearchParams({ from: oldest.oid, to: newest.oid });
    const data = await api(`/api/commit-range?${qs}`);
    if (request !== state.diffLoadSequence || state.tab !== "history") return;
    const firstPath = data.files[0]?.path;
    const previousDiff = visibleDiff();
    state.selectedRange = {
      from: oldest.oid,
      to: newest.oid,
      commits: commits.map((commit) => commit.oid),
    };
    state.selectedCommitFile = null;
    syncHistorySelection();
    $("#emptyContent").classList.add("hidden");
    $("#diffView").classList.add("hidden");
    $("#commitDetail").classList.remove("hidden");
    $("#conflictToolbar").classList.add("hidden");
    $("#openFileButton").classList.add("hidden");
    $("#revealFileButton").classList.add("hidden");
    $("#partialStageButton").classList.add("hidden");
  $("#lineStageBar")?.classList.add("hidden");
    $("#stageModeButton").classList.add("hidden");
    $("#contentTitle").textContent = `${commits.length} selected commits`;
    $("#contentSubtitle").textContent =
      `${oldest.subject} → ${newest.subject} · ${data.files.length} changed ${data.files.length === 1 ? "file" : "files"}`;
    $("#contentKind").className = "status-dot added";
    replaceCommitInspector(`<div class="commit-inspector range-inspector">
      <aside class="commit-file-pane">
        <div class="commit-summary range-summary">
          <div class="commit-summary-kicker"><span>Selected range</span><code>${commits.length} commits</code></div>
          <h3 class="commit-summary-title">${commits.length} consecutive commits</h3>
          <p class="commit-body">Combined changes from <code>${html(shortOID(oldest.oid))}</code> through <code>${html(shortOID(newest.oid))}</code>.</p>
          <div class="range-commit-list">${commits
            .map(
              (commit) =>
                `<button data-commit="${html(commit.oid)}" title="${html(commit.subject)}"><code>${html(shortOID(commit.oid))}</code><span>${html(commit.subject)}</span></button>`,
            )
            .join("")}</div>
        </div>
        <div class="commit-file-heading"><span>${data.files.length} changed ${data.files.length === 1 ? "file" : "files"}</span><code>${commits.length} commits</code></div>
        <div class="commit-files">${data.files
          .map(
            (file) => `<button class="commit-file" data-range-file="${html(file.path)}" data-from="${html(oldest.oid)}" data-to="${html(newest.oid)}" title="${html(file.path)}">
              <span class="badge ${html(file.kind)}">${html(statusCode(file.kind))}</span>
              <span class="commit-file-copy"><strong>${html(basename(file.path))}</strong><small>${html(fileLocation(file))}</small></span>
            </button>`,
          )
          .join("")}</div>
      </aside>
      <div class="pane-resizer commit-resizer" data-resizer="commit" role="separator" aria-label="Resize commit details" aria-orientation="vertical" tabindex="0"></div>
      <section class="commit-diff-pane"><div class="diff-view" id="commitDiffView"><div class="commit-empty">Select a changed file</div></div></section>
    </div>`, !!firstPath, previousDiff);
    if (firstPath) await showRangeFile(oldest.oid, newest.oid, firstPath);
    else $("#diffStats").innerHTML = "";
  } catch (error) {
    if (request !== state.diffLoadSequence) return;
    toast("Unable to show commit range", error.message, "error");
  } finally {
    finishContentRequest(request);
  }
}

function diffContextLabel(value) {
  if (value === "999999") return "Full file";
  return value === "1" ? "1 line" : `${value} lines`;
}

function renderDiffContext() {
  const label = diffContextLabel(state.diffContext);
  $("#diffContextValue").textContent = label;
  $("#diffContextLines").setAttribute("aria-label", `Diff context lines, ${label}`);
}

function setDiffContext(value) {
  if (state.diffContext === value) return;
  state.diffContext = value;
  renderDiffContext();
  const target = visibleDiff()?.node;
  if (target?.id === "stashDiffView" && state.selectedBranchStashFile) {
    showBranchStashFile(state.selectedBranchStash.ref, state.selectedBranchStashFile);
  } else if (state.tab === "changes" && state.selectedFile) {
    loadDiff(state.selectedFile);
  } else if (state.tab === "history" && state.selectedCommitFile) {
    const range = state.selectedRange;
    if (range) showRangeFile(range.from, range.to, state.selectedCommitFile);
    else showCommitFile(state.selectedCommit, state.selectedCommitFile);
  }
}

async function showRangeFile(from, to, path) {
  const request = beginContentRequest(`Loading ${path}…`, $("#commitDiffView"));
  try {
    const qs = new URLSearchParams({ from, to, path, context: state.diffContext });
    const data = await api(`/api/diff?${qs}`);
    if (request !== state.diffLoadSequence || state.tab !== "history") return;
    renderRangeFile(from, to, path, data);
    finishContentMotion($("#commitDiffView"), true);
  } catch (error) {
    if (request !== state.diffLoadSequence) return;
    renderRangeFile(from, to, path, { diff: "", notice: error.message });
    finishContentMotion($("#commitDiffView"), true);
    toast("Unable to show range diff", error.message, "error");
  } finally {
    finishContentRequest(request);
  }
}

function renderRangeFile(from, to, path, data) {
  state.selectedCommitFile = path;
  $$('[data-range-file]', $("#commitDetail")).forEach((item) =>
    item.classList.toggle("selected", item.dataset.rangeFile === path),
  );
  $("#contentTitle").textContent = path;
  $("#contentSubtitle").textContent =
    `Combined changes across ${state.selectedCommits.length} commits · ${shortOID(from)}…${shortOID(to)}`;
  renderInspectedDiff($("#commitDiffView"), data.diff, data.notice, [from, to, path]);
}

async function selectHistoryCommit(commitID, event) {
  const modifier = event.shiftKey;
  const anchor = state.historyAnchor;
  if (!modifier || !anchor) {
    await showCommit(commitID);
    return;
  }
  const anchorIndex = state.history.findIndex((commit) => commit.oid === anchor);
  const commitIndex = state.history.findIndex((commit) => commit.oid === commitID);
  if (anchorIndex < 0 || commitIndex < 0) {
    await showCommit(commitID);
    return;
  }
  const start = Math.min(anchorIndex, commitIndex);
  const end = Math.max(anchorIndex, commitIndex);
  state.selectedCommits = state.history
    .slice(start, end + 1)
    .map((commit) => commit.oid);
  state.selectedCommit = commitID;
  syncHistorySelection();
  await showCommitRange(state.selectedCommits);
}

async function showCommitFile(commit, path, commitData = null) {
  const request = beginContentRequest(`Loading ${path}…`, $("#commitDiffView"));
  try {
    const qs = new URLSearchParams({ path, commit, context: state.diffContext });
    const data = await api(`/api/diff?${qs}`);
    if (request !== state.diffLoadSequence || state.tab !== "history") return;
    renderCommitFile(commit, path, data, commitData);
    finishContentMotion($("#commitDiffView"), true);
  } catch (error) {
    if (request !== state.diffLoadSequence) return;
    renderCommitFile(commit, path, { diff: "", notice: error.message }, commitData);
    finishContentMotion($("#commitDiffView"), true);
    toast("Unable to show commit file", error.message, "error");
  } finally {
    finishContentRequest(request);
  }
}

function renderCommitFile(commit, path, data, commitData) {
  state.selectedCommitFile = path;
  $$("[data-commit-file]", $("#commitDetail")).forEach((item) =>
    item.classList.toggle("selected", item.dataset.commitFile === path),
  );
  $("#contentTitle").textContent = path;
  const current =
    commitData || state.history.find((item) => item.oid === commit);
  $("#contentSubtitle").textContent = current
    ? `${current.subject} · ${current.author} · ${shortOID(commit)}`
    : `Changes in ${shortOID(commit)}`;
  renderInspectedDiff($("#commitDiffView"), data.diff, data.notice, [commit, path]);
}

function stashIssueFiles(paths, label) {
  if (!Array.isArray(paths) || !paths.length) return "";
  return `<ul class="stash-issue-files" role="list" aria-label="${html(label)}" tabindex="0">${paths.map((path) =>
    `<li>${html(path)}</li>`
  ).join("")}</ul>`;
}

function showStashMergeDialog(name, values, files) {
  const stash = state.selectedBranchStash;
  const repository = state.app?.repository?.path;
  if (!stash?.oid || !repository) return;
  showModal({
    title: "Couldn’t restore the stash",
    body: `<p>The stash changes some of the same files you’ve edited locally. Try merging it with your current edits?</p>
      <div id="stashOverlapFiles">${stashIssueFiles(files, "Overlapping files")}</div>
      <div class="notice warning hidden" id="stashMergeError" role="alert"></div>`,
    submit: "Merge changes",
    onSubmit: async () => {
      if (state.app?.repository?.path !== repository) return false;
      const merged = await perform(name === "branch-stash-restore" ? "branch-stash-merge" : "stash-merge",
        { ...values, options: { ...values.options, stashOID: stash.oid, repository } },
        "Stash merged");
      if (merged) finishStashAction();
      return merged;
    },
  });
}

function finishStashAction() {
  state.selectedBranchStash = null;
  state.selectedBranchStashFile = null;
  clearWorkingTreeContent();
  if (state.branchStashListOpen) {
    ($(".branch-stash-card") || $("#backFromBranchStashes")).focus();
  } else if (state.app?.repository?.files?.length) {
    renderFiles(state.app.repository.files, false);
  }
}

async function perform(
  name,
  values = {},
  success = "Operation completed",
  { refreshState = true, refreshHistory = false, notify = true } = {},
) {
  if (state.busy) {
    toast("GitDesk is busy", "Wait for the current operation to finish, then try again.", "error");
    return false;
  }
  const repo = state.app?.repository;
  if (["push", "branch-publish"].includes(name) && repo?.head === "(initial)" &&
      (!values.ref || values.ref === repo.branch)) {
    showPushSourceDialog(values);
    return false;
  }
  setBusy(true, success.replace(/ completed$/, "…"));
  try {
    const request = ["fetch", "fetch-replace-tags", "pull", "push", "branch-publish", "tag-push", "update-from-default", "resolve-divergence"].includes(name)
      ? remoteOperation : api;
    const data = await request("/api/action", {
      method: "POST",
      body: { name, ...values },
    });
    if (notify)
      toast(success, data.output?.trim().split("\n").slice(-1)[0] || "");
    if (refreshState) {
      const appliedFastStatus = data.status
        ? await mergeWorkingTreeStatus(data.status, true)
        : false;
      if (!appliedFastStatus) await refresh({ quiet: true });
    }
    if (refreshHistory) await loadHistory(true);
    if (
      refreshState &&
      state.drawer &&
      !$("#drawerLayer").classList.contains("hidden")
    )
      renderDrawer();
    return true;
  } catch (error) {
    if (error.code === "STASH_LOCAL_OVERLAP" && state.selectedBranchStash) {
      showStashMergeDialog(name, values, error.details);
      return false;
    }
    const stashMergeError = (name === "stash-merge" || name === "branch-stash-merge") && $("#stashMergeError");
    if (stashMergeError) {
      stashMergeError.textContent = error.message;
      const conflicted = error.code === "STASH_MERGE_CONFLICT";
      $("#stashOverlapFiles").classList.toggle("hidden", conflicted);
      if (conflicted) {
        stashMergeError.insertAdjacentHTML("beforeend", stashIssueFiles(error.details, "Conflicting files"));
      }
      stashMergeError.classList.remove("hidden");
      return false;
    }

    if (
      name === "push" &&
      !values.force &&
      error.code === "GIT_PUSH_REJECTED_NON_FAST_FORWARD"
    ) {
      await reviewForcePush(values, error);
      return false;
    }
    if (error.code === "GIT_PUSH_REPOSITORY_UNAVAILABLE") {
      const remote = repo.remotes.find(r => r.name === (values.remote || repo.remoteName));
      showMissingDestination(remote, !values.force && ["push", "branch-publish"].includes(name)
        ? () => perform(name, values, success, { refreshState, refreshHistory, notify }) : null);
      return false;
    }
    if (["push", "branch-publish"].includes(name) && error.code === "GIT_PUSH_NO_SOURCE") {
      await refresh({ quiet: true });
      showPushSourceDialog(values);
      return false;
    }
    if (name === "resolve-divergence" || name === "cherry-pick") await refresh({ quiet: true });
    const handled = await handleGitOperationError(error, () =>
      perform(name, values, success, { refreshState, refreshHistory, notify }),
    );
    if (!handled) toast("Git operation failed", error.message, "error");
    return false;
  } finally {
    setBusy(false);
  }
}

function showMissingDestination(remote, retryPush) {
  const url = remote?.push || remote?.fetch || "";
  const github = /^(?:https:\/\/|git@|ssh:\/\/git@)github\.com[/:]([\w.-]+\/[\w.-]+?)\.git\/?$/i.exec(url);
  showModal({
    eyebrow: "PUBLISH",
    title: "Repository not found or access denied",
    body: `<div class="form-grid">
      <p>${github ? "GitHub couldn’t open <strong>" + html(github[1]) + "</strong>." : "Git couldn’t reach the destination repository."} Check the owner, repository name and write access.</p>
      ${github ? `<div class="notice">Adding a remote only saves its address. If this is a new project, create an empty repository on GitHub without a README, license or .gitignore, then retry the push.</div>
      <button type="button" class="secondary-button" data-command="open-github-create">Create repository on GitHub ↗</button>` : ""}
      <button type="button" class="secondary-button" data-command="accounts">Manage accounts</button>
      <button type="button" class="secondary-button" id="reviewDestination">Review remotes</button>
    </div>`,
    submit: retryPush ? "Retry push" : "Close",
    onSubmit: () => retryPush ? retryPush() : true,
  });
  $("#reviewDestination").onclick = () => { closeModal(); openDrawer("remotes"); };
}

function showPushSourceDialog(values) {
  const repo = state.app?.repository;
  const branch = repo?.branch || "";
  const hasCommit = !!repo?.head && repo.head !== "(initial)";
  const empty = !hasCommit && !repo.files.length;
  showModal({
    eyebrow: "PUSH RECOVERY",
    title: hasCommit ? "The selected branch is not local" : "Create a commit before pushing",
    body: hasCommit
      ? `<p>Git couldn’t find the push source <code>${html(values.ref || branch)}</code>. Review the local branch and destination before retrying.</p>`
      : `<p><strong>${html(branch)}</strong> has no commits yet.</p><div class="notice">${empty
        ? "Create README.md with the repository name and commit it locally as “Initial commit”. Click Publish branch again when you’re ready to push."
        : "Review your changes, stage the files you want and make your first commit. Then publish the branch."}</div>`,
    submit: hasCommit ? "Review push options" : empty ? "Create initial commit" : "Review changes",
    onSubmit: async () => {
      if (hasCommit) {
        commands["push-options"]();
        return false;
      }
      if (!empty) {
        commands["show-changes"]();
        return true;
      }
      const ok = await perform("initial-readme", { path: repo.path, ref: branch }, "Initial commit created", { refreshHistory: true });
      if (!ok) await refresh({ quiet: true });
      return true;
    },
  });
}

function openPopover(anchor, content, width = 310, { palette = false } = {}) {
  const pop = $("#popover");
  const fresh = window.gitdeskMotion.retireOverlay(pop, 200);
  pop.classList.toggle("command-palette", palette);
  state.popoverAnchor?.setAttribute("aria-expanded", "false");
  state.popoverAnchor = anchor;
  anchor.setAttribute("aria-expanded", "true");
  pop.innerHTML = content;
  pop.style.width = `${width}px`;
  window.gitdeskMotion.openOverlay(pop, { fresh });
  const rect = anchor.getBoundingClientRect();
  let left = Math.min(rect.left, window.innerWidth - width - 8);
  let top = rect.bottom + 5;
  if (top + pop.offsetHeight > window.innerHeight - 35)
    top = Math.max(8, rect.top - pop.offsetHeight - 5);
  pop.style.left = `${Math.max(8, left)}px`;
  pop.style.top = `${top}px`;
}

function openPopoverAt(x, y, content, width = 270) {
  state.popoverAnchor?.setAttribute("aria-expanded", "false");
  state.popoverAnchor = null;
  const pop = $("#popover");
  const fresh = window.gitdeskMotion.retireOverlay(pop, 200);
  pop.classList.remove("command-palette");
  pop.innerHTML = content;
  pop.style.width = `${width}px`;
  window.gitdeskMotion.openOverlay(pop, { fresh });
  const left = Math.min(x, window.innerWidth - width - 8);
  const top = Math.min(y, window.innerHeight - pop.offsetHeight - 8);
  pop.style.left = `${Math.max(8, left)}px`;
  pop.style.top = `${Math.max(8, top)}px`;
}

function commitContextMenu(commit, x, y) {
  const repo = state.app.repository;
  const item = (action, label) =>
    `<button class="popover-item" data-commit-action="${action}" data-ref="${html(commit.oid)}">${html(label)}</button>`;
  const editMessage = !repo.operation
    ? item("edit-message", "Edit message…") : "";
  openPopoverAt(x, y,
    `${editMessage}${item("revert", "Revert changes in commit")}<div class="popover-divider"></div>${item("create-branch", "Create branch from commit…")}${item("create-tag", "Create tag…")}${item("cherry-pick", "Cherry-pick commit…")}<div class="popover-divider"></div>${item("copy-sha", "Copy SHA")}`,
    280,
  );
}

function openFileActions(fileMenu, pointer) {
  const path = fileMenu.dataset.fileMenu;
  const f = state.app?.repository?.files.find((file) => file.path === path);
  if (!f) return;
  const canStage = isWorktreeChanged(f) || f?.conflicted;
  const canUnstage = isIndexChanged(f);
  const stageState = fileStageState(f);
  const stageLabel = stageState === "partial"
    ? "Stage remaining changes"
    : "Stage file";
  const unstageLabel = stageState === "partial"
    ? "Unstage staged changes"
    : "Unstage file";
  const extension = basename(path).includes(".");
  const pinLabel = pinnedFilePath(f) ? "Stop keeping across branch switches" : "Keep across branch switches";
  const menu = `${f?.conflicted ? `<div class="popover-section">Resolve conflict</div><button class="popover-item" data-file-action="conflict-ours" data-path="${html(path)}">Use current branch version</button><button class="popover-item" data-file-action="conflict-theirs" data-path="${html(path)}">Use incoming version</button><button class="popover-item" data-file-action="conflict-resolved" data-path="${html(path)}">Mark as resolved</button><div class="popover-divider"></div>` : ""}<button class="popover-item" data-file-action="stage" data-path="${html(path)}" ${canStage ? "" : "disabled"}>${stageLabel}</button><button class="popover-item" data-file-action="unstage" data-path="${html(path)}" ${canUnstage ? "" : "disabled"}>${unstageLabel}</button><button class="popover-item" data-file-action="patch" data-path="${html(path)}">Apply partial patch…</button><div class="popover-divider"></div><button class="popover-item" data-file-action="open" data-path="${html(path)}">Open in editor</button><button class="popover-item" data-file-action="reveal" data-path="${html(path)}">Show in file manager</button><button class="popover-item" data-file-action="copy-path" data-path="${html(path)}">Copy relative path</button><button class="popover-item" data-file-action="pin" data-path="${html(path)}">${pinLabel}</button><div class="popover-divider"></div><button class="popover-item" data-file-action="ignore-path" data-path="${html(path)}">Ignore this path</button><button class="popover-item" data-file-action="ignore-extension" data-path="${html(path)}" ${extension ? "" : "disabled"}>Ignore files with this extension</button><div class="popover-divider"></div><button class="popover-item danger-item" data-file-action="discard" data-path="${html(path)}">${f?.kind === "untracked" ? "Move untracked path to Trash" : "Discard working changes"}</button>`;
  if (pointer) openPopoverAt(pointer.clientX, pointer.clientY, menu, 290);
  else openPopover(fileMenu, menu, 290);
}

function changesContextMenu(x, y) {
  const repo = state.app.repository;
  const files = repo.files || [];
  const hasStaged = files.some((f) => f.index && ![".", " "].includes(f.index));
  const hasWorking = files.some((f) => isWorktreeChanged(f) && !pinnedFilePath(f));
  openPopoverAt(x, y,
    `<button class="popover-item" data-bulk-action="stage-all" ${hasWorking ? "" : "disabled"}>Stage All Changes</button><button class="popover-item" data-bulk-action="unstage-all" ${hasStaged ? "" : "disabled"}>Unstage All Changes</button><div class="popover-divider"></div><button class="popover-item" data-bulk-action="stash-all" ${files.length ? "" : "disabled"}>Stash All Changes…</button><button class="popover-item" data-bulk-action="discard-all" ${files.length ? "" : "disabled"}>Discard All Changes…</button>`,
    260,
  );
}

function diffLineContextMenu(x, y) {
  const lines = state.currentParsedDiff?.lines.filter((line) => state.selectedDiffLines.has(line.index) && isSelectableDiffLine(line)) || [];
  const staged = diffSelectionAction(lines) === "Unstage";
  const canDiscard = !lines.some(lineIsStaged);
  openPopoverAt(x, y,
    `<button class="popover-item" data-line-action="apply">${staged ? "Unstage" : "Stage"} Selected Lines</button><button class="popover-item" data-line-action="discard" ${canDiscard ? "" : "disabled"}>Discard Selected Lines…</button>`,
    250,
  );
}

function closePopover() {
  state.popoverAnchor?.setAttribute("aria-expanded", "false");
  state.popoverAnchor = null;
  window.gitdeskMotion.closeOverlay($("#popover"), 200);
}

const selectorPopoverPanel = $("#popover");
let hoverSelector;
let selectorOpenTimer;
let selectorCloseTimer;

function repositoryPopover(anchor, { hover = false } = {}) {
  hoverSelector = hover ? anchor : null;
  if (state.popoverAnchor === anchor) return;
  const recent = state.app?.recent || [];
  openPopover(
    anchor,
    `<div class="popover-section">Repositories</div>${recent.map((path) => `<button class="popover-item" data-open-path="${html(path)}">${icon("repository", "selector-icon")}<span><strong>${html(basename(path))} ${accountBadge(path)}</strong><small>${html(path)}</small></span>${path === state.app?.repository?.path ? `<span class="checkmark">${icon("check")}</span>` : ""}</button>`).join("")}<div class="popover-divider"></div><button class="popover-item" data-command="manage-repositories">Manage repositories</button><button class="popover-item" data-command="accounts">Manage accounts</button><button class="popover-item" data-command="open-repository">Open repository…</button><button class="popover-item" data-command="clone-repository">Clone repository…</button><button class="popover-item" data-command="create-repository">Create repository…</button>`,
  );
}

function branchPopover(anchor, { hover = false } = {}) {
  const repo = state.app.repository;
  hoverSelector = hover ? anchor : null;
  if (!hover && state.popoverAnchor === anchor) {
    $("#branchFilter").focus();
    return;
  }
  const locals = repo.branches.filter((b) => !b.remote),
    remotes = repo.branches.filter((b) => b.remote);
  openPopover(
    anchor,
    `<div class="popover-search"><input id="branchFilter" placeholder="Filter branches"></div><div id="branchItems"><div class="popover-section">Local branches</div>${locals.map(branchItem).join("")}<div class="popover-section">Remote branches</div>${remotes.map(branchItem).join("")}</div><div class="popover-divider"></div><button class="popover-item" data-command="new-branch">New branch…</button><button class="popover-item" data-command="compare">Compare branches…</button><button class="popover-item" data-command="branches">Manage branches…</button>`,
    370,
  );
  if (!hover) $("#branchFilter").focus();
}

function scheduleSelectorClose(anchor) {
  if (!anchor || hoverSelector !== anchor || state.popoverAnchor !== anchor) return;
  clearTimeout(selectorCloseTimer);
  selectorCloseTimer = setTimeout(() => {
    if (hoverSelector === anchor && state.popoverAnchor === anchor &&
        !selectorPopoverPanel.contains(document.activeElement)) closePopover();
  }, 260);
}

function enableSelectorHover(selector, open, available = () => true, delay = 180) {
  const blockingOverlay = "#modalLayer:not(.hidden, .motion-closing), #drawerLayer:not(.hidden, .motion-closing)";
  selector.addEventListener("pointerenter", (event) => {
    if (event.pointerType !== "mouse") return;
    clearTimeout(selectorOpenTimer);
    if (state.popoverAnchor === selector) {
      clearTimeout(selectorCloseTimer);
      return;
    }
    if (selector.disabled || !available() || $(blockingOverlay)) return;
    selector.classList.add("selector-hover-pending");
    selectorOpenTimer = setTimeout(() => {
      selector.classList.remove("selector-hover-pending");
      const switchingHover = hoverSelector && state.popoverAnchor === hoverSelector &&
        !selectorPopoverPanel.contains(document.activeElement);
      if (!selector.disabled && available() &&
          (switchingHover || selectorPopoverPanel.matches(".hidden, .motion-closing")) &&
          !$(blockingOverlay)) {
        open(selector, { hover: true });
      }
    }, delay);
  });
  selector.addEventListener("pointerleave", (event) => {
    if (event.pointerType !== "mouse") return;
    clearTimeout(selectorOpenTimer);
    selector.classList.remove("selector-hover-pending");
    scheduleSelectorClose(selector);
  });
  selector.addEventListener("click", () => {
    clearTimeout(selectorOpenTimer);
    selector.classList.remove("selector-hover-pending");
  });
}

enableSelectorHover($(".repository-selector"), repositoryPopover, undefined, 1000);
enableSelectorHover($(".branch-selector"), branchPopover, workspaceRepository);
const contextButton = $("#diffContextLines");
function openDiffContext(anchor, { hover = false } = {}) {
  if (state.popoverAnchor !== anchor) {
    hoverSelector = hover ? anchor : null;
    const options = ["0", "1", "3", "5", "10", "20", "50", "100", "999999"];
    openPopover(anchor, `<div class="popover-section">Diff context</div>${options.map((value) => {
      const selected = value === state.diffContext;
      return `<button type="button" class="popover-item diff-context-option" data-context-lines="${value}" aria-pressed="${selected}">
        <span>${diffContextLabel(value)}</span>${selected ? icon("check") : ""}
      </button>`;
    }).join("")}`, 160);
  }
  if (!hover) $('[data-context-lines][aria-pressed="true"]', selectorPopoverPanel)?.focus();
}
enableSelectorHover(contextButton, openDiffContext, undefined, 0);
$$("[data-menu]").forEach((menu) => {
  menu.addEventListener("pointerenter", (event) => {
    if (event.pointerType !== "mouse" || $("#modalLayer:not(.hidden), #drawerLayer:not(.hidden)")) return;
    clearTimeout(selectorCloseTimer);
    if (state.popoverAnchor === menu) return;
    hoverSelector = menu;
    applicationMenu(menu, menu.dataset.menu);
  });
  menu.addEventListener("pointerleave", (event) => {
    if (event.pointerType === "mouse") scheduleSelectorClose(menu);
  });
});
selectorPopoverPanel.addEventListener("pointerleave", (event) => {
  if (event.pointerType === "mouse") scheduleSelectorClose(hoverSelector);
});
selectorPopoverPanel.addEventListener("pointerenter", (event) => {
  if (event.pointerType === "mouse" && hoverSelector === state.popoverAnchor)
    clearTimeout(selectorCloseTimer);
});

function branchItem(b) {
  return `<button class="popover-item" data-switch-branch="${html(b.name)}" data-filter-value="${html(b.name.toLowerCase())}">${icon("git-branch", "selector-icon")}<span><strong>${html(b.name)}</strong><small>${html(b.upstream || shortOID(b.oid))}</small></span>${b.current ? `<span class="checkmark">${icon("check")}</span>` : ""}</button>`;
}

function applicationMenu(anchor, type) {
  const menus = {
    file: [
      ["new-window", "New Window", ""],
      ["relaunch", "Relaunch GitDesk", ""],
      ["-"],
      ["create-repository", "New repository…", "Ctrl+N"],
      ["open-repository", "Open repository…", "Ctrl+O"],
      ["clone-repository", "Clone repository…", "Ctrl+Shift+O"],
      ["manage-repositories", "Manage repositories", ""],
      ["accounts", "Manage accounts", ""],
      ["-"],
      ["open-folder", "Show in file manager", "Ctrl+Shift+F"],
      ["open-terminal", "Open in terminal", "Ctrl+`"],
      ["open-editor", "Open in editor", "Ctrl+Shift+A"],
    ],
    edit: [
      ["undo-commit", "Undo last commit", ""],
      ["patch-editor", "Apply a partial patch…", ""],
      ["-"],
      ["cherry-pick-dialog", "Cherry-pick commit…", ""],
      ["reset-dialog", "Reset to commit…", ""],
      ["squash-commits", "Squash recent commits…", ""],
      ["reorder-commits", "Reorder recent commits…", ""],
    ],
    view: [
      ["show-changes", "Changes", "Ctrl+1"],
      ["show-history", "History", "Ctrl+2"],
      ["-"],
      ["diff-unified", "Unified diff", ""],
      ["diff-split", "Split diff", ""],
      ["-"],
      ["palette", "Command palette…", "Ctrl+K"],
      ["refresh", "Refresh repository", "F5"],
    ],
    repository: [
      ["fetch", "Fetch all remotes", ""],
      ["pull-options", "Pull from remote…", ""],
      ["push-options", "Push to remote…", ""],
      ["repository-lock", "Repository lock…", ""],
      ["-"],
      ["stashes", "Stashes", ""],
      ["tags", "Tags", ""],
      ["worktrees", "Worktrees", ""],
      ["remotes", "Remotes", ""],
      ["open-remote", "View repository on remote", "Ctrl+Shift+G"],
      ["-"],
      ["submodule-update", "Update submodules", ""],
      ["lfs-pull", "Pull Git LFS objects", ""],
    ],
    branch: [
      ["new-branch", "New branch…", "Ctrl+Shift+N"],
      ["rename-branch", "Rename current branch…", ""],
      ["delete-branch", "Delete branch…", ""],
      ["-"],
      ["merge", "Merge into current branch…", ""],
      ["rebase", "Rebase current branch…", ""],
      ["compare", "Compare branches…", ""],
      ["update-default", "Update from default branch…", "Ctrl+Shift+U"],
      ["stash", "Stash changes…", ""],
    ],
    help: [
      ["shortcut-help", "Keyboard shortcuts", ""],
      ["settings", "Settings…", "Ctrl+,"],
      ["about", "About GitDesk", ""],
    ],
  };
  const items = menus[type] || menus.repository;
  const independent = new Set([
    "new-window",
    "relaunch",
    "create-repository",
    "open-repository",
    "clone-repository",
    "manage-repositories",
    "accounts",
    "palette",
    "settings",
    "shortcut-help",
    "about",
  ]);
  const repo = workspaceRepository();
  openPopover(
    anchor,
    items
      .map((item) =>
        item[0] === "-"
          ? '<div class="popover-divider"></div>'
          : `<button class="popover-item" data-command="${item[0]}" ${(!repo && !independent.has(item[0])) || (item[0] === "undo-commit" && !repo?.canUndoCommit) || (item[0] === "open-remote" && !repo?.remoteWebUrl) || (item[0] === "update-default" && !repo?.defaultBranch) ? "disabled" : ""}><span>${html(item[1])}</span><small style="margin-left:auto">${html(item[2])}</small></button>`,
      )
      .join(""),
    300,
  );
}

function showModal({
  eyebrow = "GITDESK",
  title,
  body,
  submit = "Continue",
  danger = false,
  onSubmit,
  wide = false,
}) {
  if ($("#popover.command-palette:not(.hidden)")) closePopover();
  const layer = $("#modalLayer");
  const fresh = window.gitdeskMotion.retireOverlay(layer, 300);
  $("#modalEyebrow").textContent = eyebrow;
  $("#modalTitle").textContent = title;
  $("#modalBody").innerHTML = body;
  $(".modal").style.width = wide ? "min(860px,100%)" : "";
  $("#modalFooter").innerHTML =
    `<button class="secondary-button" data-command="close-modal">Cancel</button><button class="${danger ? "danger-button" : "primary-button"}" id="modalSubmit">${html(submit)}</button>`;
  window.gitdeskMotion.openOverlay(layer, { fresh });
  const submitButton = $("#modalSubmit");
  submitButton.onclick = async () => {
    const form = $("form", $("#modalBody"));
    if (form && !form.reportValidity()) return;
    const values = form ? Object.fromEntries(new FormData(form)) : {};
    submitButton.disabled = true;
    submitButton.classList.add("busy");
    try {
      const ok = await onSubmit(values, form);
      if (ok !== false && submitButton.isConnected) closeModal();
    } finally {
      if (submitButton.isConnected) {
        submitButton.disabled = false;
        submitButton.classList.remove("busy");
      }
    }
  };
  const initialInput = $('input[type="radio"]:checked', $("#modalBody")) ||
    $("input:not([type=checkbox]),textarea,select", $("#modalBody"));
  setTimeout(() => {
    if (initialInput?.isConnected && !$("#modalLayer").contains(document.activeElement))
      initialInput.focus();
  }, 30);
}

function closeModal() {
  const layer = $("#modalLayer");
  const duration = parseFloat(getComputedStyle(layer).getPropertyValue("--modal-close-duration"));
  window.gitdeskMotion.closeOverlay(layer, duration, () => {
    $("#modalBody").innerHTML = "";
  });
}

function field(name, label, value = "", options = {}) {
  const type = options.type || "text",
    required = options.required ? "required" : "",
    placeholder = options.placeholder || "";
  return `<div class="field ${options.full ? "full" : ""}"><label>${html(label)}</label><input name="${html(name)}" type="${html(type)}" value="${html(value)}" placeholder="${html(placeholder)}" ${required}>${options.help ? `<small>${html(options.help)}</small>` : ""}</div>`;
}

async function chooseDirectory(inputSelector) {
  const input = $(inputSelector);
  if (window.webkit?.messageHandlers?.gitdesk) {
    const path = await new Promise((resolve) => {
      state.pickerResolve = resolve;
      window.webkit.messageHandlers.gitdesk.postMessage("pick-directory");
    });
    if (path && input) {
      input.value = path;
      input.dispatchEvent(new Event("input"));
    }
    return path;
  }
  const path = window.prompt(
    "Enter the absolute directory path:",
    input?.value || "",
  );
  if (path && input) input.value = path;
  return path || "";
}

window.gitdeskNativeDirectory = (path) => {
  state.pickerResolve?.(path);
  state.pickerResolve = null;
};

function updateFromDefaultDialog() {
  const repo = state.app?.repository;
  if (!repo?.defaultBranch) return;
  showModal({
    eyebrow: "UPDATE BRANCH",
    title: `Update ${repo.branch} from ${repo.defaultBranch}`,
    body: `<div class="notice">GitDesk will fetch ${html(repo.remoteName || "the configured remote")} first, then bring the latest ${html(repo.defaultBranch)} changes into ${html(repo.branch)}.</div><form class="form-grid"><div class="field"><label>Update strategy</label><select name="mode"><option value="" ${state.app.preferences.defaultPullRebase ? "" : "selected"}>Merge — preserve branch history</option><option value="rebase" ${state.app.preferences.defaultPullRebase ? "selected" : ""}>Rebase — replay local commits</option></select><small>Rebase rewrites local commit IDs.</small></div></form>`,
    submit: `Update from ${repo.defaultBranch}`,
    onSubmit: (values) =>
      perform("update-from-default", values, `Updated from ${repo.defaultBranch}`),
  });
}

function shortcutHelp() {
  const shortcuts = [
    ["Ctrl K", "Command palette"],
    ["Ctrl O", "Open repository"],
    ["Ctrl Shift O", "Clone repository"],
    ["Ctrl 1 / Ctrl 2", "Changes / History"],
    ["Ctrl B", "Choose branch"],
    ["Ctrl G", "Focus commit summary"],
    ["Ctrl Enter", "Create commit"],
    ["Ctrl P", "Push"],
    ["Ctrl Shift P", "Pull"],
    ["Ctrl Shift U", "Update from default branch"],
    ["Ctrl Shift B", "Compare branches"],
    ["Ctrl Shift M", "Merge branch"],
    ["Ctrl Shift S", "Stash changes"],
    ["Ctrl ,", "Settings"],
    ["F5", "Refresh repository"],
  ];
  showModal({
    title: "Keyboard shortcuts",
    wide: true,
    body: `<div class="shortcut-grid">${shortcuts.map(([keys, label]) => `<div><kbd>${html(keys)}</kbd><span>${html(label)}</span></div>`).join("")}</div>`,
    submit: "Close",
    onSubmit: () => true,
  });
}

async function openPath(path) {
  closePopover();
  setBusy(true, "Opening repository…");
  try {
    await api("/api/repositories/open", { method: "POST", body: { path } });
    state.history = [];
    state.selectedFile = null;
    await refresh({ quiet: true, preserveSelection: false });
    setRepositoryManagerVisible(false);
    toast("Repository opened", path);
    return true;
  } catch (error) {
    toast("Could not open repository", error.message, "error");
    return false;
  } finally {
    setBusy(false);
  }
}

function profileOptions(selected = "") {
  return (state.app.Accounts || []).map(p =>
    `<option value="${p.ID}" ${selected === p.ID ? "selected" : ""}>${html(p.Name)} · ${html(p.Host)}</option>`).join("");
}

async function accountAction(body) {
  const result = await api("/api/accounts", { method: "POST", body });
  await refresh({ quiet: true });
  return result;
}

function accountPage(show, settings=false) {
  state.settingsOpen=settings;
  state.accountsOpen = show;
  setRepositoryManagerVisible(true);
  renderRepositoryManager();
  $("#repositoryManager").scrollTop=0;
  $("#repositoryManagerTitle").focus();
  refreshMetadata(true);
  if(!window.gitdeskMotion.reduced)$(".repository-manager-inner").animate([{opacity:.4,transform:"translateY(8px)"},{opacity:1,transform:"none"}],{duration:340,easing:"cubic-bezier(.2,.8,.2,1)"});
}

function systemLabel(host) {
  if (host === "") return "Local only";
  if (!host) return "System Git";
  const provider = {
    "github.com": "GitHub", "ssh.github.com": "GitHub",
    "gitlab.com": "GitLab", "bitbucket.org": "Bitbucket",
    "zrepository.zohocorpcloud.in": "Zoho",
  }[host];
  return "System · " + (typeof provider === "string" ? provider : host);
}

function renderAccounts() {
  const profiles = state.app.Accounts || [];
  const assignments = state.app.Assignments || {};
  const groups = new Map();
  for (const path of state.app.recent || []) {
    if (assignments[path]) continue;
    const Name = profileLabel(path);
    if (!groups.has(Name)) groups.set(Name, {Name, ID:"", paths:[]});
    groups.get(Name).paths.push(path);
  }
  const list = $("#repositoryManagerList");
  $("#repositoryManagerTitle").textContent = "Accounts";
  $("#repositoryManagerEmpty").textContent = "";
  list.innerHTML = `<li class="account-intro"><span>${profiles.length?"Manage access and repository assignments.":"Add a profile to connect your repositories, or continue using system Git."}</span>
    <button class="primary-button" data-command="add-account">Add account</button></li>` +
    [...profiles, ...groups.values()].map(p => {
      const paths = p.ID ? Object.keys(assignments).filter(path => assignments[path] === p.ID)
        : p.paths;
      return `<li class="account-group">
        <div class="account-heading"><span class="account-avatar">${html((p.User||p.Name.replace("System · ","")).slice(0,2).toUpperCase())}</span>
        <div class="tool-card-main"><strong>${html(p.Name)}${p.ID && state.app.preferences.defaultAccount===p.ID?" · Default":""}</strong><small>${p.ID ? html(p.User+" · "+p.Host+" · "+p.Protocol.toUpperCase()+" · "+(p.Verified>p.Checked ? "GitHub verified "+relativeDate(new Date(p.Verified*1000).toISOString()) : p.Checked ? (p.Readable?"Read check passed":"Check failed")+" "+relativeDate(new Date(p.Checked*1000).toISOString()) : "Untested")) : "Uses your existing Git configuration"}</small></div>
        ${githubProfile(p)?`<button class="primary-button" data-connect="${p.ID}">${p.Verified?"Reconnect":"Connect GitHub"}</button>`:""}
        ${p.ID ? `<details class="account-options"><summary aria-label="Account actions">•••</summary><div><button class="secondary-button" data-edit-profile="${p.ID}">Edit</button><button class="secondary-button" data-test-account="${p.ID}">Test connection</button>
        ${p.Protocol==="https"?`<button class="secondary-button" data-disconnect="${p.ID}">Disconnect</button>`:""}<button class="secondary-button" data-remove-account="${p.ID}">Remove</button></div></details>` : ""}</div>
        <details open class="mapped"><summary>${paths.length} repositor${paths.length===1?"y":"ies"}</summary>
        ${paths.map(path => `<div class="account-row"><button class="tool-card-main" data-open-path="${html(path)}"><strong>${html(basename(path))}</strong><small>${html(path)}</small></button>
          <select class="settings-select" data-assign="${html(path)}" aria-label="Account for ${html(basename(path))}"><option value="">${html(systemLabel(repoDetails[path]?.host))}</option>${profileOptions(p.ID)}</select></div>`).join("") || "<p>No repositories assigned</p>"}
      </details></li>`;
    }).join("");
  for (const el of $$("[data-assign]", list)) el.onchange = async () => {
    try {
      await accountAction({Action:"assign", Path:el.dataset.assign, Profile:{ID:el.value}});
    } catch (e) { renderAccounts(); toast("Assignment failed", e.message, "error"); }
  };
  for (const p of profiles) {
    const connect=list.querySelector('[data-connect="'+p.ID+'"]');
    if(connect)connect.onclick=()=>connectGithub(p);
    const disconnect=list.querySelector('[data-disconnect="'+p.ID+'"]');
    if(disconnect)disconnect.onclick=()=>showModal({
      title:"Disconnect "+p.Name+"?",danger:true,submit:"Disconnect",
      body:`<p>Ask Git’s credential helper to forget ${html(p.User)} on ${html(p.Host)}. This may sign you out in other repositories and tools using the same credential. Your profile and remotes will remain.</p>`,
      onSubmit:async()=>{
        try{await accountAction({Action:"disconnect",Profile:{ID:p.ID}});}
        catch(e){toast("Disconnect failed",e.message,"error");return false;}
      }
    });
    list.querySelector('[data-edit-profile="'+p.ID+'"]').onclick=()=>showModal({
      title:"Edit account", eyebrow:p.Host, submit:"Save account",
      body:`<form class="form-grid">${field("Name","Display name",p.Name,{required:true})}${field("Owner","Default owner or group",p.Owner,{required:true})}<small>Existing remote addresses will stay unchanged.</small></form>`,
      onSubmit:async v=>{
        try { await accountAction({Action:"edit",Profile:{ID:p.ID,...v}}); }
        catch(e){toast("Cannot edit account",e.message,"error");return false;}
      }
    });
    list.querySelector('[data-remove-account="'+p.ID+'"]').onclick = () => showModal({
      title: "Remove "+p.Name+"?", danger:true, submit:"Remove account",
      body:"<p>Assigned repositories will use system Git. Files, remotes and credentials in external helpers are kept.</p>",
      onSubmit: async () => {
        try { await accountAction({Action:"remove", Profile:p}); }
        catch(e) { toast("Removal failed", e.message,"error"); return false; }
      }
    });
    list.querySelector('[data-test-account="'+p.ID+'"]').onclick = () => showModal({
      title:"Test connection", eyebrow:p.Host,
      body:`<form class="form-grid">${field("Owner","Owner or group",p.Owner,{required:true})}${field("Repository","Existing private repository", "", {required:true})}
      ${p.Protocol==="https" ? field("Password","New access token (optional)","",{type:"password",help:"Leave blank to test saved access. A new token replaces the helper entry after a read check. GitDesk uses a supported global helper or an 8-hour memory cache."}) : "<p>Uses your SSH configuration. For multiple keys, use a separate SSH host alias per account.</p>"}
      <div role="status" id="accountResult">Read access only. Public repositories can allow anonymous reads.</div></form>`,
      submit:"Test connection",
      onSubmit:async v=>{
        const status=$("#accountResult");
        status.textContent="Checking access…";
        try {
          status.textContent=(await accountAction({...v,Action:"test",Profile:p})).message;
          const token=status.closest("form")?.elements.Password;
          if(token)token.value="";
        }
        catch(e){status.textContent=e.message; await refresh({quiet:true});}
        return false;
      }
    });
  }
}

function addAccount(done) {
  showModal({
    title:"Add account",
    body:`<form class="form-grid two">
      <div class="field full"><label for="providerPicker">Provider</label><select id="providerPicker"><option value="github.com">GitHub</option><option value="gitlab.com">GitLab</option><option value="bitbucket.org">Bitbucket</option><option value="zrepository.zohocorpcloud.in">Zoho</option><option value="">Custom Git server</option></select></div>
      ${field("Name","Display name","",{required:true,placeholder:"Personal or Work"})}
      ${field("User","Username","",{required:true})}
      ${field("Host","Git host","github.com",{required:true,help:"Domain only, or your SSH host alias"})}
      <div class="field"><label>Connection</label><select name="Protocol"><option value="https">HTTPS</option><option value="ssh">SSH</option></select></div>
      ${field("Owner","Default owner or group","",{full:true})}
      <div class="full">Defaults to your username. For nested groups use organization/team. You can test access and add a token on the Accounts page.</div></form>`,
    submit:"Add account",
    onSubmit:async v=>{
      try {
        const result=await accountAction({Action:"add",Profile:{...v,Owner:v.Owner.trim()||v.User.trim()}});
        if(done){done(result.id);return false;}
      } catch(e){toast("Could not add account",e.message,"error");return false;}
    }
  });
  const picker=$("#providerPicker");
  const host=$("#modalBody [name=Host]");
  picker.onchange=()=>{
    host.value=picker.value;
    host.closest(".field").classList.toggle("hidden",!!picker.value);
    if(!picker.value)host.focus();
  };
  picker.onchange();
}

function githubProfile(profile) {
  return profile?.Host==="github.com" && profile.Protocol==="https";
}

function github(Action,Account,options={}) {
  return api("/api/accounts/github",{method:"POST",body:{Action,Account,...options}});
}

function connectGithub(profile) {
  showModal({
    title:"Connect GitHub", eyebrow:profile.User,
    body:`<form class="form-grid">
      <p>Verify your GitHub username and enable repository browsing. GitDesk uses the configured credential helper or an eight-hour memory cache.</p>
      ${field("Token","Personal access token","",{type:"password",help:"Leave blank to use existing Git credentials. Git Credential Manager may open your browser."})}
      <small role="status" id="githubResult"></small></form>`,
    submit:"Connect",
    onSubmit:async v=>{
      const status=$("#githubResult");
      status.textContent="Verifying account…";
      try {
        const data=await github("connect",profile.ID,{Token:v.Token});
        await refresh({quiet:true});
        toast("Connected to GitHub",data.login+" · "+data.helper);
        return true;
      } catch(e){status.textContent=e.message;return false;}
    }
  });
}

function confirmHosting(v) {
  const name=v.Repository||v.name;
  const path=state.app.repository.path;
  let created=false;
  showModal({
    title:"Create on GitHub?", eyebrow:v.Owner+"/"+name,
    body:`<form class="form-grid"><label class="field">Visibility<select name="visibility"><option value="private">Private</option><option value="public">Public · visible to everyone</option></select></label>
      <p>Creates an empty GitHub repository and connects it as <strong>${html(v.remote||"origin")}</strong>. Use Publish branch to send commits separately.</p>
      <div role="status" id="hostingResult"></div></form>`,
    submit:"Create on GitHub",
    onSubmit:async values=>{
      const status=$("#hostingResult");
      if(state.app.repository?.path!==path)return false;
      try {
        if(!created){
          status.textContent="Creating repository…";
          await github("create",v.Account,{Owner:v.Owner,Name:name,Private:values.visibility==="private"});
          created=true;
          status.textContent="Created on GitHub. Connecting the local repository…";
          if(!status.isConnected || state.app.repository?.path!==path)return false;
          $("#modalSubmit").textContent="Connect existing repository";
          $("#modalBody select").disabled=true;
        }
        return await perform("remote-add",{remote:v.remote||"origin",options:{account:v.Account,owner:v.Owner,repository:name}},"Connected to GitHub");
      }catch(e){status.textContent=e.message;return false;}
    }
  });
}

function githubControls(form,kind,choice,owner,name) {
  const details=$("#profileDetails");
  const cloning=kind==="cloneRepository";
  details.insertAdjacentHTML("afterbegin", cloning ?
    `<div class="host-controls"><button class="secondary-button" type="button" id="browseGithub">Browse GitHub</button><select aria-label="GitHub repository" id="githubRepos" class="hidden"></select><small role="status"></small></div>` :
    `<label class="host-controls">Destination<select name="destination"><option value="connect">Connect existing repository</option><option value="host">Create new on GitHub…</option></select></label>`);
  const controls=$(".host-controls",form);
  let page=1;
  if(cloning){
    const picker=$("#githubRepos"), browse=$("#browseGithub");
    picker.onchange=()=>{
      if(!picker.value)return;
      [owner.value,name.value]=picker.value.split("/");
      name.dispatchEvent(new Event("input",{bubbles:true}));
    };
    browse.onclick=async()=>{
      const id=choice.value;
      const status=$("small",controls);
      browse.disabled=true;
      try{
        const repos=await github("list",id,{Page:page});
        if(choice.value!==id)return;
        picker.classList.remove("hidden");
        for(const repo of repos)picker.add(new Option(repo.full_name,repo.full_name));
        page++;
        browse.textContent="Load more";
        browse.hidden=repos.length<50;
        status.textContent=picker.length===1?"No accessible repositories.":"";
      }catch(e){status.textContent=e.message;}
      finally{browse.disabled=false;}
    };
  }
  return (p,reset)=>{
    const enabled=githubProfile(p);
    controls.classList.toggle("hidden",!enabled);
    if(cloning && reset){
      page=1;
      $("#githubRepos").replaceChildren(new Option("Select repository",""));
      $("#githubRepos").classList.add("hidden");
      $("#browseGithub").hidden=false;
      $("#browseGithub").textContent="Browse GitHub";
      $("small",controls).textContent="";
    }
    if(cloning)return false;
    form.elements.destination.disabled=!enabled;
    if(reset)form.elements.destination.value="connect";
    const hosting=enabled&&form.elements.destination.value==="host";
    $("#modalSubmit").textContent=kind==="remote"?(hosting?"Review publication":"Connect remote"):(hosting?"Create locally and review…":"Create repository");
    return hosting;
  };
}

function setupProfileForm(kind, draft={}, selected="") {
  const form=$("#modalBody form");
  const url=form.elements.URL || form.elements.url;
  form.insertAdjacentHTML("afterbegin",`<div class="field full"><label for="profileChoice">Account</label><div class="path-control"><select id="profileChoice" name="Account" class="settings-select"><option value="">${kind==="createRepository"?"Local only":"Custom URL · system Git"}</option>${profileOptions(selected)}</select><button type="button" class="secondary-button" id="addProfile">Add account</button></div></div>
    <div class="field full" id="profileDetails"><label>Owner or group</label><input name="Owner">
    ${kind==="createRepository"?"":"<label>Repository name</label><input name='Repository'>"}
    <small id="profilePreview"></small></div>`);
  const choice=form.elements.Account;
  if(kind==="remote" && !selected)choice.value=state.app.Assignments?.[state.app.repository.path]||"";
  if(kind!=="remote" && !selected && state.app.Accounts?.some(p=>p.ID===state.app.preferences.defaultAccount))choice.value=state.app.preferences.defaultAccount;
  const owner=form.elements.Owner;
  const name=form.elements.Repository || form.elements.name;
  for(const [key,val] of Object.entries(draft)){
    const input=form.elements[key];
    if(input && key!=="Account") {
      if(input.type==="checkbox")input.checked=val;
      else input.value=val;
    }
  }
  $("#addProfile").onclick=()=>{
    const saved=Object.fromEntries(new FormData(form));
    for(const el of form.querySelectorAll("input[type=checkbox]"))saved[el.name]=el.checked;
    addAccount(id=>kind==="remote"?commands["new-remote"](null,saved,id):dialogs[kind](saved,id));
  };
  const updateHosting=githubControls(form,kind,choice,owner,name);
  if(kind==="remote"&&!name.value)name.value=state.app.repository.name;
  function preview(reset){
    const p=state.app.Accounts?.find(item=>item.ID===choice.value);
    const hosting=updateHosting(p,reset);
    $("#profileDetails").classList.toggle("hidden",!p);
    owner.required=!!p;
    if(form.elements.Repository)name.required=!!p;
    if(url){url.disabled=!!p;url.closest(".field").classList.toggle("hidden",!!p);}
    if(!p)return;
    if(reset)owner.value=p.Owner;
    $("#profilePreview").textContent=(p.Protocol==="ssh"?"ssh://git@":"https://")+p.Host+"/"+owner.value+"/"+(name.value||"repository")+".git"+(hosting?" · Review visibility before creating on GitHub.":kind==="cloneRepository"?"":" · Links an existing remote. No hosted repository is created.");
  }
  choice.onchange=()=>preview(true);
  form.addEventListener("input",()=>preview(false));
  preview(true);
}

const dialogs = {
  openRepository() {
    showModal({
      title: "Open a repository",
      body: `<form class="form-grid"><div class="field"><label>Repository directory</label><div class="path-control"><input name="path" id="openRepoPath" required placeholder="/home/you/projects/repository"><button type="button" class="secondary-button" data-pick="#openRepoPath">Browse</button></div><small>Choose any directory inside an existing Git worktree.</small></div></form>`,
      submit: "Open repository",
      onSubmit: (v) => openPath(v.path),
    });
  },
  cloneRepository(draft={}, selected="") {
    showModal({
      title: "Clone a repository",
      wide: true,
      body: `<form class="form-grid two">${field("URL", "Repository URL", "", { required: true, full: true, placeholder: "https://github.com/owner/repository.git" })}<div class="field full"><label>Destination directory</label><div class="path-control"><input name="Path" id="clonePath" required placeholder="/home/you/projects/repository"><button type="button" class="secondary-button" data-pick="#clonePath">Browse</button></div><small>Select the final repository directory, not only its parent folder.</small></div>${field("Branch", "Branch (optional)")}${field("Depth", "Shallow clone depth", "", { type: "number" })}<div class="field inline full"><label><input type="checkbox" name="RecurseSubmodules" value="true"> Initialize submodules recursively</label></div></form>`,
      submit: "Clone",
      onSubmit: async (v) => {
        setBusy(true, "Cloning repository…");
        try {
          await remoteOperation("/api/repositories/clone", {
            method: "POST",
            body: {
              Account:v.Account, Owner:v.Owner, Repository:v.Repository,
              URL: v.URL,
              Path: v.Path,
              Branch: v.Branch,
              Depth: Number(v.Depth) || 0,
              RecurseSubmodules: v.RecurseSubmodules === "true",
            },
          });
          state.history = [];
          await refresh({ quiet: true, preserveSelection: false });
          setRepositoryManagerVisible(false);
          toast("Repository cloned", v.Path);
          return true;
        } catch (e) {
          if (e.code === "GIT_REMOTE_AUTH") await handleGitOperationError(e);
          else toast("Clone failed", e.message, "error");
          return false;
        } finally {
          setBusy(false);
        }
      },
    });
    setupProfileForm("cloneRepository",draft,selected);
  },
  createRepository(draft={}, selected="") {
    showModal({
      title: "Create a repository",
      wide: true,
      body: `<form class="form-grid two"><div class="field full"><label>Parent directory</label><div class="path-control"><input name="path" id="createPath" required placeholder="/home/you/projects"><button type="button" class="secondary-button" data-pick="#createPath">Browse</button></div></div>${field("name", "Repository name", "", { required: true })}${field("initialBranch", "Initial branch", state.app.preferences.initialBranch || "main", { required: true })}<div class="field inline"><label><input type="checkbox" name="readme" value="true" checked> Add README</label></div><div class="field inline"><label><input type="checkbox" name="addIgnore" value="true"> Add basic .gitignore</label></div><div class="field full"><label>License text (optional)</label><textarea name="licenseText" rows="4" placeholder="Paste license text"></textarea></div></form>`,
      submit: "Create repository",
      onSubmit: async (v) => {
        setBusy(true, "Creating repository…");
        try {
          await api("/api/repositories/create", {
            method: "POST",
            body: {
              Account:v.destination==="host"?"":v.Account, Owner:v.Owner,
              path: v.path,
              name: v.name,
              initialBranch: v.initialBranch,
              readme: v.readme === "true",
              gitignore:
                v.addIgnore === "true"
                  ? "# Build outputs\nbin/\ndist/\n.env\n"
                  : "",
              licenseText: v.licenseText,
            },
          });
          state.history = [];
          await refresh({ quiet: true, preserveSelection: false });
          setRepositoryManagerVisible(false);
          toast("Repository created", v.name);
          if(v.destination==="host"){confirmHosting(v);return false;}
          return true;
        } catch (e) {
          toast("Creation failed", e.message, "error");
          return false;
        } finally {
          setBusy(false);
        }
      },
    });
    setupProfileForm("createRepository",draft,selected);
  },
  newBranch(target = state.app.repository.branch) {
    showModal({
      title: "Create a branch",
      body: `<form class="form-grid">${field("ref", "Branch name", "", { required: true })}${field("target", "Start point", target, { help: "Branch, tag, or commit. Leave blank to use HEAD." })}</form>`,
      submit: "Create and switch",
      onSubmit: (v) => perform("branch-create", v, "Branch created"),
    });
  },
  renameBranch() {
    showModal({
      title: "Rename current branch",
      body: `<form class="form-grid">${field("ref", "New branch name", state.app.repository.branch, { required: true })}</form>`,
      submit: "Rename",
      onSubmit: (v) => perform("branch-rename", v, "Branch renamed"),
    });
  },
  deleteBranch() {
    showModal({
      title: "Delete a branch",
      body: `<form class="form-grid">${field("ref", "Branch name", "", { required: true })}<label><input type="checkbox" name="force" value="true"> Force deletion even if unmerged</label></form>`,
      submit: "Delete branch",
      danger: true,
      onSubmit: (v) =>
        perform(
          "branch-delete",
          { ref: v.ref, force: v.force === "true" },
          "Branch deleted",
        ),
    });
  },
  merge() {
    showModal({
      title: "Merge into current branch",
      body: `<div class="notice">The selected branch will be merged into <b>${html(state.app.repository.branch)}</b>.</div><form class="form-grid">${field("ref", "Branch to merge", "", { required: true })}<div class="field"><label>Merge strategy</label><select name="mode"><option value="">Default</option><option value="no-ff">Always create merge commit</option><option value="squash">Squash changes without committing</option></select></div></form>`,
      submit: "Merge",
      onSubmit: (v) => perform("merge", v, "Merge completed"),
    });
  },
  rebase() {
    showModal({
      title: "Rebase current branch",
      body: `<div class="notice warning">Rebase rewrites commits. Avoid rebasing shared history unless your team expects it.</div><form class="form-grid">${field("ref", "Rebase onto", "", { required: true })}</form>`,
      submit: "Start rebase",
      onSubmit: (v) => perform("rebase", v, "Rebase completed"),
    });
  },
  editCommitMessage(commit) {
    const { path: repository, branch, head } = state.app.repository;
    const rewrite = commit.oid === head
      ? "Saving replaces the latest commit."
      : "Saving rewrites this commit and its descendants. GitDesk keeps a local recovery branch.";
    showModal({
      eyebrow: "",
      title: "Edit commit message",
      wide: true,
      body: `<form class="form-grid" id="editCommitMessageForm">
          <div class="field"><label for="editCommitTitle">Summary</label>
            <textarea id="editCommitTitle" name="title" rows="2" maxlength="200" required>\n${html(commit.subject)}</textarea></div>
          <div class="field"><label for="editCommitDescription">Description (optional)</label>
            <textarea id="editCommitDescription" name="description" rows="9">\n${html(commit.body?.trimEnd() || "")}</textarea></div>
          <p class="notice warning">${rewrite} Updating any affected commits on the remote requires a separate force push with lease.</p>
        </form>`,
      submit: "Save message",
      onSubmit: ({ title, description }, form) => {
        const summary = title.replace(/\s*[\r\n]+\s*/g, " ").trim();
        if (!summary) {
          const input = $("#editCommitTitle", form);
          input.value = "";
          input.reportValidity();
          return false;
        }
        const body = description.trim();
        const message = body ? `${summary}\n\n${body}` : summary;
        return perform("amend-message", { ref: commit.oid, message, options: { repository, branch, head } }, "Commit message updated");
      },
    });
  },
  cherryPick(ref = "") {
    const destinations = ref
      ? state.app.repository.branches.filter((branch) => !branch.remote && !branch.current)
      : [];
    showModal({
      title: "Cherry-pick a commit",
      body: ref
        ? `<p>GitDesk will switch to the destination branch and apply commit <code>${html(shortOID(ref))}</code> there.</p>
          ${destinations.length ? `<form class="form-grid"><div class="field">
            <label for="cherryPickTarget">Destination branch</label>
            <select id="cherryPickTarget" name="target" required>
              <option value="">Choose a local branch</option>
              ${destinations.map(({ name }) => `<option value="${html(name)}">${html(name)}</option>`).join("")}
            </select>
          </div></form>` : '<p class="notice">Create another local branch before cherry-picking from History.</p>'}`
        : `<form class="form-grid">${field("ref", "Commit SHA or reference", "", { required: true })}</form>`,
      submit: ref ? "Switch and cherry-pick" : "Cherry-pick",
      onSubmit: async (values) => {
        const ok = await perform("cherry-pick", ref ? { ref, target: values.target } : values, "Commit cherry-picked");
        if (!ok && state.app?.repository?.operation === "cherry-pick") {
          closeModal();
          $('[data-tab="changes"]').click();
        }
        return ok;
      },
    });
    if (ref && !destinations.length) $("#modalSubmit").disabled = true;
  },
  reset(ref = "") {
    showModal({
      title: "Reset branch to commit",
      body: `<div class="notice warning">Hard reset permanently replaces tracked working-tree changes. Use mixed or soft unless you specifically need a clean tree.</div><form class="form-grid">${field("ref", "Commit SHA or reference", ref, { required: true })}<div class="field"><label>Reset mode</label><select name="mode"><option value="soft">Soft — keep index and files</option><option value="mixed" selected>Mixed — reset index, keep files</option><option value="keep">Keep — preserve conflicting local changes</option><option value="hard">Hard — replace index and files</option></select></div></form>`,
      submit: "Reset branch",
      danger: true,
      onSubmit: (v) => perform("reset", v, "Branch reset"),
    });
  },
  settings(highlight = "") {
    const p = state.app.preferences;
    if (!$("#modalLayer").classList.contains("hidden")) closeModal();
    accountPage(false,true);
    const page=$("#settingsPage");
    page.innerHTML = `<form class="settings-layout" id="settingsForm">
        <aside class="settings-nav" aria-label="Settings sections">
          <button type="button" class="settings-nav-item active" data-settings-section="appearance">${icon("settings")}<span><strong>Appearance</strong><small>Theme and surface</small></span></button>
          <button type="button" class="settings-nav-item" data-settings-section="diff">${icon("panel-left-close")}<span><strong>Diff</strong><small>Layout and review</small></span></button>
          <button type="button" class="settings-nav-item" data-settings-section="git">${icon("git-branch")}<span><strong>Git behavior</strong><small>Pull and confirmations</small></span></button>
          <button type="button" class="settings-nav-item" data-settings-section="auth">${icon("settings")}<span><strong>Accounts</strong><small>Profiles and access</small></span></button>
          <button type="button" class="settings-nav-item" data-settings-section="identity">${icon("git-branch")}<span><strong>Git identity</strong><small>Commit name and email</small></span></button>
          <button type="button" class="settings-nav-item" data-settings-section="advanced">${icon("terminal")}<span><strong>Advanced</strong><small>Git diagnostics</small></span></button>
          <button type="button" class="settings-nav-item" data-settings-section="tools">${icon("terminal")}<span><strong>External tools</strong><small>Editor, terminal, Copilot</small></span></button>
        </aside>
        <div class="settings-panels">
          <section class="settings-panel active" data-settings-panel="appearance">
            <div class="settings-heading"><h3>Appearance</h3><p>Choose how GitDesk looks on this device.</p></div>
            <div class="settings-card">
              <div class="settings-card-copy"><strong>Theme</strong><small>Use the app’s dark, light, or system theme.</small></div>
              <select name="theme" class="settings-select" aria-label="Theme"><option value="dark" ${p.theme === "dark" ? "selected" : ""}>Dark</option><option value="light" ${p.theme === "light" ? "selected" : ""}>Light</option><option value="system" ${p.theme === "system" ? "selected" : ""}>System</option></select>
            </div>
          </section>
          <section class="settings-panel" data-settings-panel="diff">
            <div class="settings-heading"><h3>Diff</h3><p>Set the default review format for the main and branch-comparison windows.</p></div>
            <div class="settings-card">
              <div class="settings-card-copy"><strong>Layout</strong><small>Choose between one-column or side-by-side changes.</small></div>
              <select name="diffMode" class="settings-select" aria-label="Diff layout"><option value="unified" ${p.diffMode === "unified" ? "selected" : ""}>Unified</option><option value="split" ${p.diffMode === "split" ? "selected" : ""}>Side by side</option></select>
            </div>
            <div class="settings-card">
              <div class="settings-card-copy"><strong>Context lines</strong><small>Unchanged lines shown around each change.</small></div>
              <select name="diffContext" class="settings-select" aria-label="Default diff context"><option value="0" ${p.diffContext === 0 ? "selected" : ""}>0 lines</option><option value="1" ${p.diffContext === 1 ? "selected" : ""}>1 line</option><option value="3" ${(p.diffContext ?? 3) === 3 ? "selected" : ""}>3 lines</option><option value="5" ${p.diffContext === 5 ? "selected" : ""}>5 lines</option><option value="10" ${p.diffContext === 10 ? "selected" : ""}>10 lines</option><option value="20" ${p.diffContext === 20 ? "selected" : ""}>20 lines</option><option value="50" ${p.diffContext === 50 ? "selected" : ""}>50 lines</option><option value="100" ${p.diffContext === 100 ? "selected" : ""}>100 lines</option><option value="999999" ${p.diffContext === 999999 ? "selected" : ""}>Full file</option></select>
            </div>
            <label class="settings-card settings-toggle"><span class="settings-card-copy"><strong>Wrap long lines</strong><small>Keep wide source lines inside the diff pane.</small></span><input type="checkbox" name="wrapDiff" value="true" ${p.wrapDiff !== false ? "checked" : ""}><span class="toggle-track" aria-hidden="true"></span></label>
            <label class="settings-card settings-toggle"><span class="settings-card-copy"><strong>Hide whitespace-only changes</strong><small>Ignore indentation and spacing-only edits in diffs.</small></span><input type="checkbox" name="hideWhitespace" value="true" ${p.hideWhitespace ? "checked" : ""}><span class="toggle-track" aria-hidden="true"></span></label>
          </section>
          <section class="settings-panel" data-settings-panel="git">
            <div class="settings-heading"><h3>Git behavior</h3><p>Choose defaults and safety confirmations for Git operations.</p></div>
            <div class="settings-card">
              <div class="settings-card-copy"><strong>Pull strategy</strong><small>Used when pulling or updating from the default branch.</small></div>
              <select name="defaultPullRebase" class="settings-select" aria-label="Default pull strategy"><option value="false" ${p.defaultPullRebase ? "" : "selected"}>Merge</option><option value="true" ${p.defaultPullRebase ? "selected" : ""}>Rebase</option></select>
            </div>
            <label class="settings-card settings-toggle"><span class="settings-card-copy"><strong>Confirm discarded changes</strong><small>Ask before restoring or deleting local edits.</small></span><input type="checkbox" name="confirmDiscard" value="true" ${p.confirmDiscard ? "checked" : ""}><span class="toggle-track" aria-hidden="true"></span></label>
            <label class="settings-card settings-toggle"><span class="settings-card-copy"><strong>Confirm force pushes</strong><small>Require review before replacing remote history.</small></span><input type="checkbox" name="confirmForcePush" value="true" ${p.confirmForcePush ? "checked" : ""}><span class="toggle-track" aria-hidden="true"></span></label>
            <label class="settings-card settings-field"><strong>Initial branch for new repositories</strong><input name="initialBranch" value="${html(p.initialBranch || "main")}" required></label>
          </section>
          <section class="settings-panel" data-settings-panel="auth">
            <div class="settings-heading"><h3>Accounts</h3><p>Manage sign-in and repository assignments across GitDesk.</p></div>
            <div class="settings-card"><div class="settings-card-copy"><strong>${state.app.repository ? accountBadge(state.app.repository.path) : "No repository selected"}</strong><small>${html(state.app.repository?.name || "Accounts are available before opening a project.")}</small></div><button type="button" class="primary-button" data-command="accounts">Manage accounts</button></div>
            <label class="settings-card"><strong>Default for create and clone</strong><select class="settings-select" name="defaultAccount"><option value="">Ask each time</option>${profileOptions(p.defaultAccount)}</select></label>
            ${(state.app.Accounts||[]).map(p=>`<div class="settings-card"><strong>${html(p.Name)}</strong><span>${html(p.User+" · "+p.Host)}</span></div>`).join("")}
          </section>
          <section class="settings-panel" data-settings-panel="identity">
            <div class="settings-heading"><h3>Git identity</h3><p>Author details for future commits. Signing in to a remote does not change these values.</p></div>
            <select id="identityScope" aria-label="Identity scope" class="settings-select"><option value="">Global · all repositories</option>${state.app.repository?`<option value="${html(state.app.repository.path)}">This repository · ${html(state.app.repository.name)}</option>`:""}</select>
            <label class="field">Author name<input id="identityName" autocomplete="off"></label>
            <label class="field">Author email<input id="identityEmail" autocomplete="off"></label>
            <button type="button" class="secondary-button" id="identitySave">Apply Git identity</button>
            <small role="status" id="identityStatus">Changes apply separately from GitDesk settings.</small>
          </section>
          <section class="settings-panel" data-settings-panel="advanced">
            <div class="settings-heading"><h3>Git diagnostics</h3><p>System configuration for this device</p></div>
            <div class="settings-card"><strong>Git version</strong>${html(state.app.gitVersion)}</div>
            <div class="settings-card"><strong>Git executable</strong><small id="gitExecutable"></small></div>
            <div class="settings-card"><strong>SSH</strong><small id="agentStatus"></small></div>
            <div class="settings-card"><strong>Global credential helper</strong><span id="helperInfo">Checking…</span></div>
            <div class="settings-card"><strong>Platform</strong>${html(state.app.platform)}</div>
          </section>
          <section class="settings-panel" data-settings-panel="tools">
            <div class="settings-heading"><h3>External tools</h3><p>Configure commands used by Repository and file actions.</p></div>
            <div class="settings-card settings-field"><div class="settings-card-copy"><strong>Editor command</strong><small>Launch this command for Open in editor.</small></div><input name="editor" value="${html(p.editor || "")}" placeholder="code" autocomplete="off"></div>
            <div class="settings-card settings-field"><div class="settings-card-copy"><strong>Terminal command</strong><small>Launch this command at the repository root.</small></div><input name="terminal" value="${html(p.terminal || "")}" placeholder="gnome-terminal" autocomplete="off"></div>
            <div class="settings-card settings-field"><div class="settings-card-copy"><strong>GitHub Copilot CLI path</strong><small>Required for Draft with AI.</small></div><input name="copilotPath" value="${html(p.copilotPath || "")}" placeholder="/path/to/copilot" aria-label="GitHub Copilot CLI path" autocomplete="off" spellcheck="false"></div>
          </section>
        </div>
        <footer><button type="button" id="resetSettings" class="secondary-button">Discard changes</button>
          <button class="primary-button" type="submit">Save settings</button></footer>
      </form>`;
    const form=$("#settingsForm");
    $("#resetSettings").onclick=()=>dialogs.settings();
    form.onsubmit = async event => {
        event.preventDefault();
        const v=Object.fromEntries(new FormData(form));
        const save=$("button[type=submit]",form);
        save.disabled=true;
        try {
          const preferences = {
            defaultAccount:v.defaultAccount,
            initialBranch:v.initialBranch.trim() || "main",
            theme: v.theme,
            diffMode: v.diffMode,
            editor: v.editor,
            terminal: v.terminal,
            copilotPath: v.copilotPath.trim(),
            wrapDiff: v.wrapDiff === "true",
            hideWhitespace: v.hideWhitespace === "true",
            diffContext: Number(v.diffContext ?? 3),
            confirmDiscard: v.confirmDiscard === "true",
            confirmForcePush: v.confirmForcePush === "true",
            defaultPullRebase: v.defaultPullRebase === "true",
          };
          await api("/api/preferences", { method: "POST", body: preferences });
          state.app.preferences = preferences;
          state.diffContext = String(preferences.diffContext);
          applyTheme();
          const target =
            document.getElementById(state.currentDiffTarget) || $("#diffView");
          if (state.currentDiff) renderDiff(state.currentDiff, target, target?.dataset.diffNotice);
          toast("Settings saved");
          return true;
        } catch (e) {
          toast("Could not save settings", e.message, "error");
          return false;
        } finally {
          save.disabled=false;
        }
    };
    const scope=$("#identityScope"), author=$("#identityName"), email=$("#identityEmail");
    const status=$("#identityStatus"), apply=$("#identitySave"), helper=$("#helperInfo");
    async function identity(save=false) {
      scope.disabled=apply.disabled=author.disabled=email.disabled=true;
      try {
        const info=await api("/api/identity",{method:"POST",loading:false,body:{Path:scope.value,Save:save,Name:author.value,Email:email.value}});
        author.value=info.name;
        email.value=info.email;
        helper.textContent=info.helper || "No global helper configured";
        if(helper.isConnected){
          $("#gitExecutable").textContent=info.binary;
          $("#agentStatus").textContent=info.agent;
        }
        status.textContent=save?"Git identity updated.":scope.value?"Local overrides only. Blank fields inherit Git defaults.":"Applies to all repositories without local overrides.";
      } catch(e) {status.textContent=e.message;helper.textContent="Unavailable";}
      finally {scope.disabled=apply.disabled=author.disabled=email.disabled=false;}
    }
    scope.onchange=()=>identity();
    apply.onclick=()=>identity(true);
    identity();
    for (const button of $$("[data-settings-section]", page)) {
      button.addEventListener("click", () => {
        $$("[data-settings-section]", page).forEach((item) =>
          item.classList.toggle("active", item === button));
        $$("[data-settings-panel]", page).forEach((panel) =>
          panel.classList.toggle("active", panel.dataset.settingsPanel === button.dataset.settingsSection));
        $(".settings-panels", page)?.scrollTo({ top: 0, behavior: "smooth" });
      });
    }
    if (highlight) {
      $('[data-settings-section="tools"]', page).click();
      const input = $(`input[name="${highlight}"]`, page);
      input.closest(".settings-card").classList.add("highlight");
      setTimeout(() => input.isConnected && input.focus(), 60);
    }
  },
  patchEditor() {
    if (!state.selectedFile) return;
    const current = state.selectedFile;
    const staged = current.view === "all" ? isIndexChanged(current) && !isWorktreeChanged(current) : current.staged;
    api(
      `/api/diff?${new URLSearchParams({ path: current.path, staged: String(staged) })}`,
    )
      .then((data) => {
        if (data.notice) throw new Error(data.notice);
        showModal({
          title: "Apply a partial patch",
          wide: true,
          body: `<div class="notice">Edit this ${staged ? "staged" : "working-tree"} patch to keep only the hunks you want. Git will recount hunk sizes before applying it.</div><form class="form-grid"><div class="field"><label>Patch</label><textarea name="patch" rows="20" style="font-family:var(--mono)">${html(data.diff)}</textarea></div><div class="field"><label>Apply to</label><select name="mode">${staged ? '<option value="unstage">Unstage from staging area</option>' : '<option value="staged">Staging area</option><option value="reverse">Reverse from working tree</option>'}</select></div></form>`,
          submit: "Apply patch",
          onSubmit: (v) => perform("apply-patch", v, "Patch applied"),
        });
      })
      .catch((e) => toast("Unable to load patch", e.message, "error"));
  },
};

let drawerTransition;

function openDrawer(tab = "branches") {
  clearTimeout(drawerTransition);
  window.gitdeskMotion.finishContentChange($("#drawerContent"));
  if (!state.app?.repository) {
    toast("Open a repository first", "Repository tools need an active Git worktree.", "error");
    return;
  }
  const layer = $("#drawerLayer");
  if (layer.matches(":not(.hidden, .motion-closing)")) {
    switchDrawerTab(tab);
    return;
  }
  state.drawer = tab;
  renderDrawer();
  window.gitdeskMotion.openOverlay(layer);
}
function closeDrawer() {
  clearTimeout(drawerTransition);
  window.gitdeskMotion.finishContentChange($("#drawerContent"));
  window.gitdeskMotion.closeOverlay($("#drawerLayer"), 330);
}

function switchDrawerTab(tab) {
  const content = $("#drawerContent");
  clearTimeout(drawerTransition);
  if (tab === state.drawer) {
    window.gitdeskMotion.finishContentChange(content);
    return;
  }
  const replace = () => {
    state.drawer = tab;
    renderDrawer();
    content.scrollTop = 0;
    window.gitdeskMotion.finishContentChange(content, true);
  };
  if (window.gitdeskMotion.reduced) {
    replace();
    return;
  }
  window.gitdeskMotion.beginContentChange(content);
  drawerTransition = setTimeout(replace, 85);
}

function renderDrawer() {
  const tabs = [
    ["branches", "Branches"],
    ["stashes", "Stashes"],
    ["tags", "Tags"],
    ["worktrees", "Worktrees"],
    ["remotes", "Remotes"],
  ];
  $("#drawerTabs").innerHTML = tabs
    .map(
      ([id, label]) =>
        `<button class="drawer-tab ${state.drawer === id ? "active" : ""}" data-drawer-tab="${id}">${label}</button>`,
    )
    .join("");
  const repo = state.app.repository,
    content = $("#drawerContent");
  if (state.drawer === "branches")
    content.innerHTML = `<div style="display:flex;justify-content:flex-end;margin-bottom:12px"><button class="primary-button" data-command="new-branch">New branch</button></div>${repo.branches.map((b) => `<div class="tool-card">${icon("git-branch", "selector-icon")}<div class="tool-card-main"><strong>${html(b.name)} ${b.current ? `<span class="checkmark">${icon("check")}</span>` : ""}</strong><small>${html(b.upstream || shortOID(b.oid))}${b.ahead ? ` · ↑${b.ahead}` : ""}${b.behind ? ` · ↓${b.behind}` : ""}</small></div><div class="tool-card-actions">${!b.current && !b.remote ? `<button class="secondary-button" data-switch-branch="${html(b.name)}">Switch</button>` : ""}${b.remote ? `<button class="secondary-button" data-command="new-branch" data-start="${html(b.name)}">Track</button>` : ""}</div></div>`).join("")}`;
  else if (state.drawer === "stashes")
    content.innerHTML = `<div class="notice" style="margin-bottom:12px">Branch-local stashes stay saved until you explicitly preview and restore or discard them.</div><div style="display:flex;justify-content:flex-end;margin-bottom:12px"><button class="primary-button" data-command="stash">Stash changes</button></div>${repo.stashes.length ? repo.stashes.map((s) => `<div class="tool-card">${icon("archive", "selector-icon")}<div class="tool-card-main"><strong>${html(s.auto ? `Saved changes for ${s.branch}` : s.subject)}</strong><small>${s.branch ? `${html(s.branch)} · ` : ""}${s.auto ? "Branch-local" : "Manual stash"} · ${html(relativeDate(s.date))}</small></div><div class="tool-card-actions">${s.auto ? (s.branch === repo.branch ? `<button class="secondary-button" data-view-branch-stash data-ref="${html(s.ref)}">Preview</button>` : "") : `<button class="primary-button" data-view-manual-stash data-ref="${html(s.ref)}">View & restore</button><button class="danger-button" data-tool-action="stash-drop" data-ref="${html(s.ref)}">Drop</button>`}</div></div>`).join("") : '<div class="tool-empty">No stashed changes.</div>'}`;
  else if (state.drawer === "tags")
    content.innerHTML = `<div style="display:flex;justify-content:flex-end;margin-bottom:12px"><button class="primary-button" data-command="new-tag">New tag</button></div>${repo.tags.length ? repo.tags.map((t) => `<div class="tool-card"><span class="badge added">T</span><div class="tool-card-main"><strong>${html(t.name)}</strong><small>${html(t.subject || shortOID(t.oid))} · ${html(relativeDate(t.date))}</small></div><div class="tool-card-actions"><button class="secondary-button" data-tool-action="tag-push" data-ref="${html(t.name)}">Push</button><button class="danger-button" data-tool-action="tag-delete" data-ref="${html(t.name)}">Delete</button></div></div>`).join("") : '<div class="tool-empty">No tags.</div>'}`;
  else if (state.drawer === "worktrees")
    content.innerHTML = `<div style="display:flex;justify-content:flex-end;gap:7px;margin-bottom:12px"><button class="secondary-button" data-tool-action="worktree-prune">Prune stale</button><button class="primary-button" data-command="new-worktree">New worktree</button></div>${repo.worktrees.map((w) => `<div class="tool-card">${icon("tree", "selector-icon")}<div class="tool-card-main"><strong>${html(w.branch || `Detached ${shortOID(w.head)}`)}</strong><small>${html(w.path)}${w.locked ? ` · locked: ${html(w.locked)}` : ""}</small></div><div class="tool-card-actions">${w.path !== repo.path ? `<button class="secondary-button" data-open-path="${html(w.path)}">Open</button><button class="secondary-button" data-command="move-worktree" data-path="${html(w.path)}">Move</button><button class="danger-button" data-tool-action="worktree-remove" data-path="${html(w.path)}">Remove</button>` : ""}</div></div>`).join("")}`;
  else if (state.drawer === "remotes")
    content.innerHTML = `<div style="display:flex;justify-content:flex-end;margin-bottom:12px"><button class="primary-button" data-command="new-remote">Add remote</button></div>${repo.remotes.length ? repo.remotes.map((r) => `<div class="tool-card">${icon("repository", "selector-icon")}<div class="tool-card-main"><strong>${html(r.name)}</strong><small>${html(r.fetch)}</small></div><div class="tool-card-actions"><button class="secondary-button" data-tool-action="fetch" data-remote="${html(r.name)}">Fetch</button><button class="secondary-button" data-command="edit-remote" data-remote="${html(r.name)}" data-url="${html(r.fetch)}">Edit</button><button class="danger-button" data-tool-action="remote-delete" data-remote="${html(r.name)}">Delete</button></div></div>`).join("") : '<div class="tool-empty">No remotes configured.</div>'}`;
}

const commands = {
  "repository-picker": (e) => repositoryPopover(e.currentTarget),
  "branch-picker": (e) => branchPopover(e.currentTarget),
  refresh: () => refresh({ preserveSelection: true }),
  "repository-tools": () => state.app?.repository && openDrawer("branches"),
  "repository-lock": () => showIndexLockRecovery({ manual: true }),
  "shortcut-help": () => shortcutHelp(),
  "open-remote": () =>
    perform("open-remote", {}, `Opened ${hostLabel(state.app?.repository?.provider)}`, {
      refreshState: false,
    }),
  "update-default": () => updateFromDefaultDialog(),
  "manage-repositories": () => accountPage(false),
  accounts: () => { closeModal(); accountPage(true); },
  "switch-manager": () => accountPage(!state.accountsOpen),
  "add-account": () => addAccount(),
  "close-repository-manager": () => {
    setRepositoryManagerVisible(false);
    $('[data-command="repository-picker"]').focus();
  },
  "new-window": () => {
    if (!window.open("/new-window", "_blank", "popup=yes,width=1440,height=900,resizable=yes")) {
      toast("Unable to open a new window", "Allow pop-up windows for GitDesk and try again.", "error");
    }
  },
  relaunch: () => {
    if (state.busy) {
      toast("GitDesk is busy", "Wait for the current operation to finish before relaunching.", "error");
      return;
    }
    const native = window.webkit?.messageHandlers?.gitdesk;
    if (native) native.postMessage("relaunch");
    else window.location.reload();
  },
  "open-repository": () => dialogs.openRepository(),
  "open-github-create": () => perform("open-github-create", {}, "Opened GitHub", { refreshState: false }),
  "clone-repository": () => dialogs.cloneRepository(),
  "create-repository": () => dialogs.createRepository(),
  "new-branch": (event) => dialogs.newBranch(event?.currentTarget?.dataset.start || undefined),
  "rename-branch": () => dialogs.renameBranch(),
  "delete-branch": () => dialogs.deleteBranch(),
  merge: () => dialogs.merge(),
  rebase: () => dialogs.rebase(),
  stash: () => {
    const repo = state.app?.repository;
    if (!repo?.hasChanges) {
      toast("No changes to stash");
      return;
    }
    if (repo.branch === "(detached)") {
      return perform("stash-save", { includeNew: true }, "Changes stashed");
    }
    return perform("branch-stash-save", {}, `Changes saved for ${repo.branch}`);
  },
  settings: () => dialogs.settings(),
  about: () =>
    showModal({
      eyebrow: "GITDESK",
      title: `GitDesk ${state.app?.version || ""}`,
      body: `<div class="notice">A visual Git client built with Go and WebKitGTK.</div><div class="list-box" style="margin-top:12px"><div class="list-box-row"><span>Platform</span><code style="margin-left:auto">${html(state.app?.platform || "")}</code></div><div class="list-box-row"><span>Git</span><code style="margin-left:auto">${html(state.app?.gitVersion || "")}</code></div><div class="list-box-row"><span>Lucide icons 1.65.0</span><a href="/assets/lucide-license.txt" target="_blank" rel="noopener" style="margin-left:auto">ISC / MIT license</a></div></div>`,
      submit: "Close",
      onSubmit: () => true,
    }),
  "patch-editor": () => dialogs.patchEditor(),
  "show-changes": () => $('[data-tab="changes"]').click(),
  "show-history": () => $('[data-tab="history"]').click(),
  "diff-unified": () => setDiffMode("unified"),
  "diff-split": () => setDiffMode("split"),
  "toggle-wrap": async () => {
    if (!state.app) return;
    const preferences = {
      ...state.app.preferences,
      wrapDiff: state.app.preferences.wrapDiff === false,
    };
    try {
      await api("/api/preferences", { method: "POST", body: preferences });
      state.app.preferences = preferences;
      applyTheme();
      const target =
        document.getElementById(state.currentDiffTarget) || $("#diffView");
      if (state.currentDiff) renderDiff(state.currentDiff, target, target?.dataset.diffNotice);
    } catch (error) {
      toast("Could not change line wrapping", error.message, "error");
    }
  },
  "toggle-commit-pane": () => {
    if (!$(".commit-inspector", $("#commitDetail"))) return;
    state.commitPaneCollapsed = !state.commitPaneCollapsed;
    storageSet(
      "gitdesk-commit-pane-collapsed",
      state.commitPaneCollapsed ? "1" : "0",
    );
    applyCommitPaneState();
  },
  "cherry-pick-dialog": () => dialogs.cherryPick(),
  "reset-dialog": () => dialogs.reset(),
  branches: () => openDrawer("branches"),
  stashes: () => openDrawer("stashes"),
  tags: () => openDrawer("tags"),
  worktrees: () => openDrawer("worktrees"),
  remotes: () => openDrawer("remotes"),
  "close-modal": () => closeModal(),
  "close-drawer": () => closeDrawer(),
  "open-selected-file": () => {
    if (!state.selectedFile?.path) return;
    return perform(
      "open-file-editor",
      { path: state.selectedFile.path },
      "File opened in editor",
      { refreshState: false },
    );
  },
  "reveal-selected-file": () => {
    if (!state.selectedFile?.path) return;
    return perform(
      "reveal-file",
      { path: state.selectedFile.path },
      "File revealed",
      { refreshState: false },
    );
  },
  "conflict-ours": async () => {
    const path = state.selectedFile?.path;
    if (!path || !confirm(`Replace ${path} with your current branch version?`))
      return;
    await perform("conflict-use-ours", { path }, "Used current branch version");
  },
  "conflict-theirs": async () => {
    const path = state.selectedFile?.path;
    if (!path || !confirm(`Replace ${path} with the incoming version?`)) return;
    await perform("conflict-use-theirs", { path }, "Used incoming version");
  },
  "conflict-resolved": async () => {
    const path = state.selectedFile?.path;
    if (!path) return;
    await perform("conflict-mark-resolved", { path }, "Conflict marked resolved");
  },
  "toggle-diff-stage": () => {
    if (state.selectedFile) {
      const file = state.selectedFile;
      const views = ["all", ...(isIndexChanged(file) ? ["staged"] : []), ...(isWorktreeChanged(file) ? ["working"] : [])];
      file.view = views[(views.indexOf(file.view || "all") + 1) % views.length];
      loadDiff(state.selectedFile);
    }
  },
  "select-all-lines": () => selectAllDiffLines(),
  "clear-selected-lines": () => clearSelectedDiffLines(),
  "apply-selected-lines": async () => {
    if (!state.selectedDiffLines.size)
      return toast("Select changed lines", "Click or drag across changed line numbers first.", "error");
    await applyLineSelectionImmediately();
  },
  "refresh-history": () => {
    state.historyQuery = $("#historySearch").value.trim();
    loadHistory(true);
  },
  fetch: () => perform("fetch", {}, "Fetch completed"),
  pull: () =>
    perform(
      "pull",
      { mode: state.app.preferences.defaultPullRebase ? "rebase" : "" },
      "Pull completed",
    ),
  push: () =>
    perform("push", {}, "Push completed", { refreshHistory: true }),
  sync: async () => {
    const r = state.app.repository;
    if (!r.remotes.length)
      return commands["new-remote"]();
    const action = syncActionForRepository(r);
    if (action === "publish-branch")
      return perform(
        "branch-publish",
        {
          ref: r.branch,
          remote: r.upstreamGone
            ? r.upstream.split("/")[0]
            : r.remotes[0].name,
        },
        "Branch published",
        { refreshHistory: true },
      );
    if (action === "diverged") return showDivergedBranchRecovery(r);
    if (action === "pull")
      return perform(
        "pull",
        { mode: state.app.preferences.defaultPullRebase ? "rebase" : "" },
        "Pull completed",
      );
    if (action === "push")
      return perform("push", {}, "Push completed", { refreshHistory: true });
    return perform("fetch", {}, "Fetch completed");
  },
  "operation-continue": () =>
    perform(
      "operation-continue",
      { ref: state.app.repository.operation },
      "Operation continued",
    ),
  "operation-abort": () =>
    perform(
      "operation-abort",
      { ref: state.app.repository.operation },
      "Operation aborted",
    ),
  "undo-commit": () => {
    if (!state.app.repository?.canUndoCommit)
      return toast("Nothing to undo", "The latest commit is already pushed.", "error");
    return perform("undo-commit", {}, "Last local commit undone");
  },
  "submodule-update": () =>
    perform("submodule-update", {}, "Submodules updated"),
  "lfs-pull": () => perform("lfs-pull", {}, "Git LFS objects downloaded"),
  "open-editor": () =>
    perform("open-editor", {}, "Editor opened", { refreshState: false }),
  "open-terminal": () =>
    perform("open-terminal", {}, "Terminal opened", { refreshState: false }),
  "open-folder": () =>
    perform("open-folder", {}, "File manager opened", {
      refreshState: false,
    }),
  "close-popover": () => closePopover(),
  palette: commandPalette,
  compare: () => {
    const repository = state.app.repository;
    const locals = repository.branches.filter((branch) => !branch.remote);
    const defaultBranch = repository.defaultBranch || locals.find((branch) => !branch.current)?.name || repository.branch;
    const options = (selected) => locals
      .map((branch) => `<option value="${html(branch.name)}" ${branch.name === selected ? "selected" : ""}>${html(branch.name)}${branch.current ? " · current" : ""}</option>`)
      .join("");
    showModal({
      title: "Open branch review",
      wide: true,
      body: `<div class="branch-review-intro"><span class="branch-review-icon">${icon("git-pull-request")}</span><div><strong>Review branch changes in a dedicated window</strong><p>Navigate a file tree, mark files as viewed, switch between unified and side-by-side diffs, change context, and inspect unique commits without leaving your workspace.</p></div></div><form class="form-grid two"><div class="field"><label>Base branch</label><select name="base">${options(defaultBranch)}</select><small>The branch you want to merge into.</small></div><div class="field"><label>Compare branch</label><select name="head">${options(repository.branch)}</select><small>The branch whose changes you want to review.</small></div></form>`,
      submit: "Open review window",
      onSubmit: (values) => {
        if (!values.base || !values.head) {
          toast("Choose two branches", "A base and compare branch are required.", "error");
          return false;
        }
        if (values.base === values.head) {
          toast("Choose different branches", "The base and compare branch cannot be the same.", "error");
          return false;
        }
        const query = new URLSearchParams({ base: values.base, head: values.head });
        const review = window.open(
          `compare?${query}`,
          `gitdesk-branch-review-${Date.now()}`,
          "popup=yes,width=1500,height=920,resizable=yes,scrollbars=no",
        );
        if (!review) {
          toast("Review window was blocked", "Allow pop-up windows for GitDesk and try again.", "error");
          return false;
        }
        closeModal();
        review.focus?.();
        return false;
      },
    });
  },
  "new-tag": () =>
    showModal({
      title: "Create a tag",
      body: `<form class="form-grid">${field("ref", "Tag name", "", { required: true })}${field("target", "Target", "HEAD", { required: true })}${field("message", "Annotation (optional)")}</form>`,
      submit: "Create tag",
      onSubmit: (v) => perform("tag-create", v, "Tag created"),
    }),
  "new-worktree": () =>
    showModal({
      title: "Create a worktree",
      body: `<form class="form-grid"><div class="field"><label>Directory</label><div class="path-control"><input name="path" id="worktreePath" required><button type="button" class="secondary-button" data-pick="#worktreePath">Browse</button></div></div>${field("ref", "Branch or new branch name", "", { required: true })}<label><input type="checkbox" name="newBranch" value="true"> Create a new branch</label></form>`,
      submit: "Create worktree",
      onSubmit: (v) =>
        perform(
          "worktree-add",
          {
            path: v.path,
            ref: v.ref,
            options: { newBranch: String(v.newBranch === "true") },
          },
          "Worktree created",
        ),
    }),
  "move-worktree": (e) =>
    showModal({
      title: "Move worktree",
      body: `<form class="form-grid">${field("path", "Current path", e.currentTarget.dataset.path, { required: true })}<div class="field"><label>New path</label><div class="path-control"><input name="target" id="moveWorktreePath" required><button type="button" class="secondary-button" data-pick="#moveWorktreePath">Browse</button></div></div></form>`,
      submit: "Move worktree",
      onSubmit: (v) => perform("worktree-move", v, "Worktree moved"),
    }),
  "new-remote": (_,draft={},selected="") => {
    showModal({
      title: "Connect or publish",
      body: `<form class="form-grid">${field("remote", "Name", "origin", { required: true })}${field("url", "Remote URL", "", { required: true })}</form>`,
      submit: "Add remote",
      onSubmit: (v) => v.destination==="host" ? (confirmHosting(v),false) : perform("remote-add", v.Account ? {remote:v.remote,options:{account:v.Account,owner:v.Owner,repository:v.Repository}} : {remote:v.remote,url:v.url}, "Remote added"),
    });
    setupProfileForm("remote",draft,selected);
  },
  "edit-remote": (e) =>
    showModal({
      title: "Edit remote URL",
      body: `<form class="form-grid">${field("remote", "Name", e.currentTarget.dataset.remote, { required: true })}${field("url", "Remote URL", e.currentTarget.dataset.url, { required: true })}</form>`,
      submit: "Save remote",
      onSubmit: (v) => perform("remote-set-url", v, "Remote updated"),
    }),
  "pull-options": () =>
    showModal({
      title: "Pull from remote",
      body: `<form class="form-grid">${field("remote", "Remote", state.app.repository.remotes[0]?.name || "origin")}${field("ref", "Branch", state.app.repository.branch)}<div class="field"><label>Strategy</label><select name="mode"><option value="">Merge when necessary</option><option value="rebase">Rebase local commits</option><option value="ff-only">Fast-forward only</option></select></div></form>`,
      submit: "Pull",
      onSubmit: (v) => perform("pull", v, "Pull completed"),
    }),
  "push-options": () =>
    showModal({
      title: "Push to remote",
      body: `<form class="form-grid">${field("remote", "Remote", state.app.repository.remotes[0]?.name || "origin")}${field("ref", "Branch", state.app.repository.branch)}<label><input type="checkbox" name="force" value="true"> Force with lease (safer force push)</label></form>`,
      submit: "Push",
      onSubmit: (v) => {
        if (v.force === "true") return reviewForcePush(v);
        return perform("push", { remote: v.remote, ref: v.ref }, "Push completed");
      },
    }),
  "squash-commits": () =>
    showModal({
      title: "Squash recent commits",
      body: `<div class="notice warning">This rewrites the current branch. GitDesk creates a dated recovery branch before changing history.</div><form class="form-grid">${field("mode", "Number of recent commits", "2", { type: "number", required: true })}${field("message", "New commit message", "", { required: true })}</form>`,
      submit: "Squash commits",
      danger: true,
      onSubmit: (v) => perform("squash-last", v, "Commits squashed"),
    }),
  "reorder-commits": () =>
    showModal({
      title: "Reorder recent commits",
      wide: true,
      body: `<div class="notice warning">Enter the commits to replay in the desired oldest-to-newest order. The working tree must be clean. GitDesk creates a recovery branch first.</div><form class="form-grid"><div class="field"><label>Commit SHAs, one per line</label><textarea name="refs" rows="10" required placeholder="oldest commit SHA\nnext commit SHA\nnewest commit SHA"></textarea></div></form>`,
      submit: "Rewrite history",
      danger: true,
      onSubmit: (v) =>
        perform(
          "reorder-commits",
          { refs: v.refs.split(/\s+/).filter(Boolean) },
          "Commits reordered",
        ),
    }),
};

async function applyLineSelectionImmediately(wholeHunks = false) {
  if (!state.selectedFile || state.currentDiffTarget !== "diffView") {
    toast("Select a changed file", "Open its current diff before changing the staged lines.", "error");
    return false;
  }
  const review = state.selectedFile?.view === "all" && state.workingReview
    ? reviewSelection(wholeHunks) : null;
  const patch = review?.patch ?? selectedLinesPatch();
  if (!patch) return false;
  const unstage = review ? review.unstage : !!state.selectedFile?.staged;
  return perform(
    "apply-patch",
    {
      patch,
      mode: unstage ? "unstage" : "staged",
      ...(review ? { options: { reviewFingerprint: state.workingReview.fingerprint } } : {}),
    },
    unstage ? "Line unstaged" : "Line staged",
    { notify: false },
  );
}

async function setDiffMode(mode) {
  if (!state.app || !["unified", "split"].includes(mode)) return;
  if (state.app.preferences.diffMode === mode) return;
  const preferences = { ...state.app.preferences, diffMode: mode };
  try {
    await api("/api/preferences", { method: "POST", body: preferences });
    state.app.preferences = preferences;
    applyTheme();
    const target =
      document.getElementById(state.currentDiffTarget) || $("#diffView");
    const { scrollTop, scrollLeft } = target;
    renderDiff(state.currentDiff, target, target?.dataset.diffNotice);
    target.scrollTop = scrollTop;
    target.scrollLeft = scrollLeft;
    window.gitdeskMotion.enterDiffLayout(target, mode);
  } catch (error) {
    toast("Could not change diff layout", error.message, "error");
  }
}

function commandPalette() {
  if ($("#modalLayer:not(.hidden, .motion-closing), #drawerLayer:not(.hidden, .motion-closing)")) return;
  const entries = [
    ["open-repository", "Open repository"],
    ["clone-repository", "Clone repository"],
    ["manage-repositories", "Manage repositories"],
    ["accounts", "Manage accounts"],
    ["create-repository", "Create repository"],
    ["refresh", "Refresh repository"],
    ["repository-lock", "Inspect repository lock"],
    ["new-branch", "Create branch"],
    ["merge", "Merge branch"],
    ["rebase", "Rebase branch"],
    ["pull-options", "Pull options"],
    ["push-options", "Push options"],
    ["update-default", "Update from default branch"],
    ["open-remote", "View repository on remote"],
    ["stash", "Stash changes"],
    ["undo-commit", "Undo last commit"],
    ["toggle-wrap", "Toggle diff line wrapping"],
    ["cherry-pick-dialog", "Cherry-pick commit"],
    ["reset-dialog", "Reset branch"],
    ["squash-commits", "Squash recent commits"],
    ["reorder-commits", "Reorder recent commits"],
    ["branches", "Manage branches"],
    ["stashes", "Manage stashes"],
    ["tags", "Manage tags"],
    ["worktrees", "Manage worktrees"],
    ["remotes", "Manage remotes"],
    ["submodule-update", "Update submodules"],
    ["lfs-pull", "Pull Git LFS objects"],
    ["shortcut-help", "Keyboard shortcuts"],
    ["settings", "Settings"],
  ];
  const independent = new Set([
    "open-repository",
    "clone-repository",
    "manage-repositories",
    "accounts",
    "create-repository",
    "shortcut-help",
    "settings",
  ]);
  const hasRepository = !!workspaceRepository();
  openPopover(
    $(".command-button"),
    `<div class="popover-search"><input id="commandFilter" placeholder="Type a command"></div><div id="commandItems">${entries.map(([id, label]) => `<button class="popover-item" data-command="${id}" data-filter-value="${label.toLowerCase()}" ${!hasRepository && !independent.has(id) ? "disabled" : ""}>${html(label)}</button>`).join("")}</div>`,
    Math.min(390, window.innerWidth - 16),
    { palette: true },
  );
  $("#commandFilter").focus({ preventScroll: true });
}

document.addEventListener("click", async (event) => {
  if (event.target.closest("#diffContextLines")) {
    openDiffContext(contextButton);
    return;
  }
  const contextOption = event.target.closest("[data-context-lines]");
  if (contextOption) {
    closePopover();
    contextButton.focus({ preventScroll: true });
    setDiffContext(contextOption.dataset.contextLines);
    return;
  }
  const command = event.target.closest("[data-command]");
  if (command) {
    const name = command.dataset.command;
    if (
      name !== "repository-picker" &&
      name !== "branch-picker" &&
      name !== "palette" &&
      !command.classList.contains("menu-trigger")
    )
      closePopover();
    if (commands[name]) {
      event.preventDefault();
      commands[name]({ ...event, currentTarget: command });
      return;
    }
  }
  const menu = event.target.closest("[data-menu]");
  if (menu) {
    if (state.popoverAnchor !== menu) applicationMenu(menu, menu.dataset.menu);
    return;
  }
  const diffLayout = event.target.closest("[data-diff-layout]");
  if (diffLayout) {
    await setDiffMode(diffLayout.dataset.diffLayout);
    return;
  }
  const lineSelect = event.target.closest("[data-diff-select]");
  if (lineSelect) {
    event.preventDefault();
    event.stopPropagation();
    if (state.busy) return;
    const index = Number(lineSelect.dataset.diffSelect);
    state.selectedDiffLines.clear();
    setDiffLineSelection(index, true, false);
    syncDiffSelectionUI();
    await applyLineSelectionImmediately();
    return;
  }
  const hunkSelect = event.target.closest("[data-diff-hunk]");
  if (hunkSelect) {
    event.preventDefault();
    event.stopPropagation();
    if (state.busy) return;
    state.selectedDiffLines.clear();
    const hunkIndex = Number(hunkSelect.dataset.diffHunk);
    for (const line of selectableLinesForHunk(hunkIndex)) state.selectedDiffLines.add(line.index);
    syncDiffSelectionUI();
    await applyLineSelectionImmediately(true);
    return;
  }
  const fileStageToggle = event.target.closest(".file-stage-toggle");
  if (fileStageToggle) {
    event.preventDefault();
    event.stopPropagation();
    const path = fileStageToggle.dataset.stagePath;
    const file = state.app?.repository?.files.find((item) => item.path === path);
    if (!file) return;
    const stageState = fileStageState(file);
    const action = stageState === "full" ? "unstage" : "stage";
    fileRowMarkup.delete(fileStageToggle.closest(".file-row"));
    syncStageToggle(fileStageToggle, stageState, {
      path,
      pending: true,
      title: action === "stage" ? `Staging ${path}…` : `Unstaging ${path}…`,
    });
    const completed = await perform(
      action,
      { paths: [path] },
      action === "stage" ? "File staged" : "File unstaged",
    );
    if (!completed) renderFiles(state.app?.repository?.files || [], true);
    return;
  }
  const bulkStageToggle = event.target.closest("#toggleAll");
  if (bulkStageToggle) {
    event.preventDefault();
    event.stopPropagation();
    const files = visibleChangedFiles().filter((file) => !pinnedFilePath(file));
    if (!files.length) return;
    const stageState = bulkStageState(files);
    const action = stageState === "full" ? "unstage" : "stage";
    const paths = action === "unstage"
      ? files.filter(isIndexChanged).map((file) => file.path)
      : files.filter(isWorktreeChanged).map((file) => file.path);
    if (!paths.length) return;
    syncStageToggle(bulkStageToggle, stageState, {
      pending: true,
      title: action === "stage" ? "Staging visible files…" : "Unstaging visible files…",
    });
    const completed = await perform(
      action,
      { paths },
      action === "stage" ? "Visible changes staged" : "Visible files unstaged",
    );
    if (!completed) renderFiles(state.app?.repository?.files || [], true);
    return;
  }
  const open = event.target.closest("[data-open-path]");
  if (open) {
    event.preventDefault();
    if (state.busy) return;
    if (open.closest("#repositoryManager") && open.dataset.openPath === state.app?.repository?.path) {
      commands["close-repository-manager"]();
    } else {
      await openPath(open.dataset.openPath);
    }
    return;
  }
  const remove = event.target.closest("[data-remove-path]");
  if (remove) {
    event.stopPropagation();
    if (state.busy) return;
    const inManager = !!remove.closest("#repositoryManager");
    setBusy(true, "Removing repository from list…");
    try {
      await api("/api/repositories/remove", {
        method: "POST",
        body: { path: remove.dataset.removePath },
      });
      await refresh({ quiet: true });
      if (inManager) $("#repositoryManagerFilter").focus();
    } catch (error) {
      toast("Could not remove repository", error.message, "error");
    } finally {
      setBusy(false);
    }
    return;
  }
  if (event.target.closest("#cycleFileScope")) {
    const scope = pendingFileScope?.scope ?? state.fileScope;
    changeFileScope(fileScopes[scope].next, true);
    return;
  }
  if (event.target.closest("#overviewConflictChip")) {
    const scope = pendingFileScope?.scope ?? state.fileScope;
    changeFileScope(scope === "conflicted" ? "all" : "conflicted");
    return;
  }
  if (event.target.closest("#clearFileFilter")) {
    state.fileFilter = "";
    $("#fileFilter").value = "";
    renderFiles(state.app?.repository?.files || [], true);
    $("#fileFilter").focus();
    return;
  }
  const filePin = event.target.closest("[data-file-pin]");
  if (filePin) {
    await toggleFilePin(filePin.dataset.filePin, filePin);
    return;
  }
  const fileMenu = event.target.closest("[data-file-menu]");
  if (fileMenu) {
    openFileActions(fileMenu);
    return;
  }
  const file = event.target.closest("[data-file]");
  if (file && !event.target.closest(".file-stage-toggle")) {
    loadDiff({ path: file.dataset.file });
    return;
  }
  const fileAction = event.target.closest("[data-file-action]");
  if (fileAction) {
    closePopover();
    const { fileAction: name, path } = fileAction.dataset;
    if (name === "pin") {
      await toggleFilePin(path);
      return;
    }
    if (name === "patch") {
      state.selectedFile = { path };
      loadDiff(state.selectedFile).then(() => dialogs.patchEditor());
      return;
    }
    if (name === "open") {
      await perform("open-file-editor", { path }, "File opened in editor", {
        refreshState: false,
      });
      return;
    }
    if (name === "reveal") {
      await perform("reveal-file", { path }, "File revealed", {
        refreshState: false,
      });
      return;
    }
    if (name === "copy-path") {
      await copyText(path);
      toast("Path copied", path);
      return;
    }
    if (name === "ignore-path" || name === "ignore-extension") {
      await perform(name, { path }, "Ignore rule added");
      return;
    }
    if (["conflict-ours", "conflict-theirs", "conflict-resolved"].includes(name)) {
      const action =
        name === "conflict-ours"
          ? "conflict-use-ours"
          : name === "conflict-theirs"
            ? "conflict-use-theirs"
            : "conflict-mark-resolved";
      const label =
        name === "conflict-ours"
          ? "Used current branch version"
          : name === "conflict-theirs"
            ? "Used incoming version"
            : "Conflict marked resolved";
      if (
        name !== "conflict-resolved" &&
        !confirm(
          `Replace ${path} with the ${name === "conflict-ours" ? "current branch" : "incoming"} version?`,
        )
      )
        return;
      await perform(action, { path }, label);
      return;
    }
    if (
      name === "discard" &&
      state.app.preferences.confirmDiscard &&
      !confirm(`Discard tracked working changes in ${path}?`)
    )
      return;
    await perform(
      name,
      { paths: [path] },
      name === "discard"
        ? "Changes discarded"
        : name === "stage"
          ? "File staged"
          : "File unstaged",
    );
    return;
  }
  const branch = event.target.closest("[data-switch-branch]");
  if (branch) {
    closePopover();
    const target = branch.dataset.switchBranch;
    const repo = state.app?.repository;
    const allChangesPinned = repo?.files?.length > 0 && repo.files.every(pinnedFilePath);
    if (repo?.hasChanges && !allChangesPinned) showBranchSwitchChoice(target);
    else await perform("branch-switch", { ref: target, mode: allChangesPinned ? "bring" : "" }, "Branch switched");
    return;
  }
  if (event.target.closest("#viewBranchStashButton")) {
    const repo = state.app?.repository;
    const firstStash = repo && repo.branch !== "(detached)" &&
      repo.stashes?.find((stash) => stash.branch === repo.branch);
    setBranchStashListVisible(true, !!firstStash);
    if (firstStash) await showBranchStashPreview(firstStash.ref);
    return;
  }
  if (event.target.closest("#backFromBranchStashes")) {
    $('[data-tab="changes"]').click();
    const view = $("#viewBranchStashButton");
    if (!$("#branchStashBanner").classList.contains("hidden")) view.focus();
    else $('[data-tab="changes"]').focus();
    return;
  }
  const branchStash = event.target.closest("[data-view-branch-stash]");
  if (branchStash) {
    await showBranchStashPreview(branchStash.dataset.ref);
    return;
  }
  const manualStash = event.target.closest("[data-view-manual-stash]");
  if (manualStash) {
    await showBranchStashPreview(manualStash.dataset.ref);
    return;
  }
  const branchStashFile = event.target.closest("[data-branch-stash-file]");
  if (branchStashFile) {
    await showBranchStashFile(branchStashFile.dataset.ref, branchStashFile.dataset.branchStashFile);
    return;
  }
  const stashAction = event.target.closest("[data-branch-stash-action],[data-manual-stash-action]");
  if (stashAction) {
    const { ref, branchStashAction, manualStashAction } = stashAction.dataset;
    const restore = (branchStashAction || manualStashAction) === "restore";
    if (!restore && !confirm("Permanently discard this stash?")) return;
    const action = branchStashAction
      ? (restore ? "branch-stash-restore" : "branch-stash-discard")
      : (restore ? "stash-restore" : "stash-drop");
    const ok = await perform(action, {
      ref, options: { stashOID: state.selectedBranchStash?.oid, stageRestored: String(restore) },
    }, restore ? "Saved changes restored" : "Stash discarded");
    if (ok && restore) {
      if (!state.branchStashListOpen) finishStashAction();
      const changes = $('[data-tab="changes"]');
      changes.click();
      changes.focus({ preventScroll: true });
    } else if (ok) finishStashAction();
    return;
  }
  const bulk = event.target.closest("[data-bulk-action]");
  if (bulk) {
    closePopover();
    const action = bulk.dataset.bulkAction;
    if (action === "stash-all") commands.stash();
    else if (action === "discard-all") {
      if (confirm("Discard all uncommitted changes? Tracked files will be restored and new files will be moved to Trash."))
        await perform("discard-all", {}, "All changes discarded");
    } else await perform(action, {}, action === "stage-all" ? "All changes staged" : "All changes unstaged");
    return;
  }
  const lineAction = event.target.closest("[data-line-action]");
  if (lineAction) {
    closePopover();
    if (lineAction.dataset.lineAction === "apply") commands["apply-selected-lines"]();
    else if (confirm("Discard the selected lines from the working tree?")) {
      if (state.currentParsedDiff?.lines.some((line) => state.selectedDiffLines.has(line.index) && lineIsStaged(line))) {
        toast("Unstage these lines first", "Staged lines cannot be discarded through the working-tree line action.", "error");
        return;
      }
      const patch = selectedLinesPatch();
      if (patch) await perform("apply-patch", {
        patch, mode: "reverse",
        ...(state.workingReview ? { options: { reviewFingerprint: state.workingReview.fingerprint } } : {}),
      }, "Selected lines discarded");
    }
    return;
  }
  const commitAction = event.target.closest("[data-commit-action]");
  if (commitAction) {
    closePopover();
    const { commitAction: action, ref } = commitAction.dataset;
    if (action === "edit-message") {
      const commit = state.history.find((entry) => entry.oid === ref);
      if (!commit) return toast("Commit is no longer in History", "Select the commit again.", "error");
      dialogs.editCommitMessage(commit);
    } else if (action === "revert") await perform("revert-commit", { ref }, "Commit reverted");
    else if (action === "create-branch") dialogs.newBranch(ref);
    else if (action === "create-tag")
      showModal({
        title: "Create a tag",
        body: `<form class="form-grid">${field("ref", "Tag name", "", { required: true })}${field("target", "Target", ref, { required: true })}${field("message", "Annotation (optional)")}</form>`,
        submit: "Create tag",
        onSubmit: (v) => perform("tag-create", v, "Tag created"),
      });
    else if (action === "cherry-pick") dialogs.cherryPick(ref);
    else if (action === "copy-sha") {
      try {
        await copyText(ref);
        toast("SHA copied", shortOID(ref));
      } catch (error) {
        toast("Could not copy SHA", error.message, "error");
      }
    }
    return;
  }
  const commit = event.target.closest("[data-commit]");
  if (commit) {
    await selectHistoryCommit(commit.dataset.commit, event);
    return;
  }
  const commitFile = event.target.closest("[data-commit-file]");
  if (commitFile) {
    showCommitFile(commitFile.dataset.ref, commitFile.dataset.commitFile);
    return;
  }
  const rangeFile = event.target.closest("[data-range-file]");
  if (rangeFile) {
    await showRangeFile(
      rangeFile.dataset.from,
      rangeFile.dataset.to,
      rangeFile.dataset.rangeFile,
    );
    return;
  }
  const historyAction = event.target.closest("[data-history-action]");
  if (historyAction) {
    const name = historyAction.dataset.historyAction,
      ref = historyAction.dataset.ref;
    if (name === "copy-sha") {
      await copyText(ref);
      toast("Commit SHA copied", shortOID(ref));
    } else if (name === "reset") dialogs.reset(ref);
    else perform(name, { ref }, "Commit reverted");
    return;
  }
  const tool = event.target.closest("[data-tool-action]");
  if (tool) {
    const d = tool.dataset;
    if (
      (d.toolAction === "stash-drop" ||
        d.toolAction === "tag-delete" ||
        d.toolAction === "remote-delete" ||
        d.toolAction === "worktree-remove") &&
      !confirm("This operation cannot be undone easily. Continue?")
    )
      return;
    await perform(
      d.toolAction,
      { ref: d.ref || "", remote: d.remote || "", path: d.path || "" },
      "Operation completed",
    );
    return;
  }
  const drawerTab = event.target.closest("[data-drawer-tab]");
  if (drawerTab) {
    switchDrawerTab(drawerTab.dataset.drawerTab);
    return;
  }
  const picker = event.target.closest("[data-pick]");
  if (picker) {
    chooseDirectory(picker.dataset.pick);
    return;
  }
  if (!event.target.closest("#popover")) closePopover();
});

document.addEventListener("contextmenu", (event) => {
  const row = event.target.closest("[data-commit]");
  if (row) {
    const commit = state.history.find((item) => item.oid === row.dataset.commit);
    if (!commit) return;
    event.preventDefault();
    state.selectedCommit = commit.oid;
    state.selectedCommits = [commit.oid];
    state.historyAnchor = commit.oid;
    state.selectedRange = null;
    syncHistorySelection();
    commitContextMenu(commit, event.clientX, event.clientY);
    return;
  }
  const fileMenu = event.target.closest("#fileList .file-row")?.querySelector("[data-file-menu]");
  if (fileMenu) {
    event.preventDefault();
    openFileActions(fileMenu, event);
    return;
  }
  if (state.app?.repository?.files.length && event.target.closest("[data-changes-menu], #fileList")) {
    event.preventDefault();
    changesContextMenu(event.clientX, event.clientY);
    return;
  }
  const diffLine = event.target.closest("[data-diff-line]");
  if (diffLine) {
    event.preventDefault();
    const index = Number(diffLine.dataset.diffLine);
    if (!state.selectedDiffLines.has(index)) {
      state.selectedDiffLines.clear();
      setDiffLineSelection(index, true);
    }
    diffLineContextMenu(event.clientX, event.clientY);
  }
});

document.addEventListener("pointerdown", (event) => {
  const lineNumber = event.target.closest(".line-no, .split-no");
  const line = lineNumber?.closest("[data-diff-line]");
  if (!line || event.button !== 0) return;
  event.preventDefault();
  const index = Number(line.dataset.diffLine);
  const selected = !state.selectedDiffLines.has(index);
  state.diffDragSelection = selected;
  state.diffDragLastIndex = index;
  setDiffLineSelection(index, selected);
});

document.addEventListener("pointerover", (event) => {
  if (state.diffDragSelection === null || !(event.buttons & 1)) return;
  const lineNumber = event.target.closest(".line-no, .split-no");
  const line = lineNumber?.closest("[data-diff-line]");
  if (!line) return;
  const index = Number(line.dataset.diffLine);
  if (index === state.diffDragLastIndex) return;
  state.diffDragLastIndex = index;
  setDiffLineSelection(index, state.diffDragSelection);
});

function finishDiffDrag() {
  flushPendingDiffSelectionUI();
  state.diffDragSelection = null;
  state.diffDragLastIndex = null;
}

document.addEventListener("pointerup", finishDiffDrag);
document.addEventListener("pointercancel", finishDiffDrag);

document.addEventListener("input", (event) => {
  if (event.target.id === "repositoryManagerFilter") renderRepositoryManager();
  if (event.target.id === "fileFilter") {
    state.fileFilter = event.target.value;
    renderFiles(state.app?.repository?.files || [], true);
    return;
  }
  if (
    event.target.id === "branchFilter" ||
    event.target.id === "commandFilter"
  ) {
    const q = event.target.value.toLowerCase();
    $$("[data-filter-value]", event.target.closest(".popover")).forEach((n) =>
      n.classList.toggle("hidden", !n.dataset.filterValue.includes(q)),
    );
  }
});

$$("[data-tab]").forEach((tab) =>
  tab.addEventListener("click", () => {
    const returningFromStashes = state.branchStashListOpen;
    if (returningFromStashes) setBranchStashListVisible(false, true);
    cancelContentRequest();
    state.tab = tab.dataset.tab;
    $$("[data-tab]").forEach((item) => {
      const selected = item === tab;
      item.classList.toggle("active", selected);
      item.setAttribute("aria-selected", String(selected));
    });
    window.gitdeskMotion.setVisible($("#changesPanel"), state.tab === "changes");
    window.gitdeskMotion.setVisible($("#historyPanel"), state.tab === "history");
    if (returningFromStashes) {
      const panel = state.tab === "changes" ? $("#changesPanel") : $("#historyPanel");
      window.gitdeskMotion.enter(panel, stashNavigationMotion);
    }
    if (state.tab === "history") {
      $("#stageModeButton").classList.add("hidden");
      $("#conflictToolbar").classList.add("hidden");
      $("#openFileButton").classList.add("hidden");
      $("#revealFileButton").classList.add("hidden");
      $("#partialStageButton").classList.add("hidden");
  $("#lineStageBar")?.classList.add("hidden");
      if (!state.history.length) {
        beginContentRequest("", $("#diffView:not(.hidden)"));
        loadHistory(true);
      } else if (state.selectedCommits.length > 1)
        showCommitRange(state.selectedCommits);
      else if (state.selectedCommit) showCommit(state.selectedCommit);
      else showCommit(state.history[0].oid);
    } else {
      if (state.selectedFile) loadDiff(state.selectedFile, true);
      else {
        $("#stageModeButton").classList.add("hidden");
        $("#conflictToolbar").classList.add("hidden");
        $("#openFileButton").classList.add("hidden");
        $("#revealFileButton").classList.add("hidden");
        $("#partialStageButton").classList.add("hidden");
  $("#lineStageBar")?.classList.add("hidden");
        $("#toggleCommitPaneButton").classList.add("hidden");
        clearWorkingTreeContent();
        $("#contentTitle").textContent = "Select a file";
        $("#contentSubtitle").textContent = "";
        $("#diffStats").innerHTML = "";
      }
    }
  }),
);

function setCommitAmend(selected) {
  $("#commitAmend").setAttribute("aria-pressed", String(selected));
  $("#commitActionLabel").textContent = selected ? "Amend last commit on" : "Commit to";
}

$("#commitAmend").addEventListener("click", (event) => {
  setCommitAmend(event.currentTarget.getAttribute("aria-pressed") !== "true");
});

$("#draftCommit").addEventListener("click", () => {
  if (!state.app?.preferences?.copilotPath) return askForCopilotPath("Set the GitHub Copilot CLI path to use Draft with AI.");
  const repo = state.app?.repository;
  const stagedCount = repo?.files.filter(isIndexChanged).length || 0;
  if (!stagedCount) return toast("No staged changes", "Stage a file before drafting a commit message.", "error");
  const summary = $("#commitSummary");
  const description = $("#commitDescription");
  const originalSummary = summary.value;
  const originalDescription = description.value;
  showModal({
    title: "Draft a commit message",
    submit: "Draft message",
    body: `<div class="commit-draft-dialog">
      <div class="commit-draft-overview">
        <div class="commit-draft-icon" aria-hidden="true">AI</div>
        <div>
          <strong>${stagedCount} staged ${stagedCount === 1 ? "file" : "files"} will be reviewed</strong>
          <p>GitDesk sends the staged patch to Copilot. Release drafts also include committed changes since the previous release. Unstaged changes are excluded.</p>
        </div>
      </div>
      <form>
        <fieldset class="commit-draft-template">
          <legend>Message template</legend>
          <div class="commit-draft-template-options"></div>
          <div class="commit-draft-template-about">
            <small></small>
            <span class="hidden">
              <button type="button" data-template-action="edit">Edit</button>
              <button type="button" data-template-action="delete">Delete</button>
            </span>
          </div>
          <div class="commit-draft-template-editor hidden">
            <div class="field">
              <label for="draftTemplateName">Tag</label>
              <input id="draftTemplateName" maxlength="20" placeholder="DOCS" autocomplete="off">
            </div>
            <div class="field">
              <label for="draftTemplateInstructions">How to write the message</label>
              <textarea id="draftTemplateInstructions" rows="4" maxlength="2000" placeholder="summary: short sentence about what was documented&#10;description: one &quot;-&quot; point per changed page"></textarea>
            </div>
            <div class="commit-draft-template-editor-actions">
              <button type="button" class="secondary-button" data-template-action="cancel">Cancel</button>
              <button type="button" class="primary-button" data-template-action="save">Save template</button>
            </div>
          </div>
        </fieldset>
        <div class="field commit-draft-notes">
          <label for="draftCommitNotes">Additional notes <span>Optional</span></label>
          <textarea id="draftCommitNotes" name="notes" rows="4" maxlength="1000" placeholder="Add context the diff cannot show, such as the reason for the change"></textarea>
          <small>Avoid secrets or other sensitive information. The staged patch may itself contain private code.</small>
        </div>
      </form>
      <div class="commit-draft-footnote">
        <span class="commit-draft-footnote-dot" aria-hidden="true"></span>
        The generated text replaces this form's current draft. No commit is created.
      </div>
    </div>`,
    onSubmit: async ({ template, notes }, form) => {
      const current = state.app?.repository;
      if (current?.path !== repo.path || current.fingerprint !== repo.fingerprint) {
        toast("Repository changed", "Reopen the draft dialog to review the current changes.", "error");
        return false;
      }
      try {
        const draft = await remoteOperation("/api/commit-draft", {
          method: "POST",
          body: { template, notes: notes.trim() },
        });
        if (!form.isConnected || $("#modalLayer").inert) return false;
        const latest = state.app?.repository;
        if (latest?.path !== repo.path || latest.fingerprint !== repo.fingerprint ||
          summary.value !== originalSummary || description.value !== originalDescription) {
          toast("Draft not applied", "The repository or commit form changed while Copilot was working.", "error");
          return false;
        }
        summary.value = draft.summary;
        description.value = draft.description;
        toast("Commit draft ready", "Review and edit it before committing.");
        return true;
      } catch (error) {
        if (form.isConnected && !$("#modalLayer").inert) {
          if (error.code === "COPILOT_PATH") askForCopilotPath(error.message);
          else toast("Could not draft a commit message", error.message, "error");
        }
        return false;
      }
    },
  });
  setupDraftTemplates($(".commit-draft-template", $("#modalBody")));
});

function askForCopilotPath(message) {
  toast("Copilot CLI not configured", message, "error");
  dialogs.settings("copilotPath");
}

const builtinDraftTemplates = {
  fix: ["FIX", "Bug fixes and corrections."],
  feature: ["FEATURE", "New functionality."],
  enhancement: ["ENHANCEMENT", "Improvements to existing work."],
  release: ["RELEASE", "Release notes since the last release tag or [RELEASE] commit, with commit IDs. Copilot can read a copy of all tracked files to find the version."],
};

function setupDraftTemplates(root) {
  const options = $(".commit-draft-template-options", root);
  const about = $(".commit-draft-template-about", root);
  const editor = $(".commit-draft-template-editor", root);
  const nameInput = $("#draftTemplateName", root);
  const instructionsInput = $("#draftTemplateInstructions", root);
  const deleteButton = $('[data-template-action="delete"]', root);
  let editing = "";
  const custom = () => state.app.draftTemplates || [];
  const selected = () => $('input[name="template"]:checked', options)?.value || "fix";
  const selectedCustom = () => custom().find((item) => `custom:${item.name}` === selected());

  const describe = () => {
    const item = selectedCustom();
    $("small", about).textContent = item ? item.instructions : builtinDraftTemplates[selected()][1];
    $("span", about).classList.toggle("hidden", !item);
    deleteButton.textContent = "Delete";
  };
  const chip = (value, name, checked) =>
    `<label><input type="radio" name="template" value="${html(value)}" ${checked ? "checked" : ""}><span>${html(name)}</span></label>`;
  const render = (value) => {
    const values = [...Object.keys(builtinDraftTemplates), ...custom().map((item) => `custom:${item.name}`)];
    const active = values.includes(value) ? value : "fix";
    options.innerHTML =
      Object.entries(builtinDraftTemplates).map(([key, [name]]) => chip(key, name, key === active)).join("") +
      custom().map((item) => chip(`custom:${item.name}`, item.name, `custom:${item.name}` === active)).join("") +
      `<button type="button" data-template-action="new">+ New</button>`;
    describe();
  };
  const openEditor = (item) => {
    editing = item?.name || "";
    nameInput.value = editing;
    instructionsInput.value = item?.instructions || "";
    editor.classList.remove("hidden");
    nameInput.focus();
  };
  const store = async (templates, value) => {
    try {
      state.app.draftTemplates = await api("/api/draft-templates", { method: "POST", body: { templates } });
      editor.classList.add("hidden");
      render(value);
    } catch (error) {
      toast("Could not save the template", error.message, "error");
    }
  };
  const save = () => {
    const item = { name: nameInput.value.trim().toUpperCase(), instructions: instructionsInput.value.trim() };
    const templates = custom().filter((other) => other.name !== editing);
    const index = custom().findIndex((other) => other.name === editing);
    templates.splice(index < 0 ? templates.length : index, 0, item);
    store(templates, `custom:${item.name}`);
  };

  options.addEventListener("change", describe);
  root.addEventListener("click", (event) => {
    const action = event.target.closest("[data-template-action]")?.dataset.templateAction;
    if (action === "new") openEditor();
    else if (action === "edit") openEditor(selectedCustom());
    else if (action === "cancel") editor.classList.add("hidden");
    else if (action === "save") save();
    else if (action === "delete") {
      // A second click confirms, so one slip does not lose a template.
      if (deleteButton.textContent === "Delete") {
        deleteButton.textContent = "Confirm delete";
        return;
      }
      const name = selectedCustom()?.name;
      editor.classList.add("hidden");
      store(custom().filter((item) => item.name !== name), "fix");
    }
  });
  // Enter in the tag field would otherwise submit the form and reload the page.
  nameInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    save();
  });
  render("fix");
}

async function submitCommit(body, summary) {
  if (state.busy) {
    toast("GitDesk is busy", "Wait for the current operation to finish before committing.", "error");
    return false;
  }
  setBusy(true, body.amend ? "Amending commit…" : "Creating commit…");
  try {
    await api("/api/commit", { method: "POST", body });
    $("#commitSummary").value = "";
    $("#commitDescription").value = "";
    setCommitAmend(false);
    toast(body.amend ? "Commit amended" : "Commit created", summary);
    state.history = [];
    await refresh({ quiet: true, preserveSelection: false });
    return true;
  } catch (e) {
    const handled = await handleGitOperationError(e, () =>
      submitCommit(body, summary),
    );
    if (!handled) toast("Commit failed", e.message, "error");
    return false;
  } finally {
    setBusy(false);
  }
}

function moveCommitPanel(panel, from, to, finish, restingBounds = to) {
  window.gitdeskMotion.runSpring(panel, (progress) => {
    const interpolate = (start, end) => start + (end - start) * progress;
    const x = interpolate(from.left, to.left) - restingBounds.left;
    const y = interpolate(from.top, to.top) - restingBounds.top;
    const width = interpolate(from.width, to.width) / restingBounds.width;
    const height = interpolate(from.height, to.height) / restingBounds.height;
    return { transform: `translate(${x}px, ${y}px) scale(${width}, ${height})` };
  }, finish, 440);
}

document.addEventListener("click", (event) => {
  const summary = event.target.closest(".history-commit-summary");
  if (!summary || $(".commit-message-layer") || event.target.closest("[data-history-action]")) return;
  const trigger = $("[data-expand-commit-message]", summary);
  const dock = document.createElement("div");
  const from = summary.getBoundingClientRect();
  dock.style.height = `${from.height}px`;
  summary.before(dock);
  const layer = document.createElement("div");
  layer.className = "commit-message-layer";
  const controls = document.createElement("div");
  controls.className = "commit-message-controls";
  controls.innerHTML = `
    <button type="button" class="icon-button" aria-label="Edit commit message" title="Edit commit message" data-commit-action="edit-message" data-ref="${html(summary.dataset.commitOid)}">
      <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m14 6 4 4M4 20l4.5-1L20 7.5a2.8 2.8 0 0 0-4-4L4.5 15Z" /></svg>
    </button>
    <button type="button" class="icon-button" aria-label="Close commit details">${icon("x")}</button>`;
  const edit = $('[data-commit-action="edit-message"]', controls);
  const close = $("button:last-child", controls);
  summary.append(controls);
  summary.classList.add("commit-box", "commit-editor-expanded", "commit-message-reader");
  summary.setAttribute("role", "dialog");
  summary.setAttribute("aria-label", "Commit details");
  layer.append(summary);
  document.body.append(layer);
  moveCommitPanel(summary, from, summary.getBoundingClientRect());
  close.focus({ preventScroll: true });

  function dismiss() {
    if (layer.inert) return;
    const current = summary.getBoundingClientRect();
    window.gitdeskMotion.cancel(summary);
    const expanded = summary.getBoundingClientRect();
    const target = dock.getBoundingClientRect();
    layer.inert = true;
    const finish = () => {
      controls.remove();
      summary.classList.remove("commit-box", "commit-editor-expanded", "commit-message-reader");
      summary.removeAttribute("role");
      summary.removeAttribute("aria-label");
      dock.replaceWith(summary);
      layer.remove();
      if (trigger.isConnected && !$("#modalLayer:not(.hidden), #drawerLayer:not(.hidden)"))
        trigger.focus({ preventScroll: true });
    };
    if (target.width && target.height) moveCommitPanel(summary, current, target, finish, expanded);
    else finish();
  }
  layer.addEventListener("click", (click) => {
    if (edit.contains(click.target) || click.target === layer || close.contains(click.target) ||
        click.target.closest('[data-history-action]:not([data-history-action="copy-sha"])')) dismiss();
  });
  layer.addEventListener("keydown", (key) => {
    if (layer.inert || key.key !== "Escape") return;
    key.preventDefault();
    key.stopPropagation();
    dismiss();
  });
});

function setCommitEditorExpanded(expanded, animate = true) {
  const form = $("#commitForm");
  if (form.classList.contains("commit-editor-expanded") === expanded) return;
  const panel = $("#commitPanel");
  const from = form.getBoundingClientRect();
  window.gitdeskMotion.cancel(form);
  form.classList.remove("commit-editor-moving");
  panel.style.minHeight = expanded ? `${form.offsetHeight}px` : "";
  form.classList.toggle("commit-editor-expanded", expanded);
  const to = form.getBoundingClientRect();
  if (!animate || !from.width || !from.height || !to.width || !to.height) return;
  if (!expanded) form.classList.add("commit-editor-moving");
  moveCommitPanel(form, from, to, () => form.classList.remove("commit-editor-moving"));
}

$("#commitForm").addEventListener("focusin", (event) => {
  if (event.target.matches("#commitSummary, #commitDescription") && !$("#commitButton").disabled)
    setCommitEditorExpanded(true);
});

$("#commitForm").addEventListener("focusout", (event) => {
  if (!event.currentTarget.contains(event.relatedTarget)) setCommitEditorExpanded(false);
});

$("#commitForm").addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || !event.currentTarget.classList.contains("commit-editor-expanded")) return;
  event.preventDefault();
  event.stopPropagation();
  $('[data-tab="changes"]').focus({ preventScroll: true });
});

$("#commitForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  if ($("#commitButton").disabled) return;
  const summary = $("#commitSummary").value.trim();
  if (!summary) return;
  const amend = $("#commitAmend").getAttribute("aria-pressed") === "true";
  await submitCommit({ summary, description: $("#commitDescription").value, amend }, summary);
});

$("#historyMore").addEventListener("click", () => loadHistory(false));
$("#historySearch").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    state.historyQuery = e.target.value.trim();
    loadHistory(true);
  }
});

const paneSizing = {
  sidebar: {
    property: "--sidebar-width",
    storage: "gitdesk-sidebar-width",
    min: 300,
    max: 540,
    fallback: 360,
  },
  commit: {
    property: "--commit-panel-width",
    storage: "gitdesk-commit-panel-width",
    min: 280,
    max: 520,
    fallback: 340,
  },
};

function currentPaneWidth(type) {
  const config = paneSizing[type];
  if (!config) return 0;
  const value = Number.parseFloat(
    getComputedStyle(document.documentElement).getPropertyValue(config.property),
  );
  return Number.isFinite(value) ? value : config.fallback;
}

function setPaneWidth(type, width, persist = true) {
  const config = paneSizing[type];
  if (!config) return;
  const next = Math.round(Math.max(config.min, Math.min(config.max, width)));
  document.documentElement.style.setProperty(config.property, `${next}px`);
  $$(`[data-resizer="${type}"]`).forEach((handle) =>
    handle.setAttribute("aria-valuenow", String(next)),
  );
  if (persist) storageSet(config.storage, String(next));
}

function adjustSidebar(delta) {
  setPaneWidth("sidebar", currentPaneWidth("sidebar") + delta);
}

function adjustCommitPane(delta) {
  setPaneWidth("commit", currentPaneWidth("commit") + delta);
}

document.addEventListener("pointerdown", (event) => {
  const handle = event.target.closest("[data-resizer]");
  if (!handle || event.button !== 0) return;
  const type = handle.dataset.resizer;
  if (!paneSizing[type]) return;
  if (type === "commit" && state.commitPaneCollapsed) return;
  event.preventDefault();
  event.stopPropagation();
  const startX = event.clientX;
  const startWidth = currentPaneWidth(type);
  state.activeResize = type;
  document.body.classList.add("is-resizing");
  handle.classList.add("active");
  handle.setPointerCapture?.(event.pointerId);

  const move = (moveEvent) => {
    setPaneWidth(type, startWidth + moveEvent.clientX - startX, false);
  };
  const finish = () => {
    document.removeEventListener("pointermove", move);
    document.removeEventListener("pointerup", finish);
    document.removeEventListener("pointercancel", finish);
    document.body.classList.remove("is-resizing");
    handle.classList.remove("active");
    state.activeResize = null;
    setPaneWidth(type, currentPaneWidth(type), true);
  };
  document.addEventListener("pointermove", move);
  document.addEventListener("pointerup", finish);
  document.addEventListener("pointercancel", finish);
});

document.addEventListener("keydown", (event) => {
  const handle = event.target.closest?.("[data-resizer]");
  if (!handle || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
  event.preventDefault();
  event.stopPropagation();
  const delta = event.key === "ArrowLeft" ? -20 : 20;
  if (handle.dataset.resizer === "sidebar") adjustSidebar(delta);
  if (handle.dataset.resizer === "commit") adjustCommitPane(delta);
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if ($("#modalLayer:not(.hidden, .motion-closing)")) closeModal();
    else if ($("#drawerLayer:not(.hidden, .motion-closing)")) closeDrawer();
    else {
      const paletteOpen = $("#popover.command-palette:not(.hidden, .motion-closing)");
      closePopover();
      if (paletteOpen) $(".command-button").focus({ preventScroll: true });
    }
    return;
  }
  if (event.key === "F5") {
    event.preventDefault();
    if (!state.repositoryManagerOpen) refresh({ preserveSelection: true });
    return;
  }
  if (!(event.ctrlKey || event.metaKey)) return;
  const key = event.key.toLowerCase();
  const repo = workspaceRepository();
  if (key === "enter" && repo?.files.some(isIndexChanged)) {
    event.preventDefault();
    $("#commitForm").requestSubmit();
  } else if (key === "k") {
    event.preventDefault();
    commandPalette();
  } else if (key === "o" && !event.shiftKey) {
    event.preventDefault();
    dialogs.openRepository();
  } else if (key === "o" && event.shiftKey) {
    event.preventDefault();
    dialogs.cloneRepository();
  } else if (key === "n" && !event.shiftKey) {
    event.preventDefault();
    dialogs.createRepository();
  } else if (key === "n" && event.shiftKey && repo) {
    event.preventDefault();
    dialogs.newBranch();
  } else if (key === "1" && repo) {
    event.preventDefault();
    $('[data-tab="changes"]').click();
  } else if (key === "2" && repo) {
    event.preventDefault();
    $('[data-tab="history"]').click();
  } else if (key === "p" && event.shiftKey && repo) {
    event.preventDefault();
    commands.pull();
  } else if (key === "p" && repo) {
    event.preventDefault();
    commands.push();
  } else if (key === "b" && event.shiftKey && repo) {
    event.preventDefault();
    commands.compare();
  } else if (key === "b" && repo) {
    event.preventDefault();
    branchPopover($(".branch-selector"));
  } else if (key === "g" && event.shiftKey && repo) {
    event.preventDefault();
    commands["open-remote"]();
  } else if (key === "g" && repo?.files.some(isIndexChanged)) {
    event.preventDefault();
    $('[data-tab="changes"]').click();
    $("#commitSummary").focus();
  } else if (key === "u" && event.shiftKey && repo) {
    event.preventDefault();
    commands["update-default"]();
  } else if (key === "m" && event.shiftKey && repo) {
    event.preventDefault();
    dialogs.merge();
  } else if (key === "s" && event.shiftKey && repo) {
    event.preventDefault();
    commands.stash();
  } else if (key === "r" && event.shiftKey && repo) {
    event.preventDefault();
    dialogs.renameBranch();
  } else if (key === "d" && event.shiftKey && repo) {
    event.preventDefault();
    dialogs.deleteBranch();
  } else if (key === "f" && event.shiftKey && repo) {
    event.preventDefault();
    commands["open-folder"]();
  } else if (key === "a" && event.shiftKey && repo) {
    event.preventDefault();
    commands["open-editor"]();
  } else if (key === "`" && repo) {
    event.preventDefault();
    commands["open-terminal"]();
  } else if (key === ",") {
    event.preventDefault();
    dialogs.settings();
  } else if (key === "8" && repo) {
    event.preventDefault();
    adjustSidebar(-30);
  } else if (key === "9" && repo) {
    event.preventDefault();
    adjustSidebar(30);
  }
});

async function pollFingerprint() {
  const repo = state.app?.repository;
  if (
    !repo ||
    state.busy ||
    state.pollingFingerprint ||
    document.visibilityState === "hidden"
  )
    return;
  state.pollingFingerprint = true;
  try {
    const current = await api("/api/fingerprint");
    if (
      current.path === repo.path &&
      current.fingerprint &&
      current.fingerprint !== repo.fingerprint
    )
      await refresh({ quiet: true, preserveSelection: true });
  } catch {
    // Polling is best effort. Explicit operations surface their own errors.
  } finally {
    state.pollingFingerprint = false;
  }
}

for (const [type, config] of Object.entries(paneSizing)) {
  const saved = Number(storageGet(config.storage));
  if (saved >= config.min && saved <= config.max)
    setPaneWidth(type, saved, false);
}
state.commitPaneCollapsed =
  storageGet("gitdesk-commit-pane-collapsed") === "1";

setInterval(pollFingerprint, 2500);
window.addEventListener("focus", pollFingerprint);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") pollFingerprint();
});

refresh();
