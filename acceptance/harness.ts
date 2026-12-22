// Starts the crew as a real process against the stand-ins. Set CREW_ROOT to test code in another folder.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { onTestFinished } from "vitest";
// @ts-expect-error plain JavaScript helper
import { createWorld } from "../stand-ins/world.mjs";

export const ROOT = resolve(process.env.CREW_ROOT ?? process.cwd());
export const STEPS = ["claim", "brief", "fix", "inspect", "publish", "gate", "settle", "record"] as const;
export const load = (path: string): Promise<any> => import(/* @vite-ignore */ pathToFileURL(join(ROOT, path)).href);
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function world(options: Record<string, unknown> = {}): Promise<any> {
  const w = await createWorld(options);
  onTestFinished(() => w.close());
  return w;
}

// Windows programs find their settings, logins and tools through these. None holds a key.
const WINDOWS_ENV = Object.fromEntries(["USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "SystemRoot", "ComSpec", "PATHEXT", "TEMP", "TMP"].flatMap((n) => process.env[n] ? [[n, process.env[n]]] : []));

export function start(w: any, args: string[] = ["night"], env: Record<string, string> = {}) {
  const child: ChildProcess = spawn(process.execPath, [join(ROOT, "src/main.ts"), ...args], {
    cwd: ROOT, stdio: ["ignore", "pipe", "pipe"],
    env: { ...WINDOWS_ENV, PATH: process.env.PATH, ...(process.env.HOME ? { HOME: process.env.HOME } : {}), NODE_NO_WARNINGS: "1", ...(process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {}), ...w.env, ...env } as NodeJS.ProcessEnv
  });
  let out = "";
  child.stdout!.on("data", (c) => (out += c));
  child.stderr!.on("data", (c) => (out += c));
  const done = new Promise<{ code: number | null; signal: string | null; out: string }>((r) => child.once("close", (code, signal) => r({ code, signal, out })));
  onTestFinished(() => { child.kill("SIGKILL"); });
  return { child, done, output: () => out };
}
export async function run(w: any, args?: string[], env?: Record<string, string>) { return start(w, args, env).done; }

export function runDir(w: any): string {
  const runs = existsSync(w.stateDir) ? readdirSync(w.stateDir, { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(w.stateDir, d.name, "night-shift.log"))) : [];
  if (runs.length !== 1) throw new Error(`expected one run folder with a night-shift.log in ${w.stateDir}, found ${runs.length}`);
  return join(w.stateDir, runs[0]!.name);
}
/** A file in the run folder, or "" while there is none yet. */
const read = (w: any, name: string) => { try { return readFileSync(join(runDir(w), name), "utf8"); } catch { return ""; } };
export const log = (w: any): string[] => read(w, "night-shift.log").split("\n").filter(Boolean);
export const ledger = (w: any): any[] => read(w, "ledger.jsonl").split("\n").filter(Boolean).map((l) => JSON.parse(l));
export const report = (w: any): string => read(w, "morning-report.md");

export async function until(what: string, check: () => boolean, ms = 120_000) {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`); await sleep(5); }
}
/** Starts the crew, waits for "step <name> start" in the log, then kills it the way a crash would. */
export async function pullPlugAt(w: any, step: string, env: Record<string, string> = {}, wait = 0) {
  const crew = start(w, ["night"], env);
  await until(`step ${step} start`, () => log(w).some((l) => l.includes(`step ${step} start`)) || crew.child.exitCode !== null);
  if (crew.child.exitCode !== null) throw new Error(`the crew exited before step ${step}:\n${crew.output()}`);
  await sleep(wait);
  crew.child.kill("SIGKILL");
  return crew.done;
}
