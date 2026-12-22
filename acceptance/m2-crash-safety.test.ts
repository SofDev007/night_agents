// The pull-the-plug test. Tirion, GitHub, SonarQube and the model are STAND-INS; the crew, git and the kill are real.
import { expect, test } from "vitest";
import { STEPS, ledger, log, pullPlugAt, run, sleep, start, until, world } from "./harness.ts";

const slow = { NIGHT_STEP_DELAY_MS: "60" };
const countDone = (lines: string[], step: string) => lines.filter((l) => l.includes("| issue-AX1 |") && l.includes(`step ${step} done`)).length;

function expectOneCleanMerge(w: any) {
  expect(ledger(w)).toMatchObject([{ job: "issue-AX1", attempt: 1, outcome: "merged" }]);
  expect(ledger(w)).toHaveLength(1);
  expect(w.of("pr-opened")).toHaveLength(1);
  expect(w.of("merged")).toHaveLength(1);
  expect(w.of("merged")[0].allowed).toBe(true);
  expect(w.of("merge-refused")).toEqual([]);
}

for (const step of STEPS) {
  test(`M2: plug pulled during "${step}": carries on, and no finished step runs twice`, async () => {
    const w = await world();
    expect((await pullPlugAt(w, step, slow)).signal).toBe("SIGKILL");
    const before = log(w);
    const finished = STEPS.filter((s) => countDone(before, s) > 0);
    expect(finished).toEqual(STEPS.slice(0, STEPS.indexOf(step)));

    const r = await run(w);
    expect(r.code, r.out).toBe(0);
    const after = log(w).slice(before.length);
    expect(after.some((l) => l.includes("resumed"))).toBe(true);
    for (const s of finished) expect(after.filter((l) => l.includes(`step ${s} start`)), `${s} ran again`).toEqual([]);
    for (const s of STEPS) expect(countDone(log(w), s), s).toBe(1);
    expectOneCleanMerge(w);
  });
}

test("M2: a Tirion left running by the crash is stopped, and its half-finished edits are thrown away", async () => {
  const w = await world({ tirion: { holdFirst: true } });
  const crew = start(w);
  await until("Tirion to start editing", () => w.edits().length > 3);
  crew.child.kill("SIGKILL");
  await crew.done;
  const old = Number(w.edits()[0].split(" ")[0]);
  const atKill = w.edits().length;
  await sleep(500);
  expect(w.edits().length, "the stand-in should outlive the crew, like a real process").toBeGreaterThan(atKill);

  expect((await run(w)).code).toBe(0);
  const calls = w.tirionCalls();
  const secondStart = calls.find((c: any) => c.phase === "start" && c.pid !== old).at;
  const late = w.edits().map((l: string) => l.split(" ").map(Number)).filter(([pid, at]: number[]) => pid === old && at! > secondStart);
  expect(late, "two Tirions edited at once").toEqual([]);
  expect(calls.some((c: any) => c.pid === old && c.phase === "end")).toBe(false);
  expect(w.onMain("tirion-scratch.txt")).toBeNull();
  expectOneCleanMerge(w);
});

test.each([["opens the PR", "pr-opened"], ["merges", "merged"]])("M2: plug pulled just after GitHub %s, before the crew hears back: it is not done twice", async (_name, effect) => {
  const w = await world({ holdReply: effect });
  const crew = start(w);
  await until(effect, () => w.of(effect).length === 1);
  crew.child.kill("SIGKILL");
  await crew.done;
  expect((await run(w)).code).toBe(0);
  expectOneCleanMerge(w);
});

test("M2: jobs finished before the crash are left alone", async () => {
  const w = await world({ issues: ["AX1", "AX2"] });
  const crew = start(w, ["night"], slow);
  await until("job 2 to start", () => log(w).some((l) => l.includes("| issue-AX2 | step fix start")));
  crew.child.kill("SIGKILL");
  await crew.done;
  expect((await run(w)).code).toBe(0);
  expect(w.tirionCalls().filter((c: any) => c.job === "issue-AX1" && c.phase === "start")).toHaveLength(1);
  expect(ledger(w).map((l) => [l.job, l.outcome])).toEqual([["issue-AX1", "merged"], ["issue-AX2", "merged"]]);
});

test("M2: survives being killed again and again", async () => {
  const w = await world({ issues: ["AX1", "AX2"], tirion: { delayMs: 80 } });
  for (let i = 0; i < 6; i++) {
    const c = start(w, ["night"], slow), seen = log(w).length;
    await until("some progress", () => log(w).length >= seen + 5 || c.child.exitCode !== null);
    c.child.kill("SIGKILL");
    await c.done;
  }
  const r = await run(w);
  expect(r.code, r.out).toBe(0);
  expect(ledger(w).map((l) => [l.job, l.attempt, l.outcome])).toEqual([["issue-AX1", 1, "merged"], ["issue-AX2", 1, "merged"]]);
  expect(w.of("pr-opened")).toHaveLength(2);
  expect(w.of("merged")).toHaveLength(2);
});

test("M2: a second crew refuses to start while one is running", async () => {
  const w = await world({ tirion: { holdFirst: true } });
  const first = start(w);
  await until("Tirion to start", () => w.edits().length > 0);
  const second = await run(w);
  expect(second.code).not.toBe(0);
  expect(second.out).toMatch(/already running/i);
  w.release();
  expect((await first.done).code).toBe(0);
  expectOneCleanMerge(w);
});
