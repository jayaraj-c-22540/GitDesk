package store

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
)

type Preferences struct {
	Theme             string `json:"theme"`
	Editor            string `json:"editor"`
	Terminal          string `json:"terminal"`
	DiffMode          string `json:"diffMode"`
	WrapDiff          bool   `json:"wrapDiff"`
	HideWhitespace    bool   `json:"hideWhitespace"`
	ConfirmDiscard    bool   `json:"confirmDiscard"`
	ConfirmForcePush  bool   `json:"confirmForcePush"`
	DefaultPullRebase bool   `json:"defaultPullRebase"`
}

type Config struct {
	Reviews     map[string]Review `json:"reviews,omitempty"`
	Current     string            `json:"current"`
	Recent      []string          `json:"recent"`
	Preferences Preferences       `json:"preferences"`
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
		Theme: "dark", DiffMode: "unified", WrapDiff: true, ConfirmDiscard: true, ConfirmForcePush: true,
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

func (s *Store) SetPreferences(p Preferences) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if p.Theme != "light" && p.Theme != "dark" && p.Theme != "system" {
		p.Theme = "dark"
	}
	if p.DiffMode != "split" {
		p.DiffMode = "unified"
	}
	s.cfg.Preferences = p
	return s.saveLocked()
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
	copyOf.Reviews = nil
	copyOf.Recent = append([]string(nil), cfg.Recent...)
	return copyOf
}
