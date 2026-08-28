#!/usr/bin/env bash
set -euo pipefail

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js not found; partial-stage browser regression skipped."
  exit 0
fi

project_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
temp_root="$(mktemp -d)"
trap 'rm -rf "$temp_root"' EXIT
repo="$temp_root/repo"
git init -q -b main "$repo"
git -C "$repo" config user.name "GitDesk Test"
git -C "$repo" config user.email "gitdesk@example.invalid"
mkdir -p "$repo/dir with spaces"
printf 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n' > "$repo/dir with spaces/file name.txt"
git -C "$repo" add --all
git -C "$repo" commit -qm base
printf 'one\nselected-add\nunselected-add\ntwo\nthree-selected\nfour\nfive\nsix\nseven\nunselected-tail\neight\n' > "$repo/dir with spaces/file name.txt"

git -C "$repo" diff -- "dir with spaces/file name.txt" > "$temp_root/working.patch"
node "$project_root/tests/partial-stage.js" \
  "$project_root/internal/app/web/app.js" stage \
  '+selected-add' '-three' '+three-selected' \
  < "$temp_root/working.patch" > "$temp_root/selected.patch"
git -C "$repo" apply --cached --recount --unidiff-zero --whitespace=nowarn < "$temp_root/selected.patch"

staged="$(git -C "$repo" diff --cached -- "dir with spaces/file name.txt")"
working="$(git -C "$repo" diff -- "dir with spaces/file name.txt")"
grep -q '^+selected-add$' <<< "$staged"
grep -q '^-three$' <<< "$staged"
grep -q '^+three-selected$' <<< "$staged"
! grep -q '^+unselected-add$' <<< "$staged"
! grep -q '^+unselected-tail$' <<< "$staged"
grep -q '^+unselected-add$' <<< "$working"
grep -q '^+unselected-tail$' <<< "$working"

git -C "$repo" add -- "dir with spaces/file name.txt"
git -C "$repo" diff --cached -- "dir with spaces/file name.txt" > "$temp_root/staged.patch"
node "$project_root/tests/partial-stage.js" \
  "$project_root/internal/app/web/app.js" unstage \
  '+selected-add' '-three' '+three-selected' \
  < "$temp_root/staged.patch" > "$temp_root/unselected.patch"
git -C "$repo" apply --cached --reverse --recount --unidiff-zero --whitespace=nowarn < "$temp_root/unselected.patch"

staged="$(git -C "$repo" diff --cached -- "dir with spaces/file name.txt")"
working="$(git -C "$repo" diff -- "dir with spaces/file name.txt")"
! grep -q '^+selected-add$' <<< "$staged"
! grep -q '^-three$' <<< "$staged"
! grep -q '^+three-selected$' <<< "$staged"
grep -q '^+unselected-add$' <<< "$staged"
grep -q '^+unselected-tail$' <<< "$staged"
grep -q '^+selected-add$' <<< "$working"
grep -q '^-three$' <<< "$working"
grep -q '^+three-selected$' <<< "$working"

echo "Partial line stage/unstage regression passed."
