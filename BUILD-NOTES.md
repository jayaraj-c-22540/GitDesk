# Build and run notes

This repository contains the GitDesk source and the Ubuntu desktop build.

## Preview immediately

```bash
make headless
./run-headless.sh
```

The script starts GitDesk on a loopback-only authenticated URL and attempts to
open it in your default browser. This preview exercises the same embedded UI and
Go API as the desktop build.

## Build the native Ubuntu desktop app

```bash
./scripts/install-deps-ubuntu.sh
make test
make build
./bin/gitdesk
```

The native build requires GTK 3 and WebKitGTK 4.1 development packages.
`make build` writes the launcher and dynamically linked desktop binary to
`bin/`. Build on the target Ubuntu release to use that system's GTK and WebKitGTK
libraries. Close any running copy before restarting with `./bin/gitdesk`.

CI or source validation without GTK/WebKitGTK headers:

```bash
make test-headless
bash tests/smoke.sh

# Optional browser-level staging validation; requires Chromium and Playwright
make test-ui
```

Install and authenticate GitHub CLI (`gh auth login`) to enable account
repositories, pull requests, checks, checkout, failed-check re-runs, and issue
creation. Core Git workflows do not require GitHub CLI.

## Diff and search validation

Run `make test-headless` for the Go, Git, staging, and JavaScript checks.
With Chromium and Playwright configured as described in the README, run
`make test-ui-workflows` for the desktop workflow tests in Chromium.
Run `make test-native-diff` with the GTK and WebKitGTK development packages
and a graphical session to verify the native diff renderer.

The browser workflow harness supports focused runs after `make headless`.

```bash
node tests/workflows-ui.js bin/gitdesk-headless .tmp/diff-context-results.json --diff-context-only
node tests/workflows-ui.js bin/gitdesk-headless .tmp/diff-search-results.json --diff-search-only
```

The context check covers zero-context staging and the full-file view. The
search check covers clearing and replacing queries, active match highlighting,
smooth navigation, and instant navigation with reduced motion enabled.
