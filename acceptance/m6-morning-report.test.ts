import { expect, test } from "vitest";
import { load, pullPlugAt, report, run, world } from "./harness.ts";

const line = (job: string, attempt: number, outcome: string, more = {}) => ({ job, kind: "issue", attempt, sha: "a", pr: 1, prUrl: `https://example.test/${job}`, gate: "OK", outcome, reason: `${outcome} reason`, costUsd: 0.1, ...more });

test("M6: buildFacts in src/report/facts.ts counts from the ledger", async () => {
  const { buildFacts } = await load("src/report/facts.ts");
  const f = buildFacts([line("one", 1, "retry"), line("one", 2, "merged"), line("two", 1, "rejected"), line("two", 2, "rejected"), line("two", 3, "parked"), line("three", 1, "merged")],
    ["t | system | - | resumed after a stop", "t | fixer | one | waiting: usage limit or lost connection", "t | system | - | heartbeat"]);
  expect(f.merged.map((m: any) => m.job)).toEqual(["one", "three"]);
  expect(f.parked.map((m: any) => m.job)).toEqual(["two"]);
  expect(f.needsYou).toMatchObject([{ job: "two", prUrl: "https://example.test/two", reason: "parked reason" }]);
  expect(f.refused).toHaveLength(4);
  expect(f).toMatchObject({ attempts: 6, costUsd: 0.6, crashes: 1, waits: 1 });
  expect(buildFacts([], [])).toMatchObject({ merged: [], parked: [], attempts: 0, costUsd: 0 });
});

const mixed = { issues: ["AX1", "AX2"], tirion: { jobs: { "issue-AX1": ["cheat", "good"], "issue-AX2": ["bad", "bad-again", "bad"] } } };

test("M6: the report admits what was refused and says what needs you", async () => {
  const w = await world(mixed);
  expect((await run(w)).code).toBe(0);
  const text = report(w);
  expect(text).toContain("https://example.test/pull/1");
  expect(text).toMatch(/suppression-added/);
  expect(text.slice(text.search(/needs you/i))).toContain("https://example.test/pull/2");
  expect(text).toContain("$0.25");
  expect(w.of("discord")).toHaveLength(1);
});

test("M6: a restart is reported, and the report is posted once", async () => {
  const w = await world();
  await pullPlugAt(w, "gate", { NIGHT_STEP_DELAY_MS: "60" });
  expect((await run(w)).code).toBe(0);
  expect(report(w)).toMatch(/Restarts: 1/);
  expect(w.of("discord")).toHaveLength(1);
});

test("M6: the report is still written when the AI model is down", async () => {
  const w = await world({ model: { Reporter: () => null } });
  expect((await run(w)).code).toBe(0);
  expect(report(w)).toContain("https://example.test/pull/1");
});
