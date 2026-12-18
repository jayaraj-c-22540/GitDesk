package app

import (
	"encoding/json"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gitdesk/internal/gitx"
	"gitdesk/internal/store"
)

func enhancementRepo(t *testing.T) (gitx.Runner, func(...string) string, func(string, string)) {
	t.Helper()
	dir := t.TempDir()
	g := gitx.Runner{Dir: dir}
	run := func(args ...string) string {
		t.Helper()
		out, err := g.Run(args...)
		if err != nil {
			t.Fatalf("git %v: %v", args, err)
		}
		return strings.TrimSpace(out)
	}
	write := func(path, contents string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, path), []byte(contents), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	run("init", "-b", "main")
	run("config", "user.name", "Test")
	run("config", "user.email", "test@example.com")
	write("base.txt", "base\n")
	run("add", ".")
	run("commit", "-m", "Base")
	return g, run, write
}

func TestReviewResumesAfterStoreReopenAndIgnoresChangedFileVersion(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	g, run, write := enhancementRepo(t)
	run("switch", "-c", "feature")
	write("one.txt", "one\n")
	write("two.txt", "two\n")
	run("add", ".")
	run("commit", "-m", "Review")
	config, err := store.Open()
	if err != nil {
		t.Fatal(err)
	}
	compare := func(config *store.Store) (gitx.Comparison, store.Review) {
		t.Helper()
		a := &App{repo: g.Dir, store: config}
		w := httptest.NewRecorder()
		a.getCompare(w, httptest.NewRequest("GET", "/api/compare?base=main&head=feature", nil))
		var result struct {
			Data struct {
				gitx.Comparison
				Review store.Review
			}
		}
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil || w.Code != 200 {
			t.Fatalf("comparison failed: %s (%v)", w.Body.String(), err)
		}
		return result.Data.Comparison, result.Data.Review
	}
	comparison, _ := compare(config)
	if len(comparison.Files) != 2 {
		t.Fatalf("unexpected files: %+v", comparison.Files)
	}
	if err := config.UpdateReview(g.Dir, "main", "feature", func(review *store.Review) {
		review.Selected = "two.txt"
		for _, file := range comparison.Files {
			review.Viewed[file.Path] = file.Version
		}
	}); err != nil {
		t.Fatal(err)
	}
	reopened, err := store.Open()
	if err != nil {
		t.Fatal(err)
	}
	_, saved := compare(reopened)
	if saved.Selected != "two.txt" || len(saved.Viewed) != 2 {
		t.Fatalf("review not restored: %+v", saved)
	}
	write("one.txt", "edited\n")
	run("commit", "-am", "Edit")
	_, saved = compare(reopened)
	if saved.Selected != "two.txt" || len(saved.Viewed) != 1 || saved.Viewed["two.txt"] == "" {
		t.Fatalf("unchanged file should remain viewed: %+v", saved)
	}
	write("one.txt", "one\n")
	run("commit", "-am", "Restore the original diff")
	_, saved = compare(reopened)
	if len(saved.Viewed) != 1 || saved.Viewed["one.txt"] != "" {
		t.Fatalf("an invalidated marker must not return when a file changes back: %+v", saved)
	}
}

func TestResolveDivergenceUsesReviewedDestinationAndExactLease(t *testing.T) {
	g, run, write := enhancementRepo(t)
	remote := filepath.Join(t.TempDir(), "remote.git")
	run("init", "--bare", remote)
	run("remote", "add", "origin", remote)
	run("push", "-u", "origin", "main:release/target")
	base := run("rev-parse", "HEAD")

	write("remote.txt", "published\n")
	run("add", ".")
	run("commit", "-m", "Remote change")
	remoteCommit := run("rev-parse", "HEAD")
	run("push", "origin", "HEAD:release/target")
	run("reset", "--hard", base)
	write("local.txt", "local\n")
	run("add", ".")
	run("commit", "-m", "Local change")
	local := run("rev-parse", "HEAD")

	preview, err := g.Divergence()
	if err != nil || preview.Ahead != 1 || preview.Behind != 1 ||
		preview.Destination != "refs/heads/release/target" || preview.RemoteOID != remoteCommit {
		t.Fatalf("unexpected divergence: %+v, %v", preview, err)
	}
	req := actionRequest{Name: "resolve-divergence", Remote: preview.Remote, Target: preview.Destination,
		Options: map[string]string{"repository": g.Dir, "branch": preview.Branch,
			"localOid": preview.LocalOID, "remoteOid": preview.RemoteOID}}
	for _, mode := range []string{"merge", "rebase"} {
		req.Mode = mode
		if _, err := resolveDivergence(g, req); err != nil {
			t.Fatal(err)
		}
		run("merge-base", "--is-ancestor", remoteCommit, "HEAD")
		if _, err := os.Stat(filepath.Join(g.Dir, "local.txt")); err != nil {
			t.Fatal(err)
		}
		if _, err := resolveDivergence(g, req); !errors.Is(err, errDivergenceChanged) {
			t.Fatalf("resolution accepted stale local head: %v", err)
		}
		run("reset", "--hard", local)
	}

	req.Mode = "force"
	run("switch", "-c", "peer", remoteCommit)
	run("commit", "--allow-empty", "-m", "New remote work")
	peer := run("rev-parse", "HEAD")
	// Push via a direct URL so the existing origin tracking ref remains stale.
	run("push", remote, "HEAD:release/target")
	run("switch", "main")
	if _, err := resolveDivergence(g, req); err == nil {
		t.Fatal("force push replaced remote work published since the review")
	}
	if got := run("ls-remote", "origin", preview.Destination); !strings.HasPrefix(got, peer+"\t") {
		t.Fatalf("unexpected remote head: %s", got)
	}
	run("fetch", "origin")
	if _, err := resolveDivergence(g, req); !errors.Is(err, errDivergenceChanged) {
		t.Fatalf("resolution accepted a changed tracking ref: %v", err)
	}
	req.Options["remoteOid"] = peer
	if _, err := resolveDivergence(g, req); err != nil {
		t.Fatal(err)
	}
	if got := run("ls-remote", "origin", preview.Destination); !strings.HasPrefix(got, local+"\t") {
		t.Fatalf("wrong branch updated: %s", got)
	}
}

func TestRemoteProgressReportsGitTransferPhases(t *testing.T) {
	g, _, _ := enhancementRepo(t)
	target := filepath.Join(t.TempDir(), "clone")
	var updates []string
	runner := gitx.Runner{Dir: filepath.Dir(target), Progress: func(message string) { updates = append(updates, message) }}
	if _, err := runner.Run("clone", "file://"+g.Dir, target); err != nil {
		t.Fatal(err)
	}
	if len(updates) < 2 || !strings.Contains(updates[0], "Connecting") {
		t.Fatalf("expected initial and Git-reported transfer phases, got %q", updates)
	}
	if _, err := os.Stat(filepath.Join(target, "base.txt")); err != nil {
		t.Fatal(err)
	}
}

func TestOversizedJSONDiffReturnsNoticeWithoutPartialPatch(t *testing.T) {
	g, run, write := enhancementRepo(t)
	const path = "payload.json"
	write(path, "{\"payload\":\""+strings.Repeat("x", 50<<20)+"\"}\n")
	a := &App{repo: g.Dir}
	for _, staged := range []bool{false, true} {
		if staged {
			run("add", "--", path)
		}
		url := "/api/diff?path=" + path + "&review=true"
		w := httptest.NewRecorder()
		a.getDiff(w, httptest.NewRequest("GET", url, nil))
		var result struct {
			Data struct {
				Diff   string
				Notice string
			}
		}
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		if w.Code != 200 || result.Data.Notice == "" || result.Data.Diff != "" {
			t.Fatalf("oversized diff returned a %d-byte response without a usable notice", w.Body.Len())
		}
	}
	run("commit", "-m", "Add large payload")
	if _, err := g.Diff(path, "HEAD", false, false); !errors.Is(err, gitx.ErrDiffPreviewLimit) {
		t.Fatalf("commit preview was not bounded: %v", err)
	}
	write("base.txt", "base\nsmall change\n")
	if patch, err := g.Diff("base.txt", "", false, false); err != nil || !strings.Contains(patch, "+small change") {
		t.Fatalf("regular diff did not load afterward: %q (%v)", patch, err)
	}
}
