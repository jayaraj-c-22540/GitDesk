package app

import (
	"bytes"
	"context"
	"crypto/rand"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"gitdesk/internal/gitx"
	"gitdesk/internal/store"
	"gitdesk/internal/version"
)

//go:embed web/*
var webFiles embed.FS

type App struct {
	mu       sync.RWMutex
	opMu     sync.Mutex
	primary  *App
	windows  sync.Map
	windowID atomic.Uint64
	progress sync.Map
	logger   *log.Logger
	store    *store.Store
	token    string
	repo     string
	server   *http.Server
	ln       net.Listener
}

type envelope struct {
	OK      bool   `json:"ok"`
	Data    any    `json:"data,omitempty"`
	Error   string `json:"error,omitempty"`
	Code    string `json:"code,omitempty"`
	Details any    `json:"details,omitempty"`
}

type appState struct {
	Accounts    []store.Account
	Assignments map[string]string
	Version     string `json:"version"`
	Platform    string `json:"platform"`
	GitVersion  string `json:"gitVersion"`

	PinnedPaths []string              `json:"pinnedPaths,omitempty"`
	Templates   []store.DraftTemplate `json:"draftTemplates,omitempty"`
	Recent      []string              `json:"recent"`
	Preferences store.Preferences     `json:"preferences"`
	Repository  *gitx.RepositoryState `json:"repository,omitempty"`
}

func New(logger *log.Logger) (*App, error) {
	if _, err := exec.LookPath("git"); err != nil {
		return nil, errors.New("Git is required but was not found in PATH")
	}
	st, err := store.Open()
	if err != nil {
		return nil, err
	}
	tokenBytes := make([]byte, 32)
	if _, err := rand.Read(tokenBytes); err != nil {
		return nil, err
	}
	a := &App{logger: logger, store: st, token: hex.EncodeToString(tokenBytes)}
	cfg := st.Get()
	if cfg.Current != "" {
		if root, err := gitx.IsRepository(cfg.Current); err == nil {
			a.repo = root
		}
	}
	return a, nil
}

func (a *App) Start() (string, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", err
	}
	a.ln = ln
	mux := http.NewServeMux()
	a.routes(mux)
	mux.HandleFunc("GET /new-window", a.newWindow)
	mux.HandleFunc("/windows/", a.windowRequest)
	a.server = &http.Server{
		Handler:           a.securityHeaders(a.authenticate(mux)),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      2 * time.Minute,
		IdleTimeout:       2 * time.Minute,
		MaxHeaderBytes:    1 << 20,
	}
	go func() {
		if err := a.server.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			a.logger.Printf("server: %v", err)
		}
	}()
	return fmt.Sprintf("http://%s/?token=%s", ln.Addr().String(), url.QueryEscape(a.token)), nil
}

// Each workspace has its own active repository while sharing preferences,
// recent repositories, and serialization of Git operations.
func (a *App) newWindow(w http.ResponseWriter, r *http.Request) {
	id := strconv.FormatUint(a.windowID.Add(1), 10)
	workspace := &App{primary: a, logger: a.logger, store: a.store, token: a.token}
	mux := http.NewServeMux()
	workspace.routes(mux)
	prefix := "/windows/" + id
	a.windows.Store(id, http.StripPrefix(prefix, workspace.authenticate(mux)))
	http.Redirect(w, r, prefix+"/", http.StatusSeeOther)
}

func (a *App) windowRequest(w http.ResponseWriter, r *http.Request) {
	id, _, _ := strings.Cut(strings.TrimPrefix(r.URL.Path, "/windows/"), "/")
	handler, ok := a.windows.Load(id)
	if !ok {
		http.NotFound(w, r)
		return
	}
	handler.(http.Handler).ServeHTTP(w, r)
}

func (a *App) operationMutex() *sync.Mutex {
	if a.primary != nil {
		return &a.primary.opMu
	}
	return &a.opMu
}

func (a *App) Shutdown(ctx context.Context) error {
	if a.server == nil {
		return nil
	}
	return a.server.Shutdown(ctx)
}

func (a *App) routes(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/accounts", a.accounts)
	mux.HandleFunc("POST /api/accounts/github", a.github)
	mux.HandleFunc("GET /api/accounts/hosts", a.accountHosts)
	mux.HandleFunc("POST /api/identity", a.identity)
	mux.HandleFunc("GET /{$}", a.index)
	mux.HandleFunc("GET /compare", a.comparePage)
	mux.HandleFunc("GET /assets/", a.asset)
	mux.HandleFunc("GET /api/state", a.getState)
	mux.HandleFunc("GET /api/fingerprint", a.getFingerprint)
	mux.HandleFunc("GET /api/repository/index-lock", a.getIndexLock)
	mux.HandleFunc("DELETE /api/repository/index-lock", a.removeIndexLock)
	mux.HandleFunc("POST /api/repositories/open", a.openRepository)
	mux.HandleFunc("POST /api/repositories/create", a.createRepository)
	mux.HandleFunc("POST /api/repositories/clone", a.cloneRepository)
	mux.HandleFunc("POST /api/repositories/remove", a.removeRepository)
	mux.HandleFunc("GET /api/diff", a.getDiff)
	mux.HandleFunc("GET /api/history", a.getHistory)
	mux.HandleFunc("GET /api/commit", a.getCommit)
	mux.HandleFunc("GET /api/commit-range", a.getCommitRange)
	mux.HandleFunc("GET /api/compare", a.getCompare)
	mux.HandleFunc("POST /api/compare/review", a.saveReview)
	mux.HandleFunc("GET /api/compare/diff", a.getCompareDiff)
	mux.HandleFunc("POST /api/commit", a.commit)
	mux.HandleFunc("POST /api/commit-draft", a.draftCommit)
	mux.HandleFunc("POST /api/draft-templates", a.saveDraftTemplates)
	mux.HandleFunc("POST /api/action", a.action)
	mux.HandleFunc("GET /api/progress", a.getProgress)
	mux.HandleFunc("GET /api/divergence", a.getDivergence)
	mux.HandleFunc("POST /api/preferences", a.preferences)
}

func (a *App) authenticate(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cookie, _ := r.Cookie("gitdesk_session")
		authorized := cookie != nil && cookie.Value == a.token
		if !authorized && r.URL.Query().Get("token") == a.token {
			http.SetCookie(w, &http.Cookie{Name: "gitdesk_session", Value: a.token, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode})
			authorized = true
			if r.Method == http.MethodGet && r.URL.Path == "/" {
				http.Redirect(w, r, "/", http.StatusSeeOther)
				return
			}
		}
		if !authorized {
			if strings.HasPrefix(r.URL.Path, "/api/") {
				writeError(w, http.StatusUnauthorized, "unauthorized", "AUTH")
			} else {
				http.Error(w, "Unauthorized", http.StatusUnauthorized)
			}
			return
		}
		if r.Method != http.MethodGet && strings.HasPrefix(r.URL.Path, "/api/") && r.Header.Get("X-GitDesk-Token") != a.token {
			writeError(w, http.StatusForbidden, "request token is missing", "CSRF")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (a *App) securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Cache-Control", "no-store")
		// The interface uses runtime-calculated positioning and avatar colors, so
		// inline styles are permitted. Scripts remain restricted to embedded,
		// same-origin assets and all external connections remain blocked.
		w.Header().Set("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
		next.ServeHTTP(w, r)
	})
}

func (a *App) index(w http.ResponseWriter, _ *http.Request) {
	a.writeHTML(w, "web/index.html")
}

func (a *App) comparePage(w http.ResponseWriter, _ *http.Request) {
	a.writeHTML(w, "web/compare.html")
}

func (a *App) writeHTML(w http.ResponseWriter, name string) {
	b, err := webFiles.ReadFile(name)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	b = []byte(strings.ReplaceAll(string(b), "__GITDESK_TOKEN__", a.token))
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = w.Write(b)
}

func (a *App) asset(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimPrefix(r.URL.Path, "/assets/")
	if name == "" || strings.Contains(name, "..") || strings.ContainsRune(name, '\\') {
		http.NotFound(w, r)
		return
	}
	b, err := fs.ReadFile(webFiles, "web/"+name)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	if kind := mime.TypeByExtension(filepath.Ext(name)); kind != "" {
		w.Header().Set("Content-Type", kind)
	}
	_, _ = w.Write(b)
}

func (a *App) runner() (gitx.Runner, error) {
	a.mu.RLock()
	path := a.repo
	a.mu.RUnlock()
	if path == "" {
		return gitx.Runner{}, errors.New("open a repository first")
	}
	g := gitx.Runner{Dir: path}
	if a.store != nil {
		cfg := a.store.Get()
		g = accountRunner(g, findAccount(cfg, cfg.Assignments[path]))
	}
	return g, nil
}

func (a *App) getState(w http.ResponseWriter, _ *http.Request) {
	cfg := a.store.Get()
	gitVersion, _ := gitx.Runner{}.Run("--version")
	state := appState{Version: version.Version, Platform: runtime.GOOS + "/" + runtime.GOARCH, GitVersion: strings.TrimSpace(gitVersion), Recent: cfg.Recent, Preferences: cfg.Preferences, Templates: cfg.Templates}
	state.Accounts, state.Assignments = cfg.Accounts, cfg.Assignments
	if runner, err := a.runner(); err == nil {
		if repo, err := runner.State(); err == nil {
			state.Repository = &repo
			state.PinnedPaths = a.store.PinnedPaths(repo.Path)
		} else {
			writeGitError(w, err)
			return
		}
	}
	writeJSON(w, http.StatusOK, state)
}

func (a *App) getFingerprint(w http.ResponseWriter, _ *http.Request) {
	runner, err := a.runner()
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]string{"path": "", "fingerprint": ""})
		return
	}
	fingerprint, err := runner.Fingerprint()
	if err != nil {
		writeGitError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"path": runner.Dir, "fingerprint": fingerprint})
}

func (a *App) getIndexLock(w http.ResponseWriter, _ *http.Request) {
	runner, err := a.runner()
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error(), "NO_REPOSITORY")
		return
	}
	status, err := runner.IndexLockStatus()
	if err != nil {
		writeGitError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, status)
}

func (a *App) removeIndexLock(w http.ResponseWriter, _ *http.Request) {
	runner, err := a.runner()
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error(), "NO_REPOSITORY")
		return
	}
	if !a.operationMutex().TryLock() {
		writeError(w, http.StatusConflict, "Another GitDesk operation is still running. Wait for it to finish, then check the lock again.", "GIT_OPERATION_BUSY")
		return
	}
	defer a.operationMutex().Unlock()

	status, err := runner.RemoveStaleIndexLock()
	if err != nil {
		var lockErr *gitx.IndexLockError
		if errors.As(err, &lockErr) {
			writeErrorDetails(w, http.StatusConflict, err.Error(), "GIT_INDEX_LOCK_ACTIVE", status)
			return
		}
		writeGitError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, status)
}

type pathRequest struct {
	Path string `json:"path"`
}

func (a *App) openRepository(w http.ResponseWriter, r *http.Request) {
	var req pathRequest
	if !decode(w, r, &req) {
		return
	}
	root, err := gitx.IsRepository(strings.TrimSpace(req.Path))
	if err != nil {
		writeError(w, 400, err.Error(), "INVALID_REPOSITORY")
		return
	}
	if !a.operationMutex().TryLock() {
		writeError(w, http.StatusConflict, "Another GitDesk operation is already running. Wait for it to finish before switching repositories.", "GIT_OPERATION_BUSY")
		return
	}
	defer a.operationMutex().Unlock()
	a.mu.Lock()
	a.repo = root
	a.mu.Unlock()
	if err := a.store.SetCurrent(root); err != nil {
		writeError(w, 500, err.Error(), "CONFIG")
		return
	}
	writeJSON(w, 200, map[string]string{"path": root})
}

type createRequest struct {
	Account, Owner string
	Path           string `json:"path"`
	Name           string `json:"name"`
	Initial        string `json:"initialBranch"`
	Readme         bool   `json:"readme"`
	Gitignore      string `json:"gitignore"`
	LicenseText    string `json:"licenseText"`
}

func (a *App) createRepository(w http.ResponseWriter, r *http.Request) {
	var req createRequest
	if !decode(w, r, &req) {
		return
	}
	base, err := filepath.Abs(strings.TrimSpace(req.Path))
	if err != nil {
		writeError(w, 400, err.Error(), "PATH")
		return
	}
	name := strings.TrimSpace(req.Name)
	var remote string
	if req.Account != "" {
		remote, err = address(findAccount(a.store.Get(), req.Account), req.Owner, name)
		if err != nil {
			writeError(w, 400, err.Error(), "ACCOUNT")
			return
		}
	}
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\\\x00") {
		writeError(w, 400, "invalid repository name", "NAME")
		return
	}
	if !a.operationMutex().TryLock() {
		writeError(w, http.StatusConflict, "Another GitDesk operation is already running. Wait for it to finish before creating a repository.", "GIT_OPERATION_BUSY")
		return
	}
	defer a.operationMutex().Unlock()
	target := filepath.Join(base, name)
	if info, err := os.Stat(target); err == nil && info.IsDir() {
		entries, _ := os.ReadDir(target)
		if len(entries) > 0 {
			writeError(w, 409, "target directory is not empty", "EXISTS")
			return
		}
	} else if err := os.MkdirAll(target, 0o755); err != nil {
		writeError(w, 500, err.Error(), "CREATE")
		return
	}
	branch := strings.TrimSpace(req.Initial)
	if branch == "" {
		branch = "main"
	}
	runner := gitx.Runner{Dir: target}
	if _, err := runner.Run("init", "-b", branch); err != nil {
		writeGitError(w, err)
		return
	}
	if remote != "" {
		if _, err = runner.Run("remote", "add", "origin", remote); err != nil {
			writeGitError(w, err)
			return
		}
		if err = a.assign(target, req.Account); err != nil {
			writeGitError(w, err)
			return
		}
	}
	if req.Readme {
		_ = os.WriteFile(filepath.Join(target, "README.md"), []byte("# "+name+"\n"), 0o644)
	}
	if req.Gitignore != "" {
		_ = os.WriteFile(filepath.Join(target, ".gitignore"), []byte(req.Gitignore), 0o644)
	}
	if req.LicenseText != "" {
		_ = os.WriteFile(filepath.Join(target, "LICENSE"), []byte(req.LicenseText), 0o644)
	}
	a.mu.Lock()
	a.repo = target
	a.mu.Unlock()
	_ = a.store.SetCurrent(target)
	writeJSON(w, 201, map[string]string{"path": target})
}

type cloneRequest struct {
	Account, Owner, Repository string
	URL, Path, Branch          string
	Depth                      int
	RecurseSubmodules          bool
}

func (a *App) cloneRepository(w http.ResponseWriter, r *http.Request) {
	var req cloneRequest
	if !decode(w, r, &req) {
		return
	}
	var profile store.Account
	if req.Account != "" {
		profile = findAccount(a.store.Get(), req.Account)
		remote, e := address(profile, req.Owner, req.Repository)
		if e != nil {
			writeError(w, 400, e.Error(), "ACCOUNT")
			return
		}
		req.URL = remote
	}
	if strings.TrimSpace(req.URL) == "" || strings.TrimSpace(req.Path) == "" {
		writeError(w, 400, "URL and destination path are required", "REQUIRED")
		return
	}
	if !a.operationMutex().TryLock() {
		writeError(w, http.StatusConflict, "Another GitDesk operation is already running. Wait for it to finish before cloning.", "GIT_OPERATION_BUSY")
		return
	}
	defer a.operationMutex().Unlock()
	target, err := filepath.Abs(req.Path)
	if err != nil {
		writeError(w, 400, err.Error(), "PATH")
		return
	}
	parent := filepath.Dir(target)
	if err := os.MkdirAll(parent, 0o755); err != nil {
		writeError(w, 500, err.Error(), "PATH")
		return
	}
	args := []string{"clone", "--progress"}
	if req.Branch != "" {
		args = append(args, "--branch", req.Branch)
	}
	if req.Depth > 0 {
		args = append(args, "--depth", strconv.Itoa(req.Depth))
	}
	if req.RecurseSubmodules {
		args = append(args, "--recurse-submodules")
	}
	args = append(args, "--", req.URL, target)
	progress, finishProgress := a.trackProgress(r.Header.Get("X-GitDesk-Progress"))
	defer finishProgress()
	if _, err := accountRunner(gitx.Runner{Dir: parent, Progress: progress}, profile).Run(args...); err != nil {
		writeGitError(w, err)
		return
	}
	root, err := gitx.IsRepository(target)
	if err != nil {
		writeError(w, 500, err.Error(), "CLONE")
		return
	}
	if req.Account != "" {
		if err = a.assign(root, req.Account); err != nil {
			writeGitError(w, err)
			return
		}
	}
	a.mu.Lock()
	a.repo = root
	a.mu.Unlock()
	_ = a.store.SetCurrent(root)
	writeJSON(w, 201, map[string]string{"path": root})
}

func (a *App) removeRepository(w http.ResponseWriter, r *http.Request) {
	var req pathRequest
	if !decode(w, r, &req) {
		return
	}
	if !a.operationMutex().TryLock() {
		writeError(w, http.StatusConflict, "Another GitDesk operation is already running. Wait for it to finish before removing this repository from the list.", "GIT_OPERATION_BUSY")
		return
	}
	defer a.operationMutex().Unlock()
	if err := a.store.RemoveRecent(req.Path); err != nil {
		writeError(w, 500, err.Error(), "CONFIG")
		return
	}
	a.mu.Lock()
	if a.repo == req.Path {
		a.repo = ""
	}
	a.mu.Unlock()
	writeJSON(w, 200, map[string]bool{"removed": true})
}

func diffContext(raw string) []int {
	count, err := strconv.Atoi(raw)
	if err != nil {
		return nil
	}
	return []int{count}
}

func (a *App) getDiff(w http.ResponseWriter, r *http.Request) {
	runner, err := a.runner()
	if err != nil {
		writeError(w, 400, err.Error(), "NO_REPOSITORY")
		return
	}
	path := r.URL.Query().Get("path")
	commit := r.URL.Query().Get("commit")
	first := r.URL.Query().Get("from")
	last := r.URL.Query().Get("to")
	staged := r.URL.Query().Get("staged") == "true"
	contextLines := diffContext(r.URL.Query().Get("context"))
	whitespace := r.URL.Query().Get("whitespace") == "true"
	if r.URL.Query().Get("review") == "true" && commit == "" && first == "" && last == "" {
		review, err := runner.ReviewDiff(path, whitespace, contextLines...)
		if err != nil {
			writeDiffError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, review)
		return
	}
	var out string
	if first != "" || last != "" {
		if first == "" || last == "" {
			writeError(w, 400, "both range endpoints are required", "RANGE")
			return
		}
		out, err = runner.RangeDiff(first, last, path, whitespace, contextLines...)
	} else {
		out, err = runner.Diff(path, commit, staged, whitespace, contextLines...)
	}
	if err != nil {
		writeDiffError(w, err)
		return
	}
	writeJSON(w, 200, map[string]string{"diff": out})
}

func (a *App) getHistory(w http.ResponseWriter, r *http.Request) {
	runner, err := a.runner()
	if err != nil {
		writeError(w, 400, err.Error(), "NO_REPOSITORY")
		return
	}
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	skip, _ := strconv.Atoi(r.URL.Query().Get("skip"))
	items, err := runner.History(limit, skip, r.URL.Query().Get("query"), r.URL.Query().Get("branch"))
	if err != nil {
		writeGitError(w, err)
		return
	}
	writeJSON(w, 200, items)
}

func (a *App) getCommit(w http.ResponseWriter, r *http.Request) {
	runner, err := a.runner()
	if err != nil {
		writeError(w, 400, err.Error(), "NO_REPOSITORY")
		return
	}
	id := r.URL.Query().Get("id")
	if err := gitx.ValidateRef(id); err != nil {
		writeError(w, 400, err.Error(), "REF")
		return
	}
	commits, err := runner.History(1, 0, "", id)
	if err != nil || len(commits) == 0 {
		if err != nil {
			writeGitError(w, err)
		} else {
			writeError(w, 404, "commit not found", "NOT_FOUND")
		}
		return
	}
	files, err := runner.CommitFiles(id)
	if err != nil {
		writeGitError(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"commit": commits[0], "files": files})
}

func (a *App) getCommitRange(w http.ResponseWriter, r *http.Request) {
	runner, err := a.runner()
	if err != nil {
		writeError(w, 400, err.Error(), "NO_REPOSITORY")
		return
	}
	first := r.URL.Query().Get("from")
	last := r.URL.Query().Get("to")
	if err := gitx.ValidateRef(first); err != nil {
		writeError(w, 400, err.Error(), "REF")
		return
	}
	if err := gitx.ValidateRef(last); err != nil {
		writeError(w, 400, err.Error(), "REF")
		return
	}
	files, err := runner.CommitRangeFiles(first, last)
	if err != nil {
		writeGitError(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"from": first, "to": last, "files": files})
}

func (a *App) getCompare(w http.ResponseWriter, r *http.Request) {
	runner, err := a.runner()
	if err != nil {
		writeError(w, 400, err.Error(), "NO_REPOSITORY")
		return
	}
	base, head := r.URL.Query().Get("base"), r.URL.Query().Get("head")
	review := a.store.Review(runner.Dir, base, head)
	result, err := runner.Compare(base, head)
	if err != nil {
		writeGitError(w, err)
		return
	}
	versions := make(map[string]string, len(result.Files))
	for _, file := range result.Files {
		versions[file.Path] = file.Version
	}
	stale := make(map[string]string)
	for path, version := range review.Viewed {
		if versions[path] == "" || versions[path] != version {
			stale[path] = version
			delete(review.Viewed, path)
		}
	}
	if len(stale) != 0 {
		err := a.store.UpdateReview(runner.Dir, result.Base, result.Head, func(saved *store.Review) {
			for path, version := range stale {
				if saved.Viewed[path] == version {
					delete(saved.Viewed, path)
				}
			}
		})
		if err != nil && a.logger != nil {
			a.logger.Printf("clear outdated review markers: %v", err)
		}
	}
	writeJSON(w, 200, struct {
		gitx.Comparison
		Repository string       `json:"repository"`
		Review     store.Review `json:"review"`
	}{result, runner.Dir, review})
}

func (a *App) getCompareDiff(w http.ResponseWriter, r *http.Request) {
	runner, err := a.runner()
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error(), "NO_REPOSITORY")
		return
	}
	contextLines, parseErr := strconv.Atoi(r.URL.Query().Get("context"))
	if parseErr != nil {
		contextLines = 3
	}
	out, err := runner.CompareDiff(
		r.URL.Query().Get("base"),
		r.URL.Query().Get("head"),
		r.URL.Query().Get("path"),
		r.URL.Query().Get("whitespace") == "true",
		contextLines,
	)
	if err != nil {
		writeDiffError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"diff": out})
}

type commitRequest struct {
	Summary, Description     string
	Amend, Sign, BypassHooks bool
	Coauthors                []string
}

func (a *App) commit(w http.ResponseWriter, r *http.Request) {
	runner, err := a.runner()
	if err != nil {
		writeError(w, 400, err.Error(), "NO_REPOSITORY")
		return
	}
	var req commitRequest
	if !decode(w, r, &req) {
		return
	}
	message := strings.TrimSpace(req.Summary)
	if message == "" {
		writeError(w, 400, "commit summary is required", "MESSAGE")
		return
	}
	if req.Description != "" {
		message += "\n\n" + strings.TrimSpace(req.Description)
	}
	for _, author := range req.Coauthors {
		author = strings.TrimSpace(author)
		if author != "" {
			message += "\n\nCo-authored-by: " + author
		}
	}
	args := []string{"commit", "-m", message}
	if req.Amend {
		args = append(args, "--amend")
	}
	if req.Sign {
		args = append(args, "-S")
	}
	if req.BypassHooks {
		args = append(args, "--no-verify")
	}
	if !a.operationMutex().TryLock() {
		writeError(w, http.StatusConflict, "Another GitDesk operation is already running. Wait for it to finish before committing.", "GIT_OPERATION_BUSY")
		return
	}
	defer a.operationMutex().Unlock()
	if err := runner.WaitForIndexUnlock(1200 * time.Millisecond); err != nil {
		writeGitError(w, err)
		return
	}
	out, err := runner.Run(args...)
	if err != nil {
		writeGitError(w, err)
		return
	}
	writeJSON(w, 201, map[string]string{"output": out})
}

type actionRequest struct {
	Name       string            `json:"name"`
	Paths      []string          `json:"paths"`
	Ref        string            `json:"ref"`
	Target     string            `json:"target"`
	Remote     string            `json:"remote"`
	Message    string            `json:"message"`
	Mode       string            `json:"mode"`
	URL        string            `json:"url"`
	Username   string            `json:"username"`
	Password   string            `json:"password"`
	Path       string            `json:"path"`
	Patch      string            `json:"patch"`
	Refs       []string          `json:"refs"`
	Force      bool              `json:"force"`
	KeepIndex  bool              `json:"keepIndex"`
	IncludeNew bool              `json:"includeNew"`
	Options    map[string]string `json:"options"`
}

type actionResult struct {
	Output string                `json:"output"`
	Status *gitx.RepositoryState `json:"status,omitempty"`
}

func (a *App) action(w http.ResponseWriter, r *http.Request) {
	runner, err := a.runner()
	if err != nil {
		writeError(w, 400, err.Error(), "NO_REPOSITORY")
		return
	}
	var req actionRequest
	if !decode(w, r, &req) {
		return
	}
	if actionNeedsExclusiveOperation(req.Name) {
		if !a.operationMutex().TryLock() {
			writeError(w, http.StatusConflict, "Another GitDesk operation is already running. Wait for it to finish, then retry.", "GIT_OPERATION_BUSY")
			return
		}
		defer a.operationMutex().Unlock()
	}
	if actionUsesIndex(req.Name) {
		if err := runner.WaitForIndexUnlock(1200 * time.Millisecond); err != nil {
			writeGitError(w, err)
			return
		}
	}
	progress, finishProgress := a.trackProgress(r.Header.Get("X-GitDesk-Progress"))
	defer finishProgress()
	runner.Progress = progress
	out, err := a.perform(runner, req)
	if err != nil {
		if errors.Is(err, gitx.ErrDiffPreviewLimit) {
			writeJSON(w, http.StatusOK, map[string]string{"output": "", "notice": err.Error()})
			return
		}
		var mergeConflict *gitx.StashMergeConflict
		if errors.As(err, &mergeConflict) {
			writeErrorDetails(w, http.StatusConflict, err.Error(), "STASH_MERGE_CONFLICT", mergeConflict.Paths)
			return
		}
		var overlap *gitx.StashLocalOverlap
		if errors.As(err, &overlap) {
			writeErrorDetails(w, http.StatusConflict, err.Error(), "STASH_LOCAL_OVERLAP", overlap.Paths)
			return
		}
		if req.Name == "stash-restore" || req.Name == "branch-stash-restore" {
			const overlapMessage = "Your local changes to the following files would be overwritten by merge:"
			if _, lines, found := strings.Cut(err.Error(), overlapMessage+"\n"); found {
				var paths []string
				for _, line := range strings.Split(lines, "\n") {
					path, ok := strings.CutPrefix(line, "\t")
					if !ok {
						break
					}
					paths = append(paths, path)
				}
				writeErrorDetails(w, http.StatusConflict, err.Error(), "STASH_LOCAL_OVERLAP", paths)
				return
			}
		}
		writeGitError(w, err)
		return
	}
	result := actionResult{Output: out}
	if actionReturnsWorkingTreeStatus(req.Name) {
		if status, statusErr := runner.WorkingTreeState(); statusErr == nil {
			result.Status = &status
		} else {
			a.logger.Printf("refresh working-tree status after %s: %v", req.Name, statusErr)
		}
	}
	writeJSON(w, http.StatusOK, result)
}

func actionReturnsWorkingTreeStatus(name string) bool {
	switch name {
	case "stage", "unstage", "stage-all", "unstage-all", "apply-patch",
		"discard", "discard-all", "conflict-use-ours", "conflict-use-theirs",
		"conflict-mark-resolved", "ignore-path", "ignore-extension":
		return true
	default:
		return false
	}
}

func actionNeedsExclusiveOperation(name string) bool {
	switch name {
	case "open-editor", "open-file-editor", "open-terminal", "open-folder", "reveal-file", "open-remote",
		"branch-stash-counts":
		return false
	default:
		return true
	}
}

func actionUsesIndex(name string) bool {
	switch name {
	case "resolve-divergence", "stage", "unstage", "discard", "conflict-use-ours", "conflict-use-theirs", "conflict-mark-resolved",
		"discard-all", "stage-all", "unstage-all", "apply-patch", "pull", "update-from-default",
		"branch-create", "branch-switch", "checkout-commit", "merge", "rebase", "operation-continue", "operation-abort",
		"stash-save", "branch-stash-save", "stash-apply", "stash-pop", "stash-restore", "stash-merge", "branch-stash-merge", "stash-drop", "branch-stash-restore", "branch-stash-discard", "undo-commit", "amend-message", "revert-commit", "cherry-pick",
		"initial-readme", "reset", "squash-last", "reorder-commits", "submodule-update", "lfs-pull":
		return true
	default:
		return false
	}
}

func (a *App) pinnedPaths(repo string) []string {
	if a.store == nil {
		return nil
	}
	return a.store.PinnedPaths(repo)
}

func (a *App) perform(g gitx.Runner, q actionRequest) (string, error) {
	refOK := func() error { return gitx.ValidateRef(q.Ref) }
	targetOK := func() error { return gitx.ValidateRef(q.Target) }
	stashRefOK := func() error {
		if err := refOK(); err != nil {
			return err
		}
		if expected := q.Options["stashOID"]; expected != "" {
			oid, err := g.Run("rev-parse", "--verify", q.Ref)
			if err != nil || strings.TrimSpace(oid) != expected {
				return errors.New("the stash list changed; refresh GitDesk and select the stash again")
			}
		}
		return nil
	}
	switch q.Name {
	case "stage", "unstage":
		paths, err := renamedActionPaths(g, q.Paths)
		if err != nil {
			return "", err
		}
		prefix := []string{"add"}
		if q.Name == "unstage" {
			prefix = []string{"reset", "HEAD"}
			if _, err := g.Run("rev-parse", "--verify", "HEAD"); err != nil {
				prefix = []string{"rm", "--cached", "-r"}
			}
		}
		args, e := gitx.PathsArgs(prefix, paths)
		if e != nil {
			return "", e
		}
		return g.Run(args...)
	case "discard":
		paths, err := renamedActionPaths(g, q.Paths)
		if err != nil {
			return "", err
		}
		return a.discardPaths(g, paths)
	case "conflict-use-ours", "conflict-use-theirs":
		if err := gitx.ValidatePath(q.Path); err != nil {
			return "", err
		}
		side := "--ours"
		if q.Name == "conflict-use-theirs" {
			side = "--theirs"
		}
		return g.Run("checkout", side, "--", q.Path)
	case "conflict-mark-resolved":
		if err := gitx.ValidatePath(q.Path); err != nil {
			return "", err
		}
		contents, readErr := os.ReadFile(filepath.Join(g.Dir, filepath.Clean(q.Path)))
		if readErr == nil && hasConflictMarkers(contents) {
			return "", errors.New("conflict markers remain in the file; choose a side or edit the file before marking it resolved")
		}
		if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
			return "", readErr
		}
		return g.Run("add", "--", q.Path)
	case "discard-all":
		state, err := g.State()
		if err != nil {
			return "", err
		}
		paths := make([]string, 0, len(state.Files)*2)
		for _, file := range state.Files {
			paths = append(paths, file.Path)
			if file.OldPath != "" {
				paths = append(paths, file.OldPath)
			}
		}
		return a.discardPaths(g, paths)
	case "pin-file", "unpin-file":
		if err := gitx.ValidatePath(q.Path); err != nil {
			return "", err
		}
		if filepath.Clean(q.Path) != q.Path {
			return "", errors.New("use a repository-relative file path")
		}
		return "", a.store.SetPinnedPath(g.Dir, q.Path, q.Name == "pin-file")
	case "stage-all":
		return g.StageAllUnpinned(a.pinnedPaths(g.Dir))
	case "unstage-all":
		if _, err := g.Run("rev-parse", "--verify", "HEAD"); err != nil {
			return g.Run("rm", "--cached", "-r", ".")
		}
		return g.Run("reset", "HEAD", "--", ".")
	case "apply-patch":
		if q.Patch == "" {
			return "", errors.New("patch is required")
		}
		if expected := q.Options["reviewFingerprint"]; expected != "" {
			current, err := g.Fingerprint()
			if err != nil {
				return "", err
			}
			if current != expected {
				return "", errors.New("repository changed since this diff was loaded; refresh and try again")
			}
		}
		args := []string{"apply", "--recount", "--unidiff-zero", "--whitespace=nowarn"}
		if q.Mode == "staged" {
			args = append(args, "--cached")
		} else if q.Mode == "unstage" {
			args = append(args, "--cached", "--reverse")
		}
		if q.Mode == "reverse" {
			args = append(args, "--reverse")
		}
		return g.RunInput([]byte(q.Patch), args...)
	case "resolve-divergence":
		return resolveDivergence(g, q)
	case "fetch":
		if q.Remote == "" {
			return g.Run("fetch", "--all", "--prune", "--tags")
		}
		if e := gitx.ValidateRemote(q.Remote); e != nil {
			return "", e
		}
		return g.Run("fetch", q.Remote, "--prune", "--tags")
	case "fetch-replace-tags":
		if q.Remote == "" {
			return "", errors.New("a remote is required to replace conflicting tags")
		}
		if e := gitx.ValidateRemote(q.Remote); e != nil {
			return "", e
		}
		if len(q.Refs) == 0 {
			return "", errors.New("no conflicting tags were selected")
		}
		// Fetch normal refs first, then force-update only the tags the user
		// explicitly approved. Never use fetch --force, which could rewrite
		// remote-tracking branches as a side effect.
		out, err := g.Run("fetch", q.Remote, "--prune", "--no-tags")
		if err != nil {
			return out, err
		}
		for _, tag := range q.Refs {
			if !validTagName(tag) {
				return "", fmt.Errorf("invalid tag name %q", tag)
			}
			result, fetchErr := g.Run("fetch", q.Remote, "+refs/tags/"+tag+":refs/tags/"+tag)
			out += result
			if fetchErr != nil {
				return out, fetchErr
			}
		}
		return out, nil
	case "pull":
		args := []string{"pull"}
		if q.Mode == "rebase" {
			args = append(args, "--rebase")
		} else if q.Mode == "ff-only" {
			args = append(args, "--ff-only")
		}
		if q.Remote != "" {
			if e := gitx.ValidateRemote(q.Remote); e != nil {
				return "", e
			}
			args = append(args, q.Remote)
			if q.Ref != "" {
				if e := refOK(); e != nil {
					return "", e
				}
				args = append(args, q.Ref)
			}
		}
		return g.Run(args...)
	case "update-from-default":
		state, err := g.State()
		if err != nil {
			return "", err
		}
		if state.DefaultBranch == "" {
			return "", errors.New("the repository default branch could not be determined")
		}
		target := state.DefaultBranch
		if state.RemoteName != "" {
			if _, err := g.Run("fetch", state.RemoteName, "--prune", "--tags"); err != nil {
				return "", err
			}
			target = state.RemoteName + "/" + state.DefaultBranch
		}
		if state.Branch == state.DefaultBranch {
			if state.RemoteName == "" {
				return "Already on the default branch", nil
			}
			return g.Run("pull", "--ff-only", state.RemoteName, state.DefaultBranch)
		}
		if q.Mode == "rebase" {
			return g.Run("rebase", target)
		}
		return g.Run("merge", "--no-edit", target)
	case "push":
		args := []string{"push"}
		if q.Force {
			args = append(args, "--force-with-lease")
		}
		if q.Remote != "" {
			if e := gitx.ValidateRemote(q.Remote); e != nil {
				return "", e
			}
			args = append(args, q.Remote)
		}
		if q.Ref != "" {
			if e := refOK(); e != nil {
				return "", e
			}
			args = append(args, q.Ref)
		}
		return g.Run(args...)
	case "branch-create":
		if e := refOK(); e != nil {
			return "", e
		}
		args := []string{"switch", "-c", q.Ref}
		if q.Target != "" {
			if e := targetOK(); e != nil {
				return "", e
			}
			args = append(args, q.Target)
		}
		return g.Run(args...)
	case "branch-switch":
		if e := refOK(); e != nil {
			return "", e
		}
		if q.Mode != "" && q.Mode != "bring" && q.Mode != "leave" {
			return "", errors.New("invalid branch-switch mode")
		}
		_, remoteErr := g.Run("show-ref", "--verify", "refs/remotes/"+q.Ref)
		return g.SwitchBranch(q.Ref, remoteErr == nil, q.Mode, a.pinnedPaths(g.Dir)...)
	case "checkout-commit":
		if e := refOK(); e != nil {
			return "", e
		}
		if status, err := g.Run("status", "--porcelain"); err != nil || strings.TrimSpace(status) != "" {
			return "", errors.New("commit checkout requires a clean working tree")
		}
		return g.Run("switch", "--detach", q.Ref)
	case "branch-rename":
		if e := refOK(); e != nil {
			return "", e
		}
		return g.Run("branch", "-m", q.Ref)
	case "branch-delete":
		if e := refOK(); e != nil {
			return "", e
		}
		flag := "-d"
		if q.Force {
			flag = "-D"
		}
		return g.Run("branch", flag, q.Ref)
	case "initial-readme":
		current, err := g.WorkingTreeState()
		if err != nil {
			return "", err
		}
		if q.Path != g.Dir || current.Branch != q.Ref || current.Head != "(initial)" || len(current.Files) != 0 {
			return "", errors.New("repository changed, review Changes before committing")
		}
		if _, err := g.Run("var", "GIT_AUTHOR_IDENT"); err != nil {
			return "", err
		}
		f, err := os.OpenFile(filepath.Join(g.Dir, "README.md"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0644)
		if err != nil {
			return "", err
		}
		_, err = fmt.Fprintln(f, "# "+filepath.Base(g.Dir))
		closeErr := f.Close()
		if err != nil || closeErr != nil {
			return "", errors.Join(err, closeErr)
		}
		if _, err := g.Run("add", "--", "README.md"); err != nil {
			return "", err
		}
		return g.Run("commit", "--only", "-m", "Initial commit", "--", "README.md")
	case "branch-publish":
		if e := refOK(); e != nil {
			return "", e
		}
		remote := q.Remote
		if remote == "" {
			remote = "origin"
		}
		if e := gitx.ValidateRemote(remote); e != nil {
			return "", e
		}
		return g.Run("push", "-u", remote, q.Ref)
	case "merge":
		if e := refOK(); e != nil {
			return "", e
		}
		args := []string{"merge"}
		if q.Mode == "squash" {
			args = append(args, "--squash")
		} else if q.Mode == "no-ff" {
			args = append(args, "--no-ff")
		}
		args = append(args, q.Ref)
		return g.Run(args...)
	case "rebase":
		if e := refOK(); e != nil {
			return "", e
		}
		args := []string{"rebase"}
		if q.Mode == "interactive" {
			args = append(args, "-i")
		}
		return g.Run(append(args, q.Ref)...)
	case "operation-continue":
		switch q.Ref {
		case "merge", "rebase", "cherry-pick", "revert":
			return g.Run(q.Ref, "--continue")
		case "bisect":
			return "", errors.New("bisect needs a good or bad decision for the current commit; use the repository terminal")
		default:
			return "", errors.New("unsupported operation type")
		}
	case "operation-abort":
		switch q.Ref {
		case "merge", "rebase", "cherry-pick", "revert":
			return g.Run(q.Ref, "--abort")
		case "bisect":
			return g.Run("bisect", "reset")
		default:
			return "", errors.New("unsupported operation type")
		}
	case "branch-stash-save":
		return g.SaveCurrentBranchStash()
	case "branch-stash-counts":
		branch, err := g.Run("symbolic-ref", "--quiet", "--short", "HEAD")
		if err != nil {
			return "", err
		}
		stashes, err := g.Stashes()
		if err != nil {
			return "", err
		}
		counts := make(map[string]int)
		for _, stash := range stashes {
			if stash.Branch != strings.TrimSpace(branch) {
				continue
			}
			files, err := g.Run("stash", "show", "--name-only", "-z", "--include-untracked", stash.OID)
			if err == nil {
				counts[stash.OID] = strings.Count(files, "\x00")
			}
		}
		data, err := json.Marshal(counts)
		return string(data), err
	case "stash-save":
		args := []string{"stash", "push"}
		if q.KeepIndex {
			args = append(args, "--keep-index")
		}
		if q.IncludeNew {
			args = append(args, "--include-untracked")
		}
		if q.Message != "" {
			args = append(args, "-m", q.Message)
		}
		return g.Run(args...)
	case "stash-apply", "stash-pop", "stash-drop":
		verb := strings.TrimPrefix(q.Name, "stash-")
		if e := stashRefOK(); e != nil {
			return "", e
		}
		return g.Run("stash", verb, q.Ref)
	case "stash-restore":
		if e := stashRefOK(); e != nil {
			return "", e
		}
		return g.RestoreStash(q.Ref, q.Options["stageRestored"] == "true")
	case "stash-merge", "branch-stash-merge":
		if err := stashRefOK(); err != nil {
			return "", err
		}
		oid := q.Options["stashOID"]
		if oid == "" || q.Options["repository"] != g.Dir {
			return "", errors.New("select the stash again before merging")
		}
		stashes, err := g.Stashes()
		if err != nil {
			return "", err
		}
		matched := false
		for _, stash := range stashes {
			if stash.Ref == q.Ref && stash.OID == oid {
				matched = true
				break
			}
		}
		if !matched {
			return "", errors.New("the selected stash changed; review it again")
		}
		if q.Name == "branch-stash-merge" {
			if _, err := g.ManagedBranchStash(q.Ref); err != nil {
				return "", err
			}
		}
		return g.MergeStash(oid)
	case "stash-files":
		if e := stashRefOK(); e != nil {
			return "", e
		}
		return g.Run("stash", "show", "--name-status", "-z", "--include-untracked", q.Ref)
	case "stash-file-preview":
		if err := stashRefOK(); err != nil {
			return "", err
		}
		return g.StashDiff(q.Ref, q.Path, diffContext(q.Options["context"])...)
	case "branch-stash-files":
		if e := stashRefOK(); e != nil {
			return "", e
		}
		if _, err := g.ManagedBranchStash(q.Ref); err != nil {
			return "", err
		}
		return g.Run("stash", "show", "--name-status", "-z", "--include-untracked", q.Ref)
	case "branch-stash-file-preview":
		if err := stashRefOK(); err != nil {
			return "", err
		}
		if _, err := g.ManagedBranchStash(q.Ref); err != nil {
			return "", err
		}
		return g.StashDiff(q.Ref, q.Path, diffContext(q.Options["context"])...)
	case "branch-stash-restore":
		if e := stashRefOK(); e != nil {
			return "", e
		}
		if _, err := g.ManagedBranchStash(q.Ref); err != nil {
			return "", err
		}
		return g.RestoreStash(q.Ref, q.Options["stageRestored"] == "true")
	case "branch-stash-discard":
		if e := stashRefOK(); e != nil {
			return "", e
		}
		if _, err := g.ManagedBranchStash(q.Ref); err != nil {
			return "", err
		}
		return g.Run("stash", "drop", q.Ref)
	case "tag-create":
		if e := refOK(); e != nil {
			return "", e
		}
		args := []string{"tag"}
		if q.Message != "" {
			args = append(args, "-a", q.Ref, "-m", q.Message)
		} else {
			args = append(args, q.Ref)
		}
		if q.Target != "" {
			if e := targetOK(); e != nil {
				return "", e
			}
			args = append(args, q.Target)
		}
		return g.Run(args...)
	case "tag-delete":
		if e := refOK(); e != nil {
			return "", e
		}
		return g.Run("tag", "-d", q.Ref)
	case "tag-push":
		if e := refOK(); e != nil {
			return "", e
		}
		remote := q.Remote
		if remote == "" {
			remote = "origin"
		}
		if e := gitx.ValidateRemote(remote); e != nil {
			return "", e
		}
		return g.Run("push", remote, "refs/tags/"+q.Ref)
	case "remote-add":
		id := q.Options["account"]
		if id != "" {
			remote, err := address(findAccount(a.store.Get(), id), q.Options["owner"], q.Options["repository"])
			if err != nil {
				return "", err
			}
			q.URL = remote
		}
		if e := gitx.ValidateRemote(q.Remote); e != nil {
			return "", e
		}
		if q.URL == "" {
			return "", errors.New("remote URL is required")
		}
		output, err := g.Run("remote", "add", q.Remote, q.URL)
		if err == nil && id != "" {
			err = a.assign(g.Dir, id)
		}
		return output, err
	case "remote-set-url":
		if e := gitx.ValidateRemote(q.Remote); e != nil {
			return "", e
		}
		if q.URL == "" {
			return "", errors.New("remote URL is required")
		}
		return g.Run("remote", "set-url", q.Remote, q.URL)
	case "remote-delete":
		if e := gitx.ValidateRemote(q.Remote); e != nil {
			return "", e
		}
		return g.Run("remote", "remove", q.Remote)
	case "ignore-path":
		if err := gitx.ValidatePath(q.Path); err != nil {
			return "", err
		}
		return a.appendGitignore(g.Dir, "/"+filepath.ToSlash(q.Path))
	case "ignore-extension":
		if err := gitx.ValidatePath(q.Path); err != nil {
			return "", err
		}
		extension := filepath.Ext(q.Path)
		if extension == "" {
			return "", errors.New("the selected path has no file extension")
		}
		return a.appendGitignore(g.Dir, "*"+extension)
	case "worktree-add":
		if q.Path == "" {
			return "", errors.New("worktree path is required")
		}
		args := []string{"worktree", "add"}
		if q.Force {
			args = append(args, "--force")
		}
		if q.Ref != "" {
			if e := refOK(); e != nil {
				return "", e
			}
			if q.Options["newBranch"] == "true" {
				args = append(args, "-b", q.Ref, q.Path)
			} else {
				args = append(args, q.Path, q.Ref)
			}
		} else {
			args = append(args, q.Path)
		}
		return g.Run(args...)
	case "worktree-move":
		if q.Path == "" || q.Target == "" {
			return "", errors.New("source and target paths are required")
		}
		return g.Run("worktree", "move", q.Path, q.Target)
	case "worktree-remove":
		if q.Path == "" {
			return "", errors.New("worktree path is required")
		}
		args := []string{"worktree", "remove"}
		if q.Force {
			args = append(args, "--force")
		}
		args = append(args, q.Path)
		return g.Run(args...)
	case "worktree-prune":
		return g.Run("worktree", "prune", "-v")
	case "undo-commit":
		return g.UndoCommit()
	case "amend-message":
		message := strings.TrimSpace(q.Message)
		if message == "" {
			return "", errors.New("message is required")
		}
		state, err := g.WorkingTreeState()
		if err != nil {
			return "", err
		}
		if q.Options["repository"] != "" && (q.Options["repository"] != g.Dir ||
			q.Options["branch"] != state.Branch || q.Options["head"] != state.Head) {
			return "", errors.New("the branch or repository changed; reopen History and select the commit again")
		}
		if state.Operation != "" {
			return "", errors.New("finish the current Git operation before editing a commit message")
		}
		if q.Ref == "" {
			return g.Run("commit", "--amend", "--only", "-m", message)
		}
		selected, err := g.ResolveCommit(q.Ref)
		if err != nil {
			return "", err
		}
		if selected == state.Head {
			return g.Run("commit", "--amend", "--only", "-m", message)
		}
		return g.RewordCommit(state.Head, state.Branch, selected, message)
	case "revert-commit":
		if e := refOK(); e != nil {
			return "", e
		}
		return g.Run("revert", q.Ref)
	case "cherry-pick":
		if q.Target != "" {
			return g.CherryPickToBranch(q.Ref, q.Target)
		}
		if e := refOK(); e != nil {
			return "", e
		}
		return g.Run("cherry-pick", q.Ref)
	case "reset":
		if e := refOK(); e != nil {
			return "", e
		}
		mode := "--mixed"
		if q.Mode == "soft" || q.Mode == "hard" || q.Mode == "keep" {
			mode = "--" + q.Mode
		}
		return g.Run("reset", mode, q.Ref)
	case "squash-last":
		count, err := strconv.Atoi(q.Mode)
		if err != nil || count < 2 || count > 100 {
			return "", errors.New("squash count must be between 2 and 100")
		}
		if strings.TrimSpace(q.Message) == "" {
			return "", errors.New("new commit message is required")
		}
		if status, err := g.Run("status", "--porcelain"); err != nil || strings.TrimSpace(status) != "" {
			return "", errors.New("commit rewriting requires a clean working tree")
		}
		base := "HEAD~" + strconv.Itoa(count)
		if _, err := g.Run("rev-parse", "--verify", base); err != nil {
			return "", errors.New("the branch does not contain that many parent commits")
		}
		backup := "gitdesk-backup-" + time.Now().Format("20060102-150405.000000000")
		if _, err := g.Run("branch", backup, "HEAD"); err != nil {
			return "", err
		}
		if _, err := g.Run("reset", "--soft", base); err != nil {
			return "", err
		}
		out, err := g.Run("commit", "-m", q.Message)
		if err != nil {
			return "", fmt.Errorf("backup branch %s was created; commit failed: %w", backup, err)
		}
		return out + "\nRecovery branch: " + backup, nil
	case "reorder-commits":
		if len(q.Refs) < 2 || len(q.Refs) > 100 {
			return "", errors.New("provide between 2 and 100 commits in oldest-to-newest replay order")
		}
		for _, ref := range q.Refs {
			if err := gitx.ValidateRef(ref); err != nil {
				return "", err
			}
		}
		if status, err := g.Run("status", "--porcelain"); err != nil || strings.TrimSpace(status) != "" {
			return "", errors.New("commit rewriting requires a clean working tree")
		}
		recent, err := g.Run("rev-list", "--max-count="+strconv.Itoa(len(q.Refs)), "HEAD")
		if err != nil {
			return "", err
		}
		expected := strings.Fields(recent)
		if len(expected) != len(q.Refs) {
			return "", errors.New("provide all recent commits to reorder, without duplicates")
		}
		remaining := make(map[string]bool, len(expected))
		for _, oid := range expected {
			remaining[oid] = true
		}
		refs := make([]string, 0, len(q.Refs))
		for _, ref := range q.Refs {
			oid, err := g.Run("rev-parse", "--verify", ref+"^{commit}")
			if err != nil {
				return "", err
			}
			oid = strings.TrimSpace(oid)
			if !remaining[oid] {
				return "", errors.New("provide each of the most recent commits exactly once")
			}
			delete(remaining, oid)
			refs = append(refs, oid)
		}
		base, err := g.Run("rev-parse", "--verify", "HEAD~"+strconv.Itoa(len(refs)))
		if err != nil {
			return "", errors.New("the oldest replayed commit must have a parent")
		}
		backup := "gitdesk-backup-" + time.Now().Format("20060102-150405.000000000")
		if _, err := g.Run("branch", backup, "HEAD"); err != nil {
			return "", err
		}
		if _, err := g.Run("reset", "--hard", strings.TrimSpace(base)); err != nil {
			return "", err
		}
		args := append([]string{"cherry-pick"}, refs...)
		out, err := g.Run(args...)
		if err != nil {
			return "", fmt.Errorf("backup branch %s was created; resolve or abort the cherry-pick: %w", backup, err)
		}
		return out + "\nRecovery branch: " + backup, nil
	case "submodule-update":
		return g.Run("submodule", "update", "--init", "--recursive")
	case "lfs-pull":
		return g.Run("lfs", "pull")
	case "open-editor":
		return a.launch(g.Dir, a.store.Get().Preferences.Editor, "editor")
	case "open-file-editor":
		if err := gitx.ValidatePath(q.Path); err != nil {
			return "", err
		}
		return a.launchTarget(g.Dir, a.store.Get().Preferences.Editor, "editor", filepath.Join(g.Dir, filepath.Clean(q.Path)))
	case "open-terminal":
		return a.launch(g.Dir, a.store.Get().Preferences.Terminal, "terminal")
	case "open-folder":
		return a.openPath(g.Dir, "file manager")
	case "reveal-file":
		if err := gitx.ValidatePath(q.Path); err != nil {
			return "", err
		}
		return a.openPath(filepath.Dir(filepath.Join(g.Dir, filepath.Clean(q.Path))), "file manager")
	case "open-github-create":
		return a.openURL("https://github.com/new")
	case "open-remote":
		state, err := g.State()
		if err != nil {
			return "", err
		}
		if state.RemoteWebURL == "" {
			return "", errors.New("the current repository does not have a browser-compatible remote URL")
		}
		return a.openURL(state.RemoteWebURL)
	default:
		return "", fmt.Errorf("unsupported action %q", q.Name)
	}
}

func renamedActionPaths(g gitx.Runner, paths []string) ([]string, error) {
	if _, err := gitx.PathsArgs(nil, paths); err != nil {
		return nil, err
	}
	state, err := g.WorkingTreeState()
	if err != nil {
		return nil, err
	}
	selected := make(map[string]bool, len(paths))
	expanded := append([]string(nil), paths...)
	for _, path := range paths {
		selected[path] = true
	}
	for _, file := range state.Files {
		if file.Kind == "renamed" && selected[file.Path] && file.OldPath != "" && !selected[file.OldPath] {
			selected[file.OldPath] = true
			expanded = append(expanded, file.OldPath)
		}
	}
	return expanded, nil
}

func (a *App) discardPaths(g gitx.Runner, paths []string) (string, error) {
	if len(paths) == 0 {
		return "", errors.New("select at least one file")
	}
	tracked := make([]string, 0, len(paths))
	newPaths := make([]string, 0, len(paths))
	trashed := 0
	seen := make(map[string]bool, len(paths))
	for _, item := range paths {
		if filepath.IsAbs(item) || item == "" || strings.ContainsRune(item, '\x00') {
			return "", errors.New("invalid repository path")
		}
		if seen[item] {
			continue
		}
		seen[item] = true
		if _, err := g.Run("cat-file", "-e", "HEAD:"+item); err == nil {
			tracked = append(tracked, item)
			continue
		}
		if _, err := os.Lstat(filepath.Join(g.Dir, filepath.Clean(item))); err == nil {
			if err := moveToTrash(g.Dir, item); err != nil {
				return "", err
			}
			trashed++
		}
		newPaths = append(newPaths, item)
	}
	if len(tracked) > 0 {
		args, _ := gitx.PathsArgs([]string{"restore", "--source=HEAD", "--staged", "--worktree"}, tracked)
		if _, err := g.Run(args...); err != nil {
			return "", err
		}
	}
	if len(newPaths) > 0 {
		args, _ := gitx.PathsArgs([]string{"rm", "--cached", "-r", "--ignore-unmatch"}, newPaths)
		if _, err := g.Run(args...); err != nil {
			return "", err
		}
	}
	return fmt.Sprintf("Restored %d tracked and moved %d untracked path(s) to Trash", len(tracked), trashed), nil
}

func moveToTrash(root, relative string) error {
	clean := filepath.Clean(relative)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return errors.New("refusing to trash a path outside the repository")
	}
	source := filepath.Join(root, clean)
	rel, err := filepath.Rel(root, source)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return errors.New("refusing to trash a path outside the repository")
	}
	if _, err := os.Lstat(source); err != nil {
		return err
	}
	dataHome := os.Getenv("XDG_DATA_HOME")
	if !filepath.IsAbs(dataHome) {
		home, err := os.UserHomeDir()
		if err != nil {
			return err
		}
		dataHome = filepath.Join(home, ".local", "share")
	}
	filesDir := filepath.Join(dataHome, "Trash", "files")
	infoDir := filepath.Join(dataHome, "Trash", "info")
	if err := os.MkdirAll(filesDir, 0o700); err != nil {
		return err
	}
	if err := os.MkdirAll(infoDir, 0o700); err != nil {
		return err
	}
	base := filepath.Base(source)
	destination := filepath.Join(filesDir, base)
	for index := 1; ; index++ {
		_, err := os.Lstat(destination)
		if errors.Is(err, os.ErrNotExist) {
			break
		}
		if err != nil {
			return err
		}
		destination = filepath.Join(filesDir, fmt.Sprintf("%s.%d", base, index))
	}
	if err := os.Rename(source, destination); err != nil {
		return fmt.Errorf("could not move %s to Trash: %w", relative, err)
	}
	info := "[Trash Info]\nPath=" + url.PathEscape(source) + "\nDeletionDate=" + time.Now().Format("2006-01-02T15:04:05") + "\n"
	if err := os.WriteFile(filepath.Join(infoDir, filepath.Base(destination)+".trashinfo"), []byte(info), 0o600); err != nil {
		_ = os.Rename(destination, source)
		return err
	}
	return nil
}

func (a *App) appendGitignore(root, pattern string) (string, error) {
	pattern = strings.TrimSpace(pattern)
	if pattern == "" || strings.ContainsAny(pattern, "\x00\r\n") {
		return "", errors.New("invalid ignore pattern")
	}
	path := filepath.Join(root, ".gitignore")
	contents, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	for _, line := range strings.Split(string(contents), "\n") {
		if strings.TrimSpace(line) == pattern {
			return "Ignore rule already exists: " + pattern, nil
		}
	}
	prefix := ""
	if len(contents) > 0 && !bytes.HasSuffix(contents, []byte("\n")) {
		prefix = "\n"
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return "", err
	}
	defer file.Close()
	if _, err := file.WriteString(prefix + pattern + "\n"); err != nil {
		return "", err
	}
	return "Added to .gitignore: " + pattern, nil
}

func hasConflictMarkers(contents []byte) bool {
	return bytes.Contains(contents, []byte("<<<<<<< ")) &&
		bytes.Contains(contents, []byte("\n=======\n")) &&
		bytes.Contains(contents, []byte("\n>>>>>>> "))
}

func (a *App) openPath(path, label string) (string, error) {
	cmd := exec.Command("xdg-open", path)
	if err := cmd.Start(); err != nil {
		return "", err
	}
	return "Opened " + label, nil
}

func (a *App) openURL(value string) (string, error) {
	parsed, err := url.Parse(value)
	if err != nil || (parsed.Scheme != "https" && parsed.Scheme != "http") || parsed.Host == "" {
		return "", errors.New("invalid browser URL")
	}
	cmd := exec.Command("xdg-open", value)
	if err := cmd.Start(); err != nil {
		return "", err
	}
	return "Opened " + parsed.Host, nil
}

func (a *App) launch(dir, configured, kind string) (string, error) {
	return a.launchTarget(dir, configured, kind, dir)
}

func (a *App) launchTarget(dir, configured, kind, target string) (string, error) {
	commands := []string{}
	if configured != "" {
		commands = append(commands, configured)
	}
	if kind == "editor" {
		commands = append(commands, "code", "codium", "gedit")
	} else {
		commands = append(commands, "x-terminal-emulator", "gnome-terminal", "konsole")
	}
	for _, candidate := range commands {
		parts := strings.Fields(candidate)
		if len(parts) == 0 {
			continue
		}
		if _, err := exec.LookPath(parts[0]); err != nil {
			continue
		}
		args := append([]string(nil), parts[1:]...)
		if kind == "terminal" {
			switch filepath.Base(parts[0]) {
			case "gnome-terminal", "x-terminal-emulator":
				args = append(args, "--working-directory="+dir)
			case "konsole":
				args = append(args, "--workdir", dir)
			default:
				args = append(args, dir)
			}
		} else {
			args = append(args, target)
		}
		cmd := exec.Command(parts[0], args...)
		cmd.Dir = dir
		if err := cmd.Start(); err == nil {
			return "Opened " + kind, nil
		}
	}
	return "", fmt.Errorf("no %s command was found; configure one in Settings", kind)
}

func (a *App) preferences(w http.ResponseWriter, r *http.Request) {
	var p store.Preferences
	if !decode(w, r, &p) {
		return
	}
	if err := a.store.SetPreferences(p); err != nil {
		writeError(w, 500, err.Error(), "CONFIG")
		return
	}
	writeJSON(w, 200, p)
}

func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, 8<<20)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(v); err != nil {
		writeError(w, 400, "invalid request: "+err.Error(), "JSON")
		return false
	}
	return true
}

func writeJSON(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(envelope{OK: true, Data: data})
}

func writeError(w http.ResponseWriter, status int, message, code string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(envelope{OK: false, Error: message, Code: code})
}

func writeErrorDetails(w http.ResponseWriter, status int, message, code string, details any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(envelope{OK: false, Error: message, Code: code, Details: details})
}

func writeDiffError(w http.ResponseWriter, err error) {
	if errors.Is(err, gitx.ErrDiffPreviewLimit) {
		writeJSON(w, http.StatusOK, map[string]string{"diff": "", "notice": err.Error()})
		return
	}
	writeGitError(w, err)
}

func writeGitError(w http.ResponseWriter, err error) {
	if gitx.IsIndexLockError(err) {
		writeError(w, http.StatusConflict, "Git cannot update this repository because index.lock already exists. GitDesk can inspect the lock and remove it only when it is stale.", "GIT_INDEX_LOCK")
		return
	}
	status := 400
	code := "GIT"
	var gitErr *gitx.Error
	if errors.As(err, &gitErr) {
		if len(gitErr.Args) > 0 {
			switch gitErr.Args[0] {
			case "pull", "push", "fetch", "clone":
				msg := strings.ToLower(gitErr.Stderr)
				if gitErr.Args[0] == "push" && (strings.Contains(msg, "repository not found") ||
					strings.Contains(msg, "returned error: 404") ||
					(strings.Contains(msg, "fatal: repository '") && strings.Contains(msg, "' not found"))) {
					writeError(w, 409, "The destination repository is missing or inaccessible.", "GIT_PUSH_REPOSITORY_UNAVAILABLE")
					return
				}
				if strings.Contains(msg, "authentication failed") || strings.Contains(msg, "permission denied (publickey") || strings.Contains(msg, "terminal prompts disabled") {
					writeError(w, 409, "Check your Git account and repository access.", "GIT_REMOTE_AUTH")
					return
				}
			}
		}
		if gitErr.Code == 128 {
			status = 409
		}
		if isNonFastForwardPushError(gitErr) {
			status = http.StatusConflict
			code = "GIT_PUSH_REJECTED_NON_FAST_FORWARD"
		}
		if isMissingPushSourceError(gitErr) {
			status = http.StatusConflict
			code = "GIT_PUSH_NO_SOURCE"
		}
		if tags, remote, ok := fetchTagConflicts(gitErr); ok {
			writeErrorDetails(w, http.StatusConflict,
				"The remote contains tags that differ from your local tags.",
				"GIT_FETCH_TAG_CONFLICT", map[string]any{"remote": remote, "tags": tags})
			return
		}
		if code, message := classifyFetchError(gitErr); code != "" {
			writeError(w, http.StatusConflict, message, code)
			return
		}
	}
	writeError(w, status, err.Error(), code)
}

func classifyFetchError(err *gitx.Error) (string, string) {
	if err == nil || len(err.Args) == 0 || err.Args[0] != "fetch" {
		return "", ""
	}
	message := strings.ToLower(err.Stderr)
	switch {
	case strings.Contains(message, "authentication failed"),
		strings.Contains(message, "could not read username"),
		strings.Contains(message, "terminal prompts disabled"),
		strings.Contains(message, "invalid username or password"),
		strings.Contains(message, "http 401"), strings.Contains(message, "http 403"):
		return "GIT_FETCH_AUTH", "Fetch needs authentication. Check the remote credentials or credential helper, then try again."
	case strings.Contains(message, "repository not found"),
		strings.Contains(message, "does not appear to be a git repository"),
		strings.Contains(message, "no such remote"),
		strings.Contains(message, "returned error: 404"),
		strings.Contains(message, "could not read from remote repository"):
		return "GIT_FETCH_REMOTE", "The configured fetch remote could not be found. Check the repository URL and remote name."
	case strings.Contains(message, "could not resolve host"),
		strings.Contains(message, "failed to connect"),
		strings.Contains(message, "connection timed out"),
		strings.Contains(message, "network is unreachable"),
		strings.Contains(message, "connection reset"):
		return "GIT_FETCH_NETWORK", "Git could not reach the remote. Check your network connection and try again."
	case strings.Contains(message, "cannot lock ref"),
		strings.Contains(message, "unable to update local ref"),
		strings.Contains(message, "cannot update the ref"):
		return "GIT_FETCH_REF_LOCK", "Git could not update a local reference. Refresh the repository and retry; another Git process or a stale ref may be blocking it."
	default:
		return "GIT_FETCH_FAILED", "Git could not complete the fetch. Review the repository state and try again."
	}
}

func fetchTagConflicts(err *gitx.Error) ([]string, string, bool) {
	if err == nil || len(err.Args) == 0 || err.Args[0] != "fetch" {
		return nil, "", false
	}
	message := strings.ToLower(err.Stderr)
	if !strings.Contains(message, "would clobber existing tag") {
		return nil, "", false
	}
	remote := ""
	for _, arg := range err.Args[1:] {
		if arg != "--progress" && !strings.HasPrefix(arg, "-") {
			remote = arg
			break
		}
	}
	if remote == "" {
		remote = "origin"
	}
	var tags []string
	for _, line := range strings.Split(err.Stderr, "\n") {
		line = strings.TrimSpace(line)
		if !strings.Contains(line, "would clobber existing tag") {
			continue
		}
		// Typical Git output: ! [rejected] TAG -> TAG (would clobber existing tag)
		if start := strings.Index(line, "] "); start >= 0 {
			value := strings.TrimSpace(line[start+2:])
			if arrow := strings.Index(value, " -> "); arrow >= 0 {
				value = strings.TrimSpace(value[:arrow])
			}
			if value != "" && !containsString(tags, value) {
				tags = append(tags, value)
			}
		}
	}
	return tags, remote, len(tags) > 0
}

func containsString(items []string, value string) bool {
	for _, item := range items {
		if item == value {
			return true
		}
	}
	return false
}

func validTagName(tag string) bool {
	return tag != "" && !strings.HasPrefix(tag, "-") &&
		!strings.ContainsAny(tag, "\x00\r\n \t") &&
		!strings.Contains(tag, "..") && !strings.Contains(tag, "@{")
}

func isNonFastForwardPushError(err *gitx.Error) bool {
	if err == nil || len(err.Args) == 0 || err.Args[0] != "push" {
		return false
	}
	message := strings.ToLower(err.Stderr)
	if !strings.Contains(message, "rejected") {
		return false
	}
	return strings.Contains(message, "non-fast-forward") ||
		strings.Contains(message, "fetch first") ||
		strings.Contains(message, "tip of your current branch is behind")
}

func isMissingPushSourceError(err *gitx.Error) bool {
	if err == nil || len(err.Args) == 0 || err.Args[0] != "push" {
		return false
	}
	return strings.Contains(strings.ToLower(err.Stderr), "src refspec") &&
		strings.Contains(strings.ToLower(err.Stderr), "does not match any")
}

func sortedKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
