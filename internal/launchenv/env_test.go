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
		"GSETTINGS_SCHEMA_DIR=/home/user/snap/code/273/.local/share/glib-2.0/schemas",
		"GDK_PIXBUF_MODULE_FILE=/home/user/snap/code/common/.cache/gdk-pixbuf-loaders.cache",
		"GDK_PIXBUF_MODULEDIR=/snap/code/273/usr/lib/gdk-pixbuf-2.0/loaders",
		"XDG_DATA_DIRS=/home/user/snap/code/273/.local/share:/snap/code/273/usr/share:/opt/company/share:/usr/share/ubuntu:/usr/share",
		"DISPLAY=:0",
		"WAYLAND_DISPLAY=wayland-0",
		"DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus",
		"XDG_RUNTIME_DIR=/run/user/1000",
		"PATH=/usr/local/bin:/usr/bin:/bin",
	}
	want := []string{
		"XDG_DATA_DIRS=/opt/company/share:/usr/share/ubuntu:/usr/share",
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

func TestCleanUsesDefaultDataDirectoriesWhenOnlySnapPathsRemain(t *testing.T) {
	input := []string{
		"XDG_DATA_DIRS=/snap/code/273/usr/share:/home/user/snap/code/273/.local/share",
		"DISPLAY=:0",
	}
	if got := Clean(input); !slices.Equal(got, []string{"DISPLAY=:0"}) {
		t.Fatalf("Clean() = %#v; expected host GLib data-directory defaults", got)
	}
}
