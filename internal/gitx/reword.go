package gitx

import (
	"errors"
	"fmt"
	"strings"
	"time"
)

// RewordCommit keeps the same trees and parent order without replaying patches.
func (r Runner) RewordCommit(head, branch, oid, message string) (string, error) {
	raw, err := r.Run("rev-list", "--reverse", "--topo-order", "--ancestry-path", oid+".."+head)
	if err != nil {
		return "", err
	}
	descendants := strings.Fields(raw)
	if len(descendants) == 0 || descendants[len(descendants)-1] != head {
		return "", errors.New("the selected commit is no longer in the current branch history")
	}
	sign, err := r.Run("config", "--type=bool", "--default=false", "--get", "commit.gpgsign")
	if err != nil {
		return "", err
	}
	newCommits := make(map[string]string, len(descendants)+1)
	for _, old := range append([]string{oid}, descendants...) {
		raw, err := r.Run("show", "-s", "--no-show-signature", "--no-notes", "--encoding=UTF-8",
			"--format=format:%T%x00%P%x00%an%x00%ae%x00%aI%x00%B", old, "--")
		if err != nil {
			return "", err
		}
		fields := strings.SplitN(raw, "\x00", 6)
		if len(fields) != 6 {
			return "", fmt.Errorf("cannot read metadata for commit %s", old)
		}
		args := []string{"-c", "i18n.commitEncoding=UTF-8", "commit-tree", fields[0], "-F", "-"}
		if strings.TrimSpace(sign) == "true" {
			args = append(args, "-S")
		}
		for _, parent := range strings.Fields(fields[1]) {
			if rewritten, ok := newCommits[parent]; ok {
				parent = rewritten
			}
			args = append(args, "-p", parent)
		}
		body := fields[5]
		if old == oid {
			body = message + "\n"
		}
		writer := r
		writer.environment = append(append([]string(nil), r.environment...),
			"GIT_AUTHOR_NAME="+fields[2], "GIT_AUTHOR_EMAIL="+fields[3], "GIT_AUTHOR_DATE="+fields[4])
		newOID, err := writer.RunInput([]byte(body), args...)
		if err != nil {
			return "", err
		}
		newCommits[old] = strings.TrimSpace(newOID)
	}

	ref := "HEAD"
	if branch != "(detached)" {
		ref = "refs/heads/" + branch
	}
	backup := "gitdesk-backup-" + time.Now().Format("20060102-150405.000000000")
	transaction := fmt.Sprintf("create refs/heads/%s %s\nupdate %s %s %s\n", backup, head, ref, newCommits[head], head)
	if _, err := r.RunInput([]byte(transaction), "update-ref", "-m", "gitdesk: edit commit message", "--stdin"); err != nil {
		return "", err
	}
	return "Recovery branch: " + backup, nil
}
