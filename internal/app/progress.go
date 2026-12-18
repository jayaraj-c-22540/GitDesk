package app

import (
	"encoding/hex"
	"net/http"
	"sync/atomic"
)

func (a *App) trackProgress(id string) (func(string), func()) {
	if len(id) != 32 {
		return nil, func() {}
	}
	if _, err := hex.DecodeString(id); err != nil {
		return nil, func() {}
	}
	progress := &atomic.Value{}
	progress.Store("")
	if _, exists := a.progress.LoadOrStore(id, progress); exists {
		return nil, func() {}
	}
	return func(message string) { progress.Store(message) }, func() { a.progress.Delete(id) }
}

func (a *App) getProgress(w http.ResponseWriter, r *http.Request) {
	message := ""
	if record, ok := a.progress.Load(r.URL.Query().Get("id")); ok {
		message = record.(*atomic.Value).Load().(string)
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]string{"message": message})
}
