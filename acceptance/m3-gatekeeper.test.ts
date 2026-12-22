import { describe, expect, test } from "vitest";
import { ledger, load, run, world } from "./harness.ts";

const A = "a".repeat(40), B = "b".repeat(40);
const pass = (sha = A) => ({ sha, status: "completed", conclusion: "success" });
const fail = (sha = A) => ({ sha, status: "completed", conclusion: "failure" });
const good = { headSha: A, prState: "open", sonarCheck: pass(), ciCheck: pass(), gateStatus: "OK", inspectorApprovedSha: A, waitedMs: 0, timeoutMs: 1000 };

describe("M3: decideMerge in src/gate/decide.ts", () => {
  const cases: [string, object, string][] = [
    ["everything passed on this commit", {}, "merge"],
    ["SonarQube's pass is for an older commit", { sonarCheck: pass(B) }, "wait"],
    ["CI's pass is for an older commit", { ciCheck: pass(B) }, "wait"],
    ["no SonarQube check yet", { sonarCheck: null }, "wait"],
    ["SonarQube still running", { sonarCheck: { sha: A, status: "in_progress", conclusion: null } }, "wait"],
    ["the gate API failed", { gateStatus: null }, "wait"],
    ["the gate is not computed", { gateStatus: "NONE" }, "wait"],
    ["the gate API disagrees with the check", { gateStatus: "ERROR" }, "wait"],
    ["the check ended as neutral", { sonarCheck: { sha: A, status: "completed", conclusion: "neutral" } }, "retry"],
    ["SonarQube failed", { sonarCheck: fail(), gateStatus: "ERROR" }, "retry"],
    ["CI failed", { ciCheck: fail() }, "retry"],
    ["waited too long", { sonarCheck: null, waitedMs: 1000 }, "park"],
    ["the Inspector approved another commit", { inspectorApprovedSha: B }, "park"],
    ["the Inspector approved nothing", { inspectorApprovedSha: null }, "park"],
    ["the PR was closed", { prState: "closed" }, "park"],
    ["the PR is already merged", { prState: "merged" }, "done"]
  ];
  test.each(cases)("%s", async (_name, change, action) => {
    const { decideMerge } = await load("src/gate/decide.ts");
    const d = decideMerge({ ...good, ...change });
    expect(d.action).toBe(action);
    expect(d.reason).toBeTruthy();
  });
});

const onlyAllowedMerges = (w: any) => { for (const m of w.of("merged")) { expect(m.allowed).toBe(true); expect(m.sentSha, "send the commit SHA with the merge").toBe(m.sha); } };

test("M3: a failed gate goes back to Tirion with the reason, in the same session, on the same PR", async () => {
  const w = await world({ tirion: { jobs: { "issue-AX1": ["bad", "good"] } } });
  const r = await run(w);
  expect(r.code, r.out).toBe(0);
  expect(ledger(w)).toMatchObject([{ attempt: 1, gate: "ERROR", outcome: "retry" }, { attempt: 2, gate: "OK", outcome: "merged" }]);
  const [first, , second] = w.tirionCalls();
  expect(first.args).not.toContain("--resume");
  expect(second.args[second.args.indexOf("--resume") + 1]).toBe("sess-issue-AX1-1");
  expect(second.brief).toContain("new_violations");
  expect(second.brief).toContain("javascript:S125");
  expect(w.of("pr-opened")).toHaveLength(1);
  onlyAllowedMerges(w);
});

test("M3: the reason reaches Tirion even when SonarQube lists no issues", async () => {
  const w = await world({ tirion: { jobs: { "issue-AX1": ["bad", "good"] } }, sonar: { hidePrIssues: true } });
  await run(w);
  expect(w.tirionCalls()[2].brief).toContain("new_violations");
});

test("M3: after 3 failures the PR is parked for a human, and nothing is merged", async () => {
  const w = await world({ tirion: { jobs: { "issue-AX1": ["bad", "bad-again", "bad"] } } });
  expect((await run(w)).code).toBe(0);
  expect(ledger(w).map((l) => l.outcome)).toEqual(["retry", "retry", "parked"]);
  expect(w.of("merged")).toEqual([]);
  expect(w.pulls[0].labels).toContain("needs-human");
});

test("M3: an old pass is never used for a new commit", async () => {
  // Attempt 1 passes SonarQube but fails CI. Attempt 2 is bad code: until it is analysed, the gate API still says OK.
  const w = await world({ tirion: { jobs: { "issue-AX1": ["breaks-ci", "bad", "good"] } }, sonar: { pendingPolls: 4 } });
  expect((await run(w)).code).toBe(0);
  expect(ledger(w).map((l) => l.outcome)).toEqual(["retry", "retry", "merged"]);
  expect(w.of("merged")).toHaveLength(1);
  onlyAllowedMerges(w);
});

test("M3: a SonarQube outage delays the merge, it does not skip the check", async () => {
  const w = await world({ sonar: { gateErrors: 4 } });
  expect((await run(w)).code).toBe(0);
  expect(ledger(w)).toMatchObject([{ attempt: 1, outcome: "merged" }]);
  onlyAllowedMerges(w);
});

test("M3: if no result ever comes, the PR is parked, not merged", async () => {
  const w = await world({ sonar: { pendingPolls: 1e9 } });
  expect((await run(w, ["night"], { NIGHT_GATE_TIMEOUT_MS: "300" })).code).toBe(0);
  expect(ledger(w)).toMatchObject([{ outcome: "parked" }]);
  expect(w.of("merged")).toEqual([]);
});
