# GitDesk 0.5.1 validation report

Validation was performed against realistic temporary repositories containing
staged, unstaged, untracked, remote-tracking, pull-request, long-line,
long-identifier, commit-range, merge-conflict, recent-lock, stale-lock, and
active-Git-process states. Additional repositories covered tracked files with
spaces in directory names, spaces in filenames, and repeated spaces throughout
the path. Version 0.5 validation additionally covers per-line patch generation,
partial stage/unstage behavior, comparison metadata, and file-scoped branch diffs.
Version 0.5.1 adds three-state file controls, lightweight post-action status
refreshes, Staged/Working scope parity for mixed files, and large-diff selection
responsiveness.

## Automated validation

- A real Chromium end-to-end staging test opened a repository containing paths
  with spaces, verified empty/minus/check file states and the matching ARIA values,
  and confirmed that an existing `MM` file appeared in both Staged and Working
  scopes.
- The Chromium test staged exactly one added line, verified porcelain-v2 `MM`,
  checked that the file entered the Staged list with a minus icon, staged the
  remainder through the mixed control, fully unstaged it, then partially unstaged
  one line to restore the mixed state.
- A 700-line working diff was rendered and 500 line controls were toggled in one
  browser frame. Across repeated validation runs, event dispatch took 3.3–7.7 ms
  and the second animation-frame paint completed in 88.4–205.7 ms, with all 500
  controls selected.
- Across repeated runs, the browser harness observed one-line click-to-ready
  completion in 36.56–336.92 ms and the partial stage plus fresh status/list
  update in 59.89–236.87 ms. The variation includes Playwright scheduling and
  host load; no selection or stage operation exceeded the test thresholds.
- Lightweight stage API responses were verified to include the exact updated
  working-tree status without loading branches, remotes, tags, stashes, or
  worktrees. The browser trace for a one-line stage contained exactly one
  `/api/action` request and one `/api/diff` request, with no `/api/state` reload.
- Headless Go tests and `go vet` passed across all packages.
- The partial-line staging integration test staged only selected changes, then
  unstaged only selected index changes, while preserving all unselected edits.
- Branch comparison tests covered file statistics, file-scoped diffs, rename/copy
  parsing, paths containing spaces, and context/whitespace options.
- JavaScript syntax checks passed for both the main application and the dedicated
  branch-review workspace.
- Go race-detector tests passed across all packages.
- The portable end-to-end smoke script passed.
- JavaScript and shell syntax checks passed.
- HTML validation found no duplicate IDs.
- CSS parsed without syntax errors.
- Git whitespace/error checks passed.
- Type-1 porcelain-v2 records preserved their complete ninth-field path for all
  staged and unstaged spaced-path cases.
- Real-repository stage and unstage operations succeeded for paths with directory
  spaces, filename spaces, and multiple consecutive spaces.
- Type-2 rename paths with spaces and unmerged paths continued to use their
  record-specific field counts.
- Published-history protection for Undo commit and remote-aware unpushed markers passed.
- Persistence and legacy migration of the long-line wrapping preference passed.
- Native Git `index.lock` diagnostics were classified as the dedicated
  `GIT_INDEX_LOCK` conflict response.
- The index preflight waited up to 1.2 seconds for short-lived operations without
  deleting any file.
- Recent locks, non-regular lock paths, changing locks, and locks associated with
  active Git processes were rejected for automatic removal.
- Linux `/proc` inspection identified same-user Git processes running inside the
  active repository and processes holding the lock file open.
- Verified stale locks passed two complete safety inspections, file identity,
  size, and modification-time checks before atomic quarantine and removal.
- Backend operation serialization rejected overlapping repository-changing
  requests with `GIT_OPERATION_BUSY`.
- The lock API end-to-end test reproduced a blocked stage operation, removed a
  verified stale lock, retried the operation, and confirmed that the file became
  staged.

## Interaction validation

- Empty, minus, and check-mark staging controls for working-only, partially
  staged, and fully staged files, including matching bulk-control behavior.
- Partially staged files remained visible and actionable in both Staged and
  Working filters, even when only one line was staged.
- Mixed-control click behavior: minus stages the remaining working changes; check
  unstages the indexed file; line-level unstage returns the control to minus.
- Cached and animation-frame-batched line/hunk selection without visible hangs,
  duplicate diff reloads, stale diff painting, or file-list scroll jumps.
- Staged, unstaged, and untracked file rendering and filtering.
- Individual changed-line, multi-line drag, and whole-hunk selection for stage or
  unstage operations, with no implicit initial selection.
- Dedicated branch-review window structure, file navigation, comparison controls,
  viewed-file tracking, and unified/split review modes.
- Consistent SVG icons, visible X close controls, and custom checked/unchecked/
  indeterminate checkbox states.
- Unified and split diff rendering without raw patch metadata.
- Long-line wrapping, Before/After split headings, and no horizontal pane overflow.
- Resizable repository and commit-detail panes and commit-pane collapse behavior.
- Long repository, branch, reference, commit, and path truncation within pane boundaries.
- Safe partial-line staging defaults and line-number-only selection.
- Consecutive Shift-click commit-range selection and aggregate range diffs.
- Correct unpushed markers and published-commit undo protection.
- Pull-request preview, pull-request cards, and check summaries.
- Authenticated GitHub repository browser with mocked GitHub CLI responses.
- Conflict workflow: choose `ours`, mark resolved, continue merge, clear the
  operation state, and create a clean two-parent merge commit.
- Stale-lock browser workflow: receive the expected HTTP 409 response, open the
  guided recovery dialog, remove the verified stale lock, retry successfully,
  refresh repository state, and show the completion notification.
- Active-process browser workflow: show the process PID, command, working
  directory, blocked-removal state, and Check again action without offering an
  unsafe delete.
- No unexpected JavaScript, page, or API errors during the final visual runs.

The included screenshots are test-repository captures from validation runs:

- `staging-tristate-0.5.1.png` — partial-file minus controls, full-file check,
  working-only empty controls, dual staged/working badges, and line staging bar
- `layout-corrected-0.4.png` — corrected history and split-diff workspace
- `index-lock-recovery.png` — stale-lock diagnostics and safe recovery action
- `index-lock-active-process.png` — active-process detection and blocked removal
- `conflict-before.png`, `history-range.png`, `pull-requests.png`, and
  `workspace.png` — supporting workflow captures

A native WebKitGTK binary was not compiled on the validation host because its
GTK/WebKitGTK development headers were unavailable; see `BUILD-NOTES.md`. The
included Linux amd64 headless preview uses the same embedded UI and Go API.
