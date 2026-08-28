package launchenv

import "strings"

var blocked = map[string]struct{}{
	"LD_LIBRARY_PATH":           {},
	"LD_PRELOAD":                {},
	"GTK_PATH":                  {},
	"GTK_EXE_PREFIX":            {},
	"GTK_DATA_PREFIX":           {},
	"GTK_MODULES":               {},
	"GTK_IM_MODULE_FILE":        {},
	"GIO_EXTRA_MODULES":         {},
	"GIO_MODULE_DIR":            {},
	"GI_TYPELIB_PATH":           {},
	"LIBGL_DRIVERS_PATH":        {},
	"LIBVA_DRIVERS_PATH":        {},
	"VDPAU_DRIVER_PATH":         {},
	"__EGL_VENDOR_LIBRARY_DIRS": {},
}

// Clean removes foreign runtime paths that can make a host WebKitGTK process
// resolve glibc, GTK modules, or graphics drivers from a Snap base image. All
// desktop-session variables, including DISPLAY, WAYLAND_DISPLAY, D-Bus, and
// XDG_RUNTIME_DIR, remain untouched.
func Clean(environ []string) []string {
	clean := make([]string, 0, len(environ))
	for _, entry := range environ {
		name, _, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		if _, remove := blocked[name]; remove {
			continue
		}
		clean = append(clean, entry)
	}
	return clean
}
