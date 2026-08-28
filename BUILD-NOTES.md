# Build and run notes

This bundle contains the complete enhanced GitDesk 0.5.1 source and a prebuilt,
statically linked **Linux amd64 headless preview**.

## Preview immediately

```bash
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

The native build requires GTK 3 and WebKitGTK 4.1 development packages. The
`gitdesk-native` executable is intentionally not prebuilt in this archive: it is
dynamically linked and should be compiled on the target Ubuntu release so it
uses that system's GTK/WebKitGTK ABI. The validation host did not provide those
development headers.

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
