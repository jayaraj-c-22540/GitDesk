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

const context = {};
vm.createContext(context);
vm.runInContext(
  sourceBlock("function syncActionForRepository", "function updateSyncButton"),
  context,
);

const base = {
  remotes: [{ name: "origin" }],
  upstream: "origin/main",
  upstreamGone: false,
  ahead: 0,
  behind: 0,
};

assert.strictEqual(context.syncActionForRepository({ ...base }), "fetch");
assert.strictEqual(context.syncActionForRepository({ ...base, ahead: 3 }), "push");
assert.strictEqual(context.syncActionForRepository({ ...base, behind: 2 }), "pull");
assert.strictEqual(
  context.syncActionForRepository({ ...base, ahead: 3, behind: 2 }),
  "diverged",
  "a rewritten branch must never be silently routed to pull",
);
assert.strictEqual(
  context.syncActionForRepository({ ...base, upstream: "", ahead: 2 }),
  "publish-branch",
);
assert.strictEqual(
  context.syncActionForRepository({ ...base, remotes: [], upstream: "" }),
  "publish-repository",
);

const syncBlock = sourceBlock('  sync: async () => {', '  "operation-continue"');
assert.match(syncBlock, /action === "diverged"/);
assert.match(syncBlock, /showDivergedBranchRecovery\(r\)/);
const divergedIndex = syncBlock.indexOf('action === "diverged"');
const pullIndex = syncBlock.indexOf('action === "pull"');
assert.ok(divergedIndex >= 0 && divergedIndex < pullIndex, "divergence must be handled before pull");

const progressBlock = sourceBlock("function beginSyncProgress()", "async function remoteOperation");
assert.match(progressBlock, /minimumVisible = 650/);
assert.match(progressBlock, /["']resetting["']/);
assert.match(progressBlock, /["']finishing["']/);
assert.match(progressBlock, /["']complete["']/);

console.log("Diverged sync routing regression passed.");
