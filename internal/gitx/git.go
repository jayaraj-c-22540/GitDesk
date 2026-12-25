package gitx

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const maxOutput = 24 << 20

type Error struct {
	Args   []string `json:"args"`
	Code   int      `json:"code"`
	Stderr string   `json:"stderr"`
}

func (e *Error) Error() string {
	if e.Stderr != "" {
		return strings.TrimSpace(e.Stderr)
	}
	return fmt.Sprintf("git exited with status %d", e.Code)
}

type Runner struct {
	AccountHost, AccountUser, AccountHelper string
	Dir                                     string
	Progress                                func(string)
	environment                             []string
}

func IsRepository(path string) (string, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(abs)
	if err != nil || !info.IsDir() {
		return "", errors.New("repository directory does not exist")
	}
	r := Runner{Dir: abs}
	out, err := r.Run("rev-parse", "--show-toplevel")
	if err != nil {
		return "", errors.New("the selected folder is not a Git repository")
	}
	root := strings.TrimSpace(out)
	if root == "" {
		return "", errors.New("Git did not return a repository root")
	}
	return filepath.Clean(root), nil
}

func (r Runner) Run(args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	return r.runContext(ctx, nil, args...)
}

func (r Runner) RunInput(input []byte, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	return r.runContext(ctx, input, args...)
}

func (r Runner) runContext(ctx context.Context, input []byte, args ...string) (string, error) {
	return r.runCommand(ctx, input, false, args...)
}

func (r Runner) runDiff(args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	return r.runCommand(ctx, nil, true, args...)
}

func (r Runner) runCommand(ctx context.Context, input []byte, preview bool, args ...string) (string, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	if r.Progress != nil && len(args) > 0 {
		switch args[0] {
		case "clone", "fetch", "pull", "push":
			if len(args) < 2 || args[1] != "--progress" {
				args = append([]string{args[0], "--progress"}, args[1:]...)
			}
			r.Progress("Connecting to remote (authentication may be required)…")
		}
	}
	command := args
	if r.AccountHost != "" {
		prefix := "credential.https://" + r.AccountHost + "."
		command = append([]string{"-c", prefix + "username=" + r.AccountUser, "-c", prefix + "helper=", "-c", prefix + "helper=" + r.AccountHelper}, args...)
	}
	cmd := exec.CommandContext(ctx, "git", command...)
	cmd.WaitDelay = time.Second
	cmd.Dir = r.Dir
	cmd.Env = append(
		os.Environ(),
		"GIT_TERMINAL_PROMPT=0",
		"GIT_EDITOR=true",
		"GIT_MERGE_AUTOEDIT=no",
		"GIT_PAGER=cat",
		"LC_ALL=C",
		"LANG=C",
	)
	cmd.Env = append(cmd.Env, r.environment...)
	if input != nil {
		cmd.Stdin = bytes.NewReader(input)
	}
	var stdout, stderr limitedBuffer
	stdout.limit = maxOutput
	stderr.limit = maxOutput
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	var patch diffPreview
	if preview {
		patch.cancel = cancel
		cmd.Stdout = &patch
	}
	if r.Progress != nil {
		cmd.Stderr = &progressWriter{log: &stderr, update: r.Progress}
	}
	err := cmd.Run()
	if preview {
		if patch.exceeded || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return "", ErrDiffPreviewLimit
		}
		stdout.buffer = patch.buffer
	}
	if ctx.Err() != nil {
		return stdout.buffer.String(), errors.New("git command timed out")
	}
	if err != nil {
		code := -1
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			code = exitErr.ExitCode()
		}
		return stdout.buffer.String(), &Error{Args: append([]string(nil), args...), Code: code, Stderr: stderr.buffer.String()}
	}
	return stdout.buffer.String(), nil
}

type limitedBuffer struct {
	buffer bytes.Buffer
	limit  int
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if b.buffer.Len()+len(p) > b.limit {
		keep := b.limit - b.buffer.Len()
		if keep > 0 {
			_, _ = b.buffer.Write(p[:keep])
		}
		return len(p), nil
	}
	return b.buffer.Write(p)
}

type FileStatus struct {
	Path       string `json:"path"`
	OldPath    string `json:"oldPath,omitempty"`
	Index      string `json:"index"`
	Worktree   string `json:"worktree"`
	Kind       string `json:"kind"`
	Conflicted bool   `json:"conflicted"`
}

type BranchInfo struct {
	Name     string `json:"name"`
	Current  bool   `json:"current"`
	Remote   bool   `json:"remote"`
	Upstream string `json:"upstream,omitempty"`
	Ahead    int    `json:"ahead"`
	Behind   int    `json:"behind"`
	OID      string `json:"oid"`
}

type RemoteInfo struct {
	Name  string `json:"name"`
	Fetch string `json:"fetch"`
	Push  string `json:"push"`
}

type TagInfo struct {
	Name    string `json:"name"`
	OID     string `json:"oid"`
	Subject string `json:"subject"`
	Date    string `json:"date"`
}

type StashInfo struct {
	Index   int    `json:"index"`
	Ref     string `json:"ref"`
	OID     string `json:"oid"`
	Subject string `json:"subject"`
	Date    string `json:"date"`
	Branch  string `json:"branch,omitempty"`
	Auto    bool   `json:"auto"`
}

type WorktreeInfo struct {
	Path     string `json:"path"`
	HEAD     string `json:"head"`
	Branch   string `json:"branch,omitempty"`
	Bare     bool   `json:"bare"`
	Detached bool   `json:"detached"`
	Locked   string `json:"locked,omitempty"`
}

type RepositoryState struct {
	Path           string         `json:"path"`
	Name           string         `json:"name"`
	Branch         string         `json:"branch"`
	Head           string         `json:"head"`
	Upstream       string         `json:"upstream,omitempty"`
	UpstreamGone   bool           `json:"upstreamGone"`
	DefaultBranch  string         `json:"defaultBranch,omitempty"`
	RemoteName     string         `json:"remoteName,omitempty"`
	RemoteURL      string         `json:"remoteUrl,omitempty"`
	RemoteWebURL   string         `json:"remoteWebUrl,omitempty"`
	Provider       string         `json:"provider,omitempty"`
	Ahead          int            `json:"ahead"`
	Behind         int            `json:"behind"`
	Operation      string         `json:"operation,omitempty"`
	Fingerprint    string         `json:"fingerprint"`
	Files          []FileStatus   `json:"files"`
	Branches       []BranchInfo   `json:"branches"`
	Remotes        []RemoteInfo   `json:"remotes"`
	Tags           []TagInfo      `json:"tags"`
	Stashes        []StashInfo    `json:"stashes"`
	Worktrees      []WorktreeInfo `json:"worktrees"`
	StagedCount    int            `json:"stagedCount"`
	UnstagedCount  int            `json:"unstagedCount"`
	UntrackedCount int            `json:"untrackedCount"`
	ConflictCount  int            `json:"conflictCount"`
	HasGitLFS      bool           `json:"hasGitLFS"`
	HasChanges     bool           `json:"hasChanges"`
	CanUndoCommit  bool           `json:"canUndoCommit"`
}

func emptyRepositoryState(dir string) RepositoryState {
	return RepositoryState{
		Path:      dir,
		Name:      filepath.Base(dir),
		Files:     []FileStatus{},
		Branches:  []BranchInfo{},
		Remotes:   []RemoteInfo{},
		Tags:      []TagInfo{},
		Stashes:   []StashInfo{},
		Worktrees: []WorktreeInfo{},
	}
}

// WorkingTreeState reads only Git's porcelain status and operation markers.
// It intentionally skips branches, remotes, tags, stashes, worktrees and LFS
// discovery so index-only actions can update the changes list without the
// latency of rebuilding all repository metadata.
func (r Runner) WorkingTreeState() (RepositoryState, error) {
	state := emptyRepositoryState(r.Dir)
	status, err := r.Run("status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all")
	if err != nil {
		return state, err
	}
	parseStatus(status, &state)
	state.Operation = detectOperation(r.Dir)
	state.Fingerprint, err = r.statusFingerprint(status, state.Operation, state.Files)
	if err != nil {
		return state, err
	}
	state.HasChanges = len(state.Files) > 0
	for _, file := range state.Files {
		if file.Conflicted {
			state.ConflictCount++
		}
		if file.Kind == "untracked" {
			state.UntrackedCount++
		}
		if file.Index != "" && file.Index != "." && file.Index != " " && file.Index != "?" {
			state.StagedCount++
		}
		if file.Worktree != "" && file.Worktree != "." && file.Worktree != " " {
			state.UnstagedCount++
		}
	}
	return state, nil
}

func (r Runner) State() (RepositoryState, error) {
	state, err := r.WorkingTreeState()
	if err != nil {
		return state, err
	}

	// Repository metadata is independent and can be collected concurrently.
	// This keeps refreshes responsive in repositories with many tags or
	// worktrees while preserving the same best-effort behavior as before.
	var branches []BranchInfo
	var remotes []RemoteInfo
	var tags []TagInfo
	var stashes []StashInfo
	var worktrees []WorktreeInfo
	var wg sync.WaitGroup
	wg.Add(5)
	go func() { defer wg.Done(); branches, _ = r.Branches() }()
	go func() { defer wg.Done(); remotes, _ = r.Remotes() }()
	go func() { defer wg.Done(); tags, _ = r.Tags() }()
	go func() { defer wg.Done(); stashes, _ = r.Stashes() }()
	go func() { defer wg.Done(); worktrees, _ = r.Worktrees() }()
	wg.Wait()
	state.Branches = branches
	state.Remotes = remotes
	state.Tags = tags
	state.Stashes = stashes
	state.Worktrees = worktrees
	state.RemoteName, state.RemoteURL = PrimaryRemote(state.Upstream, remotes)
	state.RemoteWebURL, state.Provider = RemoteWebURL(state.RemoteURL)
	state.DefaultBranch = r.DefaultBranch(state.RemoteName, branches)
	if _, err := os.Stat(filepath.Join(r.Dir, ".gitattributes")); err == nil {
		text, _ := os.ReadFile(filepath.Join(r.Dir, ".gitattributes"))
		state.HasGitLFS = bytes.Contains(text, []byte("filter=lfs"))
	}
	state.CanUndoCommit = r.CanUndoCommit(state)
	return state, nil
}

func (r Runner) statusFingerprint(status, operation string, files []FileStatus) (string, error) {
	sum := sha256.New()
	_, _ = sum.Write([]byte(status + "\x00" + operation))
	// Porcelain records do not change when an already-dirty file is edited
	// again. Stat only dirty paths to detect edits without reading whole files.
	for _, file := range files {
		info, err := os.Lstat(filepath.Join(r.Dir, file.Path))
		if errors.Is(err, os.ErrNotExist) {
			_, _ = fmt.Fprintf(sum, "\x00%s:missing", file.Path)
			continue
		}
		if err != nil {
			return "", fmt.Errorf("inspect changed file %q: %w", file.Path, err)
		}
		_, _ = fmt.Fprintf(sum, "\x00%s:%d:%d:%d", file.Path, info.Size(), info.Mode(), info.ModTime().UnixNano())
	}
	return fmt.Sprintf("%x", sum.Sum(nil)), nil
}

// Fingerprint returns a cheap working-tree token used by the UI to detect
// changes made by an editor without rebuilding all repository metadata.
func (r Runner) Fingerprint() (string, error) {
	state, err := r.WorkingTreeState()
	return state.Fingerprint, err
}

func parseStatus(raw string, state *RepositoryState) {
	parts := strings.Split(raw, "\x00")
	hasBranchAB := false
	for i := 0; i < len(parts); i++ {
		line := parts[i]
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "# ") {
			fields := strings.Fields(line)
			if len(fields) >= 3 {
				switch fields[1] {
				case "branch.oid":
					state.Head = fields[2]
				case "branch.head":
					state.Branch = fields[2]
				case "branch.upstream":
					state.Upstream = fields[2]
				case "branch.ab":
					hasBranchAB = true
					state.Ahead, _ = strconv.Atoi(strings.TrimPrefix(fields[2], "+"))
					state.Behind, _ = strconv.Atoi(strings.TrimPrefix(fields[3], "-"))
				}
			}
			continue
		}
		if strings.HasPrefix(line, "? ") {
			state.Files = append(state.Files, FileStatus{Path: line[2:], Worktree: "?", Kind: "untracked"})
			continue
		}
		if strings.HasPrefix(line, "! ") {
			continue
		}
		if strings.HasPrefix(line, "u ") {
			fields := strings.SplitN(line, " ", 11)
			if len(fields) == 11 && len(fields[1]) >= 2 {
				xy := fields[1]
				state.Files = append(state.Files, FileStatus{Path: fields[10], Index: string(xy[0]), Worktree: string(xy[1]), Kind: "conflicted", Conflicted: true})
			}
			continue
		}
		if strings.HasPrefix(line, "1 ") {
			// Porcelain-v2 type-1 records have eight metadata fields followed by
			// the path. Limit the split to nine fields so every space in the path
			// remains part of the final field.
			fields := strings.SplitN(line, " ", 9)
			if len(fields) != 9 || len(fields[1]) < 2 {
				continue
			}
			xy := fields[1]
			item := FileStatus{
				Path:     fields[8],
				Index:    string(xy[0]),
				Worktree: string(xy[1]),
			}
			item.Kind = statusKind(item.Index, item.Worktree)
			item.Conflicted = strings.ContainsAny(xy, "U") || xy == "AA" || xy == "DD"
			state.Files = append(state.Files, item)
			continue
		}
		if strings.HasPrefix(line, "2 ") {
			// Type-2 rename/copy records contain one additional score field and
			// are followed by the original path as the next NUL-delimited record.
			fields := strings.SplitN(line, " ", 10)
			if len(fields) != 10 || len(fields[1]) < 2 {
				continue
			}
			xy := fields[1]
			item := FileStatus{
				Path:     fields[9],
				Index:    string(xy[0]),
				Worktree: string(xy[1]),
			}
			if i+1 < len(parts) {
				i++
				item.OldPath = parts[i]
			}
			item.Kind = statusKind(item.Index, item.Worktree)
			item.Conflicted = strings.ContainsAny(xy, "U") || xy == "AA" || xy == "DD"
			state.Files = append(state.Files, item)
		}
	}
	// Porcelain v2 still prints branch.upstream when the configured tracking
	// ref has been deleted, but omits branch.ab because there is no commit to
	// compare against. Preserve that distinction so the UI can offer to
	// publish the branch instead of incorrectly reporting it as up to date.
	state.UpstreamGone = state.Upstream != "" && !hasBranchAB
}

func statusKind(index, worktree string) string {
	x := worktree
	if x == "." || x == " " {
		x = index
	}
	switch x {
	case "A", "?":
		return "added"
	case "D":
		return "deleted"
	case "R":
		return "renamed"
	case "C":
		return "copied"
	case "T":
		return "typechange"
	default:
		return "modified"
	}
}

func detectOperation(root string) string {
	gitDir := filepath.Join(root, ".git")
	if text, err := os.ReadFile(gitDir); err == nil && strings.HasPrefix(string(text), "gitdir: ") {
		gitDir = strings.TrimSpace(strings.TrimPrefix(string(text), "gitdir: "))
		if !filepath.IsAbs(gitDir) {
			gitDir = filepath.Join(root, gitDir)
		}
		gitDir = filepath.Clean(gitDir)
	}
	checks := []struct{ name, marker string }{{"rebase", "rebase-merge"}, {"rebase", "rebase-apply"}, {"merge", "MERGE_HEAD"}, {"cherry-pick", "CHERRY_PICK_HEAD"}, {"revert", "REVERT_HEAD"}, {"bisect", "BISECT_LOG"}}
	for _, check := range checks {
		if _, err := os.Stat(filepath.Join(gitDir, check.marker)); err == nil {
			return check.name
		}
	}
	return ""
}

func (r Runner) Branches() ([]BranchInfo, error) {
	out, err := r.Run("for-each-ref", "--sort=-committerdate", "--format=%(refname:short)%00%(HEAD)%00%(upstream:short)%00%(upstream:track)%00%(objectname)%00%(refname)%00", "refs/heads", "refs/remotes")
	if err != nil {
		return nil, err
	}
	items := []BranchInfo{}
	fields := strings.Split(out, "\x00")
	for i := 0; i+5 < len(fields); i += 6 {
		name := strings.TrimLeft(fields[i], "\r\n")
		fullRef := strings.TrimSpace(fields[i+5])
		// Some Git versions shorten refs/remotes/origin/HEAD to just "origin".
		// Check the full reference as well so the symbolic remote HEAD never
		// appears as a branch the user can switch to or track.
		if name == "" || strings.HasSuffix(name, "/HEAD") || strings.HasSuffix(fullRef, "/HEAD") {
			continue
		}
		b := BranchInfo{Name: name, Current: strings.TrimSpace(fields[i+1]) == "*", Upstream: fields[i+2], OID: strings.TrimSpace(fields[i+4])}
		b.Remote = strings.HasPrefix(fullRef, "refs/remotes/")
		track := fields[i+3]
		for _, token := range strings.Fields(strings.NewReplacer("[", "", "]", "", ",", "").Replace(track)) {
			if token == "ahead" || token == "behind" {
				continue
			}
			if n, e := strconv.Atoi(token); e == nil {
				if strings.Contains(track, "ahead "+token) {
					b.Ahead = n
				}
				if strings.Contains(track, "behind "+token) {
					b.Behind = n
				}
			}
		}
		items = append(items, b)
	}
	return items, nil
}

func (r Runner) Remotes() ([]RemoteInfo, error) {
	out, err := r.Run("remote")
	if err != nil {
		return nil, err
	}
	items := []RemoteInfo{}
	for _, name := range strings.Fields(out) {
		fetch, _ := r.Run("remote", "get-url", name)
		push, _ := r.Run("remote", "get-url", "--push", name)
		items = append(items, RemoteInfo{Name: name, Fetch: strings.TrimSpace(fetch), Push: strings.TrimSpace(push)})
	}
	return items, nil
}

func PrimaryRemote(upstream string, remotes []RemoteInfo) (string, string) {
	name := ""
	if upstream != "" {
		name, _, _ = strings.Cut(upstream, "/")
	}
	if name == "" {
		for _, remote := range remotes {
			if remote.Name == "origin" {
				name = remote.Name
				break
			}
		}
	}
	if name == "" && len(remotes) > 0 {
		name = remotes[0].Name
	}
	for _, remote := range remotes {
		if remote.Name == name {
			return name, remote.Fetch
		}
	}
	return name, ""
}

// DefaultBranch discovers the remote default branch when possible and falls
// back to the conventional local main/master names.
func (r Runner) DefaultBranch(remote string, branches []BranchInfo) string {
	if remote != "" {
		if out, err := r.Run("symbolic-ref", "--quiet", "--short", "refs/remotes/"+remote+"/HEAD"); err == nil {
			name := strings.TrimSpace(out)
			if value := strings.TrimPrefix(name, remote+"/"); value != "" && value != name {
				return value
			}
		}
	}
	for _, preferred := range []string{"main", "master"} {
		for _, branch := range branches {
			if !branch.Remote && branch.Name == preferred {
				return preferred
			}
		}
	}
	for _, branch := range branches {
		if branch.Current && !branch.Remote {
			return branch.Name
		}
	}
	return ""
}

// RemoteWebURL converts common HTTPS, SSH, git, and SCP-style remote URLs to
// a browser URL. Local filesystem remotes intentionally return an empty URL.
func RemoteWebURL(raw string) (string, string) {
	value := strings.TrimSpace(raw)
	if value == "" || strings.HasPrefix(value, "/") || strings.HasPrefix(value, "./") || strings.HasPrefix(value, "../") || strings.HasPrefix(value, "file://") {
		return "", ""
	}

	host := ""
	path := ""
	if strings.Contains(value, "://") {
		parsed, err := url.Parse(value)
		if err != nil || parsed.Hostname() == "" {
			return "", ""
		}
		host = parsed.Hostname()
		path = strings.TrimPrefix(parsed.Path, "/")
	} else if at := strings.LastIndex(value, "@"); at >= 0 {
		rest := value[at+1:]
		if colon := strings.Index(rest, ":"); colon > 0 {
			host = rest[:colon]
			path = strings.TrimPrefix(rest[colon+1:], "/")
		}
	}
	if host == "" || path == "" {
		return "", ""
	}
	path = strings.TrimSuffix(strings.TrimSuffix(path, "/"), ".git")
	if path == "" {
		return "", ""
	}
	provider := "git"
	lowerHost := strings.ToLower(host)
	switch {
	case strings.Contains(lowerHost, "github"):
		provider = "github"
	case strings.Contains(lowerHost, "gitlab"):
		provider = "gitlab"
	case strings.Contains(lowerHost, "bitbucket"):
		provider = "bitbucket"
	}
	return "https://" + host + "/" + path, provider
}

func (r Runner) Tags() ([]TagInfo, error) {
	out, err := r.Run("for-each-ref", "--sort=-creatordate", "--format=%(refname:short)%00%(objectname)%00%(subject)%00%(creatordate:iso-strict)%00", "refs/tags")
	if err != nil {
		return nil, err
	}
	items := []TagInfo{}
	f := strings.Split(out, "\x00")
	for i := 0; i+3 < len(f); i += 4 {
		name := strings.TrimLeft(f[i], "\r\n")
		if name != "" {
			items = append(items, TagInfo{Name: name, OID: f[i+1], Subject: f[i+2], Date: strings.TrimSpace(f[i+3])})
		}
	}
	return items, nil
}

func (r Runner) Stashes() ([]StashInfo, error) {
	out, err := r.Run("stash", "list", "-z", "--format=%gd%x00%gs%x00%cI%x00%H")
	if err != nil {
		return []StashInfo{}, nil
	}
	items := []StashInfo{}
	f := strings.Split(out, "\x00")
	for i := 0; i+3 < len(f); i += 4 {
		if f[i] == "" {
			continue
		}
		n := strings.TrimSuffix(strings.TrimPrefix(f[i], "stash@{"), "}")
		idx, _ := strconv.Atoi(n)
		branch, auto := stashBranch(f[i+1])
		items = append(items, StashInfo{Index: idx, Ref: f[i], Subject: f[i+1], Date: strings.TrimSpace(f[i+2]), Branch: branch, Auto: auto, OID: f[i+3]})
	}
	return items, nil
}

const autoStashPrefix = "GitDesk branch stash: "

func stashBranch(subject string) (string, bool) {
	for _, prefix := range []string{"On ", "WIP on "} {
		if strings.HasPrefix(subject, prefix) {
			branch, rest, ok := strings.Cut(strings.TrimPrefix(subject, prefix), ": ")
			if !ok {
				return "", false
			}
			if strings.HasPrefix(rest, autoStashPrefix) {
				return strings.TrimPrefix(rest, autoStashPrefix), true
			}
			return branch, false
		}
	}
	return "", false
}

// CanUndoCommit reports whether HEAD contains a local commit which has not
// reached a remote-tracking ref. When an upstream exists, the ahead count is
// authoritative. For an unpublished branch, commits inherited from a remote
// base are still published and must not be rewritten by the Undo command.
func (r Runner) CanUndoCommit(state RepositoryState) bool {
	if state.Head == "" || state.Head == "(initial)" || state.Branch == "" || state.Branch == "(detached)" {
		return false
	}
	if state.Upstream != "" {
		return state.Ahead > 0
	}
	out, err := r.Run("for-each-ref", "--format=%(refname)", "--contains", state.Head, "refs/remotes")
	if err != nil {
		// Be conservative when publication status cannot be proven. Revert is
		// always safer than accidentally rewriting a published commit.
		return false
	}
	return strings.TrimSpace(out) == ""
}

// UndoCommit moves the last local commit back into unstaged working-tree
// changes. It refuses to rewrite a HEAD which is already on its upstream.
func (r Runner) UndoCommit() (string, error) {
	state, err := r.State()
	if err != nil {
		return "", err
	}
	if !r.CanUndoCommit(state) {
		return "", errors.New("the latest commit is already pushed; revert it instead of undoing it")
	}
	if _, err := r.Run("rev-parse", "--verify", "HEAD^"); err == nil {
		return r.Run("reset", "--mixed", "HEAD^")
	}
	// A root commit has no parent. Removing the branch ref preserves its files
	// in the working tree as untracked changes.
	return r.Run("update-ref", "-d", "HEAD", state.Head)
}

// SwitchBranch switches to target using an explicit dirty-tree policy.
// "bring" leaves the working tree in place so Git carries compatible changes
// to the destination branch. "leave" saves the changes outside the pinned
// paths in a GitDesk-managed stash for the branch being left.
func (r Runner) SwitchBranch(target string, remote bool, mode string, pinned ...string) (string, error) {
	current, err := r.Run("symbolic-ref", "--quiet", "--short", "HEAD")
	detached := err != nil
	current = strings.TrimSpace(current)
	status, err := r.Run("status", "--porcelain=v2", "-z", "--untracked-files=all")
	if err != nil {
		return "", err
	}
	state := emptyRepositoryState(r.Dir)
	parseStatus(status, &state)
	hasChanges := len(state.Files) != 0
	if hasChanges && mode != "bring" && mode != "leave" {
		return "", errors.New("choose whether to bring your uncommitted changes or leave them on this branch")
	}
	if detached && hasChanges && mode == "leave" {
		return "", errors.New("cannot leave changes on a detached HEAD; bring them or stash them manually")
	}

	var savedStash string
	if hasChanges && mode == "leave" {
		kept, remaining := partitionPinnedChanges(state.Files, pinned)
		if remaining {
			// Git includes the entire index in a stash even when paths are excluded.
			for _, file := range kept {
				if file.Index != "" && file.Index != "." && file.Index != " " && file.Index != "?" {
					return "", fmt.Errorf("unstage pinned file %q before leaving other changes on this branch", file.Path)
				}
			}
			previous, _ := r.Run("rev-parse", "--verify", "refs/stash")
			if _, err := r.saveBranchStash(current, excludedChangePaths(kept)...); err != nil {
				return "", fmt.Errorf("save changes for %s: %w", current, err)
			}
			if latest, err := r.Run("rev-parse", "--verify", "refs/stash"); err == nil && latest != previous {
				savedStash = latest
			}
		}
	}

	args := []string{"switch", target}
	if remote {
		args = []string{"switch", "--track", target}
	}
	out, err := r.Run(args...)
	if err != nil {
		if savedStash != "" {
			latest, lookupErr := r.Run("rev-parse", "--verify", "refs/stash")
			if lookupErr != nil || latest != savedStash {
				return "", fmt.Errorf("%w\nYour other changes are still saved in the branch stash", err)
			}
			if _, restoreErr := r.Run("stash", "pop", "--index", "stash@{0}"); restoreErr != nil {
				return "", fmt.Errorf("%w\nYour other changes are still saved in the branch stash: %v", err, restoreErr)
			}
		}
		return "", err
	}
	return out, nil
}

func (r Runner) CherryPickToBranch(ref, branch string) (string, error) {
	if err := ValidateRef(branch); err != nil {
		return "", err
	}
	oid, err := r.ResolveCommit(ref)
	if err != nil {
		return "", err
	}
	target, err := r.Run("show-ref", "--hash", "--verify", "refs/heads/"+branch)
	if err != nil {
		return "", fmt.Errorf("cannot find local destination branch %q: %w", branch, err)
	}
	if _, err := r.Run("merge-base", "--is-ancestor", oid, strings.TrimSpace(target)); err == nil {
		return "", fmt.Errorf("branch %q already contains this commit", branch)
	} else {
		var gitErr *Error
		if !errors.As(err, &gitErr) || gitErr.Code != 1 {
			return "", err
		}
	}
	state, err := r.WorkingTreeState()
	if err != nil {
		return "", err
	}
	if state.Operation != "" || state.HasChanges {
		return "", errors.New("finish the current Git operation and commit or stash your changes before cherry-picking to another branch")
	}
	if _, err := r.Run("switch", "--no-guess", "--no-overwrite-ignore", "--", branch); err != nil {
		return "", err
	}
	out, err := r.Run("cherry-pick", oid)
	if err != nil {
		return "", fmt.Errorf("switched to %q, but cherry-pick did not complete: %w", branch, err)
	}
	return out, nil
}

// SaveCurrentBranchStash saves the index and working tree, including untracked files.
func (r Runner) SaveCurrentBranchStash() (string, error) {
	branch, err := r.Run("symbolic-ref", "--quiet", "--short", "HEAD")
	if err != nil {
		return "", errors.New("saving changes for a branch requires a checked-out branch")
	}
	return r.saveBranchStash(strings.TrimSpace(branch))
}

func (r Runner) saveBranchStash(branch string, exclusions ...string) (string, error) {
	args := []string{"stash", "push", "--include-untracked", "-m", autoStashPrefix + branch}
	if len(exclusions) != 0 {
		args = append(append(args, "--", "."), exclusions...)
	}
	return r.Run(args...)
}

// StageAllUnpinned stages all changes outside the pinned files and their rename partners.
func (r Runner) StageAllUnpinned(pinned []string) (string, error) {
	if len(pinned) == 0 {
		return r.Run("add", "--all")
	}
	state, err := r.WorkingTreeState()
	if err != nil {
		return "", err
	}
	kept, remaining := partitionPinnedChanges(state.Files, pinned)
	if !remaining {
		return "", nil
	}
	return r.Run(append([]string{"add", "--all", "--", "."}, excludedChangePaths(kept)...)...)
}

func partitionPinnedChanges(files []FileStatus, pinned []string) (kept []FileStatus, remaining bool) {
	for _, file := range files {
		if slices.Contains(pinned, file.Path) || slices.Contains(pinned, file.OldPath) {
			kept = append(kept, file)
		} else {
			remaining = true
		}
	}
	return kept, remaining
}

func excludedChangePaths(files []FileStatus) []string {
	var exclusions []string
	for _, file := range files {
		exclusions = append(exclusions, ":(top,exclude,literal)"+file.Path)
		if file.OldPath != "" {
			exclusions = append(exclusions, ":(top,exclude,literal)"+file.OldPath)
		}
	}
	return exclusions
}

// ManagedBranchStash verifies that ref is a GitDesk branch stash for the
// currently checked out branch. This protects Restore/Discard from operating
// on a stash that belongs to some other branch.
func (r Runner) ManagedBranchStash(ref string) (StashInfo, error) {
	branch, err := r.Run("symbolic-ref", "--quiet", "--short", "HEAD")
	if err != nil {
		return StashInfo{}, errors.New("branch stash actions require a checked-out branch")
	}
	branch = strings.TrimSpace(branch)
	stashes, err := r.Stashes()
	if err != nil {
		return StashInfo{}, err
	}
	for _, stash := range stashes {
		if stash.Ref == ref {
			if !stash.Auto || stash.Branch != branch {
				return StashInfo{}, fmt.Errorf("saved changes %s do not belong to branch %s", ref, branch)
			}
			return stash, nil
		}
	}
	return StashInfo{}, errors.New("saved branch changes no longer exist")
}

func (r Runner) Worktrees() ([]WorktreeInfo, error) {
	out, err := r.Run("worktree", "list", "--porcelain", "-z")
	if err != nil {
		return nil, err
	}
	items := []WorktreeInfo{}
	for _, block := range strings.Split(out, "\x00\x00") {
		if strings.TrimSpace(block) == "" {
			continue
		}
		item := WorktreeInfo{}
		for _, field := range strings.Split(block, "\x00") {
			key, value, _ := strings.Cut(field, " ")
			switch key {
			case "worktree":
				item.Path = value
			case "HEAD":
				item.HEAD = value
			case "branch":
				item.Branch = strings.TrimPrefix(value, "refs/heads/")
			case "bare":
				item.Bare = true
			case "detached":
				item.Detached = true
			case "locked":
				item.Locked = value
			}
		}
		if item.Path != "" {
			items = append(items, item)
		}
	}
	return items, nil
}

type Commit struct {
	OID       string   `json:"oid"`
	Parents   []string `json:"parents"`
	Author    string   `json:"author"`
	Email     string   `json:"email"`
	AvatarURL string   `json:"avatarUrl,omitempty"`
	Date      string   `json:"date"`
	Subject   string   `json:"subject"`
	Body      string   `json:"body"`
	Refs      string   `json:"refs"`
	Unpushed  bool     `json:"unpushed"`
}

type ComparisonFile struct {
	Version   string `json:"version,omitempty"`
	Path      string `json:"path"`
	OldPath   string `json:"oldPath,omitempty"`
	Kind      string `json:"kind"`
	Additions int    `json:"additions"`
	Deletions int    `json:"deletions"`
	Binary    bool   `json:"binary,omitempty"`
}

type Comparison struct {
	HeadOID        string           `json:"headOid"`
	Base           string           `json:"base"`
	Head           string           `json:"head"`
	MergeBase      string           `json:"mergeBase"`
	BaseOnly       int              `json:"baseOnly"`
	HeadOnly       int              `json:"headOnly"`
	DiffStat       string           `json:"diffStat"`
	TotalAdditions int              `json:"totalAdditions"`
	TotalDeletions int              `json:"totalDeletions"`
	Files          []ComparisonFile `json:"files"`
	Commits        []Commit         `json:"commits"`
}

func (r Runner) Compare(base, head string) (Comparison, error) {
	result := Comparison{Base: base, Head: head, Files: []ComparisonFile{}, Commits: []Commit{}}
	if err := ValidateRef(base); err != nil {
		return result, err
	}
	if err := ValidateRef(head); err != nil {
		return result, err
	}
	baseOID, err := r.ResolveCommit(base)
	if err != nil {
		return result, err
	}
	result.HeadOID, err = r.ResolveCommit(head)
	if err != nil {
		return result, err
	}
	base, head = baseOID, result.HeadOID
	counts, err := r.Run("rev-list", "--left-right", "--count", base+"..."+head)
	if err != nil {
		return result, err
	}
	parts := strings.Fields(counts)
	if len(parts) == 2 {
		result.BaseOnly, _ = strconv.Atoi(parts[0])
		result.HeadOnly, _ = strconv.Atoi(parts[1])
	}
	result.MergeBase, err = r.Run("merge-base", base, head)
	if err != nil {
		return result, err
	}
	result.MergeBase = strings.TrimSpace(result.MergeBase)
	result.DiffStat, _ = r.Run("diff", "--stat", "--no-color", "--find-renames", "--find-copies", base+"..."+head)
	result.Files, result.TotalAdditions, result.TotalDeletions, err = r.CompareFiles(result.MergeBase, head)
	if err != nil {
		return result, err
	}
	versions, err := r.comparisonVersions(result.MergeBase, head)
	if err != nil {
		return result, err
	}
	for i := range result.Files {
		result.Files[i].Version = versions[result.Files[i].Path]
	}
	result.Commits, err = r.History(500, 0, "", base+".."+head)
	return result, err
}

func (r Runner) CompareFiles(base, head string) ([]ComparisonFile, int, int, error) {
	if err := ValidateRef(base); err != nil {
		return nil, 0, 0, err
	}
	if err := ValidateRef(head); err != nil {
		return nil, 0, 0, err
	}
	rangeSpec := base + "..." + head
	nameStatus, err := r.Run("diff", "--name-status", "-z", "--find-renames", "--find-copies", rangeSpec)
	if err != nil {
		return nil, 0, 0, err
	}
	statuses := parseNameStatus(nameStatus)
	numStat, err := r.Run("diff", "--numstat", "-z", "--find-renames", "--find-copies", rangeSpec)
	if err != nil {
		return nil, 0, 0, err
	}
	stats := parseComparisonNumStat(numStat)
	items := make([]ComparisonFile, 0, len(statuses))
	totalAdditions, totalDeletions := 0, 0
	seen := make(map[string]bool, len(statuses))
	for _, status := range statuses {
		stat := stats[status.Path]
		item := ComparisonFile{
			Path:      status.Path,
			OldPath:   status.OldPath,
			Kind:      status.Kind,
			Additions: stat.Additions,
			Deletions: stat.Deletions,
			Binary:    stat.Binary,
		}
		items = append(items, item)
		seen[item.Path] = true
		totalAdditions += item.Additions
		totalDeletions += item.Deletions
	}
	// Defensive fallback for unusual diff drivers that emit numstat entries
	// without a corresponding name-status record.
	for path, stat := range stats {
		if seen[path] {
			continue
		}
		items = append(items, ComparisonFile{Path: path, Kind: "modified", Additions: stat.Additions, Deletions: stat.Deletions, Binary: stat.Binary})
		totalAdditions += stat.Additions
		totalDeletions += stat.Deletions
	}
	return items, totalAdditions, totalDeletions, nil
}

type comparisonNumStat struct {
	Additions int
	Deletions int
	Binary    bool
}

func parseComparisonNumStat(out string) map[string]comparisonNumStat {
	parts := strings.Split(out, "\x00")
	stats := make(map[string]comparisonNumStat)
	for index := 0; index < len(parts); {
		record := parts[index]
		index++
		if record == "" {
			continue
		}
		fields := strings.SplitN(record, "\t", 3)
		if len(fields) != 3 {
			continue
		}
		entry := comparisonNumStat{}
		if fields[0] == "-" || fields[1] == "-" {
			entry.Binary = true
		} else {
			entry.Additions, _ = strconv.Atoi(fields[0])
			entry.Deletions, _ = strconv.Atoi(fields[1])
		}
		path := fields[2]
		if path == "" {
			// With -z, rename/copy numstat records store the old and new paths
			// in the next two NUL-delimited fields. The new path is the review
			// target and matches the name-status parser.
			if index+1 >= len(parts) {
				break
			}
			index++ // old path
			path = parts[index]
			index++
		}
		if path != "" {
			stats[path] = entry
		}
	}
	return stats
}

func withDiffContext(args []string, contextLines ...int) []string {
	if len(contextLines) == 0 {
		return args
	}
	count := contextLines[0]
	if count < 0 {
		count = 3
	}
	return append(args, "--unified="+strconv.Itoa(min(count, 999999)))
}

func (r Runner) CompareDiff(base, head, path string, whitespace bool, contextLines int) (string, error) {
	if err := ValidateRef(base); err != nil {
		return "", err
	}
	if err := ValidateRef(head); err != nil {
		return "", err
	}
	if path != "" {
		if err := ValidatePath(path); err != nil {
			return "", err
		}
	}
	args := withDiffContext([]string{"diff", "--no-ext-diff", "--no-color", "--find-renames", "--find-copies", "--submodule=diff"}, contextLines)
	if whitespace {
		args = append(args, "--ignore-all-space")
	}
	args = append(args, base+"..."+head)
	if path != "" {
		args = append(args, "--", path)
	}
	return r.runDiff(args...)
}

func (r Runner) History(limit, skip int, query, branch string) ([]Commit, error) {
	if limit < 1 || limit > 500 {
		limit = 100
	}
	if skip < 0 {
		skip = 0
	}
	args := []string{"log", "-z", "--date=iso-strict", "--format=%H%x00%P%x00%an%x00%ae%x00%aI%x00%s%x00%b%x00%D", "--max-count=" + strconv.Itoa(limit), "--skip=" + strconv.Itoa(skip)}
	if query != "" {
		args = append(args, "--regexp-ignore-case", "--grep="+query)
	}
	if branch != "" {
		args = append(args, branch)
	}
	out, err := r.Run(args...)
	if err != nil {
		if _, headErr := r.Run("rev-parse", "--verify", "HEAD"); headErr != nil {
			return []Commit{}, nil
		}
		return nil, err
	}
	f := strings.Split(out, "\x00")
	items := []Commit{}
	for i := 0; i+7 < len(f); i += 8 {
		if f[i] == "" {
			continue
		}
		items = append(items, Commit{OID: f[i], Parents: strings.Fields(f[i+1]), Author: f[i+2], Email: f[i+3], Date: f[i+4], Subject: f[i+5], Body: f[i+6], Refs: strings.TrimSpace(f[i+7])})
	}
	if branch == "" {
		unpushed := map[string]bool{}
		if upstream, upstreamErr := r.Run("rev-parse", "--verify", "@{upstream}"); upstreamErr == nil {
			if local, localErr := r.Run("rev-list", strings.TrimSpace(upstream)+"..HEAD"); localErr == nil {
				for _, oid := range strings.Fields(local) {
					unpushed[oid] = true
				}
			}
		} else if local, localErr := r.Run("rev-list", "HEAD", "--not", "--remotes"); localErr == nil {
			// An unpublished branch can still share most of its history with a
			// remote base. Mark only commits that are absent from every remote ref.
			for _, oid := range strings.Fields(local) {
				unpushed[oid] = true
			}
		}
		for i := range items {
			items[i].Unpushed = unpushed[items[i].OID]
		}
	}
	return items, nil
}

func (r Runner) Diff(path, commit string, staged, whitespace bool, contextLines ...int) (string, error) {
	if path != "" {
		if err := ValidatePath(path); err != nil {
			return "", err
		}
	}
	if commit != "" {
		if err := ValidateRef(commit); err != nil {
			return "", err
		}
		args := withDiffContext([]string{"show", "--format=", "--no-ext-diff", "--no-color", "--find-renames", "--find-copies", "--submodule=diff"}, contextLines...)
		if whitespace {
			args = append(args, "--ignore-all-space")
		}
		args = append(args, commit)
		if path != "" {
			args = append(args, "--", path)
		}
		return r.runDiff(args...)
	}
	if path != "" && !staged {
		if _, err := r.Run("ls-files", "--error-unmatch", "--", path); err != nil {
			return r.diffFromEmpty(path, whitespace, contextLines...)
		}
	}
	args := withDiffContext([]string{"diff", "--no-ext-diff", "--no-color", "--find-renames", "--find-copies", "--submodule=diff"}, contextLines...)
	if whitespace {
		args = append(args, "--ignore-all-space")
	}
	if staged {
		args = append(args, "--cached")
	}
	if path != "" {
		args = append(args, "--", path)
	}
	return r.runDiff(args...)
}

func (r Runner) rangeBase(first string) (string, error) {
	if err := ValidateRef(first); err != nil {
		return "", err
	}
	if out, err := r.Run("rev-parse", "--verify", first+"^"); err == nil {
		return strings.TrimSpace(out), nil
	}
	empty, err := r.RunInput([]byte{}, "hash-object", "-t", "tree", "--stdin")
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(empty), nil
}

// RangeDiff returns the aggregate diff introduced by a consecutive commit
// range, inclusive of both endpoints.
func (r Runner) RangeDiff(first, last, path string, whitespace bool, contextLines ...int) (string, error) {
	if err := ValidateRef(last); err != nil {
		return "", err
	}
	if path != "" {
		if err := ValidatePath(path); err != nil {
			return "", err
		}
	}
	base, err := r.rangeBase(first)
	if err != nil {
		return "", err
	}
	args := withDiffContext([]string{"diff", "--no-ext-diff", "--no-color", "--find-renames", "--find-copies", "--submodule=diff"}, contextLines...)
	if whitespace {
		args = append(args, "--ignore-all-space")
	}
	args = append(args, base, last)
	if path != "" {
		args = append(args, "--", path)
	}
	return r.runDiff(args...)
}

func (r Runner) ShowFile(commit, path string) (string, error) {
	if commit == "" || path == "" {
		return "", errors.New("commit and path are required")
	}
	if err := ValidateRef(commit); err != nil {
		return "", err
	}
	if err := ValidatePath(path); err != nil {
		return "", err
	}
	return r.Run("show", "--no-color", commit+":"+path)
}

func (r Runner) CommitFiles(commit string) ([]FileStatus, error) {
	if err := ValidateRef(commit); err != nil {
		return nil, err
	}
	out, err := r.Run("diff-tree", "--root", "--no-commit-id", "--name-status", "-r", "-z", "--find-renames", commit)
	if err != nil {
		return nil, err
	}
	return parseNameStatus(out), nil
}

func (r Runner) CommitRangeFiles(first, last string) ([]FileStatus, error) {
	if err := ValidateRef(last); err != nil {
		return nil, err
	}
	base, err := r.rangeBase(first)
	if err != nil {
		return nil, err
	}
	out, err := r.Run("diff", "--name-status", "-z", "--find-renames", base, last)
	if err != nil {
		return nil, err
	}
	return parseNameStatus(out), nil
}

func parseNameStatus(out string) []FileStatus {
	f := strings.Split(out, "\x00")
	items := []FileStatus{}
	for i := 0; i < len(f); {
		status := f[i]
		i++
		if status == "" || i >= len(f) {
			continue
		}
		if strings.HasPrefix(status, "R") || strings.HasPrefix(status, "C") {
			if i+1 >= len(f) {
				break
			}
			old, path := f[i], f[i+1]
			i += 2
			items = append(items, FileStatus{Path: path, OldPath: old, Kind: statusKind(string(status[0]), ".")})
		} else {
			path := f[i]
			i++
			items = append(items, FileStatus{Path: path, Kind: statusKind(string(status[0]), ".")})
		}
	}
	return items
}

func ValidateRef(ref string) error {
	if ref == "" {
		return errors.New("reference is required")
	}
	if strings.HasPrefix(ref, "-") || strings.ContainsAny(ref, "\x00\r\n") {
		return errors.New("invalid Git reference")
	}
	return nil
}

func ValidateRemote(name string) error {
	if name == "" || strings.HasPrefix(name, "-") || strings.ContainsAny(name, "\x00\r\n /\\") {
		return errors.New("invalid remote name")
	}
	return nil
}

func ValidatePath(path string) error {
	clean := filepath.Clean(path)
	if path == "" || filepath.IsAbs(path) || clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) || strings.ContainsAny(path, "\x00\r\n") {
		return errors.New("invalid repository path")
	}
	return nil
}

func PathsArgs(prefix []string, paths []string) ([]string, error) {
	if len(paths) == 0 {
		return nil, errors.New("select at least one file")
	}
	args := append([]string(nil), prefix...)
	args = append(args, "--")
	for _, p := range paths {
		if err := ValidatePath(p); err != nil {
			return nil, err
		}
		args = append(args, p)
	}
	return args, nil
}

func JSON(v any) string { b, _ := json.Marshal(v); return string(b) }
