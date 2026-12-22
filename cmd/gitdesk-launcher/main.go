package main

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"

	"gitdesk/internal/launchenv"
	"gitdesk/internal/version"
)

func main() {
	if len(os.Args) == 2 && (os.Args[1] == "--version" || os.Args[1] == "-v") {
		fmt.Println("gitdesk", version.Version)
		return
	}
	executable, err := os.Executable()
	if err != nil {
		fatal("resolve launcher path", err)
	}
	if resolved, resolveErr := filepath.EvalSymlinks(executable); resolveErr == nil {
		executable = resolved
	}
	dir := filepath.Dir(executable)
	candidates := []string{
		filepath.Join(dir, "gitdesk-native"),
		filepath.Clean(filepath.Join(dir, "..", "libexec", "gitdesk", "gitdesk-native")),
	}
	native := ""
	for _, candidate := range candidates {
		if info, statErr := os.Stat(candidate); statErr == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
			native = candidate
			break
		}
	}
	if native == "" {
		fmt.Fprintln(os.Stderr, "gitdesk: native binary was not found next to the launcher or under ../libexec/gitdesk")
		os.Exit(127)
	}
	args := append([]string{native}, os.Args[1:]...)
	if err := syscall.Exec(native, args, launchenv.Clean(os.Environ())); err != nil {
		fatal("start native application", err)
	}
}

func fatal(action string, err error) {
	fmt.Fprintf(os.Stderr, "gitdesk: %s: %v\n", action, err)
	os.Exit(1)
}
