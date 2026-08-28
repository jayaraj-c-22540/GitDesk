package app

import (
	"bytes"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"gitdesk/internal/gitx"
)

func TestDiscardPathsRestoresStagedAndWorkingChanges(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", filepath.Join(dir, "home"))
	repo := filepath.Join(dir, "repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	g := gitx.Runner{Dir: repo}
	for _, args := range [][]string{{"init", "-b", "main"}, {"config", "user.name", "Test"}, {"config", "user.email", "test@example.com"}} {
		if _, err := g.Run(args...); err != nil {
			t.Fatal(err)
		}
	}
	tracked := filepath.Join(repo, "tracked.txt")
	if err := os.WriteFile(tracked, []byte("original\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("add", "tracked.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("commit", "-m", "base"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(tracked, []byte("staged\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "new.txt"), []byte("new\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("add", "--all"); err != nil {
		t.Fatal(err)
	}
	if _, err := (&App{}).discardPaths(g, []string{"tracked.txt", "new.txt"}); err != nil {
		t.Fatal(err)
	}
	status, err := g.Run("status", "--porcelain", "--untracked-files=all")
	if err != nil || strings.TrimSpace(status) != "" {
		t.Fatalf("working tree is not clean: %q, %v", status, err)
	}
	contents, err := os.ReadFile(tracked)
	if err != nil || string(contents) != "original\n" {
		t.Fatalf("tracked file was not restored: %q, %v", contents, err)
	}
	if _, err := os.Stat(filepath.Join(repo, "new.txt")); !os.IsNotExist(err) {
		t.Fatalf("new file was not removed: %v", err)
	}
}

func TestAppendGitignoreAvoidsDuplicateRules(t *testing.T) {
	dir := t.TempDir()
	a := &App{}
	if _, err := a.appendGitignore(dir, "/build/output.log"); err != nil {
		t.Fatal(err)
	}
	if _, err := a.appendGitignore(dir, "/build/output.log"); err != nil {
		t.Fatal(err)
	}
	if _, err := a.appendGitignore(dir, "*.log"); err != nil {
		t.Fatal(err)
	}
	contents, err := os.ReadFile(filepath.Join(dir, ".gitignore"))
	if err != nil {
		t.Fatal(err)
	}
	if got, want := string(contents), "/build/output.log\n*.log\n"; got != want {
		t.Fatalf("unexpected .gitignore contents: got %q want %q", got, want)
	}
}

func TestConflictSideSelectionAndResolution(t *testing.T) {
	dir := t.TempDir()
	repo := filepath.Join(dir, "repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	g := gitx.Runner{Dir: repo}
	for _, args := range [][]string{
		{"init", "-b", "main"},
		{"config", "user.name", "Test"},
		{"config", "user.email", "test@example.com"},
	} {
		if _, err := g.Run(args...); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(repo, "conflict.txt")
	if err := os.WriteFile(path, []byte("base\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("add", "conflict.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("commit", "-m", "base"); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("switch", "-c", "feature"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("feature\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("commit", "-am", "feature"); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("switch", "main"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("main\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("commit", "-am", "main"); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("merge", "feature"); err == nil {
		t.Fatal("expected merge conflict")
	}
	state, err := g.State()
	if err != nil {
		t.Fatal(err)
	}
	if state.ConflictCount != 1 || state.Operation != "merge" {
		t.Fatalf("unexpected conflict state: conflicts=%d operation=%q", state.ConflictCount, state.Operation)
	}
	a := &App{}
	if _, err := a.perform(g, actionRequest{Name: "conflict-mark-resolved", Path: "conflict.txt"}); err == nil || !strings.Contains(err.Error(), "conflict markers remain") {
		t.Fatalf("expected unresolved-marker error, got %v", err)
	}
	if _, err := a.perform(g, actionRequest{Name: "conflict-use-ours", Path: "conflict.txt"}); err != nil {
		t.Fatal(err)
	}
	contents, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(contents) != "main\n" {
		t.Fatalf("ours side was not selected: %q", contents)
	}
	if _, err := a.perform(g, actionRequest{Name: "conflict-mark-resolved", Path: "conflict.txt"}); err != nil {
		t.Fatal(err)
	}
	state, err = g.State()
	if err != nil {
		t.Fatal(err)
	}
	if state.ConflictCount != 0 {
		t.Fatalf("conflict was not marked resolved: %+v", state.Files)
	}
	if _, err := a.perform(g, actionRequest{Name: "operation-continue", Ref: "merge"}); err != nil {
		t.Fatalf("continue merge: %v", err)
	}
	state, err = g.State()
	if err != nil {
		t.Fatal(err)
	}
	if state.Operation != "" {
		t.Fatalf("merge operation did not complete: %q", state.Operation)
	}
	parents, err := g.Run("show", "-s", "--format=%P", "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	if len(strings.Fields(parents)) != 2 {
		t.Fatalf("expected merge commit with two parents, got %q", parents)
	}
}

func TestWriteGitErrorClassifiesIndexLock(t *testing.T) {
	recorder := httptest.NewRecorder()
	writeGitError(recorder, &gitx.Error{
		Code:   128,
		Stderr: "fatal: Unable to create '/tmp/repo/.git/index.lock': File exists.",
	})
	if recorder.Code != http.StatusConflict {
		t.Fatalf("unexpected HTTP status: %d", recorder.Code)
	}
	var response envelope
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if response.OK || response.Code != "GIT_INDEX_LOCK" {
		t.Fatalf("unexpected response: %+v", response)
	}
}

func TestActionLockClassification(t *testing.T) {
	for _, name := range []string{"stage", "pull", "branch-switch", "gh-pr-checkout"} {
		if !actionUsesIndex(name) {
			t.Fatalf("expected %q to require an unlocked index", name)
		}
	}
	for _, name := range []string{"fetch", "push", "tag-create", "open-editor"} {
		if actionUsesIndex(name) {
			t.Fatalf("did not expect %q to require the index", name)
		}
	}
	if actionNeedsExclusiveOperation("open-editor") {
		t.Fatal("opening an editor should not reserve the Git operation slot")
	}
	if !actionNeedsExclusiveOperation("stage") {
		t.Fatal("staging should reserve the Git operation slot")
	}
	for _, name := range []string{
		"stage", "unstage", "stage-all", "unstage-all", "apply-patch",
		"discard", "discard-all", "conflict-use-ours", "conflict-use-theirs",
		"conflict-mark-resolved", "ignore-path", "ignore-extension",
	} {
		if !actionReturnsWorkingTreeStatus(name) {
			t.Fatalf("expected %q to return lightweight working-tree status", name)
		}
	}
	for _, name := range []string{"fetch", "push", "pull", "branch-switch", "stash-create", "open-editor"} {
		if actionReturnsWorkingTreeStatus(name) {
			t.Fatalf("did not expect %q to use a working-tree-only refresh", name)
		}
	}
}

func TestStageActionReturnsFreshWorkingTreeStatus(t *testing.T) {
	dir := t.TempDir()
	repo := filepath.Join(dir, "repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	g := gitx.Runner{Dir: repo}
	for _, args := range [][]string{{"init", "-b", "main"}, {"config", "user.name", "Test"}, {"config", "user.email", "test@example.com"}} {
		if _, err := g.Run(args...); err != nil {
			t.Fatal(err)
		}
	}
	path := "dir with spaces/file name.txt"
	fullPath := filepath.Join(repo, path)
	if err := os.MkdirAll(filepath.Dir(fullPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fullPath, []byte("base\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("add", "--", path); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("commit", "-m", "base"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fullPath, []byte("changed\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	a := &App{repo: repo, logger: log.New(io.Discard, "", 0)}
	request := httptest.NewRequest(http.MethodPost, "/api/action", bytes.NewBufferString(`{"name":"stage","paths":["dir with spaces/file name.txt"]}`))
	recorder := httptest.NewRecorder()
	a.action(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("unexpected HTTP status %d: %s", recorder.Code, recorder.Body.String())
	}
	var response struct {
		OK   bool `json:"ok"`
		Data struct {
			Status *gitx.RepositoryState `json:"status"`
		} `json:"data"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if !response.OK || response.Data.Status == nil {
		t.Fatalf("stage response did not include lightweight status: %s", recorder.Body.String())
	}
	status := response.Data.Status
	if status.StagedCount != 1 || status.UnstagedCount != 0 || len(status.Files) != 1 {
		t.Fatalf("unexpected stage response status: %+v", status)
	}
	if got := status.Files[0]; got.Path != path || got.Index != "M" || got.Worktree != "." {
		t.Fatalf("unexpected staged file: %+v", got)
	}
}

func TestActionRejectsOverlappingRepositoryOperation(t *testing.T) {
	dir := t.TempDir()
	g := gitx.Runner{Dir: dir}
	if _, err := g.Run("init", "-b", "main"); err != nil {
		t.Fatal(err)
	}
	a := &App{repo: dir}
	a.opMu.Lock()
	defer a.opMu.Unlock()

	request := httptest.NewRequest(http.MethodPost, "/api/action", bytes.NewBufferString(`{"name":"stage","paths":["file.txt"]}`))
	recorder := httptest.NewRecorder()
	a.action(recorder, request)
	if recorder.Code != http.StatusConflict {
		t.Fatalf("unexpected HTTP status: %d", recorder.Code)
	}
	var response envelope
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if response.Code != "GIT_OPERATION_BUSY" {
		t.Fatalf("unexpected response: %+v", response)
	}
}

func TestRemoveIndexLockEndpointRejectsRecentLock(t *testing.T) {
	dir := t.TempDir()
	g := gitx.Runner{Dir: dir}
	if _, err := g.Run("init", "-b", "main"); err != nil {
		t.Fatal(err)
	}
	lockPath, err := g.IndexLockPath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(lockPath, []byte("recent\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	modified := time.Now().Add(-time.Second)
	if err := os.Chtimes(lockPath, modified, modified); err != nil {
		t.Fatal(err)
	}

	a := &App{repo: dir}
	request := httptest.NewRequest(http.MethodDelete, "/api/repository/index-lock", nil)
	recorder := httptest.NewRecorder()
	a.removeIndexLock(recorder, request)
	if recorder.Code != http.StatusConflict {
		t.Fatalf("unexpected HTTP status: %d", recorder.Code)
	}
	var response envelope
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if response.Code != "GIT_INDEX_LOCK_ACTIVE" || response.Details == nil {
		t.Fatalf("unexpected response: %+v", response)
	}
	if _, err := os.Lstat(lockPath); err != nil {
		t.Fatalf("recent lock was removed: %v", err)
	}
}

func TestIndexLockRecoveryThroughActionHandlers(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("automatic stale-lock removal is intentionally Linux-only")
	}
	dir := t.TempDir()
	g := gitx.Runner{Dir: dir}
	if _, err := g.Run("init", "-b", "main"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "file.txt"), []byte("content\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	lockPath, err := g.IndexLockPath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(lockPath, []byte("stale\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	modified := time.Now().Add(-10 * time.Second)
	if err := os.Chtimes(lockPath, modified, modified); err != nil {
		t.Fatal(err)
	}

	a := &App{repo: dir}
	stage := func() *httptest.ResponseRecorder {
		request := httptest.NewRequest(http.MethodPost, "/api/action", bytes.NewBufferString(`{"name":"stage","paths":["file.txt"]}`))
		recorder := httptest.NewRecorder()
		a.action(recorder, request)
		return recorder
	}

	blocked := stage()
	if blocked.Code != http.StatusConflict {
		t.Fatalf("staging was not blocked by index.lock: %d %s", blocked.Code, blocked.Body.String())
	}
	var blockedResponse envelope
	if err := json.Unmarshal(blocked.Body.Bytes(), &blockedResponse); err != nil {
		t.Fatal(err)
	}
	if blockedResponse.Code != "GIT_INDEX_LOCK" {
		t.Fatalf("unexpected lock response: %+v", blockedResponse)
	}

	removeRequest := httptest.NewRequest(http.MethodDelete, "/api/repository/index-lock", nil)
	removeRecorder := httptest.NewRecorder()
	a.removeIndexLock(removeRecorder, removeRequest)
	if removeRecorder.Code != http.StatusOK {
		t.Fatalf("stale lock removal failed: %d %s", removeRecorder.Code, removeRecorder.Body.String())
	}
	if _, err := os.Lstat(lockPath); !os.IsNotExist(err) {
		t.Fatalf("stale lock still exists: %v", err)
	}

	retried := stage()
	if retried.Code != http.StatusOK {
		t.Fatalf("staging retry failed: %d %s", retried.Code, retried.Body.String())
	}
	status, err := g.Run("status", "--porcelain")
	if err != nil || !strings.Contains(status, "A  file.txt") {
		t.Fatalf("file was not staged after recovery: %q, %v", status, err)
	}
}

func TestComparePageServesDedicatedReviewInterface(t *testing.T) {
	a := &App{token: "review-token"}
	recorder := httptest.NewRecorder()
	a.comparePage(recorder, httptest.NewRequest(http.MethodGet, "/compare", nil))
	if recorder.Code != http.StatusOK {
		t.Fatalf("unexpected status: %d", recorder.Code)
	}
	body := recorder.Body.String()
	for _, expected := range []string{
		`content="review-token"`,
		`id="fileTree"`,
		`id="reviewDiff"`,
		`data-review-layout="split"`,
		`src="/assets/compare.js"`,
	} {
		if !strings.Contains(body, expected) {
			t.Fatalf("review page does not contain %q", expected)
		}
	}
	if strings.Contains(body, "__GITDESK_TOKEN__") {
		t.Fatal("review page token placeholder was not replaced")
	}
}

func TestCompareDiffEndpointSupportsContextAndPathSpaces(t *testing.T) {
	repo := t.TempDir()
	g := gitx.Runner{Dir: repo}
	for _, args := range [][]string{
		{"init", "-b", "main"},
		{"config", "user.name", "Test"},
		{"config", "user.email", "test@example.com"},
	} {
		if _, err := g.Run(args...); err != nil {
			t.Fatal(err)
		}
	}
	path := "review area/file with spaces.txt"
	fullPath := filepath.Join(repo, path)
	if err := os.MkdirAll(filepath.Dir(fullPath), 0o755); err != nil {
		t.Fatal(err)
	}
	base := "one\ntwo\nthree\nfour\nfive\nsix\nseven\n"
	if err := os.WriteFile(fullPath, []byte(base), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("add", "--all"); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("commit", "-m", "base"); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("switch", "-c", "feature/review"); err != nil {
		t.Fatal(err)
	}
	changed := "one\ntwo\nthree changed\nfour\nfive\nsix\nseven\n"
	if err := os.WriteFile(fullPath, []byte(changed), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("commit", "-am", "change"); err != nil {
		t.Fatal(err)
	}

	a := &App{repo: repo}
	query := "/api/compare/diff?base=main&head=feature%2Freview&path=review+area%2Ffile+with+spaces.txt&context=0"
	recorder := httptest.NewRecorder()
	a.getCompareDiff(recorder, httptest.NewRequest(http.MethodGet, query, nil))
	if recorder.Code != http.StatusOK {
		t.Fatalf("unexpected status %d: %s", recorder.Code, recorder.Body.String())
	}
	var response envelope
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	data, ok := response.Data.(map[string]any)
	if !ok {
		// JSON round-trip the generic payload so the assertion is independent of
		// the concrete map type used by writeJSON.
		encoded, err := json.Marshal(response.Data)
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(encoded, &data); err != nil {
			t.Fatal(err)
		}
	}
	diff, _ := data["diff"].(string)
	if !strings.Contains(diff, "three changed") || strings.Contains(diff, "one") {
		t.Fatalf("unexpected zero-context response:\n%s", diff)
	}
}
