package store

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDefaultsWrapLongDiffLines(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	st, err := Open()
	if err != nil {
		t.Fatal(err)
	}
	if !st.Get().Preferences.WrapDiff {
		t.Fatal("new configurations should wrap long diff lines by default")
	}
}

func TestOpenMigratesMissingWrapDiffPreference(t *testing.T) {
	root := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", root)
	path := filepath.Join(root, "gitdesk", "config.json")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	legacy := `{
  "preferences": {
    "theme": "dark",
    "diffMode": "split",
    "confirmDiscard": true,
    "confirmForcePush": true
  }
}`
	if err := os.WriteFile(path, []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}
	st, err := Open()
	if err != nil {
		t.Fatal(err)
	}
	if !st.Get().Preferences.WrapDiff {
		t.Fatal("legacy configurations should migrate to wrapped diffs")
	}
}

func TestOpenPreservesExplicitDisabledWrapDiff(t *testing.T) {
	root := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", root)
	path := filepath.Join(root, "gitdesk", "config.json")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	configured := `{
  "preferences": {
    "theme": "dark",
    "diffMode": "split",
    "wrapDiff": false
  }
}`
	if err := os.WriteFile(path, []byte(configured), 0o600); err != nil {
		t.Fatal(err)
	}
	st, err := Open()
	if err != nil {
		t.Fatal(err)
	}
	if st.Get().Preferences.WrapDiff {
		t.Fatal("an explicit wrapDiff=false setting must be preserved")
	}
}
