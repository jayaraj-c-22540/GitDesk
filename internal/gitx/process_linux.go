//go:build linux

package gitx

import (
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

func inspectRepositoryProcesses(repository, lockPath string) ([]ProcessInfo, bool) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, false
	}
	repository = resolveExistingPath(repository)
	lockPath = filepath.Clean(lockPath)
	uid := os.Getuid()
	processes := make([]ProcessInfo, 0, 4)

	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || pid <= 0 || pid == os.Getpid() {
			continue
		}
		procRoot := filepath.Join("/proc", entry.Name())
		if !processOwnedBy(procRoot, uid) {
			continue
		}
		argv := readProcessArgs(procRoot)
		cwd, _ := os.Readlink(filepath.Join(procRoot, "cwd"))
		cwd = resolveExistingPath(cwd)
		holdsLock := processHoldsPath(procRoot, lockPath)
		gitInRepository := isGitCommand(argv) && pathInside(repository, cwd)
		if !holdsLock && !gitInRepository {
			continue
		}
		command := strings.Join(argv, " ")
		if command == "" {
			command = "process " + entry.Name()
		}
		if len(command) > 240 {
			command = command[:237] + "..."
		}
		processes = append(processes, ProcessInfo{
			PID:              pid,
			Command:          command,
			WorkingDirectory: cwd,
			HoldsLock:        holdsLock,
		})
		if len(processes) >= 16 {
			break
		}
	}
	sort.Slice(processes, func(i, j int) bool { return processes[i].PID < processes[j].PID })
	return processes, true
}

func processOwnedBy(procRoot string, uid int) bool {
	contents, err := os.ReadFile(filepath.Join(procRoot, "status"))
	if err != nil {
		return false
	}
	for _, line := range strings.Split(string(contents), "\n") {
		if !strings.HasPrefix(line, "Uid:") {
			continue
		}
		fields := strings.Fields(strings.TrimPrefix(line, "Uid:"))
		if len(fields) == 0 {
			return false
		}
		value, err := strconv.Atoi(fields[0])
		return err == nil && value == uid
	}
	return false
}

func readProcessArgs(procRoot string) []string {
	contents, err := os.ReadFile(filepath.Join(procRoot, "cmdline"))
	if err != nil || len(contents) == 0 {
		return nil
	}
	parts := strings.Split(strings.TrimRight(string(contents), "\x00"), "\x00")
	result := make([]string, 0, len(parts))
	for _, part := range parts {
		if part != "" {
			result = append(result, part)
		}
	}
	return result
}

func isGitCommand(argv []string) bool {
	if len(argv) == 0 {
		return false
	}
	name := strings.ToLower(filepath.Base(argv[0]))
	return name == "git" || name == "git.exe" || strings.HasPrefix(name, "git-")
}

func processHoldsPath(procRoot, target string) bool {
	fds, err := os.ReadDir(filepath.Join(procRoot, "fd"))
	if err != nil {
		return false
	}
	for _, fd := range fds {
		path, err := os.Readlink(filepath.Join(procRoot, "fd", fd.Name()))
		if err != nil {
			continue
		}
		path = strings.TrimSuffix(path, " (deleted)")
		if filepath.Clean(path) == target {
			return true
		}
	}
	return false
}

func resolveExistingPath(path string) string {
	if path == "" {
		return ""
	}
	if resolved, err := filepath.EvalSymlinks(path); err == nil {
		return filepath.Clean(resolved)
	}
	return filepath.Clean(path)
}

func pathInside(base, candidate string) bool {
	if base == "" || candidate == "" {
		return false
	}
	relative, err := filepath.Rel(base, candidate)
	if err != nil {
		return false
	}
	return relative == "." || (relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator)))
}
