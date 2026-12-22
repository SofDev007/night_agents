import { readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { expect, test } from "vitest";
import { ledger, log, run, world } from "./harness.ts";

test("M1: `once` takes one issue from SonarQube to a PR with a result", async () => {
  const w = await world({ issues: ["AX1", "AX2"] });
  const r = await run(w, ["once", "issue-AX1"]);
  expect(r.code, r.out).toBe(0);
  expect(w.of("pr-opened")).toMatchObject([{ head: "night/issue-AX1" }]);
  expect(ledger(w)).toMatchObject([{ job: "issue-AX1", kind: "issue", issueKey: "AX1", attempt: 1, pr: 1, gate: "OK", outcome: "merged", costUsd: 0.05 }]);
  expect(ledger(w)[0].sha).toMatch(/^[0-9a-f]{40}$/);
  expect(w.onMain("src/clamp.js")).not.toContain("unused");
  expect(w.onMain("src/slug.js")).toContain("unused");
});

test("M1: Tirion is called the documented way, with a useful brief", async () => {
  const w = await world();
  await run(w, ["once", "issue-AX1"]);
  const [call] = w.tirionCalls();
  const value = (flag: string) => call.args[call.args.indexOf(flag) + 1];
  expect(value("--prompt")).toMatch(/^@/);
  expect(isAbsolute(value("--prompt").slice(1))).toBe(true);
  expect(isAbsolute(value("--cd"))).toBe(true);
  expect(value("--format")).toBe("result-json");
  expect(Number(value("--timeout"))).toBeGreaterThan(0);
  for (const text of ["Job: issue-AX1", "File: src/clamp.js", "javascript:S1481", "unused"]) expect(call.brief).toContain(text);
});

test("M1: Tirion never sees the GitHub, SonarQube or model keys", async () => {
  const w = await world();
  await run(w, ["once", "issue-AX1"]);
  const names: string[] = w.tirionCalls()[0].envNames;
  if (process.platform === "win32") expect(names).toEqual(expect.arrayContaining(["USERPROFILE", "LOCALAPPDATA"])); // where the real Tirion finds its login
  else expect(names).toContain("HOME");
  expect(names.filter((n) => /TOKEN|KEY|SECRET|WEBHOOK/.test(n))).toEqual([]);
});

test("M1: no key is written to the logs, ledger or checkpoints", async () => {
  const w = await world();
  await run(w, ["once", "issue-AX1"]);
  const walk = (d: string): string[] => readdirSync(d).flatMap((n) => { const p = join(d, n); return n === ".git" || n === "worktrees" ? [] : statSync(p).isDirectory() ? walk(p) : [p]; });
  const files = walk(w.stateDir);
  expect(files.length).toBeGreaterThan(3);
  for (const f of files) expect(readFileSync(f, "utf8"), f).not.toMatch(/standin-(github|sonar|model)-secret/);
});

test("M1: every log line is `time | role | job | message`", async () => {
  const w = await world();
  await run(w, ["once", "issue-AX1"]);
  const lines = log(w);
  expect(lines.length).toBeGreaterThan(10);
  for (const l of lines) expect(l).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d \| \w+ \| \S+ \| .+$/);
});

test("M1: a missing setting stops the crew and is named", async () => {
  const w = await world();
  const env = { ...w.env }; delete env.SONAR_PROJECT_KEY; w.env = env;
  const r = await run(w, ["once", "issue-AX1"]);
  expect(r.code).not.toBe(0);
  expect(r.out).toContain("SONAR_PROJECT_KEY");
});
