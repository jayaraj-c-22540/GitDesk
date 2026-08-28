package gitx

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const indexLockMinimumAge = 5 * time.Second

// ProcessInfo describes a local process that may still be using a repository.
type ProcessInfo struct {
	PID              int    `json:"pid"`
	Command          string `json:"command"`
	WorkingDirectory string `json:"workingDirectory,omitempty"`
	HoldsLock        bool   `json:"holdsLock"`
}

// IndexLockInfo contains the diagnostics GitDesk uses before offering to remove
// a stale Git index lock. The lock is never removed unless process inspection is
// available, no matching process is active, and the lock has remained unchanged
// long enough to avoid racing a newly started Git command.
type IndexLockInfo struct {
	Exists                     bool          `json:"exists"`
	Path                       string        `json:"path"`
	AgeSeconds                 int64         `json:"ageSeconds"`
	Modified                   string        `json:"modified,omitempty"`
	Size                       int64         `json:"size"`
	Regular                    bool          `json:"regular"`
	ProcessInspectionAvailable bool          `json:"processInspectionAvailable"`
	Processes                  []ProcessInfo `json:"processes"`
	SafeToRemove               bool          `json:"safeToRemove"`
	MinimumAgeSeconds          int64         `json:"minimumAgeSeconds"`
	Reason                     string        `json:"reason,omitempty"`
}

// IndexLockError reports that an operation cannot safely continue while
// index.lock exists.
type IndexLockError struct {
	Info IndexLockInfo
}

func (e *IndexLockError) Error() string {
	if e == nil {
		return "Git's index is locked"
	}
	if e.Info.Reason != "" {
		return "Git's index is locked. " + e.Info.Reason
	}
	return "Git's index is locked by another operation"
}

// IsIndexLockError recognizes both GitDesk's typed lock error and Git's native
// index.lock diagnostics.
func IsIndexLockError(err error) bool {
	if err == nil {
		return false
	}
	var lockErr *IndexLockError
	if errors.As(err, &lockErr) {
		return true
	}
	message := strings.ToLower(err.Error())
	if !strings.Contains(message, "index.lock") {
		return false
	}
	return strings.Contains(message, "file exists") ||
		strings.Contains(message, "unable to create") ||
		strings.Contains(message, "could not lock") ||
		strings.Contains(message, "another git process")
}

// IndexLockPath resolves index.lock through Git so linked worktrees and custom
// Git directories are handled correctly.
func (r Runner) IndexLockPath() (string, error) {
	out, err := r.Run("rev-parse", "--git-path", "index.lock")
	if err != nil {
		return "", err
	}
	path := strings.TrimSpace(out)
	if path == "" {
		return "", errors.New("Git did not return an index lock path")
	}
	if !filepath.IsAbs(path) {
		path = filepath.Join(r.Dir, path)
	}
	return filepath.Clean(path), nil
}

// IndexLockStatus inspects the current lock without modifying it.
func (r Runner) IndexLockStatus() (IndexLockInfo, error) {
	path, err := r.IndexLockPath()
	if err != nil {
		return IndexLockInfo{}, err
	}
	status := IndexLockInfo{
		Path:              path,
		Processes:         []ProcessInfo{},
		MinimumAgeSeconds: int64(indexLockMinimumAge / time.Second),
	}
	fileInfo, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		status.Reason = "No Git index lock is present."
		return status, nil
	}
	if err != nil {
		return status, err
	}

	status.Exists = true
	status.Size = fileInfo.Size()
	status.Modified = fileInfo.ModTime().UTC().Format(time.RFC3339)
	status.Regular = fileInfo.Mode().IsRegular()
	age := time.Since(fileInfo.ModTime())
	if age < 0 {
		age = 0
	}
	status.AgeSeconds = int64(age / time.Second)
	status.Processes, status.ProcessInspectionAvailable = inspectRepositoryProcesses(r.Dir, path)

	switch {
	case !status.Regular:
		status.Reason = "The lock path is not a regular file, so GitDesk will not remove it."
	case !status.ProcessInspectionAvailable:
		status.Reason = "GitDesk could not verify whether another process is using the lock."
	case len(status.Processes) > 0:
		status.Reason = "A Git process still appears to be using this repository. Finish or close it before retrying."
	case age < indexLockMinimumAge:
		remaining := indexLockMinimumAge - age
		seconds := int64((remaining + time.Second - 1) / time.Second)
		status.Reason = fmt.Sprintf("The lock is very recent. Wait about %d more second(s), then check again.", seconds)
	default:
		status.SafeToRemove = true
		status.Reason = "No active Git process was found and the lock appears stale."
	}
	return status, nil
}

// WaitForIndexUnlock gives short-lived Git operations time to finish before a
// write is rejected. It does not remove any file.
func (r Runner) WaitForIndexUnlock(timeout time.Duration) error {
	if timeout < 0 {
		timeout = 0
	}
	path, err := r.IndexLockPath()
	if err != nil {
		return err
	}
	deadline := time.Now().Add(timeout)
	for {
		_, err := os.Lstat(path)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			status, statusErr := r.IndexLockStatus()
			if statusErr != nil {
				return statusErr
			}
			return &IndexLockError{Info: status}
		}
		delay := 150 * time.Millisecond
		if remaining < delay {
			delay = remaining
		}
		time.Sleep(delay)
	}
}

// RemoveStaleIndexLock performs two complete safety checks around a short delay,
// verifies that the same file is still present, then atomically quarantines and
// removes it. The second check prevents a stale UI snapshot from deleting a new
// lock created by another Git process.
func (r Runner) RemoveStaleIndexLock() (IndexLockInfo, error) {
	before, err := r.IndexLockStatus()
	if err != nil {
		return before, err
	}
	if !before.Exists {
		return before, nil
	}
	if !before.SafeToRemove {
		return before, &IndexLockError{Info: before}
	}
	beforeFile, err := os.Lstat(before.Path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return r.IndexLockStatus()
		}
		return before, err
	}

	time.Sleep(125 * time.Millisecond)
	current, err := r.IndexLockStatus()
	if err != nil {
		return current, err
	}
	if !current.Exists {
		return current, nil
	}
	if !current.SafeToRemove {
		return current, &IndexLockError{Info: current}
	}
	currentFile, err := os.Lstat(current.Path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return r.IndexLockStatus()
		}
		return current, err
	}
	if !os.SameFile(beforeFile, currentFile) ||
		beforeFile.Size() != currentFile.Size() ||
		!beforeFile.ModTime().Equal(currentFile.ModTime()) {
		current.SafeToRemove = false
		current.Reason = "The lock changed while GitDesk was checking it. Check again before removing it."
		return current, &IndexLockError{Info: current}
	}

	quarantine := fmt.Sprintf("%s.gitdesk-stale-%d-%d", current.Path, os.Getpid(), time.Now().UnixNano())
	if err := os.Rename(current.Path, quarantine); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return r.IndexLockStatus()
		}
		return current, fmt.Errorf("quarantine stale Git index lock: %w", err)
	}
	if err := os.Remove(quarantine); err != nil {
		_ = os.Rename(quarantine, current.Path)
		return current, fmt.Errorf("remove stale Git index lock: %w", err)
	}

	after, err := r.IndexLockStatus()
	if err != nil {
		return after, err
	}
	after.Reason = "The stale Git index lock was removed."
	return after, nil
}
