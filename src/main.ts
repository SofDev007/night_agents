// Entry point: `node src/main.ts night` or `node src/main.ts once <job>`.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.ts";
import { runNight } from "./night.ts";
import { defaultAdapters, openCrew, type Adapters } from "./crew.ts";

import { writeReport } from "./report/report.ts";

export const USAGE = "usage: node src/main.ts night | once <job> | report <run>";

export async function main(argv: readonly string[], env: NodeJS.ProcessEnv, makeAdapters = defaultAdapters as (config: ReturnType<typeof loadConfig>, env: NodeJS.ProcessEnv) => Adapters): Promise<number> {
  const [command, jobId] = argv;
  if (command === "report") {
    if (!jobId) throw new Error(USAGE);
    const dir = resolve(env.NIGHT_STATE_DIR || "runs", jobId);
    await writeReport(dir);
    return 0;
  }
  if (command !== "once" && command !== "night") throw new Error(USAGE);
  if (command === "once" && !jobId) throw new Error(`${USAGE}\nonce needs a job id, such as issue-AX1`);
  const config = loadConfig(env);
  const crew = await openCrew(config, makeAdapters(config, env));
  try {
    if (command === "night") {
      await runNight(crew, crew.adapters.clock, crew.paths.runDir, config.minHours);
      await crew.report();
      return 0;
    }
    await crew.resume();
    const job = await crew.findJob(jobId!);
    if (!job) {
      crew.log("Scout", jobId, "no open SonarQube issue or uncovered file has this job id");
      throw new Error(`job ${jobId} was not found among the open SonarQube issues and uncovered files`);
    }
    crew.log("Scout", job.id, `found ${job.rule} in ${job.file}`);
    const lines = await crew.runJob(job);
    const last = lines.at(-1);
    crew.log("Crew", job.id, `finished: ${last?.outcome ?? "no attempt recorded"}`);
    return 0;
  } finally {
    crew.close();
  }
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
/**
 * Ends the process with `code`. It lets the event loop drain instead of calling `process.exit` at once: on Windows,
 * exiting while a socket is still closing can trip a libuv assertion and crash with 0xC0000409. If something still
 * holds the loop after `graceMs`, the timer forces the exit.
 */
export function finish(code: number, graceMs = 5000): void {
  process.exitCode = code;
  setTimeout(() => process.exit(code), graceMs).unref();
}

if (invokedDirectly) {
  main(process.argv.slice(2), process.env).then(
    (code) => finish(code),
    (error: Error) => {
      process.stderr.write(`night crew: ${error.message}\n`);
      finish(1);
    },
  );
}
