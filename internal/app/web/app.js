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
  currentDiff: "",
  currentDiffTarget: "diffView",
  currentParsedDiff: null,
  selectedDiffLines: new Set(),
  diffSelectionReady: false,
  diffSelectionDOM: null,
  diffSelectionPendingLines: new Set(),
  diffSelectionPendingHunks: new Set(),
  diffSelectionFrame: 0,
  diffDragSelection: null,
  diffDragLastIndex: null,
  diffLoadSequence: 0,
  history: [],
  historySkip: 0,
  historyQuery: "",
  fileFilter: "",
  fileScope: "all",
  drawer: "branches",
  busy: false,
  pollingFingerprint: false,
  cloneRepositories: [],
  pickerResolve: null,
  commitPaneCollapsed: false,
  activeResize: null,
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
  return pieces.join("/") || ".";
};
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
    return true;
  });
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

async function api(path, options = {}) {
  const headers = { Accept: "application/json", ...(options.headers || {}) };
  if (options.body && typeof options.body !== "string") {
    headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(options.body);
  }
  if ((options.method || "GET") !== "GET") headers["X-GitDesk-Token"] = token;
  const response = await fetch(path, { ...options, headers });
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
}

function setBusy(value, message = "") {
  state.busy = value;
  $("#syncButton").disabled = value || !state.app?.repository;
  $("#statusMessage").textContent = message || (value ? "Working…" : "Ready");
  $("#statusIndicator")?.classList.toggle("active", value);
  document.body.classList.toggle("is-busy", value);
}

function toast(title, message = "", type = "success") {
  const node = document.createElement("div");
  node.className = `toast ${type}`;
  node.innerHTML = `<strong>${html(title)}</strong>${message ? `<p>${html(message)}</p>` : ""}`;
  $("#toastStack").append(node);
  setTimeout(() => node.remove(), type === "error" ? 8000 : 3600);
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

async function handleGitOperationError(error, retry) {
  if (error.code === "GIT_INDEX_LOCK") {
    await showIndexLockRecovery({ retry });
    return true;
  }
  if (error.code === "GIT_OPERATION_BUSY") {
    toast("GitDesk is busy", error.message, "error");
    return true;
  }
  return false;
}

function mergeWorkingTreeStatus(status, preserveSelection = true) {
  const current = state.app?.repository;
  if (!current || !status || status.path !== current.path) return false;
  const headChanged = current.head !== status.head;
  const branchChanged = current.branch !== status.branch;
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
    state.history = [];
    state.historySkip = 0;
    state.selectedCommit = null;
    state.selectedCommits = [];
    state.historyAnchor = null;
    state.selectedRange = null;
    state.selectedCommitFile = null;
  }
  renderApp(preserveSelection);
  return true;
}

async function refresh({ quiet = false, preserveSelection = true } = {}) {
  if (!quiet) setBusy(true, "Refreshing repository…");
  try {
    const previous = state.app?.repository;
    const next = await api("/api/state");
    const repository = next?.repository;
    const pathChanged = previous?.path !== repository?.path;
    const branchChanged = previous?.branch !== repository?.branch;
    const headChanged = previous?.head !== repository?.head;
    state.app = next;
    if (pathChanged) {
      state.selectedFile = null;
      state.fileFilter = "";
      state.fileScope = "all";
    }
    if (pathChanged || branchChanged || headChanged) {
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
}

function renderGitHubAccount() {
  const account = state.app?.github || {};
  const connected = !!account.authenticated;
  const displayName = account.name || account.login || "Local Git";
  $("#accountAvatar").textContent = connected ? initials(displayName) : "GH";
  $("#accountName").textContent = displayName;
  $("#accountMeta").textContent = !account.available
    ? "GitHub CLI not installed"
    : connected
      ? `@${account.login || "connected"}`
      : "GitHub CLI not signed in";
  $("#accountPill").classList.toggle("connected", connected);
  $("#welcomeGitHubTitle").textContent = connected
    ? `Continue as ${displayName}`
    : account.available
      ? "Sign in with GitHub CLI"
      : "Connect GitHub CLI";
  $("#welcomeGitHubMeta").textContent = connected
    ? "Browse your repositories and manage pull requests."
    : account.available
      ? "Run gh auth login, then refresh GitDesk."
      : "Install gh to clone your repositories and work with pull requests.";
}

function renderApp(preserveSelection = true) {
  const app = state.app;
  const repo = app?.repository;
  renderGitHubAccount();
  $("#appVersion").textContent = `GitDesk ${app?.version || ""}`;
  $("#welcome").classList.toggle("hidden", !!repo);
  $("#mainView").classList.toggle("hidden", !repo);
  $(".branch-selector").disabled = !repo;
  $("#syncButton").disabled = !repo || state.busy;
  renderRecent(app?.recent || []);
  if (!repo) {
    $("#repositoryName").textContent = "Choose a repository";
    $("#branchName").textContent = "—";
    $("#windowTitle").textContent = "No repository selected";
    $("#openRemoteButton").classList.add("hidden");
    $("#updateDefaultButton").classList.add("hidden");
    $("#createPullRequestButton").classList.add("hidden");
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
  $("#commitAvatar").textContent = initials(repo.name);
  $("#commitAvatar").style.background = `hsl(${avatarHue(repo.name)} 32% 43%)`;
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
  const canCreatePR =
    repo.provider === "github" &&
    !!app.github?.authenticated &&
    !!repo.defaultBranch &&
    repo.branch !== "(detached)" &&
    repo.branch !== repo.defaultBranch;
  $("#createPullRequestButton").classList.toggle("hidden", !canCreatePR);
  const worktrees = repo.worktrees || [];
  $("#worktreeSelector").classList.toggle("hidden", worktrees.length < 2);
  const currentTree = worktrees.find((w) => w.path === repo.path);
  $("#worktreeName").textContent = currentTree?.branch || basename(repo.path);
  $("#changeCount").textContent = repo.files.length;
  $("#overviewAll").textContent = repo.files.length;
  $("#overviewStaged").textContent = repo.stagedCount || 0;
  $("#overviewUnstaged").textContent = repo.unstagedCount || 0;
  $("#overviewConflicts").textContent = repo.conflictCount || 0;
  $("#overviewConflictChip").classList.toggle(
    "hidden",
    !repo.conflictCount,
  );
  $$('[data-file-scope]').forEach((chip) =>
    chip.classList.toggle("active", chip.dataset.fileScope === state.fileScope),
  );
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
  if (state.tab === "history" && !state.history.length) loadHistory(true);
  if (state.tab === "changes" && state.selectedFile && preserveSelection)
    loadDiff(state.selectedFile, true, false);
}

function updateSyncButton(repo) {
  let label = "Fetch origin";
  let meta = "Check for remote commits";
  if (!repo.remotes?.length) label = "Publish repository";
  else if (!repo.upstream || repo.upstreamGone) {
    label = "Publish branch";
    meta = repo.upstreamGone
      ? `Recreate ${repo.upstream}`
      : `Create ${repo.branch} on ${repo.remotes[0]?.name || "remote"}`;
  } else if (repo.behind) {
    label = `Pull ${repo.behind} commit${repo.behind === 1 ? "" : "s"}`;
    meta = `Update from ${repo.upstream}`;
  } else if (repo.ahead) {
    label = `Push ${repo.ahead} commit${repo.ahead === 1 ? "" : "s"}`;
    meta = `Send commits to ${repo.upstream}`;
  } else if (repo.upstream) {
    meta = `Up to date with ${repo.upstream}`;
  }
  $("#syncLabel").textContent = label;
  $("#syncMeta").textContent = meta;
  $("#syncButton").title = `${label} — ${meta}`;
}

function renderRecent(items) {
  $("#recentBlock").classList.toggle("hidden", !items.length);
  $("#recentList").innerHTML = items
    .map(
      (path) =>
        `<div class="recent-item" data-open-path="${html(path)}">${icon("repository", "selector-icon")}<button class="recent-item-text" data-open-path="${html(path)}"><strong>${html(basename(path))}</strong><small>${html(path)}</small></button><button class="recent-remove icon-button" data-remove-path="${html(path)}" title="Remove from list" aria-label="Remove ${html(basename(path))} from recent repositories">${icon("x")}</button></div>`,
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

function clearWorkingTreeContent() {
  $("#emptyContent").classList.remove("hidden");
  $("#diffView").classList.add("hidden");
  $("#commitDetail").classList.add("hidden");
  $("#conflictToolbar").classList.add("hidden");
  $("#openFileButton").classList.add("hidden");
  $("#revealFileButton").classList.add("hidden");
  $("#partialStageButton").classList.add("hidden");
  $("#lineStageBar")?.classList.add("hidden");
  $("#stageModeButton").classList.add("hidden");
  $("#toggleCommitPaneButton").classList.add("hidden");
  $("#contentTitle").textContent = "Select a file";
  $("#contentSubtitle").textContent = "";
  $("#contentKind").className = "status-dot modified";
  $("#diffStats").textContent = "";
  state.currentDiff = "";
  state.currentParsedDiff = null;
  state.selectedDiffLines = new Set();
  state.diffLoadSequence += 1;
  resetDiffSelectionDOM();
}

function renderFiles(files, preserveSelection) {
  const query = state.fileFilter.trim().toLowerCase();
  const filtered = visibleChangedFiles(files);
  const list = $("#fileList");
  const previousScrollTop = list?.scrollTop || 0;
  const selectedPath = state.selectedFile?.path || "";
  const selectedMode = state.selectedFile?.staged;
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
    };
  }
  if (selectionRemoved && state.tab === "changes") clearWorkingTreeContent();

  $("#fileSummary").textContent = query || state.fileScope !== "all"
    ? `${filtered.length} of ${files.length} changed ${files.length === 1 ? "file" : "files"}`
    : `${files.length} changed ${files.length === 1 ? "file" : "files"}`;
  $("#clearFileFilter").classList.toggle("hidden", !state.fileFilter);

  if (list) {
    list.innerHTML = filtered.length
      ? filtered
          .map((file) => {
            const indexChanged = isIndexChanged(file);
            const workChanged = isWorktreeChanged(file);
            const stageState = fileStageState(file);
            const selected = state.selectedFile?.path === file.path ? "selected" : "";
            const code = statusCode(file.conflicted ? "conflicted" : file.kind);
            return `<div class="file-row ${selected} stage-${stageState} ${file.conflicted ? "conflicted" : ""}" data-file="${html(file.path)}" data-stage-state="${stageState}">
      ${stageToggleButton(file)}
      <button class="file-path" data-file="${html(file.path)}"><strong>${html(basename(file.path))}</strong><small>${html(dirname(file.path))}${file.oldPath ? ` · from ${html(file.oldPath)}` : ""}</small></button>
      <div class="status-badges">${indexChanged ? `<span class="badge staged ${html(file.kind)}" title="Staged changes">${code}</span>` : ""}${workChanged ? `<span class="badge ${html(file.kind)}" title="Working tree changes">${code}</span>` : ""}<button class="tiny-button icon-only" data-file-menu="${html(file.path)}" aria-label="File actions" title="File actions">${icon("more-horizontal")}</button></div>
    </div>`;
          })
          .join("")
      : files.length
        ? '<div class="tool-empty"><strong>No matching files</strong><p>Adjust the filter or change scope.</p></div>'
        : '<div class="tool-empty"><strong>Working tree is clean</strong><p>There are no local file changes.</p></div>';
    // Rebuilding the rows after a Git operation must not jump a long changes
    // list back to the top.
    list.scrollTop = Math.min(previousScrollTop, Math.max(0, list.scrollHeight - list.clientHeight));
  }

  const staged = files.filter(isIndexChanged).length;
  const partial = files.filter((file) => fileStageState(file) === "partial").length;
  $("#commitStageCount").textContent = staged
    ? `${staged} staged ${staged === 1 ? "file" : "files"}${partial ? ` · ${partial} partial` : ""}`
    : "Nothing staged";
  $("#commitStageCount").title = partial
    ? `${partial} ${partial === 1 ? "file has" : "files have"} both staged and working-tree changes`
    : "";

  const bulkState = bulkStageState(filtered);
  const bulkTitle = !filtered.length
    ? "No visible files to stage"
    : bulkState === "full"
      ? "Unstage all visible files"
      : bulkState === "partial"
        ? "Stage all remaining changes in the visible files"
        : "Stage all visible files";
  syncStageToggle($("#toggleAll"), bulkState, {
    disabled: !filtered.length,
    title: bulkTitle,
  });
  $("#commitButton").disabled = staged === 0;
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
  let staged = typeof file.staged === "boolean"
    ? file.staged
    : !hasWorking && hasStaged;
  if (staged && !hasStaged) staged = false;
  if (!staged && !hasWorking && hasStaged) staged = true;

  const selected = { ...current, staged };
  state.selectedFile = selected;
  if (renderFileList) renderFiles(state.app.repository.files, true);
  const requestID = ++state.diffLoadSequence;
  if (!quiet) setBusy(true, `Loading ${file.path}…`);
  try {
    const qs = new URLSearchParams({
      path: selected.path,
      staged: String(selected.staged),
      whitespace: String(!!state.app.preferences.hideWhitespace),
    });
    const data = await api(`/api/diff?${qs}`);
    if (
      requestID !== state.diffLoadSequence ||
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
      : selected.staged
        ? "Staged changes"
        : "Working tree changes";
    $("#contentKind").className = `status-dot ${current.conflicted ? "conflicted" : current.kind}`;
    $("#openFileButton").classList.remove("hidden");
    $("#revealFileButton").classList.remove("hidden");
    $("#conflictToolbar").classList.toggle("hidden", !current.conflicted);
    $("#stageModeButton").classList.remove("hidden");
    const stageModeLabel = $("span", $("#stageModeButton"));
    if (stageModeLabel) stageModeLabel.textContent = selected.staged ? "Staged" : "Working tree";
    $("#stageModeButton").disabled = !(hasStaged && hasWorking);
    state.selectedDiffLines = new Set();
    state.diffSelectionReady = false;
    renderDiff(data.diff);
  } catch (error) {
    if (requestID !== state.diffLoadSequence) return;
    $("#conflictToolbar").classList.add("hidden");
    toast("Unable to show diff", error.message, "error");
  } finally {
    if (!quiet && requestID === state.diffLoadSequence) setBusy(false);
  }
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
      raw.startsWith("+++ ") ||
      raw.startsWith("--- ") ||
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

function highlightCode(raw) {
  const pattern =
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/.*$|\/\*.*?\*\/|\b(?:break|case|catch|class|const|continue|default|defer|do|else|enum|export|extends|false|finally|for|func|function|go|if|import|in|interface|let|map|new|null|package|private|public|range|return|select|static|struct|switch|this|throw|true|try|type|var|while)\b|\b\d+(?:\.\d+)?\b)/gm;
  let result = "";
  let offset = 0;
  for (const match of raw.matchAll(pattern)) {
    result += html(raw.slice(offset, match.index));
    const tokenValue = match[0];
    const tokenClass =
      tokenValue.startsWith("//") || tokenValue.startsWith("/*")
        ? "syntax-comment"
        : /^["'`]/.test(tokenValue)
          ? "syntax-string"
          : /^\d/.test(tokenValue)
            ? "syntax-number"
            : "syntax-keyword";
    result += `<span class="${tokenClass}">${html(tokenValue)}</span>`;
    offset = match.index + tokenValue.length;
  }
  return result + html(raw.slice(offset));
}

const isSelectableDiffLine = (line) =>
  !!line && ["add", "del"].includes(line.kind);

function diffSelectionAction() {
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
  const selected = state.selectedDiffLines.has(line.index);
  const action = diffSelectionAction();
  return `<button type="button" class="line-select-button ${selected ? "selected" : ""}" data-diff-select="${line.index}" role="checkbox" aria-checked="${selected}" aria-pressed="${selected}" title="${action} this changed line" aria-label="${action} line ${line.left || line.right}">${icon(selected ? "square-check" : "square")}</button>`;
}

function hunkSelectionButton(hunkIndex) {
  const selection = hunkSelectionState(hunkIndex);
  if (!selection.indexes.length) return "";
  const action = diffSelectionAction();
  const label = selection.all
    ? "Clear hunk"
    : selection.some
      ? "Select remaining hunk lines"
      : `Select hunk to ${action.toLowerCase()}`;
  const iconName = selection.all ? "square-check" : selection.some ? "minus" : "square";
  return `<button type="button" class="hunk-select-button ${selection.all ? "selected" : ""} ${selection.some ? "indeterminate" : ""}" data-diff-hunk="${hunkIndex}" role="checkbox" aria-checked="${selection.some ? "mixed" : String(selection.all)}" aria-pressed="${selection.all}" title="${label}">${icon(iconName)}<span>${label}</span></button>`;
}

function renderUnified(parsed, selectable) {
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
      return `<div class="diff-line ${line.kind} ${state.selectedDiffLines.has(line.index) ? "line-selected" : ""}" ${selectableAttr}>${selectable ? `<span class="line-select-cell">${lineSelectionButton(line)}</span>` : ""}<span class="line-no">${line.left}</span><span class="line-no">${line.right}</span><span class="line-code"><span class="line-code-text">${highlightCode(line.raw)}</span>${hunkControl}</span></div>`;
    })
    .join("")}</div>`;
}

function splitCell(line, side, selectable) {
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
  return `${selectable ? `<span class="split-select ${line.kind}">${lineSelectionButton(line)}</span>` : ""}<span class="split-no ${line.kind}" ${selectableAttr}>${number}</span><span class="split-code ${line.kind} ${state.selectedDiffLines.has(line.index) ? "line-selected" : ""}" ${selectableAttr}>${highlightCode(source)}</span>`;
}

function renderSplit(parsed, selectable) {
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
    if (line.kind === "del") {
      const removed = [];
      const added = [];
      while (parsed.lines[index]?.kind === "del")
        removed.push(parsed.lines[index++]);
      while (parsed.lines[index]?.kind === "add")
        added.push(parsed.lines[index++]);
      const count = Math.max(removed.length, added.length);
      for (let pair = 0; pair < count; pair += 1)
        rows.push(
          `<div class="split-row">${splitCell(removed[pair], "left", selectable)}${splitCell(added[pair], "right", selectable)}</div>`,
        );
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
  const workingTreeDiff = state.currentDiffTarget === "diffView";
  const hasSelectableLines =
    !!parsed && parsed.lines.some((line) => isSelectableDiffLine(line));
  const visible = workingTreeDiff && hasSelectableLines;
  if (bar) bar.classList.toggle("hidden", !visible);
  if (!button) return;
  const count = state.selectedDiffLines.size;
  const action = diffSelectionAction();
  button.disabled = !visible || count === 0;
  button.classList.toggle("hidden", !visible);
  const label = count
    ? `${action} ${count} selected ${count === 1 ? "line" : "lines"}`
    : `${action} selected lines`;
  const labelNode = $("span", button);
  if (labelNode) labelNode.textContent = label;
  else button.textContent = label;
  button.title = count
    ? `${action} only the selected changed lines`
    : "Select individual lines using the checkboxes beside the diff";
  if (hint) {
    hint.textContent = count
      ? `${count} changed ${count === 1 ? "line is" : "lines are"} selected. Choose more lines or apply the partial change.`
      : `Choose individual changed lines or select a whole hunk to ${action.toLowerCase()} only part of this file.`;
  }
}

function renderDiff(text, target = $("#diffView")) {
  if (!target) return;
  state.currentDiff = text || "";
  state.currentDiffTarget = target.id || "diffView";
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
      '<div class="tool-empty"><strong>No textual diff</strong><p>The file may be binary, empty, or unchanged in this area.</p></div>';
    $("#diffStats").innerHTML = "";
    updatePartialStageButton();
    return;
  }
  const parsed = parseDiff(text);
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

function selectedLinesPatch() {
  const parsed = state.currentParsedDiff;
  if (!parsed) return "";
  const firstHunk = parsed.lines.findIndex((line) => line.kind === "hunk");
  if (firstHunk < 0) return "";
  const header = parsed.lines
    .slice(0, firstHunk)
    .map((line) => line.raw)
    .join("\n");
  const unstage = !!state.selectedFile?.staged;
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
          state.selectedDiffLines.has(line.index) && isSelectableDiffLine(line),
      )
    ) {
      index = cursor - 1;
      continue;
    }
    const transformed = [];
    let previousIncluded = false;
    for (const line of body) {
      const selected = state.selectedDiffLines.has(line.index);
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
  for (const node of $$('[data-diff-line]', target))
    pushDOMMap(cache.lineNodes, Number(node.dataset.diffLine), node);
  for (const button of $$('[data-diff-hunk]', target))
    cache.hunkButtons.set(Number(button.dataset.diffHunk), button);
  state.diffSelectionDOM = cache;
}

function setSelectionIcon(button, name) {
  const use = $("use", button);
  if (use) use.setAttribute("href", `/assets/icons.svg#icon-${name}`);
}

function updateLineSelectionDOM(index) {
  const cache = state.diffSelectionDOM;
  if (!cache) return;
  const selected = state.selectedDiffLines.has(index);
  for (const button of cache.lineButtons.get(index) || []) {
    button.classList.toggle("selected", selected);
    button.setAttribute("aria-pressed", String(selected));
    button.setAttribute("aria-checked", String(selected));
    setSelectionIcon(button, selected ? "square-check" : "square");
  }
  for (const node of cache.lineNodes.get(index) || [])
    node.classList.toggle("line-selected", selected);
}

function updateHunkSelectionDOM(hunkIndex) {
  const button = state.diffSelectionDOM?.hunkButtons.get(hunkIndex);
  if (!button) return;
  const selection = hunkSelectionState(hunkIndex);
  const action = diffSelectionAction();
  const label = selection.all
    ? "Clear hunk"
    : selection.some
      ? "Select remaining hunk lines"
      : `Select hunk to ${action.toLowerCase()}`;
  button.classList.toggle("selected", selection.all);
  button.classList.toggle("indeterminate", selection.some);
  button.setAttribute("aria-pressed", String(selection.all));
  button.setAttribute(
    "aria-checked",
    selection.some ? "mixed" : String(selection.all),
  );
  button.title = label;
  const labelNode = $("span", button);
  if (labelNode) labelNode.textContent = label;
  setSelectionIcon(
    button,
    selection.all ? "square-check" : selection.some ? "minus" : "square",
  );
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
  if (reset) {
    state.historySkip = 0;
    state.history = [];
  }
  setBusy(true, "Loading history…");
  try {
    const qs = new URLSearchParams({
      limit: "100",
      skip: String(state.historySkip),
      query: state.historyQuery,
    });
    const items = await api(`/api/history?${qs}`);
    state.history.push(...items);
    state.historySkip += items.length;
    renderHistory();
    $("#historyMore").disabled = items.length < 100;
    if (
      reset &&
      items.length &&
      !state.history.some((commit) => commit.oid === state.selectedCommit)
    ) {
      void showCommit(items[0].oid);
    }
  } catch (error) {
    toast("Unable to load history", error.message, "error");
  } finally {
    setBusy(false);
  }
}

function renderHistory() {
  if (!state.history.length) {
    $("#historyList").innerHTML =
      '<div class="tool-empty">No commits found.</div>';
    return;
  }
  let day = "";
  const rows = [];
  for (const commit of state.history) {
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
  $("#historyList").innerHTML = rows.join("");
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

async function showCommit(id, { preserveSelection = false } = {}) {
  setBusy(true, "Loading commit…");
  try {
    const data = await api(`/api/commit?id=${encodeURIComponent(id)}`);
    state.selectedCommit = id;
    if (!preserveSelection) {
      state.selectedCommits = [id];
      state.historyAnchor = id;
      state.selectedRange = null;
    }
    state.selectedCommitFile = null;
    renderHistory();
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
    $("#commitDetail").innerHTML = `<div class="commit-inspector">
      <aside class="commit-file-pane">
        <div class="commit-summary">
          <div class="commit-summary-kicker"><span>Commit</span><code>${html(shortOID(c.oid))}</code></div>
          <h3 class="commit-summary-title" title="${html(c.subject)}">${html(c.subject)}</h3>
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
              <span class="commit-file-copy"><strong>${html(basename(f.path))}</strong><small>${html(dirname(f.path))}${f.oldPath ? ` · from ${html(f.oldPath)}` : ""}</small></span>
            </button>`,
          )
          .join("")}</div>
      </aside>
      <div class="pane-resizer commit-resizer" data-resizer="commit" role="separator" aria-label="Resize commit details" aria-orientation="vertical" tabindex="0"></div>
      <section class="commit-diff-pane"><div class="diff-view" id="commitDiffView"><div class="commit-empty">Select a changed file</div></div></section>
    </div>`;
    applyCommitPaneState();
    if (data.files.length) await showCommitFile(c.oid, data.files[0].path, c);
    else $("#diffStats").innerHTML = "";
  } catch (error) {
    toast("Unable to show commit", error.message, "error");
  } finally {
    setBusy(false);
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
  setBusy(true, `Loading ${commits.length} commits…`);
  try {
    const qs = new URLSearchParams({ from: oldest.oid, to: newest.oid });
    const data = await api(`/api/commit-range?${qs}`);
    state.selectedRange = {
      from: oldest.oid,
      to: newest.oid,
      commits: commits.map((commit) => commit.oid),
    };
    state.selectedCommitFile = null;
    renderHistory();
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
    $("#commitDetail").innerHTML = `<div class="commit-inspector range-inspector">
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
              <span class="commit-file-copy"><strong>${html(basename(file.path))}</strong><small>${html(dirname(file.path))}${file.oldPath ? ` · from ${html(file.oldPath)}` : ""}</small></span>
            </button>`,
          )
          .join("")}</div>
      </aside>
      <div class="pane-resizer commit-resizer" data-resizer="commit" role="separator" aria-label="Resize commit details" aria-orientation="vertical" tabindex="0"></div>
      <section class="commit-diff-pane"><div class="diff-view" id="commitDiffView"><div class="commit-empty">Select a changed file</div></div></section>
    </div>`;
    applyCommitPaneState();
    if (data.files.length)
      await showRangeFile(oldest.oid, newest.oid, data.files[0].path);
    else $("#diffStats").innerHTML = "";
  } catch (error) {
    toast("Unable to show commit range", error.message, "error");
  } finally {
    setBusy(false);
  }
}

async function showRangeFile(from, to, path) {
  setBusy(true, `Loading ${path}…`);
  try {
    const qs = new URLSearchParams({ from, to, path });
    const data = await api(`/api/diff?${qs}`);
    state.selectedCommitFile = path;
    $$('[data-range-file]', $("#commitDetail")).forEach((item) =>
      item.classList.toggle("selected", item.dataset.rangeFile === path),
    );
    $("#contentTitle").textContent = path;
    $("#contentSubtitle").textContent =
      `Combined changes across ${state.selectedCommits.length} commits · ${shortOID(from)}…${shortOID(to)}`;
    renderDiff(data.diff, $("#commitDiffView"));
  } catch (error) {
    toast("Unable to show range diff", error.message, "error");
  } finally {
    setBusy(false);
  }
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
  renderHistory();
  await showCommitRange(state.selectedCommits);
}

async function showCommitFile(commit, path, commitData = null) {
  setBusy(true, `Loading ${path}…`);
  try {
    const qs = new URLSearchParams({ path, commit });
    const data = await api(`/api/diff?${qs}`);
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
    renderDiff(data.diff, $("#commitDiffView"));
  } catch (error) {
    toast("Unable to show commit file", error.message, "error");
  } finally {
    setBusy(false);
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
  setBusy(true, success.replace(/ completed$/, "…"));
  try {
    const data = await api("/api/action", {
      method: "POST",
      body: { name, ...values },
    });
    if (notify)
      toast(success, data.output?.trim().split("\n").slice(-1)[0] || "");
    if (refreshState) {
      const appliedFastStatus = data.status
        ? mergeWorkingTreeStatus(data.status, true)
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
    const handled = await handleGitOperationError(error, () =>
      perform(name, values, success, { refreshState, refreshHistory, notify }),
    );
    if (!handled) toast("Git operation failed", error.message, "error");
    return false;
  } finally {
    setBusy(false);
  }
}

function openPopover(anchor, content, width = 310) {
  const pop = $("#popover");
  pop.innerHTML = content;
  pop.style.width = `${width}px`;
  pop.classList.remove("hidden");
  const rect = anchor.getBoundingClientRect();
  let left = Math.min(rect.left, window.innerWidth - width - 8);
  let top = rect.bottom + 5;
  if (top + pop.offsetHeight > window.innerHeight - 35)
    top = Math.max(8, rect.top - pop.offsetHeight - 5);
  pop.style.left = `${Math.max(8, left)}px`;
  pop.style.top = `${top}px`;
}

function openPopoverAt(x, y, content, width = 270) {
  const pop = $("#popover");
  pop.innerHTML = content;
  pop.style.width = `${width}px`;
  pop.classList.remove("hidden");
  const left = Math.min(x, window.innerWidth - width - 8);
  const top = Math.min(y, window.innerHeight - pop.offsetHeight - 8);
  pop.style.left = `${Math.max(8, left)}px`;
  pop.style.top = `${Math.max(8, top)}px`;
}

function commitContextMenu(commit, x, y) {
  const repo = state.app.repository;
  const isHead = commit.oid === repo.head;
  const disabled = (value) => value ? "disabled" : "";
  const item = (action, label, off = false) =>
    `<button class="popover-item" data-commit-action="${action}" data-ref="${html(commit.oid)}" ${disabled(off)}>${html(label)}</button>`;
  openPopoverAt(x, y,
    `${item("amend", "Amend commit…", !isHead || !repo.canUndoCommit)}${item("undo", "Undo commit", !isHead || !repo.canUndoCommit)}${item("checkout", "Checkout commit", isHead || repo.hasChanges)}<div class="popover-divider"></div>${item("reorder", "Reorder commits…")}${item("revert", "Revert changes in commit")}<div class="popover-divider"></div>${item("create-branch", "Create branch from commit…")}${item("create-tag", "Create tag…")}${item("cherry-pick", "Cherry-pick commit…")}<div class="popover-divider"></div>${item("copy-sha", "Copy SHA")}`,
    280,
  );
}

function changesContextMenu(x, y) {
  const repo = state.app.repository;
  const files = repo.files || [];
  const hasStaged = files.some((f) => f.index && ![".", " "].includes(f.index));
  const hasWorking = files.some((f) => f.worktree && ![".", " "].includes(f.worktree));
  openPopoverAt(x, y,
    `<button class="popover-item" data-bulk-action="stage-all" ${hasWorking ? "" : "disabled"}>Stage All Changes</button><button class="popover-item" data-bulk-action="unstage-all" ${hasStaged ? "" : "disabled"}>Unstage All Changes</button><div class="popover-divider"></div><button class="popover-item" data-bulk-action="stash-all" ${files.length ? "" : "disabled"}>Stash All Changes…</button><button class="popover-item" data-bulk-action="discard-all" ${files.length ? "" : "disabled"}>Discard All Changes…</button>`,
    260,
  );
}

function diffLineContextMenu(x, y) {
  const staged = !!state.selectedFile?.staged;
  openPopoverAt(x, y,
    `<button class="popover-item" data-line-action="apply">${staged ? "Unstage" : "Stage"} Selected Lines</button><button class="popover-item" data-line-action="discard" ${staged ? "disabled" : ""}>Discard Selected Lines…</button>`,
    250,
  );
}

function closePopover() {
  $("#popover").classList.add("hidden");
}

function repositoryPopover(anchor) {
  const recent = state.app?.recent || [];
  openPopover(
    anchor,
    `<div class="popover-section">Repositories</div>${recent.map((path) => `<button class="popover-item" data-open-path="${html(path)}">${icon("repository", "selector-icon")}<span><strong>${html(basename(path))}</strong><small>${html(path)}</small></span>${path === state.app?.repository?.path ? `<span class="checkmark">${icon("check")}</span>` : ""}</button>`).join("")}<div class="popover-divider"></div><button class="popover-item" data-command="open-repository">Open repository…</button><button class="popover-item" data-command="clone-repository">Clone repository…</button><button class="popover-item" data-command="create-repository">Create repository…</button>`,
  );
}

function branchPopover(anchor) {
  const repo = state.app.repository;
  const locals = repo.branches.filter((b) => !b.remote),
    remotes = repo.branches.filter((b) => b.remote);
  openPopover(
    anchor,
    `<div class="popover-search"><input id="branchFilter" placeholder="Filter branches"></div><div id="branchItems"><div class="popover-section">Local branches</div>${locals.map(branchItem).join("")}<div class="popover-section">Remote branches</div>${remotes.map(branchItem).join("")}</div><div class="popover-divider"></div><button class="popover-item" data-command="new-branch">New branch…</button><button class="popover-item" data-command="branches">Manage branches…</button>`,
    370,
  );
  setTimeout(() => $("#branchFilter")?.focus(), 0);
}

function branchItem(b) {
  return `<button class="popover-item" data-switch-branch="${html(b.name)}" data-filter-value="${html(b.name.toLowerCase())}">${icon("git-branch", "selector-icon")}<span><strong>${html(b.name)}</strong><small>${html(b.upstream || shortOID(b.oid))}</small></span>${b.current ? `<span class="checkmark">${icon("check")}</span>` : ""}</button>`;
}

function applicationMenu(anchor, type) {
  const menus = {
    file: [
      ["create-repository", "New repository…", "Ctrl+N"],
      ["open-repository", "Open repository…", "Ctrl+O"],
      ["clone-repository", "Clone repository…", "Ctrl+Shift+O"],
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
      ["pull-requests", "Pull requests", ""],
      ["preview-pr", "Preview pull request", ""],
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
      ["github-account", "GitHub account", ""],
      ["about", "About GitDesk", ""],
    ],
  };
  const items = menus[type] || menus.repository;
  const independent = new Set([
    "create-repository",
    "open-repository",
    "clone-repository",
    "palette",
    "settings",
    "shortcut-help",
    "github-account",
    "about",
  ]);
  const repo = state.app?.repository;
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
  $("#modalEyebrow").textContent = eyebrow;
  $("#modalTitle").textContent = title;
  $("#modalBody").innerHTML = body;
  $(".modal").style.width = wide ? "min(760px,100%)" : "";
  $("#modalFooter").innerHTML =
    `<button class="secondary-button" data-command="close-modal">Cancel</button><button class="${danger ? "danger-button" : "primary-button"}" id="modalSubmit">${html(submit)}</button>`;
  $("#modalLayer").classList.remove("hidden");
  const submitButton = $("#modalSubmit");
  submitButton.onclick = async () => {
    const form = $("form", $("#modalBody"));
    if (form && !form.reportValidity()) return;
    const values = form ? Object.fromEntries(new FormData(form)) : {};
    submitButton.disabled = true;
    submitButton.classList.add("busy");
    try {
      const ok = await onSubmit(values, form);
      if (ok !== false) closeModal();
    } finally {
      if (submitButton.isConnected) {
        submitButton.disabled = false;
        submitButton.classList.remove("busy");
      }
    }
  };
  setTimeout(
    () =>
      $("input:not([type=checkbox]),textarea,select", $("#modalBody"))?.focus(),
    30,
  );
}

function closeModal() {
  $("#modalLayer").classList.add("hidden");
  $("#modalBody").innerHTML = "";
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

function githubAccountDialog() {
  const account = state.app?.github || {};
  let body = "";
  if (!account.available) {
    body = `<div class="account-dialog"><span class="account-avatar large-account">GH</span><div><h3>GitHub CLI is not installed</h3><p>GitDesk uses the official <code>gh</code> command for account-aware repository, pull-request, issue, and checks workflows.</p></div></div><div class="command-notice"><code>sudo apt install gh</code><button type="button" class="secondary-button" data-copy-value="sudo apt install gh">Copy</button></div>`;
  } else if (!account.authenticated) {
    body = `<div class="account-dialog"><span class="account-avatar large-account">GH</span><div><h3>Sign in to GitHub</h3><p>Authenticate GitHub CLI, then press F5 to refresh the account state.</p></div></div><div class="command-notice"><code>gh auth login</code><button type="button" class="secondary-button" data-copy-value="gh auth login">Copy</button></div>${state.app?.repository ? '<button type="button" class="secondary-button" data-command="open-terminal">Open repository terminal</button>' : ""}`;
  } else {
    const name = account.name || account.login;
    body = `<div class="account-dialog connected"><span class="account-avatar large-account">${html(initials(name))}</span><div><p class="eyebrow">GITHUB CONNECTED</p><h3>${html(name)}</h3><p>@${html(account.login)} · GitHub CLI authentication is available to this repository.</p></div></div><div class="account-capabilities"><button type="button" data-command="clone-repository"><strong>Clone a repository</strong><small>Browse repositories from your account.</small></button><button type="button" data-command="pull-requests" ${state.app?.repository ? "" : "disabled"}><strong>Pull requests</strong><small>Review branches and check status.</small></button>${state.app?.repository ? '<button type="button" data-command="new-issue"><strong>Create an issue</strong><small>Open an issue from the current repository.</small></button>' : ""}</div>`;
  }
  showModal({
    title: account.authenticated ? "GitHub account" : "Connect GitHub",
    wide: true,
    body,
    submit: "Close",
    onSubmit: () => true,
  });
}

function renderGitHubRepositories(items = state.cloneRepositories) {
  const list = $("#githubRepositoryList");
  if (!list) return;
  const query = $("#githubRepoFilter")?.value.trim().toLowerCase() || "";
  const filtered = items.filter((repo) => {
    const haystack = `${repo.nameWithOwner || ""} ${repo.description || ""}`.toLowerCase();
    return !query || haystack.includes(query);
  });
  list.innerHTML = filtered.length
    ? filtered
        .map((repo) => {
          const branch = repo.defaultBranchRef?.name || "";
          return `<button type="button" class="github-repository-item" data-clone-repository="${html(repo.url || repo.sshUrl || "")}" data-clone-name="${html((repo.nameWithOwner || "repository").split("/").pop())}">${icon("repository", "selector-icon")}<span><strong>${html(repo.nameWithOwner)}</strong><small>${html(repo.description || (repo.isPrivate ? "Private repository" : "Public repository"))}${branch ? ` · ${html(branch)}` : ""}</small></span><span class="repo-visibility">${repo.isPrivate ? "Private" : "Public"}</span></button>`;
        })
        .join("")
    : '<div class="tool-empty"><strong>No repositories found</strong><p>Try another filter.</p></div>';
}

async function loadGitHubRepositories() {
  const results = $("#githubRepositoryResults");
  const list = $("#githubRepositoryList");
  if (!results || !list) return;
  results.classList.remove("hidden");
  list.innerHTML = '<div class="tool-empty busy">Loading GitHub repositories</div>';
  try {
    state.cloneRepositories = await api("/api/github/repositories");
    renderGitHubRepositories();
    $("#githubRepoFilter")?.focus();
  } catch (error) {
    list.innerHTML = `<div class="tool-empty"><strong>Could not load repositories</strong><p>${html(error.message)}</p></div>`;
  }
}

async function previewPullRequest() {
  const repo = state.app?.repository;
  if (!repo?.defaultBranch) {
    toast("Default branch unavailable", "Configure a remote HEAD or default branch first.", "error");
    return;
  }
  showModal({
    eyebrow: "PULL REQUEST PREVIEW",
    title: `${repo.branch} → ${repo.defaultBranch}`,
    wide: true,
    body: '<div id="pullRequestPreview"><div class="tool-empty busy">Comparing branches</div></div>',
    submit: "Close",
    onSubmit: () => true,
  });
  try {
    const comparison = await api(
      `/api/compare?${new URLSearchParams({ base: repo.defaultBranch, head: repo.branch })}`,
    );
    const target = $("#pullRequestPreview");
    if (!target) return;
    target.innerHTML = `<div class="pr-preview-summary"><div><b>${comparison.headOnly}</b><span>commits to propose</span></div><div><b>${comparison.baseOnly}</b><span>commits behind base</span></div><div><b>${html(shortOID(comparison.mergeBase))}</b><span>merge base</span></div></div><div class="notice ${comparison.baseOnly ? "warning" : ""}">${comparison.baseOnly ? `${html(repo.branch)} is behind ${html(repo.defaultBranch)}. Consider updating the branch before opening the pull request.` : "The branch is based on the latest visible default-branch history."}</div><h3>Commits in this pull request</h3><div class="list-box pr-preview-commits">${comparison.commits.length ? comparison.commits.map((commit) => `<div class="list-box-row"><code>${html(shortOID(commit.oid))}</code><span>${html(commit.subject)}</span></div>`).join("") : '<div class="list-box-row">No commits differ from the default branch.</div>'}</div><h3>Changed files</h3><pre class="notice pr-diff-stat">${html(comparison.diffStat || "No differences")}</pre><div class="modal-inline-actions">${comparison.baseOnly ? '<button type="button" class="secondary-button" data-command="update-default">Update branch first</button>' : ""}<button type="button" class="primary-button" data-command="new-pr" ${comparison.headOnly ? "" : "disabled"}>Create pull request</button></div>`;
  } catch (error) {
    const target = $("#pullRequestPreview");
    if (target)
      target.innerHTML = `<div class="tool-empty"><strong>Comparison failed</strong><p>${html(error.message)}</p></div>`;
  }
}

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
    toast("Repository opened", path);
  } catch (error) {
    toast("Could not open repository", error.message, "error");
  } finally {
    setBusy(false);
  }
}

const dialogs = {
  openRepository() {
    showModal({
      title: "Open a repository",
      body: `<form class="form-grid"><div class="field"><label>Repository directory</label><div class="path-control"><input name="path" id="openRepoPath" required placeholder="/home/you/projects/repository"><button type="button" class="secondary-button" data-pick="#openRepoPath">Browse</button></div><small>Choose any directory inside an existing Git worktree.</small></div></form>`,
      submit: "Open repository",
      onSubmit: async (v) => {
        await openPath(v.path);
        return true;
      },
    });
  },
  cloneRepository() {
    const account = state.app?.github || {};
    showModal({
      title: "Clone a repository",
      wide: true,
      body: `${account.authenticated ? `<section class="github-repository-browser"><div><strong>Clone from your GitHub account</strong><small>Browse repositories available to @${html(account.login || "you")}.</small></div><button type="button" class="secondary-button" data-command="load-github-repositories">Browse repositories</button></section><div class="github-repository-results hidden" id="githubRepositoryResults"><div class="file-search">${icon("search")}<input id="githubRepoFilter" placeholder="Filter your repositories" autocomplete="off"></div><div id="githubRepositoryList" class="github-repository-list"></div></div>` : ""}<form class="form-grid two">${field("URL", "Repository URL", "", { required: true, full: true, placeholder: "https://github.com/owner/repository.git" })}<div class="field full"><label>Destination directory</label><div class="path-control"><input name="Path" id="clonePath" required placeholder="/home/you/projects/repository"><button type="button" class="secondary-button" data-pick="#clonePath">Browse</button></div><small>Select the final repository directory, not only its parent folder.</small></div>${field("Branch", "Branch (optional)")}${field("Depth", "Shallow clone depth", "", { type: "number" })}<div class="field inline full"><label><input type="checkbox" name="RecurseSubmodules" value="true"> Initialize submodules recursively</label></div></form>`,
      submit: "Clone",
      onSubmit: async (v) => {
        setBusy(true, "Cloning repository…");
        try {
          await api("/api/repositories/clone", {
            method: "POST",
            body: {
              URL: v.URL,
              Path: v.Path,
              Branch: v.Branch,
              Depth: Number(v.Depth) || 0,
              RecurseSubmodules: v.RecurseSubmodules === "true",
            },
          });
          state.history = [];
          await refresh({ quiet: true, preserveSelection: false });
          toast("Repository cloned", v.Path);
          return true;
        } catch (e) {
          toast("Clone failed", e.message, "error");
          return false;
        } finally {
          setBusy(false);
        }
      },
    });
  },
  createRepository() {
    showModal({
      title: "Create a repository",
      wide: true,
      body: `<form class="form-grid two"><div class="field full"><label>Parent directory</label><div class="path-control"><input name="path" id="createPath" required placeholder="/home/you/projects"><button type="button" class="secondary-button" data-pick="#createPath">Browse</button></div></div>${field("name", "Repository name", "", { required: true })}${field("initialBranch", "Initial branch", "main", { required: true })}<div class="field inline"><label><input type="checkbox" name="readme" value="true" checked> Add README</label></div><div class="field inline"><label><input type="checkbox" name="addIgnore" value="true"> Add basic .gitignore</label></div><div class="field full"><label>License text (optional)</label><textarea name="licenseText" rows="4" placeholder="Paste license text"></textarea></div></form>`,
      submit: "Create repository",
      onSubmit: async (v) => {
        setBusy(true, "Creating repository…");
        try {
          await api("/api/repositories/create", {
            method: "POST",
            body: {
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
          toast("Repository created", v.name);
          return true;
        } catch (e) {
          toast("Creation failed", e.message, "error");
          return false;
        } finally {
          setBusy(false);
        }
      },
    });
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
  stash() {
    showModal({
      title: "Stash local changes",
      body: `<form class="form-grid">${field("message", "Description", "Work in progress")}<label><input type="checkbox" name="includeNew" value="true" checked> Include untracked files</label><label><input type="checkbox" name="keepIndex" value="true"> Keep staged changes in the working tree</label></form>`,
      submit: "Stash changes",
      onSubmit: (v) =>
        perform(
          "stash-save",
          {
            message: v.message,
            includeNew: v.includeNew === "true",
            keepIndex: v.keepIndex === "true",
          },
          "Changes stashed",
        ),
    });
  },
  cherryPick(ref = "") {
    showModal({
      title: "Cherry-pick a commit",
      body: `<form class="form-grid">${field("ref", "Commit SHA or reference", ref, { required: true })}</form>`,
      submit: "Cherry-pick",
      onSubmit: (v) => perform("cherry-pick", v, "Commit cherry-picked"),
    });
  },
  amendCommit(commit) {
    showModal({
      title: "Amend commit",
      body: `<div class="notice warning">Amending rewrites the latest local commit.</div><form class="form-grid">${field("message", "Commit message", commit.subject, { required: true })}</form>`,
      submit: "Amend commit",
      onSubmit: (v) => perform("amend-message", v, "Commit amended"),
    });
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
  settings() {
    const p = state.app.preferences;
    showModal({
      title: "Settings",
      wide: true,
      body: `<form class="form-grid two"><div class="field"><label>Theme</label><select name="theme"><option value="dark" ${p.theme === "dark" ? "selected" : ""}>Dark</option><option value="light" ${p.theme === "light" ? "selected" : ""}>Light</option><option value="system" ${p.theme === "system" ? "selected" : ""}>System</option></select></div><div class="field"><label>Diff layout</label><select name="diffMode"><option value="unified" ${p.diffMode === "unified" ? "selected" : ""}>Unified</option><option value="split" ${p.diffMode === "split" ? "selected" : ""}>Split</option></select></div>${field("editor", "Editor command", p.editor || "", { placeholder: "code" })}${field("terminal", "Terminal command", p.terminal || "", { placeholder: "gnome-terminal" })}<label><input type="checkbox" name="wrapDiff" value="true" ${p.wrapDiff !== false ? "checked" : ""}> Wrap long diff lines</label><label><input type="checkbox" name="hideWhitespace" value="true" ${p.hideWhitespace ? "checked" : ""}> Hide whitespace-only changes</label><label><input type="checkbox" name="confirmDiscard" value="true" ${p.confirmDiscard ? "checked" : ""}> Confirm discarded changes</label><label><input type="checkbox" name="confirmForcePush" value="true" ${p.confirmForcePush ? "checked" : ""}> Confirm force pushes</label><label><input type="checkbox" name="defaultPullRebase" value="true" ${p.defaultPullRebase ? "checked" : ""}> Rebase by default when pulling</label></form>`,
      submit: "Save settings",
      onSubmit: async (v) => {
        try {
          const preferences = {
            theme: v.theme,
            diffMode: v.diffMode,
            editor: v.editor,
            terminal: v.terminal,
            wrapDiff: v.wrapDiff === "true",
            hideWhitespace: v.hideWhitespace === "true",
            confirmDiscard: v.confirmDiscard === "true",
            confirmForcePush: v.confirmForcePush === "true",
            defaultPullRebase: v.defaultPullRebase === "true",
          };
          await api("/api/preferences", { method: "POST", body: preferences });
          state.app.preferences = preferences;
          applyTheme();
          const target =
            document.getElementById(state.currentDiffTarget) || $("#diffView");
          if (state.currentDiff) renderDiff(state.currentDiff, target);
          toast("Settings saved");
          return true;
        } catch (e) {
          toast("Could not save settings", e.message, "error");
          return false;
        }
      },
    });
  },
  patchEditor() {
    if (!state.selectedFile) return;
    const current = state.selectedFile;
    api(
      `/api/diff?${new URLSearchParams({ path: current.path, staged: String(current.staged) })}`,
    )
      .then((data) =>
        showModal({
          title: "Apply a partial patch",
          wide: true,
          body: `<div class="notice">Edit this unified patch to keep only the hunks you want. Git will recount hunk sizes before applying it.</div><form class="form-grid"><div class="field"><label>Patch</label><textarea name="patch" rows="20" style="font-family:var(--mono)">${html(data.diff)}</textarea></div><div class="field"><label>Apply to</label><select name="mode"><option value="staged">Staging area</option><option value="reverse">Reverse from working tree</option></select></div></form>`,
          submit: "Apply patch",
          onSubmit: (v) => perform("apply-patch", v, "Patch applied"),
        }),
      )
      .catch((e) => toast("Unable to load patch", e.message, "error"));
  },
};

function openDrawer(tab = "branches") {
  if (!state.app?.repository) {
    toast("Open a repository first", "Repository tools need an active Git worktree.", "error");
    return;
  }
  state.drawer = tab;
  $("#drawerLayer").classList.remove("hidden");
  renderDrawer();
}
function closeDrawer() {
  $("#drawerLayer").classList.add("hidden");
}

function renderDrawer() {
  const tabs = [
    ["branches", "Branches"],
    ["stashes", "Stashes"],
    ["tags", "Tags"],
    ["worktrees", "Worktrees"],
    ["remotes", "Remotes"],
    ["pull-requests", "Pull requests"],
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
    content.innerHTML = `<div class="notice" style="margin-bottom:12px">GitDesk automatically saves changes on the branch you leave and restores them when you return.</div><div style="display:flex;justify-content:flex-end;margin-bottom:12px"><button class="primary-button" data-command="stash">Stash changes</button></div>${repo.stashes.length ? repo.stashes.map((s) => `<div class="tool-card">${icon("archive", "selector-icon")}<div class="tool-card-main"><strong>${html(s.auto ? `Saved changes for ${s.branch}` : s.subject)}</strong><small>${s.branch ? `${html(s.branch)} · ` : ""}${s.auto ? "Branch-local" : "Manual stash"} · ${html(relativeDate(s.date))}</small></div><div class="tool-card-actions">${s.auto && s.branch !== repo.branch ? "" : `<button class="secondary-button" data-tool-action="stash-apply" data-ref="${html(s.ref)}">Apply</button><button class="secondary-button" data-tool-action="stash-pop" data-ref="${html(s.ref)}">Pop</button>`}<button class="danger-button" data-tool-action="stash-drop" data-ref="${html(s.ref)}">Drop</button></div></div>`).join("") : '<div class="tool-empty">No stashed changes.</div>'}`;
  else if (state.drawer === "tags")
    content.innerHTML = `<div style="display:flex;justify-content:flex-end;margin-bottom:12px"><button class="primary-button" data-command="new-tag">New tag</button></div>${repo.tags.length ? repo.tags.map((t) => `<div class="tool-card"><span class="badge added">T</span><div class="tool-card-main"><strong>${html(t.name)}</strong><small>${html(t.subject || shortOID(t.oid))} · ${html(relativeDate(t.date))}</small></div><div class="tool-card-actions"><button class="secondary-button" data-tool-action="tag-push" data-ref="${html(t.name)}">Push</button><button class="danger-button" data-tool-action="tag-delete" data-ref="${html(t.name)}">Delete</button></div></div>`).join("") : '<div class="tool-empty">No tags.</div>'}`;
  else if (state.drawer === "worktrees")
    content.innerHTML = `<div style="display:flex;justify-content:flex-end;gap:7px;margin-bottom:12px"><button class="secondary-button" data-tool-action="worktree-prune">Prune stale</button><button class="primary-button" data-command="new-worktree">New worktree</button></div>${repo.worktrees.map((w) => `<div class="tool-card">${icon("tree", "selector-icon")}<div class="tool-card-main"><strong>${html(w.branch || `Detached ${shortOID(w.head)}`)}</strong><small>${html(w.path)}${w.locked ? ` · locked: ${html(w.locked)}` : ""}</small></div><div class="tool-card-actions">${w.path !== repo.path ? `<button class="secondary-button" data-open-path="${html(w.path)}">Open</button><button class="secondary-button" data-command="move-worktree" data-path="${html(w.path)}">Move</button><button class="danger-button" data-tool-action="worktree-remove" data-path="${html(w.path)}">Remove</button>` : ""}</div></div>`).join("")}`;
  else if (state.drawer === "remotes")
    content.innerHTML = `<div style="display:flex;justify-content:flex-end;margin-bottom:12px"><button class="primary-button" data-command="new-remote">Add remote</button></div>${repo.remotes.length ? repo.remotes.map((r) => `<div class="tool-card">${icon("repository", "selector-icon")}<div class="tool-card-main"><strong>${html(r.name)}</strong><small>${html(r.fetch)}</small></div><div class="tool-card-actions"><button class="secondary-button" data-tool-action="fetch" data-remote="${html(r.name)}">Fetch</button><button class="secondary-button" data-command="edit-remote" data-remote="${html(r.name)}" data-url="${html(r.fetch)}">Edit</button><button class="danger-button" data-tool-action="remote-delete" data-remote="${html(r.name)}">Delete</button></div></div>`).join("") : '<div class="tool-empty">No remotes configured.</div>'}`;
  else if (state.drawer === "pull-requests") {
    content.innerHTML =
      '<div style="display:flex;justify-content:flex-end;gap:7px;margin-bottom:12px"><button class="secondary-button" data-command="new-issue">New issue</button><button class="primary-button" data-command="new-pr">New pull request</button></div><div id="pullRequestList"></div>';
    loadPullRequests($("#pullRequestList"));
  }
}

function pullRequestChecks(items = []) {
  const summary = { success: 0, failed: 0, pending: 0, total: items.length };
  for (const item of items) {
    const status = String(
      item.conclusion || item.state || item.status || "PENDING",
    ).toUpperCase();
    if (
      ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED"].includes(
        status,
      )
    )
      summary.failed += 1;
    else if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(status))
      summary.success += 1;
    else summary.pending += 1;
  }
  if (!summary.total)
    return { ...summary, className: "neutral", label: "No checks" };
  if (summary.failed)
    return {
      ...summary,
      className: "failed",
      label: `${summary.failed} failed`,
    };
  if (summary.pending)
    return {
      ...summary,
      className: "pending",
      label: `${summary.pending} pending`,
    };
  return {
    ...summary,
    className: "success",
    label: `${summary.success} passed`,
  };
}

async function loadPullRequests(content) {
  if (!state.app.github?.available) {
    content.innerHTML =
      '<div class="tool-empty"><strong>GitHub CLI is not installed</strong><p>Install and authenticate <code>gh</code> to list pull requests here.</p></div>';
    return;
  }
  if (!state.app.github?.authenticated) {
    content.innerHTML =
      '<div class="tool-empty"><strong>GitHub CLI is not signed in</strong><p>Run <code>gh auth login</code>, then refresh GitDesk.</p><button class="secondary-button" data-command="github-account">Connection help</button></div>';
    return;
  }
  content.innerHTML =
    '<div class="tool-empty busy">Loading pull requests</div>';
  try {
    const prs = await api("/api/pull-requests");
    content.innerHTML = prs.length
      ? prs
          .map(
            (pr) => {
              const checks = pullRequestChecks(pr.statusCheckRollup || []);
              return `<div class="tool-card pull-request-card"><span class="pr-number">#${pr.number}</span><div class="tool-card-main"><strong>${html(pr.title)} ${pr.isDraft ? '<span class="draft-label">Draft</span>' : ""}</strong><small>${html(pr.headRefName)} → ${html(pr.baseRefName)} · @${html(pr.author?.login || "unknown")}</small><span class="check-summary ${checks.className}"><i></i>${html(checks.label)}</span></div><div class="tool-card-actions"><button class="secondary-button" data-tool-action="gh-pr-view" data-ref="${pr.number}">Open</button><button class="secondary-button" data-tool-action="gh-pr-checkout" data-ref="${pr.number}">Check out</button>${checks.failed ? `<button class="secondary-button" data-tool-action="gh-pr-rerun-checks" data-ref="${pr.number}">Re-run failed</button>` : ""}</div></div>`;
            },
          )
          .join("")
      : '<div class="tool-empty">No open pull requests.</div>';
  } catch (e) {
    content.innerHTML = `<div class="tool-empty"><strong>Could not load pull requests</strong><p>${html(e.message)}</p></div>`;
  }
}

const commands = {
  "repository-picker": (e) => repositoryPopover(e.currentTarget),
  "branch-picker": (e) => branchPopover(e.currentTarget),
  refresh: () => refresh({ preserveSelection: true }),
  "repository-tools": () => state.app?.repository && openDrawer("branches"),
  "repository-lock": () => showIndexLockRecovery({ manual: true }),
  "github-account": () => githubAccountDialog(),
  "shortcut-help": () => shortcutHelp(),
  "load-github-repositories": () => loadGitHubRepositories(),
  "open-remote": () =>
    perform("open-remote", {}, `Opened ${hostLabel(state.app?.repository?.provider)}`, {
      refreshState: false,
    }),
  "update-default": () => updateFromDefaultDialog(),
  "preview-pr": () => previewPullRequest(),
  "open-repository": () => dialogs.openRepository(),
  "clone-repository": () => dialogs.cloneRepository(),
  "create-repository": () => dialogs.createRepository(),
  "new-branch": () => dialogs.newBranch(),
  "rename-branch": () => dialogs.renameBranch(),
  "delete-branch": () => dialogs.deleteBranch(),
  merge: () => dialogs.merge(),
  rebase: () => dialogs.rebase(),
  stash: () => dialogs.stash(),
  settings: () => dialogs.settings(),
  about: () =>
    showModal({
      eyebrow: "GITDESK",
      title: `GitDesk ${state.app?.version || ""}`,
      body: `<div class="notice">An original visual Git client for Ubuntu, built with Go and the system WebKitGTK engine.</div><div class="list-box" style="margin-top:12px"><div class="list-box-row"><span>Platform</span><code style="margin-left:auto">${html(state.app?.platform || "")}</code></div><div class="list-box-row"><span>Git</span><code style="margin-left:auto">${html(state.app?.gitVersion || "")}</code></div></div>`,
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
      if (state.currentDiff) renderDiff(state.currentDiff, target);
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
  "pull-requests": () => {
    closeModal();
    openDrawer("pull-requests");
  },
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
  "commit-options": () => $("#commitOptions").classList.toggle("hidden"),
  "toggle-diff-stage": () => {
    if (state.selectedFile) {
      state.selectedFile.staged = !state.selectedFile.staged;
      loadDiff(state.selectedFile);
    }
  },
  "select-all-lines": () => selectAllDiffLines(),
  "clear-selected-lines": () => clearSelectedDiffLines(),
  "apply-selected-lines": async () => {
    const patch = selectedLinesPatch();
    if (!patch) return toast("Select changed lines", "Click or drag across changed line numbers first.", "error");
    const unstage = !!state.selectedFile?.staged;
    await perform(
      "apply-patch",
      { patch, mode: unstage ? "unstage" : "staged" },
      unstage ? "Selected lines unstaged" : "Selected lines staged",
    );
  },
  "diff-settings": () => dialogs.settings(),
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
      return toast("Add a remote first", "Use Operations → Remotes.", "error");
    if (!r.upstream || r.upstreamGone)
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
    if (r.behind)
      return perform(
        "pull",
        { mode: state.app.preferences.defaultPullRebase ? "rebase" : "" },
        "Pull completed",
      );
    if (r.ahead)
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
  palette: (e) => commandPalette(e?.currentTarget || $(".command-button")),
  compare: () => {
    const repository = state.app.repository;
    const locals = repository.branches.filter((branch) => !branch.remote);
    const defaultBranch = repository.defaultBranch?.split("/").pop() || locals.find((branch) => !branch.current)?.name || repository.branch;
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
          `/compare?${query}`,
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
  "new-remote": () =>
    showModal({
      title: "Add a remote",
      body: `<form class="form-grid">${field("remote", "Name", "origin", { required: true })}${field("url", "Remote URL", "", { required: true })}</form>`,
      submit: "Add remote",
      onSubmit: (v) => perform("remote-add", v, "Remote added"),
    }),
  "edit-remote": (e) =>
    showModal({
      title: "Edit remote URL",
      body: `<form class="form-grid">${field("remote", "Name", e.currentTarget.dataset.remote, { required: true })}${field("url", "Remote URL", e.currentTarget.dataset.url, { required: true })}</form>`,
      submit: "Save remote",
      onSubmit: (v) => perform("remote-set-url", v, "Remote updated"),
    }),
  "new-pr": () => {
    const repo = state.app.repository;
    const defaultTitle =
      state.history.find((commit) => commit.oid === repo.head)?.subject ||
      `Merge ${repo.branch} into ${repo.defaultBranch || "main"}`;
    showModal({
      title: "Create a pull request",
      wide: true,
      body: `<form class="form-grid two">${field("message", "Title", defaultTitle, { required: true, full: true })}${field("target", "Base branch", repo.defaultBranch || "main", { required: true })}${field("ref", "Head branch", repo.branch, { required: true })}<div class="field full"><label>Description</label><textarea name="body" rows="8" placeholder="Describe the purpose of this change and anything reviewers should test."></textarea></div><label><input type="checkbox" name="draft" value="true"> Create as draft</label></form>`,
      submit: "Create pull request",
      onSubmit: async (v) => {
        if (!repo.upstream) {
          const published = await perform(
            "branch-publish",
            { ref: repo.branch, remote: repo.remoteName || repo.remotes[0]?.name || "origin" },
            "Branch published",
            { refreshHistory: true },
          );
          if (!published) return false;
        }
        return perform(
          "gh-pr-create",
          {
            message: v.message,
            target: v.target,
            ref: v.ref,
            options: { body: v.body || "", draft: String(v.draft === "true") },
          },
          "Pull request created",
        );
      },
    });
  },
  "new-issue": () =>
    showModal({
      title: "Create an issue",
      wide: true,
      body: `<form class="form-grid">${field("message", "Title", "", { required: true })}<div class="field"><label>Description</label><textarea name="body" rows="10"></textarea></div></form>`,
      submit: "Create issue",
      onSubmit: (v) =>
        perform(
          "gh-issue-create",
          { message: v.message, options: { body: v.body || "" } },
          "Issue created",
        ),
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
        if (
          v.force === "true" &&
          state.app.preferences.confirmForcePush &&
          !confirm("Force-push this branch with lease?")
        )
          return false;
        return perform(
          "push",
          { remote: v.remote, ref: v.ref, force: v.force === "true" },
          "Push completed",
        );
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
    renderDiff(state.currentDiff, target);
  } catch (error) {
    toast("Could not change diff layout", error.message, "error");
  }
}

function commandPalette(anchor) {
  const entries = [
    ["open-repository", "Open repository"],
    ["clone-repository", "Clone repository"],
    ["create-repository", "Create repository"],
    ["refresh", "Refresh repository"],
    ["repository-lock", "Inspect repository lock"],
    ["github-account", "GitHub account"],
    ["new-branch", "Create branch"],
    ["merge", "Merge branch"],
    ["rebase", "Rebase branch"],
    ["pull-options", "Pull options"],
    ["push-options", "Push options"],
    ["update-default", "Update from default branch"],
    ["preview-pr", "Preview pull request"],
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
    ["pull-requests", "Pull requests"],
    ["submodule-update", "Update submodules"],
    ["lfs-pull", "Pull Git LFS objects"],
    ["shortcut-help", "Keyboard shortcuts"],
    ["settings", "Settings"],
  ];
  const independent = new Set([
    "open-repository",
    "clone-repository",
    "create-repository",
    "github-account",
    "shortcut-help",
    "settings",
  ]);
  const hasRepository = !!state.app?.repository;
  openPopover(
    anchor,
    `<div class="popover-search"><input id="commandFilter" placeholder="Type a command"></div><div id="commandItems">${entries.map(([id, label]) => `<button class="popover-item" data-command="${id}" data-filter-value="${label.toLowerCase()}" ${!hasRepository && !independent.has(id) ? "disabled" : ""}>${html(label)}</button>`).join("")}</div>`,
    390,
  );
  setTimeout(() => $("#commandFilter")?.focus(), 0);
}

document.addEventListener("click", async (event) => {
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
    applicationMenu(menu, menu.dataset.menu);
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
    const index = Number(lineSelect.dataset.diffSelect);
    setDiffLineSelection(index, !state.selectedDiffLines.has(index));
    return;
  }
  const hunkSelect = event.target.closest("[data-diff-hunk]");
  if (hunkSelect) {
    event.preventDefault();
    event.stopPropagation();
    setHunkSelection(Number(hunkSelect.dataset.diffHunk));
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
    const files = visibleChangedFiles();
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
    openPath(open.dataset.openPath);
    return;
  }
  const remove = event.target.closest("[data-remove-path]");
  if (remove) {
    event.stopPropagation();
    try {
      await api("/api/repositories/remove", {
        method: "POST",
        body: { path: remove.dataset.removePath },
      });
      await refresh({ quiet: true });
    } catch (error) {
      toast("Could not remove repository", error.message, "error");
    }
    return;
  }
  const fileScope = event.target.closest("[data-file-scope]");
  if (fileScope) {
    state.fileScope = fileScope.dataset.fileScope || "all";
    $$('[data-file-scope]').forEach((chip) =>
      chip.classList.toggle("active", chip === fileScope),
    );
    renderFiles(state.app?.repository?.files || [], true);
    return;
  }
  if (event.target.closest("#clearFileFilter")) {
    state.fileFilter = "";
    $("#fileFilter").value = "";
    renderFiles(state.app?.repository?.files || [], true);
    $("#fileFilter").focus();
    return;
  }
  const fileMenu = event.target.closest("[data-file-menu]");
  if (fileMenu) {
    const path = fileMenu.dataset.fileMenu;
    const f = state.app.repository.files.find((x) => x.path === path);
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
    openPopover(
      fileMenu,
      `${f?.conflicted ? `<div class="popover-section">Resolve conflict</div><button class="popover-item" data-file-action="conflict-ours" data-path="${html(path)}">Use current branch version</button><button class="popover-item" data-file-action="conflict-theirs" data-path="${html(path)}">Use incoming version</button><button class="popover-item" data-file-action="conflict-resolved" data-path="${html(path)}">Mark as resolved</button><div class="popover-divider"></div>` : ""}<button class="popover-item" data-file-action="stage" data-path="${html(path)}" ${canStage ? "" : "disabled"}>${stageLabel}</button><button class="popover-item" data-file-action="unstage" data-path="${html(path)}" ${canUnstage ? "" : "disabled"}>${unstageLabel}</button><button class="popover-item" data-file-action="patch" data-path="${html(path)}">Apply partial patch…</button><div class="popover-divider"></div><button class="popover-item" data-file-action="open" data-path="${html(path)}">Open in editor</button><button class="popover-item" data-file-action="reveal" data-path="${html(path)}">Show in file manager</button><button class="popover-item" data-file-action="copy-path" data-path="${html(path)}">Copy relative path</button><div class="popover-divider"></div><button class="popover-item" data-file-action="ignore-path" data-path="${html(path)}">Ignore this path</button><button class="popover-item" data-file-action="ignore-extension" data-path="${html(path)}" ${extension ? "" : "disabled"}>Ignore files with this extension</button><div class="popover-divider"></div><button class="popover-item danger-item" data-file-action="discard" data-path="${html(path)}">${f?.kind === "untracked" ? "Move untracked path to Trash" : "Discard working changes"}</button>`,
      290,
    );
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
    await perform(
      "branch-switch",
      { ref: branch.dataset.switchBranch },
      "Branch switched",
    );
    return;
  }
  const bulk = event.target.closest("[data-bulk-action]");
  if (bulk) {
    closePopover();
    const action = bulk.dataset.bulkAction;
    if (action === "stash-all") dialogs.stash();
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
      const patch = selectedLinesPatch();
      if (patch) await perform("apply-patch", { patch, mode: "reverse" }, "Selected lines discarded");
    }
    return;
  }
  const commitAction = event.target.closest("[data-commit-action]");
  if (commitAction) {
    closePopover();
    const { commitAction: action, ref } = commitAction.dataset;
    const commitData = state.history.find((c) => c.oid === ref) || { oid: ref, subject: "" };
    if (action === "amend") dialogs.amendCommit(commitData);
    else if (action === "undo") commands["undo-commit"]();
    else if (action === "checkout") await perform("checkout-commit", { ref }, "Commit checked out");
    else if (action === "reorder") commands["reorder-commits"]();
    else if (action === "revert") await perform("revert-commit", { ref }, "Commit reverted");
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
    state.drawer = drawerTab.dataset.drawerTab;
    renderDrawer();
    return;
  }
  const picker = event.target.closest("[data-pick]");
  if (picker) {
    chooseDirectory(picker.dataset.pick);
    return;
  }
  const cloneRepository = event.target.closest("[data-clone-repository]");
  if (cloneRepository) {
    const urlInput = $('input[name="URL"]', $("#modalBody"));
    const pathInput = $("#clonePath");
    if (urlInput) urlInput.value = cloneRepository.dataset.cloneRepository;
    if (pathInput && !pathInput.value) {
      pathInput.placeholder = `/home/you/projects/${cloneRepository.dataset.cloneName || "repository"}`;
      pathInput.focus();
    }
    $$('[data-clone-repository]').forEach((item) =>
      item.classList.toggle("selected", item === cloneRepository),
    );
    return;
  }
  const copyValue = event.target.closest("[data-copy-value]");
  if (copyValue) {
    await copyText(copyValue.dataset.copyValue);
    toast("Command copied", copyValue.dataset.copyValue);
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
    renderHistory();
    commitContextMenu(commit, event.clientX, event.clientY);
    return;
  }
  if (event.target.closest("[data-changes-menu]")) {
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
  if (event.target.id === "fileFilter") {
    state.fileFilter = event.target.value;
    renderFiles(state.app?.repository?.files || [], true);
    return;
  }
  if (event.target.id === "githubRepoFilter") {
    renderGitHubRepositories();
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
    state.tab = tab.dataset.tab;
    $$("[data-tab]").forEach((t) => t.classList.toggle("active", t === tab));
    $("#changesPanel").classList.toggle("hidden", state.tab !== "changes");
    $("#historyPanel").classList.toggle("hidden", state.tab !== "history");
    if (state.tab === "history") {
      $("#stageModeButton").classList.add("hidden");
      $("#conflictToolbar").classList.add("hidden");
      $("#openFileButton").classList.add("hidden");
      $("#revealFileButton").classList.add("hidden");
      $("#partialStageButton").classList.add("hidden");
  $("#lineStageBar")?.classList.add("hidden");
      $("#diffView").classList.add("hidden");
      if (!state.history.length) loadHistory(true);
      else if (state.selectedCommits.length > 1)
        showCommitRange(state.selectedCommits);
      else if (state.selectedCommit) showCommit(state.selectedCommit);
      else showCommit(state.history[0].oid);
    } else {
      $("#commitDetail").classList.add("hidden");
      if (state.selectedFile) loadDiff(state.selectedFile, true);
      else {
        $("#stageModeButton").classList.add("hidden");
        $("#conflictToolbar").classList.add("hidden");
        $("#openFileButton").classList.add("hidden");
        $("#revealFileButton").classList.add("hidden");
        $("#partialStageButton").classList.add("hidden");
  $("#lineStageBar")?.classList.add("hidden");
        $("#toggleCommitPaneButton").classList.add("hidden");
        $("#diffView").classList.add("hidden");
        $("#emptyContent").classList.remove("hidden");
        $("#contentTitle").textContent = "Select a file";
        $("#contentSubtitle").textContent = "";
        $("#diffStats").innerHTML = "";
      }
    }
  }),
);

async function submitCommit(body, summary) {
  if (state.busy) {
    toast("GitDesk is busy", "Wait for the current operation to finish before committing.", "error");
    return false;
  }
  setBusy(true, "Creating commit…");
  try {
    await api("/api/commit", { method: "POST", body });
    $("#commitSummary").value = "";
    $("#commitDescription").value = "";
    toast("Commit created", summary);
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

$("#commitForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const summary = $("#commitSummary").value.trim();
  if (!summary) return;
  const body = {
    summary,
    description: $("#commitDescription").value,
    amend: $("#commitAmend").checked,
    sign: $("#commitSign").checked,
    bypassHooks: $("#commitBypass").checked,
    coauthors: $("#commitCoauthors")
      .value.split(",")
      .map((x) => x.trim())
      .filter(Boolean),
  };
  await submitCommit(body, summary);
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
    if (!$("#modalLayer").classList.contains("hidden")) closeModal();
    else if (!$("#drawerLayer").classList.contains("hidden")) closeDrawer();
    else closePopover();
    return;
  }
  if (event.key === "F5") {
    event.preventDefault();
    refresh({ preserveSelection: true });
    return;
  }
  if (!(event.ctrlKey || event.metaKey)) return;
  const key = event.key.toLowerCase();
  const repo = state.app?.repository;
  if (key === "enter" && repo) {
    event.preventDefault();
    $("#commitForm").requestSubmit();
  } else if (key === "k") {
    event.preventDefault();
    commandPalette($(".command-button"));
  } else if (key === "o" && !event.shiftKey) {
    event.preventDefault();
    dialogs.openRepository();
  } else if (key === "o" && event.shiftKey) {
    event.preventDefault();
    dialogs.cloneRepository();
  } else if (key === "n" && !event.shiftKey) {
    event.preventDefault();
    dialogs.createRepository();
  } else if (key === "n" && event.shiftKey && state.app?.repository) {
    event.preventDefault();
    dialogs.newBranch();
  } else if (key === "1" && state.app?.repository) {
    event.preventDefault();
    $('[data-tab="changes"]').click();
  } else if (key === "2" && state.app?.repository) {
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
  } else if (key === "g" && repo) {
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
    dialogs.stash();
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
  } else if (key === "i" && repo) {
    event.preventDefault();
    commands["new-issue"]();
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
