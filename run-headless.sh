#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
binary="$root/bin/gitdesk-headless"
if [[ ! -x "$binary" ]]; then
  echo "GitDesk headless binary is missing. Run 'make headless' first." >&2
  exit 1
fi
log_file="$(mktemp)"
app_pid=""
cleanup() {
  if [[ -n "$app_pid" ]]; then
    kill "$app_pid" 2>/dev/null || true
  fi
  rm -f "$log_file"
}
trap cleanup EXIT INT TERM
"$binary" >"$log_file" 2>&1 &
app_pid=$!
url=""
for _ in $(seq 1 100); do
  url="$(grep -Eo 'http://127\.0\.0\.1:[0-9]+/\?token=[0-9a-f]+' "$log_file" | head -n 1 || true)"
  if [[ -n "$url" ]]; then
    break
  fi
  if ! kill -0 "$app_pid" 2>/dev/null; then
    cat "$log_file" >&2
    exit 1
  fi
  sleep 0.1
done
if [[ -z "$url" ]]; then
  cat "$log_file" >&2
  echo "GitDesk did not publish its local URL." >&2
  exit 1
fi
cat "$log_file"
echo
echo "Open GitDesk at: $url"
if command -v xdg-open >/dev/null 2>&1; then
  xdg-open "$url" >/dev/null 2>&1 || true
fi
echo "GitDesk is running. Press Ctrl+C to stop it."
wait "$app_pid"
