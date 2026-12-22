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
	"gitdesk/internal/store"
	"gitdesk/internal/version"
)

func TestLocalAPIRequiresAuthenticationAndRequestToken(t *testing.T) {
	const token = "test-token"
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	handler := (&App{token: token}).securityHeaders((&App{token: token}).authenticate(next))

	unauthorized := httptest.NewRecorder()
	handler.ServeHTTP(unauthorized, httptest.NewRequest(http.MethodGet, "/api/state", nil))
	if unauthorized.Code != http.StatusUnauthorized {
		t.Fatalf("unauthorized API request returned %d", unauthorized.Code)
	}

	cookieOnly := httptest.NewRequest(http.MethodPost, "/api/action", nil)
	cookieOnly.AddCookie(&http.Cookie{Name: "gitdesk_session", Value: token})
	forbidden := httptest.NewRecorder()
	handler.ServeHTTP(forbidden, cookieOnly)
	if forbidden.Code != http.StatusForbidden {
		t.Fatalf("request without CSRF token returned %d", forbidden.Code)
	}

	authorized := httptest.NewRequest(http.MethodPost, "/api/action", nil)
	authorized.AddCookie(&http.Cookie{Name: "gitdesk_session", Value: token})
	authorized.Header.Set("X-GitDesk-Token", token)
	accepted := httptest.NewRecorder()
	handler.ServeHTTP(accepted, authorized)
	if accepted.Code != http.StatusNoContent {
		t.Fatalf("authorized request returned %d", accepted.Code)
	}
	if accepted.Header().Get("Content-Security-Policy") == "" {
		t.Fatal("security headers are missing")
	}
	if accepted.Header().Get("X-Frame-Options") != "DENY" {
		t.Fatal("frame embedding is not denied")
	}
}

func TestInitialAuthenticationUsesSecureSessionCookieAttributes(t *testing.T) {
	const token = "test-token"
	handler := (&App{token: token}).authenticate(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))

	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/?token="+token, nil))
	if response.Code != http.StatusSeeOther {
		t.Fatalf("initial authentication returned %d", response.Code)
	}
	cookies := response.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatalf("expected one session cookie, got %d", len(cookies))
	}
	cookie := cookies[0]
	if !cookie.HttpOnly || cookie.SameSite != http.SameSiteStrictMode || cookie.Path != "/" {
		t.Fatalf("unexpected session cookie attributes: %+v", cookie)
	}
}

func TestStateReportsEmbeddedVersion(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	st, err := store.Open()
	if err != nil {
		t.Fatal(err)
	}
	a := &App{store: st}
	response := httptest.NewRecorder()
	a.getState(response, httptest.NewRequest(http.MethodGet, "/api/state", nil))
	if response.Code != http.StatusOK {
		t.Fatalf("state returned %d", response.Code)
	}
	var envelope struct {
		Data appState `json:"data"`
	}
	if err := json.NewDecoder(response.Body).Decode(&envelope); err != nil {
		t.Fatal(err)
	}
	if envelope.Data.Version != version.Version {
		t.Fatalf("state version %q does not match build version %q", envelope.Data.Version, version.Version)
	}
}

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

func TestForceWithLeasePushesRewrittenPublishedHistory(t *testing.T) {
	dir := t.TempDir()
	remote := filepath.Join(dir, "remote.git")
	bootstrap := gitx.Runner{Dir: dir}
	if _, err := bootstrap.Run("init", "--bare", remote); err != nil {
		t.Fatal(err)
	}
	if _, err := bootstrap.Run("--git-dir="+remote, "config", "safe.bareRepository", "all"); err != nil {
		t.Fatal(err)
	}

	repo := filepath.Join(dir, "repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	g := gitx.Runner{Dir: repo}
	for _, args := range [][]string{
		{"init", "-b", "main"},
		{"config", "user.name", "Original Author"},
		{"config", "user.email", "original@example.com"},
		{"remote", "add", "origin", remote},
	} {
		if _, err := g.Run(args...); err != nil {
			t.Fatal(err)
		}
	}

	write := func(name, contents string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(repo, name), []byte(contents), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("base.txt", "base\n")
	if _, err := g.Run("add", "base.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("commit", "-m", "base"); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("push", "-u", "origin", "main"); err != nil {
		t.Fatal(err)
	}
	base, err := g.Run("rev-parse", "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	base = strings.TrimSpace(base)

	write("one.txt", "one\n")
	if _, err := g.Run("add", "one.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("commit", "-m", "first published commit"); err != nil {
		t.Fatal(err)
	}
	write("two.txt", "two\n")
	if _, err := g.Run("add", "two.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("commit", "-m", "second published commit"); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("push"); err != nil {
		t.Fatal(err)
	}

	// Simulate editing already-pushed commits: replace their author/title/history,
	// then add one more local commit. The branch is now both ahead and behind.
	if _, err := g.Run("reset", "--soft", base); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("commit", "--author", "Edited Author <edited@example.com>", "-m", "rewritten published commits"); err != nil {
		t.Fatal(err)
	}
	write("three.txt", "three\n")
	if _, err := g.Run("add", "three.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("commit", "-m", "extra local commit"); err != nil {
		t.Fatal(err)
	}

	state, err := g.State()
	if err != nil {
		t.Fatal(err)
	}
	if state.Ahead == 0 || state.Behind == 0 {
		t.Fatalf("expected divergent history after rewrite, got ahead=%d behind=%d", state.Ahead, state.Behind)
	}

	a := &App{}
	if _, err := a.perform(g, actionRequest{Name: "push"}); err == nil {
		t.Fatal("normal push unexpectedly accepted rewritten published history")
	}
	if _, err := a.perform(g, actionRequest{Name: "push", Force: true}); err != nil {
		t.Fatalf("force-with-lease push failed: %v", err)
	}

	localHead, err := g.Run("rev-parse", "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	remoteRunner := gitx.Runner{Dir: dir}
	remoteHead, err := remoteRunner.Run("--git-dir="+remote, "rev-parse", "refs/heads/main")
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(localHead) != strings.TrimSpace(remoteHead) {
		t.Fatalf("remote was not replaced with rewritten local history: local=%s remote=%s", localHead, remoteHead)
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

func TestWriteGitErrorClassifiesNonFastForwardPush(t *testing.T) {
	recorder := httptest.NewRecorder()
	writeGitError(recorder, &gitx.Error{
		Args:   []string{"push", "origin", "main"},
		Code:   1,
		Stderr: "To example.invalid/repo.git\n ! [rejected] main -> main (non-fast-forward)\nerror: failed to push some refs",
	})
	if recorder.Code != http.StatusConflict {
		t.Fatalf("unexpected HTTP status: %d", recorder.Code)
	}
	var response envelope
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if response.OK || response.Code != "GIT_PUSH_REJECTED_NON_FAST_FORWARD" {
		t.Fatalf("unexpected response: %+v", response)
	}
}

func TestWriteGitErrorDoesNotOfferForcePushForOtherPushFailures(t *testing.T) {
	for _, stderr := range []string{
		"fatal: Authentication failed for 'https://example.invalid/repo.git/'",
		"remote: error: protected branch hook declined\n ! [remote rejected] main -> main (protected branch hook declined)",
	} {
		recorder := httptest.NewRecorder()
		writeGitError(recorder, &gitx.Error{Args: []string{"push"}, Code: 1, Stderr: stderr})
		var response envelope
		if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
			t.Fatal(err)
		}
		if response.Code == "GIT_PUSH_REJECTED_NON_FAST_FORWARD" {
			t.Fatalf("unexpected force-push recovery classification for %q", stderr)
		}
	}
}

func TestActionLockClassification(t *testing.T) {
	for _, name := range []string{"stage", "pull", "branch-switch"} {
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

func TestBranchStashReviewListsAndPreviewsTrackedAndUntrackedFiles(t *testing.T) {
	dir := t.TempDir()
	g := gitx.Runner{Dir: dir}
	for _, args := range [][]string{
		{"init", "-b", "main"},
		{"config", "user.name", "Test"},
		{"config", "user.email", "test@example.com"},
	} {
		if _, err := g.Run(args...); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "tracked.txt"), []byte("base\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("add", "tracked.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("commit", "-m", "base"); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("switch", "-c", "feature"); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("switch", "main"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "tracked.txt"), []byte("base\nchanged\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "new file.txt"), []byte("new\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := g.SwitchBranch("feature", false, "leave"); err != nil {
		t.Fatal(err)
	}
	if _, err := g.SwitchBranch("main", false, ""); err != nil {
		t.Fatal(err)
	}
	stashes, err := g.Stashes()
	if err != nil || len(stashes) != 1 {
		t.Fatalf("expected one managed stash: %+v, %v", stashes, err)
	}
	a := &App{repo: dir, logger: log.New(io.Discard, "", 0)}
	filesOut, err := a.perform(g, actionRequest{Name: "branch-stash-files", Ref: stashes[0].Ref})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(filesOut, "tracked.txt") || !strings.Contains(filesOut, "new file.txt") {
		t.Fatalf("stash file list missing entries: %q", filesOut)
	}
	trackedDiff, err := a.perform(g, actionRequest{Name: "branch-stash-file-preview", Ref: stashes[0].Ref, Path: "tracked.txt"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(trackedDiff, "+changed") {
		t.Fatalf("tracked stash preview missing change: %q", trackedDiff)
	}
	untrackedDiff, err := a.perform(g, actionRequest{Name: "branch-stash-file-preview", Ref: stashes[0].Ref, Path: "new file.txt"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(untrackedDiff, "new file mode") || !strings.Contains(untrackedDiff, "+new") {
		t.Fatalf("untracked stash preview missing file: %q", untrackedDiff)
	}
}

func TestManualStashCanBePreviewedAndRestoredWithIndexState(t *testing.T) {
	dir := t.TempDir()
	g := gitx.Runner{Dir: dir}
	for _, args := range [][]string{
		{"init", "-b", "main"},
		{"config", "user.name", "Test"},
		{"config", "user.email", "test@example.com"},
	} {
		if _, err := g.Run(args...); err != nil {
			t.Fatal(err)
		}
	}
	tracked := filepath.Join(dir, "tracked.txt")
	if err := os.WriteFile(tracked, []byte("base\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("add", "tracked.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("commit", "-m", "base"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(tracked, []byte("base\nstaged\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("add", "tracked.txt"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(tracked, []byte("base\nstaged\nworking\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "new file.txt"), []byte("untracked\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("stash", "push", "--include-untracked", "-m", "manual review test"); err != nil {
		t.Fatal(err)
	}
	stashes, err := g.Stashes()
	if err != nil || len(stashes) != 1 || stashes[0].Auto {
		t.Fatalf("expected one manual stash: %+v, %v", stashes, err)
	}
	a := &App{repo: dir, logger: log.New(io.Discard, "", 0)}
	filesOut, err := a.perform(g, actionRequest{Name: "stash-files", Ref: stashes[0].Ref})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(filesOut, "tracked.txt") || !strings.Contains(filesOut, "new file.txt") {
		t.Fatalf("manual stash file list missing entries: %q", filesOut)
	}
	preview, err := a.perform(g, actionRequest{Name: "stash-file-preview", Ref: stashes[0].Ref, Path: "tracked.txt"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(preview, "+staged") || !strings.Contains(preview, "+working") {
		t.Fatalf("manual stash preview missing changes: %q", preview)
	}
	if _, err := a.perform(g, actionRequest{Name: "stash-restore", Ref: stashes[0].Ref}); err != nil {
		t.Fatal(err)
	}
	status, err := g.Run("status", "--porcelain=v1", "--untracked-files=all")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(status, "MM tracked.txt") || !strings.Contains(status, "?? \"new file.txt\"") {
		t.Fatalf("manual stash restore did not preserve staged, working, and untracked state: %q", status)
	}
	stashes, err = g.Stashes()
	if err != nil || len(stashes) != 0 {
		t.Fatalf("restored manual stash should be popped: %+v, %v", stashes, err)
	}
}

func TestStashMergeRejectsOIDThatDoesNotMatchSelectedStash(t *testing.T) {
	dir := t.TempDir()
	g := gitx.Runner{Dir: dir}
	for _, args := range [][]string{
		{"init", "-b", "main"},
		{"config", "user.name", "Test"},
		{"config", "user.email", "test@example.com"},
	} {
		if _, err := g.Run(args...); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "file.txt"), []byte("base\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("add", "file.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("commit", "-m", "base"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "file.txt"), []byte("stash\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Run("stash", "push", "-m", "selected stash"); err != nil {
		t.Fatal(err)
	}
	stashes, err := g.Stashes()
	if err != nil || len(stashes) != 1 {
		t.Fatalf("expected one stash: %+v, %v", stashes, err)
	}
	a := &App{repo: dir, logger: log.New(io.Discard, "", 0)}
	_, err = a.perform(g, actionRequest{
		Name:    "stash-merge",
		Ref:     stashes[0].Ref,
		Options: map[string]string{"stashOID": strings.Repeat("0", 40), "repository": dir},
	})
	if err == nil || !strings.Contains(err.Error(), "stash list changed") {
		t.Fatalf("mismatched stash OID was accepted: %v", err)
	}
}
