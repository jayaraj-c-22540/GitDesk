APP := gitdesk
PREFIX ?= /usr/local
VERSION ?= $(strip $(shell cat VERSION 2>/dev/null))
BUILD_DIR ?= $(CURDIR)/bin
GOTMPDIR ?= $(CURDIR)/.tmp/go-build
GOCACHE ?= $(CURDIR)/.tmp/go-cache
NATIVE_BIN := $(BUILD_DIR)/$(APP)-native
VERSION_LDFLAG := -X gitdesk/internal/version.Version=$(VERSION)
CLEAN_ENV := env -u LD_LIBRARY_PATH -u LD_PRELOAD -u GTK_PATH -u GTK_EXE_PREFIX -u GTK_DATA_PREFIX -u GTK_MODULES -u GTK_IM_MODULE_FILE -u GIO_EXTRA_MODULES -u GIO_MODULE_DIR -u GI_TYPELIB_PATH -u GSETTINGS_SCHEMA_DIR -u GDK_PIXBUF_MODULE_FILE -u GDK_PIXBUF_MODULEDIR -u LIBGL_DRIVERS_PATH -u LIBVA_DRIVERS_PATH -u VDPAU_DRIVER_PATH -u __EGL_VENDOR_LIBRARY_DIRS

.PHONY: build headless test test-headless test-ui test-ui-workflows test-native-diff verify run install uninstall package clean

build:
	mkdir -p $(BUILD_DIR) $(GOTMPDIR) $(GOCACHE)
	$(CLEAN_ENV) GOTMPDIR=$(GOTMPDIR) GOCACHE=$(GOCACHE) go build -buildvcs=false -trimpath -ldflags="-s -w $(VERSION_LDFLAG)" -o $(NATIVE_BIN) ./cmd/gitdesk
	GOTMPDIR=$(GOTMPDIR) GOCACHE=$(GOCACHE) CGO_ENABLED=0 go build -buildvcs=false -trimpath -ldflags="-s -w $(VERSION_LDFLAG)" -o $(BUILD_DIR)/$(APP) ./cmd/gitdesk-launcher

headless:
	mkdir -p $(BUILD_DIR) $(GOTMPDIR) $(GOCACHE)
	GOTMPDIR=$(GOTMPDIR) GOCACHE=$(GOCACHE) CGO_ENABLED=0 go build -buildvcs=false -tags headless -trimpath -ldflags="$(VERSION_LDFLAG)" -o $(BUILD_DIR)/$(APP)-headless ./cmd/gitdesk

test:
	mkdir -p $(GOTMPDIR) $(GOCACHE)
	$(CLEAN_ENV) GOTMPDIR=$(GOTMPDIR) GOCACHE=$(GOCACHE) go test -buildvcs=false ./...
	$(CLEAN_ENV) GOTMPDIR=$(GOTMPDIR) GOCACHE=$(GOCACHE) go vet -buildvcs=false ./...
	bash -n scripts/*.sh tests/*.sh
	python3 -c 'from pathlib import Path; p = Path("tests/staging-ui.py"); compile(p.read_text(), str(p), "exec")'
	@if command -v node >/dev/null 2>&1; then node --check internal/app/web/app.js && node --check internal/app/web/compare.js && node --check tests/partial-stage.js && node --check tests/stage-state.js && node --check tests/sync-divergence.js; elif command -v gjs >/dev/null 2>&1; then gjs -c 'const GLib = imports.gi.GLib; for (const path of ARGV) { const source = new TextDecoder().decode(GLib.file_get_contents(path)[1]); new Function(source); }' internal/app/web/app.js internal/app/web/compare.js; else echo "JavaScript checker not found; syntax check skipped"; fi
	bash tests/partial-stage.sh
	node tests/stage-state.js internal/app/web/app.js
	node tests/sync-divergence.js internal/app/web/app.js
	node tests/review-diff.js internal/app/web/app.js

test-headless:
	mkdir -p $(GOTMPDIR) $(GOCACHE)
	GOTMPDIR=$(GOTMPDIR) GOCACHE=$(GOCACHE) CGO_ENABLED=0 go test -count=1 -buildvcs=false -tags headless ./...
	GOTMPDIR=$(GOTMPDIR) GOCACHE=$(GOCACHE) CGO_ENABLED=0 go vet -buildvcs=false -tags headless ./...
	bash -n scripts/*.sh tests/*.sh
	python3 -c 'from pathlib import Path; p = Path("tests/staging-ui.py"); compile(p.read_text(), str(p), "exec")'
	@if command -v node >/dev/null 2>&1; then node --check internal/app/web/app.js && node --check internal/app/web/compare.js && node --check tests/partial-stage.js && node --check tests/stage-state.js && node --check tests/sync-divergence.js; elif command -v gjs >/dev/null 2>&1; then gjs -c 'const GLib = imports.gi.GLib; for (const path of ARGV) { const source = new TextDecoder().decode(GLib.file_get_contents(path)[1]); new Function(source); }' internal/app/web/app.js internal/app/web/compare.js; else echo "JavaScript checker not found; syntax check skipped"; fi
	bash tests/partial-stage.sh
	node tests/stage-state.js internal/app/web/app.js
	node tests/sync-divergence.js internal/app/web/app.js
	node tests/review-diff.js internal/app/web/app.js

test-ui: headless
	python3 tests/staging-ui.py --binary $(BUILD_DIR)/$(APP)-headless

test-ui-workflows: headless
	node --check scripts/vendor-icons.mjs
	node --check internal/app/web/motion.js
	node --check internal/app/web/loading.js
	node --check tests/native-diff.js
	node --check tests/review-diff.js
	node --check tests/workflows-ui.js
	node --check tests/fixture-launch.js
	node tests/workflows-ui.js $(BUILD_DIR)/$(APP)-headless

test-native-diff: headless
	$(MAKE) build BUILD_DIR="$(CURDIR)/.tmp/qa-native"
	mkdir -p .tmp/qa-native-diff
	cp .tmp/qa-native/gitdesk .tmp/qa-native-diff/gitdesk
	$(CLEAN_ENV) $(CC) -Wall -Wextra tests/native-diff.c -o .tmp/qa-native-diff/gitdesk-native $$(pkg-config --cflags --libs gtk+-3.0 webkit2gtk-4.1)
	node tests/workflows-ui.js $(BUILD_DIR)/$(APP)-headless .tmp/native-diff-results.json --native-diff-regressions-only

verify: test-headless headless build
	@test "$$($(NATIVE_BIN) --version)" = "gitdesk $(VERSION)"
	@test "$$($(BUILD_DIR)/$(APP) --version)" = "gitdesk $(VERSION)"
	@test "$$($(BUILD_DIR)/$(APP)-headless --version)" = "gitdesk $(VERSION)"

run: build
	$(BUILD_DIR)/$(APP)

install: build
	install -Dm755 $(BUILD_DIR)/$(APP) $(DESTDIR)$(PREFIX)/bin/$(APP)
	install -Dm755 $(NATIVE_BIN) $(DESTDIR)$(PREFIX)/libexec/$(APP)/$(APP)-native
	install -Dm644 packaging/gitdesk.desktop $(DESTDIR)$(PREFIX)/share/applications/gitdesk.desktop
	install -Dm644 packaging/gitdesk.svg $(DESTDIR)$(PREFIX)/share/icons/hicolor/scalable/apps/gitdesk.svg

uninstall:
	rm -f $(DESTDIR)$(PREFIX)/bin/$(APP)
	rm -f $(DESTDIR)$(PREFIX)/libexec/$(APP)/$(APP)-native
	rmdir $(DESTDIR)$(PREFIX)/libexec/$(APP) 2>/dev/null || true
	rm -f $(DESTDIR)$(PREFIX)/share/applications/gitdesk.desktop
	rm -f $(DESTDIR)$(PREFIX)/share/icons/hicolor/scalable/apps/gitdesk.svg

package: build
	VERSION=$(VERSION) bash scripts/package.sh

clean:
	rm -rf bin dist .tmp
