package gitx

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestReviewDiffRetainsStagedAndWorkingChanges(t *testing.T) {
	r := newTestRepository(t)
	name := "directory with spaces/file.txt"
	writeTestFile(t, r, name, "base\n")
	commitAll(t, r, "baseline")
	writeTestFile(t, r, name, "base\nFIRST\n")
	if _, err := r.Run("add", "--", name); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, r, name, "base\nFIRST\nSECOND\n")
	review, err := r.ReviewDiff(name, false)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(review.Diff, "+FIRST") || !strings.Contains(review.Diff, "+SECOND") {
		t.Fatalf("complete review lost changes: %s", review.Diff)
	}
	if !strings.Contains(review.StagedDiff, "+FIRST") || strings.Contains(review.StagedDiff, "+SECOND") {
		t.Fatalf("incorrect staged source: %s", review.StagedDiff)
	}
	if !strings.Contains(review.WorkingDiff, "+SECOND") || strings.Contains(review.WorkingDiff, "+FIRST") {
		t.Fatalf("incorrect working source: %s", review.WorkingDiff)
	}
	fingerprint, err := r.Fingerprint()
	if err != nil || fingerprint == "" || review.Fingerprint != fingerprint {
		t.Fatalf("review fingerprint is inconsistent: %v", err)
	}
	// A staged edit undone in the working file must remain reviewable.
	writeTestFile(t, r, name, "base\n")
	review, err = r.ReviewDiff(name, false)
	if err != nil || review.Diff != "" || !strings.Contains(review.StagedDiff, "+FIRST") || !strings.Contains(review.WorkingDiff, "-FIRST") {
		t.Fatalf("cancelled staged changes were hidden: %+v, %v", review, err)
	}
}

func TestReviewDiffBeforeFirstCommit(t *testing.T) {
	for _, staged := range []bool{false, true} {
		t.Run(map[bool]string{false: "untracked", true: "staged"}[staged], func(t *testing.T) {
			r := newTestRepository(t)
			name := "new file.txt"
			writeTestFile(t, r, name, "FIRST\nSECOND\n")
			if staged {
				if _, err := r.Run("add", "--", name); err != nil {
					t.Fatal(err)
				}
			}
			review, err := r.ReviewDiff(name, false)
			if err != nil || !strings.Contains(review.Diff, "+FIRST") || !strings.Contains(review.Diff, "+SECOND") {
				t.Fatalf("unborn-branch review failed: %+v, %v", review, err)
			}
			if staged {
				if err := os.Remove(filepath.Join(r.Dir, name)); err != nil {
					t.Fatal(err)
				}
				review, err = r.ReviewDiff(name, false)
				if err != nil || review.Diff != "" || review.StagedDiff == "" || review.WorkingDiff == "" {
					t.Fatalf("staged addition deleted from working tree was lost: %+v, %v", review, err)
				}
			}
		})
	}
}

func TestReviewDiffRejectsUnsafePath(t *testing.T) {
	r := newTestRepository(t)
	if _, err := r.ReviewDiff("../outside", false); err == nil {
		t.Fatal("unsafe review path was accepted")
	}
}
