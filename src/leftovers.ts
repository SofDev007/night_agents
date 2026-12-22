// Finds and stops Tirion processes left over from a crash or a timeout, by their command line.
import { runProcess, type RunProcess } from "./adapters/proc.ts";

export interface ProcessInfo {
  pid: number;
  commandLine: string;
}

const LIST_SCRIPT = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress";

/** Parses the PowerShell listing: one object or an array of `{ ProcessId, CommandLine }`. */
export function parseProcessList(json: string): ProcessInfo[] {
  const text = json.trim().replace(/^\uFEFF/, "");
  if (!text) return [];
  const value = JSON.parse(text);
  const rows = Array.isArray(value) ? value : [value];
  return rows
    .filter((r) => r && typeof r.ProcessId === "number")
    .map((r) => ({ pid: r.ProcessId as number, commandLine: typeof r.CommandLine === "string" ? r.CommandLine : "" }));
}

/** Processes whose command line contains `needle`, ignoring case, other than the ones in `skip`. */
export function matchingProcesses(list: readonly ProcessInfo[], needle: string, skip: readonly number[]): ProcessInfo[] {
  const lower = needle.toLowerCase();
  return list.filter((p) => !skip.includes(p.pid) && p.commandLine.toLowerCase().includes(lower));
}

export interface Leftovers {
  /** Stops every process whose command line contains `needle`, and lists again until none is left. Returns how many were stopped. */
  stop(needle: string): Promise<number>;
}

export function createLeftovers(options: { run?: RunProcess; platform?: string; selfPids?: readonly number[]; maxRounds?: number } = {}): Leftovers {
  const run = options.run ?? runProcess;
  const platform = options.platform ?? process.platform;
  const skip = options.selfPids ?? [process.pid, process.ppid];
  const maxRounds = options.maxRounds ?? 10;
  return {
    async stop(needle) {
      if (platform !== "win32" || !needle) return 0;
      let stopped = 0;
      for (let round = 0; round < maxRounds; round++) {
        const listing = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", LIST_SCRIPT]);
        if (listing.code !== 0) throw new Error(`could not list processes: ${listing.stderr.trim()}`);
        const found = matchingProcesses(parseProcessList(listing.stdout), needle, skip);
        if (found.length === 0) return stopped;
        for (const p of found) {
          await run("taskkill", ["/PID", String(p.pid), "/T", "/F"]);
          stopped++;
        }
      }
      throw new Error(`processes for ${needle} are still running after ${maxRounds} tries`);
    },
  };
}
