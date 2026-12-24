package gitx

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

type StashLocalOverlap struct {
	Paths []string
}

func (e *StashLocalOverlap) Error() string {
	return "The stash and the working tree change some of the same files."
}

// RestoreStash preserves Git's index-aware restore when the paths do not overlap.
func (r Runner) RestoreStash(ref string, stageRestored ...bool) (string, error) {
	state, err := r.WorkingTreeState()
	if err != nil {
		return "", err
	}
	stage := len(stageRestored) > 0 && stageRestored[0]
	var paths []string
	if state.HasChanges || stage {
		paths, err = r.stashMergePaths(ref)
		if err != nil {
			return "", err
		}
		local := make(map[string]bool)
		for _, file := range state.Files {
			local[file.Path] = true
			if file.OldPath != "" {
				local[file.OldPath] = true
			}
		}
		var overlaps []string
		for _, path := range paths {
			if local[path] {
				overlaps = append(overlaps, path)
			}
		}
		if len(overlaps) != 0 {
			return "", &StashLocalOverlap{Paths: overlaps}
		}
	}
	if stage {
		return r.restoreAndStageStash(ref, paths)
	}
	return r.Run("stash", "pop", "--index", ref)
}

func (r Runner) restoreAndStageStash(ref string, paths []string) (string, error) {
	oid, err := r.Run("rev-parse", "--verify", ref)
	if err != nil {
		return "", err
	}
	out, err := r.Run("stash", "apply", "--index", strings.TrimSpace(oid))
	if err != nil {
		return "", err
	}
	if len(paths) > 0 {
		args := append([]string{"--literal-pathspecs", "add", "--all", "--"}, paths...)
		if _, err := r.Run(args...); err != nil {
			return "", fmt.Errorf("changes were restored but staging failed; the stash was kept: %w", err)
		}
	}
	current, err := r.Run("rev-parse", "--verify", ref)
	if err != nil || current != oid {
		return "", errors.New("changes were restored and staged, but the stash list changed before cleanup")
	}
	if _, err := r.Run("stash", "drop", ref); err != nil {
		return "", fmt.Errorf("changes were restored and staged, but removing the stash failed: %w", err)
	}
	return out, nil
}

func (r Runner) stashMergePaths(ref string) ([]string, error) {
	names, err := r.Run("stash", "show", "--name-only", "-z", "--include-untracked", "--no-renames", ref)
	if err != nil || names == "" {
		return nil, err
	}
	if len(names) >= maxOutput {
		return nil, errors.New("the stash file list is too large to merge in GitDesk")
	}
	return strings.Split(strings.TrimSuffix(names, "\x00"), "\x00"), nil
}

type StashMergeConflict struct {
	Paths []string
}

func (e *StashMergeConflict) Error() string {
	return "Git found conflicts. Your working edits and the stash are unchanged."
}

// MergeStash applies a confirmed stash to the working tree using a temporary
// index and object directory. It leaves both the real index and stash intact.
func (r Runner) MergeStash(oid string) (string, error) {
	state, err := r.WorkingTreeState()
	if err != nil {
		return "", err
	}
	if state.Operation != "" || state.ConflictCount != 0 {
		return "", errors.New("finish the current Git operation or resolve conflicts before merging a stash")
	}

	paths, err := r.stashMergePaths(oid)
	if err != nil {
		return "", err
	}
	patch, err := r.Run("stash", "show", "--patch", "--binary", "--include-untracked",
		"--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", oid)
	if err != nil {
		return "", err
	}
	if len(patch) >= maxOutput {
		return "", errors.New("the stash diff is too large to merge in GitDesk")
	}
	if patch == "" {
		return "The stash has no changes to merge.", nil
	}
	objects, err := r.Run("rev-parse", "--path-format=absolute", "--git-path", "objects")
	if err != nil {
		return "", err
	}
	dir, err := os.MkdirTemp("", "gitdesk-stash-merge-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(dir)
	objectDir := filepath.Join(dir, "objects")
	info := filepath.Join(objectDir, "info")
	if err := os.MkdirAll(info, 0o700); err != nil {
		return "", err
	}
	if err := os.WriteFile(filepath.Join(info, "alternates"), []byte(objects), 0o600); err != nil {
		return "", err
	}
	scratch := r
	scratch.environment = append([]string(nil), r.environment...)
	scratch.environment = append(scratch.environment, "GIT_INDEX_FILE="+filepath.Join(dir, "index"), "GIT_OBJECT_DIRECTORY="+objectDir)
	if _, err := scratch.Run("read-tree", "HEAD"); err != nil {
		return "", err
	}
	literalPaths := make([]string, 0, len(paths))
	for _, path := range paths {
		if err := ValidatePath(path); err != nil {
			return "", err
		}
		literalPaths = append(literalPaths, ":(top,literal)"+path)
	}
	tracked, err := scratch.Run(append([]string{"ls-files", "-z", "--"}, literalPaths...)...)
	if err != nil {
		return "", err
	}
	known := make(map[string]bool)
	for _, path := range strings.Split(tracked, "\x00") {
		known[path] = true
	}
	args := []string{"add", "--all", "--"}
	for i, path := range paths {
		if _, err := os.Lstat(filepath.Join(r.Dir, path)); err == nil || known[path] {
			args = append(args, literalPaths[i])
		} else if !os.IsNotExist(err) {
			return "", err
		}
	}
	if len(args) > 3 {
		if _, err := scratch.Run(args...); err != nil {
			return "", err
		}
	}
	before, err := scratch.Run("write-tree")
	if err != nil {
		return "", err
	}
	if _, err := scratch.RunInput([]byte(patch), "apply", "--cached", "--3way", "--whitespace=nowarn"); err != nil {
		conflicts, conflictErr := scratch.Run("diff", "--name-only", "--diff-filter=U", "-z")
		if conflictErr == nil && conflicts != "" {
			return "", &StashMergeConflict{Paths: strings.Split(strings.TrimSuffix(conflicts, "\x00"), "\x00")}
		}
		return "", fmt.Errorf("Git could not merge the stash. Your working edits and stash are unchanged: %w", err)
	}
	after, err := scratch.Run("write-tree")
	if err != nil {
		return "", err
	}
	merged, err := scratch.Run("diff", "--binary", "--no-color", "--no-ext-diff", "--no-textconv",
		"--src-prefix=a/", "--dst-prefix=b/", strings.TrimSpace(before), strings.TrimSpace(after))
	if err != nil {
		return "", err
	}

	if len(merged) >= maxOutput {
		return "", errors.New("the merged diff is too large to apply in GitDesk")
	}

	current, err := r.Fingerprint()
	if err != nil {
		return "", err
	}
	if current != state.Fingerprint {
		return "", errors.New("the repository changed during the merge. Review your edits and try again")
	}
	if merged == "" {
		return "The changes are already present. The stash was kept.", nil
	}
	if _, err := r.RunInput([]byte(merged), "apply", "--whitespace=nowarn"); err != nil {
		return "", err
	}
	return "Merged into the working tree. The stash was kept.", nil
}
