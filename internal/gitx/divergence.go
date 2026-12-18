package gitx

import (
	"errors"
	"strconv"
	"strings"
)

type Divergence struct {
	Branch      string `json:"branch"`
	Remote      string `json:"remote"`
	Destination string `json:"destination"`
	LocalOID    string `json:"localOid"`
	RemoteOID   string `json:"remoteOid"`
	Ahead       int    `json:"ahead"`
	Behind      int    `json:"behind"`
}

func (r Runner) Divergence() (Divergence, error) {
	var result Divergence
	branch, err := r.Run("symbolic-ref", "--quiet", "HEAD")
	if err != nil {
		return result, err
	}
	result.Branch = strings.TrimSpace(branch)
	upstream, err := r.Run("for-each-ref", "--format=%(refname)%00%(objectname)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)", result.Branch)
	if err != nil {
		return result, err
	}
	first, _, _ := strings.Cut(upstream, "\n")
	fields := strings.Split(first, "\x00")
	if len(fields) != 5 || fields[0] != result.Branch || fields[2] == "" {
		return result, errors.New("the current branch has no upstream to compare")
	}
	result.LocalOID, result.Remote, result.Destination = fields[1], fields[3], fields[4]
	result.RemoteOID, err = r.ResolveCommit(fields[2])
	if err != nil {
		return result, err
	}
	return r.countDivergence(result)
}

func (r Runner) countDivergence(result Divergence) (Divergence, error) {
	counts, err := r.Run("rev-list", "--left-right", "--count", result.LocalOID+"..."+result.RemoteOID)
	if err != nil {
		return result, err
	}
	parts := strings.Fields(counts)
	if len(parts) != 2 {
		return result, errors.New("could not calculate diverged commit counts")
	}
	result.Ahead, _ = strconv.Atoi(parts[0])
	result.Behind, _ = strconv.Atoi(parts[1])
	return result, nil
}

// PushDivergence previews an explicit local branch and the fetched destination.
func (r Runner) PushDivergence(remote, branch string) (Divergence, error) {
	var result Divergence
	if err := ValidateRemote(remote); err != nil {
		return result, err
	}
	result.Remote = remote
	result.Branch = "refs/heads/" + strings.TrimPrefix(branch, "refs/heads/")
	result.Destination = result.Branch
	if _, err := r.Run("check-ref-format", result.Branch); err != nil {
		return result, errors.New("choose a valid local branch for the force push")
	}
	var err error
	result.LocalOID, err = r.ResolveCommit(result.Branch)
	if err != nil {
		return result, err
	}
	trackingRef := "refs/remotes/" + remote + "/" + strings.TrimPrefix(result.Branch, "refs/heads/")
	result.RemoteOID, err = r.ResolveCommit(trackingRef)
	if err != nil {
		return result, errors.New("fetch the destination branch before reviewing its history")
	}
	return r.countDivergence(result)
}

func (d Divergence) CanForcePush() bool {
	return d.Remote != "." && ValidateRemote(d.Remote) == nil && strings.HasPrefix(d.Destination, "refs/heads/")
}

func (r Runner) CommitSummaries(revisionRange string, limit, skip int) ([]Commit, error) {
	out, err := r.Run("log", "-z", "--format=%H%x00%an%x00%s",
		"--max-count="+strconv.Itoa(limit), "--skip="+strconv.Itoa(skip), revisionRange, "--")
	if err != nil {
		return nil, err
	}
	fields := strings.Split(out, "\x00")
	commits := make([]Commit, 0, limit)
	for i := 0; i+2 < len(fields); i += 3 {
		commits = append(commits, Commit{OID: fields[i], Author: fields[i+1], Subject: fields[i+2]})
	}
	return commits, nil
}
