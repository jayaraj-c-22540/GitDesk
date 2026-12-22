"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(process.argv[2] || "internal/app/web/app.js", "utf8");
function block(start, end) {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  assert(from >= 0 && to > from, `missing source block ${start}`);
  return source.slice(from, to);
}
const context = { state: { selectedFile: { view: "all" }, selectedDiffLines: new Set() } };
vm.createContext(context);
vm.runInContext(block("function isTechnicalDiffMeta", "function highlightCode"), context);
vm.runInContext('var isSelectableDiffLine = line => !!line && line.stageable !== false && ["add", "del"].includes(line.kind);', context);
vm.runInContext(block("function lineIsStaged", "function selectableLinesForHunk"), context);
vm.runInContext(block("function mapDiffNumbers", "function requestSelectionFrame"), context);
const insertion = context.parseDiff("@@ -5,0 +6 @@\n+inserted\n");
assert.equal(context.mapDiffNumbers(insertion, [5, 6]).get(5), 5);
assert.equal(context.mapDiffNumbers(insertion, [5, 6]).get(6), 7);
assert.equal(context.mapDiffNumbers(insertion, [6, 7], true).get(6), null);
assert.equal(context.mapDiffNumbers(insertion, [6, 7], true).get(7), 6);
const nestedText = "Submodule child contains modified content\n" +
  "diff --git a/child/a b/child/a\n@@ -0,0 +1 @@\n+one\n" +
  "diff --git a/child/b b/child/b\n@@ -0,0 +1 @@\n+two\n";
const nested = context.prepareWorkingReview({ diff: nestedText, stagedDiff: "", workingDiff: nestedText });
assert(nested.warning.includes("file checkbox"));
assert(nested.parsed.lines.some((line) => line.raw === "+one"));
assert(nested.parsed.lines.some((line) => line.raw === "+two"));
assert(nested.parsed.lines.filter((line) => ["add", "del"].includes(line.kind)).every((line) => line.stageable === false));

fs.mkdirSync(path.resolve(".tmp"), { recursive: true });
const root = fs.mkdtempSync(path.resolve(".tmp/review-diff-"));
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"), GIT_CONFIG_COUNT: "0" };
fs.writeFileSync(env.GIT_CONFIG_GLOBAL, "");
const git = (repo, ...args) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" });
const name = "directory with spaces/file.txt";
function fixture(label, base) {
  const repo = path.join(root, label);
  fs.mkdirSync(path.join(repo, path.dirname(name)), { recursive: true });
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "QA");
  git(repo, "config", "user.email", "qa@example.invalid");
  fs.writeFileSync(path.join(repo, name), base);
  git(repo, "add", ".");
  git(repo, "commit", "-m", "baseline");
  return repo;
}
function review(repo) {
  const result = context.prepareWorkingReview({
    diff: git(repo, "diff", "HEAD", "--", name),
    stagedDiff: git(repo, "diff", "--cached", "--", name),
    workingDiff: git(repo, "diff", "--", name),
  });
  context.state.currentParsedDiff = result.parsed;
  context.state.workingReview = result;
  return result.parsed.lines;
}
function toggle(repo, raw, staged, occurrence = 0) {
  const before = fs.readFileSync(path.join(repo, name), "utf8");
  const line = review(repo).filter((line) => line.raw === raw && line.staged === staged)[occurrence];
  assert(line, `cannot find ${staged ? "staged" : "working"} ${raw}`);
  context.state.selectedDiffLines = new Set([line.index]);
  const selected = context.reviewSelection();
  assert.equal(selected.unstage, staged);
  const args = ["apply", "--cached", "--recount", "--unidiff-zero", "--whitespace=nowarn"];
  if (staged) args.push("--reverse");
  execFileSync("git", args, { cwd: repo, env, input: selected.patch });
  assert.equal(fs.readFileSync(path.join(repo, name), "utf8"), before, "index operation modified working contents");
  return review(repo);
}

try {
  const base = Array.from({ length: 60 }, (_, i) => `base ${i + 1}`);
  const repo = fixture("partial", base.join("\n") + "\n");
  const staged = [...base]; staged.splice(5, 0, "FIRST");
  fs.writeFileSync(path.join(repo, name), staged.join("\n") + "\n");
  git(repo, "add", ".");
  const working = [...staged]; working.splice(48, 0, "SECOND"); working.splice(25, 1);
  fs.writeFileSync(path.join(repo, name), working.join("\n") + "\n");
  let lines = review(repo);
  assert(lines.some((line) => line.raw === "+FIRST" && line.staged));
  assert(lines.some((line) => line.raw === "+SECOND" && line.staged === false));
  toggle(repo, "+SECOND", false);
  lines = toggle(repo, "+FIRST", true);
  assert(lines.some((line) => line.raw === "+FIRST" && line.staged === false));
  assert(lines.some((line) => line.raw === "+SECOND" && line.staged));
  const deleted = lines.find((line) => line.kind === "del" && !line.staged);
  toggle(repo, deleted.raw, false);
  toggle(repo, "+SECOND", true);
  assert(git(repo, "diff", "--cached").includes(deleted.raw));
  assert(!git(repo, "diff", "--cached").includes("+SECOND"));

  const duplicates = fixture("duplicates", base.join("\n") + "\n");
  const duplicateLines = [...base]; duplicateLines.splice(5, 0, "DUPLICATE"); duplicateLines.splice(48, 0, "DUPLICATE");
  fs.writeFileSync(path.join(duplicates, name), duplicateLines.join("\n") + "\n");
  lines = toggle(duplicates, "+DUPLICATE", false, 1);
  assert.equal(lines.filter((line) => line.raw === "+DUPLICATE" && line.staged).length, 1);
  assert.equal(lines.filter((line) => line.raw === "+DUPLICATE" && !line.staged).length, 1);
  toggle(duplicates, "+DUPLICATE", true);
  assert.equal(git(duplicates, "diff", "--cached"), "");

  const overlapping = fixture("overlapping", "ORIGINAL\n");
  fs.writeFileSync(path.join(overlapping, name), "INDEX VERSION\n");
  git(overlapping, "add", ".");
  fs.writeFileSync(path.join(overlapping, name), "WORKING VERSION\n");
  lines = review(overlapping);
  assert(lines.some((line) => line.raw === "+INDEX VERSION" && line.staged));
  assert(lines.some((line) => line.raw === "-INDEX VERSION" && !line.staged));
  toggle(overlapping, "+WORKING VERSION", false);
  toggle(overlapping, "-INDEX VERSION", false);
  assert.equal(git(overlapping, "show", `:${name}`), "WORKING VERSION\n");

  const cancelled = fixture("cancelled", "ORIGINAL\n");
  fs.writeFileSync(path.join(cancelled, name), "ORIGINAL\nSTAGED ONLY\n");
  git(cancelled, "add", ".");
  fs.writeFileSync(path.join(cancelled, name), "ORIGINAL\n");
  lines = review(cancelled);
  assert(lines.some((line) => line.raw === "+STAGED ONLY" && line.staged));
  assert(lines.some((line) => line.raw === "-STAGED ONLY" && !line.staged));
  toggle(cancelled, "+STAGED ONLY", true);
  assert.equal(git(cancelled, "status", "--porcelain"), "");

  const blankLines = fixture("blank-line-alignment", "heading\nparagraph\n\nnext\n");
  fs.writeFileSync(path.join(blankLines, name), "heading\nparagraph\nstaged edit\n\nnext\n");
  git(blankLines, "add", ".");
  fs.writeFileSync(path.join(blankLines, name), "heading\nparagraph\nstaged edit\n\n\nnext\n");
  lines = review(blankLines);
  assert(!lines.some((line) => line.raw === "Staged changes" || line.raw === "Working changes"));
  assert(lines.some((line) => line.raw === "+staged edit" && line.staged));
  const blank = lines.find((line) => line.raw === "+" && line.reviewSource === "working");
  assert(blank && blank.stageable !== false);
  const updated = toggle(blankLines, "+", false);
  assert(updated.some((line) => line.raw === "+" && line.staged));
  assert.equal(git(blankLines, "diff", "--"), "");
  assert.equal(git(blankLines, "show", `:${name}`), "heading\nparagraph\nstaged edit\n\n\nnext\n");

  const noNewline = fixture("no-newline", "base\n");
  fs.writeFileSync(path.join(noNewline, name), "base\nFIRST\nLAST");
  toggle(noNewline, "+LAST", false);
  assert.equal(git(noNewline, "show", `:${name}`), "base\nLAST");
  toggle(noNewline, "+LAST", true);
  assert.equal(git(noNewline, "diff", "--cached"), "");
  console.log("Complete staged/working review and exact checkbox patches passed.");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
