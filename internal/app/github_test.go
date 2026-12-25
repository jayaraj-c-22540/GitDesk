package app

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"gitdesk/internal/store"
)

type githubTransport func(*http.Request) (*http.Response, error)

func (f githubTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestGitHubAccountOperations(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("GIT_CONFIG_GLOBAL", "/dev/null")
	st, err := store.Open()
	if err != nil {
		t.Fatal(err)
	}
	if err = st.ChangeAccounts(func(c *store.Config) error {
		c.Accounts = []store.Account{{ID: "work", Host: "github.com", Protocol: "https", User: "tester"}}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	a := &App{store: st}
	old := githubClient
	defer func() { githubClient = old }()
	calls := 0
	githubClient = &http.Client{Transport: githubTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host != "api.github.com" || r.URL.Scheme != "https" || r.Header.Get("Authorization") != "Bearer dummy" {
			t.Fatal("unexpected authentication request")
		}
		response := ""
		switch r.URL.Path {
		case "/user":
			response = `{"login":"tester"}`
		case "/user/repos":
			if r.Method != "GET" || r.URL.Query().Get("page") != "2" {
				t.Fatal("invalid list request")
			}
			response = `[{"full_name":"team/demo","private":true}]`
			calls++
		case "/orgs/team/repos":
			var body map[string]any
			if r.Method != "POST" || json.NewDecoder(r.Body).Decode(&body) != nil || body["private"] != true || body["auto_init"] != false || body["name"] != "demo" {
				t.Fatal("invalid create request")
			}
			response = `{"full_name":"team/demo"}`
			calls++
		default:
			t.Fatal("unexpected endpoint")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(response))}, nil
	})}
	for _, test := range []struct {
		args string
		code int
	}{
		{`"Action":"list","Page":2`, 200},
		{`"Action":"create","Owner":"team","Name":"demo","Private":true`, 201},
		{`"Action":"create","Owner":"team","Name":"demo"`, 400},
		{`"Action":"create","Owner":"../team","Name":"demo","Private":true`, 400},
	} {
		res := httptest.NewRecorder()
		req := httptest.NewRequest("POST", "/api/accounts/github", strings.NewReader(`{"Account":"work","Token":"dummy",`+test.args+`}`))
		a.github(res, req)
		if res.Code != test.code || strings.Contains(res.Body.String(), "dummy") {
			t.Fatalf("unexpected result %d", res.Code)
		}
	}
	if calls != 2 {
		t.Fatal("unexpected repository calls", calls)
	}
}
