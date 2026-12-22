import { expect, test } from "vitest";
import { ledger, log, run, world } from "./harness.ts";

test("M5: works through the whole queue, one job at a time, each from the latest main", async () => {
  const w = await world({ issues: ["AX1", "AX2", "AX3"], untested: ["src/shipping.js"], tirion: { delayMs: 60 } });
  const r = await run(w);
  expect(r.code, r.out).toBe(0);
  expect(ledger(w).map((l) => l.outcome)).toEqual(["merged", "merged", "merged", "merged"]);
  for (const f of ["src/clamp.js", "src/slug.js", "src/total.js"]) expect(w.onMain(f)).not.toContain("unused");
  expect(w.onMain("test/shipping.test.js")).toContain("shipping(100)");
  const phases = w.tirionCalls().map((c: any) => c.phase);
  expect(phases).toEqual(["start", "end", "start", "end", "start", "end", "start", "end"]);
});

test("M5: a usage limit or lost connection means wait and continue, not a failed attempt", async () => {
  const w = await world({ tirion: { jobs: { "issue-AX1": ["limit", "exit75", "good"] } } });
  expect((await run(w)).code).toBe(0);
  expect(ledger(w)).toMatchObject([{ attempt: 1, outcome: "merged" }]);
  expect(ledger(w)).toHaveLength(1);
  expect(log(w).filter((l) => l.includes("waiting: usage limit"))).toHaveLength(2);
});

test("M5: a job the Planner calls unsafe is parked without calling Tirion, and the night goes on", async () => {
  const w = await world({ issues: ["AX1", "AX2"], model: { Planner: (t: string) => JSON.stringify(t.includes("issue-AX1") ? { safe: false, reason: "touches billing" } : { safe: true, reason: "ok", goal: "fix", acceptance: "tests pass" }) } });
  expect((await run(w)).code).toBe(0);
  expect(ledger(w)).toMatchObject([{ job: "issue-AX1", outcome: "parked", sha: null, pr: null }, { job: "issue-AX2", outcome: "merged" }]);
  expect(ledger(w)[0].reason).toContain("touches billing");
  expect(w.tirionCalls().every((c: any) => c.job === "issue-AX2")).toBe(true);
});

test("M5: one job that keeps failing does not stop the others", async () => {
  const w = await world({ issues: ["AX1", "AX2"], tirion: { jobs: { "issue-AX1": ["timeout", "nothing", "timeout"] } } });
  expect((await run(w)).code).toBe(0);
  expect(ledger(w).map((l) => [l.job, l.outcome])).toEqual([["issue-AX1", "rejected"], ["issue-AX1", "rejected"], ["issue-AX1", "parked"], ["issue-AX2", "merged"]]);
});
