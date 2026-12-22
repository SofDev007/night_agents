import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export type Role = "Crew" | "Scout" | "Planner" | "Fixer" | "Inspector" | "Gatekeeper" | "Reporter";

export interface Clock {
  now(): Date;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => new Date(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

const pad = (n: number, width = 2) => String(Math.trunc(Math.abs(n))).padStart(width, "0");

/** ISO 8601 local time with its UTC offset, such as `2026-12-22T01:02:03+05:30`. */
export function isoLocal(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(offset / 60)}:${pad(offset % 60)}`;
}

/** Replaces every secret in `text` with `***`, and folds the text onto one line. */
export function scrub(text: string, secrets: readonly string[]): string {
  let out = text.split(/[\r\n]/).map((line) => line.trim()).filter(Boolean).join(" ");
  for (const secret of secrets) if (secret) out = out.split(secret).join("***");
  return out;
}

export interface Logger {
  (role: Role, job: string | undefined, message: string): void;
}

/** One line per event: `time | role | job | message`. Also echoes the line to `echo` (stdout by default). */
export function createLogger(options: { file: string; clock: Clock; secrets: readonly string[]; echo?: (line: string) => void }): Logger {
  mkdirSync(dirname(options.file), { recursive: true });
  // A crash can cut the last line short: start on a fresh line so every new line stays whole.
  if (existsSync(options.file)) {
    const text = readFileSync(options.file, "utf8");
    if (text && !text.endsWith("\n")) appendFileSync(options.file, "\n");
  }
  const echo = options.echo ?? ((line: string) => process.stdout.write(line + "\n"));
  return (role, job, message) => {
    const body = scrub(message, options.secrets) || "-";
    const jobText = job && /^\S+$/.test(job) ? job : "-";
    const line = `${isoLocal(options.clock.now())} | ${role} | ${jobText} | ${body}`;
    appendFileSync(options.file, line + "\n");
    echo(line);
  };
}
