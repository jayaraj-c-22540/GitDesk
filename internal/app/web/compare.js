"use strict";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const token = $('meta[name="gitdesk-token"]').content;

const state = {
  app: null,
  comparison: null,
  selectedPath: "",
  viewed: new Set(),
  query: "",
  fileFilter: "all",
  sidebarTab: "navigation",
  reviewTab: "files",
  layout: "split",
  wrap: true,
  whitespace: false,
  context: 3,
  collapsedFolders: new Set(),
  folderPaths: new Set(),
  diffCache: new Map(),
  compareRequest: 0,
  diffRequest: 0,
  busy: false,
};

const html = (value = "") =>
  String(value).replace(
    /[&<>'"]/g,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        "'": "&#39;",
        '"': "&quot;",
      })[character],
  );

const icon = (name, extra = "") =>
  `<svg class="icon ${extra}" aria-hidden="true"><use href="/assets/icons.svg#icon-${name}"></use></svg>`;

const basename = (path = "") => {
  const pieces = path.split("/").filter(Boolean);
  return pieces.pop() || path;
};

const dirname = (path = "") => {
  const pieces = path.split("/");
  pieces.pop();
  return pieces.join("/");
};

const shortOID = (oid = "") => oid.slice(0, 8);

const relativeDate = (value) => {
  const milliseconds = new Date(value).getTime();
  if (!Number.isFinite(milliseconds)) return value || "";
  const seconds = Math.max(1, Math.floor((Date.now() - milliseconds) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 2592000) return `${Math.floor(seconds / 86400)}d ago`;
  return new Date(value).toLocaleDateString();
};

const initials = (name = "") =>
  name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0] || "")
    .join("")
    .toUpperCase() || "G";

const avatarHue = (name = "") =>
  [...name].reduce((total, character) => total + character.charCodeAt(0), 0) % 360;

const statusCode = (kind = "modified") =>
  ({
    added: "A",
    deleted: "D",
    renamed: "R",
    copied: "C",
    typechange: "T",
    conflicted: "!",
  })[kind] || "M";

const statusLabel = (kind = "modified") =>
  ({
    added: "Added",
    deleted: "Deleted",
    renamed: "Renamed",
    copied: "Copied",
    typechange: "Type changed",
    conflicted: "Conflicted",
  })[kind] || "Modified";

async function api(path, options = {}) {
  const endpoint = path.split("?")[0];
  const diff = endpoint === "/api/compare/diff";
  const finishLoading = options.loading === false ? () => {} : window.gitdeskLoading.begin({
    target: diff ? $("#reviewFileCard") : $(".review-content"),
    key: diff ? "review-diff" : endpoint,
    label: diff ? "Loading compared file…" : endpoint === "/api/compare"
      ? "Comparing branches…" : endpoint === "/api/state" ? "Loading repository…" : "Opening file…",
  });
  try {
    const headers = { Accept: "application/json", ...(options.headers || {}) };
    const { loading, ...requestOptions } = options;
    const request = { ...requestOptions, headers };
    if (request.body && typeof request.body !== "string") {
      headers["Content-Type"] = "application/json";
      request.body = JSON.stringify(request.body);
    }
    if ((request.method || "GET") !== "GET") headers["X-GitDesk-Token"] = token;
    const workspace = window.location.pathname.match(/^\/windows\/\d+/)?.[0] || "";
    const response = await fetch(workspace + path, request);
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new Error(`Unexpected server response (${response.status})`);
    }
    if (!response.ok || !payload.ok) {
      throw new Error(payload.error || `Request failed (${response.status})`);
    }
    return payload.data;
  } finally {
    finishLoading();
  }
}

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

function setStatus(message = "Ready", mode = "ready") {
  $("#reviewStatus").textContent = message;
  const light = $("#reviewStatusLight");
  light.classList.toggle("busy", mode === "busy");
  light.classList.toggle("error", mode === "error");
}

function setBusy(value, message = "") {
  state.busy = value;
  $("#runComparison").disabled = value;
  $("#refreshReview").disabled = value;
  document.body.classList.toggle("is-busy", value);
  setStatus(message || (value ? "Working…" : "Ready"), value ? "busy" : "ready");
}

function toast(title, message = "", type = "success") {
  const node = document.createElement("div");
  node.className = `review-toast ${type}`;
  node.innerHTML = `<strong>${html(title)}</strong>${message ? `<p>${html(message)}</p>` : ""}`;
  $("#reviewToasts").append(node);
  window.setTimeout(() => window.gitdeskMotion.remove(node), type === "error" ? 7000 : 3300);
}

function resolvedTheme(preference = "dark") {
  if (preference !== "system") return preference;
  return window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

function branchOptions(branches, selected) {
  const local = branches.filter((branch) => !branch.remote);
  const remote = branches.filter((branch) => branch.remote);
  const options = (items) =>
    items
      .map(
        (branch) =>
          `<option value="${html(branch.name)}" ${branch.name === selected ? "selected" : ""}>${html(branch.name)}${branch.current ? " · current" : ""}</option>`,
      )
      .join("");
  return `${local.length ? `<optgroup label="Local branches">${options(local)}</optgroup>` : ""}${remote.length ? `<optgroup label="Remote branches">${options(remote)}</optgroup>` : ""}`;
}

function chooseInitialBranches(repository) {
  const params = new URLSearchParams(location.search);
  const names = new Set(repository.branches.map((branch) => branch.name));
  const localNames = repository.branches.filter((branch) => !branch.remote).map((branch) => branch.name);
  const requestedBase = params.get("base") || "";
  const requestedHead = params.get("head") || "";
  const current = repository.branch || localNames[0] || "";
  let base = names.has(requestedBase) ? requestedBase : "";
  let head = names.has(requestedHead) ? requestedHead : "";
  if (!base) {
    const preferred = repository.defaultBranch || "";
    const localDefault = preferred.includes("/") ? preferred.split("/").pop() : preferred;
    base = names.has(preferred)
      ? preferred
      : names.has(localDefault)
        ? localDefault
        : localNames.find((name) => name !== current) || current;
  }
  if (!head) head = names.has(current) ? current : localNames[0] || base;
  if (base === head && localNames.length > 1) {
    base = localNames.find((name) => name !== head) || base;
  }
  return { base, head };
}

function updateURL(base, head) {
  const url = new URL(location.href);
  url.searchParams.set("base", base);
  url.searchParams.set("head", head);
  url.searchParams.delete("token");
  history.replaceState(null, "", `${url.pathname}?${url.searchParams}`);
}

function comparisonFiles() {
  return state.comparison?.files || [];
}

function selectedFile() {
  return comparisonFiles().find((file) => file.path === state.selectedPath) || null;
}

function fileMatchesFilter(file) {
  const query = state.query.trim().toLowerCase();
  const queryMatch =
    !query ||
    file.path.toLowerCase().includes(query) ||
    (file.oldPath || "").toLowerCase().includes(query);
  if (!queryMatch) return false;
  switch (state.fileFilter) {
    case "viewed":
      return state.viewed.has(file.path);
    case "unviewed":
      return !state.viewed.has(file.path);
    case "added":
    case "modified":
    case "deleted":
    case "renamed":
      return file.kind === state.fileFilter;
    default:
      return true;
  }
}

function filteredFiles() {
  return comparisonFiles().filter(fileMatchesFilter);
}

function fileStats(file) {
  return `<span class="stat-add">+${Number(file.additions || 0)}</span><span class="stat-del">−${Number(file.deletions || 0)}</span>`;
}

function buildFileTree(files) {
  const root = { name: "", path: "", folders: new Map(), files: [] };
  for (const file of files) {
    const parts = file.path.split("/").filter(Boolean);
    let node = root;
    for (const segment of parts.slice(0, -1)) {
      const path = node.path ? `${node.path}/${segment}` : segment;
      if (!node.folders.has(segment)) {
        node.folders.set(segment, { name: segment, path, folders: new Map(), files: [] });
      }
      node = node.folders.get(segment);
    }
    node.files.push(file);
  }
  return root;
}

function subtreeCount(node) {
  let count = node.files.length;
  for (const child of node.folders.values()) count += subtreeCount(child);
  return count;
}

function renderTreeNode(node, depth = 0) {
  const folders = [...node.folders.values()].sort((a, b) => a.name.localeCompare(b.name));
  const files = [...node.files].sort((a, b) => basename(a.path).localeCompare(basename(b.path)));
  const output = [];
  for (const folder of folders) {
    state.folderPaths.add(folder.path);
    const collapsed = state.collapsedFolders.has(folder.path);
    output.push(
      `<button type="button" class="tree-folder ${collapsed ? "collapsed" : ""}" style="--depth:${depth}" data-tree-folder="${html(folder.path)}" aria-expanded="${!collapsed}" title="${html(folder.path)}">${icon("chevron-down", "chevron")}${icon(collapsed ? "folder" : "folder-open")}<span class="tree-label">${html(folder.name)}</span><span class="tree-count">${subtreeCount(folder)}</span></button>`,
    );
    if (!collapsed) output.push(renderTreeNode(folder, depth + 1));
  }
  for (const file of files) {
    const viewed = state.viewed.has(file.path);
    output.push(
      `<button type="button" class="tree-file ${file.path === state.selectedPath ? "selected" : ""}" style="--depth:${depth}" data-review-file="${html(file.path)}" title="${html(file.path)}"><span class="file-kind ${html(file.kind)}">${statusCode(file.kind)}</span><span class="tree-label">${html(basename(file.path))}</span><span class="viewed-dot ${viewed ? "done" : ""}" title="${viewed ? "Viewed" : "Not viewed"}"></span></button>`,
    );
  }
  return output.join("");
}

function collectFolderPaths(node) {
  for (const folder of node.folders.values()) {
    state.folderPaths.add(folder.path);
    collectFolderPaths(folder);
  }
}

function renderNavigation() {
  const files = filteredFiles();
  state.folderPaths = new Set();
  $("#navigationCount").textContent = `${files.length} file${files.length === 1 ? "" : "s"}`;
  const tree = buildFileTree(files);
  collectFolderPaths(tree);
  $("#fileTree").innerHTML = files.length
    ? renderTreeNode(tree)
    : `<div class="diff-empty">${icon("search", "empty-icon-small")}<h3>No matching files</h3><p>Change the search or active filter.</p></div>`;
  const allCollapsed = state.folderPaths.size > 0 && [...state.folderPaths].every((path) => state.collapsedFolders.has(path));
  $("#collapseFolders").textContent = allCollapsed ? "Expand all" : "Collapse all";
}

function renderFlatFiles() {
  const files = filteredFiles();
  $("#flatFileList").innerHTML = files.length
    ? files
        .map(
          (file) =>
            `<button type="button" class="flat-file-row ${file.path === state.selectedPath ? "selected" : ""}" data-review-file="${html(file.path)}"><span class="file-kind ${html(file.kind)}">${statusCode(file.kind)}</span><span class="flat-file-copy"><strong>${html(basename(file.path))}</strong><small>${[dirname(file.path), statusLabel(file.kind)].filter(Boolean).map(html).join(" · ")}</small></span><span class="viewed-dot ${state.viewed.has(file.path) ? "done" : ""}"></span></button>`,
        )
        .join("")
    : `<div class="diff-empty"><h3>No matching files</h3><p>Change the search or active filter.</p></div>`;
}

function renderSidebar() {
  renderNavigation();
  renderFlatFiles();
}

function renderProgress() {
  const files = comparisonFiles();
  const viewed = files.filter((file) => state.viewed.has(file.path)).length;
  $("#viewedProgress").textContent = `${viewed} / ${files.length} files viewed`;
  $("#viewedProgressBar").style.width = `${files.length ? (viewed / files.length) * 100 : 0}%`;
}

function renderComparisonSummary() {
  const comparison = state.comparison;
  if (!comparison) {
    $("#comparisonSummary").innerHTML = "";
    return;
  }
  $("#comparisonSummary").innerHTML = `<span class="summary-pill">${icon("git-commit")} ${comparison.headOnly} head-only</span><span class="summary-pill add">+${comparison.totalAdditions}</span><span class="summary-pill del">−${comparison.totalDeletions}</span>`;
}

function renderComparisonOverview() {
  const comparison = state.comparison;
  const files = comparisonFiles();
  $("#fileTabCount").textContent = files.length;
  $("#commitTabCount").textContent = comparison?.commits?.length || 0;
  $("#overviewFileCount").textContent = `${files.length} file${files.length === 1 ? "" : "s"} changed`;
  $("#overviewMeta").textContent = comparison
    ? `${comparison.base} → ${comparison.head} · +${comparison.totalAdditions} −${comparison.totalDeletions}`
    : "Choose branches to begin a review.";
  $("#mergeBaseLabel").textContent = comparison?.mergeBase
    ? `Merge base ${shortOID(comparison.mergeBase)}`
    : "";
  renderComparisonSummary();
  renderProgress();
  renderCommits();
}

function renderCommits() {
  const comparison = state.comparison;
  const commits = comparison?.commits || [];
  $("#commitsHeading").textContent = comparison
    ? `Commits in ${comparison.head} not in ${comparison.base}`
    : "Commits in compare branch";
  $("#commitsMeta").textContent = comparison
    ? `${commits.length} unique commit${commits.length === 1 ? "" : "s"}`
    : "";
  const list = $("#reviewCommitList");
  list.innerHTML = commits.length
    ? commits
        .map(
          (commit) =>
            `<article class="review-commit"><span class="commit-avatar" style="background:hsl(${avatarHue(commit.author)} 34% 43%)">${html(initials(commit.author))}</span><span class="commit-copy"><strong>${html(commit.subject)}</strong><small>${html(commit.author)} · ${html(relativeDate(commit.date))}</small>${commit.body ? `<span class="commit-body">${html(commit.body.trim().split("\n")[0])}</span>` : ""}</span><code class="commit-sha">${html(shortOID(commit.oid))}</code></article>`,
        )
        .join("")
    : `<div class="review-empty"><span class="empty-icon">${icon("git-commit")}</span><h2>No unique commits</h2><p>The compare branch does not contain commits that are absent from the base branch.</p></div>`;
  window.gitdeskMotion.finishContentChange(list, true);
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
  let inHunk = false;
  const lines = [];
  const rawLines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
  for (const raw of rawLines) {
    if (raw.startsWith("diff ")) inHunk = false;
    let kind = "context";
    let left = "";
    let right = "";
    let visible = true;
    const hunk = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      kind = "hunk";
      inHunk = true;
    } else if (
      (!inHunk && (raw.startsWith("+++ ") || raw.startsWith("--- "))) ||
      raw.startsWith("diff ") ||
      raw.startsWith("index ") ||
      raw.startsWith("new file") ||
      raw.startsWith("deleted file") ||
      raw.startsWith("old mode") ||
      raw.startsWith("new mode") ||
      raw.startsWith("similarity ") ||
      raw.startsWith("rename ") ||
      raw.startsWith("Binary files") ||
      raw.startsWith("Submodule ") ||
      raw.startsWith("\\ No newline")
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
    } else {
      left = oldNo++;
      right = newNo++;
    }
    lines.push({ raw, kind, left, right, visible });
  }
  return { lines, additions, deletions };
}

function highlightCode(raw, ranges, kind, prefixLength = 0) {
  const paint = window.gitdeskInlineDiff.painter(raw, ranges, kind, html, prefixLength);
  const pattern = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/.*$|\/\*.*?\*\/|\b(?:break|case|catch|class|const|continue|default|defer|do|else|enum|export|extends|false|finally|for|func|function|go|if|import|in|interface|let|map|new|null|package|private|protected|public|range|return|select|static|struct|switch|this|throw|true|try|type|var|while)\b|\b\d+(?:\.\d+)?\b)/gm;
  let output = "";
  let offset = 0;
  for (const match of raw.matchAll(pattern)) {
    output += paint(offset, match.index);
    const value = match[0];
    const className =
      value.startsWith("//") || value.startsWith("/*")
        ? "syntax-comment"
        : /^["'`]/.test(value)
          ? "syntax-string"
          : /^\d/.test(value)
            ? "syntax-number"
            : "syntax-keyword";
    output += `<span class="${className}">${paint(match.index, match.index + value.length)}</span>`;
    offset = match.index + value.length;
  }
  return output + paint(offset, raw.length);
}

function renderUnified(parsed) {
  const { ranges } = window.gitdeskInlineDiff.prepare(parsed.lines);
  return `<div class="diff-table">${parsed.lines
    .filter((line) => line.visible !== false)
    .map(
      (line) =>
        `<div class="diff-line ${line.kind}"><span class="line-no">${line.left}</span><span class="line-no">${line.right}</span><span class="line-code">${highlightCode(line.raw, ranges.get(line), line.kind, 1)}</span></div>`,
    )
    .join("")}</div>`;
}

function splitCell(line, side, ranges) {
  if (!line) return '<span class="split-no blank"></span><span class="split-code blank"></span>';
  const number = side === "left" ? line.left : line.right;
  const source = ["add", "del"].includes(line.kind)
    ? line.raw.slice(1)
    : line.raw.startsWith(" ")
      ? line.raw.slice(1)
      : line.raw;
  return `<span class="split-no ${line.kind}">${number}</span><span class="split-code ${line.kind}">${highlightCode(source, ranges, line.kind)}</span>`;
}

function renderSplit(parsed) {
  const { ranges, blocks } = window.gitdeskInlineDiff.prepare(parsed.lines);
  const rows = [];
  for (let index = 0; index < parsed.lines.length; ) {
    const line = parsed.lines[index];
    if (line.kind === "meta" || line.kind === "hunk") {
      if (line.visible !== false) {
        rows.push(`<div class="split-row"><div class="split-meta ${line.kind}">${html(line.raw)}</div></div>`);
      }
      index += 1;
      continue;
    }
    const block = blocks.get(line);
    if (block) {
      for (const [before, after] of block.rows) {
        rows.push(
          `<div class="split-row">${splitCell(before, "left", ranges.get(before))}${splitCell(after, "right", ranges.get(after))}</div>`,
        );
      }
      for (const marker of block.markers)
        rows.push(`<div class="split-row"><div class="split-meta meta">${html(marker.raw)}</div></div>`);
      index = block.next;
      continue;
    }
    if (line.kind === "del") {
      rows.push(`<div class="split-row">${splitCell(line, "left")}${splitCell(null, "right")}</div>`);
      index++;
      continue;
    }
    if (line.kind === "add") {
      rows.push(`<div class="split-row">${splitCell(null, "left")}${splitCell(line, "right")}</div>`);
      index += 1;
      continue;
    }
    rows.push(`<div class="split-row">${splitCell(line, "left")}${splitCell(line, "right")}</div>`);
    index += 1;
  }
  return `<div class="split-diff"><div class="split-column-header"><span>Before · ${html(state.comparison?.base || "base")}</span><span>After · ${html(state.comparison?.head || "compare")}</span></div>${rows.join("")}</div>`;
}

function renderSelectedFileHeader(file) {
  $("#selectedFileName").textContent = basename(file.path);
  $("#selectedFileDirectory").textContent = file.oldPath
    ? `${file.oldPath} → ${file.path}`
    : dirname(file.path);
  const badge = $("#selectedFileStatus");
  badge.textContent = statusCode(file.kind);
  badge.className = `file-status-icon ${file.kind}`;
  badge.title = statusLabel(file.kind);
  $("#selectedFileStats").innerHTML = fileStats(file);
  $("#markViewed").checked = state.viewed.has(file.path);
  $("#openComparedFile").disabled = file.kind === "deleted";
}

function diffCacheKey(file) {
  return [
    state.comparison?.base,
    state.comparison?.head,
    file.path,
    state.whitespace,
    state.context,
  ].join("\u0000");
}

async function loadSelectedDiff({ force = false } = {}) {
  const file = selectedFile();
  if (!file || !state.comparison) return;
  const request = ++state.diffRequest;
  const key = diffCacheKey(file);
  const target = $("#reviewDiff");
  const motion = window.gitdeskMotion;
  const previousPath = target.dataset.path;
  motion.beginContentChange(target);
  setStatus(`Loading ${file.path}…`, "busy");
  try {
    let result = force ? undefined : state.diffCache.get(key);
    if (!result) {
      const query = new URLSearchParams({
        base: state.comparison.mergeBase,
        head: state.comparison.headOid,
        path: file.path,
        whitespace: String(state.whitespace),
        context: String(state.context),
      });
      result = await api(`/api/compare/diff?${query}`);
      if (request !== state.diffRequest) return;
      if (state.diffCache.size >= 16) state.diffCache.delete(state.diffCache.keys().next().value);
      state.diffCache.set(key, result);
    }
    if (request !== state.diffRequest || file.path !== state.selectedPath) return;
    renderSelectedFileHeader(file);
    if (result.notice) {
      target.innerHTML = `<div class="diff-empty"><h3>Diff preview unavailable</h3><p>${html(result.notice)}</p></div>`;
      setStatus("Diff preview unavailable");
      return;
    }
    const text = result.diff || "";
    if (!text.trim()) {
      target.innerHTML = `<div class="diff-empty"><span class="empty-icon">${icon(file.binary ? "file" : "check-circle")}</span><h3>${file.binary ? "Binary file" : "No textual differences"}</h3><p>${file.binary ? "Git cannot render a line-by-line preview for this binary file." : "The selected comparison options contain no visible changes for this file."}</p></div>`;
      setStatus("Ready");
      return;
    }
    const parsed = parseDiff(text);
    target.innerHTML = state.layout === "split" ? renderSplit(parsed) : renderUnified(parsed);
    setStatus(`Reviewing ${file.path}`);
  } catch (error) {
    if (request !== state.diffRequest) return;
    renderSelectedFileHeader(file);
    target.innerHTML = `<div class="error-state"><span class="empty-icon">${icon("alert-triangle")}</span><h3>Unable to load this diff</h3><p>${html(error.message)}</p></div>`;
    setStatus("Diff failed", "error");
    toast("Unable to load diff", error.message, "error");
  } finally {
    if (request === state.diffRequest) {
      target.dataset.path = file.path;
      target.classList.toggle("wrap-lines", state.wrap);
      if (previousPath !== file.path) {
        target.scrollTop = 0;
        target.scrollLeft = 0;
      }
      motion.finishContentChange(target, true);
    }
  }
}

async function selectFile(path, options = {}) {
  const file = comparisonFiles().find((item) => item.path === path);
  if (!file) return;
  state.selectedPath = path;
  window.gitdeskMotion.setVisible($("#reviewEmpty"), false);
  window.gitdeskMotion.setVisible($("#reviewFileCard"), true);
  renderSelectedFileHeader(file);
  $$("[data-review-file]").forEach((row) =>
    row.classList.toggle("selected", row.dataset.reviewFile === path),
  );
  if (!options.restore) saveReview({ selected: path });
  await loadSelectedDiff(options);
}

function moveFileSelection(direction) {
  const files = comparisonFiles();
  if (!files.length) return;
  let index = files.findIndex((file) => file.path === state.selectedPath);
  if (index < 0) index = direction > 0 ? -1 : 0;
  const next = (index + direction + files.length) % files.length;
  selectFile(files[next].path);
}

function setViewed(path, viewed) {
  const version = comparisonFiles().find((file) => file.path === path)?.version;
  if (!version) return;
  if (viewed) state.viewed.add(path);
  else state.viewed.delete(path);
  saveReview({ path, version: viewed ? version : "" });
  renderProgress();
  renderSidebar();
  const file = selectedFile();
  if (file) $("#markViewed").checked = state.viewed.has(file.path);
}

let pendingReviewSave = Promise.resolve();
function saveReview(update) {
  const { repository, base, head } = state.comparison;
  pendingReviewSave = pendingReviewSave
    .then(() => api("/api/compare/review", {
      method: "POST",
      body: { repository, base, head, ...update },
      keepalive: true,
      loading: false,
    }))
    .catch((error) => toast("Could not save review", error.message, "error"));
}

function resetReviewContent() {
  state.selectedPath = "";
  state.diffRequest += 1;
  window.gitdeskMotion.finishContentChange($("#reviewDiff"));
  window.gitdeskMotion.setVisible($("#reviewFileCard"), false);
  window.gitdeskMotion.setVisible($("#reviewEmpty"), true);
  $("#reviewEmpty").innerHTML = `<span class="empty-icon">${icon("arrow-left-right")}</span><h2>No changed files</h2><p>These branches currently have no file changes in the selected comparison direction.</p>`;
}

async function runComparison() {
  const base = $("#baseBranch").value;
  const head = $("#headBranch").value;
  if (!base || !head) {
    toast("Choose two branches", "A base and compare branch are required.", "error");
    return;
  }
  if (base === head) {
    toast("Choose different branches", "The base and compare branch cannot be the same.", "error");
    return;
  }
  const request = ++state.compareRequest;
  state.diffRequest += 1;
  window.gitdeskMotion.beginContentChange($("#reviewCommitList"));
  setBusy(true, `Comparing ${base} and ${head}…`);
  $("#overviewMeta").textContent = "Calculating commits and changed files…";
  try {
    const query = new URLSearchParams({ base, head });
    await pendingReviewSave;
    if (request !== state.compareRequest) return;
    const comparison = await api(`/api/compare?${query}`);
    if (request !== state.compareRequest) return;
    state.comparison = comparison;
    state.diffCache.clear();
    state.collapsedFolders.clear();
    state.viewed = new Set(Object.keys(comparison.review?.viewed || {}));
    const previousPath = comparison.review?.selected || "";
    updateURL(base, head);
    renderComparisonOverview();
    renderSidebar();
    const nextPath = comparison.files.some((file) => file.path === previousPath)
      ? previousPath
      : comparison.files[0]?.path || "";
    if (nextPath) await selectFile(nextPath, { restore: true });
    else resetReviewContent();
    if (request === state.compareRequest && !nextPath) setStatus(`Compared ${base} with ${head}`);
  } catch (error) {
    if (request !== state.compareRequest) return;
    state.comparison = null;
    renderComparisonOverview();
    renderSidebar();
    resetReviewContent();
    setStatus("Comparison failed", "error");
    toast("Comparison failed", error.message, "error");
  } finally {
    if (request === state.compareRequest) setBusy(false);
  }
}

function activateReviewTab(tab) {
  state.reviewTab = tab;
  $$("[data-review-tab]").forEach((button) => button.classList.toggle("active", button.dataset.reviewTab === tab));
  window.gitdeskMotion.setVisible($("#filesView"), tab === "files");
  window.gitdeskMotion.setVisible($("#commitsView"), tab === "commits");
}

function activateSidebarTab(tab) {
  state.sidebarTab = tab;
  $$("[data-sidebar-tab]").forEach((button) => button.classList.toggle("active", button.dataset.sidebarTab === tab));
  window.gitdeskMotion.setVisible($("#navigationPanel"), tab === "navigation");
  window.gitdeskMotion.setVisible($("#filterPanel"), tab === "filter");
}

function collapseOrExpandAll() {
  const allCollapsed = state.folderPaths.size > 0 && [...state.folderPaths].every((path) => state.collapsedFolders.has(path));
  if (allCollapsed) state.collapsedFolders.clear();
  else state.folderPaths.forEach((path) => state.collapsedFolders.add(path));
  renderNavigation();
}

function installEvents() {
  $("#closeReview").addEventListener("click", () => window.close());
  $("#refreshReview").addEventListener("click", () => runComparison());
  $("#runComparison").addEventListener("click", () => runComparison());
  $("#baseBranch").addEventListener("keydown", (event) => {
    if (event.key === "Enter") runComparison();
  });
  $("#headBranch").addEventListener("keydown", (event) => {
    if (event.key === "Enter") runComparison();
  });
  $$("[data-review-tab]").forEach((button) =>
    button.addEventListener("click", () => activateReviewTab(button.dataset.reviewTab)),
  );
  $$("[data-sidebar-tab]").forEach((button) =>
    button.addEventListener("click", () => activateSidebarTab(button.dataset.sidebarTab)),
  );
  $("#reviewSearch").addEventListener("input", (event) => {
    state.query = event.target.value;
    $("#clearReviewSearch").classList.toggle("hidden", !state.query);
    renderSidebar();
  });
  $("#clearReviewSearch").addEventListener("click", () => {
    state.query = "";
    $("#reviewSearch").value = "";
    $("#clearReviewSearch").classList.add("hidden");
    renderSidebar();
    $("#reviewSearch").focus();
  });
  $("#collapseFolders").addEventListener("click", collapseOrExpandAll);
  $("#filterChips").addEventListener("click", (event) => {
    const button = event.target.closest("[data-file-filter]");
    if (!button) return;
    state.fileFilter = button.dataset.fileFilter;
    $$("[data-file-filter]").forEach((candidate) => candidate.classList.toggle("active", candidate === button));
    renderSidebar();
  });
  document.addEventListener("click", (event) => {
    const folder = event.target.closest("[data-tree-folder]");
    if (folder) {
      const path = folder.dataset.treeFolder;
      if (state.collapsedFolders.has(path)) state.collapsedFolders.delete(path);
      else state.collapsedFolders.add(path);
      renderNavigation();
      return;
    }
    const file = event.target.closest("[data-review-file]");
    if (file) selectFile(file.dataset.reviewFile);
  });
  $("#markViewed").addEventListener("change", (event) => setViewed(state.selectedPath, event.target.checked));
  $("#previousFile").addEventListener("click", () => moveFileSelection(-1));
  $("#nextFile").addEventListener("click", () => moveFileSelection(1));
  $("#copyComparedPath").addEventListener("click", async () => {
    if (!state.selectedPath) return;
    await copyText(state.selectedPath);
    toast("Path copied", state.selectedPath);
  });
  $("#openComparedFile").addEventListener("click", async () => {
    const file = selectedFile();
    if (!file || file.kind === "deleted") return;
    try {
      await api("/api/action", {
        method: "POST",
        body: { name: "open-file-editor", path: file.path },
      });
      toast("File opened", file.path);
    } catch (error) {
      toast("Unable to open file", error.message, "error");
    }
  });
  $("#contextLines").addEventListener("change", (event) => {
    state.context = Number(event.target.value);
    loadSelectedDiff();
  });
  $("#ignoreWhitespace").addEventListener("change", (event) => {
    state.whitespace = event.target.checked;
    loadSelectedDiff();
  });
  $("#wrapReview").addEventListener("click", () => {
    state.wrap = !state.wrap;
    $("#wrapReview").classList.toggle("active", state.wrap);
    $("#wrapReview").setAttribute("aria-pressed", String(state.wrap));
    $("#reviewDiff").classList.toggle("wrap-lines", state.wrap);
  });
  $$("[data-review-layout]").forEach((button) =>
    button.addEventListener("click", () => {
      state.layout = button.dataset.reviewLayout;
      $$("[data-review-layout]").forEach((candidate) => candidate.classList.toggle("active", candidate === button));
      loadSelectedDiff();
    }),
  );
  document.addEventListener("keydown", (event) => {
    const tag = document.activeElement?.tagName?.toLowerCase();
    if (["input", "select", "textarea"].includes(tag)) return;
    if (event.key === "j" || (event.altKey && event.key === "ArrowDown")) {
      event.preventDefault();
      moveFileSelection(1);
    } else if (event.key === "k" || (event.altKey && event.key === "ArrowUp")) {
      event.preventDefault();
      moveFileSelection(-1);
    } else if (event.key.toLowerCase() === "v") {
      event.preventDefault();
      setViewed(state.selectedPath, !state.viewed.has(state.selectedPath));
    } else if (event.key === "1") {
      state.layout = "unified";
      $$("[data-review-layout]").forEach((button) => button.classList.toggle("active", button.dataset.reviewLayout === "unified"));
      loadSelectedDiff();
    } else if (event.key === "2") {
      state.layout = "split";
      $$("[data-review-layout]").forEach((button) => button.classList.toggle("active", button.dataset.reviewLayout === "split"));
      loadSelectedDiff();
    } else if (event.key === "Escape") {
      window.close();
    }
  });
}

async function initialize() {
  installEvents();
  setBusy(true, "Loading repository…");
  try {
    state.app = await api("/api/state");
    document.body.dataset.theme = resolvedTheme(state.app.preferences?.theme || "dark");
    const preferences = state.app.preferences || {};
    state.layout = preferences.diffMode === "unified" ? "unified" : "split";
    state.wrap = preferences.wrapDiff !== false;
    state.whitespace = !!preferences.hideWhitespace;
    state.context = preferences.diffContext || 3;
    $("#contextLines").value = String(state.context);
    $("#ignoreWhitespace").checked = state.whitespace;
    $("#wrapReview").classList.toggle("active", state.wrap);
    $("#wrapReview").setAttribute("aria-pressed", String(state.wrap));
    $("#reviewDiff").classList.toggle("wrap-lines", state.wrap);
    $$("[data-review-layout]").forEach((button) => {
      button.classList.toggle("active", button.dataset.reviewLayout === state.layout);
    });
    const repository = state.app.repository;
    if (!repository) {
      throw new Error("Open a repository in the main GitDesk window before comparing branches.");
    }
    $("#repositoryLabel").textContent = repository.name;
    $("#repositoryLabel").title = repository.path;
    const initial = chooseInitialBranches(repository);
    $("#baseBranch").innerHTML = branchOptions(repository.branches, initial.base);
    $("#headBranch").innerHTML = branchOptions(repository.branches, initial.head);
    $("#baseBranch").value = initial.base;
    $("#headBranch").value = initial.head;
    if (!initial.base || !initial.head || initial.base === initial.head) {
      throw new Error("At least two different branches are required for branch comparison.");
    }
    await runComparison();
  } catch (error) {
    setStatus("Review unavailable", "error");
    $("#reviewEmpty").innerHTML = `<span class="empty-icon">${icon("alert-triangle")}</span><h2>Unable to open branch review</h2><p>${html(error.message)}</p>`;
    toast("Branch review unavailable", error.message, "error");
  } finally {
    setBusy(false);
  }
}

initialize();
