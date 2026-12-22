import { exec, execFile } from "node:child_process";

export interface ProcResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ProcOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

const MAX_BUFFER = 64 * 1024 * 1024;

function settle(resolve: (r: ProcResult) => void) {
  return (error: (Error & { code?: unknown }) | null, stdout: string | Buffer, stderr: string | Buffer) => {
    const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
    const err = String(stderr) || (error && typeof error.code !== "number" ? error.message : "");
    resolve({ code, stdout: String(stdout), stderr: err });
  };
}

/** Starts a program with an argument array (never a joined command line). Never rejects. */
export function runProcess(command: string, args: readonly string[], options: ProcOptions = {}): Promise<ProcResult> {
  return new Promise((resolve) => {
    execFile(command, [...args], { cwd: options.cwd, env: options.env, timeout: options.timeoutMs, maxBuffer: MAX_BUFFER, windowsHide: true, encoding: "utf8" }, settle(resolve));
  });
}

/** Runs a configured shell command (cmd.exe on Windows). Only for NIGHT_INSTALL_COMMAND and NIGHT_TEST_COMMAND. */
export function runShell(command: string, options: ProcOptions = {}): Promise<ProcResult> {
  return new Promise((resolve) => {
    exec(command, { cwd: options.cwd, env: options.env, timeout: options.timeoutMs, maxBuffer: MAX_BUFFER, windowsHide: true, encoding: "utf8" }, settle(resolve));
  });
}

export type RunProcess = typeof runProcess;
export type RunShell = typeof runShell;
