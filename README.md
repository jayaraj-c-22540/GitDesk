# GitDesk

GitDesk is an original Git client for Ubuntu with an independent workspace
window per repository task. It is a Go desktop application with an embedded
HTML/CSS/JavaScript interface. The Go process starts a loopback-only web server
and presents it inside native WebKitGTK windows; it does not start Chrome,
Firefox, or another external browser.

Current source version: **1.0.0**.

The version embedded in every build is sourced from [`VERSION`](VERSION).
Use `gitdesk --version` to inspect an installed binary.

The project does **not** copy or depend on GitHub Desktop, a GitHub Desktop Linux fork, Electron, Wails, or another Git GUI codebase. The UI, API, Git command layer, native window bridge, and packaging in this repository were written specifically for this project.

## Interface

The main window follows a focused three-part workflow:

1. The repository bar selects a repository, worktree, branch, and synchronization action.
2. The **Changes** and **History** tabs each fill half the top of the left pane.
3. The main pane displays unified or side-by-side diffs. History mode keeps the commit list, changed-file list, and selected diff visible together.

The compact repository toolbar also exposes remote hosting, default-branch
updates, and synchronization status.
Advanced operations are available through the Repository, Branch, and Actions
menus and the Operations drawer. `Ctrl+K` opens the command palette.

Changed files open in **All changes** view. Individual checkboxes reflect the
real Git index: checking or unchecking one line keeps the other staged and
working changes visible and preserves the scroll position. The diff-view button
can explicitly switch between All changes, Staged, and Working tree when both
sides exist. Changes present only in the index are shown in a separate labeled
section rather than silently omitted. Nested/submodule and file-type-changing
patches use file-level staging with an explanation in the diff workspace.
Oversized diffs show a preview limit message and remain available for whole-file
staging. Open the file in an editor or use Git in a terminal to inspect the full
change.

The Changes list stays sorted by path when you stage or unstage a file.
Right-click a row or use its three-dot button to open file actions. Right-click
empty space in the list for bulk actions.

Both diff layouts highlight character-level additions and deletions inside
modified lines. Use **Context** above the diff to choose how many unchanged
lines appear before and after each edit. Choose **0 lines** for changes only,
or **Full file** to include all unchanged lines within the preview limit.
Context controls are available for working changes, commits, commit ranges,
saved changes, and branch comparisons.

Press **Ctrl+F** or click the magnifying glass to search the displayed diff.
Other matches appear in yellow, and the current match has an orange highlight
and outline. Press **Enter** for the next match, **Shift+Enter** for the previous
match, and **Esc** to close search. Navigation scrolls smoothly to off-screen
matches and jumps directly when reduced motion is enabled. Choose **Full file**
before searching to include unchanged lines outside the default context.

Diff rows are laid out eagerly, not deferred until scrolling. Temporary drag
highlighting is separate from staged checkbox state and does not change the
index until a staging action is applied. Index-only updates reuse unchanged
diff rows instead of rebuilding the review.

The interface uses a modern minimal appearance with quieter toolbars, clearer
spacing, shorter helper text, and consistent locally bundled Lucide icons.
The GitHub Desktop-style palette uses neutral gray surfaces, blue primary
actions and selections, and red/green diffs while retaining GitDesk's identity.
Light mode keeps a dark repository toolbar above the light workspace.
Dark, light, and system themes share the same design tokens in
`internal/app/web/appearance.css`, including the separate branch-review window.
Menus, dialogs, drawers, tabs, commit options, and notifications have short
entrance/exit transitions. Newly appearing files fade in and removed files
collapse out; visual removal copies are noninteractive and excluded from live
file counts. Filtering and staging do not replay file entrance animations.
Reduced-motion preferences finish transitions immediately. Diff rows and line
controls remain eager and immediate during scrolling and bulk selection.

Slower requests display labeled indeterminate progress bars in the relevant
history/diff pane, dialog, drawer or branch-review workspace, plus an application
progress strip. Indicators appear after 120 ms to avoid flashing on fast actions.
They clear on success and error and respect reduced-motion preferences. Clone,
fetch, and push display Git’s live progress in the status bar and in the active
dialog. The initial connection phase can include authentication. Transfer and
checkout percentages appear as Git reports them. Background fingerprint polling
and quiet metadata refreshes do not interrupt the UI.

The palette references GitHub Desktop's public
[default theme](https://github.com/desktop/desktop/blob/development/app/styles/_variables.scss)
and [dark theme](https://github.com/desktop/desktop/blob/development/app/styles/themes/_dark.scss)
with Primer gray/blue colors. This is a color-theme adaptation, not a
pixel-identical reproduction or a GitHub-branded application.

When switching away from a branch with uncommitted work, GitDesk asks whether to **Bring changes** to the destination branch or **Leave them here**. Leaving changes saves them as a branch-local stash without automatically restoring them later. When that branch is checked out again, the Changes view shows **View stash**. Saved changes open in the main review workspace, with a scrollable changed-file list and per-file diff just like commit inspection, then can be explicitly restored or discarded.

### Version 0.5.2 rewritten-history push recovery

- Treats an upstream relationship with both local-only and remote-only commits as **diverged** instead of automatically pulling.
- **Resolve divergence** shows separate lists of local-only and upstream-only
  commits, with choice cards for merge, rebase, and force push. When available,
  **Force push with lease** is preselected but still requires separate review and confirmation.
- **Force push with lease** shows the exact destination branch and the commits
  that would leave its history. The lease requires the reviewed remote commit.
- **Branch review** restores the selected file and viewed markers when you reopen
  the same comparison. A file whose diff changes needs review again.

### Version 0.5.1 responsive three-state staging

- Uses explicit empty, minus, and check-mark file controls for unstaged, partially
  staged, and fully staged files; the bulk control follows the same three-state
  behavior
- Keeps a file with even one staged line visible in both the **Staged** and
  **Working** scopes while reporting it as partially staged
- Updates line and hunk selections through cached diff nodes and one animation-frame
  batch instead of rescanning and rebuilding the complete diff on every click or
  drag event
- Returns a lightweight porcelain-v2 working-tree snapshot directly from stage,
  unstage, partial-patch, discard, conflict, and ignore operations instead of
  rebuilding branches, remotes, tags, stashes, worktrees, and LFS state
- Preserves file-list scroll position, rejects stale diff responses after rapid
  navigation, and avoids duplicate list/diff reloads after staging operations
- Adds unit, Git integration, API, and real Chromium tests for partial files, paths
  containing spaces, one-line stage/unstage operations, scope visibility, tri-state
  controls, and large-diff selection responsiveness

### Version 0.5.0 review workspace, precise staging, and icon refresh

- Adds true line-by-line and hunk-level staging and unstaging from both unified
  and side-by-side diffs, with drag selection, Select all, Clear, and an explicit
  Stage/Unstage selected lines action
- Preserves unselected edits while applying a generated patch and includes a
  real-repository regression test for partial stage and partial unstage on paths
  containing spaces
- Adds a dedicated branch-review window with base/head selectors, searchable
  hierarchical file navigation, change filters, viewed progress, commit review,
  unified/split modes, context controls, whitespace handling, and line wrapping
- Adds comparison APIs that return per-file status, additions, deletions, binary
  state, rename/copy paths, commit ranges, and file-scoped diffs
- Replaces inconsistent glyphs and dot-like close controls with a local SVG icon
  system and refreshes checkboxes, tri-state controls, toolbars, menus, and review
  actions for consistent sizing and accessibility

### Version 0.4.2 path-safe staging and unstaging

- Preserves the complete path in normal porcelain-v2 type-1 status records,
  including spaces in directory names, spaces in filenames, and repeated spaces
- Uses record-specific field counts for type-1, type-2 rename/copy, and unmerged
  status records instead of applying one split limit to every tracked record
- Prevents the changed-file list from sending truncated pathspecs to Git when a
  tracked file is staged or unstaged
- Adds parser and real-repository regression tests that stage and unstage all
  supported spaced-path cases individually

### Version 0.4.1 repository-lock recovery

- Detects Git's `.git/index.lock` failure and replaces the raw fatal message with
  a guided recovery dialog
- Waits briefly for normal Git operations to finish before reporting a lock
- Shows the exact resolved lock path, age, modification time, and related Git
  processes on Ubuntu
- Removes a stale lock only after two process checks, a minimum lock age, file
  identity verification, and an atomic quarantine step
- Serializes repository-changing GitDesk requests and rejects accidental
  overlapping operations instead of letting them race for Git lock files
- Provides **Repository → Repository lock…** and a command-palette action for
  inspecting the lock at any time

### Version 0.4 interface correction and workflow upgrade

- Corrected split-diff rendering with Before/After headings, hidden patch metadata,
  wrapped long lines, and no horizontal pane overflow
- Added resizable repository and commit-detail panes plus a collapsible commit pane
  for large diffs and smaller desktop windows
- Constrained long repository, branch, remote, commit, reference, path, and source-line
  text to its pane instead of allowing it to overlap neighboring controls
- Protected published commits from Undo commit and marked only commits absent from
  all remote history as unpushed
- Started partial line staging with no implicit selection and limited line toggling
  to line-number clicks so source text remains selectable
- Clarified Shift-click commit-range selection and replaced the selected commit's
  inappropriate Cherry-pick shortcut with Copy SHA
- Kept the searchable file list, live working-tree refresh, conflict resolution,
  file actions, and command-palette workflows introduced in 0.3

## Included features

### Repository management

- Open any existing worktree and remember recent repositories
- Create a repository with an initial branch, README, `.gitignore`, and license text
- Clone over HTTPS or SSH, select a branch, make a shallow clone, and initialize submodules
- Launch the current repository in an editor, terminal, or file manager
- Open the selected file in an editor, reveal it in the file manager, or open the repository remote in a browser
- Work with GitHub, GitHub Enterprise, self-hosted Git servers, and local remotes

### Working tree and commits

- Parse Git porcelain v2 status, including staged, unstaged, untracked, renamed, copied, deleted, type-changed, and conflicted paths
- Unified diff rendering with optional whitespace suppression
- Stage or unstage individual files or all files with empty, partial, and fully staged controls
- Edit and apply unified patches for partial staging or reversal
- Select changed diff lines and stage or unstage them directly
- Restore tracked files; move discarded untracked paths into the freedesktop Trash
- Add exact-path or extension rules to `.gitignore` from a file context menu
- Commit staged changes with a summary and optional description, or toggle **Amend** to update the last commit
- Run native Git hooks and show their errors
- Browse and filter commit history and inspect commit metadata and changed files
- Select a consecutive commit range with Shift-click and review its aggregate file list and diff
- Group history by date and show author initials, references, relative time, short SHA, changed files, and the selected file diff in one workspace
- Switch between true unified and paired side-by-side diff rendering
- Open a dedicated branch-review window with file-tree navigation, viewed progress, commit lists, and file-scoped unified or side-by-side diffs
- Undo the latest unpushed commit, revert, cherry-pick, or reset in soft, mixed, keep, or hard mode
- Edit a commit's title and description in History, including pushed commits, without including staged changes. Editing an older commit also rewrites its descendants on the current branch and keeps a local recovery branch. Nothing is pushed automatically.
- **Draft with AI** fills the Changes commit form using your default GitHub Copilot CLI sign-in and shows Copilot's text and file reads live while it works. Set the CLI's path first in **Settings → External tools** (empty by default). GitDesk reads the current staged patch, sends it to Copilot with any optional notes you provide, and does not include unstaged files, and grants model tools only for releases (see below). Templates support fixes, features, enhancements, and releases, plus your own templates (a tag such as `[DOCS]` and writing instructions), saved in GitDesk's configuration. Release drafting uses the latest reachable tag (or `[RELEASE]` commit) as its baseline and adds commit IDs to the generated notes, explaining each feature, enhancement, or fix once with all of its related commits; if no previous release exists, it includes the full history and starts at `v0.0.0`. For releases, Copilot finds the versions itself: it gets read-only file tools over a temporary copy of the tracked files (the staged tree and the previous release), so untracked and ignored files are not visible to it; enter the version in the notes to override it. Release patches over 256 KB are replaced by a changed-file summary. Drafting does not load custom providers and refuses profiles with custom hooks or MCP servers. Review the generated result before committing; staged patches may contain private code.
- Cherry-pick from History by selecting a destination branch. GitDesk switches
  to that branch and applies the commit there, leaving the source branch unchanged.
- Filter working-tree files by name and by staged, working, untracked, or conflict state
- Resolve conflicts by choosing ours/theirs, opening the file for manual edits, and marking it resolved

### Branches and synchronization

- Create, switch, rename, publish, and delete branches
- Create a branch from any commit or tag
- Fetch one or all remotes with pruning and tags
- Pull with merge, rebase, or fast-forward-only mode
- Push normally or with `--force-with-lease`
- Detect ahead+behind divergence after rewritten published commits and offer safe force-with-lease recovery instead of auto-pulling
- Show upstream, ahead, and behind state
- Detect the primary remote, browser URL, and default branch
- Fetch and merge or rebase the latest default branch into the current branch
- Merge normally, with `--no-ff`, or as a squash
- Rebase and continue or abort merge/rebase/cherry-pick/revert operations
- Display active repository operations and conflicts in the main UI

### Repository tools

- Create, apply, pop, and drop multiple stashes
- Create annotated or lightweight tags, push tags, and delete local tags
- Add, edit, fetch, and remove remotes
- Create, open, move, remove, and prune worktrees
- Update submodules recursively
- Pull Git LFS objects when Git LFS is installed

### Application behavior

- Native GTK folder picker bridged directly into the webview
- Dark, light, and system themes
- Configurable editor, terminal, diff style, line wrapping, whitespace behavior, and safety confirmations
- Expanded keyboard shortcuts, searchable command palette, and persistent server-backed preferences
- Best-effort live refresh while the app is focused, without relying on browser local storage
- Guided stale `index.lock` recovery with active-process detection and safe retry
- Backend operation serialization and duplicate-submit protection for repository-changing actions
- Loopback-only HTTP listener on a random port
- Per-launch 256-bit session secret, strict cookie, mutation token, CSP, body limits, command timeouts, and bounded Git output
- No shell-composed Git commands; all Git arguments are passed directly to `exec.Command`

## Requirements

- Ubuntu 22.04 or newer (Ubuntu 24.04 recommended)
- Go 1.22 or newer
- Git 2.23 or newer (`git switch` is used)
- GTK 3 development headers
- WebKitGTK 4.1 development headers
- `pkg-config` and a C compiler

Optional:

- Git LFS for repositories using LFS
- VS Code, VSCodium, or another configured editor

Install build dependencies on Ubuntu:

```bash
./scripts/install-deps-ubuntu.sh
```

Or install them manually:

```bash
sudo apt update
sudo apt install git golang-go build-essential pkg-config libgtk-3-dev libwebkit2gtk-4.1-dev
```

## Build and run

```bash
make test
make build
./bin/gitdesk
```

`bin/gitdesk` is the supported launcher. It is a statically linked Go bootstrap that starts the WebKit-enabled Go binary at `bin/gitdesk-native` after removing inherited Snap Core20 loader variables. Being static is important: it lets the bootstrap run even when `LD_LIBRARY_PATH` points at an incompatible Snap glibc. This prevents errors such as `libpthread.so.0: undefined symbol: __libc_pthread_init, version GLIBC_PRIVATE` when GitDesk is started from a terminal or editor installed as a Snap. The bootstrap preserves the display, Wayland/X11, D-Bus, user, and desktop-session variables needed by WebKitGTK.

The launcher also removes inherited `GSETTINGS_SCHEMA_DIR` and GDK Pixbuf loader
overrides and Snap entries from `XDG_DATA_DIRS`, retaining host and custom
non-Snap data directories. This prevents host GTK from loading incompatible Snap
settings schemas or image loaders and crashing with missing schema keys such as
`antialiasing` or foreign glibc errors.

The Makefile places Go's temporary build files under `.tmp/go-build`. This also supports Ubuntu systems where `/tmp` is mounted with the `noexec` security option; otherwise `go test` can fail with `fork/exec /tmp/go-build...: permission denied` even when compilation succeeds. Native build and test commands also remove inherited foreign GTK/glibc loader paths.

Install system-wide:

```bash
sudo make install
```

The app will then appear in Ubuntu's application launcher. The default prefix is `/usr/local`; override it with `PREFIX=/another/path`.

### Headless development mode

The production build uses WebKitGTK. A server-only build is available for API/front-end development or CI machines without GTK:

```bash
make headless
./bin/gitdesk-headless
```

Headless mode prints its authenticated loopback URL. It is a development mode, not the normal desktop experience. Run the CI-friendly validation target without GTK/WebKitGTK development headers with:

```bash
make test-headless
```

For the optional real-browser staging regression, install Chromium and the
Python Playwright package, then run:

```bash
make test-ui
```

For the broader disposable-repository UI workflow audit (including local remote
sync, branch review, history tools, conflict handling, and measured large-diff
responsiveness), install Node Playwright in the ignored test directory:

```bash
npm install --prefix .tmp/qa-browser --no-audit --no-fund playwright
NODE_PATH="$PWD/.tmp/qa-browser/node_modules" \
  make test-ui-workflows BUILD_DIR="$PWD/.tmp/qa-bin"
```

Set `CHROMIUM` to an installed Chromium executable, or install the browser with
`.tmp/qa-browser/node_modules/.bin/playwright install chromium`. Results are saved
to `.tmp/workflows-results.json`; failures also produce screenshots. Tests isolate
HOME and Git configuration and never push to real hosting services. See
[the detailed audit](docs/UI-AUDIT-2026-10-30.md) for coverage and limitations.

The 2,000-line performance regression requires wrapped diff rendering below
200 ms and bulk-selection feedback below 100 ms; unwrapped bulk-selection
feedback must stay below 150 ms. It also checks unified/split layouts, long-line
wrapping, and staging after scrolling to the last line. To run only this probe:

```bash
NODE_PATH="$PWD/.tmp/qa-browser/node_modules" \
  node tests/workflows-ui.js .tmp/qa-bin/gitdesk-headless \
  .tmp/diff-performance.json --performance-only
```

The render probe measures actual pointer input to two-frame browser readiness;
automation round-trip overhead is recorded separately. It also verifies complete
reviews, real index state, and eager row visibility rather than only DOM counts.

The history probe uses 1,001 commits and separately measures list loading,
commit metadata, the first diff, file switching, pagination and search. History
list/selection feedback must stay below 100 ms; initial metadata and the first
large diff have 150 ms and 200 ms limits. It also checks that selecting a commit
preserves the history rows and scroll position:

```bash
NODE_PATH="$PWD/.tmp/qa-browser/node_modules" \
  node tests/workflows-ui.js .tmp/qa-bin/gitdesk-headless \
  .tmp/history-performance.json --history-performance-only
```

For appearance-only checks (dark/light/system themes, 1024/1440 px layouts,
primary/secondary text contrast, named icon-only controls, local icon loading,
bulk staging alignment, and reduced motion):

```bash
NODE_PATH="$PWD/.tmp/qa-browser/node_modules" \
  node tests/workflows-ui.js .tmp/qa-bin/gitdesk-headless \
  .tmp/appearance-results.json --appearance-only
```

For the reported scrolling/checkbox regressions only:

```bash
NODE_PATH="$PWD/.tmp/qa-browser/node_modules" \
  node tests/workflows-ui.js .tmp/qa-bin/gitdesk-headless \
  .tmp/diff-regressions.json --diff-regressions-only
```

For delayed-request loading feedback, failure cleanup, stale-response ownership,
and reduced-motion checks:

```bash
NODE_PATH="$PWD/.tmp/qa-browser/node_modules" \
  node tests/workflows-ui.js .tmp/qa-bin/gitdesk-headless \
  .tmp/loading-results.json --loading-only
```

For focused validation in the **actual installed WebKitGTK engine**, with a
desktop display and the native build dependencies available:

```bash
NODE_PATH="$PWD/.tmp/qa-browser/node_modules" \
  make test-native-diff BUILD_DIR="$PWD/.tmp/qa-bin"
```

This opens an isolated native test window, validates 3,000 changed lines in
unified/split and wrapped/unwrapped modes, checks stable scrolling and exact
single-line staging, captures `.tmp/native-complete-diff.png`, and closes the
window automatically. The native harness uses the same embedded UI and API;
it does not replace broader manual native-window acceptance testing.

### Local icon assets

The embedded icon sprite is generated from **lucide-static 1.65.0**, distributed
under ISC and, for Feather-derived icons, MIT. The complete notices are bundled
in `internal/app/web/lucide-license.txt`, accessible from About, and copied into
release archives as `LUCIDE-LICENSE.txt`. Icons require no CDN, icon font, runtime
JavaScript library, or network access.

To regenerate the pinned 50-symbol sprite:

```bash
mkdir -p .tmp/vendor-icons
npm pack lucide-static@1.65.0 --pack-destination .tmp/vendor-icons
tar -xzf .tmp/vendor-icons/lucide-static-1.65.0.tgz -C .tmp/vendor-icons
node scripts/vendor-icons.mjs .tmp/vendor-icons/package
```

The generator verifies the package name and version and preserves all required
license notices. Do not edit the generated sprite by hand.

## Project structure

```text
cmd/gitdesk/                 Native application entry point
cmd/gitdesk-launcher/        Static environment-cleaning bootstrap
internal/app/                Loopback server, API, actions, embedded web assets
internal/gitx/               Git runner, parsers, and repository models
internal/store/              Atomic user-preference and recent-repository store
internal/webview/            Native WebKitGTK window and folder-picker bridge
packaging/                   Desktop launcher and application icon
scripts/                     Dependency installer and release packager
tests/                       End-to-end smoke test
```

## Security model

GitDesk is a local desktop application, not a remotely hosted web service.

- The server binds specifically to `127.0.0.1` on an OS-assigned port.
- Every launch generates a random secret. The initial webview navigation exchanges it for a strict, HTTP-only session cookie.
- Every state-changing request must also send the secret in `X-GitDesk-Token`.
- A restrictive Content Security Policy prevents third-party scripts, frames,
  plugins, and remote connections. Inline styles are allowed only because the
  desktop UI calculates popover positions and avatar colors at runtime.
- Git commands are selected from a fixed backend action list and are executed without a shell.
- Repository-relative file operations reject absolute paths and traversal.
- Git commands time out and their output is bounded.
- GitDesk never blindly deletes `index.lock`: automatic recovery requires Linux
  process inspection, no active Git process, a minimum lock age, two independent
  checks, and confirmation that the lock file did not change between checks.
- Discarded untracked files are moved to the user's Trash. Hard reset, branch force deletion, tag deletion, remote deletion, stash dropping, and worktree removal require explicit UI actions.

For a production release, perform threat modelling for your distribution environment, sign packages, generate an SBOM, scan dependencies, and test against the exact Ubuntu versions you support.

## Release packaging

Create a binary tarball after building:

```bash
make package
```

The archive is placed in `dist/`. For wider distribution, package the static launcher, native WebKit binary, and desktop files as `.deb`, AppImage, Snap, or Flatpak and declare WebKitGTK/GTK dependencies according to that format.

## License

This project is MIT licensed, which permits private and commercial production use. See [LICENSE](LICENSE).
