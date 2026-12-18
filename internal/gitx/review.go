package gitx

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

type WorkingDiffReview struct {
	Diff        string `json:"diff"`
	StagedDiff  string `json:"stagedDiff"`
	WorkingDiff string `json:"workingDiff"`
	Fingerprint string `json:"fingerprint"`
	Whitespace  bool   `json:"whitespace"`
}

func (r Runner) diffFromEmpty(path string, whitespace bool, contextLines ...int) (string, error) {
	if _, err := os.Lstat(filepath.Join(r.Dir, path)); err != nil {
		return "", err
	}
	args := withDiffContext([]string{"diff", "--no-index", "--no-ext-diff", "--no-color"}, contextLines...)
	if whitespace {
		args = append(args, "--ignore-all-space")
	}
	args = append(args, "--", "/dev/null", path)
	out, err := r.runDiff(args...)
	var gitErr *Error
	if errors.As(err, &gitErr) && gitErr.Code == 1 {
		return out, nil
	}
	return out, err
}

// ReviewDiff keeps the working-file review separate from the two patches used
// to change the index. A checkbox must never apply a HEAD-based patch to an
// already-partially-staged index.
func (r Runner) ReviewDiff(path string, whitespace bool, contextLines ...int) (WorkingDiffReview, error) {
	var result WorkingDiffReview
	if err := ValidatePath(path); err != nil {
		return result, err
	}
	before, err := r.WorkingTreeState()
	if err != nil {
		return result, err
	}
	fromEmpty := before.Head == "" || before.Head == "(initial)"
	missingWorking := false
	for _, file := range before.Files {
		if file.Path == path && file.Kind == "untracked" {
			fromEmpty = true
		}
		if file.Path == path && file.Worktree == "D" {
			missingWorking = true
		}
	}
	var fullErr, stagedErr, workingErr error
	var wg sync.WaitGroup
	wg.Add(3)
	go func() {
		defer wg.Done()
		if fromEmpty {
			if missingWorking {
				return
			}
			result.Diff, fullErr = r.diffFromEmpty(path, whitespace, contextLines...)
			return
		}
		args := withDiffContext([]string{"diff", "--no-ext-diff", "--no-color", "--find-renames", "--find-copies", "--submodule=diff"}, contextLines...)
		if whitespace {
			args = append(args, "--ignore-all-space")
		}
		args = append(args, before.Head, "--", path)
		result.Diff, fullErr = r.runDiff(args...)
	}()
	go func() {
		defer wg.Done()
		result.StagedDiff, stagedErr = r.Diff(path, "", true, whitespace, contextLines...)
	}()
	go func() {
		defer wg.Done()
		result.WorkingDiff, workingErr = r.Diff(path, "", false, whitespace, contextLines...)
	}()
	wg.Wait()
	for _, err := range []error{fullErr, stagedErr, workingErr} {
		if err != nil {
			return result, err
		}
	}
	after, err := r.Fingerprint()
	if err != nil {
		return result, err
	}
	if before.Fingerprint != after {
		return result, errors.New("repository changed while the diff was loading; refresh and try again")
	}
	result.Fingerprint = after
	result.Whitespace = whitespace
	return result, nil
}

func (r Runner) StashDiff(ref, path string, contextLines ...int) (string, error) {
	if err := ValidateRef(ref); err != nil {
		return "", err
	}
	if err := ValidatePath(path); err != nil {
		return "", err
	}
	args := withDiffContext([]string{"diff", "--no-ext-diff", "--no-color", "--find-renames", "--find-copies", "--submodule=diff"}, contextLines...)
	out, err := r.runDiff(append(args, ref+"^1", ref, "--", path)...)
	if err != nil || strings.TrimSpace(out) != "" {
		return out, err
	}
	if _, err := r.ResolveCommit(ref + "^3"); err != nil {
		return "", nil
	}
	empty, err := r.RunInput([]byte{}, "hash-object", "-t", "tree", "--stdin")
	if err != nil {
		return "", err
	}
	return r.runDiff(append(args, strings.TrimSpace(empty), ref+"^3", "--", path)...)
}
