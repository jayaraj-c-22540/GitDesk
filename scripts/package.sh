#!/usr/bin/env bash
set -euo pipefail
version="${VERSION:-0.5.2}"
mkdir -p dist
archive="dist/gitdesk-${version}-linux-amd64.tar.gz"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/gitdesk-${version}"
cp bin/gitdesk bin/gitdesk-native README.md LICENSE "$stage/gitdesk-${version}/"
cp internal/app/web/lucide-license.txt "$stage/gitdesk-${version}/LUCIDE-LICENSE.txt"
if [[ -f CHANGELOG.md ]]; then
  cp CHANGELOG.md "$stage/gitdesk-${version}/"
fi
cp packaging/gitdesk.desktop packaging/gitdesk.svg "$stage/gitdesk-${version}/"
tar -C "$stage" -czf "$archive" "gitdesk-${version}"
echo "$archive"
