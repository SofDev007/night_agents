import { describe, expect, test } from "vitest";
import { mergeApproved, waitForGate, type GatekeeperDeps } from "../src/gate/gatekeeper.ts";
import type { Check, PullRequest } from "../src/adapters/github.ts";
import type { GateStatus } from "../src/adapters/sonar.ts";

const SHA = "a".repeat(40), OLD = "b".repeat(40);
const OK: GateStatus = { status: "OK", failedConditions: [] };
const ERROR: GateStatus = { status: "ERROR", failedConditions: ["new_violations is 1"] };
const open: PullRequest = { number: 7, url: "u/7", state: "open", merged: false, headSha: SHA, headRef: "night/x", labels: [] };
const ended = (conclusion: string): Check => ({ sha: SHA, status: "completed", conclusion });

/** Each list is answered in order, and its last item repeats. An Error item is thrown. */
function setup(over: { pulls?: (PullRequest | Error)[]; sonar?: (Check | null)[]; ci?: (Check | null)[]; gates?: (GateStatus | Error)[]; merges?: (Error | null)[]; issues?: boolean; timeoutMs?: number } = {}) {
  let time = 0;
  const next = <T>(list: T[]): Exclude<T, Error> => {
    const item = list.length > 1 ? list.shift()! : list[0]!;
    if (item instanceof Error) throw item;
    return item as Exclude<T, Error>;
  };
  const pulls = over.pulls ?? [open], sonar = over.sonar ?? [ended("success")], ci = over.ci ?? [ended("success")], gates = over.gates ?? [OK], merges = over.merges ?? [null];
  const logs: string[] = [], merged: string[] = [];
  let issueReads = 0;
  const unused = async () => { throw new Error("not expected"); };
  const deps: GatekeeperDeps = {
    config: { sonarCheckName: "S", ciCheckName: "C", gatePollMs: 1000, gateTimeoutMs: over.timeoutMs ?? 1_200_000 },
    clock: { now: () => new Date(time), sleep: async (ms) => { time += ms; } },
    log: (m) => logs.push(m),
    github: {
      findPr: unused, openPr: unused, addLabels: unused, comment: unused,
      getPr: async () => next(pulls),
      checkRuns: async (sha) => (sha === SHA ? { S: next(sonar), C: next(ci) } : { S: null, C: null }),
      merge: async (_n, sha) => { next(merges); merged.push(sha); },
    },
    sonar: {
      openIssues: unused, uncoveredFiles: unused, gate: async () => next(gates),
      prIssues: async () => { issueReads++; return over.issues ? [{ key: "N", rule: "S125", severity: "", type: "", message: "dead code", file: "src/a.js", line: null }] : []; },
    },
  };
  return { deps, logs, merged, elapsed: () => time, issueReads: () => issueReads };
}

describe("waitForGate", () => {
  test("waits out an outage and a stale gate answer, then merges", async () => {
    const t = setup({ pulls: [new Error("502"), open], gates: [new Error("500"), ERROR, OK] });
    expect(await waitForGate(t.deps, 7, SHA, SHA)).toMatchObject({ action: "merge", gate: "OK" });
    expect(t.elapsed()).toBe(3000);
  });
  test("a refusal quotes the failed conditions and issues, even when the gate API lags behind the check", async () => {
    const t = setup({ sonar: [ended("failure")], gates: [OK, new Error("500"), ERROR], issues: true });
    const r = await waitForGate(t.deps, 7, SHA, SHA);
    expect(r).toMatchObject({ action: "retry", gate: "ERROR" });
    expect(r.reason).toContain("new_violations is 1");
    expect(r.reason).toContain("S125 at src/a.js:? dead code");
  });
  test("a CI failure before SonarQube is done quotes and records nothing from the older analysis", async () => {
    const t = setup({ sonar: [null], ci: [ended("failure")], gates: [ERROR], issues: true });
    const r = await waitForGate(t.deps, 7, SHA, SHA);
    expect(r).toMatchObject({ action: "retry", gate: "NONE" });
    expect(r.reason).not.toContain("new_violations");
    expect(t.issueReads()).toBe(0);
  });
  test("gives GitHub a minute to show the pushed commit, then parks a head nobody approved", async () => {
    const old = { ...open, headSha: OLD };
    expect((await waitForGate(setup({ pulls: [old, open] }).deps, 7, SHA, SHA)).action).toBe("merge");
    const stuck = setup({ pulls: [old] });
    expect(await waitForGate(stuck.deps, 7, SHA, SHA)).toMatchObject({ action: "park", gate: "NONE" });
    expect(stuck.elapsed()).toBe(60_000);
  });
  test("closed and merged PRs need no further check requests", async () => {
    for (const merged of [true, false]) {
      const t = setup({ pulls: [{ ...open, state: "closed", merged, headSha: null }] });
      t.deps.github.checkRuns = async () => { throw new Error("unexpected checks"); };
      expect(await waitForGate(t.deps, 7, SHA, SHA)).toMatchObject({ action: merged ? "done" : "park", gate: "NONE" });
      expect(t.elapsed()).toBe(0);
    }
  });
  test("a neutral result is a refusal, not a confirmed quality gate failure", async () => {
    const t = setup({ sonar: [ended("neutral")] });
    t.deps.sonar.prIssues = async () => { throw new Error("unavailable"); };
    expect(await waitForGate(t.deps, 7, SHA, SHA)).toMatchObject({ action: "retry", gate: "NONE", reason: "SonarQube check neutral" });
  });
  test("a pending CI result cannot merge even when the last gate passed", async () => {
    const t = setup({ ci: [{ ...ended("success"), status: "in_progress" }], timeoutMs: 250 });
    expect(await waitForGate(t.deps, 7, SHA, SHA)).toMatchObject({ action: "park", gate: "OK" });
    expect(t.elapsed()).toBe(250);
  });
  test("a failing CI job does not overwrite a successful Sonar result", async () => {
    const t = setup({ ci: [ended("failure")] });
    expect(await waitForGate(t.deps, 7, SHA, SHA)).toMatchObject({ action: "retry", gate: "OK", reason: "CI tests failure" });
  });
  test("parks at the timeout, and logs the wait once a minute", async () => {
    const t = setup({ sonar: [null], timeoutMs: 150_000 });
    expect(await waitForGate(t.deps, 7, SHA, SHA)).toMatchObject({ action: "park", gate: "NONE" });
    expect(t.logs.filter((l) => l.includes("waiting for") && !l.includes("park"))).toHaveLength(3);
    expect((await waitForGate(setup({ pulls: [new Error("down")], timeoutMs: 2000 }).deps, 7, SHA, SHA))).toMatchObject({ action: "park", reason: "no result: down" });
  });
});

describe("mergeApproved", () => {
  test("sends the approved commit, and tries a brief refusal again", async () => {
    const t = setup({ merges: [new Error("405"), null] });
    expect((await mergeApproved(t.deps, 7, SHA, "t")).merged).toBe(true);
    expect(t.merged).toEqual([SHA]);
  });
  test("does not merge twice when the first answer was lost", async () => {
    const t = setup({ pulls: [open, { ...open, state: "closed", merged: true }], merges: [new Error("socket closed")] });
    expect((await mergeApproved(t.deps, 7, SHA, "t")).merged).toBe(true);
    expect(t.merged).toEqual([]);
  });
  test("refuses a moved branch and a closed PR, and gives up after a minute", async () => {
    const moved = setup({ pulls: [{ ...open, headSha: OLD }] });
    expect(await mergeApproved(moved.deps, 7, SHA, "t")).toMatchObject({ merged: false, reason: expect.stringContaining("moved") });
    expect(moved.merged).toEqual([]);
    expect((await mergeApproved(setup({ pulls: [{ ...open, state: "closed" }] }).deps, 7, SHA, "t")).merged).toBe(false);
    const refused = setup({ merges: [new Error("405")] });
    expect(await mergeApproved(refused.deps, 7, SHA, "t")).toMatchObject({ merged: false, reason: "merge refused: 405" });
    expect(refused.elapsed()).toBe(60_000);
  });
});
