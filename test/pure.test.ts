import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { ConfigError, loadConfig, secretsOf } from "../src/config.ts";
import { createLogger, isoLocal, scrub } from "../src/log.ts";
import { allowedFiles, briefText, extractJson, issueJobId, jobFromIssue, jobFromUncoveredFile, parsePlan, parseReview, plannerPrompt, testJobId } from "../src/jobs.ts";
import { decideMerge, type GateInput } from "../src/gate/decide.ts";
import { appendLedger, jobFinished, nextAttempt, readLedger, type LedgerLine } from "../src/ledger.ts";
import { parseTirionOutput, tirionArgs, tirionCommand, tirionEnv } from "../src/adapters/tirion.ts";
import { createLeftovers, matchingProcesses, parseProcessList } from "../src/leftovers.ts";
import { targetEnv, takeLock, writeAtomic, openRunDir, readCheckpoint, AlreadyRunningError } from "../src/crew.ts";
import { renameWithRetry } from "../src/adapters/git.ts";

const temp = () => mkdtempSync(join(tmpdir(), "night-unit-"));

const ENV = {
  TARGET_REMOTE: "https://github.com/o/r.git", TARGET_REPO: "o/r", GITHUB_TOKEN: "gh-secret", SONAR_TOKEN: "sonar-secret",
  SONAR_PROJECT_KEY: "k", SONAR_CHECK_NAME: "Sonar", CI_CHECK_NAME: "test", OMEGA_MODEL_BASE_URL: "http://m/v1/", OMEGA_MODEL: "m",
};

describe("config", () => {
  test("reads settings with defaults", () => {
    const c = loadConfig(ENV);
    expect(c).toMatchObject({ owner: "o", repo: "r", githubApiUrl: "https://api.github.com", sonarApiUrl: "https://sonarcloud.io", tirionBin: "tirion",
      modelBaseUrl: "http://m/v1", stateDir: "runs", installCommand: "npm ci", testCommand: "npm test", gatePollMs: 15000, gateTimeoutMs: 1200000, waitMs: 60000 });
    expect(secretsOf(c)).toEqual(["gh-secret", "sonar-secret"]);
  });
  test("strips only trailing slashes from service URLs", () => {
    const prefix = "https://example.org/" + "/".repeat(20_000) + "api";
    const c = loadConfig({ ...ENV, GITHUB_API_URL: prefix, SONAR_API_URL: prefix + "///", OMEGA_MODEL_BASE_URL: ` ${prefix}/ ` });
    expect([c.githubApiUrl, c.sonarApiUrl, c.modelBaseUrl]).toEqual([prefix, prefix, prefix]);
  });
  test("coverage threshold distinguishes unset from zero and accepts fractional percentages", () => {
    expect(loadConfig(ENV).coverageBelow).toBeUndefined();
    expect(loadConfig({ ...ENV, NIGHT_COVERAGE_BELOW: " " }).coverageBelow).toBeUndefined();
    for (const value of [0, 47.5, 100]) {
      expect(loadConfig({ ...ENV, NIGHT_COVERAGE_BELOW: String(value) }).coverageBelow).toBe(value);
    }
  });
  test.each(["-1", "100.1", "NaN", "Infinity", "50%"])("rejects coverage threshold %s", (value) => {
    expect(() => loadConfig({ ...ENV, NIGHT_COVERAGE_BELOW: value })).toThrow(/NIGHT_COVERAGE_BELOW/);
  });
  test("an empty command means skip", () => {
    expect(loadConfig({ ...ENV, NIGHT_INSTALL_COMMAND: "" }).installCommand).toBe("");
  });
  test("names every missing setting", () => {
    const env: Record<string, string> = { ...ENV };
    delete env.SONAR_PROJECT_KEY; delete env.OMEGA_MODEL;
    expect(() => loadConfig(env)).toThrow(/SONAR_PROJECT_KEY, OMEGA_MODEL/);
    try { loadConfig(env); } catch (e) { expect((e as ConfigError).missing).toEqual(["SONAR_PROJECT_KEY", "OMEGA_MODEL"]); }
  });
  test("rejects a bad repo name and a bad number", () => {
    expect(() => loadConfig({ ...ENV, TARGET_REPO: "nope" })).toThrow(/TARGET_REPO/);
    expect(() => loadConfig({ ...ENV, NIGHT_WAIT_MS: "soon" })).toThrow(/NIGHT_WAIT_MS/);
  });
});

describe("log", () => {
  test("isoLocal has an offset", () => {
    expect(isoLocal(new Date())).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
  });
  test("scrub hides secrets and folds lines", () => {
    expect(scrub("a\nsecret b", ["secret"])).toBe("a *** b");
    expect(scrub("  a  b \r\n \t\r secret \n", ["secret"])).toBe("a  b ***");
    expect(scrub("a" + " ".repeat(20_000) + "b", [])).toHaveLength(20_002);
  });
  test("writes `time | role | job | message`", () => {
    const file = join(temp(), "sub", "log.txt");
    const echoed: string[] = [];
    const log = createLogger({ file, clock: { now: () => new Date(), sleep: async () => {} }, secrets: ["tok"], echo: (l) => echoed.push(l) });
    log("Crew", undefined, "hello tok");
    log("Fixer", "issue-A", "");
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines[0]).toMatch(/ \| Crew \| - \| hello \*\*\*$/);
    expect(lines[1]).toMatch(/ \| Fixer \| issue-A \| -$/);
    expect(echoed).toHaveLength(2);
  });
});

describe("jobs", () => {
  const issue = { key: "AX1", rule: "javascript:S1481", severity: "MINOR", type: "CODE_SMELL", message: "Remove unused", file: "src/clamp.js", line: 2 };
  test("ids", () => {
    expect(issueJobId("AX1")).toBe("issue-AX1");
    expect(testJobId("src/shipping.js")).toBe("test-src-shipping-js");
    expect(testJobId("---src\\a_B.42---")).toBe("test-src-a-B-42");
    expect(testJobId("---")).toBe("test-");
  });
  test("allowed files", () => {
    expect(allowedFiles(jobFromIssue(issue))).toEqual(["src/clamp.js"]);
    expect(allowedFiles(jobFromUncoveredFile("src/shipping.js"))).toEqual(["test/shipping.test.js"]);
  });
  test("Planner numbers the issue and 40 lines on either side, or the first 80 without a line", () => {
    const source = Array.from({ length: 120 }, (_, i) => `line ${i + 1}`).join("\r\n");
    const excerpt = (line: number | null) => plannerPrompt({ ...jobFromIssue(issue), line }, 1, null, source)
      .split("\n").filter((s) => /^\d+: /.test(s));
    expect(excerpt(60)).toEqual(Array.from({ length: 81 }, (_, i) => `${20 + i}: line ${20 + i}`));
    expect(excerpt(null)).toEqual(Array.from({ length: 80 }, (_, i) => `${1 + i}: line ${1 + i}`));
    expect(excerpt(1)).toHaveLength(41);
    expect(excerpt(120)).toHaveLength(41);
  });
  test("brief holds the contract lines and the last refusal", () => {
    const text = briefText(jobFromIssue(issue), 2, { safe: true, reason: "", goal: "g", acceptance: "a" }, "gate failed");
    for (const t of ["Job: issue-AX1", "File: src/clamp.js", "javascript:S1481", "Remove unused", "gate failed"]) expect(text).toContain(t);
    expect(plannerPrompt(jobFromIssue(issue), 1, null)).toContain("Job: issue-AX1");
    expect(briefText(jobFromUncoveredFile("src/a.js"), 1, { safe: true, reason: "", goal: "", acceptance: "" }, null)).toContain("Write unit tests");
  });
  test("answers: JSON in text, fences, and unusable ones count as no", () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson("no json")).toBeNull();
    expect(extractJson("{broken")).toBeNull();
    expect(extractJson({ a: 1 })).toEqual({ a: 1 });
    expect(parsePlan('{"safe":true,"reason":"r","goal":"g","acceptance":"a"}')).toEqual({ safe: true, reason: "r", goal: "g", acceptance: "a" });
    expect(parsePlan("sure!").safe).toBe(false);
    expect(parsePlan('{"safe":"yes"}').safe).toBe(false);
    expect(parseReview('{"approve":true,"reason":"ok"}')).toEqual({ approve: true, reason: "ok" });
    expect(parseReview("").approve).toBe(false);
  });
});

describe("decideMerge", () => {
  const sha = "a".repeat(40);
  const done = (conclusion: string) => ({ sha, status: "completed", conclusion });
  const base: GateInput = { headSha: sha, prState: "open", sonarCheck: done("success"), ciCheck: done("success"), gateStatus: "OK", inspectorApprovedSha: sha, waitedMs: 0, timeoutMs: 1000 };
  test("merges only on all four conditions", () => expect(decideMerge(base).action).toBe("merge"));
  test("already merged is done; closed is parked", () => {
    expect(decideMerge({ ...base, prState: "merged" }).action).toBe("done");
    expect(decideMerge({ ...base, prState: "closed" }).action).toBe("park");
    expect(decideMerge({ ...base, headSha: null }).action).toBe("park");
  });
  test("the Inspector must have approved the head", () => expect(decideMerge({ ...base, inspectorApprovedSha: "b".repeat(40) }).action).toBe("park"));
  test("a stale check or a pending one waits, never merges on the gate alone", () => {
    expect(decideMerge({ ...base, sonarCheck: { ...done("success"), sha: "b".repeat(40) } }).action).toBe("wait");
    expect(decideMerge({ ...base, ciCheck: null }).action).toBe("wait");
    expect(decideMerge({ ...base, sonarCheck: null, gateStatus: "ERROR" }).action).toBe("wait");
    expect(decideMerge({ ...base, gateStatus: "NONE" }).action).toBe("wait");
    expect(decideMerge({ ...base, gateStatus: "ERROR" }).action).toBe("wait");
  });
  test("missing PR state and unknown check conclusions fail closed", () => {
    expect(decideMerge({ ...base, prState: "" })).toMatchObject({ action: "park", reason: expect.stringContaining("missing") });
    for (const conclusion of [null, "unknown"]) {
      const ciCheck = { ...done("success"), conclusion };
      expect(decideMerge({ ...base, ciCheck }).action).toBe("wait");
      expect(decideMerge({ ...base, ciCheck, waitedMs: 1000 }).action).toBe("park");
    }
  });
  test("failures ask for a retry", () => {
    expect(decideMerge({ ...base, sonarCheck: done("failure"), gateStatus: "ERROR" })).toMatchObject({ action: "retry", reason: expect.stringContaining("quality gate ERROR") });
    expect(decideMerge({ ...base, ciCheck: done("failure") }).action).toBe("retry");
  });
  test("parks after the timeout", () => expect(decideMerge({ ...base, ciCheck: null, waitedMs: 1000 }).action).toBe("park"));
});

describe("ledger", () => {
  const line = (attempt: number, outcome: LedgerLine["outcome"]): LedgerLine => ({ job: "j", kind: "issue", issueKey: "K", attempt, sha: null, pr: null, prUrl: null,
    gate: "NONE", outcome, reason: "", durationMs: 1, costUsd: 0, sessionId: null, at: "" });
  test("one line per attempt, skips half-written lines", () => {
    const file = join(temp(), "ledger.jsonl");
    expect(readLedger(file)).toEqual([]);
    expect(appendLedger(file, line(1, "retry"))).toBe(true);
    expect(appendLedger(file, line(1, "retry"))).toBe(false);
    writeFileSync(file, readFileSync(file, "utf8") + '{"job":"j","att');
    expect(appendLedger(file, line(2, "merged"))).toBe(true);
    const lines = readLedger(file);
    expect(lines.map((l) => l.attempt)).toEqual([1, 2]);
    expect(nextAttempt(lines, "j")).toBe(3);
    expect(nextAttempt(lines, "other")).toBe(1);
    expect(jobFinished(lines, "j")).toBe(true);
    expect(jobFinished([line(1, "rejected")], "j")).toBe(false);
  });
});

describe("tirion", () => {
  test("command and arguments", () => {
    expect(tirionCommand("C:\\x\\t.mjs", ["a"], "node")).toEqual({ command: "node", args: ["C:\\x\\t.mjs", "a"] });
    expect(tirionCommand("tirion", ["a"])).toEqual({ command: "tirion", args: ["a"] });
    expect(tirionArgs({ briefPath: "/b.md", cwd: "/w", timeoutSec: 5, resumeSessionId: "s1" }))
      .toEqual(["--prompt", "@/b.md", "--cd", "/w", "--format", "result-json", "--timeout", "5", "--resume", "s1"]);
  });
  test("environment holds only the login folders", () => {
    expect(tirionEnv({ USERPROFILE: "u", LOCALAPPDATA: "l", GITHUB_TOKEN: "x" })).toEqual({ USERPROFILE: "u", LOCALAPPDATA: "l" });
  });
  test("parses string and object outcomes", () => {
    expect(parseTirionOutput('{"outcome":"completed","session_id":"s","usage":{"cost_usd":0.05}}\n', "", 0))
      .toMatchObject({ status: "completed", sessionId: "s", costUsd: 0.05, error: "" });
    expect(parseTirionOutput('log line\n{"outcome":{"status":"failed"},"usage":{},"error":"boom"}', "", 1))
      .toMatchObject({ status: "failed", costUsd: 0, error: "boom" });
    expect(parseTirionOutput('{"outcome":{"status":"failed"}}', "", 0).status).toBe("failed");
  });
  test.each([
    "quota exhausted; resets in 2h 14m (03:10)",
    "quota exhausted; the stated reset (03:10) has passed",
    "Your Claude plan's limit is reached — try again once it resets",
    "5-hour limit reached",
    "Weekly limit reached",
  ])("only failed runs treat %s as a usage limit", (message) => {
    expect(parseTirionOutput("", message, 1).status).toBe("usage-limit");
    expect(parseTirionOutput(JSON.stringify({ outcome: { status: "failed", error: message } }), "", 0).status).toBe("usage-limit");
    expect(parseTirionOutput(JSON.stringify({ outcome: "completed", final_text: message }), message, 0).status).toBe("completed");
  });
  test("maps exit codes", () => {
    expect(parseTirionOutput("", "lost", 75).status).toBe("provider-lost");
    expect(parseTirionOutput("", "", 143).status).toBe("timed-out");
    expect(parseTirionOutput("", "", 0, true).status).toBe("timed-out");
    expect(parseTirionOutput("", "bad", 2).status).toBe("bad-command");
    expect(parseTirionOutput("", "provider error: usage limit reached", 1).status).toBe("usage-limit");
    expect(parseTirionOutput("not json", "", 1).error).toBe("exit code 1");
  });
});

describe("leftovers", () => {
  test("parses listings and matches by command line", () => {
    expect(parseProcessList("")).toEqual([]);
    expect(parseProcessList('\uFEFF{"ProcessId":4,"CommandLine":null}')).toEqual([{ pid: 4, commandLine: "" }]);
    const list = parseProcessList('[{"ProcessId":1,"CommandLine":"node t.mjs --prompt @C:\\\\Runs\\\\B.md"},{"ProcessId":2,"CommandLine":"x"}]');
    expect(matchingProcesses(list, "c:\\runs\\b.md", [])).toEqual([list[0]]);
    expect(matchingProcesses(list, "c:\\runs\\b.md", [1])).toEqual([]);
  });
  test("stops matches and lists again until none is left", async () => {
    const calls: string[][] = [];
    let listings = 0;
    const run = async (cmd: string, args: readonly string[]) => {
      calls.push([cmd, ...args]);
      if (cmd === "powershell.exe") {
        listings++;
        return { code: 0, stdout: listings === 1 ? '[{"ProcessId":7,"CommandLine":"brief.md"},{"ProcessId":99,"CommandLine":"brief.md"}]' : "[]", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const leftovers = createLeftovers({ run, platform: "win32", selfPids: [99] });
    expect(await leftovers.stop("BRIEF.md")).toBe(1);
    expect(calls).toContainEqual(["taskkill", "/PID", "7", "/T", "/F"]);
    expect(listings).toBe(2);
    expect(await createLeftovers({ run, platform: "linux" }).stop("x")).toBe(0);
  });
  test("gives up when processes keep coming back, and reports a failed listing", async () => {
    const forever = createLeftovers({ platform: "win32", selfPids: [], maxRounds: 2, run: async (cmd) => ({ code: 0, stdout: cmd === "powershell.exe" ? '{"ProcessId":5,"CommandLine":"b"}' : "", stderr: "" }) });
    await expect(forever.stop("b")).rejects.toThrow(/still running/);
    const broken = createLeftovers({ platform: "win32", run: async () => ({ code: 1, stdout: "", stderr: "denied" }) });
    await expect(broken.stop("b")).rejects.toThrow(/denied/);
  });
});

describe("crew helpers", () => {
  test("target environment drops keys", () => {
    expect(targetEnv({ PATH: "p", GITHUB_TOKEN: "t", SONAR_TOKEN: "s", OMEGA_MODEL_API_KEY: "k", DISCORD_WEBHOOK_URL: "w" })).toEqual({ PATH: "p" });
  });
  test("lock: a live owner refuses, a dead one is taken over", () => {
    const dir = temp();
    const lock = takeLock(dir);
    expect(lock.tookOver).toBe(false);
    expect(() => takeLock(dir, process.pid + 1)).toThrow(AlreadyRunningError);
    lock.release();
    expect(existsSync(join(dir, "crew.lock"))).toBe(false);
    writeFileSync(join(dir, "crew.lock"), JSON.stringify({ pid: 2 ** 30 }));
    const again = takeLock(dir);
    expect(again.tookOver).toBe(true);
    again.release();
    writeFileSync(join(dir, "crew.lock"), "{\"pi");
    expect(takeLock(dir).tookOver).toBe(true);
  });
  test("checkpoint: missing, broken and good files", () => {
    const dir = temp();
    const file = join(dir, "checkpoint.json");
    expect(readCheckpoint(file)).toBeNull();
    writeFileSync(file, "{\"job\":");
    expect(readCheckpoint(file)).toBeNull();
    writeFileSync(file, JSON.stringify({ job: "j", attempt: 1, input: {}, checkpoint: { nextNodeIds: "x" } }));
    expect(readCheckpoint(file)).toBeNull();
    writeFileSync(file, JSON.stringify({ job: "j", attempt: 1, input: { attempt: 1 }, checkpoint: { nextNodeIds: ["fix"] } }));
    expect(readCheckpoint(file)?.checkpoint.nextNodeIds).toEqual(["fix"]);
  });
  test("the log starts on a fresh line after a line cut short", () => {
    const file = join(temp(), "log.txt");
    writeFileSync(file, "2026 | Crew | - | half");
    createLogger({ file, clock: { now: () => new Date(), sleep: async () => {} }, secrets: [], echo: () => {} })("Crew", undefined, "next");
    const lines = readFileSync(file, "utf8").split("\n");
    expect(lines[0]).toBe("2026 | Crew | - | half");
    expect(lines[1]).toMatch(/ \| Crew \| - \| next$/);
  });
  test("rename retries while a file is held, and gives up on other errors", async () => {
    const dir = temp();
    writeFileSync(join(dir, "a"), "x");
    await renameWithRetry(join(dir, "a"), join(dir, "b"));
    expect(readFileSync(join(dir, "b"), "utf8")).toBe("x");
    await expect(renameWithRetry(join(dir, "missing"), join(dir, "c"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  test("atomic write and run folder reuse", () => {
    const dir = temp();
    writeAtomic(join(dir, "f.json"), "x");
    expect(readFileSync(join(dir, "f.json"), "utf8")).toBe("x");
    const clock = { now: () => new Date(), sleep: async () => {} };
    const first = openRunDir(dir, clock);
    expect(openRunDir(dir, clock)).toBe(first);
  });
});
