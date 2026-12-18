# Build and run notes

This bundle contains the complete enhanced GitDesk 0.5.2 source.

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

## Motion pass validation

The project-wide animation/transition pass was validated with `make test-headless`, including Go tests, Go vet, shell/Python syntax checks, partial-stage regression tests, and the three-state staging regression test, rewritten-history force-push regression, and diverged-sync routing regression. JavaScript syntax was also checked with `node --check internal/app/web/app.js`.
