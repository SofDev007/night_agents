import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Crew } from "./crew.ts";
import type { Clock } from "./log.ts";
import { writeAtomic } from "./state.ts";

const SCAN_INTERVAL = 10 * 60_000;
type NightCrew = Pick<Crew, "resume" | "scan" | "unfinished" | "runJob" | "log">;

/** Keep the same start time through crashes. A completed night has no pending timer. */
export async function runNight(crew: NightCrew, clock: Clock, runDir: string, minHours: number) {
  const timer = join(runDir, "night-start-ms");
  const start = existsSync(timer) ? Number(readFileSync(timer, "utf8")) : clock.now().getTime();
  const deadline = start + minHours * 3_600_000;
  if (!Number.isFinite(deadline)) throw new Error("Invalid night start or NIGHT_MIN_HOURS");
  writeAtomic(timer, String(start));
  await crew.resume();
  for (;;) {
    // Rebuild after each job: a merge can resolve additional issues or cover more files.
    const queue = crew.unfinished(await crew.scan());
    writeAtomic(join(runDir, "queue.json"), JSON.stringify(queue.map((job) => job.id)));
    const next = queue[0];
    if (next) {
      crew.log("Scout", next.id, `next job: ${next.rule} in ${next.file}`);
      await crew.runJob(next);
      continue;
    }
    const remaining = deadline - clock.now().getTime();
    if (remaining <= 0) break;
    const delay = Math.min(SCAN_INTERVAL, remaining);
    crew.log("Scout", undefined, `queue empty; scanning again in ${delay / 1000}s`);
    await clock.sleep(delay);
  }
  rmSync(timer);
  crew.log("Crew", undefined, "no work left: the night is done");
}
