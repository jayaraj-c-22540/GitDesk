package app

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"gitdesk/internal/gitx"
	"gitdesk/internal/store"
)

func TestParseCommitDraftRequiresExactJSONResponse(t *testing.T) {
	valid := `{"summary":"[FIX] Update filter","description":"- Show the selected filter\n- Keep the default view stable"}`
	draft, err := parseCommitDraft([]byte(valid), "fix", false)
	if err != nil {
		t.Fatal(err)
	}
	if draft.Summary != "[FIX] Update filter" || draft.Description != "- Show the selected filter\n- Keep the default view stable" {
		t.Fatalf("unexpected draft: %+v", draft)
	}

	for _, invalid := range []string{
		"Here is the result:\n" + valid,
		"```json\n" + valid + "\n```",
		valid + "\nDone.",
		`{"summary":"[FIX] Update filter"}`,
		`{"summary":"[FIX] Update filter","description":"","extra":"not allowed"}`,
		`{"summary":42,"description":""}`,
		`{"summary":"Update filter","description":""}`,
		`{"summary":"[FEATURE] Update filter","description":"- Add a filter"}`,
		`{"summary":"[FIX] Update filter","description":"Missing bullet prefix"}`,
	} {
		if _, err := parseCommitDraft([]byte(invalid), "fix", false); err == nil {
			t.Errorf("parseCommitDraft(%q) unexpectedly succeeded", invalid)
		}
	}
}

func TestParseReleaseCommitDraftRequiresNotesAndCommitReferences(t *testing.T) {
	valid := "{" +
		`"summary":"[RELEASE] Bumped version from v1.2.3 to v1.3.0",` +
		`"description":"Release Notes:\n\n- Add repository filtering [a1b2c3d]\n- Improve selection behavior [d4e5f6a]"` +
		"}"
	if _, err := parseCommitDraft([]byte(valid), "release", false); err != nil {
		t.Fatal(err)
	}
	for _, invalid := range []string{
		`{"summary":"[RELEASE] Bumped version from v1.2.3 to v1.3.0","description":"- Add filtering [a1b2c3d]"}`,
		`{"summary":"[RELEASE] Bumped version from v1.2.3 to v1.3.0","description":"Release Notes:\n\n- Add filtering"}`,
		`{"summary":"[RELEASE] Bumped version from v1.2.3 to v1.3.0","description":"Release Notes:\n\nAdd filtering [a1b2c3d]"}`,
		`{"summary":"[RELEASE] Bumped version from v1.2.3 to v1.3.0","description":"Release Notes:\n\n"}`,
		`{"summary":"[RELEASE] Publish repository improvements","description":"Release Notes:\n\n- Add filtering [a1b2c3d]"}`,
	} {
		if _, err := parseCommitDraft([]byte(invalid), "release", false); err == nil {
			t.Errorf("parseCommitDraft(%q) unexpectedly succeeded", invalid)
		}
	}
	firstRelease := strings.Replace(valid, "v1.2.3", "v0.0.0", 1)
	if _, err := parseCommitDraft([]byte(firstRelease), "release", true); err != nil {
		t.Fatalf("first release was rejected: %v", err)
	}
	if _, err := parseCommitDraft([]byte(valid), "release", true); err == nil {
		t.Fatal("first release accepted a non-zero starting version")
	}
}

func TestValidateReleaseReferencesUsesOnlyRangeCommitIDs(t *testing.T) {
	log := "a1b2c3d\tAdd filtering\n" +
		"d4e5f6a\tImprove selection"
	valid := "Release Notes:\n\n- Add filtering [a1b2c3d]\n- Improve selection [d4e5f6a]\n- Filter the selection [a1b2c3d, d4e5f6a]"
	if err := validateReleaseReferences(valid, log); err != nil {
		t.Fatal(err)
	}
	for _, invalid := range []string{"[deadbee]", "[a1b2c3d, deadbee]", "[a1b2c3d,]"} {
		if err := validateReleaseReferences("Release Notes:\n\n- Add filtering "+invalid, log); err == nil {
			t.Errorf("validateReleaseReferences() accepted %s", invalid)
		}
	}
}

func TestAddReleaseContextUsesFullHistoryForFirstRelease(t *testing.T) {
	repo := t.TempDir()
	run := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", repo}, args...)...)
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, output)
		}
	}
	run("init", "-q", "-b", "main")
	run("config", "user.email", "gitdesk-test@example.invalid")
	run("config", "user.name", "GitDesk Test")
	file := filepath.Join(repo, "history.txt")
	if err := os.WriteFile(file, []byte("initial\n"), 0600); err != nil {
		t.Fatal(err)
	}
	run("add", "history.txt")
	run("commit", "-q", "-m", "Initial implementation")
	if err := os.WriteFile(file, []byte("initial\nsecond change\n"), 0600); err != nil {
		t.Fatal(err)
	}
	run("add", "history.txt")
	run("commit", "-q", "-m", "Add second change")

	input := draftContext{StagedDiff: "staged patch"}
	if err := addReleaseContext(gitx.Runner{Dir: repo}, &input); err != nil {
		t.Fatal(err)
	}
	if !input.ReleaseFirst || !strings.Contains(input.ReleaseBase, "v0.0.0") {
		t.Fatalf("expected first-release baseline, got %+v", input)
	}
	if !strings.Contains(input.ReleaseLog, "Initial implementation") ||
		!strings.Contains(input.ReleaseLog, "Add second change") {
		t.Fatalf("first-release history was incomplete: %s", input.ReleaseLog)
	}
	if !strings.Contains(input.ReleaseDiff, "+second change") {
		t.Fatalf("first-release diff did not start from the empty tree: %s", input.ReleaseDiff)
	}

	if err := os.WriteFile(file, []byte(strings.Repeat("large line\n", 1<<17)), 0600); err != nil {
		t.Fatal(err)
	}
	run("add", "history.txt")
	run("commit", "-q", "-m", "Add large change")
	input = draftContext{}
	if err := addReleaseContext(gitx.Runner{Dir: repo}, &input); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(input.ReleaseDiff, "history.txt") || strings.Contains(input.ReleaseDiff, "+large line") {
		t.Fatalf("oversized patch was not summarized: %d bytes", len(input.ReleaseDiff))
	}
}

func TestExportReleaseTreesCopiesOnlyTrackedFiles(t *testing.T) {
	repo := t.TempDir()
	run := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", repo}, args...)...)
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, output)
		}
	}
	write := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(repo, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	run("init", "-q", "-b", "main")
	run("config", "user.email", "gitdesk-test@example.invalid")
	run("config", "user.name", "GitDesk Test")
	write("ant.properties", "version=1.4.0\n")
	if err := os.Symlink("/etc/hostname", filepath.Join(repo, "link")); err != nil {
		t.Fatal(err)
	}
	run("add", ".")
	run("commit", "-q", "-m", "[RELEASE] First")
	write("ant.properties", "version=1.5.0\n")
	run("add", "ant.properties")
	write("ant.properties", "version=9.9.9\n")
	write(".env", "untracked")

	runner := gitx.Runner{Dir: repo}
	input := draftContext{}
	if err := addReleaseContext(runner, &input); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := exportReleaseTrees(runner, input, dir); err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{"current": "version=1.5.0\n", "previous": "version=1.4.0\n"} {
		if got, err := os.ReadFile(filepath.Join(dir, name, "ant.properties")); err != nil || string(got) != want {
			t.Errorf("%s version = %q, %v; want %q", name, got, err, want)
		}
		if info, err := os.Lstat(filepath.Join(dir, name, "link")); err != nil || !info.Mode().IsRegular() {
			t.Errorf("%s symlink was not written as a plain file: %v", name, err)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "current", ".env")); !os.IsNotExist(err) {
		t.Error("untracked file was copied")
	}
	staged, err := runner.Run("show", ":ant.properties")
	if err != nil || staged != "version=1.5.0\n" {
		t.Fatalf("export changed the repository index: %q, %v", staged, err)
	}
}

func TestDraftOutputReportsTextAndFileReadsAsTheyArrive(t *testing.T) {
	var live string
	output := draftOutput{dir: "/tmp/draft", report: func(text string) { live = text }}
	stream := `{"type":"tool.execution_start","data":{"toolName":"view","arguments":{"path":"/tmp/draft/current/ant.properties"}}}` + "\n" +
		`{"type":"assistant.message_delta","data":{"deltaContent":"{\"summary\""}}` + "\n" +
		`{"type":"assistant.message_delta","data":{"deltaContent":": 1}"}}` + "\n"
	// Writes can split an event anywhere.
	for _, chunk := range []string{stream[:20], stream[20 : len(stream)-10], stream[len(stream)-10:]} {
		if _, err := output.Write([]byte(chunk)); err != nil {
			t.Fatal(err)
		}
	}
	if want := "\n› view current/ant.properties\n{\"summary\": 1}"; live != want {
		t.Fatalf("live text = %q, want %q", live, want)
	}
}

func TestParseCopilotOutputExtractsAssistantContent(t *testing.T) {
	stream := strings.Join([]string{
		`{"type":"session.start","data":{}}`,
		`{"type":"assistant.message","data":{"content":"{\"summary\":\"[FIX] Update filter\",\"description\":\"- Keep the selected filter\"}"}}`,
		`{"type":"assistant.idle","data":{}}`,
		`{"type":"result","exitCode":0}`,
	}, "\n")
	content, err := parseCopilotOutput([]byte(stream))
	if err != nil {
		t.Fatal(err)
	}
	draft, err := parseCommitDraft(content, "fix", false)
	if err != nil {
		t.Fatal(err)
	}
	if draft.Summary != "[FIX] Update filter" {
		t.Fatalf("unexpected draft: %+v", draft)
	}
}

func TestParseCopilotOutputRejectsMissingAssistantContent(t *testing.T) {
	if _, err := parseCopilotOutput([]byte(`{"type":"result","exitCode":0}`)); err == nil {
		t.Fatal("parseCopilotOutput() unexpectedly succeeded")
	}
}

func TestCustomDraftTemplates(t *testing.T) {
	templates, err := normalizeDraftTemplates([]store.DraftTemplate{{Name: " docs ", Instructions: "One paragraph."}})
	if err != nil || templates[0].Name != "DOCS" {
		t.Fatalf("normalizeDraftTemplates() = %+v, %v", templates, err)
	}
	for _, name := range []string{"", "fix", "two words", "[X]"} {
		if _, err := normalizeDraftTemplates([]store.DraftTemplate{{Name: name, Instructions: "x"}}); err == nil {
			t.Errorf("normalizeDraftTemplates() accepted name %q", name)
		}
	}
	// The template's own description format is accepted, but its tag is required.
	if _, err := parseCommitDraft([]byte(`{"summary":"[DOCS] Explain setup","description":"One paragraph."}`), "DOCS", false); err != nil {
		t.Fatal(err)
	}
	if _, err := parseCommitDraft([]byte(`{"summary":"Explain setup","description":""}`), "DOCS", false); err == nil {
		t.Fatal("parseCommitDraft() accepted a summary without the custom tag")
	}
}

func TestResolveCopilotUsesShellPath(t *testing.T) {
	bin := t.TempDir()
	tool := filepath.Join(bin, "only-in-shell")
	shell := filepath.Join(bin, "shell")
	for path, script := range map[string]string{
		tool:  "#!/bin/sh\n",
		shell: "#!/bin/sh\necho startup noise\necho '" + tool + "'\n",
	} {
		if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("SHELL", shell)
	if got, err := resolveCopilot("only-in-shell"); err != nil || got != tool {
		t.Fatalf("resolveCopilot() = %q, %v", got, err)
	}
	if _, err := resolveCopilot("x; echo"); err == nil {
		t.Fatal("resolveCopilot() accepted a shell command")
	}
}

func TestCheckDraftProfileRejectsCustomIntegrations(t *testing.T) {
	for _, tt := range []struct {
		name, path, config, want string
	}{
		{"inline hook", "settings.json", `{"hooks":{"sessionStart":[{}]}}`, "custom hooks"},
		{"hook file", "hooks/start.json", `{}`, "custom hooks"},
		{"MCP server", "mcp-config.json", `{"mcpServers":{"custom":{}}}`, "custom MCP"},
		{"ordinary settings", "settings.json", `{"model":"auto"}`, ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			profile := t.TempDir()
			file := filepath.Join(profile, tt.path)
			if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(file, []byte(tt.config), 0600); err != nil {
				t.Fatal(err)
			}
			err := checkDraftProfile(profile)
			if tt.want == "" && err != nil || tt.want != "" && (err == nil || !strings.Contains(err.Error(), tt.want)) {
				t.Fatalf("checkDraftProfile() = %v, want %q", err, tt.want)
			}
		})
	}
}
