package store

import (
	"encoding/json"
	"maps"
)

type Review struct {
	Selected string            `json:"selected"`
	Viewed   map[string]string `json:"viewed"`
}

func reviewKey(repo, base, head string) string {
	key, _ := json.Marshal([3]string{repo, base, head})
	return string(key)
}

func (s *Store) Review(repo, base, head string) Review {
	s.mu.Lock()
	defer s.mu.Unlock()
	review := s.cfg.Reviews[reviewKey(repo, base, head)]
	review.Viewed = maps.Clone(review.Viewed)
	return review
}

func (s *Store) UpdateReview(repo, base, head string, update func(*Review)) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := reviewKey(repo, base, head)
	previous := s.cfg.Reviews
	s.cfg.Reviews = maps.Clone(previous)
	if s.cfg.Reviews == nil {
		s.cfg.Reviews = make(map[string]Review)
	}
	review := s.cfg.Reviews[key]
	review.Viewed = maps.Clone(review.Viewed)
	if review.Viewed == nil {
		review.Viewed = make(map[string]string)
	}
	update(&review)
	s.cfg.Reviews[key] = review
	if err := s.saveLocked(); err != nil {
		s.cfg.Reviews = previous
		return err
	}
	return nil
}
