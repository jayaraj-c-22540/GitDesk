#!/usr/bin/env bash
set -euo pipefail
project_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
temp_root="$(mktemp -d)"
app_pid=""
cleanup() {
  if [[ -n "$app_pid" ]]; then kill "$app_pid" 2>/dev/null || true; fi
  rm -rf "$temp_root"
}
trap cleanup EXIT

git -C "$temp_root" init -b main demo
git -C "$temp_root/demo" config user.name "GitDesk Test"
git -C "$temp_root/demo" config user.email "gitdesk@example.invalid"
printf 'hello\n' > "$temp_root/demo/README.md"
git -C "$temp_root/demo" add README.md
git -C "$temp_root/demo" commit -m "Initial commit"

cd "$project_root"
mkdir -p "$project_root/.tmp/go-build"
mkdir -p "$project_root/.tmp/go-cache"
GOTMPDIR="$project_root/.tmp/go-build" GOCACHE="$project_root/.tmp/go-cache" CGO_ENABLED=0 go test -count=1 -buildvcs=false -tags headless ./...
GOTMPDIR="$project_root/.tmp/go-build" GOCACHE="$project_root/.tmp/go-cache" CGO_ENABLED=0 go build -buildvcs=false -tags headless -o "$temp_root/gitdesk" ./cmd/gitdesk
echo "Core tests and headless build passed."
