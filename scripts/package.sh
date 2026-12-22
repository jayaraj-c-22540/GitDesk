#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
version="${VERSION:-$(tr -d '[:space:]' <"$root/VERSION")}"
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$ ]]; then
  echo "invalid release version: $version" >&2
  exit 1
fi
cd "$root"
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
cp VERSION "$stage/gitdesk-${version}/"
tar -C "$stage" -czf "$archive" "gitdesk-${version}"
sha256sum "$archive" >"$archive.sha256"
echo "$archive"
echo "$archive.sha256"
