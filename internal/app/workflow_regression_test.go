package app

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"gitdesk/internal/gitx"
)

func TestReorderCommitsUsesOriginalRangeBase(t *testing.T) {
	dir := t.TempDir()
	g := gitx.Runner{Dir: dir}
	run := func(args ...string) string {
		t.Helper()
		out, err := g.Run(args...)
		if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(out)
	}
	run("init", "-b", "main")
	run("config", "user.name", "QA")
	run("config", "user.email", "qa@example.invalid")
	var refs []string
	for _, name := range []string{"base", "one", "two"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(name), 0o644); err != nil {
			t.Fatal(err)
		}
		run("add", ".")
		run("commit", "-m", name)
		refs = append(refs, run("rev-parse", "HEAD"))
	}
	original := refs[2]
	tree := run("rev-parse", "HEAD^{tree}")
	a := &App{}
	for _, invalid := range [][]string{{refs[2], refs[2]}, {refs[0], refs[1]}} {
		if _, err := a.perform(g, actionRequest{Name: "reorder-commits", Refs: invalid}); err == nil {
			t.Fatal("invalid replay range was accepted")
		}
		if run("rev-parse", "HEAD") != original || run("branch", "--list", "gitdesk-backup-*") != "" {
			t.Fatal("invalid replay range mutated history")
		}
	}
	if _, err := a.perform(g, actionRequest{Name: "reorder-commits", Refs: []string{refs[2], refs[1]}}); err != nil {
		t.Fatal(err)
	}
	if got := run("log", "-3", "--format=%s"); got != "one\ntwo\nbase" {
		t.Fatalf("wrong replay order: %s", got)
	}
	if run("rev-parse", "HEAD^{tree}") != tree || run("status", "--porcelain") != "" {
		t.Fatal("reordering changed file contents or left an active operation")
	}
	backup := run("branch", "--list", "--format=%(objectname)", "gitdesk-backup-*")
	if backup != original {
		t.Fatalf("recovery branch does not retain original HEAD: %s", backup)
	}
	// A second rewrite in the same second must not collide with its backup.
	if _, err := a.perform(g, actionRequest{Name: "squash-last", Mode: "2", Message: "squashed"}); err != nil {
		t.Fatal(err)
	}
}

func TestTrashRespectsXDGDataHome(t *testing.T) {
	root := t.TempDir()
	dataHome := filepath.Join(root, "data home")
	t.Setenv("XDG_DATA_HOME", dataHome)
	file := filepath.Join(root, "discard me.txt")
	if err := os.WriteFile(file, []byte("recoverable"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := moveToTrash(root, "discard me.txt"); err != nil {
		t.Fatal(err)
	}
	contents, err := os.ReadFile(filepath.Join(dataHome, "Trash", "files", "discard me.txt"))
	if err != nil || string(contents) != "recoverable" {
		t.Fatalf("missing recoverable file: %q, %v", contents, err)
	}
	info, err := os.ReadFile(filepath.Join(dataHome, "Trash", "info", "discard me.txt.trashinfo"))
	if err != nil || !strings.Contains(string(info), "DeletionDate=") {
		t.Fatalf("missing Trash metadata: %q, %v", info, err)
	}
}

func TestRenamedFileUnstageAndDiscardIncludeOriginalPath(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("XDG_DATA_HOME", t.TempDir())
	g := gitx.Runner{Dir: dir}
	run := func(args ...string) string {
		t.Helper()
		out, err := g.Run(args...)
		if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(out)
	}
	run("init", "-b", "main")
	run("config", "user.name", "QA")
	run("config", "user.email", "qa@example.invalid")
	oldPath, newPath := "old file.txt", "renamed file.txt"
	if err := os.WriteFile(filepath.Join(dir, oldPath), []byte("base\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run("add", ".")
	run("commit", "-m", "baseline")
	run("mv", oldPath, newPath)
	a := &App{}
	if _, err := a.perform(g, actionRequest{Name: "unstage", Paths: []string{newPath}}); err != nil {
		t.Fatal(err)
	}
	if run("diff", "--cached") != "" {
		t.Fatal("unstaging a rename left the original path staged for deletion")
	}
	run("add", "--all")
	if _, err := a.perform(g, actionRequest{Name: "discard", Paths: []string{newPath}}); err != nil {
		t.Fatal(err)
	}
	if run("status", "--porcelain") != "" {
		t.Fatal("discarding a rename did not restore the original path")
	}
}

func TestRerunFailedChecksUsesWorkflowRuns(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("Node is required for the GitHub CLI contract fixture")
	}
	root := t.TempDir()
	fixture, err := filepath.Abs("../../tests/fixture-gh.js")
	if err != nil {
		t.Fatal(err)
	}
	contents, err := os.ReadFile(fixture)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "gh"), contents, 0o755); err != nil {
		t.Fatal(err)
	}
	logFile := filepath.Join(root, "calls.jsonl")
	t.Setenv("PATH", root+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("QA_GH_LOG", logFile)
	if _, err := (&App{}).performGitHub(gitx.Runner{Dir: root}, actionRequest{Name: "gh-pr-rerun-checks", Ref: "42"}); err != nil {
		t.Fatal(err)
	}
	calls, err := os.ReadFile(logFile)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(string(calls), `["run","rerun","123","--failed","--repo","github.com/qa/demo"]`) != 1 {
		t.Fatalf("failed jobs were not deduplicated by workflow run: %s", calls)
	}
	if strings.Contains(string(calls), "--rerun-failed") {
		t.Fatal("unsupported gh pr checks flag was used")
	}
}
