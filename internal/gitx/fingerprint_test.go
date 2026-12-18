package gitx

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestFingerprintDetectsRepeatedDirtyFileEdits(t *testing.T) {
	repo := t.TempDir()
	r := Runner{Dir: repo}
	for _, args := range [][]string{
		{"init", "-b", "main"},
		{"config", "user.name", "QA"},
		{"config", "user.email", "qa@example.invalid"},
	} {
		if _, err := r.Run(args...); err != nil {
			t.Fatal(err)
		}
	}
	file := filepath.Join(repo, "file with spaces.txt")
	write := func(text string, modified time.Time) {
		t.Helper()
		if err := os.WriteFile(file, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(file, modified, modified); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Now().Add(-time.Hour)
	write("base\n", now)
	if _, err := r.Run("add", "."); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Run("commit", "-m", "baseline"); err != nil {
		t.Fatal(err)
	}
	for _, staged := range []bool{false, true} {
		if staged {
			write("index edit\n", now)
			if _, err := r.Run("add", "."); err != nil {
				t.Fatal(err)
			}
		}
		write("first edit\n", now.Add(time.Second))
		before, err := r.WorkingTreeState()
		if err != nil {
			t.Fatal(err)
		}
		unchanged, err := r.Fingerprint()
		if err != nil || unchanged != before.Fingerprint {
			t.Fatalf("stable state has inconsistent fingerprint: %v", err)
		}
		write("other edit\n", now.Add(2*time.Second))
		after, err := r.WorkingTreeState()
		if err != nil {
			t.Fatal(err)
		}
		if before.Files[0].Index != after.Files[0].Index || before.Files[0].Worktree != after.Files[0].Worktree {
			t.Fatal("fixture changed porcelain state instead of only file contents")
		}
		if before.Fingerprint == after.Fingerprint {
			t.Fatal("same-size edit of an already-dirty file was not detected")
		}
	}
}
