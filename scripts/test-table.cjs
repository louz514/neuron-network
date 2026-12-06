#!/usr/bin/env node
// Keeps the tests table in README.md in step with the code.
//
//   node scripts/test-table.cjs            rewrite the table (npm run readme:tests)
//   node scripts/test-table.cjs --check    exit 1 if the table is out of date (npm run readme:check)
//
// It counts the tests each suite holds by reading the source. It doesn't run them: the
// "Run it with" column says how, and .github/workflows/checks.yml runs the ones marked there.
"use strict";

const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const readme = path.join(root, "README.md");
const START = "<!-- tests:start (written by scripts/test-table.cjs, don't edit by hand) -->";
const END = "<!-- tests:end -->";

const SKIP = new Set(["node_modules", "target", "target-avx2", ".git", "dist"]);

/** Every file under `dir` (relative to the repo) whose name ends with `ext`. */
function files(dir, ext) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (SKIP.has(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(ext)) out.push(p);
    }
  };
  walk(path.join(root, dir));
  return out.sort();
}

function count(list, re) {
  let n = 0;
  for (const f of list) n += (fs.readFileSync(f, "utf8").match(re) || []).length;
  return n;
}

const MOCHA = /^\s*it\(/gm;
const NODE_TEST = /^\s*test\(/gm;
const RUST = /^\s*#\[(tokio::)?test\b/gm;
const RUST_IGNORED = /^\s*#\[ignore\b/gm;

function rust(dir) {
  const list = files(dir, ".rs");
  return { tests: count(list, RUST), ignored: count(list, RUST_IGNORED) };
}

/** The terminal's tests are the files `npm run terminal:test` names. */
function terminalTests() {
  const script = require(path.join(root, "package.json")).scripts["terminal:test"];
  const list = script.split(/\s+/).filter((w) => w.endsWith(".test.cjs"));
  return { tests: count(list.map((f) => path.join(root, f)), NODE_TEST), ignored: 0 };
}

const suites = [
  {
    name: "Solana programs and the agent plugin, on a local validator",
    where: "`tests/`",
    ...{ tests: count(files("tests", ".ts"), MOCHA), ignored: 0 },
    run: "`anchor test`",
    push: false,
  },
  { name: "Solana programs, unit tests", where: "`programs/`", ...rust("programs"), run: "`cargo test`", push: false },
  {
    name: "The rollup's sequencer",
    where: "`rollup/sequencer/`",
    ...rust("rollup/sequencer"),
    run: "`npm run rollup:test`",
    push: false,
  },
  { name: "The rollup's node", where: "`rollup/node/`", ...rust("rollup/node"), run: "`npm run rollup:test`", push: false },
  { name: "The model's math", where: "`llm/core/`", ...rust("llm/core"), run: "`npm run llm:test`", push: false },
  { name: "The terminal's driver", where: "`llm/*.test.cjs`", ...terminalTests(), run: "`npm run terminal:test`", push: true },
];

function table() {
  const rows = suites.map((s) => {
    const n = s.ignored ? `${s.tests} (${s.ignored} only run when asked for)` : String(s.tests);
    return `| ${s.name} | ${s.where} | ${n} | ${s.run} | ${s.push ? "Yes" : "No"} |`;
  });
  const total = suites.reduce((a, s) => a + s.tests, 0);
  return [
    START,
    "| Suite | Where | Tests | Run it with | In the push checks |",
    "|---|---|---|---|---|",
    ...rows,
    `| **All** | | **${total}** | | |`,
    END,
  ].join("\n");
}

const text = fs.readFileSync(readme, "utf8");
const a = text.indexOf(START);
const b = text.indexOf(END);
if (a < 0 || b < a) {
  console.error(`README.md has no tests table markers:\n  ${START}\n  ${END}`);
  process.exit(1);
}
const next = text.slice(0, a) + table() + text.slice(b + END.length);

if (process.argv.includes("--check")) {
  if (next !== text) {
    console.error("README.md: the tests table doesn't match the code. Run `npm run readme:tests` and commit the result.");
    process.exit(1);
  }
  console.log("README.md: the tests table matches the code.");
} else if (next !== text) {
  fs.writeFileSync(readme, next);
  console.log("README.md: tests table rewritten.");
} else {
  console.log("README.md: tests table already up to date.");
}
