// Narrow subpath: the package root takes seconds to load, and every crew start (and restart after a crash) pays it.
import { CommandSubagentRunner } from "@future-agi/omega-core/subagents";

/** Load the sandbox beside Omega's entry point without evaluating the package root. */
export async function localSandbox(root: string) {
  const url = new URL("./sandbox.js", import.meta.resolve("@future-agi/omega-core")).href;
  const { LocalSandbox }: Pick<typeof import("@future-agi/omega-core"), "LocalSandbox"> = await import(url);
  return new LocalSandbox({ mode: "local", root, inheritEnv: false });
}

/** Variables Tirion needs to find its login on Windows. None holds a key. */
export const TIRION_ENV_NAMES = ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "ComSpec", "PATHEXT"] as const;

export type TirionStatus = "completed" | "failed" | "provider-lost" | "usage-limit" | "timed-out" | "bad-command";

export interface TirionResult {
  status: TirionStatus;
  exitCode: number;
  sessionId: string | null;
  costUsd: number;
  text: string;
  error: string;
}

export interface TirionRequest {
  briefPath: string;
  cwd: string;
  resumeSessionId?: string | null;
  timeoutSec: number;
}

export interface Tirion {
  run(request: TirionRequest): Promise<TirionResult>;
}

/** The command to start: a `.js`/`.mjs` file runs with this Node, anything else starts directly. */
export function tirionCommand(bin: string, args: readonly string[], nodePath = process.execPath): { command: string; args: string[] } {
  return /\.m?js$/i.test(bin) ? { command: nodePath, args: [bin, ...args] } : { command: bin, args: [...args] };
}

export function tirionArgs(request: TirionRequest): string[] {
  const args = ["--prompt", `@${request.briefPath}`, "--cd", request.cwd, "--format", "result-json", "--timeout", String(request.timeoutSec)];
  if (request.resumeSessionId) args.push("--resume", request.resumeSessionId);
  return args;
}

/** Only the named variables, copied from `env` when set. */
export function tirionEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of TIRION_ENV_NAMES) {
    const value = env[name];
    if (value) out[name] = value;
  }
  return out;
}

const USAGE_LIMIT = /usage limit|rate limit|quota (?:exceeded|reached|exhausted)|too many requests|Claude plan['’]s limit is reached|(?:5-hour|weekly) limit reached/i;

/** Reads Tirion's `result-json` output. `outcome` may be a string or `{ status }`. */
export function parseTirionOutput(stdout: string, stderr: string, exitCode: number, timedOut = false): TirionResult {
  let body: Record<string, unknown> = {};
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const candidate of [stdout.trim(), ...lines.reverse()]) {
    if (!candidate.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) { body = parsed; break; }
    } catch { /* try the next line */ }
  }
  const rawOutcome = body.outcome;
  const outcome = typeof rawOutcome === "string" ? rawOutcome
    : rawOutcome && typeof rawOutcome === "object" && typeof (rawOutcome as { status?: unknown }).status === "string" ? (rawOutcome as { status: string }).status : "";
  const usage = (body.usage && typeof body.usage === "object" ? body.usage : {}) as Record<string, unknown>;
  const cost = [usage.cost_usd, usage.costUsd, usage.total_cost_usd, usage.cost].find((v) => typeof v === "number" && Number.isFinite(v)) as number | undefined;
  const error = [body.error, typeof rawOutcome === "object" ? (rawOutcome as { error?: unknown } | null)?.error : undefined, stderr]
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .find(Boolean) ?? "";
  const text = typeof body.final_text === "string" ? body.final_text : "";

  let status: TirionStatus;
  if (timedOut || exitCode === 143) status = "timed-out";
  else if (exitCode === 75) status = "provider-lost";
  else if ((exitCode !== 0 || /^failed$/i.test(outcome)) && USAGE_LIMIT.test(`${error} ${text} ${stderr}`)) status = "usage-limit";
  else if (exitCode === 2) status = "bad-command";
  else if (exitCode === 0 && /^(completed|succeeded|success|ok)$/i.test(outcome || "completed")) status = "completed";
  else status = "failed";

  return {
    status,
    exitCode,
    sessionId: typeof body.session_id === "string" ? body.session_id : null,
    costUsd: cost ?? 0,
    text,
    error: status === "completed" ? "" : error || `exit code ${exitCode}`,
  };
}

/** Runs Tirion through Omega's CommandSubagentRunner, in a LocalSandbox that inherits no environment. */
export function createTirion(options: { bin: string; env?: Readonly<Record<string, string | undefined>>; runner?: CommandSubagentRunner }): Tirion {
  const runner = options.runner ?? new CommandSubagentRunner();
  const env = tirionEnv(options.env ?? process.env);
  return {
    async run(request) {
      const { command, args } = tirionCommand(options.bin, tirionArgs(request));
      const sandbox = await localSandbox(request.cwd);
      const timeoutMs = (request.timeoutSec + 60) * 1000;
      try {
        const result = await runner.run({
          task: `Tirion on ${request.briefPath}`,
          sandbox,
          cwd: request.cwd,
          timeoutMs,
          profile: { id: "tirion", name: "Tirion", runtime: "code-agent", command, args, env, timeoutMs },
        });
        return parseTirionOutput(result.stdout, result.stderr, result.exitCode, result.timedOut);
      } finally {
        await (sandbox as { dispose?: () => Promise<void> | void }).dispose?.();
      }
    },
  };
}
