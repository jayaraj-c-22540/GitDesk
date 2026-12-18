#!/usr/bin/env node
"use strict";

require("node:fs").appendFileSync(
  process.env.QA_LAUNCH_LOG,
  JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + "\n",
);
