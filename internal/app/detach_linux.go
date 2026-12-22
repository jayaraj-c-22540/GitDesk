//go:build linux

package app

import (
	"os/exec"
	"syscall"
)

// detach keeps an interactive shell from taking over a terminal GitDesk was
// started from, which would suspend GitDesk.
func detach(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
}
