#!/usr/bin/env node
"use strict";

// All Git mutations are confined to disposable repositories and an isolated HOME.
const assert = require("node:assert/strict");
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const binary = path.resolve(process.argv[2] || ".tmp/qa-bin/gitdesk-headless");
const report = path.resolve(process.argv[3] || ".tmp/workflows-results.json");
fs.mkdirSync(path.resolve(".tmp"), { recursive: true });
const root = fs.mkdtempSync(path.resolve(".tmp/gitdesk-workflows-"));
const env = {
  ...process.env,
  HOME: path.join(root, "home"),
  XDG_CONFIG_HOME: path.join(root, "config"),
  XDG_DATA_HOME: path.join(root, "data"),
  GH_CONFIG_DIR: path.join(root, "gh"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "safe.bareRepository",
  GIT_CONFIG_VALUE_0: "all",
  QA_LAUNCH_LOG: path.join(root, "launches.jsonl"),
};
fs.mkdirSync(env.HOME);
fs.writeFileSync(env.GIT_CONFIG_GLOBAL,
  "[user]\nname = GitDesk QA\nemail = qa@example.invalid\n" +
  "[init]\ndefaultBranch = main\n[safe]\nbareRepository = all\n" +
  "[protocol \"file\"]\nallow = always\n");
const results = [];
let browser, app, page, token, url;
const errors = [];
const git = (repo, ...args) =>
  execFileSync("git", args, { cwd: repo, env, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
const write = (repo, file, text) => {
  const target = path.join(repo, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
};
const fixture = (name) => {
  const repo = path.join(root, name);
  fs.mkdirSync(repo);
  git(repo, "init", "-b", "main");
  write(repo, "file with spaces.txt", "base\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "Initial commit");
  return repo;
};
async function check(name, run, level = "UI") {
  const start = performance.now();
  try {
    const detail = await run();
    results.push({ name, level, status: "PASS", ms: Math.round(performance.now() - start), detail });
  } catch (error) {
    results.push({ name, level, status: "FAIL", ms: Math.round(performance.now() - start), detail: error.message });
    console.error(`FAIL ${name}: ${error.message}`);
    if (page && !page.isClosed()) {
      await page.screenshot({ path: `${report}.${results.length}.png` }).catch(() => {});
      await page.keyboard.press("Escape");
      if (await page.locator("#historyPanel").isVisible())
        await page.locator('[data-tab="changes"]').click();
    }
  }
  console.log(`${results.at(-1).status} ${name}`);
}
async function request(endpoint, body, method = "POST") {
  return page.evaluate(async ({ endpoint, body, method, token }) => {
    const response = await fetch(endpoint, {
      method,
      headers: { "Content-Type": "application/json", "X-GitDesk-Token": token },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, ...(await response.json()) };
  }, { endpoint, body, method, token });
}
async function action(name, values = {}, expected = true) {
  const result = await request("/api/action", { name, ...values });
  assert.equal(result.ok, expected, JSON.stringify(result));
  return result.data;
}
async function ready() {
  await page.waitForFunction(() => !document.body.classList.contains("is-busy"));
}
async function command(name) {
  await page.keyboard.press("Escape");
  await page.locator('[data-command="palette"]').click();
  await page.locator(`#commandItems [data-command="${name}"]`).click();
}
async function submit(values = {}) {
  if (await page.locator("#settingsForm").isVisible()) {
    assert.equal(await page.locator("#modalLayer").isVisible(), false);
    await page.locator("#settingsForm").evaluate((form, values) => {
      for (const [name, value] of Object.entries(values)) {
        const control = form.elements[name];
        if (typeof value === "boolean") control.checked = value;
        else control.value = value;
      }
    }, values);
    const saved = page.waitForResponse(response => response.url().endsWith("/api/preferences") && response.request().method() === "POST");
    await page.locator('#settingsForm button[type="submit"]').click();
    assert((await saved).ok());
    await page.locator("#repositoryManagerBack").click();
    return;
  }
  for (const [name, value] of Object.entries(values)) {
    const input = page.locator(`#modalBody [name="${name}"]`);
    const tag = await input.evaluate((node) => node.tagName);
    if (typeof value === "boolean") await input.setChecked(value);
    else if (tag === "SELECT") await input.selectOption(value);
    else await input.fill(String(value));
  }
  await page.locator("#modalSubmit").click();
  await ready();
  await page.locator("#modalLayer").waitFor({ state: "hidden" });
}
async function open(repo) {
  await command("open-repository");
  await submit({ path: repo });
  await page.waitForFunction((name) =>
    document.querySelector("#repositoryName").textContent === name, path.basename(repo));
  await page.locator("#modalLayer").waitFor({ state: "hidden" });
}
async function refresh() {
  await page.keyboard.press("Escape");
  await page.locator('.repository-actions [data-command="refresh"]').click();
  await ready();
}
const row = (file) => page.locator(`.file-row[data-file=${JSON.stringify(file)}]`);
async function file(file) {
  await row(file).locator(".file-path").click();
  await ready();
  await page.waitForFunction((file) => document.querySelector("#contentTitle").textContent === file, file);
}
async function launch() {
  app = spawn(binary, [], { env, stdio: ["ignore", "pipe", "pipe"] });
  url = await new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error("server startup timed out")), 15000);
    const listen = (data) => {
      output += data;
      const match = output.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=([a-f0-9]+)/);
      if (match) {
        clearTimeout(timer);
        token = match[1];
        resolve(match[0]);
      }
    };
    app.stdout.on("data", listen);
    app.stderr.on("data", listen);
    app.once("exit", (code) => { clearTimeout(timer); reject(new Error(`server exited ${code}: ${output}`)); });
  });
  browser = await chromium.launch({
    ...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}),
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("dialog", (dialog) => dialog.accept());
  await page.goto(url);
  await ready();
}
async function verifyNewWindow(repo) {
  const secondRepo = fixture("separate workspace");
  await page.locator('[data-menu="file"]').click();
  const newWindow = page.locator('#popover [data-command="new-window"]');
  assert(await newWindow.isEnabled());
  const [second] = await Promise.all([
    page.waitForEvent("popup"),
    newWindow.click(),
  ]);
  try {
    await second.waitForURL("**/windows/*/");
    await second.locator("#welcome").waitFor();
    await second.locator('#welcome [data-command="open-repository"]').click();
    await second.locator("#openRepoPath").fill(secondRepo);
    await second.locator("#modalSubmit").click();
    await second.locator("#mainView").waitFor();
    assert.equal(await second.locator("#repositoryName").textContent(), "separate workspace");
    await page.locator("#welcome").waitFor();
    await open(repo);
    await second.reload();
    await second.locator("#mainView").waitFor();
    assert.equal(await second.locator("#repositoryName").textContent(), "separate workspace");
    assert.equal(await page.locator("#repositoryName").textContent(), path.basename(repo));

    const status = await second.evaluate(async () => {
      const response = await fetch("api/repositories/open", { method: "POST" });
      return response.status;
    });
    assert.equal(status, 403);
  } finally {
    await second.close();
  }

  await page.locator('[data-menu="file"]').click();
  const relaunch = page.locator('#popover [data-command="relaunch"]');
  assert(await relaunch.isEnabled());
  await Promise.all([page.waitForEvent("load"), relaunch.click()]);
  await page.locator("#mainView").waitFor();
  assert.equal(await page.locator("#repositoryName").textContent(), path.basename(repo));
}

async function verifyRepositoryManager(repo, remote) {
  const manager = page.locator("#repositoryManager");
  const manage = async () => {
    await page.locator('[data-command="repository-picker"]').click();
    await page.locator('#popover [data-command="manage-repositories"]').click();
  };
  const filter = manager.getByRole("searchbox", { name: "Search repositories" });
  const repository = (name) => manager.getByRole("listitem").filter({ hasText: name });
  const destination = path.join(root, "manager clone");

  assert.equal(await page.getByText("Local Git", { exact: true }).count(), 0);
  const collaborationStatus = await page.evaluate(async () =>
    Promise.all(["/api/github/repositories", "/api/pull-requests"].map(async (endpoint) =>
      (await fetch(endpoint)).status)));
  assert.deepEqual(collaborationStatus, [404, 404]);

  await manage();
  await manager.getByText("Open, clone, or create a repository to add it here.").waitFor();
  await manager.getByRole("button", { name: "Open repository", exact: true }).click();
  await submit({ path: repo });
  await manager.waitFor({ state: "hidden" });
  await page.locator("#mainView").waitFor();

  await manage();
  await repository("main repository").getByText("Current", { exact: true }).waitFor();
  for (const bar of [".app-header", "#repositoryBar", ".status-bar"]) {
    assert(await page.locator(bar).isVisible());
  }
  assert.deepEqual(
    (await page.locator(".menu-bar button:visible").allTextContents()).map((label) => label.trim()),
    ["File", "Edit", "View", "Repository", "Branch", "Help"],
  );
  assert(await page.locator("#syncButton").evaluate((button) => button.inert));
  await page.locator('[data-menu="help"]').click();
  assert(await page.locator('#popover [data-command="about"]').isVisible());
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+k");
  assert(await page.locator('#commandItems [data-command="pull-options"]').isDisabled());
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+Shift+p");
  assert(!(await page.locator("#modalLayer").isVisible()));

  await manager.getByRole("button", { name: "Clone repository", exact: true }).click();
  await submit({ URL: `file://${remote}`, Path: destination, Branch: "main" });
  await manager.waitFor({ state: "hidden" });

  await manage();
  await filter.fill("missing repository");
  await manager.getByText("No repositories match your search.").waitFor();
  await filter.fill("MAIN REPOSITORY");
  assert.equal(await manager.getByRole("listitem").count(), 1);
  await repository("main repository").getByRole("button", { name: "Open (main repository)", exact: true }).click();
  await manager.waitFor({ state: "hidden" });
  await ready();
  assert.equal(await page.locator("#repositoryName").textContent(), "main repository");
  assert(!(await page.locator("#syncButton").evaluate((button) => button.inert)));
  assert(await page.locator("#syncButton").isEnabled());
  assert(await page.locator("#syncButton").isVisible());
  await page.locator(".status-bar").waitFor();

  await manage();
  await repository("manager clone").getByRole("button", { name: "Remove manager clone from list" }).click();
  await repository("manager clone").waitFor({ state: "detached" });
  await repository("main repository").getByRole("button", { name: "Remove main repository from list" }).click();
  await manager.getByText("Open, clone, or create a repository to add it here.").waitFor();
  await manager.getByRole("button", { name: "Back to welcome" }).click();
  await page.locator("#welcome").waitFor();
  assert.equal(git(destination, "branch", "--show-current"), "main");
  assert.equal(git(repo, "branch", "--show-current"), "main");
  assert.deepEqual(errors, []);
}

async function verifyPinnedChanges() {
  const repo = fixture("pinned changes");
  const local = "settings[local].txt";
  const code = "file with spaces.txt";
  write(repo, local, "shared settings\n");
  git(repo, "add", "--", `:(literal)${local}`);
  git(repo, "commit", "-m", "Add settings fixture");
  git(repo, "branch", "other");
  git(repo, "switch", "-c", "conflicting");
  write(repo, local, "branch settings\n");
  git(repo, "commit", "-am", "Change settings on destination");
  git(repo, "switch", "main");
  write(repo, local, "my settings\n");
  write(repo, code, "code edit\n");
  await open(repo);

  const pin = row(local).locator("[data-file-pin]");
  await page.locator("#repositoryName").hover();
  assert.equal(await pin.evaluate((button) => getComputedStyle(button).opacity), "0");
  await row(local).hover();
  await pin.click();
  await ready();
  await page.locator("#repositoryName").hover();
  assert.equal(await pin.getAttribute("aria-pressed"), "true");
  assert.equal(await pin.evaluate((button) => getComputedStyle(button).opacity), "1");

  await page.reload();
  await row(local).waitFor();
  assert.equal(await pin.getAttribute("aria-pressed"), "true");
  const filter = page.locator("#cycleFileScope");
  for (const scope of ["staged", "unstaged", "kept"]) {
    await filter.click();
    await page.locator(`#cycleFileScope[data-scope="${scope}"]`).waitFor();
  }
  assert.equal(await page.locator(".file-row").count(), 1);
  assert(await row(local).isVisible());
  await filter.click();
  await page.locator('#cycleFileScope[data-scope="all"]').waitFor();
  await page.locator("#toggleAll").click();
  await ready();
  assert.equal(git(repo, "diff", "--cached", "--name-only"), code);

  await action("stage", { paths: [`:(literal)${local}`] });
  const stagedPin = await request("/api/action", { name: "branch-switch", ref: "other", mode: "leave" });
  assert.match(stagedPin.error, /unstage pinned file/);
  assert.equal(git(repo, "stash", "list"), "");
  await action("unstage", { paths: [`:(literal)${local}`] });
  await action("branch-switch", { ref: "conflicting", mode: "leave" }, false);
  assert.equal(git(repo, "branch", "--show-current"), "main");
  assert.equal(git(repo, "stash", "list"), "");
  assert.equal(git(repo, "diff", "--cached", "--name-only"), code);
  assert.equal(fs.readFileSync(path.join(repo, local), "utf8"), "my settings\n");

  await page.locator('[data-command="branch-picker"]').click();
  await page.locator('[data-switch-branch="other"]').click();
  await page.locator("#leaveBranchChanges").click();
  await ready();
  await page.locator("#modalLayer").waitFor({ state: "hidden" });
  assert.equal(git(repo, "branch", "--show-current"), "other");
  assert.equal(git(repo, "stash", "show", "--name-only"), code);
  assert.equal(fs.readFileSync(path.join(repo, local), "utf8"), "my settings\n");

  await action("branch-switch", { ref: "main", mode: "leave" });
  assert.equal(git(repo, "stash", "list").split("\n").length, 1);
  await refresh();
  await row(local).locator(".file-path").click({ button: "right" });
  await page.locator("#popover").getByText("Stop keeping across branch switches").click();
  await ready();
  assert.equal(await pin.getAttribute("aria-pressed"), "false");
}

async function verifyStashMerge() {
  const repo = fixture("stash merge");
  const name = "file with spaces.txt";
  const files = [name, ...Array.from({ length: 14 }, (_, i) => `overlap-${i + 1}.txt`)];
  const writeLines = (lines) => files.forEach((file) => write(repo, file, lines.join("\n") + "\n"));
  const base = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  const stashLines = [...base];
  stashLines[1] = "stashed edit";
  writeLines(base);
  git(repo, "add", ".");
  git(repo, "commit", "-m", "Merge fixture");
  writeLines(stashLines);
  write(repo, "stashed-untracked.txt", "extra from stash\n");
  git(repo, "stash", "push", "-u", "-m", "GitDesk branch stash: main");
  const stashOID = git(repo, "rev-parse", "stash@{0}");
  const local = [...base];
  local[16] = "working edit";
  writeLines(local);
  await open(repo);

  const selectStash = async () => {
    await page.locator("#branchStashList .branch-stash-card").click();
    await page.locator('[data-branch-stash-action="restore"]').click();
    await page.getByRole("heading", { name: "Couldn’t restore the stash" }).waitFor();
  };
  const assertScrollable = async (label) => {
    const list = page.getByRole("list", { name: label, exact: true });
    await list.getByText(name, { exact: true }).waitFor();
    assert.equal(await list.getByRole("listitem").count(), files.length);
    assert(await list.evaluate((node) => {
      node.scrollTop = node.scrollHeight;
      return node.scrollTop > 0;
    }), `${label} should scroll when its contents exceed the available space`);
  };
  await page.locator("#viewBranchStashButton").click();
  await selectStash();
  await assertScrollable("Overlapping files");
  assert(!fs.existsSync(path.join(repo, "stashed-untracked.txt")), "restore touched files before confirmation");
  await page.getByRole("button", { name: "Merge changes", exact: true }).click();
  await page.locator("#modalLayer").waitFor({ state: "hidden" });
  const merged = fs.readFileSync(path.join(repo, name), "utf8");
  assert.match(merged, /stashed edit/);
  assert.match(merged, /working edit/);
  assert.equal(fs.readFileSync(path.join(repo, "stashed-untracked.txt"), "utf8"), "extra from stash\n");
  assert.equal(git(repo, "diff", "--cached", "--name-only"), "");
  assert.equal(git(repo, "rev-parse", "stash@{0}"), stashOID);

  const conflicting = [...local];
  conflicting[1] = "incompatible working edit";
  const expected = conflicting.join("\n") + "\n";
  writeLines(conflicting);
  fs.unlinkSync(path.join(repo, "stashed-untracked.txt"));
  await selectStash();
  await page.getByRole("button", { name: "Merge changes", exact: true }).click();
  await assertScrollable("Conflicting files");
  assert(!(await page.getByRole("list", { name: "Overlapping files" }).isVisible()));
  assert.equal(fs.readFileSync(path.join(repo, name), "utf8"), expected);
  assert(!fs.existsSync(path.join(repo, "stashed-untracked.txt")));
  assert.equal(git(repo, "diff", "--cached", "--name-only"), "");
  assert.equal(git(repo, "rev-parse", "stash@{0}"), stashOID);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
}

async function verifyBranchStashList(repo) {
  const tracked = "file with spaces.txt";
  const panel = page.locator("#branchStashPanel");
  const cards = panel.locator(".branch-stash-card");
  git(repo, "branch", "qa/other");
  write(repo, tracked, "LIVE OTHER\n");
  git(repo, "add", tracked);
  write(repo, "saved untracked.txt", "leave on main\n");
  await refresh();

  await page.locator('[data-command="branch-picker"]').click();
  await page.locator('[data-switch-branch="qa/other"]').click();
  await page.locator("#leaveBranchChanges").click();
  await ready();
  await page.locator("#modalLayer").waitFor({ state: "hidden" });
  assert.equal(git(repo, "branch", "--show-current"), "qa/other");
  assert.equal(git(repo, "status", "--porcelain"), "");
  await action("branch-switch", { ref: "main" });
  await refresh();

  write(repo, tracked, "ONE CLICK SAVE\n");
  await refresh();
  const toolbar = await page.locator(".file-toolbar").evaluate((node) => {
    const stage = node.querySelector("#toggleAll").getBoundingClientRect();
    const stash = node.querySelector("#stashChangesButton").getBoundingClientRect();
    const filter = node.querySelector("#cycleFileScope").getBoundingClientRect();
    return {
      leftGap: stash.left - stage.right,
      buttonGap: filter.left - stash.right,
      rightGap: node.getBoundingClientRect().right - filter.right,
    };
  });
  assert(toolbar.leftGap > toolbar.buttonGap, "extra space should be before the Stash and filter controls");
  assert(toolbar.buttonGap >= 0 && toolbar.buttonGap <= 4, "Stash should sit just before the filter");
  assert(Math.abs(toolbar.rightGap) < 1, "filter should reach the right edge of the toolbar");
  await page.locator("#stashChangesButton").click();
  await ready();
  assert.equal(git(repo, "branch", "--show-current"), "main");
  assert.equal(git(repo, "status", "--porcelain"), "");
  assert.equal(git(repo, "stash", "list").split("\n").length, 2);
  await page.locator("#branchStashBanner").getByText("This branch has 2 stashes", { exact: true }).waitFor();
  await page.locator("#viewBranchStashButton").click();
  await panel.waitFor();
  assert(!(await page.locator("#changesPanel").isVisible()));
  assert(!(await page.locator('[data-tab="history"]').isVisible()));
  assert(!(await page.locator("#commitForm").isVisible()));
  assert.equal(await cards.count(), 2);
  await cards.nth(0).getByText("· 1 file", { exact: true }).waitFor();
  await cards.nth(1).getByText("· 2 files", { exact: true }).waitFor();

  const originalOID = await cards.nth(1).getAttribute("data-stash-oid");
  const stale = await request("/api/action", {
    name: "branch-stash-discard", ref: "stash@{0}", options: { stashOID: originalOID },
  });
  assert.match(stale.error, /stash list changed/);
  await cards.nth(0).click();
  await page.waitForFunction(() => document.querySelector("#stashDiffView")?.textContent.includes("ONE CLICK SAVE"));
  await page.locator('[data-branch-stash-action="discard"]').click();
  await ready();
  assert.equal(await cards.count(), 1);
  assert.equal(await cards.first().getAttribute("data-stash-oid"), originalOID);
  await cards.first().click();
  await page.locator('[data-branch-stash-file="saved untracked.txt"]').waitFor();
  await page.locator('[data-branch-stash-action="restore"]').click();
  await ready();
  await panel.waitFor({ state: "hidden" });
  await page.locator("#changesPanel").waitFor();
  assert.match(git(repo, "diff", "--cached"), /LIVE OTHER/);
  assert.match(git(repo, "diff", "--cached", "--", "saved untracked.txt"), /leave on main/);
  assert.equal(fs.readFileSync(path.join(repo, "saved untracked.txt"), "utf8"), "leave on main\n");
  fs.unlinkSync(path.join(repo, "saved untracked.txt"));
  await action("unstage", { paths: [tracked, "saved untracked.txt"] });
  await refresh();
  assert.deepEqual(errors, []);
}

async function measureLargeDiff() {
  const large = fixture("performance repository");
  await open(large);
  if (await page.locator("#wrapDiffButton").getAttribute("aria-pressed") !== "true") {
    await page.locator("#wrapDiffButton").click();
    await page.waitForFunction(() => document.querySelector("#wrapDiffButton").getAttribute("aria-pressed") === "true");
  }
  await page.locator("#unifiedMode").click();
  await page.waitForFunction(() => document.querySelector("#unifiedMode").classList.contains("active"));
  write(large, "file with spaces.txt", "base\n" + Array.from({ length: 2000 }, (_, i) => `added line ${i}`).join("\n") + "\n");
  await refresh();
  await page.evaluate(() => {
    const render = renderDiff;
    window.qaOriginalRender = render;
    window.qaDiffTiming = { start: 0, renderDOMMS: 0, paintMS: null };
    const row = document.querySelector('.file-row[data-file="file with spaces.txt"]');
    const started = () => { window.qaDiffTiming.start = performance.now(); };
    row.addEventListener("pointerdown", started, { once: true });
    window.qaDiffTimingCleanup = () => row.removeEventListener("pointerdown", started);
    renderDiff = (...args) => {
      const timing = window.qaDiffTiming;
      const start = performance.now();
      const result = render(...args);
      timing.renderDOMMS = performance.now() - start;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        timing.paintMS = performance.now() - timing.start;
      }));
      return result;
    };
  });
  const start = performance.now();
  let renderDOMMS, renderMS;
  try {
    await file("file with spaces.txt");
    await page.waitForFunction(() => window.qaDiffTiming.paintMS !== null);
    const timing = await page.evaluate(() => window.qaDiffTiming);
    renderDOMMS = timing.renderDOMMS;
    renderMS = timing.paintMS;
  } finally {
    await page.evaluate(() => {
      renderDiff = window.qaOriginalRender;
      window.qaDiffTimingCleanup();
      delete window.qaOriginalRender;
      delete window.qaDiffTimingCleanup;
      delete window.qaDiffTiming;
    });
  }
  const automationRoundTripMS = performance.now() - start;
  assert.equal(await page.locator("#diffView [data-diff-select]").count(), 2000);
  const measureSelection = (limit = 2000) => page.evaluate(async (limit) => {
    clearSelectedDiffLines();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const start = performance.now();
    const numbers = [
      ...[...document.querySelectorAll('#diffView .diff-line[data-diff-line]')].map((line) => line.querySelector(".line-no")),
      ...document.querySelectorAll('#diffView .split-no[data-diff-line]'),
    ].slice(0, limit);
    numbers[0].dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, buttons: 1 }));
    for (const number of numbers.slice(1)) number.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, buttons: 1 }));
    document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    const dispatchMS = performance.now() - start;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return {
      ms: performance.now() - start,
      dispatchMS,
      count: document.querySelectorAll('#diffView .line-code.line-selected, #diffView .split-code.line-selected').length,
      staged: document.querySelectorAll('#diffView [data-diff-select][aria-checked="true"]').length,
    };
  }, limit);
  const paint = await measureSelection();
  assert.equal(paint.count, 2000);
  assert.equal(paint.staged, 0, "drag selection must not pretend to stage lines");
  assert.equal(git(large, "diff", "--cached"), "", "drag highlighting must not change the Git index");
  assert(paint.ms < 100, `selection paint ${paint.ms}ms exceeds 100ms`);
  assert(renderMS < 200, `diff render ${renderMS}ms exceeds 200ms`);
  const single = await measureSelection(1);
  assert.equal(single.count, 1);
  assert(single.ms < 100, `single-line selection paint ${single.ms}ms exceeds 100ms`);
  const layouts = [];
  for (const mode of ["unified", "split"]) {
    await page.locator(`#${mode}Mode`).click();
    await page.waitForFunction((mode) => document.querySelector("#diffView").dataset.layout === mode, mode);
    const sample = await measureSelection();
    assert.equal(sample.count, 2000);
    assert(sample.ms < 100, `${mode} selection paint ${sample.ms}ms exceeds 100ms`);
    layouts.push({ mode, wrap: true, selectionPaintMS: Math.round(sample.ms) });
  }
  await page.locator("#wrapDiffButton").click();
  await page.waitForFunction(() => !document.querySelector("#diffView").classList.contains("wrap-lines"));
  for (const mode of ["unified", "split"]) {
    await page.locator(`#${mode}Mode`).click();
    await page.waitForFunction((mode) => document.querySelector("#diffView").dataset.layout === mode, mode);
    const unwrapped = await measureSelection();
    assert.equal(unwrapped.count, 2000);
    assert(unwrapped.ms < 150, `unwrapped ${mode} selection paint ${unwrapped.ms}ms exceeds 150ms`);
    layouts.push({ mode, wrap: false, selectionPaintMS: Math.round(unwrapped.ms) });
    if (mode === "unified") {
      await page.setViewportSize({ width: 1024, height: 900 });
      assert(await page.locator("#diffView").evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
        "short unwrapped lines retained an obsolete viewport width");
      await page.setViewportSize({ width: 1440, height: 1000 });
    }
  }
  await page.locator("#wrapDiffButton").click();
  await page.locator("#unifiedMode").click();
  await page.waitForFunction(() => document.querySelector("#diffView").dataset.layout === "unified" && document.querySelector("#diffView").classList.contains("wrap-lines"));
  const lastLine = page.locator("#diffView [data-diff-select]").last();
  await lastLine.scrollIntoViewIfNeeded();
  const lastBox = await lastLine.boundingBox();
  assert(lastBox && lastBox.height >= 22 && lastBox.width >= 24, "offscreen line did not lay out when scrolled into view");
  await lastLine.click();
  await ready();
  assert.match(git(large, "diff", "--cached"), /added line 1999/);
  assert.equal(git(large, "diff", "--cached", "--numstat").split(/\s+/)[0], "1");
  write(large, "long wrapped.txt", "start " + "wrapped content ".repeat(1000) + " end\n");
  await refresh();
  await file("long wrapped.txt");
  const wrapped = await page.locator("#diffView .diff-line.add").evaluate((line) => {
    const row = line.getBoundingClientRect();
    const code = line.querySelector(".line-code").getBoundingClientRect();
    return { rowHeight: row.height, codeHeight: code.height, bottom: row.bottom, codeBottom: code.bottom };
  });
  assert(wrapped.codeHeight > 25 && wrapped.rowHeight >= wrapped.codeHeight && wrapped.bottom >= wrapped.codeBottom,
    `row containment clipped wrapped text: ${JSON.stringify(wrapped)}`);
  write(large, "long wrapped.txt", Array.from({ length: 2000 }, (_, index) => `short line ${index}\n`).join("")
    + "LONGEST OFFSCREEN LINE " + "wide content ".repeat(1000) + "\n");
  await refresh();
  await file("long wrapped.txt");
  await page.locator("#wrapDiffButton").click();
  await page.waitForFunction(() => !document.querySelector("#diffView").classList.contains("wrap-lines"));
  const widthBefore = await page.locator("#diffView").evaluate((node) => {
    node.scrollTop = 0;
    return node.scrollWidth;
  });
  assert(widthBefore > 5000, "offscreen longest line lost its horizontal scroll width");
  await page.locator("#diffView [data-diff-select]").last().scrollIntoViewIfNeeded();
  assert.equal(await page.locator("#diffView").evaluate((node) => node.scrollWidth), widthBefore);
  await page.locator("#diffView [data-diff-select]").last().click();
  await ready();
  assert.equal(git(large, "diff", "--cached", "--numstat", "--", "long wrapped.txt").split(/\s+/)[0], "1");
  assert.match(git(large, "diff", "--cached", "--", "long wrapped.txt"), /LONGEST OFFSCREEN LINE/);
  await page.locator("#wrapDiffButton").click();
  for (const width of [1440, 1280, 1024]) {
    await page.setViewportSize({ width, height: 768 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `horizontal viewport overflow at ${width}px`);
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  return {
    lines: 2000,
    renderMS: Math.round(renderMS),
    automationRoundTripMS: Math.round(automationRoundTripMS),
    renderDOMMS: Math.round(renderDOMMS),
    selectionDispatchMS: Math.round(paint.dispatchMS),
    selectionPaintMS: Math.round(paint.ms),
    singleLinePaintMS: Math.round(single.ms),
    layouts,
  };
}
async function timeHistoryInteraction(selector, expected, key = "") {
  await page.evaluate(({ expected, key }) => {
    performance.clearResourceTimings();
    const probe = { start: 0, marks: {}, done: false };
    window.qaHistoryTiming = probe;
    let queued = false;
    const sample = () => {
      if (!probe.start || queued) return;
      queued = true;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        queued = false;
        const checks = {
          ...(expected.listCount ? { list: document.querySelectorAll(".history-item").length === expected.listCount } : {}),
          ...(expected.subject ? {
            metadata: document.querySelector(".commit-summary-title")?.textContent === expected.subject
              && document.querySelectorAll("[data-commit-file]").length === 2,
          } : {}),
          ...(expected.marker ? {
            diff: document.querySelector("#commitDiffView")?.textContent.includes(expected.marker)
              && document.querySelector("#contentTitle")?.textContent === expected.file
              && document.querySelector("#contentSubtitle")?.textContent.includes(expected.subject),
          } : {}),
        };
        for (const [name, ready] of Object.entries(checks)) {
          if (ready && probe.marks[name] === undefined)
            probe.marks[name] = performance.now() - probe.start;
        }
        if (Object.keys(checks).every((name) => probe.marks[name] !== undefined)) {
          probe.done = true;
          observer.disconnect();
        }
      }));
    };
    const observer = new MutationObserver(sample);
    observer.observe(document.querySelector("#mainView"), { childList: true, subtree: true, attributes: true });
    const eventName = key ? "keydown" : "pointerdown";
    const started = (event) => {
      if (key && event.key !== key) return;
      document.removeEventListener(eventName, started, true);
      probe.start = performance.now();
      sample();
    };
    document.addEventListener(eventName, started, true);
    window.qaHistoryTimingCleanup = () => {
      observer.disconnect();
      document.removeEventListener(eventName, started, true);
    };
  }, { expected, key });
  const start = performance.now();
  try {
    if (key) await page.locator(selector).press(key);
    else await page.locator(selector).click();
    await page.waitForFunction(() => window.qaHistoryTiming.done);
    const timing = await page.evaluate(() => window.qaHistoryTiming);
    const resources = await page.evaluate((start) => performance.getEntriesByType("resource")
      .filter((entry) => entry.startTime >= start && new URL(entry.name).pathname.startsWith("/api/"))
      .map((entry) => ({ path: new URL(entry.name).pathname, ms: Math.round(entry.duration) })), timing.start);
    return {
      ...Object.fromEntries(Object.entries(timing.marks).map(([name, ms]) => [`${name}PaintMS`, Math.round(ms)])),
      automationRoundTripMS: Math.round(performance.now() - start),
      requests: resources,
    };
  } finally {
    await page.evaluate(() => {
      window.qaHistoryTimingCleanup();
      delete window.qaHistoryTimingCleanup;
      delete window.qaHistoryTiming;
    });
  }
}

async function measureHistory() {
  const repo = fixture("history performance repository");
  const base = git(repo, "rev-parse", "HEAD");
  const imported = [];
  let mark = 0;
  for (let index = 0; index < 1000; index++) {
    const first = index === 999
      ? Array.from({ length: 2000 }, (_, line) => `large history line ${String(line).padStart(4, "0")}`).join("\n") + "\n"
      : `first revision ${index}\n`;
    const second = `second revision ${index}\n`;
    for (const text of [first, second])
      imported.push(`blob\nmark :${++mark}\ndata ${Buffer.byteLength(text)}\n${text}`);
    const message = `History perf ${String(index).padStart(4, "0")}\n`;
    imported.push(`commit refs/heads/main\ncommitter GitDesk QA <qa@example.invalid> ${1710000000 + index} +0000\ndata ${Buffer.byteLength(message)}\n${message}${index === 0 ? `from ${base}\n` : ""}M 100644 :${mark - 1} first.txt\nM 100644 :${mark} second.txt\n`);
  }
  execFileSync("git", ["fast-import", "--quiet"], { cwd: repo, env, input: imported.join("\n") });
  git(repo, "reset", "--hard", "main");
  await open(repo);
  if (await page.locator("#wrapDiffButton").getAttribute("aria-pressed") !== "true") {
    await page.locator("#wrapDiffButton").click();
    await page.waitForFunction(() => document.querySelector("#wrapDiffButton").getAttribute("aria-pressed") === "true");
  }
  await page.locator("#unifiedMode").click();
  await page.waitForFunction(() => document.querySelector("#unifiedMode").classList.contains("active"));
  const opened = await timeHistoryInteraction('[data-tab="history"]', {
    listCount: 100, subject: "History perf 0999", file: "first.txt", marker: "+large history line 0000",
  });
  await ready();
  await page.locator(".history-item").first().evaluate((node) => { window.qaFirstHistoryRow = node; });
  const selected = await timeHistoryInteraction('.history-item:nth-of-type(2)', {
    subject: "History perf 0998", file: "first.txt", marker: "+first revision 998",
  });
  await ready();
  const rowRetained = await page.locator(".history-item").first().evaluate((node) => node === window.qaFirstHistoryRow);
  await page.evaluate(() => { delete window.qaFirstHistoryRow; });
  const fileSelected = await timeHistoryInteraction('[data-commit-file="second.txt"]', {
    subject: "History perf 0998", file: "second.txt", marker: "+second revision 998",
  });
  await ready();
  const largeSelected = await timeHistoryInteraction('.history-item:first-of-type', {
    subject: "History perf 0999", file: "first.txt", marker: "+large history line 0000",
  });
  await ready();
  await page.locator(".history-item").nth(59).scrollIntoViewIfNeeded();
  const scrollBefore = await page.locator("#historyList").evaluate((node) => node.scrollTop);
  const scrolledSelected = await timeHistoryInteraction('.history-item:nth-of-type(60)', {
    subject: "History perf 0940", file: "first.txt", marker: "+first revision 940",
  });
  await ready();
  const scrollAfter = await page.locator("#historyList").evaluate((node) => node.scrollTop);
  assert(Math.abs(scrollAfter - scrollBefore) <= 1, "commit selection changed history-list scroll position");
  const more = await timeHistoryInteraction("#historyMore", { listCount: 200 });
  await ready();
  assert.equal(new Set(await page.locator(".history-item").evaluateAll((nodes) => nodes.map((node) => node.dataset.commit))).size, 200);
  await page.locator("#historySearch").fill("History perf 099");
  const searched = await timeHistoryInteraction("#historySearch", { listCount: 10 }, "Enter");
  await ready();
  for (const [label, timing, name, limit] of [
    ["History list", opened, "listPaintMS", 100],
    ["Initial commit metadata", opened, "metadataPaintMS", 150],
    ["Initial commit diff", opened, "diffPaintMS", 200],
    ["Commit metadata", selected, "metadataPaintMS", 100],
    ["Commit diff", selected, "diffPaintMS", 100],
    ["Commit-file diff", fileSelected, "diffPaintMS", 100],
    ["Large commit diff", largeSelected, "diffPaintMS", 100],
    ["Scrolled commit diff", scrolledSelected, "diffPaintMS", 100],
    ["History next page", more, "listPaintMS", 100],
    ["History search", searched, "listPaintMS", 100],
  ]) assert(timing[name] < limit, `${label} ${timing[name]}ms exceeds ${limit}ms`);
  assert(rowRetained, "commit selection rebuilt the history rows");
  assert(!selected.requests.some((request) => request.path === "/api/history"), "commit selection reloaded history");
  assert.equal(fileSelected.requests.filter((request) => request.path === "/api/diff").length, 1);
  await page.locator('[data-tab="changes"]').click();
  return { commits: 1001, initialPage: 100, opened, selected, fileSelected, largeSelected, scrolledSelected, more, searched, rowRetained, scrollPreserved: true };
}

async function verifyAppearance(repo) {
  const fileName = "preview-ui.js";
  write(repo, fileName, 'export const review = {\n  theme: "system",\n  wrapLines: true,\n};\n');
  await refresh();
  await file(fileName);
  const sprite = await page.request.get(new URL("/assets/icons.svg", url).href);
  assert(sprite.ok(), "local icon sprite did not load");
  const symbols = new Set([...(await sprite.text()).matchAll(/<symbol id="([^"]+)"/g)].map((match) => match[1]));
  assert.equal(symbols.size, 50);
  const references = await page.locator("svg use").evaluateAll((uses) => uses.map((use) => use.getAttribute("href").split("#")[1]));
  for (const reference of references) assert(symbols.has(reference), `missing Lucide symbol ${reference}`);
  const license = await page.request.get(new URL("/assets/lucide-license.txt", url).href);
  assert(license.ok() && (await license.text()).includes("Lucide Icons and Contributors"), "bundled icon license is missing");
  const samples = [];
  for (const [theme, scheme] of [["dark", "dark"], ["light", "light"], ["system", "light"], ["system", "dark"]]) {
    await page.emulateMedia({ colorScheme: scheme });
    await command("settings");
    await submit({ theme });
    for (const width of [1440, 1024]) {
      await page.setViewportSize({ width, height: 900 });
      const sample = await page.evaluate(() => {
        const rgb = (color) => color.match(/[\d.]+/g).slice(0, 3).map(Number);
        const luminance = (color) => rgb(color).map((value) => {
          value /= 255;
          return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        }).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
        const background = getComputedStyle(document.querySelector(".content-toolbar")).backgroundColor;
        const ratio = (foreground, ground = background) => {
          const a = luminance(foreground), b = luminance(ground);
          return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        };
        const code = document.querySelector("#diffView .diff-line.add .line-code");
        const ancestors = [];
        for (let node = code; node; node = node.parentElement) ancestors.push(node);
        let codeBackground = [255, 255, 255];
        for (const node of ancestors.reverse()) {
          const color = getComputedStyle(node).backgroundColor.match(/[\d.]+/g).map(Number);
          const alpha = color[3] ?? 1;
          codeBackground = color.slice(0, 3).map((value, index) => value * alpha + codeBackground[index] * (1 - alpha));
        }
        const unnamed = [...document.querySelectorAll("button")].filter((button) =>
          button.getClientRects().length && !button.textContent.trim()
          && !button.getAttribute("aria-label") && !button.getAttribute("aria-labelledby")
          && !button.title).map((button) => button.id || button.className);
        const toggle = document.querySelector("#toggleAll .stage-toggle-box").getBoundingClientRect();
        const summary = document.querySelector("#fileSummary").getBoundingClientRect();
        return {
          background,
          toolbar: getComputedStyle(document.querySelector("#repositoryBar")).backgroundColor,
          action: getComputedStyle(document.querySelector("#commitButton")).backgroundColor,
          textContrast: ratio(getComputedStyle(document.querySelector("#contentTitle")).color),
          secondaryContrast: ratio(getComputedStyle(document.querySelector("#contentSubtitle")).color),
          codeContrast: ratio(getComputedStyle(code).color, `rgb(${codeBackground.join(",")})`),
          overflow: document.documentElement.scrollWidth > innerWidth,
          unnamed,
          bulkAligned: summary.left >= toggle.right && Math.abs((summary.top + summary.bottom) / 2 - (toggle.top + toggle.bottom) / 2) <= 2,
        };
      });
      assert(!sample.overflow, `viewport overflow for ${theme}/${scheme} at ${width}px`);
      assert(sample.textContrast >= 4.5 && sample.secondaryContrast >= 4.5 && sample.codeContrast >= 4.5,
        `low text contrast: ${JSON.stringify(sample)}`);
      assert.deepEqual(sample.unnamed, [], "icon-only controls need accessible names");
      assert(sample.bulkAligned, "bulk staging checkbox and label must stay on the same line");
      assert.equal(sample.background, scheme === "light" ? "rgb(255, 255, 255)" : "rgb(36, 41, 46)");
      assert.equal(sample.toolbar, scheme === "light" ? "rgb(36, 41, 46)" : "rgb(29, 33, 37)");
      assert.equal(sample.action, "rgb(3, 102, 214)");
      samples.push({ theme, scheme, width, ...sample });
    }
    if (theme !== "system") {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.screenshot({ path: path.resolve(`.tmp/modern-minimal-${theme}.png`) });
    }
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await command("settings");
  assert.equal(await page.locator(".modal").evaluate((node) => getComputedStyle(node).animationName), "none");
  await submit({ theme: "dark" });
  await page.locator('[data-command="repository-picker"]').click();
  assert.equal(await page.locator('[data-command="repository-picker"]').getAttribute("aria-expanded"), "true");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator('[data-command="repository-picker"]').getAttribute("aria-expanded"), "false");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await action("discard", { paths: [fileName] });
  await refresh();
  return { icons: symbols.size, themes: samples, reducedMotion: true, namedControls: true };
}

async function verifyCompleteLineReview() {
  const repo = fixture("complete line review");
  const name = "file with spaces.txt";
  const base = Array.from({ length: 60 }, (_, index) => `base ${index + 1}`);
  write(repo, name, base.join("\n") + "\n");
  git(repo, "commit", "-am", "Line review baseline");
  const changed = [...base];
  changed.splice(5, 0, "FIRST CHECKBOX CHANGE");
  changed.splice(50, 0, "SECOND CHECKBOX CHANGE");
  write(repo, name, changed.join("\n") + "\n");
  await open(repo);
  for (const mode of ["unified", "split"]) {
    await page.locator(`#${mode}Mode`).click();
    await file(name);
    const buttons = page.locator("#diffView [data-diff-select]");
    assert.equal(await buttons.count(), 2);
    await buttons.first().evaluate((node) => { window.qaCheckboxNode = node; });
    await buttons.first().click();
    await ready();
    assert.match(await page.locator("#diffView").innerText(), /FIRST CHECKBOX CHANGE/);
    assert.match(await page.locator("#diffView").innerText(), /SECOND CHECKBOX CHANGE/,
      "staging one line hid the remaining changes");
    assert.equal(await buttons.count(), 2, "line staging must retain the complete diff");
    assert.equal(await buttons.first().getAttribute("aria-checked"), "true");
    assert.equal(await buttons.last().getAttribute("aria-checked"), "false");
    assert.equal(await page.locator("#stageModeButton span").innerText(), "All changes");
    assert(await buttons.first().evaluate((node) => node === window.qaCheckboxNode), "line staging rebuilt an unchanged review");
    assert.match(git(repo, "diff", "--cached"), /FIRST CHECKBOX CHANGE/);
    assert(!git(repo, "diff", "--cached").includes("SECOND CHECKBOX CHANGE"));
    if (mode === "unified") {
      await page.locator("#stageModeButton").click();
      await ready();
      assert.equal(await page.locator("#stageModeButton span").innerText(), "Staged");
      assert.equal(await buttons.count(), 1);
      await page.locator("#stageModeButton").click();
      await ready();
      assert.equal(await page.locator("#stageModeButton span").innerText(), "Working tree");
      assert.equal(await buttons.count(), 1);
      assert.match(await page.locator("#diffView").innerText(), /SECOND CHECKBOX CHANGE/);
      await page.locator("#stageModeButton").click();
      await ready();
      assert.equal(await page.locator("#stageModeButton span").innerText(), "All changes");
      assert.equal(await buttons.count(), 2);
    }
    await buttons.first().click();
    await ready();
    assert.equal(git(repo, "diff", "--cached"), "");
    assert.equal(await buttons.count(), 2);
    assert.equal(await buttons.first().getAttribute("aria-checked"), "false");
    await page.evaluate(() => { delete window.qaCheckboxNode; });
  }

  const blanks = fixture("checkbox blank line alignment");
  write(blanks, name, "heading\nparagraph\n\nnext\n");
  git(blanks, "commit", "-am", "Blank line baseline");
  const edited = "heading\nparagraph\nstaged edit\n\n\nnext\n";
  write(blanks, name, edited);
  await open(blanks);
  await file(name);
  const diff = page.locator("#diffView");
  const buttons = diff.locator("[data-diff-select]");
  assert.equal(await buttons.count(), 2);
  const nextCheckbox = await buttons.last().elementHandle();
  await buttons.first().click();
  await ready();
  assert(await buttons.last().evaluate((node, previous) => node === previous, nextCheckbox),
    "staging an adjacent insertion moved the next checkbox");
  await nextCheckbox.dispose();
  assert.equal(await buttons.count(), 2);
  assert.equal(await buttons.first().getAttribute("aria-checked"), "true");
  assert.equal(await buttons.last().getAttribute("aria-checked"), "false");
  await buttons.last().click();
  await ready();
  assert.equal(git(blanks, "diff", "--"), "");
  assert.equal(fs.readFileSync(path.join(blanks, name), "utf8"), edited);
  assert.equal(await page.locator("#toastStack").getByText("Unable to show diff").count(), 0);
}

async function verifyInterfaceMotion() {
  const repo = fixture("interface motion");
  await open(repo);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.evaluate(() => {
    window.qaMotion = { intro: false, exit: false, inert: false };
    window.qaMotionObserver = new MutationObserver((records) => {
      for (const record of records) for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.classList.contains("file-row"))
          window.qaMotion.intro ||= node.getAnimations().length > 0;
        if (node.classList.contains("file-row-ghost")) {
          window.qaMotion.exit = node.getAnimations().length > 0;
          window.qaMotion.inert = node.inert && node.getAttribute("aria-hidden") === "true";
        }
      }
    });
    window.qaMotionObserver.observe(document.querySelector("#fileList"), { childList: true });
  });
  write(repo, "file with spaces.txt", "motion change\n");
  await refresh();
  await page.waitForFunction(() => document.querySelector(".file-row").getAnimations().length === 0);
  await row("file with spaces.txt").evaluate((node) => { window.qaMotionRow = node; });
  await row("file with spaces.txt").locator(".file-stage-toggle").click();
  await ready();
  assert(await row("file with spaces.txt").evaluate((node) => node === window.qaMotionRow), "staging rebuilt the file row");
  assert.equal(await row("file with spaces.txt").evaluate((node) => node.getAnimations()
    .filter((animation) => animation.effect.getKeyframes().some((frame) => frame.opacity !== undefined)).length), 0,
    "staging metadata replayed an entrance animation");
  await action("discard", { paths: ["file with spaces.txt"] });
  await refresh();
  assert.equal(await page.locator(".file-row").count(), 0, "exiting ghosts counted as live changes");
  const exit = await page.evaluate(() => window.qaMotion);
  assert(exit.intro && exit.exit && exit.inert, `file presence did not animate safely: ${JSON.stringify(exit)}`);
  await page.locator(".file-row-ghost").waitFor({ state: "detached" });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() => { window.qaMotion.exit = false; });
  write(repo, "file with spaces.txt", "reduced motion change\n");
  await refresh();
  await action("discard", { paths: ["file with spaces.txt"] });
  await refresh();
  assert.equal(await page.locator(".file-row-ghost").count(), 0);
  assert.equal(await page.evaluate(() => window.qaMotion.exit), false);
  await page.evaluate(() => {
    window.qaMotionObserver.disconnect();
    delete window.qaMotionObserver;
    delete window.qaMotion;
    delete window.qaMotionRow;
  });
  for (const reduced of [true, false]) {
    await page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
    const motion = await page.evaluate(() => {
      const layer = document.querySelector("#modalLayer");
      const panel = layer.querySelector(".modal");
      const backdrop = layer.querySelector(".modal-backdrop");
      const sampleFade = (element) => {
        const animation = element.getAnimations().find((item) =>
          item.effect.getKeyframes().some((frame) => frame.opacity !== undefined));
        if (!animation) return false;
        const { duration } = animation.effect.getTiming();
        const opacityAt = (fraction) => {
          animation.currentTime = duration * fraction;
          return Number(getComputedStyle(element).opacity);
        };
        const start = opacityAt(0);
        const middle = opacityAt(.5);
        const end = opacityAt(1);
        animation.currentTime = 0;
        return middle > Math.min(start, end) && middle < Math.max(start, end);
      };
      document.querySelector('#welcome [data-command="open-repository"]').click();
      const entrance = [sampleFade(backdrop), sampleFade(panel)];
      for (const animation of backdrop.getAnimations()) {
        animation.currentTime = animation.effect.getTiming().duration;
      }
      layer.querySelector('footer [data-command="close-modal"]').click();
      const exit = [sampleFade(backdrop), sampleFade(panel)];
      return { entrance, exit, hiddenImmediately: layer.classList.contains("hidden"), layerOpacity: getComputedStyle(layer).opacity };
    });
    assert.deepEqual(motion, {
      entrance: [!reduced, !reduced],
      exit: [!reduced, !reduced],
      hiddenImmediately: reduced,
      layerOpacity: "1",
    }, "Open repository should animate both panel and backdrop only when motion is enabled");
    await page.locator("#modalLayer").waitFor({ state: "hidden" });
  }
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const overlappingDialogs = await page.evaluate(() => {
    const settings = document.querySelector('#welcome [data-command="open-repository"]');
    settings.click();
    document.querySelector('#modalFooter [data-command="close-modal"]').click();
    settings.click();
    return document.querySelectorAll(".overlay-outgoing.modal-layer").length;
  });
  assert.equal(overlappingDialogs, 1,
    "the old dialog should keep closing while its replacement opens");
  await page.waitForTimeout(200);
  assert(await page.locator('#openRepoPath').isVisible(), "old exit hid a newly opened modal");
  await page.keyboard.press("Escape");
  await page.route("**/api/preferences", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.continue();
  });
  await command("settings");
  await page.locator('#settingsForm button[type="submit"]').click();
  await page.locator("#repositoryManagerBack").click();
  await command("settings");
  await page.waitForTimeout(400);
  assert(await page.locator('#settingsForm [name="theme"]').isVisible(), "an old submission closed the replacement dialog");
  await page.unroute("**/api/preferences");
  await page.locator("#repositoryManagerBack").click();
  const hasEntrance = (button, panel) => page.evaluate(({ button, panel }) => {
    document.querySelector(button).click();
    return document.querySelector(panel).getAnimations().some((animation) =>
      animation.effect.getKeyframes().some((frame) => frame.opacity !== undefined),
    );
  }, { button, panel });
  write(repo, "file with spaces.txt", "scope animation\n");
  await refresh();
  const outgoing = await page.evaluate(() => {
    const list = document.querySelector("#fileList");
    const row = list.querySelector(".file-row");
    document.querySelector("#cycleFileScope").click();
    return row.isConnected && list.inert && list.classList.contains("content-outgoing");
  });
  assert(outgoing, "filter removed the previous rows before the transition");
  await page.waitForFunction(() =>
    document.querySelector("#cycleFileScope").dataset.scope === "staged" &&
    !document.querySelector("#fileList").inert);
  assert.equal(await page.locator("#fileList .file-row").count(), 0);
  await action("branch-stash-save");
  await refresh();

  for (const reduced of [false, true]) {
    await page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
    await page.locator('[data-command="repository-picker"]').click();
    assert.equal(await hasEntrance('#popover [data-command="manage-repositories"]', "#repositoryManager"), !reduced);
    assert.equal(await hasEntrance("#repositoryManagerBack", "#mainView"), !reduced);
    assert.equal(await hasEntrance("#viewBranchStashButton", "#branchStashList"), !reduced);
    assert.equal(await hasEntrance("#backFromBranchStashes", "#changesPanel"), !reduced);
    assert.equal(await hasEntrance("#cycleFileScope", "#fileList"), !reduced);
  }
  await page.emulateMedia({ reducedMotion: "no-preference" });
  return { animatedRemoval: true, noninteractiveGhosts: true, stableStagingRows: true, reducedMotion: true, rapidReopen: true };
}

async function verifyChangesContextMenu() {
  const repo = fixture("file context menu");
  const name = "file with spaces.txt";
  write(repo, name, "change for context menu\n");
  await open(repo);
  const popover = page.locator("#popover");
  await row(name).locator("[data-file-menu]").click();
  const expected = await popover.locator("[data-file-action]").allTextContents();
  assert(expected.includes("Stage file"));
  await page.keyboard.press("Escape");
  await row(name).locator(".file-path").click({ button: "right" });
  await popover.locator('[data-file-action="stage"]').waitFor();
  assert.deepEqual(await popover.locator("[data-file-action]").allTextContents(), expected);
  await popover.locator('[data-file-action="stage"]').click();
  await ready();
  assert.equal(git(repo, "diff", "--cached", "--name-only"), name);
  await row(name).locator(".file-path").click({ button: "right" });
  await popover.locator('[data-file-action="unstage"]').click();
  await ready();
  assert.equal(git(repo, "diff", "--cached", "--name-only"), "");
}

async function verifySelectorHover() {
  const repo = fixture("branch hover");
  git(repo, "branch", "feature");
  await open(repo);
  await page.locator('[data-menu="file"]').hover();
  await page.locator('#popover [data-command="open-repository"]').waitFor();
  await page.locator('[data-menu="view"]').hover();
  const changesMenuItem = page.locator('#popover [data-command="show-changes"]');
  await changesMenuItem.hover();
  await page.waitForTimeout(300);
  assert(await changesMenuItem.isVisible(), "top menu closed while the pointer was inside it");
  await page.locator("#appVersion").hover();
  await page.locator("#popover").waitFor({ state: "hidden" });
  const selector = page.locator(".branch-selector");
  const branches = page.locator("#popover");
  const filter = branches.locator("#branchFilter");
  const feature = branches.locator('[data-switch-branch="feature"]');
  const repository = page.locator(".repository-selector");
  const recent = branches.locator(`[data-open-path=${JSON.stringify(repo)}]`);
  await repository.focus();
  await repository.hover();
  await page.waitForTimeout(350);
  assert(!(await recent.isVisible()), "repository list opened during a brief hover");
  assert(await repository.evaluate((node) => node.classList.contains("selector-hover-pending")));
  await recent.waitFor();
  assert(!(await repository.evaluate((node) => node.classList.contains("selector-hover-pending"))));
  assert(await repository.evaluate((node) => node === document.activeElement), "repository hover stole keyboard focus");
  await recent.hover();
  await page.waitForTimeout(300);
  assert(await recent.isVisible(), "repository list closed while the pointer was inside it");
  await repository.hover();
  await selector.focus();
  await selector.hover();
  await feature.waitFor();
  assert.equal(await repository.getAttribute("aria-expanded"), "false");
  assert.equal(await selector.getAttribute("aria-expanded"), "true");
  assert(await selector.evaluate((node) => node === document.activeElement), "hover stole keyboard focus");
  await feature.hover();
  await page.waitForTimeout(300);
  assert(await feature.isVisible(), "branch list closed while the pointer was inside it");
  await page.locator("#appVersion").hover();
  await branches.waitFor({ state: "hidden" });
  assert.equal(await selector.getAttribute("aria-expanded"), "false");

  await selector.hover();
  await feature.waitFor();
  await selector.click();
  assert(await filter.evaluate((node) => node === document.activeElement), "click did not focus branch search");
  await filter.fill("feature");
  await feature.click();
  await ready();
  assert.equal(git(repo, "branch", "--show-current"), "feature");

  await repository.hover();
  await recent.waitFor();
  await repository.click();
  await page.locator("#appVersion").hover();
  await page.waitForTimeout(300);
  assert(await recent.isVisible(), "click-opened repository list closed on pointer leave");
  await page.keyboard.press("Escape");
  await branches.waitFor({ state: "hidden" });
}

async function verifyCleanChangesSidebar() {
  const repo = fixture("clean changes sidebar");
  const name = "file with spaces.txt";
  await open(repo);
  const list = page.locator("#fileList");
  const clean = list.getByText("Working tree is clean", { exact: true });
  const search = page.locator("#fileFilter");
  const toolbar = page.locator("#changesToolbar");
  const commitForm = page.locator("#commitForm");
  const amend = commitForm.getByRole("button", { name: "Amend", exact: true });
  const commitButton = page.locator("#commitButton");
  await clean.waitFor();
  await page.waitForFunction(() => {
    const list = document.querySelector("#fileList");
    const notice = list.querySelector('[data-empty-kind="clean"]');
    const area = list.getBoundingClientRect();
    const title = notice.firstElementChild.getBoundingClientRect();
    const description = notice.lastElementChild.getBoundingClientRect();
    return getComputedStyle(notice).textAlign === "center" &&
      Math.abs((title.left + title.right) / 2 - (area.left + area.right) / 2) <= 1 &&
      Math.abs((title.top + description.bottom) / 2 - (area.top + area.bottom) / 2) <= 1;
  });
  await search.waitFor({ state: "hidden" });
  await toolbar.waitFor({ state: "hidden" });
  await commitForm.waitFor({ state: "hidden" });
  await clean.click({ button: "right" });
  assert.equal(await page.locator("#popover").isVisible(), false);

  write(repo, name, "staged change\n");
  git(repo, "add", "--", name);
  await refresh();
  await row(name).waitFor();
  await search.fill("no matching path");
  await list.getByText("No matching files", { exact: true }).waitFor();
  assert(await toolbar.isVisible(), "bulk toolbar disappeared on an empty filter result");
  await commitForm.locator("#commitSummary").fill("Draft summary");
  await commitForm.locator("#commitDescription").fill("Draft description");
  await page.waitForFunction(() => {
    const box = document.querySelector("#commitForm").getBoundingClientRect();
    return Math.abs(box.left + box.width / 2 - innerWidth / 2) < 1 &&
      Math.abs(box.top + box.height / 2 - innerHeight / 2) < 1;
  });
  await page.keyboard.press("Escape");
  assert.equal(await commitForm.evaluate((form) => form.classList.contains("commit-editor-expanded")), false);
  await page.locator("#clearFileFilter").click();
  await row(name).waitFor();

  await page.locator("#stashChangesButton").click();
  await clean.waitFor();
  await search.waitFor({ state: "hidden" });
  await toolbar.waitFor({ state: "hidden" });
  await commitForm.waitFor({ state: "hidden" });
  await page.locator("#viewBranchStashButton").click();
  await page.locator(".branch-stash-card").waitFor();
  await page.locator("#backFromBranchStashes").click();

  write(repo, name, "new unstaged change\n");
  await refresh();
  await row(name).waitFor();
  await commitForm.waitFor({ state: "hidden" });
  assert(await commitButton.isDisabled(), "unstaged changes enabled the commit button");
  await row(name).locator(".file-stage-toggle").click();
  await commitForm.waitFor();
  assert.equal(await commitForm.locator("#commitSummary").inputValue(), "Draft summary");
  assert.equal(await commitForm.locator("#commitDescription").inputValue(), "Draft description");
  assert.equal(await amend.getAttribute("aria-pressed"), "false");
  await amend.click();
  assert.equal(await amend.getAttribute("aria-pressed"), "true");
  assert.match(await commitButton.innerText(), /^Amend last commit on /);
  await amend.click();
  assert.equal(await amend.getAttribute("aria-pressed"), "false");
  assert.match(await commitButton.innerText(), /^Commit to /);
  const originalHead = git(repo, "rev-parse", "HEAD");
  await commitButton.click();
  await clean.waitFor();
  assert.equal(git(repo, "log", "-1", "--format=%B"), "Draft summary\n\nDraft description");
  assert.equal(git(repo, "rev-parse", "HEAD^"), originalHead);

  const replacedHead = git(repo, "rev-parse", "HEAD");
  write(repo, name, "amended change\n");
  git(repo, "add", "--", name);
  await refresh();
  await commitForm.waitFor();
  await amend.click();
  await commitForm.locator("#commitSummary").fill("Amended summary");
  await commitButton.click();
  await clean.waitFor();
  assert.notEqual(git(repo, "rev-parse", "HEAD"), replacedHead);
  assert.equal(git(repo, "rev-parse", "HEAD^"), originalHead, "amend added a new commit instead of replacing HEAD");
  assert.equal(git(repo, "log", "-1", "--format=%B"), "Amended summary");
  assert.equal(git(repo, "show", `HEAD:${name}`), "amended change");
  assert.equal(await page.locator("#commitAmend").getAttribute("aria-pressed"), "false");

  await page.locator('[data-tab="history"]').click();
  await page.locator(".history-item").filter({ hasText: "Amended summary" }).click({ button: "right" });
  const menu = page.locator("#popover");
  await menu.getByRole("button", { name: "Revert changes in commit", exact: true }).waitFor();
  assert.equal(await menu.getByRole("button", { name: /amend|undo|checkout|reorder/i }).count(), 0);
  await page.keyboard.press("Escape");
}

async function verifyEditCommitMessage() {
  const repo = fixture("edit commit message");
  const remote = path.join(root, "edit-message.git");
  git(root, "init", "--bare", remote);
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-u", "origin", "main");
  git(repo, "switch", "-c", "side");
  write(repo, "side.txt", "side contents\n");
  git(repo, "add", "side.txt");
  git(repo, "commit", "-m", "Side commit");
  const side = git(repo, "rev-parse", "HEAD");
  git(repo, "switch", "main");
  write(repo, "committed.txt", "original contents\n");
  git(repo, "add", "committed.txt");
  git(repo, "commit", "-m", "Original <title>", "-m", "First line\nSecond & final line");
  const oldHead = git(repo, "rev-parse", "HEAD");
  const oldTree = git(repo, "rev-parse", "HEAD^{tree}");
  write(repo, "staged.txt", "leave in index\n");
  git(repo, "add", "staged.txt");
  write(repo, "committed.txt", "leave unstaged\n");
  const changes = git(repo, "status", "--porcelain");
  await open(repo);
  await page.locator('[data-tab="history"]').click();
  const menu = page.locator("#popover");
  const edit = menu.getByRole("button", { name: "Edit message…" });
  const openMenu = async (subject) => {
    await page.locator(".history-item").filter({ hasText: subject }).click({ button: "right" });
    await menu.getByRole("button", { name: "Copy SHA" }).waitFor();
  };
  await openMenu("Original <title>");
  await edit.click();
  assert.equal(await page.getByLabel("Summary", { exact: true }).inputValue(), "Original <title>");
  assert.equal(await page.getByLabel("Description (optional)").inputValue(), "First line\nSecond & final line");
  await submit({ title: "Updated title", description: "Updated description\nAnother line" });
  const head = git(repo, "rev-parse", "HEAD");
  assert.notEqual(head, oldHead);
  assert.equal(git(repo, "log", "-1", "--format=%B"), "Updated title\n\nUpdated description\nAnother line");
  assert.equal(git(repo, "rev-parse", "HEAD^{tree}"), oldTree);
  assert.equal(git(repo, "status", "--porcelain"), changes);
  await action("amend-message", { ref: oldHead, message: "Stale edit" }, false);
  await action("amend-message", {
    ref: head, message: "Stale dialog", options: { repository: repo, branch: "main", head: oldHead },
  }, false);
  assert.equal(git(repo, "rev-parse", "HEAD"), head);

  git(repo, "push");
  await refresh();
  await openMenu("Updated title");
  await edit.click();
  await submit({ title: "Published edit", description: "" });
  assert.equal(git(repo, "log", "-1", "--format=%B"), "Published edit");
  assert.equal(git(remote, "rev-parse", "main"), head, "editing pushed to the remote automatically");
  assert.equal(git(repo, "rev-parse", "HEAD^{tree}"), oldTree);
  assert.equal(git(repo, "status", "--porcelain"), changes);

  git(repo, "stash", "push");
  git(repo, "merge", "--no-ff", "side", "-m", "Merge side");
  git(repo, "stash", "pop", "--index");
  const merge = git(repo, "rev-parse", "HEAD");
  const mergeTree = git(repo, "rev-parse", "HEAD^{tree}");
  const mergeParents = git(repo, "rev-parse", "HEAD^1", "HEAD^2").split("\n");
  await refresh();
  await openMenu("Initial commit");
  await edit.click();
  await submit({ title: "Edited root", description: "New root description" });
  assert.notEqual(git(repo, "rev-parse", "HEAD"), merge);
  assert.equal(git(repo, "log", "-1", "--format=%s"), "Merge side");
  assert.equal(git(repo, "rev-parse", "HEAD^{tree}"), mergeTree);
  assert.equal(git(repo, "log", "-1", "--format=%s", "HEAD^1"), "Published edit");
  assert.equal(git(repo, "log", "-1", "--format=%s", "HEAD^2"), "Side commit");
  const [mainParent, sideParent] = git(repo, "rev-parse", "HEAD^1", "HEAD^2").split("\n");
  assert.notEqual(mainParent, mergeParents[0]);
  assert.notEqual(sideParent, mergeParents[1]);
  const [rootOnMain, rootOnSide] = git(repo, "rev-parse", "HEAD^1^", "HEAD^2^").split("\n");
  assert.equal(rootOnMain, rootOnSide);
  assert.equal(git(repo, "log", "-1", "--format=%B", "HEAD^1^"), "Edited root\n\nNew root description");
  assert.equal(git(repo, "branch", "--list", "--format=%(objectname)", "gitdesk-backup-*"), merge);
  assert.equal(git(repo, "rev-parse", "side"), side);
  assert.equal(git(repo, "status", "--porcelain"), changes);
  assert.equal(git(remote, "rev-parse", "main"), head);
}

async function verifyCherryPickDestination() {
  const repo = fixture("history cherry-pick");
  git(repo, "branch", "destination");
  git(repo, "switch", "-c", "conflict-destination");
  write(repo, "picked.txt", "from destination\n");
  git(repo, "add", "picked.txt");
  git(repo, "commit", "-m", "Conflicting change");
  const conflictHead = git(repo, "rev-parse", "HEAD");
  git(repo, "switch", "main");
  write(repo, "picked.txt", "from source\n");
  git(repo, "add", "picked.txt");
  git(repo, "commit", "-m", "Commit to cherry-pick");
  const source = git(repo, "rev-parse", "HEAD");
  git(repo, "branch", "already-applied");
  await open(repo);
  const openCherryPick = async () => {
    await page.locator('[data-tab="history"]').click();
    await page.locator(".history-item").filter({ hasText: "Commit to cherry-pick" }).click({ button: "right" });
    await page.locator("#popover").getByRole("button", { name: "Cherry-pick commit…" }).click();
  };
  await openCherryPick();
  const target = page.getByLabel("Destination branch");
  const submitButton = page.getByRole("button", { name: "Switch and cherry-pick" });
  await target.waitFor();
  assert.equal(await target.locator('option[value="main"]').count(), 0, "source branch was offered as a destination");

  await target.selectOption("already-applied");
  await submitButton.click();
  await page.locator("#toastStack .error").getByText(/already contains this commit/).waitFor();
  assert.equal(git(repo, "branch", "--show-current"), "main");

  write(repo, "keep.txt", "uncommitted work\n");
  await target.selectOption("destination");
  await submitButton.click();
  await page.locator("#toastStack .error").getByText(/commit or stash your changes/).waitFor();
  assert.equal(git(repo, "branch", "--show-current"), "main");
  assert.equal(fs.readFileSync(path.join(repo, "keep.txt"), "utf8"), "uncommitted work\n");
  fs.unlinkSync(path.join(repo, "keep.txt"));

  await submitButton.click();
  await page.locator("#modalLayer").waitFor({ state: "hidden" });
  await ready();
  assert.equal(git(repo, "branch", "--show-current"), "destination");
  assert.equal(git(repo, "log", "-1", "--format=%s"), "Commit to cherry-pick");
  assert.equal(git(repo, "show", "HEAD:picked.txt"), "from source");
  assert.equal(git(repo, "rev-parse", "main"), source);
  assert.equal(await page.locator("#branchName").innerText(), "destination");

  git(repo, "switch", "main");
  await refresh();
  await openCherryPick();
  await target.selectOption("conflict-destination");
  await submitButton.click();
  await page.locator("#modalLayer").waitFor({ state: "hidden" });
  const operation = page.locator("#operationBanner");
  await operation.getByText("cherry-pick", { exact: true }).waitFor();
  assert.equal(git(repo, "branch", "--show-current"), "conflict-destination");
  assert.equal(git(repo, "rev-parse", "HEAD"), conflictHead);
  await operation.getByRole("button", { name: "Abort" }).click();
  await operation.waitFor({ state: "hidden" });
  assert.equal(git(repo, "status", "--porcelain"), "");
}

async function verifyDiffSearch() {
  const repo = fixture("search within diff");
  const first = "first.txt", second = "second.txt";
  const lines = ["NEEDLE at start", ...Array.from({ length: 120 }, (_, i) => `line ${i}`), "needle at end"];
  write(repo, first, lines.join("\n") + "\n");
  write(repo, second, "before\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "Search baseline");
  git(repo, "switch", "-c", "find");
  lines[10] = "updated";
  write(repo, first, lines.join("\n") + "\n");
  write(repo, second, "needle in another file\n");
  await open(repo);
  await page.locator("#unifiedMode").click();
  await file(first);
  await page.locator("#diffContextLines").click();
  await page.locator('#popover [data-context-lines="999999"]').click();
  await ready();
  await page.keyboard.press("Control+f");
  const input = page.getByRole("searchbox", { name: "Find text in diff" });
  const output = page.locator("#diffSearch output");
  await input.fill("needle");
  await page.waitForFunction(() => document.querySelector("#diffSearch output").textContent === "1 / 2");
  const active = page.locator("#diffView .diff-find-active");
  const marks = page.locator("#diffView .diff-find-match");
  await active.first().waitFor();
  assert.equal(await active.innerText(), "NEEDLE");
  await page.locator("#diffView").evaluate((view) => {
    const scrollTo = view.scrollTo.bind(view);
    view.scrollTo = (options) => {
      view.dataset.searchScrollBehavior = options.behavior;
      scrollTo(options);
    };
  });
  await page.getByRole("button", { name: "Next match" }).click();
  assert.equal(await output.innerText(), "2 / 2");
  assert.equal(await active.innerText(), "needle");
  assert.equal(await page.locator("#diffView").getAttribute("data-search-scroll-behavior"), "smooth");
  await page.waitForFunction(() => {
    const view = document.querySelector("#diffView").getBoundingClientRect();
    const match = document.querySelector("#diffView .diff-find-active").getBoundingClientRect();
    return match.top >= view.top && match.bottom <= view.bottom;
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await input.press("Shift+Enter");
  assert.equal(await output.innerText(), "1 / 2");
  assert.equal(await active.innerText(), "NEEDLE");
  assert.equal(await page.locator("#diffView").getAttribute("data-search-scroll-behavior"), "instant");
  await page.emulateMedia({ reducedMotion: "no-preference" });

  await input.fill("");
  assert.equal(await marks.count(), 0, "clearing the query left previous highlights");
  await input.fill("updated");
  await page.waitForFunction(() => document.querySelector("#diffSearch output").textContent === "1 / 1");
  assert.deepEqual(await marks.allTextContents(), ["updated"], "new query retained old highlights");
  await input.fill("needle");
  await page.waitForFunction(() => document.querySelector("#diffSearch output").textContent === "1 / 2");
  await file(second);
  await page.waitForFunction(() => document.querySelector("#diffSearch output").textContent === "1 / 1");
  await input.fill("[missing]");
  await page.waitForFunction(() => document.querySelector("#diffSearch output").textContent === "No matches");
  await input.press("Escape");
  await input.waitFor({ state: "hidden" });
  assert.equal(await marks.count(), 0);

  git(repo, "add", ".");
  git(repo, "commit", "-m", "Search the compare diff");
  const review = await page.context().newPage();
  try {
    await review.goto(new URL("/compare?base=main&head=find", url).href);
    await review.locator('[data-review-file="second.txt"]:visible').first().click();
    await review.getByRole("button", { name: "Find in diff" }).click();
    await review.getByRole("searchbox", { name: "Find text in diff" }).fill("needle in another file");
    await review.waitForFunction(() => document.querySelector("#diffSearch output").textContent === "1 / 1");
  } finally {
    await review.close();
  }
}

async function verifyDiffContext() {
  const repo = fixture("diff context options");
  const name = "context.txt";
  const lines = Array.from({ length: 32 }, (_, index) => `unchanged row ${index + 1}`);
  write(repo, name, lines.join("\n") + "\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "Context baseline");
  git(repo, "switch", "-c", "context");
  lines[7] = "first edit";
  lines[23] = "second edit";
  write(repo, name, lines.join("\n") + "\n");
  await open(repo);
  await page.locator('[data-command="branch-picker"]').click();
  await page.locator('#popover [data-command="compare"]').click();
  await page.getByRole("heading", { name: "Open branch review" }).waitFor();
  assert.equal(await page.locator('#modalBody [name="head"]').inputValue(), "context");
  await page.keyboard.press("Escape");
  await page.locator("#unifiedMode").click();
  await file(name);

  const context = page.locator("#diffContextLines");
  const selectContext = async (value) => {
    await context.hover();
    await page.locator(`#popover [data-context-lines="${value}"]`).click();
  };
  const working = page.locator("#diffView");
  const history = page.locator("#commitDiffView");
  assert.equal(await working.locator(".diff-line.context").count(), 12);
  await context.hover();
  await page.locator('#popover [data-context-lines="3"]').waitFor();
  await context.click();
  assert.equal(await context.getAttribute("aria-expanded"), "true");
  await selectContext("0");
  await ready();
  assert.equal(await working.locator(".diff-line.context").count(), 0);
  await working.locator("[data-diff-hunk]").first().click();
  await ready();
  assert.match(git(repo, "diff", "--cached", "--", name), /first edit/);
  assert.doesNotMatch(git(repo, "diff", "--cached", "--", name), /second edit/);
  await selectContext("999999");
  await ready();
  const contextRows = working.locator(".diff-line.context");
  assert.match(await contextRows.first().innerText(), /unchanged row 1$/);
  assert.match(await contextRows.last().innerText(), /unchanged row 32$/);

  await action("stash-save", { message: "Context fixture", includeNew: true });
  await refresh();
  await command("stashes");
  await page.locator('[data-view-manual-stash]').filter({ hasText: "View & restore" }).first().click();
  await page.locator("#stashDiffView .diff-line.context").last().waitFor();
  assert.match(await page.locator("#stashDiffView .diff-line.context").last().innerText(), /unchanged row 32$/);
  await selectContext("0");
  await ready();
  assert.equal(await page.locator("#stashDiffView .diff-line.context").count(), 0);
  git(repo, "stash", "pop", "--index");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "Edit context fixture");
  git(repo, "commit", "--allow-empty", "-m", "End of context range");
  await refresh();

  await page.locator('[data-tab="history"]').click();
  const edit = page.locator(".history-item").filter({ hasText: "Edit context fixture" });
  await edit.click();
  await history.locator(".diff-line.add").first().waitFor();
  assert.equal(await history.locator(".diff-line.context").count(), 0);
  await selectContext("999999");
  await ready();
  assert.match(await history.locator(".diff-line.context").last().innerText(), /unchanged row 32$/);

  await page.locator(".history-item").filter({ hasText: "End of context range" }).click({ modifiers: ["Shift"] });
  await page.locator(".range-inspector [data-range-file].selected").waitFor();
  assert.match(await history.locator(".diff-line.context").last().innerText(), /unchanged row 32$/);
  await selectContext("0");
  await ready();
  assert.equal(await history.locator(".diff-line.context").count(), 0);

  const review = await page.context().newPage();
  try {
    await review.goto(new URL("/compare?base=main&head=context", url).href);
    await review.locator("#reviewDiff .diff-line.add, #reviewDiff .split-code.add").first().waitFor();
    await review.locator('[data-review-layout="split"]').click();
    await review.locator('#reviewDiff .split-code.add').first().waitFor();
    await review.locator("#contextLines").selectOption("0");
    await review.waitForFunction(() => document.querySelector("#reviewStatus").textContent.startsWith("Reviewing"));
    assert.equal(await review.locator("#reviewDiff .split-code.context").count(), 0);
    await review.locator("#contextLines").selectOption("999999");
    await review.waitForFunction(() => document.querySelector("#reviewStatus").textContent.startsWith("Reviewing"));
    assert.match(await review.locator("#reviewDiff .split-code.context").last().innerText(), /unchanged row 32$/);
  } finally {
    await review.close();
  }
}

async function verifyInlineDiff() {
  const repo = fixture("inline diff");
  const name = "example.txt";
  write(repo, name, "Helo world\nunchanged\n-- café\na\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "Before inline edits");
  git(repo, "switch", "-c", "inline");
  write(repo, name, "Hello World\nunchanged\n++ café\nb\n");
  await open(repo);
  const checkMarks = async (target) => {
    assert.deepEqual(await target.locator("mark.inline-diff-del").allTextContents(), ["w", "--", "a"]);
    assert.deepEqual(await target.locator("mark.inline-diff-add").allTextContents(), ["l", "W", "++", "b"]);
  };
  for (const mode of ["unified", "split"]) {
    await page.locator(`#${mode}Mode`).click();
    await file(name);
    await page.waitForFunction((mode) => document.querySelector("#diffView").dataset.layout === mode, mode);
    await checkMarks(page.locator("#diffView"));
  }
  await page.locator("#diffView .split-select.add [data-diff-select]").first().click();
  await ready();
  assert.match(git(repo, "diff", "--cached"), /Hello World/);
  assert.match(git(repo, "diff", "--", name), /\+\+ café/);
  git(repo, "add", ".");
  git(repo, "commit", "-m", "After inline edits");
  await refresh();
  await page.locator('[data-tab="history"]').click();
  await page.locator("#commitDiffView mark.inline-diff-add").first().waitFor();
  await checkMarks(page.locator("#commitDiffView"));

  const review = await page.context().newPage();
  try {
    await review.goto(new URL("/compare?base=main&head=inline", url).href);
    await review.locator("#reviewDiff mark.inline-diff-add").first().waitFor();
    await checkMarks(review.locator("#reviewDiff"));
  } finally {
    await review.close();
  }
}

async function verifyContentHandoffs() {
  const repo = fixture("content handoffs");
  const first = "file with spaces.txt";
  const second = "second.txt";
  write(repo, first, "committed first\n");
  write(repo, second, "committed second\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "Two file handoff");
  write(repo, first, "working first\n");
  write(repo, second, "working second\n");
  await open(repo);
  await file(first);

  async function checkSwap({ pattern, selector, oldText, newText, start }) {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const pause = async (route) => {
      await gate;
      await route.continue();
    };
    await page.route(pattern, pause);
    try {
      await start();
      const target = page.locator(selector);
      await page.locator(`${selector}.content-outgoing`).waitFor();
      assert.match(await target.innerText(), oldText);
      assert.equal(await target.evaluate((node) => node.inert), true);
      release();
      await page.waitForFunction(({ selector, text }) => {
        const node = document.querySelector(selector);
        return node?.textContent.includes(text) && !node.inert && node.getAnimations().length > 0;
      }, { selector, text: newText });
      await ready();
    } finally {
      release();
      await page.unroute(pattern, pause);
    }
  }

  await checkSwap({
    pattern: "**/api/diff?*",
    selector: "#diffView",
    oldText: /working first/,
    newText: "working second",
    start: () => row(second).locator(".file-path").click(),
  });
  const nextLayout = await page.locator("#diffView").getAttribute("data-layout") === "split" ? "unified" : "split";
  await page.locator(`[data-diff-layout="${nextLayout}"]`).click();
  await page.waitForFunction((layout) => {
    const view = document.querySelector("#diffView");
    return view.dataset.layout === layout && view.firstElementChild.getAnimations().some((animation) =>
      animation.effect.getKeyframes().some((frame) => frame.transform));
  }, nextLayout);
  await page.locator('[data-tab="history"]').click();
  await page.waitForFunction(() => document.querySelector("#commitDiffView")?.textContent.includes("committed first"));
  await ready();
  const commitCard = page.locator(".history-commit-summary");
  const originalCard = await commitCard.elementHandle();
  await commitCard.locator(".commit-summary-author strong").click();
  const expandedCard = page.getByRole("dialog", { name: "Commit details" });
  await expandedCard.getByRole("button", { name: "Copy SHA" }).waitFor();
  assert(await expandedCard.evaluate((node, original) => node === original, originalCard));
  await page.keyboard.press("Escape");
  await expandedCard.waitFor({ state: "hidden" });
  await page.locator(".commit-file-pane .history-commit-summary").waitFor();
  await commitCard.locator(".commit-summary-author strong").click();
  await expandedCard.getByRole("button", { name: "Edit commit message" }).click();
  assert.equal(await page.locator("#editCommitTitle").inputValue(), "Two file handoff");
  await page.keyboard.press("Escape");
  await page.locator("#modalLayer").waitFor({ state: "hidden" });
  await checkSwap({
    pattern: "**/api/diff?*",
    selector: "#commitDiffView",
    oldText: /committed first/,
    newText: "committed second",
    start: () => page.locator('[data-commit-file="second.txt"]').click(),
  });
  await checkSwap({
    pattern: "**/api/history?*",
    selector: "#historyList",
    oldText: /Two file handoff/,
    newText: "No commits found",
    start: async () => {
      await page.locator("#historySearch").fill("commit with no results");
      await page.locator("#historySearch").press("Enter");
    },
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
  try {
    await page.locator('[data-tab="changes"]').click();
    await file(first);
    assert.equal(await page.locator("#diffView").evaluate((node) => node.getAnimations().length), 0);
  } finally {
    await page.emulateMedia({ reducedMotion: "no-preference" });
  }

  const fresh = path.join(root, "working diff with no history");
  fs.mkdirSync(fresh);
  git(fresh, "init", "-b", "main");
  write(fresh, "uncommitted.txt", "no commits yet\n");
  await open(fresh);
  await file("uncommitted.txt");
  await page.locator('[data-tab="history"]').click();
  await page.locator("#historyList").filter({ hasText: "No commits found" }).waitFor();
  await page.locator("#diffView").waitFor({ state: "hidden" });
  await page.locator('[data-tab="changes"]').click();
  await file("uncommitted.txt");
}

async function verifyEagerDiffScrolling() {
  const repo = fixture("eager diff scrolling");
  write(repo, "file with spaces.txt", "base\n" + Array.from({ length: 3000 }, (_, index) => `scroll row ${index}`).join("\n") + "\n");
  await open(repo);
  for (const mode of ["unified", "split"]) {
    await page.locator(`#${mode}Mode`).click();
    await file("file with spaces.txt");
    for (const wrap of [true, false]) {
      if ((await page.locator("#wrapDiffButton").getAttribute("aria-pressed") === "true") !== wrap)
        await page.locator("#wrapDiffButton").click();
      await page.waitForFunction(({ mode, wrap }) => document.querySelector("#diffView").dataset.layout === mode
        && document.querySelector("#diffView").classList.contains("wrap-lines") === wrap, { mode, wrap });
      const rows = page.locator("#diffView .diff-line, #diffView .split-row");
      for (const row of [rows.first(), rows.last()])
        assert.equal(await row.evaluate((node) => getComputedStyle(node).contentVisibility), "visible",
          "diff rows must not defer painting until after scrolling");
      const box = await page.locator("#diffView").boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, 12000);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert(await page.locator("#diffView").evaluate((node) => node.scrollTop > 1000), "wheel input did not scroll the diff");
      await page.locator("#diffView [data-diff-select]").last().scrollIntoViewIfNeeded();
      assert.match(await page.locator("#diffView").innerText(), /scroll row 2999/);
      const top = await page.locator("#diffView").evaluate((node) => node.scrollTop);
      await page.locator("#diffView [data-diff-select]").last().click();
      await ready();
      assert.equal(await page.locator("#diffView [data-diff-select]").count(), 3000);
      assert.equal(await page.locator("#diffView [data-diff-select]").last().getAttribute("aria-checked"), "true");
      assert.equal(await page.locator("#diffView [data-diff-select]").nth(2998).getAttribute("aria-checked"), "false");
      assert(Math.abs(await page.locator("#diffView").evaluate((node) => node.scrollTop) - top) <= 1, "line staging jumped the scroll position");
      await page.locator("#diffView [data-diff-select]").last().click();
      await ready();
      assert.equal(git(repo, "diff", "--cached"), "");
      await page.locator("#diffView").evaluate((node) => { node.scrollTop = 0; });
    }
  }
  if (await page.locator("#wrapDiffButton").getAttribute("aria-pressed") !== "true")
    await page.locator("#wrapDiffButton").click();
  await page.locator("#unifiedMode").click();
}

async function verifyNativeDiff() {
  const repo = fixture("native complete diff");
  write(repo, "oversized.json", JSON.stringify({ payload: "x".repeat(50 * 1024 * 1024) }));
  write(repo, "file with spaces.txt", "base\n" + Array.from({ length: 3000 }, (_, index) => `scroll row ${index}`).join("\n") + "\n");
  await open(repo);
  const output = execFileSync(path.resolve(".tmp/qa-native-diff/gitdesk"), [
    url, repo, path.resolve("tests/native-diff.js"), path.resolve(".tmp/native-complete-diff.png"),
  ], { env, encoding: "utf8", timeout: 60000 });
  const result = JSON.parse(output.trim());
  assert.equal(result.rows, 3000);
  assert.equal(result.modes, 4);
  assert.equal(result.stagedLines, 1);
  assert.equal(result.oversizedPreviewHandled, true);
  assert.equal(git(repo, "diff", "--cached", "--numstat").split(/\s+/)[0], "1");
  assert.match(git(repo, "diff", "--cached"), /scroll row 2999/);
  return result;
}

async function delayedLoading(pattern, start, target, label, { failure = false, testPage = page, whilePending } = {}) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const handler = async (route) => {
    await gate;
    if (failure) await route.fulfill({
      status: 500, contentType: "application/json",
      body: JSON.stringify({ ok: false, error: "QA delayed loading failure" }),
    });
    else await route.continue();
  };
  await testPage.route(pattern, handler);
  try {
    await start();
    const indicator = testPage.locator(`${target} > .loading-indicator[role="progressbar"]`);
    await indicator.waitFor();
    assert.match(await indicator.getAttribute("aria-label"), label);
    assert.equal(await indicator.getAttribute("aria-valuenow"), null, "indeterminate requests must not invent a percentage");
    assert.equal(await testPage.locator(target).getAttribute("aria-busy"), "true");
    assert(await testPage.locator("body > .application-loading").isVisible(), "global operation progress is missing");
    assert.equal(await indicator.evaluate((node) => getComputedStyle(node).pointerEvents), "none");
    if (whilePending) await whilePending();
    release();
    await indicator.waitFor({ state: "detached" });
    await testPage.waitForFunction(() => !document.querySelector("body > .application-loading"));
    await testPage.waitForFunction(() => !document.body.classList.contains("is-busy"));
  } finally {
    release();
    await testPage.unroute(pattern, handler);
  }
}

async function verifySyncButtonProgress(repo) {
  await open(repo);
  const sync = page.locator("#syncButton");
  const icon = sync.locator(".selector-icon");
  const actionPattern = "**/api/action";
  const progressPattern = "**/api/progress?id=*";
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.waitForFunction(() => getComputedStyle(document.querySelector("#syncButton")).opacity === "1");
  await sync.evaluate((node) => {
    window.qaSyncFades = [];
    node.addEventListener("transitionrun", (event) => {
      if (event.target === node && event.propertyName === "opacity" && !node.disabled) {
        window.qaSyncFadeIn = {
          progressHidden: getComputedStyle(node.querySelector(".sync-progress")).display === "none",
          spinnerUpright: getComputedStyle(node.querySelector(".selector-icon")).transform === "none",
        };
      }
    });
    node.addEventListener("transitionend", (event) => {
      if (event.target === node && event.propertyName === "opacity") {
        window.qaSyncFades.push({
          disabled: node.disabled,
          opacity: Number(getComputedStyle(node).opacity),
          duration: event.elapsedTime,
        });
      }
    });
  });
  let progress = "Connecting to remote";
  await page.route(progressPattern, (route) => route.fulfill({
    json: { ok: true, data: { message: progress } },
  }));

  async function checkOperation(fail) {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const handle = async (route) => {
      await gate;
      if (fail) {
        await route.fulfill({ status: 500, json: { ok: false, error: "Test fetch failed" } });
      } else {
        await route.continue();
      }
    };
    await page.route(actionPattern, handle);
    try {
      await page.evaluate(() => {
        window.qaSyncFades.length = 0;
        window.qaSyncFadeIn = null;
      });
      progress = "Connecting to remote";
      await sync.click();
      await page.locator('#syncButton[data-sync-progress="indeterminate"]').waitFor();
      assert(await sync.isDisabled());
      assert.equal(await icon.evaluate((node) => getComputedStyle(node).animationName), "gitdesk-sync-spin");
      await page.waitForFunction(() => window.qaSyncFades.length === 1);

      progress = "Receiving objects: 42% (42/100)";
      await page.locator('#syncButton[data-sync-progress="determinate"]').waitFor();
      const readProgress = () => sync.evaluate((node) => parseFloat(node.style.getPropertyValue("--sync-progress")));
      const first = await readProgress();
      assert(first > 0 && first < 100);
      progress = "Resolving deltas: 100% (10/10), done.";
      await page.waitForFunction((first) =>
        parseFloat(document.querySelector("#syncButton").style.getPropertyValue("--sync-progress")) > first,
      first);
      assert(await readProgress() < 100);
      await icon.evaluate((node) => {
        const spin = node.getAnimations().find((animation) => animation.animationName === "gitdesk-sync-spin");
        spin.pause();
        spin.currentTime = 250;
      });
      release();

      if (fail) {
        await page.locator("#toastStack .error").getByText("Test fetch failed").waitFor();
      } else {
        await page.locator('#syncButton[data-sync-progress="complete"]').waitFor();
        assert.equal(await readProgress(), 100);
      }
      const settle = await icon.evaluate((node) => {
        const animation = node.getAnimations().find((item) => item.effect.getKeyframes().some((frame) => frame.transform));
        if (!animation || animation instanceof CSSAnimation) return null;
        const angleAt = (time) => {
          animation.currentTime = time;
          const { a, b } = new DOMMatrixReadOnly(getComputedStyle(node).transform);
          return (Math.atan2(b, a) * 180 / Math.PI + 360) % 360;
        };
        const time = animation.currentTime;
        const start = angleAt(0);
        const middle = angleAt(animation.effect.getTiming().duration / 2);
        animation.currentTime = time;
        return { start, middle };
      });
      assert(settle && Math.abs(settle.start - 90) < 1 && settle.middle > settle.start,
        `Spinner did not ease forward from its current angle: ${JSON.stringify(settle)}`);
      await sync.locator(".sync-progress").waitFor({ state: "hidden" });
      await ready();
      assert(await sync.isEnabled());
      assert.equal(await sync.getAttribute("data-sync-progress"), null);
      assert.equal(await icon.evaluate((node) => getComputedStyle(node).animationName), "none");
      await page.waitForFunction(() => getComputedStyle(document.querySelector("#syncButton > .selector-icon")).transform === "none");
      await page.waitForFunction(() => window.qaSyncFades.length === 2);
      const [fadeOut, fadeIn] = await page.evaluate(() => window.qaSyncFades);
      assert(fadeOut.disabled && fadeOut.opacity < 1);
      assert(!fadeIn.disabled && fadeIn.opacity === 1);
      assert.deepEqual(await page.evaluate(() => window.qaSyncFadeIn),
        { progressHidden: true, spinnerUpright: true },
        "The button started fading in before its progress and spinner finished");
      assert([fadeOut, fadeIn].every(({ duration }) => duration >= 0.2 && duration <= 0.3),
        `Expected 200–300 ms fades in both directions, got ${fadeOut.duration}s and ${fadeIn.duration}s`);
    } finally {
      release();
      await page.unroute(actionPattern, handle);
    }
  }

  try {
    await checkOperation(false);
    await checkOperation(true);
  } finally {
    await page.unroute(progressPattern);
  }
}

async function verifyLoadingProgress() {
  const repo = fixture("loading feedback");
  write(repo, "second.txt", "second base\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "Loading feedback commit");
  write(repo, "file with spaces.txt", "base\nFIRST LOADING CHANGE\n");
  write(repo, "second.txt", "second base\nSECOND LOADING CHANGE\n");
  await open(repo);
  await delayedLoading("**/api/state", async () => {
    await page.reload({ waitUntil: "domcontentloaded" });
  }, "body", /Loading repository|Refreshing repository/);
  await delayedLoading("**/api/diff?*", () => row("file with spaces.txt").locator(".file-path").click(),
    ".content-pane", /Loading diff/);
  await delayedLoading("**/api/history?*", () => page.locator('[data-tab="history"]').click(),
    "#historyPanel", /Loading commit history/);
  await page.locator(".history-item").first().waitFor();
  await ready();
  await delayedLoading("**/api/commit?*", () => page.locator(".history-item").last().click(),
    ".content-pane", /Loading commit/);
  await delayedLoading("**/api/diff?*", () => page.locator(".commit-file").first().click(),
    ".content-pane", /Loading diff/);
  await page.locator('[data-tab="changes"]').click();
  await ready();

  const remote = path.join(root, "loading-remote.git");
  git(root, "init", "--bare", remote);
  git(repo, "remote", "add", "origin", remote);
  await refresh();
  await delayedLoading("**/api/action", async () => {
    await command("remotes");
    await page.locator('[data-tool-action="fetch"]').click();
  }, ".drawer", /Running fetch/);
  await page.keyboard.press("Escape");

  await command("clone-repository");
  const cloned = path.join(root, "loading-clone");
  await page.locator('#modalBody [name="URL"]').fill(repo);
  await page.locator('#modalBody [name="Path"]').fill(cloned);
  const progressPattern = "**/api/progress?id=*";
  await page.route(progressPattern, (route) => route.fulfill({
    json: { ok: true, data: { message: "Receiving objects: 42% (42/100)" } },
  }));
  try {
    await delayedLoading("**/api/repositories/clone", () => page.locator("#modalSubmit").click(),
      ".modal", /Cloning repository/, {
        whilePending: async () => {
          await page.locator("#modalBody .operation-progress").filter({ hasText: "Receiving objects: 42%" }).waitFor();
          assert.match(await page.locator("#statusMessage").innerText(), /Receiving objects: 42%/);
        },
      });
    await page.locator(".operation-progress").waitFor({ state: "detached" });
  } finally {
    await page.unroute(progressPattern);
  }
  await page.locator("#modalLayer").waitFor({ state: "hidden" });
  assert(fs.existsSync(path.join(cloned, ".git")));
  await open(repo);

  await delayedLoading("**/api/diff?*", () => row("file with spaces.txt").locator(".file-path").click(),
    ".content-pane", /Loading diff/, { failure: true });
  await page.locator(".toast.error").filter({ hasText: "QA delayed loading failure" }).waitFor();
  assert.notEqual(await page.locator(".content-pane").getAttribute("aria-busy"), "true",
    "failed requests left the pane stuck loading");

  await page.emulateMedia({ reducedMotion: "reduce" });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  await page.route("**/api/diff?*", async (route) => {
    if (new URL(route.request().url()).searchParams.get("path") === "file with spaces.txt") await gate;
    await route.continue();
  });
  try {
    await row("file with spaces.txt").locator(".file-path").click();
    const indicator = page.locator(".content-pane > .loading-indicator");
    await indicator.waitFor();
    assert.equal(await indicator.locator(".loading-indicator-track").evaluate((node) =>
      getComputedStyle(node, "::after").animationName), "none", "reduced motion still animates progress");
    await row("second.txt").locator(".file-path").click();
    await ready();
    await page.waitForFunction(() => !document.querySelector(".content-pane > .loading-indicator"));
    release();
    await page.waitForTimeout(100);
    assert.equal(await page.locator("#contentTitle").innerText(), "second.txt", "old diff replaced the latest selection");
    assert.equal(await page.locator(".loading-indicator").count(), 0, "stale completion left a progress bar behind");
  } finally {
    release();
    await page.unroute("**/api/diff?*");
    await page.emulateMedia({ reducedMotion: "no-preference" });
  }
  await page.route("**/api/fingerprint", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 200));
    await route.continue();
  });
  try {
    const hidden = await page.evaluate(async () => {
      const request = pollFingerprint();
      await new Promise((resolve) => setTimeout(resolve, 150));
      const count = document.querySelectorAll(".loading-indicator").length;
      await request;
      return count === 0;
    });
    assert(hidden, "background fingerprint polling must not show foreground progress");
  } finally {
    await page.unroute("**/api/fingerprint");
  }
  return { repository: true, history: true, commit: true, diff: true, fetch: true, clone: true,
    failureCleanup: true, staleResponseCleanup: true, reducedMotion: true, silentBackgroundPolling: true };
}
async function verifyDivergenceRecovery() {
  const force = fixture("force repository");
  const forceRemote = path.join(root, "force.git");
  git(root, "init", "--bare", forceRemote);
  git(force, "remote", "add", "origin", forceRemote);
  git(force, "push", "-u", "origin", "main");
  write(force, "published.txt", "published\n");
  git(force, "add", ".");
  git(force, "commit", "-m", "published");
  git(force, "push");
  const published = git(force, "rev-parse", "HEAD");
  git(force, "commit", "--amend", "-m", "rewritten");
  for (let i = 1; i <= 50; i++) git(force, "commit", "--allow-empty", "-m", `Local commit ${i}`);
  await open(force);
  assert.match(await page.locator("#syncLabel").innerText(), /Resolve divergence/);
  const sync = page.locator("#syncButton");
  const choices = page.locator("#divergenceMode");
  const merge = choices.getByRole("radio", { name: "Merge upstream" });
  const rebase = choices.getByRole("radio", { name: "Rebase onto upstream" });
  const forcePush = choices.getByRole("radio", { name: "Force push with lease" });
  const submitButton = page.locator("#modalSubmit");
  await sync.click();
  await choices.waitFor();
  assert(await forcePush.isChecked(), "force push was not selected by default");
  assert.equal(await submitButton.innerText(), "Review force push with lease");
  await forcePush.press("ArrowUp");
  assert(await rebase.isChecked(), "keyboard navigation did not select Rebase");
  assert.equal(await submitButton.innerText(), "Rebase onto upstream");
  await choices.getByText("Keep both sets of commits", { exact: false }).click();
  assert(await merge.isChecked(), "clicking the card description did not select Merge");
  assert.equal(await submitButton.innerText(), "Merge upstream");
  await forcePush.check();
  const localList = page.locator('[data-divergence-side="local"]');
  const remoteList = page.locator('[data-divergence-side="remote"]');
  await localList.locator("summary").click();
  await localList.getByRole("button", { name: "Load more commits (1 remaining)" }).click();
  await localList.locator("li").filter({ hasText: "rewritten" }).waitFor();
  assert.equal(await localList.locator("li").count(), 51);
  assert(!(await localList.locator("button").isVisible()), "pagination stayed visible after the final page");
  await remoteList.locator("summary").click();
  await remoteList.locator("li").filter({ hasText: "published" }).waitFor();
  assert(!(await remoteList.locator("button").isVisible()), "a single-page list showed pagination");
  await submitButton.click();
  await page.getByRole("heading", { name: "Replace remote branch history?" }).waitFor();
  await page.locator('[data-divergence-side="remote"] li').filter({ hasText: "published" }).waitFor();
  assert.match(await page.locator("#modalBody").innerText(), /refs\/heads\/main/);
  assert.equal(git(forceRemote, "rev-parse", "main"), published, "review pushed before confirmation");
  await page.keyboard.press("Escape");

  git(force, "branch", "local-upstream", published);
  git(force, "branch", "--set-upstream-to=local-upstream");
  await refresh();
  await sync.click();
  await choices.waitFor();
  assert.equal(await forcePush.count(), 0, "force was offered for a local upstream");
  assert.equal(await choices.locator("input:checked").count(), 0);
  assert(await submitButton.isDisabled());
  await page.keyboard.press("Escape");
  git(force, "branch", "--set-upstream-to=origin/main");
  await refresh();

  await command("push-options");
  for (const [name, value] of Object.entries({ remote: "origin", ref: "main" })) await page.locator(`#modalBody [name="${name}"]`).fill(value);
  await submitButton.click();
  await submitButton.filter({ hasText: "Force push with lease" }).waitFor();
  await submitButton.click();
  await ready();
  assert.equal(git(forceRemote, "rev-parse", "main"), git(force, "rev-parse", "HEAD"));
  await action("undo-commit", {}, false);
}

async function verifyHistoryPagination() {
  const paginated = fixture("paginated history");
  for (let index = 0; index < 199; index++) {
    git(paginated, "commit", "--allow-empty", "-m", `${index < 100 ? "Group A" : "Group B"} ${index}`);
  }
  const previous = fixture("previous history repository");
  write(previous, "pending.txt", "uncommitted change\n");
  await open(previous);
  await page.locator("#fileFilter").fill("previous repository filter");
  await open(paginated);
  assert.equal(await page.locator("#fileFilter").inputValue(), "");
  const search = page.locator("#historySearch");
  assert.equal(await search.inputValue(), "");
  const more = page.locator("#historyMore");
  await page.locator('[data-tab="history"]').click();
  await page.waitForFunction(() => document.querySelectorAll(".history-item").length === 100);
  assert(await more.isVisible() && await more.isEnabled());
  await more.click();
  await page.waitForFunction(() => document.querySelectorAll(".history-item").length === 200);
  const ids = await page.locator(".history-item").evaluateAll((nodes) => nodes.map((node) => node.dataset.commit));
  assert.equal(new Set(ids).size, 200);
  assert(!(await more.isVisible()), "pagination stayed visible after an exactly full last page");

  for (const [query, expected] of [["Group A", 100], ["Initial commit", 1], ["no matches here", 0]]) {
    await search.fill(query);
    await search.press("Enter");
    await page.waitForFunction((count) => document.querySelectorAll(".history-item").length === count, expected);
    assert(!(await more.isVisible()), `pagination stayed visible for an exhausted search: ${query}`);
  }
  await page.locator('[data-tab="changes"]').click();
}

async function main() {
  const launchBin = path.join(root, "launch-bin");
  fs.mkdirSync(launchBin);
  fs.copyFileSync(path.resolve("tests/fixture-launch.js"), path.join(launchBin, "xdg-open"));
  fs.chmodSync(path.join(launchBin, "xdg-open"), 0o755);
  env.PATH = `${launchBin}:${env.PATH}`;
  await launch();
  const repo = fixture("main repository");
  const remote = path.join(root, "remote.git");
  git(root, "init", "--bare", remote);
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-u", "origin", "main");
  if (process.argv.includes("--new-window-only")) {
    await check("File menu opens a separate workspace and supports relaunch", () => verifyNewWindow(repo));
    return;
  }
  if (process.argv.includes("--pinned-changes-only")) {
    await check("Pin changes, filter them, and keep them across branch switches", verifyPinnedChanges);
    return;
  }
  if (process.argv.includes("--stash-merge-only")) {
    await check("Restore offers a safe merge for overlapping stash changes", verifyStashMerge);
    return;
  }
  if (process.argv.includes("--branch-stashes-only")) {
    await check("Repository and branch selectors open on hover without taking keyboard focus", verifySelectorHover);
    await open(repo);
    await check("One-click stash and branch switch saves share the same list", () => verifyBranchStashList(repo));
    return;
  }
  if (process.argv.includes("--repository-manager-only")) {
    await check("Manage recent repositories, search, switch, and remove entries", () => verifyRepositoryManager(repo, remote));
    return;
  }
  if (process.argv.includes("--preview")) {
    write(repo, "src/workspace.js", "export const workspace = {\n  theme: \"system\",\n  wrapLines: true,\n};\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "Refine the review workspace");
    write(repo, "src/workspace.js", "export const workspace = {\n  theme: \"dark\",\n  wrapLines: true,\n  compactToolbar: true,\n};\n");
    write(repo, "notes.txt", "Review the repository before publishing.\n");
    await open(repo);
    await file("src/workspace.js");
    console.log(`QA preview: ${url}`);
    await new Promise((resolve) => process.once("SIGTERM", resolve));
    return;
  }
  if (process.argv.includes("--performance-only")) {
    await check("Large diff selection responsiveness and narrow-window layout", measureLargeDiff);
    return;
  }
  if (process.argv.includes("--history-performance-only")) {
    await check("History and commit selection responsiveness", measureHistory);
    return;
  }
  if (process.argv.includes("--history-pagination-only")) {
    await check("History pagination only appears when older results exist", verifyHistoryPagination);
    return;
  }
  if (process.argv.includes("--appearance-only")) {
    await open(repo);
    await check("Modern minimal appearance, local Lucide icons, accessible controls and reduced motion", () => verifyAppearance(repo));
    return;
  }
  if (process.argv.includes("--file-context-menu-only")) {
    await check("Changes file right-click opens the file actions menu", verifyChangesContextMenu);
    await check("Clean Changes sidebar hides file controls but keeps saved stashes", verifyCleanChangesSidebar);
    return;
  }
  if (process.argv.includes("--cherry-pick-only")) {
    await check("Cherry-pick from History to a selected destination branch", verifyCherryPickDestination);
    return;
  }
  if (process.argv.includes("--edit-message-only")) {
    await check("Edit pushed and older commit messages without touching staged changes", verifyEditCommitMessage);
    return;
  }
  if (process.argv.includes("--diff-search-only")) {
    await check("Text search within diffs and branch review", verifyDiffSearch);
    return;
  }
  if (process.argv.includes("--diff-context-only")) {
    await check("Diff context options and full-file view across worktrees, commits, stashes and branch review", verifyDiffContext);
    return;
  }
  if (process.argv.includes("--inline-diff-only")) {
    await check("Character-level diff highlighting in Changes, History and Branch Review", verifyInlineDiff);
    return;
  }
  if (process.argv.includes("--motion-only")) {
    await check("Safe interface entrances, removals and rapid reopening", verifyInterfaceMotion);
    await check("Diff and history handoffs retain the outgoing content", verifyContentHandoffs);
    return;
  }
  if (process.argv.includes("--diff-regressions-only")) {
    await check("Complete diff survives individual checkbox stage and unstage", verifyCompleteLineReview);
    await check("Diff rows paint eagerly during scrolling", verifyEagerDiffScrolling);
    return;
  }
  if (process.argv.includes("--native-diff-regressions-only")) {
    await check("Native WebKitGTK scrolling and complete checkbox review", verifyNativeDiff, "Native WebKitGTK + Git index");
    return;
  }
  if (process.argv.includes("--sync-progress-only")) {
    await check("Sync button shows activity, progress, and completion", () => verifySyncButtonProgress(repo));
    return;
  }
  if (process.argv.includes("--divergence-only")) {
    await check("Force-with-lease recovery, divergence dialog and published undo guard", verifyDivergenceRecovery);
    return;
  }
  if (process.argv.includes("--loading-only")) {
    await check("Visible progress for delayed requests with safe cleanup", verifyLoadingProgress);
    return;
  }
  await check("Manage recent repositories, search, switch, and remove entries", () => verifyRepositoryManager(repo, remote));

  await check("Welcome, menus, command palette, shortcuts and About", async () => {
    assert(await page.locator("#welcome").isVisible());
    for (const name of ["file", "edit", "view", "repository", "branch", "help"]) {
      await page.locator(`[data-menu="${name}"]`).click();
      assert(await page.locator("#popover").isVisible());
      await page.keyboard.press("Escape");
    }
    await page.keyboard.press("Control+k");
    await page.locator("#commandFilter").fill("keyboard");
    await page.locator('#commandItems [data-command="shortcut-help"]').click();
    assert.match(await page.locator("#modalBody").innerText(), /Ctrl/);
    await page.keyboard.press("Escape");
    await page.locator('[data-menu="help"]').click();
    await page.locator('#popover [data-command="about"]').click();
    await submit();
  });
  await check("File menu opens a separate workspace and supports relaunch", () => verifyNewWindow(repo));
  await check("Open repository through dialog", () => open(repo));
  await check("Invalid repository keeps its correction dialog open", async () => {
    await command("open-repository");
    await page.locator('#modalBody [name="path"]').fill(path.join(root, "does-not-exist"));
    await page.locator("#modalSubmit").click();
    await page.locator(".toast.error").filter({ hasText: "Could not open" }).waitFor();
    await page.waitForTimeout(200);
    assert(await page.locator("#modalBody [name='path']").isVisible(), "failed open closed the correction dialog");
    await page.keyboard.press("Escape");
  });
  await check("Settings persistence, themes, whitespace and diff preferences", async () => {
    await command("settings");
    await submit({ theme: "light", diffMode: "split", hideWhitespace: true });
    await page.reload();
    await ready();
    assert.equal(await page.locator("body").getAttribute("data-theme"), "light");
    await command("settings");
    await submit({ theme: "dark", diffMode: "unified", hideWhitespace: false });
  });
  await check("Modern minimal appearance, local Lucide icons, accessible controls and reduced motion", () => verifyAppearance(repo));
  await check("Safe interface entrances, removals and rapid reopening", verifyInterfaceMotion);
  await check("Diff and history handoffs retain the outgoing content", verifyContentHandoffs);
  await check("Character-level diff highlighting in Changes, History and Branch Review", verifyInlineDiff);
  await check("Text search within diffs and branch review", verifyDiffSearch);
  await check("Diff context options and full-file view across worktrees, commits, stashes and branch review", verifyDiffContext);
  await check("Visible progress for delayed requests with safe cleanup", verifyLoadingProgress);
  await check("Complete diff survives individual checkbox stage and unstage", verifyCompleteLineReview);
  await check("Diff rows paint eagerly during scrolling", verifyEagerDiffScrolling);
  await open(repo);
  await check("Changes and History fill their tab bar, and staging preserves file order", async () => {
    const tabs = page.locator(".sidebar .tabs");
    const [bar, changes, history] = await Promise.all([
      tabs.boundingBox(),
      tabs.locator('[data-tab="changes"]').boundingBox(),
      tabs.locator('[data-tab="history"]').boundingBox(),
    ]);
    assert(Math.abs(changes.width - history.width) <= 1);
    assert(Math.abs(changes.width + history.width - bar.width) <= 1);
    assert(Math.abs(changes.height - bar.height) <= 1 && Math.abs(history.height - bar.height) <= 1);
    await page.mouse.click(history.x + history.width - 8, history.y + history.height - 8);
    await page.locator("#historyPanel").waitFor();
    await page.mouse.click(changes.x + 8, changes.y + changes.height - 8);
    await page.locator("#changesPanel").waitFor();
    await ready();

    const orderRepo = fixture("staging file order");
    write(orderRepo, "file with spaces.txt", "changed\n");
    write(orderRepo, "aaa new file.txt", "new\n");
    await open(orderRepo);
    const expected = ["aaa new file.txt", "file with spaces.txt"];
    const paths = () => page.locator("#fileList .file-row").evaluateAll((rows) =>
      rows.map((fileRow) => fileRow.dataset.file),
    );
    assert.deepEqual(await paths(), expected);
    await file(expected[0]);
    const toggle = row(expected[0]).locator(".file-stage-toggle");
    for (const checked of ["true", "false"]) {
      await toggle.click();
      await ready();
      assert.equal(await toggle.getAttribute("aria-checked"), checked);
      assert.deepEqual(await paths(), expected);
      assert(await row(expected[0]).evaluate((fileRow) => fileRow.classList.contains("selected")));
    }
    await open(repo);
  });
  await check("Changes file right-click opens the file actions menu", verifyChangesContextMenu);
  await check("Clean Changes sidebar hides file controls but keeps saved stashes", verifyCleanChangesSidebar);
  await check("Cherry-pick from History to a selected destination branch", verifyCherryPickDestination);
  await check("Edit pushed and older commit messages without touching staged changes", verifyEditCommitMessage);
  await check("Repository and branch selectors open on hover without taking keyboard focus", verifySelectorHover);
  await open(repo);
  await check("File search, scopes, stage/unstage, mixed state and bulk controls", async () => {
    write(repo, "file with spaces.txt", "base\nstaged addition\n");
    git(repo, "add", ".");
    write(repo, "file with spaces.txt", "base\nstaged addition\nworking addition\n");
    write(repo, "untracked.txt", "new\n");
    await refresh();
    assert.equal(await row("file with spaces.txt").getAttribute("data-stage-state"), "partial");
    const scopeButton = page.locator("#cycleFileScope");
    for (const [scope, label] of [["staged", "staged"], ["unstaged", "working"], ["kept", "kept"], ["all", "all"]]) {
      await scopeButton.click();
      await page.locator("#toastStack").getByText(`Showing ${label} changes`, { exact: true }).waitFor();
      assert.equal(await scopeButton.getAttribute("data-scope"), scope);
      assert.equal(await row("file with spaces.txt").isVisible(), scope !== "kept");
      assert.equal(await row("untracked.txt").isVisible(), !["staged", "kept"].includes(scope));
    }
    await page.locator("#fileFilter").fill("spaces");
    assert.equal(await page.locator(".file-row").count(), 1);
    await page.locator("#toggleAll").click();
    await ready();
    assert.equal(git(repo, "diff", "--", "file with spaces.txt"), "");
    assert.match(git(repo, "status", "--porcelain"), /\?\? untracked/);
    await page.locator("#toggleAll").click();
    await ready();
    assert.equal(git(repo, "diff", "--cached"), "");
    await page.locator("#clearFileFilter").click();
    await page.locator("#toggleAll").click();
    await ready();
  });
  await check("Commit summary, description and undo", async () => {
    await page.locator("#commitSummary").fill("UI commit");
    await page.locator("#commitDescription").fill("UI description");
    await page.locator("#commitButton").click();
    await ready();
    assert.match(git(repo, "log", "-1", "--format=%B"), /UI commit\n\nUI description/);
    await command("undo-commit");
    await ready();
    assert.equal(git(repo, "log", "-1", "--format=%s"), "Initial commit");
    assert.notEqual(git(repo, "diff"), "");
  });
  await check("Unified/split diffs, line/hunk staging, wrapping and patch editor", async () => {
    await file("file with spaces.txt");
    await page.locator('#splitMode').click();
    await page.locator("#diffView .split-diff").waitFor();
    await page.locator('#unifiedMode').click();
    await ready();
    const before = git(repo, "diff", "--cached");
    await page.locator("#diffView [data-diff-select]").first().click();
    await ready();
    assert.notEqual(git(repo, "diff", "--cached"), before);
    await page.locator("#diffView [data-diff-hunk]").first().click();
    await ready();
    assert.equal(git(repo, "diff", "--", "file with spaces.txt"), "");
    await command("toggle-wrap");
    await page.locator('[data-menu="edit"]').click();
    await page.locator('#popover [data-command="patch-editor"]').click();
    await page.locator('#modalBody textarea').waitFor();
    await page.keyboard.press("Escape");
  });
  await action("stage-all");
  await request("/api/commit", { summary: "Second commit", description: "" });
  write(repo, "third.txt", "third\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "Third commit");
  await refresh();
  await check("History metadata, file inspection, range selection, search and collapse", async () => {
    await page.locator('[data-tab="history"]').click();
    await ready();
    await page.locator(".history-item").first().waitFor();
    assert.equal(await page.locator(".history-item").count(), 3);
    await page.locator(".history-item").first().click();
    await ready();
    assert(await page.locator(".commit-file").count());
    await page.locator("#toggleCommitPaneButton").click();
    assert(await page.locator(".commit-pane-collapsed").count());
    await page.locator("#toggleCommitPaneButton").click();
    await page.locator(".history-item").nth(1).click({ modifiers: ["Shift"] });
    await ready();
    assert.match(await page.locator("#contentTitle").innerText(), /selected commits|\.txt/);
    assert.equal(await page.locator(".history-item.selected").count(), 2);
    await page.locator("#historySearch").fill("Third");
    await page.locator("#historySearch").press("Enter");
    await ready();
    assert.equal(await page.locator(".history-item").count(), 1);
    await page.locator("#historySearch").fill("");
    await page.locator("#historySearch").press("Enter");
    await ready();
    await page.locator('[data-tab="changes"]').click();
  });
  await check("Create, rename, switch and delete branches through UI", async () => {
    await command("new-branch");
    await submit({ ref: "qa/topic" });
    assert.equal(git(repo, "branch", "--show-current"), "qa/topic");
    await page.locator('[data-menu="branch"]').click();
    await page.locator('#popover [data-command="rename-branch"]').click();
    await submit({ ref: "qa/renamed" });
    assert.equal(git(repo, "branch", "--show-current"), "qa/renamed");
    await page.locator('[data-command="branch-picker"]').click();
    await page.locator('[data-switch-branch="main"]').click();
    await ready();
    assert.equal(git(repo, "branch", "--show-current"), "main");
    await page.locator('[data-menu="branch"]').click();
    await page.locator('#popover [data-command="delete-branch"]').click();
    await submit({ ref: "qa/renamed" });
    assert(!git(repo, "branch", "--list", "qa/renamed"));
  });
  await check("Live refresh detects repeated edits to an already modified file", async () => {
    write(repo, "file with spaces.txt", "LIVE FIRST\n");
    await refresh();
    await file("file with spaces.txt");
    assert.match(await page.locator("#diffView").innerText(), /LIVE FIRST/);
    write(repo, "file with spaces.txt", "LIVE OTHER\n");
    await page.waitForFunction(() => document.querySelector("#diffView").textContent.includes("LIVE OTHER"), null, { timeout: 8000 });
  });
  await check("One-click stash and branch switch saves share the same list", () => verifyBranchStashList(repo));
  await check("Stash save, preview, restore, apply, pop and drop", async () => {
    await action("stash-save", { message: "QA stash", includeNew: true });
    assert.equal(git(repo, "status", "--porcelain"), "");
    await action("stash-apply", { ref: "stash@{0}" });
    assert.match(git(repo, "diff"), /LIVE OTHER/);
    await action("discard-all");
    await action("stash-pop", { ref: "stash@{0}" });
    await action("stash-save", { message: "drop me", includeNew: true });
    await action("stash-drop", { ref: "stash@{0}" });
    assert.equal(git(repo, "stash", "list"), "");
    write(repo, "file with spaces.txt", "keep staged\n");
    git(repo, "add", "file with spaces.txt");
    write(repo, "keep-index-untracked.txt", "untracked\n");
    await action("stash-save", { message: "keep index", includeNew: true, keepIndex: true });
    assert(git(repo, "diff", "--cached"));
    assert(!fs.existsSync(path.join(repo, "keep-index-untracked.txt")));
    await action("discard-all");
    await action("stash-restore", { ref: "stash@{0}" });
    assert(git(repo, "diff", "--cached"));
    assert(fs.existsSync(path.join(repo, "keep-index-untracked.txt")));
    await action("discard-all");
    await refresh();
  });
  await check("Fetch, normal push, ahead/behind, FF pull and publish", async () => {
    await command("push-options");
    await submit({ remote: "origin", ref: "main" });
    assert.equal(git(remote, "rev-parse", "main"), git(repo, "rev-parse", "HEAD"));
    await action("branch-create", { ref: "qa/publish" });
    await action("branch-publish", { ref: "qa/publish", remote: "origin" });
    assert.equal(git(repo, "rev-parse", "--abbrev-ref", "@{u}"), "origin/qa/publish");
    await action("branch-switch", { ref: "main" });
    const peer = path.join(root, "peer");
    git(root, "clone", remote, peer);
    write(peer, "peer.txt", "peer\n");
    git(peer, "add", ".");
    git(peer, "commit", "-m", "Peer commit");
    git(peer, "push");
    await action("fetch");
    assert.match(git(repo, "status", "--porcelain=v2", "--branch"), /branch.ab \+0 -1/);
    await action("pull", { mode: "ff-only" });
    assert(fs.existsSync(path.join(repo, "peer.txt")));
  }, "UI + API");
  await check("Tags annotated/lightweight, push and deletion; remote add/edit/delete", async () => {
    await action("tag-create", { ref: "qa-light" });
    await action("tag-create", { ref: "qa-annotated", message: "QA annotation" });
    assert.equal(git(repo, "cat-file", "-t", "qa-annotated"), "tag");
    await action("tag-push", { remote: "origin", ref: "qa-light" });
    assert(git(remote, "tag", "--list", "qa-light"));
    await action("tag-delete", { ref: "qa-light" });
    await action("remote-add", { remote: "backup", url: remote });
    await action("remote-set-url", { remote: "backup", url: remote });
    await action("remote-delete", { remote: "backup" });
    assert.equal(git(repo, "remote"), "origin");
    for (const drawer of ["tags", "remotes", "branches", "worktrees", "stashes"]) {
      await refresh();
      await command(drawer);
      assert(await page.locator("#drawerLayer").isVisible());
      await page.keyboard.press("Escape");
    }
  }, "UI + API");
  await check("Worktree create, move, open, remove and prune", async () => {
    const tree = path.join(root, "linked worktree");
    const moved = path.join(root, "moved worktree");
    await action("worktree-add", { path: tree, ref: "qa/tree", options: { newBranch: "true" } });
    assert(fs.existsSync(path.join(tree, ".git")));
    await action("worktree-move", { path: tree, target: moved });
    await open(moved);
    assert.equal(await page.locator("#branchName").innerText(), "qa/tree");
    await open(repo);
    await action("worktree-remove", { path: moved });
    await action("worktree-prune");
    assert(!fs.existsSync(moved));
  }, "UI + API");
  await check("Merge conflict, ours/theirs, marker guard, continue and abort", async () => {
    await action("branch-create", { ref: "qa/conflict" });
    write(repo, "file with spaces.txt", "incoming conflict\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "Incoming conflict");
    await action("branch-switch", { ref: "main" });
    write(repo, "file with spaces.txt", "our conflict\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "Our conflict");
    await action("merge", { ref: "qa/conflict" }, false);
    await refresh();
    await file("file with spaces.txt");
    assert(await page.locator("#conflictToolbar").isVisible());
    await action("conflict-mark-resolved", { path: "file with spaces.txt" }, false);
    await page.locator('[data-command="conflict-theirs"]').click();
    await ready();
    assert.equal(fs.readFileSync(path.join(repo, "file with spaces.txt"), "utf8"), "incoming conflict\n");
    await page.locator('[data-command="conflict-ours"]').click();
    await ready();
    await page.locator('[data-command="conflict-resolved"]').click();
    await ready();
    await page.locator('[data-command="operation-continue"]').click();
    await ready();
    assert.equal(git(repo, "status", "--porcelain"), "");
    assert.equal(git(repo, "rev-list", "--parents", "-1", "HEAD").split(" ").length, 3);
  });
  await check("Create repository with README, ignore and license; clone branch/depth", async () => {
    await command("create-repository");
    await submit({ path: root, name: "created through UI", readme: true, addIgnore: true, licenseText: "QA license text" });
    const created = path.join(root, "created through UI");
    for (const name of ["README.md", ".gitignore", "LICENSE"]) assert(fs.existsSync(path.join(created, name)));
    assert.equal(git(created, "branch", "--show-current"), "main");
    await command("clone-repository");
    await submit({ URL: `file://${remote}`, Path: path.join(root, "cloned through UI"), Branch: "main", Depth: "1" });
    assert.equal(git(path.join(root, "cloned through UI"), "rev-list", "--count", "HEAD"), "1");
    await open(repo);
  });
  await check("Diff live refresh does not overwrite history after navigation", async () => {
    await open(repo);
    write(repo, "file with spaces.txt", "delayed diff\n");
    await refresh();
    await page.route("**/api/diff?*", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      await route.continue();
    });
    await row("file with spaces.txt").locator(".file-path").click();
    await page.locator('[data-tab="history"]').click();
    await page.locator(".commit-inspector").waitFor();
    await page.waitForTimeout(1000);
    assert(await page.locator("#commitDetail").isVisible(), "late working diff replaced history");
    await page.unroute("**/api/diff?*");
    await page.locator('[data-tab="changes"]').click();
    await action("discard-all");
    await refresh();
  });
  await check("50 MiB JSON diff can be skipped, staged by file, and followed by a normal diff", async () => {
    const repo = fixture("oversized JSON");
    const large = "payload.json";
    write(repo, large, JSON.stringify({ payload: "x".repeat(50 * 1024 * 1024) }) + "\n");
    write(repo, "file with spaces.txt", "base\nstill reviewable\n");
    await open(repo);
    await file(large);
    assert.match(await page.locator("#diffView").innerText(), /Diff preview unavailable/);
    assert.equal(await page.locator("#diffView [data-diff-select]").count(), 0);
    await row(large).locator(".file-stage-toggle").click();
    await ready();
    assert.equal(git(repo, "diff", "--cached", "--name-only", "--", large), large);
    await file("file with spaces.txt");
    assert.match(await page.locator("#diffView").innerText(), /still reviewable/);
  });
  await check("Branch review: tree, filters, viewed progress, layouts and options", async () => {
    const reviewRepo = fixture("review repository");
    git(reviewRepo, "switch", "-c", "review/topic");
    for (const name of ["folder/a.txt", "folder/b.txt"]) write(reviewRepo, name, `review ${name}\n`);
    write(reviewRepo, "binary.dat", Buffer.from([0, 1, 2, 0, 255]));
    git(reviewRepo, "add", ".");
    git(reviewRepo, "commit", "-m", "Review changes");
    await open(reviewRepo);
    const review = await page.context().newPage();
    review.on("pageerror", (error) => errors.push(error.message));
    try {
      await review.goto(new URL("/compare?base=main&head=review/topic", url).href);
      await review.locator("#reviewFileCard:not(.hidden)").waitFor();
      assert.equal(await review.locator("#repositoryLabel").innerText(), reviewRepo.split(path.sep).at(-1));
      assert.equal(await review.locator("#repositoryLabel").getAttribute("title"), reviewRepo);
      assert.equal(await review.locator("#fileTabCount").innerText(), "3");
      await review.locator('[data-review-file="folder/a.txt"]').first().click();
      await review.locator("#reviewDiff .split-diff").waitFor();
      await review.locator("#markViewed").check();
      assert.match(await review.locator("#viewedProgress").innerText(), /1 \/ 3/);
      await review.locator("#reviewSearch").fill("b.txt");
      assert.equal(await review.locator('#fileTree [data-review-file]').count(), 1);
      await review.locator("#clearReviewSearch").click();
      await review.locator("#collapseFolders").click();
      await review.locator("#collapseFolders").click();
      await review.locator('[data-sidebar-tab="filter"]').click();
      await review.locator('[data-file-filter="viewed"]').click();
      assert.equal(await review.locator('#flatFileList [data-review-file]').count(), 1);
      await review.locator('[data-file-filter="all"]').click();
      await review.locator('[data-review-layout="unified"]').click();
      await review.locator("#reviewDiff .diff-line").first().waitFor();
      await review.locator("#contextLines").selectOption("20");
      await review.locator("#ignoreWhitespace").check();
      await review.locator("#wrapReview").click();
      await review.locator('[data-review-tab="commits"]').click();
      assert.match(await review.locator("#commitsView").innerText(), /Review changes/);
      await review.locator('[data-review-tab="files"]').click();
      await delayedLoading("**/api/compare?*", () => review.locator("#refreshReview").click(),
        ".review-content", /Comparing branches/, { testPage: review });
      await delayedLoading("**/api/compare/diff?*", () => review.locator("#ignoreWhitespace").uncheck(),
        "#reviewFileCard", /Loading compared file/, { testPage: review });
      assert.match(await review.locator("#viewedProgress").innerText(), /1 \/ 3/);
      await review.setViewportSize({ width: 1024, height: 900 });
      assert(await review.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "branch review overflows at 1024px");
      for (const mode of ["unified", "split"])
        assert(await review.locator(`[data-review-layout="${mode}"] span`).isVisible(), "text-only layout controls must remain visible");
      await review.setViewportSize({ width: 1440, height: 1000 });
      await review.screenshot({ path: path.resolve(".tmp/modern-minimal-review.png") });
      await review.locator('[data-review-file="folder/b.txt"]:visible').first().click();
      const saved = review.waitForResponse((response) => response.url().endsWith("/api/compare/review")
        && response.ok() && response.request().postDataJSON().path === "folder/b.txt");
      await review.locator("#markViewed").check();
      await saved;
      await review.reload();
      await review.locator('[data-review-file="folder/b.txt"].selected').first().waitFor();
      assert.match(await review.locator("#viewedProgress").innerText(), /2 \/ 3/);
      write(reviewRepo, "folder/a.txt", "changed after review\n");
      git(reviewRepo, "commit", "-am", "Edit one viewed file");
      const refreshed = review.waitForResponse((response) => response.url().includes("/api/compare?") && response.ok());
      await review.locator("#refreshReview").click();
      await refreshed;
      await review.waitForFunction(() => document.querySelector("#viewedProgress").textContent.includes("1 / 3"));
      assert(await review.locator("#markViewed").isChecked());

    } finally { await review.close(); }
  });
  await check("Ignore exact/extension, discard tracked and Trash for untracked", async () => {
    const tools = fixture("file tools");
    await open(tools);
    write(tools, "keep.log", "log");
    await action("ignore-path", { path: "keep.log" });
    write(tools, "other.tmp", "temp");
    await action("ignore-extension", { path: "other.tmp" });
    assert.match(fs.readFileSync(path.join(tools, ".gitignore"), "utf8"), /keep.log/);
    assert.match(git(tools, "check-ignore", "other.tmp"), /other.tmp/);
    write(tools, "file with spaces.txt", "discard tracked");
    write(tools, "trash.txt", "discard untracked");
    await action("stage", { paths: ["file with spaces.txt"] });
    await action("discard", { paths: ["file with spaces.txt", "trash.txt"] });
    assert.equal(fs.readFileSync(path.join(tools, "file with spaces.txt"), "utf8"), "base\n");
    assert(!fs.existsSync(path.join(tools, "trash.txt")));
    assert(fs.readdirSync(path.join(env.XDG_DATA_HOME, "Trash", "files")).some((name) => name.startsWith("trash")));
  }, "API");
  await check("Commit hooks, bypass hooks, amend mode and signing error", async () => {
    const hooks = fixture("hook repository");
    await open(hooks);
    write(hooks, "file with spaces.txt", "hook test\n");
    git(hooks, "add", ".");
    const hook = path.join(hooks, ".git/hooks/pre-commit");
    fs.writeFileSync(hook, "#!/bin/sh\necho 'QA hook rejected' >&2\nexit 1\n", { mode: 0o755 });
    let response = await request("/api/commit", { summary: "hook reject" });
    assert.equal(response.ok, false, `hook rejection: ${JSON.stringify(response)}`);
    assert.match(response.error, /QA hook rejected/);
    response = await request("/api/commit", { summary: "bypass", bypassHooks: true });
    assert.equal(response.ok, true, JSON.stringify(response));
    fs.unlinkSync(hook);
    response = await request("/api/commit", { summary: "amended", amend: true });
    assert.equal(response.ok, true, JSON.stringify(response));
    assert.equal(git(hooks, "log", "-1", "--format=%s"), "amended");
    assert.equal(git(hooks, "rev-list", "--count", "HEAD"), "2");
    git(hooks, "config", "gpg.program", path.join(root, "no-signing-tool"));
    response = await request("/api/commit", { summary: "sign error", sign: true, amend: true });
    assert.equal(response.ok, false, `sign rejection: ${JSON.stringify(response)}`);
    assert.match(response.error, /sign|gpg/i);
    const key = path.join(root, "temporary-signing-key");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "qa@example.invalid", "-f", key], { env });
    git(hooks, "config", "gpg.format", "ssh");
    git(hooks, "config", "user.signingkey", key);
    const allowed = path.join(root, "allowed-signers");
    fs.writeFileSync(allowed, `qa@example.invalid ${fs.readFileSync(`${key}.pub`, "utf8")}`);
    git(hooks, "config", "gpg.ssh.allowedSignersFile", allowed);
    response = await request("/api/commit", { summary: "signed commit", sign: true, amend: true });
    assert.equal(response.ok, true, JSON.stringify(response));
    git(hooks, "verify-commit", "HEAD");
  }, "API");
  await check("Reset soft/mixed/keep/hard, amend-message, revert, cherry-pick and detach", async () => {
    const history = fixture("history tools");
    await open(history);
    const base = git(history, "rev-parse", "HEAD");
    write(history, "second.txt", "second\n");
    git(history, "add", ".");
    git(history, "commit", "-m", "second");
    const second = git(history, "rev-parse", "HEAD");
    await action("amend-message", { message: "amended message" });
    assert.equal(git(history, "log", "-1", "--format=%s"), "amended message");
    for (const mode of ["soft", "mixed", "keep", "hard"]) {
      git(history, "reset", "--hard", second);
      await action("reset", { ref: base, mode });
      assert.equal(git(history, "rev-parse", "HEAD"), base);
      if (mode === "soft") assert(git(history, "diff", "--cached"));
      if (mode === "mixed") assert(fs.existsSync(path.join(history, "second.txt")));
    }
    await action("cherry-pick", { ref: second });
    assert(fs.existsSync(path.join(history, "second.txt")));
    await action("revert-commit", { ref: "HEAD" });
    assert(!fs.existsSync(path.join(history, "second.txt")));
    await action("checkout-commit", { ref: base });
    assert.equal(git(history, "branch", "--show-current"), "");
  }, "API");
  await check("Reorder recent commits in a different order with recovery branch", async () => {
    const rewrite = fixture("reorder repository");
    await open(rewrite);
    const commits = [];
    for (const name of ["one", "two"]) {
      write(rewrite, `${name}.txt`, `${name}\n`);
      git(rewrite, "add", ".");
      git(rewrite, "commit", "-m", name);
      commits.push(git(rewrite, "rev-parse", "HEAD"));
    }
    await action("reorder-commits", { refs: commits.toReversed() });
    assert.equal(git(rewrite, "log", "-2", "--format=%s"), "one\ntwo");
    assert(git(rewrite, "branch", "--list", "gitdesk-backup-*"));
    assert.equal(git(rewrite, "status", "--porcelain"), "");
  }, "API");
  await check("Squash recent commits preserves tree and creates recovery branch", async () => {
    const squash = fixture("squash repository");
    await open(squash);
    for (const name of ["one", "two"]) {
      write(squash, name, `${name}\n`);
      git(squash, "add", ".");
      git(squash, "commit", "-m", name);
    }
    const tree = git(squash, "rev-parse", "HEAD^{tree}");
    await action("squash-last", { mode: "2", message: "squashed" });
    assert.equal(git(squash, "rev-parse", "HEAD^{tree}"), tree);
    assert.equal(git(squash, "rev-list", "--count", "HEAD"), "2");
    assert(git(squash, "branch", "--list", "gitdesk-backup-*"));
  }, "API");
  await check("Merge default/no-ff/squash, rebase and update-default merge/rebase", async () => {
    const integration = fixture("integration repository");
    await open(integration);
    for (const mode of ["", "no-ff", "squash"]) {
      const branch = `topic-${mode || "default"}`;
      await action("branch-create", { ref: branch });
      write(integration, branch, "topic\n");
      git(integration, "add", ".");
      git(integration, "commit", "-m", branch);
      await action("branch-switch", { ref: "main" });
      await action("merge", { ref: branch, mode });
      assert(fs.existsSync(path.join(integration, branch)));
      if (mode === "squash") git(integration, "commit", "-m", "squash merge");
    }
    await action("branch-create", { ref: "rebase-topic" });
    write(integration, "rebased", "topic\n");
    git(integration, "add", ".");
    git(integration, "commit", "-m", "topic");
    await action("branch-switch", { ref: "main" });
    write(integration, "default", "base\n");
    git(integration, "add", ".");
    git(integration, "commit", "-m", "default update");
    await action("branch-switch", { ref: "rebase-topic" });
    await action("rebase", { ref: "main" });
    assert(fs.existsSync(path.join(integration, "default")));
    for (const mode of ["merge", "rebase"]) await action("update-from-default", { mode });
  }, "API");
  await check("Submodule recursive initialization from a local remote", async () => {
    const submodule = fixture("submodule source");
    const parent = fixture("submodule parent");
    git(parent, "submodule", "add", submodule, "modules/child");
    git(parent, "commit", "-am", "Add submodule");
    git(parent, "submodule", "deinit", "-f", "--all");
    await open(parent);
    await action("submodule-update");
    assert(fs.existsSync(path.join(parent, "modules/child/file with spaces.txt")));
  }, "API");
  await check("Reject duplicate or non-recent reorder input without changing history", async () => {
    const invalid = fixture("invalid reorder");
    await open(invalid);
    for (const name of ["one", "two", "three"]) {
      write(invalid, name, name);
      git(invalid, "add", ".");
      git(invalid, "commit", "-m", name);
    }
    const head = git(invalid, "rev-parse", "HEAD");
    const parent = git(invalid, "rev-parse", "HEAD~1");
    const earlier = git(invalid, "rev-parse", "HEAD~2");
    await action("reorder-commits", { refs: [head, head] }, false);
    await action("reorder-commits", { refs: [earlier, parent] }, false);
    assert.equal(git(invalid, "rev-parse", "HEAD"), head);
    assert.equal(git(invalid, "branch", "--list", "gitdesk-backup-*"), "");
  }, "API");
  await check("Stale index lock recovery and automatic retry through UI", async () => {
    const locked = fixture("lock recovery");
    await open(locked);
    write(locked, "file with spaces.txt", "locked change\n");
    await refresh();
    const lock = path.join(locked, ".git/index.lock");
    fs.writeFileSync(lock, "");
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(lock, old, old);
    await row("file with spaces.txt").locator(".file-stage-toggle").click();
    await page.locator("#modalSubmit").filter({ hasText: "Remove stale lock and retry" }).waitFor();
    await page.locator("#modalSubmit").click();
    await page.waitForFunction(() => document.querySelector(".file-row")?.dataset.stageState === "full");
    assert(!fs.existsSync(lock));
    assert(git(locked, "diff", "--cached"));
  });
  await check("Large diff selection responsiveness and narrow-window layout", measureLargeDiff);
  await check("Rapid commit selection and history search reject stale responses", async () => {
    await open(repo);
    await page.locator('[data-tab="history"]').click();
    await page.locator(".history-item").first().waitFor();
    await ready();
    const ids = await page.locator(".history-item").evaluateAll((nodes) => nodes.map((node) => node.dataset.commit));
    const last = ids.at(-1);
    await page.route("**/api/commit?*", async (route) => {
      if (new URL(route.request().url()).searchParams.get("id") === last) await new Promise((resolve) => setTimeout(resolve, 600));
      await route.continue();
    });
    await page.locator(`.history-item[data-commit="${last}"]`).click();
    await page.locator(`.history-item[data-commit="${ids[0]}"]`).click();
    await page.waitForTimeout(900);
    assert.equal(await page.locator(".history-item.active").getAttribute("data-commit"), ids[0]);
    await page.unroute("**/api/commit?*");
    await page.route("**/api/history?*", async (route) => {
      if (new URL(route.request().url()).searchParams.get("query") === "Initial") await new Promise((resolve) => setTimeout(resolve, 600));
      await route.continue();
    });
    await page.locator("#historySearch").fill("Initial");
    await page.locator("#historySearch").press("Enter");
    await page.locator("#historySearch").fill("Third");
    await page.locator("#historySearch").press("Enter");
    await page.waitForTimeout(900);
    assert.equal(await page.locator(".history-item").count(), 1);
    assert.match(await page.locator(".history-item").innerText(), /Third commit/);
    await page.unroute("**/api/history?*");
    await page.locator('[data-tab="changes"]').click();
  });
  await check("History pagination only appears when older results exist", verifyHistoryPagination);
  await check("History and commit selection responsiveness", measureHistory);
  await check("Remote Track starts from the selected remote branch", async () => {
    const tracking = fixture("tracking repository");
    git(tracking, "remote", "add", "origin", remote);
    git(tracking, "fetch", "origin");
    await open(tracking);
    await command("branches");
    await page.locator('[data-command="new-branch"][data-start="origin/main"]').click();
    assert.equal(await page.locator('#modalBody [name="target"]').inputValue(), "origin/main");
    await submit({ ref: "tracked-main" });
    assert.equal(git(tracking, "rev-parse", "HEAD"), git(tracking, "rev-parse", "origin/main"));
  });
  await check("Branch review preserves slash-containing default branch names", async () => {
    const defaults = fixture("default branch repository");
    git(defaults, "branch", "release/stable");
    git(defaults, "remote", "add", "origin", remote);
    git(defaults, "update-ref", "refs/remotes/origin/release/stable", "HEAD");
    git(defaults, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/release/stable");
    git(defaults, "switch", "-c", "feature");
    await open(defaults);
    await page.locator('[data-menu="branch"]').click();
    await page.locator('#popover [data-command="compare"]').click();
    assert.equal(await page.locator('#modalBody [name="base"]').inputValue(), "release/stable");
    await page.keyboard.press("Escape");
  });
  await check("Force-with-lease recovery, divergence dialog and published undo guard", verifyDivergenceRecovery);
  await check("Rebase conflict abort and continue; cherry-pick/revert abort", async () => {
    const operations = fixture("operation repository");
    await open(operations);
    git(operations, "switch", "-c", "topic");
    write(operations, "file with spaces.txt", "topic\n");
    git(operations, "commit", "-am", "topic");
    const topic = git(operations, "rev-parse", "HEAD");
    git(operations, "switch", "main");
    write(operations, "file with spaces.txt", "main\n");
    git(operations, "commit", "-am", "main update");
    const original = git(operations, "rev-parse", "HEAD");
    for (const operation of ["rebase", "cherry-pick"]) {
      await action(operation, { ref: "topic" }, false);
      await action("operation-abort", { ref: operation });
      assert.equal(git(operations, "rev-parse", "HEAD"), original);
      assert.equal(git(operations, "status", "--porcelain"), "");
    }
    await action("rebase", { ref: "topic" }, false);
    write(operations, "file with spaces.txt", "resolved\n");
    await action("conflict-mark-resolved", { path: "file with spaces.txt" });
    await action("operation-continue", { ref: "rebase" });
    assert.equal(git(operations, "status", "--porcelain"), "");
    git(operations, "reset", "--hard", original);
    await action("revert-commit", { ref: topic }, false);
    await action("operation-abort", { ref: "revert" });
    assert.equal(git(operations, "rev-parse", "HEAD"), original);
  }, "API");
  await check("Renamed, deleted, type-changed, binary and empty file staging", async () => {
    const kinds = fixture("file kinds");
    write(kinds, "deleted.txt", "deleted\n");
    write(kinds, "type.txt", "ordinary\n");
    git(kinds, "add", ".");
    git(kinds, "commit", "-m", "Kinds baseline");
    git(kinds, "mv", "file with spaces.txt", "renamed with spaces.txt");
    fs.unlinkSync(path.join(kinds, "deleted.txt"));
    fs.unlinkSync(path.join(kinds, "type.txt"));
    fs.symlinkSync("renamed with spaces.txt", path.join(kinds, "type.txt"));
    write(kinds, "binary.dat", Buffer.from([0, 1, 0, 255]));
    write(kinds, "empty.txt", "");
    await open(kinds);
    assert.equal(await page.locator(".file-row").count(), 5);
    for (const name of ["renamed with spaces.txt", "deleted.txt", "type.txt", "binary.dat", "empty.txt"]) await file(name);
    await page.locator("#toggleAll").click();
    await ready();
    assert.equal(await page.locator('.file-row[data-stage-state="full"]').count(), 5);
    await page.locator("#toggleAll").click();
    await ready();
    assert.equal(git(kinds, "diff", "--cached"), "");
  });
  await check("Editor, terminal, reveal, file manager and remote browser launch contracts", async () => {
    await open(repo);
    await command("settings");
    const launcher = `node ${path.resolve("tests/fixture-launch.js")}`;
    await submit({ editor: launcher, terminal: launcher });
    await action("open-editor");
    await action("open-terminal");
    await action("open-file-editor", { path: "file with spaces.txt" });
    await action("open-folder");
    await action("reveal-file", { path: "file with spaces.txt" });
    const originalRemote = git(repo, "remote", "get-url", "origin");
    git(repo, "remote", "set-url", "origin", "https://github.com/qa/demo.git");
    try { await action("open-remote"); }
    finally { git(repo, "remote", "set-url", "origin", originalRemote); }
    await page.waitForFunction(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return true;
    });
    const launches = fs.readFileSync(env.QA_LAUNCH_LOG, "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(launches.length, 6);
    assert(launches.some((entry) => entry.args.includes(path.join(repo, "file with spaces.txt"))));
    assert(launches.some((entry) => entry.args.includes("https://github.com/qa/demo")));
  }, "API + mocked desktop applications");
  await check("Missing Git LFS reports a visible operation failure", async () => {
    await action("lfs-pull", {}, false);
  }, "API (missing-dependency path)");
  await check("Sync button shows activity, progress, and completion", () => verifySyncButtonProgress(repo));
  await check("Pin changes, filter them, and keep them across branch switches", verifyPinnedChanges);
  await check("Restore offers a safe merge for overlapping stash changes", verifyStashMerge);
  await check("No uncaught browser errors", async () => assert.deepEqual(errors, []));
}
main().catch((error) => {
  console.error(error);
  results.push({ name: "Harness", status: "FAIL", detail: error.stack });
}).finally(async () => {
  fs.mkdirSync(path.dirname(report), { recursive: true });
  fs.writeFileSync(report, JSON.stringify(results, null, 2) + "\n");
  if (browser) await browser.close();
  if (app && app.exitCode === null) {
    const exited = new Promise((resolve) => app.once("exit", resolve));
    app.kill("SIGTERM");
    await exited;
  }
  fs.rmSync(root, { recursive: true, force: true });
  process.exitCode = results.some((result) => result.status === "FAIL") ? 1 : 0;
});
