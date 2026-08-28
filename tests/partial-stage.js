"use strict";

const fs = require("fs");
const vm = require("vm");

const sourcePath = process.argv[2];
const mode = process.argv[3];
const selectedRawLines = process.argv.slice(4);
const source = fs.readFileSync(sourcePath, "utf8");

function sourceBlock(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  if (start < 0 || end < 0) throw new Error(`Unable to locate ${startMarker}`);
  return source.slice(start, end);
}

const context = {
  state: {
    currentParsedDiff: null,
    selectedDiffLines: new Set(),
    selectedFile: { staged: mode === "unstage" },
  },
};
vm.createContext(context);
vm.runInContext(sourceBlock("function isTechnicalDiffMeta", "function highlightCode"), context);
vm.runInContext(
  'var isSelectableDiffLine = (line) => !!line && ["add", "del"].includes(line.kind);',
  context,
);
vm.runInContext(
  sourceBlock("function selectedLinesPatch", "function syncDiffSelectionUI"),
  context,
);

context.state.currentParsedDiff = context.parseDiff(fs.readFileSync(0, "utf8"));
for (const line of context.state.currentParsedDiff.lines) {
  if (selectedRawLines.includes(line.raw)) context.state.selectedDiffLines.add(line.index);
}
if (context.state.selectedDiffLines.size !== selectedRawLines.length) {
  throw new Error(
    `Selected ${context.state.selectedDiffLines.size} changed lines; expected ${selectedRawLines.length}`,
  );
}
process.stdout.write(context.selectedLinesPatch());
