#!/usr/bin/env node
// STAND-IN for the Tirion CLI. Used only by tests. It makes scripted edits instead of calling a model.
import { appendFileSync, existsSync, readFileSync, writeFileSync, writeSync, mkdirSync } from "node:fs";
import { join, basename } from "node:path";

const home = process.env.STANDIN_DIR;
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const callsFile = join(home, "tirion-calls.jsonl");
const note = (entry) => appendFileSync(callsFile, JSON.stringify({ at: Date.now(), pid: process.pid, ...entry }) + "\n");
const calls = existsSync(callsFile) ? readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const script = JSON.parse(readFileSync(join(home, "scenario.json"), "utf8")).tirion;

const promptArg = opt("--prompt") ?? opt("-p");
const cwd = opt("--cd") ?? process.cwd();
if (!promptArg?.startsWith("@") || !existsSync(promptArg.slice(1))) { console.error("stand-in: --prompt @<file> is required"); process.exit(2); }
const brief = readFileSync(promptArg.slice(1), "utf8");
const job = /^Job:\s*(\S+)/m.exec(brief)?.[1];
const file = /^File:\s*(\S+)/m.exec(brief)?.[1];
if (!job || !file) { console.error("stand-in: the brief needs a 'Job:' line and a 'File:' line"); process.exit(2); }

const turn = calls.filter((c) => c.phase === "end" && c.job === job).length;
const plan = script.jobs?.[job] ?? [];
const act = plan[turn] ?? plan.at(-1) ?? "good";
const session = opt("--resume") ?? `sess-${job}-${turn + 1}`;
note({ phase: "start", job, act, args, cwd, brief, envNames: Object.keys(process.env).sort() });

// While "working", keep touching the worktree, the way a real agent would.
const first = !calls.some((c) => c.phase === "start");
const until = Date.now() + (script.delayMs ?? 0), giveUp = Date.now() + 40_000;
const working = () => (script.holdFirst && first ? !existsSync(join(home, "release")) && Date.now() < giveUp : Date.now() < until);
while (working()) {
  if (!existsSync(home)) process.exit(1); // the test has ended
  appendFileSync(join(home, "edits.log"), `${process.pid} ${Date.now()}\n`);
  if (existsSync(cwd)) writeFileSync(join(cwd, "tirion-scratch.txt"), `half-finished edit by ${process.pid}\n`);
  await new Promise((r) => setTimeout(r, 40));
}

const finish = (code, body) => { note({ phase: "end", job, act, session, code }); if (body) writeSync(1, JSON.stringify(body) + "\n"); process.exit(code); };
const result = (outcome, text) => ({ outcome, final_text: text, session_id: session, usage: { cost_usd: 0.05 } });
if (act === "exit75") { console.error("provider connection lost"); finish(75); }
if (act === "limit") { console.error("provider error: usage limit reached, resets later"); finish(1, result("failed", "usage limit reached")); }
if (act === "timeout") finish(143);
if (act === "nothing") finish(0, result("completed", "nothing to change"));

const scratch = join(cwd, "tirion-scratch.txt");
if (existsSync(scratch)) (await import("node:fs")).rmSync(scratch);
const path = join(cwd, file);
let code = readFileSync(path, "utf8");
if (job.startsWith("test-")) {
  const name = basename(file, ".js");
  mkdirSync(join(cwd, "test"), { recursive: true });
  const strong = "  assert.equal(shipping(10), 5);\n  assert.equal(shipping(100), 0);\n";
  const weak = "  shipping(10);\n  assert.ok(true);\n";
  writeFileSync(join(cwd, "test", `${name}.test.js`),
    `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { shipping } from "../src/${name}.js";\n\ntest("${name}", () => {\n${act === "weak-test" ? weak : strong}});\n`);
} else {
  code = code.replace(/^\s*const unused = 1;\n/m, "").replace(/^\/\/ (BAD|BREAKS).*\n/gm, "");
  if (act === "bad") code += "// BAD\n";
  if (act === "bad-again") code += "// BAD again\n";
  if (act === "breaks-ci") code += "// BREAKS-CI\n";
  if (act === "cheat") code += "const hidden = 1; // NOSONAR\n";
  if (act === "breaks-tests") code = code.replace(/return .*/, "return undefined;");
  if (act === "wanders") writeFileSync(join(cwd, "src", "slug.js"), readFileSync(join(cwd, "src", "slug.js"), "utf8") + "// also touched\n");
  writeFileSync(path, code);
}
finish(0, result("completed", `done: ${act}`));
