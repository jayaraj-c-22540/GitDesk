"use strict";

const assert = require("assert");
const fs = require("fs");
const vm = require("vm");

const sourcePath = process.argv[2] || "internal/app/web/app.js";
const source = fs.readFileSync(sourcePath, "utf8");

function sourceBlock(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  if (start < 0 || end < 0) throw new Error(`Unable to locate ${startMarker}`);
  return source.slice(start, end);
}

const context = {
  console,
  state: {
    app: { repository: { files: [] } },
    fileFilter: "",
    fileScope: "all",
  },
  html: (value = "") => String(value),
  icon: (name) => `<svg><use href="/assets/icons.svg#icon-${name}"></use></svg>`,
  $: () => null,
};
vm.createContext(context);
vm.runInContext(
  sourceBlock("function isIndexChanged", "const hostLabel"),
  context,
);
vm.runInContext(
  `${sourceBlock("const visibleChangedFiles", "async function copyText")}; globalThis.visibleChangedFilesForTest = visibleChangedFiles;`,
  context,
);

const none = { path: "working.txt", index: ".", worktree: "M" };
const full = { path: "staged.txt", index: "M", worktree: "." };
const partial = { path: "partially staged.txt", index: "M", worktree: "M" };

assert.strictEqual(context.fileStageState(none), "none");
assert.strictEqual(context.fileStageState(full), "full");
assert.strictEqual(context.fileStageState(partial), "partial");
assert.strictEqual(context.bulkStageState([none]), "none");
assert.strictEqual(context.bulkStageState([full]), "full");
assert.strictEqual(context.bulkStageState([partial]), "partial");
assert.strictEqual(context.bulkStageState([full, none]), "partial");

const partialControl = context.stageToggleButton(partial);
assert.match(partialControl, /stage-partial/);
assert.match(partialControl, /aria-checked="mixed"/);
assert.match(partialControl, /icon-minus/);

context.state.app.repository.files = [none, full, partial];
context.state.fileScope = "staged";
assert.deepStrictEqual(
  Array.from(context.visibleChangedFilesForTest()).map((file) => file.path),
  ["partially staged.txt", "staged.txt"],
  "partially staged files must remain visible in the Staged scope",
);
context.state.fileScope = "unstaged";
assert.deepStrictEqual(
  Array.from(context.visibleChangedFilesForTest()).map((file) => file.path),
  ["partially staged.txt", "working.txt"],
  "partially staged files must also remain visible in the Working scope",
);

context.state.fileScope = "all";
const paths = () => Array.from(context.visibleChangedFilesForTest(), (file) => file.path);
// Porcelain lists untracked records after tracked ones. Staging a new path moves it.
const newFile = { path: "aaa.txt", index: "?", worktree: "?", kind: "untracked" };
context.state.app.repository.files = [none, newFile];
assert.deepStrictEqual(paths(), ["aaa.txt", "working.txt"]);
context.state.app.repository.files = [{ ...newFile, index: "A", worktree: ".", kind: "added" }, none];
assert.deepStrictEqual(paths(), ["aaa.txt", "working.txt"]);

console.log("Three-state staging model regression passed.");
