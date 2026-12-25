package store

import (
	"encoding/json"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

type Preferences struct {
	DefaultAccount    string `json:"defaultAccount"`
	InitialBranch     string `json:"initialBranch"`
	Theme             string `json:"theme"`
	Editor            string `json:"editor"`
	Terminal          string `json:"terminal"`
	CopilotPath       string `json:"copilotPath"`
	DiffMode          string `json:"diffMode"`
	WrapDiff          bool   `json:"wrapDiff"`
	HideWhitespace    bool   `json:"hideWhitespace"`
	DiffContext       int    `json:"diffContext"`
	ConfirmDiscard    bool   `json:"confirmDiscard"`
	ConfirmForcePush  bool   `json:"confirmForcePush"`
	DefaultPullRebase bool   `json:"defaultPullRebase"`
}

// DraftTemplate is a user-defined commit message template.
type DraftTemplate struct {
	Name         string `json:"name"`
	Instructions string `json:"instructions"`
}

type Account struct {
	Verified int64
	Checked  int64
	Readable bool
	ID       string
	Name     string
	Host     string
	User     string
	Owner    string
	Protocol string
}

type Config struct {
	Favorites   map[string]bool
	LastOpened  map[string]int64
	Accounts    []Account
	Assignments map[string]string
	Templates   []DraftTemplate     `json:"draftTemplates,omitempty"`
	Pinned      map[string][]string `json:"pinned,omitempty"`
	Reviews     map[string]Review   `json:"reviews,omitempty"`
	Current     string              `json:"current"`
	Recent      []string            `json:"recent"`
	Preferences Preferences         `json:"preferences"`
}

type Store struct {
	mu   sync.Mutex
	path string
	cfg  Config
}

func Open() (*Store, error) {
	root, err := os.UserConfigDir()
	if err != nil {
		return nil, err
	}
	path := filepath.Join(root, "gitdesk", "config.json")
	s := &Store{path: path, cfg: defaults()}
	b, err := os.ReadFile(path)
	if err == nil {
		if err := json.Unmarshal(b, &s.cfg); err != nil {
			return nil, errors.New("invalid GitDesk configuration: " + err.Error())
		}
		// Existing 0.3 configurations predate wrapDiff. Preserve an explicit
		// false value, but migrate missing values to the safer readable default.
		var shape struct {
			Preferences map[string]json.RawMessage `json:"preferences"`
		}
		if json.Unmarshal(b, &shape) == nil {
			if _, ok := shape.Preferences["wrapDiff"]; !ok {
				s.cfg.Preferences.WrapDiff = true
			}
			if _, ok := shape.Preferences["diffContext"]; !ok {
				s.cfg.Preferences.DiffContext = 3
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if s.cfg.Preferences.Theme == "" {
		s.cfg.Preferences = defaults().Preferences
	}
	return s, nil
}

func defaults() Config {
	return Config{Preferences: Preferences{
		Theme: "dark", DiffMode: "unified", WrapDiff: true, DiffContext: 3, ConfirmDiscard: true, ConfirmForcePush: true,
	}}
}

func (s *Store) Get() Config {
	s.mu.Lock()
	defer s.mu.Unlock()
	return clone(s.cfg)
}

func (s *Store) SetCurrent(path string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cfg.Current = path
	if path != "" {
		if s.cfg.LastOpened == nil {
			s.cfg.LastOpened = map[string]int64{}
		}
		s.cfg.LastOpened[path] = time.Now().Unix()
		next := []string{path}
		for _, item := range s.cfg.Recent {
			if item != path && len(next) < 20 {
				next = append(next, item)
			}
		}
		s.cfg.Recent = next
	}
	return s.saveLocked()
}

func (s *Store) RemoveRecent(path string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := s.cfg.Recent[:0]
	for _, item := range s.cfg.Recent {
		if item != path {
			next = append(next, item)
		}
	}
	s.cfg.Recent = next
	if s.cfg.Current == path {
		s.cfg.Current = ""
	}
	return s.saveLocked()
}

func (s *Store) PinnedPaths(repo string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.cfg.Pinned[repo])
}

func (s *Store) SetPinnedPath(repo, path string, pinned bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	previous := s.cfg.Pinned[repo]
	index := slices.Index(previous, path)
	if pinned == (index >= 0) {
		return nil
	}
	if s.cfg.Pinned == nil {
		s.cfg.Pinned = make(map[string][]string)
	}
	if pinned {
		s.cfg.Pinned[repo] = append(slices.Clone(previous), path)
	} else if len(previous) == 1 {
		delete(s.cfg.Pinned, repo)
	} else {
		s.cfg.Pinned[repo] = slices.Delete(slices.Clone(previous), index, index+1)
	}
	if err := s.saveLocked(); err != nil {
		if len(previous) == 0 {
			delete(s.cfg.Pinned, repo)
		} else {
			s.cfg.Pinned[repo] = previous
		}
		return err
	}
	return nil
}

func (s *Store) SetPreferences(p Preferences) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if p.Theme != "light" && p.Theme != "dark" && p.Theme != "system" {
		p.Theme = "dark"
	}
	if p.DiffMode != "split" {
		p.DiffMode = "unified"
	}
	switch p.DiffContext {
	case 0, 1, 3, 5, 10, 20, 50, 100, 999999:
	default:
		p.DiffContext = 3
	}
	s.cfg.Preferences = p
	return s.saveLocked()
}

func (s *Store) SetDraftTemplates(templates []DraftTemplate) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	previous := s.cfg.Templates
	s.cfg.Templates = slices.Clone(templates)
	if err := s.saveLocked(); err != nil {
		s.cfg.Templates = previous
		return err
	}
	return nil
}

func (s *Store) saveLocked() error {
	if err := os.MkdirAll(filepath.Dir(s.path), 0o700); err != nil {
		return err
	}
	b, err := json.MarshalIndent(s.cfg, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.path)
}

func clone(cfg Config) Config {
	copyOf := cfg
	copyOf.Favorites = maps.Clone(cfg.Favorites)
	copyOf.LastOpened = maps.Clone(cfg.LastOpened)
	copyOf.Accounts = slices.Clone(cfg.Accounts)
	copyOf.Assignments = maps.Clone(cfg.Assignments)
	copyOf.Reviews = nil
	copyOf.Pinned = nil
	copyOf.Templates = slices.Clone(cfg.Templates)
	copyOf.Recent = append([]string(nil), cfg.Recent...)
	return copyOf
}

func (s *Store) ChangeAccounts(change func(*Config) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	old := s.cfg
	next := clone(old)
	next.Pinned, next.Reviews = old.Pinned, old.Reviews
	if next.Assignments == nil {
		next.Assignments = map[string]string{}
	}
	if err := change(&next); err != nil {
		return err
	}
	s.cfg = next
	if err := s.saveLocked(); err != nil {
		s.cfg = old
		return err
	}
	return nil
}
