//go:build !linux

package app

import "os/exec"

func detach(*exec.Cmd) {}
