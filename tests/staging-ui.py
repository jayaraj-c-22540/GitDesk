#!/usr/bin/env python3
"""End-to-end regression test for fast, three-state staging controls.

The test launches the embedded GitDesk web UI, opens a temporary Git
repository, performs partial stage and partial unstage operations through the
actual browser interface, and verifies the resulting Git index state.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from typing import Any
from urllib.parse import urlparse

try:
    from playwright.sync_api import Page, sync_playwright
except ImportError as exc:  # pragma: no cover - environment-dependent helper
    raise SystemExit(
        "Playwright is required for this optional UI test: pip install playwright"
    ) from exc


def run(command: list[str], *, cwd: Path | None = None, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        command,
        cwd=cwd,
        env=env,
        check=True,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )


def git(repo: Path, *args: str) -> str:
    return run(["git", *args], cwd=repo).stdout


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def insert_after(lines: list[str], line_number: int, value: str) -> list[str]:
    result = list(lines)
    result.insert(line_number, value)
    return result


def create_repository(root: Path) -> tuple[Path, dict[str, str]]:
    repo = root / "staging ui repository"
    repo.mkdir(parents=True)
    git(repo, "init", "-b", "main")
    git(repo, "config", "user.name", "GitDesk QA")
    git(repo, "config", "user.email", "gitdesk-qa@example.invalid")
    git(repo, "config", "core.quotePath", "false")

    paths = {
        "partial": "directory with spaces/preexisting partial.txt",
        "full": "fully staged file.txt",
        "working": "working only file.txt",
        "line": "directory with spaces/line staging file.txt",
        "large": "large selection file.txt",
    }

    base_lines = [f"line {index:04d}" for index in range(1, 61)]
    write(repo / paths["partial"], "\n".join(base_lines) + "\n")
    write(repo / paths["full"], "base full\n")
    write(repo / paths["working"], "base working\n")
    write(repo / paths["line"], "\n".join(base_lines) + "\n")
    write(repo / paths["large"], "large base\n")
    git(repo, "add", "--", ".")
    git(repo, "commit", "-m", "baseline")

    # Pre-existing partial state: one staged addition plus a later working-only
    # addition, producing porcelain-v2 XY = MM.
    partial_staged = insert_after(base_lines, 4, "PREEXISTING STAGED LINE")
    write(repo / paths["partial"], "\n".join(partial_staged) + "\n")
    git(repo, "add", "--", paths["partial"])
    partial_mixed = insert_after(partial_staged, 48, "PREEXISTING WORKING LINE")
    write(repo / paths["partial"], "\n".join(partial_mixed) + "\n")

    write(repo / paths["full"], "base full\nfully staged change\n")
    git(repo, "add", "--", paths["full"])

    write(repo / paths["working"], "base working\nworking-only change\n")

    # Two separated additions allow a true one-line partial stage in the UI.
    line_changes = insert_after(base_lines, 4, "FIRST UI-STAGED LINE")
    line_changes = insert_after(line_changes, 49, "SECOND WORKING LINE")
    write(repo / paths["line"], "\n".join(line_changes) + "\n")

    large_lines = ["large base", *[f"added performance line {index:04d}" for index in range(1, 701)]]
    write(repo / paths["large"], "\n".join(large_lines) + "\n")
    return repo, paths


def porcelain_xy(repo: Path, path: str) -> str:
    output = git(repo, "status", "--porcelain=v2", "-z", "--", path)
    records = [record for record in output.split("\0") if record]
    if len(records) != 1:
        raise AssertionError(f"expected one status record for {path!r}, got {records!r}")
    fields = records[0].split(" ", 8)
    if len(fields) < 9 or fields[0] != "1":
        raise AssertionError(f"unexpected porcelain-v2 record: {records[0]!r}")
    return fields[1]


def css_string(value: str) -> str:
    return json.dumps(value)


def row_selector(path: str) -> str:
    return f".file-row[data-file={css_string(path)}]"


def row_info(page: Page, path: str) -> dict[str, Any] | None:
    return page.evaluate(
        """
        (path) => {
          const row = [...document.querySelectorAll('.file-row')]
            .find((item) => item.dataset.file === path);
          if (!row) return null;
          const toggle = row.querySelector('.file-stage-toggle');
          const use = toggle?.querySelector('use');
          const box = toggle?.querySelector('.stage-toggle-box');
          const rect = box?.getBoundingClientRect();
          return {
            rowState: row.dataset.stageState,
            buttonState: toggle?.dataset.stageState,
            ariaChecked: toggle?.getAttribute('aria-checked'),
            icon: use?.getAttribute('href') || '',
            title: toggle?.getAttribute('title') || '',
            width: rect?.width || 0,
            height: rect?.height || 0,
          };
        }
        """,
        path,
    )


def wait_for_row_state(page: Page, path: str, expected: str, timeout: int = 10_000) -> None:
    page.wait_for_function(
        """
        ({path, expected}) => {
          const row = [...document.querySelectorAll('.file-row')]
            .find((item) => item.dataset.file === path);
          return row?.dataset.stageState === expected;
        }
        """,
        arg={"path": path, "expected": expected},
        timeout=timeout,
    )


def wait_for_scope(page: Page, scope: str) -> None:
    page.locator(f'[data-file-scope="{scope}"]').click()
    page.wait_for_function(
        "scope => document.querySelector(`[data-file-scope=\"${scope}\"]`)?.classList.contains('active')",
        arg=scope,
    )


def assert_row_visible(page: Page, path: str, expected: bool) -> None:
    count = page.locator(row_selector(path)).count()
    if bool(count) != expected:
        visible_paths = page.locator(".file-row").evaluate_all(
            "rows => rows.map(row => row.dataset.file)"
        )
        raise AssertionError(
            f"row visibility for {path!r}: expected {expected}, found {count}; visible={visible_paths}"
        )


def click_file(page: Page, path: str) -> None:
    page.locator(row_selector(path)).locator(".file-path").click()
    page.wait_for_function(
        "path => document.querySelector('#contentTitle')?.textContent === path",
        arg=path,
    )
    page.locator("#diffView:not(.hidden)").wait_for()


def assert_stage_visual(info: dict[str, Any] | None, expected: str) -> None:
    if not info:
        raise AssertionError("staging row was not rendered")
    expected_aria = {"none": "false", "partial": "mixed", "full": "true"}[expected]
    expected_icon = {"none": "", "partial": "#icon-minus", "full": "#icon-check"}[expected]
    if info["rowState"] != expected or info["buttonState"] != expected:
        raise AssertionError(f"incorrect row/button staging state: {info!r}")
    if info["ariaChecked"] != expected_aria:
        raise AssertionError(f"incorrect aria-checked for {expected}: {info!r}")
    if expected_icon and not info["icon"].endswith(expected_icon):
        raise AssertionError(f"incorrect icon for {expected}: {info!r}")
    if expected == "none" and info["icon"]:
        raise AssertionError(f"unchecked state should not display a mark: {info!r}")
    if info["width"] < 15 or info["height"] < 15:
        raise AssertionError(f"staging control is too small to read: {info!r}")


def launch_app(binary: Path, root: Path) -> tuple[subprocess.Popen[str], str, str, list[str]]:
    env = os.environ.copy()
    env.update(
        {
            "HOME": str(root / "home"),
            "XDG_CONFIG_HOME": str(root / "config"),
            "GH_CONFIG_DIR": str(root / "gh-config"),
            "GIT_TERMINAL_PROMPT": "0",
        }
    )
    (root / "home").mkdir()
    process = subprocess.Popen(
        [str(binary)],
        cwd=binary.parent.parent,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
        start_new_session=True,
    )
    assert process.stdout is not None
    output: list[str] = []
    pattern = re.compile(r"(http://127\.0\.0\.1:\d+/\?token=([0-9a-f]+))")
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        line = process.stdout.readline()
        if line:
            output.append(line.rstrip())
            match = pattern.search(line)
            if match:
                return process, match.group(1), match.group(2), output
        elif process.poll() is not None:
            break
        else:
            time.sleep(0.05)
    raise RuntimeError("GitDesk failed to publish a local URL:\n" + "\n".join(output))


def stop_process(process: subprocess.Popen[str]) -> None:
    if process.poll() is not None:
        return
    try:
        os.killpg(process.pid, signal.SIGTERM)
        process.wait(timeout=5)
    except (ProcessLookupError, subprocess.TimeoutExpired):
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait(timeout=5)


def run_ui_test(binary: Path, chromium: str, screenshot: Path) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="gitdesk-staging-ui-") as temp:
        root = Path(temp)
        repo, paths = create_repository(root)
        process, url, token, app_output = launch_app(binary, root)
        console_errors: list[str] = []
        page_errors: list[str] = []
        network_urls: list[str] = []
        metrics: dict[str, Any] = {}
        try:
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch(
                    executable_path=chromium,
                    headless=True,
                    args=["--no-sandbox", "--disable-dev-shm-usage"],
                )
                context = browser.new_context(viewport={"width": 1600, "height": 1000})
                page = context.new_page()
                page.on(
                    "console",
                    lambda message: console_errors.append(message.text)
                    if message.type == "error"
                    else None,
                )
                page.on("pageerror", lambda error: page_errors.append(str(error)))
                page.on("request", lambda request: network_urls.append(request.url))

                page.goto(url, wait_until="domcontentloaded")
                page.locator("#app").wait_for()
                opened = page.evaluate(
                    """
                    async ({repo, token}) => {
                      const response = await fetch('/api/repositories/open', {
                        method: 'POST',
                        headers: {
                          'Content-Type': 'application/json',
                          'X-GitDesk-Token': token,
                        },
                        body: JSON.stringify({path: repo}),
                      });
                      return {status: response.status, body: await response.json()};
                    }
                    """,
                    {"repo": str(repo), "token": token},
                )
                if opened["status"] != 200 or not opened["body"].get("ok"):
                    raise AssertionError(f"could not open test repository: {opened!r}")
                page.reload(wait_until="domcontentloaded")
                page.locator("#mainView:not(.hidden)").wait_for(timeout=15_000)
                page.wait_for_function(
                    "name => document.querySelector('#repositoryName')?.textContent === name",
                    arg=repo.name,
                )

                # Initial three-state rendering, including a pre-existing partial
                # file with spaces in both the directory and filename.
                assert_stage_visual(row_info(page, paths["partial"]), "partial")
                assert_stage_visual(row_info(page, paths["full"]), "full")
                assert_stage_visual(row_info(page, paths["working"]), "none")
                bulk = page.evaluate(
                    """
                    () => {
                      const button = document.querySelector('#toggleAll');
                      return {
                        state: button?.dataset.stageState,
                        aria: button?.getAttribute('aria-checked'),
                        icon: button?.querySelector('use')?.getAttribute('href') || '',
                      };
                    }
                    """
                )
                if bulk != {
                    "state": "partial",
                    "aria": "mixed",
                    "icon": "/assets/icons.svg#icon-minus",
                }:
                    raise AssertionError(f"bulk staging control is not mixed: {bulk!r}")

                wait_for_scope(page, "staged")
                assert_row_visible(page, paths["partial"], True)
                assert_row_visible(page, paths["full"], True)
                assert_row_visible(page, paths["working"], False)
                wait_for_scope(page, "unstaged")
                assert_row_visible(page, paths["partial"], True)
                assert_row_visible(page, paths["working"], True)
                assert_row_visible(page, paths["full"], False)
                wait_for_scope(page, "all")

                # Stage exactly one added line through the real diff controls.
                click_file(page, paths["line"])
                selectors = page.locator("#diffView [data-diff-select]")
                selectors.first.wait_for()
                if selectors.count() != 2:
                    raise AssertionError(
                        f"expected two independently stageable additions, got {selectors.count()}"
                    )
                selection_start = time.perf_counter()
                selectors.first.click()
                page.wait_for_function(
                    "() => document.querySelector('#partialStageButton')?.disabled === false"
                )
                metrics["single_line_selection_ms"] = round(
                    (time.perf_counter() - selection_start) * 1000, 2
                )
                network_start = len(network_urls)
                stage_start = time.perf_counter()
                page.locator("#partialStageButton").click()
                wait_for_row_state(page, paths["line"], "partial")
                metrics["partial_stage_roundtrip_ms"] = round(
                    (time.perf_counter() - stage_start) * 1000, 2
                )
                stage_requests = [urlparse(value).path for value in network_urls[network_start:]]
                if "/api/state" in stage_requests:
                    raise AssertionError(
                        f"partial staging performed an unnecessary full state reload: {stage_requests!r}"
                    )
                if stage_requests.count("/api/action") != 1 or stage_requests.count("/api/diff") != 1:
                    raise AssertionError(
                        f"partial staging should make one action and one diff request: {stage_requests!r}"
                    )
                metrics["partial_stage_requests"] = stage_requests
                if porcelain_xy(repo, paths["line"]) != "MM":
                    raise AssertionError("one-line partial stage did not produce XY=MM")
                assert_stage_visual(row_info(page, paths["line"]), "partial")

                # The exact regression: a file with only one staged line must be
                # visible in both Staged and Working scopes.
                wait_for_scope(page, "staged")
                assert_row_visible(page, paths["line"], True)
                assert_stage_visual(row_info(page, paths["line"]), "partial")
                wait_for_scope(page, "unstaged")
                assert_row_visible(page, paths["line"], True)
                wait_for_scope(page, "all")

                # An indeterminate file checkbox stages the remaining changes;
                # a checked checkbox then unstages the complete file.
                partial_toggle = page.locator(row_selector(paths["line"])).locator(
                    ".file-stage-toggle"
                )
                partial_toggle.click()
                wait_for_row_state(page, paths["line"], "full")
                if porcelain_xy(repo, paths["line"]) != "M.":
                    raise AssertionError("clicking the minus control did not stage the remainder")
                assert_stage_visual(row_info(page, paths["line"]), "full")
                page.locator(row_selector(paths["line"])).locator(
                    ".file-stage-toggle"
                ).click()
                wait_for_row_state(page, paths["line"], "none")
                if porcelain_xy(repo, paths["line"]) != ".M":
                    raise AssertionError("clicking the checked control did not unstage the file")
                assert_stage_visual(row_info(page, paths["line"]), "none")

                # Re-stage everything and unstage one line from the staged diff;
                # the row must return to the mixed/minus state.
                page.locator(row_selector(paths["line"])).locator(
                    ".file-stage-toggle"
                ).click()
                wait_for_row_state(page, paths["line"], "full")
                click_file(page, paths["line"])
                page.locator("#diffView [data-diff-select]").first.wait_for()
                page.locator("#diffView [data-diff-select]").first.click()
                page.wait_for_function(
                    "() => document.querySelector('#partialStageButton')?.disabled === false"
                )
                page.locator("#partialStageButton").click()
                wait_for_row_state(page, paths["line"], "partial")
                if porcelain_xy(repo, paths["line"]) != "MM":
                    raise AssertionError("one-line partial unstage did not produce XY=MM")
                assert_stage_visual(row_info(page, paths["line"]), "partial")

                # Record the finished tri-state UI for visual review.
                wait_for_scope(page, "all")
                click_file(page, paths["line"])
                screenshot.parent.mkdir(parents=True, exist_ok=True)
                page.screenshot(path=str(screenshot), full_page=True)

                # Exercise hundreds of line toggles in one frame. This catches
                # the former O(lines × DOM) scan that caused visible selection
                # hangs on large diffs.
                click_file(page, paths["large"])
                page.wait_for_function(
                    "() => document.querySelectorAll('#diffView [data-diff-select]').length >= 600"
                )
                performance = page.evaluate(
                    """
                    async () => {
                      const buttons = [...document.querySelectorAll('#diffView [data-diff-select]')]
                        .slice(0, 500);
                      const start = performance.now();
                      for (const button of buttons) button.click();
                      const dispatch = performance.now() - start;
                      await new Promise(requestAnimationFrame);
                      await new Promise(requestAnimationFrame);
                      const total = performance.now() - start;
                      const selected = document.querySelectorAll(
                        '#diffView [data-diff-select].selected'
                      ).length;
                      return {count: buttons.length, selected, dispatch, total};
                    }
                    """
                )
                metrics["bulk_line_selection"] = {
                    "count": performance["count"],
                    "selected": performance["selected"],
                    "dispatch_ms": round(performance["dispatch"], 2),
                    "painted_ms": round(performance["total"], 2),
                }
                if performance["count"] != 500 or performance["selected"] != 500:
                    raise AssertionError(f"large selection did not update all controls: {performance!r}")
                if performance["dispatch"] > 750 or performance["total"] > 1500:
                    raise AssertionError(f"line selection remains unreasonably slow: {performance!r}")

                # The mixed bulk control stages only remaining working changes;
                # once every visible file is fully staged it becomes a check and
                # clicking it again unstages all visible files.
                wait_for_scope(page, "all")
                page.locator("#toggleAll").click()
                page.wait_for_function(
                    """
                    count => {
                      const rows = [...document.querySelectorAll('.file-row')];
                      return rows.length === count
                        && rows.every((row) => row.dataset.stageState === 'full')
                        && document.querySelector('#toggleAll')?.dataset.stageState === 'full';
                    }
                    """,
                    arg=len(paths),
                )
                for path in paths.values():
                    if porcelain_xy(repo, path) != "M.":
                        raise AssertionError(f"bulk staging did not fully stage {path!r}")
                bulk_full = page.evaluate(
                    """
                    () => {
                      const button = document.querySelector('#toggleAll');
                      return {
                        aria: button?.getAttribute('aria-checked'),
                        icon: button?.querySelector('use')?.getAttribute('href') || '',
                      };
                    }
                    """
                )
                if bulk_full != {
                    "aria": "true",
                    "icon": "/assets/icons.svg#icon-check",
                }:
                    raise AssertionError(f"bulk full state is incorrect: {bulk_full!r}")
                page.locator("#toggleAll").click()
                page.wait_for_function(
                    """
                    count => {
                      const rows = [...document.querySelectorAll('.file-row')];
                      return rows.length === count
                        && rows.every((row) => row.dataset.stageState === 'none')
                        && document.querySelector('#toggleAll')?.dataset.stageState === 'none';
                    }
                    """,
                    arg=len(paths),
                )
                for path in paths.values():
                    if porcelain_xy(repo, path) != ".M":
                        raise AssertionError(f"bulk unstaging did not unstage {path!r}")

                if console_errors or page_errors:
                    raise AssertionError(
                        "browser errors detected: "
                        + json.dumps(
                            {"console": console_errors, "page": page_errors},
                            indent=2,
                        )
                    )
                browser.close()
        finally:
            stop_process(process)

        metrics["initial_app_output"] = app_output
        metrics["screenshot"] = str(screenshot)
        return metrics


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--binary",
        type=Path,
        default=Path("bin/gitdesk-headless"),
        help="headless GitDesk binary",
    )
    parser.add_argument(
        "--chromium",
        default=shutil.which("chromium") or shutil.which("chromium-browser") or "",
        help="Chromium executable",
    )
    parser.add_argument(
        "--screenshot",
        type=Path,
        default=Path("docs/qa/staging-tristate-0.5.1.png"),
    )
    args = parser.parse_args()
    binary = args.binary.resolve()
    if not binary.is_file():
        raise SystemExit(f"GitDesk binary not found: {binary}")
    if not args.chromium or not Path(args.chromium).is_file():
        raise SystemExit("Chromium was not found; pass --chromium /path/to/chromium")
    metrics = run_ui_test(binary, args.chromium, args.screenshot.resolve())
    print("Three-state staging browser regression passed.")
    print(json.dumps(metrics, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
