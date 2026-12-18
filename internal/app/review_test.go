package app

import (
	"encoding/json"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gitdesk/internal/gitx"
)

func TestReviewEndpointAndStalePatchProtection(t *testing.T) {
	g := gitx.Runner{Dir: t.TempDir()}
	for _, args := range [][]string{{"init", "-b", "main"}, {"config", "user.name", "QA"}, {"config", "user.email", "qa@example.invalid"}} {
		if _, err := g.Run(args...); err != nil {
			t.Fatal(err)
		}
	}
	name := "file with spaces.txt"
	file := filepath.Join(g.Dir, name)
	if err := os.WriteFile(file, []byte("base\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"add", "."}, {"commit", "-m", "baseline"}} {
		if _, err := g.Run(args...); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(file, []byte("base\nFIRST\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	a := &App{repo: g.Dir}
	response := httptest.NewRecorder()
	a.getDiff(response, httptest.NewRequest("GET", "/api/diff?review=true&path="+url.QueryEscape(name), nil))
	var result struct {
		OK   bool                   `json:"ok"`
		Data gitx.WorkingDiffReview `json:"data"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if response.Code != 200 || !result.OK || result.Data.Fingerprint == "" || !strings.Contains(result.Data.Diff, "+FIRST") {
		t.Fatalf("invalid review response: %s", response.Body.String())
	}
	if err := os.WriteFile(file, []byte("base\nFIRST\nSECOND\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, err := a.perform(g, actionRequest{
		Name: "apply-patch", Mode: "staged", Patch: result.Data.WorkingDiff,
		Options: map[string]string{"reviewFingerprint": result.Data.Fingerprint},
	})
	if err == nil || !strings.Contains(err.Error(), "changed since") {
		t.Fatalf("stale review patch was not rejected: %v", err)
	}
	if staged, err := g.Run("diff", "--cached"); err != nil || staged != "" {
		t.Fatalf("stale patch changed the index: %q, %v", staged, err)
	}
	current, err := g.ReviewDiff(name, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.perform(g, actionRequest{
		Name: "apply-patch", Mode: "staged", Patch: current.WorkingDiff,
		Options: map[string]string{"reviewFingerprint": current.Fingerprint},
	}); err != nil {
		t.Fatal(err)
	}
}
