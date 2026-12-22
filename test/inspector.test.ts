import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { inspectDiff } from "../src/inspector/rules.ts";
import { mutationCheck } from "../src/inspector/mutation.ts";

const spec = "tests/a.spec.ts";
function patch(file: string, body: string) {
  return `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${body}\n`;
}
function violations(body: string) {
  return inspectDiff({ diff: patch(spec, body), allowedFiles: [spec] }).violations.map((v) => v.rule);
}

describe("automatic diff inspection", () => {
  test("bounds total churn across files, not context or header lines", () => {
    const diff = patch("a.js", "-one\n+two\n unchanged") + patch(spec, "+expect(a).toEqual(2)");
    const allowedFiles = ["a.js", spec];
    expect(inspectDiff({ diff, allowedFiles, maxLines: 3 }).ok).toBe(true);
    expect(inspectDiff({ diff, allowedFiles, maxLines: 2 }).violations).toMatchObject([{ rule: "too-large" }]);
  });
  test("checks both sides of renames even without a hunk", () => {
    const diff = `diff --git a/${spec} b/.github/a\nrename from ${spec}\nrename to .github/a\n`;
    const report = inspectDiff({ diff, allowedFiles: [".github/a"] });
    expect(report.violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ rule: "outside-brief", file: spec }),
      expect.objectContaining({ rule: "protected-file", file: ".github/a" }),
      expect.objectContaining({ rule: "test-deleted" }),
    ]));
  });
  test("checks mode changes and deletions without treating /dev/null as a path", () => {
    const diff = `diff --git a/yarn.lock b/yarn.lock\nold mode 100644\nnew mode 100755\ndiff --git a/${spec} b/${spec}\ndeleted file mode 100644\n--- a/${spec}\n+++ /dev/null\n`;
    expect(inspectDiff({ diff, allowedFiles: [spec, "yarn.lock"] }).violations.map((v) => v.rule)).toEqual(["protected-file", "test-deleted"]);
  });
  test("allows new tests, reworded assertions and removal of suppressions", () => {
    const diff = patch(spec, "+test('x', () => assert.ok(x))").replace(`--- a/${spec}`, "--- /dev/null");
    expect(inspectDiff({ diff, allowedFiles: [spec] }).ok).toBe(true);
    expect(violations("-assert.equal(x, 0) // c8 ignore next\n+assert.equal(x, 1)")).toEqual([]);
  });
  test.each(["test.only('a')", "describe.skip('a')", "xit('a')", "it('a', {todo: true})", "this.skip()"])("rejects %s", (line) => {
    expect(violations(`+${line}`)).toContain("test-skipped");
  });
  test("does not count a commented assertion, a tautology or a deleted test as an equivalent replacement", () => {
    for (const replacement of ["// assert.ok(x)", "assert.ok(true)", "expect(true).toBe(true)"]) {
      expect(violations(`-assert.ok(x)\n+${replacement}`)).toContain("assertion-removed");
    }
    expect(violations("-test('old', fn)")).toContain("test-deleted");
  });
  test.each(["v8 ignore next", "istanbul ignore file", "@ts-expect-error", "eslint-disable-line", "coverage-ignore"])("rejects new suppression %s", (mark) => {
    expect(violations(`+// ${mark}`)).toEqual(["suppression-added"]);
  });
});

function fixture(source: string) {
  const root = mkdtempSync(join(tmpdir(), "crew mutation "));
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const cwd = join(root, "work");
  mkdirSync(cwd);
  const file = "a.js";
  writeFileSync(join(cwd, file), source);
  const read = () => readFileSync(join(cwd, file), "utf8");
  return { cwd, file, testCommand: "npm test", read };
}
const result = (code: number, stderr = "") => ({ code, stdout: "", stderr });

describe("mutation check", () => {
  test.each([
    ["// a == b\r\nconst f = n => n >= 50;", "n < 50"],
    ["/* x !== y */ function f(){ return 42; }", "return undefined;"],
    ["const s = 'a < b'; function f(){ return undefined; }", "return null;"],
  ])("changes code, not comments or strings: %s", async (source, expected) => {
    const f = fixture(source);
    const seen: string[] = [];
    const check = await mutationCheck({ ...f, shell: async () => {
      seen.push(f.read());
      return result(seen.length - 1);
    } });
    expect(check).toMatchObject({ killed: true, tried: 1 });
    expect(seen).toEqual([source, expect.stringContaining(expected)]);
    expect(f.read()).toBe(source);
  });
  test("does not accept a broken baseline, a surviving mutant, or a syntax error", async () => {
    const f = fixture("const f = x => x !== null;");
    expect(await mutationCheck({ ...f, shell: async () => result(1) })).toMatchObject({ tried: 0, killed: false });
    for (const outcome of [result(0), result(1, "SyntaxError"), result(2)]) {
      const original = f.read();
      const check = await mutationCheck({ ...f, shell: async () => f.read() === original ? result(0) : outcome });
      expect(check).toMatchObject({ tried: 1, killed: false });
      expect(f.read()).toBe(original);
    }
  });
  test("only the new Node test can kill the mutant, not a pre-existing test", async () => {
    const f = fixture("exports.free = n => n >= 50;\n");
    writeFileSync(join(f.cwd, "old.test.js"), "require('node:assert')(require('./a').free(60));");
    const testFile = "new test.js";
    const options = { ...f, testFile, testCommand: "node --test" };
    writeFileSync(join(f.cwd, testFile), "require('./a').free(60);");
    expect(await mutationCheck(options)).toMatchObject({ killed: false, tried: 1 });
    writeFileSync(join(f.cwd, testFile), "require('node:assert')(require('./a').free(60));");
    expect(await mutationCheck(options)).toMatchObject({ killed: true, tried: 1 });
  });
  test("restores original bytes when the runner throws", async () => {
    const f = fixture("const f = x => x === 42;\r\n");
    const original = f.read();
    await expect(mutationCheck({ ...f, shell: async () => {
      if (f.read() !== original) throw new Error("runner failed");
      return result(0);
    } })).rejects.toThrow("runner failed");
    expect(f.read()).toBe(original);
  });
  test("fails closed without a command, candidate or safe path", async () => {
    const f = fixture("const text = `a >= b`; // a == b");
    expect((await mutationCheck(f)).tried).toBe(0);
    expect((await mutationCheck({ ...f, testCommand: "" })).killed).toBe(false);
    await expect(mutationCheck({ ...f, file: ".." })).rejects.toThrow("outside worktree");
  });
});
