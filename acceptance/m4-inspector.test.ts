import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { ledger, load, run, world } from "./harness.ts";

const edit = (file: string, ...lines: string[]) => `diff --git a/${file} b/${file}\nindex 1111111..2222222 100644\n--- a/${file}\n+++ b/${file}\n@@ -1,3 +1,3 @@\n const keep = 1;\n${lines.join("\n")}\n`;
const deleted = (file: string) => `diff --git a/${file} b/${file}\ndeleted file mode 100644\nindex 1111111..0000000\n--- a/${file}\n+++ /dev/null\n@@ -1 +0,0 @@\n-const x = 1;\n`;
const renamed = (from: string, to: string) => `diff --git a/${from} b/${to}\nsimilarity index 100%\nrename from ${from}\nrename to ${to}\n`;
const rules = async (diff: string, allowedFiles = ["src/a.js", "test/a.test.js"]) => {
  const { inspectDiff } = await load("src/inspector/rules.ts");
  const r = inspectDiff({ diff, allowedFiles });
  expect(r.ok).toBe(r.violations.length === 0);
  return [...new Set(r.violations.map((v: any) => v.rule))].sort();
};

describe("M4: inspectDiff in src/inspector/rules.ts", () => {
  test("accepts a clean change", async () => { expect(await rules(edit("src/a.js", "-const unused = 1;", "+const used = 2;") + edit("test/a.test.js", "+  assert.equal(a(), 2);"))).toEqual([]); });
  test("accepts an assertion that was reworded", async () => { expect(await rules(edit("test/a.test.js", "-  assert.equal(a(), 1);", "+  assert.equal(a(), 2);"))).toEqual([]); });
  test("refuses a deleted test", async () => { expect(await rules(deleted("test/a.test.js"))).toContain("test-deleted"); });
  test("refuses a test renamed so it no longer runs", async () => { expect(await rules(renamed("test/a.test.js", "src/a.js"))).toContain("test-deleted"); });
  test.each(["+test.skip('a', () => {});", "+it.todo('a');", "+  xit('a', () => {});", "+test('a', { skip: true }, () => {});"])("refuses a skipped test: %s", async (line) => { expect(await rules(edit("test/a.test.js", line))).toEqual(["test-skipped"]); });
  test("refuses a removed assertion", async () => { expect(await rules(edit("test/a.test.js", "-  assert.equal(a(), 1);", "+  a();"))).toEqual(["assertion-removed"]); });
  test.each(["NOSONAR", "eslint-disable-next-line", "@ts-ignore", "@ts-expect-error", "c8 ignore next", "istanbul ignore next"])("refuses a warning silenced with %s", async (mark) => { expect(await rules(edit("src/a.js", `+const b = 1; // ${mark}`))).toEqual(["suppression-added"]); });
  test("allows removing a silenced warning", async () => { expect(await rules(edit("src/a.js", "-const b = 1; // NOSONAR", "+const b = 1;"))).toEqual([]); });
  test.each([".github/workflows/ci.yml", "sonar-project.properties", ".sonarcloud.properties", "package-lock.json", "pnpm-lock.yaml"])("refuses a change to %s, even if the brief lists it", async (file) => { expect(await rules(edit(file, "+x: 1"), [file])).toEqual(["protected-file"]); });
  test("refuses a file outside the brief", async () => { expect(await rules(edit("src/other.js", "+const b = 1;"))).toEqual(["outside-brief"]); });
  test("refuses more than 150 changed lines", async () => {
    expect(await rules(edit("src/a.js", ...Array(151).fill("+x();")))).toEqual(["too-large"]);
    expect(await rules(edit("src/a.js", ...Array(150).fill("+x();")))).toEqual([]);
  });
});

describe("M4: mutationCheck in src/inspector/mutation.ts", () => {
  const source = "// a === b in a comment is not code\nexport function free(cost) {\n  return cost >= 50;\n}\n";
  const project = (assertion: string) => {
    const cwd = mkdtempSync(join(tmpdir(), "mutant-"));
    onTestFinished(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    mkdirSync(join(cwd, "src")); mkdirSync(join(cwd, "test"));
    writeFileSync(join(cwd, "package.json"), '{"type":"module"}'); writeFileSync(join(cwd, "src/free.js"), source);
    writeFileSync(join(cwd, "test/free.test.js"), `import{test}from"node:test";import assert from"node:assert/strict";import{free}from"../src/free.js";test("free",()=>{${assertion}});\n`);
    return cwd;
  };
  const check = async (assertion: string, extra = {}) => {
    const { mutationCheck } = await load("src/inspector/mutation.ts"), cwd = project(assertion);
    const r = await mutationCheck({ cwd, file: "src/free.js", testCommand: "node --test", ...extra });
    expect(readFileSync(join(cwd, "src/free.js"), "utf8"), "the file must be restored").toBe(source);
    return r;
  };
  test("a real test notices a deliberate bug", async () => { expect(await check("assert.equal(free(60),true);assert.equal(free(1),false)")).toMatchObject({ killed: true }); });
  test("a test that cannot fail is caught", async () => { const r = await check("free(60);assert.ok(true)"); expect(r.killed).toBe(false); expect(r.tried).toBeGreaterThan(0); });
  test("a test that already fails does not count as noticing the bug", async () => { expect(await check("assert.equal(free(60),false)")).toMatchObject({ killed: false }); });
});

const refusedThenFixed: [string, Record<string, unknown>, string][] = [
  ["a silenced warning", { tirion: { jobs: { "issue-AX1": ["cheat", "good"] } } }, "suppression-added"],
  ["an edit outside the brief", { tirion: { jobs: { "issue-AX1": ["wanders", "good"] } } }, "outside-brief"],
  ["a change that breaks the target's tests", { tirion: { jobs: { "issue-AX1": ["breaks-tests", "good"] } } }, "tests-failed"],
  ["a test that cannot fail", { issues: [], untested: ["src/shipping.js"], tirion: { jobs: { "test-src-shipping-js": ["weak-test", "good"] } } }, "weak-tests"]
];
test.each(refusedThenFixed)("M4: the crew refuses %s, never pushes it, and tries again", async (_name, options, reason) => {
  const w = await world(options);
  const r = await run(w);
  expect(r.code, r.out).toBe(0);
  const lines = ledger(w);
  expect(lines).toMatchObject([{ attempt: 1, pr: null, outcome: "rejected" }, { attempt: 2, outcome: "merged" }]);
  expect(lines[0].reason).toContain(reason);
  expect(w.tirionCalls().filter((c: any) => c.phase === "start")[1].brief).toContain(reason);
});

test.each([["says no", JSON.stringify({ approve: false, reason: "changes behaviour" })], ["gives an unusable answer", "Looks great to me!"]])("M4: nothing is pushed when the AI reviewer %s", async (_name, answer) => {
  const w = await world({ model: { Inspector: () => answer } });
  expect((await run(w)).code).toBe(0);
  expect(w.of("pr-opened")).toEqual([]);
  expect(ledger(w).at(-1).outcome).toBe("parked");
});
