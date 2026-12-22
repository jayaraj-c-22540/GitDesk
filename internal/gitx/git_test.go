package gitx

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestParseStatus(t *testing.T) {
	raw := "# branch.oid abcdef0123456789\x00" +
		"# branch.head feature/ui\x00" +
		"# branch.upstream origin/feature/ui\x00" +
		"# branch.ab +2 -1\x00" +
		"1 M. N... 100644 100644 100644 aaaaa bbbbb staged.go\x00" +
		"1 .M N... 100644 100644 100644 aaaaa bbbbb working.go\x00" +
		"2 R. N... 100644 100644 100644 aaaaa bbbbb R100 new name.go\x00old name.go\x00" +
		"u UU N... 100644 100644 100644 100644 aaaaa bbbbb ccccc conflicted name.go\x00" +
		"? untracked file.txt\x00"
	state := RepositoryState{}
	parseStatus(raw, &state)
	if state.Branch != "feature/ui" || state.Upstream != "origin/feature/ui" || state.Ahead != 2 || state.Behind != 1 {
		t.Fatalf("unexpected branch state: %+v", state)
	}
	if state.UpstreamGone {
		t.Fatalf("existing upstream reported as gone: %+v", state)
	}
	if len(state.Files) != 5 {
		t.Fatalf("expected 5 files, got %d: %+v", len(state.Files), state.Files)
	}
	if state.Files[0].Path != "staged.go" || state.Files[0].Index != "M" {
		t.Fatalf("unexpected staged file: %+v", state.Files[0])
	}
	if state.Files[2].Path != "new name.go" || state.Files[2].OldPath != "old name.go" {
		t.Fatalf("unexpected rename: %+v", state.Files[2])
	}
	if state.Files[3].Path != "conflicted name.go" || !state.Files[3].Conflicted {
		t.Fatalf("unexpected conflict: %+v", state.Files[3])
	}
	if state.Files[4].Path != "untracked file.txt" || state.Files[4].Kind != "untracked" {
		t.Fatalf("unexpected untracked file: %+v", state.Files[4])
	}
}

func TestParseStatusMarksMissingUpstream(t *testing.T) {
	raw := "# branch.oid abcdef0123456789\x00" +
		"# branch.head main\x00" +
		"# branch.upstream origin/main\x00"
	state := RepositoryState{}
	parseStatus(raw, &state)
	if !state.UpstreamGone {
		t.Fatalf("missing upstream was not detected: %+v", state)
	}
}

func TestParseStatusType1TrackedPathsWithSpaces(t *testing.T) {
	tests := []struct {
		name         string
		xy           string
		path         string
		wantIndex    string
		wantWorktree string
	}{
		{name: "staged directory spaces", xy: "M.", path: "test-output/Command line suite/result.html", wantIndex: "M", wantWorktree: "."},
		{name: "unstaged directory spaces", xy: ".M", path: "test-output/Command line suite/result.html", wantIndex: ".", wantWorktree: "M"},
		{name: "staged filename spaces", xy: "M.", path: "test-output/report file.html", wantIndex: "M", wantWorktree: "."},
		{name: "unstaged filename spaces", xy: ".M", path: "test-output/report file.html", wantIndex: ".", wantWorktree: "M"},
		{name: "staged multiple spaces", xy: "M.", path: "test  output/Command  line suite/Command line  test.html", wantIndex: "M", wantWorktree: "."},
		{name: "unstaged multiple spaces", xy: ".M", path: "test  output/Command  line suite/Command line  test.html", wantIndex: ".", wantWorktree: "M"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			raw := "1 " + tt.xy + " N... 100644 100644 100644 aaaaa bbbbb " + tt.path + "\x00"
			state := RepositoryState{}
			parseStatus(raw, &state)
			if len(state.Files) != 1 {
				t.Fatalf("expected one file, got %d: %+v", len(state.Files), state.Files)
			}
			got := state.Files[0]
			if got.Path != tt.path || got.Index != tt.wantIndex || got.Worktree != tt.wantWorktree {
				t.Fatalf("unexpected parsed status: got %+v, want path %q index %q worktree %q", got, tt.path, tt.wantIndex, tt.wantWorktree)
			}
		})
	}
}

func TestParseStatusType2CopyPathWithSpaces(t *testing.T) {
	raw := "2 C. N... 100644 100644 100644 aaaaa bbbbb C100 copied output/report copy.html\x00source input/report original.html\x00"
	state := RepositoryState{}
	parseStatus(raw, &state)
	if len(state.Files) != 1 {
		t.Fatalf("expected one file, got %d: %+v", len(state.Files), state.Files)
	}
	got := state.Files[0]
	if got.Path != "copied output/report copy.html" || got.OldPath != "source input/report original.html" || got.Kind != "copied" {
		t.Fatalf("unexpected copy status: %+v", got)
	}
}

func TestPathsArgsRejectsUnsafePaths(t *testing.T) {
	if _, err := PathsArgs([]string{"add"}, []string{}); err == nil {
		t.Fatal("expected empty-path error")
	}
	if _, err := PathsArgs([]string{"add"}, []string{"/etc/passwd"}); err == nil {
		t.Fatal("expected absolute-path error")
	}
	if _, err := PathsArgs([]string{"add"}, []string{"../outside"}); err == nil {
		t.Fatal("expected traversal-path error")
	}
	args, err := PathsArgs([]string{"add"}, []string{"docs/read me.md"})
	if err != nil {
		t.Fatal(err)
	}
	if len(args) != 3 || args[1] != "--" || args[2] != "docs/read me.md" {
		t.Fatalf("unexpected args: %#v", args)
	}
}

func newTestRepository(t *testing.T) Runner {
	t.Helper()
	r := Runner{Dir: t.TempDir()}
	for _, args := range [][]string{{"init", "-b", "main"}, {"config", "user.name", "GitDesk Test"}, {"config", "user.email", "gitdesk@example.test"}} {
		if _, err := r.Run(args...); err != nil {
			t.Fatal(err)
		}
	}
	return r
}

func writeTestFile(t *testing.T, r Runner, name, contents string) {
	t.Helper()
	path := filepath.Join(r.Dir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(contents), 0o644); err != nil {
		t.Fatal(err)
	}
}

func commitAll(t *testing.T, r Runner, message string) {
	t.Helper()
	if _, err := r.Run("add", "--all"); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Run("commit", "-m", message); err != nil {
		t.Fatal(err)
	}
}

func requireFileStatus(t *testing.T, r Runner, path, index, worktree string) {
	t.Helper()
	state, err := r.State()
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range state.Files {
		if file.Path == path {
			if file.Index != index || file.Worktree != worktree {
				t.Fatalf("unexpected status for %q: got index %q worktree %q, want index %q worktree %q", path, file.Index, file.Worktree, index, worktree)
			}
			return
		}
	}
	t.Fatalf("status did not contain exact path %q: %+v", path, state.Files)
}

func TestTrackedPathsWithSpacesCanBeStagedAndUnstaged(t *testing.T) {
	r := newTestRepository(t)
	paths := []string{
		"test-output/Command line suite/result.html",
		"test-output/Command-line-suite/Command line test.html",
		"test  output/Command  line suite/Command line  test.html",
	}
	for _, path := range paths {
		writeTestFile(t, r, path, "original\n")
	}
	commitAll(t, r, "add tracked files with spaces")
	for _, path := range paths {
		writeTestFile(t, r, path, "changed\n")
		requireFileStatus(t, r, path, ".", "M")
	}

	for _, path := range paths {
		args, err := PathsArgs([]string{"add"}, []string{path})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := r.Run(args...); err != nil {
			t.Fatalf("stage %q: %v", path, err)
		}
		requireFileStatus(t, r, path, "M", ".")
	}

	for _, path := range paths {
		args, err := PathsArgs([]string{"reset", "HEAD"}, []string{path})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := r.Run(args...); err != nil {
			t.Fatalf("unstage %q: %v", path, err)
		}
		requireFileStatus(t, r, path, ".", "M")
	}
}

func TestWorkingTreeStateReportsPartiallyStagedFile(t *testing.T) {
	r := newTestRepository(t)
	path := "dir with spaces/partial file.txt"
	writeTestFile(t, r, path, "one\ntwo\nthree\n")
	commitAll(t, r, "base")

	// Stage one logical change, then add another working-tree-only change.
	// Porcelain v2 must report the file in both scopes (XY = MM).
	writeTestFile(t, r, path, "one\nstaged line\ntwo\nthree\n")
	if _, err := r.Run("add", "--", path); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, r, path, "one\nstaged line\ntwo\nworking line\nthree\n")

	state, err := r.WorkingTreeState()
	if err != nil {
		t.Fatal(err)
	}
	if state.StagedCount != 1 || state.UnstagedCount != 1 || !state.HasChanges {
		t.Fatalf("unexpected partial-stage counts: staged=%d unstaged=%d changes=%v", state.StagedCount, state.UnstagedCount, state.HasChanges)
	}
	if len(state.Files) != 1 {
		t.Fatalf("expected one partially staged file, got %+v", state.Files)
	}
	file := state.Files[0]
	if file.Path != path || file.Index != "M" || file.Worktree != "M" {
		t.Fatalf("unexpected partial-stage status: %+v", file)
	}
	if len(state.Branches) != 0 || len(state.Remotes) != 0 || len(state.Tags) != 0 || len(state.Stashes) != 0 || len(state.Worktrees) != 0 {
		t.Fatalf("lightweight status unexpectedly loaded repository metadata: %+v", state)
	}
}

func TestUndoCommitRestoresUnpublishedCommitAsChanges(t *testing.T) {
	r := newTestRepository(t)
	writeTestFile(t, r, "file.txt", "one\n")
	commitAll(t, r, "first")
	writeTestFile(t, r, "file.txt", "two\n")
	commitAll(t, r, "second")
	if _, err := r.UndoCommit(); err != nil {
		t.Fatal(err)
	}
	log, err := r.Run("log", "-1", "--format=%s")
	if err != nil || strings.TrimSpace(log) != "first" {
		t.Fatalf("unexpected HEAD after undo: %q, %v", log, err)
	}
	status, err := r.Run("status", "--porcelain")
	if err != nil || !strings.Contains(status, " M file.txt") {
		t.Fatalf("commit was not restored as unstaged changes: %q, %v", status, err)
	}
}

func TestSwitchBranchLeaveStoresChangesWithoutAutoRestore(t *testing.T) {
	r := newTestRepository(t)
	writeTestFile(t, r, "file.txt", "base\n")
	commitAll(t, r, "base")
	if _, err := r.Run("branch", "feature"); err != nil {
		t.Fatal(err)
	}

	writeTestFile(t, r, "file.txt", "main work\n")
	if _, err := r.Run("add", "file.txt"); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, r, "new.txt", "untracked\n")
	if _, err := r.SwitchBranch("feature", false, "leave"); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(filepath.Join(r.Dir, "file.txt")); string(got) != "base\n" {
		t.Fatalf("main changes leaked to feature: %q", got)
	}
	if _, err := os.Stat(filepath.Join(r.Dir, "new.txt")); !os.IsNotExist(err) {
		t.Fatalf("untracked file leaked to feature: %v", err)
	}
	stashes, err := r.Stashes()
	if err != nil || len(stashes) != 1 || !stashes[0].Auto || stashes[0].Branch != "main" {
		t.Fatalf("unexpected branch stash: %+v, %v", stashes, err)
	}

	if _, err := r.SwitchBranch("main", false, ""); err != nil {
		t.Fatal(err)
	}
	status, err := r.Run("status", "--porcelain", "--untracked-files=all")
	if err != nil || strings.TrimSpace(status) != "" {
		t.Fatalf("returning to main must stay clean until explicit restore: %q, %v", status, err)
	}
	if _, err := r.ManagedBranchStash(stashes[0].Ref); err != nil {
		t.Fatalf("saved main stash should be available on main: %v", err)
	}

	if _, err := r.Run("stash", "pop", "--index", stashes[0].Ref); err != nil {
		t.Fatal(err)
	}
	status, err = r.Run("status", "--porcelain", "--untracked-files=all")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(status, "M  file.txt") {
		t.Fatalf("restore did not preserve staged file: %q", status)
	}
	if !strings.Contains(status, "?? new.txt") {
		t.Fatalf("restore did not recover untracked file: %q", status)
	}
}

func TestSwitchBranchLeaveKeepsPinnedFileAndStashesOtherChanges(t *testing.T) {
	r := newTestRepository(t)
	writeTestFile(t, r, "pinned.txt", "base\n")
	writeTestFile(t, r, "other.txt", "base\n")
	commitAll(t, r, "base")
	if _, err := r.Run("branch", "feature"); err != nil {
		t.Fatal(err)
	}

	writeTestFile(t, r, "pinned.txt", "pinned work\n")
	writeTestFile(t, r, "other.txt", "other work\n")
	if _, err := r.SwitchBranch("feature", false, "leave", "pinned.txt"); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(filepath.Join(r.Dir, "pinned.txt")); string(got) != "pinned work\n" {
		t.Fatalf("pinned file did not remain in the destination branch: %q", got)
	}
	if got, _ := os.ReadFile(filepath.Join(r.Dir, "other.txt")); string(got) != "base\n" {
		t.Fatalf("unpinned file leaked to feature: %q", got)
	}
	stashes, err := r.Stashes()
	if err != nil || len(stashes) != 1 || !stashes[0].Auto {
		t.Fatalf("expected one branch stash for unpinned changes: %+v, %v", stashes, err)
	}
	if _, err := r.Run("switch", "main"); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(filepath.Join(r.Dir, "pinned.txt")); string(got) != "pinned work\n" {
		t.Fatalf("pinned file was not restored on the original branch: %q", got)
	}
}

func TestMergeStashKeepsStashAndLocalChangesOnConflict(t *testing.T) {
	r := newTestRepository(t)
	writeTestFile(t, r, "file.txt", "base\n")
	commitAll(t, r, "base")

	writeTestFile(t, r, "file.txt", "stash\n")
	if _, err := r.Run("stash", "push", "-m", "merge conflict test"); err != nil {
		t.Fatal(err)
	}
	stashOID, err := r.Run("rev-parse", "--verify", "refs/stash")
	if err != nil {
		t.Fatal(err)
	}
	stashOID = strings.TrimSpace(stashOID)

	writeTestFile(t, r, "file.txt", "local\n")
	_, err = r.MergeStash(stashOID)
	var conflict *StashMergeConflict
	if !errors.As(err, &conflict) {
		t.Fatalf("expected a stash merge conflict, got %v", err)
	}
	if len(conflict.Paths) != 1 || conflict.Paths[0] != "file.txt" {
		t.Fatalf("unexpected conflicting paths: %+v", conflict.Paths)
	}
	if got, _ := os.ReadFile(filepath.Join(r.Dir, "file.txt")); string(got) != "local\n" {
		t.Fatalf("conflict changed the working file: %q", got)
	}
	stashes, err := r.Stashes()
	if err != nil || len(stashes) != 1 {
		t.Fatalf("stash should remain after a conflict: %+v, %v", stashes, err)
	}
}

func TestMergeStashMergesSeparateEditsAndKeepsStash(t *testing.T) {
	r := newTestRepository(t)
	writeTestFile(t, r, "file.txt", "one\nthree\n")
	commitAll(t, r, "base")

	writeTestFile(t, r, "file.txt", "one\nstash\nthree\n")
	if _, err := r.Run("stash", "push", "-m", "merge success test"); err != nil {
		t.Fatal(err)
	}
	stashOID, err := r.Run("rev-parse", "--verify", "refs/stash")
	if err != nil {
		t.Fatal(err)
	}
	stashOID = strings.TrimSpace(stashOID)

	writeTestFile(t, r, "file.txt", "one\nthree\nlocal\n")
	if _, err := r.MergeStash(stashOID); err != nil {
		t.Fatalf("separate stash edits should merge: %v", err)
	}
	got, err := os.ReadFile(filepath.Join(r.Dir, "file.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(got), "stash") || !strings.Contains(string(got), "local") {
		t.Fatalf("merged working file lost one side: %q", got)
	}
	stashes, err := r.Stashes()
	if err != nil || len(stashes) != 1 {
		t.Fatalf("successful merge should keep the stash: %+v, %v", stashes, err)
	}
}

func TestStageAllUnpinnedLeavesPinnedFilesUntouched(t *testing.T) {
	r := newTestRepository(t)
	writeTestFile(t, r, "pinned.txt", "base\n")
	writeTestFile(t, r, "other.txt", "base\n")
	commitAll(t, r, "base")

	writeTestFile(t, r, "pinned.txt", "pinned work\n")
	writeTestFile(t, r, "other.txt", "other work\n")
	if _, err := r.StageAllUnpinned([]string{"pinned.txt"}); err != nil {
		t.Fatal(err)
	}
	status, err := r.Run("status", "--porcelain=v1")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(status, " M pinned.txt") || !strings.Contains(status, "M  other.txt") {
		t.Fatalf("stage-all-unpinned ignored the pinned boundary: %q", status)
	}
}

func TestSwitchBranchBringCarriesChanges(t *testing.T) {
	r := newTestRepository(t)
	writeTestFile(t, r, "file.txt", "base\n")
	commitAll(t, r, "base")
	if _, err := r.Run("branch", "feature"); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, r, "file.txt", "carried\n")
	writeTestFile(t, r, "new.txt", "untracked\n")
	if _, err := r.SwitchBranch("feature", false, "bring"); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(filepath.Join(r.Dir, "file.txt")); string(got) != "carried\n" {
		t.Fatalf("tracked change was not carried: %q", got)
	}
	if got, _ := os.ReadFile(filepath.Join(r.Dir, "new.txt")); string(got) != "untracked\n" {
		t.Fatalf("untracked change was not carried: %q", got)
	}
	stashes, err := r.Stashes()
	if err != nil || len(stashes) != 0 {
		t.Fatalf("bring must not create a stash: %+v, %v", stashes, err)
	}
}

func TestSwitchBranchDirtyRequiresExplicitChoice(t *testing.T) {
	r := newTestRepository(t)
	writeTestFile(t, r, "file.txt", "base\n")
	commitAll(t, r, "base")
	if _, err := r.Run("branch", "feature"); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, r, "file.txt", "dirty\n")
	if _, err := r.SwitchBranch("feature", false, ""); err == nil || !strings.Contains(err.Error(), "choose whether") {
		t.Fatalf("dirty switch without a policy should fail clearly: %v", err)
	}
	branch, _ := r.Run("branch", "--show-current")
	if strings.TrimSpace(branch) != "main" {
		t.Fatalf("failed choice validation unexpectedly switched branch: %q", branch)
	}
}

func TestSwitchBranchLeaveRestoresChangesIfSwitchFails(t *testing.T) {
	r := newTestRepository(t)
	writeTestFile(t, r, "file.txt", "base\n")
	commitAll(t, r, "base")
	writeTestFile(t, r, "file.txt", "staged\n")
	if _, err := r.Run("add", "file.txt"); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, r, "new.txt", "new\n")
	if _, err := r.SwitchBranch("branch-that-does-not-exist", false, "leave"); err == nil {
		t.Fatal("switch to a missing branch should fail")
	}
	status, err := r.Run("status", "--porcelain", "--untracked-files=all")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(status, "M  file.txt") || !strings.Contains(status, "?? new.txt") {
		t.Fatalf("failed switch did not restore exact local state: %q", status)
	}
	stashes, err := r.Stashes()
	if err != nil || len(stashes) != 0 {
		t.Fatalf("failed switch left a duplicate managed stash: %+v, %v", stashes, err)
	}
}

func TestManagedBranchStashRejectsWrongBranch(t *testing.T) {
	r := newTestRepository(t)
	writeTestFile(t, r, "file.txt", "base\n")
	commitAll(t, r, "base")
	if _, err := r.Run("branch", "feature"); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, r, "file.txt", "main work\n")
	if _, err := r.SwitchBranch("feature", false, "leave"); err != nil {
		t.Fatal(err)
	}
	stashes, _ := r.Stashes()
	if len(stashes) != 1 {
		t.Fatalf("expected branch stash, got %+v", stashes)
	}
	if _, err := r.ManagedBranchStash(stashes[0].Ref); err == nil {
		t.Fatal("branch stash must not be restorable while another branch is checked out")
	}
}

func TestCanUndoCommitRejectsPublishedHead(t *testing.T) {
	r := Runner{}
	if r.CanUndoCommit(RepositoryState{Head: "abc", Branch: "main", Upstream: "origin/main", Ahead: 0}) {
		t.Fatal("published HEAD must not be undoable")
	}
	if !r.CanUndoCommit(RepositoryState{Head: "abc", Branch: "main", Upstream: "origin/main", Ahead: 1}) {
		t.Fatal("local commit should be undoable")
	}
}

func TestHistoryMarksOnlyCommitsAheadOfUpstreamAsUnpushed(t *testing.T) {
	r := newTestRepository(t)
	writeTestFile(t, r, "file.txt", "published\n")
	commitAll(t, r, "published")
	if _, err := r.Run("remote", "add", "origin", "https://example.test/repo.git"); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Run("update-ref", "refs/remotes/origin/main", "HEAD"); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Run("config", "branch.main.remote", "origin"); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Run("config", "branch.main.merge", "refs/heads/main"); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, r, "file.txt", "local\n")
	commitAll(t, r, "local")
	items, err := r.History(10, 0, "", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 2 || !items[0].Unpushed || items[1].Unpushed {
		t.Fatalf("unexpected unpushed markers: %+v", items)
	}
}

func TestHistoryWithoutUpstreamMarksOnlyCommitsMissingFromRemotes(t *testing.T) {
	r := newTestRepository(t)
	writeTestFile(t, r, "file.txt", "published\n")
	commitAll(t, r, "published")
	if _, err := r.Run("remote", "add", "origin", "https://example.test/repo.git"); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Run("update-ref", "refs/remotes/origin/main", "HEAD"); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Run("switch", "-c", "feature"); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, r, "file.txt", "local\n")
	commitAll(t, r, "local")
	items, err := r.History(10, 0, "", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 2 || !items[0].Unpushed || items[1].Unpushed {
		t.Fatalf("unexpected unpushed markers without upstream: %+v", items)
	}
}

func TestCanUndoCommitOnUnpublishedBranchRespectsRemoteHistory(t *testing.T) {
	r := newTestRepository(t)
	writeTestFile(t, r, "file.txt", "published\n")
	commitAll(t, r, "published")
	published, err := r.Run("rev-parse", "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	published = strings.TrimSpace(published)
	if _, err := r.Run("remote", "add", "origin", "https://example.test/repo.git"); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Run("update-ref", "refs/remotes/origin/main", published); err != nil {
		t.Fatal(err)
	}
	if r.CanUndoCommit(RepositoryState{Head: published, Branch: "feature"}) {
		t.Fatal("a commit already contained by a remote ref must not be undoable")
	}
	writeTestFile(t, r, "file.txt", "local\n")
	commitAll(t, r, "local")
	local, err := r.Run("rev-parse", "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	if !r.CanUndoCommit(RepositoryState{Head: strings.TrimSpace(local), Branch: "feature"}) {
		t.Fatal("a commit missing from every remote ref should be undoable")
	}
}

func TestRemoteWebURL(t *testing.T) {
	tests := []struct {
		remote   string
		wantURL  string
		provider string
	}{
		{"https://github.com/octo/example.git", "https://github.com/octo/example", "github"},
		{"git@github.com:octo/example.git", "https://github.com/octo/example", "github"},
		{"ssh://git@gitlab.example.com/team/project.git", "https://gitlab.example.com/team/project", "gitlab"},
		{"/home/user/repository.git", "", ""},
	}
	for _, tt := range tests {
		gotURL, gotProvider := RemoteWebURL(tt.remote)
		if gotURL != tt.wantURL || gotProvider != tt.provider {
			t.Fatalf("RemoteWebURL(%q) = %q, %q; want %q, %q", tt.remote, gotURL, gotProvider, tt.wantURL, tt.provider)
		}
	}
}

func TestBranchesOmitsRemoteHeadAlias(t *testing.T) {
	r := newTestRepository(t)
	writeTestFile(t, r, "README.md", "branch list\n")
	commitAll(t, r, "initial")
	if _, err := r.Run("remote", "add", "origin", "https://example.test/repository.git"); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Run("update-ref", "refs/remotes/origin/main", "HEAD"); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Run("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"); err != nil {
		t.Fatal(err)
	}
	branches, err := r.Branches()
	if err != nil {
		t.Fatal(err)
	}
	foundRemoteMain := false
	for _, branch := range branches {
		if branch.Name == "origin" || strings.HasSuffix(branch.Name, "/HEAD") {
			t.Fatalf("remote HEAD alias leaked into branch list: %+v", branches)
		}
		if branch.Name == "origin/main" {
			foundRemoteMain = true
		}
	}
	if !foundRemoteMain {
		t.Fatalf("expected origin/main in branch list: %+v", branches)
	}
}

func TestCommitFilesIncludesRootCommit(t *testing.T) {
	r := newTestRepository(t)
	writeTestFile(t, r, "README.md", "root\n")
	commitAll(t, r, "root")
	files, err := r.CommitFiles("HEAD")
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 1 || files[0].Path != "README.md" || files[0].Kind != "added" {
		t.Fatalf("unexpected root commit files: %+v", files)
	}
}

func TestCommitRangeFilesAndDiff(t *testing.T) {
	r := newTestRepository(t)
	writeTestFile(t, r, "file.txt", "one\n")
	commitAll(t, r, "one")
	first, err := r.Run("rev-parse", "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, r, "file.txt", "two\n")
	writeTestFile(t, r, "other.txt", "new\n")
	commitAll(t, r, "two")
	last, err := r.Run("rev-parse", "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	files, err := r.CommitRangeFiles(strings.TrimSpace(first), strings.TrimSpace(last))
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 2 {
		t.Fatalf("expected two range files, got %+v", files)
	}
	diff, err := r.RangeDiff(strings.TrimSpace(first), strings.TrimSpace(last), "other.txt", false)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(diff, "+new") {
		t.Fatalf("range diff missing added contents: %q", diff)
	}
}

func createAgedIndexLock(t *testing.T, r Runner, age time.Duration) string {
	t.Helper()
	path, err := r.IndexLockPath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("stale lock\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	modified := time.Now().Add(-age)
	if err := os.Chtimes(path, modified, modified); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestIndexLockStatusAndSafeRemoval(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("automatic process inspection is intentionally Linux-only")
	}
	r := newTestRepository(t)
	path := createAgedIndexLock(t, r, indexLockMinimumAge+2*time.Second)
	status, err := r.IndexLockStatus()
	if err != nil {
		t.Fatal(err)
	}
	if !status.Exists || !status.ProcessInspectionAvailable || !status.SafeToRemove {
		t.Fatalf("expected a removable stale lock, got %+v", status)
	}
	after, err := r.RemoveStaleIndexLock()
	if err != nil {
		t.Fatal(err)
	}
	if after.Exists {
		t.Fatalf("lock still reported after removal: %+v", after)
	}
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("lock file still exists: %v", err)
	}
}

func TestRecentIndexLockIsNotRemoved(t *testing.T) {
	r := newTestRepository(t)
	path := createAgedIndexLock(t, r, time.Second)
	status, err := r.IndexLockStatus()
	if err != nil {
		t.Fatal(err)
	}
	if status.SafeToRemove {
		t.Fatalf("recent lock was marked removable: %+v", status)
	}
	if _, err := r.RemoveStaleIndexLock(); err == nil {
		t.Fatal("expected recent lock removal to be rejected")
	}
	if _, err := os.Lstat(path); err != nil {
		t.Fatalf("recent lock was removed: %v", err)
	}
}

func TestWaitForIndexUnlockReturnsTypedError(t *testing.T) {
	r := newTestRepository(t)
	createAgedIndexLock(t, r, time.Second)
	err := r.WaitForIndexUnlock(10 * time.Millisecond)
	var lockErr *IndexLockError
	if !errors.As(err, &lockErr) {
		t.Fatalf("expected IndexLockError, got %T: %v", err, err)
	}
	if !IsIndexLockError(err) {
		t.Fatal("typed lock error was not recognized")
	}
}

func TestIndexLockStatusBlocksRemovalWhileGitProcessRuns(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("process inspection uses Linux /proc")
	}
	r := newTestRepository(t)
	path := createAgedIndexLock(t, r, indexLockMinimumAge+2*time.Second)
	cmd := exec.Command("git", "cat-file", "--batch")
	cmd.Dir = r.Dir
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stdout = io.Discard
	cmd.Stderr = io.Discard
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = stdin.Close()
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	}()

	deadline := time.Now().Add(2 * time.Second)
	var status IndexLockInfo
	for {
		status, err = r.IndexLockStatus()
		if err != nil {
			t.Fatal(err)
		}
		if len(status.Processes) > 0 || time.Now().After(deadline) {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if len(status.Processes) == 0 || status.SafeToRemove {
		t.Fatalf("running Git process was not treated as active: %+v", status)
	}
	if _, err := r.RemoveStaleIndexLock(); err == nil {
		t.Fatal("expected removal to be blocked while Git is running")
	}
	if _, err := os.Lstat(path); err != nil {
		t.Fatalf("active lock was removed: %v", err)
	}
}

func TestRecognizesNativeGitIndexLockMessage(t *testing.T) {
	err := &Error{Code: 128, Stderr: "fatal: Unable to create '/tmp/repo/.git/index.lock': File exists. Another git process seems to be running"}
	if !IsIndexLockError(err) {
		t.Fatal("native Git index.lock message was not recognized")
	}
}

func TestComparePreservesPathsStatsAndReviewDiffContext(t *testing.T) {
	r := newTestRepository(t)
	path := "test-output/Command  line suite/Command line  test.html"
	lines := make([]string, 0, 24)
	for i := 1; i <= 24; i++ {
		lines = append(lines, fmt.Sprintf("line %02d", i))
	}
	writeTestFile(t, r, path, strings.Join(lines, "\n")+"\n")
	writeTestFile(t, r, "rename source/old file.txt", "rename me\n")
	writeTestFile(t, r, "delete area/deleted file.txt", "remove me\n")
	commitAll(t, r, "comparison base")
	if _, err := r.Run("switch", "-c", "feature/review-window"); err != nil {
		t.Fatal(err)
	}
	lines[11] = "line 12 changed"
	writeTestFile(t, r, path, strings.Join(lines, "\n")+"\n")
	if err := os.MkdirAll(filepath.Join(r.Dir, "rename target"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Run("mv", "rename source/old file.txt", "rename target/new file.txt"); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(r.Dir, "delete area/deleted file.txt")); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, r, "added area/new file with spaces.txt", "new one\nnew two\n")
	commitAll(t, r, "comparison head")

	comparison, err := r.Compare("main", "feature/review-window")
	if err != nil {
		t.Fatal(err)
	}
	if comparison.HeadOnly != 1 || comparison.BaseOnly != 0 {
		t.Fatalf("unexpected comparison counts: %+v", comparison)
	}
	files := make(map[string]ComparisonFile, len(comparison.Files))
	for _, file := range comparison.Files {
		files[file.Path] = file
	}
	for _, expected := range []string{
		path,
		"rename target/new file.txt",
		"delete area/deleted file.txt",
		"added area/new file with spaces.txt",
	} {
		if _, ok := files[expected]; !ok {
			t.Fatalf("comparison did not preserve path %q: %+v", expected, comparison.Files)
		}
	}
	if got := files["rename target/new file.txt"]; got.Kind != "renamed" || got.OldPath != "rename source/old file.txt" {
		t.Fatalf("unexpected rename entry: %+v", got)
	}
	if got := files[path]; got.Additions != 1 || got.Deletions != 1 {
		t.Fatalf("unexpected modified-file stats: %+v", got)
	}
	if got := files["added area/new file with spaces.txt"]; got.Additions != 2 || got.Deletions != 0 {
		t.Fatalf("unexpected added-file stats: %+v", got)
	}
	if comparison.TotalAdditions < 3 || comparison.TotalDeletions < 2 {
		t.Fatalf("unexpected aggregate stats: +%d -%d", comparison.TotalAdditions, comparison.TotalDeletions)
	}

	zeroContext, err := r.CompareDiff("main", "feature/review-window", path, false, 0)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(zeroContext, "line 12 changed") || strings.Contains(zeroContext, "line 10") {
		t.Fatalf("zero-context diff contained unexpected content:\n%s", zeroContext)
	}
	threeContext, err := r.CompareDiff("main", "feature/review-window", path, false, 3)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(threeContext, "line 10") || !strings.Contains(threeContext, "line 15") {
		t.Fatalf("three-line context was not returned:\n%s", threeContext)
	}
}

func TestParseComparisonNumStatRenameWithSpaces(t *testing.T) {
	raw := "4\t2\t\x00source path/old name.txt\x00target path/new name.txt\x00"
	stats := parseComparisonNumStat(raw)
	got, ok := stats["target path/new name.txt"]
	if !ok {
		t.Fatalf("renamed path missing from numstat: %+v", stats)
	}
	if got.Additions != 4 || got.Deletions != 2 || got.Binary {
		t.Fatalf("unexpected rename numstat: %+v", got)
	}
}
