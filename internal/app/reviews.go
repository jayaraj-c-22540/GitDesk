package app

import (
	"net/http"

	"gitdesk/internal/gitx"
	"gitdesk/internal/store"
)

type reviewUpdate struct {
	Repository string  `json:"repository"`
	Base       string  `json:"base"`
	Head       string  `json:"head"`
	Selected   *string `json:"selected"`
	Path       string  `json:"path"`
	Version    *string `json:"version"`
}

func (a *App) saveReview(w http.ResponseWriter, r *http.Request) {
	var update reviewUpdate
	if !decode(w, r, &update) {
		return
	}
	g, err := a.runner()
	if err != nil || g.Dir != update.Repository {
		writeError(w, http.StatusConflict, "The open repository changed.", "REPOSITORY_CHANGED")
		return
	}
	if gitx.ValidateRef(update.Base) != nil || gitx.ValidateRef(update.Head) != nil {
		writeError(w, http.StatusBadRequest, "Two valid comparison references are required.", "REF")
		return
	}
	if err := a.store.UpdateReview(g.Dir, update.Base, update.Head, func(review *store.Review) {
		if update.Selected != nil {
			review.Selected = *update.Selected
		}
		if update.Version != nil {
			if *update.Version == "" {
				delete(review.Viewed, update.Path)
			} else {
				review.Viewed[update.Path] = *update.Version
			}
		}
	}); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error(), "SAVE_REVIEW")
		return
	}
	writeJSON(w, http.StatusOK, nil)
}
