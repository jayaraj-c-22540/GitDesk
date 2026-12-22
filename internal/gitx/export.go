package gitx

// ExportTree writes the tracked files of rev, or of the index when rev is empty,
// into dir without touching the repository's index or working tree. Symlinks are
// written as plain files so that none can point outside dir.
func (r Runner) ExportTree(rev, dir string) error {
	if rev != "" {
		r.environment = append(r.environment[:len(r.environment):len(r.environment)], "GIT_INDEX_FILE="+dir+".index")
		if _, err := r.Run("read-tree", rev); err != nil {
			return err
		}
	}
	_, err := r.Run("-c", "core.symlinks=false", "checkout-index", "-a", "--prefix="+dir+"/")
	return err
}
