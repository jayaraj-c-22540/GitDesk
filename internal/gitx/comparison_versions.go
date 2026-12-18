package gitx

import (
	"crypto/sha256"
	"fmt"
	"strings"
)

func (r Runner) ResolveCommit(ref string) (string, error) {
	if err := ValidateRef(ref); err != nil {
		return "", err
	}
	out, err := r.Run("rev-parse", "--verify", "--end-of-options", ref+"^{commit}")
	return strings.TrimSpace(out), err
}

func (r Runner) comparisonVersions(base, head string) (map[string]string, error) {
	out, err := r.Run("diff", "--raw", "--no-abbrev", "-z", "--find-renames", "--find-copies", base, head, "--")
	if err != nil {
		return nil, err
	}
	versions := make(map[string]string)
	parts := strings.Split(out, "\x00")
	for i := 0; i+1 < len(parts) && parts[i] != ""; {
		metadata, oldPath := parts[i], parts[i+1]
		path := oldPath
		i += 2
		fields := strings.Fields(metadata)
		if len(fields) != 5 || fields[4] == "" {
			return nil, fmt.Errorf("invalid comparison file metadata")
		}
		if strings.ContainsAny(fields[4][:1], "RC") {
			if i >= len(parts) || parts[i] == "" {
				return nil, fmt.Errorf("incomplete comparison rename metadata")
			}
			path = parts[i]
			i++
		}
		version := sha256.Sum256([]byte(metadata + "\x00" + oldPath + "\x00" + path))
		versions[path] = fmt.Sprintf("%x", version)
	}
	return versions, nil
}
