# Changelog

## 1.0.0 — Production release

### Release readiness

- Embed a single checked-in version in native, launcher, and headless builds,
  with `--version` support.
- Add reproducible archive checksums and CI coverage for tests plus native and
  headless builds.

### Settings

- Give the Settings dialog a gentler entrance and exit, including a backdrop
  fade, while keeping opening and closing immediate with reduced motion.

### Push and sync

- Fade the Fetch, Pull, and Push button when it disables and re-enables during
  Git operations instead of changing opacity abruptly.
- Ease the sync spinner back to its upright position when an operation ends.
- Wait for both the spinner and progress bar to finish before fading the sync
  button back to full brightness.
- Show divergence resolutions as choice cards. When available, preselect
  **Force push with lease** while still requiring separate review and confirmation.
- Show **Load more commits** in divergence review only when another page is
  available, with the number of commits remaining.

### Diff review and search





- Highlight character-level edits in unified and side-by-side diffs.
- Choose the number of unchanged lines around each edit, or select **Full file**
  to expand the diff within preview limits.
- Find text in the displayed diff with **Ctrl+F**. The active match uses a
  distinct highlight, and clearing or replacing a query removes its old marks.
- Scroll smoothly to off-screen matches with Next and Previous. Reduced motion
  keeps navigation instant.
- Open file actions by right-clicking a Changes row. The list stays sorted by
  path during staging, and the Changes and History tabs fill the sidebar width.
- Hide changed-file search, filters, bulk actions, and the commit form when


  the working tree is clean. Keep them available when a filter matches no
  files, and keep saved stashes and Git operation banners accessible.
- Simplify the commit form to a summary, optional description, and a single
  **Amend** toggle in place of the Options menu.
- Draft a commit message from the current staged patch and optional notes using
  fix, feature, enhancement, release, or your own saved templates, with Copilot's output shown
  live while it works. Release notes summarize
  changes since the latest release tag or `[RELEASE]` commit, grouping the
  commits of each change,
  include full history from `v0.0.0` when no earlier release exists, and let
  Copilot find the project version with read-only tools over a copy of the
  tracked files. Requires the Copilot CLI path set under **Settings → External
  tools**.
- Remove **Amend commit…**, **Undo commit**, **Checkout commit**, and
  **Reorder commits…** from the History right-click menu.
- Edit commit titles and descriptions from History, including pushed commits.
  Editing an older commit rewrites its descendants on the current branch and
  creates a local recovery branch without changing the files or index.
- Hide **Load older commits** when the current history or search has no more
  results, even if the last page is full.
- Cherry-pick from History by choosing a local destination branch instead of
  reapplying a commit to the branch that already contains it.

### Branch switching and saved work

- Hover over the repository or branch selector to open its list without
  moving keyboard focus. Click and keyboard access still work.
- Dirty branch switches now ask whether to **Bring changes** to the destination or **Leave them here** on the current branch.
- **Leave them here** saves tracked, staged, unstaged, and untracked work in a GitDesk-managed branch stash and switches with a clean working tree.
- Returning to a branch no longer auto-restores its saved changes; GitDesk shows a **View stash** banner and requires an explicit Restore or Discard decision after review.
- Branch stashes now open in the main review workspace using the same file-list + per-file diff layout as commit inspection, so large saved change sets remain practical to review.
- The dirty-branch switch dialog is reduced to the branch name and the three actual choices: Cancel, Bring changes, or Leave here.
- Restore uses the stash index state so staged files return staged, while failed branch switches restore the original working tree instead of leaving a duplicate stash.
- Managed branch stashes are guarded so they cannot be restored or discarded from the wrong branch.

## 0.5.2 — Diverged history push recovery

### Push and sync

- Treat branches that are both ahead and behind their upstream as a dedicated **diverged** state instead of silently routing them to Pull.
- The main sync control now shows **Resolve divergence** with separate local/remote commit counts.
- Added a rewritten-history recovery dialog for amended, reworded, reordered, squashed, or author-edited commits that were already pushed.
- The recovery action uses `git push --force-with-lease`, preserving Git's lease protection against unexpected remote updates.
- Normal behind-only branches still Pull, ahead-only branches still Push, and explicit normal Push failures still use the existing non-fast-forward recovery path.

### Tests

- Added a JavaScript regression proving ahead+behind never selects Pull.
- Added an end-to-end Git regression that pushes two commits, rewrites the published history, adds another commit, verifies normal push rejection, and verifies the GitDesk force-with-lease path updates the remote successfully.

## 0.5.1 — Responsive three-state staging

### Staging state

- Replaced the changed-file checkbox with an accessible three-state control:
  empty for working-only changes, a minus for partially staged files, and a check
  mark for fully staged files.
- Applied the same empty/minus/check model to the visible-files bulk control.
- Kept partially staged files in both Staged and Working scopes, including a file
  containing only one staged line.
- Added clearer context-menu actions for staging remaining changes or unstaging
  only the staged portion of a mixed file.

### Responsiveness

- Cached selectable diff nodes and batched line/hunk paints with
  `requestAnimationFrame`, removing the former full-DOM scan on every selection
  and drag event.
- Added a lightweight working-tree state response to index-changing actions so
  stage, unstage, and partial-patch operations do not reload unrelated repository
  metadata.
- Removed duplicate diff/list reloads, preserved changed-file scroll position, and
  ignored stale asynchronous diff responses after rapid file or mode changes.

### Tests

- Added a real Chromium regression that performs one-line partial stage and
  partial unstage operations, verifies porcelain-v2 `MM`, checks Staged/Working
  scope visibility, exercises the minus/check transitions, and selects 500 lines
  in a large diff.
- Added JavaScript staging-state tests, a Git working-tree-state regression, and
  an API test confirming stage responses include fresh lightweight status.

## 0.5.0 — Review workspace, precise line staging, and visual system

### Partial staging

- Added direct line-by-line and hunk-level staging and unstaging from rendered
  diffs, including drag selection across line numbers.
- Added Select all, Clear, selected-line counts, and context actions for applying
  only the chosen additions or deletions.
- Preserved all unselected changes when generating and applying partial patches.
- Added a real Git regression that partially stages and partially unstages a
  tracked file whose path contains spaces.

### Branch review

- Added a separate branch-review window so review work no longer displaces the
  main repository workspace.
- Added base/head branch selectors, searchable hierarchical file navigation,
  change-type filters, viewed-file progress, commit inspection, unified and
  side-by-side modes, context-line control, whitespace suppression, and wrapping.
- Added comparison APIs for per-file status and statistics, rename/copy paths,
  binary detection, commit ranges, and path-scoped diffs.

### Interface

- Replaced miscellaneous text glyphs with a bundled SVG icon system used across
  navigation, staging, review, menus, status controls, and dialogs.
- Replaced dot-like close affordances with clearly sized X icons.
- Reworked checkboxes and indeterminate states for a consistent appearance in
  both the main application and branch-review window.

### Tests

- Added backend comparison tests and an end-to-end partial stage/unstage test.
- Extended JavaScript and shell syntax validation to the review workspace and
  partial-stage regression harness.

## 0.4.2 — Path-safe porcelain-v2 status parsing

### Correctness

- Fixed normal type-1 porcelain-v2 records so the complete tracked path remains
  in the ninth field, even when directory names or filenames contain spaces.
- Kept type-2 rename/copy records on their ten-field parser and unmerged records
  on their eleven-field parser.
- Preserved rename and copy classification while parsing type-2 paths with spaces.
- Prevented stage and unstage actions from receiving truncated pathspecs such as
  `line suite/Command line test.html`.

### Tests

- Added staged and unstaged parser cases for spaces in directory names, spaces in
  filenames, and multiple spaces across a path.
- Added a real Git repository regression test that modifies, stages, and unstages
  each spaced tracked path individually and verifies the exact porcelain-v2 path.

## 0.4.1 — Safe Git index-lock recovery

### Recovery workflow

- Replaced raw `.git/index.lock` failures with a guided repository-recovery dialog.
- Added resolved lock-path, age, modification-time, and related-process diagnostics.
- Added Repository menu and command-palette actions for inspecting the lock manually.
- Added automatic retry after a verified stale lock is removed.

### Safety and concurrency

- Added a short preflight wait so temporary locks from normal Git commands can clear.
- Added Linux `/proc` inspection for Git processes in the active repository and
  processes holding the lock file open.
- Refused automatic removal for recent, non-regular, changing, actively used, or
  unverifiable lock files.
- Added a two-pass safety check and atomic quarantine before stale-lock deletion.
- Serialized repository-changing backend requests and rejected overlapping actions.
- Disabled repeated modal submission while an operation is running.

### Tests

- Added tests for native Git lock-message recognition, recent-lock rejection,
  stale-lock removal, typed preflight errors, active-process blocking, API error
  classification, and operation categories.

## 0.4.0 — Interface correctness and diff usability

### Diff presentation

- Removed raw `diff --git`, `index`, `---`, and `+++` metadata from rendered diffs.
- Added persistent long-line wrapping and Before/After headings for split diffs.
- Prevented source lines and split columns from overflowing their available pane.

### Layout and history

- Added resizable repository and commit-detail panes and a commit-detail collapse control.
- Added ellipsis and wrapping safeguards for long repositories, branches, remotes, references, commit text, and file paths.
- Clarified the history range gesture as Shift-click and renamed Undo to Undo commit.
- Replaced the selected commit's inappropriate Cherry-pick button with Copy SHA.

### Correctness and safety

- Fixed history so only commits absent from remote history are marked unpushed.
- Prevented undo from rewriting commits already present on a remote.
- Changed partial staging to open with no selected lines and limited line toggling to line-number clicks.
- Added persistent preferences and tests for line wrapping and resizable panes.

## 0.3.0 — Enhanced desktop workflow

### Interface

- Reworked the application shell into a denser GitHub Desktop-inspired workspace.
- Added a GitHub account pill, remote browser action, default-branch update action,
  pull-request preview, repository tool shortcut, richer status bar, and responsive
  layouts for smaller desktop windows.
- Added changed-file search and All, Staged, Working, and Conflicts scopes.
- Added clearer file-state badges, conflict presentation, empty states, dialogs,
  drawers, check summaries, account views, and GitHub repository cards.
- Expanded the command palette, menus, and keyboard shortcuts.

### Working tree and history

- Added best-effort live working-tree refresh through a lightweight repository
  fingerprint endpoint.
- Added open-in-editor, reveal-in-file-manager, copy-path, ignore-path, and
  ignore-extension file actions.
- Added conflict-side selection and mark-resolved actions.
- Added consecutive multi-commit selection and aggregate range diffs.
- Fixed changed-file display for root commits.
- Hardened diff paths and range endpoints before invoking Git.

### Branch and remote workflows

- Added primary remote, browser URL, hosting provider, and default-branch detection.
- Added fetch-then-merge and fetch-then-rebase updates from the default branch.
- Added pull-request comparison previews before creation.
- Removed symbolic remote HEAD aliases from the branch list.

### GitHub CLI integration

- Added authenticated account state and a repository browser for cloning.
- Added pull-request check summaries, browser opening, checkout, and failed-check
  re-run actions.
- Added bounded timeouts and clearer errors for GitHub CLI reads.

### Reliability and tests

- Parallelized independent repository metadata reads during refresh.
- Fixed operation detection for worktrees whose `.git` file uses a relative path.
- Added tests for remote URL conversion, root commits, commit ranges, ignore rules,
  conflict resolution, and symbolic remote HEAD filtering.
- Kept browser storage optional so the native WebKit configuration can disable
  persistent HTML storage without preventing startup.
- Added a GTK-independent `make test-headless` target and portable smoke test for CI.

## Project-wide motion and transition pass

- Added a shared GitDesk motion system with fast, consistent easing/durations.
- Added open/close transitions for dialogs, repository drawers, popovers, and toast notifications.
- Added smooth tab/main-panel transitions for Changes and History.
- Added staged entrance transitions for changed-file, history, stash/tool, and commit-file lists.
- Added hover, active, focus, selected, badge, banner, input, and button transitions across the application.
- Added matching motion behavior to the branch comparison window.
- Prevented abrupt overlay removal by waiting for exit motion before hiding DOM nodes.
- Added `prefers-reduced-motion` support so accessibility settings disable non-essential motion.
