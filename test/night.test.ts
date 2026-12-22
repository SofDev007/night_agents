import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { runNight } from "../src/night.ts";
import { jobFromUncoveredFile, type Job } from "../src/jobs.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "crew night "));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  let minutes = 0;
  const scans: number[] = [];
  const jobs: Job[] = [];
  const finished = new Set<string>();
  const clock = {
    now: () => new Date(minutes * 60_000),
    sleep: async (ms: number) => { minutes += ms / 60_000; },
  };
  const crew = {
    log: () => {},
    resume: async () => null,
    scan: async () => { scans.push(minutes); return jobs; },
    unfinished: (list: readonly Job[]) => list.filter((job) => !finished.has(job.id)),
    runJob: async (job: Job) => {
      expect(JSON.parse(readFileSync(join(dir, "queue.json"), "utf8"))).toContain(job.id);
      finished.add(job.id);
      return [];
    },
  };
  return { crew, jobs, clock, scans, finished, run: (hours: number) => runNight(crew, clock, dir, hours) };
}

test("zero minimum exits on the first empty scan", async () => {
  const t = setup();
  await t.run(0);
  expect(t.scans).toEqual([0]);
});

test("NIGHT_MIN_HOURS rescans every ten minutes and processes new work even at the deadline", async () => {
  const t = setup();
  const sleep = t.clock.sleep;
  t.clock.sleep = async (ms) => {
    await sleep(ms);
    if (t.scans.length !== 1) t.jobs.push(jobFromUncoveredFile(`src/${t.scans.length}.js`));
  };
  await t.run(0.375);
  expect(t.scans).toEqual([0, 10, 20, 20, 22.5, 22.5]);
  expect([...t.finished]).toEqual(["test-src-2-js", "test-src-4-js"]);
});

test("a restart counts time already spent; a later clean start gets a new minimum", async () => {
  const t = setup();
  const sleep = t.clock.sleep;
  t.clock.sleep = async () => { throw new Error("interrupted"); };
  await expect(t.run(0.5)).rejects.toThrow("interrupted");
  await sleep(16 * 60_000);
  t.clock.sleep = sleep;
  await t.run(0.5);
  await t.run(0.25);
  expect(t.scans).toEqual([0, 16, 26, 30, 30, 40, 45]);
});
