package app

import (
	"errors"
	"net/http"
	"strconv"

	"gitdesk/internal/gitx"
)

type divergencePreview struct {
	gitx.Divergence
	Repository string `json:"repository"`
	CanForce   bool   `json:"canForce"`
}

func (a *App) getDivergence(w http.ResponseWriter, r *http.Request) {
	g, err := a.runner()
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error(), "NO_REPOSITORY")
		return
	}
	query := r.URL.Query()
	preview, err := reviewDivergence(g, query.Get("pushRemote"), query.Get("source"))
	if err != nil {
		writeGitError(w, err)
		return
	}
	side := query.Get("side")
	if side == "" {
		writeJSON(w, http.StatusOK, divergencePreview{preview, g.Dir, preview.CanForcePush()})
		return
	}
	if query.Get("repository") != g.Dir ||
		query.Get("localOid") != preview.LocalOID || query.Get("remoteOid") != preview.RemoteOID ||
		query.Get("branch") != preview.Branch || query.Get("remote") != preview.Remote ||
		query.Get("destination") != preview.Destination {
		writeError(w, http.StatusConflict, errDivergenceChanged.Error(), "DIVERGENCE_CHANGED")
		return
	}
	rangeSpec := preview.RemoteOID + ".." + preview.LocalOID
	count := preview.Ahead
	switch side {
	case "local":
	case "remote":
		rangeSpec = preview.LocalOID + ".." + preview.RemoteOID
		count = preview.Behind
	default:
		writeError(w, http.StatusBadRequest, "Invalid divergence side.", "SIDE")
		return
	}
	skip, _ := strconv.Atoi(query.Get("skip"))
	skip = max(0, min(skip, count))
	const pageSize = 50
	commits, err := g.CommitSummaries(rangeSpec, pageSize, skip)
	if err != nil {
		writeGitError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"commits": commits,
		"more":    len(commits) == pageSize && skip+len(commits) < count,
	})
}

var errDivergenceChanged = errors.New("Branch history or its upstream changed. Reopen the divergence dialog to review the latest commits.")

func resolveDivergence(g gitx.Runner, q actionRequest) (string, error) {
	var pushRemote string
	source := q.Options["source"]
	if source != "" {
		if q.Mode != "force" {
			return "", errors.New("an explicit source branch is only valid for a reviewed force push")
		}
		pushRemote = q.Remote
	}
	preview, err := reviewDivergence(g, pushRemote, source)
	if err != nil {
		return "", err
	}
	if q.Options["repository"] != g.Dir || q.Options["branch"] != preview.Branch ||
		q.Options["localOid"] != preview.LocalOID || q.Options["remoteOid"] != preview.RemoteOID ||
		q.Remote != preview.Remote || q.Target != preview.Destination {
		return "", errDivergenceChanged
	}
	switch q.Mode {
	case "merge":
		return g.Run("merge", "--no-edit", preview.RemoteOID)
	case "rebase":
		return g.Run("rebase", preview.RemoteOID)
	case "force":
		if !preview.CanForcePush() {
			return "", errors.New("the upstream is not a remote branch")
		}
		lease := "--force-with-lease=" + preview.Destination + ":" + preview.RemoteOID
		return g.Run("push", lease, "--no-follow-tags", "--", preview.Remote, preview.LocalOID+":"+preview.Destination)
	default:
		return "", errors.New("choose merge, rebase, or force push with lease")
	}
}

func reviewDivergence(g gitx.Runner, pushRemote, source string) (gitx.Divergence, error) {
	if pushRemote != "" || source != "" {
		return g.PushDivergence(pushRemote, source)
	}
	return g.Divergence()
}
