import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { createAttemptSteps, type AttemptDeps, type AttemptState } from "../src/attempt.ts";
import { loadConfig } from "../src/config.ts";
import type { TirionResult } from "../src/adapters/tirion.ts";
import type { PullRequest } from "../src/adapters/github.ts";
import { readLedger } from "../src/ledger.ts";
import { openCrew } from "../src/crew.ts";
import { createModels } from "../src/adapters/models.ts";
import { modelServer } from "./model-server.ts";

const SHA = "c".repeat(40);
const SAFE = '{"safe":true,"reason":"ok","goal":"g","acceptance":"a"}';
const job = { id: "issue-A", kind: "issue" as const, file: "src/a.js", issueKey: "A", rule: "r", message: "m", line: 1 };

function setup(over: { tirion?: Partial<TirionResult>[]; changed?: string[]; tests?: number; review?: string; gate?: string; conclusion?: string; merged?: boolean; mergeFails?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "night-attempt-"));
  const config = { ...loadConfig({ TARGET_REMOTE: "r", TARGET_REPO: "o/r", GITHUB_TOKEN: "t", SONAR_TOKEN: "t", SONAR_PROJECT_KEY: "k", SONAR_CHECK_NAME: "S", CI_CHECK_NAME: "C",
    OMEGA_MODEL_BASE_URL: "http://m", OMEGA_MODEL: "m", NIGHT_INSTALL_COMMAND: "install" }), gateTimeoutMs: 50, gatePollMs: 1, waitMs: 1 };
  const logs: string[] = [];
  const labels: number[] = [];
  let time = 0;
  const tirionResults = [...(over.tirion ?? [{}])];
  let pr: PullRequest = { number: 7, url: "u/7", state: "open", merged: over.merged ?? false, headSha: SHA, headRef: "night/issue-A", labels: [] };
  const deps: AttemptDeps = {
    config, log: (role, j, msg) => logs.push(`${role} ${j} ${msg}`),
    clock: { now: () => new Date(time), sleep: async (ms) => { time += ms; } },
    git: {
      sync: async () => "b".repeat(40), show: async () => "", worktree: async () => {}, commitAll: async () => SHA, diff: async () => "+x",
      changedFiles: async () => over.changed ?? ["src/a.js"], push: async () => {}, revParse: async () => null, ownSha: async () => "x",
    },
    github: {
      findPr: async () => null, openPr: async () => pr, getPr: async () => pr,
      checkRuns: async (sha, names) => Object.fromEntries(names.map((n) => [n, { sha, status: "completed", conclusion: over.conclusion ?? "success" }])),
      merge: async () => { if (over.mergeFails) throw new Error("409"); pr = { ...pr, merged: true }; },
      addLabels: async (n) => { labels.push(n); }, comment: async () => {},
    },
    sonar: { openIssues: async () => [], uncoveredFiles: async () => [], gate: async () => ({ status: over.gate ?? "OK", failedConditions: [] }),
      prIssues: async () => [{ key: "N", rule: "S125", severity: "", type: "", message: "dead code", file: "src/a.js", line: 5 }] },
    tirion: { run: async () => ({ status: "completed", exitCode: 0, sessionId: "s1", costUsd: 0.05, text: "", error: "", ...(tirionResults.shift() ?? {}) }) },
    shell: async (cmd) => ({ code: cmd === config.testCommand ? over.tests ?? 0 : 0, stdout: "", stderr: "" }),
    leftovers: { stop: async () => 0 },
    review: async () => over.review ?? '{"approve":true,"reason":"fine"}',
    targetEnv: {},
    paths: { runDir: dir, repoDir: join(dir, "repo"), worktreesDir: join(dir, "wt"), ledgerFile: join(dir, "ledger.jsonl") },
  };
  const steps = createAttemptSteps(deps);
  const runAll = async (attempt = 1, plan: unknown = SAFE): Promise<AttemptState> => {
    let s = await steps.claim({ job, attempt, lastRefusal: null, resumeSessionId: null, buildOn: null });
    s = await steps.fix(s, plan);
    for (const step of [steps.inspect, steps.publish, steps.gate, steps.settle, steps.record]) s = await step(s);
    return s;
  };
  return { runAll, logs, labels, deps };
}

test("waits inside each step, reuses the plan on retry and never sends a partial diff", async () => {
  const server = await modelServer({ retry: 2 }, SAFE, { retry: 3 }, '{"approve":true}', 503);
  const { deps } = setup();
  const config = { ...deps.config, stateDir: deps.paths.runDir, modelBaseUrl: server.url };
  deps.git.show = async () => `const n = parseInt(input); ${'"'.repeat(30_000)}`;
  let fixes = 0;
  deps.git.diff = async () => ++fixes === 1 ? `+${'"'.repeat(11_000)}` : "+complete diff";
  const crew = await openCrew(config, { ...deps, models: createModels });
  try {
    const lines = await crew.runJob(job);
    expect(lines.map((line) => line.outcome)).toEqual(["rejected", "merged"]);
    expect(lines[0].reason).toContain("too-large");
    expect(fixes).toBe(2);
    expect(server.calls).toHaveLength(4);
    expect(server.calls.slice(0, 2).every((c) => c.body.includes("You are the Planner"))).toBe(true);
    expect(server.calls[0].body).toContain("1: const n = parseInt(input);");
    expect(server.calls[0].body).toContain("Number.parseInt and Number.parseFloat");
    expect(server.calls[0].body.length).toBeLessThan(20_000);
    expect(server.calls.slice(2).every((c) => c.body.includes("+complete diff"))).toBe(true);
    const log = readFileSync(join(crew.paths.runDir, "night-shift.log"), "utf8");
    expect(log.split("waiting: usage limit (model)")).toHaveLength(3);
    const before = deps.clock.now();
    await crew.report();
    expect(deps.clock.now()).toEqual(before);
    expect(server.calls).toHaveLength(5);
  } finally { crew.close(); }
});

test("night queues issues first and once finds the same eligible test jobs", async () => {
  const { deps } = setup();
  const config = { ...deps.config, stateDir: deps.paths.runDir, coverageBelow: 60 };
  deps.sonar.openIssues = async () => ["A", "B"].map((key) => ({ ...job, key, severity: "", type: "" }));
  deps.sonar.uncoveredFiles = async (below) => below === 60 ? ["src/zero.js", "src/partial.js"] : ["src/zero.js"];
  const crew = await openCrew(config, { ...deps, models: createModels });
  try {
    const jobs = await crew.scan();
    expect(jobs.map((j) => j.id)).toEqual(["issue-A", "issue-B", "test-src-zero-js", "test-src-partial-js"]);
    expect(await crew.findJob("test-src-partial-js")).toEqual(jobs[3]);
    expect(await crew.findJob("test-src-full-js")).toBeNull();
  } finally { crew.close(); }
});

describe("attempt steps", () => {
  test("a good change is merged and recorded once", async () => {
    const t = setup();
    const s = await t.runAll();
    expect(s).toMatchObject({ outcome: "merged", gate: "OK", pr: 7, sha: SHA, costUsd: 0.05, sessionId: "s1" });
    expect(existsSync(s.briefPath) && readFileSync(s.briefPath, "utf8")).toContain("Job: issue-A");
    expect(readLedger(t.deps.paths.ledgerFile)).toHaveLength(1);
    expect(t.logs.some((l) => l.includes("already recorded"))).toBe(false);
  });
  test("claim reads issue source from base, tolerates missing files and skips test jobs", async () => {
    const { deps } = setup();
    const { claim } = createAttemptSteps(deps);
    const calls: string[][] = [];
    deps.git.show = async (...args) => { calls.push(args); throw new Error("missing"); };
    const input = { job, attempt: 1, lastRefusal: null, resumeSessionId: null, buildOn: SHA };
    const state = await claim(input);
    expect(state.plannerPrompt).toContain("Job: issue-A");
    expect(state.plannerPrompt).not.toContain("Source");
    await claim({ ...input, job: { ...job, kind: "test" } });
    expect(calls).toEqual([[deps.paths.repoDir, "b".repeat(40), job.file]]);
  });
  test("an unsafe plan parks the job", async () => {
    expect(await setup().runAll(1, '{"safe":false,"reason":"needs a second file"}')).toMatchObject({ outcome: "parked", reason: expect.stringContaining("needs a second file") });
    const t = setup();
    expect((await t.runAll(1, "nonsense")).outcome).toBe("parked");
  });
  test("a Tirion failure is rejected; after the last attempt it is parked", async () => {
    expect((await setup({ tirion: [{ status: "failed", exitCode: 1, error: "boom" }] }).runAll()).outcome).toBe("rejected");
    expect((await setup({ tirion: [{ status: "failed", exitCode: 1 }] }).runAll(3)).outcome).toBe("parked");
  });
  test("a usage limit waits and tries again", async () => {
    const t = setup({ tirion: [{ status: "usage-limit", exitCode: 1 }, {}] });
    expect((await t.runAll()).outcome).toBe("merged");
    expect(t.logs.some((l) => l.includes("waiting: usage limit"))).toBe(true);
  });
  test("provider waits survive restart, double up to 30 minutes and use one attempt", async () => {
    const t = setup({ tirion: [{ status: "usage-limit" }, { status: "provider-lost" }, { status: "usage-limit" }, {}] });
    const minute = 60_000;
    t.deps.config.waitMs = 20 * minute;
    let now = 0;
    t.deps.clock.now = () => new Date(now);
    t.deps.clock.sleep = async () => { throw new Error("stopped"); };
    await expect(t.runAll()).rejects.toThrow("stopped");
    expect(readLedger(t.deps.paths.ledgerFile)).toEqual([]);
    now += 5 * minute;
    const waits: number[] = [];
    t.deps.clock.sleep = async (ms) => { waits.push(ms / minute); now += ms; };
    const state = await t.runAll();
    expect(waits).toEqual([15, 30, 30]);
    expect(state).toMatchObject({ attempt: 1, outcome: "merged", costUsd: 0.2 });
    expect(existsSync(`${state.briefPath}.wait.json`)).toBe(false);
    expect(t.logs.some((line) => line.includes("provider connection lost"))).toBe(true);
  });
  test("rejects oversized diffs and failed checks without asking the Inspector", async () => {
    for (const tests of [0, 1]) {
      const t = setup({ tests });
      t.deps.git.diff = async () => tests ? "+valid" : `+${"x".repeat(20_000)}`;
      t.deps.review = async () => { throw new Error("unexpected review"); };
      expect((await t.runAll()).reason).toContain(tests ? "tests-failed" : "too-large");
    }
  });
  test("Inspector refusals", async () => {
    expect((await setup({ changed: ["src/b.js"] }).runAll()).reason).toContain("outside-brief");
    expect((await setup({ tests: 1 }).runAll()).reason).toContain("tests-failed");
    expect((await setup({ review: "maybe" }).runAll()).outcome).toBe("rejected");
  });
  test("a failed gate asks for a retry with the PR's issues, and parks on the last attempt", async () => {
    const s = await setup({ gate: "ERROR", conclusion: "failure" }).runAll();
    expect(s).toMatchObject({ outcome: "retry", gate: "ERROR" });
    expect(s.reason).toContain("S125");
    const t = setup({ gate: "ERROR", conclusion: "failure" });
    expect((await t.runAll(3)).outcome).toBe("parked");
    expect(t.labels).toEqual([7]);
  });
  test("no result before the timeout parks", async () => {
    expect((await setup({ gate: "NONE" }).runAll()).outcome).toBe("parked");
  });
  test("a merge GitHub keeps refusing is parked and labelled", async () => {
    const t = setup({ mergeFails: true });
    expect(await t.runAll()).toMatchObject({ outcome: "parked", reason: expect.stringContaining("merge refused") });
    expect(t.labels).toEqual([7]);
  });
  test("a last attempt refused before publish still labels the PR an earlier attempt opened", async () => {
    const t = setup({ tests: 1 });
    t.deps.github.findPr = async () => t.deps.github.getPr(7);
    expect(await t.runAll(3)).toMatchObject({ outcome: "parked", pr: 7, prUrl: "u/7" });
    expect(t.labels).toEqual([7]);
  });
  test("a job without a PR is parked even when GitHub is down", async () => {
    const t = setup();
    t.deps.github.findPr = async () => { throw new Error("outage"); };
    expect(await t.runAll(1, "nonsense")).toMatchObject({ outcome: "parked", pr: null });
    expect(t.logs.some((l) => l.includes("could not label the PR: outage"))).toBe(true);
  });
});
