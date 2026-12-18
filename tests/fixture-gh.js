#!/usr/bin/env node
"use strict";

// Contract fixture only: never contacts GitHub or reads account credentials.
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.QA_GH_LOG, JSON.stringify(args) + "\n");
const checks = [
  { conclusion: "FAILURE", detailsUrl: "https://github.com/qa/demo/actions/runs/123/job/1" },
  { conclusion: "FAILURE", detailsUrl: "https://github.com/qa/demo/actions/runs/123/job/2" },
  { conclusion: "SUCCESS", detailsUrl: "https://github.com/qa/demo/actions/runs/456/job/1" },
];
let result;
if (args[0] === "api" && args[1] === "user") {
  result = { login: "qa", name: "QA Account" };
} else if (args[0] === "repo" && args[1] === "list") {
  result = [{ nameWithOwner: "qa/demo", url: "https://github.com/qa/demo", description: "QA fixture", defaultBranchRef: { name: "main" } }];
} else if (args[0] === "pr" && args[1] === "list") {
  result = [{ number: 42, title: "QA pull request", headRefName: "topic", baseRefName: "main", author: { login: "qa" }, statusCheckRollup: checks }];
} else if (args[0] === "pr" && args[1] === "view" && args.includes("--json")) {
  result = { statusCheckRollup: checks };
} else if (args[0] === "pr" && args[1] === "checks") {
  console.error("unknown flag: --rerun-failed");
  process.exit(1);
} else if (args[0] === "run" && args[1] === "rerun") {
  if (args.join(" ") !== "run rerun 123 --failed --repo github.com/qa/demo") process.exit(2);
  console.log("Requested rerun of failed jobs");
  process.exit(0);
} else if ((args[0] === "pr" && ["view", "checkout", "create"].includes(args[1])) ||
           (args[0] === "issue" && args[1] === "create")) {
  console.log("https://github.com/qa/demo");
  process.exit(0);
} else {
  console.error(`Unsupported fixture command: ${JSON.stringify(args)}`);
  process.exit(2);
}
console.log(JSON.stringify(result));
