package launchenv

import (
	"slices"
	"testing"
)

func TestCleanRemovesForeignLibrariesAndPreservesDesktopSession(t *testing.T) {
	input := []string{
		"LD_LIBRARY_PATH=/snap/core20/current/lib/x86_64-linux-gnu",
		"LD_PRELOAD=/snap/core20/current/lib/libpthread.so.0",
		"GTK_PATH=/snap/core20/current/usr/lib/gtk-3.0",
		"GTK_IM_MODULE_FILE=/home/user/snap/code/common/.cache/immodules/immodules.cache",
		"GIO_EXTRA_MODULES=/snap/core20/current/usr/lib/gio/modules",
		"GIO_MODULE_DIR=/home/user/snap/code/common/.cache/gio-modules",
		"DISPLAY=:0",
		"WAYLAND_DISPLAY=wayland-0",
		"DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus",
		"XDG_RUNTIME_DIR=/run/user/1000",
		"PATH=/usr/local/bin:/usr/bin:/bin",
	}
	want := []string{
		"DISPLAY=:0",
		"WAYLAND_DISPLAY=wayland-0",
		"DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus",
		"XDG_RUNTIME_DIR=/run/user/1000",
		"PATH=/usr/local/bin:/usr/bin:/bin",
	}
	if got := Clean(input); !slices.Equal(got, want) {
		t.Fatalf("Clean() = %#v, want %#v", got, want)
	}
}
