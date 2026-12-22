import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const version = "1.65.0";
if (!process.argv[2]) throw new Error("Usage: node scripts/vendor-icons.mjs /path/to/lucide-static/package");
const source = resolve(process.argv[2]);
const metadata = JSON.parse(readFileSync(resolve(source, "package.json"), "utf8"));
if (metadata.name !== "lucide-static" || metadata.version !== version)
  throw new Error(`Expected lucide-static@${version}`);

const names = [
  "x", "check", "minus", "plus", "search", "chevron-down", "chevron-right",
  "chevron-left", "arrow-left-right", "arrow-up", "arrow-down", "refresh-cw",
  "more-horizontal", "external-link", "repository", "folder", "folder-open",
  "file", "file-code", "git-branch", "git-merge", "git-pull-request",
  "git-commit", "tree", "settings", "panel-left-close", "panel-left-open",
  "columns-2", "rows-3", "wrap-text", "terminal", "code", "copy", "undo",
  "trash", "archive", "alert-triangle", "info", "check-circle", "x-circle",
  "eye", "eye-off", "link", "maximize", "filter", "list-tree", "pointer",
  "square-check", "square", "loader", "pin",
];
const aliases = {
  repository: "book-marked",
  "git-commit": "git-commit-horizontal",
  tree: "git-fork",
  undo: "undo-2",
  loader: "loader-circle",
};
const symbols = names.map((name) => {
  const svg = readFileSync(resolve(source, "icons", `${aliases[name] || name}.svg`), "utf8");
  const body = svg.match(/<svg\b[^>]*>([\s\S]*?)<\/svg>/)?.[1];
  if (!body) throw new Error(`Invalid SVG for ${name}`);
  return `  <symbol id="icon-${name}" viewBox="0 0 24 24">${body.trim().replace(/\s*\n\s*/g, "")}</symbol>`;
});
const destination = fileURLToPath(new URL("../internal/app/web/", import.meta.url));
writeFileSync(resolve(destination, "icons.svg"),
  `<!-- Generated from lucide-static@${version}; see lucide-license.txt. -->\n` +
  `<svg xmlns="http://www.w3.org/2000/svg">\n${symbols.join("\n")}\n</svg>\n`);
writeFileSync(resolve(destination, "lucide-license.txt"), readFileSync(resolve(source, "LICENSE")));
console.log(`Vendored ${symbols.length} Lucide ${version} symbols and license.`);
