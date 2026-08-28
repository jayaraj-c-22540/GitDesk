//go:build !linux

package gitx

func inspectRepositoryProcesses(_, _ string) ([]ProcessInfo, bool) {
	return nil, false
}
